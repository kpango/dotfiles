#!/usr/bin/env bash
# Deterministic Pi 1.7.0 runtime smoke test:
#   Phase 0 (always-on offline):
#     - Stage isolated merged $AGENT_DIR/extensions/ + lib/ symlinks; fail closed on basename collisions.
#     - Validate Pi JSON configs (settings.json, model-routing.json, sol-pi.json, mcp.json, etc.).
#     - When `bun` is available, dynamically import & instantiate EVERY merged extension in an
#       isolated HOME using Bun.plugin runtime stubs (matching lib/test-preload.ts): verify zero
#       import/factory errors, merged ./lib/* resolution, tool parameters/execute contracts,
#       expected commands/roles, and clean event-loop shutdown with zero dangling timers.
#   Phase 1-5 (when `pi` is installed; skipped with exit 0 when absent unless PI_RUNTIME_SMOKE_REQUIRE_PI=1):
#     - Full RPC load + selective-load RPC + 10 role/* virtual model RPC (hardened with
#       start_new_session, selectors deadline, stderr drain thread, os.killpg teardown, strict JSON stdout)
#     - Isolated MCP config check (`pi mcp list --json`)
#     - Optional live LLM turn (`PI_RUNTIME_SMOKE_LIVE=1`)
#     - Optional TypeScript declaration check (`tsc --noEmit`)
set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -P "$SCRIPT_DIR/../.." && pwd)"
PI_DIR="$ROOT/agent/harnesses/pi"
HOOKS_PI_DIR="$ROOT/agent/hooks/pi"

# run_timeout SECS CMD...: GNU timeout, then gtimeout (macOS coreutils), else run directly.
run_timeout() {
    local secs="$1"
    shift
    if command -v timeout >/dev/null 2>&1; then
        timeout --kill-after=5s "$secs" "$@"
    elif command -v gtimeout >/dev/null 2>&1; then
        gtimeout --kill-after=5s "$secs" "$@"
    else
        "$@"
    fi
}

