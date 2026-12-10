#!/usr/bin/env bash
# Claude Code Agent Harness Validation
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -P "$SCRIPT_DIR/../../.." && pwd)"
# shellcheck source=../../../agent/scripts/harness-check-lib.sh
source "$ROOT/agent/scripts/harness-check-lib.sh"

# 一時ファイルは全てこのdirに集約し、EXIT/INT/TERMでまとめて削除する(終了ステータスは変えない)。
CLAUDE_VAL_TMPDIR="$(mktemp -d)"
_claude_val_cleanup() {
    rm -rf "${CLAUDE_VAL_TMPDIR:?}"
}
trap '_claude_val_cleanup' EXIT
trap '_claude_val_cleanup; trap - INT; kill -INT $$' INT
trap '_claude_val_cleanup; trap - TERM; kill -TERM $$' TERM

_claude_run_bounded() {
    local secs="$1"
    shift
    if command -v timeout &>/dev/null; then
        timeout --kill-after=5s "$secs" "$@"
    else
        "$@"
    fi
}

_claude_file_path_payload() {
    local fp="$1"
    if command -v jq &>/dev/null; then
        jq -n --arg fp "$fp" '{"tool_input":{"file_path":$fp}}'
    else
        python3 -I -B -c 'import json, sys; print(json.dumps({"tool_input": {"file_path": sys.argv[1]}}))' "$fp"
    fi
}

echo "=== Claude Code Agent Harness Validation ==="
echo

echo "[ Settings ]"
py_rc=0
py_out="$(python3 -I -B - "$HOME/.claude/settings.json" <<'PY'
import errno
import json
import math
import os
import stat
import sys

MAX_BYTES = 4 * 1024 * 1024


def load_strict_json_follow_symlink(path, max_bytes=MAX_BYTES):
    # ~/.claude/settings.json is a symlink to repo on the live host; omit O_NOFOLLOW.
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NONBLOCK", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    fd = os.open(path, flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, "not a regular file", path)
        if st.st_size > max_bytes:
            raise ValueError(f"file exceeds {max_bytes} bytes: {path}")
        with os.fdopen(fd, "rb") as fp:
            fd = -1
            raw = fp.read(max_bytes + 1)
        if len(raw) > max_bytes:
            raise ValueError(f"file exceeds {max_bytes} bytes: {path}")
    finally:
        if fd >= 0:
            os.close(fd)

    def reject_dup_keys(pairs):
        obj = {}
        for k, v in pairs:
            if k in obj:
                raise ValueError(f"duplicate JSON key: {k}")
            obj[k] = v
        return obj

    def reject_constant(token):
        raise ValueError(f"non-standard JSON constant: {token}")

    def parse_finite_float(token):
        val = float(token)
        if not math.isfinite(val):
            raise ValueError(f"non-finite JSON float: {token}")
        return val

    return json.loads(
        raw.decode("utf-8"),
        object_pairs_hook=reject_dup_keys,
        parse_constant=reject_constant,
        parse_float=parse_finite_float,
    )


settings_path = sys.argv[1]
d = None
try:
    d = load_strict_json_follow_symlink(settings_path)
    if not isinstance(d, dict):
        raise ValueError("settings.json root must be an object")
    print("OK|settings.json valid JSON")
except Exception:
    d = None
    print("INVALID|settings.json valid JSON")

try:
    fork_val = d.get("env", {}).get("CLAUDE_CODE_FORK_SUBAGENT", "")
    fork_ok = str(fork_val) == "1"
except Exception:
    fork_ok = False
print(("OK" if fork_ok else "NOT SET") + "|Fork subagent mode (CLAUDE_CODE_FORK_SUBAGENT)")

try:
    teams_val = d.get("env", {}).get("CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS", "")
    teams_ok = str(teams_val) == "1"
except Exception:
    teams_ok = False
print(("OK" if teams_ok else "NOT SET") + "|Agent teams (CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS)")

try:
    hooks = sum(
        len(entry.get("hooks", []))
        for entries in d.get("hooks", {}).values()
        for entry in entries
    )
except Exception:
    hooks = 0
