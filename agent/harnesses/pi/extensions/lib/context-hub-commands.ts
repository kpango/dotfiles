/**
 * Lazy-loaded slash command handlers & cold query executors for `context-hub.ts`.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ImmutableLcmStore, SubtaskStackMachine, utf8SafeTruncate, type CollapsedSpan } from "./lcm-core";
import { loadModelCatalog, type ModelCatalogData } from "./model-catalog";
import { DEFAULT_REASONING_CONFIG, ReasoningPreserverRingBuffer } from "./reasoning-preserver-core";
import { globalReplStore, REPL_THRESHOLD_BYTES, ReplContextStore, runBoundedRlmChunkQuery } from "./repl-context-core";
import {
  contextTokensFromUsage,
  DIAGNOSTIC_COMMAND,
  effectiveCacheWriteReadRatio,
  evaluateOnlineCompaction,
  loadSolPiConfig,
  normalizeTurnUsage,
  type CompactionAdvice,
  type SolPiConfig,
  type TurnUsage,
} from "./sol-pi-pricing-core";

export { loadSolPiConfig };

const stringEnum = <const T extends readonly string[]>(values: T, opts?: Record<string, unknown>) =>
  Type.Unsafe<T[number]>({ ...opts, type: "string", enum: [...values] });

export interface SessionTelemetryRecord {
  ts: string;
  cwdHash: string;
  model: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  cacheHitRatePct: number;
  estimatedCostUsd: number;
  activeToolCount?: number;
  toolErrorCount?: number;
  pricingCliffCrossed?: boolean;
  cacheBustCount?: number;
  idleBustCount?: number;
  mutationBustCount?: number;
  genAiConversationId?: string;
  genAiUsageInputTokens?: number;
  genAiUsageCacheReadInputTokens?: number;
  genAiUsageCacheWriteInputTokens?: number;
}

export interface SessionTokenStats {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens?: number;
  turnCount: number;
}

export interface ModelPricingRates {
  inputPer1m: number;
  outputPer1m: number;
  cacheReadPer1m: number;
  cacheWritePer1m: number;
  extendedWriteMultiplier?: number;
}

const DEFAULT_MODEL_RATES: ModelPricingRates = {
  inputPer1m: 3.0,
  outputPer1m: 15.0,
  cacheReadPer1m: 0.3,
  cacheWritePer1m: 3.75,
};

export interface SanitizedTokenStats extends SessionTokenStats {
  cacheWrite1hTokens: number;
  write1h: number;
  write5m: number;
}

type CatalogPricingFields = {
  input_per_1m?: number;
  output_per_1m?: number;
  cache_read_per_1m?: number;
  cache_write_per_1m?: number;
  extended_write_multiplier?: number;
};

type CatalogModelEntry = {
  model_id?: string;
  pricing?: CatalogPricingFields;
};

const pricingIndexCache = new WeakMap<object, Map<string, ModelPricingRates>>();

function normalizePricingModelKey(id: string): string {
  const trimmed = id.trim();
  const bare = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1).trim() : trimmed;
  return bare.toLowerCase().replace(/\./g, "-");
}

function toModelPricingRates(p?: CatalogPricingFields): ModelPricingRates {
  if (!p || typeof p !== "object") return DEFAULT_MODEL_RATES;
  const pick = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
  const extMult = p.extended_write_multiplier;
  return {
    inputPer1m: pick(p.input_per_1m, DEFAULT_MODEL_RATES.inputPer1m),
    outputPer1m: pick(p.output_per_1m, DEFAULT_MODEL_RATES.outputPer1m),
    cacheReadPer1m: pick(p.cache_read_per_1m, DEFAULT_MODEL_RATES.cacheReadPer1m),
    cacheWritePer1m: pick(p.cache_write_per_1m, DEFAULT_MODEL_RATES.cacheWritePer1m),
    ...(typeof extMult === "number" && Number.isFinite(extMult) && extMult > 0
      ? { extendedWriteMultiplier: extMult }
      : {}),
  };
}

function getPricingIndex(models: Record<string, CatalogModelEntry>): Map<string, ModelPricingRates> {
  let index = pricingIndexCache.get(models);
  if (index) return index;
  index = new Map<string, ModelPricingRates>();
  for (const candidate of Object.values(models)) {
    if (!candidate || typeof candidate !== "object") continue;
    if (typeof candidate.model_id !== "string") continue;
    const have = normalizePricingModelKey(candidate.model_id);
    if (!have || index.has(have)) continue;
    index.set(have, toModelPricingRates(candidate.pricing));
  }
  pricingIndexCache.set(models, index);
  return index;
}

export function resolveModelPricing(
  modelId?: string,
  catalog?: ModelCatalogData | null,
): ModelPricingRates {
  if (typeof modelId !== "string" || !modelId.trim() || modelId === "unknown") return DEFAULT_MODEL_RATES;
  const resolvedCatalog = catalog === undefined ? loadModelCatalog() : catalog;
  const models = resolvedCatalog?.models as Record<string, CatalogModelEntry> | undefined;
  if (!models || typeof models !== "object" || Array.isArray(models)) return DEFAULT_MODEL_RATES;
  const direct = Object.hasOwn(models, modelId) ? models[modelId] : undefined;
  if (direct && typeof direct === "object") {
    return toModelPricingRates(direct.pricing);
  }
  const want = normalizePricingModelKey(modelId);
  if (!want) return DEFAULT_MODEL_RATES;
  const index = getPricingIndex(models);
  const exact = index.get(want);
  if (exact) return exact;
  const dated = /^(.+)[-@]\d{6,8}$/.exec(want);
  if (dated) {
    const fallback = index.get(dated[1]);
    if (fallback) return fallback;
  }
  return DEFAULT_MODEL_RATES;
}

const nonNegFinite = (v: number | undefined): number =>
  Math.max(0, typeof v === "number" && Number.isFinite(v) ? v : 0);

export function sanitizeTokenStats(s: SessionTokenStats): SanitizedTokenStats {
  const inputTokens = nonNegFinite(s?.inputTokens);
  const outputTokens = nonNegFinite(s?.outputTokens);
  const cacheReadTokens = nonNegFinite(s?.cacheReadTokens);
  const cacheWriteTokens = nonNegFinite(s?.cacheWriteTokens);
  const write1h = Math.min(cacheWriteTokens, nonNegFinite(s?.cacheWrite1hTokens));
  const write5m = Math.max(0, cacheWriteTokens - write1h);
  const turnCount = nonNegFinite(s?.turnCount);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite1hTokens: write1h,
    write1h,
    write5m,
    turnCount,
  };
}

export function cacheHitRatePercent(s: SessionTokenStats): number {
  const clean = sanitizeTokenStats(s);
  const totalInput = clean.inputTokens + clean.cacheReadTokens + clean.cacheWriteTokens;
  return totalInput > 0 ? (clean.cacheReadTokens / totalInput) * 100 : 0;
}

export function estimateSessionCostWithRates(s: SessionTokenStats, rates: ModelPricingRates): number {
  const clean = sanitizeTokenStats(s);
  const inputPer1m = nonNegFinite(rates?.inputPer1m);
  const outputPer1m = nonNegFinite(rates?.outputPer1m);
  const cacheReadPer1m = nonNegFinite(rates?.cacheReadPer1m);
  const cacheWritePer1m = nonNegFinite(rates?.cacheWritePer1m);
  const rawExtMult = rates?.extendedWriteMultiplier;
  const extMult =
    typeof rawExtMult === "number" && Number.isFinite(rawExtMult) && rawExtMult > 0 ? rawExtMult : 2.0;
  const write1hRate = Math.max(cacheWritePer1m, inputPer1m * extMult);
  return (
    (clean.inputTokens / 1_000_000) * inputPer1m +
    (clean.outputTokens / 1_000_000) * outputPer1m +
    (clean.cacheReadTokens / 1_000_000) * cacheReadPer1m +
    (clean.write5m / 1_000_000) * cacheWritePer1m +
    (clean.write1h / 1_000_000) * write1hRate
  );
}

export function estimateSessionCost(
  s: SessionTokenStats,
  modelId?: string,
  catalog?: ModelCatalogData | null,
): number {
  return estimateSessionCostWithRates(s, resolveModelPricing(modelId, catalog));
}

export function estimateCacheSavingsWithRates(s: SessionTokenStats, rates: ModelPricingRates): number {
  const clean = sanitizeTokenStats(s);
  const uncached =
    ((clean.inputTokens + clean.cacheReadTokens + clean.cacheWriteTokens) / 1_000_000) * nonNegFinite(rates?.inputPer1m) +
    (clean.outputTokens / 1_000_000) * nonNegFinite(rates?.outputPer1m);
  return Math.max(0, uncached - estimateSessionCostWithRates(clean, rates));
}

const posTruncInt = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;

export function buildSessionTelemetryRecord(
  stats: SessionTokenStats,
  meta: {
    cwd: string;
    model?: string;
    activeToolCount?: number;
    toolErrorCount?: number;
    pricingCliffCrossed?: boolean;
    cacheBustCount?: number;
    idleBustCount?: number;
    mutationBustCount?: number;
    genAiConversationId?: string;
  },
): SessionTelemetryRecord {
  const clean = sanitizeTokenStats(stats);
  const otelTotalInput = clean.inputTokens + clean.cacheReadTokens + clean.cacheWriteTokens;
  const cacheBustCount = posTruncInt(meta.cacheBustCount);
  const idleBustCount = posTruncInt(meta.idleBustCount);
  const mutationBustCount = posTruncInt(meta.mutationBustCount);
  return {
    ts: new Date().toISOString(),
    cwdHash: createHash("sha256").update(meta.cwd || "").digest("hex").slice(0, 16),
    model: meta.model || "unknown",
    turns: clean.turnCount,
    inputTokens: clean.inputTokens,
    outputTokens: clean.outputTokens,
    cacheReadTokens: clean.cacheReadTokens,
    cacheWriteTokens: clean.cacheWriteTokens,
    ...(clean.cacheWriteTokens > 0 ? { cacheWrite5mTokens: clean.write5m, cacheWrite1hTokens: clean.write1h } : {}),
    cacheHitRatePct: Number(cacheHitRatePercent(clean).toFixed(2)),
    estimatedCostUsd: Number(estimateSessionCost(clean, meta.model).toFixed(6)),
    ...(typeof meta.activeToolCount === "number" ? { activeToolCount: meta.activeToolCount } : {}),
    ...(typeof meta.toolErrorCount === "number" ? { toolErrorCount: meta.toolErrorCount } : {}),
    ...(meta.pricingCliffCrossed ? { pricingCliffCrossed: true } : {}),
    ...(cacheBustCount > 0 ? { cacheBustCount } : {}),
    ...(idleBustCount > 0 ? { idleBustCount } : {}),
    ...(mutationBustCount > 0 ? { mutationBustCount } : {}),
    ...(meta.genAiConversationId ? { genAiConversationId: meta.genAiConversationId } : {}),
    ...(otelTotalInput > 0 ? { genAiUsageInputTokens: otelTotalInput } : {}),
    ...(clean.cacheReadTokens > 0 ? { genAiUsageCacheReadInputTokens: clean.cacheReadTokens } : {}),
    ...(clean.cacheWriteTokens > 0 ? { genAiUsageCacheWriteInputTokens: clean.cacheWriteTokens } : {}),
  };
}

const MAX_TELEMETRY_BYTES = 4 * 1024 * 1024;

function isSafeNonSymlinkDir(dirPath: string): boolean {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (err: any) {
    return err?.code === "ENOENT";
  }
}

export function appendSessionTelemetry(
  record: SessionTelemetryRecord,
  telemetryDir: string = path.join(os.homedir(), ".pi", "agent", "telemetry"),
): string | null {
  try {
    if (!telemetryDir || typeof telemetryDir !== "string" || telemetryDir.includes("\0")) return null;
    if (!isSafeNonSymlinkDir(telemetryDir)) return null;
    fs.mkdirSync(telemetryDir, { recursive: true, mode: 0o700 });
    const dirSt = fs.lstatSync(telemetryDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return null;
    fs.chmodSync(telemetryDir, 0o700);

    const outFile = path.join(telemetryDir, "sessions.jsonl");
    let fileSt: fs.Stats | null = null;
    try {
      fileSt = fs.lstatSync(outFile);
    } catch (err: any) {
      if (err?.code !== "ENOENT") return null;
    }
    if (fileSt) {
      if (fileSt.isSymbolicLink() || !fileSt.isFile()) return null;
      if (fileSt.size >= MAX_TELEMETRY_BYTES) {
        const rotated = path.join(telemetryDir, "sessions.jsonl.1");
        let rotOk = true;
        try {
          const rotSt = fs.lstatSync(rotated);
          if (rotSt.isSymbolicLink() || !rotSt.isFile()) rotOk = false;
        } catch (err: any) {
          if (err?.code !== "ENOENT") rotOk = false;
        }
        if (rotOk) {
          fs.renameSync(outFile, rotated);
        }
      }
    }

    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(outFile, flags, 0o600);
    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile()) return null;
      fs.writeSync(fd, JSON.stringify(record) + "\n", undefined, "utf-8");
      fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    return outFile;
  } catch {
    return null;
  }
}

export function nextStepGuidance(advice: CompactionAdvice, cacheWriteReadRatio: number): string {
  const pct = Math.round((advice.inputTokens / advice.cliff) * 100);
  if (advice.level === "exceeded") {
    return `Pricing Cliff 超過 (${pct}%): /compact を手動実行 (cache write=${cacheWriteReadRatio}x、モデル切替も cold write 課金。自動実行なし)`;
  }
  if (advice.level === "warn") {
    return `Cliff 接近 (${pct}%): 次境界で /compact を計画 (cache write=${cacheWriteReadRatio}x。自動実行なし)`;
  }
  return "";
}

export function shouldDeferToSolPiReducer(
  toolName: string,
  command: string,
  byteLength: number,
  config: Pick<SolPiConfig, "evidencePreservingReducerConfig">,
): boolean {
  const rc = config.evidencePreservingReducerConfig;
  if (!rc.enabled) return false;
  if (toolName !== "bash" || !command || !DIAGNOSTIC_COMMAND.test(command)) return false;
  return byteLength <= rc.maxInputBytes;
}

export function processReplToolResult(
  event: any,
  config: Pick<SolPiConfig, "evidencePreservingReducerConfig">,
  store: ReplContextStore = globalReplStore,
): { content: any[] } | undefined {
  if (!event || !Array.isArray(event.content)) return undefined;
  const toolName = event.toolName || event.tool || "tool";
  const command = typeof event.input?.command === "string" ? event.input.command : "";
  const isDefaultReplStore = store instanceof ReplContextStore;

  let changed = false;
  const nextContent = event.content.map((item: any) => {
    if (!item || item.type !== "text" || typeof item.text !== "string") return item;
    if (isDefaultReplStore && item.text.length * 3 < REPL_THRESHOLD_BYTES) {
      return item;
    }
    const bytes = Buffer.byteLength(item.text, "utf8");
    if (shouldDeferToSolPiReducer(toolName, command, bytes, config)) {
      return item;
    }
    const res = store.store(item.text, toolName);
    if (res.intercepted && res.summary) {
      changed = true;
      return { ...item, text: res.summary };
    }
    return item;
  });

  return changed ? { content: nextContent } : undefined;
}

const DEFAULT_IDLE_TTL_5M_MS = 300_000;
const DEFAULT_IDLE_TTL_1H_MS = 3_600_000;

export interface EconomyControllerOptions {
  now?: () => number;
  idleTtlMs?: number;
}

export function createEconomyController(
  pi: ExtensionAPI,
  config: SolPiConfig,
  telemetryDir?: string,
  opts?: EconomyControllerOptions,
) {
  const nowFn = typeof opts?.now === "function" ? opts.now : Date.now;
  const explicitIdleTtlMs =
    typeof opts?.idleTtlMs === "number" && Number.isFinite(opts.idleTtlMs) && opts.idleTtlMs > 0 ? opts.idleTtlMs : undefined;
  let advice: CompactionAdvice | undefined;
  let activeModel = "";
  let cachedRatesModel: string | undefined;
  let cachedRates: ModelPricingRates = DEFAULT_MODEL_RATES;
  let toolErrorCount = 0;
  let pricingCliffCrossed = false;
  let cacheBustCount = 0;
  let idleBustCount = 0;
  let mutationBustCount = 0;
  let lastTurnAtMs: number | undefined;
  let lastIdleGapSec = 0;
  let prevCacheReadTokens = 0;
  let prevColdInputTokens = 0;
  let activeWriteRatio = config.cacheWriteReadRatio;
  const stats: SessionTokenStats = {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, turnCount: 0,
  };

  const resolveCachedRates = (modelId?: string): ModelPricingRates => {
    const key = modelId || "";
    if (cachedRatesModel !== key) {
      cachedRatesModel = key;
      cachedRates = resolveModelPricing(modelId);
    }
    return cachedRates;
  };
  const getCachedCost = (modelId?: string): number => estimateSessionCostWithRates(stats, resolveCachedRates(modelId));

  const reset = () => {
    advice = undefined;
    activeModel = "";
    cachedRatesModel = undefined;
    cachedRates = DEFAULT_MODEL_RATES;
    toolErrorCount = 0;
    pricingCliffCrossed = false;
    cacheBustCount = 0;
    idleBustCount = 0;
    mutationBustCount = 0;
    lastTurnAtMs = undefined;
    lastIdleGapSec = 0;
    prevCacheReadTokens = 0;
    prevColdInputTokens = 0;
    activeWriteRatio = config.cacheWriteReadRatio;
    stats.inputTokens = stats.outputTokens = stats.cacheReadTokens = stats.cacheWriteTokens = stats.cacheWrite1hTokens = stats.turnCount = 0;
  };

  const updateStatusWidget = (ctx: any) => {
    const cacheHitRate = Math.round(cacheHitRatePercent(stats));
    const totalTokens = stats.inputTokens + stats.outputTokens + stats.cacheReadTokens + stats.cacheWriteTokens;
    const cost = getCachedCost(activeModel || ctx?.model?.id);
    const fg = (color: string, text: string): string =>
      typeof ctx?.ui?.theme?.fg === "function" ? ctx.ui.theme.fg(color, text) : text;
    const formattedTokens = totalTokens > 1000 ? `${(totalTokens / 1000).toFixed(1)}k` : `${totalTokens}`;
    const cacheBadge = cacheHitRate > 0 ? fg("success", `⚡ ${cacheHitRate}% cache`) : fg("muted", "⚡ 0% cache");
    const tokenBadge = fg("accent", `${formattedTokens} tok`);
    const costBadge = fg("dim", `($${cost.toFixed(3)})`);
    let pressure = "";
    if (advice && advice.level !== "ok") {
      const pct = Math.round((advice.inputTokens / advice.cliff) * 100);
      pressure = ` | ${fg("warning", advice.level === "exceeded" ? `🔴 cliff ${pct}%` : `⚠ ${pct}% of cliff`)}`;
    }
    ctx.ui.setStatus("economy", `${cacheBadge} | ${tokenBadge} ${costBadge}${pressure}`);
  };

  const onToolResult = (event: any) => {
    if (event?.isError || event?.error) toolErrorCount++;
  };

  const onTurnEnd = (event: any, ctx: any) => {
    const nowMs = nowFn();
    const gapMs = lastTurnAtMs !== undefined && Number.isFinite(nowMs) ? Math.max(0, nowMs - lastTurnAtMs) : 0;
    if (lastTurnAtMs !== undefined) {
      lastIdleGapSec = Math.floor(gapMs / 1000);
    }
    stats.turnCount++;
    const msgModel = (event?.message as any)?.model;
    if (typeof msgModel === "string" && msgModel) activeModel = msgModel;
    else if (ctx?.model?.provider && ctx?.model?.id) activeModel = `${ctx.model.provider}/${ctx.model.id}`;
    else if (typeof ctx?.model?.id === "string" && ctx.model.id) activeModel = ctx.model.id;

    const usage = (event?.message as any)?.usage as TurnUsage | undefined;
    if (usage) {
      const norm = normalizeTurnUsage(usage, "auto");
      stats.inputTokens += norm.uncachedInputTokens;
      stats.outputTokens += norm.outputTokens;
      stats.cacheReadTokens += norm.cacheReadTokens;
      stats.cacheWriteTokens += norm.cacheWriteTokens;
      if (norm.cacheWrite1hTokens > 0) {
        stats.cacheWrite1hTokens = (stats.cacheWrite1hTokens ?? 0) + norm.cacheWrite1hTokens;
      }
      const coldInput = norm.uncachedInputTokens + norm.cacheWriteTokens;
      if (
        prevCacheReadTokens > 0 &&
        norm.cacheReadTokens < prevCacheReadTokens * 0.5 &&
        coldInput > prevColdInputTokens &&
        coldInput > 0
      ) {
        cacheBustCount++;
        const ttlMs =
          explicitIdleTtlMs ??
          ((stats.cacheWrite1hTokens ?? 0) > 0 ? DEFAULT_IDLE_TTL_1H_MS : DEFAULT_IDLE_TTL_5M_MS);
        if (lastTurnAtMs !== undefined && gapMs >= ttlMs) {
          idleBustCount++;
        } else {
          mutationBustCount++;
        }
      }
      if (norm.totalContextTokens > 0) {
        prevCacheReadTokens = norm.cacheReadTokens;
        prevColdInputTokens = coldInput;
      }
      activeWriteRatio = effectiveCacheWriteReadRatio(config.cacheWriteReadRatio, stats.cacheWrite1hTokens);
      if (config.pricingCliffAdvisoryConfig.enabled) {
        const modelId = String(msgModel ?? ctx.model?.id ?? "");
        advice = evaluateOnlineCompaction(norm.totalContextTokens, modelId, activeWriteRatio, config);
        if (advice.level === "exceeded") pricingCliffCrossed = true;
      }
    }
    if (Number.isFinite(nowMs)) lastTurnAtMs = nowMs;
    updateStatusWidget(ctx);
  };

  const onShutdown = (ctx: any) => {
    if (stats.turnCount === 0 || process.env.PI_TELEMETRY === "0") return;
    const activeApi = pi as unknown as { getActiveTools?: () => unknown };
    const activeTools = typeof activeApi.getActiveTools === "function" ? activeApi.getActiveTools() : undefined;
    const activeToolCount = Array.isArray(activeTools) ? activeTools.length : undefined;
    const modelStr =
      ctx?.model?.provider && ctx?.model?.id
        ? `${ctx.model.provider}/${ctx.model.id}`
        : String(ctx?.model?.id || activeModel || "unknown");
    const convId = ctx?.sessionManager?.getSessionId?.() || ctx?.sessionId;
    appendSessionTelemetry(
      buildSessionTelemetryRecord(stats, {
        cwd: ctx?.cwd || process.cwd(),
        model: modelStr,
        activeToolCount,
        toolErrorCount,
        pricingCliffCrossed,
        cacheBustCount,
        idleBustCount,
        mutationBustCount,
        genAiConversationId: typeof convId === "string" && convId ? convId : undefined,
      }),
      telemetryDir,
    );
  };

  const renderEconomyReport = async (): Promise<string> => {
    const rates = resolveCachedRates(activeModel || undefined);
    const cost = estimateSessionCostWithRates(stats, rates);
    const nowMs = nowFn();
    const curIdle = lastTurnAtMs !== undefined && Number.isFinite(nowMs) ? Math.max(0, Math.floor((nowMs - lastTurnAtMs) / 1000)) : 0;
    return renderEconomyReportText({
      pi,
      turnCount: stats.turnCount,
      inputTokens: stats.inputTokens,
      outputTokens: stats.outputTokens,
      cacheReadTokens: stats.cacheReadTokens,
      cacheWriteTokens: stats.cacheWriteTokens,
      hitRatePct: cacheHitRatePercent(stats).toFixed(1),
      cost,
      savedUsd: estimateCacheSavingsWithRates(stats, rates),
      usdPerTurn: stats.turnCount > 0 ? cost / stats.turnCount : 0,
      idleSec: curIdle > 0 ? curIdle : lastIdleGapSec,
      cacheBustCount,
      idleBustCount,
      mutationBustCount,
      advice,
      activeWriteRatio,
      guidanceText: advice ? nextStepGuidance(advice, activeWriteRatio) : "",
    });
  };

  const getSnapshot = () => ({
    ...sanitizeTokenStats(stats),
    lastTurnAtMs, lastIdleGapSec, cacheBustCount, idleBustCount, mutationBustCount, toolErrorCount, pricingCliffCrossed,
  });

  return { reset, onToolResult, onTurnEnd, onShutdown, renderEconomyReport, getSnapshot };
}

export function registerContextEconomy(
  pi: ExtensionAPI,
  deps: { loadConfig?: () => SolPiConfig; telemetryDir?: string } = {},
) {
  const config: SolPiConfig = (deps.loadConfig ?? loadSolPiConfig)();
  const eco = createEconomyController(pi, config, deps.telemetryDir);
  pi.on("tool_result", async (event) => {
    eco.onToolResult(event);
  });
  pi.on("turn_end", async (event, ctx) => eco.onTurnEnd(event, ctx));
  pi.on("session_shutdown", async (_event, ctx) => eco.onShutdown(ctx));
  const notifyEconomy = async (_args: unknown, ctx: any) => ctx.ui.notify(await eco.renderEconomyReport(), "info");
  pi.registerCommand("economy", {
    description: "Display session token economics, cache hit rates, and estimated cost",
    handler: notifyEconomy,
  });
  pi.registerCommand("tokens", {
    description: "Alias for /economy",
    handler: notifyEconomy,
  });
}

const COLLAPSED_SPAN_MEMO_MAX = 128;

export function createCollapsedSpanMessageFactory(maxEntries = COLLAPSED_SPAN_MEMO_MAX) {
  const limit =
    typeof maxEntries === "number" && Number.isFinite(maxEntries) && maxEntries >= 1
      ? Math.trunc(maxEntries)
      : COLLAPSED_SPAN_MEMO_MAX;
  const memo = new Map<string, any>();
  const make = (span: CollapsedSpan) => {
    const key = `${span.pointerId}:${span.startIndex}:${span.endIndex}`;
    let msg = memo.get(key);
    if (msg) {
      memo.delete(key);
      memo.set(key, msg);
      return msg;
    }
    const parsedTs = Date.parse(span.pushedAt);
    msg = {
      role: "user",
      content: [{ type: "text", text: span.collapsedText }],
      timestamp: Number.isFinite(parsedTs) ? parsedTs : 0,
    };
    if (memo.size >= limit) {
      const oldestKey = memo.keys().next().value;
      if (oldestKey !== undefined) memo.delete(oldestKey);
    }
    memo.set(key, msg);
    return msg;
  };
  return { make, clear: () => memo.clear(), size: () => memo.size };
}

const PRE_COMPACT_MAX_BYTES = 8192;
const PRE_COMPACT_MAX_STR_CHARS = 512;
const PRE_COMPACT_MAX_ARRAY_ITEMS = 6;
const PRE_COMPACT_MAX_OBJECT_KEYS = 16;
const PRE_COMPACT_MAX_DEPTH = 3;
const preCompactScratch = new Uint8Array(PRE_COMPACT_MAX_BYTES);
const preCompactEncoder = new TextEncoder();
const preCompactDecoder = new TextDecoder("utf-8", { fatal: false });

function boundPreCompactString(value: string, maxChars = PRE_COMPACT_MAX_STR_CHARS): string {
  if (value.length <= maxChars) return value;
  const suffix = "...[truncated]";
  const keep = Math.max(0, maxChars - suffix.length);
  let end = keep;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return value.slice(0, end) + suffix;
}

function summarizePreCompactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === "string") return boundPreCompactString(value as string);
  if (t === "number") return Number.isFinite(value) ? value : null;
  if (t === "boolean") return value;
  if (t !== "object") return String(value);

  const obj = value as object;
  if (seen.has(obj)) return "[Circular]";
  if (depth >= PRE_COMPACT_MAX_DEPTH) {
    return Array.isArray(obj) ? `[Array(${obj.length})]` : "[Object]";
  }
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const limit = Math.min(obj.length, PRE_COMPACT_MAX_ARRAY_ITEMS);
      const out: unknown[] = [];
      for (let i = 0; i < limit; i++) {
        out.push(summarizePreCompactValue(obj[i], depth + 1, seen));
      }
      if (obj.length > limit) {
        out.push(`...(+${obj.length - limit} items)`);
      }
      return out;
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec);
    const out: Record<string, unknown> = {};
    const limit = Math.min(keys.length, PRE_COMPACT_MAX_OBJECT_KEYS);
    for (let i = 0; i < limit; i++) {
      const k = keys[i];
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      out[k] = summarizePreCompactValue(rec[k], depth + 1, seen);
    }
    if (keys.length > limit) {
      out._omittedKeys = keys.length - limit;
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

export function truncateUtf8ZeroAlloc(input: string, maxBytes = PRE_COMPACT_MAX_BYTES): string {
  if (!input || maxBytes <= 0) return "";
  if (input.length * 3 <= maxBytes) return input;
  const target = maxBytes === PRE_COMPACT_MAX_BYTES ? preCompactScratch : new Uint8Array(maxBytes);
  const { read, written } = preCompactEncoder.encodeInto(input, target);
  if (read === input.length) return input;
  return preCompactDecoder.decode(target.subarray(0, written));
}

export interface ArtifactTrail {
  modifiedPaths: string[];
  readPaths: string[];
  failingDiagnostics: string[];
  constraints: string[];
  rejectedOptions: string[];
  nextSteps: string[];
}

const TRAIL_KEYS: readonly (keyof ArtifactTrail)[] = [
  "modifiedPaths", "readPaths", "failingDiagnostics", "constraints", "rejectedOptions", "nextSteps",
];
const TRAIL_WRITE_TOOLS = new Set(["edit", "write", "hashline_edit", "multi_edit", "replace_file_content", "write_to_file", "patch", "apply_patch"]);
const TRAIL_READ_TOOLS = new Set(["read", "read_file", "view_file", "cat"]);
const TRAIL_DIAG_RE = /\b(?:FAIL|FAILED|ERROR|AssertionError|TypeError|SyntaxError|ReferenceError|panic:|exit code [1-9]|non-zero exit)\b/i;
const TRAIL_CONS_RE = /^(?:[-*•]\s*)?(?:constraint|invariant|must not|do not|never|non-goal|制約|禁止)\b[:：]?\s*/i;
const TRAIL_REJ_RE = /^(?:[-*•]\s*)?(?:rejected|ruled out|tried and ruled out|do not retry|却下|不採用)\b[:：]?\s*/i;
const TRAIL_NEXT_RE = /^(?:[-*•]\s*)?(?:next(?:\s+step)?|todo|remaining|follow-up|次|次のステップ)\b[:：]?\s*/i;
const TRAIL_TASK_RE = /^[-*•]\s*\[\s\]\s+(.+)$/;
const TRAIL_PATH_KEYS = ["path", "file_path", "filePath", "target_file", "targetFile"] as const;

