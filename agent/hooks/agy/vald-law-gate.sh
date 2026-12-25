#!/usr/bin/env bash
# Antigravity PreToolUse Vald Law Enforcer (Laws 1-5)
#
# ルールデータは agent/vald-law-rules.json (claude/agy/pi 共通) を読む。判定アルゴリズムは
# agent/scripts/hooks/rule_engine.py + decide.py へ統合済み(2026-09-03)。本ファイルは
# I/Oプロトコル変換のみを持つ薄いシム。
#
# この統合で解消した既存バグ: Law1の `f"Vald Law 1 violation: {law1_msg}"` は law1_msg 自体が
# 既に同じ接頭辞で始まっており出力が二重になっていた(claude/piは元々 law1_message をそのまま
# 使っており二重化していなかった)。共有エンジンが返す reason をそのまま使うことで自然に解消される。
# また Law3/4/5 の出力メッセージは agy独自の「行番号+該当行の引用+先頭5件までの切り詰め」形式
# から claude と同じ「ルール単位のメッセージ一覧」形式へ統一される(振る舞い変更として意図的に
# 受け入れる、decision自体(deny)は変わらない)。
set -euo pipefail

if ! command -v python3 &>/dev/null; then
    printf '{"decision":"allow"}\n'
    exit 0
fi

