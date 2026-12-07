#!/usr/bin/env bash
# PermissionRequest hook — auto-approve safe read-only tool calls, log others
set -euo pipefail

# ~/.claude/hooks は claude/hooks/ と agent/hooks/claude/ の2ソースを合成した「merged directory」
# (per-file symlink、2026-09-03のagent-hooks-and-pi-agents-unificationミッション以降)であり、
# ディレクトリ自体はsymlinkではない — `dirname`はファイル名を落としてから評価されるため、
# `cd -P dirname($BASH_SOURCE)`だけでは(ファイル自身のsymlinkが未解決のまま)ディレクトリの
# 物理パスは実体ディレクトリへ到達しない(実測で確認済み)。`readlink -f`でファイル自身の
# symlinkを先に解決してから`dirname`する必要がある(GNU coreutils限定、sync-verify.shの
# 既存コメントと同じ制約。security-gate.sh・write-security-gate.shと同じ理由)。
HERE="$(cd -P -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -P -- "$HERE/../../.." && pwd)"
RULES_FILE="$ROOT/agent/security-rules.json"

INPUT=$(cat 2>/dev/null || true)
printf -v TIMESTAMP '%(%Y-%m-%d %H:%M:%S)T' -1

_JQ_CLEAN_DEF='
def strip_ctrl:
  gsub("\\x1b\\[[0-9;?]*[ -/]*[@-~]"; "")
  | gsub("\\x1b\\][^\\x07\\x1b]*(\\x07|\\x1b\\\\)"; "")
  | gsub("[\r\n\t]"; " ")
  | gsub("[\\x00-\\x1f\\x7f]"; "");
def redact:
  gsub("(?<p>(?i:bearer)[ \\t]+)[^ \\t\"'\''`,;]+"; "\(.p)[REDACTED]")
  | gsub("(?<p>[a-zA-Z][a-zA-Z0-9+.-]*://[^ \\t/:@]+:)[^ \\t/@]+(?<s>@)"; "\(.p)[REDACTED]\(.s)")
  | gsub("(?<p>(?i:(?:[A-Za-z0-9_]*_)?(?:TOKEN|SECRET|PASSWORD|API_KEY))[ \\t]*[:=][ \\t]*)(?:\"[^\"\\n]*\"|'\''[^'\''\\n]*'\''|[^ \\t\"'\''`,;]+)"; "\(.p)[REDACTED]")
  | gsub("\\bgh[pousr]_[A-Za-z0-9_]{6,}"; "[REDACTED]")
  | gsub("\\bsk-[A-Za-z0-9_-]{8,}"; "[REDACTED]")
  | gsub("\\bxox[baprs]-[A-Za-z0-9-]{6,}"; "[REDACTED]")
  | gsub("\\bAKIA[0-9A-Z]{12,}"; "[REDACTED]");
'

TOOL="unknown"
RULE=""
CMD=""
FILE_PATH=""
DIR_PATH=""
HAS_JQ=0

