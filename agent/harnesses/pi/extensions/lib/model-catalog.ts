import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface ConsensusModelEntry {
  id: string;
  label: string;
  tier?: string;
}

export interface LowFallbackEntry {
  provider: string;
  model: string;
  effort: string;
}

export type ModelLifecycleStatus = "active" | "legacy" | "deprecated" | "retired";

export interface ModelLifecycleMeta {
  status?: ModelLifecycleStatus;
  sunset_at?: string;
  replacement?: string;
}

export interface CanonicalModelParts {
  provider?: string;
  model: string;
  variant?: string;
  canonical: string;
  slug: string;
}

export interface NormalizeModelIdOptions {
  target?: "canonical" | "pi";
  slugifyDots?: boolean;
  keepVariant?: boolean;
}

export interface ModelCatalogEntry {
  model_id?: string;
  compaction_threshold?: number | null;
  context_window?: number | null;
  lifecycle?: ModelLifecycleMeta;
  status?: ModelLifecycleStatus;
  sunset_at?: string;
  replacement?: string;
}

export interface ModelCatalogData {
  schema_version?: number;
  updated_at?: string;
  role_aliases?: Record<string, string>;
  legacy_aliases?: Record<string, string>;
  consensus_models?: ConsensusModelEntry[];
  models?: Record<string, ModelCatalogEntry>;
  harnesses?: Record<
    string,
    {
      default_tier?: string;
      tiers?: Record<
        string,
        {
          provider?: string;
          model?: string;
          effort?: string;
          fallbacks?: Array<{ provider?: string; model?: string; effort?: string; trigger?: string }>;
        }
      >;
    }
  >;
}

const DEFAULT_ROLE_TO_TIER: Record<string, string> = {
  "@smol": "Low",
  "@fast": "Low",
  "@good": "High",
  "@review": "XHigh",
  "@slow": "Max",
  "@plan": "Max",
};

const DEFAULT_LEGACY_ALIASES: Record<string, string> = {
  haiku: "Low",
  sonnet: "High",
  opus: "XHigh",
  fable: "Max",
};

const DEFAULT_TIER_MODELS: Record<string, string> = {
  Low: "opencode-go/deepseek-v4.1-flash",
  Medium: "opencode-go/kimi-k3.1-pro",
  High: "anthropic/claude-sonnet-5-5",
  XHigh: "openai/gpt-6.2-astra",
  Max: "anthropic/claude-fable-5-2",
};

const DEFAULT_CONSENSUS: ConsensusModelEntry[] = [
  { id: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5 (Anthropic)", tier: "High" },
  { id: "antigravity-cli/gemini-4-argon", label: "Gemini 4 Argon (Google DeepMind)", tier: "XHigh" },
  { id: "openai/gpt-6.2-astra", label: "GPT-6.2 Astra (OpenAI)", tier: "XHigh" },
];

const DEFAULT_TIER_MODELS_LOWER = new Map<string, string>(
  Object.entries(DEFAULT_TIER_MODELS).map(([k, v]) => [k.trim().toLowerCase(), v]),
);

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function safeJsonParse<T = unknown>(raw: string): T {
  return JSON.parse(raw, (key, value) => (DANGEROUS_KEYS.has(key) ? undefined : value)) as T;
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function copySafeRecord(src: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const key of Object.keys(src)) {
    if (!DANGEROUS_KEYS.has(key) && Object.hasOwn(src, key)) {
      out[key] = src[key];
    }
  }
  return out;
}

const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_CATALOG_BYTES_BIGINT = BigInt(MAX_CATALOG_BYTES);
const O_CLOEXEC = (fs.constants as Record<string, number>).O_CLOEXEC ?? 0;
const CATALOG_OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | O_CLOEXEC;

function readBoundedCatalogFile(filePath: string): { raw: string; stat: fs.BigIntStats } | null {
  const fd = fs.openSync(filePath, CATALOG_OPEN_FLAGS);
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!isValidCatalogStat(st)) return null;
    const lim = MAX_CATALOG_BYTES + 1;
    let buf = Buffer.allocUnsafe(Math.min(Math.max(Number(st.size) + 1, 1), lim));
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
      if (len > MAX_CATALOG_BYTES) return null;
    }
    return { raw: buf.toString("utf-8", 0, len), stat: st };
  } finally {
    fs.closeSync(fd);
  }
}