TMP="$(mktemp -d)"
cleanup() {
    local rc=$?
    trap - EXIT INT TERM
    rm -r -f -- "$TMP"
    exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

AGENT_DIR="$TMP/agent"
mkdir -p "$AGENT_DIR/extensions/lib"
REAL_HOME="$HOME"
export HOME="$TMP/home"
export XDG_CONFIG_HOME="$TMP/xdg-config"
export XDG_DATA_HOME="$TMP/xdg-data"
export XDG_STATE_HOME="$TMP/xdg-state"
export XDG_CACHE_HOME="$TMP/xdg-cache"
export BUN_INSTALL="${BUN_INSTALL:-$REAL_HOME/.bun}"
mkdir -p "$HOME/.pi/agent" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME"

# ---------------------------------------------------------------------------
# Phase 0a: Stage isolated merged $AGENT_DIR/extensions/ + lib/ symlinks
#           Fail closed on any basename collision between pi/extensions and hooks/pi.
# ---------------------------------------------------------------------------
stage_link_checked() {
    local src="$1" dest_dir="$2" label="$3"
    local base dest existing
    base="$(basename "$src")"
    dest="$dest_dir/$base"
    if [[ -e "$dest" || -L "$dest" ]]; then
        existing="$(readlink -f "$dest" 2>/dev/null || printf '%s' "$dest")"
        echo "[FAIL] Basename collision in merged $label directory: $base ($src vs $existing)"
        exit 1
    fi
    ln -s "$src" "$dest"
    if [[ ! -f "$dest" ]]; then
        echo "[FAIL] Staged symlink does not resolve to regular file: $dest -> $src"
        exit 1
    fi
}

staged_ext_count=0
staged_lib_count=0

shopt -s nullglob
for f in "$PI_DIR/extensions"/*.ts; do
    [[ -f "$f" ]] || continue
    stage_link_checked "$f" "$AGENT_DIR/extensions" "extensions"
    staged_ext_count=$((staged_ext_count + 1))
done
for f in "$PI_DIR/extensions/lib"/*.ts; do
    [[ -f "$f" ]] || continue
    [[ "$f" == *.test.ts || "$(basename "$f")" == "test-preload.ts" ]] && continue
    stage_link_checked "$f" "$AGENT_DIR/extensions/lib" "extensions/lib"
    staged_lib_count=$((staged_lib_count + 1))
done
for f in "$HOOKS_PI_DIR"/*.ts; do
    [[ -f "$f" ]] || continue
    stage_link_checked "$f" "$AGENT_DIR/extensions" "extensions"
    staged_ext_count=$((staged_ext_count + 1))
done
for f in "$HOOKS_PI_DIR/lib"/*.ts; do
    [[ -f "$f" ]] || continue
    [[ "$f" == *.test.ts ]] && continue
    stage_link_checked "$f" "$AGENT_DIR/extensions/lib" "extensions/lib"
    staged_lib_count=$((staged_lib_count + 1))
done
shopt -u nullglob

if [[ "$staged_ext_count" -eq 0 ]]; then
    echo "[FAIL] No Pi extension files staged into $AGENT_DIR/extensions"
    exit 1
fi
if [[ "$staged_lib_count" -eq 0 ]]; then
    echo "[FAIL] No Pi lib modules staged into $AGENT_DIR/extensions/lib"
    exit 1
fi
echo "[OK] Pi merged-dir staging: ${staged_ext_count} extensions, ${staged_lib_count} lib modules, 0 basename collisions"

# ---------------------------------------------------------------------------
# Phase 0b: Offline JSON config validation + sanitized settings.json staging
# ---------------------------------------------------------------------------
python3 - "$PI_DIR" "$AGENT_DIR" <<'PY'
import json
import os
import sys

pi_dir, agent_dir = sys.argv[1:3]

required_json = ["settings.json", "model-routing.json"]
optional_json = ["models.json", "sol-pi.json", "keybindings.json", "mcp.json"]

validated = []
for name in required_json + optional_json:
    path = os.path.join(pi_dir, name)
    if not os.path.isfile(path):
        if name in required_json:
            raise SystemExit(f"[FAIL] Missing required Pi config: {path}")
        continue
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception as exc:
        raise SystemExit(f"[FAIL] Invalid JSON in {path}: {exc}")
    if not isinstance(data, dict):
        raise SystemExit(f"[FAIL] Expected top-level JSON object in {path}, got {type(data).__name__}")
    validated.append(name)

    if name == "settings.json":
        sanitized = dict(data)
        sanitized["packages"] = []
        # The hermetic HOME has no auth.json, so no model is "available" and every
        # enabledModels pattern would emit a "No models match pattern" stderr warning.
        enabled = sanitized.pop("enabledModels", None)
        if enabled is not None and not (isinstance(enabled, list) and all(isinstance(m, str) and "/" in m for m in enabled)):
            raise SystemExit(f"[FAIL] settings.json enabledModels must be a list of provider/model patterns (got {enabled!r})")
        with open(os.path.join(agent_dir, "settings.json"), "w", encoding="utf-8") as fh:
            json.dump(sanitized, fh, indent=2)
    elif name == "mcp.json":
        servers = data.get("mcpServers")
        if not isinstance(servers, dict) or "trail" not in servers:
            raise SystemExit(f"[FAIL] mcp.json must define mcpServers.trail (got {sorted(servers) if isinstance(servers, dict) else type(servers).__name__})")

print(f"[OK] Pi offline config validation: {len(validated)} JSON config files valid ({', '.join(validated)})")
PY

for cfg in models.json model-routing.json sol-pi.json keybindings.json AGENTS.md SYSTEM.md; do
    [[ -f "$PI_DIR/$cfg" ]] && ln -s "$PI_DIR/$cfg" "$AGENT_DIR/$cfg"
done

# ---------------------------------------------------------------------------
# Phase 0c: Offline Bun dynamic-import & factory smoke across every merged extension
# ---------------------------------------------------------------------------
if command -v bun &>/dev/null; then
    cat > "$TMP/bun-smoke-preload.ts" <<'TS'
import { plugin } from "bun";

function makeDeepProxy(): any {
  const target: any = function () {
    return makeDeepProxy();
  };
  return new Proxy(target, {
    get(_t, prop) {
      if (prop === Symbol.toPrimitive) return () => "";
      if (prop === "then") return undefined;
      return makeDeepProxy();
    },
    apply() {
      return makeDeepProxy();
    },
    construct() {
      return makeDeepProxy();
    },
  });
}

function makeNamespaceStub() {
  return {
    exports: new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === "__esModule") return true;
          if (prop === "then") return undefined;
          return makeDeepProxy();
        },
      }
    ),
    loader: "object" as const,
  };
}

plugin({
  name: "pi-runtime-smoke-stubs",
  setup(build) {
    const typeboxStub = () => ({
      exports: { Type: makeDeepProxy() },
      loader: "object" as const,
    });
    build.module("typebox", typeboxStub);
    build.module("@sinclair/typebox", typeboxStub);

    build.module("@earendil-works/pi-tui", () => ({
      exports: {
        Container: makeDeepProxy(),
        Text: makeDeepProxy(),
        Markdown: makeDeepProxy(),
        Key: makeDeepProxy(),
        Box: makeDeepProxy(),
        Spacer: makeDeepProxy(),
      },
      loader: "object",
    }));

    build.module("@earendil-works/pi-coding-agent", makeNamespaceStub);
    build.module("@earendil-works/pi-agent-core", makeNamespaceStub);
    build.module("@earendil-works/pi-ai/compat", makeNamespaceStub);

    const unavailableProvider = () => {
      throw new Error("completeSimple is not available in offline smoke");
    };
    build.module("@earendil-works/pi-ai", () => ({
      exports: {
        completeSimple: (...args: unknown[]) =>
          ((globalThis as any).__piAiCompleteSimple ?? unavailableProvider)(...args),
        streamSimple: makeDeepProxy(),
        getModel: makeDeepProxy(),
      },
      loader: "object",
    }));
  },
});
TS

    cat > "$TMP/bun-smoke.ts" <<'TS'
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const agentDir = process.argv[2];
const expectedHome = process.argv[3];
if (!agentDir || !expectedHome) {
  console.error("[FAIL] bun-smoke: missing agentDir or expectedHome argument");
  process.exit(2);
}

if (os.homedir() !== expectedHome) {
  console.error(`[FAIL] bun-smoke: HOME isolation check failed (os.homedir()=${os.homedir()}, expected=${expectedHome})`);
  process.exit(1);
}

// Track ref'd timers so we detect dangling intervals/timeouts that would block clean shutdown.
const activeIntervals = new Set<any>();
const activeTimeouts = new Set<any>();

function wrapTimerHandle(handle: any, set: Set<any>) {
  if (handle && typeof handle === "object") {
    set.add(handle);
    if (typeof handle.unref === "function") {
      const origUnref = handle.unref.bind(handle);
      handle.unref = () => {
        set.delete(handle);
        return origUnref();
      };
    }
    if (typeof handle.ref === "function") {
      const origRef = handle.ref.bind(handle);
      handle.ref = () => {
        set.add(handle);
        return origRef();
      };
    }
  } else {
    set.add(handle);
  }
  return handle;
}

const origSetInterval = globalThis.setInterval;
const origClearInterval = globalThis.clearInterval;
const origSetTimeout = globalThis.setTimeout;
const origClearTimeout = globalThis.clearTimeout;

(globalThis as any).setInterval = (fn: any, ms?: any, ...args: any[]) => {
  const h = origSetInterval(fn, ms, ...args);
  return wrapTimerHandle(h, activeIntervals);
};
(globalThis as any).clearInterval = (h: any) => {
  activeIntervals.delete(h);
  return origClearInterval(h);
};
(globalThis as any).setTimeout = (fn: any, ms?: any, ...args: any[]) => {
  let h: any;
  h = origSetTimeout((...cbArgs: any[]) => {
    activeTimeouts.delete(h);
    if (typeof fn === "function") fn(...cbArgs);
  }, ms, ...args);
  return wrapTimerHandle(h, activeTimeouts);
};
(globalThis as any).clearTimeout = (h: any) => {
  activeTimeouts.delete(h);
  return origClearTimeout(h);
};

const extDir = path.join(agentDir, "extensions");
const extFiles = fs
  .readdirSync(extDir)
  .filter((name) => name.endsWith(".ts"))
  .sort();

if (extFiles.length === 0) {
  console.error(`[FAIL] bun-smoke: no extension files found in ${extDir}`);
  process.exit(1);
}

const errors: string[] = [];
const registeredTools = new Map<string, string>();
const registeredCommands = new Map<string, string>();
const registeredFlags = new Set<string>();
const registeredShortcuts: string[] = [];
const registeredVirtualModels: Array<{ ext: string; provider: string; id: string }> = [];
const eventHandlers = new Map<string, Array<{ ext: string; handler: (...args: any[]) => any }>>();

for (const file of extFiles) {
  const fullPath = path.join(extDir, file);
  let mod: any;
  try {
    mod = await import(pathToFileURL(fullPath).href);
  } catch (err: any) {
    errors.push(`${file}: dynamic import failed: ${err?.stack || err}`);
    continue;
  }

  if (typeof mod?.default !== "function") {
    errors.push(`${file}: missing default export function (got ${typeof mod?.default})`);
    continue;
  }

  const api: Record<string, any> = {
    on(event: string, handler: (...args: any[]) => any) {
      if (typeof event !== "string" || event.length === 0) {
        errors.push(`${file}: pi.on called with invalid event name: ${String(event)}`);
        return;
      }
      if (typeof handler !== "function") {
        errors.push(`${file}: pi.on(${event}) handler is not a function`);
        return;
      }
      const list = eventHandlers.get(event) ?? [];
      list.push({ ext: file, handler });
      eventHandlers.set(event, list);
    },
    registerTool(def: any) {
      if (!def || typeof def !== "object") {
        errors.push(`${file}: registerTool called with non-object definition`);
        return;
      }
      if (typeof def.name !== "string" || def.name.length === 0) {
        errors.push(`${file}: registerTool missing valid name`);
        return;
      }
      if (def.parameters === undefined) {
        errors.push(`${file}: tool '${def.name}' has undefined parameters`);
      }
      if (typeof def.execute !== "function") {
        errors.push(`${file}: tool '${def.name}' execute is not a function (got ${typeof def.execute})`);
      }
      if (registeredTools.has(def.name)) {
        errors.push(`${file}: duplicate tool name '${def.name}' (already registered by ${registeredTools.get(def.name)})`);
      } else {
        registeredTools.set(def.name, file);
      }
    },
    registerCommand(name: string, def: any) {
      if (typeof name !== "string" || name.length === 0) {
        errors.push(`${file}: registerCommand called with invalid name`);
        return;
      }
      if (!def || typeof def.handler !== "function") {
        errors.push(`${file}: command '${name}' missing handler function`);
        return;
      }
      if (registeredCommands.has(name)) {
        errors.push(`${file}: duplicate command '${name}' (already registered by ${registeredCommands.get(name)})`);
      } else {
        registeredCommands.set(name, file);
      }
    },
    registerShortcut(key: any, def: any) {
      if (!def || typeof def.handler !== "function") {
        errors.push(`${file}: shortcut missing handler function`);
        return;
      }
      registeredShortcuts.push(`${file}:${String(key)}`);
    },
    registerFlag(name: string, _def: any) {
      if (typeof name !== "string" || name.length === 0) {
        errors.push(`${file}: registerFlag called with invalid name`);
        return;
      }
      registeredFlags.add(name);
    },
    registerVirtualModel(def: any) {
      if (!def || typeof def !== "object") {
        errors.push(`${file}: registerVirtualModel called with non-object`);
        return;
      }
      if (typeof def.route !== "function") {
        errors.push(`${file}: virtual model '${String(def.provider ?? "")}/${String(def.id ?? "")}' missing route() function`);
      }
      registeredVirtualModels.push({
        ext: file,
        provider: String(def.provider ?? ""),
        id: String(def.id ?? ""),
      });
    },
    getFlag(_name: string) {
      return undefined;
    },
    getAllTools() {
      return [];
    },
    getActiveTools() {
      return [];
    },
    setActiveTools(_tools: string[]) {},
    setModel(_model: any) {
      return Promise.resolve();
    },
    sendMessage(_msg: any) {},
    sendUserMessage(_msg: any) {},
    appendEntry(_type: string, _data: any) {},
  };

  try {
    await mod.default(api);
  } catch (err: any) {
    errors.push(`${file}: factory invocation threw: ${err?.stack || err}`);
  }
}

for (const requiredCmd of ["sol-pi", "thinking-budget", "tool-toggle", "state"]) {
  if (!registeredCommands.has(requiredCmd)) {
    errors.push(`missing required command '${requiredCmd}' (registered: ${[...registeredCommands.keys()].sort().join(", ")})`);
  }
}

const registeredRoleIds = new Set(
  registeredVirtualModels.filter((vm) => vm.provider === "role").map((vm) => vm.id)
);
for (const roleId of ["default", "slow", "plan", "good", "smol", "fast", "review", "judge", "tiny", "memory"]) {
  if (!registeredRoleIds.has(roleId)) {
    errors.push(`missing required virtual model 'role/${roleId}' (got: ${[...registeredRoleIds].sort().join(", ")})`);
  }
}

// Invoke any registered session_shutdown handlers so extensions release resources cleanly.
const shutdownHandlers = eventHandlers.get("session_shutdown") ?? [];
const shutdownCtx = {
  cwd: expectedHome,
  hasUI: false,
  ui: {
    notify() {},
    setStatus() {},
    setWidget() {},
    confirm: async () => false,
  },
  sessionManager: {
    getEntries: () => [],
    getSessionId: () => "offline-smoke",
  },
};
for (const { ext, handler } of shutdownHandlers) {
  try {
    await handler({}, shutdownCtx);
  } catch (err: any) {
    errors.push(`${ext}: session_shutdown handler threw: ${err?.stack || err}`);
  }
}

if (activeIntervals.size > 0) {
  errors.push(`dangling ref'd setInterval timer(s) remain after factory/shutdown: ${activeIntervals.size}`);
}
if (activeTimeouts.size > 0) {
  errors.push(`dangling ref'd setTimeout timer(s) remain after factory/shutdown: ${activeTimeouts.size}`);
}

if (errors.length > 0) {
  console.error(`[FAIL] Pi offline Bun dynamic-import smoke found ${errors.length} error(s):`);
  for (const e of errors) {
    console.error(`  - ${e}`);
  }
  process.exit(1);
}

const totalHandlers = [...eventHandlers.values()].reduce((acc, list) => acc + list.length, 0);
console.log(
  `[OK] Pi offline Bun smoke: ${extFiles.length} extensions loaded, ${registeredTools.size} tools, ${registeredCommands.size} commands, ${totalHandlers} handlers, ${registeredVirtualModels.length} virtual models, 0 dangling timers`
);
// Do NOT call process.exit(0): allow the event loop to exit naturally so any uninstrumented dangling handle fails timeout.
TS

    bun_smoke_out="$TMP/bun-smoke.out"
    bun_smoke_err="$TMP/bun-smoke.err"
    if ! (cd "$TMP" && PI_CODING_AGENT_DIR="$AGENT_DIR" run_timeout 20 bun run --preload "$TMP/bun-smoke-preload.ts" "$TMP/bun-smoke.ts" "$AGENT_DIR" "$HOME") >"$bun_smoke_out" 2>"$bun_smoke_err"; then
        echo "[FAIL] Pi offline Bun dynamic-import smoke failed (or hung with dangling handles)"
        [[ -s "$bun_smoke_err" ]] && cat "$bun_smoke_err"
        [[ -s "$bun_smoke_out" ]] && cat "$bun_smoke_out"
        exit 1
    fi
    cat "$bun_smoke_out"
    if [[ -s "$bun_smoke_err" ]]; then
        echo "[FAIL] Non-empty stderr during Pi offline Bun smoke:"
        cat "$bun_smoke_err"
        exit 1
    fi
else
    echo "[SKIP] bun not found, offline Bun dynamic-import smoke skipped"
fi

# ---------------------------------------------------------------------------
# Gate live Pi RPC / MCP / live / tsc phases on `command -v pi`
# ---------------------------------------------------------------------------
if ! command -v pi &>/dev/null; then
    if [[ "${PI_RUNTIME_SMOKE_REQUIRE_PI:-0}" == "1" ]]; then
        echo "[FAIL] pi not found and PI_RUNTIME_SMOKE_REQUIRE_PI=1"
        exit 1
    fi
    echo "[SKIP] pi not found, live Pi RPC/MCP smoke skipped (offline staging/config/bun smoke passed)"
    exit 0
fi

# 1. Deterministic RPC load + session_start + get_state + get_commands check
rpc_out="$TMP/rpc.out"
rpc_err="$TMP/rpc.err"
printf '{"id":"s1","type":"get_state"}\n{"id":"c1","type":"get_commands"}\n' | \
    run_timeout 20 pi --agent-dir "$AGENT_DIR" --mode rpc --no-session --offline --no-mcp --no-skills --no-prompt-templates --no-themes \
    >"$rpc_out" 2>"$rpc_err" || {
        echo "[FAIL] pi --mode rpc exited non-zero"
        cat "$rpc_err"
        cat "$rpc_out"
        exit 1
    }

if grep -qiE "Extension error|SyntaxError|ReferenceError|TypeError|Cannot find module" "$rpc_err" "$rpc_out"; then
    echo "[FAIL] Extension runtime/load error detected in RPC output:"
    grep -iE "Extension error|SyntaxError|ReferenceError|TypeError|Cannot find module" "$rpc_err" "$rpc_out" || true
    exit 1
fi
if [[ -s "$rpc_err" ]]; then
    echo "[FAIL] Non-empty stderr during full RPC smoke:"
    cat "$rpc_err"
    exit 1
fi

python3 - "$rpc_out" <<'PY'
import json
import sys

responses = {}
errors = []
with open(sys.argv[1], encoding="utf-8") as fh:
    for lineno, raw in enumerate(fh, 1):
        line = raw.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError as exc:
            raise SystemExit(f"non-JSON stdout line {lineno} during full RPC smoke: {line!r} ({exc})")
        if not isinstance(obj, dict):
            raise SystemExit(f"non-object JSON stdout line {lineno} during full RPC smoke: {line!r}")
        if obj.get("type") == "extension_error":
            errors.append(obj)
        if obj.get("type") == "response" and obj.get("id"):
            responses[obj["id"]] = obj

if errors:
    raise SystemExit(f"extension_error event(s): {errors}")
s1 = responses.get("s1")
c1 = responses.get("c1")
assert s1 and s1.get("success") is True, f"get_state failed: {s1}"
assert c1 and c1.get("success") is True, f"get_commands failed: {c1}"
cmds = {c.get("name") for c in (c1.get("data", {}).get("commands") or [])}
for required in ("sol-pi", "thinking-budget", "tool-toggle", "state"):
    assert required in cmds, f"missing registered command: {required} (got {sorted(cmds)})"
print(f"[OK] Pi 1.7.0 RPC smoke: loaded all extensions cleanly, {len(cmds)} commands registered")
PY

# 2. Selective-load RPC smoke (matches subagents.ts ESSENTIAL_SUBAGENT_EXTENSIONS + --model role/fast)
sel_out="$TMP/rpc-selective.out"
sel_err="$TMP/rpc-selective.err"
sel_args=(--agent-dir "$AGENT_DIR" --mode rpc --no-session --offline --no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --model role/fast)
for ext in security-gate.ts vald-guard.ts rtk-optimizer.ts hashline-edit.ts ttsr-guard.ts model-roles.ts; do
    sel_args+=(-e "$AGENT_DIR/extensions/$ext")
done
printf '{"id":"s1","type":"get_state"}\n{"id":"c1","type":"get_commands"}\n' | \
    run_timeout 20 pi "${sel_args[@]}" >"$sel_out" 2>"$sel_err" || {
        echo "[FAIL] selective-load pi --mode rpc exited non-zero"
        cat "$sel_err"
        cat "$sel_out"
        exit 1
    }

if grep -qiE "Extension error|SyntaxError|ReferenceError|TypeError|Cannot find module" "$sel_err" "$sel_out"; then
    echo "[FAIL] Selective-load extension runtime/load error detected:"
    grep -iE "Extension error|SyntaxError|ReferenceError|TypeError|Cannot find module" "$sel_err" "$sel_out" || true
    exit 1
fi
if [[ -s "$sel_err" ]]; then
    echo "[FAIL] Non-empty stderr during selective-load RPC smoke:"
    cat "$sel_err"
    exit 1
fi

python3 - "$sel_out" <<'PY'
import json
import sys

responses = {}
errors = []
with open(sys.argv[1], encoding="utf-8") as fh:
    for lineno, raw in enumerate(fh, 1):
        line = raw.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError as exc:
            raise SystemExit(f"non-JSON stdout line {lineno} during selective RPC smoke: {line!r} ({exc})")
        if not isinstance(obj, dict):
            raise SystemExit(f"non-object JSON stdout line {lineno} during selective RPC smoke: {line!r}")
        if obj.get("type") == "extension_error":
            errors.append(obj)
        if obj.get("type") == "response" and obj.get("id"):
            responses[obj["id"]] = obj
if errors:
    raise SystemExit(f"selective-load extension_error(s): {errors}")
s1 = responses.get("s1")
c1 = responses.get("c1")
assert s1 and s1.get("success") is True, f"selective get_state failed: {s1}"
assert c1 and c1.get("success") is True, f"selective get_commands failed: {c1}"
print("[OK] Pi 1.7.0 selective-load RPC smoke: ESSENTIAL_SUBAGENT_EXTENSIONS + --model role/fast")
PY

# 2b. All 10 role/* virtual models resolution smoke (hardened single RPC session)
run_timeout 25 python3 - "$AGENT_DIR" <<'PY'
import json
import os
import selectors
import signal
import subprocess
import sys
import threading
import time

# Convert SIGTERM (from timeout) into SystemExit so the finally block reaps pi's process group.
signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))

agent_dir = sys.argv[1]
roles = ["default", "slow", "plan", "good", "smol", "fast", "review", "judge", "tiny", "memory"]
proc = subprocess.Popen(
    [
        "pi", "--agent-dir", agent_dir, "--mode", "rpc", "--no-session",
        "--offline", "--no-extensions", "--no-mcp", "--no-skills",
        "--no-prompt-templates", "--no-themes",
        "-e", f"{agent_dir}/extensions/model-roles.ts",
    ],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    start_new_session=True,
)
assert proc.stdin and proc.stdout and proc.stderr

stderr_chunks: list[bytes] = []

def _drain_stderr() -> None:
    try:
        while True:
            chunk = proc.stderr.read(4096)
            if not chunk:
                break
            stderr_chunks.append(chunk)
    except Exception:
        pass

stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)
stderr_thread.start()

sel = selectors.DefaultSelector()
sel.register(proc.stdout.fileno(), selectors.EVENT_READ)
stdout_buf = bytearray()

def read_line_with_deadline(deadline: float, req_id: str) -> str:
    while True:
        nl = stdout_buf.find(b"\n")
        if nl != -1:
            raw_line = bytes(stdout_buf[:nl])
            del stdout_buf[: nl + 1]
            return raw_line.decode("utf-8", errors="replace")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise AssertionError(f"pi RPC timed out waiting for {req_id}")
        events = sel.select(timeout=remaining)
        if not events:
            raise AssertionError(f"pi RPC timed out waiting for {req_id}")
        chunk = os.read(proc.stdout.fileno(), 4096)
        if not chunk:
            if stdout_buf:
                raw_line = bytes(stdout_buf)
                stdout_buf.clear()
                return raw_line.decode("utf-8", errors="replace")
            raise AssertionError(f"pi RPC EOF while waiting for {req_id}")
        stdout_buf.extend(chunk)

def rpc_call(req_id: str, payload: dict, timeout_s: float = 15.0) -> dict:
    msg = (json.dumps({"id": req_id, **payload}) + "\n").encode("utf-8")
    proc.stdin.write(msg)
    proc.stdin.flush()
    deadline = time.monotonic() + timeout_s
    while True:
        s = read_line_with_deadline(deadline, req_id).strip()
        if not s:
            continue
        try:
            obj = json.loads(s)
        except json.JSONDecodeError as exc:
            raise AssertionError(f"non-JSON stdout line during role/* RPC smoke (waiting for {req_id}): {s!r} ({exc})")
        if not isinstance(obj, dict):
            raise AssertionError(f"non-object JSON stdout line during role/* RPC smoke: {s!r}")
        if obj.get("type") == "extension_error":
            raise AssertionError(f"extension_error during role smoke: {obj}")
        if obj.get("type") == "response" and obj.get("id") == req_id:
            return obj

try:
    avail = rpc_call("avail", {"type": "get_available_models"})
    assert avail.get("success") is True, f"get_available_models failed: {avail}"
    role_ids = {
        m.get("id")
        for m in (avail.get("data", {}).get("models") or [])
        if m.get("provider") == "role"
    }
    missing = [r for r in roles if r not in role_ids]
    assert not missing, f"missing role/* virtual models: {missing} (got {sorted(role_ids)})"

    for r in roles:
        res = rpc_call(f"set_{r}", {"type": "set_model", "provider": "role", "modelId": r})
        assert res.get("success") is True, f"set_model role/{r} failed: {res}"

    proc.stdin.close()
    try:
        rc = proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        raise AssertionError("role/* RPC smoke: pi did not exit after stdin close")
    stderr_thread.join(timeout=2)
    stderr_out = b"".join(stderr_chunks).decode("utf-8", errors="replace").strip()
    assert rc == 0, f"role/* RPC smoke exited {rc}: {stderr_out}"
    assert not stderr_out, f"unexpected stderr during role/* smoke: {stderr_out}"
    print(f"[OK] Pi 1.7.0 virtual-model smoke: all {len(roles)} role/* models resolved with 0 errors")
finally:
    try:
        sel.close()
    except Exception:
        pass
    if proc.poll() is None:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                proc.kill()
            proc.wait()
    stderr_thread.join(timeout=1)
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        if stream and not stream.closed:
            try:
                stream.close()
            except Exception:
                pass
PY

# 3. Isolated MCP config check (pi mcp list --json)
if [[ -f "$PI_DIR/mcp.json" ]]; then
    TRAIL_AVAILABLE=0
    command -v trail &>/dev/null && TRAIL_AVAILABLE=1
    ZG_AVAILABLE=0
    command -v zg &>/dev/null && ZG_AVAILABLE=1
    python3 - "$PI_DIR/mcp.json" "$AGENT_DIR/mcp.json" "$TRAIL_AVAILABLE" "$ZG_AVAILABLE" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as fh:
    data = json.load(fh)
if sys.argv[3] != "1":
    for srv in (data.get("mcpServers") or {}).values():
        if isinstance(srv, dict):
            srv["enabled"] = False
if sys.argv[4] != "1":
    zvec = (data.get("mcpServers") or {}).get("zvec-grep")
    if isinstance(zvec, dict):
        zvec["enabled"] = False
with open(sys.argv[2], "w", encoding="utf-8") as fh:
    json.dump(data, fh, indent=2)
PY
    mcp_out="$TMP/mcp.json.out"
    mcp_err="$TMP/mcp.err"
    HOME="$REAL_HOME" run_timeout 20 pi --agent-dir "$AGENT_DIR" mcp list --json >"$mcp_out" 2>"$mcp_err" || {
        echo "[FAIL] pi mcp list --json exited non-zero"
        cat "$mcp_err"
        cat "$mcp_out"
        exit 1
    }
    python3 - "$mcp_out" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as fh:
    data = json.load(fh)
errors = data.get("errors") or []
assert not errors, f"pi mcp list --json returned errors: {errors}"
names = {s.get("name") for s in (data.get("servers") or [])}
assert "trail" in names, f"missing trail MCP server in list: {sorted(names)}"
assert "zvec-grep" in names, f"missing zvec-grep MCP server in list: {sorted(names)}"
print(f"[OK] Pi 1.7.0 MCP config smoke: {len(names)} servers parsed, 0 errors")
PY
fi

# 4. Optional live LLM smoke check (enabled with PI_RUNTIME_SMOKE_LIVE=1)
if [[ "${PI_RUNTIME_SMOKE_LIVE:-0}" == "1" ]]; then
    [[ -f "$REAL_HOME/.pi/agent/auth.json" ]] && ln -sf "$REAL_HOME/.pi/agent/auth.json" "$AGENT_DIR/auth.json"
    live_out="$(HOME="$REAL_HOME" run_timeout 30 pi --agent-dir "$AGENT_DIR" -p --no-session --offline --verbose --no-tools --no-mcp --no-skills --no-prompt-templates --no-themes "reply ok" 2>&1)" || {
        echo "[FAIL] live pi -p smoke check failed:"
        echo "$live_out"
        exit 1
    }
    if echo "$live_out" | grep -qiE "Extension error|invalid_request_error|Invalid effort level"; then
        echo "[FAIL] live pi -p smoke check emitted error:"
        echo "$live_out"
        exit 1
    fi
    echo "[OK] Pi 1.7.0 live smoke: pi -p succeeded with zero extension/400 errors ($live_out)"
fi

# 5. Optional TypeScript declaration check against installed @earendil-works/pi-coding-agent
# `pi` resolves to <pkg>/dist/bundle/cli.js (global npm/bun) or <prefix>/bin/pi; walk up to the package root.
PI_PKG_ROOT="$(dirname "$(readlink -f "$(command -v pi)")")"
while [[ "$PI_PKG_ROOT" != "/" && "$(basename "$PI_PKG_ROOT")" != "pi-coding-agent" ]]; do
    PI_PKG_ROOT="$(dirname "$PI_PKG_ROOT")"
done
if [[ "$PI_PKG_ROOT" == "/" ]]; then
    PI_PKG_ROOT="$(dirname "$(readlink -f "$(command -v pi)")")/../lib/node_modules/@earendil-works/pi-coding-agent"
fi
if [[ ! -d "$PI_PKG_ROOT" ]]; then
    PI_PKG_ROOT="$REAL_HOME/.bun/install/global/node_modules/@earendil-works/pi-coding-agent"
fi
PI_NM_ROOT="$(cd -P "$PI_PKG_ROOT/../.." 2>/dev/null && pwd || true)"
if command -v tsc &>/dev/null && [[ -n "$PI_NM_ROOT" && -f "$PI_NM_ROOT/@earendil-works/pi-coding-agent/dist/index.d.ts" && -f "$PI_NM_ROOT/typebox/build/index.d.mts" ]]; then
    python3 - "$TMP/tsconfig.smoke.json" "$PI_NM_ROOT" "$PI_DIR" "$HOOKS_PI_DIR" <<'PY'
import json
import sys

out_path, nm, pi_dir, hooks_dir = sys.argv[1:5]
includes = [
    f"{pi_dir}/extensions/*.ts",
    f"{pi_dir}/extensions/lib/*.ts",
    f"{hooks_dir}/*.ts",
    f"{hooks_dir}/lib/*.ts",
]
cfg = {
    "compilerOptions": {
        "target": "ES2022",
        "module": "ESNext",
        "moduleResolution": "bundler",
        "lib": ["ES2024"],
        "strict": False,
        # Discriminated `ok: true | false` unions only narrow with strictNullChecks.
        "strictNullChecks": True,
        "noImplicitAny": False,
        "skipLibCheck": True,
        "noEmit": True,
        "allowImportingTsExtensions": True,
        "typeRoots": [f"{nm}/@types"],
        "types": ["node"],
        "paths": {
            "@earendil-works/pi-coding-agent": [f"{nm}/@earendil-works/pi-coding-agent/dist/index.d.ts"],
            "@earendil-works/pi-ai": [f"{nm}/@earendil-works/pi-coding-agent/dist/core/extensions/pi-ai-extension-view.d.ts"],
            "@earendil-works/pi-ai/compat": [f"{nm}/@earendil-works/pi-ai/dist/compat.d.ts"],
            "@earendil-works/pi-tui": [f"{nm}/@earendil-works/pi-tui/dist/index.d.ts"],
            "@earendil-works/pi-agent-core": [f"{nm}/@earendil-works/pi-agent-core/dist/index.d.ts"],
            "typebox": [f"{nm}/typebox/build/index.d.mts"],
        },
    },
    "include": includes,
    "exclude": [f"{pi_dir}/extensions/lib/*.test.ts", f"{pi_dir}/extensions/lib/test-preload.ts", f"{hooks_dir}/lib/*.test.ts"],
}
with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(cfg, fh, indent=2)
PY
    run_timeout 45 tsc --noEmit -p "$TMP/tsconfig.smoke.json"
    echo "[OK] Pi 1.7.0 TypeScript declaration check passed"
fi
