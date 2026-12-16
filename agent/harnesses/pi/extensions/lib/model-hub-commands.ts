/**
 * Lazy-loaded cold command handlers, status-line git probe, quota/routing/failover
 * evaluators, thinking-budget controllers, and failover execution helpers for `model-hub.ts`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  getModelLifecycleMeta,
  getPiDefaultModel,
  loadModelCatalog,
  resolveCatalogPath,
  safeJsonParse,
  type ModelCatalogData,
  type ModelLifecycleMeta,
} from "./model-catalog";
import {
  CircuitBreakerRegistry,
  THINKING_LEVEL_ORDER,
  clampThinkingLevelDown,
  computeJitteredBackoffMs,
  extractFailureMeta,
  getOllamaHealthSnapshot,
  isOllamaModelReady,
  sharedCircuitBreaker,
  warmupOllamaModelAsync,
  type ThinkingCapableModel,
  type ThinkingLevel,
} from "./model-roles-core";
import {
  contextTokensFromUsage,
  evaluateOnlineCompaction,
  loadSolPiConfig,
  pricingCliffFor,
  type SolPiConfig,
  type TurnUsage,
} from "./sol-pi-pricing-core";

// ---------------------------------------------------------------------------
// 1. Model Routing, Failover & Quota Guard
// ---------------------------------------------------------------------------

export type FailoverTrigger = "rate_limit" | "token_exhaustion";

export interface RoutingFallback {
  provider?: string;
  model?: string;
  effort?: string;
  trigger?: string;
  max_context_tokens?: number;
  compaction_threshold?: number;
}

export interface RoutingTier {
  provider?: string;
  model?: string;
  effort?: string;
  max_context_tokens?: number;
  compaction_threshold?: number;
  fallbacks?: RoutingFallback[];
}

export interface QuotaGuardPolicy {
  enabled: boolean;
  fiveHourMaxPct: number;
  weeklyMaxPct: number;
  highVolumeSubagentDefault: string;
}

export interface ModelRoutingConfig {
  default_tier?: string;
  tiers?: Record<string, RoutingTier>;
  routingPolicy?: { openCodeGoQuotaGuard?: QuotaGuardPolicy };
}

export interface QuotaUsage {
  fiveHourPct: number | null;
  weeklyPct: number | null;
}

export interface QuotaGuardResult {
  enabled: boolean;
  over: boolean | null;
  reasons: string[];
  recommend: string | null;
}

export interface ResolveFailoverOptions {
  /**
   * When true, cascade past exact-trigger entries to remaining cross-provider/tier
   * fallbacks if no healthy exact-trigger candidate remains. Defaults to false so
   * pure 3-arg calls preserve strict trigger matching.
   */
  cascade?: boolean;
  currentTokens?: number;
  isHealthy?: (modelRef: string) => boolean;
  /** When true, demote `opencode-go/*` candidates below non-strained providers. */
  quotaOver?: boolean;
  /** Cache write/read ratio (e.g. 12.5 or 20.0) for KV-cache rebuild cost estimation. */
  cacheWriteReadRatio?: number;
  keepRecentTokens?: number;
}

export interface FailoverDeps {
  loadConfig?: () => SolPiConfig;
  loadRouting?: () => ModelRoutingConfig | undefined;
  loadQuota?: () => QuotaUsage;
  refreshModels?: () => void;
  breaker?: CircuitBreakerRegistry;
  sleepFn?: (ms: number) => Promise<void>;
}

const MAX_QUOTA_BYTES = 256 * 1024;
const MAX_QUOTA_BYTES_BIGINT = BigInt(MAX_QUOTA_BYTES);
const MAX_ROUTING_BYTES = 1024 * 1024;
const MAX_ROUTING_BYTES_BIGINT = BigInt(MAX_ROUTING_BYTES);
const COARSE_TICK_GUARD_NS = 50_000_000n;

