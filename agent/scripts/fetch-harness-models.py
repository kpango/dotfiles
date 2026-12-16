#!/usr/bin/env python3
"""Fetch the model lists that harness CLIs report, cache them for this run.

Usage: fetch-harness-models.py [--timeout SECONDS] {pi,agy} [...]

Writes <cache>/<cli>.json as {"cli", "status", "fetched_at", "models", "reason"?}.
For agy, successful records also include "variants" and "efforts_by_model".
status is "ok" only when the CLI answered and its output parsed to a non-empty list.
Anything else rewrites the cache as "unavailable" with empty models, so a previous
run's list can never be reused as if it were fresh. Consumers fail closed on that.

Cache dir: $AGENT_MODEL_LIST_DIR, else $XDG_CACHE_HOME/agent-model-lists, else
~/.cache/agent-model-lists.

Model ids are provider-qualified: pi -> "provider/id" selectors (anthropic,
openai-codex, opencode-go, ollama), agy -> "antigravity-cli/<base id>".
Claude and Hermes have no verified list command, so they are not fetched here.
"""

import concurrent.futures
import errno
import fcntl
import json
import math
import os
import re
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

TIMEOUT_S = 30
MAX_OUTPUT_BYTES = 2 * 1024 * 1024
MAX_STDERR_BYTES = 16384
_STDERR_SNIPPET_CHARS = 240
EFFORT_ORDER = ("off", "none", "minimal", "low", "medium", "high", "xhigh", "max")
_EFFORT_RANK = {level: idx for idx, level in enumerate(EFFORT_ORDER)}
EFFORT_SUFFIX = re.compile(r"-(off|none|minimal|low|medium|high|xhigh|max)$", re.IGNORECASE)
INTRINSIC_MAX_MODEL_RE = re.compile(
    r"^(?:"
    r"gpt-[0-9]+(?:\.[0-9]+)*-codex-max"
    r"|qwen(?:[0-9]+(?:\.[0-9]+)*)?-max"
    r"|mistral(?:[0-9]+(?:\.[0-9]+)*)?-max"
    r"|ernie[a-z0-9._-]*-max"
    r"|doubao[a-z0-9._-]*-max"
    r"|glm[a-z0-9._-]*-max"
    r"|hunyuan[a-z0-9._-]*-max"
    r")$",
    re.IGNORECASE,
)
TABLE_SEPARATOR_RE = re.compile(r"^[\s\-=_─━═+|├┼┤┬┴┌┐└┘]+$")
_ANSI_ESCAPE_RE = re.compile(
    r"\x1b(?:"
    r"\[[0-?]*[ -/]*[@-~]"
    r"|\][^\x07\x1b]*(?:\x07|\x1b\\)"
    r"|[PX^_][^\x1b]*\x1b\\"
    r"|[@-Z\\-_]"
    r")"
    r"|\x9b[0-?]*[ -/]*[@-~]"
)
_CTRL_AND_WS_RE = re.compile(r"[\x00-\x1f\x7f]+|\s+")
PI_PROVIDER_RE = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")
PI_MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$")
PI_CONTEXT_COL_RE = re.compile(r"^(?:\d+(?:\.\d+)?[KMGkmg]?|-|n/?a|unknown)$", re.IGNORECASE)
_PI_MODEL_TRAILING_PUNCT = frozenset(".,:;!?")

_ACTIVE_PGIDS_LOCK = threading.Lock()
_ACTIVE_PGIDS: set[int] = set()
_SHUTDOWN_EVENT = threading.Event()
_INTERRUPTED_SIGNUM: int | None = None

_SAFE_TERMINAL_ENV = {
    "NO_COLOR": "1",
    "CLICOLOR": "0",
    "FORCE_COLOR": "0",
    "TERM": "dumb",
    "PAGER": "cat",
}

_IGNORABLE_FSYNC_ERRNOS = frozenset(
    e
    for e in (
        getattr(errno, "EINVAL", None),
        getattr(errno, "EROFS", None),
        getattr(errno, "EBADF", None),
        getattr(errno, "ENOTSUP", None),
        getattr(errno, "EOPNOTSUPP", None),
    )
    if e is not None
)

DANGEROUS_ENV_VARS = frozenset({
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "PYTHONHOME",
    "PYTHONUSERBASE",
    "PYTHONINSPECT",
    "PYTHONEXECUTABLE",
    "PYTHONBREAKPOINT",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "LD_DEBUG",
    "GCONV_PATH",
    "GLIBC_TUNABLES",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_EXTRA_CA_CERTS",
    "BUN_OPTIONS",
    "ELECTRON_RUN_AS_NODE",
    "BASH_ENV",
    "ENV",
    "SSL_CERT_FILE",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
})


