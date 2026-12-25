#!/usr/bin/env bash
# swarm ミッションのローカルマージ完了後、残存 worktree/branch を機械的に棚卸しし、
# base branch へ完全にマージ済み(=内容が失われない)ものだけを安全に削除する。
# 「マージ済みのものから消していって」という定型依頼を毎回人手で行っていたのを
# 1コマンドへ集約する(swarm-loop SKILL.md Phase 5 の完了処理から呼ばれる想定。
# 単独手動実行も可)。
#
# 安全性の核: 削除は2段とも「本当に merge 済みか」を git 自身に判定させる
# (--is-ancestor / branch -d の自己拒否)。worktree に未コミット差分があれば
# そもそも触らない。base branch 自体・現在チェックアウト中の branch は対象外。
# force 系オプションは一切持たない — 判定を誤っても壊れる側に倒れない設計。
#
# usage: swarm-branch-worktree-audit.sh [--base <branch> | --base=<branch>] [--dry-run]
set -euo pipefail
shopt -s assoc_expand_once 2>/dev/null || true
export GIT_OPTIONAL_LOCKS=0

usage() {
  echo "usage: swarm-branch-worktree-audit.sh [--base <branch> | --base=<branch>] [--dry-run]" >&2
}

DRY_RUN=false
BASE=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      echo "usage: swarm-branch-worktree-audit.sh [--base <branch> | --base=<branch>] [--dry-run]"
      exit 0
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --base)
      if [ $# -lt 2 ] || [ -z "$2" ] || [[ "$2" == -* ]]; then
        echo "error: --base requires a branch name" >&2
        usage
        exit 1
      fi
      BASE="$2"
      shift 2
      ;;
    --base=*)
      BASE="${1#--base=}"
      if [ -z "$BASE" ] || [[ "$BASE" == -* ]]; then
        echo "error: --base requires a branch name" >&2
        usage
        exit 1
      fi
      shift
      ;;
    *)
      usage
      exit 1
      ;;
  esac
done

# worktree/branch はどこから呼ばれても本体リポジトリ全体を対象にするため、
# ミッションworktree内から呼ばれても canonical root(本体根)へ移動する
# (bare repo の場合は common_dir 自身を root とし、GIT_DIR は export しない —
# GIT_DIR を export すると `git -C "$wt_path" status` が壊れるため)。
common_dir=$(git --no-optional-locks rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || { echo "not a git repo" >&2; exit 1; }
is_bare=$(git --no-optional-locks -C "$common_dir" rev-parse --is-bare-repository 2>/dev/null || echo false)
if [ "$is_bare" = "true" ]; then
  root_logical="$common_dir"
  root=$(cd -P -- "$common_dir" && pwd -P)
else
  root_logical="$(dirname -- "$common_dir")"
  root=$(cd -P -- "$root_logical" && pwd -P)
fi
root_parent_logical="$(dirname -- "$root_logical")"
root_parent_canon="$(cd -P -- "$root_parent_logical" 2>/dev/null && pwd -P || printf '%s' "$root_parent_logical")"
cd -- "$root"

if [ -z "$BASE" ]; then
  # origin/HEAD があればその指す branch、無ければ main へフォールバック
  # (このリポジトリの既存 swarm スクリプト群と同じ既定値)。
  BASE=$(git --no-optional-locks symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##') || true
  [ -n "$BASE" ] || BASE="main"
fi
git --no-optional-locks show-ref --verify --quiet -- "refs/heads/$BASE" || { echo "base branch '$BASE' does not exist locally" >&2; exit 1; }

removed_worktrees=()
skipped_worktrees=()
deleted_branches=()
skipped_branches=()

declare -a wt_paths=()
declare -A wt_branch=()
declare -A wt_locked=()
declare -A wt_prunable=()
declare -A wt_bare=()
declare -A checked_out=()

# Single-pass NUL-delimited worktree parser (handles spaces/special chars and avoids O(N) re-queries).
scan_worktrees() {
  wt_paths=()
  wt_branch=()
  wt_locked=()
  wt_prunable=()
  wt_bare=()
  checked_out=()

  local cur_wt="" line="" br="" wt_rc=0 wt_pid=""
  exec 3< <(git --no-optional-locks worktree list --porcelain -z)
  wt_pid=$!
  while IFS= read -r -d '' line <&3; do
    if [ -z "$line" ]; then
      cur_wt=""
      continue
    fi
    case "$line" in
      "worktree "*)
        cur_wt="${line#worktree }"
        wt_paths+=("$cur_wt")
        ;;
      "branch refs/heads/"*)
        br="${line#branch refs/heads/}"
        if [ -n "$cur_wt" ]; then
          wt_branch["$cur_wt"]="$br"
        fi
        checked_out["$br"]=1
        ;;
      "locked"|"locked "*)
        if [ -n "$cur_wt" ]; then
          wt_locked["$cur_wt"]=1
        fi
        ;;
      "prunable"|"prunable "*)
        if [ -n "$cur_wt" ]; then
          wt_prunable["$cur_wt"]=1
        fi
        ;;
      "bare")
        if [ -n "$cur_wt" ]; then
          wt_bare["$cur_wt"]=1
        fi
        ;;
    esac
  done
  exec 3<&-
  wait "$wt_pid" || wt_rc=$?
  if [ "$wt_rc" -ne 0 ]; then
    echo "git worktree list failed (rc=$wt_rc)" >&2
    exit "$wt_rc"
  fi
}

