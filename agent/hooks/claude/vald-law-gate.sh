#!/usr/bin/env bash
# Unified PreToolUse hook — Vald Laws 1-5 (Law 1: generated files, Law 2: direct
# toolchain invocation, Laws 3/4/5: panic/log.Fatal/discarded errors/stdlib imports in .go)
#
# ルールデータは agent/vald-law-rules.json (claude/agy/pi 共通) を読む。判定アルゴリズムは
# agent/scripts/hooks/rule_engine.py + decide.py へ統合済み。本ファイルは単一の stdin パースで
# Bash (Law 2) および Write|Edit|MultiEdit (Law 1 + Law 3/4/5) の3プロトコルを処理する薄いシム。
set -euo pipefail
trap 'exit 2' INT TERM HUP

# ~/.claude/hooks は claude/hooks/ と agent/hooks/claude/ の2ソースを合成したmerged directory
# (per-file symlink) であり、ディレクトリ自体はsymlinkではない — `readlink -f` でファイル自身の
# symlinkを先に解決してから `dirname` する必要がある (GNU coreutils限定、security-gate.sh と同様)。
HERE="$(cd -P -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -P -- "$HERE/../../.." && pwd)"
RULES_FILE="$ROOT/agent/vald-law-rules.json"
DECIDE="$ROOT/agent/scripts/hooks/decide.py"

# ルールデータ/エンジン欠落時は fail-open(copy-install/docker 環境耐性)。
[[ -f "$RULES_FILE" ]] || exit 0
[[ -f "$DECIDE" ]] || exit 0
command -v python3 &>/dev/null || exit 0

PY_SCRIPT='
import json, os, sys

def fail_closed(msg: str) -> None:
    print(msg, file=sys.stderr)
    sys.exit(2)

sys.path.insert(0, os.path.dirname(os.environ["DECIDE"]))
import decide

try:
    raw = sys.stdin.buffer.read(decide.MAX_REQ_BYTES + 1)
except Exception as exc:
    fail_closed(f"Vald Law gate: failed to read hook input ({type(exc).__name__}); failing closed")

if not raw.strip():
    sys.exit(0)
if len(raw) > decide.MAX_REQ_BYTES:
    fail_closed("Vald Law gate: hook input exceeds size limit; failing closed")

try:
    data = decide._loads_strict_json(raw)
except Exception as exc:
    fail_closed(f"Vald Law gate: malformed hook input JSON ({type(exc).__name__}); failing closed")

if not isinstance(data, dict):
    fail_closed("Vald Law gate: hook input JSON must be an object; failing closed")

tool_name = data.get("tool_name")
if tool_name is None:
    tool_name = ""
elif not isinstance(tool_name, str):
    fail_closed("Vald Law gate: tool_name must be a string; failing closed")

tool_input = data.get("tool_input")
if tool_input is None:
    sys.exit(0)
if not isinstance(tool_input, dict):
    fail_closed("Vald Law gate: tool_input must be an object; failing closed")

RULES_FILE = os.environ["RULES_FILE"]

def call_decide(request):
    try:
        res = decide.dispatch(request)
    except Exception as exc:
        fail_closed(f"Vald Law gate: evaluation error ({type(exc).__name__}); failing closed")
    if not isinstance(res, dict) or res.get("decision") not in ("allow", "ask", "block"):
        fail_closed("Vald Law gate: unexpected evaluation result; failing closed")
    return res

# Vald Law 2 (PreToolUse:Bash, scope_mode="none", block -> exit 2)
cmd_raw = tool_input.get("command")
if cmd_raw is not None and not isinstance(cmd_raw, str):
    fail_closed("Vald Law gate: command must be a string; failing closed")
command = (cmd_raw or "").strip()
if command and tool_name in ("", "Bash"):
    result = call_decide({
        "family": "vald_law2",
        "command": command,
        "cwd": os.getcwd(),
        "vald_rules_file": RULES_FILE,
        "scope_mode": "none",
    })
    if result.get("decision") == "block":
        fail_closed(result.get("reason") or "Vald Law 2 violation")

