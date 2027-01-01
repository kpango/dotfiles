#!/usr/bin/env bash
# ミッション単位(scale=quick|interactive|mission)の独立 Git Worktree を <repo>/.claude/worktrees/ に
# 割り当てる。/swarm-loop・/swarm-graph・/swarm-meta の各エントリポイント Phase 0/G0 が呼ぶ
# (タスク単位の worktree-alloc.sh とは粒度が異なる — 本スクリプトはミッション全体に1つ)。
# usage: mission-worktree-alloc.sh <scale> <slug> [base-ref=HEAD]
# stdout: 割り当てた worktree の絶対パス
# side effect: 起動元ツリーに既存の @fix_plan.md があれば、新worktreeへ
#              @fix_plan.md.inherited としてステージングする
#              (mission-init.sh が Tasks 行を新規骨子へマージしてから消費する。
#              Quick は mission-init.sh を呼ばないため、ステージングされても未使用のまま
#              worktree 破棄時に自然に消える)
# shellcheck source-path=SCRIPTDIR
set -euo pipefail

scripts_dir="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=swarm-common-lib.sh
. "${scripts_dir}/swarm-common-lib.sh"
# shellcheck source=flock-guard-lib.sh
. "${scripts_dir}/flock-guard-lib.sh"

if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
  echo "usage: mission-worktree-alloc.sh <quick|interactive|mission> <slug> [base-ref]" >&2
  exit 1
fi

scale="${1:?usage: mission-worktree-alloc.sh <quick|interactive|mission> <slug> [base-ref]}"
raw_slug="${2:?usage: mission-worktree-alloc.sh <quick|interactive|mission> <slug> [base-ref]}"
base="${3:-HEAD}"

case "$scale" in
  quick | interactive | mission) ;;
  *)
    echo "usage: mission-worktree-alloc.sh <quick|interactive|mission> <slug> [base-ref]" >&2
    exit 1
    ;;
esac

case "$base" in
  "" | -*)
    echo "invalid base-ref: $base" >&2
    exit 1
    ;;
esac

case "$raw_slug" in
  "" | "." | ".." | ".git")
    echo "invalid slug: $raw_slug" >&2
    exit 1
    ;;
esac

slug=$(LC_ALL=C printf '%s' "$raw_slug" \
  | LC_ALL=C tr -c 'a-zA-Z0-9_-' '-' \
  | LC_ALL=C sed -E 's/-+/-/g; s/^-+//; s/-+$//' \
  | LC_ALL=C cut -c1-48 \
  | LC_ALL=C sed -E 's/-+$//')
if [ -z "$slug" ] || [ "$slug" = "." ] || [ "$slug" = ".." ] || [ "$slug" = ".git" ]; then
  echo "invalid slug: $raw_slug" >&2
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

_stat_field() { # <gnu_fmt> <bsd_fmt> <path>
  local gnu_fmt="$1" bsd_fmt="$2" path="$3" val=""
  command -v stat >/dev/null 2>&1 || return 1
  if val=$(stat -c "$gnu_fmt" -- "$path" 2>/dev/null) && [ -n "$val" ]; then
    printf '%s' "$val"
    return 0
  fi
  if val=$(stat -f "$bsd_fmt" -- "$path" 2>/dev/null) && [ -n "$val" ]; then
    printf '%s' "$val"
    return 0
  fi
  return 1
}

