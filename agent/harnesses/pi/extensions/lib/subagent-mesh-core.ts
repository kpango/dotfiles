/**
 * Subagent Mesh Core Engine
 *
 * Implements the decentralized P2P blackboard pub/sub event bus, persistent
 * JSONL stream IPC, coordinator arbitration engine, Bayesian confidence propagation,
 * and autonomous peer handoff finite state machine.
 */

import * as child_process from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { canonicalizeJson } from "./canonical-json";
import { writeFileAtomic } from "./fs-atomic";
import {
  type SkillStateSchema,
  type ExecutionState,
  type StatePatch,
  type ConcurrentPatch,
  applyPatch,
  mergeConcurrentPatches,
  stateFootprintChars,
} from "./skill-state-core";

// ============================================================================
// Constants
// ============================================================================

export const GATE_CONFIDENCE_THRESHOLD = 0.95;
export const MAX_ATTEMPTS_HARD_CAP = 5;
export const SOFT_CHECKPOINT_ATTEMPT = 3;
export const DEFAULT_PRIOR_CONFIDENCE = 0.30;
export const DEFAULT_PRIOR_LOG_ODDS = -0.8472978603872037; // Math.log(0.30 / 0.70)

// ============================================================================
// Types & Interfaces
// ============================================================================

export type SubagentTopic = "spec" | "draft" | "critique" | "verification" | "blocker";
export type HandoffState = "INIT" | "DRAFTING" | "VERIFYING" | "REMEDIATING" | "GATE_READY" | "ESCALATED";

export interface MeshSender {
  id: string;
  role: string;
  model?: string;
}

export interface MeshMessage<T = unknown> {
  id: string;
  correlationId: string;
  parentMessageId?: string | null;
  parentMessageIds?: string[];
  timestamp: number;
  sender: MeshSender;
  recipient?: string;
  topic: SubagentTopic;
  payload: T;
  confidence?: ConfidenceScore;
  evidence?: ObjectiveVerificationEvidence;
}

export interface ConfidenceScore {
  score: number;
  value: number; // Compatibility alias
  prior: number;
  toolDelta: number;
  toolWeight: number; // alias
  peerDelta: number;
  peerWeight: number; // alias
  dissentDelta: number;
  dissentPenalty: number; // alias
  sycophancyDiscount: number;
  breakdown?: {
    testsPassed?: boolean;
    lintersPassed?: boolean;
    typecheckPassed?: boolean;
    peerApprovals?: number;
    activeBlockers?: number;
    activeWarnings?: number;
  };
}

export interface ObjectiveVerificationEvidence {
  command?: string;
  exitCode: number;
  stdoutSnippet?: string;
  stderrSnippet?: string;
  diffStats?: {
    filesChanged: number;
    insertions: number;
    deletions: number;
  };
  deterministicPass: boolean;
  vacuousPass?: boolean;
  toolSuccess?: boolean;
  lintersPassed?: boolean;
  typeCheckStatus?: "PASS" | "FAIL" | "SKIPPED";
  typecheckLog?: string;
  astAnalysis?: {
    tool: string;
    symbolsChanged: string[];
    syntaxValid: boolean;
  };
}

export interface SpecPayload {
  taskSlug: string;
  requirements: string[];
  invariants?: string[];
  preconditions?: string[];
  postconditions?: string[];
  affectedPackages?: string[];
  [key: string]: unknown;
}

export interface DraftPayload {
  taskSlug: string;
  worktreePath?: string;
  baseRef?: string;
  headSha?: string;
  patch: string;
  filesModified?: string[];
  summary?: string;
  makerModelFamily?: string;
  authorModel?: string;
  authorConfidence?: number;
  authorInternalReasoning?: string;
  attemptNumber?: number;
  [key: string]: unknown;
}

export interface CritiquePayload {
  taskSlug: string;
  targetMessageId: string;
  lens: string;
  severity: "blocker" | "warning" | "advisory";
  reproCommand?: string;
  failingLine?: string;
  objection: string;
  remediationHint: string;
  [key: string]: unknown;
}

export interface VerificationPayload {
  taskSlug: string;
  targetDraftMessageId: string;
  verdict: "PASS" | "FAIL" | "CONDITIONAL";
  evaluatorId: string;
  evaluatorModel: string;
  makerModelFamily?: string;
  reviewerModelFamily?: string;
  evidence?: ObjectiveVerificationEvidence;
  findings?: CritiquePayload[];
  [key: string]: unknown;
}

export function inferModelFamily(model?: string): string | undefined {
  if (!model || typeof model !== "string") return undefined;
  const m = model.toLowerCase();
  if (m.includes("claude") || m.includes("fable") || m.startsWith("anthropic/")) return "claude";
  if (m.includes("gpt") || m.includes("codex") || m.startsWith("openai")) return "openai";
  if (m.includes("gemini") || m.includes("antigravity")) return "gemini";
  if (m.includes("deepseek")) return "deepseek";
  if (m.includes("kimi")) return "kimi";
  if (m.includes("qwen")) return "qwen";
  const slash = m.indexOf("/");
  return slash > 0 ? m.slice(0, slash) : undefined;
}

export interface BlockerPayload {
  taskSlug: string;
  mastCategory?: string;
  reason: string;
  attemptCount?: number;
  escalationTarget?: string;
  [key: string]: unknown;
}

export interface ArbitrationResult {
  finalVerdict: "PASS" | "FAIL";
  blocked: boolean;
  reason?: string;
}

