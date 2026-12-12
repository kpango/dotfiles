#!/usr/bin/env bash
# 現在のリポジトリの canonical root path を解決する。worktree 内から呼ばれても main repo root を
# 返す（mission-init.sh 等が使う `git rev-parse --show-toplevel` はworktree内ではworktree自身の
# rootを返してしまうため、swarm-loop/SKILL.md Phase 0 と同じ `git rev-parse --git-common-dir` から
# 算出する — worktree の .git はファイルで、main repo の .git ディレクトリを指す common-dir を持つ）。
#
# 重要（過剰な期待を防ぐ）: ListAgents/SendMessage はモデル専用ツールであり、シェルスクリプトから
# 直接呼び出すことはできない。本スクリプトの役割はそれらの呼び出しの前段として必要となる「自リポジトリの
# canonical repo path 解決」および任意の `--match <candidate-dir>` による決定論的パス包含判定に留まる。
# usage:
#   list-siblings.sh
#   list-siblings.sh --match <candidate-dir>
set -euo pipefail

# shellcheck source-path=SCRIPTDIR
# shellcheck source=../../swarm-implement/scripts/swarm-common-lib.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../../swarm-implement/scripts/swarm-common-lib.sh"

usage() {
  printf 'usage: list-siblings.sh [--match <candidate-dir>]\n' >&2
  exit 1
}

mode="print"
candidate=""
if [ "$#" -eq 0 ]; then
  mode="print"
elif [ "$#" -eq 2 ] && [ "$1" = "--match" ]; then
  mode="match"
  candidate="$2"
else
  usage
fi

resolve_canonical_root() {
  local git_dir common_abs is_bare toplevel resolved
  git_dir=$(git rev-parse --git-common-dir 2>/dev/null) || return 1
  [ -n "$git_dir" ] || return 1
  common_abs=$(CDPATH='' cd -P -- "$git_dir" 2>/dev/null && pwd -P) || return 1
  is_bare=$(git rev-parse --is-bare-repository 2>/dev/null || true)
  # Submodule (.git/modules/<name>) や --separate-git-dir では common_abs の末尾が .git にならず、
  # dirname(common_abs) が .git/modules 等へ崩壊するため、物理 show-toplevel へフォールバックする。
  if [ "$is_bare" != "true" ] && [ "$(basename -- "$common_abs")" != ".git" ]; then
    toplevel=$(git rev-parse --show-toplevel 2>/dev/null) || return 1
    [ -n "$toplevel" ] || return 1
    resolved=$(CDPATH='' cd -P -- "$toplevel" 2>/dev/null && pwd -P) || return 1
  else
    resolved=$(swarm_canonical_root) || return 1
  fi
  printf '%s\n' "$resolved"
}

if ! root=$(resolve_canonical_root) || [ -z "$root" ]; then
  printf 'swarm-relay: not inside a git repository (cannot resolve canonical root)\n' >&2
  exit 1
fi

has_ctrl_bytes() {
  local LC_ALL=C
  [[ "$1" == *[[:cntrl:]]* ]]
}

if has_ctrl_bytes "$root"; then
  printf 'swarm-relay: canonical repo root contains control characters\n' >&2
  exit 1
fi

if [ "$mode" = "print" ]; then
  printf 'repo=%s\n' "$root"
  exit 0
fi

if [ -z "$candidate" ] || has_ctrl_bytes "$candidate"; then
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  printf 'swarm-relay: python3 is required for --match containment verification\n' >&2
  exit 1
fi

worktree_porcelain=$(git worktree list --porcelain 2>/dev/null || true)

printf '%s\n' "$worktree_porcelain" | env -u LD_PRELOAD -u LD_LIBRARY_PATH python3 -I -B -c '
import os, sys

root_arg = sys.argv[1]
cand_arg = sys.argv[2]

def has_forbidden(s: str) -> bool:
    for ch in s:
        cp = ord(ch)
        if cp <= 0x1F or 0x7F <= cp <= 0x9F:
            return True
        if cp in (0x061C, 0x200E, 0x200F, 0x2028, 0x2029):
            return True
        if 0x202A <= cp <= 0x202E or 0x2066 <= cp <= 0x2069:
            return True
    return False

if not root_arg or not cand_arg or has_forbidden(root_arg) or has_forbidden(cand_arg):
    sys.exit(1)

real_root = os.path.realpath(root_arg)
if not os.path.isabs(real_root) or not os.path.isdir(real_root):
    sys.exit(1)

root_slash = "/" if real_root == "/" else real_root + "/"
wt_prefix = root_slash + ".claude/worktrees/"

# Collect canonical worktree roots reported by git worktree list --porcelain.
worktrees = set()
for line in sys.stdin.read().splitlines():
    if line.startswith("worktree "):
        wt_path = line[len("worktree "):]
        if wt_path and not has_forbidden(wt_path):
            worktrees.add(os.path.realpath(wt_path))

# Walk candidate path component-by-component without lexical normpath collapse so that
# symlink escapes (including escape-and-bounce chains) inside real_root are detected.
raw_path = cand_arg if os.path.isabs(cand_arg) else os.path.join(os.getcwd(), cand_arg)
cur = "/"
for part in raw_path.split("/"):
    if not part or part == ".":
        continue
    if part == "..":
        cur = os.path.dirname(cur)
        continue
    nxt = os.path.join(cur, part)
    inside_root = (cur == real_root or cur.startswith(root_slash))
    if os.path.islink(nxt):
        resolved = os.path.realpath(nxt)
        if inside_root and not (resolved == real_root or resolved.startswith(root_slash)):
            sys.exit(1)
        cur = resolved
    else:
        cur = nxt

real_cand = os.path.realpath(cur)
if os.path.lexists(real_cand) and not os.path.isdir(real_cand):
    sys.exit(1)

if real_cand == real_root:
    sys.exit(0)
if real_cand.startswith(wt_prefix) and len(real_cand) > len(wt_prefix):
    sys.exit(0)
if real_cand in worktrees:
    sys.exit(0)
sys.exit(1)
' "$root" "$candidate"
