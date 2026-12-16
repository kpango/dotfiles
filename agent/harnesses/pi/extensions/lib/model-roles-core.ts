/**
 * Virtual Model Roles Core Library for Pi 1.7.0
 *
 * Maps semantic roles (default, slow, plan, good, smol, fast,
 * review, judge, tiny, memory) to Pi `model-routing.json` tiers and fallback
 * chains for `pi.registerVirtualModel(...)`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadModelCatalog, safeJsonParse } from "./model-catalog";

const MONO_EPOCH = Date.now();
const MONO_PERF = typeof performance?.now === "function" ? performance.now() : 0;
const monotonicNow = (): number =>
  typeof performance?.now === "function" ? Math.floor(MONO_EPOCH + performance.now() - MONO_PERF) : Date.now();

// Pi's jiti rewrites only `import.meta.<prop>` for sync require() (bare `import.meta` is a SyntaxError
// there); jiti and Bun both define `__dirname`, so `import.meta.dir` is not needed.
const MODULE_DIR =
  typeof __dirname === "string" && __dirname.startsWith("/") && !__dirname.startsWith("/data:")
    ? __dirname
    : import.meta.url.startsWith("file://")
      ? path.dirname(fileURLToPath(import.meta.url))
      : path.join(os.homedir(), ".pi", "agent", "extensions", "lib");

export type RoleName =
  | "default"
  | "slow"
  | "plan"
  | "good"
  | "smol"
  | "fast"
  | "review"
  | "judge"
  | "tiny"
  | "memory";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const THINKING_LEVEL_ORDER: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const ACTIVE_THINKING_LEVEL_ORDER: readonly Exclude<ThinkingLevel, "off">[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export interface ThinkingCapableModel {
  provider?: string;
  id?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null | undefined>>;
  supportedEfforts?: readonly string[];
}

export const KNOWN_THINKING_MAPS: Record<string, Record<string, string | null>> = {
  // 2026-12-05 live probe: glm-5.4 accepted max. minimax-m4 returned 404 at every
  // level, so its sibling-derived fallback is intentionally marked unverified in RESULTS-V2.
  "opencode-go/glm-5.4": {
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: "max",
  },
  "opencode-go/minimax-m4": {
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: "max",
  },
  "opencode-go/deepseek-v4.1-flash": {
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: "max",
  },
  "opencode-go/kimi-k3.1-pro": {
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: "max",
  },
  "opencode-go/qwen4-max": {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  },
  "opencode-go/step-5": {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  },
  "opencode-go/hy4-flash": {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  },
  "opencode-go/beam-contributor": {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  },
  "opencode-go/subq-savant-1.4-free": {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  },
  "opencode-go/muse-ember-1.1-free": {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  },
  "anthropic/claude-haiku-5-5": {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  },
  "anthropic/claude-sonnet-5-5": {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  },
  "anthropic/claude-opus-5-5": {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  },
  "anthropic/claude-fable-5-2": {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  },
  "openai/gpt-6.2-sol": {
    off: "off",
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: null,
  },
  "openai/gpt-6.2-astra": {
    off: "off",
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: null,
  },
  "antigravity-cli/gemini-4-hydrogen": {
    off: null,
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  },
  "antigravity-cli/gemini-4-argon": {
    off: null,
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: null,
  },
  "antigravity-cli/claude-sonnet-5-5": {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  },
  "ollama/gpt-oss-20b": {
    off: "off",
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
  },
  "ollama/qwen2.5-coder:32b": {
    off: "off",
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
  },
  "typesafe/jev": {
    off: "off",
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
  },
  "local/lfm2-1.2b": {
    off: "off",
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
  },
};

function canonicalCatalogKey(provider?: string, id?: string): string | undefined {
  if (!provider || !id) return undefined;
  const p = provider === "openai-codex" ? "openai" : provider === "antigravity" ? "antigravity-cli" : provider;
  return `${p}/${id}`;
}

export function resolveModelCapabilities(modelRef: string): ThinkingCapableModel | undefined {
  const split = splitQualifiedModel(modelRef);
  if (!split) return undefined;
  const key = canonicalCatalogKey(split.provider, split.modelId) ?? modelRef;
  const catalog = loadModelCatalog();
  const entry = catalog?.models?.[key] as
    | {
        reasoning?: boolean;
        supported_efforts?: string[];
        thinking_level_map?: Record<string, string | null>;
      }
    | undefined;

  const tmap = entry?.thinking_level_map ?? KNOWN_THINKING_MAPS[key] ?? KNOWN_THINKING_MAPS[modelRef];
  if (!entry && !tmap) {
    return { provider: split.provider, id: split.modelId };
  }
  const inferredReasoning =
    entry?.reasoning ??
    (tmap && tmap.off === "off" && tmap.minimal === null && tmap.low === null && tmap.medium === null && tmap.high === null
      ? false
      : undefined);
  return {
    provider: split.provider,
    id: split.modelId,
    reasoning: inferredReasoning,
    thinkingLevelMap: tmap,
    supportedEfforts: entry?.supported_efforts,
  };
}

interface CatalogThinkingMeta {
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null | undefined>>;
  supportedSet?: Set<string>;
}

function lookupCatalogThinkingMeta(model: ThinkingCapableModel): CatalogThinkingMeta {
  const key = canonicalCatalogKey(model.provider, model.id);
  const catalogEntry = key
    ? (loadModelCatalog()?.models?.[key] as
        | { reasoning?: boolean; supported_efforts?: string[]; thinking_level_map?: Record<string, string | null> }
        | undefined)
    : undefined;
  const tmap =
    model.thinkingLevelMap ??
    catalogEntry?.thinking_level_map ??
    (key ? KNOWN_THINKING_MAPS[key] : undefined);
  const efforts = model.supportedEfforts ?? catalogEntry?.supported_efforts;
  return {
    reasoning: model.reasoning ?? catalogEntry?.reasoning,
    thinkingLevelMap: tmap,
    supportedSet: efforts ? new Set(efforts) : undefined,
  };
}

function isThinkingLevelSupportedFromMeta(meta: CatalogThinkingMeta | undefined, level: ThinkingLevel): boolean {
  if (!meta) return true;
  if (meta.reasoning === false) return level === "off";
  if (meta.supportedSet && !meta.supportedSet.has(level)) return false;
  const tmap = meta.thinkingLevelMap;
  if (!tmap) return level !== "xhigh" && level !== "max";
  const mapped = tmap[level];
  if (mapped === null) return false;
  if ((level === "xhigh" || level === "max") && mapped === undefined) return false;
  return true;
}

export function isThinkingLevelSupported(model: ThinkingCapableModel | undefined, level: ThinkingLevel): boolean {
  if (!model) return true;
  return isThinkingLevelSupportedFromMeta(lookupCatalogThinkingMeta(model), level);
}

/**
 * Clamp a target thinking level downward using unified capability maps
 * (`model.thinkingLevelMap` > `catalog.json` > `KNOWN_THINKING_MAPS`),
 * ceiling, and runtime-rejected levels.
 */
export function clampThinkingLevelDown(
  target: ThinkingLevel,
  model?: ThinkingCapableModel,
  ceiling?: ThinkingLevel,
  rejected?: ReadonlySet<ThinkingLevel>,
): ThinkingLevel {
  const targetIdx = THINKING_LEVEL_ORDER.indexOf(target);
  const lastIdx = THINKING_LEVEL_ORDER.length - 1;
  const rawCeilingIdx = ceiling ? THINKING_LEVEL_ORDER.indexOf(ceiling) : lastIdx;
  const effectiveCeilingIdx = rawCeilingIdx >= 0 ? rawCeilingIdx : lastIdx;
  const meta = model ? lookupCatalogThinkingMeta(model) : undefined;
  const isAllowed = (lvl: ThinkingLevel): boolean =>
    isThinkingLevelSupportedFromMeta(meta, lvl) && !(rejected && rejected.has(lvl));

  if (target === "off") {
    if (isAllowed("off")) return "off";
    for (let i = 1; i <= effectiveCeilingIdx; i++) {
      const cand = THINKING_LEVEL_ORDER[i];
      if (isAllowed(cand)) return cand;
    }
    return "off";
  }

  const maxIdx = Math.min(
    targetIdx >= 0 ? targetIdx : THINKING_LEVEL_ORDER.indexOf("medium"),
    effectiveCeilingIdx,
  );
  // Active-ladder invariant: never silently disable reasoning to "off" when an active tier <= ceiling exists.
  for (let i = maxIdx; i >= 1; i--) {
    const cand = THINKING_LEVEL_ORDER[i];
    if (isAllowed(cand)) return cand;
  }
  for (let i = maxIdx + 1; i <= effectiveCeilingIdx; i++) {
    const cand = THINKING_LEVEL_ORDER[i];
    if (isAllowed(cand)) return cand;
  }
  return "off";
}

/**
 * Clamp a requested thinking level DOWNWARD to a level actually supported by
 * `model`, avoiding Pi's upward `xhigh -> max` fallback and known API-rejected
 * pairings (e.g., `anthropic/claude-opus-5-5` rejecting `xhigh`/`max`).
 */