const normTrail = (raw: string, maxChars: number): string => {
  const s = raw.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  return s ? boundPreCompactString(s, maxChars) : "";
};

export function extractArtifactTrail(event: any): ArtifactTrail {
  const trail: ArtifactTrail = { modifiedPaths: [], readPaths: [], failingDiagnostics: [], constraints: [], rejectedOptions: [], nextSteps: [] };
  if (!event || typeof event !== "object") return trail;
  const seen = new Set<string>();
  const seenObj = new WeakSet<object>();

  const push = (k: keyof ArtifactTrail, raw: unknown) => {
    const isPath = k === "modifiedPaths" || k === "readPaths";
    if (trail[k].length >= (isPath ? 24 : 12) || typeof raw !== "string") return;
    const v = normTrail(raw, isPath ? 256 : 180);
    if (!v || seen.has(`${k}\0${v}`)) return;
    seen.add(`${k}\0${v}`);
    trail[k].push(v);
  };

  const collect = (k: keyof ArtifactTrail, src: unknown) => {
    if (typeof src === "string") return push(k, src);
    if (!Array.isArray(src) && !(src instanceof Set)) return;
    let n = 0;
    for (const x of src) {
      if (++n > 128) break;
      push(k, typeof x === "string" ? x : (x as any)?.message ?? (x as any)?.summary);
    }
  };

  const recordTool = (tool: string, args: any) => {
    if (!tool || !args || typeof args !== "object" || Array.isArray(args)) return;
    const dst = TRAIL_WRITE_TOOLS.has(tool) ? "modifiedPaths" : TRAIL_READ_TOOLS.has(tool) ? "readPaths" : "";
    if (!dst) return;
    for (const k of TRAIL_PATH_KEYS) if (typeof args[k] === "string" && args[k].trim()) return push(dst, args[k]);
  };

  const scanText = (raw: string, errLabel?: string) => {
    if (!raw) return;
    const lines = raw.slice(0, 4096).split(/\r?\n/);
    if (errLabel !== undefined) {
      const first = lines.find((l) => l.trim());
      if (first) push("failingDiagnostics", errLabel ? `[${errLabel}] ${first}` : first);
    }
    let sec: keyof ArtifactTrail | "" = "";
    for (let i = 0, lim = Math.min(lines.length, 64); i < lim; i++) {
      const t = lines[i].trim();
      if (!t) continue;
      if (t[0] === "#") {
        const h = t.toLowerCase();
        sec = /constraint|non-goal|watch out|invariant/.test(h) ? "constraints"
          : /rejected|ruled out/.test(h) ? "rejectedOptions"
          : /next|todo|remaining/.test(h) ? "nextSteps"
          : /fail|diagnostic|error/.test(h) ? "failingDiagnostics" : "";
        continue;
      }
      const tm = TRAIL_TASK_RE.exec(t);
      if (tm) push("nextSteps", tm[1]);
      else if (TRAIL_REJ_RE.test(t)) push("rejectedOptions", t);
      else if (TRAIL_CONS_RE.test(t)) push("constraints", t);
      else if (TRAIL_NEXT_RE.test(t)) push("nextSteps", t);
      else if (TRAIL_DIAG_RE.test(t)) push("failingDiagnostics", t);
      else if (sec && /^[-*•]\s+/.test(t)) push(sec, t.replace(/^[-*•]\s+/, ""));
    }
  };

  const inspect = (src: any) => {
    if (!src || typeof src !== "object" || seenObj.has(src)) return;
    seenObj.add(src);
    const ops = src.fileOps && typeof src.fileOps === "object" ? src.fileOps : undefined;
    for (const [k, v] of [
      ["modifiedPaths", ops?.written], ["modifiedPaths", ops?.edited], ["modifiedPaths", ops?.modified],
      ["readPaths", ops?.read],
      ["modifiedPaths", src.modifiedPaths ?? src.modifiedFiles ?? src.editedFiles ?? src.writtenFiles],
      ["readPaths", src.readPaths ?? src.readFiles],
      ["failingDiagnostics", src.failingDiagnostics ?? src.diagnostics],
      ["constraints", src.constraints],
      ["rejectedOptions", src.rejectedOptions ?? src.rejected],
      ["nextSteps", src.nextSteps ?? src.todo ?? src.pendingSteps],
    ] as [keyof ArtifactTrail, unknown][]) collect(k, v);
    for (const f of [src.customInstructions, src.previousSummary, src.summary]) if (typeof f === "string") scanText(f);
    let scanned = 0;
    for (const list of [src.messagesToSummarize, src.messages, src.turnPrefixMessages]) {
      if (!Array.isArray(list)) continue;
      for (const msg of list) {
        if (++scanned > 200) break;
        if (typeof msg === "string") { scanText(msg); continue; }
        if (!msg || typeof msg !== "object" || seenObj.has(msg)) continue;
        seenObj.add(msg);
        const tool = typeof msg.toolName === "string" ? msg.toolName.toLowerCase() : "";
        recordTool(tool, msg.arguments ?? msg.input);
        const isErr = Boolean(msg.isError || msg.error || (typeof msg.exitCode === "number" && msg.exitCode > 0));
        if (typeof msg.error === "string") push("failingDiagnostics", tool ? `[${tool}] ${msg.error}` : msg.error);
        const parts = typeof msg.content === "string" ? [msg.content] : Array.isArray(msg.content) ? msg.content.slice(0, 32) : [];
        for (const p of parts) {
          if (typeof p === "string") { scanText(p, isErr ? tool : undefined); continue; }
          if (!p || typeof p !== "object") continue;
          const pn = String(p.name ?? p.toolName ?? "").toLowerCase();
          if (p.type === "toolCall" || p.type === "tool_use" || pn) recordTool(pn, p.arguments ?? p.input);
          const pt = typeof p.text === "string" ? p.text : typeof p.content === "string" ? p.content : "";
          if (pt) scanText(pt, isErr || p.isError ? pn || tool : undefined);
        }
      }
    }
  };

  inspect(event);
  if (event.preparation && typeof event.preparation === "object") inspect(event.preparation);
  return trail;
}