status = "OK" if hooks >= 10 else "WARN:need >= 10"
print(f"{status}|Hooks configured ({hooks} hook scripts)")
PY
)" || py_rc=$?
py_count=0
while IFS='|' read -r status desc; do
    if [[ -n "$status" ]]; then
        check "$desc" "$status"
        py_count=$((py_count + 1))
    fi
done <<< "$py_out"
if [[ "$py_rc" -ne 0 || "$py_count" -lt 4 ]]; then
    check "claude settings validation batch (expected >= 4 checks, got $py_count, rc=$py_rc)" "FAIL"
fi

echo
echo "[ Hook Scripts (~/.claude/hooks/) ]"
for hook in session-start.sh security-gate.sh write-security-gate.sh rtk-rewrite.sh \
            post-write.sh post-tool-failure.sh permission-request.sh \
            user-prompt-submit.sh session-end.sh pre-compact.sh stop-failure.sh \
            vald-law-gate.sh; do
    [[ -x ~/.claude/hooks/"$hook" ]] \
        && check "hook: $hook" "OK" \
        || check "hook: $hook" "MISSING or not executable"
done

echo
echo "[ Shared Rule-Data-Driven Hooks (agent/*.json 経由) ]"
# security-gate.sh・write-security-gate.sh・vald-law-gate.shの個別テストケースはここに再実装せず、
# claude/agy/pi横断で共有される agent/scripts/test-*.sh(単一の実体)へ委譲する。
# 以前はここに dd/force-push/kubectl等の個別テストケースを直接ハードコードしていたが、
# agent/security-rules.json側の修正(nvme裸コントローラ・chmodサブディレクトリ・
# git add ./等)が反映されずハードコード側が陳腐化する実害が出たため、単一の実体へ統合した。
harness_run_shared_test "security-rules.json driven hooks (claude/pi/agy)" "$ROOT/agent/scripts/test-security-rules.sh"
harness_run_shared_test "write-scope-rules.json bash⇔Python parity (claude/pi/agy)" "$ROOT/agent/scripts/test-write-scope-parity.sh"
harness_run_shared_test "vald-law-rules.json driven hooks (claude/pi/agy)" "$ROOT/agent/scripts/test-vald-law-rules.sh"
harness_run_shared_test "merged directory root解決の回帰テスト (claude/pi/agy)" "$ROOT/agent/scripts/test-merged-dir-root-resolution.sh"

echo
echo "[ Permission Request Hook Functional Test ]"
KUBECTL_GET_PERM=$(printf '{"tool_name":"Bash","tool_input":{"command":"kubectl get pods -n default"}}' | \
    _claude_run_bounded 15 ~/.claude/hooks/permission-request.sh 2>/dev/null || true)
KUBECTL_DECISION=$(printf '%s\n' "$KUBECTL_GET_PERM" | python3 -I -B -c "import sys,json; d=json.load(sys.stdin); print(d.get('decision',''))" 2>/dev/null || true)
[[ "$KUBECTL_DECISION" == "allow" ]] \
    && check "permission-request: auto-approve kubectl get" "OK" \
    || check "permission-request: auto-approve kubectl get" "FAILED"

DOCKER_PS_PERM=$(printf '{"tool_name":"Bash","tool_input":{"command":"docker ps -a"}}' | \
    _claude_run_bounded 15 ~/.claude/hooks/permission-request.sh 2>/dev/null || true)
DOCKER_DECISION=$(printf '%s\n' "$DOCKER_PS_PERM" | python3 -I -B -c "import sys,json; d=json.load(sys.stdin); print(d.get('decision',''))" 2>/dev/null || true)
[[ "$DOCKER_DECISION" == "allow" ]] \
    && check "permission-request: auto-approve docker ps" "OK" \
    || check "permission-request: auto-approve docker ps" "FAILED"

HELM_LIST_PERM=$(printf '{"tool_name":"Bash","tool_input":{"command":"helm list -n default"}}' | \
    _claude_run_bounded 15 ~/.claude/hooks/permission-request.sh 2>/dev/null || true)
