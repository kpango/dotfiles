#!/usr/bin/env bash
# Antigravity SessionStart Hook — logs session metadata
set -euo pipefail

PAYLOAD=$(head -c 65536 2>/dev/null || true)

printf -v TIMESTAMP '%(%Y-%m-%d %H:%M:%S)T' -1
SESSION_ID="unknown"

if command -v jq &>/dev/null && [[ -n "$PAYLOAD" ]]; then
    SESSION_ID=$(printf '%s' "$PAYLOAD" | jq -rs '(.[0] | if type == "object" then (.session_id // .sessionId) else null end) as $s | if ($s | type) == "string" and ($s | test("\\A[A-Za-z0-9._-]+\\z")) and $s != "." and $s != ".." and ($s | length) <= 128 then $s else "unknown" end' 2>/dev/null || echo unknown)
    SESSION_ID=${SESSION_ID:-unknown}
fi

HOME_DIR="${HOME:-$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6 || true)}"
HOME_DIR="${HOME_DIR:-${TMPDIR:-/tmp}}"
LOG_DIR="$HOME_DIR/.gemini/session-data"
SAFE_CWD=$(pwd 2>/dev/null | LC_ALL=C tr -d '\000-\037\177' || true)

(
    umask 077
    if [[ ! -L "$LOG_DIR" ]]; then
        mkdir -p "$LOG_DIR" 2>/dev/null || true
    fi
    if [[ -d "$LOG_DIR" && ! -L "$LOG_DIR" && ! -L "$LOG_DIR/sessions.log" ]]; then
        printf '[%s] AGY Session started: %s cwd=%s\n' "$TIMESTAMP" "${SESSION_ID:0:8}" "$SAFE_CWD" \
            | dd of="$LOG_DIR/sessions.log" oflag=nofollow,append,nonblock conv=notrunc status=none 2>/dev/null || true
    fi
) 2>/dev/null || true

# Refresh the model list `agy models` reports for this run; on failure the cache is marked unavailable.
HERE="$(cd -P "$(dirname "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -P "$HERE/../../.." && pwd)"
FETCH_SCRIPT="$ROOT/agent/scripts/fetch-harness-models.py"
if command -v python3 &>/dev/null && [[ -f "$FETCH_SCRIPT" ]]; then
    if command -v timeout &>/dev/null; then
        env -u LD_PRELOAD -u LD_AUDIT -u LD_LIBRARY_PATH -u GCONV_PATH \
            -u DYLD_INSERT_LIBRARIES -u DYLD_LIBRARY_PATH \
            -u PYTHONPATH -u PYTHONSTARTUP -u PYTHONHOME \
            -u PYTHONINSPECT -u PYTHONUSERBASE -u PYTHONEXECUTABLE \
            timeout -k 1 10 python3 -I -B "$FETCH_SCRIPT" agy >/dev/null 2>&1 || true
    else
        env -u LD_PRELOAD -u LD_AUDIT -u LD_LIBRARY_PATH -u GCONV_PATH \
            -u DYLD_INSERT_LIBRARIES -u DYLD_LIBRARY_PATH \
            -u PYTHONPATH -u PYTHONSTARTUP -u PYTHONHOME \
            -u PYTHONINSPECT -u PYTHONUSERBASE -u PYTHONEXECUTABLE \
            python3 -I -B "$FETCH_SCRIPT" agy >/dev/null 2>&1 || true
    fi
fi

printf '{"continue":true,"decision":"allow"}\n'

exit 0
