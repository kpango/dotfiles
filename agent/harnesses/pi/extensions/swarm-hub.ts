/** SWARM Hub Extension for Pi 1.7.0 */

import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  BlackboardStream,
  CoordinatorEngine,
  PeerHandoffController,
  SharedExecutionState,
  StigmergyBoard,
  SubagentMesh,
} from "./lib/subagent-mesh-core";
import type {
  FixPlanSummary,
  FixPlanTask,
  MeshRuntimeState,
  MeshToolResult,
  RelayEventType,
  RelayMessage,
  RelaySessionInfo,
  SwarmGateOptions,
  SwarmSessionState,
} from "./lib/swarm-hub-runtime";

export * from "./lib/daemon-session-core";
export * from "./lib/subagent-mesh-core";
export type { FixPlanSummary, FixPlanTask, MeshToolResult, RelayEventType, RelayMessage, RelaySessionInfo, SwarmGateOptions };

type RT = typeof import("./lib/swarm-hub-runtime");
let cachedRuntime: RT | undefined;
let runtimePromise: Promise<RT> | undefined;
const L = (): Promise<RT> =>
  cachedRuntime
    ? Promise.resolve(cachedRuntime)
    : (runtimePromise ??= import("./lib/swarm-hub-runtime").then((m) => ((cachedRuntime = m), m), (e) => { runtimePromise = undefined; throw e; }));
const R = (): RT => (cachedRuntime ??= require("./lib/swarm-hub-runtime") as RT);

export const RESERVED_DELIMITERS = /[ \t\r\n|\[\]]/;
export const getRelayDir = (): string => path.join(os.homedir(), ".pi", "agent", "relay");
export const computeSwarmGateStatus = (findings: Array<{ severity: string }>, consensusApproved: boolean, options?: SwarmGateOptions) =>
  R().computeSwarmGateStatus(findings, consensusApproved, options);
export const parseFixPlan = (content: string): FixPlanSummary => R().parseFixPlan(content);
export const getWorktreeList = (cwd: string): string[] => R().getWorktreeList(cwd);
export const renderDashboardText = (summary: FixPlanSummary, worktrees: string[]): string => R().renderDashboardText(summary, worktrees);
export const formatRelayMessage = (event: RelayEventType, fields: Record<string, string>): string => R().formatRelayMessage(event, fields);
export const parseRelayMessage = (line: string): RelayMessage | null => R().parseRelayMessage(line);
export const isPidAlive = (pid: number): boolean => R().isPidAlive(pid);
export const registerActiveSession = (relayDir: string, session: RelaySessionInfo, ttlSeconds = 300, pruneDeadPids = false): void =>
  R().registerActiveSession(relayDir, session, ttlSeconds, pruneDeadPids);
export const unregisterActiveSession = (relayDir: string, sessionId: string): void => R().unregisterActiveSession(relayDir, sessionId);
export const findSiblingSessions = (
  relayDir: string,
  targetRepo: string,
  currentSessionId?: string,
  ttlSeconds = 300,
  pruneDeadPids = false,
): RelaySessionInfo[] => R().findSiblingSessions(relayDir, targetRepo, currentSessionId, ttlSeconds, pruneDeadPids);
export const appendRelayEvent = (relayDir: string, eventMsg: string): void => R().appendRelayEvent(relayDir, eventMsg);
export const readRecentRelayEvents = (relayDir: string, targetRepo: string, sinceMs = 600000): RelayMessage[] =>
  R().readRecentRelayEvents(relayDir, targetRepo, sinceMs);

export const globalMesh = new SubagentMesh();
export const globalCoordinator = new CoordinatorEngine();
export const globalStigmergy = new StigmergyBoard();
export const activeControllers = new Map<string, PeerHandoffController>();
export const activeStreams = new Map<string, BlackboardStream>();
export const activeSharedStates = new Map<string, SharedExecutionState>();

const meshRuntimeState: MeshRuntimeState = {
  globalMesh,
  globalCoordinator,
  globalStigmergy,
  activeControllers,
  activeStreams,
  activeSharedStates,
};

export const getOrCreateSharedState = (correlationId: string, baseDir?: string): SharedExecutionState =>
  R().getOrCreateSharedState(meshRuntimeState, correlationId, baseDir);
export const getOrCreateStream = (correlationId: string, basePath?: string): BlackboardStream =>
  R().getOrCreateStream(meshRuntimeState, correlationId, basePath);