_safe_copy_regular() { # <src> <dst> [max_bytes=1048576]
  local src="${1:-}" dst="${2:-}" max_bytes="${3:-1048576}"
  local LC_ALL=C
  local my_uid="${EUID:-}" src_uid="" src_nlink="" src_size="" tmp_size=""
  local dst_dir dst_base template_dir tmp=""

  if [ -z "$src" ] || [ -z "$dst" ]; then
    return 1
  fi
  if [ -L "$src" ] || [ ! -f "$src" ] || [ ! -r "$src" ]; then
    echo "refuse: unsafe inherited source (symlink or non-regular file): $src" >&2
    return 1
  fi

  src_uid=$(_stat_field '%u' '%u' "$src") || src_uid=""
  if [ -n "$src_uid" ] && [ -n "$my_uid" ]; then
    if [ "$src_uid" != "$my_uid" ]; then
      echo "refuse: inherited source not owned by current user: $src" >&2
      return 1
    fi
  elif [ ! -O "$src" ]; then
    echo "refuse: inherited source not owned by current user: $src" >&2
    return 1
  fi

  src_nlink=$(_stat_field '%h' '%l' "$src") || src_nlink=""
  if [[ ! "$src_nlink" =~ ^[0-9]+$ ]] || [ "$((10#$src_nlink))" -ne 1 ]; then
    echo "refuse: inherited source has unexpected hardlink count (${src_nlink:-unknown}): $src" >&2
    return 1
  fi

  src_size=$(_stat_field '%s' '%z' "$src") || src_size=""
  if [[ ! "$src_size" =~ ^[0-9]+$ ]] || (( ${#src_size} > 10 || 10#$src_size > max_bytes )); then
    echo "refuse: inherited source exceeds max size (${max_bytes} bytes): $src" >&2
    return 1
  fi

  if [[ "$dst" == */* ]]; then
    dst_dir="${dst%/*}"
    [ -n "$dst_dir" ] || dst_dir="/"
    dst_base="${dst##*/}"
  else
    dst_dir="."
    dst_base="$dst"
  fi
  if [ -z "$dst_base" ] || [ "$dst_base" = "." ] || [ "$dst_base" = ".." ]; then
    return 1
  fi
  if [ -L "$dst_dir" ] || [ ! -d "$dst_dir" ]; then
    echo "refuse: unsafe destination directory: $dst_dir" >&2
    return 1
  fi
  if [ -L "$dst" ] || [ -e "$dst" ]; then
    echo "refuse: destination already exists or is a symlink: $dst" >&2
    return 1
  fi

  command -v mktemp >/dev/null 2>&1 || return 1
  template_dir="$dst_dir"
  case "$template_dir" in
    -*) template_dir="./$template_dir" ;;
  esac
  tmp=$(umask 077 && mktemp "${template_dir}/.${dst_base}.tmp.XXXXXX") || return 1

  if command -v dd >/dev/null 2>&1 && dd if=/dev/null of=/dev/null iflag=nofollow oflag=nofollow status=none 2>/dev/null; then
    if ! dd if="$src" of="$tmp" iflag=nofollow oflag=nofollow bs=65536 count=17 status=none 2>/dev/null; then
      rm -f -- "$tmp"
      echo "refuse: O_NOFOLLOW copy failed for $src" >&2
      return 1
    fi
  else
    if [ -L "$src" ] || [ ! -f "$src" ] || ! head -c $((max_bytes + 1)) -- "$src" >"$tmp"; then
      rm -f -- "$tmp"
      echo "refuse: bounded copy failed for $src" >&2
      return 1
    fi
  fi

  tmp_size=$(_stat_field '%s' '%z' "$tmp") || tmp_size=""
  if [[ ! "$tmp_size" =~ ^[0-9]+$ ]] || (( ${#tmp_size} > 10 || 10#$tmp_size > max_bytes )); then
    rm -f -- "$tmp"
    echo "refuse: copied file exceeds max size (${max_bytes} bytes): $src" >&2
    return 1
  fi

  if [ -L "$dst" ] || [ -e "$dst" ]; then
    rm -f -- "$tmp"
    echo "refuse: destination appeared during copy: $dst" >&2
    return 1
  fi

  if mv -nT -- "$tmp" "$dst" 2>/dev/null; then
    :
  elif [ ! -L "$dst" ] && [ ! -e "$dst" ] && mv -n -- "$tmp" "$dst" 2>/dev/null; then
    :
  else
    rm -f -- "$tmp"
    echo "refuse: atomic move failed for $dst" >&2
    return 1
  fi

  if [ -e "$tmp" ] || [ -L "$dst" ] || [ ! -f "$dst" ]; then
    rm -f -- "$tmp"
    echo "refuse: destination collision or symlink race at $dst" >&2
    return 1
  fi
  return 0
}

root=$(GIT_OPTIONAL_LOCKS=0 swarm_repo_root)
root_real=$(CDPATH='' cd -P -- "$root" && pwd -P)

base_sha=$(GIT_OPTIONAL_LOCKS=0 git -C "$root_real" rev-parse --verify --end-of-options "${base}^{commit}" 2>/dev/null) || {
  echo "invalid base-ref: $base" >&2
  exit 1
}

require_flock "mission worktree allocation"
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
wt_created=0
alloc_committed=0
wt=""
branch=""

cleanup() {
  if [ "$wt_created" -eq 1 ] && [ "$alloc_committed" -eq 0 ]; then
    if [ -n "$wt" ] && [ ! -L "$wt" ] && [ -e "$wt" ]; then
      git -C "$root_real" worktree remove --force -- "$wt" >/dev/null 2>&1 || true
    fi
    if [ -n "$branch" ]; then
      git -C "$root_real" branch -D -- "$branch" >/dev/null 2>&1 || true
    fi
  fi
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

attempt=0
while [ "$attempt" -lt 8 ]; do
  suffix="$(date +%Y%m%d-%H%M%S)-$$-$(_rand_hex6)"
  cand_wt="${wt_base_real}/${scale}-${slug}-${suffix}"
  cand_branch="swarm-${scale}/${slug}-${suffix}"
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

src_plan="${root_real}/@fix_plan.md"

git -C "$root_real" worktree add -b "$branch" -- "$wt" "$base_sha" >/dev/null
wt_created=1

if [ -e "$src_plan" ] || [ -L "$src_plan" ]; then
  _safe_copy_regular "$src_plan" "${wt}/@fix_plan.md.inherited" 1048576
fi

alloc_committed=1
printf '%s\n' "$wt"
