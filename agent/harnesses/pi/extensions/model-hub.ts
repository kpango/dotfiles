/**
 * Model Hub Extension for Pi 1.7.0
 *
 * Consolidates main-session model failover + quota/cliff advisories, dynamic
 * thinking-budget Reasoning Sandwich + downward clamping, and status-line
 * workspace/tier rendering into a single shared-cache extension.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ThinkingCapableModel, ThinkingLevel } from "./lib/model-roles-core";
import type {
  FailoverController, FailoverDeps, FailoverTrigger, ModelRoutingConfig, QuotaGuardPolicy, QuotaGuardResult,
  QuotaUsage, ResolveFailoverOptions, RoutingFallback, RoutingTier, SandwichPhase, ThinkingController, ThinkingOptimizationResult,
} from "./lib/model-hub-commands";

export type {
  FailoverTrigger, ModelRoutingConfig, QuotaGuardPolicy, QuotaGuardResult, QuotaUsage, ResolveFailoverOptions,
  RoutingFallback, RoutingTier, SandwichPhase, ThinkingCapableModel, ThinkingLevel, ThinkingOptimizationResult,
};

type ModelHubCommandsModule = typeof import("./lib/model-hub-commands");
type ModelRolesCoreModule = typeof import("./lib/model-roles-core");
let modelHubCommandsPromise: Promise<ModelHubCommandsModule> | undefined;
let cachedCommands: ModelHubCommandsModule | undefined;
let cachedRolesCore: ModelRolesCoreModule | undefined;
const loadModelHubCommands = (): Promise<ModelHubCommandsModule> =>
  (modelHubCommandsPromise ??= import("./lib/model-hub-commands").then(
    (m) => (cachedCommands = m),
    (e) => { modelHubCommandsPromise = undefined; throw e; },
  ));
const requireCommands = (): ModelHubCommandsModule => (cachedCommands ??= require("./lib/model-hub-commands") as ModelHubCommandsModule);
const requireRolesCore = (): ModelRolesCoreModule => (cachedRolesCore ??= require("./lib/model-roles-core") as ModelRolesCoreModule);

export const clampThinkingLevelDown = (...a: Parameters<ModelRolesCoreModule["clampThinkingLevelDown"]>): ThinkingLevel => requireRolesCore().clampThinkingLevelDown(...a);
export const isThinkingLevelSupported = (...a: Parameters<ModelRolesCoreModule["isThinkingLevelSupported"]>): boolean => requireRolesCore().isThinkingLevelSupported(...a);

// 1. Model Routing, Failover & Quota Guard (sync test delegators)
export const loadQuotaUsage = (env?: NodeJS.ProcessEnv, home?: string): QuotaUsage => requireCommands().loadQuotaUsage(env, home);
export const evaluateQuotaGuard = (policy: QuotaGuardPolicy | undefined, usage: QuotaUsage): QuotaGuardResult => requireCommands().evaluateQuotaGuard(policy, usage);
export const buildQuotaAdvice = (r: QuotaGuardResult): string | undefined => requireCommands().buildQuotaAdvice(r);
export const splitModelRef = (ref: string): { provider: string; modelId: string } | undefined => requireCommands().splitModelRef(ref);
export const canonicalizeModelRef = (ref: string): string => requireCommands().canonicalizeModelRef(ref);
export const sameModelRef = (a: string | undefined, b: string | undefined): boolean => requireCommands().sameModelRef(a, b);
export const findRegistryModel = (...a: Parameters<ModelHubCommandsModule["findRegistryModel"]>): any => requireCommands().findRegistryModel(...a);
export const resolveFailoverCandidates = (...a: Parameters<ModelHubCommandsModule["resolveFailoverCandidates"]>): string[] => requireCommands().resolveFailoverCandidates(...a);
export const loadRoutingConfig = (): ModelRoutingConfig | undefined => requireCommands().loadRoutingConfig();
export const buildFailoverAdvice = (...a: Parameters<ModelHubCommandsModule["buildFailoverAdvice"]>) => requireCommands().buildFailoverAdvice(...a);
export const classifyProviderFailure = (event: any) => requireCommands().classifyProviderFailure(event);

// 2. Thinking Budget & Status Line (sync test delegators)
export const isInvalidEffortErrorMessage = (message: unknown): boolean => requireCommands().isInvalidEffortErrorMessage(message);
export const inferSandwichPhase = (recentTools: string[], promptText?: string): SandwichPhase => requireCommands().inferSandwichPhase(recentTools, promptText);
export const computeReasoningSandwichLevel = (phase: SandwichPhase, modelId: string): ThinkingLevel => requireCommands().computeReasoningSandwichLevel(phase, modelId);
export const resolveModelFamilyGuidance = (modelId: string): { family: string; hint: string } => requireCommands().resolveModelFamilyGuidance(modelId);
export const computeOptimalThinkingLevel = (...a: Parameters<ModelHubCommandsModule["computeOptimalThinkingLevel"]>): ThinkingOptimizationResult => requireCommands().computeOptimalThinkingLevel(...a);
export const estimateTokenCostSavings = (baseTokens: number, cacheHitRatio: number) => requireCommands().estimateTokenCostSavings(baseTokens, cacheHitRatio);
export const getActiveTierInfo = (modelId?: string): string => requireCommands().getActiveTierInfo(modelId);

// 3. Modular Registrars & Unified Hub Entry

const THINKING_BUDGET_DESC =
  "Inspect or override dynamic thinking budget (/thinking-budget [off|minimal|low|medium|high|xhigh|max|sandwich on|off|status])";

const isSandwichOff = (): boolean => process.env.PI_REASONING_SANDWICH === "0" || process.env.PI_SUBAGENT === "1";

const isCleanProviderResponse = (e: any): boolean =>
  typeof e?.status === "number" && e.status >= 200 && e.status < 400 && e.ok !== false && !e?.error && !e?.errorMessage && !e?.code && typeof e?.body !== "string" && typeof e?.message !== "string" && !e?.message?.errorMessage && !e?.body?.error;

function createHubSlot<T>(pi: ExtensionAPI, init: (m: ModelHubCommandsModule) => T) {
  let p: Promise<T | undefined> | undefined;
  let gen = 0;
  const reset = () => { gen++; p = undefined; };
  const get = () => {
    const g = gen;
    return (p ??= loadModelHubCommands()
      .then((m) => (g === gen ? init(m) : undefined))
      .catch((e) => { if (g === gen) p = undefined; throw e; }));
  };
  const run = <R>(fn: (v: T) => R | Promise<R>): Promise<R | undefined> => {
    const g = gen;
    return get().then((v) => (v && g === gen ? fn(v) : undefined));
  };
  const bindReset = () => {
    pi.on?.("session_before_switch", reset);
    pi.on?.("session_before_fork", reset);
    pi.on?.("session_shutdown", reset);
  };
  return { loaded: () => Boolean(p), run, bindReset };
}

export function registerModelFailover(pi: ExtensionAPI, deps: FailoverDeps = {}) {
  const s = createHubSlot(pi, (m) => ({ m, fc: m.createFailoverController(pi, deps) }));
  pi.on("session_start", () => s.run((h) => h.fc.onSessionStart()));
  pi.on("turn_end", (event, ctx) => s.run((h) => h.fc.onTurnEnd(event, ctx)));
  pi.on("after_provider_response", (event: any, ctx: any) =>
    !s.loaded() && !deps.breaker && isCleanProviderResponse(event) ? undefined : s.run((h) => h.m.handleProviderResponse(h.fc, event, ctx)),
  );
  s.bindReset();
}

export function registerThinkingBudget(pi: ExtensionAPI) {
  const s = createHubSlot(pi, (m) => m.createThinkingController(pi));
  pi.on("session_start", (_e, ctx) => s.run((tc) => tc.onSessionStart(ctx)));
  pi.on("model_select", (_e, ctx) => s.run((tc) => tc.onModelSelect(ctx)));
  pi.on("thinking_level_select", (e) => (e?.level ? s.run((tc) => tc.onThinkingLevelSelect(e)) : undefined));
  pi.on("tool_result", (e) => (!e?.toolName || (!s.loaded() && isSandwichOff()) ? undefined : s.run((tc) => tc.onToolResult(e))));
  pi.on("message_end", (e, ctx) => s.run((tc) => tc.onMessageEnd(e, ctx)));
  pi.on("turn_end", () => s.run((tc) => tc.onTurnProgress()));
  pi.on("before_agent_start", (e, ctx) => (!s.loaded() && isSandwichOff() ? undefined : s.run((tc) => tc.onBeforeAgentStart(e, ctx))));
  s.bindReset();
  pi.registerCommand("thinking-budget", {
    description: THINKING_BUDGET_DESC,
    handler: (args, ctx) => s.run((tc) => tc.handleCommand(args, ctx)).then(() => {}),
  });
}

export default function (pi: ExtensionAPI) {
  const s = createHubSlot(pi, (m) => ({ m, fc: m.createFailoverController(pi), tc: m.createThinkingController(pi) }));
  pi.on("session_start", (_event, ctx) =>
    s.run(async (h) => { h.fc.onSessionStart(); h.tc.onSessionStart(ctx); await h.m.updateStatusLine(ctx.cwd, ctx); }),
  );
  pi.on("model_select", (event, ctx) =>
    s.run(async (h) => { h.tc.onModelSelect(ctx); await h.m.updateStatusLine(ctx.cwd, ctx, event.model); }),
  );
  pi.on("thinking_level_select", (event) => (event?.level ? s.run((h) => h.tc.onThinkingLevelSelect(event)) : undefined));
  pi.on("tool_result", (event) => (!event?.toolName || (!s.loaded() && isSandwichOff()) ? undefined : s.run((h) => h.tc.onToolResult(event))));
  pi.on("before_agent_start", (event, ctx) => (!s.loaded() && isSandwichOff() ? undefined : s.run((h) => h.tc.onBeforeAgentStart(event, ctx))));
  pi.on("turn_end", (event, ctx) =>
    s.run(async (h) => { h.tc.onMessageEnd(event, ctx); h.tc.onTurnProgress(); h.fc.onTurnEnd(event, ctx); await h.m.updateStatusLine(ctx.cwd, ctx); }),
  );
  pi.on("after_provider_response", (event: any, ctx: any) =>
    !s.loaded() && isCleanProviderResponse(event) ? undefined : s.run((h) => h.m.handleProviderResponse(h.fc, event, ctx)),
  );
  s.bindReset();
  pi.registerCommand("thinking-budget", {
    description: THINKING_BUDGET_DESC,
    handler: (args, ctx) => s.run((h) => h.tc.handleCommand(args, ctx)).then(() => {}),
  });
}
