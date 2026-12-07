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
  FailoverController,
  FailoverDeps,
  FailoverTrigger,
  ModelRoutingConfig,
  QuotaGuardPolicy,
  QuotaGuardResult,
  QuotaUsage,
  ResolveFailoverOptions,
  RoutingFallback,
  RoutingTier,
  SandwichPhase,
  ThinkingController,
  ThinkingOptimizationResult,
} from "./lib/model-hub-commands";
import type { SolPiConfig } from "./lib/sol-pi-pricing-core";

export type {
  FailoverTrigger,
  ModelRoutingConfig,
  QuotaGuardPolicy,
  QuotaGuardResult,
  QuotaUsage,
  ResolveFailoverOptions,
  RoutingFallback,
  RoutingTier,
  SandwichPhase,
  ThinkingCapableModel,
  ThinkingLevel,
  ThinkingOptimizationResult,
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
const requireCommands = (): ModelHubCommandsModule =>
  (cachedCommands ??= require("./lib/model-hub-commands") as ModelHubCommandsModule);
const requireRolesCore = (): ModelRolesCoreModule =>
  (cachedRolesCore ??= require("./lib/model-roles-core") as ModelRolesCoreModule);

export const clampThinkingLevelDown = (...a: Parameters<ModelRolesCoreModule["clampThinkingLevelDown"]>): ThinkingLevel =>
  requireRolesCore().clampThinkingLevelDown(...a);
export const isThinkingLevelSupported = (...a: Parameters<ModelRolesCoreModule["isThinkingLevelSupported"]>): boolean =>
  requireRolesCore().isThinkingLevelSupported(...a);

// 1. Model Routing, Failover & Quota Guard (sync test delegators)
export const loadQuotaUsage = (env?: NodeJS.ProcessEnv, home?: string): QuotaUsage => requireCommands().loadQuotaUsage(env, home);
export const evaluateQuotaGuard = (policy: QuotaGuardPolicy | undefined, usage: QuotaUsage): QuotaGuardResult =>
  requireCommands().evaluateQuotaGuard(policy, usage);
export const buildQuotaAdvice = (r: QuotaGuardResult): string | undefined => requireCommands().buildQuotaAdvice(r);
export const splitModelRef = (ref: string): { provider: string; modelId: string } | undefined => requireCommands().splitModelRef(ref);
export const canonicalizeModelRef = (ref: string): string => requireCommands().canonicalizeModelRef(ref);
export const sameModelRef = (a: string | undefined, b: string | undefined): boolean => requireCommands().sameModelRef(a, b);
export const findRegistryModel = (...a: Parameters<ModelHubCommandsModule["findRegistryModel"]>): any =>
  requireCommands().findRegistryModel(...a);
export const resolveFailoverCandidates = (...a: Parameters<ModelHubCommandsModule["resolveFailoverCandidates"]>): string[] =>
  requireCommands().resolveFailoverCandidates(...a);
export const loadRoutingConfig = (): ModelRoutingConfig | undefined => requireCommands().loadRoutingConfig();
export const buildFailoverAdvice = (...a: Parameters<ModelHubCommandsModule["buildFailoverAdvice"]>) =>
  requireCommands().buildFailoverAdvice(...a);
export const classifyProviderFailure = (event: any) => requireCommands().classifyProviderFailure(event);

// 2. Thinking Budget & Status Line (sync test delegators)
export const isInvalidEffortErrorMessage = (message: unknown): boolean => requireCommands().isInvalidEffortErrorMessage(message);
export const inferSandwichPhase = (recentTools: string[], promptText?: string): SandwichPhase =>
  requireCommands().inferSandwichPhase(recentTools, promptText);
export const computeReasoningSandwichLevel = (phase: SandwichPhase, modelId: string): ThinkingLevel =>
  requireCommands().computeReasoningSandwichLevel(phase, modelId);
export const resolveModelFamilyGuidance = (modelId: string): { family: string; hint: string } =>
  requireCommands().resolveModelFamilyGuidance(modelId);
export const computeOptimalThinkingLevel = (...a: Parameters<ModelHubCommandsModule["computeOptimalThinkingLevel"]>): ThinkingOptimizationResult =>
  requireCommands().computeOptimalThinkingLevel(...a);
export const estimateTokenCostSavings = (baseTokens: number, cacheHitRatio: number) =>
  requireCommands().estimateTokenCostSavings(baseTokens, cacheHitRatio);
export const getActiveTierInfo = (modelId?: string): string => requireCommands().getActiveTierInfo(modelId);

// 3. Modular Registrars & Unified Hub Entry

const THINKING_BUDGET_DESC =
  "Inspect or override dynamic thinking budget (/thinking-budget [off|minimal|low|medium|high|xhigh|max|sandwich on|off|status])";

export function registerModelFailover(pi: ExtensionAPI, deps: FailoverDeps = {}) {
  let fcPromise: Promise<{ m: ModelHubCommandsModule; fc: FailoverController }> | undefined;
  const get = () =>
    (fcPromise ??= loadModelHubCommands()
      .then((m) => ({ m, fc: m.createFailoverController(pi, deps) }))
      .catch((e) => {
        fcPromise = undefined;
        throw e;
      }));

  pi.on("session_start", async () => {
    const { fc } = await get();
    fc.onSessionStart();
  });
  pi.on("turn_end", async (event, ctx) => {
    const { fc } = await get();
    fc.onTurnEnd(event, ctx);
  });
  pi.on("after_provider_response", async (event: any, ctx: any) => {
    const { m, fc } = await get();
    await m.handleProviderResponse(fc, event, ctx);
  });
  pi.on?.("session_shutdown", () => {
    fcPromise = undefined;
  });
}

export function registerThinkingBudget(pi: ExtensionAPI) {
  let tcPromise: Promise<ThinkingController> | undefined;
  const get = () =>
    (tcPromise ??= loadModelHubCommands()
      .then((m) => m.createThinkingController(pi))
      .catch((e) => {
        tcPromise = undefined;
        throw e;
      }));

  pi.on("session_start", async (_e, ctx) => (await get()).onSessionStart(ctx));
  pi.on("model_select", async (_e, ctx) => (await get()).onModelSelect(ctx));
  pi.on("thinking_level_select", async (e) => (await get()).onThinkingLevelSelect(e));
  pi.on("tool_result", async (e) => (await get()).onToolResult(e));
  pi.on("message_end", async (e, ctx) => (await get()).onMessageEnd(e, ctx));
  pi.on("turn_end", async () => (await get()).onTurnProgress());
  pi.on("before_agent_start", async (e, ctx) => (await get()).onBeforeAgentStart(e, ctx));
  pi.on?.("session_shutdown", () => {
    tcPromise = undefined;
  });
  pi.registerCommand("thinking-budget", {
    description: THINKING_BUDGET_DESC,
    handler: async (args, ctx) => (await get()).handleCommand(args, ctx),
  });
}

export default function (pi: ExtensionAPI) {
  let hubPromise:
    | Promise<{ m: ModelHubCommandsModule; fc: FailoverController; tc: ThinkingController }>
    | undefined;
  const get = () =>
    (hubPromise ??= loadModelHubCommands()
      .then((m) => ({
        m,
        fc: m.createFailoverController(pi),
        tc: m.createThinkingController(pi),
      }))
      .catch((e) => {
        hubPromise = undefined;
        throw e;
      }));

  pi.on("session_start", async (_event, ctx) => {
    const { m, fc, tc } = await get();
    fc.onSessionStart();
    tc.onSessionStart(ctx);
    await m.updateStatusLine(ctx.cwd, ctx);
  });

  pi.on("model_select", async (event, ctx) => {
    const { m, tc } = await get();
    tc.onModelSelect(ctx);
    await m.updateStatusLine(ctx.cwd, ctx, event.model);
  });

  pi.on("thinking_level_select", async (event) => (await get()).tc.onThinkingLevelSelect(event));
  pi.on("tool_result", async (event) => (await get()).tc.onToolResult(event));
  pi.on("before_agent_start", async (event, ctx) => (await get()).tc.onBeforeAgentStart(event, ctx));

  pi.on("turn_end", async (event, ctx) => {
    const { m, fc, tc } = await get();
    tc.onMessageEnd(event, ctx);
    tc.onTurnProgress();
    fc.onTurnEnd(event, ctx);
    await m.updateStatusLine(ctx.cwd, ctx);
  });

  pi.on("after_provider_response", async (event: any, ctx: any) => {
    const { m, fc } = await get();
    await m.handleProviderResponse(fc, event, ctx);
  });

  pi.on?.("session_shutdown", () => {
    hubPromise = undefined;
  });

  pi.registerCommand("thinking-budget", {
    description: THINKING_BUDGET_DESC,
    handler: async (args, ctx) => (await get()).tc.handleCommand(args, ctx),
  });
}
