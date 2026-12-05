/**
 * Cold-split runtime helpers for swarm-hub.ts.
 *
 * Loaded lazily on demand for /swarm, /swarm-dashboard, /relay, /mesh, /daemon
 * command execution and relay/mesh/daemon tool executors.
 */

import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { writeFileAtomic } from "./fs-atomic";
import {
  checkDaemonLiveness,
  type DaemonSessionRecord,
  emitMeshProgress,
  getDaemonDetails,
  getDefaultDaemonDir,
  listActiveDaemons,
  spawnDaemonProcess,
  terminateDaemonProcess,
} from "./daemon-session-core";
import {
  BlackboardStream,
  calculateConfidence,
  type ConfidenceScore,
  type CoordinatorEngine,
  createMeshMessage,
  type CritiquePayload,
  DEFAULT_PRIOR_LOG_ODDS,
  detectStalledHandoffsMessages,
  type DraftPayload,
  GATE_CONFIDENCE_THRESHOLD,
  inferModelFamily,
  MESH_EXECUTION_STATE_SCHEMA,
  type MeshMessage,
  type MeshSender,
  type ObjectiveVerificationEvidence,
  parsePositiveIntArg,
  PeerHandoffController,
  pruneStaleBlackboardFiles,
  sanitizeDraftPayload,
  selectSelfOrganizingTopology,
  SharedExecutionState,
  type StigmergyBoard,
  type SubagentMesh,
  type SubagentTopic,
  suggestRoleForSignal,
  traceTaintedSubgraph,
  validateCausalDagMessages,
  type VerificationPayload,
} from "./subagent-mesh-core";

export interface SwarmGateOptions {
  allHeuristic?: boolean;
  anyHeuristic?: boolean;
}

export function computeSwarmGateStatus(
  findings: Array<{ severity: string }>,
  consensusApproved: boolean,
  options?: SwarmGateOptions,
): { overallPass: boolean; header: string; preScreenOnly?: boolean } {
  const blockers = findings.filter((f) => f.severity === "blocker").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;
  const notes = findings.filter((f) => f.severity === "note").length;
  if (options?.allHeuristic) {
    const header =
      blockers > 0
        ? "\uD83D\uDEAB **SWARM PHASE 5 GATE: REJECTED (Remediation Required)**"
        : "\u26A0\uFE0F **SWARM PHASE 5 GATE: PRE-SCREEN ONLY (Heuristic regex check passed — NOT GATE_READY; independent 3-model consensus required)**";
    return { overallPass: false, header, preScreenOnly: true };
  }
  if (options?.anyHeuristic) {
    const header =
      blockers > 0 || !consensusApproved
        ? "\uD83D\uDEAB **SWARM PHASE 5 GATE: REJECTED (Remediation Required)**"
        : "\u26A0\uFE0F **SWARM PHASE 5 GATE: PROVISIONAL (Contains heuristic fallback votes — NOT GATE_READY)**";
    return { overallPass: false, header, preScreenOnly: true };
  }
  const overallPass = blockers === 0 && consensusApproved;
  let header: string;
  if (!overallPass) {
    header = "\uD83D\uDEAB **SWARM PHASE 5 GATE: REJECTED (Remediation Required)**";
  } else if (warnings > 0) {
    header = `\uD83C\uDFC1 **SWARM PHASE 5 GATE: APPROVED (${warnings} advisory warning${warnings === 1 ? "" : "s"} to verify, 3/3 Unanimous Consensus)**`;
  } else if (notes > 0) {
    header = `\uD83C\uDFC1 **SWARM PHASE 5 GATE: APPROVED (${notes} advisory note${notes === 1 ? "" : "s"}, 3/3 Unanimous Consensus)**`;
  } else {
    header = "\uD83C\uDFC1 **SWARM PHASE 5 GATE: APPROVED (All 8 Lenses Clean & 3/3 Unanimous Consensus)**";
  }
  return { overallPass, header };
}

export interface FixPlanTask {
  title: string;
  completed: boolean;
  raw: string;
}

export interface FixPlanSummary {
  missionTitle?: string;
  totalTasks: number;
  completedTasks: number;
  tasks: FixPlanTask[];
  currentPhase?: string;
}

export function parseFixPlan(content: string): FixPlanSummary {
  const tasks: FixPlanTask[] = [];
  let missionTitle: string | undefined;
  let currentPhase: string | undefined;
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!missionTitle && trimmed.startsWith("# ")) missionTitle = trimmed.substring(2).trim();
    if ((trimmed.startsWith("## ") || trimmed.startsWith("### ")) && /phase|step/i.test(trimmed)) {
      currentPhase = trimmed.replace(/^#+\s*/, "");
    }
    const checkMatch = trimmed.match(/^[-*]\s*\[([ xX])\]\s*(.*)$/);
    if (checkMatch) {
      tasks.push({ title: checkMatch[2].trim(), completed: checkMatch[1].toLowerCase() === "x", raw: trimmed });
    }
  }
  return { missionTitle, totalTasks: tasks.length, completedTasks: tasks.filter((t) => t.completed).length, tasks, currentPhase };
}

export function getWorktreeList(cwd: string): string[] {
  try {
    const out = execSync("git worktree list --porcelain", { cwd, encoding: "utf-8" });
    return out
      .split("\n")
      .filter((l) => l.startsWith("worktree "))
      .map((l) => l.substring(9).trim());
  } catch {
    return [];
  }
}

export function renderDashboardText(summary: FixPlanSummary, worktrees: string[]): string {
  let out = "📊 **SWARM Mission Progress Dashboard**\n\n";
  if (summary.missionTitle) out += `🎯 **Objective**: ${summary.missionTitle}\n`;
  if (summary.currentPhase) out += `🔄 **Phase**: \`${summary.currentPhase}\`\n`;
  const pct = summary.totalTasks > 0 ? Math.round((summary.completedTasks / summary.totalTasks) * 100) : 0;
  const barLen = 20;
  const filled = Math.max(0, Math.min(barLen, Math.round((pct / 100) * barLen)));
  out += `\n**Progress**: [${"█".repeat(filled) + "░".repeat(barLen - filled)}] ${pct}% (${summary.completedTasks}/${summary.totalTasks} tasks)\n\n`;
  if (summary.tasks.length > 0) {
    out += `**Task Queue**:\n`;
    for (const t of summary.tasks.slice(0, 10)) out += `  ${t.completed ? "✅" : "⏳"} ${t.title}\n`;
    if (summary.tasks.length > 10) out += `  ... and ${summary.tasks.length - 10} more tasks\n`;
    out += "\n";
  } else {
    out += `*No checklist tasks found in @fix_plan.md*\n\n`;
  }
  out += `**Active Git Worktrees** (${worktrees.length}):\n`;
  for (const wt of worktrees) out += `  📁 \`${wt}\`\n`;
  return out.trim();
}

export type RelayEventType = "init" | "precommit-check" | "handoff" | "gate-done";

export interface RelayMessage {
  event: RelayEventType;
  fields: Record<string, string>;
  raw: string;
}

export interface RelaySessionInfo {
  sessionId: string;
  pid: number;
  repo: string;
  mission: string;
  scale?: string;
  updatedAt: number;
}

export const RESERVED_DELIMITERS = /[ \t\r\n|\[\]]/;

export function formatRelayMessage(event: RelayEventType, fields: Record<string, string>): string {
  const allowedEvents: RelayEventType[] = ["init", "precommit-check", "handoff", "gate-done"];
  if (!allowedEvents.includes(event)) throw new Error(`Invalid swarm-relay event type: ${event}`);
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (RESERVED_DELIMITERS.test(k) || RESERVED_DELIMITERS.test(v)) {
      throw new Error(`swarm-relay: field '${k}=${v}' contains reserved delimiter (whitespace/newline/|/[])`);
    }
    parts.push(`${k}=${v}`);
  }
  if (parts.length === 0) throw new Error("swarm-relay: at least one key=value field required");
  return `[swarm-relay:${event}] ${parts.join(" ")}`;
}

export function parseRelayMessage(line: string): RelayMessage | null {
  const trimmed = line.trim();
  const match = trimmed.match(/^\[swarm-relay:(init|precommit-check|handoff|gate-done)\](.*)$/);
  if (!match) return null;
  const event = match[1] as RelayEventType;
  const rawFields = match[2].trim();
  const fields: Record<string, string> = {};
  if (rawFields) {
    for (const token of rawFields.split(/\s+/)) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) fields[token.slice(0, eqIdx)] = token.slice(eqIdx + 1);
    }
  }
  return { event, fields, raw: trimmed };
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

