#!/usr/bin/env bash
set -euo pipefail
INPUT=$(cat 2>/dev/null || true)
printf -v TIMESTAMP '%(%Y-%m-%d %H:%M:%S)T' -1
# session_id comes from the hook's stdin JSON (a documented common hook input field;
# the undocumented CLAUDE_SESSION_ID env var is not used). jq validates the JSON
# value: it must be a string made only of ASCII A-Z a-z 0-9 . _ - and not "." or ".."
# (the same allowed set as `agent/scripts/test-hook-session-id.sh`'s
# `_sanitize_session_id`), otherwise "unknown". Checking in jq rather than with bash
# `[[ =~ ]]` avoids two problems: bash range matching is locale-dependent, and $()
# strips a trailing newline before bash could see it. \A...\z is used because `$` also
# matches just before a final newline.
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

set +m
shopt -s lastpipe
_lp=0
: | _lp=1
SESSION_ID=""
TOOL=""
ERROR=""
if [[ "$_lp" == 1 ]] && command -v jq &>/dev/null; then
    { printf '%s' "$INPUT" | jq -rsj "$_JQ_CLEAN_DEF"'
        ((.[0] | if type == "object" then .session_id else null end) as $s | if ($s | type) == "string" and ($s | test("\\A[A-Za-z0-9._-]+\\z")) and $s != "." and $s != ".." then $s else "unknown" end) as $sid |
        (.[0] | if type == "object" then (.tool_name // "unknown") else "unknown" end | tostring | .[0:128] | strip_ctrl) as $tool |
        (.[0] | if type == "object" then (.error // "unknown error") else "unknown error" end | tostring | .[0:200] | strip_ctrl | redact) as $err |
        $sid, "\u0000", $tool, "\u0000", $err, "\u0000"
    ' 2>/dev/null; } 2>/dev/null | {
        IFS= read -r -d '' SESSION_ID || true
        IFS= read -r -d '' TOOL || true
        IFS= read -r -d '' ERROR || true
    } || true
else
SESSION_ID=$(printf '%s' "$INPUT" | jq -rs '(.[0] | if type == "object" then .session_id else null end) as $s | if ($s | type) == "string" and ($s | test("\\A[A-Za-z0-9._-]+\\z")) and $s != "." and $s != ".." then $s else "unknown" end' 2>/dev/null || echo unknown)
    if command -v jq &>/dev/null; then
        _pair=$(printf '%s' "$INPUT" | jq -rs "$_JQ_CLEAN_DEF"'
            (.[0] | if type == "object" then (.tool_name // "unknown") else "unknown" end | tostring | .[0:128] | strip_ctrl) as $tool |
            (.[0] | if type == "object" then (.error // "unknown error") else "unknown error" end | tostring | .[0:200] | strip_ctrl | redact) as $err |
            $tool + "\n" + $err
        ' 2>/dev/null || true)
        if [[ -n "$_pair" ]]; then
            TOOL="${_pair%%$'\n'*}"
            ERROR="${_pair#*$'\n'}"
        fi
    fi
fi
SESSION_ID=${SESSION_ID:-unknown}
TOOL=${TOOL:-unknown}
ERROR=${ERROR:-unknown error}
ERROR_SHORT="${ERROR:0:200}"

umask 077
LOG_DIR="${HOME}/.claude/session-data"
if [[ ! -L "$LOG_DIR" ]]; then
    mkdir -p "${LOG_DIR}" 2>/dev/null || true
fi

SESSIONS_LOG="${LOG_DIR}/sessions.log"
FAILURES_LOG="${LOG_DIR}/tool-failures.log"
if [[ ! -L "$LOG_DIR" && -d "$LOG_DIR" ]]; then
    if [[ ! -L "$SESSIONS_LOG" ]]; then
        { printf '%s TOOL_FAILURE session=%s %s: %s\n' "$TIMESTAMP" "${SESSION_ID:0:8}" "$TOOL" "$ERROR_SHORT" \
            | dd of="$SESSIONS_LOG" oflag=nofollow,append,nonblock conv=notrunc status=none; } 2>/dev/null || true
    fi
    if [[ ! -L "$FAILURES_LOG" ]]; then
        { printf '%s session=%s tool=%s: %s\n' "$TIMESTAMP" "${SESSION_ID:0:8}" "$TOOL" "$ERROR_SHORT" \
            | dd of="$FAILURES_LOG" oflag=nofollow,append,nonblock conv=notrunc status=none; } 2>/dev/null || true
    fi
fi

if command -v dunstify &>/dev/null; then
    shopt -u patsub_replacement 2>/dev/null || true
    NOTIFY_BODY="${TOOL}: ${ERROR_SHORT:0:100}"
    NOTIFY_BODY="${NOTIFY_BODY//&/&amp;}"
    NOTIFY_BODY="${NOTIFY_BODY//</&lt;}"
    NOTIFY_BODY="${NOTIFY_BODY//>/&gt;}"
    if command -v timeout &>/dev/null; then
        timeout 2 dunstify -u critical -- "Claude Code: Tool Failure" "$NOTIFY_BODY" </dev/null >/dev/null 2>&1 || true
    else
        dunstify -u critical -- "Claude Code: Tool Failure" "$NOTIFY_BODY" </dev/null >/dev/null 2>&1 || true
    fi
fi