function safeStatBigInt(p: string): fs.BigIntStats | undefined {
  try {
    return fs.statSync(p, { bigint: true, throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function isValidCatalogStat(st: fs.BigIntStats | undefined): st is fs.BigIntStats {
  return Boolean(st && st.isFile() && st.size <= MAX_CATALOG_BYTES_BIGINT);
}

function safeCwd(): string {
  try {
    return process.cwd();
  } catch {
    return "";
  }
}

function resolveHomeDir(): string {
  return process.env.HOME || os.homedir();
}

interface EnvKey {
  cwd: string;
  homeKey: string;
  homeDir: string;
}

function currentEnvKey(): EnvKey {
  const homeDir = resolveHomeDir();
  return {
    cwd: safeCwd(),
    homeKey: `${process.env.HOME ?? ""}\0${os.homedir()}`,
    homeDir,
  };
}

function walkUpForCatalog(startDir: string): string | null {
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, "agent", "models", "catalog.json");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return null;
}

function resolveCatalogPathUncached(repoRoot: string | undefined, cwd: string, homeDir: string): string | null {
  const roots = [repoRoot, cwd, __dirname];
  for (const r of roots) {
    if (!r) continue;
    const found = walkUpForCatalog(r);
    if (found) return found;
  }

  // Follow ~/.pi/agent/model-routing.json symlink back to dotfiles repo if installed
  const liveRouting = path.join(homeDir, ".pi", "agent", "model-routing.json");
  if (fs.existsSync(liveRouting)) {
    try {
      const realRouting = fs.realpathSync(liveRouting);
      const found = walkUpForCatalog(path.dirname(realRouting));
      if (found) return found;
    } catch {
      // ignore dangling symlink errors
    }
  }

  const canonical = path.join(homeDir, "go", "src", "github.com", "kpango", "dotfiles", "agent", "models", "catalog.json");
  if (fs.existsSync(canonical)) {
    return canonical;
  }
  return null;
}

let cachedDefaultPath: { cwd: string; homeKey: string; path: string } | undefined;
let cachedCatalog:
  | {
      cwd: string;
      homeKey: string;
      path: string;
      ino: bigint;
      mtimeNs: bigint;
      ctimeNs: bigint;
      size: bigint;
      data: ModelCatalogData;
    }
  | undefined;

function resolveCatalogPathWithStat(
  repoRoot?: string,
  precomputedEnv?: EnvKey,
): { path: string; stat: fs.BigIntStats | undefined; env?: EnvKey } | null {
  if (repoRoot !== undefined) {
    const found = resolveCatalogPathUncached(repoRoot, safeCwd(), resolveHomeDir());
    if (!found) return null;
    return { path: found, stat: safeStatBigInt(found) };
  }

  const env = precomputedEnv ?? currentEnvKey();
  if (cachedDefaultPath) {
    if (cachedDefaultPath.cwd === env.cwd && cachedDefaultPath.homeKey === env.homeKey) {
      const st = safeStatBigInt(cachedDefaultPath.path);
      if (isValidCatalogStat(st)) {
        return { path: cachedDefaultPath.path, stat: st, env };
      }
    }
    cachedDefaultPath = undefined;
    cachedCatalog = undefined;
  }

  const found = resolveCatalogPathUncached(undefined, env.cwd, env.homeDir);
  if (!found) return null;

  const st = safeStatBigInt(found);
  if (isValidCatalogStat(st)) {
    cachedDefaultPath = { cwd: env.cwd, homeKey: env.homeKey, path: found };
  }
  return { path: found, stat: st, env };
}

export function resolveCatalogPath(repoRoot?: string): string | null {
  return resolveCatalogPathWithStat(repoRoot)?.path ?? null;
}

export function loadModelCatalog(repoRoot?: string): ModelCatalogData | null {
  const useCache = repoRoot === undefined;
  const env = useCache ? currentEnvKey() : undefined;
  let targetPath: string | undefined;
  let targetStat: fs.BigIntStats | undefined;

  if (useCache && cachedCatalog) {
    if (cachedCatalog.cwd !== env!.cwd || cachedCatalog.homeKey !== env!.homeKey) {
      cachedCatalog = undefined;
      cachedDefaultPath = undefined;
    } else {
      const st = safeStatBigInt(cachedCatalog.path);
      if (isValidCatalogStat(st)) {
        if (
          cachedCatalog.ino === st.ino &&
          cachedCatalog.mtimeNs === st.mtimeNs &&
          cachedCatalog.ctimeNs === st.ctimeNs &&
          cachedCatalog.size === st.size
        ) {
          return cachedCatalog.data;
        }
        targetPath = cachedCatalog.path;
        targetStat = st;
        cachedCatalog = undefined;
      } else {
        cachedCatalog = undefined;
        cachedDefaultPath = undefined;
      }
    }
  }

  if (targetPath === undefined) {
    const resolved = resolveCatalogPathWithStat(repoRoot, env);
    if (!resolved) return null;
    targetPath = resolved.path;
    targetStat = resolved.stat;
  }

  if (!isValidCatalogStat(targetStat)) {
    if (useCache) {
      cachedDefaultPath = undefined;
      cachedCatalog = undefined;
    }
    return null;
  }
  try {
    const loaded = readBoundedCatalogFile(targetPath);
    if (!loaded) {
      if (useCache) cachedDefaultPath = cachedCatalog = undefined;
      return null;
    }
    const parsed = safeJsonParse<ModelCatalogData>(loaded.raw);
    if (!isPlainObject(parsed)) return null;
    const sv = parsed.schema_version;
    if (sv !== undefined && sv !== 1 && sv !== 2) return null;
    if (useCache && env) {
      const { ino, mtimeNs, ctimeNs, size } = loaded.stat;
      cachedCatalog = { cwd: env.cwd, homeKey: env.homeKey, path: targetPath, ino, mtimeNs, ctimeNs, size, data: parsed };
    }
    return parsed;
  } catch {
    return null;
  }
}

interface CatalogLookupIndex {
  tierModels: Map<string, string>;
  defaultModel: string;
  roleToTier: Record<string, string>;
  bareModelAliases: Record<string, string>;
  consensusModels: Array<{ id: string; label: string }>;
  lowFallback: LowFallbackEntry;
}

function resolveTierModelFromMap(tierModels: Map<string, string>, tier: string): string {
  const want = typeof tier === "string" ? tier.trim().toLowerCase() : "";
  if (want) {
    const fromCatalog = tierModels.get(want);
    if (fromCatalog !== undefined) return fromCatalog;
    const fromDefault = DEFAULT_TIER_MODELS_LOWER.get(want);
    if (fromDefault !== undefined) return fromDefault;
  }
  return DEFAULT_TIER_MODELS.High;
}

function buildCatalogLookupIndex(catalog: ModelCatalogData | null): CatalogLookupIndex {
  const pi = isPlainObject(catalog?.harnesses?.pi) ? catalog!.harnesses!.pi : undefined;
  const rawTiers = isPlainObject(catalog?.harnesses?.pi?.tiers) ? catalog!.harnesses!.pi!.tiers : undefined;
  const tierEntries = new Map<string, unknown>();
  if (rawTiers) {
    for (const [k, v] of Object.entries(rawTiers)) {
      if (!Object.hasOwn(rawTiers, k)) continue;
      const key = k.trim().toLowerCase();
      if (key && !DANGEROUS_KEYS.has(key) && !tierEntries.has(key)) {
        tierEntries.set(key, v);
      }
    }
  }
  const tierModels = new Map<string, string>();
  for (const [key, entry] of tierEntries) {
    if (isPlainObject(entry) && typeof entry.model === "string" && entry.model.trim()) {
      tierModels.set(key, entry.model.trim());
    }
  }

  const defaultTier = typeof pi?.default_tier === "string" && pi.default_tier.trim() ? pi.default_tier.trim() : "High";
  const defaultTierEntry = isPlainObject(pi?.tiers) ? tierEntries.get(defaultTier.toLowerCase()) : undefined;
  const rawDefaultModel = isPlainObject(defaultTierEntry) ? defaultTierEntry.model : undefined;
  const defaultModel =
    typeof rawDefaultModel === "string" && rawDefaultModel.trim()
      ? rawDefaultModel.trim()
      : resolveTierModelFromMap(tierModels, defaultTier);

  const roleToTier: Record<string, string> = Object.create(null);
  const roleSrc = isPlainObject(catalog?.role_aliases) ? catalog!.role_aliases! : DEFAULT_ROLE_TO_TIER;
  for (const [k, v] of Object.entries(roleSrc)) {
    if (!Object.hasOwn(roleSrc, k)) continue;
    const key = k.trim().toLowerCase();
    if (key && !DANGEROUS_KEYS.has(key) && typeof v === "string" && v.trim()) {
      roleToTier[key] = v.trim();
    }
  }

  const bareModelAliases: Record<string, string> = Object.create(null);
  const legacySrc = isPlainObject(catalog?.legacy_aliases) ? catalog!.legacy_aliases! : DEFAULT_LEGACY_ALIASES;
  for (const [alias, tier] of Object.entries(legacySrc)) {
    if (!Object.hasOwn(legacySrc, alias)) continue;
    const key = alias.trim().toLowerCase();
    if (key && !DANGEROUS_KEYS.has(key) && typeof tier === "string" && tier.trim()) {
      bareModelAliases[key] = resolveTierModelFromMap(tierModels, tier);
    }
  }

  let consensusModels: Array<{ id: string; label: string }> | undefined;
  const rawConsensus = catalog?.consensus_models;
  if (Array.isArray(rawConsensus)) {
    const valid = rawConsensus
      .filter(
        (m) =>
          isPlainObject(m) &&
          typeof m.id === "string" &&
          m.id.trim() !== "" &&
          typeof m.label === "string" &&
          m.label.trim() !== "",
      )
      .map((m) => ({ id: m.id.trim(), label: m.label.trim() }));
    if (valid.length > 0) {
      consensusModels = valid;
    }
  }
  if (!consensusModels) {
    consensusModels = DEFAULT_CONSENSUS.map((m) => ({ id: m.id, label: m.label }));
  }

  const lowEntry = tierEntries.get("low");
  const lowTier = isPlainObject(lowEntry) ? lowEntry : undefined;
  const lowModel =
    typeof lowTier?.model === "string" && lowTier.model.trim()
      ? lowTier.model.trim()
      : resolveTierModelFromMap(tierModels, "Low");
  const lowProvider =
    typeof lowTier?.provider === "string" && lowTier.provider.trim()
      ? lowTier.provider.trim()
      : lowModel.includes("/")
        ? lowModel.split("/", 1)[0]
        : "opencode-go";
  const lowEffort = typeof lowTier?.effort === "string" && lowTier.effort.trim() ? lowTier.effort.trim() : "low";

  return {
    tierModels,
    defaultModel,
    roleToTier,
    bareModelAliases,
    consensusModels,
    lowFallback: { provider: lowProvider, model: lowModel, effort: lowEffort },
  };
}

const DEFAULT_CATALOG_LOOKUP_INDEX: CatalogLookupIndex = buildCatalogLookupIndex(null);
const catalogLookupIndexCache = new WeakMap<ModelCatalogData, CatalogLookupIndex>();

function getCatalogLookupIndex(catalog: ModelCatalogData | null): CatalogLookupIndex {
  if (!catalog || !isPlainObject(catalog)) {
    return DEFAULT_CATALOG_LOOKUP_INDEX;
  }
  const cached = catalogLookupIndexCache.get(catalog);
  if (cached) return cached;
  const built = buildCatalogLookupIndex(catalog);
  catalogLookupIndexCache.set(catalog, built);
  return built;
}

export function getPiTierModel(tier: string, repoRoot?: string): string {
  const { tierModels } = getCatalogLookupIndex(loadModelCatalog(repoRoot));
  return resolveTierModelFromMap(tierModels, tier);
}

export function getPiDefaultModel(repoRoot?: string): string {
  return getCatalogLookupIndex(loadModelCatalog(repoRoot)).defaultModel;
}

export function getPiRoleToTier(repoRoot?: string): Record<string, string> {
  const { roleToTier } = getCatalogLookupIndex(loadModelCatalog(repoRoot));
  return copySafeRecord(roleToTier);
}

export function getBareModelAliases(repoRoot?: string): Record<string, string> {
  const { bareModelAliases } = getCatalogLookupIndex(loadModelCatalog(repoRoot));
  return copySafeRecord(bareModelAliases);
}

export function getConsensusModels(repoRoot?: string): Array<{ id: string; label: string }> {
  const { consensusModels } = getCatalogLookupIndex(loadModelCatalog(repoRoot));
  return consensusModels.map((m) => ({ id: m.id, label: m.label }));
}

export function getLowFallbackEntry(repoRoot?: string): LowFallbackEntry {
  const { lowFallback } = getCatalogLookupIndex(loadModelCatalog(repoRoot));
  return { ...lowFallback };
}

const KNOWN_VARIANT_SUFFIX = /:(minimal|low|medium|high|xhigh|max|free|nitro|batch|online|floor|exacto)$/i;
const DATED_SNAPSHOT_SUFFIX = /(?:[-@]\d{6,8}|-\d{4}-\d{2}-\d{2}|-v\d+:0|-preview-\d{2}-\d{2})$/i;
const LIFECYCLE_STATUSES = new Set<ModelLifecycleStatus>(["active", "legacy", "deprecated", "retired"]);

function stripKnownVariants(raw: string): { base: string; variant?: string } {
  let base = raw;
  const v: string[] = [];
  for (let m: RegExpExecArray | null; (m = KNOWN_VARIANT_SUFFIX.exec(base)); ) {
    v.unshift(m[1].toLowerCase());
    base = base.slice(0, m.index);
  }
  return { base, variant: v.length ? v.join(":") : undefined };
}

function canonicalizeProviderAlias(provider: string, target: "canonical" | "pi"): string {
  const p = provider.trim().toLowerCase();
  if (target === "pi") {
    if (p === "openai") return "openai-codex";
    if (p === "antigravity") return "antigravity-cli";
    return p;
  }
  if (p === "openai-codex") return "openai";
  if (p === "antigravity") return "antigravity-cli";
  return p;
}

/** Parse provider/model[:variant] into canonical components and dot/hyphen slug. */
export function parseCanonicalModelId(
  raw: string,
  options: NormalizeModelIdOptions = {},
): CanonicalModelParts {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return { model: "", canonical: "", slug: "" };
  }
  const target = options.target ?? "canonical";
  const slashIdx = trimmed.indexOf("/");
  let provider: string | undefined;
  let rest = trimmed;
  if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
    provider = canonicalizeProviderAlias(trimmed.slice(0, slashIdx), target);
    rest = trimmed.slice(slashIdx + 1).trim();
  }

  const stripped = stripKnownVariants(rest);
  rest = stripped.base;
  const variant = stripped.variant;

  const lowerModel = rest.toLowerCase();
  const slugModel = lowerModel.replace(/\./g, "-");
  const effectiveModel = options.slugifyDots === false ? lowerModel : slugModel;
  const suffix = options.keepVariant && variant ? `:${variant}` : "";
  const canonical = provider ? `${provider}/${effectiveModel}${suffix}` : `${effectiveModel}${suffix}`;
  const slug = provider ? `${provider}/${slugModel}` : slugModel;
  return {
    ...(provider ? { provider } : {}),
    model: effectiveModel,
    ...(variant ? { variant } : {}),
    canonical,
    slug,
  };
}

export function normalizeCanonicalModelId(
  raw: string,
  options: NormalizeModelIdOptions = {},
): string {
  return parseCanonicalModelId(raw, options).canonical;
}

function normalizeModelId(id: string): string {
  const trimmed = id.trim();
  const bare = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1).trim() : trimmed;
  return stripKnownVariants(bare).base.toLowerCase().replace(/\./g, "-");
}