const MAX_RELAY_SESSIONS = 200;
export const RELAY_LOG_MAX_BYTES = 1_048_576;
const RELAY_LOG_KEEP_LINES = 2000;
const ADVISORY_LOCK_DEFAULT_TIMEOUT_MS = 3000;
const ADVISORY_LOCK_DEFAULT_STALE_MS = 15_000;
const SLEEP_WAIT_BUFFER = typeof SharedArrayBuffer !== "undefined" ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSyncMs(ms: number): void {
  const clamped = Math.max(1, Math.min(50, Math.floor(ms)));
  if (SLEEP_WAIT_BUFFER) {
    Atomics.wait(SLEEP_WAIT_BUFFER, 0, 0, clamped);
    return;
  }
  const deadline = Date.now() + clamped;
  while (Date.now() < deadline) {
    // Fallback spin when SharedArrayBuffer is unavailable
  }
}

function isLockFileStale(lockPath: string, staleMs: number): boolean {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(lockPath);
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isFile()) return true;
  const ageMs = Date.now() - st.mtimeMs;
  try {
    const raw = fs.readFileSync(lockPath, "utf-8").trim();
    if (raw) {
      const lines = raw.split(/\r?\n/);
      const pid = Number(lines[0]);
      if (Number.isInteger(pid) && pid > 0) {
        if (!isPidAlive(pid)) return true;
        const ts = lines.length > 1 ? Number(lines[1]) : st.mtimeMs;
        const effectiveAge = Number.isFinite(ts) ? Date.now() - ts : ageMs;
        return effectiveAge > staleMs;
      }
      return ageMs > staleMs;
    }
    // Empty lockfile may still be between openSync("wx") and writeSync()
    return ageMs > Math.min(staleMs, 2000);
  } catch {
    return ageMs > staleMs;
  }
}

export function withAdvisoryLockSync<T>(
  lockPath: string,
  fn: () => T,
  options?: { timeoutMs?: number; staleMs?: number; bestEffort?: boolean },
): T | undefined {
  const timeoutMs = options?.timeoutMs ?? ADVISORY_LOCK_DEFAULT_TIMEOUT_MS;
  const staleMs = options?.staleMs ?? ADVISORY_LOCK_DEFAULT_STALE_MS;
  const deadline = Date.now() + timeoutMs;
  let backoffMs = 1;
  let lockIno: number | undefined;
  let acquired = false;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        lockIno = fs.fstatSync(fd).ino;
        fs.writeSync(fd, `${process.pid}\n${Date.now()}\n`);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      if (isLockFileStale(lockPath, staleMs)) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Another waiter may have already removed the stale lock
        }
        continue;
      }
      if (Date.now() >= deadline) {
        if (options?.bestEffort) return undefined;
        throw new Error(`Timed out waiting for advisory lock: ${lockPath}`);
      }
      sleepSyncMs(backoffMs);
      backoffMs = Math.min(25, backoffMs * 2);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        if (lockIno === undefined || fs.lstatSync(lockPath).ino === lockIno) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // Lock already removed
      }
    }
  }
}

export function isSameOrRelatedRepo(repoA: string, repoB: string): boolean {
  if (!repoA || !repoB) return false;
  const normA = path.resolve(repoA);
  const normB = path.resolve(repoB);
  if (normA === normB) return true;
  const prefixA = normA.endsWith(path.sep) ? normA : normA + path.sep;
  const prefixB = normB.endsWith(path.sep) ? normB : normB + path.sep;
  return normB.startsWith(prefixA) || normA.startsWith(prefixB);
}

function readValidRelaySessions(registryFile: string): RelaySessionInfo[] {
  if (!fs.existsSync(registryFile)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(registryFile, "utf-8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s: any): s is RelaySessionInfo =>
        Boolean(s) &&
        typeof s === "object" &&
        typeof s.sessionId === "string" &&
        typeof s.repo === "string" &&
        typeof s.updatedAt === "number" &&
        Number.isFinite(s.updatedAt),
    );
  } catch {
    return [];
  }
}

export function registerActiveSession(
  relayDir: string,
  session: RelaySessionInfo,
  ttlSeconds = 300,
  pruneDeadPids = false,
): void {
  fs.mkdirSync(relayDir, { recursive: true });
  const registryFile = path.join(relayDir, "active-sessions.json");
  withAdvisoryLockSync(`${registryFile}.lock`, () => {
    const now = Date.now();
    let sessions = readValidRelaySessions(registryFile).filter(
      (s) =>
        now - s.updatedAt < ttlSeconds * 1000 &&
        s.sessionId !== session.sessionId &&
        (!pruneDeadPids || isPidAlive(s.pid)),
    );
    sessions.push({ ...session, updatedAt: now });
    if (sessions.length > MAX_RELAY_SESSIONS) {
      sessions = sessions.slice(-MAX_RELAY_SESSIONS);
    }
    writeFileAtomic(registryFile, JSON.stringify(sessions, null, 2));
  });
}

export function unregisterActiveSession(relayDir: string, sessionId: string): void {
  const registryFile = path.join(relayDir, "active-sessions.json");
  if (!fs.existsSync(registryFile)) return;
  try {
    withAdvisoryLockSync(`${registryFile}.lock`, () => {
      if (!fs.existsSync(registryFile)) return;
      const sessions = readValidRelaySessions(registryFile);
      const next = sessions.filter((s) => s.sessionId !== sessionId);
      if (next.length !== sessions.length) writeFileAtomic(registryFile, JSON.stringify(next, null, 2));
    });
  } catch {
    // ignore malformed registry
  }
}

export function findSiblingSessions(
  relayDir: string,
  targetRepo: string,
  currentSessionId?: string,
  ttlSeconds = 300,
  pruneDeadPids = false,
): RelaySessionInfo[] {
  const registryFile = path.join(relayDir, "active-sessions.json");
  if (!fs.existsSync(registryFile)) return [];
  try {
    const sessions = readValidRelaySessions(registryFile);
    const now = Date.now();
    return sessions.filter((s) => {
      if (currentSessionId && s.sessionId === currentSessionId) return false;
      if (now - s.updatedAt > ttlSeconds * 1000) return false;
      if (pruneDeadPids && !isPidAlive(s.pid)) return false;
      return isSameOrRelatedRepo(s.repo, targetRepo);
    });
  } catch {
    return [];
  }
}

export function appendRelayEvent(relayDir: string, eventMsg: string): void {
  fs.mkdirSync(relayDir, { recursive: true });
  const logFile = path.join(relayDir, "events.log");
  fs.appendFileSync(logFile, `${Date.now()}\t${eventMsg}\n`, "utf-8");
  try {
    if (fs.statSync(logFile).size > RELAY_LOG_MAX_BYTES) {
      withAdvisoryLockSync(
        `${logFile}.lock`,
        () => {
          if (fs.existsSync(logFile) && fs.statSync(logFile).size > RELAY_LOG_MAX_BYTES) {
            const lines = fs.readFileSync(logFile, "utf-8").split("\n").filter(Boolean);
            writeFileAtomic(logFile, lines.slice(-RELAY_LOG_KEEP_LINES).join("\n") + "\n");
          }
        },
        { bestEffort: true },
      );
    }
  } catch {
    // rotation is best-effort
  }
}

