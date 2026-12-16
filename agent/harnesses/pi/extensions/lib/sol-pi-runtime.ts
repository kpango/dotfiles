/**
 * Lazy-loaded cold runtime & command handlers for `sol-pi.ts`.
 *
 * Keeps `node:crypto`, Evidence-Preserving Reducer execution, online boundary
 * compaction execution, Evolution trace writing, fused `then_run`, and `/sol-pi`
 * dashboard formatting off the Pi extension startup hot path.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  analyzePlanTransition,
  archiveObservation,
  archiveTokensFor,
  COMPACTION_FAILED_RESUME_REMINDER,
  compactionInstructions,
  containsLikelySecret,
  decideCompaction,
  DEFAULT_NATIVE_SUMMARY_TOKEN_ESTIMATE,
  DIAGNOSTIC_COMMAND,
  effectiveCacheWriteReadRatio,
  estimateMessageTokens,
  evaluateOnlineCompaction,
  evidenceReceiptText,
  EXIT_STATUS_LINE,
  extractWrittenPaths,
  formatPlanSnapshot,
  initialOnlineState,
  isEditTool,
  isObj,
  LIKELY_SECRET,
  parsePlanSteps,
  parseProgressSummary,
  parseThenRun,
  POST_COMPACTION_PLAN_REMINDER,
  pricingCliffFor,
  readObservationChunk,
  recordBoundary,
  recordCompaction,
  recordCompletedPlanHandoff,
  recordCorrection,
  recordProviderRequest,
  RECOVERABLE_COMPACTION_ERRORS,
  redactSecrets,
  reduceAndArchive,
  ReducerJournal,
  reducerInput,
  reducerInstructions,
  reducerPromptBody,
  resolveArchiveDir,
  resolveExitCode,
  restoreOnlineState,
  runActionFusionValidator,
  runThenRun,
  sha256hex,
  SKIPPED_COMPACTION_REMINDER,
  THEN_RUN_FAILED,
  THEN_RUN_SKIPPED,
  THEN_RUN_SUCCEEDED,
  validateEvidenceReceipt,
  type CompactionDecision,
  type ObservationRecord,
  type OnlineState,
  type ProgressSummary,
  type ReceiptProvider,
  type SolPiConfig,
  type ThenRunSpec,
} from "./sol-pi-core";
import type { EvolutionTrace, MissionCacheEntry, MissionSnapshot, TrailIndex } from "./mission-bridge";
import { durableCommandText, recordCheckpoint } from "./sol-pi-durable";

type MissionBridgeModule = typeof import("./mission-bridge");
let missionBridgePromise: Promise<MissionBridgeModule> | undefined;
const loadMissionBridge = (): Promise<MissionBridgeModule> =>
  (missionBridgePromise ??= import("./mission-bridge").catch((err) => {
    missionBridgePromise = undefined;
    throw err;
  }));

export interface TextPart {
  type?: string;
  text?: string;
}

export interface ToolDetails {
  exitCode?: number;
  timedOut?: boolean;
  meta?: { truncation?: { artifactId?: string } };
}

export interface ToolEvent {
  toolName?: string;
  tool?: string;
  input?: Record<string, unknown>;
  isError?: boolean;
  error?: unknown;
  exitCode?: number;
  toolCallId?: string;
  result?: unknown;
  content?: unknown;
  details?: ToolDetails;
}

export interface UsageLike {
  // pi-ai style
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  contextTokens?: number;
  // provider raw / legacy pi style (kept for backward compatibility)
  inputTokens?: number;
  outputTokens?: number;
  promptTokens?: number;
  cacheReadInputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationInputTokens?: number;
  cacheWriteTokens?: number;
}

export interface Ctx {
  cwd?: string;
  model?: { id?: string; contextWindow?: number };
  ui?: { notify?: (msg: string, level: "info" | "warning" | "error") => void };
  getContextUsage?: () => { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  getSystemPrompt?: () => string;
  isIdle?: () => boolean;
  hasPendingMessages?: () => boolean;
  abort?: () => void;
  compact?: (opts?: {
    customInstructions?: string;
    onComplete?: (result: unknown) => void;
    onError?: (err: Error) => void;
  }) => void | Promise<void>;
  sessionManager?: {
    getSessionDir?: () => string;
    getSessionId?: () => string;
    getBranch?: () => { type?: string; customType?: string; data?: unknown }[];
    getArtifactPath?: (id: string) => Promise<string | null>;
  };
  modelRegistry?: {
    find: (provider: string, modelId: string) => unknown;
    streamSimple?: (
      model: unknown,
      context: { systemPrompt?: string; messages: Array<{ role: "user"; content: string; timestamp: number }> },
      options?: { maxTokens?: number; temperature?: number; signal?: AbortSignal },
    ) => {
      result: () => Promise<{
        content: Array<{ type: string; text?: string }>;
        provider?: string;
        model?: string;
        usage?: { totalTokens?: number };
        stopReason?: string;
        errorMessage?: string;
      }>;
    };
    getApiKeyAndHeaders?: (
      model: unknown,
    ) => Promise<{ ok: true; apiKey?: string; headers?: Record<string, string | null> } | { ok: false; error: string }>;
    getApiKeyForProvider?: (provider: string) => Promise<string | undefined>;
    resolver?: (model: unknown, sessionId?: string) => unknown;
  };
}

export interface TurnEvent {
  message?: { model?: string; usage?: UsageLike; role?: string; stopReason?: string };
  toolResults?: { toolName?: string; toolCallId?: string; isError?: boolean }[];
}

export interface ContextEvent {
  messages?: unknown[];
}

export interface AgentEndEvent {
  willContinue?: boolean;
  awaitingAsyncWork?: boolean;
}

export interface BeforeAgentStartEvent {
  systemPrompt?: string;
}

export interface InputEvent {
  text?: string;
  source?: string;
}

export interface Slot {
  get: () => string;
  set: (v: string) => void;
}

interface Reducible {
  command: string;
  body: string;
  exitFailed: boolean | undefined;
  apply: (receipt: string) => void;
}

export interface SolPiSessionState {
  config: SolPiConfig;
  state: OnlineState;
  archiveDir: string;
  journal: ReducerJournal | undefined;
  archived: Map<string, ObservationRecord>;
  recentTools: string[];
  editedFiles: Set<string>;
  lastValidatorFailed: boolean;
  postFailureBash: number;
  lastLevel: "ok" | "warn" | "exceeded";
  lastAdvice: string;
  lastUsage: { tokens: number | null; contextWindow: number } | undefined;
  cacheWrite1hTokens: number;
  reducerCalls: number;
  pendingBoundary: { toolCallId: string } | undefined;
  selected: { decision: CompactionDecision } | undefined;
  activeDebt: { debtTokens: number; repaymentTokens: number } | undefined;
  compactionInFlight: boolean;
  requestPending: boolean;
  compactionRefused: boolean;
  observedMessages: unknown[];
  lastInjectedPlanHash: string;
  missionCache: Map<string, MissionCacheEntry>;
  repoRootCache: Map<string, string>;
  traceKeys: Set<string>;
  mission: MissionSnapshot | null;
  repoRoot: string | null;
  trailIndex: TrailIndex | undefined;
  tracesWritten: number;
  lastTraceFile: string | undefined;
  missionScannedCwd: string | null;
  missionDirty: boolean;
  missionLastNullCheckAt: number;
  stats: {
    packed: number;
    rawBytes: number;
    savedBytes: number;
    reduced: number;
    reducedFallback: number;
    recalled: number;
    compactions: number;
  };
}

export interface SolPiRuntimeHost {
  pi: ExtensionAPI;
  s: SolPiSessionState;
  loadConfig: () => SolPiConfig;
  persist: () => void;
  notify: (ctx: Ctx, m: string, level?: "info" | "warning" | "error") => void;
}

const MAX_EDITED_FILES = 512;

/** User text that reads as a correction of the current plan/approach. */
const CORRECTION_RE = /(違う|そうじゃない|そうではなく|ではなく|間違|not what i|instead of|that's wrong|no,? (?:use|do))/i;
const TRAILING_HORIZONTAL_WS_LINE_RE = /[ \t]+$/gm;
const WHITESPACE_SPLIT_RE = /\s+/u;
const GLOB_CHARS_RE = /[*?[\]{}]/;
const ARTIFACT_ID_RE = /local:\/\/(\d+)\.log/u;
const LEADING_NEWLINES_RE = /^(?:\r?\n)+/u;
const NEWLINE_GLOBAL_RE = /\n/gu;

/**
 * Zero-allocation line count matching `s === "" ? 0 : s.split("\n").length`
 * (`"" -> 0`, `"a" -> 1`, `"a\nb\n" -> 3`). Distinct from `sol-pi-core.countLines`.
 */
export function countLinesPreservingTrailingEmpty(s: string): number {
  if (s.length === 0) return 0;
  let lines = 1;
  let idx = -1;
  while ((idx = s.indexOf("\n", idx + 1)) !== -1) lines++;
  return lines;
}

/**
 * Zero-allocation character count matching `Array.isArray(raw) ? raw.join("\n").length : ...`
 * (including `null`/`undefined` array entries becoming `""` with `"\n"` separators).
 */
export function systemPromptChars(rawSystem: unknown): number {
  if (typeof rawSystem === "string") return rawSystem.length;
  if (!Array.isArray(rawSystem)) return 0;
  const len = rawSystem.length;
  if (len === 0) return 0;
  let chars = len - 1;
  for (let i = 0; i < len; i++) {
    const part = rawSystem[i];
    if (part == null) continue;
    chars += typeof part === "string" ? part.length : String(part).length;
  }
  return chars;
}

/**
 * Every mutable text slot of a tool event (same shapes repl-context.ts handles).
 * `event.content` and `event.result.content` may be the same array: parts are de-duplicated
 * by identity so one output is never processed (archived, counted) twice.
 */
export function textSlots(event: ToolEvent): Slot[] {
  const slots: Slot[] = [];
  const seen = new Set<object>();
  const addParts = (parts: unknown) => {
    if (!Array.isArray(parts)) return;
    for (const p of parts as TextPart[]) {
      if (!p || typeof p !== "object" || seen.has(p)) continue;
      if (p.type === "text" && typeof p.text === "string") {
        seen.add(p);
        slots.push({ get: () => p.text as string, set: (v) => void (p.text = v) });
      }
    }
  };
  if (typeof event.result === "string") slots.push({ get: () => event.result as string, set: (v) => void (event.result = v) });
  else if (event.result && typeof event.result === "object") {
    const r = event.result as { content?: unknown; text?: unknown };
    addParts(r.content);
    if (typeof r.text === "string") slots.push({ get: () => r.text as string, set: (v) => void (r.text = v) });
  }
  addParts(event.content);
  return slots;
}

/** Context tokens for the current request: provider-reported context when present. */
export function usageContextTokens(usage: UsageLike | undefined): number | undefined {
  if (!usage) return undefined;
  if (typeof usage.contextTokens === "number") return usage.contextTokens;
  if (typeof usage.totalTokens === "number") return usage.totalTokens;
  const sum = usage.input ?? usage.inputTokens ?? usage.promptTokens ?? 0;
  const cacheRead = usage.cacheRead ?? usage.cacheReadInputTokens ?? usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWrite ?? usage.cacheCreationInputTokens ?? usage.cacheWriteTokens ?? 0;
  const total = sum + cacheRead + cacheWrite;
  return total > 0 ? total : undefined;
}

export function resetOnlineRuntime(s: SolPiSessionState): void {
  s.observedMessages = [];
  s.lastInjectedPlanHash = "";
  s.pendingBoundary = undefined;
  s.selected = undefined;
  s.activeDebt = undefined;
  s.compactionInFlight = false;
  s.requestPending = false;
  s.compactionRefused = false;
}

export async function cachedRepoRoot(s: SolPiSessionState, cwd: string): Promise<string> {
  const hit = s.repoRootCache.get(cwd);
  if (hit !== undefined) return hit;
  const { findRepoRoot } = await loadMissionBridge();
  const root = await findRepoRoot(cwd);
  s.repoRootCache.set(cwd, root);
  return root;
}

export async function refreshMission(s: SolPiSessionState, cwd: string, force = false): Promise<void> {
  if (!s.config.missionBridgeConfig.enabled) {
    s.mission = null;
    s.missionScannedCwd = cwd;
    s.missionDirty = false;
    return;
  }
  if (!force && !s.missionDirty && s.missionScannedCwd === cwd) {
    if (s.mission !== null) {
      const st = await fs.stat(s.mission.path).catch(() => null);
      const cached = st?.isFile() ? s.missionCache.get(s.mission.path) : undefined;
      if (st && cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return;
      }
    } else if (Date.now() - s.missionLastNullCheckAt < 10_000) {
      return;
    }
  }
  try {
    const { detectMission } = await loadMissionBridge();
    s.mission = await detectMission(cwd, { maxBytes: s.config.missionBridgeConfig.fixPlanMaxBytes, cache: s.missionCache });
    s.repoRoot = await cachedRepoRoot(s, cwd);
    s.missionScannedCwd = cwd;
    s.missionDirty = false;
    if (!s.mission) s.missionLastNullCheckAt = Date.now();
  } catch {
    // Mission detection is advisory.
  }
}

export async function refreshTrail(s: SolPiSessionState, root: string | null): Promise<void> {
  if (!s.config.missionBridgeConfig.enabled || !s.config.missionBridgeConfig.trail || !root) {
    s.trailIndex = undefined;
    return;
  }
  const { readTrailIndex } = await loadMissionBridge();
  s.trailIndex = await readTrailIndex(root).catch(() => undefined);
}

export function bindSessionStorage(s: SolPiSessionState, sessionDir: string | undefined): void {
  s.archived.clear();
  s.archiveDir = resolveArchiveDir(s.config, sessionDir);
  s.journal = sessionDir
    ? new ReducerJournal(path.join(sessionDir, "sol-pi", "reducer.jsonl"), s.config.evidencePreservingReducerConfig.cacheEntries)
    : undefined;
}

export async function handleSessionStart(host: SolPiRuntimeHost, ctx: Ctx): Promise<void> {
  const { s } = host;
  s.config = host.loadConfig();
  s.reducerCalls = 0;
  s.recentTools.length = 0;
  s.editedFiles.clear();
  s.archived.clear();
  s.lastValidatorFailed = false;
  s.postFailureBash = 0;
  s.lastLevel = "ok";
  s.lastAdvice = "";
  s.lastUsage = undefined;
  s.cacheWrite1hTokens = 0;
  s.stats.packed = s.stats.rawBytes = s.stats.savedBytes = s.stats.reduced = s.stats.reducedFallback = s.stats.recalled = s.stats.compactions = 0;
  resetOnlineRuntime(s);
  s.missionCache.clear();
  s.repoRootCache.clear();
  s.traceKeys.clear();
  s.tracesWritten = 0;
  s.lastTraceFile = undefined;
  s.mission = null;
  s.repoRoot = null;
  s.trailIndex = undefined;
  s.missionScannedCwd = null;
  s.missionDirty = true;
  s.missionLastNullCheckAt = 0;
  await refreshMission(s, ctx.cwd || process.cwd(), true);
  s.state = restoreOnlineState(ctx.sessionManager?.getBranch?.() ?? []);
  bindSessionStorage(s, ctx.sessionManager?.getSessionDir?.() ?? undefined);
}

const normalizeSnapshotWhitespace = (text: string): string =>
  text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .trimEnd();

export async function handleBeforeAgentStart(host: SolPiRuntimeHost, ctx: Ctx) {
  const { s } = host;
  await refreshMission(s, ctx?.cwd || process.cwd());
  const parts: string[] = [];
  const hashParts: string[] = [];
  if (s.state.plan.length > 0) {
    parts.push(`SoL-Pi session plan (authoritative):\n${formatPlanSnapshot(s.state.plan)}`);
    const normalizedPlan = s.state.plan.map((step) => ({
      ...step,
      goal: step.goal.replace(TRAILING_HORIZONTAL_WS_LINE_RE, "").trimEnd(),
    }));
    hashParts.push(
      `SoL-Pi session plan (authoritative):\n${normalizeSnapshotWhitespace(formatPlanSnapshot(normalizedPlan))}`,
    );
  }
  if (s.mission) {
    const { formatMissionSnapshot } = await loadMissionBridge();
    const missionSnapshot = formatMissionSnapshot(s.mission);
    parts.push(
      `SoL-Pi mission (@fix_plan.md is authoritative):\n${missionSnapshot}\nRe-read @fix_plan.md before next step.`,
    );
    hashParts.push(
      `SoL-Pi mission (@fix_plan.md is authoritative):\n${normalizeSnapshotWhitespace(missionSnapshot)}\nRe-read @fix_plan.md before next step.`,
    );
  }
  if (parts.length === 0) return;
  const content = parts.join("\n\n");
  const contentHash = sha256hex(normalizeSnapshotWhitespace(hashParts.join("\n\n")));
  if (contentHash === s.lastInjectedPlanHash) return;
  s.lastInjectedPlanHash = contentHash;
  return {
    message: {
      customType: "sol-pi-plan-context",
      content,
      display: false,
    },
  };
}

/** Record a deterministic failure trace for offline evolution; never throws. */
export async function recordTrace(
  host: SolPiRuntimeHost,
  cwd: string,
  kind: string,
  target: string,
  output: string,
  exitCode?: number,
): Promise<void> {
  const { s } = host;
  const mb = s.config.missionBridgeConfig;
  if (!mb.enabled || !mb.traces) return;
  try {
    const {
      appendEvolutionTrace,
      evolutionTracePath,
      findRepoRoot,
      isValidTraceTarget,
      MAX_TRACE_MANIFEST,
      MAX_TRACE_PATH_CHARS,
      normalizeFailureSignature,
      sanitizeTraceManifest,
      sanitizeTraceText,
    } = await loadMissionBridge();
    const root = s.repoRoot ?? (await findRepoRoot(cwd));
    const rel = path.relative(root, path.resolve(cwd, target));
    if (!rel || rel.length > MAX_TRACE_PATH_CHARS || !isValidTraceTarget(rel)) return;
    const task = sanitizeTraceText(s.mission?.slug || path.basename(root) || "session", 200) || "session";
    const signature = normalizeFailureSignature(
      exitCode !== undefined ? `${kind}:exit-${exitCode}` : kind,
      output,
      "failed",
    );
    const key = `${signature}\u0000${task}\u0000${rel}`;
    if (s.traceKeys.has(key)) return;
    const defaultFile = evolutionTracePath(root);
    const file = mb.traceDir ? path.join(path.resolve(cwd, mb.traceDir), path.basename(defaultFile)) : defaultFile;
    const message = sanitizeTraceText(output, 400);
    const manifest = sanitizeTraceManifest(
      root,
      [...s.editedFiles].map((p) => (path.isAbsolute(p) ? p : path.resolve(cwd, p))),
      MAX_TRACE_MANIFEST - 1,
    );
    if (!manifest.includes(rel)) manifest.push(rel);
    manifest.sort();
    const trace: EvolutionTrace = {
      signature,
      task,
      target: rel,
      ...(message ? { message } : {}),
      manifest,
    };
    if (!(await appendEvolutionTrace(file, trace, mb.traceMaxBytes))) return;
    s.traceKeys.add(key);
    s.tracesWritten++;
    s.lastTraceFile = file;
  } catch {
    // tracing is advisory; never disturb the tool result
  }
}

export async function fuseThenRun(
  host: SolPiRuntimeHost,
  ctx: Ctx,
  cwd: string,
  toolName: string,
  spec: ThenRunSpec,
  files: string[],
  mutationFailed: boolean,
): Promise<{ text: string; failed: boolean }> {
  if (mutationFailed) {
    return { text: `${THEN_RUN_SKIPPED} ${toolName} did not complete successfully; the command was not run.`, failed: true };
  }
  if (files.length === 0) {
    return { text: `${THEN_RUN_SKIPPED} no edited file was recorded for this call; the command was not run.`, failed: true };
  }
  const config = host.s.config;
  const target = path.resolve(cwd, files[0]);
  try {
    const r = await runThenRun({
      filePath: target,
      cwd,
      spec,
      timeoutMs: config.actionFusionConfig.thenRun.timeoutSec * 1000,
      maxOutputChars: config.actionFusionConfig.thenRun.maxOutputChars,
    });
    if (r.status === "succeeded") {
      return { text: r.output ? `${r.marker}\n$ ${spec.command}\n${r.output}` : `${r.marker}\n$ ${spec.command}`, failed: false };
    }
    if (r.status === "skipped") return { text: `${r.marker} ${r.output}`, failed: true };
    const exit = r.exitCode !== undefined ? ` (exit code ${r.exitCode})` : r.timedOut ? " (timeout)" : "";
    await recordTrace(host, cwd, `then-run:${spec.command.trim().split(WHITESPACE_SPLIT_RE)[0] || "cmd"}`, files[0], r.output, r.exitCode);
    return { text: `${r.marker}${exit}\n$ ${spec.command}\n${r.output}`, failed: true };
  } catch (e) {
    host.notify(ctx, `[SoL-Pi Action Fusion] then_run error: ${(e as Error).message}`);
    await recordTrace(host, cwd, `then-run:${spec.command.trim().split(WHITESPACE_SPLIT_RE)[0] || "cmd"}`, files[0], (e as Error).message);
    return { text: `${THEN_RUN_FAILED}\n$ ${spec.command}\n${(e as Error).message}`, failed: true };
  }
}

async function runActionFusionOnResult(
  host: SolPiRuntimeHost,
  event: ToolEvent,
  ctx: Ctx,
): Promise<{ content: { type: string; text: string }[]; isError?: boolean } | undefined> {
  const { s } = host;
  const name = String(event.toolName ?? event.tool ?? "tool");
  const cwd = ctx.cwd || process.cwd();
  const failed = Boolean(event.isError || event.error);
  const af = s.config.actionFusionConfig;

  if (!isEditTool(name)) return undefined;
  const files = extractWrittenPaths(event.input)
    .filter((p) => !GLOB_CHARS_RE.test(p) && !p.endsWith("/"))
    .slice(0, 20);
  const extras: string[] = [];

  if (!failed && af.enabled) {
    let failedAny = false;
    const reports: string[] = [];
    for (const file of files) {
      if (s.editedFiles.size < MAX_EDITED_FILES) s.editedFiles.add(path.resolve(cwd, file));
      try {
        const r = await runActionFusionValidator(file, cwd, s.config);
        if (r.ran && !r.ok) {
          // A timeout is inconclusive, not a failure.
          if (!r.timedOut) failedAny = true;
          host.notify(ctx, `[SoL-Pi Action Fusion] validator ${r.timedOut ? "timed out" : "failed"} for ${file}:\n${r.output.slice(0, 300)}`);
          reports.push(`### ${file}: ${r.timedOut ? "timeout" : "FAILED"}\n${r.output.slice(0, 4000)}`);
          if (!r.timedOut) {
            await recordTrace(host, cwd, `af:${path.extname(file) || "file"}`, file, r.output);
          }
        }
      } catch (e) {
        host.notify(ctx, `[SoL-Pi Action Fusion] validator error for ${file}: ${(e as Error).message}`);
      }
    }
    if (files.length > 0) s.lastValidatorFailed = failedAny;
    if (reports.length > 0 && af.barrier) {
      extras.push(
        [
          "<action-fusion-validation-failed>",
          "The edit was written, but its validator did not pass. Fix this before any further edit or command:",
          ...reports,
          "</action-fusion-validation-failed>",
        ].join("\n"),
      );
    }
  }

  // Action Fusion: the edit call may carry a fused follow-up command (`then_run`).
  const thenRun = af.enabled && af.thenRun.enabled ? parseThenRun(event.input?.then_run) : undefined;
  let thenRunFailed = false;
  if (thenRun) {
    const fused = await fuseThenRun(host, ctx, cwd, name, thenRun, files, failed);
    extras.push(fused.text);
    thenRunFailed = fused.failed;
  }
  if (extras.length === 0) return undefined;
  const result: { content: { type: string; text: string }[]; isError?: boolean } = {
    content: [...(Array.isArray(event.content) ? event.content : []), ...extras.map((text) => ({ type: "text", text }))],
  };
  // Upstream marks a failed/skipped fused command as a failed tool result, so the model
  // cannot mistake the mutation's success for the command's outcome.
  if (thenRunFailed) result.isError = true;
  return result;
}

const exactBody = async (inline: string, details: ToolDetails | undefined, ctx: Ctx): Promise<string> => {
  const id = details?.meta?.truncation?.artifactId ?? inline.match(ARTIFACT_ID_RE)?.[1];
  if (!id || !ctx.sessionManager?.getArtifactPath) return inline;
  try {
    const file = await ctx.sessionManager.getArtifactPath(id);
    return file ? await fs.readFile(file, "utf8") : inline;
  } catch {
    return inline;
  }
};

const inlineExitFailed = (inline: string): boolean | undefined => {
  const match = inline.match(EXIT_STATUS_LINE);
  return match ? Number(match[1]) !== 0 : undefined;
};

const reducibleResult = async (
  event: ToolEvent,
  details: ToolDetails | undefined,
  ctx: Ctx,
): Promise<Reducible | undefined> => {
  const name = String(event.toolName ?? event.tool ?? "tool");
  if (name === "bash") {
    const command = typeof event.input?.command === "string" ? event.input.command : "";
    const slot = textSlots(event)[0];
    if (!command || !slot) return undefined;
    const inline = slot.get();
    const exitCode = typeof details?.exitCode === "number" ? details.exitCode : undefined;
    return {
      command,
      body: await exactBody(inline, details, ctx),
      exitFailed: exitCode !== undefined ? exitCode !== 0 : inlineExitFailed(inline),
      apply: (receipt) => slot.set(receipt),
    };
  }
  if (name !== "write" && name !== "edit") return undefined;
  const spec = parseThenRun(event.input?.then_run);
  if (!spec?.command) return undefined;
  for (const slot of textSlots(event)) {
    const text = slot.get();
    const succeeded = text.indexOf(THEN_RUN_SUCCEEDED);
    const failed = text.indexOf(THEN_RUN_FAILED);
    const markerIndex = succeeded < 0 ? failed : failed < 0 ? succeeded : Math.min(succeeded, failed);
    if (markerIndex < 0) continue;
    const marker = text.startsWith(THEN_RUN_FAILED, markerIndex) ? THEN_RUN_FAILED : THEN_RUN_SUCCEEDED;
    const suffixStart = markerIndex + marker.length;
    const suffix = text.slice(suffixStart);
    const separator = suffix.match(LEADING_NEWLINES_RE)?.[0] ?? "\n";
    const inline = suffix.slice(separator.length);
    return {
      command: spec.command,
      body: await exactBody(inline, details, ctx),
      exitFailed: marker === THEN_RUN_FAILED || inlineExitFailed(inline) === true,
      apply: (receipt) => slot.set(`${text.slice(0, suffixStart)}${separator}${receipt}`),
    };
  }
  return undefined;
};

const deterministicFallback = (
  host: SolPiRuntimeHost,
  ctx: Ctx,
  apply: (text: string) => void,
  command: string,
  raw: string,
  exitCode: number | undefined,
) => {
  try {
    const det = reduceAndArchive(command, raw, exitCode, host.s.config);
    if (det.reduced) apply(det.text);
  } catch (e) {
    host.notify(ctx, `[SoL-Pi Reducer] reducer could not archive; output left untouched: ${(e as Error).message}`);
  }
};

export async function runEvidenceReducerOnResult(
  host: SolPiRuntimeHost,
  event: ToolEvent,
  ctx: Ctx,
): Promise<void> {
  const { s } = host;
  const config = s.config;
  const rc = config.evidencePreservingReducerConfig;
  if (!rc.enabled) return;
  const details = event.details;
  const reducible = await reducibleResult(event, details, ctx);
  if (!reducible || !DIAGNOSTIC_COMMAND.test(reducible.command)) return;
  const { command, body, exitFailed, apply } = reducible;
  if (Buffer.byteLength(body) < rc.minBytesThreshold) return;
  const isError = Boolean(event.isError);
  const key = event.toolCallId || createHash("sha256").update(reducible.command).update("\0").update(body).digest("hex").slice(0, 24);
  const journal = s.journal;
  const logFallback = (reason: string, extra: Record<string, unknown> = {}) => journal?.record({ key, status: "fallback", reason, ...extra });

  if (exitFailed !== undefined && exitFailed !== isError) {
    logFallback("exit-state-mismatch", { isError, exitFailed });
    return;
  }
  if (body.length > rc.maxInputBytes) {
    logFallback("source-over-max-chars", { sourceChars: body.length, maxChars: rc.maxInputBytes });
    return;
  }
  if (LIKELY_SECRET.test(body) || containsLikelySecret(body)) {
    logFallback("likely-secret");
    return;
  }

  const cached = journal?.entries.get(key);
  if (cached?.status === "applied" && cached.receipt) {
    apply(cached.receipt);
    s.stats.reduced++;
    return;
  }
  if (!rc.provider || !rc.model || !ctx.modelRegistry) return;
  if (s.reducerCalls >= rc.maxCallsPerSession) {
    logFallback("call-budget");
    return;
  }
  const model = ctx.modelRegistry.find(rc.provider, rc.model);
  if (!model) {
    host.notify(ctx, `[SoL-Pi Reducer] model ${rc.provider}/${rc.model} is not available; log left unreduced.`);
    logFallback("reducer-model-unavailable");
    return;
  }

  const masked = redactSecrets(body);
  let archive: { archivePath: string };
  try {
    archive = archiveObservation(String(event.toolName ?? "bash"), body, config, masked, ctx.sessionManager?.getSessionDir?.());
  } catch (e) {
    logFallback("archive-failed", { error: (e as Error).message.slice(0, 120) });
    host.notify(ctx, `[SoL-Pi Reducer] reducer could not archive; output left untouched: ${(e as Error).message}`);
    return;
  }
  const source = {
    hash: sha256hex(masked),
    bytes: Buffer.byteLength(masked),
    lines: countLinesPreservingTrailingEmpty(masked),
    path: archive.archivePath,
  };
  s.reducerCalls++;
  let providerText = "";
  let provider: ReceiptProvider = { provider: rc.provider, model: rc.model, totalTokens: 0 };
  try {
    const prompt = reducerInput(command, isError, source, reducerPromptBody(masked, rc.maxProviderChars));
    const reducerContext = {
      systemPrompt: reducerInstructions(),
      messages: [{ role: "user" as const, content: prompt, timestamp: Date.now() }],
    };
    const baseOpts = {
      maxTokens: 2048,
      temperature: 0,
      signal: AbortSignal.timeout(rc.timeoutMs),
    };
    let res: {
      content: Array<{ type: string; text?: string }>;
      provider?: string;
      model?: string;
      usage?: { totalTokens?: number };
      stopReason?: string;
      errorMessage?: string;
    };
    if (typeof ctx.modelRegistry.streamSimple === "function") {
      res = await ctx.modelRegistry.streamSimple(model, reducerContext, baseOpts).result();
    } else {
      let apiKey: string | undefined;
      let headers: Record<string, string | null> | undefined;
      if (typeof ctx.modelRegistry.getApiKeyAndHeaders === "function") {
        const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
        if (auth.ok === false) {
          throw new Error(auth.error || "API key resolution failed");
        }
        apiKey = auth.apiKey;
        headers = auth.headers;
      } else if (typeof ctx.modelRegistry.resolver === "function") {
        apiKey = ctx.modelRegistry.resolver(model, ctx.sessionManager?.getSessionId?.()) as string | undefined;
      }
      const { completeSimple } = await import("@earendil-works/pi-ai");
      res = await completeSimple(model as Parameters<typeof completeSimple>[0], reducerContext, {
        ...(apiKey ? { apiKey } : {}),
        ...(headers ? { headers } : {}),
        ...baseOpts,
      });
    }
    providerText = res.content
      .filter((c: { type: string }) => c.type === "text")
      .map((c: { type: string; text?: string }) => c.text ?? "")
      .join("");
    provider = {
      provider: typeof res.provider === "string" ? res.provider : rc.provider,
      model: typeof res.model === "string" ? res.model : rc.model,
      totalTokens: typeof res.usage?.totalTokens === "number" ? res.usage.totalTokens : 0,
    };
    if (res.stopReason !== "stop" && res.stopReason !== "length") {
      logFallback("model-response-error", { stopReason: res.stopReason, errorMessage: res.errorMessage });
      s.stats.reducedFallback++;
      deterministicFallback(host, ctx, apply, command, body, resolveExitCode(event));
      return;
    }
  } catch (e) {
    const name = (e as Error).name;
    logFallback(name === "AbortError" || name === "TimeoutError" ? "model-call-timeout" : "model-call-exception", {
      error: (e as Error).message.slice(0, 120),
    });
    s.stats.reducedFallback++;
    host.notify(ctx, `[SoL-Pi Reducer] provider reduction failed; deterministic fallback used: ${(e as Error).message}`);
    deterministicFallback(host, ctx, apply, command, body, resolveExitCode(event));
    return;
  }

  const checked = validateEvidenceReceipt(providerText, source, masked, isError);
  if (checked.ok === false) {
    logFallback(checked.reason, { archivePath: archive.archivePath });
    s.stats.reducedFallback++;
    host.notify(ctx, `[SoL-Pi Reducer] provider reduction failed; deterministic fallback used: ${checked.reason}`);
    deterministicFallback(host, ctx, apply, command, body, resolveExitCode(event));
    return;
  }
  const receipt = evidenceReceiptText(command, source, checked.value, provider);
  const receiptBytes = Buffer.byteLength(receipt);
  if (receiptBytes >= source.bytes * (rc.minAcceptedRatio || 1)) {
    logFallback("receipt-not-smaller", { receiptBytes, archiveBytes: source.bytes });
    s.stats.reducedFallback++;
    deterministicFallback(host, ctx, apply, command, body, resolveExitCode(event));
    return;
  }
  journal?.record({
    key,
    status: "applied",
    receipt,
    archivePath: archive.archivePath,
    receiptBytes,
    archiveBytes: source.bytes,
  });
  apply(receipt);
  s.stats.reduced++;
}

export async function handleToolResult(
  host: SolPiRuntimeHost,
  event: ToolEvent,
  ctx: Ctx,
): Promise<{ content: { type: string; text: string }[]; isError?: boolean } | undefined> {
  const { s } = host;
  const name = String(event.toolName ?? event.tool ?? "");
  if (isEditTool(name) && extractWrittenPaths(event.input).some((p) => path.basename(p) === "@fix_plan.md")) {
    s.missionDirty = true;
  } else if (name === "bash" && typeof event.input?.command === "string" && event.input.command.includes("@fix_plan.md")) {
    s.missionDirty = true;
  }
  const afResult = await runActionFusionOnResult(host, event, ctx);
  const reducerEvent = afResult
    ? { ...event, content: afResult.content, isError: afResult.isError ?? event.isError }
    : event;
  const rc = s.config.evidencePreservingReducerConfig;
  if (rc.enabled) {
    const rName = String(reducerEvent.toolName ?? reducerEvent.tool ?? "tool");
    const maybeDiagBash =
      rName === "bash" && typeof reducerEvent.input?.command === "string" && DIAGNOSTIC_COMMAND.test(reducerEvent.input.command);
    const maybeFusedEdit = (rName === "write" || rName === "edit") && Boolean(reducerEvent.input?.then_run);
    if (maybeDiagBash || maybeFusedEdit) {
      await runEvidenceReducerOnResult(host, reducerEvent, ctx);
    }
  }
  return afResult;
}

export function requestContextTokens(s: SolPiSessionState, ctx: Ctx): number {
  const estimated =
    s.observedMessages.reduce<number>((sum, message) => sum + Number(estimateMessageTokens(message) || 0), 0) +
    Math.ceil(systemPromptChars(ctx.getSystemPrompt?.()) / 4);
  const reported = ctx.getContextUsage?.()?.tokens;
  if (typeof reported === "number" && Number.isSafeInteger(reported) && reported > 0) return Math.max(reported, estimated);
  return estimated;
}

export function handleBeforeProviderRequest(host: SolPiRuntimeHost, ctx: Ctx): undefined {
  const { s } = host;
  if (!s.requestPending) return undefined;
  s.requestPending = false;
  s.state = recordProviderRequest(s.state, requestContextTokens(s, ctx));
  host.persist();
  return undefined;
}

export function handleSessionCompact(host: SolPiRuntimeHost, event: { fromExtension?: boolean } | undefined): undefined {
  const { s } = host;
  s.compactionRefused = false;
  const debt = (!event?.fromExtension || s.compactionInFlight) && s.activeDebt ? s.activeDebt : { debtTokens: 0, repaymentTokens: 0 };
  s.state = recordCompaction(s.state, debt);
  s.stats.compactions++;
  s.pendingBoundary = s.selected = s.activeDebt = undefined;
  s.requestPending = false;
  s.observedMessages = [];
  s.lastInjectedPlanHash = "";
  host.persist();
  return undefined;
}

export function handleDurableCheckpoint(host: SolPiRuntimeHost, ctx: Ctx): void {
  const { s } = host;
  recordCheckpoint(host.pi, {
    compactions: s.stats.compactions,
    contextTokens: s.lastUsage?.tokens ?? undefined,
    missionSlug: s.mission?.slug || undefined,
  }, ctx as Parameters<typeof recordCheckpoint>[2]);
}

export async function handleSessionTree(host: SolPiRuntimeHost, ctx: Ctx): Promise<undefined> {
  const { s } = host;
  resetOnlineRuntime(s);
  s.missionDirty = true;
  await refreshMission(s, ctx.cwd || process.cwd(), true);
  s.state = restoreOnlineState(ctx.sessionManager?.getBranch?.() ?? []);
  host.persist();
  return undefined;
}

export function handleSessionBeforeSwitch(host: SolPiRuntimeHost, ctx: Ctx): undefined {
  const { s } = host;
  resetOnlineRuntime(s);
  s.cacheWrite1hTokens = 0;
  s.missionCache.clear();
  s.repoRootCache.clear();
  s.mission = null;
  s.repoRoot = null;
  s.trailIndex = undefined;
  s.missionScannedCwd = null;
  s.missionDirty = true;
  s.missionLastNullCheckAt = 0;
  s.editedFiles.clear();
  s.traceKeys.clear();
  s.tracesWritten = 0;
  s.lastTraceFile = undefined;
  s.state = initialOnlineState();
  bindSessionStorage(s, ctx.sessionManager?.getSessionDir?.() ?? undefined);
  return undefined;
}

export function priceBoundaryCompaction(
  host: SolPiRuntimeHost,
  ctx: Ctx,
  opts?: {
    pricingCliffTokens?: number | null;
    pricingCliffWarnRatio?: number;
    pricingCliffSurchargeMultiplier?: number;
  },
): CompactionDecision | undefined {
  const { s } = host;
  const config = s.config;
  const state = s.state;
  const oc = config.onlineContextCompactConfig;
  const usage = ctx.getContextUsage?.() ?? s.lastUsage;
  const contextTokens = requestContextTokens(s, ctx);
  const archiveTokens = archiveTokensFor(s.observedMessages, oc.keepRecentTokens);
  const averageContextTokenIncrement =
    state.positiveContextDeltaCount === 0 ? null : state.positiveContextDeltaTotal / state.positiveContextDeltaCount;
  const pricingCliffTokens =
    opts?.pricingCliffTokens !== undefined
      ? opts.pricingCliffTokens
      : opts?.pricingCliffSurchargeMultiplier !== undefined && opts.pricingCliffSurchargeMultiplier > 1
        ? pricingCliffFor(ctx.model?.id ?? "", config)
        : undefined;
  const priced = decideCompaction({
    writeTokens: contextTokens,
    archiveTokens,
    memoTokens: DEFAULT_NATIVE_SUMMARY_TOKEN_ESTIMATE,
    contextTokens,
    completedBoundaryRequestCounts: state.completedBoundaryRequestCounts,
    remainingBoundaries: state.plan.filter((step) => step.status !== "completed").length,
    averageContextTokenIncrement,
    contextWindowTokens:
      usage && usage.contextWindow > 0 ? usage.contextWindow : (ctx.model?.contextWindow ?? null),
    priorCompactionCount: state.nativeCompactionCount,
    requestsSinceLastCompaction:
      state.lastCompactionRequestCount === null ? null : state.requestCount - state.lastCompactionRequestCount,
    carriedDebtTokens: state.cacheDebtTokens,
    cacheDebtRepaymentTokens: state.cacheDebtRepaymentTokens,
    cacheWriteReadRatio: effectiveCacheWriteReadRatio(config.cacheWriteReadRatio, s.cacheWrite1hTokens),
    economics: { ...oc.economics, windowReserveTokens: oc.outputReserveTokens },
    ...(pricingCliffTokens !== undefined
      ? {
          pricingCliffTokens,
          pricingCliffWarnRatio: opts?.pricingCliffWarnRatio ?? config.onlineContextCompactConfig.warnRatio,
          pricingCliffSurchargeMultiplier: opts?.pricingCliffSurchargeMultiplier,
        }
      : {}),
  });
  return priced.compact && archiveTokens === 0
    ? { ...priced, compact: false, reason: "native_not_compactable" as const }
    : priced;
}

export function handleTurnEnd(host: SolPiRuntimeHost, event: TurnEvent, ctx: Ctx): void {
  const { s } = host;
  s.requestPending = false;
  const usage = event.message?.usage as (UsageLike & {
    cache_creation?: { ephemeral_1h_input_tokens?: number };
    cacheCreation?: { ephemeral1hInputTokens?: number };
  }) | undefined;
  if (usage) {
    s.state.outputTokens += Math.max(0, usage.output ?? usage.outputTokens ?? 0);
    const write1h =
      usage.cache_creation?.ephemeral_1h_input_tokens ??
      usage.cacheCreation?.ephemeral1hInputTokens ??
      0;
    if (typeof write1h === "number" && write1h > 0) {
      s.cacheWrite1hTokens += write1h;
    }
    s.lastUsage = s.lastUsage ?? (ctx.getContextUsage?.() ?? undefined);
  }
  if (usage && s.config.pricingCliffAdvisoryConfig.enabled) {
    const tokens = usageContextTokens(usage);
    if (tokens !== undefined) {
      const writeRatio = effectiveCacheWriteReadRatio(s.config.cacheWriteReadRatio, s.cacheWrite1hTokens);
      const modelId = String(event.message?.model ?? ctx.model?.id ?? "");
      const advice = evaluateOnlineCompaction(tokens, modelId, writeRatio, s.config);
      s.lastAdvice = advice.message;
      if (advice.level !== s.lastLevel && advice.level !== "ok") host.notify(ctx, `[SoL-Pi] ${advice.message}`);
      s.lastLevel = advice.level;
    }
  }

  // A rejected boundary must not become feasible from plan chatter alone:
  // require real tool work or new user input before pricing another one.
  const toolResults = event.toolResults ?? [];
  if (toolResults.some((result) => result.toolName !== "update_plan" && !result.isError)) s.compactionRefused = false;

  const subtask = s.config.onlineContextCompactConfig.compactOnSubtaskBoundary
    ? toolResults.find((result) => (result.toolName === "task" || result.toolName === "subagent") && !result.isError)
    : undefined;
  const boundary = s.pendingBoundary ?? (subtask ? { toolCallId: String(subtask.toolCallId ?? "") } : undefined);
  s.pendingBoundary = undefined;

  const oc = s.config.onlineContextCompactConfig;
  if (!boundary || s.selected || s.compactionRefused || !oc.enabled || !ctx.compact) return;
  if (oc.maxCompactionsPerSession > 0 && s.state.nativeCompactionCount >= oc.maxCompactionsPerSession) return;
  if (event.message?.stopReason === "error" || event.message?.stopReason === "aborted") return;
  const toolResult = toolResults.find((result) => result.toolCallId === boundary.toolCallId);
  if (!toolResult || toolResult.isError) return;

  const decision = priceBoundaryCompaction(host, ctx);
  if (!decision?.compact) return;
  // Stop the run at this boundary; the compaction itself runs once the run
  // settles, so the summary is not written into a live turn.
  s.selected = { decision };
  ctx.abort?.();
}

const isUserAbort = (error: Error): boolean =>
  error.name === "AbortError" || error.name === "CompactionCancelledError" || error.message === "Compaction cancelled";
const isRecoverableCompactionError = (error: Error): boolean =>
  error.name === "ManualCompactionNoOpError" || RECOVERABLE_COMPACTION_ERRORS.has(error.message);

const continueParentTask = (host: SolPiRuntimeHost, ctx: Ctx, content: string): void => {
  try {
    host.pi.sendMessage({ customType: "sol-pi-online-context-compact", content, display: false }, { triggerTurn: true });
  } catch (e) {
    host.notify(ctx, `[SoL-Pi] could not resume the parent task: ${(e as Error).message}`);
  }
};

export async function flushSelectedCompactionImpl(host: SolPiRuntimeHost, ctx: Ctx): Promise<void> {
  const { s } = host;
  const pending = s.selected;
  if (!pending || s.compactionInFlight || !ctx.compact) return;
  if (ctx.isIdle && !ctx.isIdle()) return;
  s.selected = undefined;
  s.activeDebt = {
    debtTokens: pending.decision.postCompactionTokens * (pending.decision.incrementalCacheCostRatio ?? 0),
    repaymentTokens: Math.max(0, pending.decision.archiveTokens - pending.decision.memoTokens),
  };
  let compacted = false;
  let compactionError: Error | undefined;
  let resumeReminderFn: MissionBridgeModule["missionResumeReminder"] | undefined;
  s.compactionInFlight = true;
  const config = s.config;
  try {
    const {
      missionCompactionGuidance,
      missionResumeReminder,
      trailCompactionHint,
    } = await loadMissionBridge();
    resumeReminderFn = missionResumeReminder;
    await refreshMission(s, ctx.cwd || process.cwd(), true);
    await refreshTrail(s, s.repoRoot);
    const guidance = [
      compactionInstructions(s.state),
      missionCompactionGuidance(s.mission),
      config.missionBridgeConfig.enabled && config.missionBridgeConfig.trail ? trailCompactionHint(s.trailIndex) : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };
      try {
        const maybePromise = ctx.compact!({
          customInstructions: guidance,
          onComplete: () => done(),
          onError: (err: Error) => done(err),
        }) as unknown;
        if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === "function") {
          (maybePromise as Promise<unknown>).then(
            () => done(),
            (err) => done(err instanceof Error ? err : new Error(String(err))),
          );
        }
      } catch (err) {
        done(err instanceof Error ? err : new Error(String(err)));
      }
    });
    compacted = true;
  } catch (e) {
    compactionError = e instanceof Error ? e : new Error(String(e));
    s.activeDebt = undefined;
  } finally {
    s.compactionInFlight = false;
  }
  const failure = compactionError && !isUserAbort(compactionError) ? compactionError : undefined;
  const recoverable = failure !== undefined && isRecoverableCompactionError(failure);
  if (recoverable) {
    s.compactionRefused = true;
    try {
      host.pi.appendEntry("sol-pi-online-context-compact-skipped", { reason: failure.message });
    } catch {
      // A banner-only session may not accept entries; the notice below still lands.
    }
    host.notify(ctx, `[SoL-Pi] online compaction skipped: ${failure.message}`, "warning");
  }
  const resume = compacted
    ? POST_COMPACTION_PLAN_REMINDER
    : recoverable
      ? SKIPPED_COMPACTION_REMINDER
      : failure
        ? COMPACTION_FAILED_RESUME_REMINDER
        : undefined;
  s.activeDebt = undefined;
  const resumeText = resume ? [resume, resumeReminderFn?.(s.mission)].filter(Boolean).join("\n\n") : undefined;
  if (resumeText) continueParentTask(host, ctx, resumeText);
  if (failure && !recoverable) throw failure;
}

