#!/usr/bin/env bash
# Pi Coding Agent (@earendil-works/pi-coding-agent) Harness Validation
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -P "$SCRIPT_DIR/../../.." && pwd)"
# shellcheck source=../../../agent/scripts/harness-check-lib.sh
source "$ROOT/agent/scripts/harness-check-lib.sh"

echo "=== Pi Coding Agent Harness Validation ==="
echo

echo "[ Configuration Files ]"
py_out="$(python3 - "$SCRIPT_DIR" <<'PY'
import json
import os
import sys

script_dir = sys.argv[1]
json_files = [
    "settings.json",
    "models.json",
    "mcp.json",
    "lsp.json",
    "dap.json",
    "keybindings.json",
    "sol-pi.json",
    "model-routing.json",
    "themes/kpango-dark.json",
]

loaded = {}
for jf in json_files:
    try:
        with open(os.path.join(script_dir, jf), encoding="utf-8") as fp:
            loaded[jf] = json.load(fp)
        print(f"OK|{jf} valid JSON")
    except Exception:
        print(f"INVALID|{jf} valid JSON")

try:
    s = loaded["settings.json"]
    assert isinstance(s.get("defaultProvider"), str) and isinstance(s.get("defaultModel"), str)
    assert "npm:@estebanforge/pi-antigravity-bridge@1.16.0" in (s.get("packages") or [])
    tools = set(s.get("defaultTools") or [])
    for t in ("read", "edit", "write", "bash", "codemode", "tool_search"):
        assert t in tools, f"missing defaultTool {t}"
    assert s.get("enableAnalytics") is False
    print("OK|settings.json schema (antigravity-bridge@1.16.0, defaultTools)")
except Exception:
    print("INVALID|settings.json schema (antigravity-bridge@1.16.0, defaultTools)")

try:
    m = loaded["models.json"]
    provs = m.get("providers", {})
    assert isinstance(provs, dict) and "ollama" in provs
    if "opencode-go" in provs:
        assert "apiKey" not in provs["opencode-go"]
    print("OK|models.json providers (ollama / optional opencode-go)")
except Exception:
    print("INVALID|models.json providers (ollama / optional opencode-go)")

try:
    m = loaded["mcp.json"]
    assert m.get("mcpServers", {}).get("trail", {}).get("command") == "trail"
    print("OK|mcp.json schema (trail MCP)")
except Exception:
    print("INVALID|mcp.json schema (trail MCP)")

try:
    l = loaded["lsp.json"]
    srvs = l.get("servers", {})
    assert isinstance(srvs, dict) and "gopls" in srvs and "rust-analyzer" in srvs
    print("OK|lsp.json servers schema")
except Exception:
    print("INVALID|lsp.json servers schema")

try:
    d = loaded["dap.json"]
    adapters = d.get("adapters", {})
    assert isinstance(adapters, dict) and "dlv" in adapters and "lldb-dap" in adapters
    print("OK|dap.json valid JSON & adapters (dlv/lldb-dap)")
except Exception:
    print("INVALID|dap.json valid JSON & adapters")

try:
    d = loaded["sol-pi.json"]
    assert d.get("version") == 1
    assert d.get("actionFusion") is True
    assert d.get("observationPack") is True
    assert d.get("evidencePreservingReducer") is True
    assert d.get("onlineContextCompact") is False
    assert d["pi"]["pricingCliffAdvisory"] is True
    assert "pricingCliffs" not in d["pi"]["onlineContextCompact"]
    assert d["pi"]["missionBridge"]["enabled"] is True
    assert d["pi"]["missionBridge"]["traces"] is True
    assert "missionBridge" not in d
    assert "pricingCliffAdvisoryConfig" not in d
    assert "actionFusionConfig" not in d
    print("OK|sol-pi.json valid JSON & upstream flags (pi namespace)")
except Exception:
    print("INVALID|sol-pi.json valid JSON & upstream flags (pi namespace)")
PY
)"
while IFS='|' read -r status desc; do
    if [[ -n "$status" ]]; then
        check "$desc" "$status"
    fi
done <<< "$py_out"

python3 "$ROOT/agent/scripts/resolve-model-tier.py" --check pi > /dev/null 2>&1 \
    && check "model-routing.json tier & cross-config check passed" "OK" \
    || check "model-routing.json tier & cross-config check" "INVALID"

