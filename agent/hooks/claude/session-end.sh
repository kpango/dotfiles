#!/usr/bin/env bash
set -euo pipefail

# Read the hook's stdin JSON once (stdin can only be read once) before deriving
# SESSION_ID; the EXTRA-metadata block below reuses this same INPUT.
# session_id comes from the hook's stdin JSON (a documented common hook input field;
# the undocumented CLAUDE_SESSION_ID env var is not used). jq validates the JSON
# value: it must be a string made only of ASCII A-Z a-z 0-9 . _ - and not "." or ".."
# (the same allowed set as `agent/scripts/test-hook-session-id.sh`'s
# `_sanitize_session_id`), otherwise "unknown". Checking in jq rather than with bash
# `[[ =~ ]]` avoids two problems: bash range matching is locale-dependent, and $()
# strips a trailing newline before bash could see it. \A...\z is used because `$` also
# matches just before a final newline.
INPUT=$(cat 2>/dev/null || true)
set +m
shopt -s lastpipe
_lp=0
: | _lp=1
SESSION_ID=""
TURN_COUNT=""
if [[ "$_lp" == 1 ]] && command -v jq &>/dev/null; then
    { printf '%s' "$INPUT" | jq -rsj '
        ((.[0] | if type == "object" then .session_id else null end) as $s | if ($s | type) == "string" and ($s | test("\\A[A-Za-z0-9._-]+\\z")) and $s != "." and $s != ".." then $s else "unknown" end) as $sid |
        (.[0] | if type == "object" then (.turn_count // .message_count // null) else null end | if type == "number" and . != 0 then tostring elif type == "string" and test("\\A[0-9]+\\z") and . != "0" then . else "" end) as $tc |
        $sid, "\u0000", $tc, "\u0000"
    ' 2>/dev/null; } 2>/dev/null | {
        IFS= read -r -d '' SESSION_ID || true
        IFS= read -r -d '' TURN_COUNT || true
    } || true
else
SESSION_ID=$(printf '%s' "$INPUT" | jq -rs '(.[0] | if type == "object" then .session_id else null end) as $s | if ($s | type) == "string" and ($s | test("\\A[A-Za-z0-9._-]+\\z")) and $s != "." and $s != ".." then $s else "unknown" end' 2>/dev/null || echo unknown)
    if [[ -n "$INPUT" ]] && command -v jq &>/dev/null; then
        TURN_COUNT=$(printf '%s' "$INPUT" | jq -rs '(.[0] | if type == "object" then (.turn_count // .message_count // null) else null end | if type == "number" and . != 0 then tostring elif type == "string" and test("\\A[0-9]+\\z") and . != "0" then . else "" end)' 2>/dev/null || true)
    fi
fi
SESSION_ID=${SESSION_ID:-unknown}
printf -v TIMESTAMP '%(%Y-%m-%d %H:%M:%S)T' -1
printf -v NOW_EPOCH '%(%s)T' -1

umask 077
LOG_DIR="${HOME}/.claude/session-data"
if [[ ! -L "$LOG_DIR" ]]; then
    mkdir -p "${LOG_DIR}" 2>/dev/null || true
fi

EXTRA=""
if [[ -n "$TURN_COUNT" ]]; then
    EXTRA=" turns=${TURN_COUNT}"
fi

# Compute session duration
DURATION=""
START_FILE="${LOG_DIR}/.session-${SESSION_ID:0:8}.start"
if [[ ! -L "$LOG_DIR" && -d "$LOG_DIR" && ! -L "$START_FILE" && -f "$START_FILE" ]]; then
    START_EPOCH=""
    IFS= read -r START_EPOCH < "$START_FILE" 2>/dev/null || true
    if [[ "$START_EPOCH" =~ ^[0-9]+$ ]] && (( ${#START_EPOCH} <= 18 && 10#$NOW_EPOCH >= 10#$START_EPOCH )); then
        ELAPSED=$(( 10#$NOW_EPOCH - 10#$START_EPOCH ))
        DURATION=" duration=${ELAPSED}s ($(( ELAPSED / 60 ))m$(( ELAPSED % 60 ))s)"
    fi
    rm -f -- "$START_FILE"
fi

# Get git repo/branch if available
GIT_INFO=""
if git rev-parse --git-dir >/dev/null 2>&1; then
    TOPLEVEL=$(git rev-parse --show-toplevel 2>/dev/null || true)
    REPO="${TOPLEVEL##*/}"
    BRANCH=$(git branch --show-current 2>/dev/null || true)
    BRANCH="${BRANCH:-detached}"
    if [[ "$REPO" == *[[:cntrl:]]* ]]; then
        REPO=$(printf '%s' "$REPO" | LC_ALL=C tr -d '\000-\037\177')
    fi
    if [[ "$BRANCH" == *[[:cntrl:]]* ]]; then
        BRANCH=$(printf '%s' "$BRANCH" | LC_ALL=C tr -d '\000-\037\177')
    fi
    if [[ -n "$REPO" ]]; then
        GIT_INFO=" repo=${REPO}@${BRANCH}"
    fi
fi

LOG_FILE="${LOG_DIR}/sessions.log"
if [[ ! -L "$LOG_DIR" && -d "$LOG_DIR" && ! -L "$LOG_FILE" ]]; then
    { printf '%s session-end%s%s%s\n' "$TIMESTAMP" "$DURATION" "$GIT_INFO" "$EXTRA" \
        | dd of="$LOG_FILE" oflag=nofollow,append,nonblock conv=notrunc status=none; } 2>/dev/null || true
fi
