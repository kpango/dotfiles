/**
 * Subagent Orchestration Extension for Pi
 *
 * Discovers specialized agents defined in ~/.pi/agent/agents/*.md and .pi/agents/*.md,
 * and enables single, parallel, and sequential chain delegation with isolated contexts.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AgentConfig, ModelResolutionContext } from "./lib/agent-discovery-core";
import type {
  AgentCategory,
  RunAgentOptions,
  SingleResult,
  SubagentCliArgsOptions,
  SubagentDetails,
  WorkflowStep,
} from "./lib/subagents-runner";

export type { AgentConfig, ModelResolutionContext } from "./lib/agent-discovery-core";

export type {
  AgentCategory,
  RunAgentOptions,
  SingleResult,
  SubagentCliArgsOptions,
  SubagentDetails,
  WorkflowStep,
};

export const CATEGORY_CONCURRENCY_LIMITS: Record<AgentCategory, number> = {
  coding: 3,
  research: 16,
  benchmark: 4,
  testing: 12,
  debugging: 4,
  review: 3,
  general: 6,
};

export const MAX_PARALLEL_TASKS = 100;
export const DEFAULT_CONCURRENCY = 6;
export const PER_TASK_OUTPUT_CAP = 64 * 1024;
export const DAG_HANDOFF_INLINE_CAP = 4096;
/** Max subagent recursion depth (2); enforced in lib/subagents-runner.ts via PI_SUBAGENT_DEPTH. */
export const MAX_SUBAGENT_RECURSION_DEPTH = 2;

export const ESSENTIAL_SUBAGENT_EXTENSIONS = [
  "security-gate.ts",
  "vald-guard.ts",
  "rtk-optimizer.ts",
  "hashline-edit.ts",
  "ttsr-guard.ts",
  "model-roles.ts",
] as const;

type AgentDiscoveryModule = typeof import("./lib/agent-discovery-core");
type SubagentsRunnerModule = typeof import("./lib/subagents-runner");
type PiTuiModule = typeof import("@earendil-works/pi-tui");
let runnerPromise: Promise<SubagentsRunnerModule> | undefined;
let cachedRunner: SubagentsRunnerModule | undefined;
const loadRunner = (): Promise<SubagentsRunnerModule> =>
  (runnerPromise ??= import("./lib/subagents-runner").then(
    (m) => {
      cachedRunner = m;
      return m;
    },
    (e) => {
      runnerPromise = undefined;
      throw e;
    },
  ));
const requireRunner = (): SubagentsRunnerModule =>
  (cachedRunner ??= require("./lib/subagents-runner") as SubagentsRunnerModule);
let cachedDiscovery: AgentDiscoveryModule | undefined;
const requireDiscovery = (): AgentDiscoveryModule =>
  (cachedDiscovery ??= require("./lib/agent-discovery-core") as AgentDiscoveryModule);
let cachedTui: PiTuiModule | undefined;
const requireTui = (): PiTuiModule => (cachedTui ??= require("@earendil-works/pi-tui") as PiTuiModule);

export const discoverAgents = (cwd: string): AgentConfig[] => requireDiscovery().discoverAgents(cwd);
export const loadAgentsFromDir = (dir: string, source: "user" | "project"): AgentConfig[] => requireDiscovery().loadAgentsFromDir(dir, source);
export const loadAgentsFromDirForTest = (dir: string, source: "user" | "project"): AgentConfig[] => requireDiscovery().loadAgentsFromDirForTest(dir, source);
export const mapToolNames = (rawTools: string | string[]): string[] => requireDiscovery().mapToolNames(rawTools);
export const resolveModelTier = (modelStr: string | undefined, ctx?: ModelResolutionContext): string | undefined => requireDiscovery().resolveModelTier(modelStr, ctx);
export const toChildCliModelArg = (model: string): string => requireDiscovery().toChildCliModelArg(model);