export function clampThinkingForModel(
  level: ThinkingLevel,
  model?: ThinkingCapableModel,
): ThinkingLevel {
  if (!model) return level;
  const meta = lookupCatalogThinkingMeta(model);
  if (meta.reasoning === false) return "off";

  const isOpus55 = model.provider === "anthropic" && model.id === "claude-opus-5-5";
  const isSupported = (lvl: ThinkingLevel): boolean => {
    if (isOpus55 && (lvl === "xhigh" || lvl === "max")) return false;
    return isThinkingLevelSupportedFromMeta(meta, lvl);
  };

  if (isSupported(level)) return level;
  const idx = THINKING_LEVEL_ORDER.indexOf(level);
  for (let i = idx - 1; i >= 1; i--) {
    if (isSupported(THINKING_LEVEL_ORDER[i])) return THINKING_LEVEL_ORDER[i];
  }
  for (let i = Math.max(idx + 1, 1); i < THINKING_LEVEL_ORDER.length; i++) {
    if (isSupported(THINKING_LEVEL_ORDER[i])) return THINKING_LEVEL_ORDER[i];
  }
  return "off";
}

export interface RoleRouteCandidate {
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  trigger?: string;
}

export interface RoleDefinition {
  id: RoleName;
  name: string;
  tier: string;
  defaultEffort?: ThinkingLevel;
  preferLocal?: boolean;
}

export const ROLE_DEFINITIONS: readonly RoleDefinition[] = [
  { id: "default", name: "Role: Default (High Maker)", tier: "High" },
  { id: "slow", name: "Role: Slow (Max Deep Reasoning)", tier: "Max", defaultEffort: "high" },
  { id: "plan", name: "Role: Plan (Max Architecture)", tier: "Max", defaultEffort: "high" },
  { id: "good", name: "Role: Good (High Coding)", tier: "High", defaultEffort: "high" },
  { id: "smol", name: "Role: Smol (Low Balanced)", tier: "Low", defaultEffort: "low" },
  { id: "fast", name: "Role: Fast (Low Speed)", tier: "Low", defaultEffort: "low" },
  { id: "review", name: "Role: Review (XHigh Checker)", tier: "XHigh", defaultEffort: "xhigh" },
  { id: "judge", name: "Role: Judge (XHigh Verifier)", tier: "XHigh", defaultEffort: "xhigh" },
  { id: "tiny", name: "Role: Tiny (Local / Low Cost)", tier: "Low", defaultEffort: "low", preferLocal: true },
  { id: "memory", name: "Role: Memory (Local / Low Cost)", tier: "Low", defaultEffort: "low", preferLocal: true },
];

export const VALID_ROLE_IDS: ReadonlySet<string> = new Set(ROLE_DEFINITIONS.map((r) => r.id));

export function isValidRoleRef(ref: string | undefined): boolean {
  if (!ref || !ref.startsWith("role/")) return false;
  return VALID_ROLE_IDS.has(ref.slice("role/".length));
}

export interface RoutingFileShape {
  default_tier?: string;
  tiers?: Record<
    string,
    {
      provider?: string;
      model?: string;
      effort?: string;
      sub_routes?: Record<string, { provider?: string; model?: string; effort?: string }>;
      fallbacks?: Array<{ provider?: string; model?: string; effort?: string; trigger?: string }>;
    }
  >;
}

const VALID_THINKING = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function normEffort(effort: unknown, fallback: ThinkingLevel = "medium"): ThinkingLevel {
  if (typeof effort === "string" && VALID_THINKING.has(effort as ThinkingLevel)) {
    return effort as ThinkingLevel;
  }
  return fallback;
}

export function splitQualifiedModel(ref: string, explicitProvider?: string): { provider: string; modelId: string } | null {
  if (!ref) return null;
  const idx = ref.indexOf("/");
  if (idx > 0 && idx < ref.length - 1) {
    return { provider: ref.slice(0, idx), modelId: ref.slice(idx + 1) };
  }
  if (explicitProvider) {
    return { provider: explicitProvider, modelId: ref };
  }
  return null;
}

const MAX_ROUTING_BYTES = 2 * 1024 * 1024;
const MAX_ROUTING_BYTES_BIGINT = BigInt(MAX_ROUTING_BYTES);
const ROUTING_O_CLOEXEC = (fs.constants as Record<string, number>).O_CLOEXEC ?? 0;
const ROUTING_OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | ROUTING_O_CLOEXEC;

let cachedRoutingFile:
  | { envKey: string; path: string; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint; data: RoutingFileShape }
  | undefined;

function getDefaultRoutingPaths(): { envKey: string; paths: string[] } {
  const envPath = process.env.PI_MODEL_ROUTING_PATH?.trim() || "";
  const homeDir = process.env.HOME || os.homedir();
  const envKey = `${envPath}\0${homeDir}`;
  const paths: string[] = [];
  if (envPath) paths.push(envPath);
  paths.push(
    path.join(homeDir, ".pi", "agent", "model-routing.json"),
    path.resolve(MODULE_DIR, "..", "..", "model-routing.json"),
  );
  return { envKey, paths };
}

function readBoundedFdUtf8(fd: number, sizeHint: number, maxBytes: number): string | null {
  const lim = maxBytes + 1;
  let buf = Buffer.allocUnsafe(Math.min(Math.max(sizeHint + 1, 1), lim));
  let len = 0;
  while (len < lim) {
    if (len === buf.length) {
      const next = Buffer.allocUnsafe(Math.min(Math.max(buf.length * 2, 4096), lim));
      buf.copy(next, 0, 0, len);
      buf = next;
    }
    const n = fs.readSync(fd, buf, len, buf.length - len, null);
    if (n === 0) break;
    len += n;
    if (len > maxBytes) return null;
  }
  return buf.toString("utf-8", 0, len);
}