export function buildCompactionAnchor(event: any, maxBytes = 2048): string {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const t = extractArtifactTrail(event);
  const secs: string[] = [];
  const addB = (h: string, a: string[]) => a.length && secs.push(`${h}:\n${a.map((x) => `- ${x}`).join("\n")}`);
  addB("Constraints", t.constraints);
  addB("Failing diagnostics", t.failingDiagnostics);
  if (t.modifiedPaths.length) secs.push(`Modified paths: ${t.modifiedPaths.join(", ")}`);
  addB("Next steps", t.nextSteps);
  addB("Rejected options", t.rejectedOptions);
  if (t.readPaths.length) secs.push(`Read paths: ${t.readPaths.join(", ")}`);
  if (!secs.length && typeof event?.customInstructions === "string") {
    const ci = normTrail(event.customInstructions, 320);
    if (ci) secs.push(`Instructions: ${ci}`);
  }
  return secs.length ? truncateUtf8ZeroAlloc(`[Compaction Anchor]\n${secs.join("\n")}`, Math.trunc(maxBytes)) : "";
}

const compactArtifactTrail = (trail: ArtifactTrail, maxItems: number, maxChars: number): ArtifactTrail => {
  const out = {} as ArtifactTrail;
  for (const k of TRAIL_KEYS) out[k] = trail[k].slice(0, maxItems).map((s) => boundPreCompactString(s, maxChars));
  return out;
};

