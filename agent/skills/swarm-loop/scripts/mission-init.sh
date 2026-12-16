#!/usr/bin/env bash
# ミッション状態の初期化: @fix_plan.md 骨子生成 + ミッション状態ディレクトリ作成。
# usage: mission-init.sh <mission-slug> "<mission goal>" [interactive|mission] [self-improve-targets] [depth]
#   self-improve-targets: カンマ区切り(例: "CLAUDE.md,settings.json,hooks")。Claude Code 自体
#     (設定/Skill/Agent)の改善・監査・リファクタリングが目的のミッションのときのみ渡す。
#     self-improve-check.sh で self-improve-registry.tsv との対象集合重複を機械判定する(非ブロッキング)。
#   depth: ネストされた /swarm-loop の深さ(省略時 0)。非負整数以外・1 超過は REFUSE(孫ネスト禁止)。
# stdout: 状態ディレクトリのパス
set -euo pipefail

slug="${1:?usage: mission-init.sh <mission-slug> \"<goal>\" [interactive|mission] [self-improve-targets] [depth]}"
goal="${2:?mission goal (1 sentence) required}"
scale="${3:-mission}"
self_improve_targets="${4:-}"
depth="${5:-0}"
slug=$(printf '%s' "$slug" | LC_ALL=C tr -c 'A-Za-z0-9._-' '-' | LC_ALL=C cut -c1-48)