export function readRecentRelayEvents(
  relayDir: string,
  targetRepo: string,
  sinceMs = 600000,
  maxBytes = RELAY_LOG_MAX_BYTES,
): RelayMessage[] {
  const logFile = path.join(relayDir, "events.log");
  let fd: number;
  try {
    fd = fs.openSync(logFile, "r");
  } catch {
    return [];
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return [];
    const effectiveMaxBytes =
      Number.isFinite(maxBytes) && maxBytes >= RELAY_LOG_MAX_BYTES
        ? Math.floor(maxBytes)
        : RELAY_LOG_MAX_BYTES;
    const offset = stat.size > effectiveMaxBytes ? stat.size - effectiveMaxBytes : 0;
    const length = stat.size - offset;
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const bytesRead = fs.readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    let slice = buf.subarray(0, totalRead);
    if (offset > 0) {
      // Align to the first newline byte before UTF-8 decoding so a truncated
      // leading line (or split multibyte character) is cleanly discarded.
      const firstNl = slice.indexOf(0x0a);
      if (firstNl === -1) return [];
      slice = slice.subarray(firstNl + 1);
    }
    const text = slice.toString("utf-8");
    const now = Date.now();
    const results: RelayMessage[] = [];
    let pos = 0;
    while (pos < text.length) {
      const nlIdx = text.indexOf("\n", pos);
      const end = nlIdx === -1 ? text.length : nlIdx;
      if (end > pos) {
        const line = text.slice(pos, end);
        const tabIdx = line.indexOf("\t");
        if (tabIdx !== -1) {
          const timestamp = parseInt(line.slice(0, tabIdx), 10);
          if (!Number.isNaN(timestamp) && now - timestamp <= sinceMs) {
            const parsed = parseRelayMessage(line.slice(tabIdx + 1));
            if (parsed) {
              const repo = parsed.fields["repo"] || parsed.fields["from-repo"] || "";
              if (!repo || isSameOrRelatedRepo(repo, targetRepo)) {
                results.push(parsed);
              }
            }
          }
        }
      }
      pos = nlIdx === -1 ? text.length : nlIdx + 1;
    }
    return results;
  } catch {
    return [];
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

export interface MeshRuntimeState {
  globalMesh: SubagentMesh;
  globalCoordinator: CoordinatorEngine;
  globalStigmergy: StigmergyBoard;
  activeControllers: Map<string, PeerHandoffController>;
  activeStreams: Map<string, BlackboardStream>;
  activeSharedStates: Map<string, SharedExecutionState>;
}

export interface MeshToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  details: Record<string, unknown>;
}

const MAX_ACTIVE_CORRELATIONS = 200;
const STALE_TAIL_READ_BYTES = 16 * 1024;
const streamTailCache = new Map<string, { offset: number; messages: MeshMessage[] }>();
const lastCoordinatorResults = new Map<string, { accepted: boolean; duplicate: boolean; reason?: string }>();
interface MeshAnalysisCacheEntry {
  offset: number;
  count: number;
  lastMsgId: string;
  taintedIds: Set<string>;
  taintedMessageIds: string[];
  dagValid: boolean;
  danglingParents: string[];
  cycles: string[];
}
const meshAnalysisCache = new Map<string, MeshAnalysisCacheEntry>();
interface StaleScanCacheEntry {
  mtimeMs: number;
  size: number;
  corrId: string;
  lastTopic: string;
  lastActivity: number;
  messageCount: number;
  isFullScan: boolean;
}
const staleScanCache = new Map<string, StaleScanCacheEntry>();
let meshAnalysisCacheHits = 0;
let meshAnalysisCacheMisses = 0;
let stigmergyLoadedFromDir: string | undefined;
let subscriptionsInitialized = false;

export function getMeshAnalysisCacheStats(): { hits: number; misses: number; size: number } {
  return { hits: meshAnalysisCacheHits, misses: meshAnalysisCacheMisses, size: meshAnalysisCache.size };
}

export function getBoundedMap<K, V>(map: Map<K, V>, key: K): V | undefined {
  if (!map.has(key)) return undefined;
  const value = map.get(key)!;
  map.delete(key);
  map.set(key, value);
  return value;
}

export function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries = MAX_ACTIVE_CORRELATIONS): void {
  if (maxEntries <= 0) return;
  if (map.has(key)) {
    map.delete(key);
  } else {
    while (map.size >= maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

function getDefaultBlackboardDir(): string {
  return path.join(os.homedir(), ".pi", "agent", "relay", "blackboard");
}

function getStreamBaseDir(state: MeshRuntimeState, correlationId: string): string {
  const existing = getBoundedMap(state.activeStreams, correlationId);
  if (existing) return path.dirname(existing.getFilePath());
  return getDefaultBlackboardDir();
}

export function getOrCreateSharedState(state: MeshRuntimeState, correlationId: string, baseDir?: string): SharedExecutionState {
  let st = getBoundedMap(state.activeSharedStates, correlationId);
  if (!st) {
    const filePath = path.join(baseDir ?? getStreamBaseDir(state, correlationId), `${correlationId}.state.json`);
    st = SharedExecutionState.loadFromDisk(filePath, MESH_EXECUTION_STATE_SCHEMA, { status: "INIT", attempt: 1 });
    setBoundedMap(state.activeSharedStates, correlationId, st);
  }
  return st;
}

export function getOrCreateStream(state: MeshRuntimeState, correlationId: string, basePath?: string): BlackboardStream {
  let stream = getBoundedMap(state.activeStreams, correlationId);
  if (!stream) {
    const dir = basePath ?? getDefaultBlackboardDir();
    stream = new BlackboardStream({ basePath: dir, correlationId });
    setBoundedMap(state.activeStreams, correlationId, stream);
  }
  return stream;
}

export function getOrCreateController(state: MeshRuntimeState, correlationId: string): PeerHandoffController {
  let ctrl = getBoundedMap(state.activeControllers, correlationId);
  if (!ctrl) {
    ctrl = new PeerHandoffController({
      correlationId,
      onGateReady: async (verdict) => {
        const stream = getOrCreateStream(state, correlationId);
        const gateReadyMsg = createMeshMessage({
          topic: "verification",
          sender: { id: "coordinator", role: "coordinator" },
          correlationId,
          recipient: "*",
          payload: { taskSlug: verdict.taskSlug ?? "task", status: "GATE_READY", verdict: "PASS", confidence: 1.0 },
          evidence: verdict.evidence,
        });
        state.globalMesh.publish(gateReadyMsg);
        await stream.append(gateReadyMsg);
      },
    });
    setBoundedMap(state.activeControllers, correlationId, ctrl);
  }
  return ctrl;
}

function getSharedStateFilePath(state: MeshRuntimeState, correlationId: string, baseDir?: string): string {
  return path.join(baseDir ?? getStreamBaseDir(state, correlationId), `${correlationId}.state.json`);
}

function getStigmergyFilePath(baseDir?: string): string {
  return path.join(baseDir ?? getDefaultBlackboardDir(), "stigmergy.json");
}

function ensureStigmergyLoaded(state: MeshRuntimeState, baseDir?: string): void {
  const dir = baseDir ?? getDefaultBlackboardDir();
  if (stigmergyLoadedFromDir === dir) return;
  stigmergyLoadedFromDir = dir;
  state.globalStigmergy.loadFromDisk(getStigmergyFilePath(dir));
}

async function readStreamIncrementalWithMeta(
  _state: MeshRuntimeState,
  stream: BlackboardStream,
): Promise<{ offset: number; messages: MeshMessage[] }> {
  const filePath = stream.getFilePath();
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    streamTailCache.delete(filePath);
    meshAnalysisCache.delete(filePath);
    return { offset: 0, messages: [] };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    streamTailCache.delete(filePath);
    meshAnalysisCache.delete(filePath);
    return { offset: 0, messages: [] };
  }
  const prev = getBoundedMap(streamTailCache, filePath);
  const { messages: delta, nextOffset } = await stream.readSince(prev?.offset ?? 0);
  if (!prev || nextOffset < prev.offset) {
    const initial = nextOffset < (prev?.offset ?? 0) ? await stream.readSince(0) : { messages: delta, nextOffset };
    const entry = { offset: initial.nextOffset, messages: initial.messages };
    setBoundedMap(streamTailCache, filePath, entry);
    return entry;
  }
  const all = delta.length > 0 ? [...prev.messages, ...delta] : prev.messages;
  const entry = { offset: nextOffset, messages: all };
  setBoundedMap(streamTailCache, filePath, entry);
  return entry;
}

async function readStreamIncremental(state: MeshRuntimeState, stream: BlackboardStream): Promise<MeshMessage[]> {
  return (await readStreamIncrementalWithMeta(state, stream)).messages;
}

function getMemoizedMeshAnalysis(filePath: string, offset: number, allMsgs: MeshMessage[]): MeshAnalysisCacheEntry {
  const count = allMsgs.length;
  const lastMsgId = count > 0 ? allMsgs[count - 1].id : "";
  const cached = getBoundedMap(meshAnalysisCache, filePath);
  if (cached && cached.offset === offset && cached.count === count && cached.lastMsgId === lastMsgId) {
    meshAnalysisCacheHits++;
    return cached;
  }
  meshAnalysisCacheMisses++;
  const blockerSeeds = allMsgs
    .filter(
      (m) =>
        m.topic === "blocker" ||
        (m.topic === "critique" && (m.payload as CritiquePayload | undefined)?.severity === "blocker"),
    )
    .map((m) => m.id);
  const { taintedIds } = traceTaintedSubgraph(allMsgs, blockerSeeds);
  const integrity = validateCausalDagMessages(allMsgs);
  const entry: MeshAnalysisCacheEntry = {
    offset,
    count,
    lastMsgId,
    taintedIds,
    taintedMessageIds: Array.from(taintedIds),
    dagValid: integrity.valid,
    danglingParents: integrity.danglingParents.slice(0, 10),
    cycles: integrity.cycles.slice(0, 10),
  };
  setBoundedMap(meshAnalysisCache, filePath, entry);
  return entry;
}

function syncMessageToSharedState(state: MeshRuntimeState, msg: MeshMessage, baseDir?: string): SharedExecutionState {
  const dir = baseDir ?? getStreamBaseDir(state, msg.correlationId);
  const st = getOrCreateSharedState(state, msg.correlationId, dir);
  const patch: Record<string, any> = { lastMessageId: msg.id };
  if (msg.confidence?.score !== undefined) {
    patch.confidence = msg.confidence.score;
  }
  ensureStigmergyLoaded(state, dir);
  let stigmergyChanged = false;
  if (msg.topic === "draft") {
    patch.status = "VERIFYING";
    const draft = msg.payload as DraftPayload | undefined;
    if (Array.isArray(draft?.filesModified) && draft.filesModified.length > 0) {
      patch.modifiedFiles = draft.filesModified;
      state.globalStigmergy.emit("patch_ready", draft.filesModified[0], msg.sender.id, draft.summary, msg.timestamp);
      stigmergyChanged = true;
    }
  } else if (msg.topic === "critique") {
    const c = msg.payload as CritiquePayload | undefined;
    if (c?.severity === "blocker") {
      patch.status = "REMEDIATING";
      patch.openBlockers = [msg.id];
      state.globalStigmergy.emit("blocker", c.targetMessageId || msg.correlationId, msg.sender.id, c.objection, msg.timestamp);
      stigmergyChanged = true;
    } else if (c?.severity === "warning") {
      patch.openWarnings = [msg.id];
    }
  } else if (msg.topic === "blocker") {
    patch.status = "REMEDIATING";
    patch.openBlockers = [msg.id];
    state.globalStigmergy.emit("blocker", msg.correlationId, msg.sender.id, (msg.payload as any)?.reason, msg.timestamp);
    stigmergyChanged = true;
  } else if (msg.topic === "verification") {
    const v = msg.payload as VerificationPayload & { status?: string };
    const isGate =
      v?.status === "GATE_READY" ||
      (v?.verdict === "PASS" && (msg.confidence?.score ?? 0) >= GATE_CONFIDENCE_THRESHOLD);
    patch.status = isGate ? "GATE_READY" : "REMEDIATING";
    if (!isGate && v?.verdict === "FAIL") {
      state.globalStigmergy.emit("failing_test", v.taskSlug || msg.correlationId, msg.sender.id, undefined, msg.timestamp);
      stigmergyChanged = true;
    }
  }
  const beforeJson = JSON.stringify(st.get());
  st.apply(patch);
  const afterJson = JSON.stringify(st.get());
  const stateFilePath = getSharedStateFilePath(state, msg.correlationId, dir);
  const stateChanged = afterJson !== beforeJson || !fs.existsSync(stateFilePath);
  try {
    if (stateChanged) {
      st.persistToDisk(stateFilePath);
    }
    if (stigmergyChanged) {
      state.globalStigmergy.persistToDisk(getStigmergyFilePath(dir), msg.timestamp);
    }
  } catch {
    // Best-effort disk persistence; never break in-memory mesh state.
  }
  return st;
}

export function setupMeshSubscriptions(state: MeshRuntimeState): void {
  if (subscriptionsInitialized) return;
  subscriptionsInitialized = true;
  const topics: SubagentTopic[] = ["spec", "draft", "critique", "verification", "blocker"];
  for (const topic of topics) {
    state.globalMesh.subscribe(topic, async (msg: MeshMessage) => {
      const procResult = state.globalCoordinator.processMessage(msg);
      setBoundedMap(lastCoordinatorResults, msg.id, procResult, 1000);
      syncMessageToSharedState(state, msg);
      const ctrl = getOrCreateController(state, msg.correlationId);
      if (msg.topic === "draft") {
        const draftPayload = msg.payload as DraftPayload;
        const makerFamily = draftPayload?.makerModelFamily ?? inferModelFamily(msg.sender?.model ?? draftPayload?.authorModel);
        if (makerFamily) ctrl.setMakerModelFamily(makerFamily);
        ctrl.submitDraft(draftPayload, msg.evidence);
      } else if (msg.topic === "critique") {
        ctrl.receiveCritiques([msg.payload as CritiquePayload]);
      } else if (msg.topic === "verification") {
        const payload = msg.payload as any;
        if (payload?.status !== "GATE_READY" && msg.sender.role !== "coordinator") {
          const verifPayload: VerificationPayload = {
            ...payload,
            evaluatorModel: payload?.evaluatorModel ?? msg.sender?.model ?? "",
          };
          const res = ctrl.receiveVerification(verifPayload);
          if (res.state === "GATE_READY") {
            const gateReadyMsg = createMeshMessage({
              topic: "verification",
              sender: { id: "coordinator", role: "coordinator" },
              correlationId: msg.correlationId,
              recipient: "*",
              parentMessageId: msg.id,
              payload: { taskSlug: payload?.taskSlug ?? "task", status: "GATE_READY", verdict: "PASS", confidence: 1.0 },
              evidence: payload?.evidence ?? msg.evidence,
            });
            state.globalMesh.publish(gateReadyMsg);
            await getOrCreateStream(state, msg.correlationId).append(gateReadyMsg);
          }
        }
      }
    });
  }
}

export async function executeMeshPublish(state: MeshRuntimeState, args: any, _ctx?: any): Promise<MeshToolResult> {
  setupMeshSubscriptions(state);
  try {
    const stream = getOrCreateStream(state, args.correlationId);
    const streamDir = path.dirname(stream.getFilePath());
    let sender: MeshSender;
    if (typeof args.sender === "string") sender = { id: args.sender, role: "worker" };
    else if (args.sender && typeof args.sender === "object") {
      sender = { id: args.sender.id ?? "pi-user", role: args.sender.role ?? "operator", model: args.sender.model };
    } else sender = { id: "pi-user", role: "operator" };

    let payload = args.payload;
    if (args.topic === "draft" && payload && typeof payload === "object") {
      payload = sanitizeDraftPayload(payload as Record<string, unknown>);
    }

    let confidence: ConfidenceScore | undefined;
    if (typeof args.confidence === "number") {
      confidence = {
        score: args.confidence,
        value: args.confidence,
        prior: DEFAULT_PRIOR_LOG_ODDS,
        toolDelta: 0,
        toolWeight: 0,
        peerDelta: 0,
        peerWeight: 0,
        dissentDelta: 0,
        dissentPenalty: 0,
        sycophancyDiscount: 0,
      };
    } else if (args.confidence && typeof args.confidence === "object") {
      confidence = args.confidence as ConfidenceScore;
    }

    const msg = createMeshMessage({
      topic: args.topic as SubagentTopic,
      sender,
      correlationId: args.correlationId,
      recipient: args.recipient ?? "*",
      parentMessageId: args.parentMessageId ?? null,
      payload,
      confidence,
      evidence: args.evidence as ObjectiveVerificationEvidence,
    });
    state.globalMesh.publish(msg);
    await stream.append(msg);
    const subProc = lastCoordinatorResults.get(msg.id);
    if (subProc) lastCoordinatorResults.delete(msg.id);
    const procResult = subProc ?? state.globalCoordinator.processMessage(msg);
    const sharedState = subProc
      ? getOrCreateSharedState(state, msg.correlationId, streamDir)
      : syncMessageToSharedState(state, msg, streamDir);
    const publishData = {
      published: true,
      messageId: msg.id,
      accepted: procResult.accepted,
      duplicate: procResult.duplicate,
      sender: msg.sender,
      confidence: msg.confidence?.score,
      sharedState: sharedState.get(),
      stateFootprint: sharedState.footprint(),
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(publishData, null, 2) }], details: publishData };
  } catch (err: any) {
    return { content: [{ type: "text" as const, text: `Error publishing to mesh: ${err.message}` }], isError: true, details: { error: err.message } };
  }
}