export interface BenchmarkResult {
  iterations: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface PeerReviewItem {
  score?: number;
  modelTier?: string;
  modelFamily?: string;
  sycophancyRisk?: number;
  claimsRepeatedWithoutEvidence?: boolean;
  observedConfidence?: boolean;
}

export interface CalculateConfidenceParams {
  prior?: number;
  makerModelFamily?: string;
  toolEvidence?: ObjectiveVerificationEvidence;
  peerReviews?: PeerReviewItem[];
  critiques?: CritiquePayload[];
}

// ============================================================================
// Mathematical & Helper Functions
// ============================================================================

/**
 * Logistic sigmoid function with asymptotic numerical clamping.
 */
export function sigmoid(l: number): number {
  if (isNaN(l)) return 0.0;
  if (l > 700) return 1.0;
  if (l < -700) return 0.0;
  return 1.0 / (1.0 + Math.exp(-l));
}

/**
 * Log-odds transformation ln(p / (1 - p)).
 */
export function logOdds(p: number): number {
  const eps = 1e-15;
  const clamped = Math.max(eps, Math.min(1.0 - eps, p));
  return Math.log(clamped / (1.0 - clamped));
}

/**
 * Computes benchmark percentile statistics.
 */
export function calculatePercentiles(samples: number[]): BenchmarkResult {
  if (samples.length === 0) {
    return { iterations: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const n = samples.length;
  // Nearest-rank index on (n-1): always in-bounds and keeps high percentiles
  // distinct from the maximum. `Math.floor(n * p)` reaches n-1 for high p at
  // typical sizes, collapsing p99 onto max for every n <= 100.
  const at = (p: number) => sorted[Math.floor((n - 1) * p)];
  return {
    iterations: n,
    meanMs: sum / n,
    p50Ms: at(0.50),
    p95Ms: at(0.95),
    p99Ms: at(0.99),
    maxMs: sorted[n - 1],
  };
}

let messageSeq = 0;

/**
 * Factory for creating typed MeshMessage instances.
 */
export function createMeshMessage<T = unknown>(params: {
  topic: SubagentTopic;
  sender: MeshSender | string;
  correlationId: string;
  payload: T;
  id?: string;
  parentMessageId?: string | null;
  parentMessageIds?: string[];
  recipient?: string;
  confidence?: ConfidenceScore;
  evidence?: ObjectiveVerificationEvidence;
  timestamp?: number;
}): MeshMessage<T> {
  const sender: MeshSender = typeof params.sender === "string"
    ? { id: params.sender, role: "worker" }
    : params.sender;

  const msg: MeshMessage<T> = {
    id: params.id ?? `msg-${Date.now()}-${++messageSeq}-${Math.random().toString(36).slice(2, 6)}`,
    correlationId: params.correlationId,
    parentMessageId: params.parentMessageId ?? null,
    timestamp: params.timestamp ?? Date.now(),
    sender,
    recipient: params.recipient ?? "*",
    topic: params.topic,
    payload: params.payload,
    confidence: params.confidence,
    evidence: params.evidence,
  };
  if (params.parentMessageIds !== undefined) {
    msg.parentMessageIds = [...params.parentMessageIds];
  }
  return msg;
}

/**
 * Master Bayesian Confidence Calculator.
 *
 * Implements:
 * 1. Binary veto on deterministic test / linter failure or active blocker (C = 0.0).
 * 2. Log-odds prior L_0 = ln(0.30 / 0.70) ~ -0.8473.
 * 3. Deterministic tool boosts: tests (Delta L ~ +2.9755), linters (Delta L ~ +1.0986).
 * 4. Anti-sycophancy discounted peer review weights with Common Information Gain (CIG).
 * 5. Asymmetric dissent penalties (blocker = Inf, warning with repro = 3.5, heuristic = 1.5, advisory = 0.3).
 */
export function calculateConfidence(params: CalculateConfidenceParams): ConfidenceScore {
  const prior = params.prior !== undefined ? params.prior : DEFAULT_PRIOR_LOG_ODDS;
  const toolEvidence = params.toolEvidence;
  const peerReviews = params.peerReviews ?? [];
  const critiques = params.critiques ?? [];

  // 1. Binary Veto Checks
  let binaryVeto = false;

  if (toolEvidence) {
    if (toolEvidence.deterministicPass === false || toolEvidence.exitCode !== 0) {
      binaryVeto = true;
    }
  }

  for (const c of critiques) {
    if (c.severity === "blocker") {
      binaryVeto = true;
      break;
    }
  }

  if (binaryVeto) {
    return {
      score: 0.0,
      value: 0.0,
      prior,
      toolDelta: 0.0,
      toolWeight: 0.0,
      peerDelta: 0.0,
      peerWeight: 0.0,
      dissentDelta: 0.0,
      dissentPenalty: 0.0,
      sycophancyDiscount: 0.0,
      breakdown: {
        testsPassed: toolEvidence ? (toolEvidence.deterministicPass && toolEvidence.exitCode === 0) : false,
        lintersPassed: false,
        typecheckPassed: false,
        peerApprovals: 0,
        activeBlockers: critiques.filter((c) => c.severity === "blocker").length,
        activeWarnings: critiques.filter((c) => c.severity === "warning").length,
      },
    };
  }

  // 2. Tool Evidence Delta
  let toolDelta = 0.0;
  let testsPassed = false;
  let lintersPassed = false;

  if (toolEvidence && toolEvidence.deterministicPass && toolEvidence.exitCode === 0) {
    const cmd = (toolEvidence.command ?? "").trim();
    const isVacuousCommand =
      Boolean(toolEvidence.vacuousPass) ||
      (Boolean(toolEvidence.diffStats && toolEvidence.diffStats.filesChanged > 0) &&
        (!cmd || /^(?:true|:|echo\b|skip\b)/i.test(cmd) || /--skip-tests/i.test(cmd)));

    if (!isVacuousCommand) {
      testsPassed = true;
      const deltaTest = 2.9755347; // ln(19.6) sensitivity 0.98 / false-pass 0.05

      // Check if linter/typecheck verification is satisfied:
      // Explicit linter flag, typecheck status/log, or command mentioning lint/typecheck.
      // NOTE: Peer reviews MUST NOT count as or artificially boost linter evidence.
      const hasLintIndicator =
        Boolean(toolEvidence.lintersPassed) ||
        toolEvidence.typeCheckStatus === "PASS" ||
        Boolean(toolEvidence.typecheckLog) ||
        Boolean(toolEvidence.command?.includes("lint")) ||
        Boolean(toolEvidence.command?.includes("typecheck"));

      if (hasLintIndicator) {
        lintersPassed = true;
        const deltaLint = 1.0986123; // ln(3.0)
        toolDelta = deltaTest + deltaLint; // ~ +4.0741
      } else {
        toolDelta = deltaTest; // ~ +2.9755
      }
    }
  }

  // 3. Peer Review Delta with Sycophancy & CIG Discounting
  let peerDelta = 0.0;
  const seenFamilies = new Set<string>();
  if (params.makerModelFamily) {
    seenFamilies.add(params.makerModelFamily.toLowerCase());
  }
  const discounts: number[] = [];

  for (const rev of peerReviews) {
    const tier = rev.modelTier ?? "High";
    let alpha = 0.75;
    if (tier === "XHigh" || tier === "Max") {
      alpha = 1.0;
    } else if (tier === "High") {
      alpha = 0.75;
    } else {
      alpha = 0.30;
    }

    // Behavioral Entanglement (Common Information Gain): discount both duplicate
    // reviewer model families and reviewers sharing the Maker's model family.
    let cig = 0.20; // cross-family baseline
    if (rev.modelFamily) {
      const normFam = rev.modelFamily.toLowerCase();
      if (seenFamilies.has(normFam)) {
        cig = 0.70; // intra-family or Maker-Checker entanglement
      }
      seenFamilies.add(normFam);
    }

    // Sycophancy Risk Assessment
    let risk = 0.05;
    if (rev.sycophancyRisk !== undefined) {
      risk = rev.sycophancyRisk;
    } else if (rev.claimsRepeatedWithoutEvidence) {
      risk = 0.80;
    } else if (rev.observedConfidence) {
      risk = 0.50;
    }

    discounts.push(risk);

    const w = ((1.0 - risk) / (1.0 + cig)) * alpha;
    const scoreVal = rev.score ?? 1.0;
    peerDelta += w * Math.log(4.0) * scoreVal; // ln(4.0) ~ 1.38629436
  }

  const avgSycophancyDiscount = discounts.length > 0
    ? discounts.reduce((acc, v) => acc + v, 0) / discounts.length
    : 0.0;

  // 4. Asymmetric Dissent Penalty
  let dissentDelta = 0.0;
  for (const c of critiques) {
    if (c.severity === "warning") {
      if (c.reproCommand && c.reproCommand.trim().length > 0) {
        dissentDelta += 3.5;
      } else {
        dissentDelta += 1.5;
      }
    } else if (c.severity === "advisory") {
      dissentDelta += 0.3;
    }
  }

  // 5. Total Log-Odds and Logistic Sigmoid
  const logOddsValue = prior + toolDelta + peerDelta - dissentDelta;
  const finalScore = sigmoid(logOddsValue);

  return {
    score: finalScore,
    value: finalScore,
    prior,
    toolDelta,
    toolWeight: toolDelta,
    peerDelta,
    peerWeight: peerDelta,
    dissentDelta,
    dissentPenalty: dissentDelta,
    sycophancyDiscount: avgSycophancyDiscount,
    breakdown: {
      testsPassed,
      lintersPassed,
      typecheckPassed: lintersPassed,
      peerApprovals: peerReviews.length,
      activeBlockers: critiques.filter((c) => c.severity === "blocker").length,
      activeWarnings: critiques.filter((c) => c.severity === "warning").length,
    },
  };
}

/**
 * Class wrapper for ConfidenceEngine.
 */
export class ConfidenceEngine {
  static calculate(params: CalculateConfidenceParams): ConfidenceScore {
    return calculateConfidence(params);
  }

  static sigmoid(l: number): number {
    return sigmoid(l);
  }

  static logOdds(p: number): number {
    return logOdds(p);
  }
}

// ============================================================================
// SubagentMesh (In-Memory Pub/Sub)
// ============================================================================

export const MESH_HISTORY_MAX = 10000;

export class SubagentMesh {
  private subscribers = new Map<string, Set<(msg: MeshMessage) => void>>();
  private historyBuf: Array<MeshMessage | undefined> = [];
  private historyHead = 0;
  private historySize = 0;

  subscribe(topic: SubagentTopic | "*", handler: (msg: MeshMessage) => void): () => void {
    if (!this.subscribers.has(topic)) {
      this.subscribers.set(topic, new Set());
    }
    this.subscribers.get(topic)!.add(handler);

    return () => {
      this.unsubscribe(topic, handler);
    };
  }

  unsubscribe(topic: SubagentTopic | "*", handler: (msg: MeshMessage) => void): boolean {
    const set = this.subscribers.get(topic);
    if (set) {
      return set.delete(handler);
    }
    return false;
  }

  publish(msg: MeshMessage): void {
    // O(1) circular ring buffer bounded to MESH_HISTORY_MAX so long-running
    // sessions neither grow unbounded nor pay O(N) splice shifting on overflow.
    if (this.historySize < MESH_HISTORY_MAX) {
      const tail = (this.historyHead + this.historySize) % MESH_HISTORY_MAX;
      this.historyBuf[tail] = msg;
      this.historySize++;
    } else {
      this.historyBuf[this.historyHead] = msg;
      this.historyHead = (this.historyHead + 1) % MESH_HISTORY_MAX;
    }

    const topicHandlers = this.subscribers.get(msg.topic);
    if (topicHandlers) {
      for (const h of topicHandlers) {
        try {
          h(msg);
        } catch (err) {
          console.error(`SubagentMesh handler error on topic '${msg.topic}':`, err);
        }
      }
    }

    const wildcardHandlers = this.subscribers.get("*");
    if (wildcardHandlers) {
      for (const h of wildcardHandlers) {
        try {
          h(msg);
        } catch (err) {
          console.error("SubagentMesh handler error on wildcard topic '*':", err);
        }
      }
    }
  }

  getHistory(filter?: { topic?: SubagentTopic; correlationId?: string }): MeshMessage[] {
    const topic = filter?.topic;
    const correlationId = filter?.correlationId;
    const result: MeshMessage[] = [];
    for (let i = 0; i < this.historySize; i++) {
      const m = this.historyBuf[(this.historyHead + i) % MESH_HISTORY_MAX]!;
      if (topic && m.topic !== topic) continue;
      if (correlationId && m.correlationId !== correlationId) continue;
      result.push(m);
    }
    return result;
  }

  subscriberCount(topic?: SubagentTopic | "*"): number {
    if (topic) {
      return this.subscribers.get(topic)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.subscribers.values()) {
      total += set.size;
    }
    return total;
  }

  clear(): void {
    this.subscribers.clear();
    this.historyBuf = [];
    this.historyHead = 0;
    this.historySize = 0;
  }
}

// ============================================================================
// BlackboardStream (Persistent JSONL IPC)
// ============================================================================

const BLACKBOARD_TAIL_WINDOW_BYTES = 256 * 1024;

function sanitizeCorrelationId(raw: string): string {
  const cleaned = (typeof raw === "string" ? raw : "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return cleaned.length > 0 ? cleaned : "default";
}

function parseJsonlMessages(text: string): MeshMessage[] {
  const messages: MeshMessage[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null && parsed.id && parsed.topic) {
        messages.push(parsed);
      }
    } catch {
      // Graceful corrupt line recovery
    }
  }
  return messages;
}

/** Maximum state JSON size read from disk (2 MiB). */
const MAX_STATE_FILE_BYTES = 2 * 1024 * 1024;

/** Maximum blackboard bytes read into memory in a single `readAll` / `readSince` (16 MiB). */
export const MAX_BLACKBOARD_READ_BYTES = 16 * 1024 * 1024;

/**
 * Threshold below which single-write O_APPEND is atomic on POSIX filesystems
 * without spawning an external `flock` subprocess.
 */
export const BLACKBOARD_ATOMIC_APPEND_MAX_BYTES = 4096;

function assertSafeStateFile(candidatePath: string): void {
  const st = fs.lstatSync(candidatePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`refusing symlinked or non-regular state file: ${candidatePath}`);
  }
  if (st.size > MAX_STATE_FILE_BYTES) {
    throw new Error(`state file exceeds ${MAX_STATE_FILE_BYTES} bytes: ${candidatePath}`);
  }
}

export class BlackboardStream {
  private basePath: string;
  private correlationId: string;
  private filePath: string;
  private jumboWriteQueue: Promise<void> = Promise.resolve();

