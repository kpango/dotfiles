#!/usr/bin/env bash
# Pi Coding Agent (@earendil-works/pi-coding-agent) Harness Validation
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -P "$SCRIPT_DIR/../../.." && pwd)"
# shellcheck source=../../../agent/scripts/harness-check-lib.sh
source "$ROOT/agent/scripts/harness-check-lib.sh"

_pi_run_bounded() {
    local secs="$1"
    shift
    if command -v timeout &>/dev/null; then
        timeout --kill-after=5s "$secs" "$@"
    else
        "$@"
    fi
}

echo "=== Pi Coding Agent Harness Validation ==="
echo

echo "[ Configuration Files ]"
py_rc=0
py_out="$(python3 -I -B - "$SCRIPT_DIR" <<'PY'
import errno
import json
import math
import os
import stat
import sys

MAX_BYTES = 4 * 1024 * 1024


def read_regular_text(path, max_bytes=MAX_BYTES):
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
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
        return raw.decode("utf-8")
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


def load_strict_json(path):
    return json.loads(
        read_regular_text(path),
        object_pairs_hook=reject_dup_keys,
        parse_constant=reject_constant,
        parse_float=parse_finite_float,
    )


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
        loaded[jf] = load_strict_json(os.path.join(script_dir, jf))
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
)" || py_rc=$?
py_count=0
while IFS='|' read -r status desc; do
    if [[ -n "$status" ]]; then
        check "$desc" "$status"
        py_count=$((py_count + 1))
    fi
done <<< "$py_out"
if [[ "$py_rc" -ne 0 || "$py_count" -lt 15 ]]; then
    check "pi config validation batch (expected >= 15 checks, got $py_count, rc=$py_rc)" "FAIL"
fi

_pi_run_bounded 30 python3 -I -B "$ROOT/agent/scripts/resolve-model-tier.py" --check pi > /dev/null 2>&1 \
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
    && check '$HOME/.agent/memory/ (shared store) exists' "OK" \
    || check '$HOME/.agent/memory/ (shared store)' "WARN:run: make pi/install"
[[ -L "$HOME/.pi/agent/memory" && "$HOME/.pi/agent/memory" -ef "$HOME/.agent/memory" ]] \
    && check '$HOME/.pi/agent/memory -> $HOME/.agent/memory' "OK" \
    || check '$HOME/.pi/agent/memory -> $HOME/.agent/memory' "WARN:run: make pi/install"

perm_rc=0
perm_out="$(python3 -I -B - "$HOME/.pi/agent/settings.json" "$HOME/.agent/memory" <<'PY'
import errno
import os
import stat
import sys

settings_path, mem_dir = sys.argv[1], sys.argv[2]

fd = -1
try:
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    fd = os.open(settings_path, flags)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        print("WARN:not a regular file|$HOME/.pi/agent/settings.json (0600 regular file)")
    else:
        mode = stat.S_IMODE(st.st_mode)
        if mode == 0o600:
            print("OK|$HOME/.pi/agent/settings.json (0600 regular file)")
        else:
            print(f"WARN:mode {mode:04o} (expected 0600)|$HOME/.pi/agent/settings.json (0600 regular file)")
except FileNotFoundError:
    print("WARN:not installed (run: make pi/install)|$HOME/.pi/agent/settings.json (0600 regular file)")
except OSError as exc:
    if exc.errno == errno.ELOOP:
        print("WARN:symlink (expected 0600 regular file)|$HOME/.pi/agent/settings.json (0600 regular file)")
    else:
        print(f"WARN:{exc.strerror or exc}|$HOME/.pi/agent/settings.json (0600 regular file)")
finally:
    if fd >= 0:
        os.close(fd)

fd = -1
try:
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_DIRECTORY", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    fd = os.open(mem_dir, flags)
    st = os.fstat(fd)
    mode = stat.S_IMODE(st.st_mode)
    if mode == 0o700:
        print("OK|$HOME/.agent/memory/ permissions (0700)")
    else:
        print(f"WARN:mode {mode:04o} (expected 0700)|$HOME/.agent/memory/ permissions (0700)")
except FileNotFoundError:
    print("WARN:not installed (run: make pi/install)|$HOME/.agent/memory/ permissions (0700)")
except OSError as exc:
    if exc.errno in (errno.ELOOP, errno.ENOTDIR):
        print("WARN:symlink or not a directory|$HOME/.agent/memory/ permissions (0700)")
    else:
        print(f"WARN:{exc.strerror or exc}|$HOME/.agent/memory/ permissions (0700)")
finally:
    if fd >= 0:
        os.close(fd)