HELM_DECISION=$(printf '%s\n' "$HELM_LIST_PERM" | python3 -I -B -c "import sys,json; d=json.load(sys.stdin); print(d.get('decision',''))" 2>/dev/null || true)
[[ "$HELM_DECISION" == "allow" ]] \
    && check "permission-request: auto-approve helm list" "OK" \
    || check "permission-request: auto-approve helm list" "FAILED"

SYSTEMCTL_PERM=$(printf '{"tool_name":"Bash","tool_input":{"command":"systemctl status docker"}}' | \
    _claude_run_bounded 15 ~/.claude/hooks/permission-request.sh 2>/dev/null || true)
SYSTEMCTL_DECISION=$(printf '%s\n' "$SYSTEMCTL_PERM" | python3 -I -B -c "import sys,json; d=json.load(sys.stdin); print(d.get('decision',''))" 2>/dev/null || true)
[[ "$SYSTEMCTL_DECISION" == "allow" ]] \
    && check "permission-request: auto-approve systemctl status" "OK" \
    || check "permission-request: auto-approve systemctl status" "FAILED"

PARU_SS_PERM=$(printf '{"tool_name":"Bash","tool_input":{"command":"paru -Ss neovim"}}' | \
    _claude_run_bounded 15 ~/.claude/hooks/permission-request.sh 2>/dev/null || true)
PARU_DECISION=$(printf '%s\n' "$PARU_SS_PERM" | python3 -I -B -c "import sys,json; d=json.load(sys.stdin); print(d.get('decision',''))" 2>/dev/null || true)
[[ "$PARU_DECISION" == "allow" ]] \
    && check "permission-request: auto-approve paru -Ss" "OK" \
    || check "permission-request: auto-approve paru -Ss" "FAILED"

CARGO_FMT_PERM=$(printf '{"tool_name":"Bash","tool_input":{"command":"cargo fmt --check"}}' | \
    _claude_run_bounded 15 ~/.claude/hooks/permission-request.sh 2>/dev/null || true)
CARGO_FMT_DECISION=$(printf '%s\n' "$CARGO_FMT_PERM" | python3 -I -B -c "import sys,json; d=json.load(sys.stdin); print(d.get('decision',''))" 2>/dev/null || true)
[[ "$CARGO_FMT_DECISION" == "allow" ]] \
    && check "permission-request: auto-approve cargo fmt --check" "OK" \
    || check "permission-request: auto-approve cargo fmt --check" "FAILED"

TMUX_PERM=$(printf '{"tool_name":"Bash","tool_input":{"command":"tmux list-sessions"}}' | \
    _claude_run_bounded 15 ~/.claude/hooks/permission-request.sh 2>/dev/null || true)
TMUX_DECISION=$(printf '%s\n' "$TMUX_PERM" | python3 -I -B -c "import sys,json; d=json.load(sys.stdin); print(d.get('decision',''))" 2>/dev/null || true)
[[ "$TMUX_DECISION" == "allow" ]] \
    && check "permission-request: auto-approve tmux list-sessions" "OK" \
    || check "permission-request: auto-approve tmux list-sessions" "FAILED"

echo
echo "[ Custom Subagents (~/.claude/agents/) ]"
if [[ -L ~/.claude/agents ]]; then
    TARGET="$(_harness_readlink_f "$HOME/.claude/agents" || true)"
    check "agents/ symlinked to: $TARGET" "OK"
    for agent in go-expert rust-expert arch-ops security-audit \
                 perf-analyzer code-reviewer debugger \
                 proto-expert vald-reviewer; do
        [[ -f ~/.claude/agents/"$agent".md ]] \
            && check "agent: $agent" "OK" \
            || check "agent: $agent" "MISSING"
    done
else
    check "agents/ symlink" "MISSING"
fi

echo
echo "[ MCP Servers ]"
# Executor gateway(mcpServers.executor, localhost:4788)は 2026-11-20 に廃止した(agent/README.md「MCP サーバー定義」参照)。
# 廃止した定義が設定に戻っていないことを確認する。
python3 -I -B - "$HOME/.claude/settings.json" <<'PY' 2>/dev/null \
    && check "retired executor gateway is not configured" "OK" \
    || check "retired executor gateway is not configured" "FOUND mcpServers.executor (retired 2026-11-20)"