  constructor(options: { basePath?: string; correlationId: string }) {
    this.correlationId = sanitizeCorrelationId(options.correlationId);
    const resolvedBase = path.resolve(
      options.basePath ?? path.join(os.homedir(), ".pi", "agent", "relay", "blackboard"),
    );
    this.basePath = resolvedBase;
    if (!fs.existsSync(this.basePath)) {
      fs.mkdirSync(this.basePath, { recursive: true });
    }
    const candidatePath = path.resolve(this.basePath, `${this.correlationId}.jsonl`);
    const basePrefix = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
    if (!candidatePath.startsWith(basePrefix)) {
      throw new Error(`BlackboardStream filePath escaped basePath: ${candidatePath}`);
    }
    this.filePath = candidatePath;
  }

  getFilePath(): string {
    return this.filePath;
  }

  /** Reject symlinks and non-regular files before mutating `candidatePath`; allow ENOENT. */
  private async assertAppendTargetSafe(candidatePath: string): Promise<void> {
    try {
      const st = await fs.promises.lstat(candidatePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`refusing symlinked or non-regular blackboard file: ${candidatePath}`);
      }
    } catch (err: any) {
      if (err && err.code === "ENOENT") {
        return;
      }
      throw err;
    }
  }

  async append(msg: MeshMessage): Promise<void> {
    const line = JSON.stringify(msg) + "\n";

    // Zero-spawn O_APPEND fast-path for single-line writes below 4096 UTF-8 bytes.
    if (Buffer.byteLength(line, "utf-8") < BLACKBOARD_ATOMIC_APPEND_MAX_BYTES) {
      await this.assertAppendTargetSafe(this.filePath);
      await fs.promises.appendFile(this.filePath, line, "utf-8");
      return;
    }

    // Serialize >=4096B writes and fallbacks per instance so concurrent jumbo appends never interleave.
    const prev = this.jumboWriteQueue;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.jumboWriteQueue = prev.then(
      () => current,
      () => current,
    );
    await prev;
    try {
      await this.appendJumboLine(line);
    } finally {
      release();
    }
  }

  private async appendJumboLine(line: string): Promise<void> {
    await this.assertAppendTargetSafe(this.filePath);
    const lockPath = `${this.filePath}.lock`;
    await this.assertAppendTargetSafe(lockPath);

    return new Promise<void>((resolve, reject) => {
      let resolved = false;
      const safeResolve = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };
      const safeReject = (err: Error) => {
        if (!resolved) {
          resolved = true;
          reject(err);
        }
      };
      // A single-run guard for the direct-append fallback. The 'error', 'close',
      // and stdin-error handlers can all fire for one failed spawn (e.g. flock
      // missing), and each previously called appendFile independently, writing
      // the SAME message multiple times to the shared blackboard. `resolved`
      // only dedupes the promise settle, not the append itself.
      let fellBack = false;
      const fallbackAppend = () => {
        if (fellBack) return;
        fellBack = true;
        this.assertAppendTargetSafe(this.filePath)
          .then(() => fs.promises.appendFile(this.filePath, line, "utf-8"))
          .then(safeResolve, safeReject);
      };

      try {
        const proc = child_process.spawn(
          "flock",
          ["-x", lockPath, "tee", "-a", this.filePath],
          { stdio: ["pipe", "ignore", "pipe"] }
        );

        proc.stdin.on("error", fallbackAppend);
        proc.on("error", fallbackAppend);

        proc.on("close", (code) => {
          if (code === 0) {
            safeResolve();
          } else {
            fallbackAppend();
          }
        });

        proc.stdin.write(line, "utf-8", (err) => {
          if (err) {
            fallbackAppend();
          } else {
            proc.stdin.end();
          }
        });
      } catch {
        fallbackAppend();
      }
    });
  }

  /** Leaf-only lstat guard: returns the regular-file stats, or null when absent/symlinked/non-regular. */
  private async lstatSafe(): Promise<fs.Stats | null> {
    try {
      const st = await fs.promises.lstat(this.filePath);
      return !st.isSymbolicLink() && st.isFile() ? st : null;
    } catch {
      return null;
    }
  }

  async readAll(): Promise<MeshMessage[]> {
    const st = await this.lstatSafe();
    if (!st) {
      return [];
    }
    if (st.size > MAX_BLACKBOARD_READ_BYTES) {
      // Keep the newest bounded tail, aligned to a line boundary on raw bytes.
      const start = st.size - MAX_BLACKBOARD_READ_BYTES;
      const fh = await fs.promises.open(this.filePath, "r");
      try {
        const buf = Buffer.allocUnsafe(MAX_BLACKBOARD_READ_BYTES);
        let totalRead = 0;
        while (totalRead < MAX_BLACKBOARD_READ_BYTES) {
          const { bytesRead } = await fh.read(
            buf,
            totalRead,
            MAX_BLACKBOARD_READ_BYTES - totalRead,
            start + totalRead,
          );
          if (bytesRead <= 0) break;
          totalRead += bytesRead;
        }
        let slice = buf.subarray(0, totalRead);
        const firstNl = slice.indexOf(0x0a);
        slice = firstNl < 0 ? slice.subarray(slice.length) : slice.subarray(firstNl + 1);
        return parseJsonlMessages(slice.toString("utf-8"));
      } finally {
        await fh.close();
      }
    }
    const content = await fs.promises.readFile(this.filePath, "utf-8");
    return parseJsonlMessages(content);
  }

  async readSince(
    byteOffset = 0,
    maxBytes: number = MAX_BLACKBOARD_READ_BYTES,
  ): Promise<{ messages: MeshMessage[]; nextOffset: number }> {
    const stat = await this.lstatSafe();
    if (!stat) {
      return { messages: [], nextOffset: 0 };
    }
    const startOffset =
      Number.isFinite(byteOffset) && byteOffset > 0 && byteOffset <= stat.size
        ? Math.floor(byteOffset)
        : 0;
    if (startOffset === stat.size) {
      return { messages: [], nextOffset: stat.size };
    }
    const effectiveCap =
      Number.isFinite(maxBytes) && maxBytes > 0
        ? Math.min(Math.floor(maxBytes), MAX_BLACKBOARD_READ_BYTES)
        : MAX_BLACKBOARD_READ_BYTES;
    let effectiveStart = startOffset;
    let truncatedHead = false;
    if (stat.size - startOffset > effectiveCap) {
      // Match readAll(): keep the newest bounded tail capped at MAX_BLACKBOARD_READ_BYTES.
      effectiveStart = stat.size - effectiveCap;
      truncatedHead = true;
    }
    const len = stat.size - effectiveStart;
    const fh = await fs.promises.open(this.filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(len);
      let totalRead = 0;
      while (totalRead < len) {
        const { bytesRead } = await fh.read(buf, totalRead, len - totalRead, effectiveStart + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      let slice = buf.subarray(0, totalRead);
      let leadingSkip = 0;
      if (truncatedHead) {
        // Drop any partial leading line created by tail-clamping on raw bytes.
        const firstNl = slice.indexOf(0x0a);
        if (firstNl < 0) {
          return { messages: [], nextOffset: effectiveStart };
        }
        leadingSkip = firstNl + 1;
        slice = slice.subarray(leadingSkip);
      }
      // Scan raw 0x0a ('\n') in bytes before UTF-8 decoding so partial multibyte
      // sequences or invalid bytes never shift `consumedBytes` out of alignment.
      const lastNlByte = slice.lastIndexOf(0x0a);
      if (lastNlByte < 0) {
        return { messages: [], nextOffset: effectiveStart + leadingSkip };
      }
      const consumedBytes = lastNlByte + 1;
      const complete = slice.subarray(0, consumedBytes).toString("utf-8");
      const messages = parseJsonlMessages(complete);
      return { messages, nextOffset: effectiveStart + leadingSkip + consumedBytes };
    } finally {
      await fh.close();
    }
  }

  /**
   * Compact the JSONL log atomically: strips corrupt/unparseable lines,
   * optionally deduplicates repeated message IDs (retaining the latest entry in
   * chronological order), and optionally trims to the most recent `maxMessages`.
   */
  async compact(options?: {
    maxMessages?: number;
    deduplicateById?: boolean;
  }): Promise<{ beforeCount: number; afterCount: number; bytesSaved: number }> {
    const st = await this.lstatSafe();
    if (!st) {
      return { beforeCount: 0, afterCount: 0, bytesSaved: 0 };
    }
    const beforeBytes = st.size;
    const messages = await this.readAll();
    const beforeCount = messages.length;

    let compacted = messages;
    if (options?.deduplicateById ?? true) {
      const lastIdxById = new Map<string, number>();
      for (let i = 0; i < compacted.length; i++) {
        lastIdxById.set(compacted[i].id, i);
      }
      compacted = compacted.filter((m, idx) => lastIdxById.get(m.id) === idx);
    }

    if (options?.maxMessages !== undefined && Number.isFinite(options.maxMessages)) {
      const cap = Math.max(0, Math.floor(options.maxMessages));
      if (compacted.length > cap) {
        compacted = compacted.slice(-cap);
      }
    }

    const serialized =
      compacted.length > 0 ? compacted.map((m) => JSON.stringify(m)).join("\n") + "\n" : "";
    await this.assertAppendTargetSafe(this.filePath);
    writeFileAtomic(this.filePath, serialized);
    const afterBytes = Buffer.byteLength(serialized, "utf-8");
    return {
      beforeCount,
      afterCount: compacted.length,
      bytesSaved: Math.max(0, beforeBytes - afterBytes),
    };
  }

  async readRecent(limit = 10): Promise<MeshMessage[]> {
    if (Number.isNaN(limit) || limit <= 0) {
      return [];
    }
    if (!Number.isFinite(limit)) {
      return this.readAll();
    }
    const targetLimit = Math.floor(limit);
    if (targetLimit <= 0) {
      return [];
    }
    const stat = await this.lstatSafe();
    if (!stat) {
      return [];
    }
    if (stat.size === 0) {
      return [];
    }
    if (stat.size <= BLACKBOARD_TAIL_WINDOW_BYTES) {
      const all = await this.readAll();
      return all.slice(-targetLimit);
    }

    const fh = await fs.promises.open(this.filePath, "r");
    try {
      let windowBytes = Math.min(
        stat.size,
        Math.max(BLACKBOARD_TAIL_WINDOW_BYTES, targetLimit * 4096),
      );
      while (true) {
        const start = Math.max(0, stat.size - windowBytes);
        const len = stat.size - start;
        const buf = Buffer.allocUnsafe(len);
        let totalRead = 0;
        while (totalRead < len) {
          const { bytesRead } = await fh.read(buf, totalRead, len - totalRead, start + totalRead);
          if (bytesRead <= 0) break;
          totalRead += bytesRead;
        }
        let slice = buf.subarray(0, totalRead);
        if (start > 0) {
          // Align to first newline byte before UTF-8 decoding to drop any partial leading line.
          const firstNl = slice.indexOf(0x0a);
          slice = firstNl < 0 ? slice.subarray(slice.length) : slice.subarray(firstNl + 1);
        }
        const messages = parseJsonlMessages(slice.toString("utf-8"));
        if (messages.length >= targetLimit || start === 0) {
          return messages.slice(-targetLimit);
        }
        windowBytes = Math.min(stat.size, windowBytes * 2);
      }
    } finally {
      await fh.close();
    }
  }

  close(): void {
    // Stream resource cleanup
  }
}

/**
 * Remove expired blackboard `.jsonl`, `.jsonl.lock`, `.state.json.bak`, and
 * `*.corrupt-*` files left behind by completed or crashed daemon/mesh sessions
 * while preserving active `.state.json` and `stigmergy.json` files.
 */
export function pruneStaleBlackboardFiles(
  basePath: string = path.join(os.homedir(), ".pi", "agent", "relay", "blackboard"),
  maxAgeMs: number = 24 * 60 * 60 * 1000,
  now: number = Date.now(),
): number {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return 0;
  if (!fs.existsSync(basePath)) return 0;
  let removed = 0;
  try {
    for (const entry of fs.readdirSync(basePath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (name === "stigmergy.json" || name.endsWith(".state.json")) continue;
      const isPrunable =
        name.endsWith(".jsonl") ||
        name.endsWith(".jsonl.lock") ||
        name.endsWith(".state.json.bak") ||
        /\.corrupt-/.test(name);
      if (!isPrunable) continue;
      const full = path.join(basePath, name);
      try {
        const st = fs.lstatSync(full);
        if (!st.isFile()) continue;
        if (now - st.mtimeMs > maxAgeMs) {
          fs.unlinkSync(full);
          removed++;
        }
      } catch {
        // best-effort cleanup
      }
    }
  } catch {
    // ignore unreadable directory
  }
  return removed;
}

// ============================================================================
// Causal DAG Integrity & Stall Watchdog (standalone helpers)
// ============================================================================

/** Maximum parent-chain depth considered during DAG validation (cycle-safe). */
export const MESH_DAG_MAX_DEPTH = 1024;

export interface MeshDagValidationResult {
  valid: boolean;
  danglingParents: string[];
  cycles: string[];
}

function getMessageParentIds(msg: MeshMessage): string[] {
  const parents: string[] = [];
  const seen = new Set<string>();
  if (msg.parentMessageId) {
    seen.add(msg.parentMessageId);
    parents.push(msg.parentMessageId);
  }
  if (Array.isArray(msg.parentMessageIds)) {
    for (const pid of msg.parentMessageIds) {
      if (typeof pid === "string" && pid.length > 0 && !seen.has(pid)) {
        seen.add(pid);
        parents.push(pid);
      }
    }
  }
  return parents;
}

function formatCyclicScc(scc: string[], adj: Map<string, string[]>): string {
  if (scc.length === 1) {
    return `${scc[0]} -> ${scc[0]}`;
  }
  const sccSet = new Set(scc);
  const sorted = [...scc].sort();
  const start = sorted[0];
  const ordered: string[] = [start];
  const visited = new Set<string>([start]);
  let cur = start;
  while (ordered.length < scc.length) {
    const nexts = (adj.get(cur) ?? []).filter((n) => sccSet.has(n) && !visited.has(n));
    if (nexts.length === 0) break;
    nexts.sort();
    const next = nexts[0];
    visited.add(next);
    ordered.push(next);
    cur = next;
  }
  if (ordered.length < scc.length) {
    for (const id of sorted) {
      if (!visited.has(id)) ordered.push(id);
    }
  }
  return `${ordered.join(" -> ")} -> ${start}`;
}

export function validateCausalDagMessages(messages: MeshMessage[]): MeshDagValidationResult {
  const byId = new Map<string, MeshMessage>();
  for (const m of messages) {
    byId.set(m.id, m);
  }

  const danglingParents: string[] = [];
  const adj = new Map<string, string[]>();
  for (const m of messages) {
    const parents = getMessageParentIds(m);
    const existingParents: string[] = [];
    for (const pid of parents) {
      if (!byId.has(pid)) {
        danglingParents.push(`${m.id} -> missing:${pid}`);
      } else {
        existingParents.push(pid);
      }
    }
    adj.set(m.id, existingParents);
  }

  // Iterative Tarjan SCC over parent edges (supports single- and multi-parent
  // graphs linearly in O(V + E) without JS call-stack recursion limits, yielding
  // exactly one deterministic cycle report per cyclic strongly connected component).
  const indexMap = new Map<string, number>();
  const lowlinkMap = new Map<string, number>();
  const onStack = new Set<string>();
  const tarjanStack: string[] = [];
  const cycleSet = new Set<string>();
  let nextIndex = 0;

  interface TarjanFrame {
    v: string;
    neighbors: string[];
    ni: number;
  }

  for (const startId of byId.keys()) {
    if (indexMap.has(startId)) continue;

    indexMap.set(startId, nextIndex);
    lowlinkMap.set(startId, nextIndex);
    nextIndex++;
    tarjanStack.push(startId);
    onStack.add(startId);

    const callStack: TarjanFrame[] = [
      { v: startId, neighbors: adj.get(startId) ?? [], ni: 0 },
    ];

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      if (frame.ni < frame.neighbors.length) {
        const w = frame.neighbors[frame.ni++];
        if (!indexMap.has(w)) {
          indexMap.set(w, nextIndex);
          lowlinkMap.set(w, nextIndex);
          nextIndex++;
          tarjanStack.push(w);
          onStack.add(w);
          callStack.push({ v: w, neighbors: adj.get(w) ?? [], ni: 0 });
        } else if (onStack.has(w)) {
          const curLow = lowlinkMap.get(frame.v)!;
          const wIdx = indexMap.get(w)!;
          if (wIdx < curLow) {
            lowlinkMap.set(frame.v, wIdx);
          }
        }
      } else {
        callStack.pop();
        const v = frame.v;
        const vLow = lowlinkMap.get(v)!;
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1].v;
          const parentLow = lowlinkMap.get(parent)!;
          if (vLow < parentLow) {
            lowlinkMap.set(parent, vLow);
          }
        }
        if (vLow === indexMap.get(v)) {
          const scc: string[] = [];
          while (true) {
            const w = tarjanStack.pop()!;
            onStack.delete(w);
            scc.push(w);
            if (w === v) break;
          }
          const isCycle =
            scc.length > 1 ||
            (scc.length === 1 && (adj.get(scc[0])?.includes(scc[0]) ?? false));
          if (isCycle) {
            cycleSet.add(formatCyclicScc(scc, adj));
          }
        }
      }
    }
  }

  const cycles = Array.from(cycleSet);
  return {
    valid: danglingParents.length === 0 && cycles.length === 0,
    danglingParents,
    cycles,
  };
}