[[ -f "$SCRIPT_DIR/AGENTS.md" ]] && check "AGENTS.md exists" "OK" || check "AGENTS.md" "MISSING"
[[ -f "$SCRIPT_DIR/SYSTEM.md" ]] && check "SYSTEM.md exists" "OK" || check "SYSTEM.md" "MISSING"
[[ -f "$ROOT/agent/rules/vald-law-ttsr.md" ]] && check "agent/rules/vald-law-ttsr.md exists" "OK" || check "agent/rules/vald-law-ttsr.md" "MISSING"
[[ -f "$ROOT/agent/SWARM.md" ]]  && check "agent/SWARM.md exists" "OK"  || check "agent/SWARM.md" "MISSING"
[[ -f "$ROOT/agent/RTK.md" ]]    && check "agent/RTK.md exists" "OK"    || check "agent/RTK.md" "MISSING"

echo
echo "[ CLI Binaries & Bridges ]"
for bin in pi claude agy hermes rtk jq flock bun node git hx; do
    if command -v "$bin" &>/dev/null; then
        check "binary available: $bin" "OK"
    else
        check "binary available: $bin" "WARN:not found in PATH"
    fi
done

echo
echo "[ Shared Memory Store (~/.agent/memory) ]"
# Not installed yet (fresh host, CI) is WARN, not FAIL; the store and links come from make pi/install.
[[ -d "$HOME/.agent/memory" && ! -L "$HOME/.agent/memory" ]] \
    && check "~/.agent/memory/ (shared store) exists" "OK" \
    || check "~/.agent/memory/ (shared store)" "WARN:run: make pi/install"
[[ -L "$HOME/.pi/agent/memory" && "$HOME/.pi/agent/memory" -ef "$HOME/.agent/memory" ]] \
    && check "~/.pi/agent/memory -> ~/.agent/memory" "OK" \
    || check "~/.pi/agent/memory -> ~/.agent/memory" "WARN:run: make pi/install"

echo
echo "[ TypeScript Extensions ($SCRIPT_DIR/extensions/) ]"
EXTENSIONS=(
    # 8 consolidated domain hubs
    context-hub.ts
    evolution-hub.ts
    guard-hub.ts
    model-hub.ts
    quality-hub.ts
    session-hub.ts
    swarm-hub.ts
    tooling-hub.ts
    # 8 core / selective-load standalone extensions
    dap-client.ts
    hashline-edit.ts
    lsp-client.ts
    model-roles.ts
    sol-pi.ts
    subagents.ts
    ttsr-guard.ts
    vald-guard.ts
    # 3 shared hook extensions (from agent/hooks/pi/)
    auto-memory.ts
    rtk-optimizer.ts
    security-gate.ts
)

# security-gate.ts・auto-memory.ts・rtk-optimizer.ts live under agent/hooks/pi/ and merge into ~/.pi/agent/extensions/ on deploy.
MOVED_TO_AGENT_HOOKS=(security-gate.ts auto-memory.ts rtk-optimizer.ts)
for ext in "${EXTENSIONS[@]}"; do
    ext_path="$SCRIPT_DIR/extensions/$ext"
    for moved in "${MOVED_TO_AGENT_HOOKS[@]}"; do
        [[ "$ext" == "$moved" ]] && ext_path="$ROOT/agent/hooks/pi/$ext"
    done
    if [[ -f "$ext_path" ]]; then
        if command -v bun &>/dev/null; then
            bun build --no-bundle "$ext_path" > /dev/null 2>&1 \
                && check "extension: $ext (bun syntax check)" "OK" \
                || check "extension: $ext (bun syntax check)" "SYNTAX ERROR"
        else
            check "extension: $ext" "OK"
        fi
    else
        check "extension: $ext" "MISSING"
    fi
done