export function handleInputEvent(host: SolPiRuntimeHost, event: InputEvent): undefined {
  const { s } = host;
  // New input is a fresh start: a boundary rejected earlier may be priced again.
  s.compactionRefused = false;
  // Operator input arrives as interactive or rpc; an extension-injected
  // prompt is not a task change.
  if (event.source === "extension") return undefined;
  const text = event.text ?? "";
  if (CORRECTION_RE.test(text) || text.startsWith("CORRECTION:")) {
    // A correction invalidates the boundary, its selection, and any debt.
    s.pendingBoundary = undefined;
    s.selected = undefined;
    s.activeDebt = undefined;
    s.state = recordCorrection(s.state);
    host.persist();
    return undefined;
  }
  // A new task must not inherit the completed plan's request horizon.
  const handedOff = recordCompletedPlanHandoff(s.state);
  if (handedOff !== s.state) {
    s.state = handedOff;
    host.persist();
  }
  return undefined;
}

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

export function executeUpdatePlan(
  host: SolPiRuntimeHost,
  toolCallId: string,
  params: unknown,
  signal: AbortSignal | undefined,
) {
  const { s } = host;
  if (signal?.aborted) throw new Error("Plan update was aborted");
  const p = params as { steps?: unknown; progress?: unknown };
  const steps = parsePlanSteps(p?.steps);
  if (!steps || steps.length === 0) throw new Error("Plan must contain at least one valid step");
  const transition = analyzePlanTransition(s.state.plan, steps);
  const completedIds = transition.completedSteps.map((step) => step.id);
  const rawProgress = isObj(p?.progress) ? p.progress : undefined;
  const progress: ProgressSummary | undefined =
    completedIds.length > 0 && rawProgress
      ? parseProgressSummary({
          stepId: completedIds[0],
          goal: transition.completedSteps[0]?.goal ?? "",
          filesChanged: stringList(rawProgress.files_changed),
          verification: stringList(rawProgress.verification),
          decisions: stringList(rawProgress.decisions),
          nextWork: steps.filter((step) => step.status !== "completed").map((step) => step.goal),
        })
      : undefined;
  if (completedIds.length > 0) {
    s.state = recordBoundary(s.state, steps, progress);
    // Armed for the turn that carries this result; the run stops there.
    if (!s.pendingBoundary) s.pendingBoundary = { toolCallId };
  } else {
    s.state = { ...s.state, plan: [...steps] };
  }
  host.persist();
  const text = [formatPlanSnapshot(steps), ...transition.advice].join("\n");
  return {
    content: [{ type: "text" as const, text }],
    details: {
      task_status: "active",
      plan: steps,
      boundary: completedIds.length > 0,
      completed_step_ids: completedIds,
      progress_recorded: progress !== undefined,
    },
  };
}

