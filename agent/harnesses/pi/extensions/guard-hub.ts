/** Guard Hub Extension for Pi 1.7.0 — ordered guardrail & execution-loop pipeline. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { LoopControllerRegistry, type LoopMode } from "./lib/loop-controller-core";
import { LoopGuardTracker, normalizeTargetPath } from "./lib/loop-guard-core";
import { contextTokensFromUsage, extractWrittenPath, extractWrittenPaths } from "./lib/sol-pi-pricing-core";
import type { AgentConfigLike, GrantConsumeResult, PlanModeMutableState, SettleMutableState, SpawnSpec, StopVerifyDecision, StopVerifyResult } from "./lib/guard-hub-runtime";

export type { AgentConfigLike, GrantConsumeResult, SpawnSpec, StopVerifyDecision, StopVerifyResult, TodoItem } from "./lib/guard-hub-runtime";

type GuardRuntimeModule = typeof import("./lib/guard-hub-runtime");
let cachedRuntime: GuardRuntimeModule | undefined;
let runtimePromise: Promise<GuardRuntimeModule> | undefined;
const L = (): Promise<GuardRuntimeModule> =>
  cachedRuntime
    ? Promise.resolve(cachedRuntime)
    : (runtimePromise ??= import("./lib/guard-hub-runtime").then(
        (m) => ((cachedRuntime = m), m),
        (err) => { runtimePromise = undefined; throw err; },
      ));
const R = (): GuardRuntimeModule => (cachedRuntime ??= require("./lib/guard-hub-runtime") as GuardRuntimeModule);

const GoalLoopParams = Type.Object({
  condition: Type.String({ description: "exit:0|contains:ok|regex:..." }),
  prompt: Type.String({ description: "Prompt" }),
  maxIterations: Type.Optional(Type.Integer({ description: "Max (<=10)" })),
  fresh: Type.Optional(Type.Boolean({ description: "Fresh per iter (Ralph)" })),
});

const CancelGoalLoopParams = Type.Object({
  loopId: Type.Optional(Type.String({ description: "Loop ID" })),
  reason: Type.Optional(Type.String({ description: "Reason" })),
});

export * from "./lib/loop-controller-core";
export * from "./lib/loop-guard-core";
export { extractWrittenPath, extractWrittenPaths };

export const disabledTools = new Set<string>();
export const PLAN_MODE_DISABLED_TOOLS = new Set<string>(["edit", "write", "ast_edit"]);

export const isToolEnabled = (s: Set<string>, t: string): boolean => R().isToolEnabled(s, t);
export const setToolState = (s: Set<string>, t: string, on: boolean): void => R().setToolState(s, t, on);
export const setReadOnlyMode = (s: Set<string>, ro: boolean): void => R().setReadOnlyMode(s, ro);
export const isSafeCommand = (cmd: string): boolean => R().isSafeCommand(cmd);
export const isFableModel = (m: string | undefined | null): boolean => R().isFableModel(m);
export const extractFableSpotMarker = (t: string | undefined | null): string | null => R().extractFableSpotMarker(t);
export const collectSpawnSpecs = (i: Record<string, unknown>): SpawnSpec[] => R().collectSpawnSpecs(i);
export const resolveSpawnModel = (s: SpawnSpec, a: AgentConfigLike[]): string | undefined => R().resolveSpawnModel(s, a);
export const consumeFableGrant = (d: string, tid: string, env?: Record<string, string>): GrantConsumeResult => R().consumeFableGrant(d, tid, env);

export const globalLoopRegistry = new LoopControllerRegistry();
const intervalTimers = new Map<string, any>();
const intervalIterations = new Map<string, number>();

export function runningControllers(mode: LoopMode) {
  return globalLoopRegistry.listLoops().filter((s) => s.status === "RUNNING" && s.mode === mode)
    .map((s) => globalLoopRegistry.getController(s.id)).filter((c): c is NonNullable<typeof c> => Boolean(c));
}

export function stopIntervalLoops(): void {
  for (const timer of intervalTimers.values()) clearInterval(timer);
  intervalTimers.clear();
  intervalIterations.clear();
  for (const ctrl of runningControllers("interval")) ctrl.stop();
}

export function stopGoalLoops(): number {
  let count = 0;
  for (const ctrl of runningControllers("goal")) { ctrl.stop(); count++; }
  return count;
}

const loopRuntimeHost = { registry: globalLoopRegistry, intervalTimers, intervalIterations, runningControllers, stopIntervalLoops, stopGoalLoops };

export const handleIntervalLoopCommand = async (pi: any, args: string | undefined, ctx: any): Promise<void> => (await L()).runIntervalLoopCommand(pi, args, ctx, loopRuntimeHost);
export const handleUntilLoopCommand = async (pi: any, args: string | undefined, ctx: any): Promise<void> => (await L()).runUntilLoopCommand(pi, args, ctx, loopRuntimeHost);
export const parseGitStatusPaths = (out: string, root: string): string[] => R().parseGitStatusPaths(out, root);
export const computeVerifyTargets = (ed: Iterable<string>, ch: Iterable<string>): string[] => R().computeVerifyTargets(ed, ch);
export const resolveMaxAttempts = (raw: string | undefined): number => R().resolveMaxAttempts(raw);
export const decideStopVerify = (e: string, att: number, max: number): StopVerifyDecision => R().decideStopVerify(e, att, max);
export const runStopVerify = (d: string, root: string, tgts: string[]): StopVerifyResult => R().runStopVerify(d, root, tgts);
export const registerPlanMode = (pi: ExtensionAPI): void => R().registerPlanMode(pi);
export const handleBtwCommand = async (args: string | undefined, ctx: any, timeoutOrOpts: number | { timeoutMs?: number; completeSimple?: (...a: any[]) => Promise<any> } = 30_000): Promise<void> => (await L()).handleBtwCommand(args, ctx, timeoutOrOpts);
export const pushTurnAdvisory = (q: string[], note: string, max = 8): boolean => R().pushTurnAdvisory(q, note, max);
export const drainTurnAdvisories = (q: string[]): string[] => R().drainTurnAdvisories(q);

export default function (pi: ExtensionAPI): void {
  let tracker: LoopGuardTracker | undefined;
  const getTracker = (): LoopGuardTracker =>
    (tracker ??= new LoopGuardTracker({ turnBudget: ((n) => (Number.isFinite(n) ? n : 40))(Number.parseInt(process.env.PI_TURN_BUDGET || "40", 10)) }));
  let guardTurns = 0;
  let turnToolOutputs: string[] = [];
  let turnLastExitCode: number | undefined;
  const edited = new Set<string>();
  const pendingTurnAdvisories: string[] = [];
  const settleState: SettleMutableState = { stopAttempts: 0, waivedKey: "" };
  const planState: PlanModeMutableState = { enabled: false, executing: false, todos: [], toolsBeforePlanMode: undefined, lastInjectedPlanContent: "" };

  const resetSessionState = (full: boolean) => {
    tracker?.reset();
    guardTurns = 0;
    turnToolOutputs = [];
    turnLastExitCode = undefined;
    edited.clear();
    pendingTurnAdvisories.length = 0;
    settleState.stopAttempts = 0;
    settleState.waivedKey = "";
    planState.lastInjectedPlanContent = "";
    if (full) {
      disabledTools.clear();
      Object.assign(planState, { enabled: false, executing: false, todos: [], toolsBeforePlanMode: undefined });
    }
  };
  const stopAndReset = () => {
    stopIntervalLoops();
    stopGoalLoops();
    resetSessionState(true);
  };

  const regCmd = (name: string, description: string, fn: (rt: GuardRuntimeModule, args: string | undefined, ctx: any) => unknown) =>
    pi.registerCommand(name, { description, handler: async (args, ctx) => { await fn(await L(), args, ctx); } });

  pi.registerFlag("plan-mode", { description: "Start in plan mode (read-only exploration)", type: "boolean", default: false });
  regCmd("plan-mode", "Toggle plan mode (read-only exploration and structured execution)", (rt, _a, ctx) => rt.togglePlanMode(pi, planState, ctx));
  regCmd("todos", "Show current plan todo checklist", (rt, _a, ctx) => rt.runTodosCommand(planState, ctx));
  pi.registerShortcut(Key.ctrlAlt("p"), { description: "Toggle plan mode", handler: async (ctx) => (await L()).togglePlanMode(pi, planState, ctx) });

  pi.on("session_start", (_event, ctx) => {
    resetSessionState(false);
    const hasEntry = ctx.sessionManager.getEntries().some((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === "plan-mode");
    if (pi.getFlag("plan-mode") === true || hasEntry || planState.enabled || (planState.executing && planState.todos.length > 0)) {
      return L().then((rt) => rt.handlePlanSessionStart(pi, planState, ctx));
    }
    ctx.ui.setStatus("plan-mode", undefined);
    ctx.ui.setWidget("plan-todos", undefined);
  });

  pi.on("session_before_switch", stopAndReset);
  pi.on("session_before_fork", stopAndReset);
  pi.on("session_shutdown", () => {
    stopAndReset();
    tracker = undefined;
  });

  pi.on("tool_call", (event, ctx) => {
    if (!event) return;
    if (disabledTools.has(String(event.toolName || "").toLowerCase())) {
      const msg = `🚫 Tool '${event.toolName}' is currently disabled in this session. Run \`/tool-toggle ${event.toolName} on\` to re-enable.`;
      ctx.ui.notify(msg, "warning");
      return { block: true, reason: msg };
    }
    const needLoop = tracker?.getCircuitState() === "OPEN" || event.toolName === "edit" || event.toolName === "write" || event.toolName === "ast_edit";
    if (!planState.enabled && event.toolName !== "subagent" && !needLoop) return;
    return (async () => {
      try {
        if (planState.enabled) {
          const planBlock = (await L()).checkPlanToolCall(planState, event);
          if (planBlock) return planBlock;
        }
        if (event.toolName === "subagent") {
          const fableBlock = await (await L()).checkFableSubagentCall(event, ctx);
          if (fableBlock) return fableBlock;
        }
        if (needLoop) return (await L()).checkLoopGuardToolCall(getTracker(), event, ctx);
      } catch (err) {
        return { block: true, reason: `Guard runtime error (fail-closed): ${err instanceof Error ? err.message : String(err)}` };
      }
    })();
  });

  pi.on("before_agent_start", () => {
    if (!planState.enabled && !(planState.executing && planState.todos.length > 0) && pendingTurnAdvisories.length === 0) {
      planState.lastInjectedPlanContent = "";
      return undefined;
    }
    return L().then((rt) => rt.handleBeforeAgentStart(planState, pendingTurnAdvisories));
  });

  pi.on("tool_result", (event: any, ctx: any) => {
    if (!event) return;
    const t = getTracker();
    if (!event.isError && event.toolName === "read" && pendingTurnAdvisories.length === 0 && runningControllers("goal").length === 0) {
      const inp = (event.input || {}) as { path?: unknown; file_path?: unknown };
      const raw = typeof inp.path === "string" ? inp.path : typeof inp.file_path === "string" ? inp.file_path : "";
      const abs = raw ? normalizeTargetPath(raw, ctx?.cwd || process.cwd()) : undefined;
      if (abs) t.recordRead(abs);
      t.recordToolOutcome({ toolName: event.toolName, path: abs }, false);
      return;
    }
    return L().then((rt) =>
      rt.handleToolResult(event, ctx, { tracker: t, edited, pendingTurnAdvisories, runningControllers, turnToolOutputs, setExitCode: (code) => { turnLastExitCode = code; } }),
    );
  });

  pi.on("turn_end", (event: any, ctx: any) => {
    guardTurns++;
    const t = getTracker();
    const note = t.checkTurnBudget(guardTurns);
    const usageTokens = contextTokensFromUsage(event?.message?.usage);
    const contextWindow = Number(ctx?.model?.contextWindow || 180_000);
    const rotNote = t.checkContextRot(usageTokens, contextWindow > 0 ? contextWindow : 180_000);
    const activeGoalLoops = runningControllers("goal");
    const outs = turnToolOutputs;
    const code = turnLastExitCode;
    turnToolOutputs = [];
    turnLastExitCode = undefined;
    if (note || rotNote || (planState.executing && planState.todos.length > 0) || activeGoalLoops.length > 0) {
      return L().then((rt) =>
        rt.handleTurnEnd(pi, ctx, event, { note, rotNote, pendingTurnAdvisories, planState, activeGoalLoops, turnToolOutputs: outs, turnLastExitCode: code }),
      );
    }
  });

  pi.on("agent_end", (event, ctx) => {
    if (!(planState.executing && planState.todos.length > 0) && !(planState.enabled && ctx.hasUI)) return;
    return L().then((rt) => rt.handlePlanAgentEnd(pi, planState, event, ctx));
  });

  pi.on("agent_before_settle", (event, ctx) => {
    if (process.env.PI_STOP_VERIFY_BLOCK === "0") return;
    if (event?.outcome === "aborted" || event?.outcome === "error") return;
    if (edited.size === 0) return;
    return L().then((rt) => rt.runBeforeSettleVerify(ctx, edited, settleState));
  });

  regCmd("tool-toggle", "Manage tool availability (/tool-toggle [toolName] [on|off])", (rt, args, ctx) => rt.runToolToggleCommand(args, ctx, disabledTools, rt.isToolEnabled, rt.setToolState));
  regCmd("readonly", "Toggle read-only safety mode (/readonly [on|off])", (rt, args, ctx) => rt.runReadOnlyCommand(args, ctx, disabledTools, rt.setReadOnlyMode));
  regCmd("env-context", "Inspect workspace git branch, dirty count, and installed toolchains", (rt, _a, ctx) => rt.runEnvContextCommand(ctx));
  regCmd("loop-guard", "Show or reset loop-guard Read-Guard, Doom-Loop circuit breaker, and Turn-Budget state (/loop-guard [reset])", (rt, args, ctx) => rt.runLoopGuardCommand(args, ctx, getTracker(), guardTurns, pendingTurnAdvisories));
  regCmd("btw", "Ask a lightweight read-only side question without polluting the session transcript or KV-cache", (rt, args, ctx) => rt.handleBtwCommand(args, ctx));
  regCmd("interval-loop", "Periodic execution (/interval-loop <interval> <prompt> | stop | status)", (rt, args, ctx) => rt.runIntervalLoopCommand(pi, args, ctx, loopRuntimeHost));
  regCmd("until-loop", "Goal-driven loop (/until-loop [--fresh] <condition> <prompt> | abort | status)", (rt, args, ctx) => rt.runUntilLoopCommand(pi, args, ctx, loopRuntimeHost));

  pi.registerTool({
    name: "goal_loop",
    exposure: "deferred",
    label: "Goal Loop",
    description: "Start goal-driven loop.",
    parameters: GoalLoopParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return (await L()).execGoalLoop(pi, params, ctx, globalLoopRegistry);
    },
  });

  pi.registerTool({
    name: "cancel_goal_loop",
    exposure: "deferred",
    label: "Cancel Goal Loop",
    description: "Cancel goal loop(s).",
    parameters: CancelGoalLoopParams,
    async execute(_toolCallId, params): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }> {
      return (await L()).execCancelGoalLoop(params, globalLoopRegistry, stopGoalLoops);
    },
  });
}