import errno
import json
import math
import os
import stat
import sys

MAX_BYTES = 4 * 1024 * 1024
path = sys.argv[1]
# ~/.claude/settings.json is a symlink to repo on the live host; omit O_NOFOLLOW.
flags = (
    os.O_RDONLY
    | getattr(os, "O_NONBLOCK", 0)
    | getattr(os, "O_CLOEXEC", 0)
)
fd = os.open(path, flags)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        raise OSError(errno.EINVAL, "not a regular file", path)
    if st.st_size > MAX_BYTES:
        raise ValueError(f"file exceeds {MAX_BYTES} bytes: {path}")
    with os.fdopen(fd, "rb") as fp:
        fd = -1
        raw = fp.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError(f"file exceeds {MAX_BYTES} bytes: {path}")
finally:
    if fd >= 0:
        os.close(fd)


def reject_dup_keys(pairs):
    obj = {}
    for k, v in pairs:
        if k in obj:
            raise ValueError(f"duplicate JSON key: {k}")
        obj[k] = v
    return obj


def reject_constant(token):
    raise ValueError(f"non-standard JSON constant: {token}")


def parse_finite_float(token):
    val = float(token)
    if not math.isfinite(val):
        raise ValueError(f"non-finite JSON float: {token}")
    return val


d = json.loads(
    raw.decode("utf-8"),
    object_pairs_hook=reject_dup_keys,
    parse_constant=reject_constant,
    parse_float=parse_finite_float,
)
if not isinstance(d, dict):
    raise SystemExit(1)
mcp = d.get("mcpServers", {})
if not isinstance(mcp, dict):
    raise SystemExit(1)
raise SystemExit(1 if "executor" in mcp else 0)
PY

for bin in claude pi agy hermes; do
    if command -v "$bin" &>/dev/null; then
        check "binary available: $bin" "OK"
    else
        check "binary available: $bin" "WARN:not found in PATH"
    fi
done

echo
OPENAI_PKG=$(python3 -P -E -B -c "import openai; print('ok')" 2>/dev/null || true)
[[ "$OPENAI_PKG" == "ok" ]] \
    && check "openai Python package (Antigravity backend)" "OK" \
    || check "openai Python package (Antigravity backend)" "WARN:run: pip install openai"

echo
echo "[ Memory & Logging Infrastructure ]"
[[ -d "$HOME/.agent/memory" && ! -L "$HOME/.agent/memory" ]] \
    && check '$HOME/.agent/memory/ (shared store) exists' "OK" \
    || check '$HOME/.agent/memory/ (shared store)' "MISSING"
[[ -L "$HOME/.claude/memory" && "$HOME/.claude/memory" -ef "$HOME/.agent/memory" ]] \
    && check '$HOME/.claude/memory -> $HOME/.agent/memory' "OK" \
    || check '$HOME/.claude/memory -> $HOME/.agent/memory' "WARN:run: make claude/install"
[[ -d "$HOME/.claude/session-data" ]] \
    && check '$HOME/.claude/session-data/ exists' "OK" \
    || check '$HOME/.claude/session-data/' "MISSING"

echo
echo "[ Session Start Hook ]"
SESSION_OUT=$(printf '{"session_id":"validate-test","hook_event_name":"SessionStart"}' | \
    _claude_run_bounded 15 ~/.claude/hooks/session-start.sh 2>/dev/null || true)
CONTINUE=$(printf '%s\n' "$SESSION_OUT" | python3 -I -B -c "import sys,json; d=json.load(sys.stdin); print(d.get('continue',''))" 2>/dev/null || true)
[[ "$CONTINUE" == "True" ]] \
    && check "session-start outputs valid JSON with continue=true" "OK" \
    || check "session-start outputs valid JSON" "WARN:got: $SESSION_OUT"
tail -5 ~/.claude/session-data/sessions.log 2>/dev/null | grep -q 'Session started: validate cwd=' \
    && check "session-start log records Session started entry" "OK" \
    || check "session-start log records Session started entry" "WARN:check ~/.claude/session-data/sessions.log"