export function executeObsRecall(host: SolPiRuntimeHost, params: unknown, ctx: Ctx) {
  const { s } = host;
  const p = params as { id?: string; offset?: number; limit?: number };
  const dir = resolveArchiveDir(s.config, ctx.sessionManager?.getSessionDir?.());
  const page = readObservationChunk(dir, String(p?.id ?? ""), p?.offset, p?.limit, s.config);
  s.stats.recalled++;
  const text = [
    `obs ${page.id}: lines ${page.startLine}-${page.endLine} of ${page.totalLines} (${page.totalBytes} bytes, ${page.path})`,
    page.text,
    page.hasMore ? `[more lines available: call again with offset=${page.endLine + 1}]` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return {
    content: [{ type: "text" as const, text }],
    details: { id: page.id, startLine: page.startLine, endLine: page.endLine, totalLines: page.totalLines },
  };
}

export async function handleSolPiCommand(host: SolPiRuntimeHost, args: string | undefined, ctx: Ctx): Promise<void> {
  const { s } = host;
  const action = (args || "status").trim().toLowerCase();
  const durable = durableCommandText(action, ctx as Parameters<typeof durableCommandText>[1]);
  if (durable !== undefined) {
    ctx.ui?.notify?.(durable, "info");
    return;
  }
  const cwd = ctx.cwd || process.cwd();
  const c = s.config;
  const stats = s.stats;
  const state = s.state;
  let msg: string;
  if (action === "verify") {
    const files = [...s.editedFiles];
    const rows: string[] = [];
    for (const f of files) {
      try {
        const r = await runActionFusionValidator(f, cwd, c);
        rows.push(`• ${f}: ${r.ran ? (r.ok ? "ok" : `FAIL${r.timedOut ? " (timeout)" : ""}`) : `skipped (${r.reason})`}`);
      } catch (e) {
        rows.push(`• ${f}: error (${(e as Error).message})`);
      }
    }
    msg = files.length ? `Action Fusion re-verify:\n${rows.join("\n")}` : "No edited files tracked in this session.";
  } else if (action === "stats") {
    msg =
      `ObservationPack: ${stats.packed} packed, saved ${stats.savedBytes} bytes in requests, ${stats.recalled} recalls; ` +
      `Reducer: ${stats.reduced} applied (${stats.reducedFallback} fallbacks); Compactions: ${stats.compactions}; ` +
      `Evolution traces: ${s.tracesWritten}`;
  } else if (action === "mission") {
    await refreshMission(s, cwd, true);
    const { formatMissionSnapshot } = await loadMissionBridge();
    msg = s.mission
      ? `${formatMissionSnapshot(s.mission)}\nfile: ${s.mission.path}`
      : "No @fix_plan.md found above the current directory.";
  } else if (action === "evolve") {
    const { evolutionTracePath, findRepoRoot } = await loadMissionBridge();
    await refreshMission(s, cwd, true);
    await refreshTrail(s, s.repoRoot);
    const root = s.repoRoot ?? (await findRepoRoot(cwd));
    const mb = c.missionBridgeConfig;
    const defaultFile = evolutionTracePath(root);
    const file = s.lastTraceFile ?? (mb.traceDir ? path.join(path.resolve(cwd, mb.traceDir), path.basename(defaultFile)) : defaultFile);
    const raw = await fs.readFile(file, "utf8").catch(() => "");
    const count = raw.split("\n").filter(Boolean).length;
    msg = [
      `Harness² traces: ${file} (${count} record(s), ${s.tracesWritten} written this session)`,
      "Offline pipeline: agent/scripts/evolve/harness2-offline.py (Stage 1 clusters need >= 3 occurrences)",
      `  python3 agent/scripts/evolve/harness2-offline.py --repo-root ${root} --traces ${file} --candidates <candidates.json>`,
      "Candidates are proposals only; SoL-Pi supplies the traces and a human approves any self-modification.",
    ].join("\n");
  } else {
    await refreshTrail(s, s.repoRoot ?? (await cachedRepoRoot(s, cwd)));
    const mean = state.requestCount > 0 ? (state.outputTokens / state.requestCount).toFixed(0) : "n/a";
    const mission = s.mission;
    const missionLine = mission
      ? `${(await loadMissionBridge()).formatMissionSnapshot(mission).replace(NEWLINE_GLOBAL_RE, "; ")}${mission.gateReady ? " [gate-ready]" : ""} (${mission.path})`
      : c.missionBridgeConfig.enabled
        ? "none (no @fix_plan.md above cwd)"
        : "disabled";
    const trailIndex = s.trailIndex;
    msg = [
      "SoL-Pi status:",
      `• Action Fusion: ${c.actionFusionConfig.enabled} (barrier ${c.actionFusionConfig.barrier}, timeout ${c.actionFusionConfig.timeoutMs}ms, post-failure bash ${s.postFailureBash})`,
      `• ObservationPack: ${c.observationPackConfig.enabled} (>${c.observationPackConfig.minBytesThreshold}B, full replay ${c.observationPackConfig.fullReplayTurns} requests, archive ${s.archiveDir})`,
      `• Reducer: ${c.evidencePreservingReducerConfig.enabled} (${c.evidencePreservingReducerConfig.provider}/${c.evidencePreservingReducerConfig.model}, >${c.evidencePreservingReducerConfig.minBytesThreshold}B, ${s.reducerCalls}/${c.evidencePreservingReducerConfig.maxCallsPerSession} calls)`,
      `• Compaction: ${c.onlineContextCompactConfig.enabled} (economics, cooldown ${c.onlineContextCompactConfig.economics.minimumRequestsSinceCompaction} req, mean output ${mean}, committed ${state.nativeCompactionCount}, boundary pending ${s.selected ? "yes" : "no"})`,
      `• Cliff advisory: level=${s.lastLevel}${s.lastAdvice ? ` — ${s.lastAdvice}` : ""}`,
      `• Plan: epoch ${state.epoch}, ${state.plan.length} steps, ${state.pendingProgress.length} pending progress, ${state.completedBoundaryRequestCounts.length} boundary samples, ${state.correctionCount} correction(s)`,
      `• Mission: ${missionLine}`,
      `• Evolution: ${c.missionBridgeConfig.traces ? `${s.tracesWritten} trace(s) this session${s.lastTraceFile ? ` → ${s.lastTraceFile}` : ""}` : "disabled"}`,
      `• Trail: ${!c.missionBridgeConfig.trail ? "disabled" : trailIndex ? `${trailIndex.count} learning(s)${trailIndex.newest[0] ? `, newest "${trailIndex.newest[0].title}"` : ""}` : "none"}`,
    ].join("\n");
  }
  ctx.ui?.notify?.(msg, "info");
}
