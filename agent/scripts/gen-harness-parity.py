#!/usr/bin/env python3
"""Check or refresh harness settings in this checkout, not in HOME."""

import argparse
import copy
import difflib
import errno
import json
import math
import os
import re
import secrets
import stat
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
AGY = ROOT / "agent/harnesses/agy"
MCP = ROOT / "agent/mcp"
PI = ROOT / "agent/harnesses/pi"
CLAUDE_PROJECT = ROOT / "agent/project/claude"

REMOTE_TRANSPORT_KEYS = ("url", "httpUrl", "serverUrl", "sseUrl", "endpoint", "headers")
MAX_JSON_BYTES = 4 * 1024 * 1024
MAX_JSON_DEPTH = 64
MAX_MCP_TIMEOUT = 2**31 - 1
DIR_FSYNC_IGNORED_ERRNOS = frozenset(
    code
    for code in (
        errno.EINVAL,
        errno.EBADF,
        errno.EPERM,
        getattr(errno, "EOPNOTSUPP", None),
        getattr(errno, "ENOTSUP", None),
    )
    if code is not None
)


def is_strict_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _has_surrogate(value):
    return any(0xD800 <= ord(ch) <= 0xDFFF for ch in value)


def _has_control_char(value):
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _has_bidi_control(value):
    return any(
        0x202A <= ord(ch) <= 0x202E
        or 0x2066 <= ord(ch) <= 0x2069
        or ord(ch) in (0x061C, 0x200E, 0x200F)
        for ch in value
    )


def exact_json_equal(left, right):
    """Compare decoded JSON values without conflating bool with int."""
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        if left.keys() != right.keys():
            return False
        return all(exact_json_equal(left[k], right[k]) for k in left)
    if isinstance(left, list):
        return len(left) == len(right) and all(
            exact_json_equal(a, b) for a, b in zip(left, right)
        )
    return left == right


def strict_json_loads(data, location=None):
    """Parse JSON strictly, enforcing size/depth bounds, UTF-8 hygiene, and unique keys."""
    suffix = f" in {location}" if location else ""
    if isinstance(data, (bytes, bytearray)):
        if len(data) > MAX_JSON_BYTES:
            raise ValueError(f"JSON exceeds {MAX_JSON_BYTES} bytes{suffix}")
        if data.startswith(b"\xef\xbb\xbf"):
            raise ValueError(f"unexpected UTF-8 BOM{suffix}")
        text = data.decode("utf-8")
    elif isinstance(data, str):
        text = data
        if text.startswith("\ufeff"):
            raise ValueError(f"unexpected UTF-8 BOM{suffix}")
        if _has_surrogate(text):
            raise ValueError(f"unpaired Unicode surrogate in JSON{suffix}")
        if len(text.encode("utf-8")) > MAX_JSON_BYTES:
            raise ValueError(f"JSON exceeds {MAX_JSON_BYTES} bytes{suffix}")
    else:
        raise TypeError(f"expected bytes or str JSON input{suffix}")

    def reject_duplicate_keys(pairs):
        obj = {}
        for key, value in pairs:
            if key in obj:
                raise ValueError(f"duplicate JSON key {key!r}{suffix}")
            obj[key] = value
        return obj

    def reject_constant(token):
        raise ValueError(f"non-standard JSON constant {token!r}{suffix}")

    def parse_finite_float(token):
        value = float(token)
        if not math.isfinite(value):
            raise ValueError(f"non-finite JSON float {token!r}{suffix}")
        return value

    try:
        parsed = json.loads(
            text,
            object_pairs_hook=reject_duplicate_keys,
            parse_constant=reject_constant,
            parse_float=parse_finite_float,
        )
    except RecursionError:
        raise ValueError(f"JSON nesting depth exceeds {MAX_JSON_DEPTH}{suffix}") from None

    stack = [(parsed, 0)]
    while stack:
        node, depth = stack.pop()
        if isinstance(node, dict):
            next_depth = depth + 1
            if next_depth > MAX_JSON_DEPTH:
                raise ValueError(f"JSON nesting depth exceeds {MAX_JSON_DEPTH}{suffix}")
            for key, value in node.items():
                if _has_surrogate(key):
                    raise ValueError(f"unpaired Unicode surrogate in JSON{suffix}")
                stack.append((value, next_depth))
        elif isinstance(node, list):
            next_depth = depth + 1
            if next_depth > MAX_JSON_DEPTH:
                raise ValueError(f"JSON nesting depth exceeds {MAX_JSON_DEPTH}{suffix}")
            for item in node:
                stack.append((item, next_depth))
        elif isinstance(node, str):
            if _has_surrogate(node):
                raise ValueError(f"unpaired Unicode surrogate in JSON{suffix}")

    return parsed


