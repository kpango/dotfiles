#!/usr/bin/env bash
# Antigravity PreToolUse Security Gate
#
# ルールデータは agent/security-rules.json (claude/agy/pi 共通) を読む。判定アルゴリズム自体は
# agent/scripts/hooks/rule_engine.py + decide.py へ統合済み(2026-09-03、claude/agy/piで3回
# 独立に再実装されていたロジックを1箇所化)。本ファイルはI/Oプロトコル変換のみを持つ薄いシム:
# stdin JSON(Antigravity/Claude系両方のスキーマを正規化)→ decide.pyへの正規化リクエスト →
# decide.pyの3値決定(allow/ask/block)をagy固有の2値(allow/deny、常にexit 0)へ変換する。
# agyにはclaudeのask相当の中間承認primitiveが無いため、tier=ask(decide.pyのask決定)も
# tier=block と同様にdenyへ倒す(agent/security-rules.jsonの$comment「最も保護範囲が広い版を
# 正典とする」方針に整合)。
set -euo pipefail

if ! command -v python3 &>/dev/null; then
    printf '{"decision":"allow"}\n'
    exit 0
fi

# agy/hooks は ~/.agy/hooks・~/.gemini/hooks へのsymlink(通常インストール経路)のため、
# `cd -P`(物理解決)でsymlinkを辿った実体ディレクトリを得てから`..`する
# (agent/hooks/claude/security-gate.sh と同じ理由、実測で確認済み)。docker/copy-install経路
# (symlinkでなく実体コピー)では実体ディレクトリがdotfilesリポジトリ外になるため、
# RULES_FILE が見つからず後述のfail-open(allow)になる既知の制約。この制約は
# agyのdocker/copy-install経路に限らず、claude/piのdocker/copy-install経路
# (claude/docker/install・pi/docker/installで実コピーされる場合)にも同様に当てはまる
# (2026-09-03 Phase 4.5 Round 2レビューで指摘、agy限定の記述はoverclaim — 実装は
# 3ツールとも同一のreadlink -f方式であり、実体コピーであればいずれもfail-openになる)。
# 追記(2026-09-03、agent-hooks-and-pi-agents-unificationミッション): ~/.agy/hooks・~/.gemini/hooksは
# agy/hooks/ と agent/hooks/agy/ の2ソースを合成したmerged directory(per-file symlink)であり、
# ディレクトリ自体はsymlinkではない — `readlink -f`でファイル自身のsymlinkを先に解決してから
# `dirname`する必要がある(GNU coreutils限定、実測で確認済み)。
HERE="$(cd -P "$(dirname "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -P "$HERE/../../.." && pwd)"
RULES_FILE="$ROOT/agent/security-rules.json"
DECIDE="$ROOT/agent/scripts/hooks/decide.py"

if [[ ! -f "$RULES_FILE" ]] || [[ ! -f "$DECIDE" ]]; then
    printf '{"decision":"allow"}\n'
    exit 0
fi

run_py() {
    if command -v timeout &>/dev/null; then
        env -u LD_PRELOAD -u LD_AUDIT -u LD_LIBRARY_PATH -u GCONV_PATH \
            -u DYLD_INSERT_LIBRARIES -u DYLD_LIBRARY_PATH \
            -u PYTHONPATH -u PYTHONSTARTUP -u PYTHONHOME \
            -u PYTHONINSPECT -u PYTHONUSERBASE -u PYTHONEXECUTABLE \
            timeout -k 1 10 python3 -I -B "$@"
    else
        env -u LD_PRELOAD -u LD_AUDIT -u LD_LIBRARY_PATH -u GCONV_PATH \
            -u DYLD_INSERT_LIBRARIES -u DYLD_LIBRARY_PATH \
            -u PYTHONPATH -u PYTHONSTARTUP -u PYTHONHOME \
            -u PYTHONINSPECT -u PYTHONUSERBASE -u PYTHONEXECUTABLE \
            python3 -I -B "$@"
    fi
}

trap 'printf "{\"decision\":\"deny\",\"reason\":\"Security Gate: interrupted\"}\n"; exit 0' INT TERM HUP
rc=0
set +e
RULES_FILE="$RULES_FILE" DECIDE="$DECIDE" run_py -c '
import json, os, sys

sys.path.insert(0, os.path.dirname(os.environ["DECIDE"]))
import decide

def deny(reason):
    print(json.dumps({"decision": "deny", "reason": reason}))
    sys.exit(0)

def allow():
    print(json.dumps({"decision": "allow"}))
    sys.exit(0)

try:
    if hasattr(sys.stdin, "buffer") and sys.stdin.buffer is not None:
        raw = sys.stdin.buffer.read(decide.MAX_REQ_BYTES + 1)
    else:
        raw = sys.stdin.read(decide.MAX_REQ_BYTES + 1).encode("utf-8")
except Exception:
    deny("Security Gate: failed to read hook input")

if len(raw) > decide.MAX_REQ_BYTES:
    deny("Security Gate: input JSON exceeds size limit")
if not raw.strip():
    allow()

try:
    data = decide._loads_strict_json(raw)
except Exception:
    deny("Security Gate: malformed input JSON")

if not isinstance(data, dict):
    deny("Security Gate: input JSON must be an object")

# Normalize tool name and args across AGY and Claude/Generic schemas
raw_tc = data.get("toolCall")
if raw_tc is not None and not isinstance(raw_tc, dict):
    deny("Security Gate: invalid toolCall type")
tool_call = raw_tc if isinstance(raw_tc, dict) else {}

raw_tn = tool_call.get("name") if "name" in tool_call and tool_call.get("name") is not None else data.get("tool_name")
if raw_tn is not None and not isinstance(raw_tn, str):
    deny("Security Gate: invalid tool name type")
tool_name = raw_tn or ""

if "args" in tool_call and tool_call.get("args") is not None:
    raw_args = tool_call.get("args")
elif "tool_input" in data and data.get("tool_input") is not None:
    raw_args = data.get("tool_input")
else:
    raw_args = {}
if not isinstance(raw_args, dict):
    deny("Security Gate: invalid tool args type")
args = raw_args

def call_decide(request):
    try:
        res = decide.dispatch(request)
    except Exception:
        deny("Security Gate: rule engine error")
    if not isinstance(res, dict) or res.get("decision") not in ("allow", "ask", "block"):
        deny("Security Gate: invalid rule engine response")
    return res

try:
    cwd = os.getcwd()
except OSError:
    deny("Security Gate: unable to determine working directory")

rules_file = os.environ["RULES_FILE"]

# ---------------------------------------------------------
# 1. Shell Command Checks (run_command / bash / run_shell_command)
# ---------------------------------------------------------
if tool_name in ("run_command", "bash", "run_shell_command"):
    raw_cmd = args.get("CommandLine")
    if raw_cmd is None or raw_cmd == "":
        raw_cmd = args.get("command")
    if raw_cmd is not None and not isinstance(raw_cmd, str):
        deny("Security Gate: invalid command type")
    cmd = raw_cmd or ""
    if cmd:
        # agy の git_reset_hard_protected_branch は cd/-C ターゲットを解決してから絶対化する
        # (旧agy実装には無かったチェックで、claude実装に倣い本統合で追随させた設計を維持)。
        result = call_decide({
            "family": "security_shell",
            "command": cmd,
            "cwd": cwd,
            "rules_file": rules_file,
            "resolve_command_target": True,
            "harness": "agy",
        })
        decision = result.get("decision", "allow")
        if decision in ("block", "ask"):
            reason = result.get("reason", "")
            deny(f"Security Gate: {reason}")

# ---------------------------------------------------------
# 2. File Modification Checks (write_to_file / replace_file_content / edit_file)
# ---------------------------------------------------------
if tool_name in ("write_to_file", "replace_file_content", "multi_replace_file_content", "edit_file"):
    raw_target = args.get("TargetFile")
    if raw_target is None or raw_target == "":
        raw_target = args.get("file_path")
    if raw_target is not None and not isinstance(raw_target, str):
        deny("Security Gate: invalid target path type")
    target = raw_target or ""
    if target:
        result = call_decide({
            "family": "security_write",
            "file_path": target,
            "cwd": cwd,
            "home": os.path.expanduser("~"),
            "rules_file": rules_file,
        })
        if result.get("decision") in ("block", "ask"):
            label = result.get("reason", "")
            deny(f"Security Gate: Blocked modification to protected/sensitive path ({label}): {target}")

# Default allow
allow()
'
rc=$?
set -e
trap - INT TERM HUP

if [[ "$rc" -ne 0 ]]; then
    printf '{"decision":"deny","reason":"Security Gate: validator failed (rc=%d)"}\n' "$rc"
fi
exit 0