if command -v jq &>/dev/null; then
    HAS_JQ=1
    set +m
    shopt -s lastpipe
    _lp=0
    : | _lp=1
    if [[ "$_lp" == 1 ]]; then
        TOOL=""
        { printf '%s' "$INPUT" | jq -rsj "$_JQ_CLEAN_DEF"'
            (.[0] | if type == "object" then . else {} end) as $d |
            (($d.tool_name // "unknown") | tostring | .[0:128] | strip_ctrl | redact) as $tool |
            (($d.rule // "") | tostring | .[0:128] | strip_ctrl | redact) as $rule |
            ($d.tool_input | if type == "object" then . else {} end) as $ti |
            ($ti.command | if type == "string" then (if contains("\u0000") then "\u0001" else . end) else "" end) as $cmd |
            ($ti.file_path | if type == "string" then (if contains("\u0000") then "\u0001" else . end) else "" end) as $fp |
            ($ti.path | if type == "string" then (if contains("\u0000") then "\u0001" else . end) else "" end) as $dp |
            $tool, "\u0000", $rule, "\u0000", $cmd, "\u0000", $fp, "\u0000", $dp, "\u0000"
        ' 2>/dev/null; } 2>/dev/null | {
            IFS= read -r -d '' TOOL || true
            IFS= read -r -d '' RULE || true
            IFS= read -r -d '' CMD || true
            IFS= read -r -d '' FILE_PATH || true
            IFS= read -r -d '' DIR_PATH || true
        } || true
        TOOL="${TOOL:-unknown}"
    else
        # Fallback when monitor mode prevents lastpipe
        TOOL=$(printf '%s' "$INPUT" | jq -rs "$_JQ_CLEAN_DEF"' (.[0] | if type == "object" then (.tool_name // "unknown") else "unknown" end) | tostring | .[0:128] | strip_ctrl | redact' 2>/dev/null || echo "unknown")
        TOOL="${TOOL:-unknown}"
        RULE=$(printf '%s' "$INPUT" | jq -rs "$_JQ_CLEAN_DEF"' (.[0] | if type == "object" then (.rule // "") else "" end) | tostring | .[0:128] | strip_ctrl | redact' 2>/dev/null || true)
        CMD=$(printf '%s' "$INPUT" | jq -rs '.[0] | if type == "object" and (.tool_input | type) == "object" and (.tool_input.command | type) == "string" then (if (.tool_input.command | contains("\u0000")) then "\u0001" else .tool_input.command end) else "" end' 2>/dev/null || true)
        FILE_PATH=$(printf '%s' "$INPUT" | jq -rs '.[0] | if type == "object" and (.tool_input | type) == "object" and (.tool_input.file_path | type) == "string" then (if (.tool_input.file_path | contains("\u0000")) then "\u0001" else .tool_input.file_path end) else "" end' 2>/dev/null || true)
        DIR_PATH=$(printf '%s' "$INPUT" | jq -rs '.[0] | if type == "object" and (.tool_input | type) == "object" and (.tool_input.path | type) == "string" then (if (.tool_input.path | contains("\u0000")) then "\u0001" else .tool_input.path end) else "" end' 2>/dev/null || true)
    fi
fi

log_outcome() {
    local outcome="$1"
    umask 077
    local log_dir="${HOME}/.claude/session-data"
    if [[ ! -L "$log_dir" ]]; then
        mkdir -p "$log_dir" 2>/dev/null || true
    fi
    local log_file="${log_dir}/sessions.log"
    if [[ ! -L "$log_dir" && -d "$log_dir" && ! -L "$log_file" ]]; then
        { printf '%s permission-request: tool=%s rule=%s outcome=%s\n' "$TIMESTAMP" "$TOOL" "$RULE" "$outcome" \
            | dd of="$log_file" oflag=nofollow,append,nonblock conv=notrunc status=none; } 2>/dev/null || true
    fi
}

allow() {
    printf '{"decision":"allow","reason":"%s","hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}\n' "$1"
    log_outcome "allow"
    exit 0
}

load_sensitive_pattern() {
    # agent/security-rules.json の sensitive_write_path_rules を正典とする
    # (agent/hooks/claude/write-security-gate.sh・agent/hooks/agy/security-gate.shと
    # 同一データ)。ルールデータ欠落・破損時は fail-safe: 判定不能な全対象を
    # センシティブ扱いにして(常にマッチする`.`へフォールバック)自動承認をスキップする。
    SENSITIVE_PATH_PATTERN=$(jq -r '(.sensitive_write_path_rules // []) | map(.pattern) | join("|")' "$RULES_FILE" 2>/dev/null || true)
    if [[ -z "$SENSITIVE_PATH_PATTERN" ]]; then
        SENSITIVE_PATH_PATTERN='.'
    fi
}

is_sensitive_path() {
    local p="$1"
    [[ -z "$p" ]] && return 1
    [[ "$p" == *[[:cntrl:]]* ]] && return 0
    case "$p" in
        $'\x7e') p="$HOME" ;;
        $'\x7e/'*) p="${HOME}${p#?}" ;;
    esac
    if printf '%s\n' "$p" | grep -qiP "$SENSITIVE_PATH_PATTERN"; then
        return 0
    fi
    local resolved
    resolved=$(realpath -m -- "$p" 2>/dev/null) || true
    local check="${resolved:-$p}"
    if printf '%s\n' "$check" | grep -qiP "$SENSITIVE_PATH_PATTERN"; then
        return 0
    fi
    return 1
}

# Auto-approve for known safe read-only patterns (only when jq is available)
if (( HAS_JQ )); then
    case "${TOOL}" in
        Read|Glob|Grep|LS)
            load_sensitive_pattern
            READ_SENSITIVE_HIT=0
            if [[ -z "$FILE_PATH" && -z "$DIR_PATH" ]]; then
                # Read without file_path is malformed; Glob/Grep/LS without path search PWD.
                if [[ "$TOOL" == "Read" ]] || is_sensitive_path "$PWD"; then
                    READ_SENSITIVE_HIT=1
                fi
            else
                for _p in "$FILE_PATH" "$DIR_PATH"; do
                    if [[ -n "$_p" ]] && is_sensitive_path "$_p"; then
                        READ_SENSITIVE_HIT=1
                        break
                    fi
                done
            fi
            if (( ! READ_SENSITIVE_HIT )); then
                allow "read-only tool auto-approved"
            fi
            ;;
        Bash)
            # Empty or unparsed command passes through silently (never fail-open allow).
            # Structural guard, in place of an earlier denylist of individual shell
            # metacharacters (`;`/`&`/`|`/backtick/`$(`/`*`/`?`/`[`/`{`). Four rounds of
            # adversarial review each found a metacharacter or technique the denylist had
            # missed — process substitution (`<(`/`>(`), a bare backslash (bash resolves
            # `\n` in an unquoted word down to the literal letter `n`, so
            # ".credentials.jso\n" executes as ".credentials.json"), and others. A denylist
            # is only ever as complete as its authors' imagination; this instead allowlists
            # the character set a simple, non-chaining, non-substituting command can be
            # built from — letters, digits, space, and `.` `/` `:` `=` `,` `@` `%` `+` `~`
            # `_` `-` `'` `"` — and rejects anything containing a character outside it,
            # falling through to the normal permission flow.
            ALLOWED_CMD_CHARS="[^A-Za-z0-9 ._/:=,@%+~'\"-]"
            if [[ -z "$CMD" ]]; then
                :
            elif [[ "$CMD" =~ $ALLOWED_CMD_CHARS ]]; then
                :
            elif ! printf '%s\n' "$CMD" | grep -qE \
                '^(git (status|log|diff|show|branch|tag|remote -v|describe|rev-parse)|'\