export function appendPreCompactMarker(store: ImmutableLcmStore, event: any): void {
  if (!event?.preparation) return;
  try {
    const seen = new WeakSet<object>();
    const reason = typeof event.reason === "string" ? boundPreCompactString(event.reason, 128) : event.reason;
    const customInstructions =
      typeof event.customInstructions === "string"
        ? boundPreCompactString(event.customInstructions, PRE_COMPACT_MAX_STR_CHARS)
        : event.customInstructions !== undefined
          ? summarizePreCompactValue(event.customInstructions, 0, seen)
          : undefined;
    const preparation = summarizePreCompactValue(event.preparation, 0, seen);
    const fullTrail = extractArtifactTrail(event);
    const mkPayload = (lim: number, chars: number) =>
      JSON.stringify({ reason, customInstructions, artifactTrail: compactArtifactTrail(fullTrail, lim, chars), preparation });
    let payload = mkPayload(6, 120);
    if (Buffer.byteLength(payload, "utf-8") > PRE_COMPACT_MAX_BYTES) payload = mkPayload(3, 80);
    store.append(
      `pre-compact:${typeof reason === "string" && reason ? reason : "manual"}`,
      truncateUtf8ZeroAlloc(payload, PRE_COMPACT_MAX_BYTES),
    );
  } catch {
    // Never block native compaction.
  }
}

