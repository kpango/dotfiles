#!/usr/bin/env bash
# StopFailure hook — log agent stop failures (timeout, max turns, etc.)
set -euo pipefail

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
def nonempty_str:
  if type == "string" and . != "" then . else null end;
'

SESSION_ID=""
STOP_REASON=""
ERROR_DETAILS=""
LAST_MSG=""

if command -v jq &>/dev/null; then
    set +m
    shopt -s lastpipe
    _lp=0
    : | _lp=1
    if [[ "$_lp" == 1 ]]; then
        { printf '%s' "$INPUT" | jq -rsj "$_JQ_CLEAN_DEF"'
            (.[0] | if type == "object" then . else {} end) as $d |
            (($d.session_id) as $s | if ($s | type) == "string" and ($s | test("\\A[A-Za-z0-9._-]+\\z")) and $s != "." and $s != ".." then $s else "unknown" end) as $sid |
            (
                (($d.error | if type == "string" and . != "" then . elif type == "object" then ((.type | nonempty_str) // (.message | nonempty_str)) else null end)
                 // ($d.error_type | nonempty_str)
                 // ($d.stop_reason | nonempty_str)
                 // "unknown")
                | tostring | .[0:128] | strip_ctrl | redact | gsub(" "; "_")
                | if . == "" then "unknown" else . end
            ) as $reason |
            (($d.error_details // "") | tostring | .[0:200] | strip_ctrl | redact) as $details |
            (($d.last_assistant_message // "") | tostring | .[0:200] | strip_ctrl | redact) as $last_msg |
            $sid, "\u0000", $reason, "\u0000", $details, "\u0000", $last_msg, "\u0000"
        ' 2>/dev/null; } 2>/dev/null | {
            IFS= read -r -d '' SESSION_ID || true
            IFS= read -r -d '' STOP_REASON || true
            IFS= read -r -d '' ERROR_DETAILS || true
            IFS= read -r -d '' LAST_MSG || true
        } || true
    else
        SESSION_ID=$(printf '%s' "$INPUT" | jq -rs '(.[0] | if type == "object" then .session_id else null end) as $s | if ($s | type) == "string" and ($s | test("\\A[A-Za-z0-9._-]+\\z")) and $s != "." and $s != ".." then $s else "unknown" end' 2>/dev/null || echo "unknown")
        STOP_REASON=$(printf '%s' "$INPUT" | jq -rs "$_JQ_CLEAN_DEF"' (.[0] | if type == "object" then ((.error | if type == "string" and . != "" then . elif type == "object" then ((.type | nonempty_str) // (.message | nonempty_str)) else null end) // (.error_type | nonempty_str) // (.stop_reason | nonempty_str) // "unknown") else "unknown" end) | tostring | .[0:128] | strip_ctrl | redact | gsub(" "; "_") | if . == "" then "unknown" else . end' 2>/dev/null || echo "unknown")
        ERROR_DETAILS=$(printf '%s' "$INPUT" | jq -rs "$_JQ_CLEAN_DEF"' (.[0] | if type == "object" then (.error_details // "") else "" end) | tostring | .[0:200] | strip_ctrl | redact' 2>/dev/null || true)
        LAST_MSG=$(printf '%s' "$INPUT" | jq -rs "$_JQ_CLEAN_DEF"' (.[0] | if type == "object" then (.last_assistant_message // "") else "" end) | tostring | .[0:200] | strip_ctrl | redact' 2>/dev/null || true)
    fi
fi

SESSION_ID="${SESSION_ID:-unknown}"
STOP_REASON="${STOP_REASON:-unknown}"

umask 077
LOG_DIR="${HOME}/.claude/session-data"
if [[ ! -L "$LOG_DIR" ]]; then
    mkdir -p "${LOG_DIR}" 2>/dev/null || true
fi

SESSIONS_LOG="${LOG_DIR}/sessions.log"
FAILURES_LOG="${LOG_DIR}/stop-failures.log"
if [[ ! -L "$LOG_DIR" && -d "$LOG_DIR" ]]; then
    if [[ ! -L "$SESSIONS_LOG" ]]; then
        { printf '%s stop-failure session=%s reason=%s%s%s\n' \
            "$TIMESTAMP" "${SESSION_ID:0:8}" "$STOP_REASON" \
            "${ERROR_DETAILS:+ details=$ERROR_DETAILS}" "${LAST_MSG:+ msg=$LAST_MSG}" \
            | dd of="$SESSIONS_LOG" oflag=nofollow,append,nonblock conv=notrunc status=none; } 2>/dev/null || true
    fi
    if [[ ! -L "$FAILURES_LOG" ]]; then
        { printf '%s session=%s reason=%s%s%s\n' \
            "$TIMESTAMP" "${SESSION_ID:0:8}" "$STOP_REASON" \
            "${ERROR_DETAILS:+ details=$ERROR_DETAILS}" "${LAST_MSG:+ msg=$LAST_MSG}" \
            | dd of="$FAILURES_LOG" oflag=nofollow,append,nonblock conv=notrunc status=none; } 2>/dev/null || true
    fi
fi

if command -v dunstify &>/dev/null; then
    shopt -u patsub_replacement 2>/dev/null || true
    NOTIFY_BODY="reason=${STOP_REASON}"
    [[ -n "$ERROR_DETAILS" ]] && NOTIFY_BODY+=" (${ERROR_DETAILS:0:100})"
    NOTIFY_BODY="${NOTIFY_BODY:0:140}"
    NOTIFY_BODY="${NOTIFY_BODY//&/&amp;}"
    NOTIFY_BODY="${NOTIFY_BODY//</&lt;}"
    NOTIFY_BODY="${NOTIFY_BODY//>/&gt;}"
    if command -v timeout &>/dev/null; then
        timeout 2 dunstify -u critical -- "Claude Code: Stop Failure" "$NOTIFY_BODY" </dev/null >/dev/null 2>&1 || true
    else
        dunstify -u critical -- "Claude Code: Stop Failure" "$NOTIFY_BODY" </dev/null >/dev/null 2>&1 || true
    fi
fi

exit 0
