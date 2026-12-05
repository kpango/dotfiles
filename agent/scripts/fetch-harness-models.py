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
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

TIMEOUT_S = 30
EFFORT_SUFFIX = re.compile(r"-(minimal|low|medium|high|xhigh|max)$")
TABLE_SEPARATOR_RE = re.compile(r"^[\s\-=_─━═+|├┼┤┬┴┌┐└┘]+$")

DANGEROUS_ENV_VARS = frozenset({
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "PYTHONHOME",
    "PYTHONUSERBASE",
    "PYTHONINSPECT",
    "PYTHONEXECUTABLE",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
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


def fetch_one(cli: str, runner=subprocess.run) -> dict:
    argv, parse = CLIS[cli]
    child_env = sanitized_env()
    try:
        try:
            proc = runner(argv, capture_output=True, text=True, timeout=TIMEOUT_S, check=False, env=child_env)
        except TypeError:
            if runner is subprocess.run:
                raise
            proc = runner(argv, capture_output=True, text=True, timeout=TIMEOUT_S, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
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


def _fsync_dir(dir_path: Path) -> None:
    try:
        dfd = os.open(dir_path, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(dfd)
    except OSError:
        pass
    finally:
        os.close(dfd)


def write_cache(directory: Path, cli: str, result: dict) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    record = {"cli": cli, "fetched_at": time.time(), **result}
    payload = json.dumps(record, indent=2) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=f".{cli}.{os.getpid()}.", suffix=".tmp", dir=directory)
    tmp = Path(tmp_name)
    try:
        os.fchmod(fd, 0o644)
        with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
            fd = -1
            tmp_file.write(payload)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
        os.replace(tmp, directory / f"{cli}.json")  # atomic: concurrent subagent spawns share this file
        _fsync_dir(directory)
    finally:
        if fd >= 0:
            os.close(fd)
        tmp.unlink(missing_ok=True)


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
    print(json.dumps(summary))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
