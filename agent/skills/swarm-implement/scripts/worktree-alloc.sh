#!/usr/bin/env bash
# タスク単位の独立 Git Worktree を <repo>/.claude/worktrees/ に割り当てる。
# usage: worktree-alloc.sh <task-slug> [base-ref=HEAD]
# stdout: 割り当てた worktree の絶対パス (これだけを後続処理に使う)
# shellcheck source-path=SCRIPTDIR
set -euo pipefail

scripts_dir="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=swarm-common-lib.sh
. "${scripts_dir}/swarm-common-lib.sh"
# shellcheck source=flock-guard-lib.sh
. "${scripts_dir}/flock-guard-lib.sh"

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: worktree-alloc.sh <task-slug> [base-ref]" >&2
  exit 1
fi

task="${1:?usage: worktree-alloc.sh <task-slug> [base-ref]}"
base="${2:-HEAD}"

case "$base" in
  "" | -*)
    echo "invalid base-ref: $base" >&2
    exit 1
    ;;
esac

case "$task" in
  "" | "." | ".." | ".git")
    echo "invalid task-slug: $task" >&2
    exit 1
    ;;
esac

slug=$(LC_ALL=C printf '%s' "$task" \
  | LC_ALL=C tr -c 'a-zA-Z0-9_-' '-' \
  | LC_ALL=C sed -E 's/-+/-/g; s/^-+//; s/-+$//' \
  | LC_ALL=C cut -c1-48 \
  | LC_ALL=C sed -E 's/-+$//')
if [ -z "$slug" ] || [ "$slug" = "." ] || [ "$slug" = ".." ] || [ "$slug" = ".git" ]; then
  echo "invalid task-slug: $task" >&2
  exit 1
fi

_rand_hex6() {
  local hex=""
  if [ -r /dev/urandom ] && command -v od >/dev/null 2>&1; then
    hex=$(LC_ALL=C od -An -N3 -tx1 /dev/urandom 2>/dev/null | LC_ALL=C tr -d ' \t\n\r') || hex=""
  fi
  if [[ ! "$hex" =~ ^[0-9a-fA-F]{6}$ ]]; then
    printf '%06x' $(( ((RANDOM << 8) ^ RANDOM) & 0xffffff ))
  else
    printf '%s' "$hex"
  fi
}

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

root=$(GIT_OPTIONAL_LOCKS=0 swarm_repo_root)
root_real=$(CDPATH='' cd -P -- "$root" && pwd -P)

base_sha=$(GIT_OPTIONAL_LOCKS=0 git -C "$root_real" rev-parse --verify --end-of-options "${base}^{commit}" 2>/dev/null) || {
  echo "invalid base-ref: $base" >&2
  exit 1
}

require_flock "worktree allocation"
lock_file=$(_repo_lock_file "$root_real") || {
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

claude_dir="${root_real}/.claude"
wt_base="${claude_dir}/worktrees"
if [ -L "$claude_dir" ] || [ -L "$wt_base" ]; then
  echo "refuse: symlink detected in worktree base path: $wt_base" >&2
  exit 1
fi
if [ -e "$claude_dir" ] && [ ! -d "$claude_dir" ]; then
  echo "refuse: non-directory at $claude_dir" >&2
  exit 1
fi
if [ -e "$wt_base" ] && [ ! -d "$wt_base" ]; then
  echo "refuse: non-directory at $wt_base" >&2
  exit 1
fi

mkdir -p -- "$wt_base"
if [ -L "$claude_dir" ] || [ -L "$wt_base" ] || [ ! -d "$wt_base" ]; then
  echo "refuse: symlink or invalid worktree base path after mkdir: $wt_base" >&2
  exit 1
fi
wt_base_real=$(CDPATH='' cd -P -- "$wt_base" && pwd -P)
if [ "$wt_base_real" != "${root_real}/.claude/worktrees" ]; then
  echo "refuse: canonical worktree base mismatch: $wt_base_real" >&2
  exit 1
fi

wt=""
branch=""
attempt=0
while [ "$attempt" -lt 8 ]; do
  suffix="$(date +%Y%m%d-%H%M%S)-$$-$(_rand_hex6)"
  cand_wt="${wt_base_real}/${slug}-${suffix}"
  cand_branch="swarm/${slug}-${suffix}"
  if GIT_OPTIONAL_LOCKS=0 git check-ref-format "refs/heads/${cand_branch}" >/dev/null 2>&1 &&
     [ ! -e "$cand_wt" ] && [ ! -L "$cand_wt" ] &&
     ! GIT_OPTIONAL_LOCKS=0 git -C "$root_real" show-ref --verify --quiet -- "refs/heads/${cand_branch}"; then
    wt="$cand_wt"
    branch="$cand_branch"
    break
  fi
  attempt=$((attempt + 1))
done
if [ -z "$wt" ] || [ -z "$branch" ]; then
  echo "failed to allocate unique worktree/branch for slug: $slug" >&2
  exit 1
fi

git -C "$root_real" worktree add -b "$branch" -- "$wt" "$base_sha" >/dev/null

printf '%s\n' "$wt"
