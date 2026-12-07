/**
 * SoL-Pi Runtime Enforcement Extension for Pi — arXiv:2609.20519
 * Cold handlers & heavy runtime live in `./lib/sol-pi-runtime`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { SolPiConfig } from "./lib/sol-pi-core";
import type {
  AgentEndEvent, BeforeAgentStartEvent, ContextEvent, Ctx, InputEvent,
  Slot, SolPiRuntimeHost, SolPiSessionState, ToolEvent, TurnEvent, UsageLike,
} from "./lib/sol-pi-runtime";

const MAX_PLAN_STEPS = 128;
const PLAN_STATUSES = ["pending", "in_progress", "completed"] as const;
const ONLINE_STATE_ENTRY = "sol-pi-online-context-state-v1";

type CoreMod = typeof import("./lib/sol-pi-core");
type RtMod = typeof import("./lib/sol-pi-runtime");
let coreP: Promise<CoreMod> | undefined, cachedCore: CoreMod | undefined;
const loadCore = (): Promise<CoreMod> =>
  (coreP ??= import("./lib/sol-pi-core").then((m) => (cachedCore = m), (e) => { coreP = undefined; throw e; }));
const requireCore = (): CoreMod => (cachedCore ??= require("./lib/sol-pi-core") as CoreMod);

let rtP: Promise<RtMod> | undefined, cachedRt: RtMod | undefined;
const loadRt = (): Promise<RtMod> =>
  (rtP ??= import("./lib/sol-pi-runtime").then((m) => (cachedRt = m), (e) => { rtP = undefined; throw e; }));
const requireRt = (): RtMod => (cachedRt ??= require("./lib/sol-pi-runtime") as RtMod);

const stringEnum = <const T extends readonly string[]>(values: T, opts?: Record<string, unknown>) =>
  Type.Unsafe<T[number]>({ ...opts, type: "string", enum: [...values] });

const UpdatePlanParamsSchema = Type.Object({
  progress: Type.Optional(Type.Object({
    decisions: Type.Array(Type.String()), files_changed: Type.Array(Type.String()), verification: Type.Array(Type.String()),
  }, { description: "Evidence" })),
  steps: Type.Array(Type.Object({
    goal: Type.String({ minLength: 1, description: "Goal" }),
    id: Type.String({ minLength: 1, description: "ID" }),
    status: stringEnum(PLAN_STATUSES),
  }), { minItems: 1, maxItems: MAX_PLAN_STEPS, description: "Steps" }),
});

const ObsRecallParamsSchema = Type.Object({
  id: Type.String({ description: "obs_<24hex>" }),
  limit: Type.Optional(Type.Number({ description: "Lines (120)" })),
  offset: Type.Optional(Type.Number({ description: "Start (1+)" })),
});

export const textSlots = (event: ToolEvent): Slot[] => requireRt().textSlots(event);
export const usageContextTokens = (usage: UsageLike | undefined): number | undefined => requireRt().usageContextTokens(usage);

export function register(pi: ExtensionAPI, loadConfig: () => SolPiConfig = () => requireCore().loadSolPiConfig()): void {
  const notify = (ctx: Ctx, m: string, level: "info" | "warning" | "error" = "warning") => ctx.ui?.notify?.(m, level);
  let host: SolPiRuntimeHost | undefined;

  const ensureInit = async (): Promise<SolPiRuntimeHost> => {
    if (host) return host;
    const core = await loadCore();
    const cfg = loadConfig();
    const s: SolPiSessionState = {
      config: cfg, state: core.initialOnlineState(), archiveDir: core.resolveArchiveDir(cfg),
      journal: undefined, archived: new Map(), recentTools: [], editedFiles: new Set(),
      lastValidatorFailed: false, postFailureBash: 0, lastLevel: "ok", lastAdvice: "",
      lastUsage: undefined, cacheWrite1hTokens: 0, reducerCalls: 0, pendingBoundary: undefined,
      selected: undefined, activeDebt: undefined, compactionInFlight: false, requestPending: false,
      compactionRefused: false, observedMessages: [], lastInjectedPlanHash: "",
      missionCache: new Map(), repoRootCache: new Map(), traceKeys: new Set(),
      mission: null, repoRoot: null, trailIndex: undefined, tracesWritten: 0,
      lastTraceFile: undefined, missionScannedCwd: null, missionDirty: true, missionLastNullCheckAt: 0,
      stats: { packed: 0, rawBytes: 0, savedBytes: 0, reduced: 0, reducedFallback: 0, recalled: 0, compactions: 0 },
    };
    const persist = () => { try { pi.appendEntry(ONLINE_STATE_ENTRY, s.state); } catch {} };
    return (host = { pi, s, loadConfig, persist, notify });
  };

  const withRt = <R>(fn: (rt: RtMod, h: SolPiRuntimeHost) => R): Promise<R> =>
    Promise.all([ensureInit(), loadRt()]).then(([h, rt]) => fn(rt, h));
  const on = pi.on.bind(pi) as (event: string, handler: (...args: any[]) => any) => () => void;

  on("session_start", (_e: unknown, ctx: Ctx) => withRt((rt, h) => rt.handleSessionStart(h, ctx)));
  on("before_agent_start", (_e: BeforeAgentStartEvent, ctx: Ctx) => withRt((rt, h) => rt.handleBeforeAgentStart(h, ctx)));

  on("tool_call", async (event: ToolEvent, ctx: Ctx) => {
    const { s } = await ensureInit();
    if (!s.config.actionFusionConfig.enabled) return;
    s.recentTools.push(String(event.toolName ?? event.tool));
    if (s.recentTools.length > 8) s.recentTools.shift();
    if (s.lastValidatorFailed && requireCore().detectEditThenBash(s.recentTools)) {
      s.postFailureBash++;
      notify(ctx, "[SoL-Pi] Previous edit failed its validator; fix it before running further commands.");
    }
  });

  on("tool_result", (event: ToolEvent, ctx: Ctx) => withRt((rt, h) => rt.handleToolResult(h, event, ctx)));

  on("context", async (event: ContextEvent, ctx: Ctx) => {
    const { s } = await ensureInit();
    s.lastUsage = ctx.getContextUsage?.() ?? s.lastUsage;
    const messages = event.messages ?? [];
    s.observedMessages = messages;
    s.requestPending = true;
    let packed;
    try {
      packed = requireCore().packProjectionMessages(messages, {
        config: s.config, archiveDir: s.archiveDir, archived: s.archived, sessionDir: ctx.sessionManager?.getSessionDir?.(),
      });
    } catch (e) {
      notify(ctx, `[SoL-Pi ObservationPack] observation pack skipped this request: ${(e as Error).message}`);
      return undefined;
    }
    if (packed.packed.length === 0) return undefined;
    s.observedMessages = packed.messages;
    s.stats.packed += packed.packed.length;
    s.stats.rawBytes += packed.packed.reduce((sum, p) => sum + p.bytes, 0);
    s.stats.savedBytes += packed.savedBytes;
    return { messages: packed.messages };
  });

  on("before_provider_request", async (_e: unknown, ctx: Ctx) =>
    host?.s.requestPending ? (await loadRt()).handleBeforeProviderRequest(host, ctx) : undefined,
  );
  on("session_tree", (_e: unknown, ctx: Ctx) => withRt((rt, h) => rt.handleSessionTree(h, ctx)));
  on("session_before_switch", (_e: unknown, ctx: Ctx) => withRt((rt, h) => rt.handleSessionBeforeSwitch(h, ctx)));
  on("turn_end", (event: TurnEvent, ctx: Ctx) => withRt((rt, h) => rt.handleTurnEnd(h, event, ctx)));

  const flushSelectedCompaction = async (ctx: Ctx): Promise<void> => {
    if (!host || !host.s.selected || host.s.compactionInFlight || !ctx.compact) return;
    if (ctx.isIdle && !ctx.isIdle()) return;
    await (await loadRt()).flushSelectedCompactionImpl(host, ctx);
  };

  on("agent_end", async (event: AgentEndEvent, ctx: Ctx) => {
    if (!event.willContinue && !event.awaitingAsyncWork && !ctx.hasPendingMessages?.()) await flushSelectedCompaction(ctx);
  });
  on("agent_settled", async (_e: unknown, ctx: Ctx) => {
    await flushSelectedCompaction(ctx);
    if (host) (await loadRt()).handleDurableCheckpoint(host, ctx);
  });

  on("session_before_compact", async (event: { customInstructions?: string; reason?: string }) => {
    if (!host || host.s.compactionInFlight || event?.customInstructions || event?.reason === "manual") return undefined;
    return host.s.selected ? { cancel: true } : undefined;
  });

  on("session_compact", (event: { fromExtension?: boolean }) => withRt((rt, h) => rt.handleSessionCompact(h, event)));

  on("session_before_tree", async () => (host?.s.compactionInFlight ? { cancel: true } : undefined));
  on("input", (event: InputEvent) => withRt((rt, h) => rt.handleInputEvent(h, event)));

  pi.on?.("session_shutdown", () => {
    if (!host) return;
    const { s } = host;
    s.journal = s.pendingBoundary = s.selected = s.activeDebt = s.lastUsage = s.trailIndex = s.lastTraceFile = undefined;
    s.mission = s.repoRoot = null;
    s.compactionInFlight = s.requestPending = s.compactionRefused = false;
    s.archived.clear(); s.editedFiles.clear(); s.missionCache.clear(); s.repoRootCache.clear(); s.traceKeys.clear();
    s.recentTools.length = s.observedMessages.length = 0;
    host = undefined;
  });

  pi.registerTool({
    name: "update_plan", exposure: "direct", label: "Update Plan",
    description: "Replace plan (done = compact boundary).", parameters: UpdatePlanParamsSchema,
    execute: (id, params, sig) => withRt((rt, h) => rt.executeUpdatePlan(h, id, params, sig)),
  });

  pi.registerTool({
    name: "obs_recall", exposure: "direct", label: "Recall Observation",
    description: "Page obs_<24hex> ObservationPack.", parameters: ObsRecallParamsSchema,
    execute: (_id, params, _s, _u, ctx) => withRt((rt, h) => rt.executeObsRecall(h, params, ctx)),
  });

  // TUI-only (absent in headless/RPC); the tiny durable module loads on first render.
  (pi as any).registerEntryRenderer?.("sol-pi-checkpoint-v1", (e: unknown, _o: unknown, th: unknown) =>
    require("./lib/sol-pi-durable").renderCheckpoint(e, th));

  pi.registerCommand("sol-pi", {
    description: "SoL-Pi enforcement: /sol-pi [status|verify|stats|mission|evolve|resume|durable]",
    handler: async (args, ctx) => { await withRt((rt, h) => rt.handleSolPiCommand(h, args, ctx)); },
  });
}

export default function (pi: ExtensionAPI) {
  register(pi);
}