export function loadModelRoutingJson(candidatePaths?: string[]): RoutingFileShape | null {
  const useCache = candidatePaths === undefined;
  const defaults = useCache ? getDefaultRoutingPaths() : undefined;
  const paths = candidatePaths ?? defaults!.paths;
  const envKey = defaults?.envKey ?? "";
  for (const p of paths) {
    let fd: number;
    try { fd = fs.openSync(p, ROUTING_OPEN_FLAGS); } catch { continue; }
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      if (!st.isFile() || st.size > MAX_ROUTING_BYTES_BIGINT) continue;
      if (
        useCache && cachedRoutingFile && cachedRoutingFile.envKey === envKey && cachedRoutingFile.path === p &&
        cachedRoutingFile.ino === st.ino && cachedRoutingFile.mtimeNs === st.mtimeNs &&
        cachedRoutingFile.ctimeNs === st.ctimeNs && cachedRoutingFile.size === st.size
      ) {
        return cachedRoutingFile.data;
      }
      const raw = readBoundedFdUtf8(fd, Number(st.size), MAX_ROUTING_BYTES);
      if (raw === null) continue;
      const parsed = safeJsonParse<RoutingFileShape>(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      if (useCache) {
        const { ino, mtimeNs, ctimeNs, size } = st;
        cachedRoutingFile = { envKey, path: p, ino, mtimeNs, ctimeNs, size, data: parsed };
      }
      return parsed;
    } catch {
      // Try next path.
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return null;
}

export interface ResolveRoleChainOptions {
  /**
   * When explicitly `false` (e.g. Ollama daemon is down or no local model is warm),
   * do not hoist `ollama/*` fallbacks ahead of the primary cloud tier model.
   * Defaults to `true` to preserve deterministic role ordering when unprobed.
   */
  preferLocalAvailable?: boolean;
}

export function resolveRoleCandidateChain(
  routing: RoutingFileShape | null | undefined,
  role: RoleDefinition,
  requestedThinking?: ThinkingLevel,
  options?: ResolveRoleChainOptions,
): RoleRouteCandidate[] {
  const tierName = role.id === "default" ? routing?.default_tier || role.tier : role.tier;
  const tier = routing?.tiers?.[tierName];
  if (!tier) return [];

  const chain: RoleRouteCandidate[] = [];
  const seen = new Set<string>();
  const pushEntry = (
    modelRef: string | undefined,
    provider: string | undefined,
    effort: string | undefined,
    trigger?: string,
  ) => {
    if (!modelRef) return;
    const split = splitQualifiedModel(modelRef, provider);
    if (!split) return;
    const key = canonicalCatalogKey(split.provider, split.modelId) ?? `${split.provider}/${split.modelId}`;
    if (seen.has(key)) return;
    seen.add(key);
    const effectiveEffort =
      requestedThinking && requestedThinking !== "off"
        ? requestedThinking
        : normEffort(effort, role.defaultEffort ?? "medium");
    chain.push({
      provider: split.provider,
      modelId: split.modelId,
      thinkingLevel: effectiveEffort,
      trigger,
    });
  };

  const allowLocalHoist = role.preferLocal && (options?.preferLocalAvailable ?? true);
  if (allowLocalHoist && Array.isArray(tier.fallbacks)) {
    for (const fb of tier.fallbacks) {
      if (fb.provider === "ollama" || (fb.model && fb.model.startsWith("ollama/"))) {
        pushEntry(fb.model, fb.provider, fb.effort, fb.trigger);
      }
    }
  }

  pushEntry(tier.model, tier.provider, tier.effort);
  for (const fb of tier.fallbacks ?? []) {
    pushEntry(fb.model, fb.provider, fb.effort, fb.trigger);
  }
  return chain;
}

export function resolveSubRouteCandidate(
  routing: RoutingFileShape | null | undefined,
  subRoute: "web_research" | "code_research",
  requestedThinking?: ThinkingLevel,
): RoleRouteCandidate | null {
  const sr = routing?.tiers?.Low?.sub_routes?.[subRoute];
  if (!sr || typeof sr.model !== "string" || !sr.model.trim()) return null;
  const split = splitQualifiedModel(
    sr.model.trim(),
    typeof sr.provider === "string" ? sr.provider.trim() || undefined : undefined,
  );
  if (!split) return null;
  const effectiveEffort =
    requestedThinking && requestedThinking !== "off"
      ? requestedThinking
      : normEffort(sr.effort, "low");
  return {
    provider: split.provider,
    modelId: split.modelId,
    thinkingLevel: effectiveEffort,
  };
}

export interface RouteModelLookup<TModel> {
  find(provider: string, modelId: string): TModel | undefined;
  isAvailable?(model: TModel): boolean;
}

export function selectPhysicalCandidate<TModel>(
  candidates: RoleRouteCandidate[],
  request: {
    reason: string;
    thinkingLevel?: ThinkingLevel;
    previous?: { model: TModel; thinkingLevel?: ThinkingLevel };
    failed?: { model: TModel & { provider?: string; id?: string }; thinkingLevel?: ThinkingLevel };
  },
  lookup: RouteModelLookup<TModel>,
): { model: TModel; thinkingLevel: ThinkingLevel } | null {
  const sticky = request.failed ?? request.previous;
  if (
    request.reason !== "user" &&
    !request.failed &&
    sticky &&
    (!lookup.isAvailable || lookup.isAvailable(sticky.model))
  ) {
    return {
      model: sticky.model,
      thinkingLevel: clampThinkingForModel(
        sticky.thinkingLevel ?? request.thinkingLevel ?? "medium",
        sticky.model as ThinkingCapableModel,
      ),
    };
  }

  let startIndex = 0;
  if (request.failed?.model?.provider && request.failed?.model?.id) {
    const failedIdx = candidates.findIndex(
      (c) => c.provider === request.failed!.model.provider && c.modelId === request.failed!.model.id,
    );
    if (failedIdx >= 0 && failedIdx + 1 < candidates.length) {
      startIndex = failedIdx + 1;
    }
  }

  for (let i = startIndex; i < candidates.length; i++) {
    const cand = candidates[i];
    const found = lookup.find(cand.provider, cand.modelId);
    if (!found) continue;
    if (lookup.isAvailable && !lookup.isAvailable(found)) continue;
    return {
      model: found,
      thinkingLevel: clampThinkingForModel(cand.thinkingLevel, found as ThinkingCapableModel),
    };
  }

  // Last resort: ignore availability filter so caller receives the first registered model.
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const found = lookup.find(cand.provider, cand.modelId);
    if (found) {
      return {
        model: found,
        thinkingLevel: clampThinkingForModel(cand.thinkingLevel, found as ThinkingCapableModel),
      };
    }
  }
  return null;
}

// ============================================================================
// Two-Stage Ollama Liveness Probe (/api/tags + /api/ps)
// ============================================================================

export const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
export const OLLAMA_PROBE_TTL_MS = 30_000;
export const OLLAMA_PROBE_STALE_TTL_MS = 180_000;
export const OLLAMA_PROBE_TIMEOUT_MS = 500;
export const DEFAULT_MAX_CONCURRENT_LOCAL = 2;
export const OLLAMA_PROBE_FAILURE_THRESHOLD = 2;

export interface OllamaHealthSnapshot {
  alive: boolean;
  installedModels: Set<string>;
  warmModels: Set<string>;
  probedAt: number;
  consecutiveFailures?: number;
  inFlightLocal?: number;
  maxConcurrentLocal?: number;
}

export interface OllamaHealthSWRResult {
  snapshot: OllamaHealthSnapshot;
  stale: boolean;
}

let cachedOllamaHealth: OllamaHealthSnapshot | null = null;
let ollamaProbeInFlight: Promise<OllamaHealthSnapshot> | null = null;
let ollamaConsecutiveProbeFailures = 0;
let inFlightLocalCount = 0;
const inFlightLocalByModel = new Map<string, number>();

function normalizeLocalModelKey(modelId: string): string {
  const trimmed = modelId.trim();
  const bare = (trimmed.startsWith("ollama/") ? trimmed.slice("ollama/".length) : trimmed).trim();
  return bare.endsWith(":latest") ? bare.slice(0, -":latest".length) : bare;
}

function sanitizeMaxConcurrentLocal(maxConcurrentLocal?: number): number {
  return typeof maxConcurrentLocal === "number" && Number.isFinite(maxConcurrentLocal)
    ? Math.max(0, Math.floor(maxConcurrentLocal))
    : DEFAULT_MAX_CONCURRENT_LOCAL;
}

function cancelUnusedBody(res: Response | undefined): void {
  if (!res?.body || res.bodyUsed || typeof res.body.cancel !== "function") return;
  try {
    void Promise.resolve(res.body.cancel()).catch(() => {});
  } catch {
    // Ignore mock response body cancel failures.
  }
}

function addNormalizedOllamaNames(target: Set<string>, rawName: unknown): void {
  if (typeof rawName !== "string") return;
  const trimmed = rawName.trim();
  if (!trimmed) return;
  target.add(trimmed);
  if (trimmed.endsWith(":latest")) {
    target.add(trimmed.slice(0, -":latest".length));
  }
}

export function setOllamaHealthSnapshotForTest(snapshot: OllamaHealthSnapshot | null): void {
  cachedOllamaHealth = snapshot;
  ollamaConsecutiveProbeFailures = !snapshot || snapshot.alive ? 0 : Math.max(1, snapshot.consecutiveFailures ?? 1);
}

export function getOllamaProbeFailureCount(): number {
  return ollamaConsecutiveProbeFailures;
}

export function getInFlightLocalCount(modelId?: string): number {
  if (!modelId) return inFlightLocalCount;
  const key = normalizeLocalModelKey(modelId);
  return key ? (inFlightLocalByModel.get(key) ?? 0) : 0;
}

export function isLocalCapacitySaturated(
  maxConcurrentLocal: number = DEFAULT_MAX_CONCURRENT_LOCAL,
): boolean {
  return inFlightLocalCount >= sanitizeMaxConcurrentLocal(maxConcurrentLocal);
}

export function tryAcquireLocalSlot(
  modelId?: string,
  maxConcurrentLocal: number = DEFAULT_MAX_CONCURRENT_LOCAL,
): boolean {
  if (inFlightLocalCount >= sanitizeMaxConcurrentLocal(maxConcurrentLocal)) {
    return false;
  }
  inFlightLocalCount++;
  if (modelId) {
    const key = normalizeLocalModelKey(modelId);
    if (key) {
      inFlightLocalByModel.set(key, (inFlightLocalByModel.get(key) ?? 0) + 1);
    }
  }
  if (cachedOllamaHealth) {
    cachedOllamaHealth = { ...cachedOllamaHealth, inFlightLocal: inFlightLocalCount };
  }
  return true;
}

export function releaseLocalSlot(modelId?: string): void {
  if (inFlightLocalCount > 0) {
    inFlightLocalCount--;
  }
  if (modelId) {
    const key = normalizeLocalModelKey(modelId);
    if (key) {
      const prev = inFlightLocalByModel.get(key) ?? 0;
      if (prev <= 1) inFlightLocalByModel.delete(key);
      else inFlightLocalByModel.set(key, prev - 1);
    }
  }
  if (cachedOllamaHealth) {
    cachedOllamaHealth = { ...cachedOllamaHealth, inFlightLocal: inFlightLocalCount };
  }
}

export function resetLocalConcurrencyForTest(): void {
  inFlightLocalCount = 0;
  inFlightLocalByModel.clear();
}

const MAX_OLLAMA_RESPONSE_BYTES = 2 * 1024 * 1024;
const LOOPBACK_HOST_RE = /^(?:127\.(?:[0-9]{1,3}\.){2}[0-9]{1,3}|localhost|\[?::1\]?)$/;

function resolveOllamaBaseUrl(explicitBaseUrl?: string): string | null {
  let raw = (explicitBaseUrl || process.env.OLLAMA_HOST || DEFAULT_OLLAMA_BASE_URL).trim() || DEFAULT_OLLAMA_BASE_URL;
  if (raw.startsWith(":")) raw = `http://127.0.0.1${raw}`;
  else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) raw = `http://${raw}`;
  let parsed: URL;
  try { parsed = new URL(raw); } catch { return null; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!LOOPBACK_HOST_RE.test(parsed.hostname.toLowerCase()) && process.env.PI_OLLAMA_ALLOW_REMOTE !== "1") return null;
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

export function getOllamaHealthSnapshot(
  now: number = monotonicNow(),
  ttlMs: number = OLLAMA_PROBE_TTL_MS,
): OllamaHealthSnapshot | null {
  if (!cachedOllamaHealth) return null;
  const age = now - cachedOllamaHealth.probedAt;
  if (age < 0 || age > ttlMs) return null;
  return cachedOllamaHealth;
}

/**
 * Opt-in Stale-While-Revalidate (SWR) Ollama health lookup.
 * Returns `{ snapshot, stale: false }` within `freshTtlMs`, `{ snapshot, stale: true }`
 * within `(freshTtlMs, staleTtlMs]`, and `null` beyond `staleTtlMs` or when cold.
 */
export function getOllamaHealthSnapshotSWR(
  now: number = monotonicNow(),
  freshTtlMs: number = OLLAMA_PROBE_TTL_MS,
  staleTtlMs: number = OLLAMA_PROBE_STALE_TTL_MS,
): OllamaHealthSWRResult | null {
  if (!cachedOllamaHealth) return null;
  const safeFresh =
    typeof freshTtlMs === "number" && Number.isFinite(freshTtlMs) ? Math.max(0, freshTtlMs) : OLLAMA_PROBE_TTL_MS;
  const safeStale =
    typeof staleTtlMs === "number" && Number.isFinite(staleTtlMs)
      ? Math.max(safeFresh, staleTtlMs)
      : Math.max(safeFresh, OLLAMA_PROBE_STALE_TTL_MS);
  const age = now - cachedOllamaHealth.probedAt;
  if (age < 0 || age > safeStale) return null;
  return {
    snapshot: cachedOllamaHealth,
    stale: age > safeFresh,
  };
}

export function isOllamaModelReady(
  modelId: string,
  snapshot: OllamaHealthSnapshot | null,
  opts?: { requireWarm?: boolean; checkSaturation?: boolean; maxConcurrentLocal?: number },
): boolean {
  if (!snapshot || !snapshot.alive) return false;
  if (opts?.checkSaturation && isLocalCapacitySaturated(opts.maxConcurrentLocal ?? snapshot.maxConcurrentLocal)) {
    return false;
  }
  const trimmed = modelId.trim();
  const bare = (trimmed.startsWith("ollama/") ? trimmed.slice("ollama/".length) : trimmed).trim();
  if (!bare) return false;
  const matches = (set: Set<string>) =>
    set.has(bare) ||
    (!bare.includes(":") && set.has(`${bare}:latest`)) ||
    (bare.endsWith(":latest") && set.has(bare.slice(0, -":latest".length)));
  if (!matches(snapshot.installedModels)) return false;
  if (opts?.requireWarm) return matches(snapshot.warmModels);
  return true;
}

export async function probeOllamaHealthAsync(options?: {
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  now?: number;
  noCache?: boolean;
  signal?: AbortSignal;
  failureThreshold?: number;
  maxConcurrentLocal?: number;
  circuitBreaker?: CircuitBreakerRegistry;
}): Promise<OllamaHealthSnapshot> {
  const isDefaultCoalescable =
    !options?.noCache &&
    options?.fetchFn === undefined &&
    options?.baseUrl === undefined &&
    options?.now === undefined &&
    options?.signal === undefined &&
    options?.failureThreshold === undefined &&
    options?.maxConcurrentLocal === undefined &&
    options?.circuitBreaker === undefined;

  if (isDefaultCoalescable && ollamaProbeInFlight) {
    return ollamaProbeInFlight;
  }

  const run = async (): Promise<OllamaHealthSnapshot> => {
    const baseUrl = resolveOllamaBaseUrl(options?.baseUrl);
    const rawTimeout = options?.timeoutMs;
    const timeoutMs =
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout) ? Math.max(10, rawTimeout) : OLLAMA_PROBE_TIMEOUT_MS;
    const fetchImpl = options?.fetchFn !== undefined ? options.fetchFn : globalThis.fetch;
    const probedAt = options?.now ?? monotonicNow();
    const maxConcurrentLocal = sanitizeMaxConcurrentLocal(options?.maxConcurrentLocal);
    const failureThreshold =
      typeof options?.failureThreshold === "number" && Number.isFinite(options.failureThreshold)
        ? Math.max(1, Math.floor(options.failureThreshold))
        : OLLAMA_PROBE_FAILURE_THRESHOLD;

    const installedModels = new Set<string>();
    const warmModels = new Set<string>();
    let alive = false;

    const isOllamaListPayload = (v: unknown): v is { models: unknown[] } =>
      Boolean(v && typeof v === "object" && !Array.isArray(v) && Array.isArray((v as { models?: unknown }).models));

    if (baseUrl && typeof fetchImpl === "function") {
      const fetchJson = async (endpoint: string): Promise<unknown | null> => {
        const controller = new AbortController();
        let onAbort: (() => void) | undefined;
        let onExternalAbort: (() => void) | undefined;
        if (options?.signal) {
          if (options.signal.aborted) {
            controller.abort();
          } else {
            onExternalAbort = () => controller.abort();
            options.signal.addEventListener("abort", onExternalAbort, { once: true });
          }
        }
        const abortPromise = new Promise<null>((resolve) => {
          onAbort = () => resolve(null);
          if (controller.signal.aborted) {
            resolve(null);
            return;
          }
          controller.signal.addEventListener("abort", onAbort, { once: true });
        });
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();
        let res: Response | undefined;
        const fetchPromise = (async (): Promise<unknown | null> => {
          try {
            res = await fetchImpl(`${baseUrl}${endpoint}`, {
              method: "GET",
              signal: controller.signal,
            });
            if (!res || !res.ok || controller.signal.aborted) {
              cancelUnusedBody(res);
              return null;
            }
            if (typeof res.text === "function") {
              const contentLen = Number(res.headers?.get?.("content-length"));
              if (Number.isFinite(contentLen) && contentLen > MAX_OLLAMA_RESPONSE_BYTES) {
                cancelUnusedBody(res);
                return null;
              }
              const text = await res.text();
              if (Buffer.byteLength(text, "utf-8") > MAX_OLLAMA_RESPONSE_BYTES) return null;
              return safeJsonParse(text);
            }
            return typeof res.json === "function" ? await res.json() : null;
          } catch {
            cancelUnusedBody(res);
            return null;
          }
        })();
        try {
          return await Promise.race([fetchPromise, abortPromise]);
        } finally {
          clearTimeout(timer);
          if (onAbort) {
            controller.signal.removeEventListener("abort", onAbort);
          }
          if (onExternalAbort && options?.signal) {
            options.signal.removeEventListener("abort", onExternalAbort);
          }
        }
      };

      const [tagsRes, psRes] = await Promise.all([fetchJson("/api/tags"), fetchJson("/api/ps")]);
      if (isOllamaListPayload(tagsRes)) {
        alive = true;
        for (const m of tagsRes.models) {
          if (m && typeof m === "object") {
            const item = m as { name?: unknown; model?: unknown };
            addNormalizedOllamaNames(installedModels, item.name ?? item.model);
          }
        }
      }
      if (isOllamaListPayload(psRes)) {
        alive = true;
        for (const m of psRes.models) {
          if (m && typeof m === "object") {
            const item = m as { name?: unknown; model?: unknown };
            addNormalizedOllamaNames(warmModels, item.name ?? item.model);
            addNormalizedOllamaNames(installedModels, item.name ?? item.model);
          }
        }
      }
    }

    if (options?.noCache) {
      return {
        alive,
        installedModels,
        warmModels,
        probedAt,
        inFlightLocal: inFlightLocalCount,
        maxConcurrentLocal,
      };
    }

    if (alive) {
      ollamaConsecutiveProbeFailures = 0;
      const snapshot: OllamaHealthSnapshot = {
        alive: true,
        installedModels,
        warmModels,
        probedAt,
        consecutiveFailures: 0,
        inFlightLocal: inFlightLocalCount,
        maxConcurrentLocal,
      };
      cachedOllamaHealth = snapshot;
      options?.circuitBreaker?.recordSuccess("ollama");
      return snapshot;
    }

    ollamaConsecutiveProbeFailures++;
    const hadPriorInstalled = Boolean(cachedOllamaHealth?.alive && cachedOllamaHealth.installedModels.size > 0);
    if (hadPriorInstalled && ollamaConsecutiveProbeFailures < failureThreshold) {
      const preservedInstalled = new Set(cachedOllamaHealth!.installedModels);
      cachedOllamaHealth = {
        ...cachedOllamaHealth!,
        consecutiveFailures: ollamaConsecutiveProbeFailures,
        inFlightLocal: inFlightLocalCount,
        maxConcurrentLocal,
      };
      return {
        alive: false,
        installedModels: preservedInstalled,
        warmModels,
        probedAt,
        consecutiveFailures: ollamaConsecutiveProbeFailures,
        inFlightLocal: inFlightLocalCount,
        maxConcurrentLocal,
      };
    }

    const failedSnapshot: OllamaHealthSnapshot = {
      alive: false,
      installedModels,
      warmModels,
      probedAt,
      consecutiveFailures: ollamaConsecutiveProbeFailures,
      inFlightLocal: inFlightLocalCount,
      maxConcurrentLocal,
    };
    cachedOllamaHealth = failedSnapshot;
    if (ollamaConsecutiveProbeFailures >= failureThreshold) {
      options?.circuitBreaker?.recordFailure("ollama", {
        status: 503,
        allowedFails: 1,
        now: probedAt,
        error: "ollama health probe failed",
      });
    }
    return failedSnapshot;
  };

  if (isDefaultCoalescable) {
    const tracked = run().finally(() => {
      if (ollamaProbeInFlight === tracked) {
        ollamaProbeInFlight = null;
      }
    });
    ollamaProbeInFlight = tracked;
    return tracked;
  }
  return run();
}

