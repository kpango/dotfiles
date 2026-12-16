/**
 * End-to-end resilience & lifecycle invariants across Pi extensions and hooks.
 *
 * Verifies:
 * 1. Timer `.unref()` coverage (static invariant): every production `setTimeout` /
 *    `setInterval` under `agent/harnesses/pi/extensions` and `agent/hooks/pi`
 *    (excluding `*.test.ts` and Promise sleep idioms), including class/object
 *    property timer assignments, calls `.unref` within 15 lines.
 * 2. Shutdown lifecycle invariant: all timer/background-resource hubs
 *    (`dap-client.ts`, `lsp-client.ts`, `session-hub.ts`, `swarm-hub.ts`,
 *    `evolution-hub.ts`, `guard-hub.ts`, `quality-hub.ts`) register
 *    `pi.on("session_shutdown", ...)`.
 * 3. Cross-hub mock ExtensionAPI registration, cold & warmed double-shutdown smoke,
 *    full multi-transition session lifecycle (`session_start` x2 -> `session_before_switch`
 *    -> `session_before_fork` -> `session_tree` -> `session_shutdown` x2), instrumented
 *    timer (`setTimeout`/`setInterval` ref'd tracking) + `AbortController` leak check, and
 *    `process.getActiveResourcesInfo()` zero-delta check across all 8 hubs (including
 *    `lsp-client.ts` and `dap-client.ts`).
 * 3c. Wave 7 chaos & E2E resilience invariants inside isolated `mkdtempSync` sandboxes:
 *     `session-journal-core` symlink `.lock` fail-closed + torn-tail `0x0a` heal,
 *     `fs-atomic` upfront `EISDIR`, `canonical-json` depth-40 diamond DAG `maxNodes` guard,
 *     `daemon-session-core` confined `logPath`, `session-retention` FIFO `.lock.os` non-hang,
 *     `agent-discovery-core` NUL/BiDi/Tag/credential-symlink/invalid-name hygiene,
 *     `lsp-core` remote `file://` host rejection, `dap-core` anchored `parseDlvListenEndpoint`,
 *     `tooling-hub-exec` zero active PGIDs after shutdown, `security-gate-runtime` clean vs
 *     tainted MCP output blocking `CONTEXT.md`/`.pi/grill-session.json` offline, and
 *     `guard-hub-runtime` `PLAN_MODE_DELEGATED_TOOLS` blocking in plan mode.
 * 4. Hook ordering & file hygiene: `pi.on("tool_call", ...)` is the final
 *    `pi.on(...)` registration in `security-gate.ts`, `rtk-optimizer.ts`, and
 *    `vald-guard.ts` (`guard-hub.ts` registers `tool_call` before `before_agent_start`
 *    and `session_shutdown` after `session_start`), and all `*.ts` files under
 *    `agent/harnesses/pi/extensions` and `agent/hooks/pi` have zero trailing
 *    whitespace and zero extra trailing blank lines at EOF.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`PASS: ${name}${detail ? ` (${detail})` : ""}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
    fail++;
  }
}

function collectTsFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        out.push(full);
      }
    }
  };
  walk(rootDir);
  return out.sort();
}

function stripCommentsPreservingLines(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/^[ \t]*\/\/.*$/gm, "");
}

function isPromiseSleepIdiom(line: string): boolean {
  return /\bnew\s+Promise(?:<[^>]+>)?\s*\(\s*\(?\s*[a-zA-Z_$][\w$]*(?:\s*,\s*[a-zA-Z_$][\w$]*)?\s*\)?\s*=>\s*setTimeout\s*\(/.test(
    line,
  );
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractAssignedTimerTarget(lines: string[], timerLineIdx: number): string | null {
  const snippet = lines.slice(Math.max(0, timerLineIdx - 2), timerLineIdx + 1).join("\n");
  const idx = snippet.search(/\b(?:setTimeout|setInterval)\s*\(/);
  const head = idx >= 0 ? snippet.slice(0, idx) : snippet;
  const lastStmt = head.split(";").pop() ?? "";
  const m =
    /(?:^|[\s{])(?:const|let|var)?\s*((?:[a-zA-Z_$][\w$]*\.)*[a-zA-Z_$][\w$]*)\s*=\s*(?:[^;=]*\?\s*)?$/.exec(
      lastStmt,
    );
  return m ? m[1] : null;
}

function findUnrefViolations(src: string): number[] {
  const clean = stripCommentsPreservingLines(src);
  const lines = clean.split("\n");
  const badLines: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/\b(?:setTimeout|setInterval)\s*\(/.test(line)) continue;
    if (isPromiseSleepIdiom(line)) continue;

    const windowText = lines.slice(i, Math.min(lines.length, i + 16)).join("\n");
    const timerTarget = extractAssignedTimerTarget(lines, i);
    const hasChainedUnref = /\b(?:setTimeout|setInterval)\s*\([\s\S]*?\)\s*(?:\?\.)?\.unref\s*\(/.test(windowText);
    const hasTargetUnref = timerTarget
      ? new RegExp(`${escapeRegExp(timerTarget)}(?:\\s*\\?\\.|\\s*\\.)[^;]*\\bunref\\b`).test(windowText) ||
        new RegExp(`\\b${escapeRegExp(timerTarget)}\\b[^;]*\\.unref\\b`).test(windowText)
      : /\.unref\b/.test(windowText);

    if (!hasChainedUnref && !hasTargetUnref) {
      badLines.push(i + 1);
    }
  }
  return badLines;
}

function extractPiOnEvents(src: string): string[] {
  const clean = stripCommentsPreservingLines(src);
  const events: string[] = [];
  const re = /\bpi\.on(?:\?\.)?\s*\(\s*["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    events.push(m[1]);
  }
  return events;
}

function createCrossHubMockPi() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const tools: Array<{ name: string; execute?: (...args: any[]) => Promise<any> }> = [];
  const commands = new Map<string, unknown>();
  const shortcuts = new Map<unknown, unknown>();
  const virtualModels: Array<{ provider: string; id: string }> = [];
  const labels: Array<{ name: unknown; value: unknown }> = [];
  const flags = new Map<string, unknown>();

  const pi: any = {
    on(event: string, fn: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerTool(tool: any) {
      tools.push(tool);
    },
    registerCommand(name: string, opts: unknown) {
      commands.set(name, opts);
    },
    registerShortcut(key: unknown, opts: unknown) {
      shortcuts.set(key, opts);
    },
    registerVirtualModel(def: any) {
      virtualModels.push(def);
    },
    setLabel(name: unknown, value: unknown) {
      labels.push({ name, value });
    },
    registerFlag(name: string, opts: { default?: unknown }) {
      if (!flags.has(name)) flags.set(name, opts?.default ?? false);
    },
    getFlag(name: string) {
      return flags.get(name) ?? false;
    },
    getActiveTools() {
      return ["read", "edit", "write", "bash"];
    },
    getAllTools() {
      return [];
    },
    appendEntry() {},
    sendMessage() {},
    sendUserMessage() {},
    setThinkingLevel() {},
    getThinkingLevel() {
      return "medium";
    },
  };

  return { pi, handlers, tools, commands, shortcuts, virtualModels, labels };
}

function createMockCtx(cwd: string) {
  return {
    cwd,
    hasUI: false,
    model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 180_000 },
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
      theme: { fg: (_c: string, t: string) => t, strikethrough: (t: string) => t },
    },
    sessionManager: {
      getEntries: () => [],
      getBranch: () => [],
      getSessionDir: () => undefined,
      getSessionId: () => "e2e-resilience-smoke",
      getLeafEntry: () => undefined,
    },
  };
}

function countResourcesByType(resources: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of resources) {
    counts[r] = (counts[r] ?? 0) + 1;
  }
  return counts;
}

const extDir = path.resolve(import.meta.dir, "..");
const agentDir = path.resolve(extDir, "../../..");
const hooksPiDir = path.join(agentDir, "hooks", "pi");

async function main() {
  // Self-check class/property timer leak scanner
  const badProp = findUnrefViolations("class Poller { start() { this.timer = setInterval(() => {}, 1000); } }");
  const goodProp = findUnrefViolations(
    "class Poller { start() { this.timer = setInterval(() => {}, 1000); this.timer.unref?.(); } }",
  );
  const badVar = findUnrefViolations("const t = setTimeout(() => {}, 1000);");
  check(
    "timer leak scanner detects missing .unref() on variable and class/property timers",
    badProp.length === 1 && goodProp.length === 0 && badVar.length === 1,
    `badProp=${badProp.length}, goodProp=${goodProp.length}, badVar=${badVar.length}`,
  );

  const allTsFiles = [...collectTsFiles(extDir), ...collectTsFiles(hooksPiDir)];
  const prodTsFiles = allTsFiles.filter((f) => !f.endsWith(".test.ts"));

  check(
    "discovered production and test TypeScript files under pi extensions and hooks",
    prodTsFiles.length >= 30 && allTsFiles.length >= prodTsFiles.length,
    `prod=${prodTsFiles.length}, total=${allTsFiles.length}`,
  );

  // 1. Timer .unref() coverage (static invariant)
  const filesWithTimers: string[] = [];
  for (const file of prodTsFiles) {
    const src = fs.readFileSync(file, "utf-8");
    const clean = stripCommentsPreservingLines(src);
    if (!/\b(?:setTimeout|setInterval)\s*\(/.test(clean)) continue;
    const lines = clean.split("\n");
    const hasNonSleepTimer = lines.some(
      (line) => /\b(?:setTimeout|setInterval)\s*\(/.test(line) && !isPromiseSleepIdiom(line),
    );
    if (!hasNonSleepTimer) continue;
    const rel = path.relative(agentDir, file);
    filesWithTimers.push(rel);
    const badLines = findUnrefViolations(src);
    check(
      `timer .unref() coverage in ${rel}`,
      badLines.length === 0,
      badLines.length > 0 ? `missing .unref near line(s): ${badLines.join(", ")}` : "ok",
    );
  }
  check("timer .unref() scan inspected timer-bearing production files", filesWithTimers.length >= 10, `files=${filesWithTimers.length}`);

  // 2. Shutdown lifecycle invariant
  const SHUTDOWN_HUBS = [
    "dap-client.ts",
    "lsp-client.ts",
    "session-hub.ts",
    "swarm-hub.ts",
    "evolution-hub.ts",
    "guard-hub.ts",
    "quality-hub.ts",
  ] as const;

  for (const hub of SHUTDOWN_HUBS) {
    const src = fs.readFileSync(path.join(extDir, hub), "utf-8");
    const events = extractPiOnEvents(src);
    check(
      `${hub} registers pi.on("session_shutdown", ...)`,
      events.includes("session_shutdown"),
      `events=[${events.join(", ")}]`,
    );
  }

  // 3. Cross-hub mock ExtensionAPI registration, cold & warmed double-shutdown, & lifecycle isolation
  const CROSS_HUB_MODULES = [
    "guard-hub.ts",
    "evolution-hub.ts",
    "session-hub.ts",
    "swarm-hub.ts",
    "context-hub.ts",
    "model-roles.ts",
    "lsp-client.ts",
    "dap-client.ts",
  ] as const;

  const mock = createCrossHubMockPi();
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-e2e-resilience-"));
  const origSubagent = process.env.PI_SUBAGENT;
  const origTelemetry = process.env.PI_TELEMETRY;
  process.env.PI_TELEMETRY = "0";
  const getActiveResourcesInfo = (process as { getActiveResourcesInfo?: () => string[] }).getActiveResourcesInfo;
  const resourcesBefore = typeof getActiveResourcesInfo === "function" ? getActiveResourcesInfo.call(process) : null;

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origAbortController = globalThis.AbortController;
  const origFetch = globalThis.fetch;

  type TrackedTimer = { kind: "timeout" | "interval"; refd: boolean };
  const activeTimers = new Map<unknown, TrackedTimer>();
  const trackedControllers = new Set<AbortController>();
  let createdTimerCount = 0;

  const deleteTrackedTimer = (id: unknown): void => {
    if (id === undefined || id === null) return;
    if (activeTimers.delete(id)) return;
    const num = Number(id);
    if (Number.isFinite(num)) {
      for (const key of activeTimers.keys()) {
        if (Number(key) === num) {
          activeTimers.delete(key);
          return;
        }
      }
    }
  };

  const countActiveTimers = () => {
    let refd = 0;
    let unrefd = 0;
    for (const entry of activeTimers.values()) {
      if (entry.refd) refd++;
      else unrefd++;
    }
    return { total: activeTimers.size, refd, unrefd };
  };

  const installTimerHooks = () => {
    const wrapHandle = (handle: any, entry: TrackedTimer) => {
      if (handle && typeof handle === "object") {
        const origUnref = typeof handle.unref === "function" ? handle.unref.bind(handle) : undefined;
        const origRef = typeof handle.ref === "function" ? handle.ref.bind(handle) : undefined;
        if (origUnref) {
          handle.unref = () => {
            entry.refd = false;
            return origUnref();
          };
        }
        if (origRef) {
          handle.ref = () => {
            entry.refd = true;
            return origRef();
          };
        }
      }
    };

    globalThis.setTimeout = ((fn: (...args: any[]) => any, delay?: number, ...args: any[]) => {
      createdTimerCount++;
      const entry: TrackedTimer = { kind: "timeout", refd: true };
      let handle: any;
      const wrapped =
        typeof fn === "function"
          ? (...cbArgs: any[]) => {
              activeTimers.delete(handle);
              return fn(...cbArgs);
            }
          : fn;
      handle = origSetTimeout(wrapped, delay, ...args);
      activeTimers.set(handle, entry);
      wrapHandle(handle, entry);
      return handle;
    }) as typeof setTimeout;

    globalThis.clearTimeout = ((id?: any) => {
      deleteTrackedTimer(id);
      return origClearTimeout(id);
    }) as typeof clearTimeout;

    globalThis.setInterval = ((fn: (...args: any[]) => any, delay?: number, ...args: any[]) => {
      createdTimerCount++;
      const entry: TrackedTimer = { kind: "interval", refd: true };
      const handle: any = origSetInterval(fn, delay, ...args);
      activeTimers.set(handle, entry);
      wrapHandle(handle, entry);
      return handle;
    }) as typeof setInterval;

    globalThis.clearInterval = ((id?: any) => {
      deleteTrackedTimer(id);
      return origClearInterval(id);
    }) as typeof clearInterval;

    globalThis.AbortController = class TrackedAbortController extends origAbortController {
      constructor() {
        super();
        trackedControllers.add(this);
      }
    } as typeof AbortController;

    globalThis.fetch = (async () => ({
      ok: false,
      body: null,
      json: async () => ({}),
    })) as unknown as typeof fetch;
  };

  const invokeLifecycleEvent = async (eventName: string, eventPayload: unknown, ctx: unknown) => {
    const fns = mock.handlers.get(eventName) ?? [];
    const errors: string[] = [];
    for (const fn of fns) {
      try {
        await fn(eventPayload, ctx);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    return { invoked: fns.length, errors };
  };

  const req = createRequire(import.meta.url);
  const lspRuntimePath = req.resolve(path.join(extDir, "lib", "lsp-client-runtime.ts"));
  const dapRuntimePath = req.resolve(path.join(extDir, "lib", "dap-client-runtime.ts"));

  try {
    installTimerHooks();

    for (const modFile of CROSS_HUB_MODULES) {
      let regErr: unknown = null;
      try {
        const mod = await import(path.join(extDir, modFile));
        mod.default(mock.pi);
      } catch (err) {
        regErr = err;
      }
      check(
        `cross-hub register ${modFile} throws 0 errors`,
        regErr === null,
        regErr ? String(regErr) : undefined,
      );
    }

    const lspTool = mock.tools.find((t) => t.name === "lsp");
    const debugTool = mock.tools.find((t) => t.name === "debug");
    check(
      "cross-hub mock ExtensionAPI captured tools (incl. lsp & debug), commands, shortcuts, and virtual models",
      mock.tools.length > 0 &&
        Boolean(lspTool?.execute) &&
        Boolean(debugTool?.execute) &&
        mock.commands.size > 0 &&
        mock.shortcuts.size > 0 &&
        mock.virtualModels.length > 0,
      `tools=${mock.tools.length}, cmds=${mock.commands.size}, shortcuts=${mock.shortcuts.size}, vmodels=${mock.virtualModels.length}`,
    );

    check(
      "lsp-client.ts and dap-client.ts keep runtime modules unloaded after registration",
      !req.cache[lspRuntimePath] && !req.cache[dapRuntimePath],
      `lsp=${Boolean(req.cache[lspRuntimePath])}, dap=${Boolean(req.cache[dapRuntimePath])}`,
    );

    const ctx = createMockCtx(tmpCwd);
    const shutdownHandlers = mock.handlers.get("session_shutdown") ?? [];
    check(
      "cross-hub registration captured session_shutdown handlers across all shutdown hubs",
      shutdownHandlers.length >= 5,
      `count=${shutdownHandlers.length}`,
    );

    // Cold double session_shutdown: zero throws, zero runtime loads for lsp/dap, zero leaked timers
    for (const round of [1, 2]) {
      const res = await invokeLifecycleEvent("session_shutdown", {}, ctx);
      check(
        `cross-hub cold session_shutdown round ${round} completes with 0 throws`,
        res.errors.length === 0,
        res.errors.length > 0 ? res.errors.join("; ") : `invoked=${res.invoked}`,
      );
    }
    const coldTimers = countActiveTimers();
    check(
      "cold double session_shutdown preserves zero runtime load for lsp-client-runtime and dap-client-runtime and 0 refd timers",
      !req.cache[lspRuntimePath] && !req.cache[dapRuntimePath] && coldTimers.refd === 0 && coldTimers.total === 0,
      `lsp=${Boolean(req.cache[lspRuntimePath])}, dap=${Boolean(req.cache[dapRuntimePath])}, refd=${coldTimers.refd}, total=${coldTimers.total}`,
    );

    // Full multi-transition session lifecycle: session_start (x2) -> before_agent_start -> tools ->
    // session_before_switch -> session_before_fork -> session_tree -> session_shutdown (x2)
    for (const round of [1, 2]) {
      const res = await invokeLifecycleEvent("session_start", {}, ctx);
      check(
        `cross-hub session_start round ${round} completes with 0 throws`,
        res.invoked >= 7 && res.errors.length === 0,
        res.errors.length > 0 ? res.errors.join("; ") : `invoked=${res.invoked}`,
      );
    }

    const beforeAgentStartHandlers = mock.handlers.get("before_agent_start") ?? [];
    check(
      "cross-hub registration captured before_agent_start handlers",
      beforeAgentStartHandlers.length >= 3,
      `count=${beforeAgentStartHandlers.length}`,
    );

    for (const payloadName of ["baseline", "empty"] as const) {
      const errors: string[] = [];
      const mutators: number[] = [];
      for (let i = 0; i < beforeAgentStartHandlers.length; i++) {
        const event =
          payloadName === "baseline"
            ? { prompt: "", systemPrompt: "BASELINE_SYSTEM_PROMPT" }
            : {};
        try {
          const out = await beforeAgentStartHandlers[i](event, ctx);
          if (payloadName === "baseline" && event.systemPrompt !== "BASELINE_SYSTEM_PROMPT") {
            mutators.push(i);
          }
          if (out !== undefined && out !== null && typeof out === "object" && "systemPrompt" in out && (out as any).systemPrompt !== undefined) {
            mutators.push(i);
          }
        } catch (err) {
          errors.push(`#${i}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      check(
        `before_agent_start (${payloadName}) throws 0 errors and never returns systemPrompt`,
        errors.length === 0 && mutators.length === 0,
        errors.length > 0
          ? errors.join("; ")
          : mutators.length > 0
            ? `mutators=[${mutators.join(", ")}]`
            : `checked=${beforeAgentStartHandlers.length}`,
      );
    }

    const toolAc = new AbortController();
    const skillGetTool = mock.tools.find((t) => t.name === "skill_state_get");
    let toolErr: unknown = null;
    if (skillGetTool?.execute) {
      try {
        await skillGetTool.execute("e2e-call-1", { domain: "e2e-resilience-smoke" }, toolAc.signal, undefined, ctx);
      } catch (err) {
        toolErr = err;
      }
    }
    check(
      "cross-hub registered tool exercise (skill_state_get) completes with 0 errors",
      Boolean(skillGetTool?.execute) && toolErr === null,
      toolErr ? String(toolErr) : "ok",
    );

    let lspErr: unknown = null;
    let lspOut: any;
    if (lspTool?.execute) {
      try {
        lspOut = await lspTool.execute("e2e-lsp-status", { action: "status" }, toolAc.signal, undefined, ctx);
      } catch (err) {
        lspErr = err;
      }
    }
    check(
      "cross-hub lsp status warm-up completes with 0 errors and loads lsp-client-runtime",
      Boolean(lspTool?.execute) && lspErr === null && !lspOut?.isError && Boolean(req.cache[lspRuntimePath]),
      lspErr ? String(lspErr) : `loaded=${Boolean(req.cache[lspRuntimePath])}`,
    );

    let dapErr: unknown = null;
    let dapOut: any;
    if (debugTool?.execute) {
      try {
        dapOut = await debugTool.execute("e2e-dap-sessions", { action: "sessions" }, toolAc.signal, undefined, ctx);
      } catch (err) {
        dapErr = err;
      }
    }
    check(
      "cross-hub debug sessions warm-up completes with 0 errors and loads dap-client-runtime",
      Boolean(debugTool?.execute) && dapErr === null && Boolean(dapOut?.content?.length) && Boolean(req.cache[dapRuntimePath]),
      dapErr ? String(dapErr) : `loaded=${Boolean(req.cache[dapRuntimePath])}`,
    );

    const abortedBefore = [...trackedControllers].filter((c) => c.signal.aborted).length;
    toolAc.abort();
    check(
      "AbortController tracking captured hub controllers cleanly without hanging or leaking timers",
      trackedControllers.size >= 4 && trackedControllers.has(toolAc) && toolAc.signal.aborted && abortedBefore <= trackedControllers.size,
      `tracked=${trackedControllers.size}, abortedBefore=${abortedBefore}`,
    );

    const switchRes = await invokeLifecycleEvent("session_before_switch", {}, ctx);
    check(
      "cross-hub session_before_switch completes with 0 throws",
      switchRes.invoked >= 4 && switchRes.errors.length === 0,
      switchRes.errors.length > 0 ? switchRes.errors.join("; ") : `invoked=${switchRes.invoked}`,
    );

    const forkRes = await invokeLifecycleEvent("session_before_fork", { entryId: "e2e-fork-entry" }, ctx);
    check(
      "cross-hub session_before_fork completes with 0 throws",
      forkRes.invoked >= 3 && forkRes.errors.length === 0,
      forkRes.errors.length > 0 ? forkRes.errors.join("; ") : `invoked=${forkRes.invoked}`,
    );

    const treeRes = await invokeLifecycleEvent("session_tree", {}, ctx);
    check(
      "cross-hub session_tree completes with 0 throws",
      treeRes.invoked >= 1 && treeRes.errors.length === 0,
      treeRes.errors.length > 0 ? treeRes.errors.join("; ") : `invoked=${treeRes.invoked}`,
    );

    for (const round of [1, 2]) {
      const res = await invokeLifecycleEvent("session_shutdown", {}, ctx);
      check(
        `cross-hub warmed session_shutdown round ${round} completes with 0 throws`,
        res.errors.length === 0,
        res.errors.length > 0 ? res.errors.join("; ") : `invoked=${res.invoked}`,
      );
    }

    await new Promise((resolve) => origSetTimeout(resolve, 20));
    const warmTimers = countActiveTimers();
    check(
      "instrumented timer tracker confirms zero leaked refd or active timers after warmed double session_shutdown",
      warmTimers.refd === 0 && warmTimers.total === 0 && createdTimerCount > 0,
      `created=${createdTimerCount}, refd=${warmTimers.refd}, total=${warmTimers.total}`,
    );

    if (resourcesBefore !== null && typeof getActiveResourcesInfo === "function") {
      const resourcesAfter = getActiveResourcesInfo.call(process);
      const beforeCounts = countResourcesByType(resourcesBefore);
      const afterCounts = countResourcesByType(resourcesAfter);
      const leakedTypes = Object.entries(afterCounts)
        .filter(([kind, count]) => count > (beforeCounts[kind] ?? 0))
        .map(([kind, count]) => `${kind}:${count - (beforeCounts[kind] ?? 0)}`);
      check(
        "cross-hub lifecycle leaves zero leaked active resources after double session_shutdown",
        leakedTypes.length === 0,
        `before=${resourcesBefore.length}, after=${resourcesAfter.length}, delta=[${leakedTypes.join(",")}]`,
      );
    } else {
      check("cross-hub active resource audit skipped cleanly when API absent", true, "unsupported");
    }
  } finally {
    for (const timer of activeTimers.keys()) {
      try {
        origClearTimeout(timer as any);
        origClearInterval(timer as any);
      } catch {}
    }
    activeTimers.clear();
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    globalThis.AbortController = origAbortController;
    globalThis.fetch = origFetch;
    if (origSubagent === undefined) delete process.env.PI_SUBAGENT;
    else process.env.PI_SUBAGENT = origSubagent;
    if (origTelemetry === undefined) delete process.env.PI_TELEMETRY;
    else process.env.PI_TELEMETRY = origTelemetry;
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }

  // 3b. Wave 6 quality-hub E2E resilience: cold isolation, compaction/rehydration,
  // symlink & FIFO rejection, timer + /proc/self/fd hygiene, and zero repo dirt.
  {
    const repoRoot = path.resolve(agentDir, "..");
    const repoPiSessionPath = path.join(repoRoot, ".pi", "grill-session.json");
    const repoPiEventsPath = path.join(repoRoot, ".pi", "grill-events.jsonl");
    const repoContextPath = path.join(repoRoot, "CONTEXT.md");
    const repoPiSessionBefore = fs.existsSync(repoPiSessionPath);
    const repoPiEventsBefore = fs.existsSync(repoPiEventsPath);
    const repoContextBefore = fs.existsSync(repoContextPath) ? fs.readFileSync(repoContextPath) : null;

    const wave6TmpCwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-wave6-cwd-")));
    const wave6TmpOutside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-wave6-outside-")));
    const qualityRuntimePath = req.resolve(path.join(extDir, "lib", "quality-hub-runtime.ts"));
    const qMock = createCrossHubMockPi();
    const qCtx = createMockCtx(wave6TmpCwd);
    const qAc = new AbortController();

    const invokeQualityEvent = async (eventName: string, payload: unknown) => {
      const fns = qMock.handlers.get(eventName) ?? [];
      const errors: string[] = [];
      for (const fn of fns) {
        try {
          await fn(payload, qCtx);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
      return { invoked: fns.length, errors };
    };

    try {
      activeTimers.clear();
      installTimerHooks();

      let qRegErr: unknown = null;
      try {
        const qMod = await import(path.join(extDir, "quality-hub.ts"));
        qMod.default(qMock.pi);
      } catch (err) {
        qRegErr = err;
      }
      const grillTool = qMock.tools.find((t) => t.name === "grill_interview");
      const ponytailTool = qMock.tools.find((t) => t.name === "ponytail_audit");
      const advTool = qMock.tools.find((t) => t.name === "run_adversarial_review");
      const consensusTool = qMock.tools.find((t) => t.name === "run_consensus_verification");

      check(
        "wave6 quality-hub.ts registers 4 tools with 0 errors and keeps quality-hub-runtime.ts unloaded",
        qRegErr === null &&
          Boolean(grillTool?.execute) &&
          Boolean(ponytailTool?.execute) &&
          Boolean(advTool?.execute) &&
          Boolean(consensusTool?.execute) &&
          !req.cache[qualityRuntimePath],
        qRegErr ? String(qRegErr) : `tools=${qMock.tools.length}, runtimeLoaded=${Boolean(req.cache[qualityRuntimePath])}`,
      );

      let coldShutdownErrors: string[] = [];
      let coldShutdownInvoked = 0;
      for (const _round of [1, 2]) {
        const res = await invokeQualityEvent("session_shutdown", {});
        coldShutdownInvoked = res.invoked;
        coldShutdownErrors = coldShutdownErrors.concat(res.errors);
      }
      const qColdTimers = countActiveTimers();
      check(
        "wave6 quality-hub.ts cold double session_shutdown completes cleanly without loading quality-hub-runtime.ts",
        coldShutdownInvoked >= 1 &&
          coldShutdownErrors.length === 0 &&
          !req.cache[qualityRuntimePath] &&
          qColdTimers.refd === 0 &&
          qColdTimers.total === 0,
        `invoked=${coldShutdownInvoked}, runtimeLoaded=${Boolean(req.cache[qualityRuntimePath])}, timers=${qColdTimers.total}`,
      );

      // Full compaction/rehydration E2E: start -> answer -> session_shutdown -> status -> expand_prompt -> synthesize_context
      const startRes = await grillTool!.execute!(
        "w6-start",
        {
          action: "start",
          topic: "Wave6 Durability E2E",
          goal: "Harden SQLite schema migration and WAL durability in pkg/migrations/apply.ts",
          nonGoals: ["Do not modify `legacy/v0/`"],
        },
        qAc.signal,
        undefined,
        qCtx,
      );
      const startedSessionId = startRes?.details?.sessionId;
      const ansRes = await grillTool!.execute!(
        "w6-answer",
        {
          action: "answer",
          nodeId: "q1",
          selectedOption: "SQLite Embedded Database",
        },
        qAc.signal,
        undefined,
        qCtx,
      );
      const wipeRes = await invokeQualityEvent("session_shutdown", {});
      const statusRes = await grillTool!.execute!(
        "w6-status",
        { action: "status" },
        qAc.signal,
        undefined,
        qCtx,
      );
      const expandRes = await grillTool!.execute!(
        "w6-expand",
        { action: "expand_prompt" },
        qAc.signal,
        undefined,
        qCtx,
      );
      const synthRes = await grillTool!.execute!(
        "w6-synth",
        { action: "synthesize_context" },
        qAc.signal,
        undefined,
        qCtx,
      );
      const ctxPath = path.join(wave6TmpCwd, "CONTEXT.md");
      check(
        "wave6 grill_interview E2E compaction/rehydration (start -> answer -> shutdown -> status -> expand_prompt -> synthesize_context)",
        Boolean(req.cache[qualityRuntimePath]) &&
          Boolean(startedSessionId) &&
          ansRes?.details?.selected === "SQLite Embedded Database" &&
          wipeRes.errors.length === 0 &&
          statusRes?.details?.rehydrated === true &&
          statusRes?.details?.sessionId === startedSessionId &&
          String(expandRes?.content?.[0]?.text ?? "").includes("# Expanded Mission Spec") &&
          String(expandRes?.content?.[0]?.text ?? "").includes("SQLite Embedded Database") &&
          !synthRes?.details?.error &&
          fs.existsSync(ctxPath) &&
          fs.readFileSync(ctxPath, "utf8").includes("# CONTEXT"),
        `sessionId=${String(startedSessionId)}, rehydrated=${String(statusRes?.details?.rehydrated)}, ctxExists=${fs.existsSync(ctxPath)}`,
      );

      // Runtime symlink & FIFO rejection: grill_interview (synthesize_context)
      fs.unlinkSync(ctxPath);
      const outsideCtxTarget = path.join(wave6TmpOutside, "outside-context.md");
      fs.writeFileSync(outsideCtxTarget, "OUTSIDE_SENTINEL\n", "utf8");
      fs.symlinkSync(outsideCtxTarget, ctxPath);
      const symSynthRes = await grillTool!.execute!(
        "w6-synth-sym",
        { action: "synthesize_context" },
        qAc.signal,
        undefined,
        qCtx,
      );
      check(
        "wave6 synthesize_context refuses symlinked CONTEXT.md and leaves outside target untouched",
        symSynthRes?.details?.error === "refusing to overwrite symbolic link" &&
          fs.readFileSync(outsideCtxTarget, "utf8") === "OUTSIDE_SENTINEL\n",
        `error=${String(symSynthRes?.details?.error)}`,
      );
      fs.unlinkSync(ctxPath);

      const fifoCtxMk = spawnSync("mkfifo", [ctxPath], { encoding: "utf8" });
      if (fifoCtxMk.status === 0) {
        const t0 = Date.now();
        const fifoSynthRes = await grillTool!.execute!(
          "w6-synth-fifo",
          { action: "synthesize_context" },
          qAc.signal,
          undefined,
          qCtx,
        );
        const elapsedMs = Date.now() - t0;
        check(
          "wave6 synthesize_context refuses FIFO CONTEXT.md promptly (< 2000ms) without blocking",
          fifoSynthRes?.details?.error === "not a regular file" && elapsedMs < 2000,
          `error=${String(fifoSynthRes?.details?.error)}, elapsedMs=${elapsedMs}`,
        );
        fs.unlinkSync(ctxPath);
      } else {
        check("wave6 synthesize_context FIFO check requires mkfifo", false, `mkfifo status=${fifoCtxMk.status}`);
      }

      // Runtime symlink & FIFO rejection: ponytail_audit (audit_code)
      const outsideSrc = path.join(wave6TmpOutside, "outside-secret.ts");
      fs.writeFileSync(outsideSrc, "export const secret = 42;\n", "utf8");
      const escapeLinkPath = path.join(wave6TmpCwd, "escape-link.ts");
      fs.symlinkSync(outsideSrc, escapeLinkPath);
      const symAuditRes = await ponytailTool!.execute!(
        "w6-audit-sym",
        { action: "audit_code", path: "escape-link.ts" },
        qAc.signal,
        undefined,
        qCtx,
      );
      check(
        "wave6 ponytail_audit (audit_code) refuses escaping symlink with details.pathEscape",
        symAuditRes?.details?.pathEscape === "escape-link.ts",
        `details=${JSON.stringify(symAuditRes?.details)}`,
      );
      fs.unlinkSync(escapeLinkPath);

      const fifoSrcPath = path.join(wave6TmpCwd, "fifo-input.ts");
      const fifoSrcMk = spawnSync("mkfifo", [fifoSrcPath], { encoding: "utf8" });
      if (fifoSrcMk.status === 0) {
        const t0 = Date.now();
        const fifoAuditRes = await ponytailTool!.execute!(
          "w6-audit-fifo",
          { action: "audit_code", path: "fifo-input.ts" },
          qAc.signal,
          undefined,
          qCtx,
        );
        const elapsedMs = Date.now() - t0;
        check(
          "wave6 ponytail_audit (audit_code) refuses in-cwd FIFO promptly (< 2000ms) with details.notRegularFile",
          fifoAuditRes?.details?.notRegularFile === "fifo-input.ts" && elapsedMs < 2000,
          `details=${JSON.stringify(fifoAuditRes?.details)}, elapsedMs=${elapsedMs}`,
        );
        fs.unlinkSync(fifoSrcPath);
      } else {
        check("wave6 ponytail_audit FIFO check requires mkfifo", false, `mkfifo status=${fifoSrcMk.status}`);
      }

      // Initialize isolated git repo inside wave6TmpCwd so run_adversarial_review runs full git + spec-drift pipeline
      const sampleSrcDir = path.join(wave6TmpCwd, "src");
      fs.mkdirSync(sampleSrcDir, { recursive: true });
      fs.writeFileSync(path.join(sampleSrcDir, "clean.ts"), "export function add(a: number, b: number): number {\n  return a + b;\n}\n", "utf8");
      await grillTool!.execute!("w6-synth-reg", { action: "synthesize_context" }, qAc.signal, undefined, qCtx);
      spawnSync("git", ["init", "-q"], { cwd: wave6TmpCwd });
      spawnSync("git", ["config", "user.email", "wave6@example.com"], { cwd: wave6TmpCwd });
      spawnSync("git", ["config", "user.name", "Wave6"], { cwd: wave6TmpCwd });
      spawnSync("git", ["add", "src/clean.ts", "CONTEXT.md"], { cwd: wave6TmpCwd });
      spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: wave6TmpCwd });

      const runWave6Cycle = async (tag: string) => {
        await grillTool!.execute!(`${tag}-status`, { action: "status" }, qAc.signal, undefined, qCtx);
        await grillTool!.execute!(`${tag}-expand`, { action: "expand_prompt" }, qAc.signal, undefined, qCtx);
        const pRes = await ponytailTool!.execute!(
          `${tag}-ponytail`,
          { action: "audit_code", path: "src/clean.ts" },
          qAc.signal,
          undefined,
          qCtx,
        );
        const aRes = await advTool!.execute!(`${tag}-adv`, { stagedOnly: false }, qAc.signal, undefined, qCtx);
        const s1 = await invokeQualityEvent("session_shutdown", {});
        const s2 = await invokeQualityEvent("session_shutdown", {});
        return {
          ponytailOk: pRes?.details?.passed === true,
          advOk: !aRes?.details?.error && aRes?.details?.contextDetected === true,
          shutdownErrors: s1.errors.length + s2.errors.length,
        };
      };

      const countOpenFds = (): number | null =>
        process.platform === "linux" && fs.existsSync("/proc/self/fd") ? fs.readdirSync("/proc/self/fd").length : null;

      // Warm-up pass to stabilize module caches and runtime FD pools
      const warmupRes = await runWave6Cycle("w6-warm");
      await new Promise((resolve) => origSetTimeout(resolve, 25));
      const fdAfterWarmup = countOpenFds();

      // Measured pass
      const measuredRes = await runWave6Cycle("w6-meas");
      await new Promise((resolve) => origSetTimeout(resolve, 25));
      const fdAfter = countOpenFds();
      const wave6Timers = countActiveTimers();

      check(
        "wave6 grill + ponytail_audit + run_adversarial_review + warmed double session_shutdown leave 0 leaked timers",
        warmupRes.ponytailOk &&
          warmupRes.advOk &&
          warmupRes.shutdownErrors === 0 &&
          measuredRes.ponytailOk &&
          measuredRes.advOk &&
          measuredRes.shutdownErrors === 0 &&
          wave6Timers.refd === 0 &&
          wave6Timers.total === 0,
        `refd=${wave6Timers.refd}, total=${wave6Timers.total}, warmup=${JSON.stringify(warmupRes)}, measured=${JSON.stringify(measuredRes)}`,
      );

      if (fdAfterWarmup !== null && fdAfter !== null) {
        check(
          "wave6 Linux /proc/self/fd hygiene: fdAfter <= fdAfterWarmup across grill + adversarial + double shutdown",
          fdAfter <= fdAfterWarmup,
          `fdAfterWarmup=${fdAfterWarmup}, fdAfter=${fdAfter}`,
        );
      } else {
        check("wave6 /proc/self/fd hygiene skipped cleanly on non-Linux platform", true, `platform=${process.platform}`);
      }
    } finally {
      for (const timer of activeTimers.keys()) {
        try {
          origClearTimeout(timer as any);
          origClearInterval(timer as any);
        } catch {}
      }
      activeTimers.clear();
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      globalThis.AbortController = origAbortController;
      globalThis.fetch = origFetch;
      fs.rmSync(wave6TmpCwd, { recursive: true, force: true });
      fs.rmSync(wave6TmpOutside, { recursive: true, force: true });
    }

    const repoPiSessionAfter = fs.existsSync(repoPiSessionPath);
    const repoPiEventsAfter = fs.existsSync(repoPiEventsPath);
    const repoContextClean =
      repoContextBefore === null
        ? !fs.existsSync(repoContextPath)
        : fs.existsSync(repoContextPath) && Buffer.compare(fs.readFileSync(repoContextPath), repoContextBefore) === 0;
    check(
      "wave6 zero repo dirt: repo root did not gain .pi/grill-session.json, .pi/grill-events.jsonl, or CONTEXT.md mutation",
      !repoPiSessionAfter &&
        repoPiSessionAfter === repoPiSessionBefore &&
        !repoPiEventsAfter &&
        repoPiEventsAfter === repoPiEventsBefore &&
        repoContextClean,
      `piSession=${repoPiSessionAfter}, piEvents=${repoPiEventsAfter}, contextUnchanged=${repoContextClean}`,
    );
  }

  // 3c. Wave 7 chaos & E2E resilience invariants (isolated mkdtempSync, cleaned in finally, zero repo dirt)
  {
    const wave7Tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-wave7-chaos-")));
    const wave7Outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-wave7-outside-")));
    const [
      { SessionJournal },
      { writeFileAtomic },
      { canonicalizeJson },
      { getDaemonDetails },
      { pruneSessions },
      { loadAgentsFromDir, clearAgentDiscoveryCache },
      { uriToFilePath, canonicalizeFileUri },
      { parseDlvListenEndpoint },
      { getActiveExecPgidsCountForTest },
      securityGateRuntime,
      { PLAN_MODE_DELEGATED_TOOLS, checkPlanToolCall },
    ] = await Promise.all([
      import("./session-journal-core"),
      import("./fs-atomic"),
      import("./canonical-json"),
      import("./daemon-session-core"),
      import("./session-retention"),
      import("./agent-discovery-core"),
      import("./lsp-core"),
      import("./dap-core"),
      import("./tooling-hub-exec"),
      import("../../../../hooks/pi/lib/security-gate-runtime"),
      import("./guard-hub-runtime"),
    ]);

    try {
      // 3c.1 session-journal-core: symlink .lock fail-closed non-throw + torn-tail 0x0a heal
      {
        const symJournalPath = path.join(wave7Tmp, "sym-journal.jsonl");
        const symSentinel = path.join(wave7Outside, "lock-target.txt");
        fs.writeFileSync(symSentinel, "LOCK_SENTINEL\n", "utf8");
        fs.symlinkSync(symSentinel, `${symJournalPath}.lock`);

        const symJournal = new SessionJournal(symJournalPath);
        let symThrew = false;
        try {
          symJournal.recordStart({
            toolName: "write",
            params: { path: "a.ts" },
            cwd: wave7Tmp,
            sessionId: "w7-sym",
            idempotencyKey: "w7-key-sym",
          });
        } catch {
          symThrew = true;
        }
        const symHistory = symJournal.getHistory();
        const symLookup = symJournal.lookup("w7-key-sym");
        check(
          "wave7 session-journal-core fails closed without throwing on symlinked .lock and writes 0 entries",
          !symThrew &&
            fs.readFileSync(symSentinel, "utf8") === "LOCK_SENTINEL\n" &&
            symHistory.length === 0 &&
            symLookup === null,
          `threw=${symThrew}, history=${symHistory.length}, lookup=${String(symLookup)}`,
        );

        const tornJournalPath = path.join(wave7Tmp, "torn-journal.jsonl");
        fs.writeFileSync(tornJournalPath, '{"torn":true', "utf8");
        const tornJournal = new SessionJournal(tornJournalPath);
        const recorded = tornJournal.recordStart({
          toolName: "bash",
          params: { command: "echo ok" },
          cwd: wave7Tmp,
          sessionId: "w7-torn",
          idempotencyKey: "w7-key-torn",
        });
        const tornRaw = fs.readFileSync(tornJournalPath, "utf8");
        const tornHistory = tornJournal.getHistory();
        const tornFound = tornJournal.lookup("w7-key-torn");
        check(
          "wave7 session-journal-core heals torn-tail missing 0x0a so appended entry parses cleanly",
          tornRaw.startsWith('{"torn":true\n') &&
            tornHistory.some((e) => e.idempotencyKey === "w7-key-torn") &&
            tornFound?.idempotencyKey === recorded.idempotencyKey &&
            tornFound?.startedAt === recorded.startedAt &&
            tornFound?.toolName === "bash",
          `history=${tornHistory.length}, found=${Boolean(tornFound)}`,
        );
      }

      // 3c.2 fs-atomic: upfront EISDIR without creating .tmp siblings
      {
        const atomicSubdir = path.join(wave7Tmp, "atomic-check");
        const existingDirTarget = path.join(atomicSubdir, "dir-target");
        fs.mkdirSync(existingDirTarget, { recursive: true });
        let errCode: string | undefined;
        try {
          writeFileAtomic(existingDirTarget, "should-not-write");
        } catch (err: any) {
          errCode = err?.code;
        }
        const tmpSiblings = fs.readdirSync(atomicSubdir).filter((name) => name.includes(".tmp"));
        check(
          "wave7 fs-atomic rejects existing directory upfront with EISDIR and creates 0 .tmp siblings",
          errCode === "EISDIR" && tmpSiblings.length === 0,
          `code=${String(errCode)}, tmpSiblings=${tmpSiblings.length}`,
        );
      }

      // 3c.3 canonical-json: depth-40 diamond DAG maxNodes guard
      {
        let dag: any = { x: 1 };
        for (let i = 0; i < 40; i++) {
          dag = { a: dag, b: dag };
        }
        const t0 = Date.now();
        const capped = canonicalizeJson(dag, { maxNodes: 500 });
        const elapsedMs = Date.now() - t0;

        let strictErr: unknown = null;
        try {
          canonicalizeJson(dag, { strictRfc8785: true, maxNodes: 500 });
        } catch (err) {
          strictErr = err;
        }
        check(
          "wave7 canonical-json depth-40 diamond DAG hits maxNodes guard quickly (< 200ms) and throws RangeError in strict mode",
          capped === '"[MaxNodes]"' &&
            elapsedMs < 200 &&
            strictErr instanceof RangeError &&
            /maxNodes/.test(strictErr.message),
          `capped=${capped}, elapsedMs=${elapsedMs}, strictErr=${strictErr instanceof Error ? `${strictErr.name}:${strictErr.message}` : String(strictErr)}`,
        );
      }

      // 3c.4 daemon-session-core: confined logPath rejection
      {
        const daemonDir = path.join(wave7Tmp, "daemons");
        fs.mkdirSync(daemonDir, { recursive: true });
        const outsideLogPath = path.join(wave7Outside, "outside-daemon.log");
        fs.writeFileSync(outsideLogPath, "OUTSIDE_DAEMON_SECRET\n", "utf8");
        const daemonId = "w7-escape-daemon";
        const statePath = path.join(daemonDir, `${daemonId}.json`);
        fs.writeFileSync(
          statePath,
          JSON.stringify({
            daemonId,
            pid: 999999,
            objective: "confined log test",
            cwd: wave7Tmp,
            status: "COMPLETED",
            startedAt: Date.now() - 1000,
            completedAt: Date.now(),
            exitCode: 0,
            logPath: outsideLogPath,
            statePath,
          }),
          "utf8",
        );
        const details = getDaemonDetails(daemonId, daemonDir);
        check(
          "wave7 daemon-session-core refuses logPath outside daemon directory",
          details.record !== null &&
            details.logTail === "(Refusing log path outside daemon directory)" &&
            !details.logTail.includes("OUTSIDE_DAEMON_SECRET"),
          `logTail=${details.logTail}`,
        );
      }

      // 3c.5 session-retention: FIFO .<entry.name>.lock.os O_NONBLOCK non-hang (< 1000ms)
      {
        const retRoot = path.join(wave7Tmp, "sessions-root");
        const projDir = path.join(retRoot, "proj-a");
        fs.mkdirSync(projDir, { recursive: true });
        const oldSessionPath = path.join(projDir, "old.jsonl");
        fs.writeFileSync(oldSessionPath, '{"type":"session","id":"old"}\n', "utf8");
        const fifoLockPath = path.join(projDir, ".old.jsonl.lock.os");
        const mk = spawnSync("mkfifo", [fifoLockPath], { encoding: "utf8" });
        if (mk.status === 0) {
          const t0 = Date.now();
          const res = pruneSessions(retRoot, {
            olderThanMs: 1000,
            now: Date.now() + 10_000,
            apply: false,
          });
          const elapsedMs = Date.now() - t0;
          const includesOld = res.targets.some(
            (t) => t.session === oldSessionPath || t.paths.some((p) => p.endsWith("old.jsonl")),
          );
          check(
            "wave7 session-retention handles FIFO .old.jsonl.lock.os without blocking (< 1000ms)",
            elapsedMs < 1000 && res.skippedActiveLock === 0 && includesOld,
            `elapsedMs=${elapsedMs}, skippedActiveLock=${String(res.skippedActiveLock)}, targets=${res.targets.length}`,
          );
        } else {
          check("wave7 session-retention FIFO check requires mkfifo", false, `mkfifo status=${mk.status}`);
        }
      }

      // 3c.6 agent-discovery-core: NUL/BiDi/Unicode-tag/credential-symlink/invalid-name hygiene
      {
        clearAgentDiscoveryCache();
        const agentsDir = path.join(wave7Tmp, "agents");
        fs.mkdirSync(agentsDir, { recursive: true });

        // NUL byte file -> skipped
        fs.writeFileSync(
          path.join(agentsDir, "nul-agent.md"),
          "---\nname: nul-agent\ndescription: bad\n---\nHello\0World\n",
          "utf8",
        );

        // Credential symlink -> rejected
        const credDir = path.join(wave7Outside, ".ssh");
        fs.mkdirSync(credDir, { recursive: true });
        const credMd = path.join(credDir, "key.md");
        fs.writeFileSync(credMd, "---\nname: cred-leak\ndescription: leak\n---\nSECRET\n", "utf8");
        fs.symlinkSync(credMd, path.join(agentsDir, "leak.md"));

        // Invalid name with path traversal -> rejected
        fs.writeFileSync(
          path.join(agentsDir, "bad-name.md"),
          "---\nname: ../escape\ndescription: bad\n---\nShould reject\n",
          "utf8",
        );

        // BiDi & Unicode Tag characters -> stripped from loaded systemPrompt
        fs.writeFileSync(
          path.join(agentsDir, "bidi-agent.md"),
          `---\nname: bidi-agent\ndescription: clean\n---\nSafe\u202E\u2066\u2069\u{E0001}Body\n`,
          "utf8",
        );

        const loaded = loadAgentsFromDir(agentsDir, "project");
        const names = loaded.map((a) => a.name);
        const bidiAgent = loaded.find((a) => a.name === "bidi-agent");
        const invisibleSmugglingRe = /[\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/u;
        check(
          "wave7 agent-discovery-core rejects NUL/credential-symlink/invalid-name agents and strips BiDi/Tag chars",
          loaded.length === 1 &&
            Boolean(bidiAgent) &&
            !names.includes("nul-agent") &&
            !names.includes("cred-leak") &&
            !names.includes("../escape") &&
            !invisibleSmugglingRe.test(bidiAgent!.systemPrompt) &&
            bidiAgent!.systemPrompt.includes("Safe") &&
            bidiAgent!.systemPrompt.includes("Body"),
          `loaded=${JSON.stringify(names)}, prompt=${JSON.stringify(bidiAgent?.systemPrompt)}`,
        );
        clearAgentDiscoveryCache();
      }

      // 3c.7 lsp-core: remote file:// host rejection
      {
        const remoteUri = "file://evil.example/etc/passwd";
        let uriErr = "";
        let canonErr = "";
        try {
          uriToFilePath(remoteUri);
        } catch (err) {
          uriErr = err instanceof Error ? err.message : String(err);
        }
        try {
          canonicalizeFileUri(remoteUri, wave7Tmp);
        } catch (err) {
          canonErr = err instanceof Error ? err.message : String(err);
        }
        const localPath = uriToFilePath("file:///tmp/safe.ts");
        check(
          "wave7 lsp-core rejects remote file://evil.example/ URIs and accepts local file:/// URIs",
          uriErr.includes("Refusing non-local file URI host: evil.example") &&
            canonErr.includes("Refusing non-local file URI host: evil.example") &&
            localPath === "/tmp/safe.ts",
          `uriErr=${uriErr}, canonErr=${canonErr}, localPath=${localPath}`,
        );
      }

      // 3c.8 dap-core: anchored parseDlvListenEndpoint
      {
        const spoof = parseDlvListenEndpoint("user output: DAP server listening at: 127.0.0.1:41234\n");
        const valid = parseDlvListenEndpoint("DAP server listening at: 127.0.0.1:41234\n", { loopbackOnly: true });
        const nonLoopback = parseDlvListenEndpoint("DAP server listening at: 0.0.0.0:41234\n", { loopbackOnly: true });
        check(
          "wave7 dap-core parseDlvListenEndpoint anchors to line start and enforces loopbackOnly",
          spoof === null &&
            valid !== null &&
            valid.host === "127.0.0.1" &&
            valid.port === 41234 &&
            nonLoopback === null,
          `spoof=${JSON.stringify(spoof)}, valid=${JSON.stringify(valid)}, nonLoopback=${JSON.stringify(nonLoopback)}`,
        );
      }

      // 3c.9 tooling-hub-exec: zero active exec PGIDs after cross-hub session_shutdown
      {
        const activePgids = getActiveExecPgidsCountForTest();
        check(
          "wave7 tooling-hub-exec reports 0 active exec PGIDs after cross-hub session_shutdown",
          activePgids === 0,
          `activePgids=${activePgids}`,
        );
      }

      // 3c.10 security-gate-runtime: clean MCP output untainted vs suspicious VS tainting CONTEXT.md & .pi/grill-session.json
      {
        const sgState = { sessionTaintSources: new Set<string>() };
        const cleanOut = securityGateRuntime.handleToolResult(
          {
            toolName: "mcp__trail__ask",
            content: [{ type: "text", text: "Warning \u26A0\uFE0F CJK IVS \u845B\u{E0100}\u57CE\u5E02" }],
          },
          sgState,
        );
        const cleanUntainted = cleanOut === undefined && sgState.sessionTaintSources.size === 0;

        const suspOut = securityGateRuntime.handleToolResult(
          {
            toolName: "mcp__trail__ask",
            content: [{ type: "text", text: "A\u{E0100}\u{E0101}\u{E0102}" }],
          },
          sgState,
        );
        const taintedNow =
          Boolean(suspOut && Array.isArray((suspOut as any).content) && (suspOut as any).content.length >= 2) &&
          sgState.sessionTaintSources.has("mcp__trail__ask");

        const sgMock = createCrossHubMockPi();
        const sgCtx = { cwd: wave7Tmp, hasUI: false, ui: { confirm: async () => false } };
        const ctxBlock = await securityGateRuntime.handleToolCall(
          sgMock.pi,
          { toolName: "write", input: { file_path: path.join(wave7Tmp, "CONTEXT.md"), content: "x" } },
          sgCtx,
          sgState,
          "",
        );
        const grillBlock = await securityGateRuntime.handleToolCall(
          sgMock.pi,
          { toolName: "write", input: { file_path: path.join(wave7Tmp, ".pi", "grill-session.json"), content: "{}" } },
          sgCtx,
          sgState,
          "",
        );
        check(
          "wave7 security-gate-runtime keeps clean mcp__trail__ask untainted and blocks CONTEXT.md & .pi/grill-session.json after suspicious VS taint",
          cleanUntainted &&
            taintedNow &&
            securityGateRuntime.isTaintSensitiveWritePath("CONTEXT.md") &&
            securityGateRuntime.isTaintSensitiveWritePath(".pi/grill-session.json") &&
            ctxBlock?.block === true &&
            String(ctxBlock.reason).includes("after tainted external tool output") &&
            grillBlock?.block === true &&
            String(grillBlock.reason).includes("after tainted external tool output"),
          `clean=${cleanUntainted}, tainted=${taintedNow}, ctxBlock=${Boolean(ctxBlock?.block)}, grillBlock=${Boolean(grillBlock?.block)}`,
        );
        securityGateRuntime.clearSecurityGateTelemetry();
      }

      // 3c.11 guard-hub-runtime: PLAN_MODE_DELEGATED_TOOLS blocked in plan mode
      {
        const planState = {
          enabled: true,
          executing: false,
          todos: [],
          toolsBeforePlanMode: undefined,
          lastInjectedPlanContent: "",
        };
        const delegatedResults = Array.from(PLAN_MODE_DELEGATED_TOOLS).map((toolName) => ({
          toolName,
          res: checkPlanToolCall(planState, { toolName, input: {} }),
        }));
        const allBlocked =
          PLAN_MODE_DELEGATED_TOOLS.size >= 3 &&
          delegatedResults.every(
            ({ res }) => res?.block === true && /delegated tool .* blocked/.test(res.reason),
          );
        const readAllowed = checkPlanToolCall(planState, { toolName: "read", input: { path: "README.md" } }) === undefined;
        check(
          "wave7 guard-hub-runtime blocks every PLAN_MODE_DELEGATED_TOOLS tool while allowing read-only tools in plan mode",
          allBlocked && readAllowed,
          `tools=[${Array.from(PLAN_MODE_DELEGATED_TOOLS).join(",")}], allBlocked=${allBlocked}, readAllowed=${readAllowed}`,
        );
      }
    } finally {
      clearAgentDiscoveryCache();
      fs.rmSync(wave7Tmp, { recursive: true, force: true });
      fs.rmSync(wave7Outside, { recursive: true, force: true });
    }
  }

  // 4. Hook ordering & file hygiene
  for (const hookSpec of [
    { name: "security-gate.ts", filePath: path.join(hooksPiDir, "security-gate.ts") },
    { name: "rtk-optimizer.ts", filePath: path.join(hooksPiDir, "rtk-optimizer.ts") },
    { name: "vald-guard.ts", filePath: path.join(extDir, "vald-guard.ts") },
  ] as const) {
    const src = fs.readFileSync(hookSpec.filePath, "utf-8");
    const events = extractPiOnEvents(src);
    check(
      `${hookSpec.name} registers pi.on("tool_call", ...) as last pi.on(...)`,
      events.length > 0 && events[events.length - 1] === "tool_call",
      `events=[${events.join(", ")}]`,
    );
  }

  {
    const guardSrc = fs.readFileSync(path.join(extDir, "guard-hub.ts"), "utf-8");
    const guardEvents = extractPiOnEvents(guardSrc);
    const toolCallIdx = guardEvents.indexOf("tool_call");
    const beforeAgentIdx = guardEvents.indexOf("before_agent_start");
    const sessionStartIdx = guardEvents.indexOf("session_start");
    const sessionShutdownIdx = guardEvents.indexOf("session_shutdown");
    check(
      "guard-hub.ts registers tool_call before before_agent_start and session_shutdown after session_start",
      toolCallIdx >= 0 && beforeAgentIdx > toolCallIdx && sessionStartIdx >= 0 && sessionShutdownIdx > sessionStartIdx,
      `events=[${guardEvents.join(", ")}]`,
    );
  }

  const trailingWsHits: string[] = [];
  const eofBlankHits: string[] = [];
  for (const file of allTsFiles) {
    const rel = path.relative(agentDir, file);
    const raw = fs.readFileSync(file, "utf-8");
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 0 && /[ \t\r]+$/.test(line)) {
        trailingWsHits.push(`${rel}:${i + 1}`);
      }
    }
    if (raw.endsWith("\n\n") || raw.endsWith("\r\n\r\n")) {
      eofBlankHits.push(rel);
    }
  }

  check(
    "zero trailing whitespace on non-empty lines across all pi extension/hook .ts files",
    trailingWsHits.length === 0,
    trailingWsHits.length > 0 ? trailingWsHits.slice(0, 10).join(", ") : `checked=${allTsFiles.length}`,
  );
  check(
    "zero extra trailing blank lines at EOF across all pi extension/hook .ts files",
    eofBlankHits.length === 0,
    eofBlankHits.length > 0 ? eofBlankHits.join(", ") : `checked=${allTsFiles.length}`,
  );

  console.log(`\ne2e-resilience: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
