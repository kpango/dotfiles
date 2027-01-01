#!/usr/bin/env bash
# Deterministic pre-write guard for swarm-memory-sync.
# supermemory.sh was retired in M1 (4-harness migration); search covers the shared
# pi/claude/agy store (SWARM_MEMORY_DIR: ~/.agent/memory, then the legacy
# $CLAUDE_MEMORY_DIR -> $AGY_MEMORY_DIR -> ~/.gemini/memory -> ~/.claude/memory order as a
# fallback; the first directory holding at least one *.md wins, so an empty store created
# early does not hide a populated legacy one), legacy Claude per-project memory
# (~/.claude/projects/*/memory/*.md) and Hermes memory (~/.hermes/memories/*.md),
# and prints structured JSON results.
#
# Usage:
#   memory-guard.sh [--] <keyword> [<keyword> ...]
#     Searches local Claude/Hermes memory files for matching lines and outputs
#     {"results": [...], "backend": "local-memory"}.
#   memory-guard.sh --ingest <file>
#   memory-guard.sh --status <id>
#     Returns retirement notice (exit 1): supermemory was retired in M1.
set -euo pipefail

usage() {
  echo "usage: memory-guard.sh [--] <keyword> [<keyword> ...]" >&2
  echo "       memory-guard.sh --ingest <file>" >&2
  echo "       memory-guard.sh --status <id>" >&2
}

if [ "$#" -eq 0 ]; then
  usage
  exit 1
fi

case "$1" in
  --ingest|--status)
    echo "memory-guard.sh: supermemory was retired in M1; update native Claude auto-memory or Hermes memory directly" >&2
    exit 1
    ;;
  --record)
    echo "memory-guard.sh: --record has been removed" >&2
    exit 1
    ;;
  --)
    shift
    ;;
  -*)
    echo "memory-guard.sh: unknown option: $1" >&2
    usage
    exit 1
    ;;
  *)
    ;;
esac

if [ "$#" -eq 0 ]; then
  usage
  exit 1
fi

env \
  -u PYTHONPATH -u PYTHONHOME -u PYTHONSTARTUP -u PYTHONINSPECT \
  -u PYTHONUSERBASE -u PYTHONWARNINGS -u PYTHONDEBUG \
  -u LD_PRELOAD -u LD_LIBRARY_PATH \
  python3 -I -B - "$@" <<'PY'
import glob
import json
import os
import stat
import sys

MAX_FILE_BYTES = 512 * 1024
MAX_LINE_CHARS = 500
MAX_MATCHES_PER_FILE = 5
MAX_RESULTS = 10

OPEN_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)

keywords = [k.lower() for k in sys.argv[1:] if k]
home = os.path.expanduser("~")
home_real = os.path.realpath(home)


def is_within(root_real: str, path_real: str, *, allow_equal: bool = True) -> bool:
    try:
        if os.path.commonpath([root_real, path_real]) != root_real:
            return False
    except ValueError:
        return False
    return allow_equal or path_real != root_real


def validate_default_dir(path: str):
    if not path or "\x00" in path:
        return None
    if not os.path.isdir(path):
        return None
    real = os.path.realpath(path)
    if not os.path.isdir(real):
        return None
    if not is_within(home_real, real, allow_equal=False):
        return None
    return path, real


def validate_env_dir(raw: str):
    if not raw or "\x00" in raw or not os.path.isabs(raw):
        return None
    if ".." in raw.split("/"):
        return None
    if not os.path.isdir(raw):
        return None
    real = os.path.realpath(raw)
    if not os.path.isdir(real):
        return None
    return raw, real


def has_valid_md(dir_path: str, root_real: str) -> bool:
    for path in sorted(glob.glob(os.path.join(glob.escape(dir_path), "*.md"))):
        real_parent = os.path.realpath(os.path.dirname(path))
        if not is_within(root_real, real_parent, allow_equal=True):
            continue
        try:
            fd = os.open(path, OPEN_FLAGS)
        except OSError:
            continue
        try:
            if stat.S_ISREG(os.fstat(fd).st_mode):
                return True
        except OSError:
            continue
        finally:
            os.close(fd)
    return False


# SWARM_MEMORY_DIR resolution order (agent/SWARM.md 9.5): the first directory that holds at
# least one regular non-symlink *.md wins. An empty directory is skipped (e.g. a store created
# by a container run before any memory was written must not shadow a populated legacy directory).
# Canonical root symlinks (e.g. ~/.claude/memory -> ../.agent/memory) are permitted when their
# realpath resolves inside $HOME, while leaf *.md files are strictly opened with O_NOFOLLOW.
candidate_specs = [
    ("default", os.path.join(home, ".agent", "memory")),
    ("env", os.environ.get("CLAUDE_MEMORY_DIR", "")),
    ("env", os.environ.get("AGY_MEMORY_DIR", "")),
    ("default", os.path.join(home, ".gemini", "memory")),
    ("default", os.path.join(home, ".claude", "memory")),
]

memory_dir = ""
memory_dir_real = ""
for kind, raw_dir in candidate_specs:
    validated = validate_default_dir(raw_dir) if kind == "default" else validate_env_dir(raw_dir)
    if validated is None:
        continue
    cand_path, cand_real = validated
    if has_valid_md(cand_path, cand_real):
        memory_dir, memory_dir_real = cand_path, cand_real
        break

search_scopes = []
if memory_dir:
    search_scopes.append((memory_dir_real, os.path.join(glob.escape(memory_dir), "*.md")))

claude_projects = validate_default_dir(os.path.join(home, ".claude", "projects"))
if claude_projects is not None:
    search_scopes.append(
        (
            claude_projects[1],
            os.path.join(glob.escape(home), ".claude", "projects", "*", "memory", "*.md"),
        )
    )

hermes_memories = validate_default_dir(os.path.join(home, ".hermes", "memories"))
if hermes_memories is not None:
    search_scopes.append(
        (
            hermes_memories[1],
            os.path.join(glob.escape(home), ".hermes", "memories", "*.md"),
        )
    )

results = []
seen = set()
for root_real, pat in search_scopes:
    for path in sorted(glob.glob(pat)):
        real_parent = os.path.realpath(os.path.dirname(path))
        if not is_within(root_real, real_parent, allow_equal=True):
            continue
        try:
            fd = os.open(path, OPEN_FLAGS)
        except OSError:
            continue
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                continue
            inode_key = (st.st_dev, st.st_ino)
            if inode_key in seen:
                continue
            seen.add(inode_key)
            chunks = []
            rem = MAX_FILE_BYTES
            while rem > 0:
                chunk = os.read(fd, min(65536, rem))
                if not chunk:
                    break
                chunks.append(chunk)
                rem -= len(chunk)
            raw = b"".join(chunks)
        except OSError:
            continue
        finally:
            os.close(fd)
        lines = raw.decode("utf-8", errors="replace").splitlines()
        matches = [
            {"line": idx, "text": line[:MAX_LINE_CHARS]}
            for idx, line in enumerate(lines, 1)
            if any(kw in line.lower() for kw in keywords)
        ]
        if matches:
            results.append({"path": path, "matches": matches[:MAX_MATCHES_PER_FILE]})
            if len(results) >= MAX_RESULTS:
                break
    if len(results) >= MAX_RESULTS:
        break

print(json.dumps({"results": results, "backend": "local-memory"}, ensure_ascii=False))
PY