const compactionThresholdIndexCache = new WeakMap<
  NonNullable<ModelCatalogData["models"]>,
  Map<string, number>
>();

function getCompactionThresholdIndex(
  models: NonNullable<ModelCatalogData["models"]>,
): Map<string, number> {
  const cached = compactionThresholdIndexCache.get(models);
  if (cached) return cached;
  const exact = new Map<string, number>();
  for (const m of Object.values(models)) {
    if (!isPlainObject(m)) continue;
    const t = m.compaction_threshold;
    if (typeof m.model_id !== "string" || typeof t !== "number" || !Number.isFinite(t) || t <= 0) continue;
    const have = normalizeModelId(m.model_id);
    if (!have) continue;
    if (!exact.has(have)) {
      exact.set(have, t);
    }
  }
  compactionThresholdIndexCache.set(models, exact);
  return exact;
}

/** Pricing Cliff (compaction_threshold) lookup by exact id or dated snapshot suffix. */
export function lookupCompactionThreshold(catalog: ModelCatalogData | null | undefined, modelId: string): number | undefined {
  if (!isPlainObject(catalog) || !isPlainObject(catalog.models) || typeof modelId !== "string" || !modelId.trim()) {
    return undefined;
  }
  const want = normalizeModelId(modelId);
  if (!want) return undefined;
  const exact = getCompactionThresholdIndex(catalog.models);
  const direct = exact.get(want);
  if (direct !== undefined) return direct;
  const base = want.replace(DATED_SNAPSHOT_SUFFIX, "");
  if (base !== want) {
    return exact.get(base);
  }
  return undefined;
}