function safeStatBigInt(filePath: string): fs.BigIntStats | undefined {
  try {
    return fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function pctFrom(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

function isTimestampExpired(raw: unknown, nowMs: number): boolean {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return ms <= nowMs;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    return Number.isFinite(parsed) && parsed <= nowMs;
  }
  return false;
}

interface CachedQuotaFile {
  path: string;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  raw?: string;
  data: Record<string, unknown>;
}

let cachedQuotaFile: CachedQuotaFile | undefined;

function readQuotaJson(filePath: string, isDefaultHome: boolean): Record<string, unknown> | undefined {
  const st = safeStatBigInt(filePath);
  if (!st || !st.isFile() || st.size > MAX_QUOTA_BYTES_BIGINT) {
    if (cachedQuotaFile?.path === filePath) cachedQuotaFile = undefined;
    return undefined;
  }
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const canTrustStatOnly =
    isDefaultHome &&
    nowNs >= st.mtimeNs &&
    nowNs - st.mtimeNs > COARSE_TICK_GUARD_NS;
  if (
    cachedQuotaFile &&
    canTrustStatOnly &&
    cachedQuotaFile.path === filePath &&
    cachedQuotaFile.ino === st.ino &&
    cachedQuotaFile.mtimeNs === st.mtimeNs &&
    cachedQuotaFile.ctimeNs === st.ctimeNs &&
    cachedQuotaFile.size === st.size
  ) {
    return cachedQuotaFile.data;
  }
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    if (Buffer.byteLength(raw, "utf-8") > MAX_QUOTA_BYTES) return undefined;
    if (cachedQuotaFile && cachedQuotaFile.path === filePath && cachedQuotaFile.raw === raw) {
      cachedQuotaFile.ino = st.ino;
      cachedQuotaFile.mtimeNs = st.mtimeNs;
      cachedQuotaFile.ctimeNs = st.ctimeNs;
      cachedQuotaFile.size = st.size;
      return cachedQuotaFile.data;
    }
    const parsed = safeJsonParse<unknown>(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const data = parsed as Record<string, unknown>;
    cachedQuotaFile = {
      path: filePath,
      ino: st.ino,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      size: st.size,
      raw: canTrustStatOnly ? undefined : raw,
      data,
    };
    return data;
  } catch {
    return undefined;
  }
}

export function loadQuotaUsage(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): QuotaUsage {
  let fiveHourPct = pctFrom(env.OPENCODE_GO_USAGE_5H_PCT);
  let weeklyPct = pctFrom(env.OPENCODE_GO_USAGE_WEEK_PCT);
  if (fiveHourPct === null && weeklyPct === null) {
    const quotaPath = path.join(home, ".pi", "agent", "quota", "opencode-go.json");
    const data = readQuotaJson(quotaPath, home === os.homedir());
    if (data) {
      const nowMs = Date.now();
      fiveHourPct = isTimestampExpired(data.fiveHourResetAt, nowMs) ? null : pctFrom(data.fiveHourPct);
      weeklyPct = isTimestampExpired(data.weeklyResetAt, nowMs) ? null : pctFrom(data.weeklyPct);
    }
  }
  return { fiveHourPct, weeklyPct };
}

export function evaluateQuotaGuard(policy: QuotaGuardPolicy | undefined, usage: QuotaUsage): QuotaGuardResult {
  if (!policy || policy.enabled !== true) return { enabled: false, over: false, reasons: [], recommend: null };
  const reasons: string[] = [];
  if (usage.fiveHourPct !== null && usage.fiveHourPct >= policy.fiveHourMaxPct) {
    reasons.push(`5h usage ${usage.fiveHourPct}% >= ${policy.fiveHourMaxPct}%`);
  }
  if (usage.weeklyPct !== null && usage.weeklyPct >= policy.weeklyMaxPct) {
    reasons.push(`weekly usage ${usage.weeklyPct}% >= ${policy.weeklyMaxPct}%`);
  }
  const over = reasons.length > 0 ? true : usage.fiveHourPct === null && usage.weeklyPct === null ? null : false;
  return { enabled: true, over, reasons, recommend: over ? policy.highVolumeSubagentDefault : null };
}

export function buildQuotaAdvice(r: QuotaGuardResult): string | undefined {
  if (!r.enabled || r.over !== true) return undefined;
  return (
    `[model-failover] OpenCode Go quota guard: ${r.reasons.join(", ")}. ` +
    `高頻度の subagent fan-out は ${r.recommend} に寄せ、opencode-go の並列バッチを新たに起動しないでください。自動切替はしません。`
  );
}

export function splitModelRef(ref: string): { provider: string; modelId: string } | undefined {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash >= ref.length - 1) return undefined;
  return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

export function canonicalizeModelRef(ref: string): string {
  const parts = splitModelRef(ref);
  if (!parts) return ref;
  if (parts.provider === "openai-codex") return `openai/${parts.modelId}`;
  if (parts.provider === "antigravity") return `antigravity-cli/${parts.modelId}`;
  return ref;
}

export function sameModelRef(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b && canonicalizeModelRef(a) === canonicalizeModelRef(b));
}

export function findRegistryModel(
  registry: { find?: (provider: string, modelId: string) => any } | undefined,
  provider: string,
  modelId: string,
): any {
  const direct = registry?.find?.(provider, modelId);
  if (direct) return direct;
  if (provider === "openai") return registry?.find?.("openai-codex", modelId);
  if (provider === "antigravity-cli") return registry?.find?.("antigravity", modelId);
  return undefined;
}

function effectiveContextLimit(
  entry: RoutingFallback,
  canonicalRef: string,
  getCatalogModels: () => ModelCatalogData["models"] | undefined,
): number {
  if (typeof entry.compaction_threshold === "number" && entry.compaction_threshold > 0) {
    return entry.compaction_threshold;
  }
  if (typeof entry.max_context_tokens === "number" && entry.max_context_tokens > 0) {
    return entry.max_context_tokens;
  }
  const models = getCatalogModels();
  const cat = models && Object.hasOwn(models, canonicalRef) ? models[canonicalRef] : undefined;
  if (cat && typeof cat.compaction_threshold === "number" && cat.compaction_threshold > 0) {
    return cat.compaction_threshold;
  }
  const win = (cat as { context_window?: number } | undefined)?.context_window;
  return typeof win === "number" && win > 0 ? win : 0;
}

export function resolveFailoverCandidates(
  routing: ModelRoutingConfig | undefined,
  currentModelId: string,
  trigger: FailoverTrigger,
  options?: ResolveFailoverOptions,
): string[] {
  const tiers = routing?.tiers;
  if (!tiers || !currentModelId) return [];
  const canonicalCurrent = canonicalizeModelRef(currentModelId);
  const curProvider = splitModelRef(canonicalCurrent)?.provider;

  const tierNames = Object.keys(tiers);
  const homeTiers: RoutingTier[] = [];
  const otherTiers: RoutingTier[] = [];
  for (const tierName of tierNames) {
    const tier = tiers[tierName];
    if (!tier) continue;
    if (typeof tier.model === "string" && tier.model && canonicalizeModelRef(tier.model) === canonicalCurrent) {
      homeTiers.push(tier);
    } else {
      otherTiers.push(tier);
    }
  }

  let lazyCatalogLoaded = false;
  let lazyCatalogModels: ModelCatalogData["models"] | undefined;
  const getCatalogModels = (): ModelCatalogData["models"] | undefined => {
    if (!lazyCatalogLoaded) {
      lazyCatalogLoaded = true;
      lazyCatalogModels = loadModelCatalog()?.models;
    }
    return lazyCatalogModels;
  };

  for (const tier of [...homeTiers, ...otherTiers]) {
    const chain: RoutingFallback[] = [
      {
        model: tier.model,
        max_context_tokens: tier.max_context_tokens,
        compaction_threshold: tier.compaction_threshold,
      },
      ...((tier.fallbacks ?? []) as RoutingFallback[]),
    ];
    const idx = chain.findIndex(
      (e) => typeof e.model === "string" && e.model.length > 0 && canonicalizeModelRef(e.model) === canonicalCurrent,
    );
    if (idx === -1) continue;

    const seen = new Set<string>();
    const exact: Array<{ model: string; canon: string; entry: RoutingFallback }> = [];
    const cascaded: Array<{ model: string; canon: string; entry: RoutingFallback }> = [];
    for (let i = idx + 1; i < chain.length; i++) {
      const entry = chain[i];
      if (typeof entry.model !== "string" || !entry.model) {
        continue;
      }
      const canon = canonicalizeModelRef(entry.model);
      if (canon === canonicalCurrent || seen.has(canon)) {
        continue;
      }
      if (options?.isHealthy && !options.isHealthy(entry.model)) {
        continue;
      }
      seen.add(canon);
      if (entry.trigger === trigger) {
        exact.push({ model: entry.model, canon, entry });
      } else if (options?.cascade) {
        cascaded.push({ model: entry.model, canon, entry });
      }
    }

    const rawCombined = [...exact, ...cascaded];
    if (rawCombined.length === 0) continue;

    if (options?.cascade) {
      const quotaOver = Boolean(options?.quotaOver);
      const validTokens =
        typeof options.currentTokens === "number" && Number.isFinite(options.currentTokens) && options.currentTokens >= 0
          ? options.currentTokens
          : undefined;
      const ranked = rawCombined.map((item) => ({
        model: item.model,
        exact: item.entry.trigger === trigger ? 1 : 0,
        quotaPen: quotaOver && item.canon.startsWith("opencode-go/") ? 1 : 0,
        limit: effectiveContextLimit(item.entry, item.canon, getCatalogModels),
        sameProv: curProvider && splitModelRef(item.canon)?.provider === curProvider ? 1 : 0,
      }));

      if (trigger === "token_exhaustion" && validTokens !== undefined) {
        ranked.sort((a, b) => {
          if (a.exact !== b.exact) return b.exact - a.exact;
          if (a.quotaPen !== b.quotaPen) return a.quotaPen - b.quotaPen;
          const aFits = a.limit > validTokens ? 1 : 0;
          const bFits = b.limit > validTokens ? 1 : 0;
          if (aFits !== bFits) return bFits - aFits;
          return b.limit - a.limit;
        });
      } else if (trigger === "rate_limit" && curProvider) {
        const curTokens = validTokens ?? 0;
        const keepRecent =
          typeof options.keepRecentTokens === "number" &&
          Number.isFinite(options.keepRecentTokens) &&
          options.keepRecentTokens >= 0
            ? options.keepRecentTokens
            : 20_000;
        const cacheSensitive = curTokens > keepRecent;
        ranked.sort((a, b) => {
          if (a.exact !== b.exact) return b.exact - a.exact;
          if (a.quotaPen !== b.quotaPen) return a.quotaPen - b.quotaPen;
          if (cacheSensitive) {
            // When context is large and same-provider model is healthy + fits context,
            // prefer warm intra-provider downgrade to avoid 12.5x-20x cold cache rewrite.
            const aFits = a.limit === 0 || a.limit > curTokens ? 1 : 0;
            const bFits = b.limit === 0 || b.limit > curTokens ? 1 : 0;
            if (aFits !== bFits) return bFits - aFits;
            if (a.sameProv !== b.sameProv) return b.sameProv - a.sameProv;
          } else if (a.sameProv !== b.sameProv) {
            return a.sameProv - b.sameProv;
          }
          return 0;
        });
      } else if (quotaOver) {
        ranked.sort((a, b) => {
          if (a.exact !== b.exact) return b.exact - a.exact;
          return a.quotaPen - b.quotaPen;
        });
      }
      return ranked.map((r) => r.model);
    }

    return rawCombined.map((c) => c.model);
  }
  return [];
}

let cachedRouting:
  | { path: string; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint; data: ModelRoutingConfig }
  | undefined;
let defaultRoutingPaths: string[] | undefined;

export function loadRoutingConfig(): ModelRoutingConfig | undefined {
  if (!defaultRoutingPaths) {
    const home = os.homedir();
    defaultRoutingPaths = [
      path.join(home, ".pi", "agent", "model-routing.json"),
      path.join(home, "go", "src", "github.com", "kpango", "dotfiles", "agent", "harnesses", "pi", "model-routing.json"),
    ];
  }
  for (const p of defaultRoutingPaths) {
    const st = safeStatBigInt(p);
    if (!st || !st.isFile() || st.size > MAX_ROUTING_BYTES_BIGINT) continue;
    if (
      cachedRouting &&
      cachedRouting.path === p &&
      cachedRouting.ino === st.ino &&
      cachedRouting.mtimeNs === st.mtimeNs &&
      cachedRouting.ctimeNs === st.ctimeNs &&
      cachedRouting.size === st.size
    ) {
      return cachedRouting.data;
    }
    try {
      const raw = fs.readFileSync(p, "utf-8");
      if (Buffer.byteLength(raw, "utf-8") > MAX_ROUTING_BYTES) continue;
      const data = safeJsonParse<ModelRoutingConfig>(raw);
      if (!data || typeof data !== "object" || Array.isArray(data)) continue;
      cachedRouting = {
        path: p,
        ino: st.ino,
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        size: st.size,
        data,
      };
      return data;
    } catch {
      // Try next path.
    }
  }
  return undefined;
}

export function buildFailoverAdvice(
  tokens: number,
  currentId: string,
  routing: ModelRoutingConfig | undefined,
  config: SolPiConfig,
): { level: "warn" | "exceeded"; message: string } | undefined {
  if (!Number.isFinite(tokens) || tokens <= 0) return undefined;
  const adv = evaluateOnlineCompaction(tokens, currentId, config.cacheWriteReadRatio, config);
  if (adv.level === "ok") return undefined;
  const candidates = resolveFailoverCandidates(routing, currentId, "token_exhaustion", {
    cascade: true,
    currentTokens: tokens,
  });
  if (candidates.length === 0) return undefined;
  const rows = candidates.map((c) => {
    const cliff = pricingCliffFor(c, config);
    return cliff > tokens
      ? `${c} (cliff ${cliff}: 余裕あり)`
      : `${c} (cliff ${cliff} <= 現在 ${tokens}: 切替先でも即超過。先に /compact)`;
  });
  const coldWriteReadEq = Math.round(tokens * config.cacheWriteReadRatio);
  const keepRecent = config.onlineContextCompactConfig?.keepRecentTokens ?? 20_000;
  const compactHint =
    tokens > keepRecent && coldWriteReadEq > keepRecent * config.cacheWriteReadRatio
      ? `warm /compact (keep ~${keepRecent} tok) の方が cold cache write (${coldWriteReadEq} read-eq) より低コストです。`
      : `cold cache write (${coldWriteReadEq} read-eq) を考慮してください。`;
  const head = adv.level === "exceeded" ? "Pricing Cliff 到達" : "Pricing Cliff 接近";
  return {
    level: adv.level,
    message:
      `[model-failover] ${head}: 手動で切り替える場合の候補 → ${rows.join(", ")}。` +
      `切替直後は cache が cold で全文脈が cache write (read の ${config.cacheWriteReadRatio}x) になります (${compactHint})。自動切替はしません。`,
  };
}

// ---------------------------------------------------------------------------
// 2. Thinking Budget & Reasoning Sandwich
// ---------------------------------------------------------------------------

export type SandwichPhase = "plan" | "implement" | "verify";

export function isInvalidEffortErrorMessage(message: unknown): boolean {
  if (typeof message !== "string" || !message) return false;
  return /invalid effort level|unsupported.*thinking|thinking.*not supported/i.test(message);
}

const EDIT_TOOL_NAMES = new Set(["edit", "write", "ast_edit"]);
const EXPLORE_TOOL_NAMES = new Set(["read", "grep", "find", "ls", "glob"]);
const VERIFY_TOOL_NAMES = new Set([
  "lsp",
  "run_adversarial_review",
  "run_consensus_verification",
  "ponytail_audit",
]);

const IMPLEMENT_VERB_RE =
  /\b(?:implement(?:s|ed|ing)?|fix(?:es|ed|ing)?|refactor(?:s|ed|ing)?|writ(?:e|es|ing)|edit(?:s|ed|ing)?|patch(?:es|ed|ing)?|add(?:s|ed|ing)?)\b|(?:実装|修正|リファクタ|書き換|書き直|編集|パッチ|追加)/;
const VERIFY_VERB_RE =
  /\b(?:verif(?:y|ies|ied|ying)|review(?:s|ed|ing)?|test(?:s|ed|ing)?|audit(?:s|ed|ing)?|check(?:s|ed|ing)?|lint(?:s|ed|ing)?|diff|commit(?:s|ted|ting)?|gate)\b|(?:検証|確認|テスト|レビュー|監査|チェック|リント|差分|コミット|ゲート)/;
const PLAN_VERB_RE =
  /\b(?:plan(?:s|ned|ning)?|design(?:s|ed|ing)?|architect(?:s|ed|ing)?|explore(?:s|d|ing)?|investigate(?:s|d|ing)?)\b|(?:設計|計画|調査|探索|分析)/;

export function inferSandwichPhase(recentTools: string[], promptText?: string): SandwichPhase {
  const prompt = (promptText || "").toLowerCase();
  const hasImplVerb = IMPLEMENT_VERB_RE.test(prompt);
  const hasVerifyVerb = VERIFY_VERB_RE.test(prompt);
  const tail = recentTools.slice(-4);
  if (tail.length === 0) {
    if (hasImplVerb) return "implement";
    if (hasVerifyVerb) return "verify";
    return "plan";
  }
  const last = tail[tail.length - 1];
  if (VERIFY_TOOL_NAMES.has(last)) return "verify";
  if (EDIT_TOOL_NAMES.has(last)) {
    if (hasVerifyVerb && !hasImplVerb) return "verify";
    if (PLAN_VERB_RE.test(prompt) && !hasImplVerb) return "plan";
    return "implement";
  }
  if (hasVerifyVerb && !hasImplVerb) return "verify";
  if (tail.some((t) => VERIFY_TOOL_NAMES.has(t))) {
    return hasImplVerb ? "implement" : "verify";
  }
  if (tail.some((t) => EDIT_TOOL_NAMES.has(t))) {
    if (PLAN_VERB_RE.test(prompt) && !hasImplVerb) return "plan";
    if (last === "bash" && !hasImplVerb) {
      return "verify";
    }
    if (EXPLORE_TOOL_NAMES.has(last)) return "implement";
    return "implement";
  }
  if (hasImplVerb) return "implement";
  return "plan";
}

export function computeReasoningSandwichLevel(phase: SandwichPhase, modelId: string): ThinkingLevel {
  const m = modelId.toLowerCase();
  if (/haiku|flash|hydrogen|gpt-oss|lfm2|deepseek|qwen2\.5/.test(m) || /\b(?:mini|nano|smol|tiny)\b/.test(m)) {
    if (phase === "verify") return "high";
    if (phase === "plan") return "medium";
    return "low";
  }
  if (phase === "implement") return "high";
  return "xhigh";
}

function isOpenAiFamilyModel(modelId: string): boolean {
  const norm = (modelId || "").toLowerCase();
  if (!norm) return false;
  const parts = splitModelRef(norm);
  if (parts) {
    if (parts.provider === "openai" || parts.provider === "openai-codex") return true;
    if (parts.provider === "ollama" || parts.modelId.includes("gpt-oss")) return false;
    return /(?:^|[/-])(?:gpt|codex|o[134])(?:\b|[.-]|$)/.test(parts.modelId);
  }
  if (norm.includes("gpt-oss")) return false;
  return /(?:^|[/-])(?:gpt|codex|o[134]|openai)(?:\b|[.-]|$)/.test(norm);
}

export function resolveModelFamilyGuidance(modelId: string): { family: string; hint: string } {
  const m = (modelId || "").toLowerCase();
  if (m.includes("claude") || m.includes("fable")) {
    return {
      family: "claude",
      hint: "Prefer concise structure, preserve existing comments/types, and use tool_search/codemode for deferred tools.",
    };
  }
  if (isOpenAiFamilyModel(modelId)) {
    return {
      family: "openai",
      hint: "Keep edits minimal and verified after each change; use Reasoning Sandwich xhigh on plan/verify and high on implement.",
    };
  }
  if (m.includes("gemini")) {
    return {
      family: "gemini",
      hint: "Anchor edits strictly via hashline tags and summarize multi-file diffs before modifying.",
    };
  }
  if (/(deepseek|kimi|qwen)/.test(m)) {
    return {
      family: "deepseek-kimi-qwen",
      hint: "Favor Action Fusion validators, single-file surgical diffs, and avoid unrequested multi-file refactors.",
    };
  }
  return {
    family: "generic",
    hint: "Follow Read -> Hashline Edit -> Deterministic Verify loop with minimal surgical diffs.",
  };
}

export interface ProviderEffortDescriptor {
  provider: "anthropic" | "google" | "openai" | "generic";
  parameter: "output_config.effort" | "thinking_level" | "reasoning_effort" | "effort";
  value: string;
  adaptive?: boolean;
}

export interface ThinkingOptimizationResult {
  recommendedLevel: ThinkingLevel;
  maxThinkingTokens?: number;
  rationale: string;
  providerEffort?: ProviderEffortDescriptor;
}

export function buildProviderEffortDescriptor(modelId: string, level: ThinkingLevel): ProviderEffortDescriptor {
  const norm = (modelId || "").toLowerCase();
  if (norm.includes("claude") || norm.includes("fable")) {
    return { provider: "anthropic", parameter: "output_config.effort", value: level, adaptive: true };
  }
  if (norm.includes("gemini")) {
    return { provider: "google", parameter: "thinking_level", value: level };
  }
  if (isOpenAiFamilyModel(modelId)) {
    return { provider: "openai", parameter: "reasoning_effort", value: level === "off" ? "none" : level };
  }
  return { provider: "generic", parameter: "effort", value: level };
}

export function computeOptimalThinkingLevel(
  taskProfile: "explore" | "research" | "implement" | "review" | "general",
  modelId: string,
): ThinkingOptimizationResult {
  const normModel = modelId.toLowerCase();
  if (normModel.includes("gemini")) {
    if (taskProfile === "explore" || taskProfile === "research") {
      return {
        recommendedLevel: "low",
        maxThinkingTokens: 2048,
        rationale: "Gemini research profile: fast low-effort reasoning maximizes speed and cache reuse.",
        providerEffort: buildProviderEffortDescriptor(modelId, "low"),
      };
    }
    if (taskProfile === "review" || taskProfile === "implement") {
      return {
        recommendedLevel: "high",
        maxThinkingTokens: 16384,
        rationale: "Gemini review profile: high effort ensures rigorous verification.",
        providerEffort: buildProviderEffortDescriptor(modelId, "high"),
      };
    }
  }
  if (normModel.includes("claude") || normModel.includes("fable")) {
    if (taskProfile === "explore" || taskProfile === "research") {
      return {
        recommendedLevel: "low",
        maxThinkingTokens: 4096,
        rationale: "Claude explore profile: bounded thinking prevents token bloat on survey queries.",
        providerEffort: buildProviderEffortDescriptor(modelId, "low"),
      };
    }
    if (taskProfile === "review") {
      const supportsMax = /(?:opus|fable)/.test(normModel);
      if (supportsMax) {
        return {
          recommendedLevel: "max",
          maxThinkingTokens: 32768,
          rationale: "Claude review profile: maximum thinking depth for Phase 5 verifier independence.",
          providerEffort: buildProviderEffortDescriptor(modelId, "max"),
        };
      }
      return {
        recommendedLevel: "high",
        maxThinkingTokens: 16384,
        rationale: "Claude review profile: high thinking depth for models without max effort support.",
        providerEffort: buildProviderEffortDescriptor(modelId, "high"),
      };
    }
    if (taskProfile === "implement") {
      return {
        recommendedLevel: "high",
        maxThinkingTokens: 16384,
        rationale: "Claude implement profile: high thinking budget for surgical edits.",
        providerEffort: buildProviderEffortDescriptor(modelId, "high"),
      };
    }
  }
  return {
    recommendedLevel: "medium",
    maxThinkingTokens: 8192,
    rationale: "Standard balanced thinking budget.",
    providerEffort: buildProviderEffortDescriptor(modelId, "medium"),
  };
}

export function estimateTokenCostSavings(
  baseTokens: number,
  cacheHitRatio: number,
): { cachedTokens: number; savingsRatioPercent: number } {
  const hit = Math.max(0, Math.min(1, cacheHitRatio));
  return {
    cachedTokens: Math.round(baseTokens * hit),
    savingsRatioPercent: Math.round(hit * 0.9 * 100),
  };
}

// ---------------------------------------------------------------------------
// 3. Status Line Workspace & Active Tier Badge
// ---------------------------------------------------------------------------

function matchesRoutingRef(target: string, candidateRef: string | undefined): boolean {
  if (!candidateRef) return false;
  const normTarget = canonicalizeModelRef(target);
  const normCand = canonicalizeModelRef(candidateRef);
  if (normTarget.includes("/")) return normTarget === normCand;
  return normTarget === (normCand.split("/").pop() || normCand);
}

function resolveTierNameForModel(
  tiers: Record<string, { model?: string; fallbacks?: Array<{ model?: string }> }> | undefined,
  modelId: string,
): string | undefined {
  if (!tiers) return undefined;
  for (const [tierName, cfg] of Object.entries(tiers)) {
    if (matchesRoutingRef(modelId, cfg?.model)) return tierName;
  }
  for (const [tierName, cfg] of Object.entries(tiers)) {
    for (const fb of cfg?.fallbacks ?? []) {
      if (matchesRoutingRef(modelId, fb?.model)) return tierName;
    }
  }
  return undefined;
}

export function getActiveTierInfo(modelId?: string): string {
  const routing = loadRoutingConfig();
  const catalog = routing ? undefined : loadModelCatalog();
  const tiers = routing?.tiers ?? catalog?.harnesses?.pi?.tiers;
  const defaultTierName = routing?.default_tier || catalog?.harnesses?.pi?.default_tier || "High";

  if (modelId) {
    const matchedTier = resolveTierNameForModel(tiers, modelId) ?? "Active";
    const slashIdx = modelId.lastIndexOf("/");
    const shortName = slashIdx >= 0 && slashIdx < modelId.length - 1 ? modelId.slice(slashIdx + 1) : modelId;
    return `🎯 [${matchedTier}: ${shortName}]`;
  }
  const m = tiers?.[defaultTierName]?.model || getPiDefaultModel();
  const slashIdx = m.lastIndexOf("/");
  const shortName = slashIdx >= 0 && slashIdx < m.length - 1 ? m.slice(slashIdx + 1) : m;
  return `🎯 [${defaultTierName}: ${shortName}]`;
}

export interface GitStatusSummary {
  branch: string;
  staged: number;
  unstaged: number;
  untracked: number;
}

const GIT_STATUS_TTL_MS = 1_500;
const MAX_GIT_STATUS_CACHE = 16;
const gitStatusCache = new Map<string, { at: number; value: GitStatusSummary | null }>();
const gitStatusInFlight = new Map<string, Promise<GitStatusSummary | null>>();

function setGitStatusCache(key: string, value: GitStatusSummary | null, now: number): void {
  if (gitStatusCache.has(key)) {
    gitStatusCache.delete(key);
  } else if (gitStatusCache.size >= MAX_GIT_STATUS_CACHE) {
    const oldest = gitStatusCache.keys().next().value;
    if (oldest !== undefined) gitStatusCache.delete(oldest);
  }
  gitStatusCache.set(key, { at: now, value });
}

export async function getGitStatusAsync(cwd: string): Promise<GitStatusSummary | null> {
  const key = path.resolve(cwd);
  const now = Date.now();
  const cached = gitStatusCache.get(key);
  if (cached && now - cached.at < GIT_STATUS_TTL_MS) {
    gitStatusCache.delete(key);
    gitStatusCache.set(key, cached);
    return cached.value ? { ...cached.value } : null;
  }

  const pending = gitStatusInFlight.get(key);
  if (pending) {
    const res = await pending;
    return res ? { ...res } : null;
  }

  const probe = (async (): Promise<GitStatusSummary | null> => {
    try {
      const { execFile } = await import("node:child_process");
      const execFileAsync = promisify(execFile);
      const { stdout: out } = await execFileAsync("git", ["status", "--porcelain=v2", "--branch"], {
        cwd,
        encoding: "utf-8",
        timeout: 2000,
      });
      let branch = "";
      let staged = 0;
      let unstaged = 0;
      let untracked = 0;
      for (const line of out.split("\n")) {
        if (!line) continue;
        if (line.startsWith("# branch.head ")) {
          const raw = line.slice("# branch.head ".length).trim();
          branch = raw === "(detached)" ? "HEAD" : raw;
        } else if (line.startsWith("? ")) {
          untracked++;
        } else if (line.startsWith("1 ") || line.startsWith("2 ") || line.startsWith("u ")) {
          const xy = line.slice(2, 4);
          if (xy[0] && xy[0] !== ".") staged++;
          if (xy[1] && xy[1] !== ".") unstaged++;
        }
      }
      if (!branch) return null;
      return { branch, staged, unstaged, untracked };
    } catch {
      return null;
    }
  })();

  gitStatusInFlight.set(key, probe);
  try {
    const result = await probe;
    setGitStatusCache(key, result, Date.now());
    return result ? { ...result } : null;
  } finally {
    if (gitStatusInFlight.get(key) === probe) {
      gitStatusInFlight.delete(key);
    }
  }
}

export interface RateLimitDiagnostics {
  retryAfterMs?: number;
  remainingRequests?: number;
  remainingTokens?: number;
  fiveHourUtilizationPct?: number;
  weeklyUtilizationPct?: number;
  isSpendCap?: boolean;
}

function parseHeaderDurationMs(raw: string): number | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  const asNum = Number(s);
  if (Number.isFinite(asNum) && asNum >= 0) {
    return Math.min(300_000, Math.round(asNum * 1000));
  }
  let totalMs = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    const val = Number(m[1]);
    if (!Number.isFinite(val)) continue;
    matched = true;
    const unit = m[2].toLowerCase();
    if (unit === "ms") totalMs += val;
    else if (unit === "s") totalMs += val * 1000;
    else if (unit === "m") totalMs += val * 60_000;
    else if (unit === "h") totalMs += val * 3_600_000;
  }
  if (matched) return Math.min(300_000, Math.round(totalMs));
  const dateMs = Date.parse(s);
  if (Number.isFinite(dateMs)) {
    return Math.min(300_000, Math.max(0, dateMs - Date.now()));
  }
  return undefined;
}

function parseHeaderInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

function parseHeaderPct(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n <= 1 ? Math.round(n * 100) : Math.min(100, Math.round(n));
}

export function parseRateLimitDiagnostics(
  headers: Record<string, string | string[] | undefined> | Headers | undefined,
  statusCode?: number,
): RateLimitDiagnostics {
  if (!headers) return {};
  const map = new Map<string, string>();
  if (typeof (headers as Headers).forEach === "function") {
    (headers as Headers).forEach((v, k) => {
      map.set(k.toLowerCase(), String(v));
    });
  } else {
    for (const [k, v] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
      if (v === undefined) continue;
      map.set(k.toLowerCase(), Array.isArray(v) ? v.join(", ") : String(v));
    }
  }

  let retryAfterMs: number | undefined;
  const retryAfterMsRaw = map.get("retry-after-ms");
  if (retryAfterMsRaw !== undefined) {
    const n = Number(retryAfterMsRaw.trim());
    if (Number.isFinite(n) && n >= 0) retryAfterMs = Math.min(300_000, Math.round(n));
  }
  if (retryAfterMs === undefined) {
    const ra = map.get("retry-after") ?? map.get("x-ratelimit-reset-requests") ?? map.get("x-ratelimit-reset-tokens");
    if (ra) retryAfterMs = parseHeaderDurationMs(ra);
  }
  if (retryAfterMs === undefined) {
    const ietf = map.get("ratelimit");
    if (ietf) {
      const tMatch = /\bt=(\d+)/i.exec(ietf);
      if (tMatch) retryAfterMs = Math.min(300_000, Number(tMatch[1]) * 1000);
    }
  }

  let remainingRequests = parseHeaderInt(
    map.get("anthropic-ratelimit-requests-remaining") ?? map.get("x-ratelimit-remaining-requests"),
  );
  if (remainingRequests === undefined) {
    const ietf = map.get("ratelimit");
    if (ietf) {
      const rMatch = /\br=(\d+)/i.exec(ietf);
      if (rMatch) remainingRequests = Number(rMatch[1]);
    }
  }
  const remainingTokens = parseHeaderInt(
    map.get("anthropic-ratelimit-tokens-remaining") ?? map.get("x-ratelimit-remaining-tokens"),
  );
  const fiveHourUtilizationPct = parseHeaderPct(map.get("anthropic-ratelimit-unified-5h-utilization"));
  const weeklyUtilizationPct = parseHeaderPct(map.get("anthropic-ratelimit-unified-7d-utilization"));
  const hasAnthropicHeaders =
    map.has("anthropic-ratelimit-requests-limit") ||
    map.has("anthropic-ratelimit-unified-5h-utilization") ||
    map.has("anthropic-ratelimit-tokens-limit");
  const isSpendCap =
    statusCode === 429 &&
    hasAnthropicHeaders &&
    !map.has("retry-after") &&
    !map.has("retry-after-ms");

  return {
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(remainingRequests !== undefined ? { remainingRequests } : {}),
    ...(remainingTokens !== undefined ? { remainingTokens } : {}),
    ...(fiveHourUtilizationPct !== undefined ? { fiveHourUtilizationPct } : {}),
    ...(weeklyUtilizationPct !== undefined ? { weeklyUtilizationPct } : {}),
    ...(isSpendCap ? { isSpendCap: true } : {}),
  };
}