class _InterruptedError(BaseException):
    def __init__(self, signum: int) -> None:
        self.signum = signum
        super().__init__(_signal_name(signum))


def _signal_name(signum: int) -> str:
    try:
        return signal.Signals(signum).name
    except ValueError:
        return f"SIG{signum}"


def _strip_ansi(text: str) -> str:
    return _ANSI_ESCAPE_RE.sub("", text)


def _sanitize_stderr_snippet(stderr: str | bytes | None, max_chars: int = _STDERR_SNIPPET_CHARS) -> str:
    if not stderr:
        return ""
    if isinstance(stderr, bytes):
        stderr = stderr.decode("utf-8", errors="replace")
    cleaned = _CTRL_AND_WS_RE.sub(" ", _strip_ansi(stderr)).strip()
    if len(cleaned) <= max_chars:
        return cleaned
    if max_chars <= 4:
        return cleaned[-max_chars:]
    return "... " + cleaned[-(max_chars - 4) :].lstrip()


def sanitized_env(env=None) -> dict[str, str]:
    src = os.environ if env is None else env
    cleaned = {k: v for k, v in src.items() if k not in DANGEROUS_ENV_VARS}
    cleaned.update(_SAFE_TERMINAL_ENV)
    return cleaned


def parse_pi(stdout: str) -> list[str]:
    """Parse `pi --list-models --no-extensions` tabular output (`provider  model  context  ...`)."""
    out = set()
    for line in stdout.splitlines():
        stripped = _strip_ansi(line).strip()
        if not stripped or TABLE_SEPARATOR_RE.fullmatch(stripped):
            continue
        cols = stripped.split()
        if len(cols) < 3 or cols[0].lower() == "provider":
            continue
        provider, model, context = cols[0], cols[1], cols[2]
        if not PI_PROVIDER_RE.fullmatch(provider):
            continue
        if not PI_MODEL_RE.fullmatch(model) or ".." in model or model[-1] in _PI_MODEL_TRAILING_PUNCT:
            continue
        if not PI_CONTEXT_COL_RE.fullmatch(context):
            continue
        out.add(f"{provider}/{model}")
    return sorted(out)


def parse_agy_detailed(stdout: str) -> dict:
    """Parse `agy models` rows, preserving intrinsic `-max` slugs and effort variants."""
    raw_ids: set[str] = set()
    for line in stdout.splitlines():
        cleaned = _strip_ansi(line)
        # Table rows are "<id>\t<display name>"; anything else (e.g. "Fetching ...") is noise.
        if "\t" not in cleaned:
            continue
        model_id = cleaned.split("\t", 1)[0].strip()
        if not model_id or "orchestrator" in model_id.lower():
            continue
        raw_ids.add(model_id)

    raw_lower = {r.lower() for r in raw_ids}
    non_max_effort_bases: set[str] = set()
    for raw_id in raw_ids:
        match = EFFORT_SUFFIX.search(raw_id)
        if match and match.group(1).lower() != "max":
            cand_base = raw_id[: match.start()]
            if cand_base:
                non_max_effort_bases.add(cand_base.lower())

    bases: set[str] = set()
    variants: set[str] = set()
    efforts_map: dict[str, set[str]] = {}
    for raw_id in raw_ids:
        match = EFFORT_SUFFIX.search(raw_id)
        base_id = raw_id
        effort: str | None = None
        if match:
            cand_base = raw_id[: match.start()]
            cand_effort = match.group(1).lower()
            if cand_base:
                if cand_effort == "max" and INTRINSIC_MAX_MODEL_RE.fullmatch(raw_id):
                    # Protect intrinsic -max model names unless both bare base and another effort sibling exist.
                    if cand_base.lower() in raw_lower and cand_base.lower() in non_max_effort_bases:
                        base_id = cand_base
                        effort = cand_effort
                else:
                    base_id = cand_base
                    effort = cand_effort
        qualified_base = f"antigravity-cli/{base_id}"
        bases.add(qualified_base)
        variants.add(f"antigravity-cli/{raw_id}")
        if effort is not None:
            efforts_map.setdefault(qualified_base, set()).add(effort)

    ordered_efforts_by_model = {
        base: sorted(efforts, key=lambda level: (_EFFORT_RANK.get(level, len(EFFORT_ORDER)), level))
        for base, efforts in sorted(efforts_map.items())
    }
    return {
        "models": sorted(bases),
        "variants": sorted(variants),
        "efforts_by_model": ordered_efforts_by_model,
    }


