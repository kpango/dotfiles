#!/usr/bin/env bash
# worktree-alloc.sh で割り当てた worktree を回収する。ブランチはデフォルトで保持。
# usage: worktree-release.sh <worktree-path> [--delete-branch]
# shellcheck source-path=SCRIPTDIR
set -euo pipefail

scripts_dir="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=swarm-common-lib.sh
. "${scripts_dir}/swarm-common-lib.sh"
# shellcheck source=flock-guard-lib.sh
. "${scripts_dir}/flock-guard-lib.sh"

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: worktree-release.sh <worktree-path> [--delete-branch]" >&2
  exit 1
fi

wt="${1:-}"
opt="${2:-}"

if [ -n "$opt" ] && [ "$opt" != "--delete-branch" ]; then
  echo "usage: worktree-release.sh <worktree-path> [--delete-branch]" >&2
  exit 1
fi

case "$wt" in
  "" | -*)
    echo "refuse: invalid worktree path: $wt" >&2
    exit 1
    ;;
esac

wt_trimmed="$wt"
while [[ "$wt_trimmed" == */ && "$wt_trimmed" != "/" ]]; do
  wt_trimmed="${wt_trimmed%/}"
done

if [ -z "$wt_trimmed" ] || [ "$wt_trimmed" = "/" ]; then
  echo "refuse: invalid worktree path: $wt" >&2
  exit 1
fi

wt_leaf="${wt_trimmed##*/}"
case "$wt_leaf" in
  "" | "." | ".." | ".git")
    echo "refuse: reserved worktree leaf name: $wt" >&2
    exit 1
    ;;
esac

if [ -L "$wt_trimmed" ] || [ ! -d "$wt_trimmed" ]; then
  echo "refuse: worktree path must be a non-symlink directory: $wt" >&2
  exit 1
fi

if [[ "$wt_trimmed" == */* ]]; then
  lex_wt_dir="${wt_trimmed%/*}"
  [ -n "$lex_wt_dir" ] || lex_wt_dir="/"
else
  lex_wt_dir="."
fi
if [ -L "$lex_wt_dir" ] || [ ! -d "$lex_wt_dir" ]; then
  echo "refuse: symlink or invalid worktrees parent dir: $lex_wt_dir" >&2
  exit 1
fi
if [[ "$lex_wt_dir" == */* ]]; then
  lex_claude_dir="${lex_wt_dir%/*}"
  [ -n "$lex_claude_dir" ] || lex_claude_dir="/"
else
  lex_claude_dir=".."
fi
if [ -L "$lex_claude_dir" ]; then
  echo "refuse: symlink .claude directory: $lex_claude_dir" >&2
  exit 1
fi

wt_real=$(CDPATH='' cd -P -- "$wt_trimmed" 2>/dev/null && pwd -P) || {
  echo "refuse: failed to canonicalize worktree path: $wt" >&2
  exit 1
}
lex_wt_dir_real=$(CDPATH='' cd -P -- "$lex_wt_dir" 2>/dev/null && pwd -P) || {
  echo "refuse: failed to canonicalize worktrees parent dir: $lex_wt_dir" >&2
  exit 1
}

wt_dir_real=$(dirname -- "$wt_real")
wt_base_name=$(basename -- "$wt_real")
case "$wt_base_name" in
  "" | "." | ".." | ".git")
    echo "refuse: reserved canonical worktree name: $wt_real" >&2
    exit 1
    ;;
esac

if [ "$wt_dir_real" != "$lex_wt_dir_real" ] || [ "$(basename -- "$wt_dir_real")" != "worktrees" ]; then
  echo "refuse: $wt_real is not a direct child of .claude/worktrees/" >&2
  exit 1
fi

claude_dir_real=$(dirname -- "$wt_dir_real")
if [ "$(basename -- "$claude_dir_real")" != ".claude" ] || [ -L "$claude_dir_real" ] || [ -L "$wt_dir_real" ] || [ -L "$wt_real" ]; then
  echo "refuse: $wt_real is not under a non-symlink .claude/worktrees/" >&2
  exit 1
fi

parent_root=$(dirname -- "$claude_dir_real")
if [ -z "$parent_root" ] || [ "$parent_root" = "/" ] || [ ! -d "$parent_root" ]; then
  echo "refuse: invalid parent repository root for $wt_real" >&2
  exit 1
fi

