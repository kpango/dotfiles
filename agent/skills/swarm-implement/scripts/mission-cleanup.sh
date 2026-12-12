#!/usr/bin/env bash
# Phase 5 GATE の budget-guard --reset 全task-idループ + worktree-release 複数回呼び出しを
# 1回のスクリプト実行へ集約する(CodeAct型のツールコール往復削減パターンを参照)。
# Tasks節の解析は loop-status.sh の節スコープ・malformed row ガードをそのまま移植したもの。
# usage: mission-cleanup.sh <mission-slug> --budget-only
#        mission-cleanup.sh <mission-slug> --release-worktrees [--delete-branches]
# shellcheck source-path=SCRIPTDIR
set -euo pipefail

scripts_dir="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=swarm-common-lib.sh
. "${scripts_dir}/swarm-common-lib.sh"

_usage() {
  echo "usage: mission-cleanup.sh <mission-slug> --budget-only|--release-worktrees [--delete-branches]" >&2
  exit 1
}

_is_valid_id() {
  local val="${1:-}"
  local LC_ALL=C
  [[ "$val" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] && [[ "$val" != *..* ]]
}

if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
  _usage
fi

slug="${1:-}"
mode="${2:-}"
opt="${3:-}"

if ! _is_valid_id "$slug"; then
  echo "invalid mission-slug: $slug" >&2
  exit 1
fi

case "$mode" in
  --budget-only | --release-worktrees) ;;
  *) _usage ;;
esac

delete_branches=false
if [ -n "$opt" ]; then
  if [ "$mode" = "--release-worktrees" ] && [ "$opt" = "--delete-branches" ]; then
    delete_branches=true
  else
    _usage
  fi
fi

# ミッションworktreeルートを返す (本スクリプトは常にミッションworktree内から呼ばれる前提。
# @fix_plan.md はミッションworktree内にあるため、worktree-local な swarm_repo_root が正しい)。
root=$(GIT_OPTIONAL_LOCKS=0 swarm_repo_root)
root_real=$(CDPATH='' cd -P -- "$root" && pwd -P)
plan="${root_real}/@fix_plan.md"

if [ -L "$plan" ]; then
  echo "refuse: @fix_plan.md is a symlink: $plan" >&2
  exit 1
fi
if [ ! -e "$plan" ]; then
  echo "no @fix_plan.md at $root_real — nothing to clean up"
  exit 0
fi
if [ ! -f "$plan" ]; then
  echo "refuse: @fix_plan.md is not a regular file: $plan" >&2
  exit 1
fi

rows=$(awk '
  { lines[NR] = $0 }
  END {
    n = NR
    last_heading = 0
    for (i = 1; i <= n; i++) {
      if (lines[i] ~ /^## +Tasks$/ || lines[i] ~ /^## +Tasks[ \t]/) last_heading = i
    }
    end = n + 1
    if (last_heading > 0) {
      for (j = last_heading + 1; j <= n; j++) {
        if (lines[j] ~ /^## /) { end = j; break }
      }
    }
    if (last_heading == 0) exit
    for (k = last_heading + 1; k < end; k++) {
      raw = lines[k]
      if (substr(raw, 1, 1) != "|") continue
      body = raw
      sub(/^\|/, "", body); sub(/\|[ \t]*$/, "", body)
      ncell = split(body, cells, "|")
      for (c = 1; c <= ncell; c++) gsub(/^[ \t]+|[ \t]+$/, "", cells[c])
      is_sep = 1
      for (c = 1; c <= ncell; c++) if (cells[c] == "" || cells[c] ~ /[^-: ]/) is_sep = 0
      if (is_sep) continue
      if (tolower(cells[1]) == "task-id") continue
      if (ncell != 8) { print "malformed row (ncells=" ncell "): " substr(raw,1,40) > "/dev/stderr"; continue }
      if (cells[1] == "") continue
      print cells[1] "\037" cells[4]
    }
  }
' <"$plan")

wt_expected_parent="${root_real}/.claude/worktrees"

count=0
failed=0
fail_lines=()
while IFS=$'\037' read -r tid wt; do
  [ -z "$tid" ] && continue
  count=$((count + 1))
  case "$mode" in
    --budget-only)
      if ! _is_valid_id "$tid"; then
        failed=$((failed + 1))
        fail_lines+=("invalid task-id in @fix_plan.md: $tid")
        continue
      fi
      if ! out=$("$scripts_dir/budget-guard.sh" --reset "$tid" --mission="$slug" 2>&1); then
        failed=$((failed + 1))
        fail_lines+=("budget-reset failed for $tid: $out")
      fi
      ;;
    --release-worktrees)
      if [ -n "$wt" ] && [ "$wt" != "-" ]; then
        wt_trimmed="$wt"
        while [[ "$wt_trimmed" == */ && "$wt_trimmed" != "/" ]]; do
          wt_trimmed="${wt_trimmed%/}"
        done
        if [ ! -e "$wt_trimmed" ] && [ ! -L "$wt_trimmed" ]; then
          continue
        fi
        if [ -L "$wt_trimmed" ] || [ ! -d "$wt_trimmed" ]; then
          failed=$((failed + 1))
          fail_lines+=("refuse: worktree path is symlink or non-directory: $wt")
          continue
        fi
        if [ -L "${root_real}/.claude" ] || [ -L "$wt_expected_parent" ]; then
          failed=$((failed + 1))
          fail_lines+=("refuse: symlink detected in worktrees base: $wt_expected_parent")
          continue
        fi
        wt_leaf="${wt_trimmed##*/}"
        case "$wt_leaf" in
          "" | "." | ".." | ".git")
            failed=$((failed + 1))
            fail_lines+=("refuse: reserved worktree name: $wt")
            continue
            ;;
        esac
        if [[ "$wt_trimmed" == */* ]]; then
          lex_wt_dir="${wt_trimmed%/*}"
          [ -n "$lex_wt_dir" ] || lex_wt_dir="/"
        else
          lex_wt_dir="."
        fi
        if [ -L "$lex_wt_dir" ] || [ ! -d "$lex_wt_dir" ]; then
          failed=$((failed + 1))
          fail_lines+=("refuse: symlink or invalid worktree parent dir: $wt")
          continue
        fi
        wt_real=$(CDPATH='' cd -P -- "$wt_trimmed" 2>/dev/null && pwd -P) || wt_real=""
        if [ -z "$wt_real" ] || [ "$(dirname -- "$wt_real")" != "$wt_expected_parent" ]; then
          failed=$((failed + 1))
          fail_lines+=("refuse: worktree path outside current repo worktrees dir: $wt")
          continue
        fi
        if $delete_branches; then
          if ! out=$("$scripts_dir/worktree-release.sh" "$wt_real" --delete-branch 2>&1); then
            failed=$((failed + 1))
            fail_lines+=("worktree-release failed for $wt_real: $out")
          fi
        else
          if ! out=$("$scripts_dir/worktree-release.sh" "$wt_real" 2>&1); then
            failed=$((failed + 1))
            fail_lines+=("worktree-release failed for $wt_real: $out")
          fi
        fi
      fi
      ;;
  esac
done <<<"$rows"

if [ "$failed" -gt 0 ]; then
  echo "mission-cleanup ($mode) FAILED: slug=$slug tasks=$count failed=$failed" >&2
  printf '%s\n' "${fail_lines[@]}" >&2
  exit 1
fi
echo "mission-cleanup ($mode) done: slug=$slug tasks=$count"