export function createLcmStore(): ImmutableLcmStore {
  return new ImmutableLcmStore(
    `pi-${process.pid}-${Date.now().toString(36)}`,
    path.join(os.homedir(), ".pi", "agent", "lcm"),
  );
}

export function createSubtaskStack(store: ImmutableLcmStore): SubtaskStackMachine {
  return new SubtaskStackMachine(store);
}

export function createReasoningPreserver(): ReasoningPreserverRingBuffer {
  return new ReasoningPreserverRingBuffer(DEFAULT_REASONING_CONFIG);
}

const MAX_RECORD_REASONING_CHARS = 256 * 1024;

export function recordReasoningFromMessage(preserver: ReasoningPreserverRingBuffer, message: any, hadToolCall: boolean): void {
  let contentText = "";
  if (typeof message === "string") {
    contentText = message.length > MAX_RECORD_REASONING_CHARS ? message.slice(0, MAX_RECORD_REASONING_CHARS) : message;
  } else if (message && typeof message.content === "string") {
    contentText =
      message.content.length > MAX_RECORD_REASONING_CHARS
        ? message.content.slice(0, MAX_RECORD_REASONING_CHARS)
        : message.content;
  } else if (message && Array.isArray(message.content)) {
    const parts: string[] = [];
    let totalLen = 0;
    for (const part of message.content) {
      const remaining = MAX_RECORD_REASONING_CHARS - totalLen;
      if (remaining <= 0) break;
      if (typeof part === "string") {
        const chunk = part.length + 1 <= remaining ? part : part.slice(0, remaining);
        parts.push(chunk, "\n");
        totalLen += chunk.length + 1;
      } else if (part && typeof part.text === "string") {
        const chunk = part.text.length + 1 <= remaining ? part.text : part.text.slice(0, remaining);
        parts.push(chunk, "\n");
        totalLen += chunk.length + 1;
      } else if (part && typeof part.thinking === "string" && part.thinking.trim()) {
        const overhead = "<think></think>\n".length;
        const bodyBudget = Math.max(0, remaining - overhead);
        const body = part.thinking.length <= bodyBudget ? part.thinking : part.thinking.slice(0, bodyBudget);
        if (body.length > 0) {
          parts.push("<think>", body, "</think>\n");
          totalLen += overhead + body.length;
        }
      }
    }
    contentText = parts.join("");
  }
  if (contentText.trim()) preserver.recordTurn(contentText, hadToolCall);
}

