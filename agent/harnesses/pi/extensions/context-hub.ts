/**
 * Context Hub Extension for Pi 1.7.0
 *
 * Consolidates context & token economy telemetry, LCM lossless context & subtask stack
 * machine, RLM REPL buffer filtering, and reasoning token preservation into a single
 * unified event-dispatching extension.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ImmutableLcmStore, SubtaskStackMachine } from "./lib/lcm-core";
import type { ModelCatalogData } from "./lib/model-catalog";
import type { ReasoningPreserverRingBuffer } from "./lib/reasoning-preserver-core";
import { globalReplStore, REPL_THRESHOLD_BYTES, type ReplContextStore } from "./lib/repl-context-core";
import {
  contextTokensFromUsage,
  type CompactionAdvice,
  type SolPiConfig,
  type TurnUsage,
} from "./lib/sol-pi-pricing-core";
import type {
  ModelPricingRates,
  SessionTelemetryRecord,
  SessionTokenStats,
} from "./lib/context-hub-commands";

export { contextTokensFromUsage, type TurnUsage };
export type { ModelPricingRates, SessionTelemetryRecord, SessionTokenStats };

type Cmds = typeof import("./lib/context-hub-commands");
let cachedCmds: Cmds | undefined, cmdsPromise: Promise<Cmds> | undefined;
const loadCommands = (): Promise<Cmds> =>
  cachedCmds ? Promise.resolve(cachedCmds) : (cmdsPromise ??= import("./lib/context-hub-commands").then((m) => (cachedCmds = m), (e) => { cmdsPromise = undefined; throw e; }));
const R = (): Cmds => (cachedCmds ??= require("./lib/context-hub-commands") as Cmds);
const stringEnum = <const T extends readonly string[]>(values: T, opts?: Record<string, unknown>) =>
  Type.Unsafe<T[number]>({ ...opts, type: "string", enum: [...values] });

const SubtaskFrameParams = Type.Object({
  action: stringEnum(["push", "pop", "status"]),
  name: Type.Optional(Type.String({ description: "Push name" })),
  rawTranscript: Type.Optional(Type.String({ description: "LCM notes" })),
  summary: Type.Optional(Type.String({ description: "Pop summary" })),
});
const LcmRecallParams = Type.Object({
  id: Type.Optional(Type.String({ description: "lcm-<hex>" })),
  maxBytes: Type.Optional(Type.Integer({ description: "Bytes (8192)", minimum: 256 })),
  query: Type.Optional(Type.String({ description: "Query" })),
});
const LcmExpandParams = Type.Object({
  id: Type.Optional(Type.String({ description: "ID (omit=list)" })),
  limit: Type.Optional(Type.Integer({ description: "Limit (25)", minimum: 1 })),
  maxBytes: Type.Optional(Type.Integer({ description: "Bytes (8192)", minimum: 256 })),
  offsetBytes: Type.Optional(Type.Integer({ description: "Offset (0)", minimum: 0 })),
});
const ReplFilterParams = Type.Object({
  bufferId: Type.String({ description: "repl_buf_... ID" }),
  contextLines: Type.Optional(Type.Integer({ description: "Context" })),
  count: Type.Optional(Type.Integer({ description: "Lines (20)" })),
  endLine: Type.Optional(Type.Integer({ description: "End (1+)" })),
  isRegex: Type.Optional(Type.Boolean({ description: "Regex" })),
  pattern: Type.Optional(Type.String({ description: "Pattern" })),
  queryType: Type.Optional(stringEnum(["slice", "filter", "head", "tail", "summary"])),
  startLine: Type.Optional(Type.Integer({ description: "Start (1+)" })),
});
const ReplQueryParams = Type.Object({
  bufferId: Type.Optional(Type.String({ description: "Buffer (excl file)" })),
  chunkBytes: Type.Optional(Type.Integer({ description: "Chunk B (65536)" })),
  contextFile: Type.Optional(Type.String({ description: "Abs path (excl buf)" })),
  dryRun: Type.Optional(Type.Boolean({ description: "Dry run" })),
  maxDepth: Type.Optional(Type.Integer({ description: "Max 1" })),
  maxIterations: Type.Optional(Type.Integer({ description: "1..12" })),
  mode: Type.String({ description: "'rlm_map_reduce'" }),
  model: Type.Optional(Type.String({ description: "Model" })),
  query: Type.String({ description: "Query" }),
});

export const resolveModelPricing = (modelId?: string, catalog?: ModelCatalogData | null): ModelPricingRates => R().resolveModelPricing(modelId, catalog);
export const cacheHitRatePercent = (s: SessionTokenStats): number => R().cacheHitRatePercent(s);
export const estimateSessionCostWithRates = (s: SessionTokenStats, rates: ModelPricingRates): number => R().estimateSessionCostWithRates(s, rates);
export const estimateSessionCost = (s: SessionTokenStats, modelId?: string, catalog?: ModelCatalogData | null): number => R().estimateSessionCost(s, modelId, catalog);
export const buildSessionTelemetryRecord = (
  stats: SessionTokenStats,
  meta: { cwd: string; model?: string; activeToolCount?: number; toolErrorCount?: number; pricingCliffCrossed?: boolean; genAiConversationId?: string },
): SessionTelemetryRecord => R().buildSessionTelemetryRecord(stats, meta);
export const appendSessionTelemetry = (record: SessionTelemetryRecord, telemetryDir?: string): string | null => R().appendSessionTelemetry(record, telemetryDir);
export const nextStepGuidance = (advice: CompactionAdvice, cacheWriteReadRatio: number): string => R().nextStepGuidance(advice, cacheWriteReadRatio);
export const shouldDeferToSolPiReducer = (
  toolName: string, command: string, byteLength: number, config: Pick<SolPiConfig, "evidencePreservingReducerConfig">,
): boolean => R().shouldDeferToSolPiReducer(toolName, command, byteLength, config);
export const processReplToolResult = (
  event: any, config: Pick<SolPiConfig, "evidencePreservingReducerConfig">, store?: ReplContextStore,
): { content: any[] } | undefined => R().processReplToolResult(event, config, store);
export const registerContextEconomy = (pi: ExtensionAPI, deps: { loadConfig?: () => SolPiConfig } = {}) => R().registerContextEconomy(pi, deps);
export const appendPreCompactMarker = (store: ImmutableLcmStore, event: any): void => R().appendPreCompactMarker(store, event);
export const registerLcmContext = (pi: ExtensionAPI) => R().registerLcmContext(pi);
export const registerReasoningPreserver = (pi: ExtensionAPI) => R().registerReasoningPreserver(pi);

export default function (pi: ExtensionAPI) {
  let solPiConfig: SolPiConfig | undefined;
  let eco: ReturnType<Cmds["createEconomyController"]> | undefined;
  let lcmStore: ImmutableLcmStore | undefined;
  let stack: SubtaskStackMachine | undefined;
  let spanMsgFactory: ReturnType<Cmds["createCollapsedSpanMessageFactory"]> | undefined;
  let lastMessageCount = 0;

  let preserver: ReasoningPreserverRingBuffer | undefined;
  let currentTurnHadToolCall = false;
  let lastInjectedReasoning = "";
  let pendingReasoningInjection = false;
  let sessionGen = 0;

  const getConfig = (cmds: Cmds): SolPiConfig => (solPiConfig ??= cmds.loadSolPiConfig());
  const getEco = (cmds: Cmds) => (eco ??= cmds.createEconomyController(pi, getConfig(cmds)));
  const getLcmStore = (cmds: Cmds): ImmutableLcmStore => (lcmStore ??= cmds.createLcmStore());
  const getStack = (cmds: Cmds): SubtaskStackMachine => (stack ??= cmds.createSubtaskStack(getLcmStore(cmds)));
  const getPreserver = (cmds: Cmds): ReasoningPreserverRingBuffer => (preserver ??= cmds.createReasoningPreserver());

  const clearSharedState = (dropInstances: boolean) => {
    solPiConfig = undefined;
    stack?.reset();
    spanMsgFactory?.clear();
    lastMessageCount = 0;
    globalReplStore.clear();
    preserver?.clear();
    currentTurnHadToolCall = false;
    lastInjectedReasoning = "";
    pendingReasoningInjection = false;
    if (dropInstances) {
      stack = undefined;
      lcmStore = undefined;
      spanMsgFactory = undefined;
      preserver = undefined;
    }
  };

  const resetOnSession = () => {
    sessionGen++;
    eco?.reset();
    eco = undefined;
    clearSharedState(false);
  };

  const armReasoningInjection = () => {
    if (!preserver?.hasPreservedContext()) return;
    pendingReasoningInjection = true;
    lastInjectedReasoning = "";
  };

  pi.on("session_start", resetOnSession);
  pi.on("session_before_switch", resetOnSession);
  pi.on("session_before_fork", resetOnSession);
  pi.on("session_compact", armReasoningInjection);
  pi.on("model_select", armReasoningInjection);

  pi.on("tool_call", () => {
    currentTurnHadToolCall = true;
    preserver?.markToolCallOnCurrentTurn();
  });

  pi.on("tool_result", (event: any) => {
    if (!event) return;
    const isErr = Boolean(event.isError || event.error);
    let mayIntercept = false;
    if (Array.isArray(event.content)) {
      for (const item of event.content) {
        if (item && item.type === "text" && typeof item.text === "string" && item.text.length * 3 >= REPL_THRESHOLD_BYTES) {
          mayIntercept = true;
          break;
        }
      }
    }
    if (!isErr && !mayIntercept) return;
    const gen = sessionGen;
    return loadCommands().then((cmds) => {
      if (gen !== sessionGen) return;
      if (isErr) getEco(cmds).onToolResult(event);
      if (!mayIntercept) return;
      return cmds.processReplToolResult(event, getConfig(cmds), globalReplStore);
    });
  });

  pi.on("turn_end", async (event: any, ctx: any) => {
    const gen = sessionGen;
    const hadTool = currentTurnHadToolCall;
    currentTurnHadToolCall = false;
    const cmds = await loadCommands();
    if (gen !== sessionGen) return;
    getEco(cmds).onTurnEnd(event, ctx);
    if (event?.message) {
      cmds.recordReasoningFromMessage(getPreserver(cmds), event.message, hadTool);
    }
  });

  pi.on("before_agent_start", () => {
    if (!preserver || !preserver.hasPreservedContext()) return;
    const loopActive = preserver.isLoopActive();
    if (!pendingReasoningInjection && !loopActive) return;
    const contextContent = preserver.formatContextForPrompt();
    pendingReasoningInjection = false;
    if (!contextContent || contextContent === lastInjectedReasoning) return;
    lastInjectedReasoning = contextContent;
    return { message: { customType: "preserved-reasoning-context", content: contextContent, display: false } };
  });

  pi.on("context", (event) => {
    if (!event || !Array.isArray(event.messages)) return;
    lastMessageCount = event.messages.length;
    if (!stack || stack.getCollapsedSpans().length === 0) return;
    const gen = sessionGen;
    return loadCommands().then((cmds) => {
      if (gen !== sessionGen || !stack) return;
      spanMsgFactory ??= cmds.createCollapsedSpanMessageFactory();
      const collapsed = stack.applyCollapsedSpans(event.messages, spanMsgFactory.make);
      if (collapsed !== event.messages) return { messages: collapsed };
    });
  });

  pi.on("session_before_compact", (event: any) => {
    if (!event?.preparation) return;
    const gen = sessionGen;
    return loadCommands().then((cmds) => {
      if (gen !== sessionGen) return;
      cmds.appendPreCompactMarker(getLcmStore(cmds), event);
    });
  });

  pi.on("session_shutdown", (_event, ctx) => {
    sessionGen++;
    const cur = eco;
    eco = undefined;
    cur?.onShutdown(ctx);
    clearSharedState(true);
  });

  const notifyEconomy = async (_args: unknown, ctx: any) => {
    const cmds = await loadCommands();
    ctx.ui.notify(await getEco(cmds).renderEconomyReport(), "info");
  };
  pi.registerCommand("economy", {
    description: "Display session token economics, cache hit rates, and estimated cost",
    handler: notifyEconomy,
  });
  pi.registerCommand("tokens", {
    description: "Alias for /economy",
    handler: notifyEconomy,
  });

  pi.registerTool({
    name: "subtask_frame",
    exposure: "deferred",
    label: "Subtask Stack Frame",
    description: "Push/pop subtask frame to LCM.",
    parameters: SubtaskFrameParams,
    async execute(_toolCallId, params) {
      const cmds = await loadCommands();
      return cmds.executeSubtaskFrame(getStack(cmds), lastMessageCount, params);
    },
  });

  pi.registerTool({
    name: "lcm_recall",
    exposure: "deferred",
    label: "LCM Lossless Recall",
    description: "Recall/search LCM by ID or query.",
    parameters: LcmRecallParams,
    async execute(_toolCallId, params) {
      const cmds = await loadCommands();
      return cmds.executeLcmRecall(getLcmStore(cmds), params);
    },
  });

  pi.registerTool({
    name: "lcm_expand",
    exposure: "deferred",
    label: "LCM Expand / Index",
    description: "List or expand lcm-<hex> by offset.",
    parameters: LcmExpandParams,
    async execute(_toolCallId, params) {
      const cmds = await loadCommands();
      return cmds.executeLcmExpand(getLcmStore(cmds), params);
    },
  });

  pi.registerCommand("subtask", {
    description: "Manage Subtask Stack Machine (/subtask [push <name>|pop <summary>|status])",
    handler: async (args, ctx) => {
      const cmds = await loadCommands();
      await cmds.handleSubtaskCommand(getStack(cmds), lastMessageCount, args, ctx);
    },
  });

  pi.registerCommand("lcm", {
    description: "Inspect or query ImmutableLcmStore (/lcm [status|recall <id>|search <query>])",
    handler: async (args, ctx) => {
      const cmds = await loadCommands();
      await cmds.handleLcmCommand(getLcmStore(cmds), args, ctx);
    },
  });

  pi.registerTool({
    name: "repl_filter",
    exposure: "deferred",
    label: "RLM REPL Buffer Filter",
    description: "Slice, grep, head/tail, or summarize buffer.",
    parameters: ReplFilterParams,
    execute: async (_toolCallId: string, params: any) => {
      const { executeReplQuery } = await loadCommands();
      return executeReplQuery(params);
    },
  });

  pi.registerTool({
    name: "repl_query",
    exposure: "deferred",
    label: "RLM REPL Bounded Query",
    description: "Bounded map-reduce (depth<=1, iter<=12).",
    parameters: ReplQueryParams,
    execute: async (_toolCallId: string, params: any) => {
      const { executeRlmQuery } = await loadCommands();
      return executeRlmQuery(params, { RLM_BACKEND: process.env.RLM_BACKEND ?? "stub" });
    },
  });

  pi.registerCommand("repl-context", {
    description: "Manage in-memory RLM REPL buffers (/repl-context [list | inspect <id> | clear])",
    handler: async (args, ctx) => {
      const { handleReplContextCommand } = await loadCommands();
      await handleReplContextCommand(args, ctx);
    },
  });

  pi.registerCommand("reasoning", {
    description: "Inspect or manage preserved reasoning token context (/reasoning [status|clear])",
    handler: async (args, ctx) => {
      const cmds = await loadCommands();
      await cmds.handleReasoningCommand(getPreserver(cmds), args, ctx);
    },
  });
}