function extractLifecycleMeta(entry: ModelCatalogEntry | undefined): ModelLifecycleMeta | undefined {
  if (!isPlainObject(entry)) return undefined;
  const nested = isPlainObject(entry.lifecycle) ? entry.lifecycle : undefined;
  const rawStatus = nested?.status ?? entry.status;
  const status =
    typeof rawStatus === "string" && LIFECYCLE_STATUSES.has(rawStatus.trim().toLowerCase() as ModelLifecycleStatus)
      ? (rawStatus.trim().toLowerCase() as ModelLifecycleStatus)
      : undefined;
  const rawSunset = nested?.sunset_at ?? entry.sunset_at;
  const sunset_at = typeof rawSunset === "string" && rawSunset.trim() ? rawSunset.trim() : undefined;
  const rawReplacement = nested?.replacement ?? entry.replacement;
  const replacement = typeof rawReplacement === "string" && rawReplacement.trim() ? rawReplacement.trim() : undefined;
  if (!status && !sunset_at && !replacement) return undefined;
  return {
    ...(status ? { status } : {}),
    ...(sunset_at ? { sunset_at } : {}),
    ...(replacement ? { replacement } : {}),
  };
}

const lifecycleIndexCache = new WeakMap<
  NonNullable<ModelCatalogData["models"]>,
  Map<string, ModelLifecycleMeta>