export function executeSubtaskFrame(
  stack: SubtaskStackMachine,
  count: number,
  params: { action: string; name?: string; rawTranscript?: string; summary?: string },
): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError?: boolean } {
  if (params.action === "push") {
    const frame = stack.push(params.name || "subtask", count);
    return {
      content: [{ type: "text" as const, text: `Pushed subtask '${frame.name}' (${frame.id}) at message index ${frame.startIndex}.` }],
      details: {},
    };
  }
  if (params.action === "pop") {
    const span = stack.pop(count, params.summary || "(completed)", params.rawTranscript);
    if (!span) {
      return { content: [{ type: "text" as const, text: "No active subtask frame to pop." }], isError: true, details: {} };
    }
    return {
      content: [
        {
          type: "text" as const,
          text: `Popped subtask '${span.name}' [${span.startIndex}..${span.endIndex}] -> pointer ${span.pointerId}.`,
        },
      ],
      details: {},
    };
  }
  const active = stack.getActiveFrames();
  const collapsed = stack.getCollapsedSpans();
  return {
    content: [
      {
        type: "text" as const,
        text: `Subtask stack: active=${active.length} (${active.map((f) => f.name).join(", ") || "none"}), collapsed=${collapsed.length}`,
      },
    ],
    details: {},
  };
}

export function registerLcmContext(pi: ExtensionAPI) {
  const store = createLcmStore();
  const stack = createSubtaskStack(store);
  const spanMsgFactory = createCollapsedSpanMessageFactory();
  let lastMessageCount = 0;
  const reset = async () => {
    stack.reset();
    spanMsgFactory.clear();
    lastMessageCount = 0;
  };
  pi.on("session_start", reset);
  pi.on("session_before_switch", reset);
  pi.on("context", async (event) => {
    if (!event || !Array.isArray(event.messages)) return;
    lastMessageCount = event.messages.length;
    if (stack.getCollapsedSpans().length === 0) return;
    const collapsed = stack.applyCollapsedSpans(event.messages, spanMsgFactory.make);
    if (collapsed !== event.messages) return { messages: collapsed };
  });
  pi.on("session_before_compact", async (event: any) => {
    appendPreCompactMarker(store, event);
  });
  pi.registerTool({
    name: "subtask_frame",
    exposure: "deferred",
    label: "Subtask Stack Frame",
    description: "Push/pop subtask frame into LCM pointer.",
    parameters: Type.Object({
      action: stringEnum(["push", "pop", "status"]),
      name: Type.Optional(Type.String({ description: "Name (push)" })),
      rawTranscript: Type.Optional(Type.String({ description: "Notes for LCM" })),
      summary: Type.Optional(Type.String({ description: "Summary (pop)" })),
    }),
    async execute(_toolCallId, params) {
      return executeSubtaskFrame(stack, lastMessageCount, params);
    },
  });
  pi.registerTool({
    name: "lcm_recall",
    exposure: "deferred",
    label: "LCM Lossless Recall",
    description: "Recall/search LCM by lcm-<hex> ID or query.",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "ID (lcm-...)" })),
      maxBytes: Type.Optional(Type.Integer({ description: "Max bytes (8192)", minimum: 256 })),
      query: Type.Optional(Type.String({ description: "Literal query" })),
    }),
    async execute(_toolCallId, params) {
      return executeLcmRecall(store, params);
    },
  });
  pi.registerTool({
    name: "lcm_expand",
    exposure: "deferred",
    label: "LCM Expand / Index",
    description: "List or expand lcm-<hex> by byte offset.",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "ID (omit to list)" })),
      limit: Type.Optional(Type.Integer({ description: "Max entries (25)", minimum: 1 })),
      maxBytes: Type.Optional(Type.Integer({ description: "Max bytes (8192)", minimum: 256 })),
      offsetBytes: Type.Optional(Type.Integer({ description: "Byte offset (0)", minimum: 0 })),
    }),
    async execute(_toolCallId, params) {
      return executeLcmExpand(store, params);
    },
  });
  pi.registerCommand("subtask", {
    description: "Manage Subtask Stack Machine (/subtask [push <name>|pop <summary>|status])",
    handler: async (args, ctx) => handleSubtaskCommand(stack, lastMessageCount, args, ctx),
  });
  pi.registerCommand("lcm", {
    description: "Inspect or query ImmutableLcmStore (/lcm [status|recall <id>|expand <id> [offsetBytes] [maxBytes]|search <query>])",
    handler: async (args, ctx) => handleLcmCommand(store, args, ctx),
  });
}

export function registerReasoningPreserver(pi: ExtensionAPI) {
  const preserver = createReasoningPreserver();
  let currentTurnHadToolCall = false;
  let lastInjectedContext = "";
  let pendingInjection = false;
  const reset = async () => {
    preserver.clear();
    currentTurnHadToolCall = false;
    lastInjectedContext = "";
    pendingInjection = false;
  };
  const armInjection = async () => {
    if (!preserver.hasPreservedContext()) return;
    pendingInjection = true;
    lastInjectedContext = "";
  };
  pi.on("session_start", reset);
  pi.on("session_before_switch", reset);
  pi.on("session_compact", armInjection);
  pi.on("model_select", armInjection);
  pi.on("turn_start", async () => {
    currentTurnHadToolCall = false;
  });
  pi.on("tool_call", async () => {
    currentTurnHadToolCall = true;
    preserver.markToolCallOnCurrentTurn();
  });
  pi.on("turn_end", async (event) => {
    recordReasoningFromMessage(preserver, (event as any)?.message, currentTurnHadToolCall);
    currentTurnHadToolCall = false;
  });
  pi.on("before_agent_start", async () => {
    if (!preserver.hasPreservedContext()) return;
    const loopActive = preserver.isLoopActive();
    if (!pendingInjection && !loopActive) return;
    const contextContent = preserver.formatContextForPrompt();
    pendingInjection = false;
    if (!contextContent || contextContent === lastInjectedContext) return;
    lastInjectedContext = contextContent;
    return { message: { customType: "preserved-reasoning-context", content: contextContent, display: false } };
  });
  pi.registerCommand("reasoning", {
    description: "Inspect or manage preserved reasoning token context (/reasoning [status|clear])",
    handler: async (args, ctx) => handleReasoningCommand(preserver, args, ctx),
  });
}

export interface EconomyReportInput {
  pi: ExtensionAPI;
  turnCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  hitRatePct: string;
  cost: number;
  advice: CompactionAdvice | undefined;
  activeWriteRatio: number;
  guidanceText: string;
  savedUsd?: number;
  usdPerTurn?: number;
  idleSec?: number;
  cacheBustCount?: number;
  idleBustCount?: number;
  mutationBustCount?: number;
}