async function readBlackboardTailMessages(
  filePath: string,
  fileSize: number,
  maxBytes = STALE_TAIL_READ_BYTES,
): Promise<{ isFullFile: boolean; messages: MeshMessage[] }> {
  const start = Math.max(0, fileSize - maxBytes);
  const len = fileSize - start;
  const fh = await fs.promises.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(len);
    let totalRead = 0;
    while (totalRead < len) {
      const { bytesRead } = await fh.read(buf, totalRead, len - totalRead, start + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    let slice = buf.subarray(0, totalRead);
    if (start > 0) {
      const firstNl = slice.indexOf(0x0a);
      if (firstNl < 0) return { isFullFile: false, messages: [] };
      slice = slice.subarray(firstNl + 1);
    }
    const messages: MeshMessage[] = [];
    const text = slice.toString("utf-8");
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && typeof parsed.id === "string" && typeof parsed.topic === "string" && typeof parsed.timestamp === "number") {
          messages.push(parsed as MeshMessage);
        }
      } catch {
        // skip malformed line
      }
    }
    return { isFullFile: start === 0, messages };
  } finally {
    await fh.close();
  }
}

export async function executeMeshQuery(state: MeshRuntimeState, args: any): Promise<MeshToolResult> {
  try {
    const stream = getOrCreateStream(state, args.correlationId);
    const filePath = stream.getFilePath();
    const streamDir = path.dirname(filePath);
    const { offset, messages: allMsgs } = await readStreamIncrementalWithMeta(state, stream);
    const analysis = getMemoizedMeshAnalysis(filePath, offset, allMsgs);
    const sharedState = getOrCreateSharedState(state, args.correlationId, streamDir);
    if (analysis.taintedIds.size > 0) {
      const currentTainted = sharedState.get().taintedIds as unknown[] | undefined;
      const nextTainted = analysis.taintedMessageIds;
      const sameTainted =
        Array.isArray(currentTainted) &&
        currentTainted.length === nextTainted.length &&
        currentTainted.every((id, idx) => id === nextTainted[idx]);
      if (!sameTainted) {
        sharedState.apply({ taintedIds: nextTainted });
        try {
          sharedState.persistToDisk(getSharedStateFilePath(state, args.correlationId, streamDir));
        } catch {}
      }
    }

    const sinceMessageId =
      typeof args.sinceMessageId === "string" && args.sinceMessageId.length > 0 ? args.sinceMessageId : undefined;
    const deltaOnly = args.deltaOnly === true;

    let baseMsgs = allMsgs;
    let sinceFound = false;
    if (sinceMessageId) {
      const idx = allMsgs.findIndex((m) => m.id === sinceMessageId);
      if (idx !== -1) {
        sinceFound = true;
        baseMsgs = allMsgs.slice(idx + 1);
      }
    }

    let msgs = baseMsgs;
    if (args.excludeTainted) msgs = msgs.filter((m) => !analysis.taintedIds.has(m.id));
    if (args.topic) msgs = msgs.filter((m) => m.topic === args.topic);
    const recent = msgs.slice(-(args.limit ?? 20));
    const latestMessageId = allMsgs.length > 0 ? allMsgs[allMsgs.length - 1].id : null;

    if (deltaOnly) {
      const currentState = sharedState.get();
      const stateUnchanged = Boolean(sinceFound && currentState.lastMessageId === sinceMessageId && recent.length === 0);
      const compactState = stateUnchanged
        ? { unchanged: true, lastMessageId: currentState.lastMessageId }
        : {
            status: currentState.status,
            attempt: currentState.attempt,
            lastMessageId: currentState.lastMessageId,
            ...(currentState.confidence !== undefined ? { confidence: currentState.confidence } : {}),
            ...(Array.isArray(currentState.modifiedFiles) && currentState.modifiedFiles.length > 0
              ? { modifiedFiles: currentState.modifiedFiles }
              : {}),
            ...(Array.isArray(currentState.openBlockers) && currentState.openBlockers.length > 0
              ? { openBlockers: currentState.openBlockers }
              : {}),
            ...(Array.isArray(currentState.openWarnings) && currentState.openWarnings.length > 0
              ? { openWarnings: currentState.openWarnings }
              : {}),
            ...(Array.isArray(currentState.taintedIds) && currentState.taintedIds.length > 0
              ? { taintedIds: currentState.taintedIds }
              : {}),
          };
      const deltaData: Record<string, unknown> = {
        deltaOnly: true,
        total: msgs.length,
        returned: recent.length,
        ...(sinceMessageId ? { sinceMessageId, sinceMessageIdFound: sinceFound } : {}),
        latestMessageId,
        dagValid: analysis.dagValid,
        taintedCount: analysis.taintedMessageIds.length,
        stateChanged: !stateUnchanged,
        stateDelta: compactState,
        messages: recent,
      };
      if (analysis.danglingParents.length > 0) deltaData.danglingParents = [...analysis.danglingParents];
      if (analysis.cycles.length > 0) deltaData.cycles = [...analysis.cycles];
      return { content: [{ type: "text" as const, text: JSON.stringify(deltaData) }], details: deltaData };
    }

    const queryData: Record<string, unknown> = {
      total: msgs.length,
      returned: recent.length,
      ...(sinceMessageId ? { sinceMessageId, sinceMessageIdFound: sinceFound, latestMessageId } : {}),
      dagValid: analysis.dagValid,
      danglingParents: [...analysis.danglingParents],
      cycles: [...analysis.cycles],
      taintedMessageIds: [...analysis.taintedMessageIds],
      sharedState: sharedState.get(),
      messages: recent,
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(queryData, null, 2) }], details: queryData };
  } catch (err: any) {
    return { content: [{ type: "text" as const, text: `Error querying mesh: ${err.message}` }], isError: true, details: { error: err.message } };
  }
}

