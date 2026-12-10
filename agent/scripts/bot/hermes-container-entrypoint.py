"""Entrypoint for the dedicated dotfiles Hermes image."""

import base64
import ctypes
import errno
import faulthandler
import os
from pathlib import Path
import platform
from stat import S_IMODE, S_ISREG
import sys

from hermes_cli.env_loader import _parse_dotenv_file
from ruamel.yaml import YAML, YAMLError

HOME = Path('/home/kpango/.hermes')
PYTHON = '/opt/hermes/.venv/bin/python'
ENV_FILES = (HOME / '.env', HOME / '.op.env', Path('/opt/hermes/.env'))
MAX_FILE_BYTES = 1024 * 1024
LANDLOCK_CREATE_RULESET_VERSION = 1 << 0
LANDLOCK_ACCESS_FS_RESOLVE_UNIX = 1 << 16
LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET = 1 << 0
LANDLOCK_SCOPE_SIGNAL = 1 << 1
LANDLOCK_RESTRICT_SELF_TSYNC = 1 << 0
TELEMETRY_OPT_OUT = {
    'DO_NOT_TRACK': '1',
    'OTEL_SDK_DISABLED': 'true',
    'DISABLE_TELEMETRY': '1',
    'NO_TELEMETRY': '1',
    'PYTHONDONTWRITEBYTECODE': '1',
}


class LandlockRulesetAttr(ctypes.Structure):
    _fields_ = [
        ('handled_access_fs', ctypes.c_uint64),
        ('handled_access_net', ctypes.c_uint64),
        ('scoped', ctypes.c_uint64),
    ]


def _read_regular_bounded(path, *, require_mode=None, max_bytes=MAX_FILE_BYTES):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
    fd = os.open(path, flags)
    try:
        st = os.fstat(fd)
        if not S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, 'not a regular file')
        if require_mode is not None and S_IMODE(st.st_mode) != require_mode:
            raise PermissionError('unexpected file mode')
        if st.st_size > max_bytes:
            raise ValueError('file exceeds size limit')
        with os.fdopen(fd, 'rb') as fp:
            fd = -1
            data = fp.read(max_bytes + 1)
        if len(data) > max_bytes:
            raise ValueError('file exceeds size limit')
        return data, st
    finally:
        if fd >= 0:
            os.close(fd)


def isolate_workspace_sockets():
    # Linux/amd64 only (the syscall numbers below). Landlock ABI 9+ lets this
    # process handle RESOLVE_UNIX (and ABI 6+ abstract Unix sockets & signals)
    # with no rules: from now on, this process and its descendants cannot
    # connect to any pathname/abstract Unix socket or signal processes outside
    # this sandbox, including host sockets that appear later in the workspace
    # bind. Sockets they create themselves still work. `docker exec` shells are
    # not covered.
    if platform.machine() != 'x86_64':
        raise SystemExit('Workspace socket isolation supports Linux x86_64 only')
    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long
    libc.prctl.restype = ctypes.c_int
    abi = libc.syscall(
        ctypes.c_long(444),
        ctypes.c_void_p(0),
        ctypes.c_size_t(0),
        ctypes.c_uint32(LANDLOCK_CREATE_RULESET_VERSION),
    )
    if abi < 0:
        code = ctypes.get_errno()
        raise SystemExit(
            f'Landlock ABI 9+ is required to isolate workspace sockets: '
            f'{errno.errorcode.get(code, code)} (ENOSYS/EOPNOTSUPP: disabled)'
        )
    if abi < 9:
        raise SystemExit(
            f'Landlock ABI 9+ is required to isolate workspace sockets (kernel reports ABI {abi})'
        )
    attr = LandlockRulesetAttr(
        handled_access_fs=LANDLOCK_ACCESS_FS_RESOLVE_UNIX,
        handled_access_net=0,
        scoped=LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET | LANDLOCK_SCOPE_SIGNAL,
    )
    fd = libc.syscall(
        ctypes.c_long(444),
        ctypes.byref(attr),
        ctypes.c_size_t(ctypes.sizeof(attr)),
        ctypes.c_uint32(0),
    )
    if fd < 0:
        code = ctypes.get_errno()
        raise SystemExit(
            f'Landlock ABI 9+ is required to isolate workspace sockets: '
            f'{errno.errorcode.get(code, code)} (ENOSYS/EOPNOTSUPP: disabled; EINVAL: ABI too old)'
        )
    try:
        # restrict_self needs no-new-privileges; do not depend on the Docker flag alone.
        if libc.prctl(ctypes.c_int(38), ctypes.c_ulong(1), ctypes.c_ulong(0),
                      ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:
            raise SystemExit(f'Cannot set no-new-privileges: {errno.errorcode.get(ctypes.get_errno())}')
        restrict_flags = LANDLOCK_RESTRICT_SELF_TSYNC if abi >= 8 else 0
        if libc.syscall(ctypes.c_long(446), ctypes.c_int(fd), ctypes.c_uint32(restrict_flags)) != 0:
            raise SystemExit(f'Cannot restrict workspace sockets with Landlock: '
                             f'{errno.errorcode.get(ctypes.get_errno())}')
    finally:
        os.close(fd)


def check_environment(config):
    file_keys = set()
    for dotenv in ENV_FILES:
        try:
            data, st = _read_regular_bounded(dotenv)
        except FileNotFoundError:
            continue
        except ValueError:
            raise SystemExit('Hermes startup env files exceed maximum size') from None
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.EISDIR, errno.EINVAL, errno.ENXIO):
                raise SystemExit('Hermes startup env files must be regular files') from None
            raise SystemExit('Cannot read Hermes startup env files') from None
        if b'\0' in data:
            raise SystemExit('Hermes startup env files must be text without NULs')
        try:
            st_before = os.lstat(dotenv)
        except OSError:
            raise SystemExit('Hermes startup env files changed during inspection') from None
        if not S_ISREG(st_before.st_mode) or (st_before.st_dev, st_before.st_ino) != (st.st_dev, st.st_ino):
            raise SystemExit('Hermes startup env files changed during inspection')
        parsed = list(_parse_dotenv_file(dotenv))
        try:
            st_after = os.lstat(dotenv)
        except OSError:
            raise SystemExit('Hermes startup env files changed during inspection') from None
        if not S_ISREG(st_after.st_mode) or (st_after.st_dev, st_after.st_ino) != (st.st_dev, st.st_ino):
            raise SystemExit('Hermes startup env files changed during inspection')
        file_keys.update(key for key, _ in parsed)
    env_keys = set(os.environ) | file_keys
    if file_keys & {'HERMES_WEB_DIST', 'HERMES_WEBAPP_DIST'}:
        raise SystemExit('Startup env files must not redirect the served Webapp bundle')
    if any(key.startswith('HERMES_DASHBOARD_') for key in env_keys):
        raise SystemExit('Remove dashboard environment overrides; use hermes/container/password')
    deployment_keys = {'HERMES_CONFIG_BACKEND', 'HERMES_CONFIG_PATH', 'HERMES_MANAGED_DIR'}
    if (file_keys & {'HERMES_HOME', 'HERMES_PROFILE'} or env_keys & deployment_keys
            or Path('/etc/hermes').is_dir() or config.get('secrets')):
        raise SystemExit('Managed or alternate secret/config sources are unsupported by this image')