export function renderEconomyReportText(input: EconomyReportInput): string {
  const total = input.inputTokens + input.outputTokens + input.cacheReadTokens + input.cacheWriteTokens;
  const guidance = input.advice
    ? `\n• Context: ${input.advice.inputTokens.toLocaleString()}/${input.advice.cliff.toLocaleString()} tokens${input.guidanceText ? `\n• ${input.guidanceText}` : ""}`
    : "";
  const activeApi = input.pi as unknown as { getActiveTools?: () => unknown };
  const activeTools = typeof activeApi.getActiveTools === "function" ? activeApi.getActiveTools() : undefined;
  const activeToolsLine = Array.isArray(activeTools) ? `\n• Active Tools: ${activeTools.length}` : "";
  const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const savedLine = fin(input.savedUsd) ? `\n• Cache Savings: $${Math.max(0, input.savedUsd).toFixed(4)}` : "";
  const burnLine = fin(input.usdPerTurn) ? `\n• Burn Rate: $${Math.max(0, input.usdPerTurn).toFixed(4)}/turn` : "";
  const idleLine = fin(input.idleSec) && input.idleSec >= 0 ? `\n• Idle: ${Math.floor(input.idleSec)}s` : "";
  const idleBusts = posTruncInt(input.idleBustCount);
  const mutBusts = posTruncInt(input.mutationBustCount);
  const totalBusts = Math.max(idleBusts + mutBusts, posTruncInt(input.cacheBustCount));
  const bustsLine = totalBusts > 0 ? `\n• Cache Busts: ${totalBusts} (idle=${idleBusts}, mutation=${mutBusts})` : "";
  return `Session Token Economics:
• Total Turns: ${input.turnCount}
• Total Tokens: ${total.toLocaleString()}
• Direct Input Tokens: ${input.inputTokens.toLocaleString()}
• Cached Read Tokens: ${input.cacheReadTokens.toLocaleString()} (${input.hitRatePct}% hit rate)
• Cache Written Tokens: ${input.cacheWriteTokens.toLocaleString()}
• Output Tokens: ${input.outputTokens.toLocaleString()}
• Estimated Cost: $${input.cost.toFixed(4)}${savedLine}${burnLine}${idleLine}${bustsLine}${activeToolsLine}${guidance}`;
}

export async function handleSubtaskCommand(
  stack: SubtaskStackMachine,
  count: number,
  args: string | undefined,
  ctx: any,
): Promise<void> {
  const [sub, ...rest] = (args || "").trim().split(/\s+/);
  const payload = rest.join(" ");
  if (sub === "push") {
    const frame = stack.push(payload || "subtask", count);
    ctx.ui.notify(`Pushed '${frame.name}' (${frame.id}) at index ${frame.startIndex}`, "info");
    return;
  }
  if (sub === "pop") {
    const span = stack.pop(count, payload || "(completed)");
    ctx.ui.notify(
      span
        ? `Popped '${span.name}' [${span.startIndex}..${span.endIndex}] -> ${span.pointerId}`
        : "No active subtask frame to pop.",
      span ? "info" : "warning",
    );
    return;
  }
  ctx.ui.notify(`Subtask Stack: active=${stack.getActiveFrames().length}, collapsed=${stack.getCollapsedSpans().length}`, "info");
}

export async function handleLcmCommand(
  store: ImmutableLcmStore,
  args: string | undefined,
  ctx: any,
): Promise<void> {
  const [sub, ...rest] = (args || "").trim().split(/\s+/);
  const q = rest.join(" ");
  if (sub === "recall" && q) {
    const rec = store.getById(q);
    ctx.ui.notify(
      rec ? `[${rec.id}] ${rec.label} (${rec.bytes}B)\n${utf8SafeTruncate(rec.content, 2000)}` : `Not found: ${q}`,
      rec ? "info" : "warning",
    );
    return;
  }
  if (sub === "expand") {
    const id = rest[0];
    if (!id) return void ctx.ui.notify("Usage: /lcm expand <id> [offsetBytes] [maxBytes]", "warning");
    const off = Number(rest[1] ?? 0);
    const max = Number(rest[2] ?? 8192);
    const page = store.expand(id, Number.isFinite(off) && off >= 0 ? Math.trunc(off) : 0, Number.isFinite(max) && max >= 1 ? Math.min(65_536, Math.trunc(max)) : 8192);
    if (!page) return void ctx.ui.notify(`Not found: ${id}`, "warning");
    const more = page.hasMore ? `\n[more bytes available: offsetBytes=${page.nextOffsetBytes}]` : "";
    ctx.ui.notify(`[${page.id}] ${page.label} (${page.offsetBytes}-${page.nextOffsetBytes}/${page.totalBytes}B)\n${page.text}${more}`, "info");
    return;
  }
  if (sub === "search" && q) {
    const hits = store.search(q, 5);
    ctx.ui.notify(
      hits.length ? hits.map((h) => `${h.id} [${h.label}]: ${h.snippet}`).join("\n") : `No hits for '${q}'.`,
      "info",
    );
    return;
  }
  ctx.ui.notify(`LCM Store (${store.storeFile}): ${store.index(10_000).length} archived record(s).`, "info");
}

const MAX_REPL_LIST_ITEMS = 50;

export async function handleReplContextCommand(
  args: string | undefined,
  ctx: any,
  deps?: { runQuery?: typeof runBoundedRlmChunkQuery; maxOutputBytes?: number },
): Promise<void> {
  const parts = (args || "").trim().split(/\s+/);
  const subcmd = parts[0]?.toLowerCase() || "list";
  if (subcmd === "list") {
    const buffers = globalReplStore.list();
    if (buffers.length === 0) {
      ctx.ui.notify("No active RLM REPL buffers in memory.", "info");
      return;
    }
    const lines: string[] = [
      `Active RLM REPL Buffers (${buffers.length} total, ${(globalReplStore.getTotalBytes() / 1024).toFixed(1)} KB):`,
      "",
    ];
    const shown = buffers.slice(0, MAX_REPL_LIST_ITEMS);
    for (const b of shown) {
      lines.push(`• ${b.handle} [${b.sourceTool}] - ${(b.byteLength / 1024).toFixed(1)} KB, ${b.lineCount} lines`);
    }
    if (buffers.length > shown.length) {
      lines.push(`... (${buffers.length - shown.length} more buffer(s) omitted)`);
    }
    ctx.ui.notify(lines.join("\n"), "info");
    return;
  }
  if (subcmd === "inspect") {
    const targetId = parts[1];
    if (!targetId) {
      ctx.ui.notify("Usage: /repl-context inspect <bufferId>", "warning");
      return;
    }
    const sum = globalReplStore.summarize(targetId);
    if (!sum) {
      ctx.ui.notify(`Buffer '${targetId}' not found.`, "warning");
      return;
    }
    ctx.ui.notify(
      [
        `Buffer Details: ${sum.handle}`,
        `• Source Tool: ${sum.sourceTool}`,
        `• Size: ${(sum.byteLength / 1024).toFixed(2)} KB (${sum.byteLength.toLocaleString()} bytes)`,
        `• Lines: ${sum.lineCount}`,
        `• Created: ${new Date(sum.createdAt).toLocaleTimeString()}`,
        `• Last Accessed: ${new Date(sum.lastAccessedAt).toLocaleTimeString()}`,
        `--- Preview ---`,
        utf8SafeTruncate(sum.preview, 4096),
      ].join("\n"),
      "info",
    );
    return;
  }
  if (subcmd === "query") {
    const bufferId = parts[1] === "--dry-run" ? parts[2] : "";
    const query = bufferId ? parts.slice(3).join(" ").trim() : "";
    if (!bufferId || !query) return void ctx.ui.notify("Usage: /repl-context query --dry-run <bufferId> <query>", "warning");
    const res = await executeRlmQuery({ mode: "rlm_map_reduce", bufferId, query, dryRun: true }, { RLM_BACKEND: process.env.RLM_BACKEND ?? "stub" }, deps);
    const text = res.content[0]?.text ?? "";
    ctx.ui.notify(text, text.startsWith("Error:") ? "warning" : "info");
    return;
  }
  if (subcmd === "clear") {
    const count = globalReplStore.getBufferCount();
    globalReplStore.clear();
    ctx.ui.notify(`Cleared ${count} RLM REPL buffer(s) from memory.`, "info");
    return;
  }
  ctx.ui.notify("Usage: /repl-context [list | inspect <id> | query --dry-run <bufferId> <query> | clear]", "warning");
}

export async function handleReasoningCommand(
  preserver: ReasoningPreserverRingBuffer,
  args: string | undefined,
  ctx: any,
): Promise<void> {
  const action = (args || "").trim().toLowerCase();
  if (action === "clear") {
    preserver.clear();
    ctx.ui?.notify("Preserved reasoning context cleared.", "info");
    return;
  }
  const turns = preserver.getTurns();
  const isLoop = preserver.isLoopActive();
  const lines = [
    `Preserved Reasoning Context:`,
    `• Tracked Turns: ${turns.length}`,
    `• Total Estimated Tokens: ${preserver.getTotalTokens()}`,
    `• Overthinking Loop Detected: ${isLoop ? "YES (Loop Breaker Active)" : "No"}`,
  ];
  if (turns.length > 0) {
    lines.push(`\nRecent Turns:`);
    turns.slice(-3).forEach((t, i) => {
      lines.push(`  [${i + 1}] (${t.tokenEstimate} tok, ${t.isCompressed ? "compressed" : "full"}): ${t.preservedText.slice(0, 80).replace(/\n/g, " ")}...`);
    });
  }
  ctx.ui?.notify(lines.join("\n"), isLoop ? "warning" : "info");
}