# ~/.agy/hooks・~/.gemini/hooks は agy/hooks/ と agent/hooks/agy/ の2ソースを合成したmerged
# directory(per-file symlink、2026-09-03以降)であり、ディレクトリ自体はsymlinkではない —
# `readlink -f`でファイル自身のsymlinkを先に解決してから`dirname`する必要がある
# (GNU coreutils限定、実測で確認済み。security-gate.sh と同じ理由)。
HERE="$(cd -P "$(dirname "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -P "$HERE/../../.." && pwd)"
RULES_FILE="$ROOT/agent/vald-law-rules.json"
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

trap 'printf "{\"decision\":\"deny\",\"reason\":\"Vald Law Gate: interrupted\"}\n"; exit 0' INT TERM HUP
rc=0
set +e
RULES_FILE="$RULES_FILE" DECIDE="$DECIDE" run_py -c '
import json, os, sys

sys.path.insert(0, os.path.dirname(os.environ["DECIDE"]))
import decide

def allow():
    print(json.dumps({"decision": "allow"}))
    sys.exit(0)

def deny(reason):
    print(json.dumps({"decision": "deny", "reason": reason}))
    sys.exit(0)

try:
    if hasattr(sys.stdin, "buffer") and sys.stdin.buffer is not None:
        raw = sys.stdin.buffer.read(decide.MAX_REQ_BYTES + 1)
    else:
        raw = sys.stdin.read(decide.MAX_REQ_BYTES + 1).encode("utf-8")
except Exception:
    deny("Vald Law Gate: failed to read hook input")

if len(raw) > decide.MAX_REQ_BYTES:
    deny("Vald Law Gate: input JSON exceeds size limit")
if not raw.strip():
    allow()

try:
    data = decide._loads_strict_json(raw)
except Exception:
    deny("Vald Law Gate: malformed input JSON")

if not isinstance(data, dict):
    deny("Vald Law Gate: input JSON must be an object")

raw_tc = data.get("toolCall")
if raw_tc is not None and not isinstance(raw_tc, dict):
    deny("Vald Law Gate: invalid toolCall type")
tool_call = raw_tc if isinstance(raw_tc, dict) else {}

raw_tn = tool_call.get("name") if "name" in tool_call and tool_call.get("name") is not None else data.get("tool_name")
if raw_tn is not None and not isinstance(raw_tn, str):
    deny("Vald Law Gate: invalid tool name type")
tool_name = raw_tn or ""

if "args" in tool_call and tool_call.get("args") is not None:
    raw_args = tool_call.get("args")
elif "tool_input" in data and data.get("tool_input") is not None:
    raw_args = data.get("tool_input")
else:
    raw_args = {}
if not isinstance(raw_args, dict):
    deny("Vald Law Gate: invalid tool args type")
args = raw_args

raw_ws = data.get("workspacePaths")
if raw_ws is not None:
    if not isinstance(raw_ws, list) or not all(isinstance(w, str) for w in raw_ws):
        deny("Vald Law Gate: invalid workspacePaths type")
    workspaces = raw_ws
else:
    workspaces = []

def call_decide(request):
    try:
        res = decide.dispatch(request)
    except Exception:
        deny("Vald Law Gate: rule engine error")
    if not isinstance(res, dict) or res.get("decision") not in ("allow", "ask", "block"):
        deny("Vald Law Gate: invalid rule engine response")
    return res

try:
    cwd = os.getcwd()
except OSError:
    deny("Vald Law Gate: unable to determine working directory")

RULES_FILE = os.environ["RULES_FILE"]
WRITE_TOOLS = ("write_to_file", "replace_file_content", "multi_replace_file_content", "edit_file")
SHELL_TOOLS = ("run_command", "bash", "run_shell_command")

# ---------------------------------------------------------
# Vald Law 1 & Laws 3/4/5 (PreToolUse Write/Edit)
# ---------------------------------------------------------
if tool_name in WRITE_TOOLS:
    raw_target = args.get("TargetFile")
    if raw_target is None or raw_target == "":
        raw_target = args.get("file_path")
    if raw_target is not None and not isinstance(raw_target, str):
        deny("Vald Law Gate: invalid target path type")
    target = raw_target or ""

    if target and decide._has_forbidden_chars(target):
        deny("Vald Law Gate: target path contains NUL, bidi override, or Unicode tag characters")

    # Vald Law 1: Protobuf Generation Law
    result = call_decide({"family": "vald_law1", "file_path": target, "vald_rules_file": RULES_FILE})
    if result.get("decision") in ("block", "ask"):
        deny(result.get("reason") or "Vald Law 1 violation")

    # Vald Laws 3, 4, 5: Content Verification on Go File Edits
    # security-audit指摘(2026-09-03): is_vald を workspacePaths のみで判定すると、Write/Editの
    # 実ターゲットパスがvald配下でもworkspacePathsにvald一致entryが無ければ丸ごとすり抜けた
    # (pi実装は元々ctx.cwdとresolvedPathの両方をORしており、agyだけこの判定漏れがあった)。
    # scope_mode="workspace_and_cwd_and_command_string" は共有エンジン側で
    # [cwd, file_path] + workspaces の全候補をOR判定するため、この判定漏れは構造的に再発しない。
    content_parts = []
    for key in ("CodeContent", "ReplacementContent", "content", "new_string", "code_content"):
        val = args.get(key)
        if val is not None:
            if not isinstance(val, str):
                deny(f"Vald Law Gate: invalid {key} type")
            if val:
                content_parts.append(val)

    for list_key, item_key in (("ReplacementChunks", "ReplacementContent"), ("edits", "new_string")):
        chunks = args.get(list_key)
        if chunks is not None:
            if not isinstance(chunks, list):
                deny(f"Vald Law Gate: invalid {list_key} type")
            for chunk in chunks:
                if not isinstance(chunk, dict):
                    deny(f"Vald Law Gate: invalid {list_key} entry type")
                piece = chunk.get(item_key)
                if piece is not None:
                    if not isinstance(piece, str):
                        deny(f"Vald Law Gate: invalid {item_key} type")
                    if piece:
                        content_parts.append(piece)

    content = "\n".join(content_parts)
    if content:
        result = call_decide({
            "family": "vald_law345",
            "file_path": target,
            "content": content,
            "vald_rules_file": RULES_FILE,
            "scope_mode": "workspace_and_cwd_and_command_string",
            "cwd": cwd,
            "workspaces": workspaces,
        })
        decision = result.get("decision")
        if decision in ("block", "ask"):
            violations = result.get("violations") or []
            if violations:
                # 旧実装どおり先頭5件までに切り詰める(claudeは無制限、agy/piは元々5件上限
                # だった書式上の差異を保持する — decisionそのものへの影響は無い)。
                deny("Vald Law violation(s) detected in Go source:\n" + "\n".join(f"- {v}" for v in violations[:5]))
            deny(result.get("reason") or "Vald Law 3/4/5 violation")

# ---------------------------------------------------------
# Vald Law 2: Make Target Authority Law (PreToolUse run_command)
# ---------------------------------------------------------
if tool_name in SHELL_TOOLS:
    raw_cmd = args.get("CommandLine")
    if raw_cmd is None or raw_cmd == "":
        raw_cmd = args.get("command")
    if raw_cmd is not None and not isinstance(raw_cmd, str):
        deny("Vald Law Gate: invalid command type")
    cmd = (raw_cmd or "").strip()
    result = call_decide({
        "family": "vald_law2",
        "command": cmd,
        "cwd": cwd,
        "vald_rules_file": RULES_FILE,
        "scope_mode": "workspace_and_cwd_and_command_string",
        "workspaces": workspaces,
    })
    if result.get("decision") in ("block", "ask"):
        deny(result.get("reason") or "Vald Law 2 violation")

allow()
'
rc=$?
set -e
trap - INT TERM HUP

if [[ "$rc" -ne 0 ]]; then
    printf '{"decision":"deny","reason":"Vald Law Gate: validator failed (rc=%d)"}\n' "$rc"
fi
exit 0