validate_inputs() {
  local LC_ALL=C
  if [[ ! "$slug" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$ ]] || [[ "$slug" == *..* ]]; then
    echo "REFUSE: invalid mission slug (must match ^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$ without '..')" >&2
    return 1
  fi
  case "$slug" in
    mission-total-*|_fable-*|_mission-total-*)
      echo "REFUSE: mission slug uses reserved prefix: $slug" >&2
      return 1
      ;;
  esac
  case "$scale" in
    interactive|mission) ;;
    *)
      echo "REFUSE: scale must be 'interactive' or 'mission'" >&2
      return 1
      ;;
  esac
  if [[ "$goal" == *$'\n'* || "$goal" == *$'\r'* ]]; then
    echo "REFUSE: goal must be a single line (CR/LF not allowed)" >&2
    return 1
  fi
  if [[ ! "$depth" =~ ^(0|[1-9][0-9]*)$ ]]; then
    echo "REFUSE: depth is not a non-negative integer — mission-init.sh <slug> <goal> [scale] [self-improve-targets] [depth]" >&2
    return 1
  fi
  if (( ${#depth} > 9 || 10#$depth > 1 )); then
    echo "REFUSE: depth=$depth exceeds nesting limit (1) — 孫ネスト（depth>1）は禁止" >&2
    return 1
  fi
}
validate_inputs || exit 1

script_dir="$(dirname -- "${BASH_SOURCE[0]}")"

# 予算定数の単一ソース (fable-budget.conf) をミッション開始時点でスナップショットし
# @fix_plan.md へ pin する (ConstraintRot対策, arXiv:2606.22528 — compaction後に規範が
# prose からのみ失われると執行違反率が跳ね上がるとの報告に基づく)。
# BUDGET_*/FABLE_* の値の変更は fable-budget.conf 側で行うこと。既存ミッションのスナップショットは
# 追随させない (遡及適用を防ぐため)。budget-guard.sh と同じフォールバック既定値を用いる。
# shellcheck source-path=SCRIPTDIR
# shellcheck source=../../swarm-implement/scripts/swarm-common-lib.sh
. "$script_dir/../../swarm-implement/scripts/swarm-common-lib.sh"
swarm_load_budget_conf
: "${BUDGET_TASK_MAX_DEFAULT:=5}" "${BUDGET_MISSION_MAX_DEFAULT:=20}" \
  "${FABLE_TASK_MAX:=1}" "${FABLE_MISSION_MAX:=2}"

# @fix_plan.md はミッションworktree内に作成するため worktree-local な swarm_repo_root を使う
# (下記 common_git_dir の共有 .git 解決とは役割が異なる)。
root=$(swarm_repo_root)
state_base=$(swarm_state_dir)
missions_dir="$state_base/missions"
state="$missions_dir/$slug"
plan="$root/@fix_plan.md"

if [ -e "$plan" ] || [ -L "$plan" ]; then
  echo "REFUSE: $plan already exists (or is a symlink) in this mission worktree — loop-status.sh で状態を確認し再開せよ" >&2
  exit 1
fi

if [ -L "$state_base" ] || [ -L "$missions_dir" ] || [ -L "$state" ]; then
  echo "REFUSE: state directory path contains a symlink: $state" >&2
  exit 1
fi

# 自己改善ミッションの対象集合重複チェック(非ブロッキング。判定結果は @fix_plan.md に記録するのみで
# ミッションの続行自体は妨げない — Mission の自律実行原則(SKILL.md)と矛盾させないため)。
overlap_note="<!-- self-improve-targets 未指定 — 対象外 -->"
if [ -n "$self_improve_targets" ]; then
  check_script="$script_dir/self-improve-check.sh"
  if [ -x "$check_script" ]; then
    check_rc=0
    check_out=$("$check_script" "$self_improve_targets" 2>/dev/null) || check_rc=$?
    if [ "$check_rc" -eq 0 ]; then
      overlap_note="<!-- self-improve-check.sh: NO_OVERLAP (対象集合の重複なし) -->"
    elif [ "$check_rc" -eq 2 ]; then
      overlap_note=$(printf '%s\n' "$check_out" | sed 's/^/<!-- /; s/$/ -->/')
      overlap_note="$overlap_note
<!-- differentiation angle: <TBD — 上記過去ミッションと何を変えるかを Phase 2 PLAN 前に埋めること。
     Interactive はここが埋まる前に人間へ確認する。Mission は埋めた上で続行し GATE で提示する> -->"
    else
      overlap_note="<!-- self-improve-check.sh: CHECK_FAILED (rc=$check_rc) — 重複チェック失敗。手動確認せよ -->"
    fi
  else
    overlap_note="<!-- self-improve-check.sh が見つからない — 重複チェック未実施 -->"
  fi
fi

# Plan継承: mission-worktree-alloc.sh がステージングした @fix_plan.md.inherited があれば
# 事前に検証・抽出し、新骨子と合わせて単一 rename で原子的に @fix_plan.md を生成する。
# ヘッダ(goal/scale/Invariants等)は継承せず今回のミッションの値を正とする。
tmp_plan=""
tmp_inherited=""
cleanup_tmp() {
  [ -n "$tmp_plan" ] && rm -f -- "$tmp_plan" 2>/dev/null || true
  [ -n "$tmp_inherited" ] && rm -f -- "$tmp_inherited" 2>/dev/null || true
}
trap cleanup_tmp EXIT

template_root="$root"
case "$template_root" in
  -*) template_root="./$template_root" ;;
esac

inherited="$root/@fix_plan.md.inherited"
has_inherited=0
has_inherited_rows=0
if [ -e "$inherited" ] || [ -L "$inherited" ]; then
  if [ -L "$inherited" ] || [ ! -f "$inherited" ]; then
    echo "REFUSE: $inherited must be a regular non-symlink file" >&2
    exit 1
  fi
  inherited_size=""
  if command -v stat >/dev/null 2>&1; then
    if inherited_size=$(stat -c '%s' -- "$inherited" 2>/dev/null) && [ -n "$inherited_size" ]; then
      :
    elif inherited_size=$(stat -f '%z' -- "$inherited" 2>/dev/null) && [ -n "$inherited_size" ]; then
      :
    else
      inherited_size=""
    fi
  fi
  if [ -z "$inherited_size" ]; then
    inherited_size=$(wc -c <"$inherited" 2>/dev/null || true)
    inherited_size="${inherited_size//[[:space:]]/}"
  fi
  is_valid_inherited_size() {
    local LC_ALL=C sz="$1"
    [[ "$sz" =~ ^[0-9]+$ ]] && (( ${#sz} <= 10 && 10#$sz <= 1048576 ))
  }
  if ! is_valid_inherited_size "$inherited_size"; then
    echo "REFUSE: $inherited exceeds 1 MiB size limit" >&2
    exit 1
  fi

  has_inherited=1
  tmp_inherited=$(umask 077 && mktemp "${template_root}/.@fix_plan.inherited.tmp.XXXXXX")
  awk '
    function split_gfm_row(raw, cells,    s, len, i, ch, esc, cur, n) {
      s = raw
      sub(/^[ \t]*\|/, "", s)
      sub(/[ \t]+$/, "", s)
      len = length(s)
      if (len > 0 && substr(s, len, 1) == "|") {
        esc = 0
        for (i = len - 1; i >= 1 && substr(s, i, 1) == "\\"; i--) esc++
        if (esc % 2 == 0) s = substr(s, 1, len - 1)
      }
      n = 0
      cur = ""
      esc = 0
      len = length(s)
      for (i = 1; i <= len; i++) {
        ch = substr(s, i, 1)
        if (esc) {
          cur = cur ch
          esc = 0
        } else if (ch == "\\") {
          cur = cur ch
          esc = 1
        } else if (ch == "|") {
          n++
          gsub(/^[ \t]+|[ \t]+$/, "", cur)
          cells[n] = cur
          cur = ""
        } else {
          cur = cur ch
        }
      }
      n++
      gsub(/^[ \t]+|[ \t]+$/, "", cur)
      cells[n] = cur
      return n
    }
    function fence_step(line, state,    trimmed, ch, flen, rest, i) {
      trimmed = line
      sub(/^[ \t]+/, "", trimmed)
      if (!state["in"]) {
        if (trimmed ~ /^(`{3,}|~{3,})/) {
          ch = substr(trimmed, 1, 1)
          flen = 0
          for (i = 1; i <= length(trimmed) && substr(trimmed, i, 1) == ch; i++) flen++
          rest = substr(trimmed, flen + 1)
          if (ch == "`" && index(rest, "`") > 0) return 0
          state["in"] = 1
          state["ch"] = ch
          state["len"] = flen
          return 1
        }
        return 0
      } else {
        ch = state["ch"]
        flen = 0
        for (i = 1; i <= length(trimmed) && substr(trimmed, i, 1) == ch; i++) flen++
        rest = substr(trimmed, flen + 1)
        if (flen >= state["len"] && rest ~ /^[ \t]*$/) {
          state["in"] = 0
          state["ch"] = ""
          state["len"] = 0
          return 1
        }
        return 1
      }
    }
    {
      sub(/\r$/, "")
      lines[NR] = $0
    }
    END {
      n = NR
      last_heading = 0
      fstate["in"] = 0
      for (i = 1; i <= n; i++) {
        if (fence_step(lines[i], fstate)) continue
        if (lines[i] ~ /^##[ \t]+Tasks([ \t]|$)/) last_heading = i
      }
      if (last_heading == 0) exit
      end = n + 1
      fstate["in"] = 0
      for (j = last_heading + 1; j <= n; j++) {
        if (fence_step(lines[j], fstate)) continue
        if (lines[j] ~ /^#{1,2}[ \t]+/) { end = j; break }
      }
      fstate["in"] = 0
      for (k = last_heading + 1; k < end; k++) {
        if (fence_step(lines[k], fstate)) continue
        raw = lines[k]
        if (substr(raw, 1, 1) != "|") continue
        ncell = split_gfm_row(raw, cells)
        is_sep = 1
        for (c = 1; c <= ncell; c++) {
          if (cells[c] !~ /^[ \t]*:?-+:?[ \t]*$/) is_sep = 0
        }
        if (is_sep) continue
        if (tolower(cells[1]) == "task-id") continue
        if (ncell != 8 || cells[1] == "") continue
        print raw
      }
    }
  ' "$inherited" >"$tmp_inherited"
  if [ -s "$tmp_inherited" ]; then
    has_inherited_rows=1
  fi
fi

today="$(date +%Y-%m-%d)"
tmp_plan=$(umask 077 && mktemp "${template_root}/.@fix_plan.md.tmp.XXXXXX")
{
  cat <<EOF
# @fix_plan.md — mission: $slug

- goal: $goal
- scale: $scale
- depth: $depth
- started: $today
- state-dir: $state

## Invariants (mission-init.sh 実行時点のスナップショット、ConstraintRot対策 arXiv:2606.22528)
<!-- コンテキスト圧縮後もこのファイルの再読込のみで予算上限を復元できるようにする -->
<!-- 以下4値の変更は fable-budget.conf 側で行うこと。このスナップショットは追随しない -->
- budget-task-max-default: $BUDGET_TASK_MAX_DEFAULT
- budget-mission-max-default: $BUDGET_MISSION_MAX_DEFAULT
- fable-spot-per-task: $FABLE_TASK_MAX
- fable-spot-per-mission: $FABLE_MISSION_MAX
<!-- 以下2値は fable-budget.conf 管轄外の固定設計値。変更は各出典側で行うこと -->
- max-parallel-tasks: 3 (出典: SWARM.md §1、swarm-parallel-gate.sh フックが機械強制)
- write-scope-protected: SKILL.md, hooks/*.sh, SWARM.md, budget-guard.sh, verify.sh
  (出典: harness-lint.sh の PROTECTED 正規表現)

## Definition of Done
<!-- 完了条件を列挙。ここが埋まるまで Phase 1 に進まない -->

## Out of Scope
<!-- 今回やらないこと -->
$overlap_note

## Secretary Report
<!-- swarm-explore の秘書レポートをここへ貼り付けて永続化する -->

## Tasks
EOF
  if [ "$has_inherited_rows" -eq 1 ]; then
    printf '<!-- inherited task row(s) from source tree'\''s @fix_plan.md at mission worktree creation (%s) -->\n' "$today"
  fi
  cat <<'EOF'
| task-id | summary | depends | worktree | status | attempts | domain | note |
|---------|---------|---------|----------|--------|----------|--------|------|
EOF
  if [ "$has_inherited_rows" -eq 1 ]; then
    cat -- "$tmp_inherited"
  fi
  cat <<'EOF'

## Escalations / 学び (随時追記)
<!-- 同一エラー再発防止のための軌跡。完了時に軌跡ログ(agents-log-lib.sh)へ転記する -->
EOF
} >"$tmp_plan"

mkdir -p -- "$state"
if [ -L "$state" ] || [ ! -d "$state" ] || [ -L "$state/started" ] || [ -L "$state/goal" ]; then
  echo "REFUSE: state directory or metadata file is unsafe: $state" >&2
  exit 1
fi
date +%Y-%m-%dT%H:%M:%S%z >"$state/started"
printf '%s\n' "$goal" >"$state/goal"

if [ -e "$plan" ] || [ -L "$plan" ]; then
  echo "REFUSE: $plan appeared concurrently during mission-init" >&2
  exit 1
fi
if ! mv -fT -- "$tmp_plan" "$plan" 2>/dev/null; then
  if [ -L "$plan" ] || [ -d "$plan" ] || ! mv -f -- "$tmp_plan" "$plan"; then
    echo "REFUSE: failed to atomically install $plan" >&2
    exit 1
  fi
fi
tmp_plan=""

if [ "$has_inherited" -eq 1 ]; then
  rm -f -- "$inherited"
fi

# OSS リポジトリを汚染しない (vald 等): 未追跡なら git exclude に登録
# worktree内では "$root/.git" はファイル(gitdir参照)であり "$root/.git/info/exclude" は存在しない —
# --git-common-dir + cd -P/pwd -P で Git バージョン非依存に共有 .git ディレクトリを解決する
raw_common_git_dir=$(git -C "$root" rev-parse --git-common-dir)
common_git_dir=$(CDPATH='' cd -P -- "$root" && CDPATH='' cd -P -- "$raw_common_git_dir" && pwd -P)
exclude="$common_git_dir/info/exclude"
if [ ! -L "$common_git_dir/info" ] && [ ! -L "$exclude" ] && [ -f "$exclude" ] && \
   ! git -C "$root" ls-files --error-unmatch '@fix_plan.md' >/dev/null 2>&1; then
  grep -qxF -- '@fix_plan.md' "$exclude" || printf '%s\n' '@fix_plan.md' >>"$exclude"
fi

echo "$state"