export async function executeMeshDagCheck(state: MeshRuntimeState, args: any) {
  try {
    const msgs = await getOrCreateStream(state, args.correlationId).readAll();
    const integrity = validateCausalDagMessages(msgs);
    const text = integrity.valid
      ? `Causal DAG valid: ${msgs.length} messages, no dangling parents, no cycles.`
      : `Causal DAG issues (${msgs.length} messages):\n` +
        `  danglingParents (${integrity.danglingParents.length}): ${integrity.danglingParents.slice(0, 10).join("; ") || "-"}\n` +
        `  cycles (${integrity.cycles.length}): ${integrity.cycles.slice(0, 10).join("; ") || "-"}`;
    return { content: [{ type: "text" as const, text }] };
  } catch (err: any) {
    return { content: [{ type: "text" as const, text: `Error checking mesh DAG: ${err.message}` }] };
  }
}

export async function executeMeshStale(state: MeshRuntimeState, args: any): Promise<MeshToolResult> {
  try {
    const staleMs = parsePositiveIntArg(args.staleMs, 300_000);
    const now = Date.now();
    const byCorr = new Map<string, MeshMessage[]>();
    for (const [, stream] of state.activeStreams) {
      for (const m of await readStreamIncremental(state, stream)) {
        if (!byCorr.has(m.correlationId)) byCorr.set(m.correlationId, []);
        byCorr.get(m.correlationId)!.push(m);
      }
    }
    const stalledFromCache: Array<{ correlationId: string; lastActivity: number; ageMs: number; messageCount: number }> = [];
    const blackboardDir = args.basePath ?? getDefaultBlackboardDir();
    if (fs.existsSync(blackboardDir)) {
      for (const entry of fs.readdirSync(blackboardDir, { withFileTypes: true })) {
        if (!entry.name.endsWith(".jsonl")) continue;
        const corrId = entry.name.slice(0, -".jsonl".length);
        if (state.activeStreams.has(corrId)) continue;
        const fullPath = path.join(blackboardDir, entry.name);
        let st: fs.Stats;
        try {
          st = fs.lstatSync(fullPath);
        } catch {
          continue;
        }
        if (!st.isFile() || st.isSymbolicLink() || st.size === 0) continue;

        const cached = getBoundedMap(staleScanCache, fullPath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          if (cached.lastTopic === "verification" || cached.lastTopic === "blocker") continue;
          if (now - cached.lastActivity <= staleMs) continue;
          if (cached.isFullScan) {
            stalledFromCache.push({
              correlationId: cached.corrId,
              lastActivity: cached.lastActivity,
              ageMs: now - cached.lastActivity,
              messageCount: cached.messageCount,
            });
            continue;
          }
        }

        const tail = await readBlackboardTailMessages(fullPath, st.size);
        if (tail.messages.length > 0) {
          const last = tail.messages[tail.messages.length - 1];
          let maxTs = last.timestamp;
          for (const m of tail.messages) {
            if (m.timestamp > maxTs) maxTs = m.timestamp;
          }
          if (tail.isFullFile) {
            setBoundedMap(
              staleScanCache,
              fullPath,
              {
                mtimeMs: st.mtimeMs,
                size: st.size,
                corrId: last.correlationId || corrId,
                lastTopic: last.topic,
                lastActivity: maxTs,
                messageCount: tail.messages.length,
                isFullScan: true,
              },
              500,
            );
            for (const m of tail.messages) {
              if (!byCorr.has(m.correlationId)) byCorr.set(m.correlationId, []);
              byCorr.get(m.correlationId)!.push(m);
            }
            continue;
          }
          if (last.topic === "verification" || last.topic === "blocker" || now - maxTs <= staleMs) {
            setBoundedMap(
              staleScanCache,
              fullPath,
              {
                mtimeMs: st.mtimeMs,
                size: st.size,
                corrId: last.correlationId || corrId,
                lastTopic: last.topic,
                lastActivity: maxTs,
                messageCount: tail.messages.length,
                isFullScan: false,
              },
              500,
            );
            continue;
          }
        } else if (tail.isFullFile) {
          continue;
        }

        const allMsgs = await new BlackboardStream({ basePath: blackboardDir, correlationId: corrId }).readAll();
        if (allMsgs.length > 0) {
          const last = allMsgs[allMsgs.length - 1];
          let maxTs = last.timestamp;
          for (const m of allMsgs) {
            if (m.timestamp > maxTs) maxTs = m.timestamp;
          }
          setBoundedMap(
            staleScanCache,
            fullPath,
            {
              mtimeMs: st.mtimeMs,
              size: st.size,
              corrId: last.correlationId || corrId,
              lastTopic: last.topic,
              lastActivity: maxTs,
              messageCount: allMsgs.length,
              isFullScan: true,
            },
            500,
          );
          for (const m of allMsgs) {
            if (!byCorr.has(m.correlationId)) byCorr.set(m.correlationId, []);
            byCorr.get(m.correlationId)!.push(m);
          }
        }
      }
    }
    const stalled = [...detectStalledHandoffsMessages(byCorr, staleMs, now), ...stalledFromCache];
    const text =
      stalled.length === 0
        ? `No stalled handoffs (threshold ${staleMs}ms).`
        : `Stalled handoffs (threshold ${staleMs}ms):\n` +
          stalled.map((s) => `  ${s.correlationId}: idle ${s.ageMs}ms, ${s.messageCount} messages`).join("\n");
    return { content: [{ type: "text" as const, text }], details: { stalled, staleMs } };
  } catch (err: any) {
    return { content: [{ type: "text" as const, text: `Error checking stalled handoffs: ${err.message}` }], isError: true, details: { error: err.message } };
  }
}

