#!/usr/bin/env python3
"""Fetch the model lists that harness CLIs report, cache them for this run.

Usage: fetch-harness-models.py {pi,agy} [...]

Writes <cache>/<cli>.json as {"cli", "status", "fetched_at", "models", "reason"?}.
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
import os
import re
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

TIMEOUT_S = 30
MAX_OUTPUT_BYTES = 2 * 1024 * 1024
EFFORT_SUFFIX = re.compile(r"-(minimal|low|medium|high|xhigh|max)$")
TABLE_SEPARATOR_RE = re.compile(r"^[\s\-=_─━═+|├┼┤┬┴┌┐└┘]+$")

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


def sanitized_env(env=None) -> dict[str, str]:
    src = os.environ if env is None else env
    return {k: v for k, v in src.items() if k not in DANGEROUS_ENV_VARS}


def parse_pi(stdout: str) -> list[str]:
    """Parse `pi --list-models --no-extensions` tabular output (`provider  model  context  ...`)."""
    out = set()
    for line in stdout.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("Warning:") or TABLE_SEPARATOR_RE.fullmatch(stripped):
            continue
        cols = stripped.split()
        if len(cols) < 2 or cols[0].lower() == "provider":
            continue
        out.add(f"{cols[0]}/{cols[1]}")
    return sorted(out)


def parse_agy(stdout: str) -> list[str]:
    out = set()
    for line in stdout.splitlines():
        # Table rows are "<id>\t<display name>"; anything else (e.g. "Fetching ...") is noise.
        if "\t" not in line:
            continue
        model_id = line.split("\t", 1)[0].strip()
        if not model_id or "orchestrator" in model_id:
            continue
        out.add(f"antigravity-cli/{EFFORT_SUFFIX.sub('', model_id)}")
    return sorted(out)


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


def _kill_process_group(proc: subprocess.Popen) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except OSError:
        try:
            proc.kill()
        except OSError:
            pass


def _drain_nonblocking(fd: int, chunks: list[bytes], total: int, max_bytes: int) -> tuple[int, bool, bool]:
    """Drain currently buffered bytes from a non-blocking fd.

    Returns (new_total, reached_eof, overflowed).
    """
    while True:
        try:
            data = os.read(fd, min(65536, max_bytes - total + 1))
        except BlockingIOError:
            return total, False, False
        if not data:
            return total, True, False
        total += len(data)
        if total > max_bytes:
            return total, False, True
        chunks.append(data)


def _run_bounded(
    argv: list[str],
    child_env: dict[str, str],
    *,
    timeout_s: float = TIMEOUT_S,
    max_bytes: int = MAX_OUTPUT_BYTES,
) -> subprocess.CompletedProcess[str]:
    resolved = shutil.which(argv[0], path=child_env.get("PATH"))
    if not resolved:
        raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), argv[0])
    cmd = [resolved, *argv[1:]]
    deadline = time.monotonic() + timeout_s
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=child_env,
        close_fds=True,
        start_new_session=True,
    )
    chunks: list[bytes] = []
    total = 0
    overflow = False
    timed_out = False
    assert proc.stdout is not None
    stdout_fd = proc.stdout.fileno()
    os.set_blocking(stdout_fd, False)
    sel = selectors.DefaultSelector()
    try:
        sel.register(stdout_fd, selectors.EVENT_READ)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                timed_out = True
                _kill_process_group(proc)
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
                raise subprocess.TimeoutExpired(cmd, timeout_s)
            events = sel.select(timeout=min(remaining, 0.25))
            if not events:
                if proc.poll() is not None:
                    total, _, overflow = _drain_nonblocking(stdout_fd, chunks, total, max_bytes)
                    break
                continue
            total, eof, overflow = _drain_nonblocking(stdout_fd, chunks, total, max_bytes)
            if overflow:
                _kill_process_group(proc)
                break
            if eof:
                break
            if proc.poll() is not None:
                break
    finally:
        sel.close()
        try:
            proc.stdout.close()
        except OSError:
            pass
        if proc.poll() is None:
            if overflow or timed_out:
                _kill_process_group(proc)
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
            else:
                remaining = max(0.0, deadline - time.monotonic())
                try:
                    proc.wait(timeout=remaining)
                except subprocess.TimeoutExpired:
                    _kill_process_group(proc)
                    try:
                        proc.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        pass
                    raise subprocess.TimeoutExpired(cmd, timeout_s)
        elif overflow or timed_out:
            _kill_process_group(proc)
    if overflow:
        raise ValueError(f"output exceeds {max_bytes} bytes")
    stdout_text = b"".join(chunks).decode("utf-8", errors="replace")
    return subprocess.CompletedProcess(cmd, proc.returncode, stdout=stdout_text, stderr="")


def fetch_one(cli: str, runner=subprocess.run) -> dict:
    argv, parse = CLIS[cli]
    child_env = sanitized_env()
    try:
        if runner is subprocess.run:
            proc = _run_bounded(argv, child_env, timeout_s=TIMEOUT_S, max_bytes=MAX_OUTPUT_BYTES)
        else:
            try:
                proc = runner(argv, capture_output=True, text=True, timeout=TIMEOUT_S, check=False, env=child_env)
            except TypeError:
                proc = runner(argv, capture_output=True, text=True, timeout=TIMEOUT_S, check=False)
    except (OSError, subprocess.TimeoutExpired, ValueError) as exc:
        return _unavailable(f"{type(exc).__name__}: {exc}")
    if proc.returncode != 0:
        return _unavailable(f"exit {proc.returncode}")
    try:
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


def main(argv: list[str]) -> int:
    unknown = [c for c in argv if c not in CLIS]
    if not argv or unknown:
        sys.stderr.write(f"usage: fetch-harness-models.py {{{','.join(CLIS)}}} [...] (unknown: {unknown})\n")
        return 2
    directory = cache_dir()
    if len(argv) > 1:
        unique_clis = list(dict.fromkeys(argv))
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(unique_clis)) as pool:
            future_map = {cli: pool.submit(fetch_one, cli) for cli in unique_clis}
            results = {cli: future_map[cli].result() for cli in unique_clis}
    else:
        results = {argv[0]: fetch_one(argv[0])}

    summary = {}
    for cli in argv:
        result = results[cli]
        write_cache(directory, cli, result)
        summary[cli] = {"status": result["status"], "count": len(result["models"])}
        if result["status"] != "ok":
            sys.stderr.write(f"fetch-harness-models: {cli} unavailable: {result['reason']}\n")
    print(json.dumps(summary, allow_nan=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