def json_bytes(value):
    return (
        json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
    ).encode("utf-8")


def prettier_json_bytes(value):
    """json_bytes with arrays of plain strings kept on one line, as `make format/json`
    (prettier) writes them; otherwise that formatter and --check keep flip-flopping."""
    text = json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False)
    text = re.sub(
        r'\[\s*((?:"[^"\n]*",?\s*)+)\]',
        lambda m: "[" + ", ".join(re.findall(r'"[^"\n]*"', m.group(1))) + "]",
        text,
    )
    return (text + "\n").encode("utf-8")


def display(path):
    try:
        return str(path.relative_to(ROOT))
    except ValueError:
        return str(path)


def _relative_parts(path):
    try:
        parts = path.relative_to(ROOT).parts
    except ValueError:
        raise ValueError(f"path outside repository root: {path}") from None
    if not all(p not in ("", ".", "..") for p in parts):
        raise ValueError(f"invalid relative path component in {path}")
    return parts


def _open_dir_below_root(directory, *, missing_msg=None):
    """Open directory relative to ROOT refusing symlinks on every component."""
    parts = _relative_parts(directory)
    dir_fd = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY)
    cur = ROOT
    try:
        for part in parts:
            cur = cur / part
            try:
                next_fd = os.open(
                    part,
                    os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                    dir_fd=dir_fd,
                )
            except OSError as exc:
                if exc.errno == errno.ELOOP:
                    raise ValueError(f"refusing symlink at {display(cur)}") from None
                if exc.errno == errno.ENOTDIR:
                    try:
                        st = os.lstat(part, dir_fd=dir_fd)
                    except OSError:
                        st = None
                    if st is not None and stat.S_ISLNK(st.st_mode):
                        raise ValueError(f"refusing symlink at {display(cur)}") from None
                if exc.errno in (errno.ENOENT, errno.ENOTDIR) and missing_msg:
                    raise ValueError(f"{missing_msg}: {display(directory)}") from None
                raise
            os.close(dir_fd)
            dir_fd = next_fd
        return dir_fd
    except BaseException:
        os.close(dir_fd)
        raise


