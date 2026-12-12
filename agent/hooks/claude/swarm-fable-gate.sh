#!/usr/bin/env bash
# PreToolUse:Task|Agent hook — SWARM.md §1 スポット判断層の機械的ゲート。
# Agent/Task ツールで model:'fable' (および opus/max/@slow/@plan) を指定した起動は、
# budget-guard.sh --fable が発行した未消費 grant トークン (.fable-grants/) を 1 つ消費して
# 初めて許可される (1 grant = 1 スポーン)。
# grant なし・期限切れ (TTL 600s) はブロック。これにより「発動 4 条件 + 1 タスク 1 回・
# 1 ミッション 2 回」の prose 規範が hook レベルで閉じる (dmi:false 化の非 hook 強制点を解消)。
# subagent_type=debugger を model 未指定で起動する試みには警告のみ (非ブロッキング —
# 「Fixer は model: sonnet を明示」の注意喚起。fork や inherit 全般は判定不能のため対象外)。
# fail-open 方針: jq 欠如・入力パース不能時は exit 0 (security-gate.sh と同じ縮退。
# 本 hook は予算ゲートであり安全ゲートではない)。
set -uo pipefail # -e は意図的に不使用: fail-open 方針 (途中コマンドの失敗でブロックに倒さない)

command -v jq >/dev/null 2>&1 || exit 0