export const inferTaskCategory = (a: string, t = ""): AgentCategory => requireRunner().inferTaskCategory(a, t);
export const inferAgentFromTask = (t: string, c?: string, a?: AgentConfig[]): string => requireRunner().inferAgentFromTask(t, c, a);
export const checkSubagentSpawnDepth = (env: Record<string, string | undefined>, max = MAX_SUBAGENT_RECURSION_DEPTH): ReturnType<SubagentsRunnerModule["checkSubagentSpawnDepth"]> =>
  requireRunner().checkSubagentSpawnDepth(env, max);
export const resolveAgentTools = (a: string): string[] => requireRunner().resolveAgentTools(a);
export const calculateEffectiveConcurrency = (tasks: Array<{ agent: string; task: string }>): number => requireRunner().calculateEffectiveConcurrency(tasks);
export const makeFailedStepResult = (id: string, a: string, t: string, err: string, ms = 0): SingleResult => requireRunner().makeFailedStepResult(id, a, t, err, ms);
export const runTasksInParallelPool = async <T, R>(
  items: T[], concurrency: number, worker: (item: T, index: number) => Promise<R>,
  onProgress?: (done: number, total: number, res: R) => void, signal?: AbortSignal,
): Promise<R[]> => (await loadRunner()).runTasksInParallelPool(items, concurrency, worker, onProgress, signal);
export const buildSubagentCliArgs = (opts: SubagentCliArgsOptions): string[] => requireRunner().buildSubagentCliArgs(opts);
export const selectNextFailoverModel = (...a: Parameters<SubagentsRunnerModule["selectNextFailoverModel"]>): string | undefined =>
  requireRunner().selectNextFailoverModel(...a);
export const capTaskOutput = (a: string, out: string, cap = PER_TASK_OUTPUT_CAP): string => requireRunner().capTaskOutput(a, out, cap);
export const validateWorkflowDag = (steps: WorkflowStep[]): { valid: boolean; error?: string } => requireRunner().validateWorkflowDag(steps);
export const interpolateWorkflowTask = (t: string, deps: Array<{ id: string; output: string }>): string => requireRunner().interpolateWorkflowTask(t, deps);
export const detectConcurrentCodingSteps = (steps: WorkflowStep[]): Set<string> => requireRunner().detectConcurrentCodingSteps(steps);
export const formatBoundedDagHandoff = (id: string, out: string, cat: AgentCategory, cid: string): string => requireRunner().formatBoundedDagHandoff(id, out, cat, cid);
export const executeWorkflowDag = async (...a: Parameters<SubagentsRunnerModule["executeWorkflowDag"]>): Promise<{ results: SingleResult[]; allSucceeded: boolean }> =>
  (await loadRunner()).executeWorkflowDag(...a);

let cachedSubagentSchema: any;
function buildSubagentParamsSchema() {
  if (cachedSubagentSchema) return cachedSubagentSchema;
  const TaskItem = Type.Object({
    agent: Type.Optional(Type.String({ description: "Agent (auto)" })),
    task: Type.String({ description: "Prompt" }),
    ownsPaths: Type.Optional(Type.Array(Type.String(), { description: "Write globs" })),
    cwd: Type.Optional(Type.String({ description: "CWD" })),
  });
  const ChainItem = Type.Object({
    agent: Type.Optional(Type.String({ description: "Agent (auto)" })),
    task: Type.String({ description: "Prompt ({previous})" }),
    cwd: Type.Optional(Type.String({ description: "CWD" })),
  });
  const WorkflowStepSchema = Type.Object({
    id: Type.String({ description: "Step ID" }),
    agent: Type.Optional(Type.String({ description: "Agent (auto)" })),
    task: Type.String({ description: "Prompt ({<id>}, {<id>.output})" }),
    dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Deps" })),
    worktree: Type.Optional(Type.Boolean({ description: "Worktree" })),
    ownsPaths: Type.Optional(Type.Array(Type.String(), { description: "Write globs" })),
    cwd: Type.Optional(Type.String({ description: "CWD" })),
    model: Type.Optional(Type.String({ description: "Model" })),
    effort: Type.Optional(Type.String({ description: "Effort" })),
    retries: Type.Optional(Type.Number({ description: "Retries" })),
  });
  return (cachedSubagentSchema = Type.Object({
    agent: Type.Optional(Type.String({ description: "Agent (auto)" })),
    task: Type.Optional(Type.String({ description: "Task" })),
    tasks: Type.Optional(Type.Array(TaskItem, { description: "Parallel" })),
    chain: Type.Optional(Type.Array(ChainItem, { description: "Chain" })),
    workflow: Type.Optional(Type.Array(WorkflowStepSchema, { description: "DAG" })),
    cwd: Type.Optional(Type.String({ description: "CWD" })),
  }));
}