PY
)" || perm_rc=$?
perm_count=0
while IFS='|' read -r status desc; do
    if [[ -n "$status" ]]; then
        check "$desc" "$status"
        perm_count=$((perm_count + 1))
    fi
done <<< "$perm_out"
if [[ "$perm_rc" -ne 0 || "$perm_count" -lt 2 ]]; then
    check "pi live permission check batch (expected >= 2 checks, got $perm_count, rc=$perm_rc)" "FAIL"
fi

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
            _pi_run_bounded 30 bun build --no-bundle "$ext_path" > /dev/null 2>&1 \
                && check "extension: $ext (bun syntax check)" "OK" \
                || check "extension: $ext (bun syntax check)" "SYNTAX ERROR"
        else
            check "extension: $ext" "WARN:bun unavailable (syntax unchecked)"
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
        _pi_run_bounded 30 bun build --no-bundle "$lib_path" > /dev/null 2>&1 \
            && check "extension lib: $lib (bun syntax check)" "OK" \
            || check "extension lib: $lib (bun syntax check)" "SYNTAX ERROR"
    else
        check "extension lib: $lib" "WARN:bun unavailable (syntax unchecked)"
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
    broken_rc=0
    broken_tools="$(python3 -I -B - "$ext_path" <<'PY'
import errno
import os
import re
import stat
import sys

MAX_BYTES = 4 * 1024 * 1024
path = sys.argv[1]
flags = (
    os.O_RDONLY
    | getattr(os, "O_NOFOLLOW", 0)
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
    c = raw.decode("utf-8")
finally:
    if fd >= 0:
        os.close(fd)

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
)" || broken_rc=$?
    if [[ "$broken_rc" -ne 0 ]]; then
        check "tool contract: $ext (validator error, exit $broken_rc)" "FAIL"
        CONTRACT_ERRORS=$((CONTRACT_ERRORS + 1))
    elif [[ -n "$broken_tools" ]]; then
        check "tool contract: $ext (missing execute for $broken_tools)" "FAIL"
        CONTRACT_ERRORS=$((CONTRACT_ERRORS + 1))
    fi
done
if [[ "$CONTRACT_ERRORS" -eq 0 ]]; then
    check "all registered tools implement execute: contract" "OK"
fi

echo
echo "[ Wave 4/5 Architecture & Mock Invariants ]"
python3 -I -B - "$ROOT/agent/hooks/pi/security-gate.ts" "$ROOT/agent/hooks/pi/rtk-optimizer.ts" <<'PY' 2>/dev/null \
    && check "security-gate.ts & rtk-optimizer.ts register pi.on('tool_call') LAST" "OK" \
    || check "security-gate.ts & rtk-optimizer.ts register pi.on('tool_call') LAST" "FAIL"
import errno
import os
import re
import stat
import sys

MAX_BYTES = 4 * 1024 * 1024
flags = (
    os.O_RDONLY
    | getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_NONBLOCK", 0)
    | getattr(os, "O_CLOEXEC", 0)
)
for p in sys.argv[1:]:
    fd = os.open(p, flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, "not a regular file", p)
        if st.st_size > MAX_BYTES:
            raise ValueError(f"file exceeds {MAX_BYTES} bytes: {p}")
        with os.fdopen(fd, "rb") as fp:
            fd = -1
            raw = fp.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ValueError(f"file exceeds {MAX_BYTES} bytes: {p}")
        text = raw.decode("utf-8")
    finally:
        if fd >= 0:
            os.close(fd)
    events = re.findall(r"pi\.on\(\s*['\"]([^'\"]+)['\"]", text)
    assert events and events[-1] == "tool_call", f"{p}: last pi.on is {events[-1] if events else None}, expected tool_call"
PY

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

python3 -I -B - "$ROOT/agent/security-rules.json" <<'PY' 2>/dev/null \
    && check "security-rules.json non-empty regex pattern invariants" "OK" \
    || check "security-rules.json non-empty regex pattern invariants" "FAIL"
import errno
import json
import math
import os
import re
import stat
import sys

MAX_BYTES = 4 * 1024 * 1024
path = sys.argv[1]
flags = (
    os.O_RDONLY
    | getattr(os, "O_NOFOLLOW", 0)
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
    text = raw.decode("utf-8")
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


sr = json.loads(
    text,
    object_pairs_hook=reject_dup_keys,
    parse_constant=reject_constant,
    parse_float=parse_finite_float,
)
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
PY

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
stale_prompt_refs="$(grep -rnE --include='*.md' '[~]/\.omp/|agent/harnesses/omp/' "$SCRIPT_DIR/prompts" 2>/dev/null || true)"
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