/**
 * Airlock-style selective downstream taint containment (arXiv:2611.06727):
 * Given one or more alerted/blocked message IDs, quarantine only the alerted
 * node(s) and their causal descendants while leaving healthy sibling branches
 * untouched.
 */
export function traceTaintedSubgraph(
  messages: MeshMessage[],
  alertMsgIds: string | readonly string[],
): { taintedIds: Set<string>; healthyIds: Set<string> } {
  const seeds = Array.isArray(alertMsgIds) ? alertMsgIds : [alertMsgIds];
  const children = new Map<string, string[]>();
  const allIds = new Set<string>();

  for (const m of messages) {
    allIds.add(m.id);
    for (const pid of getMessageParentIds(m)) {
      let list = children.get(pid);
      if (!list) {
        list = [];
        children.set(pid, list);
      }
      list.push(m.id);
    }
  }

  const taintedIds = new Set<string>();
  const queue: string[] = [];
  for (const seed of seeds) {
    if (seed && allIds.has(seed) && !taintedIds.has(seed)) {
      taintedIds.add(seed);
      queue.push(seed);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    const nextChildren = children.get(cur);
    if (!nextChildren) continue;
    for (const childId of nextChildren) {
      if (!taintedIds.has(childId)) {
        taintedIds.add(childId);
        queue.push(childId);
      }
    }
  }

  const healthyIds = new Set<string>();
  for (const id of allIds) {
    if (!taintedIds.has(id)) healthyIds.add(id);
  }
  return { taintedIds, healthyIds };
}

export interface MeshStalledHandoff {
  correlationId: string;
  lastActivity: number;
  ageMs: number;
  messageCount: number;
}

/**
 * Parse a user-supplied positive-integer argument (e.g. a millisecond
 * threshold), falling back to `fallback` when the value is missing, non-numeric
 * (NaN), or not a positive finite number. Guards against a NaN threshold
 * silently disabling comparisons like `age > threshold`.
 */
export function parsePositiveIntArg(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function detectStalledHandoffsMessages(
  messagesByCorrelation: Map<string, MeshMessage[]>,
  staleMs = 300_000,
  now = Date.now()
): MeshStalledHandoff[] {
  const stalled: MeshStalledHandoff[] = [];
  for (const [correlationId, msgs] of messagesByCorrelation) {
    if (!msgs || msgs.length === 0) continue;
    const last = msgs[msgs.length - 1];
    // Use the newest timestamp across the correlation for the activity age, not
    // the last-APPENDED message — out-of-order arrival could otherwise make a
    // recently-active correlation look stale. Terminal-topic gating still uses
    // the last-appended message (the current handoff state).
    let lastActivity = last.timestamp;
    for (const m of msgs) {
      if (m.timestamp > lastActivity) lastActivity = m.timestamp;
    }
    const ageMs = now - lastActivity;
    if (ageMs > staleMs && last.topic !== "verification" && last.topic !== "blocker") {
      stalled.push({
        correlationId,
        lastActivity,
        ageMs,
        messageCount: msgs.length,
      });
    }
  }
  return stalled;
}

// ============================================================================
// CoordinatorEngine (Deduplication, Conflict Arbitration & DAG)
// ============================================================================

export interface CoordinatorEngineOptions {
  deduplicationWindowSize?: number;
  deduplicationTtlMs?: number;
  maxCorrelations?: number;
  maxMessagesPerCorrelation?: number;
}

export const DEFAULT_MAX_CORRELATIONS = 512;
export const DEFAULT_MAX_MESSAGES_PER_CORRELATION = 4096;

export class CoordinatorEngine {
  private deduplicationWindowSize: number;
  private deduplicationTtlMs: number;
  private maxCorrelations: number;
  private maxMessagesPerCorrelation: number;
  private seenHashes = new Map<string, number>();
  private messagesByCorrelation = new Map<string, MeshMessage[]>();

  constructor(options?: CoordinatorEngineOptions) {
    this.deduplicationWindowSize = Math.max(
      1,
      Math.floor(
        Number.isFinite(options?.deduplicationWindowSize)
          ? options!.deduplicationWindowSize!
          : 10000,
      ),
    );
    this.deduplicationTtlMs = Math.max(
      0,
      Number.isFinite(options?.deduplicationTtlMs)
        ? options!.deduplicationTtlMs!
        : 600000,
    );
    this.maxCorrelations = Math.max(
      1,
      Math.floor(
        Number.isFinite(options?.maxCorrelations)
          ? options!.maxCorrelations!
          : DEFAULT_MAX_CORRELATIONS,
      ),
    );
    this.maxMessagesPerCorrelation = Math.max(
      1,
      Math.floor(
        Number.isFinite(options?.maxMessagesPerCorrelation)
          ? options!.maxMessagesPerCorrelation!
          : DEFAULT_MAX_MESSAGES_PER_CORRELATION,
      ),
    );
  }

  /** Compatibility view over the O(1) insertion-ordered `seenHashes` Map. */
  private get hashQueue(): string[] {
    return Array.from(this.seenHashes.keys());
  }

  private computeSemanticHash(msg: MeshMessage): string {
    const senderId = typeof msg.sender === "string" ? msg.sender : (msg.sender?.id ?? "");
    const raw = `${msg.topic}:${msg.correlationId}:${senderId}:${canonicalizeJson(msg.payload)}`;
    return crypto.createHash("sha256").update(raw).digest("hex");
  }

  processMessage(msg: MeshMessage): { accepted: boolean; duplicate: boolean; reason?: string } {
    const now = Date.now();
    const hash = this.computeSemanticHash(msg);
    const existingTs = this.seenHashes.get(hash);

    if (existingTs !== undefined && now - existingTs < this.deduplicationTtlMs) {
      // Refresh LRU position while keeping original timestamp for TTL expiry.
      this.seenHashes.delete(hash);
      this.seenHashes.set(hash, existingTs);
      return { accepted: false, duplicate: true, reason: "Duplicate semantic hash" };
    }

    if (existingTs !== undefined) {
      // Expired entry: delete before re-inserting so insertion order moves to MRU.
      this.seenHashes.delete(hash);
    }

    while (this.seenHashes.size >= this.deduplicationWindowSize) {
      const oldest = this.seenHashes.keys().next().value;
      if (oldest === undefined) break;
      this.seenHashes.delete(oldest);
    }

    this.seenHashes.set(hash, now);

    let list = this.messagesByCorrelation.get(msg.correlationId);
    if (list) {
      // Refresh correlation LRU recency.
      this.messagesByCorrelation.delete(msg.correlationId);
      this.messagesByCorrelation.set(msg.correlationId, list);
    } else {
      while (this.messagesByCorrelation.size >= this.maxCorrelations) {
        const oldestCorr = this.messagesByCorrelation.keys().next().value;
        if (oldestCorr === undefined) break;
        this.messagesByCorrelation.delete(oldestCorr);
      }
      list = [];
      this.messagesByCorrelation.set(msg.correlationId, list);
    }

    list.push(msg);
    if (list.length > this.maxMessagesPerCorrelation) {
      list.splice(0, list.length - this.maxMessagesPerCorrelation);
    }

    return { accepted: true, duplicate: false };
  }

  arbitrateConflict(verdicts: VerificationPayload[], critiques: CritiquePayload[]): ArbitrationResult {
    // Rule 1: Deterministic failure supremacy
    for (const v of verdicts) {
      if (v.evidence && (!v.evidence.deterministicPass || v.evidence.exitCode !== 0)) {
        return { finalVerdict: "FAIL", blocked: true, reason: "Deterministic tool failure veto" };
      }
    }

    // Rule 2: Asymmetric safety veto (blocker)
    const hasBlocker =
      critiques.some((c) => c.severity === "blocker") ||
      verdicts.some((v) => v.findings?.some((f) => f.severity === "blocker"));

    if (hasBlocker) {
      return { finalVerdict: "FAIL", blocked: true, reason: "Active blocker critique" };
    }

    // Rule 3: Peer verdict consensus
    const hasFail = verdicts.some((v) => v.verdict === "FAIL");
    if (hasFail) {
      return { finalVerdict: "FAIL", blocked: false, reason: "Peer verification rejected" };
    }

    const allPass = verdicts.length > 0 && verdicts.every((v) => v.verdict === "PASS");
    if (allPass) {
      return { finalVerdict: "PASS", blocked: false };
    }

    return { finalVerdict: "FAIL", blocked: false, reason: "Inconclusive verification" };
  }

  buildCausalDag(correlationId: string): Map<string, MeshMessage[]> {
    const dag = new Map<string, MeshMessage[]>();
    const messages = this.messagesByCorrelation.get(correlationId) || [];

    for (const msg of messages) {
      for (const pid of getMessageParentIds(msg)) {
        let children = dag.get(pid);
        if (!children) {
          children = [];
          dag.set(pid, children);
        }
        children.push(msg);
      }
    }

    return dag;
  }

  /**
   * Validate that every non-null parentMessageId in a correlation references a
   * message that actually exists in the same correlation, and that parent
   * chains do not form cycles. Returns dangling references and cycle origins.
   */
  validateCausalDag(correlationId: string): ReturnType<typeof validateCausalDagMessages> {
    return validateCausalDagMessages(this.messagesByCorrelation.get(correlationId) || []);
  }

  traceTaintedSubgraph(
    correlationId: string,
    alertMsgIds?: string | readonly string[],
  ): ReturnType<typeof traceTaintedSubgraph> {
    const msgs = this.messagesByCorrelation.get(correlationId) || [];
    const seeds =
      alertMsgIds !== undefined
        ? alertMsgIds
        : msgs
            .filter(
              (m) =>
                m.topic === "blocker" ||
                (m.topic === "critique" && (m.payload as CritiquePayload | undefined)?.severity === "blocker"),
            )
            .map((m) => m.id);
    return traceTaintedSubgraph(msgs, seeds);
  }

  /**
   * Deadlock/watchdog sweep: returns correlations whose last recorded message
   * is older than `staleMs` and whose latest topic is not a terminal
   * verification/blocker handoff (i.e. likely stuck waiting on a peer).
   */
  detectStalledHandoffs(
    staleMs = 300_000,
    now = Date.now()
  ): ReturnType<typeof detectStalledHandoffsMessages> {
    return detectStalledHandoffsMessages(this.messagesByCorrelation, staleMs, now);
  }

  renderStatusLine(correlationId: string): string {
    const state = this.getActiveState(correlationId);
    return `[SUBAGENT MESH] Task: ${correlationId} | Status: ${state.status} | Confidence: ${(state.confidence * 100).toFixed(1)}% | Attempt: ${state.attempt} | Blockers: ${state.openBlockers} | Warnings: ${state.openWarnings}`;
  }

  getActiveState(correlationId: string): {
    status: string;
    confidence: number;
    openBlockers: number;
    openWarnings: number;
    attempt: number;
  } {
    const msgs = this.messagesByCorrelation.get(correlationId) || [];
    let blockers = 0;
    let warnings = 0;
    let latestConf = DEFAULT_PRIOR_CONFIDENCE;
    let status = "INIT";
    // Each remediation cycle resubmits a draft, so the number of draft messages
    // is the current attempt number (>=1 once any draft exists). Previously this
    // was hardcoded to 1, so the status line always showed "Attempt: 1".
    let draftCount = 0;

    for (const m of msgs) {
      if (m.topic === "draft") draftCount++;
      if (m.confidence) {
        latestConf = m.confidence.score;
      }
      if (m.topic === "critique") {
        const c = m.payload as CritiquePayload;
        if (c.severity === "blocker") blockers++;
        if (c.severity === "warning") warnings++;
      }
      if (m.topic === "verification") {
        const v = m.payload as VerificationPayload;
        if (v.verdict === "PASS" && latestConf >= GATE_CONFIDENCE_THRESHOLD && blockers === 0) {
          status = "GATE_READY";
        } else {
          status = "REMEDIATING";
        }
      } else if (m.topic === "draft") {
        status = "VERIFYING";
      }
    }

    return {
      status,
      confidence: latestConf,
      openBlockers: blockers,
      openWarnings: warnings,
      attempt: Math.max(1, draftCount),
    };
  }
}

// ============================================================================
// SharedExecutionState (SKILL.state multi-agent coordination substrate)
// ============================================================================

/**
 * A shared, schema-validated execution state Σ for multi-agent coordination.
 *
 * SKILL.state (arXiv:2608.26263 §7) notes that the explicit-state abstraction
 * extends naturally to multi-agent systems — a shared Σ acts as the central
 * coordination substrate instead of exchanging O(n^2) conversational transcripts
 * — but that concurrent writes require DETERMINISTIC conflict-resolution in the ⊕
 * merge operator, which the paper's single-agent setting does not exercise. This
 * class supplies exactly that missing piece, reusing the deterministic core
 * (`mergeConcurrentPatches` + `applyPatch`).
 *
 * It is an OPT-IN primitive available to subagent-mesh coordination code, not a
 * default path: the mesh's existing `CoordinatorEngine.getActiveState` still
 * derives status/confidence/attempt by folding the message log, and no mesh tool
 * auto-instantiates this class yet. Adopt it when a shared, schema-validated Σ is
 * preferable to re-deriving state from transcripts.
 *
 * Single-agent writes go through `apply`; a batch of concurrent writes from
 * different agents is resolved by `applyConcurrent` (last-writer-wins by
 * (ts, agentId); list fields union/append per schema) so every peer converges on
 * the same Σ regardless of message-arrival order.
 */
export const MESH_EXECUTION_STATE_SCHEMA: SkillStateSchema = {
  domain: "subagent-mesh",
  permissive: true,
  fields: {
    status: { type: "string", description: "Handoff lifecycle status" },
    attempt: { type: "number", description: "Current remediation attempt" },
    confidence: { type: "number", description: "Latest Bayesian confidence score" },
    openBlockers: { type: "list", listMerge: "union", description: "Active blocker message IDs" },
    openWarnings: { type: "list", listMerge: "union", description: "Active warning message IDs" },
    modifiedFiles: { type: "list", listMerge: "union", description: "Touched file paths" },
    taintedIds: { type: "list", listMerge: "union", description: "Quarantined downstream message IDs" },
    lastMessageId: { type: "string", description: "Latest accepted message ID" },
  },
};

export const MAX_STATE_LIST_ITEMS = 500;
export const MAX_STIGMERGY_SIGNALS = 1000;

export class SharedExecutionState {
  private schema: SkillStateSchema;
  private state: ExecutionState;

  constructor(schema: SkillStateSchema, initial: ExecutionState = {}) {
    this.schema = schema;
    this.state = JSON.parse(JSON.stringify(initial));
  }

  private enforceSchemaBounds(): void {
    for (const [k, def] of Object.entries(this.schema.fields)) {
      if (def.type === "list" && Array.isArray(this.state[k]) && this.state[k].length > MAX_STATE_LIST_ITEMS) {
        this.state[k] = this.state[k].slice(-MAX_STATE_LIST_ITEMS);
      }
    }
  }

  /** Current Σ (defensive copy — callers cannot mutate internal state). */
  get(): ExecutionState {
    return JSON.parse(JSON.stringify(this.state));
  }

  /** Serialized footprint of Σ (the bounded quantity SKILL.state maintains). */
  footprint(): number {
    return stateFootprintChars(this.state);
  }

  /**
   * Apply one agent's ΔΣ patch. Invalid patch -> rollback (Σ unchanged) so the
   * agent can retry; the runtime, not the model, owns validation.
   */
  apply(patch: StatePatch): { ok: boolean; errors: string[] } {
    try {
      const r = applyPatch(this.schema, this.state, patch);
      if (r.ok) {
        this.state = r.state;
        this.enforceSchemaBounds();
      }
      return { ok: r.ok, errors: r.errors };
    } catch (e: any) {
      // Defensive: any unexpected throw degrades to a clean rollback (Σ unchanged),
      // never an uncaught exception in a peer's write path.
      return { ok: false, errors: [e?.message ?? String(e)] };
    }
  }

  /**
   * Deterministically merge concurrent patches from multiple agents into one
   * patch, then apply it. Returns the contended keys so the coordinator can
   * surface genuine conflicts. Order-independent: the same set of patches always
   * yields the same Σ.
   */
  applyConcurrent(patches: ConcurrentPatch[]): { ok: boolean; errors: string[]; conflicts: string[] } {
    try {
      const { merged, conflicts } = mergeConcurrentPatches(this.schema, patches);
      const r = applyPatch(this.schema, this.state, merged);
      if (r.ok) {
        this.state = r.state;
        this.enforceSchemaBounds();
      }
      return { ok: r.ok, errors: r.errors, conflicts };
    } catch (e: any) {
      // Defensive: a hostile concurrent write must never crash the merge; roll back.
      return { ok: false, errors: [e?.message ?? String(e)], conflicts: [] };
    }
  }

  persistToDisk(filePath: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (fs.existsSync(filePath)) {
      try {
        assertSafeStateFile(filePath);
        JSON.parse(fs.readFileSync(filePath, "utf-8"));
        let bakSafe = true;
        try {
          const bakSt = fs.lstatSync(`${filePath}.bak`);
          bakSafe = !bakSt.isSymbolicLink() && bakSt.isFile();
        } catch {
          // no existing .bak
        }
        if (bakSafe) fs.copyFileSync(filePath, `${filePath}.bak`);
      } catch {
        // Don't overwrite healthy .bak with corrupt primary
      }
    }
    writeFileAtomic(filePath, JSON.stringify(this.state, null, 2));
  }

  static loadFromDisk(
    filePath: string,
    schema: SkillStateSchema,
    initial: ExecutionState = {},
  ): SharedExecutionState {
    const tryParseValidated = (candidatePath: string): SharedExecutionState | null => {
      if (!fs.existsSync(candidatePath)) return null;
      assertSafeStateFile(candidatePath);
      const parsed = JSON.parse(fs.readFileSync(candidatePath, "utf-8")) as ExecutionState;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("invalid state object");
      }
      const st = new SharedExecutionState(schema, initial);
      const res = st.apply(parsed as StatePatch);
      if (!res.ok && !schema.permissive) {
        throw new Error(res.errors.join("; "));
      }
      return res.ok ? st : new SharedExecutionState(schema, { ...initial, ...parsed });
    };

    if (fs.existsSync(filePath)) {
      try {
        const loaded = tryParseValidated(filePath);
        if (loaded) return loaded;
      } catch {
        try {
          fs.renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
        } catch {}
      }
    }

    try {
      const fromBak = tryParseValidated(`${filePath}.bak`);
      if (fromBak) return fromBak;
    } catch {
      // Fall back to initial state if backup is also corrupt.
    }

    return new SharedExecutionState(schema, initial);
  }
}

// ============================================================================
// PeerHandoffController (Autonomous Fix-Reverify State Machine)
// ============================================================================

export interface PeerHandoffControllerOptions {
  correlationId: string;
  maxAttempts?: number;
  makerModelFamily?: string;
  onGateReady?: (verdict: VerificationPayload) => void | Promise<void>;
  /**
   * Opt-in oscillation detection threshold (>= 2). When configured, calling
   * `recordAttemptSignature(...)` with a signature repeated at least this many
   * times automatically transitions the controller to `ESCALATED`. Unset by
   * default so standard `remediate()` attempt budgeting is unchanged.
   */
  oscillationThreshold?: number;
}

const DRAFT_NON_DISCLOSURE_KEYS = new Set([
  "authorConfidence",
  "authorInternalReasoning",
  "attemptNumber",
  "selfScore",
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * Strip Outcome Non-Disclosure self-evaluation fields and prototype-pollution
 * keys from a draft payload before peer review or blackboard publication.
 */
export function sanitizeDraftPayload<T extends Record<string, unknown>>(payload: T): T {
  const clean: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(payload)) {
    if (!DRAFT_NON_DISCLOSURE_KEYS.has(key)) {
      clean[key] = val;
    }
  }
  return clean as T;
}

export class PeerHandoffController {
  private state: HandoffState = "DRAFTING";
  private attempt = 1;
  private maxAttempts: number;
  private correlationId: string;
  private makerModelFamily?: string;
  private onGateReady?: (verdict: VerificationPayload) => void | Promise<void>;
  private oscillationThreshold?: number;
  private attemptSignatures: string[] = [];
  private signatureCounts = new Map<string, number>();

  constructor(options: PeerHandoffControllerOptions) {
    this.correlationId = options.correlationId;
    const rawMax = options.maxAttempts;
    const finiteMax =
      typeof rawMax === "number" && Number.isFinite(rawMax)
        ? Math.floor(rawMax)
        : MAX_ATTEMPTS_HARD_CAP;
    this.maxAttempts = Math.max(1, Math.min(MAX_ATTEMPTS_HARD_CAP, finiteMax));
    this.makerModelFamily = options.makerModelFamily;
    this.onGateReady = options.onGateReady;
    if (
      typeof options.oscillationThreshold === "number" &&
      Number.isFinite(options.oscillationThreshold)
    ) {
      this.oscillationThreshold = Math.max(2, Math.floor(options.oscillationThreshold));
    }
  }

  getState(): HandoffState {
    return this.state;
  }

  getAttemptCount(): number {
    return this.attempt;
  }

  getMakerModelFamily(): string | undefined {
    return this.makerModelFamily;
  }

  setMakerModelFamily(family: string | undefined): void {
    if (family) this.makerModelFamily = family;
  }

  submitDraft(
    payload: DraftPayload,
    _evidence?: ObjectiveVerificationEvidence
  ): { maskedPayload: DraftPayload; state: HandoffState } {
    if (this.state === "ESCALATED") {
      return {
        maskedPayload: sanitizeDraftPayload(payload),
        state: this.state,
      };
    }

    this.state = "VERIFYING";

    const inferredMaker = payload.makerModelFamily ?? inferModelFamily(payload.authorModel);
    if (inferredMaker) {
      this.makerModelFamily = inferredMaker;
    }

    // Outcome Non-Disclosure: mask author's confidence and internal reasoning
    return {
      maskedPayload: sanitizeDraftPayload(payload),
      state: this.state,
    };
  }

  receiveCritiques(critiques: CritiquePayload[]): { state: HandoffState; softCheckpoint?: boolean } {
    if (this.state === "ESCALATED") {
      return { state: this.state, softCheckpoint: false };
    }

    const hasIssues = critiques.some((c) => c.severity === "blocker" || c.severity === "warning");
    if (hasIssues) {
      this.state = "REMEDIATING";
    }

    return {
      state: this.state,
      softCheckpoint: this.attempt === SOFT_CHECKPOINT_ATTEMPT,
    };
  }

  receiveVerification(verdict: VerificationPayload): {
    state: HandoffState;
    actionRequired?: string;
    softCheckpoint?: boolean;
  } {
    if (this.state === "ESCALATED") {
      return { state: this.state };
    }

    const passEvidence = Boolean(
      verdict.evidence &&
      verdict.evidence.deterministicPass === true &&
      verdict.evidence.exitCode === 0
    );
    const noBlockers = !verdict.findings || !verdict.findings.some((f) => f.severity === "blocker");
    const makerFamily = verdict.makerModelFamily ?? this.makerModelFamily;
    const reviewerFamily = verdict.reviewerModelFamily ?? inferModelFamily(verdict.evaluatorModel);

    const conf = calculateConfidence({
      makerModelFamily: makerFamily,
      toolEvidence: verdict.evidence,
      peerReviews: [
        {
          score: verdict.verdict === "PASS" ? 1.0 : 0.0,
          modelTier: "XHigh",
          modelFamily: reviewerFamily,
        },
      ],
      critiques: verdict.findings,
    });

    if (verdict.verdict === "PASS" && passEvidence && noBlockers && conf.score >= GATE_CONFIDENCE_THRESHOLD) {
      this.state = "GATE_READY";
      if (this.onGateReady) {
        // onGateReady may return a Promise or throw synchronously; swallow both
        // so a callback failure never becomes an unhandled rejection or escapes
        // the handoff state machine.
        try {
          Promise.resolve(this.onGateReady(verdict)).catch(() => {});
        } catch {}
      }
    } else {
      this.state = "REMEDIATING";
    }

    return { state: this.state };
  }

  remediate(): { attempt: number; softCheckpoint: boolean; escalated: boolean } {
    if (this.state === "ESCALATED") {
      return { attempt: this.attempt, softCheckpoint: false, escalated: true };
    }

    this.attempt++;

    if (this.attempt > this.maxAttempts) {
      this.state = "ESCALATED";
      return { attempt: this.attempt, softCheckpoint: false, escalated: true };
    }

    const soft = this.attempt === SOFT_CHECKPOINT_ATTEMPT;
    return { attempt: this.attempt, softCheckpoint: soft, escalated: false };
  }

  /**
   * Opt-in attempt/failure signature tracking for oscillation detection
   * (e.g. A->A or A->B->A ping-pong loops). Only transitions to `ESCALATED`
   * automatically when `oscillationThreshold` was configured on the controller.
   */
  recordAttemptSignature(
    signature: string,
    thresholdOverride?: number,
  ): { count: number; oscillating: boolean; state: HandoffState } {
    const normalized = typeof signature === "string" ? signature.trim() : "";
    if (!normalized) {
      return { count: 0, oscillating: false, state: this.state };
    }

    if (this.attemptSignatures.length >= 64) {
      this.attemptSignatures.shift();
    }
    this.attemptSignatures.push(normalized);

    const count = (this.signatureCounts.get(normalized) ?? 0) + 1;
    this.signatureCounts.set(normalized, count);

    const effectiveThreshold =
      typeof thresholdOverride === "number" && Number.isFinite(thresholdOverride)
        ? Math.max(2, Math.floor(thresholdOverride))
        : (this.oscillationThreshold ?? 2);
    const oscillating = count >= effectiveThreshold;

    if (
      oscillating &&
      this.oscillationThreshold !== undefined &&
      this.state !== "ESCALATED" &&
      this.state !== "GATE_READY"
    ) {
      this.state = "ESCALATED";
    }

    return { count, oscillating, state: this.state };
  }

  getAttemptSignatures(): ReadonlyArray<string> {
    return [...this.attemptSignatures];
  }

  isOscillating(thresholdOverride?: number): boolean {
    const threshold =
      typeof thresholdOverride === "number" && Number.isFinite(thresholdOverride)
        ? Math.max(2, Math.floor(thresholdOverride))
        : (this.oscillationThreshold ?? 2);
    for (const count of this.signatureCounts.values()) {
      if (count >= threshold) return true;
    }
    return false;
  }
}

// ============================================================================
// Self-Organizing Topology Selector & Stigmergy Trace Board
// ============================================================================

export type TopologyKind =
  | "single"
  | "pipeline"
  | "fanout-fanin"
  | "producer-reviewer"
  | "supervisor";

export interface TopologyTaskProfile {
  estimatedTasks: number;
  fileOverlap: "low" | "high";
  risk: "low" | "high";
  contextBytes?: number;
}

export interface TopologyRecommendation {
  topology: TopologyKind;
  maxParallel: number;
  rationale: string;
}

/**
 * Dynamically pick the lowest-overhead effective topology for the task shape,
 * avoiding unnecessary multi-agent fan-out (Harness Tax) on trivial single tasks.
 */
export function selectSelfOrganizingTopology(profile: TopologyTaskProfile): TopologyRecommendation {
  const tasks = Math.max(1, Math.floor(profile.estimatedTasks || 1));
  const ctx = profile.contextBytes ?? 0;

  if (tasks <= 1 && profile.risk === "low" && ctx < 200_000) {
    return {
      topology: "single",
      maxParallel: 1,
      rationale: "Single trivial task: avoid multi-agent spawn overhead and preserve prefix cache.",
    };
  }
  if (tasks <= 2 && profile.risk === "high") {
    return {
      topology: "producer-reviewer",
      maxParallel: 2,
      rationale: "High-risk bounded scope: pair independent Maker + cross-family Checker without wide fan-out.",
    };
  }
  if (tasks >= 3 && profile.fileOverlap === "low" && ctx < 400_000) {
    return {
      topology: "fanout-fanin",
      maxParallel: 3,
      rationale: "Multiple independent low-overlap tasks: bounded 3-way parallel worktrees + secretary synthesis.",
    };
  }
  if (ctx >= 400_000 || (tasks >= 4 && profile.fileOverlap === "high")) {
    return {
      topology: "supervisor",
      maxParallel: 3,
      rationale: "High overlap or huge context: sequential frontier decomposition under central state owner.",
    };
  }
  return {
    topology: "pipeline",
    maxParallel: 1,
    rationale: "Dependent sequential stages with shared files: ordered pipeline prevents merge conflicts.",
  };
}

export type StigmergySignalKind =
  | "failing_test"
  | "blocker"
  | "spec_ready"
  | "patch_ready"
  | "verify_needed"
  | "hotspot_file";

export interface StigmergySignal {
  kind: StigmergySignalKind;
  target: string;
  strength: number;
  sources: string[];
  note?: string;
  updatedAt: number;
}

const SIGNAL_ROLE_MAP: Record<StigmergySignalKind, string> = {
  failing_test: "debugger",
  blocker: "teamwork_preview_critic",
  spec_ready: "teamwork_preview_worker",
  patch_ready: "teamwork_preview_reviewer",
  verify_needed: "code-reviewer",
  hotspot_file: "security-audit",
};

export function suggestRoleForSignal(kind: StigmergySignalKind): string {
  return SIGNAL_ROLE_MAP[kind];
}

export function signalEffectiveStrength(
  sig: Pick<StigmergySignal, "strength" | "updatedAt">,
  halfLifeMs: number,
  now: number = Date.now(),
): number {
  const safeHalfLife = Math.max(1000, halfLifeMs);
  const elapsed = Math.max(0, now - sig.updatedAt);
  return sig.strength * Math.pow(0.5, elapsed / safeHalfLife);
}

export class StigmergyBoard {
  private signals = new Map<string, StigmergySignal>();
  readonly halfLifeMs: number;

  constructor(halfLifeMs = 10 * 60 * 1000) {
    this.halfLifeMs = Math.max(1000, halfLifeMs);
  }

  emit(
    kind: StigmergySignalKind,
    target: string,
    source: string,
    note?: string,
    now: number = Date.now(),
  ): StigmergySignal {
    const key = `${kind}:${target}`;
    const existing = this.signals.get(key);
    const decayed = existing ? signalEffectiveStrength(existing, this.halfLifeMs, now) : 0;
    const strength = Math.min(1.0, Number((decayed + 0.45).toFixed(4)));
    const sources = existing ? Array.from(new Set([...existing.sources, source])) : [source];
    const next: StigmergySignal = {
      kind,
      target,
      strength,
      sources,
      note: note ?? existing?.note,
      updatedAt: now,
    };
    this.signals.set(key, next);
    if (this.signals.size > MAX_STIGMERGY_SIGNALS) {
      let weakestKey: string | undefined;
      let weakestStrength = Number.POSITIVE_INFINITY;
      let weakestUpdatedAt = Number.POSITIVE_INFINITY;
      for (const [candidateKey, candidateSig] of this.signals.entries()) {
        if (candidateKey === key) continue;
        const eff = signalEffectiveStrength(candidateSig, this.halfLifeMs, now);
        if (
          eff < weakestStrength ||
          (eff === weakestStrength && candidateSig.updatedAt < weakestUpdatedAt)
        ) {
          weakestStrength = eff;
          weakestUpdatedAt = candidateSig.updatedAt;
          weakestKey = candidateKey;
        }
      }
      if (weakestKey !== undefined) {
        this.signals.delete(weakestKey);
      }
    }
    return next;
  }

  activeSignals(now: number = Date.now(), minStrength = 0.1): StigmergySignal[] {
    const active: StigmergySignal[] = [];
    for (const [key, sig] of this.signals.entries()) {
      const effective = Number(signalEffectiveStrength(sig, this.halfLifeMs, now).toFixed(4));
      if (effective < minStrength) {
        this.signals.delete(key);
        continue;
      }
      active.push({ ...sig, strength: effective });
    }
    return active.sort((a, b) => b.strength - a.strength);
  }

  clear(): void {
    this.signals.clear();
  }

  persistToDisk(filePath: string, now: number = Date.now()): void {
    const active = this.activeSignals(now);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (fs.existsSync(filePath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(filePath, "utf-8"));
        if (Array.isArray(existing)) fs.copyFileSync(filePath, `${filePath}.bak`);
      } catch {}
    }
    writeFileAtomic(filePath, JSON.stringify(active, null, 2));
  }

  loadFromDisk(filePath: string, now: number = Date.now(), minStrength = 0.1): number {
    const loadCandidate = (candidatePath: string): number => {
      const parsed = JSON.parse(fs.readFileSync(candidatePath, "utf-8"));
      if (!Array.isArray(parsed)) throw new Error("stigmergy root must be array");
      let loaded = 0;
      for (const sig of parsed as StigmergySignal[]) {
        if (!sig || typeof sig.kind !== "string" || typeof sig.target !== "string") continue;
        if (typeof sig.strength !== "number" || !Number.isFinite(sig.strength) || sig.strength < 0) continue;
        const updatedAt = typeof sig.updatedAt === "number" && Number.isFinite(sig.updatedAt) ? sig.updatedAt : now;
        const clampedStrength = Math.min(1.0, sig.strength);
        const effective = signalEffectiveStrength({ strength: clampedStrength, updatedAt }, this.halfLifeMs, now);
        if (!Number.isFinite(effective) || effective < minStrength) continue;
        const sources = Array.isArray(sig.sources) ? sig.sources.filter((s) => typeof s === "string") : [];
        this.signals.set(`${sig.kind}:${sig.target}`, { ...sig, strength: clampedStrength, sources, updatedAt });
        loaded++;
        if (loaded >= MAX_STIGMERGY_SIGNALS) break;
      }
      return loaded;
    };

    if (fs.existsSync(filePath)) {
      try {
        return loadCandidate(filePath);
      } catch {
        try {
          fs.renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
        } catch {}
      }
    }
    const bakPath = `${filePath}.bak`;
    if (fs.existsSync(bakPath)) {
      try {
        return loadCandidate(bakPath);
      } catch {}
    }
    return 0;
  }
}

// ============================================================================
// AdaptiveConcurrencyLimiter (Opt-In AIMD / TCP-Vegas Concurrency Controller)
// ============================================================================

export interface AdaptiveConcurrencyOptions {
  minLimit?: number;
  maxLimit?: number;
  initialLimit?: number;
  /** AIMD additive increase step on healthy completions (default 1). */
  additiveIncrease?: number;
  /** AIMD multiplicative decrease factor on failure/congestion, in (0, 1) (default 0.5). */
  backoffRatio?: number;
  /** Vegas lower queue-estimate threshold for additive growth (default 1). */
  vegasAlpha?: number;
  /** Vegas upper queue-estimate threshold for proactive backoff (default 3). */
  vegasBeta?: number;
  /** EWMA smoothing factor for RTT tracking, in (0, 1] (default 0.2). */
  rttSmoothing?: number;
  /** Sample window before baseline minRtt gently adapts upward (default 200). */
  minRttWindow?: number;
}

export interface AdaptiveConcurrencySnapshot {
  limit: number;
  effectiveLimit: number;
  inFlight: number;
  queued: number;
  minRttMs: number | null;
  smoothedRttMs: number | null;
  samples: number;
  drops: number;
}

/**
 * Opt-in hybrid AIMD + TCP-Vegas adaptive concurrency controller.
 *
 * - On healthy samples with low latency queuing (`queue <= vegasAlpha`), grows
 *   concurrency additively (`+additiveIncrease`) up to `maxLimit`.
 * - On RTT inflation signaling queue buildup (`queue >= vegasBeta`), proactively
 *   reduces concurrency before timeouts occur.
 * - On explicit failures/rate-limits (`onFailure`), applies AIMD multiplicative
 *   backoff (`limit * backoffRatio`) down to `minLimit`.
 */
export class AdaptiveConcurrencyLimiter {
  readonly minLimit: number;
  readonly maxLimit: number;
  readonly initialLimit: number;
  private readonly additiveIncrease: number;
  private readonly backoffRatio: number;
  private readonly vegasAlpha: number;
  private readonly vegasBeta: number;
  private readonly rttSmoothing: number;
  private readonly minRttWindow: number;

  private limit: number;
  private inFlight = 0;
  private waitQueue: Array<() => void> = [];
  private waitHead = 0;
  private minRttMs: number | null = null;
  private smoothedRttMs: number | null = null;
  private samples = 0;
  private samplesSinceMinRtt = 0;
  private drops = 0;

  constructor(options?: AdaptiveConcurrencyOptions) {
    this.minLimit = Math.max(
      1,
      Math.floor(Number.isFinite(options?.minLimit) ? options!.minLimit! : 1),
    );
    this.maxLimit = Math.max(
      this.minLimit,
      Math.floor(Number.isFinite(options?.maxLimit) ? options!.maxLimit! : 16),
    );
    const rawInit = Number.isFinite(options?.initialLimit)
      ? options!.initialLimit!
      : Math.min(4, this.maxLimit);
    this.initialLimit = Math.max(this.minLimit, Math.min(this.maxLimit, Math.floor(rawInit)));
    this.limit = this.initialLimit;

    this.additiveIncrease =
      Number.isFinite(options?.additiveIncrease) && options!.additiveIncrease! > 0
        ? options!.additiveIncrease!
        : 1;
    this.backoffRatio =
      Number.isFinite(options?.backoffRatio) &&
      options!.backoffRatio! > 0 &&
      options!.backoffRatio! < 1
        ? options!.backoffRatio!
        : 0.5;
    this.vegasAlpha =
      Number.isFinite(options?.vegasAlpha) && options!.vegasAlpha! >= 0
        ? options!.vegasAlpha!
        : 1;
    this.vegasBeta =
      Number.isFinite(options?.vegasBeta) && options!.vegasBeta! > this.vegasAlpha
        ? options!.vegasBeta!
        : Math.max(this.vegasAlpha + 1, 3);
    this.rttSmoothing =
      Number.isFinite(options?.rttSmoothing) &&
      options!.rttSmoothing! > 0 &&
      options!.rttSmoothing! <= 1
        ? options!.rttSmoothing!
        : 0.2;
    this.minRttWindow = Math.max(
      10,
      Math.floor(Number.isFinite(options?.minRttWindow) ? options!.minRttWindow! : 200),
    );
  }

  getLimit(): number {
    return Math.max(this.minLimit, Math.min(this.maxLimit, Math.floor(this.limit)));
  }

  getSnapshot(): AdaptiveConcurrencySnapshot {
    return {
      limit: this.limit,
      effectiveLimit: this.getLimit(),
      inFlight: this.inFlight,
      queued: this.waitQueue.length - this.waitHead,
      minRttMs: this.minRttMs,
      smoothedRttMs: this.smoothedRttMs,
      samples: this.samples,
      drops: this.drops,
    };
  }

  /** Record a completed sample's RTT (Vegas queue-gradient + AIMD additive increase). */
  onSuccess(rttMs: number): number {
    const safeRtt = Number.isFinite(rttMs) && rttMs > 0 ? rttMs : 0.001;
    this.samples++;
    if (this.minRttMs === null || safeRtt < this.minRttMs) {
      this.minRttMs = safeRtt;
      this.samplesSinceMinRtt = 0;
    } else {
      this.samplesSinceMinRtt++;
      if (this.samplesSinceMinRtt >= this.minRttWindow) {
        this.minRttMs = safeRtt;
        this.samplesSinceMinRtt = 0;
      }
    }

    this.smoothedRttMs =
      this.smoothedRttMs === null
        ? safeRtt
        : this.rttSmoothing * safeRtt + (1 - this.rttSmoothing) * this.smoothedRttMs;

    const estimatedQueue = this.limit * (1 - this.minRttMs / safeRtt);
    if (estimatedQueue <= this.vegasAlpha) {
      this.limit = Math.min(this.maxLimit, this.limit + this.additiveIncrease);
    } else if (estimatedQueue >= this.vegasBeta) {
      this.limit = Math.max(this.minLimit, this.limit - Math.max(1, this.additiveIncrease));
    }

    this.drainWaiters();
    return this.getLimit();
  }

  /** Record a drop/timeout/rate-limit failure (AIMD multiplicative backoff). */
  onFailure(): number {
    this.samples++;
    this.drops++;
    this.limit = Math.max(this.minLimit, this.limit * this.backoffRatio);
    return this.getLimit();
  }

  /** Reset adaptive window and RTT baseline without disturbing in-flight permits. */
  reset(): void {
    this.limit = this.initialLimit;
    this.minRttMs = null;
    this.smoothedRttMs = null;
    this.samples = 0;
    this.samplesSinceMinRtt = 0;
    this.drops = 0;
    this.drainWaiters();
  }

  private createReleaseHandle(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight = Math.max(0, this.inFlight - 1);
      this.drainWaiters();
    };
  }

  private drainWaiters(): void {
    while (this.waitHead < this.waitQueue.length && this.inFlight < this.getLimit()) {
      const wake = this.waitQueue[this.waitHead++];
      this.inFlight++;
      wake();
    }
    if (this.waitHead > 0 && this.waitHead >= this.waitQueue.length) {
      this.waitQueue = [];
      this.waitHead = 0;
    } else if (this.waitHead > 64 && this.waitHead * 2 >= this.waitQueue.length) {
      this.waitQueue = this.waitQueue.slice(this.waitHead);
      this.waitHead = 0;
    }
  }

  /** Attempt a non-blocking permit acquisition; returns a release callback or null. */
  tryAcquire(): (() => void) | null {
    if (this.inFlight >= this.getLimit()) {
      return null;
    }
    this.inFlight++;
    return this.createReleaseHandle();
  }

  /** Acquire a concurrency permit, queuing FIFO if currently at effectiveLimit. */
  acquire(): Promise<() => void> {
    const immediate = this.tryAcquire();
    if (immediate) {
      return Promise.resolve(immediate);
    }
    return new Promise<() => void>((resolve) => {
      this.waitQueue.push(() => resolve(this.createReleaseHandle()));
    });
  }

  /** Run an async task under the adaptive limiter, updating AIMD/Vegas automatically. */
  async run<T>(
    fn: () => Promise<T>,
    options?: { isDropError?: (err: unknown) => boolean },
  ): Promise<T> {
    const release = await this.acquire();
    const t0 = performance.now();
    try {
      const result = await fn();
      this.onSuccess(Math.max(0.001, performance.now() - t0));
      return result;
    } catch (err) {
      const shouldDrop = options?.isDropError ? options.isDropError(err) : true;
      if (shouldDrop) {
        this.onFailure();
      }
      throw err;
    } finally {
      release();
    }
  }
}
