#!/usr/bin/env bash
# SessionStart hook — logs session start metadata
set -euo pipefail

# Read the hook's stdin JSON once, before deriving SESSION_ID; nothing else in this
# file reads stdin.
# session_id comes from the hook's stdin JSON (a documented common hook input field;
# the undocumented CLAUDE_SESSION_ID env var is not used). jq validates the JSON
# value: it must be a string made only of ASCII A-Z a-z 0-9 . _ - and not "." or ".."
# (the same allowed set as _sanitize_session_id), otherwise "unknown".
# Checking in jq rather than with bash `[[ =~ ]]` avoids two problems: bash range
# matching is locale-dependent, and $() strips a trailing newline before bash could
# see it. \A...\z is used because `$` also matches just before a final newline.
INPUT=$(cat 2>/dev/null || true)
SESSION_ID=$(printf '%s' "$INPUT" | jq -rs '(.[0] | if type == "object" then .session_id else null end) as $s | if ($s | type) == "string" and ($s | test("\\A[A-Za-z0-9._-]+\\z")) and $s != "." and $s != ".." then $s else "unknown" end' 2>/dev/null || echo unknown)
SESSION_ID=${SESSION_ID:-unknown}
printf -v TIMESTAMP '%(%Y-%m-%d %H:%M:%S)T' -1
printf -v NOW_EPOCH '%(%s)T' -1

# Log session start
umask 077
LOG_DIR="$HOME/.claude/session-data"
if [[ ! -L "$LOG_DIR" ]]; then
    mkdir -p "$LOG_DIR" 2>/dev/null || true
fi

if [[ ! -L "$LOG_DIR" && -d "$LOG_DIR" ]]; then
    START_FILE="$LOG_DIR/.session-${SESSION_ID:0:8}.start"
    if [[ ! -L "$START_FILE" ]]; then
        TMP_START=$(mktemp "$LOG_DIR/.session-start.XXXXXX" 2>/dev/null || true)
        if [[ -n "$TMP_START" ]]; then
            if printf '%s\n' "$NOW_EPOCH" > "$TMP_START" 2>/dev/null; then
                mv -f -- "$TMP_START" "$START_FILE" 2>/dev/null || rm -f -- "$TMP_START" 2>/dev/null || true
            else
                rm -f -- "$TMP_START" 2>/dev/null || true
            fi
        fi
    fi

    CWD=$(pwd 2>/dev/null || true)
    if [[ "$CWD" == *[[:cntrl:]]* ]]; then
        CWD=$(printf '%s' "$CWD" | LC_ALL=C tr -d '\000-\037\177')
    fi

    LOG_FILE="$LOG_DIR/sessions.log"
    if [[ ! -L "$LOG_FILE" ]]; then
        { printf '[%s] Session started: %s cwd=%s\n' "$TIMESTAMP" "${SESSION_ID:0:8}" "$CWD" \
            | dd of="$LOG_FILE" oflag=nofollow,append,nonblock conv=notrunc status=none; } 2>/dev/null || true
    fi
fi

printf '{"continue":true,"suppressOutput":true}'
