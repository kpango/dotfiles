#!/usr/bin/env bash
# PreToolUse:Write|Edit — block writes to sensitive system paths
#
# ルールデータは agent/security-rules.json (claude/agy/pi 共通) の sensitive_write_path_rules を
# 読む。判定アルゴリズムは agent/scripts/hooks/rule_engine.py + decide.py へ統合済み。
# 本ファイルは I/O プロトコル変換と単一 Python プロセスでの decide.dispatch 呼び出しを行う。
set -euo pipefail
trap 'exit 2' INT TERM HUP

HERE="$(cd -P -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -P -- "$HERE/../../.." && pwd)"
RULES_FILE="$ROOT/agent/security-rules.json"
DECIDE="$ROOT/agent/scripts/hooks/decide.py"

# ルールデータ/エンジン欠落時は fail-open(copy-install/docker 環境耐性)。
[[ -f "$RULES_FILE" ]] || exit 0
[[ -f "$DECIDE" ]] || exit 0
command -v python3 &>/dev/null || exit 0

PY_SCRIPT='
import os, sys

def fail_closed(msg: str) -> None:
    print(msg, file=sys.stderr)
    sys.exit(2)

sys.path.insert(0, os.path.dirname(os.environ["DECIDE"]))
import decide

try:
    raw = sys.stdin.buffer.read(decide.MAX_REQ_BYTES + 1)
except Exception as exc:
    fail_closed(f"SECURITY GATE: failed to read hook input ({type(exc).__name__}); failing closed")

if not raw.strip():
    sys.exit(0)
if len(raw) > decide.MAX_REQ_BYTES:
    fail_closed("SECURITY GATE: hook input exceeds size limit; failing closed")

try:
    data = decide._loads_strict_json(raw)
except Exception as exc:
    fail_closed(f"SECURITY GATE: malformed hook input JSON ({type(exc).__name__}); failing closed")

if not isinstance(data, dict):
    fail_closed("SECURITY GATE: hook input JSON must be an object; failing closed")

tool_input = data.get("tool_input")
if tool_input is None:
    sys.exit(0)
if not isinstance(tool_input, dict):
    fail_closed("SECURITY GATE: tool_input must be an object; failing closed")

fp_raw = tool_input.get("file_path")
nb_raw = tool_input.get("notebook_path")
if fp_raw is not None and not isinstance(fp_raw, str):
    fail_closed("SECURITY GATE: file_path must be a string; failing closed")
if nb_raw is not None and not isinstance(nb_raw, str):
    fail_closed("SECURITY GATE: notebook_path must be a string; failing closed")
file_path = fp_raw or nb_raw or ""
if not file_path:
    sys.exit(0)

home = os.environ.get("HOME") or os.path.expanduser("~")
try:
    result = decide.dispatch({
        "family": "security_write",
        "file_path": file_path,
        "cwd": os.getcwd(),
        "home": home,
        "rules_file": os.environ["RULES_FILE"],
    })
except Exception as exc:
    fail_closed(f"SECURITY GATE: write evaluation error ({type(exc).__name__}); failing closed")

if not isinstance(result, dict):
    fail_closed("SECURITY GATE: unexpected evaluation result; failing closed")

decision = result.get("decision")
if decision == "block":
    resolved = result.get("resolved_path")
    if isinstance(resolved, str) and resolved:
        fail_closed(f"Write to sensitive path blocked by security gate: {resolved}")
    reason = result.get("reason") or "sensitive or invalid path"
    if not decide._has_forbidden_chars(file_path):
        expanded = os.path.expanduser(file_path) if file_path.startswith("~") else file_path
        try:
            report_path = os.path.realpath(expanded)
        except Exception:
            report_path = repr(file_path)
    else:
        report_path = repr(file_path)
    fail_closed(f"Write to sensitive path blocked by security gate ({reason}): {report_path}")
if decision == "allow":
    sys.exit(0)

fail_closed(f"SECURITY GATE: unexpected decision {decision!r}; failing closed")
'

ENV_SCRUB=(
    env
    -u LD_PRELOAD -u LD_AUDIT -u LD_LIBRARY_PATH -u GCONV_PATH
    -u DYLD_INSERT_LIBRARIES -u DYLD_LIBRARY_PATH
    -u PYTHONPATH -u PYTHONSTARTUP -u PYTHONHOME
    -u PYTHONINSPECT -u PYTHONUSERBASE -u PYTHONEXECUTABLE
)

rc=0
if command -v timeout &>/dev/null; then
    "${ENV_SCRUB[@]}" RULES_FILE="$RULES_FILE" DECIDE="$DECIDE" \
        timeout -k 1 10 python3 -I -B -c "$PY_SCRIPT" || rc=$?
else
    "${ENV_SCRUB[@]}" RULES_FILE="$RULES_FILE" DECIDE="$DECIDE" \
        python3 -I -B -c "$PY_SCRIPT" || rc=$?
fi

if [[ "$rc" -eq 0 ]]; then
    exit 0
fi
if [[ "$rc" -ne 2 ]]; then
    printf 'SECURITY GATE: hook evaluation failed (exit %d); failing closed\n' "$rc" >&2
fi
exit 2