# Bounded stdin (64 KiB) directly into single jq pass; raw NUL or malformed JSON fails open (exit 0).
# Control chars are stripped from tool/model/subagent (prevents gate bypass via injected ctrl chars)
# and mapped to space in marker (ensures strict tid regex rejects any ctrl/NUL inside [fable-spot:...]).
parsed=$(head -c 65536 | jq -r '
  if type != "object" then empty else
  [
    (.tool_name // "" | if type == "string" then gsub("[\\x00-\\x1f\\x7f]"; "") else "" end),
    ((.tool_input | if type == "object" then .model // "" else "" end)
      | if type == "string" then gsub("[\\x00-\\x1f\\x7f]"; "") else "" end),
    ((.tool_input | if type == "object" then .subagent_type // "" else "" end)
      | if type == "string" then gsub("[\\x00-\\x1f\\x7f]"; "") else "" end),
    ((.tool_input | if type == "object" then .prompt // "" else "" end)
      | if type == "string" then . else "" end
      | ([match("\\[fable-spot:[^\\]]+\\]")] | .[0].string // "")
      | gsub("[\\x00-\\x1f\\x7f]"; " ")),
    "_"
  ] | join("\u001f")
  end
' 2>/dev/null || true)

[ -n "$parsed" ] || exit 0
IFS=$'\x1f' read -r tool model subagent marker _ <<<"$parsed"
case "$tool" in Task | Agent) ;; *) exit 0 ;; esac

# 非ブロッキングな情報提示は session-start.sh と同じ additionalContext 慣行に従う
info() {
    jq -nc --arg ctx "$1" '{hookSpecificOutput: {hookEventName: "PreToolUse", additionalContext: $ctx}}' 2>/dev/null || true
}

# Lowercase and trim leading/trailing spaces on model before matching.
model_lc="${model,,}"
model_lc="${model_lc#"${model_lc%%[![:space:]]*}"}"
model_lc="${model_lc%"${model_lc##*[![:space:]]}"}"

case "$model_lc" in
    *fable* | *opus* | max | @slow | @plan)
        ;;
    *)
        if [ "$subagent" = "debugger" ] && [ -z "$model_lc" ]; then
            info "swarm-fable-gate: debugger を model 未指定で起動しようとしている — debugger の frontmatter は model: inherit のため Fable/Max セッションでは暗黙に Fable/Max を消費する。swarm の Fixer は model: \"High\" (または \"sonnet\") を明示すること (SWARM.md §1)"
        fi
        exit 0
        ;;
esac

# Strict allowlisted KEY=INT parser for fable-budget.conf (no shell sourcing / no eval).
_load_fable_conf() {
    local conf="$1" my_uid conf_uid conf_size line key val
    [ ! -L "$conf" ] && [ -f "$conf" ] || return 0
    my_uid=$(id -u)
    conf_uid=$(stat -c '%u' -- "$conf" 2>/dev/null || echo -1)
    if [ "$conf_uid" != "$my_uid" ] && [ "$conf_uid" != "0" ]; then
        return 0
    fi
    conf_size=$(stat -c '%s' -- "$conf" 2>/dev/null || echo 0)
    if [[ ! "$conf_size" =~ ^[0-9]+$ ]] || (( ${#conf_size} > 10 || 10#$conf_size > 65536 )); then
        return 0
    fi
    local LC_ALL=C
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        case "$line" in
            '' | '#'*) continue ;;
        esac
        if [[ "$line" =~ ^[[:space:]]*([A-Z0-9_]+)=([0-9]+)[[:space:]]*(#.*)?$ ]]; then
            key="${BASH_REMATCH[1]}"
            val="${BASH_REMATCH[2]}"
            if (( ${#val} <= 9 )); then
                case "$key" in
                    FABLE_GRANT_TTL_SECONDS)
                        if (( 10#$val >= 1 )); then
                            FABLE_GRANT_TTL_SECONDS=$((10#$val))
                        fi
                        ;;
                esac
            fi
        fi
    done <"$conf"
}

grants_dir="$HOME/.claude/session-data/swarm/budget/.fable-grants"
# ROOT解決(readlink -fでファイル自身のsymlinkを先に解決してからdirnameする)の理由:
# merged directory化(ディレクトリ全体symlink→per-file symlink)後は`dirname`がファイル名を落として
# から評価されるため、`cd -P dirname($BASH_SOURCE)`だけではファイル自身のsymlinkが未解決のまま
# (実測で確認済み)。
HERE="$(cd -P "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -P "$HERE/../../.." && pwd)"
# TTL の単一ソース (fable-budget.conf)。欠落時はフォールバック既定値 600s。
conf="${FABLE_BUDGET_CONF:-$ROOT/agent/skills/swarm-implement/scripts/fable-budget.conf}"
FABLE_GRANT_TTL_SECONDS=600
_load_fable_conf "$conf"
ttl=$FABLE_GRANT_TTL_SECONDS

block() {
    # exit 2 時、Claude Codeはstdoutを無視しstderrのみ読む(公式仕様) — reasonは必ずstderrへ出力する。
    echo "[swarm-fable-gate] FABLE_GATE: $1" >&2
    exit 2
}

_is_valid_tid() {
    local LC_ALL=C
    [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]]
}

# grant は task に束縛される: スポーン prompt の [fable-spot:<task-id>] マーカーと
# grant ファイル名 (<epoch_nanos>-<task-id>) の task-id を突き合わせ、同一 task の grant
# のみ消費する。これが無いと、budget-guard を通していない別 task のスポーンが他 task の
# grant を黙って窃取できてしまう (集約上限は保たれるが帰属が壊れる)。
[ -n "$marker" ] || block "fable スポーンの prompt に [fable-spot:<task-id>] マーカーが無い — grant は task に束縛される。budget-guard.sh --fable に渡したのと同一の task-id を prompt に含めること (SWARM.md §1 スポット判断層)"
tid="${marker#\[fable-spot:}"
tid="${tid%\]}"
_is_valid_tid "$tid" || block "fable-spot の task-id '$tid' が不正 — ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\$ に一致する必要がある ('.'/'..' や先頭 '-'・'.'・'/'・制御文字は不可)"

no_grant_msg="task '$tid' の未消費 fable grant が無い — budget-guard.sh --fable <task-id> [--mission=<slug>] を先に通すこと (発動 4 条件・回数上限は SWARM.md §1 スポット判断層。grant は発行から ${ttl}s で失効・1 grant = 1 スポーン・task 束縛)"

[ ! -L "$grants_dir" ] && [ -d "$grants_dir" ] || block "$no_grant_msg"

# grant消費ループ(TTL失効チェック+mvによる原子的消費)はswarm-write-scope-gate.shと
# 一字一句同一だったため agent/skills/swarm-implement/scripts/swarm-lint-lib.sh の
# grant_consume() へ統合済み(2026-09-03)。$ROOT は上記conf解決と同じ`cd -P`物理解決由来。
lint_lib="$ROOT/agent/skills/swarm-implement/scripts/swarm-lint-lib.sh"
# shellcheck disable=SC1090
[ ! -L "$lint_lib" ] && [ -f "$lint_lib" ] && . "$lint_lib"
consumed=""
if command -v grant_consume >/dev/null 2>&1; then
    consumed=$(grant_consume "$grants_dir" "$ttl" "$tid") || consumed=""
fi

[ -n "$consumed" ] || block "$no_grant_msg"

info "swarm-fable-gate: fable spot grant consumed ($consumed, task=$tid)"
exit 0