export function formatLifecycleAdvisory(
  catalog: ModelCatalogData | null | undefined,
  modelId: string,
): string | undefined {
  const meta: ModelLifecycleMeta | undefined = getModelLifecycleMeta(catalog, modelId);
  if (!meta || (meta.status !== "deprecated" && meta.status !== "retired")) {
    return undefined;
  }
  const parts: string[] = [`[model-lifecycle] ${modelId} is ${meta.status}`];
  if (meta.sunset_at) parts.push(`sunset=${meta.sunset_at}`);
  if (meta.replacement) parts.push(`replacement=${meta.replacement}`);
  return parts.join(" | ");
}

function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export interface CompactModelDiagnosticsOptions {
  modelId: string;
  tier?: string;
  contextTokens?: number;
  contextLimit?: number;
  quota?: QuotaUsage;
  lifecycle?: ModelLifecycleMeta;
  verifiedFresh?: boolean;
  maxChars?: number;
}

export function formatCompactModelDiagnostics(opts: CompactModelDiagnosticsOptions): string {
  const shortModel = opts.modelId.includes("/") ? opts.modelId.slice(opts.modelId.lastIndexOf("/") + 1) : opts.modelId;
  const parts: string[] = [opts.tier ? `${opts.tier}:${shortModel}` : shortModel];
  if (
    typeof opts.contextTokens === "number" &&
    Number.isFinite(opts.contextTokens) &&
    typeof opts.contextLimit === "number" &&
    Number.isFinite(opts.contextLimit) &&
    opts.contextLimit > 0
  ) {
    const pct = Math.min(999, Math.round((opts.contextTokens / opts.contextLimit) * 100));
    parts.push(`${formatCompactTokens(opts.contextTokens)}/${formatCompactTokens(opts.contextLimit)}(${pct}%)`);
  }
  if (opts.quota && (opts.quota.fiveHourPct !== null || opts.quota.weeklyPct !== null)) {
    const q5 = opts.quota.fiveHourPct !== null ? `${opts.quota.fiveHourPct}%` : "-";
    const q7 = opts.quota.weeklyPct !== null ? `${opts.quota.weeklyPct}%` : "-";
    parts.push(`q:${q5}/${q7}`);
  }
  if (opts.lifecycle?.status && opts.lifecycle.status !== "active") {
    parts.push(
      opts.lifecycle.replacement
        ? `${opts.lifecycle.status}->${opts.lifecycle.replacement}`
        : opts.lifecycle.status,
    );
  }
  if (typeof opts.verifiedFresh === "boolean") {
    parts.push(opts.verifiedFresh ? "v:ok" : "v:stale");
  }
  const maxChars = typeof opts.maxChars === "number" && opts.maxChars >= 16 ? opts.maxChars : 90;
  const joined = parts.join(" | ");
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1)}…`;
}

export function formatCwd(cwd: string): string {
  const home = os.homedir();
  const rel = cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;
  const parts = rel.split("/");
  return parts.length > 5 ? `…/${parts.slice(-4).join("/")}` : rel;
}

export async function updateStatusLineImpl(
  cwd: string,
  ctx: any,
  tierResolver: (modelId?: string) => string,
  overrideModel?: { provider?: string; id?: string },
): Promise<void> {
  const git = await getGitStatusAsync(cwd);
  let statusText = `📁 ${formatCwd(cwd)}`;
  if (git) {
    statusText += ` | 🌿 ${git.branch}`;
    const badges: string[] = [];
    if (git.staged > 0) badges.push(`+${git.staged}`);
    if (git.unstaged > 0) badges.push(`!${git.unstaged}`);
    if (git.untracked > 0) badges.push(`?${git.untracked}`);
    if (badges.length > 0) statusText += ` [${badges.join(" ")}]`;
  }
  ctx.ui.setStatus("workspace", statusText);
  const m = overrideModel ?? ctx.model;
  const activeModel = m?.provider && m?.id ? `${m.provider}/${m.id}` : m?.id || ctx.session?.model;
  ctx.ui.setStatus("tier", tierResolver(activeModel));
}

export async function updateStatusLine(cwd: string, ctx: any, overrideModel?: { provider?: string; id?: string }) {
  if (ctx?.hasUI === false || !ctx?.ui?.setStatus) return;
  await updateStatusLineImpl(cwd, ctx, getActiveTierInfo, overrideModel);
}

export async function refreshVerifiedModelsCatalog(): Promise<void> {
  const catalog = resolveCatalogPath();
  if (!catalog) return;
  const { refreshVerifiedModelsAsync } = await import("./verified-models");
  refreshVerifiedModelsAsync(path.resolve(path.dirname(catalog), "..", "scripts", "fetch-harness-models.py"));
}

// ---------------------------------------------------------------------------
// 4. Failover & Thinking Controllers
// ---------------------------------------------------------------------------

export interface FailoverExecutionHost {
  pi: ExtensionAPI;
  breaker: CircuitBreakerRegistry;
  sleepFn?: (ms: number) => Promise<void>;
  hasCustomSleepFn: boolean;
  loadRouting: () => any;
  resolveCandidates: (currentId: string, trigger: "rate_limit" | "token_exhaustion", isHealthy: (ref: string) => boolean) => string[];
  sameModelRef: (a: string | undefined, b: string | undefined) => boolean;
  splitModelRef: (ref: string) => { provider: string; modelId: string } | undefined;
  findRegistryModel: (registry: any, provider: string, modelId: string) => any;
  getSwitching: () => boolean;
  setSwitching: (v: boolean) => void;
  incTransientRetryAttempt: () => number;
  resetTransientRetryAttempt: () => void;
}

export async function executeAttemptFailover(
  host: FailoverExecutionHost,
  trigger: "rate_limit" | "token_exhaustion",
  ctx: any,
  reasonLabel: string,
  meta?: { status?: number; retryAfterMs?: number; error?: string },
): Promise<void> {
  if (host.getSwitching()) return;
  const current = ctx?.model;
  if (!current || !current.provider || !current.id) return;
  const currentId = `${current.provider}/${current.id}`;
  if (meta?.status !== undefined || meta?.retryAfterMs !== undefined || meta?.error) {
    host.breaker.recordFailure(currentId, {
      status: meta?.status,
      retryAfterMs: meta?.retryAfterMs,
      error: meta?.error,
    });
  }
  const ollamaSnap = getOllamaHealthSnapshot();
  const requireWarm = process.env.PI_OLLAMA_ALLOW_COLD !== "1";
  const isHealthy = (ref: string): boolean => {
    if (!host.breaker.isHealthy(ref)) return false;
    if (ref.startsWith("ollama/")) {
      if (!isOllamaModelReady(ref, ollamaSnap, { requireWarm })) {
        if (requireWarm && isOllamaModelReady(ref, ollamaSnap, { requireWarm: false })) {
          warmupOllamaModelAsync(ref);
        }
        return false;
      }
    }
    return true;
  };
  const candidates = host.resolveCandidates(currentId, trigger, isHealthy);
  const sleep = host.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  if (candidates.length === 0) {
    const attempt = host.incTransientRetryAttempt();
    const backoffMs = computeJitteredBackoffMs(attempt, {
      baseMs: 250,
      maxMs: 5_000,
      retryAfterMs: meta?.retryAfterMs,
    });
    if (host.hasCustomSleepFn && backoffMs > 0) {
      await sleep(backoffMs);
    }
    ctx?.ui?.notify?.(
      `[model-failover] ${reasonLabel}: no available fallback for ${currentId} (next retry jitter=${backoffMs}ms)`,
      "warning",
    );
    return;
  }
  host.setSwitching(true);
  try {
    for (const target of candidates) {
      if (host.sameModelRef(target, currentId)) continue;
      const parts = host.splitModelRef(target);
      if (!parts) continue;
      const model = host.findRegistryModel(ctx.modelRegistry, parts.provider, parts.modelId);
      if (!model) continue;
      if (ctx.modelRegistry?.hasConfiguredAuth && !ctx.modelRegistry.hasConfiguredAuth(model)) continue;
      const isHalfOpen = host.breaker.getState(target) === "HALF_OPEN";
      if (isHalfOpen && !host.breaker.tryAcquireProbe(target)) continue;
      let ok = false;
      try {
        ok = await host.pi.setModel(model);
        if (ok) {
          host.resetTransientRetryAttempt();
          const api = host.pi as unknown as {
            getThinkingLevel?: () => ThinkingLevel;
            setThinkingLevel?: (l: ThinkingLevel) => void;
          };
          if (typeof api.getThinkingLevel === "function" && typeof api.setThinkingLevel === "function") {
            const curLevel = api.getThinkingLevel();
            const clamped = clampThinkingLevelDown(curLevel, model as ThinkingCapableModel);
            if (clamped !== curLevel) {
              api.setThinkingLevel(clamped);
            }
          }
          ctx?.ui?.notify?.(`[model-failover] ${reasonLabel}: ${currentId} -> ${target}`, "info");
          return;
        }
      } catch {
        ok = false;
      } finally {
        if (isHalfOpen && !ok) {
          host.breaker.releaseProbe(target);
        }
      }
    }
    const attempt = host.incTransientRetryAttempt();
    const backoffMs = computeJitteredBackoffMs(attempt, {
      baseMs: 250,
      maxMs: 5_000,
      retryAfterMs: meta?.retryAfterMs,
    });
    if (host.hasCustomSleepFn && backoffMs > 0) {
      await sleep(backoffMs);
    }
    ctx?.ui?.notify?.(
      `[model-failover] ${reasonLabel}: fallback chain exhausted for ${currentId} (backoff=${backoffMs}ms)`,
      "warning",
    );
  } finally {
    host.setSwitching(false);
  }
}

const RETRYABLE_HTTP_STATUSES = new Set([402, 429, 500, 502, 503, 504, 529]);

export function classifyProviderFailure(event: any): {
  failed: boolean;
  trigger: FailoverTrigger;
  status?: number;
  reason: string;
  retryAfterMs?: number;
} {
  const meta = extractFailureMeta(event);
  const status = meta.status;
  const retryAfterMs = meta.retryAfterMs;
  const rawText = [
    typeof event?.errorMessage === "string" ? event.errorMessage : "",
    typeof event?.error?.message === "string" ? event.error.message : "",
    typeof event?.error?.type === "string" ? event.error.type : "",
    typeof event?.error?.code === "string" ? event.error.code : "",
    typeof event?.body === "string" ? event.body : "",
    typeof event?.message === "string" ? event.message : "",
    typeof event?.code === "string" ? event.code : "",
  ]
    .filter(Boolean)
    .join(" ");

  if (/context_length_exceeded|maximum context length|prompt is too long/i.test(rawText)) {
    return {
      failed: true,
      trigger: "token_exhaustion",
      status,
      reason: `token / context exhaustion (${rawText.slice(0, 80)})`,
      retryAfterMs,
    };
  }

  if (status !== undefined && RETRYABLE_HTTP_STATUSES.has(status)) {
    return {
      failed: true,
      trigger: "rate_limit",
      status,
      reason: `rate limit / transient upstream (HTTP ${status})`,
      retryAfterMs,
    };
  }

  if (/insufficient_quota|credit balance is too low|exceeded your current quota/i.test(rawText)) {
    return {
      failed: true,
      trigger: "rate_limit",
      status: status ?? 429,
      reason: `quota / billing limit (${rawText.slice(0, 80)})`,
      retryAfterMs,
    };
  }

  if (
    /overloaded_error|rate_limit_error|too many requests|service unavailable|internal_server_error|bad gateway|gateway timeout/i.test(
      rawText,
    )
  ) {
    return {
      failed: true,
      trigger: "rate_limit",
      status: status ?? 529,
      reason: `mid-stream overload (${rawText.slice(0, 80)})`,
      retryAfterMs,
    };
  }

  if (
    /\b(?:econnreset|etimedout|epipe|econnaborted)\b|fetch failed|stream disconnected|websocket closed|premature[_ ]close|socket hang up|\b(?:1006|1011|1012|1013)\b/i.test(
      rawText,
    )
  ) {
    return {
      failed: true,
      trigger: "rate_limit",
      status: status ?? 503,
      reason: `transport disconnect (${rawText.slice(0, 80)})`,
      retryAfterMs,
    };
  }

  return { failed: false, trigger: "rate_limit", status, reason: "" };
}

export function createFailoverController(pi: ExtensionAPI, deps: FailoverDeps = {}) {
  const config: SolPiConfig = (deps.loadConfig ?? loadSolPiConfig)();
  const loadRouting = deps.loadRouting ?? loadRoutingConfig;
  const loadQuota = deps.loadQuota ?? (() => loadQuotaUsage());
  const breaker = deps.breaker ?? sharedCircuitBreaker;
  const refreshModels =
    deps.refreshModels ??
    (() => {
      if (process.env.PI_SUBAGENT === "1") return;
      void refreshVerifiedModelsCatalog();
    });
  let lastAdviceKey = "";
  let lastQuotaKey = "";
  let lastContextTokens = 0;
  let lastQuotaOver = false;
  let transientRetryAttempt = 0;
  let switching = false;

  const onSessionStart = () => {
    refreshModels();
    lastAdviceKey = "";
    lastQuotaKey = "";
    lastContextTokens = 0;
    lastQuotaOver = false;
    transientRetryAttempt = 0;
  };

  const onTurnEnd = (event: unknown, ctx: any) => {
    const routing = loadRouting();
    const policy = routing?.routingPolicy?.openCodeGoQuotaGuard;
    if (policy?.enabled) {
      const qRes = evaluateQuotaGuard(policy, loadQuota());
      lastQuotaOver = qRes.over === true;
      const advice = buildQuotaAdvice(qRes);
      const key = advice ?? "";
      if (advice && key !== lastQuotaKey) ctx?.ui?.notify?.(advice, "warning");
      lastQuotaKey = key;
    } else {
      lastQuotaOver = false;
    }
    if (!config.pricingCliffAdvisoryConfig.enabled) return;
    const msg = (event as { message?: { model?: string; usage?: TurnUsage } } | null | undefined)?.message;
    const usage = msg?.usage;
    if (!usage) return;
    const tokens = contextTokensFromUsage(usage);
    lastContextTokens = tokens;
    const cur = ctx?.model;
    const currentId = cur?.provider && cur?.id ? `${cur.provider}/${cur.id}` : String(msg?.model ?? "");
    if (!currentId) return;
    const a = buildFailoverAdvice(tokens, currentId, routing, config);
    const key = a ? `${currentId}:${a.level}` : "";
    if (a && key !== lastAdviceKey) ctx?.ui?.notify?.(a.message, "warning");
    lastAdviceKey = key;
  };

  async function attemptFailover(
    trigger: FailoverTrigger,
    ctx: any,
    reasonLabel: string,
    meta?: { status?: number; retryAfterMs?: number; error?: string },
  ): Promise<void> {
    if (switching) return;
    const current = ctx?.model;
    if (!current || !current.provider || !current.id) return;
    await executeAttemptFailover(
      {
        pi,
        breaker,
        sleepFn: deps.sleepFn,
        hasCustomSleepFn: Boolean(deps.sleepFn),
        loadRouting,
        resolveCandidates: (currentId, trig, isHealthy) =>
          resolveFailoverCandidates(loadRouting(), currentId, trig, {
            cascade: true,
            currentTokens: lastContextTokens > 0 ? lastContextTokens : undefined,
            isHealthy,
            quotaOver: lastQuotaOver,
            cacheWriteReadRatio: config.cacheWriteReadRatio,
            keepRecentTokens: config.onlineContextCompactConfig?.keepRecentTokens,
          }),
        sameModelRef,
        splitModelRef,
        findRegistryModel,
        getSwitching: () => switching,
        setSwitching: (v) => {
          switching = v;
        },
        incTransientRetryAttempt: () => ++transientRetryAttempt,
        resetTransientRetryAttempt: () => {
          transientRetryAttempt = 0;
        },
      },
      trigger,
      ctx,
      reasonLabel,
      meta,
    );
  }

  return { onSessionStart, onTurnEnd, attemptFailover, breaker };
}

export type FailoverController = ReturnType<typeof createFailoverController>;

export async function handleProviderResponse(
  fc: FailoverController,
  event: any,
  ctx: any,
): Promise<void> {
  const cls = classifyProviderFailure(event);
  if (cls.failed) {
    await fc.attemptFailover(cls.trigger, ctx, cls.reason, {
      status: cls.status,
      retryAfterMs: cls.retryAfterMs,
      error: cls.reason,
    });
  } else if (typeof cls.status === "number" && cls.status >= 200 && cls.status < 400 && ctx?.model?.provider && ctx?.model?.id) {
    fc.breaker.recordSuccess(`${ctx.model.provider}/${ctx.model.id}`);
  }
}

export interface ThinkingBudgetCommandHost {
  getSandwichEnabled: () => boolean;
  setSandwichEnabled: (v: boolean) => void;
  getRecentTools: () => string[];
  getConsecutiveNoProgressTurns: () => number;
  setSessionCap: (lvl: ThinkingLevel | undefined) => void;
  setLastApplied: (v: { modelKey: string; level: ThinkingLevel } | undefined) => void;
  getRejectedForModel: (model: { provider?: string; id?: string } | undefined) => Set<ThinkingLevel> | undefined;
  modelKeyFor: (model: { provider?: string; id?: string } | undefined, fallbackId?: string) => string;
  getActiveThinking: (ctx: any) => ThinkingLevel | undefined;
  applyThinking: (ctx: any, level: ThinkingLevel) => boolean;
  resolveEffectiveCap: (ctx: any, phase?: SandwichPhase) => ThinkingLevel;
  computeClampedTarget: (ctx: any, phase: SandwichPhase, activeModel: string) => ThinkingLevel;
  inferSandwichPhase: (recentTools: string[], promptText?: string) => SandwichPhase;
  resolveModelFamilyGuidance: (modelId: string) => { family: string; hint: string };
  computeOptimalThinkingLevel: (
    profile: "explore" | "research" | "implement" | "review" | "general",
    modelId: string,
  ) => ThinkingOptimizationResult;
}

const VALID_THINKING_SET = new Set<ThinkingLevel>(THINKING_LEVEL_ORDER);

export async function handleThinkingBudgetCommand(
  host: ThinkingBudgetCommandHost,
  args: string | undefined,
  ctx: any,
): Promise<void> {
  const parts = (args || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const level = (parts[0] || "") as ThinkingLevel | "sandwich" | "profile";

  if (level === "profile") {
    const activeModel = ctx.model?.id || getPiDefaultModel(ctx.cwd);
    const prof = host.resolveModelFamilyGuidance(activeModel);
    ctx.ui.notify(`Model Family Profile (${prof.family} | ${activeModel}):\n${prof.hint}`, "info");
    return;
  }
  if (level === "sandwich") {
    const sub = parts[1] || "status";
    if (sub === "on") host.setSandwichEnabled(true);
    else if (sub === "off") host.setSandwichEnabled(false);
    const phase = host.inferSandwichPhase(host.getRecentTools());
    const activeModel = ctx.model?.id || getPiDefaultModel(ctx.cwd);
    const clamped = host.computeClampedTarget(ctx, phase, activeModel);
    ctx.ui.notify(
      `Reasoning Sandwich: ${host.getSandwichEnabled() ? "ON" : "OFF"} (phase=${phase}, target=${clamped}, cap=${host.resolveEffectiveCap(ctx, phase)}, noProgress=${host.getConsecutiveNoProgressTurns()})`,
      "info",
    );
    return;
  }
  if (!level) {
    const activeModel = ctx.model?.id || getPiDefaultModel(ctx.cwd);
    const current = host.computeOptimalThinkingLevel("general", activeModel);
    const activeLevel = host.getActiveThinking(ctx) ?? "(unknown)";
    const phase = host.inferSandwichPhase(host.getRecentTools());
    const clamped = host.computeClampedTarget(ctx, phase, activeModel);
    ctx.ui.notify(
      `Active Model: ${activeModel}\nCurrent Thinking: ${String(activeLevel).toUpperCase()}\nReasoning Sandwich: ${host.getSandwichEnabled() ? `ON (phase=${phase}, target=${clamped.toUpperCase()})` : "OFF"}\nRecommended General: ${current.recommendedLevel.toUpperCase()} (${current.maxThinkingTokens || 8192} tokens)\nRationale: ${current.rationale}`,
      "info",
    );
    return;
  }
  if (VALID_THINKING_SET.has(level as ThinkingLevel)) {
    const clamped = clampThinkingLevelDown(
      level as ThinkingLevel,
      ctx.model as ThinkingCapableModel | undefined,
      undefined,
      host.getRejectedForModel(ctx.model),
    );
    host.setSessionCap(clamped);
    if (host.applyThinking(ctx, clamped)) {
      host.setLastApplied({ modelKey: host.modelKeyFor(ctx.model), level: clamped });
      const applied = host.getActiveThinking(ctx) ?? clamped;
      ctx.ui.notify(`Thinking level applied: ${String(applied).toUpperCase()}`, "info");
    } else {
      ctx.ui.notify(`Thinking override unsupported in this context; recommended level: ${clamped.toUpperCase()}`, "warning");
    }
  } else {
    ctx.ui.notify("Valid options: off, minimal, low, medium, high, xhigh, max, profile, sandwich [on|off|status]", "warning");
  }
}

const THINKING_LEVEL_INDEX = new Map<ThinkingLevel, number>(
  THINKING_LEVEL_ORDER.map((lvl, idx) => [lvl, idx]),
);

const MAX_REJECTED_MODELS = 64;

export function createThinkingController(pi: ExtensionAPI) {
  let sandwichEnabled = process.env.PI_REASONING_SANDWICH !== "0" && process.env.PI_SUBAGENT !== "1";
  let recentTools: string[] = [];
  let userCap: ThinkingLevel | undefined;
  let lastApplied: { modelKey: string; level: ThinkingLevel } | undefined;
  let lastToolSig = "";
  let consecutiveSameToolCount = 0;
  let consecutiveNoProgressTurns = 0;
  let consecutiveReadOnlyTurns = 0;
  let turnHadEditOrVerify = false;
  let turnHadExploreTool = false;
  let turnHadNonExploreTool = false;
  const rejectedByModel = new Map<string, Set<ThinkingLevel>>();

  const getRejectedSet = (key: string): Set<ThinkingLevel> | undefined => {
    const set = rejectedByModel.get(key);
    if (set) {
      rejectedByModel.delete(key);
      rejectedByModel.set(key, set);
    }
    return set;
  };

  const getOrCreateRejectedSet = (key: string): Set<ThinkingLevel> => {
    const existing = getRejectedSet(key);
    if (existing) return existing;
    while (rejectedByModel.size >= MAX_REJECTED_MODELS) {
      const oldestKey = rejectedByModel.keys().next().value;
      if (oldestKey === undefined) break;
      rejectedByModel.delete(oldestKey);
    }
    const created = new Set<ThinkingLevel>();
    rejectedByModel.set(key, created);
    return created;
  };

  const modelKeyFor = (model: { provider?: string; id?: string } | undefined, fallbackId?: string): string => {
    const raw = model?.provider && model?.id ? `${model.provider}/${model.id}` : model?.id || fallbackId || "unknown";
    return canonicalizeModelRef(raw);
  };

  const getActiveThinking = (ctx: any): ThinkingLevel | undefined => {
    const api = pi as unknown as { getThinkingLevel?: () => ThinkingLevel };
    if (typeof api.getThinkingLevel === "function") return api.getThinkingLevel();
    const c = ctx as unknown as { getThinkingLevel?: () => ThinkingLevel; thinkingLevel?: ThinkingLevel };
    if (typeof c?.getThinkingLevel === "function") return c.getThinkingLevel();
    return c?.thinkingLevel;
  };

  const applyThinking = (ctx: any, level: ThinkingLevel): boolean => {
    const api = pi as unknown as { setThinkingLevel?: (l: ThinkingLevel) => void };
    if (typeof api.setThinkingLevel === "function") {
      api.setThinkingLevel(level);
      return true;
    }
    const c = ctx as unknown as { setThinkingLevel?: (l: ThinkingLevel) => void };
    if (typeof c?.setThinkingLevel === "function") {
      c.setThinkingLevel(level);
      return true;
    }
    return false;
  };

  const resolveEffectiveCap = (ctx: any, phase?: SandwichPhase): ThinkingLevel => {
    if (process.env.PI_REASONING_SANDWICH_ALLOW_XHIGH === "1") return "max";
    let cap: ThinkingLevel = userCap ?? getActiveThinking(ctx) ?? "high";
    if (!userCap && THINKING_LEVEL_INDEX.has(cap)) {
      userCap = cap;
    } else if (!THINKING_LEVEL_INDEX.has(cap)) {
      cap = "high";
    }
    // Overthinking Stop-Loss ("Nice Fold"): cap reasoning when turns stall with no edit progress
    // or repeated identical failing tool invocations.
    if (consecutiveSameToolCount >= 3 || consecutiveNoProgressTurns >= 2) {
      const stopLossCap: ThinkingLevel = phase === "implement" ? "low" : "medium";
      if ((THINKING_LEVEL_INDEX.get(stopLossCap) ?? 99) < (THINKING_LEVEL_INDEX.get(cap) ?? 99)) {
        return stopLossCap;
      }
    }
    if (consecutiveReadOnlyTurns >= 3 && phase !== "verify") {
      if ((THINKING_LEVEL_INDEX.get("medium") ?? 99) < (THINKING_LEVEL_INDEX.get(cap) ?? 99)) {
        return "medium";
      }
    }
    return cap;
  };

  const recordRejectedEffort = (ctx: any, errorMessage: unknown): void => {
    if (!isInvalidEffortErrorMessage(errorMessage)) return;
    const key = modelKeyFor(ctx?.model, lastApplied?.modelKey);
    const badLevel = lastApplied?.modelKey === key ? lastApplied.level : getActiveThinking(ctx);
    if (!badLevel) return;
    const set = getOrCreateRejectedSet(key);
    set.add(badLevel);
    const fallback = clampThinkingLevelDown(
      badLevel,
      ctx?.model as ThinkingCapableModel | undefined,
      userCap ?? "high",
      set,
    );
    if (fallback !== badLevel) {
      applyThinking(ctx, fallback);
      lastApplied = { modelKey: key, level: fallback };
    }
  };

  const onSessionStart = (ctx: any) => {
    recentTools = [];
    const active = getActiveThinking(ctx);
    userCap = active && THINKING_LEVEL_INDEX.has(active) ? active : "high";
    lastApplied = undefined;
    lastToolSig = "";
    consecutiveSameToolCount = 0;
    consecutiveNoProgressTurns = 0;
    consecutiveReadOnlyTurns = 0;
    turnHadEditOrVerify = false;
    turnHadExploreTool = false;
    turnHadNonExploreTool = false;
  };

  const onModelSelect = (ctx: any) => {
    // Preserve explicit userCap across temporary model clamping (including failover clamps
    // that call setThinkingLevel directly without updating lastApplied).
    if (!userCap) {
      const active = getActiveThinking(ctx);
      userCap = active && THINKING_LEVEL_INDEX.has(active) ? active : "high";
    }
    lastApplied = undefined;
    const key = modelKeyFor(ctx?.model);
    const targetLevel = clampThinkingLevelDown(
      userCap,
      ctx?.model as ThinkingCapableModel | undefined,
      undefined,
      getRejectedSet(key),
    );
    if (getActiveThinking(ctx) !== targetLevel && applyThinking(ctx, targetLevel)) {
      lastApplied = { modelKey: key, level: targetLevel };
    }
  };

  const onThinkingLevelSelect = (event: any) => {
    if (event?.level && THINKING_LEVEL_ORDER.includes(event.level)) {
      userCap = event.level;
      lastApplied = undefined;
    }
  };

  const onToolResult = (event: any) => {
    if (!event?.toolName) return;
    recentTools.push(event.toolName);
    if (recentTools.length > 12) recentTools = recentTools.slice(-12);
    if (!event.isError && (EDIT_TOOL_NAMES.has(event.toolName) || VERIFY_TOOL_NAMES.has(event.toolName))) {
      turnHadEditOrVerify = true;
      consecutiveReadOnlyTurns = 0;
      consecutiveNoProgressTurns = 0;
    } else if (EXPLORE_TOOL_NAMES.has(event.toolName)) {
      turnHadExploreTool = true;
    } else {
      turnHadNonExploreTool = true;
    }
    const targetArg =
      event.input?.path ?? event.input?.file_path ?? event.input?.command ?? event.input?.pattern ?? event.input?.query ?? "";
    const sig = `${event.toolName}:${event.isError ? "err" : "ok"}:${String(targetArg).slice(0, 80)}`;
    if (sig === lastToolSig && event.isError) {
      consecutiveSameToolCount++;
    } else {
      lastToolSig = sig;
      consecutiveSameToolCount = event.isError ? 1 : 0;
    }
  };

  const onTurnProgress = () => {
    if (turnHadEditOrVerify) {
      consecutiveNoProgressTurns = 0;
      consecutiveReadOnlyTurns = 0;
    } else {
      if (recentTools.length > 0) {
        consecutiveNoProgressTurns++;
      }
      if (turnHadExploreTool && !turnHadNonExploreTool) {
        consecutiveReadOnlyTurns++;
      }
    }
    turnHadEditOrVerify = false;
    turnHadExploreTool = false;
    turnHadNonExploreTool = false;
  };

  const onMessageEnd = (event: any, ctx: any) => {
    const msg = (event as { message?: { stopReason?: string; errorMessage?: string } })?.message;
    if (msg?.stopReason === "error") recordRejectedEffort(ctx, msg.errorMessage);
  };

  const computeClampedTarget = (ctx: any, phase: SandwichPhase, activeModel: string): ThinkingLevel =>
    clampThinkingLevelDown(
      computeReasoningSandwichLevel(phase, activeModel),
      ctx?.model as ThinkingCapableModel | undefined,
      resolveEffectiveCap(ctx, phase),
      getRejectedSet(modelKeyFor(ctx?.model, activeModel)),
    );

  const onBeforeAgentStart = (event: any, ctx: any) => {
    if (!sandwichEnabled) return;
    const promptText =
      typeof (event as { prompt?: unknown } | undefined)?.prompt === "string"
        ? (event as { prompt: string }).prompt
        : undefined;
    const phase = inferSandwichPhase(recentTools, promptText);
    const activeModel = ctx?.model?.id || getPiDefaultModel(ctx?.cwd || process.cwd());
    const key = modelKeyFor(ctx?.model, activeModel);
    const targetLevel = computeClampedTarget(ctx, phase, activeModel);
    if (getActiveThinking(ctx) !== targetLevel && applyThinking(ctx, targetLevel)) {
      lastApplied = { modelKey: key, level: targetLevel };
    }
  };

  const handleCommand = async (args: string | undefined, ctx: any) =>
    handleThinkingBudgetCommand(
      {
        getSandwichEnabled: () => sandwichEnabled,
        setSandwichEnabled: (v) => {
          sandwichEnabled = v;
        },
        getRecentTools: () => recentTools,
        getConsecutiveNoProgressTurns: () => consecutiveNoProgressTurns,
        setSessionCap: (lvl) => {
          userCap = lvl;
        },
        setLastApplied: (v) => {
          lastApplied = v;
        },
        getRejectedForModel: (model) => getRejectedSet(modelKeyFor(model)),
        modelKeyFor,
        getActiveThinking,
        applyThinking,
        resolveEffectiveCap,
        computeClampedTarget,
        inferSandwichPhase,
        resolveModelFamilyGuidance,
        computeOptimalThinkingLevel,
      },
      args,
      ctx,
    );

  return {
    onSessionStart,
    onModelSelect,
    onThinkingLevelSelect,
    onToolResult,
    onTurnProgress,
    onMessageEnd,
    onBeforeAgentStart,
    handleCommand,
  };
}

export type ThinkingController = ReturnType<typeof createThinkingController>;