export const getOrCreateController = (correlationId: string): PeerHandoffController =>
  R().getOrCreateController(meshRuntimeState, correlationId);
export const setupMeshSubscriptions = (): void => { void L().then((rt) => rt.setupMeshSubscriptions(meshRuntimeState)).catch(() => {}); };
export const executeMeshPublish = async (args: any, ctx?: any): Promise<MeshToolResult> => (await L()).executeMeshPublish(meshRuntimeState, args, ctx);
export const executeMeshQuery = async (args: any): Promise<MeshToolResult> => (await L()).executeMeshQuery(meshRuntimeState, args);
export const executeMeshDagCheck = async (args: any) => (await L()).executeMeshDagCheck(meshRuntimeState, args);
export const executeMeshStale = async (args: any): Promise<MeshToolResult> => (await L()).executeMeshStale(meshRuntimeState, args);
export const executeMeshConfidence = async (args: any): Promise<MeshToolResult> => (await L()).executeMeshConfidence(args);
export const executeMeshHandoff = async (args: any): Promise<MeshToolResult> => (await L()).executeMeshHandoff(meshRuntimeState, args);

const stringEnum = <const T extends readonly string[]>(values: T, opts?: Record<string, unknown>) =>
  Type.Unsafe<T[number]>({ ...opts, type: "string", enum: [...values] });
const TOPICS = stringEnum(["spec", "draft", "critique", "verification", "blocker"]);

const RelayMessageParams = Type.Object({
  action: stringEnum(["list_siblings", "broadcast", "check_conflicts"]),
  event: Type.Optional(stringEnum(["init", "precommit-check", "handoff", "gate-done"])),
  fields: Type.Optional(Type.Record(Type.String(), Type.String())),
});

const MeshPublishParams = Type.Object({
  topic: TOPICS,
  correlationId: Type.String({ description: "Corr ID" }),
  payload: Type.Any({ description: "JSON payload" }),
  sender: Type.Optional(Type.Any({ description: "{id,role,model?}|str" })),
  confidence: Type.Optional(Type.Any({ description: "Confidence" })),
  recipient: Type.Optional(Type.String({ description: "Target ID or *" })),
  parentMessageId: Type.Optional(Type.String({ description: "Parent ID (DAG)" })),
  evidence: Type.Optional(Type.Any({ description: "Evidence" })),
});

const MeshQueryParams = Type.Object({
  correlationId: Type.String({ description: "Corr ID" }),
  topic: Type.Optional(TOPICS),
  limit: Type.Optional(Type.Number({ description: "Max (20)" })),
});

const MeshConfidenceParams = Type.Object({
  prior: Type.Optional(Type.Number({ description: "Log-odds prior" })),
  makerModelFamily: Type.Optional(Type.String({ description: "Maker family (CIG)" })),
  toolEvidence: Type.Optional(Type.Any({ description: "Evidence" })),
  peerReviews: Type.Optional(Type.Array(Type.Any(), { description: "Approvals" })),
  critiques: Type.Optional(Type.Array(Type.Any(), { description: "Critiques" })),
});

const MeshHandoffParams = Type.Object({
  correlationId: Type.String({ description: "Corr ID" }),
  action: stringEnum(["submit_draft", "receive_critiques", "receive_verification", "remediate", "get_state"]),
  draft: Type.Optional(Type.Any()),
  critiques: Type.Optional(Type.Array(Type.Any())),
  verification: Type.Optional(Type.Any()),
});

const DaemonSpawnParams = Type.Object({
  objective: Type.String({ description: "Daemon prompt" }),
  model: Type.Optional(Type.String({ description: "Model/tier" })),
});