export async function executeMeshConfidence(args: any): Promise<MeshToolResult> {
  try {
    const conf = calculateConfidence({
      prior: args.prior,
      makerModelFamily: typeof args.makerModelFamily === "string" ? args.makerModelFamily : undefined,
      toolEvidence: args.toolEvidence as ObjectiveVerificationEvidence,
      peerReviews: args.peerReviews,
      critiques: args.critiques as CritiquePayload[],
    });
    const confData = {
      confidence: conf.score,
      prior: conf.prior,
      gateReady: conf.score >= GATE_CONFIDENCE_THRESHOLD && (conf.breakdown?.activeBlockers ?? 0) === 0,
      gateThreshold: GATE_CONFIDENCE_THRESHOLD,
      toolDelta: conf.toolDelta,
      peerDelta: conf.peerDelta,
      dissentDelta: conf.dissentDelta,
      breakdown: conf.breakdown,
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(confData, null, 2) }], details: confData };
  } catch (err: any) {
    return { content: [{ type: "text" as const, text: `Error calculating confidence: ${err.message}` }], isError: true, details: { error: err.message } };
  }
}

export async function executeMeshHandoff(state: MeshRuntimeState, args: any): Promise<MeshToolResult> {
  try {
    const ctrl = getOrCreateController(state, args.correlationId);
    if (args.action === "get_state") {
      const data = { correlationId: args.correlationId, state: ctrl.getState(), attempt: ctrl.getAttemptCount() };
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], details: data };
    }
    if (args.action === "submit_draft") {
      if (!args.draft) throw new Error("Missing 'draft' parameter");
      const res = ctrl.submitDraft(args.draft as DraftPayload);
      return { content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }], details: res };
    }
    if (args.action === "receive_critiques") {
      const res = ctrl.receiveCritiques((args.critiques as CritiquePayload[]) ?? []);
      return { content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }], details: res };
    }
    if (args.action === "receive_verification") {
      if (!args.verification) throw new Error("Missing 'verification' parameter");
      const res = ctrl.receiveVerification(args.verification as VerificationPayload);
      return { content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }], details: res };
    }
    if (args.action === "remediate") {
      const res = { ...ctrl.remediate(), state: ctrl.getState() };
      return { content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }], details: res };
    }
    throw new Error(`Unknown action: ${args.action}`);
  } catch (err: any) {
    return { content: [{ type: "text" as const, text: `Error in mesh handoff: ${err.message}` }], isError: true, details: { error: err.message } };
  }
}

// ---------------------------------------------------------------------------
// Command Runners & Tool Executors
// ---------------------------------------------------------------------------

export async function runSwarmDashboardCommand(ctx: ExtensionCommandContext): Promise<void> {
  const planPath = path.join(ctx.cwd, "@fix_plan.md");
  let planContent = "";
  if (fs.existsSync(planPath)) {
    try {
      planContent = fs.readFileSync(planPath, "utf-8");
    } catch {
      // ignore
    }
  }
  const worktrees = getWorktreeList(ctx.cwd);
  ctx.ui.notify(renderDashboardText(parseFixPlan(planContent), worktrees), "info");
}

export function runRelayCommand(
  args: string | undefined,
  ctx: ExtensionCommandContext,
  relayDir: string,
  sessionId: string,
): void {
  const parts = (args || "").trim().split(/\s+/);
  const subcmd = parts[0]?.toLowerCase() || "list";
  if (subcmd === "list") {
    const siblings = findSiblingSessions(relayDir, ctx.cwd, sessionId);
    if (siblings.length === 0) {
      ctx.ui.notify(`[swarm-relay] No concurrent sessions detected for repository:\n${ctx.cwd}`, "info");
      return;
    }
    ctx.ui.notify(
      `[swarm-relay] Active concurrent sessions (${siblings.length}):\n${siblings.map((s) => `• PID ${s.pid} [${s.mission}] (${s.scale || "adhoc"}) - ${s.repo}`).join("\n")}`,
      "info",
    );
  } else if (subcmd === "check") {
    const precommits = readRecentRelayEvents(relayDir, ctx.cwd, 300000).filter((e) => e.event === "precommit-check");
    if (precommits.length > 0) {
      ctx.ui.notify(
        `⚠️ [swarm-relay] Detected ${precommits.length} recent precommit-check event(s) in this repository! Coordinate before committing:\n${precommits.map((p) => p.raw).join("\n")}`,
        "warning",
      );
    } else {
      ctx.ui.notify("[swarm-relay] No recent precommit conflicts detected.", "info");
    }
  } else if (subcmd === "broadcast") {
    const eventType = parts[1] as RelayEventType | undefined;
    if (!eventType) {
      ctx.ui.notify("Usage: /relay broadcast <init|precommit-check|handoff|gate-done> <key=val...>", "error");
      return;
    }
    const fieldMap: Record<string, string> = { repo: ctx.cwd, mission: process.env.SWARM_MISSION || "adhoc" };
    for (let i = 2; i < parts.length; i++) {
      const eq = parts[i].indexOf("=");
      if (eq !== -1) fieldMap[parts[i].slice(0, eq)] = parts[i].slice(eq + 1);
    }
    try {
      const formatted = formatRelayMessage(eventType, fieldMap);
      appendRelayEvent(relayDir, formatted);
      ctx.ui.notify(`[swarm-relay] Broadcast sent:\n${formatted}`, "info");
    } catch (err: any) {
      ctx.ui.notify(`Failed to broadcast: ${err.message}`, "error");
    }
  } else {
    ctx.ui.notify("Usage: /relay [list|check|broadcast]", "info");
  }
}

export function execRelayMessageTool(
  _toolCallId: any,
  params: any,
  ctx: any,
  relayDir: string,
  sessionId: string,
): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> } {
  const actualParams = typeof _toolCallId === "string" ? params : _toolCallId;
  const actualCtx = typeof _toolCallId === "string" ? ctx : params;
  const effectiveCwd = actualCtx?.cwd || process.cwd();
  if (actualParams.action === "list_siblings") {
    const siblings = findSiblingSessions(relayDir, effectiveCwd, sessionId, 300, true);
    const data = { total: siblings.length, siblings };
    return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], details: data };
  }
  if (actualParams.action === "check_conflicts") {
    const recent = readRecentRelayEvents(relayDir, effectiveCwd, 300000);
    const data = { conflictsDetected: recent.some((e) => e.event === "precommit-check"), events: recent };
    return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], details: data };
  }
  if (actualParams.action === "broadcast") {
    if (!actualParams.event) throw new Error("Missing 'event' parameter for broadcast action.");
    const fields = actualParams.fields || {};
    if (!fields["repo"]) fields["repo"] = effectiveCwd;
    if (!fields["mission"]) fields["mission"] = process.env.SWARM_MISSION || "adhoc";
    const msg = formatRelayMessage(actualParams.event, fields);
    appendRelayEvent(relayDir, msg);
    const data = { sent: true, message: msg };
    return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], details: data };
  }
  throw new Error(`Unknown action: ${actualParams.action}`);
}