# Sort worktree paths deepest-first (longest path first) so nested child worktrees
# are always audited/removed before any enclosing parent worktree.
sort_wt_paths_deepest_first() {
  local n="${#wt_paths[@]}" i j key key_len cur
  for ((i = 1; i < n; i++)); do
    key="${wt_paths[$i]}"
    key_len="${#key}"
    j=$((i - 1))
    while [ "$j" -ge 0 ]; do
      cur="${wt_paths[$j]}"
      if [ "${#cur}" -lt "$key_len" ]; then
        wt_paths[$((j + 1))]="$cur"
        j=$((j - 1))
      else
        break
      fi
    done
    wt_paths[$((j + 1))]="$key"
  done
}

echo "=== swarm-branch-worktree-audit: base=$BASE dry_run=$DRY_RUN ==="

if $DRY_RUN; then
  git --no-optional-locks worktree prune --dry-run
else
  git worktree prune
fi

scan_worktrees
sort_wt_paths_deepest_first

# --- worktree 側 ---
for wt_path in "${wt_paths[@]}"; do
  [ -n "$wt_path" ] || continue
  [ "$wt_path" != "$root" ] || continue # 本体自身は対象外
  if [ -n "${wt_bare["$wt_path"]:-}" ]; then
    continue
  fi
  if [ -L "$wt_path" ]; then
    skipped_worktrees+=("$wt_path (symlink worktree path, skip)")
    continue
  fi
  if [ -d "$wt_path" ]; then
    wt_real=$(cd -P -- "$wt_path" 2>/dev/null && pwd -P || true)
    wt_logical=$(cd -L -- "$wt_path" 2>/dev/null && pwd -L || true)
    if [ -n "$root_parent_logical" ] && [ "$root_parent_logical" != "$root_parent_canon" ]; then
      case "$wt_logical" in
        "${root_parent_logical%/}/"*)
          wt_logical="${root_parent_canon%/}/${wt_logical#"${root_parent_logical%/}/"}"
          ;;
      esac
    fi
    if [ -z "$wt_real" ] || [ -z "$wt_logical" ] || [ "$wt_real" != "$wt_logical" ]; then
      skipped_worktrees+=("$wt_path (symlink worktree path, skip)")
      continue
    fi
    [ "$wt_real" != "$root" ] || continue
  fi
  if [ -n "${wt_locked["$wt_path"]:-}" ]; then
    skipped_worktrees+=("$wt_path (locked, skip)")
    continue
  fi
  if [ -n "${wt_prunable["$wt_path"]:-}" ] || [ ! -d "$wt_path" ]; then
    skipped_worktrees+=("$wt_path (prunable, skip)")
    continue
  fi

  cur_branch="${wt_branch["$wt_path"]:-}"
  if [ -z "$cur_branch" ]; then
    skipped_worktrees+=("$wt_path (detached HEAD, skip)")
    continue
  fi
  if [ "$cur_branch" = "$BASE" ]; then
    skipped_worktrees+=("$wt_path (checked out on base branch, skip)")
    continue
  fi

  wt_git_dir=$(git --no-optional-locks -C "$wt_path" rev-parse --path-format=absolute --git-dir 2>/dev/null || true)
  if [ -z "$wt_git_dir" ] || [ ! -d "$wt_git_dir" ]; then
    skipped_worktrees+=("$wt_path (git-dir unresolved, skip)")
    continue
  fi
  in_progress=""
  for state_entry in MERGE_HEAD rebase-merge rebase-apply CHERRY_PICK_HEAD BISECT_LOG; do
    if [ -e "$wt_git_dir/$state_entry" ]; then
      in_progress="$state_entry"
      break
    fi
  done
  if [ -n "$in_progress" ]; then
    skipped_worktrees+=("$wt_path (in-progress git operation: $in_progress, skip)")
    continue
  fi

  # Fail-closed: non-zero git status exit MUST NOT be treated as a clean worktree.
  status_rc=0
  wt_status=$(git --no-optional-locks -c status.showUntrackedFiles=all -c diff.ignoreSubmodules=none -C "$wt_path" status --porcelain=v1 -z --untracked-files=all --ignore-submodules=none 2>/dev/null | tr '\0' '\n') || status_rc=$?
  if [ "$status_rc" -ne 0 ]; then
    skipped_worktrees+=("$wt_path (git status failed rc=$status_rc, skip)")
    continue
  fi
  if [ -n "$wt_status" ]; then
    skipped_worktrees+=("$wt_path (uncommitted changes, skip)")
    continue
  fi
  if ! git --no-optional-locks merge-base --is-ancestor -- "refs/heads/$cur_branch" "refs/heads/$BASE" 2>/dev/null; then
    skipped_worktrees+=("$wt_path (branch '$cur_branch' not merged into $BASE, skip)")
    continue
  fi

  if $DRY_RUN; then
    removed_worktrees+=("$wt_path (branch '$cur_branch', would remove)")
    checked_out["$cur_branch"]=""
  else
    remove_err=""
    if remove_err=$(git worktree remove -- "$wt_path" 2>&1); then
      removed_worktrees+=("$wt_path (branch '$cur_branch')")
    else
      remove_err="${remove_err%%$'\n'*}"
      skipped_worktrees+=("$wt_path (remove failed: ${remove_err:-git worktree remove failed}, skip)")
    fi
  fi