export default function (pi: ExtensionAPI) {
  const makeSessionId = () => `pi-${process.pid}-${Date.now()}`;
  const sessionState: SwarmSessionState = {
    sessionId: makeSessionId(),
    heartbeatRegistered: false,
  };
  let sessionGen = 0;

  pi.on("session_start", async (_event, ctx) => {
    if (process.env.PI_SUBAGENT === "1") return;
    const gen = ++sessionGen;
    const rt = await L();
    if (gen !== sessionGen) return;
    rt.startSwarmSession(sessionState, meshRuntimeState, ctx);
  });

  pi.on("session_before_switch", async () => {
    sessionGen++;
    sessionState.sessionId = makeSessionId();
  });

  pi.on("session_shutdown", async () => {
    sessionGen++;
    if (cachedRuntime) {
      cachedRuntime.stopSwarmSession(sessionState, activeStreams);
    } else {
      if (sessionState.pruneTimer) {
        clearTimeout(sessionState.pruneTimer);
        sessionState.pruneTimer = undefined;
      }
      if (sessionState.heartbeatInterval) {
        clearInterval(sessionState.heartbeatInterval);
        sessionState.heartbeatInterval = undefined;
      }
      for (const stream of activeStreams.values()) {
        try {
          stream.close();
        } catch {}
      }
      activeStreams.clear();
    }
    sessionState.heartbeatRegistered = false;
    activeControllers.clear();
    activeSharedStates.clear();
  });

  registerSwarmOrchestrator(pi);

  pi.registerCommand("swarm-dashboard", {
    description: "Display visual progress dashboard for the active SWARM mission",
    handler: async (_args, ctx) => (await L()).runSwarmDashboardCommand(ctx),
  });

  pi.registerCommand("relay", {
    description: "Inspect active sibling sessions or broadcast swarm-relay messages (/relay [list|check|broadcast])",
    handler: async (args, ctx) => (await L()).runRelayCommand(args, ctx, getRelayDir(), sessionState.sessionId),
  });

  pi.registerTool({
    name: "relay_message",
    label: "Swarm Relay",
    exposure: "deferred",
    description: "Send/read cross-session relay msgs.",
    parameters: RelayMessageParams,
    async execute(id: any, params: any, _s: any, _u: any, ctx: any) {
      return (await L()).execRelayMessageTool(id, params, ctx, getRelayDir(), sessionState.sessionId);
    },
  });

  pi.registerTool({
    name: "mesh_publish",
    label: "Mesh Publish",
    exposure: "deferred",
    description: "Publish to subagent blackboard.",
    parameters: MeshPublishParams,
    async execute(_id: string, params: any, _s: any, _u: any, ctx: any) {
      return executeMeshPublish(params, ctx);
    },
  });

  pi.registerTool({
    name: "mesh_query",
    label: "Mesh Query",
    exposure: "deferred",
    description: "Query blackboard and causal DAG.",
    parameters: MeshQueryParams,
    async execute(_id: string, params: any) {
      return executeMeshQuery(params);
    },
  });

  pi.registerTool({
    name: "mesh_confidence",
    label: "Mesh Confidence",
    exposure: "deferred",
    description: "Compute Bayesian confidence score.",
    parameters: MeshConfidenceParams,
    async execute(_id: string, params: any) {
      return executeMeshConfidence(params);
    },
  });

  pi.registerTool({
    name: "mesh_handoff",
    label: "Mesh Handoff",
    exposure: "deferred",
    description: "Drive peer handoff lifecycle.",
    parameters: MeshHandoffParams,
    async execute(_id: string, params: any) {
      return executeMeshHandoff(params);
    },
  });

  pi.registerCommand("mesh", {
    description: "Inspect subagent mesh (/mesh [status|dag|stale|stream|topology|signals|reset] [args])",
    handler: async (args, ctx) => (await L()).runMeshCommand(meshRuntimeState, args, ctx),
  });

  pi.registerTool({
    name: "daemon_spawn",
    exposure: "deferred",
    label: "Spawn Daemon Process",
    description: "Spawn background daemon.",
    parameters: DaemonSpawnParams,
    async execute(_id, params, _s, _u, ctx) {
      return (await L()).execDaemonSpawn(params, ctx);
    },
  });

  pi.registerCommand("daemon", {
    description: "Manage background daemon sessions (/daemon [spawn <prompt>|list|kill <id>|status <id>])",
    handler: async (args, ctx) => (await L()).runDaemonCommand(args, ctx),
  });
}

export function registerSwarmOrchestrator(pi: ExtensionAPI) {
  pi.registerCommand("swarm", {
    description:
      "SWARM unified entry: /swarm [--auto|--loop|--graph|--architect|--evolve|--gate|--memory|--relay <goal>] [--every <interval> <task>] [--until <condition> <task>] [--stop] [status|verify|gate|cleanup]",
    handler: async (args, ctx) => (await L()).runSwarmCommand(pi, args, ctx),
  });
}
