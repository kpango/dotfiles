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
 *    `evolution-hub.ts`, `guard-hub.ts`) register `pi.on("session_shutdown", ...)`.
 * 3. Cross-hub mock ExtensionAPI registration, cold & warmed double-shutdown smoke,
 *    full multi-transition session lifecycle (`session_start` x2 -> `session_before_switch`
 *    -> `session_before_fork` -> `session_tree` -> `session_shutdown` x2), instrumented
 *    timer (`setTimeout`/`setInterval` ref'd tracking) + `AbortController` leak check, and
 *    `process.getActiveResourcesInfo()` zero-delta check across all 8 hubs (including
 *    `lsp-client.ts` and `dap-client.ts`).
 * 4. Hook ordering & file hygiene: `pi.on("tool_call", ...)` is the final
 *    `pi.on(...)` registration in `security-gate.ts`, `rtk-optimizer.ts`, and
 *    `vald-guard.ts` (`guard-hub.ts` registers `tool_call` before `before_agent_start`
 *    and `session_shutdown` after `session_start`), and all `*.ts` files under
 *    `agent/harnesses/pi/extensions` and `agent/hooks/pi` have zero trailing
 *    whitespace and zero extra trailing blank lines at EOF.
 */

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