export async function runMeshCommand(state: MeshRuntimeState, args: string | undefined, ctx: any): Promise<void> {
  const parts = (args || "").trim().split(/\s+/);
  const subcmd = parts[0] || "status";
  const correlationId = parts[1] || process.env.SWARM_MISSION || "default";
  if (subcmd === "status") {
    const ctrl = getBoundedMap(state.activeControllers, correlationId);
    const stateStr = ctrl ? `\nHandoff State: ${ctrl.getState()} (Attempt: ${ctrl.getAttemptCount()})` : "";
    ctx.ui?.notify?.(state.globalCoordinator.renderStatusLine(correlationId) + stateStr, "info");
    return;
  }
  if (subcmd === "dag") {
    const res = await executeMeshDagCheck(state, { correlationId });
    ctx.ui?.notify?.(res.content[0]?.text ?? "No DAG result", res.content[0]?.text?.startsWith("Causal DAG valid") ? "info" : "error");
    return;
  }
  if (subcmd === "stale") {
    const res = await executeMeshStale(state, { staleMs: parsePositiveIntArg(parts[1], 300_000) });
    ctx.ui?.notify?.(res.content[0]?.text ?? "No stale result", "info");
    return;
  }
  if (subcmd === "stream") {
    const recent = await getOrCreateStream(state, correlationId).readRecent(5);
    let out = `### Subagent Mesh Blackboard (${correlationId})\n`;
    for (const m of recent) out += `- [${m.topic.toUpperCase()}] ${m.sender.id} (${new Date(m.timestamp).toLocaleTimeString()})\n`;
    ctx.ui?.notify?.(out, "info");
    return;
  }
  if (subcmd === "topology") {
    const tasks = parsePositiveIntArg(parts[1], 1);
    const rawRest = parts.slice(2).join(" ");
    const rec = selectSelfOrganizingTopology({
      estimatedTasks: tasks,
      fileOverlap: /overlap=high/i.test(rawRest) ? "high" : "low",
      risk: /risk=high/i.test(rawRest) ? "high" : "low",
    });
    ctx.ui?.notify?.(`Topology: ${rec.topology} (maxParallel=${rec.maxParallel})\nRationale: ${rec.rationale}`, "info");
    return;
  }
  if (subcmd === "signals") {
    ensureStigmergyLoaded(state);
    const active = state.globalStigmergy.activeSignals();
    const body = active.length
      ? active.map((s) => `• [${s.kind}] ${s.target} (strength=${s.strength}, role=${suggestRoleForSignal(s.kind)})`).join("\n")
      : "No active stigmergy signals.";
    ctx.ui?.notify?.(body, "info");
    return;
  }
  if (subcmd === "reset") {
    state.globalMesh.clear();
    state.globalStigmergy.clear();
    state.activeControllers.delete(correlationId);
    state.activeStreams.delete(correlationId);
    state.activeSharedStates.delete(correlationId);
    streamTailCache.clear();
    meshAnalysisCache.clear();
    staleScanCache.clear();
    lastCoordinatorResults.clear();
    ctx.ui?.notify?.(`Reset mesh state for correlationId: ${correlationId}`, "info");
    return;
  }
  ctx.ui?.notify?.(`Unknown mesh subcommand: ${subcmd}. Usage: /mesh [status|dag|stale|stream|topology|signals|reset] [args]`, "error");
}

export function canonicalizeObjective(objective: string): string {
  return (objective || "").trim().replace(/\s+/g, " ").toLowerCase();
}

export function findRunningDaemonByObjective(
  objective: string,
  cwd?: string,
  daemonDir?: string,
): DaemonSessionRecord | undefined {
  const canonical = canonicalizeObjective(objective);
  if (!canonical) return undefined;
  return listActiveDaemons(daemonDir).find(
    (d) =>
      canonicalizeObjective(d.objective || "") === canonical &&
      (d.status === "RUNNING" || d.status === "STARTING") &&
      (!cwd || isSameOrRelatedRepo(d.cwd, cwd)),
  );
}

export function spawnOrReuseDaemon(
  objective: string,
  model: string | undefined,
  cwd: string,
  daemonDir?: string,
) {
  const existing = findRunningDaemonByObjective(objective, cwd, daemonDir);
  return existing
    ? { reused: true, record: existing }
    : { reused: false, record: spawnDaemonProcess({ objective, cwd, model, daemonDir }) };
}

export function execDaemonSpawn(params: { objective: string; model?: string }, ctx: any) {
  try {
    const cwd = ctx?.cwd || process.cwd();
    const { reused, record } = spawnOrReuseDaemon(params.objective, params.model, cwd);
    ctx?.ui?.notify?.(
      reused
        ? `[Daemon] Reusing running daemon (${record.daemonId}, PID: ${record.pid}) with identical objective.`
        : `[Daemon] Spawned background process (${record.daemonId}, PID: ${record.pid})\nLog: ${record.logPath}`,
      "info",
    );
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              spawned: !reused,
              reused,
              daemonId: record.daemonId,
              pid: record.pid,
              status: record.status,
              objective: record.objective,
              model: record.model,
              logPath: record.logPath,
              statePath: record.statePath,
            },
            null,
            2,
          ),
        },
      ],
      details: { spawned: !reused, reused, daemonId: record.daemonId, pid: record.pid, status: record.status },
    };
  } catch (err: any) {
    return { content: [{ type: "text" as const, text: `Error spawning daemon process: ${err.message}` }], details: { error: err.message } };
  }
}

export function runDaemonCommand(args: string | undefined, ctx: any): void {
  const parts = (args || "").trim().split(/\s+/);
  const action = parts[0]?.toLowerCase() || "list";
  const target = parts.slice(1).join(" ");
  if (action === "spawn") {
    if (!target) {
      ctx.ui?.notify?.("Usage: /daemon spawn <prompt>", "warning");
      return;
    }
    try {
      const { reused, record } = spawnOrReuseDaemon(target, undefined, ctx?.cwd || process.cwd());
      ctx.ui?.notify?.(
        reused
          ? `Daemon already running (reused):\n• ID: ${record.daemonId}\n• PID: ${record.pid}`
          : `Daemon spawned successfully!\n• ID: ${record.daemonId}\n• PID: ${record.pid}\n• Log: ${record.logPath}`,
        "info",
      );
    } catch (err: any) {
      ctx.ui?.notify?.(`Failed to spawn daemon: ${err.message}`, "error");
    }
    return;
  }
  if (action === "list") {
    const daemons = listActiveDaemons();
    if (daemons.length === 0) {
      ctx.ui?.notify?.("No daemon sessions recorded in " + getDefaultDaemonDir(), "info");
      return;
    }
    const lines = ["Active / Recent Daemon Sessions:"];
    for (const d of daemons) {
      lines.push(
        `• ${checkDaemonLiveness(d.pid) ? "🟢" : "⚪"} [${d.status}] ${d.daemonId} (PID: ${d.pid}) started at ${new Date(d.startedAt).toLocaleTimeString()}\n  Objective: ${d.objective}`,
      );
    }
    ctx.ui?.notify?.(lines.join("\n"), "info");
    return;
  }
  if (action === "status") {
    if (!target) {
      ctx.ui?.notify?.("Usage: /daemon status <id>", "warning");
      return;
    }
    const { record, logTail } = getDaemonDetails(target);
    if (!record) {
      ctx.ui?.notify?.(`Daemon session '${target}' not found.`, "error");
      return;
    }
    ctx.ui?.notify?.(
      `Daemon Status: ${record.daemonId}\n• PID: ${record.pid} (${checkDaemonLiveness(record.pid) ? "ALIVE (Running)" : "DEAD (Exited)"})\n• Status: ${record.status}\n• Objective: ${record.objective}\n• Started: ${new Date(record.startedAt).toISOString()}\n• Log File: ${record.logPath}\n\nRecent Log Tail:\n${logTail}`,
      "info",
    );
    return;
  }
  if (action === "kill" || action === "stop") {
    if (!target) {
      ctx.ui?.notify?.("Usage: /daemon kill <id|pid>", "warning");
      return;
    }
    let targetPid: number | undefined;
    let daemonRecord: DaemonSessionRecord | undefined;
    if (/^\d+$/.test(target)) targetPid = parseInt(target, 10);
    else {
      const { record } = getDaemonDetails(target);
      if (record) {
        daemonRecord = record;
        targetPid = record.pid;
      }
    }
    if (!targetPid) {
      ctx.ui?.notify?.(`Daemon session or PID '${target}' not found.`, "error");
      return;
    }
    const ok = terminateDaemonProcess(targetPid);
    if (daemonRecord) emitMeshProgress(daemonRecord, "daemon", { event: "DAEMON_TERMINATED" });
    ctx.ui?.notify?.(ok ? `Daemon process ${targetPid} terminated.` : `Failed to terminate daemon process ${targetPid}.`, ok ? "info" : "error");
    return;
  }
  ctx.ui?.notify?.(`Unknown action '${action}'. Usage: /daemon [spawn <prompt>|list|status <id>|kill <id>]`, "warning");
}

const SWARM_MODES: Record<string, { skill: string; start: string }> = {
  auto: { skill: "swarm-meta", start: "M0 PROFILE 抽出" },
  loop: { skill: "swarm-loop", start: "Phase -1 SCALE 判定" },
  graph: { skill: "swarm-graph", start: "Phase G-1（相0 Quick 判定）" },
  architect: { skill: "swarm-architect", start: "スポット診断の条件判定" },
  evolve: { skill: "swarm-evolve", start: "差分検出と提案" },
  gate: { skill: "swarm-release-gate", start: "verify.sh 全パス確認" },
  memory: { skill: "swarm-memory-sync", start: "GATE/PLAN 同期" },
  relay: { skill: "swarm-relay", start: "Phase 0/G0 調整" },
};