>();

function getLifecycleIndex(models: NonNullable<ModelCatalogData["models"]>): Map<string, ModelLifecycleMeta> {
  const cached = lifecycleIndexCache.get(models);
  if (cached) return cached;
  const index = new Map<string, ModelLifecycleMeta>();
  for (const [key, entry] of Object.entries(models)) {
    if (!Object.hasOwn(models, key) || DANGEROUS_KEYS.has(key)) continue;
    const meta = extractLifecycleMeta(entry);
    if (!meta) continue;
    const canonKey = normalizeCanonicalModelId(key);
    if (canonKey && !index.has(canonKey)) index.set(canonKey, meta);
    if (isPlainObject(entry) && typeof entry.model_id === "string" && entry.model_id.trim()) {
      const bare = normalizeModelId(entry.model_id);
      if (bare && !index.has(bare)) index.set(bare, meta);
    }
  }
  lifecycleIndexCache.set(models, index);
  return index;
}

function applySunsetStatus(meta: ModelLifecycleMeta): ModelLifecycleMeta {
  const out: ModelLifecycleMeta = { ...meta };
  if (out.sunset_at && (out.status === "active" || out.status === "deprecated") && Date.parse(out.sunset_at) < Date.now()) {
    out.status = "retired";
  }
  return out;
}

export function getModelLifecycleMeta(
  catalog: ModelCatalogData | null | undefined,
  modelId: string,
): ModelLifecycleMeta | undefined {
  if (!isPlainObject(catalog) || !isPlainObject(catalog.models) || typeof modelId !== "string" || !modelId.trim()) {
    return undefined;
  }
  const index = getLifecycleIndex(catalog.models);
  for (const key of [normalizeCanonicalModelId(modelId), normalizeModelId(modelId)]) {
    if (!key) continue;
    const direct = index.get(key);
    if (direct) return applySunsetStatus(direct);
    const base = key.replace(DATED_SNAPSHOT_SUFFIX, "");
    if (base !== key) {
      const snap = index.get(base);
      if (snap) return applySunsetStatus(snap);
    }
  }
  return undefined;
}