for lib_path in "$SCRIPT_DIR/extensions/lib"/*.ts "$ROOT/agent/hooks/pi/lib"/*.ts; do
    [[ -f "$lib_path" ]] || continue
    lib="$(basename "$lib_path")"
    [[ "$lib" == "test-preload.ts" ]] && continue
    if command -v bun &>/dev/null; then
        bun build --no-bundle "$lib_path" > /dev/null 2>&1 \
            && check "extension lib: $lib (bun syntax check)" "OK" \
            || check "extension lib: $lib (bun syntax check)" "SYNTAX ERROR"
    else
        check "extension lib: $lib" "OK"
    fi
done

echo
echo "[ Extension Tool Contracts (execute: implementation) ]"
CONTRACT_ERRORS=0
for ext in "${EXTENSIONS[@]}"; do
    ext_path="$SCRIPT_DIR/extensions/$ext"
    for moved in "${MOVED_TO_AGENT_HOOKS[@]}"; do
        [[ "$ext" == "$moved" ]] && ext_path="$ROOT/agent/hooks/pi/$ext"
    done
    [[ -f "$ext_path" ]] || continue
    broken_tools=$(python3 - "$ext_path" 2>/dev/null <<'PY' || true
import sys, re
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    c = f.read()
matches = re.finditer(r'pi\.registerTool\(\{([\s\S]*?)\}\);', c)
broken = []
for m in matches:
    b = m.group(1)
    nm = re.search(r'name:\s*["\']([^"\']+)["\']', b)
    name = nm.group(1) if nm else 'unknown'
    if 'execute' not in b:
        broken.append(name)
if broken:
    print(','.join(broken))
PY
)
    if [[ -n "$broken_tools" ]]; then
        check "tool contract: $ext (missing execute for $broken_tools)" "FAIL"
        CONTRACT_ERRORS=$((CONTRACT_ERRORS + 1))
    fi
done
if [[ "$CONTRACT_ERRORS" -eq 0 ]]; then
    check "all registered tools implement execute: contract" "OK"
fi

echo
echo "[ Wave 4/5 Architecture & Mock Invariants ]"
python3 -c '
import re, sys
for p in sys.argv[1:]:
    text = open(p, encoding="utf-8").read()
    events = re.findall(r"pi\.on\(\s*[\"\x27]([^\"\x27]+)[\"\x27]", text)
    assert events and events[-1] == "tool_call", f"{p}: last pi.on is {events[-1] if events else None}, expected tool_call"
' "$ROOT/agent/hooks/pi/security-gate.ts" "$ROOT/agent/hooks/pi/rtk-optimizer.ts" 2>/dev/null \
    && check "security-gate.ts & rtk-optimizer.ts register pi.on('tool_call') LAST" "OK" \
    || check "security-gate.ts & rtk-optimizer.ts register pi.on('tool_call') LAST" "FAIL"

if ! grep -qE "import[[:space:]].*from[[:space:]]+[\"'](\./subagents|@earendil-works/pi-ai|@earendil-works/pi-agent-core)[\"']" "$SCRIPT_DIR/extensions/guard-hub.ts" 2>/dev/null \
    && ! grep -qE "import[[:space:]].*from[[:space:]]+[\"']\./guard-hub[\"']" "$SCRIPT_DIR/extensions/swarm-hub.ts" 2>/dev/null; then
    check "guard-hub.ts & swarm-hub.ts free of heavy static coupling imports" "OK"
else
    check "guard-hub.ts & swarm-hub.ts free of heavy static coupling imports" "FAIL"
fi

if ! grep -qE "setActiveTools" "$SCRIPT_DIR/extensions/guard-hub.ts" 2>/dev/null; then
    check "guard-hub.ts (Plan Mode) has zero setActiveTools calls (KV-cache invariance)" "OK"
else
    check "guard-hub.ts (Plan Mode) has zero setActiveTools calls (KV-cache invariance)" "FAIL"
fi

python3 -c '
import json, re, sys
sr = json.load(open(sys.argv[1], encoding="utf-8"))
for r in sr.get("shell_command_rules", []):
    rid = r.get("id")
    for key in ("all_of", "any_of", "not_any_of", "any_of_with_branches"):
        for p in r.get(key) or []:
            assert isinstance(p, str) and p.strip(), f"empty pattern in {rid}"
            re.compile(p.replace("{branches}", "main"))
for r in sr.get("sensitive_write_path_rules", []):
    rid = r.get("id")
    pat = r.get("pattern")
    assert isinstance(pat, str) and pat.strip(), f"empty path pattern in {rid}"
    re.compile(pat)
' "$ROOT/agent/security-rules.json" 2>/dev/null \
    && check "security-rules.json non-empty regex pattern invariants" "OK" \
    || check "security-rules.json non-empty regex pattern invariants" "FAIL"

echo
echo "[ Specialized Agents ($ROOT/agent/agents/) ]"
AGENT_COUNT=0
for agent_file in "$ROOT/agent/agents"/*.md; do
    [[ -f "$agent_file" ]] || continue
    AGENT_COUNT=$((AGENT_COUNT + 1))
done
if [[ "$AGENT_COUNT" -ge 20 ]]; then
    check "Agent count ($AGENT_COUNT agents discovered)" "OK"
else
    check "Agent count ($AGENT_COUNT agents discovered)" "WARN:expected >= 20"
fi

for essential in go-expert rust-expert arch-ops security-audit perf-analyzer code-reviewer debugger proto-expert vald-reviewer; do
    [[ -f "$ROOT/agent/agents/$essential.md" ]] \
        && check "agent definition: $essential" "OK" \
        || check "agent definition: $essential" "MISSING"
done

echo
echo "[ Agent Skills ($ROOT/agent/skills/) ]"
SKILL_COUNT=0
for skill_dir in "$ROOT/agent/skills"/*/; do
    [[ -d "$skill_dir" ]] || continue
    [[ "$(basename "$skill_dir")" == "synced" || "$(basename "$skill_dir")" == _* ]] && continue
    SKILL_COUNT=$((SKILL_COUNT + 1))
    if [[ ! -f "${skill_dir}SKILL.md" ]]; then
        check "SKILL.md in $(basename "$skill_dir")" "MISSING"
    fi