def read_regular_bytes(path, *, allow_missing=False, missing_dir_msg=None):
    """Read a regular file below ROOT using O_NOFOLLOW + O_NONBLOCK + fstat(S_ISREG)."""
    parts = _relative_parts(path)
    if not parts:
        raise ValueError(f"not a regular file: {display(path)}")
    dir_fd = _open_dir_below_root(path.parent, missing_msg=missing_dir_msg)
    fd = -1
    open_flags = (
        os.O_RDONLY
        | os.O_NOFOLLOW
        | getattr(os, "O_NONBLOCK", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    try:
        try:
            fd = os.open(path.name, open_flags, dir_fd=dir_fd)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise ValueError(f"refusing symlink at {display(path)}") from None
            if exc.errno == errno.ENOENT:
                if allow_missing:
                    return None
                raise FileNotFoundError(
                    errno.ENOENT, os.strerror(errno.ENOENT), display(path)
                ) from None
            raise
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"not a regular file: {display(path)}")
        if st.st_nlink != 1:
            raise ValueError(f"refusing hardlink at {display(path)}")
        if st.st_size > MAX_JSON_BYTES:
            raise ValueError(f"JSON file exceeds {MAX_JSON_BYTES} bytes: {display(path)}")
        with os.fdopen(fd, "rb") as stream:
            fd = -1
            data = stream.read(MAX_JSON_BYTES + 1)
        if len(data) > MAX_JSON_BYTES:
            raise ValueError(f"JSON file exceeds {MAX_JSON_BYTES} bytes: {display(path)}")
        return data
    finally:
        if fd >= 0:
            os.close(fd)
        os.close(dir_fd)


def update_json(path, update):
    current = read_regular_bytes(
        path, allow_missing=False, missing_dir_msg="missing output directory"
    )
    settings = strict_json_loads(current, display(path))
    if not isinstance(settings, dict):
        raise ValueError(f"expected a JSON object in {display(path)}")
    before = copy.deepcopy(settings)
    updated = update(settings)
    desired = current if exact_json_equal(updated, before) else json_bytes(updated)
    return current, desired


def replace(path, data):
    parts = _relative_parts(path)
    if not parts:
        raise ValueError(f"not a regular file: {display(path)}")
    dir_fd = _open_dir_below_root(path.parent, missing_msg="missing output directory")
    tmp_name = None
    stream = None
    try:
        try:
            st = os.lstat(path.name, dir_fd=dir_fd)
        except FileNotFoundError:
            current_umask = os.umask(0o077)
            os.umask(current_umask)
            mode = 0o644 & ~current_umask
        else:
            if stat.S_ISLNK(st.st_mode):
                raise ValueError(f"refusing symlink at {display(path)}")
            if not stat.S_ISREG(st.st_mode):
                raise ValueError(f"not a regular file: {display(path)}")
            if st.st_nlink != 1:
                raise ValueError(f"refusing hardlink at {display(path)}")
            mode = stat.S_IMODE(st.st_mode) & 0o666

        tmp_fd = -1
        for _ in range(16):
            candidate = f"tmp-parity-{os.getpid()}-{secrets.token_hex(8)}"
            try:
                tmp_fd = os.open(
                    candidate,
                    os.O_WRONLY
                    | os.O_CREAT
                    | os.O_EXCL
                    | os.O_NOFOLLOW
                    | getattr(os, "O_CLOEXEC", 0),
                    0o600,
                    dir_fd=dir_fd,
                )
            except FileExistsError:
                continue
            tmp_name = candidate
            break
        else:
            raise FileExistsError(
                errno.EEXIST,
                f"unable to create temporary file in {display(path.parent)}",
            )
        try:
            stream = os.fdopen(tmp_fd, "wb")
        except BaseException:
            os.close(tmp_fd)
            raise
        fd = stream.fileno()
        stream.write(data)
        stream.flush()
        os.fchmod(fd, mode)
        os.fsync(fd)
        stream.close()
        stream = None

        # Re-verify destination is not a symlink or hardlink right before atomic replace.
        try:
            dst_st = os.lstat(path.name, dir_fd=dir_fd)
        except FileNotFoundError:
            pass
        else:
            if stat.S_ISLNK(dst_st.st_mode):
                raise ValueError(f"refusing symlink at {display(path)}")
            if not stat.S_ISREG(dst_st.st_mode):
                raise ValueError(f"not a regular file: {display(path)}")
            if dst_st.st_nlink != 1:
                raise ValueError(f"refusing hardlink at {display(path)}")

        os.replace(tmp_name, path.name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        tmp_name = None
        try:
            os.fsync(dir_fd)
        except OSError as exc:
            if exc.errno not in DIR_FSYNC_IGNORED_ERRNOS:
                raise
    except BaseException:
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass
        if tmp_name is not None:
            try:
                os.unlink(tmp_name, dir_fd=dir_fd)
            except FileNotFoundError:
                pass
        raise
    finally:
        os.close(dir_fd)


def validate_mcp_server(name, entry, location):
    if not isinstance(name, str) or not name.strip():
        raise ValueError(f"MCP server name in {location} must be a non-empty string")
    if _has_control_char(name) or _has_bidi_control(name):
        raise ValueError(f"MCP server name {name!r} in {location} contains invalid control characters")
    if not isinstance(entry, dict):
        raise ValueError(f"MCP server {name!r} in {location} must be a JSON object")
    if "command" in entry:
        cmd = entry["command"]
        if not isinstance(cmd, str) or not cmd.strip():
            raise ValueError(f"MCP server {name!r} command in {location} must be a non-empty string")
        if _has_control_char(cmd):
            raise ValueError(f"MCP server {name!r} command in {location} contains control characters")
        if _has_bidi_control(cmd):
            raise ValueError(f"MCP server {name!r} command in {location} contains BiDi control characters")
    if "args" in entry:
        args = entry["args"]
        if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
            raise ValueError(f"MCP server {name!r} args in {location} must be a list of strings")
        if any(_has_control_char(a) for a in args):
            raise ValueError(f"MCP server {name!r} args in {location} contain control characters")
        if any(_has_bidi_control(a) for a in args):
            raise ValueError(f"MCP server {name!r} args in {location} contain BiDi control characters")
    for env_key in ("env", "environment"):
        if env_key in entry:
            env = entry[env_key]
            if not isinstance(env, dict) or not all(
                isinstance(k, str) and isinstance(v, str) for k, v in env.items()
            ):
                raise ValueError(f"MCP server {name!r} {env_key} in {location} must be a string map")
            for k, v in env.items():
                if not k or "=" in k or _has_control_char(k) or _has_bidi_control(k):
                    raise ValueError(
                        f"MCP server {name!r} {env_key} key {k!r} in {location} is invalid"
                    )
                if _has_control_char(v) or _has_bidi_control(v):
                    raise ValueError(
                        f"MCP server {name!r} {env_key} value for {k!r} in {location} contains invalid control characters"
                    )
    if "timeout" in entry:
        timeout = entry["timeout"]
        if not is_strict_int(timeout) or timeout <= 0:
            raise ValueError(f"MCP server {name!r} timeout in {location} must be a positive integer")
        if timeout > MAX_MCP_TIMEOUT:
            raise ValueError(
                f"MCP server {name!r} timeout in {location} must be a positive integer <= {MAX_MCP_TIMEOUT}"
            )
    if "enabled" in entry and not isinstance(entry["enabled"], bool):
        raise ValueError(f"MCP server {name!r} enabled in {location} must be a boolean")
    for key in REMOTE_TRANSPORT_KEYS:
        if key in entry:
            val = entry[key]
            if key == "headers":
                if not isinstance(val, dict) or not all(
                    isinstance(k, str) and isinstance(v, str) for k, v in val.items()
                ):
                    raise ValueError(f"MCP server {name!r} headers in {location} must be a string map")
                for k, v in val.items():
                    if not k or not k.strip() or _has_control_char(k) or _has_bidi_control(k):
                        raise ValueError(
                            f"MCP server {name!r} header key {k!r} in {location} is invalid"
                        )
                    if _has_control_char(v) or _has_bidi_control(v):
                        raise ValueError(
                            f"MCP server {name!r} header value for {k!r} in {location} contains invalid control characters"
                        )
            elif not isinstance(val, str) or not val.strip():
                raise ValueError(f"MCP server {name!r} {key} in {location} must be a non-empty string")
            elif _has_control_char(val) or _has_bidi_control(val):
                raise ValueError(
                    f"MCP server {name!r} {key} in {location} contains invalid control characters"
                )


def projections():
    root_fd = _open_dir_below_root(ROOT)
    try:
        try:
            os.lstat(".mcp.json", dir_fd=root_fd)
        except FileNotFoundError:
            pass
        else:
            raise ValueError("root .mcp.json conflicts with explicit Claude MCP opt-in")
    finally:
        os.close(root_fd)

    agy_config_path = MCP / "mcp_config.json"
    agy_config = strict_json_loads(
        read_regular_bytes(agy_config_path), display(agy_config_path)
    )
    if not isinstance(agy_config, dict) or not isinstance(agy_config.get("mcpServers"), dict):
        raise ValueError("agent/mcp/mcp_config.json must contain an mcpServers object")
    agy_servers = agy_config["mcpServers"]
    if "trail" not in agy_servers:
        raise ValueError("agent/mcp/mcp_config.json is missing Trail MCP definition")
    trail = agy_servers.pop("trail")
    validate_mcp_server("trail", trail, display(agy_config_path))
    if not exact_json_equal(trail, {"command": "trail", "args": ["mcp"]}):
        raise ValueError("refusing to propagate an unreviewed Trail MCP command")
    for name, server in agy_servers.items():
        validate_mcp_server(name, server, display(agy_config_path))
    zvec_grep = agy_servers.get("zvec-grep")
    if zvec_grep is not None:
        if any(key in zvec_grep for key in REMOTE_TRANSPORT_KEYS) or not exact_json_equal(
            {key: zvec_grep.get(key) for key in ("command", "args")},
            {"command": "zg", "args": ["--server", "--stdio", "--mcp-toolset", "full"]},
        ):
            raise ValueError("refusing to propagate an unreviewed zvec-grep MCP command")

    def require_object(container, key, location):
        val = container.setdefault(key, {})
        if not isinstance(val, dict):
            raise ValueError(f"expected {key!r} to be a JSON object in {location}")
        return val

    def fill_trail(entry, expected, location, *, allowed_extra_keys=frozenset()):
        allowed_keys = set(expected) | set(allowed_extra_keys)
        if (
            not isinstance(entry, dict)
            or any(key not in allowed_keys for key in entry)
            or any(
                key in entry and not exact_json_equal(entry[key], value)
                for key, value in expected.items()
            )
            or any(key in entry for key in REMOTE_TRANSPORT_KEYS)
        ):
            raise ValueError(f"conflicting Trail MCP definition in {location}")
        if "timeout" in entry:
            timeout = entry["timeout"]
            if not is_strict_int(timeout) or timeout <= 0:
                raise ValueError(f"Trail MCP timeout in {location} must be a positive integer")
            if timeout > MAX_MCP_TIMEOUT:
                raise ValueError(
                    f"Trail MCP timeout in {location} must be a positive integer <= {MAX_MCP_TIMEOUT}"
                )
        entry.update(copy.deepcopy(expected))

    def gemini(settings):
        servers = require_object(settings, "mcpServers", ".gemini/settings.json")
        entry = require_object(servers, "trail", ".gemini/settings.json")
        fill_trail(
            entry,
            copy.deepcopy(trail),
            ".gemini/settings.json",
            allowed_extra_keys=frozenset(),
        )
        for name, server in servers.items():
            validate_mcp_server(name, server, ".gemini/settings.json")
        return settings

    def opencode(settings):
        settings.setdefault("$schema", "https://opencode.ai/config.json")
        mcp = require_object(settings, "mcp", "opencode.json")
        entry = require_object(mcp, "trail", "opencode.json")
        fill_trail(
            entry,
            {"type": "local", "command": [trail["command"], *trail["args"]]},
            "opencode.json",
            allowed_extra_keys=frozenset({"enabled", "timeout"}),
        )
        if not isinstance(entry.setdefault("enabled", True), bool):
            raise ValueError("OpenCode Trail enabled must be a boolean")
        return settings

    def agy(settings):
        # Agy CLI reads mcp_config.json. Legacy settings mirror only non-Trail servers.
        settings["mcpServers"] = copy.deepcopy(agy_servers)
        return settings

    def pi_mcp(settings):
        servers = require_object(settings, "mcpServers", "agent/harnesses/pi/mcp.json")
        entry = require_object(servers, "trail", "agent/harnesses/pi/mcp.json")
        fill_trail(
            entry,
            copy.deepcopy(trail),
            "agent/harnesses/pi/mcp.json",
            allowed_extra_keys=frozenset(
                {"timeout", "exposure", "description", "enabled", "toolExposure"}
            ),
        )
        if zvec_grep is not None:
            timeout = zvec_grep.get("timeout", 60000)
            if not is_strict_int(timeout) or timeout <= 0:
                raise ValueError(
                    "zvec-grep MCP timeout in agent/mcp/mcp_config.json must be a positive integer"
                )
            servers["zvec-grep"] = {
                "command": zvec_grep["command"],
                "args": copy.deepcopy(zvec_grep["args"]),
                "timeout": max(1, (timeout + 999) // 1000),
                "exposure": "codemode",
                "description": "Local semantic/exact code search and call graph via zvec-grep",
            }
        for name, server in servers.items():
            validate_mcp_server(name, server, "agent/harnesses/pi/mcp.json")
        return settings

    project_path = CLAUDE_PROJECT / "settings.json"
    project = read_regular_bytes(project_path)
    project_settings = strict_json_loads(project, display(project_path))
    if not isinstance(project_settings, dict):
        raise ValueError("Claude project settings must be a JSON object")
    if (
        "enableAllProjectMcpServers" in project_settings
        and project_settings["enableAllProjectMcpServers"] is not False
    ):
        raise ValueError(
            "Claude project settings must not enable all project MCP servers"
        )
    if "enabledMcpjsonServers" in project_settings:
        enabled_mcp = project_settings["enabledMcpjsonServers"]
        if not isinstance(enabled_mcp, list) or len(enabled_mcp) > 0:
            raise ValueError(
                "Claude project settings must not specify enabledMcpjsonServers"
            )

    claude_dest = ROOT / ".claude/settings.json"
    trail_mcp_dest = CLAUDE_PROJECT / "trail-mcp.json"
    zvec_mcp_dest = CLAUDE_PROJECT / "zvec-grep-mcp.json"
    projections = {
        claude_dest: (
            read_regular_bytes(
                claude_dest, allow_missing=True, missing_dir_msg="missing output directory"
            ),
            project,
        ),
        # A local opt-in file, not root .mcp.json (some user policies auto-approve it).
        trail_mcp_dest: (
            read_regular_bytes(
                trail_mcp_dest, allow_missing=True, missing_dir_msg="missing output directory"
            ),
            prettier_json_bytes({"type": "stdio", **copy.deepcopy(trail)}),
        ),
        ROOT / ".gemini/settings.json": update_json(ROOT / ".gemini/settings.json", gemini),
        # Keep OpenCode's native entrypoint intact.
        ROOT / "opencode.json": update_json(ROOT / "opencode.json", opencode),
        AGY / "settings.json": update_json(AGY / "settings.json", agy),
        PI / "mcp.json": update_json(PI / "mcp.json", pi_mcp),
    }
    if zvec_grep is not None:
        projections[zvec_mcp_dest] = (
            read_regular_bytes(
                zvec_mcp_dest, allow_missing=True, missing_dir_msg="missing output directory"
            ),
            prettier_json_bytes(
                {
                    "type": "stdio",
                    "command": zvec_grep["command"],
                    "args": copy.deepcopy(zvec_grep["args"]),
                }
            ),
        )
    return projections


def print_diff(path, current, desired):
    rel = display(path)
    old_lines = (
        current.decode("utf-8", errors="replace").splitlines(keepends=True)
        if current is not None
        else []
    )
    new_lines = desired.decode("utf-8").splitlines(keepends=True)
    sys.stdout.writelines(
        difflib.unified_diff(old_lines, new_lines, fromfile=f"a/{rel}", tofile=f"b/{rel}")
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--write", action="store_true")
    parser.add_argument(
        "--diff",
        action="store_true",
        help="show unified diff for stale files (only with --check)",
    )
    args = parser.parse_args()
    if args.diff and not args.check:
        parser.error("--diff requires --check")

    try:
        outputs = projections()
        stale = [
            path for path, (current, desired) in outputs.items() if current != desired
        ]
        for path in stale:
            current, desired = outputs[path]
            if args.write:
                replace(path, desired)
            print(f"{'updated' if args.write else 'stale'}: {display(path)}")
            if args.diff:
                print_diff(path, current, desired)
        if stale and args.check:
            print("Run: python3 -I agent/scripts/gen-harness-parity.py --write", file=sys.stderr)
            return 1
    except (OSError, AttributeError, KeyError, TypeError, ValueError) as exc:
        print(f"gen-harness-parity: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
