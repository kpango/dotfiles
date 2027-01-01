#!/usr/bin/env bash
# PreCompact hook — record session/git state before context compaction
# (previously also ran `graphify update .` here; removed with graphify's retirement)
set -euo pipefail

INPUT=$(cat 2>/dev/null || true)
printf -v TIMESTAMP '%(%Y-%m-%d %H:%M:%S)T' -1

SESSION_ID="unknown"
if command -v jq &>/dev/null; then
    SESSION_ID=$(printf '%s' "$INPUT" | jq -rsj '
        (.[0] | if type == "object" then .session_id else null end) as $s |
        if ($s | type) == "string" and ($s | test("\\A[A-Za-z0-9._-]+\\z")) and $s != "." and $s != ".." then $s else "unknown" end
    ' 2>/dev/null || echo "unknown")
    SESSION_ID="${SESSION_ID:-unknown}"
fi

_sanitize_git_field() {
    local s="$1"
    s="${s:0:128}"
    if [[ "$s" == *$'\x1b'* ]]; then
        while [[ "$s" =~ $'\x1b'\[[0-9\;\?]*[[:alpha:]@] ]]; do
            s="${s//"${BASH_REMATCH[0]}"/}"
        done
    fi
    s="${s//[[:cntrl:]]/ }"
    # Redact embedded credential/token patterns if a branch/dir name contains one
    local re_url='([a-zA-Z][a-zA-Z0-9+.-]*://[^[:space:]/:@]+:)[^[:space:]/@]+(@)'
    while [[ "$s" =~ $re_url ]]; do
        s="${s//"${BASH_REMATCH[0]}"/"${BASH_REMATCH[1]}[REDACTED]${BASH_REMATCH[2]}"}"
    done
    local re_tok='(gh[pousr]_[A-Za-z0-9_]{6,}|sk-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{6,}|AKIA[0-9A-Z]{12,})'
    while [[ "$s" =~ $re_tok ]]; do
        s="${s//"${BASH_REMATCH[0]}"/'[REDACTED]'}"
    done
    local re_kv='(([A-Za-z0-9_]*_)?(TOKEN|SECRET|PASSWORD|API_KEY|token|secret|password|api_key)[[:space:]]*[:=][[:space:]]*)([^[:space:]\"'\''`,;]+)'
    while [[ "$s" =~ $re_kv ]]; do
        s="${s//"${BASH_REMATCH[0]}"/"${BASH_REMATCH[1]}[REDACTED]"}"
    done
    printf '%s' "$s"
}

GIT_INFO=""
if _toplevel=$(GIT_OPTIONAL_LOCKS=0 git --no-optional-locks rev-parse --show-toplevel 2>/dev/null) && [[ -n "$_toplevel" ]]; then
    REPO="${_toplevel##*/}"
    BRANCH=""
    DIRTY=0
    set +m
    shopt -s lastpipe
    _lp=0
    : | _lp=1
    if [[ "$_lp" == 1 ]]; then
        { GIT_OPTIONAL_LOCKS=0 git --no-optional-locks status --porcelain=v2 --branch --no-ahead-behind 2>/dev/null || true; } | {
            while IFS= read -r _line; do
                case "$_line" in
                    '# branch.head '*) BRANCH="${_line#\# branch.head }" ;;
                    '#'*|'') ;;
                    *) ((DIRTY += 1)) ;;
                esac
            done
        } || true
    else
        _git_status=$(GIT_OPTIONAL_LOCKS=0 git --no-optional-locks status --porcelain=v2 --branch --no-ahead-behind 2>/dev/null || true)
        while IFS= read -r _line; do
            case "$_line" in
                '# branch.head '*) BRANCH="${_line#\# branch.head }" ;;
                '#'*|'') ;;
                *) ((DIRTY += 1)) ;;
            esac
        done <<< "$_git_status"
    fi
    [[ -z "$BRANCH" || "$BRANCH" == "(detached)" ]] && BRANCH="detached"
    REPO=$(_sanitize_git_field "$REPO")
    BRANCH=$(_sanitize_git_field "$BRANCH")
    GIT_INFO=" repo=${REPO}@${BRANCH} dirty=${DIRTY}"
fi

umask 077
LOG_DIR="${HOME}/.claude/session-data"
if [[ ! -L "$LOG_DIR" ]]; then
    mkdir -p "${LOG_DIR}" 2>/dev/null || true
fi

LOG_FILE="${LOG_DIR}/sessions.log"
if [[ ! -L "$LOG_DIR" && -d "$LOG_DIR" && ! -L "$LOG_FILE" ]]; then
    { printf '%s pre-compact session=%s%s\n' "$TIMESTAMP" "${SESSION_ID:0:8}" "$GIT_INFO" \
        | dd of="$LOG_FILE" oflag=nofollow,append,nonblock conv=notrunc status=none; } 2>/dev/null || true
fi

printf '{"continue":true,"suppressOutput":true}\n'