done
if [[ "$SKILL_COUNT" -ge 20 ]]; then
    check "Skill count ($SKILL_COUNT skills discovered with SKILL.md)" "OK"
else
    check "Skill count ($SKILL_COUNT skills discovered)" "WARN:expected >= 20"
fi

for essential_skill in golang-patterns golang-testing rust-patterns cpp-patterns python-patterns swarm swarm-loop swarm-graph swarm-meta swarm-explore swarm-implement swarm-architect; do
    [[ -f "$ROOT/agent/skills/$essential_skill/SKILL.md" ]] \
        && check "skill: $essential_skill" "OK" \
        || check "skill: $essential_skill" "MISSING"
done

echo
echo "[ Prompt Templates ($SCRIPT_DIR/prompts/) ]"
for prompt in review audit claude agy architect; do
    [[ -f "$SCRIPT_DIR/prompts/$prompt.md" ]] \
        && check "prompt template: $prompt.md" "OK" \
        || check "prompt template: $prompt.md" "MISSING"
done
# 回帰防止ガード: 旧 omp ハーネスのパスが prompts に再混入しないことを検出する。
# 下記は回帰ガード用の検出パターン(意図的な omp 文字列)。omp の語は履歴記録として
# CONTEXT.md / agent/skills/swarm-meta/harness-registry.tsv / .trail/learnings/ にも残る。
stale_prompt_refs="$(grep -rnE --include='*.md' '~/\.omp/|agent/harnesses/omp/' "$SCRIPT_DIR/prompts" 2>/dev/null || true)"
if [[ -z "$stale_prompt_refs" ]]; then
    check "prompts/*.md free of stale ~/.omp/ or agent/harnesses/omp/ refs" "OK"
else
    check "prompts/*.md free of stale ~/.omp/ or agent/harnesses/omp/ refs" "FOUND: $(printf '%s' "$stale_prompt_refs" | head -n 1)"
fi

echo
echo "[ Shared Rule-Data-Driven Hooks (agent/*.json 経由) ]"
harness_run_shared_test "security-rules.json driven hooks (claude/pi/agy)" "$ROOT/agent/scripts/test-security-rules.sh"
harness_run_shared_test "write-scope-rules.json bash⇔Python parity (claude/pi/agy)" "$ROOT/agent/scripts/test-write-scope-parity.sh"
harness_run_shared_test "vald-law-rules.json driven hooks (claude/pi/agy)" "$ROOT/agent/scripts/test-vald-law-rules.sh"
harness_run_shared_test "merged directory root解決の回帰テスト (claude/pi/agy)" "$ROOT/agent/scripts/test-merged-dir-root-resolution.sh"

echo
echo "[ Agent/Skill Catalog Health & Model Catalog Sync (shared) ]"
harness_run_shared_test "agent/skill catalog health (claude/pi/agy)" "$ROOT/agent/scripts/test-catalog-health.sh"
harness_run_shared_test "ssot model catalog updater & sync (claude/pi/agy/hermes)" "$ROOT/agent/scripts/test-model-catalog-update.sh"
harness_run_shared_test "prompt cache prefix alignment (claude/pi/agy/hermes)" "$ROOT/agent/scripts/verify-cache-alignment.sh"

echo
echo "[ Pi Extension Unit Tests (bun) ]"
harness_run_shared_test "pi extension unit tests (bun test)" "$ROOT/agent/scripts/test-pi-extensions.sh"
HARNESS_SKIP_SHARED_TESTS=0 harness_run_shared_test "pi 1.7.0 runtime smoke (rpc/selective/mcp)" "$ROOT/agent/scripts/test-pi-runtime-smoke.sh"

harness_summary "Pi Coding Agent SOTA Harness"