export function refreshOllamaHealthInBackground(options?: {
  baseUrl?: string;
  timeoutMs?: number;
  force?: boolean;
  ttlMs?: number;
}): void {
  if (!options?.force && getOllamaHealthSnapshot(monotonicNow(), options?.ttlMs)) return;
  if (options?.baseUrl !== undefined) {
    void probeOllamaHealthAsync(options).catch(() => {});
    return;
  }
  if (ollamaProbeInFlight) return;
  const tracked = probeOllamaHealthAsync(options).finally(() => {
    if (ollamaProbeInFlight === tracked) {
      ollamaProbeInFlight = null;
    }
  });
  ollamaProbeInFlight = tracked;
}

const OLLAMA_WARMUP_COOLDOWN_MS = 60_000;
const MAX_OLLAMA_WARMUP_ENTRIES = 128;
const ollamaWarmupLastAttempt = new Map<string, number>();

/**
 * Trigger a non-blocking Ollama `keep_alive` warmup ping for an installed cold
 * model so the next turn finds its weights warm without stalling the current turn.
 */
export function warmupOllamaModelAsync(
  modelId: string,
  options?: {
    baseUrl?: string;
    keepAlive?: string;
    timeoutMs?: number;
    cooldownMs?: number;
    fetchFn?: typeof fetch;
    now?: number;
    circuitBreaker?: CircuitBreakerRegistry;
  },
): boolean {
  const bare = (modelId.startsWith("ollama/") ? modelId.slice("ollama/".length) : modelId).trim();
  if (!bare) return false;
  const fetchImpl = options?.fetchFn !== undefined ? options.fetchFn : globalThis.fetch;
  if (typeof fetchImpl !== "function") return false;
  const baseUrl = resolveOllamaBaseUrl(options?.baseUrl);
  if (!baseUrl) return false;

  const now = options?.now ?? monotonicNow();
  const breaker = options?.circuitBreaker ?? sharedCircuitBreaker;
  if (breaker.getState("ollama", now) !== "CLOSED") return false;

  const cooldownMs =
    typeof options?.cooldownMs === "number" && Number.isFinite(options.cooldownMs)
      ? Math.max(0, options.cooldownMs)
      : OLLAMA_WARMUP_COOLDOWN_MS;
  const cooldownKey = bare.endsWith(":latest") ? bare.slice(0, -":latest".length) : bare;
  const prev = ollamaWarmupLastAttempt.get(cooldownKey);
  if (prev !== undefined && now >= prev && now - prev < cooldownMs) return false;
  if (ollamaWarmupLastAttempt.size >= MAX_OLLAMA_WARMUP_ENTRIES) {
    for (const [k, ts] of ollamaWarmupLastAttempt) {
      if (now < ts || now - ts >= cooldownMs) ollamaWarmupLastAttempt.delete(k);
    }
    while (ollamaWarmupLastAttempt.size >= MAX_OLLAMA_WARMUP_ENTRIES) {
      const oldest = ollamaWarmupLastAttempt.keys().next().value;
      if (oldest === undefined) break;
      ollamaWarmupLastAttempt.delete(oldest);
    }
  }
  ollamaWarmupLastAttempt.delete(cooldownKey);
  ollamaWarmupLastAttempt.set(cooldownKey, now);

  const timeoutMs =
    typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
      ? Math.max(10, options.timeoutMs)
      : 1000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  void Promise.resolve(
    fetchImpl(`${baseUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: bare,
        prompt: "",
        keep_alive: options?.keepAlive ?? "10m",
        stream: false,
      }),
      signal: controller.signal,
    }),
  )
    .then((res) => {
      cancelUnusedBody(res);
    })
    .catch(() => {})
    .finally(() => clearTimeout(timer));
  return true;
}

export function resetOllamaWarmupCooldownForTest(): void {
  ollamaWarmupLastAttempt.clear();
}

// ============================================================================
// Shared Circuit Breaker, Retry-After Parsing & Full-Jitter Backoff
// ============================================================================

export function parseDurationTokenMs(raw: string): number | undefined {
  if (typeof raw !== "string") return undefined;
  const re = /^\s*(?:(\d+(?:\.\d+)?h)\s*)?(?:(\d+(?:\.\d+)?m(?!s))\s*)?(?:(\d+(?:\.\d+)?s)\s*)?(?:(\d+(?:\.\d+)?ms)\s*)?$/i;
  const m = raw.match(re);
  if (!m || (!m[1] && !m[2] && !m[3] && !m[4])) return undefined;
  let total = 0;
  if (m[1]) total += Number.parseFloat(m[1]) * 3_600_000;
  if (m[2]) total += Number.parseFloat(m[2]) * 60_000;
  if (m[3]) total += Number.parseFloat(m[3]) * 1_000;
  if (m[4]) total += Number.parseFloat(m[4]);
  return Number.isFinite(total) && total >= 0 ? Math.min(300_000, Math.round(total)) : undefined;
}

export function parseRetryAfterMs(raw: unknown, now: number = Date.now()): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.min(300_000, Math.round(raw * 1000));
  }
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const trimmed = raw.trim();

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.min(300_000, Math.round(secs * 1000)) : undefined;
  }

  const dur = parseDurationTokenMs(trimmed);
  if (dur !== undefined) return dur;

  const textMatch = trimmed.match(
    /(?:retry[- ]?(?:after|in)|try again in|wait)\s*:?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?|h|hr|hours?)?/i,
  );
  if (textMatch) {
    const val = Number(textMatch[1]);
    if (Number.isFinite(val) && val >= 0) {
      const unit = (textMatch[2] || "s").toLowerCase();
      const mult = unit.startsWith("ms") ? 1 : unit.startsWith("h") ? 3_600_000 : unit.startsWith("m") ? 60_000 : 1000;
      return Math.min(300_000, Math.round(val * mult));
    }
  }

  const dateCandidate = trimmed.replace(/^retry[- ]?after\s*:\s*/i, "");
  if (/(?:[A-Za-z]{3},\s*\d|\d{4}-\d{2}-\d{2}|GMT|UTC)/i.test(dateCandidate)) {
    const parsedDate = Date.parse(dateCandidate);
    if (Number.isFinite(parsedDate)) {
      return Math.min(300_000, Math.max(0, parsedDate - now));
    }
  }
  return undefined;
}

export function parseRateLimitResetMs(raw: unknown, now: number = Date.now()): number | undefined {
  const num =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+(?:\.\d+)?$/.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN;
  if (Number.isFinite(num) && num >= 0) {
    if (num >= 1_000_000_000_000) {
      return Math.min(300_000, Math.max(0, Math.round(num - now)));
    }
    if (num >= 1_000_000_000) {
      return Math.min(300_000, Math.max(0, Math.round(num * 1000 - now)));
    }
    return Math.min(300_000, Math.round(num * 1000));
  }
  if (typeof raw === "string") {
    const dur = parseDurationTokenMs(raw.trim());
    if (dur !== undefined) return dur;
  }
  return parseRetryAfterMs(raw, now);
}

function readHeaderCaseInsensitive(headers: unknown, name: string): unknown {
  if (!headers || typeof headers !== "object") return undefined;
  const h = headers as Record<string, unknown> & { get?: (k: string) => unknown };
  if (typeof h.get === "function") {
    const got = h.get(name);
    if (got !== undefined && got !== null && got !== "") return got;
  }
  const direct = h[name];
  if (direct !== undefined && direct !== null && direct !== "") return direct;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(h)) {
    if (k.toLowerCase() === lower && v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

function parseRetryInfoDelayMs(rawDelay: unknown): number | undefined {
  if (typeof rawDelay === "number") {
    return Number.isFinite(rawDelay) && rawDelay >= 0
      ? Math.min(300_000, Math.round(rawDelay * 1000))
      : undefined;
  }
  if (typeof rawDelay === "string") {
    return parseDurationTokenMs(rawDelay);
  }
  if (rawDelay && typeof rawDelay === "object" && !Array.isArray(rawDelay)) {
    const dur = rawDelay as { seconds?: unknown; nanos?: unknown };
    if (dur.seconds === undefined && dur.nanos === undefined) return undefined;
    const parsePart = (v: unknown): number | undefined => {
      if (v === undefined) return 0;
      if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
      if (typeof v === "string" && /^-?\d+(?:\.\d+)?$/.test(v.trim())) {
        const n = Number(v.trim());
        return Number.isFinite(n) ? n : undefined;
      }
      return undefined;
    };
    const secs = parsePart(dur.seconds);
    const nanos = parsePart(dur.nanos);
    if (secs === undefined || nanos === undefined || secs < 0 || nanos < 0) return undefined;
    const totalMs = secs * 1000 + nanos / 1_000_000;
    return Number.isFinite(totalMs) && totalMs >= 0
      ? Math.min(300_000, Math.round(totalMs))
      : undefined;
  }
  return undefined;
}

function extractRetryInfoMs(details: unknown): number | undefined {
  if (!Array.isArray(details)) return undefined;
  for (const item of details) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawType = rec["@type"];
    const matchesType =
      rawType === undefined || rawType === null
        ? rec.retryDelay !== undefined && rec.retryDelay !== null
        : typeof rawType === "string" && (rawType.endsWith(".RetryInfo") || rawType === "RetryInfo");
    if (!matchesType) continue;
    const parsed = parseRetryInfoDelayMs(rec.retryDelay);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

export function extractFailureMeta(
  source: unknown,
  now: number = Date.now(),
): { status?: number; retryAfterMs?: number; error?: string } {
  const f = source as
    | {
        status?: number;
        statusCode?: number;
        retryAfter?: unknown;
        retryAfterMs?: number;
        headers?: unknown;
        details?: unknown;
        errorMessage?: unknown;
        message?: unknown;
        error?: { status?: number; statusCode?: number; message?: unknown; details?: unknown };
      }
    | undefined;
  const status =
    typeof f?.status === "number"
      ? f.status
      : typeof f?.statusCode === "number"
        ? f.statusCode
        : typeof f?.error?.status === "number"
          ? f.error.status
          : typeof f?.error?.statusCode === "number"
            ? f.error.statusCode
            : undefined;
  const error =
    typeof f?.errorMessage === "string"
      ? f.errorMessage
      : typeof f?.error?.message === "string"
        ? f.error.message
        : typeof f?.message === "string"
          ? f.message
          : undefined;

  let retryAfterMs: number | undefined;
  if (typeof f?.retryAfterMs === "number" && Number.isFinite(f.retryAfterMs) && f.retryAfterMs >= 0) {
    retryAfterMs = Math.min(300_000, Math.round(f.retryAfterMs));
  }
  if (retryAfterMs === undefined) {
    const rawMs = readHeaderCaseInsensitive(f?.headers, "retry-after-ms");
    const parsedMs =
      typeof rawMs === "number"
        ? rawMs
        : typeof rawMs === "string" && /^\d+(?:\.\d+)?$/.test(rawMs.trim())
          ? Number(rawMs.trim())
          : Number.NaN;
    if (Number.isFinite(parsedMs) && parsedMs >= 0) {
      retryAfterMs = Math.min(300_000, Math.round(parsedMs));
    }
  }
  if (retryAfterMs === undefined) {
    const rawRetryAfter = readHeaderCaseInsensitive(f?.headers, "retry-after") ?? f?.retryAfter;
    retryAfterMs = parseRetryAfterMs(rawRetryAfter, now);
  }
  if (retryAfterMs === undefined) {
    for (const hName of [
      "x-ratelimit-reset-after",
      "x-ratelimit-reset",
      "x-ratelimit-reset-at",
      "x-ratelimit-reset-requests",
      "x-ratelimit-reset-tokens",
      "x-codex-primary-reset-at",
      "x-codex-secondary-reset-at",
      "anthropic-ratelimit-requests-reset",
      "anthropic-ratelimit-tokens-reset",
      "anthropic-ratelimit-input-tokens-reset",
      "anthropic-ratelimit-unified-reset",
    ]) {
      const rawReset = readHeaderCaseInsensitive(f?.headers, hName);
      if (rawReset !== undefined) {
        retryAfterMs = parseRateLimitResetMs(rawReset, now);
        if (retryAfterMs !== undefined) break;
      }
    }
  }
  if (retryAfterMs === undefined) {
    retryAfterMs = extractRetryInfoMs(f?.error?.details) ?? extractRetryInfoMs(f?.details);
  }
  if (retryAfterMs === undefined) {
    retryAfterMs = parseRetryAfterMs(f?.errorMessage ?? f?.error?.message ?? f?.message, now);
  }
  return { status, retryAfterMs, error };
}

export function computeJitteredBackoffMs(
  attempt: number,
  opts?: {
    baseMs?: number;
    maxMs?: number;
    retryAfterMs?: number;
    rand?: () => number;
  },
): number {
  const baseMs = Math.max(10, opts?.baseMs ?? 1000);
  const maxMs = Math.max(baseMs, opts?.maxMs ?? 30_000);
  const rand = opts?.rand ?? Math.random;
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt - 1)));
  const jittered = Math.floor(Math.max(0, Math.min(1, rand())) * exp);
  const floor = opts?.retryAfterMs !== undefined && opts.retryAfterMs > 0 ? Math.min(maxMs * 2, opts.retryAfterMs) : 0;
  return Math.max(floor, jittered);
}

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";
export type CircuitBreakerScope = "provider" | "model";

export interface CircuitEntry {
  state: CircuitState;
  failures: number;
  openUntilMs: number;
  probeInFlight?: boolean;
  probeLeaseUntilMs?: number;
  lastError?: string;
}

const BREAKER_VARIANT_SUFFIX = /:(minimal|low|medium|high|xhigh|max|free|nitro|batch|online|floor|exacto)$/i;

function stripBreakerVariants(raw: string): string {
  let out = raw;
  while (BREAKER_VARIANT_SUFFIX.test(out)) {
    out = out.replace(BREAKER_VARIANT_SUFFIX, "");
  }
  return out;
}

function normalizeBreakerKeys(ref: string, scope: CircuitBreakerScope = "provider"): string[] {
  const trimmed = ref.trim().toLowerCase();
  if (!trimmed) return [];
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return [stripBreakerVariants(trimmed).replace(/\./g, "-")];
  const rawProv = trimmed.slice(0, slash).trim();
  const id = stripBreakerVariants(trimmed.slice(slash + 1).trim()).replace(/\./g, "-");
  if (!rawProv || !id) return rawProv ? [rawProv] : [];
  const canonProv =
    rawProv === "openai-codex" ? "openai" : rawProv === "antigravity" ? "antigravity-cli" : rawProv;
  const rawKey = `${rawProv}/${id}`;
  const canonKey = `${canonProv}/${id}`;
  if (scope === "model") {
    return Array.from(new Set([rawKey, canonKey]));
  }
  return Array.from(new Set([rawKey, canonKey, rawProv, canonProv]));
}

export const MAX_BREAKER_ENTRIES = 256;
const MIN_BREAKER_COOLDOWN_MS = 1000;
const MAX_BREAKER_COOLDOWN_MS = 300_000;

function sanitizeFiniteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function clampBreakerCooldownMs(cooldownMs: number): number {
  return Math.min(MAX_BREAKER_COOLDOWN_MS, Math.max(MIN_BREAKER_COOLDOWN_MS, Math.round(cooldownMs)));
}

export interface CircuitFailureOptions {
  status?: number;
  retryAfterMs?: number;
  cooldownMs?: number;
  allowedFails?: number;
  error?: string;
  now?: number;
  jitterRatio?: number;
  rand?: () => number;
  jitterRand?: () => number;
  scope?: CircuitBreakerScope;
}

export class CircuitBreakerRegistry {
  private entries = new Map<string, CircuitEntry>();

  get size(): number {
    return this.entries.size;
  }

  private syncEntryState(entry: CircuitEntry, now: number): CircuitState {
    if (entry.state === "OPEN" && entry.openUntilMs > 0 && now >= entry.openUntilMs) {
      entry.state = "HALF_OPEN";
      entry.probeInFlight = false;
      entry.probeLeaseUntilMs = undefined;
    } else if (
      entry.state === "HALF_OPEN" &&
      entry.probeInFlight &&
      (entry.probeLeaseUntilMs === undefined || !Number.isFinite(entry.probeLeaseUntilMs) || now >= entry.probeLeaseUntilMs)
    ) {
      entry.probeInFlight = false;
      entry.probeLeaseUntilMs = undefined;
    }
    return entry.state;
  }

  private evictIfNeeded(newKeysCount: number, excludeKeys: ReadonlySet<string>, now: number): void {
    if (this.entries.size + newKeysCount <= MAX_BREAKER_ENTRIES) return;
    for (const [k, entry] of this.entries) {
      if (this.entries.size + newKeysCount <= MAX_BREAKER_ENTRIES) return;
      if (excludeKeys.has(k)) continue;
      if (this.syncEntryState(entry, now) !== "OPEN") {
        this.entries.delete(k);
      }
    }
    for (const [k] of this.entries) {
      if (this.entries.size + newKeysCount <= MAX_BREAKER_ENTRIES) return;
      if (excludeKeys.has(k)) continue;
      this.entries.delete(k);
    }
  }

  getState(ref: string, now: number = monotonicNow()): CircuitState {
    const safeNow = sanitizeFiniteNonNegative(now) ?? monotonicNow();
    let worst: CircuitState = "CLOSED";
    for (const k of normalizeBreakerKeys(ref)) {
      const entry = this.entries.get(k);
      if (!entry) continue;
      const st = this.syncEntryState(entry, safeNow);
      if (st === "OPEN") return "OPEN";
      if (st === "HALF_OPEN") worst = "HALF_OPEN";
    }
    return worst;
  }

  recordFailure(ref: string, opts?: CircuitFailureOptions): void {
    const now = sanitizeFiniteNonNegative(opts?.now) ?? monotonicNow();
    const scope: CircuitBreakerScope = opts?.scope === "model" ? "model" : "provider";
    const keys = normalizeBreakerKeys(ref, scope);
    if (keys.length === 0) return;

    const isRateOrOverload = opts?.status === 402 || opts?.status === 429 || opts?.status === 529 || opts?.status === 503;
    const primaryKey = keys[0];
    const prev = this.entries.get(primaryKey);
    const prevState = prev ? this.syncEntryState(prev, now) : "CLOSED";
    const validAllowedFails = sanitizeFiniteNonNegative(opts?.allowedFails);
    const allowedFails =
      validAllowedFails !== undefined && validAllowedFails >= 1
        ? Math.floor(validAllowedFails)
        : isRateOrOverload
          ? 1
          : 2;
    const failures = (prev?.failures ?? 0) + 1;

    const validCooldownMs = sanitizeFiniteNonNegative(opts?.cooldownMs);
    const validRetryAfterMs = sanitizeFiniteNonNegative(opts?.retryAfterMs);

    let computedOpenUntilMs = prev?.openUntilMs ?? 0;
    let state: CircuitState = prevState === "HALF_OPEN" ? "OPEN" : "CLOSED";
    if (
      prevState === "HALF_OPEN" ||
      failures >= allowedFails ||
      (validRetryAfterMs !== undefined && validRetryAfterMs > 0)
    ) {
      const defaultCooldown = Math.min(120_000, 15_000 * Math.pow(2, Math.max(0, failures - allowedFails)));
      const baseCooldown = clampBreakerCooldownMs(validCooldownMs ?? validRetryAfterMs ?? defaultCooldown);

      const randFn =
        typeof opts?.jitterRand === "function"
          ? opts.jitterRand
          : typeof opts?.rand === "function"
            ? opts.rand
            : undefined;
      const validJitterRatio = sanitizeFiniteNonNegative(opts?.jitterRatio);
      const jitterRatio =
        validJitterRatio !== undefined
          ? Math.min(1, validJitterRatio)
          : randFn !== undefined
            ? 0.2
            : opts?.now === undefined && opts?.cooldownMs === undefined
              ? 0.15
              : 0;

      let cooldown = baseCooldown;
      if (jitterRatio > 0) {
        const rawRand = (randFn ?? Math.random)();
        const r = typeof rawRand === "number" && Number.isFinite(rawRand) ? Math.max(0, Math.min(1, rawRand)) : 0;
        cooldown = clampBreakerCooldownMs(baseCooldown * (1 + jitterRatio * r));
      }

      computedOpenUntilMs = Math.max(now + cooldown, computedOpenUntilMs);
      state = "OPEN";
    }

    const targetKeys = keys.filter((k) => k.includes("/") || state === "OPEN");
    const targetKeySet = new Set(targetKeys);
    let newKeysCount = 0;
    for (const k of targetKeys) {
      if (!this.entries.has(k)) newKeysCount++;
    }
    if (newKeysCount > 0) {
      this.evictIfNeeded(newKeysCount, targetKeySet, now);
    }
    for (const k of targetKeys) {
      const existing = this.entries.get(k);
      const existingOpenUntil = existing?.openUntilMs ?? 0;
      const keyOpenUntilMs =
        state === "OPEN" ? Math.max(computedOpenUntilMs, existingOpenUntil) : existingOpenUntil;
      // Refresh insertion order so active keys remain at the tail of the bounded Map.
      this.entries.delete(k);
      this.entries.set(k, {
        state,
        failures: Math.max(failures, existing?.failures ?? 0),
        openUntilMs: keyOpenUntilMs,
        probeInFlight: false,
        probeLeaseUntilMs: undefined,
        lastError: opts?.error,
      });
    }
  }

  recordModelScopedFailure(ref: string, opts?: Omit<CircuitFailureOptions, "scope">): void {
    this.recordFailure(ref, { ...opts, scope: "model" });
  }

  recordSuccess(ref: string, opts?: { scope?: CircuitBreakerScope }): void {
    const scope: CircuitBreakerScope = opts?.scope === "model" ? "model" : "provider";
    for (const k of normalizeBreakerKeys(ref, scope)) {
      this.entries.delete(k);
    }
  }

  /**
   * Claim the single probe slot when a circuit is HALF_OPEN. Returns true if
   * the caller is allowed to execute (either CLOSED or claimed HALF_OPEN probe),
   * false if OPEN or another HALF_OPEN probe is already in flight.
   */
  tryAcquireProbe(ref: string, now: number = monotonicNow(), leaseMs: number = 30_000): boolean {
    const safeNow = sanitizeFiniteNonNegative(now) ?? monotonicNow();
    const validLeaseMs = sanitizeFiniteNonNegative(leaseMs);
    const safeLeaseMs = validLeaseMs !== undefined ? Math.max(1000, validLeaseMs) : 30_000;
    const keys = normalizeBreakerKeys(ref);
    const halfOpenEntries: CircuitEntry[] = [];
    for (const k of keys) {
      const entry = this.entries.get(k);
      if (!entry) continue;
      const st = this.syncEntryState(entry, safeNow);
      if (st === "OPEN") return false;
      if (st === "HALF_OPEN") {
        if (entry.probeInFlight) return false;
        halfOpenEntries.push(entry);
      }
    }
    for (const entry of halfOpenEntries) {
      entry.probeInFlight = true;
      entry.probeLeaseUntilMs = safeNow + safeLeaseMs;
    }
    return true;
  }

  /**
   * Release a claimed HALF_OPEN probe slot without resetting or opening the circuit
   * (e.g. when local switch/auth fails before sending any upstream request).
   */
  releaseProbe(ref: string): void {
    for (const k of normalizeBreakerKeys(ref)) {
      const entry = this.entries.get(k);
      if (entry && entry.state === "HALF_OPEN" && entry.probeInFlight) {
        entry.probeInFlight = false;
        entry.probeLeaseUntilMs = undefined;
      }
    }
  }

  isHealthy(ref: string, now: number = monotonicNow()): boolean {
    const safeNow = sanitizeFiniteNonNegative(now) ?? monotonicNow();
    for (const k of normalizeBreakerKeys(ref)) {
      const entry = this.entries.get(k);
      if (!entry) continue;
      const st = this.syncEntryState(entry, safeNow);
      if (st === "OPEN") return false;
      if (st === "HALF_OPEN" && entry.probeInFlight) return false;
    }
    return true;
  }

  clear(): void {
    this.entries.clear();
  }
}

export const sharedCircuitBreaker = new CircuitBreakerRegistry();

// ============================================================================
// Opt-in AIMD Concurrency Pacer & Complexity / Signed-Rescue Helpers
// ============================================================================

export interface AimdPacerOptions {
  initialLimit?: number;
  minLimit?: number;
  maxLimit?: number;
  additiveStep?: number;
  decreaseFactor?: number;
  latencyTargetMs?: number;
  minRemainingRequests?: number;
  minRemainingTokens?: number;
}

interface AimdPacerState {
  limit: number;
  inFlight: number;
  cooldownUntilMs: number;
  emaLatencyMs?: number;
  throttledRecently: boolean;
}

function parseFiniteHeaderInt(headers: unknown, name: string): number | undefined {
  const raw = readHeaderCaseInsensitive(headers, name);
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === "string" && /^\d+(?:\.\d+)?$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export class AimdConcurrencyPacer {
  private readonly minLimit: number;
  private readonly maxLimit: number;
  private readonly initialLimit: number;
  private readonly additiveStep: number;
  private readonly decreaseFactor: number;
  private readonly latencyTargetMs: number;
  private readonly minRemainingRequests: number;
  private readonly minRemainingTokens: number;
  private readonly entries = new Map<string, AimdPacerState>();

  constructor(opts?: AimdPacerOptions) {
    const minL = sanitizeFiniteNonNegative(opts?.minLimit);
    this.minLimit = Math.max(1, Math.floor(minL ?? 1));
    const maxL = sanitizeFiniteNonNegative(opts?.maxLimit);
    this.maxLimit = Math.max(this.minLimit, Math.floor(maxL ?? 16));
    const initL = sanitizeFiniteNonNegative(opts?.initialLimit);
    this.initialLimit = Math.min(this.maxLimit, Math.max(this.minLimit, Math.floor(initL ?? 4)));
    const step = sanitizeFiniteNonNegative(opts?.additiveStep);
    this.additiveStep = step !== undefined && step > 0 ? step : 1;
    const factor = sanitizeFiniteNonNegative(opts?.decreaseFactor);
    this.decreaseFactor = factor !== undefined && factor > 0 && factor < 1 ? factor : 0.7;
    const target = sanitizeFiniteNonNegative(opts?.latencyTargetMs);
    this.latencyTargetMs = target !== undefined ? target : 4000;
    const minReq = sanitizeFiniteNonNegative(opts?.minRemainingRequests);
    this.minRemainingRequests = minReq !== undefined ? minReq : 2;
    const minTok = sanitizeFiniteNonNegative(opts?.minRemainingTokens);
    this.minRemainingTokens = minTok !== undefined ? minTok : 4096;
  }

  private getOrCreate(key: string): AimdPacerState {
    const norm = key.trim() || "default";
    let entry = this.entries.get(norm);
    if (!entry) {
      if (this.entries.size >= MAX_BREAKER_ENTRIES) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey !== undefined) this.entries.delete(oldestKey);
      }
      entry = {
        limit: this.initialLimit,
        inFlight: 0,
        cooldownUntilMs: 0,
        throttledRecently: false,
      };
      this.entries.set(norm, entry);
    }
    return entry;
  }

  getLimit(key: string = "default"): number {
    return Math.max(this.minLimit, Math.floor(this.getOrCreate(key).limit));
  }

  getInFlight(key: string = "default"): number {
    return this.getOrCreate(key).inFlight;
  }

  getCooldownUntilMs(key: string = "default"): number {
    return this.getOrCreate(key).cooldownUntilMs;
  }

  tryAcquire(key: string = "default", now: number = monotonicNow()): boolean {
    const safeNow = sanitizeFiniteNonNegative(now) ?? monotonicNow();
    const entry = this.getOrCreate(key);
    if (entry.cooldownUntilMs > 0 && safeNow < entry.cooldownUntilMs) return false;
    if (entry.inFlight >= Math.max(this.minLimit, Math.floor(entry.limit))) return false;
    entry.inFlight++;
    return true;
  }

  release(key: string = "default"): void {
    const entry = this.getOrCreate(key);
    if (entry.inFlight > 0) entry.inFlight--;
  }

  shouldAllowHedge(key: string = "default", now: number = monotonicNow()): boolean {
    const safeNow = sanitizeFiniteNonNegative(now) ?? monotonicNow();
    const entry = this.getOrCreate(key);
    if (entry.throttledRecently) return false;
    if (entry.cooldownUntilMs > 0 && safeNow < entry.cooldownUntilMs) return false;
    return entry.inFlight < Math.max(this.minLimit, Math.floor(entry.limit));
  }

  recordSuccess(opts?: { key?: string; latencyMs?: number; headers?: unknown; now?: number }): number {
    const safeNow = sanitizeFiniteNonNegative(opts?.now) ?? monotonicNow();
    const entry = this.getOrCreate(opts?.key ?? "default");
    if (entry.cooldownUntilMs > 0 && safeNow >= entry.cooldownUntilMs) {
      entry.cooldownUntilMs = 0;
    }

    const latencyMs = sanitizeFiniteNonNegative(opts?.latencyMs);
    if (latencyMs !== undefined) {
      entry.emaLatencyMs = entry.emaLatencyMs === undefined ? latencyMs : entry.emaLatencyMs * 0.7 + latencyMs * 0.3;
    }

    const remReqs =
      parseFiniteHeaderInt(opts?.headers, "x-ratelimit-remaining-requests") ??
      parseFiniteHeaderInt(opts?.headers, "anthropic-ratelimit-requests-remaining");
    const remToks =
      parseFiniteHeaderInt(opts?.headers, "x-ratelimit-remaining-tokens") ??
      parseFiniteHeaderInt(opts?.headers, "anthropic-ratelimit-tokens-remaining");
    const nearHeaderLimit =
      (remReqs !== undefined && remReqs <= this.minRemainingRequests) ||
      (remToks !== undefined && remToks <= this.minRemainingTokens);
    const slowLatency =
      latencyMs !== undefined && this.latencyTargetMs > 0 && latencyMs > this.latencyTargetMs;

    if (nearHeaderLimit || slowLatency) {
      entry.limit = Math.max(this.minLimit, Math.floor(entry.limit * this.decreaseFactor));
      entry.throttledRecently = nearHeaderLimit;
    } else {
      entry.limit = Math.min(this.maxLimit, entry.limit + this.additiveStep);
      entry.throttledRecently = false;
    }
    return this.getLimit(opts?.key ?? "default");
  }

  recordThrottle(opts?: {
    key?: string;
    status?: number;
    retryAfterMs?: number;
    headers?: unknown;
    now?: number;
  }): number {
    const safeNow = sanitizeFiniteNonNegative(opts?.now) ?? monotonicNow();
    const entry = this.getOrCreate(opts?.key ?? "default");
    entry.limit = Math.max(this.minLimit, Math.floor(entry.limit * this.decreaseFactor));
    entry.throttledRecently = true;

    const explicitRetry = sanitizeFiniteNonNegative(opts?.retryAfterMs);
    const metaRetry = opts?.headers ? extractFailureMeta({ headers: opts.headers }, safeNow).retryAfterMs : undefined;
    const retryMs = explicitRetry ?? metaRetry;
    if (retryMs !== undefined && retryMs > 0) {
      entry.cooldownUntilMs = Math.max(entry.cooldownUntilMs, safeNow + retryMs);
    }
    return this.getLimit(opts?.key ?? "default");
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface ComplexitySignal {
  promptTokens?: number;
  constraintCount?: number;
  toolCount?: number;
  fileCount?: number;
  isVerification?: boolean;
  isRetry?: boolean;
  domain?: "trivial" | "routine" | "coding" | "architecture" | "security" | "reasoning";
}

export interface ComplexityAssessment {
  score: number;
  recommendedTier: "Low" | "Medium" | "High" | "XHigh" | "Max";
  recommendedThinking: ThinkingLevel;
  reasons: string[];
}

export function scoreComplexityTier(signal: ComplexitySignal): ComplexityAssessment {
  let score = 10;
  const reasons: string[] = [];

  const tokens = sanitizeFiniteNonNegative(signal.promptTokens) ?? 0;
  if (tokens >= 60_000) {
    score += 30;
    reasons.push("long_context_60k");
  } else if (tokens >= 20_000) {
    score += 20;
    reasons.push("medium_context_20k");
  } else if (tokens >= 5_000) {
    score += 10;
    reasons.push("context_5k");
  }

  const constraints = Math.floor(sanitizeFiniteNonNegative(signal.constraintCount) ?? 0);
  if (constraints > 0) {
    score += Math.min(25, constraints * 5);
    reasons.push(`constraints_${constraints}`);
  }

  const tools = Math.floor(sanitizeFiniteNonNegative(signal.toolCount) ?? 0);
  if (tools > 0) {
    score += Math.min(15, tools * 2);
    reasons.push(`tools_${tools}`);
  }

  const files = Math.floor(sanitizeFiniteNonNegative(signal.fileCount) ?? 0);
  if (files > 0) {
    score += Math.min(15, files * 3);
    reasons.push(`files_${files}`);
  }

  if (signal.domain === "trivial") {
    score -= 10;
    reasons.push("domain_trivial");
  } else if (signal.domain === "coding") {
    score += 15;
    reasons.push("domain_coding");
  } else if (signal.domain === "architecture") {
    score += 28;
    reasons.push("domain_architecture");
  } else if (signal.domain === "security" || signal.domain === "reasoning") {
    score += 30;
    reasons.push(`domain_${signal.domain}`);
  }

  if (signal.isVerification) {
    score += 15;
    reasons.push("verification");
  }
  if (signal.isRetry) {
    score += 15;
    reasons.push("retry");
  }

  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  if (clamped >= 80) {
    return { score: clamped, recommendedTier: "Max", recommendedThinking: "high", reasons };
  }
  if (clamped >= 60) {
    return { score: clamped, recommendedTier: "XHigh", recommendedThinking: "xhigh", reasons };
  }
  if (clamped >= 35) {
    return { score: clamped, recommendedTier: "High", recommendedThinking: "high", reasons };
  }
  if (clamped >= 18) {
    return { score: clamped, recommendedTier: "Medium", recommendedThinking: "medium", reasons };
  }
  return { score: clamped, recommendedTier: "Low", recommendedThinking: "low", reasons };
}

export interface SignedRescueInput {
  currentTier: string;
  targetTier?: string;
  confidence?: number;
  failureClass?: "none" | "rate_limit" | "token_exhaustion" | "verification_failed" | "quality_low" | "harmful_override";
  estimatedCostMultiplier?: number;
  attemptCount?: number;
  maxEscalations?: number;
  alreadyEscalated?: number;
}

export interface SignedRescueDecision {
  action: "keep" | "escalate" | "failover_same_tier" | "stop";
  signedScore: number;
  targetTier: string;
  reason: string;
}

const TIER_LADDER = ["Low", "Medium", "High", "XHigh", "Max"] as const;

export function evaluateSignedRescue(input: SignedRescueInput): SignedRescueDecision {
  const currentTier = input.currentTier || "Low";
  const failureClass = input.failureClass ?? "none";

  if (failureClass === "harmful_override") {
    return { action: "stop", signedScore: -1, targetTier: currentTier, reason: "harmful_override_blocked" };
  }
  if (failureClass === "rate_limit" || failureClass === "token_exhaustion") {
    return {
      action: "failover_same_tier",
      signedScore: -0.5,
      targetTier: currentTier,
      reason: `infra_${failureClass}_stay_same_tier`,
    };
  }

  const maxEscalations = Math.floor(sanitizeFiniteNonNegative(input.maxEscalations) ?? 2);
  const alreadyEscalated = Math.floor(sanitizeFiniteNonNegative(input.alreadyEscalated) ?? 0);
  if (alreadyEscalated >= maxEscalations) {
    return { action: "stop", signedScore: -0.5, targetTier: currentTier, reason: "max_escalations_reached" };
  }

  const idx = TIER_LADDER.indexOf(currentTier as (typeof TIER_LADDER)[number]);
  const nextTier =
    input.targetTier?.trim() ||
    (idx >= 0 && idx + 1 < TIER_LADDER.length ? TIER_LADDER[idx + 1] : currentTier);
  if (nextTier === currentTier) {
    return { action: "keep", signedScore: 0, targetTier: currentTier, reason: "already_at_target_or_max_tier" };
  }

  const defaultConf =
    failureClass === "verification_failed" ? 0.15 : failureClass === "quality_low" ? 0.3 : 0.85;
  const rawConf = typeof input.confidence === "number" && Number.isFinite(input.confidence) ? input.confidence : defaultConf;
  const conf = Math.max(0, Math.min(1, rawConf));
  const rawMult = sanitizeFiniteNonNegative(input.estimatedCostMultiplier);
  const costMultiplier = rawMult !== undefined && rawMult >= 1 ? rawMult : 2;
  const attemptCount = Math.max(1, Math.floor(sanitizeFiniteNonNegative(input.attemptCount) ?? 1));

  const rescueGain = (1 - conf) + (failureClass === "verification_failed" ? 0.25 : 0);
  const costPenalty = 0.15 * Math.log2(costMultiplier);
  const attemptPenalty = 0.1 * (attemptCount - 1);
  const signedScore = Number((rescueGain - costPenalty - attemptPenalty).toFixed(4));

  if (signedScore > 0) {
    return { action: "escalate", signedScore, targetTier: nextTier, reason: "positive_signed_rescue_gain" };
  }
  return { action: "keep", signedScore, targetTier: currentTier, reason: "insufficient_rescue_gain" };
}