export default function (pi: ExtensionAPI) {
  const ctrls = new Set<AbortController>();

  pi.registerTool({
    name: "subagent",
    label: "Subagent Delegation",
    description:
      "Delegate: single, parallel, chain, or DAG.",
    parameters: buildSubagentParamsSchema(),

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const ctrl = new AbortController();
      ctrls.add(ctrl);
      const onAbort = () => ctrl.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) ctrl.abort(signal.reason);
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        return await (await loadRunner()).executeSubagentTool(params, ctrl.signal, onUpdate, ctx);
      } finally {
        signal?.removeEventListener("abort", onAbort);
        ctrls.delete(ctrl);
      }
    },

    renderCall(args: { workflow?: unknown[]; chain?: unknown[]; tasks?: unknown[]; agent?: string; task?: string }, theme) {
      const { Text } = requireTui();
      if (args.workflow) {
        return new Text(theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", `workflow (${args.workflow.length} DAG steps)`), 0, 0);
      }
      if (args.chain) {
        return new Text(theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", `chain (${args.chain.length} steps)`), 0, 0);
      }
      if (args.tasks) {
        return new Text(theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", `parallel (${args.tasks.length} tasks)`), 0, 0);
      }
      return new Text(
        theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", args.agent || "") + "\n  " + theme.fg("dim", args.task || ""),
        0,
        0,
      );
    },

    renderResult(result, { expanded }, theme) {
      const { Container, Text } = requireTui();
      const details = result.details as SubagentDetails | undefined;
      const container = new Container();

      if (!details || details.results.length === 0) {
        const txt = result.content[0]?.type === "text" ? result.content[0].text : "(no output)";
        container.addChild(new Text(txt, 0, 0));
        return container;
      }

      for (const r of details.results) {
        const icon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
        const header = `${icon} ${theme.bold(r.agent)} (${r.agentSource})${r.model ? theme.fg("muted", ` [${r.model}]`) : ""}`;
        container.addChild(new Text(header, 0, 0));

        const bodyText = r.stdout.trim() || r.stderr.trim() || "(no output)";
        if (expanded || r.exitCode !== 0) {
          container.addChild(new Text(theme.fg("toolOutput", bodyText), 0, 0));
        } else {
          const preview = bodyText.split("\n").slice(0, 4).join("\n");
          container.addChild(new Text(theme.fg("toolOutput", preview), 0, 0));
        }
      }
      return container;
    },
  });

  pi.on?.("session_shutdown", () => {
    for (const c of ctrls) c.abort();
    ctrls.clear();
  });

  pi.registerCommand("agent-list", {
    description: "List all available specialized subagents",
    handler: async (_args, ctx) => (await loadRunner()).handleAgentListCommand(ctx),
  });

  pi.registerCommand("agent", {
    description: "Delegate a task to a specialized agent (/agent [name|auto] <task>)",
    handler: async (args, ctx) => (await loadRunner()).handleAgentCommand(pi, args, ctx),
  });

  pi.registerCommand("workflow", {
    description: "Manage and inspect autonomous multi-agent workflows (/workflow [status|cleanup])",
    handler: async (args, ctx) => (await loadRunner()).handleWorkflowCommand(args, ctx),
  });
}