def parse_agy(stdout: str) -> list[str]:
    return parse_agy_detailed(stdout)["models"]


CLIS = {
    "pi": (["pi", "--list-models", "--no-extensions"], parse_pi),
    "agy": (["agy", "models"], parse_agy),
}


def cache_dir(env=os.environ) -> Path:
    if env.get("AGENT_MODEL_LIST_DIR"):
        return Path(env["AGENT_MODEL_LIST_DIR"])
    base = env.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(base) / "agent-model-lists"


def _unavailable(reason: str) -> dict:
    return {"status": "unavailable", "models": [], "reason": reason}


def _signal_pgid(pgid: int, sig: int) -> bool:
    try:
        os.killpg(pgid, sig)
        return True
    except OSError:
        return False


def _pgid_alive(pgid: int) -> bool:
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _terminate_process_group(proc: subprocess.Popen, *, grace_s: float = 0.5) -> None:
    pgid = proc.pid
    if not _signal_pgid(pgid, signal.SIGTERM) and proc.poll() is None:
        try:
            proc.terminate()
        except OSError:
            pass
    grace_deadline = time.monotonic() + max(0.0, grace_s)
    if proc.poll() is None:
        remaining = max(0.0, grace_deadline - time.monotonic())
        try:
            proc.wait(timeout=remaining)
        except subprocess.TimeoutExpired:
            pass
    while time.monotonic() < grace_deadline:
        if not _pgid_alive(pgid):
            break
        time.sleep(min(0.02, max(0.0, grace_deadline - time.monotonic())))
    if proc.poll() is None or _pgid_alive(pgid):
        if not _signal_pgid(pgid, signal.SIGKILL) and proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass
        if proc.poll() is None:
            try:
                proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                pass


def _terminate_all_active_pgids(*, grace_s: float = 0.25) -> None:
    with _ACTIVE_PGIDS_LOCK:
        pgids = list(_ACTIVE_PGIDS)
    if not pgids:
        return
    for pgid in pgids:
        _signal_pgid(pgid, signal.SIGTERM)
    deadline = time.monotonic() + max(0.0, grace_s)
    while time.monotonic() < deadline:
        if not any(_pgid_alive(pgid) for pgid in pgids):
            break
        time.sleep(min(0.02, max(0.0, deadline - time.monotonic())))
    for pgid in pgids:
        if _pgid_alive(pgid):
            _signal_pgid(pgid, signal.SIGKILL)


def _drain_nonblocking(fd: int, chunks: list[bytes], total: int, max_bytes: int) -> tuple[int, bool, bool]:
    """Drain currently buffered bytes from a non-blocking stdout fd.

    Returns (new_total, reached_eof, overflowed).
    """
    while True:
        try:
            data = os.read(fd, min(65536, max_bytes - total + 1))
        except BlockingIOError:
            return total, False, False
        except OSError:
            return total, True, False
        if not data:
            return total, True, False
        total += len(data)
        if total > max_bytes:
            return total, False, True
        chunks.append(data)


def _drain_stderr_tail(fd: int, tail: bytearray, max_bytes: int) -> bool:
    """Drain currently buffered bytes from a non-blocking stderr fd into a bounded rolling tail.

    Returns True on EOF or OSError (fd should be unregistered). Never overflows.
    """
    while True:
        try:
            data = os.read(fd, 65536)
        except BlockingIOError:
            return False
        except OSError:
            return True
        if not data:
            return True
        if max_bytes <= 0:
            continue
        if len(data) >= max_bytes:
            tail[:] = data[-max_bytes:]
        else:
            tail.extend(data)
            excess = len(tail) - max_bytes
            if excess > 0:
                del tail[:excess]