def valid_password_hash(encoded):
    # Match the format emitted by the dashboard password CLI (allow hardened power-of-2 scrypt N).
    if not isinstance(encoded, str):
        return False
    fields = encoded.split('$')
    if len(fields) != 6 or fields[0] != 'scrypt' or fields[2:4] != ['8', '1']:
        return False
    if not fields[1].isascii() or not fields[1].isdigit() or fields[1].startswith('0'):
        return False
    cost = int(fields[1])
    if cost < 16384 or cost > 1048576 or (cost & (cost - 1)) != 0:
        return False
    try:
        salt = base64.b64decode(fields[4], validate=True)
        digest = base64.b64decode(fields[5], validate=True)
    except ValueError:
        return False
    return len(salt) == 16 and len(digest) == 32


def check_webapp():
    # Bound this check from the inside as defense-in-depth. exit=True uses _exit().
    faulthandler.dump_traceback_later(30, exit=True)
    path = HOME / 'config.yaml'
    isolate_workspace_sockets()
    try:
        try:
            raw, _ = _read_regular_bounded(path, require_mode=0o600)
        except (FileNotFoundError, PermissionError):
            raise SystemExit('Hermes config.yaml must be a private regular file (0600)') from None
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.EISDIR, errno.EINVAL, errno.ENXIO):
                raise SystemExit('Hermes config.yaml must be a private regular file (0600)') from None
            raise
        config = YAML(typ='safe').load(raw.decode('utf-8'))
        check_environment(config)
        auth = config.get('dashboard', {}).get('basic_auth', {})
        web = config.get('webapp', {})
        if not isinstance(auth, dict) or not isinstance(web, dict):
            raise TypeError
    except (AttributeError, OSError, TypeError, UnicodeError, ValueError, YAMLError):
        raise SystemExit('Cannot read the private Hermes configuration') from None

    if (auth.get('username') != 'hermes' or not valid_password_hash(auth.get('password_hash'))
            or auth.get('password') not in (None, '')):
        raise SystemExit('First run make hermes/container/password with the same HERMES_CONTAINER_IMAGE_ID')
    secret = auth.get('secret')
    if (not isinstance(secret, str) or len(secret) < 32 or secret != secret.strip()
            or any(marker in secret for marker in ('$(', '`', 'openssl rand'))):
        raise SystemExit('Webapp signing key must be 32+ characters without shell text; remove '
                         'dashboard.basic_auth.secret and rerun the password command to replace it')
    # `==` alone would accept 1 for True and 19120.0 for 19120, which the listener rejects.
    if (web.get('enabled') is not True or type(web.get('port')) is not int
            or web != {'enabled': True, 'host': '0.0.0.0', 'port': 19120, 'public_url': 'http://127.0.0.1:19120'}):
        raise SystemExit('Unexpected Webapp bind configuration in the private volume')


def main(args):
    if args == ['--check-landlock']:
        isolate_workspace_sockets()
        return
    if args == ['--check-webapp']:
        check_webapp()
        return
    if args[:2] == ['gateway', 'run']:
        check_webapp()
    os.environ.update(TELEMETRY_OPT_OUT)
    os.execv(PYTHON, [PYTHON, '-I', '-m', 'hermes_cli.main', *args])


if __name__ == '__main__':
    main(sys.argv[1:])