# Vald Law 1 & Laws 3/4/5 (PreToolUse:Write|Edit|MultiEdit|NotebookEdit)
fp_raw = tool_input.get("file_path")
nb_raw = tool_input.get("notebook_path")
if fp_raw is not None and not isinstance(fp_raw, str):
    fail_closed("Vald Law gate: file_path must be a string; failing closed")
if nb_raw is not None and not isinstance(nb_raw, str):
    fail_closed("Vald Law gate: notebook_path must be a string; failing closed")
file_path = fp_raw or nb_raw or ""
if file_path and tool_name in ("", "Write", "Edit", "MultiEdit", "NotebookEdit"):
    if decide._has_forbidden_chars(file_path):
        fail_closed("Vald Law gate: file_path contains NUL, bidi override, or Unicode tag characters")

    law1 = call_decide({
        "family": "vald_law1",
        "file_path": file_path,
        "vald_rules_file": RULES_FILE,
    })
    if law1.get("decision") == "block":
        fail_closed(law1.get("reason") or "Vald Law 1 violation")

    if file_path.endswith(".go"):
        content = ""
        if tool_name == "Write":
            c = tool_input.get("content")
            if c is not None and not isinstance(c, str):
                fail_closed("Vald Law gate: content must be a string; failing closed")
            content = c or ""
        elif tool_name == "Edit":
            c = tool_input.get("new_string")
            if c is not None and not isinstance(c, str):
                fail_closed("Vald Law gate: new_string must be a string; failing closed")
            content = c or ""
        elif tool_name == "NotebookEdit":
            c = tool_input.get("new_source")
            if c is not None and not isinstance(c, str):
                fail_closed("Vald Law gate: new_source must be a string; failing closed")
            content = c or ""
        elif tool_name == "MultiEdit":
            edits = tool_input.get("edits")
            if edits is not None and not isinstance(edits, list):
                fail_closed("Vald Law gate: edits must be a list; failing closed")
            parts = []
            for e in (edits or []):
                if isinstance(e, dict):
                    ns = e.get("new_string")
                    if ns is not None and not isinstance(ns, str):
                        fail_closed("Vald Law gate: edit new_string must be a string; failing closed")
                    if ns:
                        parts.append(ns)
            content = "\n".join(parts)
        elif tool_name == "":
            edits = tool_input.get("edits")
            if isinstance(edits, list):
                parts = []
                for e in edits:
                    if isinstance(e, dict):
                        ns = e.get("new_string")
                        if ns is not None and not isinstance(ns, str):
                            fail_closed("Vald Law gate: edit new_string must be a string; failing closed")
                        if ns:
                            parts.append(ns)
                content = "\n".join(parts)
            else:
                c = tool_input.get("content")
                if c is None:
                    c = tool_input.get("new_string")
                if c is None:
                    c = tool_input.get("new_source")
                if c is not None and not isinstance(c, str):
                    fail_closed("Vald Law gate: content must be a string; failing closed")
                content = c or ""

        if content:
            law345 = call_decide({
                "family": "vald_law345",
                "file_path": file_path,
                "content": content,
                "vald_rules_file": RULES_FILE,
                "scope_mode": "none",
            })
            decision = law345.get("decision")
            if decision == "block":
                fail_closed(law345.get("reason") or "Vald Law 3/4/5 violation")
            if decision == "ask":
                violations = law345.get("violations") or []
                if violations:
                    reason = (
                        f"Vald Law violation(s) in {os.path.basename(file_path)}:\n"
                        + "\n".join(f"- {v}" for v in violations)
                    )
                    print(json.dumps({
                        "hookSpecificOutput": {
                            "hookEventName": "PreToolUse",
                            "permissionDecision": "ask",
                            "permissionDecisionReason": reason,
                        }
                    }))
                    sys.exit(0)

sys.exit(0)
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
    printf 'Vald Law gate: hook evaluation failed (exit %d); failing closed\n' "$rc" >&2
fi
exit 2