echo
echo "[ User Prompt Submit Hook ]"
UPS_FILE=~/.claude/hooks/user-prompt-submit.sh
if [[ -f "$UPS_FILE" && -x "$UPS_FILE" ]]; then
    UPS_OUT=$(printf '' | _claude_run_bounded 15 "$UPS_FILE" 2>/dev/null || true)
    python3 -I -B -c "import sys,json; json.load(sys.stdin)" <<< "$UPS_OUT" 2>/dev/null \
        && check "user-prompt-submit outputs valid JSON" "OK" \
        || check "user-prompt-submit outputs valid JSON" "INVALID: $UPS_OUT"
    printf '%s\n' "$UPS_OUT" | python3 -I -B -c "
import sys,json
d=json.load(sys.stdin)
ctx=d.get('additionalContext','')
print('ok' if 'Repo:' in ctx else 'missing')
" 2>/dev/null | grep -q ok \
        && check "user-prompt-submit includes Repo: in git repo context" "OK" \
        || check "user-prompt-submit includes Repo: in git repo context" "WARN:Repo: not found"
    CWD_OUT=$(cd "$SCRIPT_DIR" && printf '' | _claude_run_bounded 15 "$UPS_FILE" 2>/dev/null || true)
    printf '%s\n' "$CWD_OUT" | python3 -I -B -c "
import sys,json
d=json.load(sys.stdin)
ctx=d.get('additionalContext','')
print('ok' if 'CWD:' in ctx else 'missing')
" 2>/dev/null | grep -q ok \
        && check "user-prompt-submit includes CWD: in subdirectory context" "OK" \
        || check "user-prompt-submit includes CWD: in subdirectory context" "WARN:CWD: not in output (run from repo root?)"
else
    check "user-prompt-submit.sh exists and executable" "MISSING"
fi

echo
echo "[ Pre-Compact Hook Functional Test ]"
PRECOMPACT_FILE=~/.claude/hooks/pre-compact.sh
if [[ -f "$PRECOMPACT_FILE" && -x "$PRECOMPACT_FILE" ]]; then
    PRECOMPACT_OUT=$(printf '{"session_id":"validate-test","hook_event_name":"PreCompact"}' | \
        _claude_run_bounded 15 "$PRECOMPACT_FILE" 2>/dev/null || true)
    PRECOMPACT_CONTINUE=$(printf '%s\n' "$PRECOMPACT_OUT" | python3 -I -B -c "import sys,json; d=json.load(sys.stdin); print(d.get('continue',''))" 2>/dev/null || true)
    [[ "$PRECOMPACT_CONTINUE" == "True" ]] \
        && check "pre-compact outputs valid JSON with continue=true" "OK" \
        || check "pre-compact outputs valid JSON with continue=true" "FAILED: $PRECOMPACT_OUT"
else
    check "pre-compact.sh exists and executable" "MISSING"
fi