function dispatchSwarmMode(pi: ExtensionAPI, ctx: ExtensionCommandContext, mode: string, goal: string): void {
  const target = SWARM_MODES[mode];
  const text = [
    `[SWARM ENTRY] mode=--${mode}`,
    "",
    "Read ~/.pi/agent/skills/swarm/SKILL.md and follow its §1 dispatch table.",
    `Then read ~/.pi/agent/skills/${target.skill}/SKILL.md and start at ${target.start}.`,
    "Do not skip phases or the GATE; escalate to the human where the protocol requires it.",
    "",
    "Goal:",
    goal,
  ].join("\n");
  void pi.sendUserMessage(text, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
}

export async function runSwarmCommand(
  pi: ExtensionAPI,
  args: string | undefined,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const sub = (args || "status").trim();
  if (sub === "status") {
    const scriptPath = path.join(os.homedir(), ".pi", "agent", "skills", "swarm-loop", "scripts", "loop-status.sh");
    if (fs.existsSync(scriptPath)) {
      try {
        ctx.ui.notify(`SWARM Status:\n\n${execSync(`bash "${scriptPath}"`, { cwd: ctx.cwd, encoding: "utf-8" }).trim()}`, "info");
        return;
      } catch (e: any) {
        ctx.ui.notify(`SWARM Status error: ${e.message}`, "warning");
        return;
      }
    }
    const planPath = path.join(ctx.cwd, "@fix_plan.md");
    if (fs.existsSync(planPath)) {
      ctx.ui.notify(`@fix_plan.md preview:\n\n${fs.readFileSync(planPath, "utf-8").split("\n").slice(0, 15).join("\n")}...`, "info");
    } else {
      ctx.ui.notify("No active SWARM mission in current directory. Run `/swarm --loop <objective>` to start.", "info");
    }
  } else if (sub === "cleanup") {
    const scriptPath = path.join(os.homedir(), ".pi", "agent", "skills", "swarm-implement", "scripts", "mission-cleanup.sh");
    if (fs.existsSync(scriptPath)) {
      try {
        ctx.ui.notify(`SWARM Cleanup:\n${execSync(`bash "${scriptPath}" --release-worktrees`, { cwd: ctx.cwd, encoding: "utf-8" })}`, "info");
      } catch (e: any) {
        ctx.ui.notify(`SWARM Cleanup error: ${e.message}`, "warning");
      }
    } else {
      ctx.ui.notify("mission-cleanup.sh script not found.", "warning");
    }
  } else if (sub === "verify" || sub === "gate") {
    try {
      const [{ evaluateDiffLenses, formatAdversarialReport, evaluateConsensus, parseDiffHeuristicReview, CONSENSUS_MODELS }, { loadEvidenceFromDisk, evaluateEvidenceGate, evidenceLedgerPathForRoot }] =
        await Promise.all([import("../quality-hub"), import("./evidence-ledger")]);
      const diff = execSync("git diff HEAD", { cwd: ctx.cwd, encoding: "utf-8" });
      const findings = evaluateDiffLenses(diff);
      const advReport = formatAdversarialReport(findings, diff.split("\n").length);
      const consensus = evaluateConsensus(CONSENSUS_MODELS.map((m: any) => parseDiffHeuristicReview(diff, m.label)));
      let evidenceRoot = ctx.cwd;
      try {
        evidenceRoot = execSync("git rev-parse --show-toplevel", { cwd: ctx.cwd, encoding: "utf-8" }).trim() || ctx.cwd;
      } catch {
        // ignore
      }
      const changedFiles = execSync("git diff --name-only HEAD", { cwd: ctx.cwd, encoding: "utf-8" })
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const evidenceState = loadEvidenceFromDisk(evidenceLedgerPathForRoot(evidenceRoot));
      const evidenceGate = evaluateEvidenceGate(evidenceState.records, changedFiles, ctx.cwd);
      const evidenceLine =
        evidenceState.records.length > 0
          ? `\n\n### Evidence Ledger\n- ${evidenceGate.ok ? "FRESH" : "STALE"}: ${evidenceGate.reason}`
          : "\n\n### Evidence Ledger\n- No recorded verification runs yet in this session.";
      const { overallPass, header: statusHeader } = computeSwarmGateStatus(findings, consensus.approved, {
        allHeuristic: consensus.allHeuristic,
        anyHeuristic: consensus.anyHeuristic,
      });
      ctx.ui.notify(`${statusHeader}\n\n${advReport}\n\n---\n\n${consensus.report}${evidenceLine}`, overallPass ? "info" : "error");
    } catch (e: any) {
      ctx.ui.notify(`SWARM Gate error: ${e.message}`, "error");
    }
  } else if (sub === "--stop") {
    const { stopIntervalLoops, stopGoalLoops } = await import("../guard-hub");
    stopIntervalLoops();
    const cancelled = stopGoalLoops();
    ctx.ui.notify(`Stopped interval loops and ${cancelled} goal loop(s).`, "info");
  } else if (sub.startsWith("--every")) {
    const parsed = sub.match(/^--every\s+(\S+)\s+([\s\S]+)$/);
    if (!parsed) ctx.ui.notify("Usage: /swarm --every <interval> <task>  (e.g. /swarm --every 30m make lint)", "warning");
    else {
      const { handleIntervalLoopCommand } = await import("../guard-hub");
      await handleIntervalLoopCommand(pi, `${parsed[1]} ${parsed[2]}`, ctx);
    }
  } else if (sub.startsWith("--until")) {
    const parsed = sub.match(/^--until\s+(\S+)\s+([\s\S]+)$/);
    if (!parsed) ctx.ui.notify("Usage: /swarm --until <condition> <task>  (e.g. /swarm --until exit:0 make test)", "warning");
    else {
      const { handleUntilLoopCommand } = await import("../guard-hub");
      await handleUntilLoopCommand(pi, `${parsed[1]} ${parsed[2]}`, ctx);
    }
  } else if (sub.startsWith("--")) {
    const [token, ...rest] = sub.split(/\s+/);
    const mode = token.slice(2);
    const goal = rest.join(" ").trim();
    if (!SWARM_MODES[mode]) {
      ctx.ui.notify(
        `Unknown SWARM mode "--${mode}". Available: ${Object.keys(SWARM_MODES).map((m) => `--${m}`).join(", ")}, --every, --until, --stop`,
        "warning",
      );
    } else if (!goal) ctx.ui.notify(`Usage: /swarm --${mode} <goal>`, "warning");
    else dispatchSwarmMode(pi, ctx, mode, goal);
  } else {
    dispatchSwarmMode(pi, ctx, "auto", sub);
  }
}

export interface SwarmSessionState {
  sessionId: string;
  heartbeatInterval?: ReturnType<typeof setInterval>;
  pruneTimer?: ReturnType<typeof setTimeout>;
  heartbeatRegistered: boolean;
  relayDir?: string;
}

export function getRelayDirRuntime(): string {
  return path.join(os.homedir(), ".pi", "agent", "relay");
}

export function startSwarmSession(
  sessionState: SwarmSessionState,
  meshState: MeshRuntimeState,
  ctx: any,
  relayDir?: string,
): void {
  const effectiveRelayDir = relayDir ?? sessionState.relayDir ?? getRelayDirRuntime();
  sessionState.relayDir = effectiveRelayDir;
  const registerHeartbeat = (repo = process.cwd()) => {
    sessionState.heartbeatRegistered = true;
    registerActiveSession(
      effectiveRelayDir,
      {
        sessionId: sessionState.sessionId,
        pid: process.pid,
        repo,
        mission: process.env.SWARM_MISSION || "adhoc",
        scale: process.env.SWARM_SCALE || "quick",
        updatedAt: Date.now(),
      },
      300,
      true,
    );
  };
  registerHeartbeat(ctx?.cwd || process.cwd());
  if (!sessionState.heartbeatInterval) {
    sessionState.heartbeatInterval = setInterval(() => registerHeartbeat(ctx?.cwd || process.cwd()), 60000);
    sessionState.heartbeatInterval.unref?.();
  }
  setupMeshSubscriptions(meshState);
  if (sessionState.pruneTimer) clearTimeout(sessionState.pruneTimer);
  sessionState.pruneTimer = setTimeout(() => {
    sessionState.pruneTimer = undefined;
    try {
      pruneStaleBlackboardFiles();
    } catch {
      // Best-effort cleanup.
    }
  }, 1500);
  sessionState.pruneTimer.unref?.();
}

export function stopSwarmSession(
  sessionState: SwarmSessionState,
  activeStreams: Map<string, BlackboardStream>,
  relayDir?: string,
): void {
  if (sessionState.pruneTimer) {
    clearTimeout(sessionState.pruneTimer);
    sessionState.pruneTimer = undefined;
  }
  if (sessionState.heartbeatInterval) {
    clearInterval(sessionState.heartbeatInterval);
    sessionState.heartbeatInterval = undefined;
  }
  if (sessionState.heartbeatRegistered) {
    sessionState.heartbeatRegistered = false;
    unregisterActiveSession(relayDir ?? sessionState.relayDir ?? getRelayDirRuntime(), sessionState.sessionId);
  }
  for (const stream of activeStreams.values()) {
    try {
      stream.close();
    } catch {
      // Best-effort stream close; keep shutdown idempotent.
    }
  }
  activeStreams.clear();
}