_repo_lock_file() { # <git_ctx>
  local ctx="$1" common_dir common_real state_dir lock_dir repo_hash
  common_dir=$(GIT_OPTIONAL_LOCKS=0 git -C "$ctx" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
  [ -n "$common_dir" ] || return 1
  common_real=$(CDPATH='' cd -P -- "$common_dir" 2>/dev/null && pwd -P) || return 1
  state_dir=$(swarm_state_dir) || return 1
  lock_dir="${state_dir}/locks"
  if [ -L "$state_dir" ] || [ -L "$lock_dir" ]; then
    return 1
  fi
  ( umask 077 && mkdir -p -- "$lock_dir" ) || return 1
  if [ -L "$state_dir" ] || [ ! -d "$state_dir" ] || [ -L "$lock_dir" ] || [ ! -d "$lock_dir" ]; then
    return 1
  fi
  chmod 0700 -- "$lock_dir" 2>/dev/null || true

  if command -v sha256sum >/dev/null 2>&1; then
    repo_hash=$(printf '%s' "$common_real" | sha256sum | LC_ALL=C cut -c1-16)
  elif command -v shasum >/dev/null 2>&1; then
    repo_hash=$(printf '%s' "$common_real" | shasum -a 256 | LC_ALL=C cut -c1-16)
  elif command -v cksum >/dev/null 2>&1; then
    repo_hash=$(printf '%s' "$common_real" | cksum | awk '{printf "%016x", $1}')
  else
    return 1
  fi
  [ -n "$repo_hash" ] || return 1
  printf '%s/worktree-%s.lock' "$lock_dir" "$repo_hash"
}

if ! GIT_OPTIONAL_LOCKS=0 git -C "$parent_root" rev-parse --path-format=absolute --git-common-dir >/dev/null 2>&1; then
  echo "refuse: parent directory is not a git repository: $parent_root" >&2
  exit 1
fi

require_flock "worktree release"
lock_file=$(_repo_lock_file "$parent_root") || {
  echo "failed to resolve worktree lockfile" >&2
  exit 1
}

_acquire_lock() { # <fd_var> <lockfile>
  local var="$1" lfile="$2" saved_err="" rc=0
  exec {saved_err}>&2
  flock_acquire_fd "$var" "$lfile" || rc=$?
  exec 2>&"${saved_err}" {saved_err}>&-
  return "$rc"
}

_release_lock() { # <fd_var>
  local var="$1" saved_err=""
  exec {saved_err}>&2
  flock_release_fd "$var" 2>/dev/null || true
  exec 2>&"${saved_err}" {saved_err}>&-
}

lock_fd=""
cleanup() {
  if [ -n "${lock_fd:-}" ]; then
    _release_lock lock_fd
  fi
}
trap cleanup EXIT

lock_rc=0
_acquire_lock lock_fd "$lock_file" || lock_rc=$?
if [ "$lock_rc" -ne 0 ]; then
  echo "failed to acquire worktree lock (rc=$lock_rc): $lock_file" >&2
  exit "$lock_rc"
fi

# Verify $wt_real is a registered linked worktree (not main) and has no nested child worktrees.
found_wt=0
is_main_wt=0
branch=""
main_branch=""
nested_children=()

cur_idx=-1
cur_path=""
cur_real=""
cur_is_target=0
wt_fd=""
wt_pid=""
wt_rc=0

exec {wt_fd}< <(GIT_OPTIONAL_LOCKS=0 git -C "$parent_root" worktree list --porcelain -z)
wt_pid=$!
while IFS= read -r -d '' line <&"$wt_fd"; do
  if [ -z "$line" ]; then
    cur_path=""
    cur_real=""
    cur_is_target=0
    continue
  fi
  case "$line" in
    "worktree "*)
      cur_idx=$((cur_idx + 1))
      cur_path="${line#worktree }"
      if [ -d "$cur_path" ]; then
        cur_real=$(CDPATH='' cd -P -- "$cur_path" 2>/dev/null && pwd -P) || cur_real="$cur_path"
      else
        cur_real="$cur_path"
      fi
      cur_is_target=0
      if [ "$cur_real" = "$wt_real" ]; then
        if [ "$cur_idx" -eq 0 ]; then
          is_main_wt=1
        else
          found_wt=1
          cur_is_target=1
        fi
      elif [[ "$cur_real" == "${wt_real}/"* ]] || [[ "$cur_path" == "${wt_real}/"* ]]; then
        nested_children+=("$cur_real")
      fi
      ;;
    "branch refs/heads/"*)
      br="${line#branch refs/heads/}"
      if [ "$cur_idx" -eq 0 ]; then
        main_branch="$br"
      fi
      if [ "$cur_is_target" -eq 1 ]; then
        branch="$br"
      fi
      ;;
  esac
done
exec {wt_fd}<&-
wait "$wt_pid" || wt_rc=$?
if [ "$wt_rc" -ne 0 ]; then
  echo "git worktree list failed (rc=$wt_rc)" >&2
  exit "$wt_rc"
fi

if [ "$is_main_wt" -eq 1 ]; then
  echo "refuse: cannot release main worktree: $wt_real" >&2
  exit 1
fi
if [ "$found_wt" -ne 1 ]; then
  echo "refuse: $wt_real is not a registered linked worktree of $parent_root" >&2
  exit 1
fi
if [ "${#nested_children[@]}" -gt 0 ]; then
  echo "refuse: nested worktree(s) exist under $wt_real: ${nested_children[*]}" >&2
  exit 1
fi

if [ "$opt" = "--delete-branch" ] && [ -n "$branch" ]; then
  if ! GIT_OPTIONAL_LOCKS=0 git check-ref-format "refs/heads/${branch}" >/dev/null 2>&1; then
    echo "refuse: invalid branch refname: $branch" >&2
    exit 1
  fi
  if [ "$branch" = "main" ] || [ "$branch" = "master" ] || [ "$branch" = "develop" ] || { [ -n "$main_branch" ] && [ "$branch" = "$main_branch" ]; }; then
    echo "refuse: protected branch cannot be deleted: $branch" >&2
    exit 1
  fi
  case "$branch" in
    swarm/* | swarm-quick/* | swarm-interactive/* | swarm-mission/*) ;;
    *)
      echo "refuse: non-swarm branch cannot be deleted with --delete-branch: $branch" >&2
      exit 1
      ;;
  esac
fi

repo_root="$parent_root"
git -C "$repo_root" worktree remove --force -- "$wt_real"

if [ "$opt" = "--delete-branch" ] && [ -n "$branch" ]; then
  git -C "$repo_root" branch -D -- "$branch"
  echo "released: $wt_real (branch $branch deleted)"
else
  echo "released: $wt_real (branch $branch kept)"
fi