echo
echo "[ Post-Write Hook Functional Test ]"
POSTWRITE_FILE=~/.claude/hooks/post-write.sh
if [[ -f "$POSTWRITE_FILE" && -x "$POSTWRITE_FILE" ]]; then
    JSON_TMP="$CLAUDE_VAL_TMPDIR/valid.json"
    printf '{"valid": true}\n' > "$JSON_TMP"
    VALID_STDERR=$(_claude_file_path_payload "$JSON_TMP" | \
        _claude_run_bounded 15 "$POSTWRITE_FILE" 2>&1 >/dev/null || true)
    [[ -z "$VALID_STDERR" ]] \
        && check "post-write: no warning for valid JSON file" "OK" \
        || check "post-write: no warning for valid JSON file" "WARN:got: $VALID_STDERR"
    BAD_JSON_TMP="$CLAUDE_VAL_TMPDIR/bad.json"
    printf '{invalid json}\n' > "$BAD_JSON_TMP"
    BAD_STDERR=$(_claude_file_path_payload "$BAD_JSON_TMP" | \
        _claude_run_bounded 15 "$POSTWRITE_FILE" 2>&1 >/dev/null || true)
    printf '%s\n' "$BAD_STDERR" | grep -qi 'warning\|invalid' \
        && check "post-write: warns on invalid JSON file" "OK" \
        || check "post-write: warns on invalid JSON file" "WARN:expected WARNING in stderr"
    # go/pyチェック(2026-09-03、agy/hooks/post-edit-lint.shとの対象拡張子superset化で追加)。
    # ERR=$(cmd) 形式の代入は set -e 下でcmd失敗時に即座にスクリプトを中断させ、後続の
    # WARNING出力に到達しない罠がある(実装時に実際に踏んだ) — このテストはその回帰を検知する。
    if command -v gofmt &>/dev/null; then
        BAD_GO_TMP="$CLAUDE_VAL_TMPDIR/bad.go"
        printf 'package main\n\nfunc main( {\n' > "$BAD_GO_TMP"
        BAD_GO_RC=0
        BAD_GO_STDERR=$(_claude_file_path_payload "$BAD_GO_TMP" | \
            _claude_run_bounded 15 "$POSTWRITE_FILE" 2>&1 >/dev/null) || BAD_GO_RC=$?
        [[ "$BAD_GO_RC" -eq 0 ]] && printf '%s\n' "$BAD_GO_STDERR" | grep -qi 'warning' \
            && check "post-write: warns on invalid Go file (exits 0, does not abort)" "OK" \
            || check "post-write: warns on invalid Go file (exits 0, does not abort)" "WARN:got (exit=$BAD_GO_RC): $BAD_GO_STDERR"
    fi
    if command -v python3 &>/dev/null; then
        BAD_PY_TMP="$CLAUDE_VAL_TMPDIR/bad.py"
        printf 'def f(:\n    pass\n' > "$BAD_PY_TMP"
        BAD_PY_RC=0
        BAD_PY_STDERR=$(_claude_file_path_payload "$BAD_PY_TMP" | \
            _claude_run_bounded 15 "$POSTWRITE_FILE" 2>&1 >/dev/null) || BAD_PY_RC=$?
        [[ "$BAD_PY_RC" -eq 0 ]] && printf '%s\n' "$BAD_PY_STDERR" | grep -qi 'warning' \
            && check "post-write: warns on invalid Python file (exits 0, does not abort)" "OK" \
            || check "post-write: warns on invalid Python file (exits 0, does not abort)" "WARN:got (exit=$BAD_PY_RC): $BAD_PY_STDERR"
    fi
    # security-audit指摘(2026-09-03、HIGH)の再発防止: `make -n -f`はGNU Makeの`$(shell ...)`を
    # dry-runでも実行してしまう(実機PoCで確認済み)。post-write.shはMakefile/`.mk`のlintを
    # 意図的に実装しない(agent/README.md参照)ため、この種のMakefileを渡しても$(shell ...)が
    # 実行されない(=マーカーファイルが作成されない)ことを回帰確認する。
    if command -v make &>/dev/null; then
        MAKE_POC_DIR="$CLAUDE_VAL_TMPDIR/make-poc"
        mkdir -p "$MAKE_POC_DIR"
        MAKE_POC_MARKER="$MAKE_POC_DIR/PWNED_MARKER"
        MAKE_POC_FILE="$MAKE_POC_DIR/Makefile"
        printf 'X := $(shell touch %s)\nall:\n\t@echo ok\n' "$MAKE_POC_MARKER" > "$MAKE_POC_FILE"
        _claude_file_path_payload "$MAKE_POC_FILE" | _claude_run_bounded 15 "$POSTWRITE_FILE" >/dev/null 2>&1 || true
        if [[ -f "$MAKE_POC_MARKER" ]]; then
            check "post-write: does not execute \$(shell ...) in Makefile (make -n RCE)" "FAIL:marker file was created — Makefile lint must not be reintroduced via make -n"
        else
            check "post-write: does not execute \$(shell ...) in Makefile (make -n RCE)" "OK"
        fi
    fi
else
    check "post-write.sh exists and executable" "MISSING"
fi

echo
echo "[ Agent/Skill Catalog Health (shared) ]"
harness_run_shared_test "agent/skill catalog health (claude/pi/agy)" "$ROOT/agent/scripts/test-catalog-health.sh"

harness_summary "Agent Harness"