'ls\b|ll\b|la\b|cat\b|head\b|tail\b|'\
'grep\b|rg\b|find\b|wc\b|stat\b|file\b|du\b|df\b|'\
'which\b|command -v\b|type\b|echo\b|printf\b|pwd\b|'\
'python3 -m json\.tool\b|jq -r?\b|'\
'go (version|env|list)\b|cargo (--version|metadata)\b|'\
'codegraph (status|files|query|hook status)\b|'\
'pass show\b|'\
'paru (-Ss|-Qi|-Si|-Sl|-Ql|-Qu|-Q)\b|'\
'cargo fmt --check\b|'\
'tmux (list-sessions|list-windows|list-panes|show-options|display-message)\b|'\
'make (proto/(all|go|swagger)|license|format|lint|test|test/rust|build|update|init|help)\b|'\
'buf (lint|breaking|format|check)\b|'\
'kubectl (get|describe|logs|top|explain|api-resources|version)\b|'\
'docker (ps|logs|inspect|images|stats|version|info)\b|'\
'helm (list|status|get|version|history|show)\b|'\
'systemctl (status|is-active|is-enabled|list-units|list-timers)\b|'\
'journalctl\b|'\
'rtk (gain|discover|--version)\b|'\
'cargo (check|clippy|audit|tree)\b|'\
'rustup (show|target|toolchain)\b|'\
'bun (outdated|audit|pm ls)\b)'; then
                :
            else
                # `eval "words=($CMD)"` is safe here because $CMD has already passed the
                # character allowlist above (no `$`, backtick, `(`, `;`, `&`, `|`).
                load_sensitive_pattern
                SENSITIVE_HIT=0
                words=()
                if printf '%s\n' "$CMD" | grep -qiP "$SENSITIVE_PATH_PATTERN"; then
                    SENSITIVE_HIT=1
                elif ! eval "words=($CMD)" 2>/dev/null; then
                    SENSITIVE_HIT=1
                else
                    for word in "${words[@]}"; do
                        case "$word" in
                            -*=*) value="${word#*=}" ;;
                            -*) continue ;;
                            *) value="$word" ;;
                        esac
                        if is_sensitive_path "$value"; then
                            SENSITIVE_HIT=1
                            break
                        fi
                    done
                fi

                if (( ! SENSITIVE_HIT )); then
                    allow "read-only bash command auto-approved"
                fi
            fi
            ;;
    esac
fi

# Pass through — let Claude Code handle the permission dialog
log_outcome "passthrough"
exit 0