def _run_bounded(
    argv: list[str],
    child_env: dict[str, str],
    *,
    timeout_s: float = TIMEOUT_S,
    max_bytes: int = MAX_OUTPUT_BYTES,
    max_stderr_bytes: int = MAX_STDERR_BYTES,
) -> subprocess.CompletedProcess[str]:
    if _SHUTDOWN_EVENT.is_set():
        raise _InterruptedError(_INTERRUPTED_SIGNUM or signal.SIGTERM)
    resolved = shutil.which(argv[0], path=child_env.get("PATH"))
    if not resolved:
        raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), argv[0])
    cmd = [resolved, *argv[1:]]
    deadline = time.monotonic() + timeout_s
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=child_env,
        close_fds=True,
        start_new_session=True,
    )
    pgid = proc.pid
    with _ACTIVE_PGIDS_LOCK:
        _ACTIVE_PGIDS.add(pgid)
    stdout_chunks: list[bytes] = []
    stdout_total = 0
    stderr_tail = bytearray()
    overflow = False
    timed_out = False
    interrupted = False
    assert proc.stdout is not None and proc.stderr is not None
    stdout_fd = proc.stdout.fileno()
    stderr_fd = proc.stderr.fileno()
    os.set_blocking(stdout_fd, False)
    os.set_blocking(stderr_fd, False)
    sel = selectors.DefaultSelector()
    try:
        if _SHUTDOWN_EVENT.is_set():
            interrupted = True
            raise _InterruptedError(_INTERRUPTED_SIGNUM or signal.SIGTERM)
        sel.register(stdout_fd, selectors.EVENT_READ, data="stdout")
        sel.register(stderr_fd, selectors.EVENT_READ, data="stderr")
        while sel.get_map():
            if _SHUTDOWN_EVENT.is_set():
                interrupted = True
                raise _InterruptedError(_INTERRUPTED_SIGNUM or signal.SIGTERM)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                timed_out = True
                _terminate_process_group(proc)
                raise subprocess.TimeoutExpired(cmd, timeout_s)
            events = sel.select(timeout=min(remaining, 0.1))
            for key, _ in events:
                if key.data == "stdout":
                    stdout_total, eof, overflow = _drain_nonblocking(key.fd, stdout_chunks, stdout_total, max_bytes)
                    if overflow:
                        _terminate_process_group(proc)
                        break
                    if eof:
                        sel.unregister(key.fd)
                else:
                    eof = _drain_stderr_tail(key.fd, stderr_tail, max_stderr_bytes)
                    if eof:
                        sel.unregister(key.fd)
            if overflow:
                break
    finally:
        sel.close()
        for stream in (proc.stdout, proc.stderr):
            try:
                stream.close()
            except OSError:
                pass
        try:
            if overflow or timed_out or interrupted or _SHUTDOWN_EVENT.is_set():
                if proc.poll() is None or _pgid_alive(pgid):
                    _terminate_process_group(
                        proc,
                        grace_s=0.25 if (interrupted or _SHUTDOWN_EVENT.is_set()) else 0.5,
                    )
            elif proc.poll() is None:
                remaining = max(0.0, deadline - time.monotonic())
                try:
                    proc.wait(timeout=remaining)
                except subprocess.TimeoutExpired:
                    _terminate_process_group(proc)
                    raise subprocess.TimeoutExpired(cmd, timeout_s)
        finally:
            with _ACTIVE_PGIDS_LOCK:
                _ACTIVE_PGIDS.discard(pgid)
    if overflow:
        raise ValueError(f"output exceeds {max_bytes} bytes")
    stdout_text = b"".join(stdout_chunks).decode("utf-8", errors="replace")
    stderr_text = bytes(stderr_tail).decode("utf-8", errors="replace")
    return subprocess.CompletedProcess(cmd, proc.returncode, stdout=stdout_text, stderr=stderr_text)


def fetch_one(cli: str, runner=subprocess.run, timeout_s: float = TIMEOUT_S) -> dict:
    argv, parse = CLIS[cli]
    child_env = sanitized_env()
    try:
        if runner is subprocess.run:
            proc = _run_bounded(argv, child_env, timeout_s=timeout_s, max_bytes=MAX_OUTPUT_BYTES)
        else:
            try:
                proc = runner(argv, capture_output=True, text=True, timeout=timeout_s, check=False, env=child_env)
            except TypeError:
                proc = runner(argv, capture_output=True, text=True, timeout=timeout_s, check=False)
    except (OSError, subprocess.TimeoutExpired, ValueError) as exc:
        return _unavailable(f"{type(exc).__name__}: {exc}")
    if proc.returncode != 0:
        snippet = _sanitize_stderr_snippet(getattr(proc, "stderr", ""))
        reason = f"exit {proc.returncode}: {snippet}" if snippet else f"exit {proc.returncode}"
        return _unavailable(reason)
    try:
        if parse is parse_agy:
            detailed = parse_agy_detailed(proc.stdout)
            models = detailed["models"]
            if not models:
                return _unavailable("empty model list")
            return {
                "status": "ok",
                "models": models,
                "variants": detailed["variants"],
                "efforts_by_model": detailed["efforts_by_model"],
            }
        models = parse(proc.stdout)
    except (ValueError, KeyError, TypeError) as exc:
        return _unavailable(f"unparseable output: {exc}")
    if not models:
        return _unavailable("empty model list")
    return {"status": "ok", "models": models}