done

if ! $DRY_RUN; then
  git worktree prune
  # worktree 削除で checkout 解除された分を反映するため、1 回だけ再スキャン
  scan_worktrees
fi

# --- branch 側 ---
ref_rc=0
ref_pid=""
exec 4< <(git --no-optional-locks for-each-ref --format='%(refname:lstrip=2)%00' -- refs/heads/)
ref_pid=$!
while IFS= read -r -d '' br <&4; do
  br="${br#$'\n'}"
  [ -n "$br" ] || continue
  [ "$br" != "$BASE" ] || continue
  git --no-optional-locks show-ref --verify --quiet -- "refs/heads/$br" || continue

  # 現在いずれかの worktree でチェックアウト中なら触らない (associative array で厳密一致)
  if [ -n "${checked_out["$br"]:-}" ]; then
    skipped_branches+=("$br (still checked out in a worktree, skip)")
    continue
  fi

  if ! git --no-optional-locks merge-base --is-ancestor -- "refs/heads/$br" "refs/heads/$BASE" 2>/dev/null; then
    skipped_branches+=("$br (not merged into $BASE, skip)")
    continue
  fi

  if $DRY_RUN; then
    deleted_branches+=("$br (would delete)")
  else
    # -d (force無し): 万一 --is-ancestor の判定と食い違っても git 自身が
    # 二重に拒否する fail-safe。
    del_err=""
    if del_err=$(git branch -d -- "$br" 2>&1); then
      deleted_branches+=("$br")
    else
      del_err="${del_err%%$'\n'*}"
      skipped_branches+=("$br (delete failed: ${del_err:-git branch -d failed}, skip)")
    fi
  fi
done
exec 4<&-
wait "$ref_pid" || ref_rc=$?
if [ "$ref_rc" -ne 0 ]; then
  echo "git for-each-ref failed (rc=$ref_rc)" >&2
  exit "$ref_rc"
fi

echo
echo "--- worktrees removed (${#removed_worktrees[@]}) ---"
[ ${#removed_worktrees[@]} -eq 0 ] || printf '  %s\n' "${removed_worktrees[@]}"
echo "--- worktrees skipped (${#skipped_worktrees[@]}) ---"
[ ${#skipped_worktrees[@]} -eq 0 ] || printf '  %s\n' "${skipped_worktrees[@]}"
echo "--- branches deleted (${#deleted_branches[@]}) ---"
[ ${#deleted_branches[@]} -eq 0 ] || printf '  %s\n' "${deleted_branches[@]}"
echo "--- branches skipped (${#skipped_branches[@]}) ---"
[ ${#skipped_branches[@]} -eq 0 ] || printf '  %s\n' "${skipped_branches[@]}"