export async function executeLcmRecall(
  store: ImmutableLcmStore,
  params: { id?: string; maxBytes?: number; query?: string },
): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError?: boolean }> {
  const cap = params.maxBytes ?? 8192;
  if (params.id) {
    const rec = store.getById(params.id);
    if (!rec) {
      return { content: [{ type: "text" as const, text: `LCM record not found: ${params.id}` }], isError: true, details: {} };
    }
    return {
      content: [{ type: "text" as const, text: `[${rec.id}] ${rec.label} (${rec.bytes}B)\n${utf8SafeTruncate(rec.content, cap)}` }],
      details: {},
    };
  }
  if (params.query) {
    const hits = store.search(params.query, 10);
    if (hits.length === 0) {
      return { content: [{ type: "text" as const, text: `No LCM hits for '${params.query}'.` }], details: {} };
    }
    return {
      content: [{ type: "text" as const, text: hits.map((h) => `• ${h.id} [${h.label}] (${h.bytes}B): ${h.snippet}`).join("\n") }],
      details: {},
    };
  }
  return { content: [{ type: "text" as const, text: "Provide either 'id' or 'query'." }], isError: true, details: {} };
}

export async function executeLcmExpand(
  store: ImmutableLcmStore,
  params: { id?: string; limit?: number; maxBytes?: number; offsetBytes?: number },
): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError?: boolean }> {
  if (!params.id) {
    const entries = store.index(params.limit ?? 25);
    if (entries.length === 0) {
      return { content: [{ type: "text" as const, text: "LCM store is empty." }], details: { count: 0 } };
    }
    return {
      content: [
        {
          type: "text" as const,
          text: entries.map((e) => `• ${e.id} [${e.label}] (${e.bytes}B @ ${e.ts})`).join("\n"),
        },
      ],
      details: { count: entries.length },
    };
  }
  const page = store.expand(params.id, params.offsetBytes ?? 0, params.maxBytes ?? 8192);
  if (!page) {
    return { content: [{ type: "text" as const, text: `LCM record not found: ${params.id}` }], isError: true, details: {} };
  }
  const more = page.hasMore ? `\n[more bytes available: offsetBytes=${page.nextOffsetBytes}]` : "";
  return {
    content: [
      {
        type: "text" as const,
        text: `[${page.id}] ${page.label} (${page.offsetBytes}-${page.nextOffsetBytes}/${page.totalBytes}B)\n${page.text}${more}`,
      },
    ],
    details: { id: page.id, hasMore: page.hasMore, nextOffsetBytes: page.nextOffsetBytes },
  };
}

export async function executeReplQuery(args: any) {
  const qType = (args.queryType || "").toLowerCase();
  const id = args.bufferId;
  if (!id) {
    return { content: [{ type: "text" as const, text: "Error: Missing required parameter 'bufferId'" }], details: {} };
  }
  if (qType === "slice" || (args.startLine !== undefined && !args.pattern)) {
    const res = globalReplStore.slice({ bufferId: id, startLine: args.startLine, endLine: args.endLine });
    if (res.error) return { content: [{ type: "text" as const, text: `Error: ${res.error}` }], details: {} };
    return {
      content: [{ type: "text" as const, text: `Buffer: ${res.bufferId} (${res.matchedLines}/${res.totalLines} lines):\n${res.content}` }],
      details: {},
    };
  }
  if (qType === "filter" || args.pattern) {
    const res = globalReplStore.filter({
      bufferId: id,
      pattern: args.pattern || "",
      isRegex: Boolean(args.isRegex),
      contextLines: args.contextLines,
    });
    if (res.error) return { content: [{ type: "text" as const, text: `Error: ${res.error}` }], details: {} };
    return {
      content: [
        {
          type: "text" as const,
          text: `Buffer: ${res.bufferId} (Found ${res.matchedLines} matching lines):\n${res.content || "[No matching lines found]"}`,
        },
      ],
      details: {},
    };
  }
  if (qType === "head") {
    const res = globalReplStore.head(id, args.count || 20);
    if (res.error) return { content: [{ type: "text" as const, text: `Error: ${res.error}` }], details: {} };
    return {
      content: [{ type: "text" as const, text: `Buffer: ${res.bufferId} (Head ${res.matchedLines} lines):\n${res.content}` }],
      details: {},
    };
  }
  if (qType === "tail") {
    const res = globalReplStore.tail(id, args.count || 20);
    if (res.error) return { content: [{ type: "text" as const, text: `Error: ${res.error}` }], details: {} };
    return {
      content: [{ type: "text" as const, text: `Buffer: ${res.bufferId} (Tail ${res.matchedLines} lines):\n${res.content}` }],
      details: {},
    };
  }
  const sum = globalReplStore.summarize(id);
  if (!sum) return { content: [{ type: "text" as const, text: `Error: Buffer '${id}' not found` }], details: {} };
  if (qType === "summary") {
    return {
      content: [
        {
          type: "text" as const,
          text: [
            `Buffer Summary: ${sum.handle}`,
            `Source Tool: ${sum.sourceTool}`,
            `Size: ${sum.byteLength.toLocaleString()} bytes (${(sum.byteLength / 1024).toFixed(1)} KB)`,
            `Lines: ${sum.lineCount}`,
            `Created: ${new Date(sum.createdAt).toISOString()}`,
            `Preview:`,
            sum.preview,
          ].join("\n"),
        },
      ],
      details: {},
    };
  }
  return {
    content: [
      {
        type: "text" as const,
        text: `Buffer ${sum.handle}: ${sum.lineCount} lines, ${(sum.byteLength / 1024).toFixed(1)} KB. Specify queryType: 'slice' or 'filter' to extract data.`,
      },
    ],
    details: {},
  };
}

const RLM_QUERY_MAX_OUTPUT_BYTES = 16384;

export async function executeRlmQuery(
  args: any,
  env: { RLM_BACKEND: string },
  deps?: { runQuery?: typeof runBoundedRlmChunkQuery; maxOutputBytes?: number },
) {
  const fail = (msg: string) => ({ content: [{ type: "text" as const, text: `Error: ${msg}` }], details: {} });
  if (args.mode !== "rlm_map_reduce") {
    return fail(`unsupported mode '${String(args.mode)}' (only 'rlm_map_reduce')`);
  }
  if ((args.bufferId === undefined) === (args.contextFile === undefined)) {
    return fail("specify exactly one of 'bufferId' or 'contextFile'");
  }
  const maxBytes =
    typeof deps?.maxOutputBytes === "number" && Number.isFinite(deps.maxOutputBytes) && deps.maxOutputBytes >= 256
      ? Math.trunc(deps.maxOutputBytes)
      : RLM_QUERY_MAX_OUTPUT_BYTES;
  const runQuery = deps?.runQuery ?? runBoundedRlmChunkQuery;
  let tmpDir: string | undefined;
  try {
    let contextFile = args.contextFile;
    if (args.bufferId !== undefined) {
      const entry = globalReplStore.get(String(args.bufferId));
      if (!entry) return fail(`Buffer '${args.bufferId}' not found or expired`);
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repl-rlm-"));
      contextFile = path.join(tmpDir, "context.txt");
      fs.writeFileSync(contextFile, entry.content, { mode: 0o600 });
    }
    const out = runQuery({
      mode: args.mode,
      query: args.query,
      contextFile,
      model: args.model,
      maxDepth: args.maxDepth,
      maxIterations: args.maxIterations,
      chunkBytes: args.chunkBytes,
      dryRun: args.dryRun,
      env,
    });
    const rawText = typeof out.result === "string" ? out.result : (JSON.stringify(out.result, null, 2) ?? "");
    const suffix = "\n... [rlm_map_reduce output truncated]";
    const text =
      Buffer.byteLength(rawText, "utf-8") <= maxBytes
        ? rawText
        : utf8SafeTruncate(rawText, Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf-8"))) + suffix;
    return { content: [{ type: "text" as const, text }], details: {} };
  } catch (err: any) {
    return fail(err?.message ?? String(err));
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