def _fsync_fd(dfd: int) -> None:
    try:
        os.fsync(dfd)
    except OSError as exc:
        if exc.errno not in _IGNORABLE_FSYNC_ERRNOS:
            raise


def _fsync_dir(dir_path: Path) -> None:
    flags = (
        os.O_RDONLY
        | getattr(os, "O_DIRECTORY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    dfd = os.open(dir_path, flags)
    try:
        _fsync_fd(dfd)
    finally:
        os.close(dfd)


def write_cache(directory: Path, cli: str, result: dict) -> None:
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    dir_flags = (
        os.O_RDONLY
        | getattr(os, "O_DIRECTORY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    dfd = os.open(directory, dir_flags)
    lock_fd = -1
    fd = -1
    tmp_name: str | None = None
    try:
        try:
            os.fchmod(dfd, 0o700)
        except OSError:
            pass
        lock_flags = (
            os.O_CREAT
            | os.O_RDWR
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_CLOEXEC", 0)
        )
        lock_fd = os.open(".fetch.lock", lock_flags, 0o600, dir_fd=dfd)
        if not stat.S_ISREG(os.fstat(lock_fd).st_mode):
            raise OSError(errno.EINVAL, f"lock path is not a regular file: {directory / '.fetch.lock'}")
        fcntl.flock(lock_fd, fcntl.LOCK_EX)

        target_name = f"{cli}.json"
        try:
            st = os.lstat(target_name, dir_fd=dfd)
            if stat.S_ISLNK(st.st_mode):
                raise OSError(errno.ELOOP, f"refusing to overwrite symlink: {directory / target_name}")
            if not stat.S_ISREG(st.st_mode):
                raise OSError(errno.EINVAL, f"refusing to overwrite non-regular file: {directory / target_name}")
        except FileNotFoundError:
            pass

        record = {"cli": cli, "fetched_at": time.time(), **result}
        payload = json.dumps(record, indent=2, allow_nan=False) + "\n"
        fd, tmp_full = tempfile.mkstemp(prefix=f".{cli}.{os.getpid()}.", suffix=".tmp", dir=directory)
        tmp_name = Path(tmp_full).name
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
            fd = -1
            tmp_file.write(payload)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
        os.replace(tmp_name, target_name, src_dir_fd=dfd, dst_dir_fd=dfd)  # atomic: concurrent subagent spawns share this file
        tmp_name = None
        _fsync_fd(dfd)
    except BaseException:
        if fd >= 0:
            os.close(fd)
        if tmp_name is not None:
            try:
                os.unlink(tmp_name, dir_fd=dfd)
            except FileNotFoundError:
                pass
        raise
    finally:
        if lock_fd >= 0:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
            finally:
                os.close(lock_fd)
        os.close(dfd)


def _parse_timeout(raw: str) -> float:
    try:
        val = float(raw)
    except ValueError as exc:
        raise ValueError(f"invalid --timeout value: {raw!r}") from exc
    if not math.isfinite(val) or val <= 0:
        raise ValueError(f"--timeout must be a positive finite number, got: {raw!r}")
    return val


def _parse_args(argv: list[str]) -> tuple[float, list[str]]:
    timeout_s = float(TIMEOUT_S)
    clis: list[str] = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--timeout":
            if i + 1 >= len(argv):
                raise ValueError("--timeout requires a value")
            timeout_s = _parse_timeout(argv[i + 1])
            i += 2
            continue
        if arg.startswith("--timeout="):
            timeout_s = _parse_timeout(arg.split("=", 1)[1])
            i += 1
            continue
        if arg == "--":
            clis.extend(argv[i + 1 :])
            break
        if arg.startswith("-"):
            raise ValueError(f"unknown option: {arg}")
        clis.append(arg)
        i += 1
    unknown = [c for c in clis if c not in CLIS]
    if not clis or unknown:
        raise ValueError(f"unknown: {unknown}")
    return timeout_s, clis


def main(argv: list[str]) -> int:
    global _INTERRUPTED_SIGNUM
    try:
        timeout_s, clis = _parse_args(argv)
    except ValueError as exc:
        sys.stderr.write(
            f"usage: fetch-harness-models.py [--timeout SECONDS] {{{','.join(CLIS)}}} [...] ({exc})\n"
        )
        return 2

    unique_clis = list(dict.fromkeys(clis))
    directory = cache_dir()
    results: dict[str, dict] = {}
    written: set[str] = set()
    interrupted_signum: int | None = None
    raised_interrupt = False
    is_main_thread = threading.current_thread() is threading.main_thread()
    prev_handlers: dict[int, object] = {}
    pool: concurrent.futures.ThreadPoolExecutor | None = None
    future_to_cli: dict[concurrent.futures.Future[dict], str] = {}

    _SHUTDOWN_EVENT.clear()
    _INTERRUPTED_SIGNUM = None

    def _handle_signal(signum: int, _frame) -> None:
        nonlocal interrupted_signum, raised_interrupt
        global _INTERRUPTED_SIGNUM
        if interrupted_signum is None:
            interrupted_signum = signum
            _INTERRUPTED_SIGNUM = signum
        _SHUTDOWN_EVENT.set()
        if not raised_interrupt:
            raised_interrupt = True
            raise _InterruptedError(signum)

    if is_main_thread:
        for sig in (signal.SIGTERM, signal.SIGINT):
            prev_handlers[sig] = signal.getsignal(sig)
            signal.signal(sig, _handle_signal)

    try:
        if len(unique_clis) > 1:
            pool = concurrent.futures.ThreadPoolExecutor(max_workers=len(unique_clis))
            future_to_cli = {pool.submit(fetch_one, cli, timeout_s=timeout_s): cli for cli in unique_clis}
            for future in concurrent.futures.as_completed(future_to_cli):
                cli = future_to_cli[future]
                try:
                    results[cli] = future.result()
                except _InterruptedError:
                    raise
                except Exception as exc:
                    results[cli] = _unavailable(f"{type(exc).__name__}: {exc}")
            pool.shutdown(wait=True)
            pool = None
        else:
            cli = unique_clis[0]
            try:
                results[cli] = fetch_one(cli, timeout_s=timeout_s)
            except _InterruptedError:
                raise
            except Exception as exc:
                results[cli] = _unavailable(f"{type(exc).__name__}: {exc}")

        summary = {}
        for cli in unique_clis:
            result = results[cli]
            write_cache(directory, cli, result)
            written.add(cli)
            summary[cli] = {"status": result["status"], "count": len(result["models"])}
            if result["status"] != "ok":
                sys.stderr.write(f"fetch-harness-models: {cli} unavailable: {result['reason']}\n")
        print(json.dumps(summary, allow_nan=False))
        return 0
    except _InterruptedError as exc:
        sig = interrupted_signum if interrupted_signum is not None else exc.signum
        sig_name = _signal_name(sig)
        _SHUTDOWN_EVENT.set()
        if future_to_cli:
            for future, cli in future_to_cli.items():
                if future.done() and not future.cancelled() and cli not in results:
                    try:
                        res = future.result()
                        if isinstance(res, dict) and res.get("status") == "ok":
                            results[cli] = res
                    except BaseException:
                        pass
                else:
                    future.cancel()
        _terminate_all_active_pgids(grace_s=0.25)
        if pool is not None:
            pending = [f for f in future_to_cli if not f.done()]
            if pending:
                concurrent.futures.wait(pending, timeout=0.3)
            pool.shutdown(wait=False, cancel_futures=True)
            pool = None
        tombstone_reason = f"interrupted: {sig_name}"
        for cli in unique_clis:
            if cli in written:
                continue
            res = results.get(cli)
            record = res if (isinstance(res, dict) and res.get("status") == "ok") else _unavailable(tombstone_reason)
            try:
                write_cache(directory, cli, record)
                written.add(cli)
            except OSError as write_exc:
                sys.stderr.write(f"fetch-harness-models: failed writing tombstone for {cli}: {write_exc}\n")
        sys.stderr.write(f"fetch-harness-models: {tombstone_reason}\n")
        return 128 + sig
    finally:
        if pool is not None:
            pool.shutdown(wait=False, cancel_futures=True)
        if is_main_thread:
            for sig, handler in prev_handlers.items():
                signal.signal(sig, handler)
        _SHUTDOWN_EVENT.clear()
        _INTERRUPTED_SIGNUM = None


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
