#!/usr/bin/env bash
# 進行中ミッションの状態要約: @fix_plan.md のタスク集計 + 試行予算の消費状況。
# usage: loop-status.sh [mission-slug]   (省略時は @fix_plan.md から自動検出)
set -euo pipefail

script_dir="$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source-path=SCRIPTDIR
# shellcheck source=../../swarm-implement/scripts/swarm-common-lib.sh
. "$script_dir/../../swarm-implement/scripts/swarm-common-lib.sh"

# @fix_plan.md はミッションworktree内にあるため worktree-local な swarm_repo_root を使う。
root=$(swarm_repo_root)
plan="$root/@fix_plan.md"

if [ -L "$plan" ]; then
  echo "REFUSE: $plan is a symlink" >&2
  exit 1
fi
if [ ! -f "$plan" ]; then
  echo "NO_MISSION: $plan がない — mission-init.sh で新規ミッションを開始せよ"
  exit 0
fi

budget_dir="$(swarm_state_dir)/budget"

# 上限表示の単一ソース (fable-budget.conf)。欠落時はフォールバック既定値。
swarm_load_budget_conf
: "${FABLE_TASK_MAX:=1}" "${FABLE_MISSION_MAX:=2}" "${BUDGET_TASK_MAX_DEFAULT:=5}" "${BUDGET_MISSION_MAX_DEFAULT:=20}"

# 単一プロセス・SIGPIPE 回避の frontmatter 抽出 (最初の ^##[ \t]+ 見出し前のみを対象とし、\r を除去)
OVERRIDE_SLUG="${1:-}" awk '
  { sub(/\r$/, "") }
  /^##[ \t]+/ { exit }
  !slug_seen && /^# @fix_plan\.md — mission: / {
    s = $0
    sub(/^# @fix_plan\.md — mission: /, "", s)
    detected_slug = s
    slug_seen = 1
    next
  }
  /^- (goal|scale|depth|started): / {
    fm[++fm_n] = substr($0, 3)
  }
  END {
    slug = (ENVIRON["OVERRIDE_SLUG"] != "" ? ENVIRON["OVERRIDE_SLUG"] : detected_slug)
    if (slug == "") slug = "unknown"
    print "== mission: " slug
    for (i = 1; i <= fm_n; i++) print fm[i]
  }
' "$plan"

# Tasks テーブルの集計: 節スコープ (「## Tasks」で始まる見出しのうち最後に出現する節のみ、
# 見出し直後〜次の「# 」/「## 」見出し/EOF。コードフェンス内を無視し、非エスケープ | のみで分割、
# 不整形行は除外し warning 表示)。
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
    end = n + 1
    if (last_heading > 0) {
      fstate["in"] = 0
      for (j = last_heading + 1; j <= n; j++) {
        if (fence_step(lines[j], fstate)) continue
        if (lines[j] ~ /^#{1,2}[ \t]+/) { end = j; break }
      }
    }

    total = 0
    warn_count = 0
    if (last_heading > 0) {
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

        if (ncell != 8) {
          warn_count++
          trimmed = raw
          gsub(/^[ \t]+|[ \t]+$/, "", trimmed)
          wmsg[warn_count] = sprintf("  warning: malformed row (ncells=%d): %s", ncell, substr(trimmed, 1, 40))
          continue
        }
        if (cells[1] == "") {
          warn_count++
          trimmed = raw
          gsub(/^[ \t]+|[ \t]+$/, "", trimmed)
          wmsg[warn_count] = sprintf("  warning: malformed row (empty task-id): %s", substr(trimmed, 1, 40))
          continue
        }

        total++
        st = cells[5]
        st_key = (st != "" ? st : "(empty)")
        count[st_key]++
        d_id[total] = cells[1]
        d_status[total] = st
        d_summary[total] = cells[2]
      }
    }

    print "== tasks"
    if (total == 0) {
      print "  (タスク未登録 — Phase 2 PLAN 未完)"
    } else {
      nk = 0
      for (s in count) keys[++nk] = s
      for (a = 1; a <= nk; a++) {
        for (b = a + 1; b <= nk; b++) {
          if (keys[a] > keys[b]) {
            tmp = keys[a]; keys[a] = keys[b]; keys[b] = tmp
          }
        }
      }
      for (a = 1; a <= nk; a++) {
        printf "  %-16s %d\n", keys[a], count[keys[a]]
      }
      printf "  %-16s %d\n", "TOTAL", total
    }
    for (w = 1; w <= warn_count; w++) {
      print wmsg[w]
    }

    print "== blocked / in_progress detail"
    for (t = 1; t <= total; t++) {
      if (d_status[t] ~ /^(blocked(\([^)]*\))?|in_progress)$/) {
        printf "  [%s] %s — %s\n", d_status[t], d_id[t], d_summary[t]
      }
    }
  }' "$plan"

echo "== attempt budgets (default max ${BUDGET_TASK_MAX_DEFAULT}/task)"
if [ ! -L "$budget_dir" ] && [ -d "$budget_dir" ]; then
  found=0
  for f in "$budget_dir"/*; do
    [ ! -L "$f" ] && [ -f "$f" ] || continue
    b=$(basename -- "$f")
    case "$b" in
      _fable-*) continue ;;  # fable カウンタは下の専用節へ
      _mission-total-*) printf '  %-48s %s/%s (mission, default max)\n' "$b" "$(cat -- "$f")" "$BUDGET_MISSION_MAX_DEFAULT" ;;
      *) printf '  %-48s %s/%s\n' "$b" "$(cat -- "$f")" "$BUDGET_TASK_MAX_DEFAULT" ;;
    esac
    found=1
  done
  [ "$found" -eq 0 ] && echo "  (消費なし)"
else
  echo "  (消費なし)"
fi

echo "== fable spots (SWARM.md §1 スポット判断層: max ${FABLE_TASK_MAX}/task, ${FABLE_MISSION_MAX}/mission)"
fable_found=0
if [ ! -L "$budget_dir" ] && [ -d "$budget_dir" ]; then
  for f in "$budget_dir"/_fable-*; do
    [ ! -L "$f" ] && [ -f "$f" ] || continue
    b=$(basename -- "$f")
    case "$b" in
      _fable-mission-total-*) printf '  %-48s %s/%s\n' "$b" "$(cat -- "$f")" "$FABLE_MISSION_MAX" ;;
      *) printf '  %-48s %s/%s\n' "$b" "$(cat -- "$f")" "$FABLE_TASK_MAX" ;;
    esac
    fable_found=1
  done
fi
[ "$fable_found" -eq 0 ] && echo "  (消費なし)"
spot_log="$(swarm_state_dir)/fable-spot-log.jsonl"
if [ ! -L "$spot_log" ] && [ -f "$spot_log" ]; then
  echo "== fable spot log (last 3)"
  tail -n 3 -- "$spot_log" | sed 's/^/  /'
fi

echo "== active worktrees"
git -C "$root" worktree list | grep -F -- "$root/.claude/worktrees/" || echo "  (なし)"
