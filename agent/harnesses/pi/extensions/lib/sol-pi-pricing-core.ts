/**
 * Lightweight SoL-Pi pricing, config, and path/quote helpers.
 *
 * Extracted from `sol-pi-core.ts` (124 KB) so extensions that only need
 * config loading, Pricing Cliff checks, token usage math, or edited-path
 * extraction (`context-hub`, `model-hub`, `guard-hub`, `continual-harness-core`,
 * `repl-context-core`) do not trigger duplicate `jiti` transforms of the full
 * Action Fusion / ObservationPack / Reducer / OnlineState module.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadModelCatalog, lookupCompactionThreshold, type ModelCatalogData } from "./model-catalog";

// Pi's jiti rewrites only `import.meta.<prop>` for sync require() (bare `import.meta` is a SyntaxError
// there); jiti and Bun both define `__dirname`, so `import.meta.dir` is not needed.
const MODULE_DIR =
  typeof __dirname === "string" && __dirname.startsWith("/") && !__dirname.startsWith("/data:")
    ? __dirname
    : import.meta.url.startsWith("file://")
      ? path.dirname(fileURLToPath(import.meta.url))
      : path.join(os.homedir(), ".pi", "agent", "extensions", "lib");

export interface CacheCreationUsage {
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
  ephemeral5mInputTokens?: number;
  ephemeral1hInputTokens?: number;
}

export interface CacheWriteTokensDetails {
  ttl_30m_tokens?: number;
  ttl_12h_tokens?: number;
  ttl30mTokens?: number;
  ttl12hTokens?: number;
}

export interface InputTokensDetails {
  cached_tokens?: number;
  cachedTokens?: number;
  cache_write_tokens?: number;
  cacheWriteTokens?: number;
  cache_write_tokens_details?: CacheWriteTokensDetails;
  cacheWriteTokensDetails?: CacheWriteTokensDetails;
}

export interface OutputTokensDetails {
  reasoning_tokens?: number;
  reasoningTokens?: number;
}

export interface TurnUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  cachedContentTokenCount?: number;
  thoughtsTokenCount?: number;
  thoughts_token_count?: number;
  reasoningTokens?: number;
  reasoning_tokens?: number;
  cacheReadInputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationInputTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
  cacheCreation?: CacheCreationUsage;
  cache_creation?: CacheCreationUsage;
  input_tokens_details?: InputTokensDetails;
  inputTokensDetails?: InputTokensDetails;
  prompt_tokens_details?: InputTokensDetails;
  promptTokensDetails?: InputTokensDetails;
  output_tokens_details?: OutputTokensDetails;
  outputTokensDetails?: OutputTokensDetails;
  completion_tokens_details?: OutputTokensDetails;
  completionTokensDetails?: OutputTokensDetails;
  inputTokensIncludesCached?: boolean;
  outputTokensIncludesReasoning?: boolean;
}

export function contextTokensFromUsage(u: TurnUsage | undefined): number {
  if (!u) return 0;
  return (
    (u.input ?? u.inputTokens ?? u.promptTokens ?? 0) +
    (u.cacheRead ?? u.cacheReadInputTokens ?? u.cacheReadTokens ?? 0) +
    (u.cacheWrite ?? u.cacheCreationInputTokens ?? u.cacheWriteTokens ?? 0)
  );
}

export type InputTokenSemantics = "exclusive" | "inclusive" | "auto";

export interface NormalizedTurnUsage {
  uncachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  totalContextTokens: number;
}

function nonNegInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;
}

export function normalizeTurnUsage(
  u: TurnUsage | undefined,
  semantics: InputTokenSemantics = "exclusive",
): NormalizedTurnUsage {
  if (!u) {
    return {
      uncachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, totalContextTokens: 0,
    };
  }
  const inDet = u.input_tokens_details ?? u.inputTokensDetails ?? u.prompt_tokens_details ?? u.promptTokensDetails;
  const outDet = u.output_tokens_details ?? u.outputTokensDetails ?? u.completion_tokens_details ?? u.completionTokensDetails;
  const rawInput = nonNegInt(u.input ?? u.inputTokens ?? u.promptTokens ?? u.promptTokenCount);
  const baseOut = nonNegInt(u.output ?? u.outputTokens ?? u.completionTokens ?? u.candidatesTokenCount);
  const gThoughts = nonNegInt(u.thoughtsTokenCount ?? u.thoughts_token_count);
  const oReason = nonNegInt(u.reasoningTokens ?? u.reasoning_tokens ?? outDet?.reasoning_tokens ?? outDet?.reasoningTokens);
  const reasoningOutputTokens = gThoughts > 0 ? gThoughts : oReason;
  const addReason = u.outputTokensIncludesReasoning === false || (gThoughts > 0 && u.outputTokensIncludesReasoning !== true);
  const outputTokens = addReason ? baseOut + reasoningOutputTokens : Math.max(baseOut, reasoningOutputTokens);

  const cacheReadTokens = nonNegInt(
    u.cacheRead ?? u.cacheReadInputTokens ?? u.cacheReadTokens ?? u.cachedContentTokenCount ?? inDet?.cached_tokens ?? inDet?.cachedTokens,
  );
  const cc = u.cacheCreation ?? u.cache_creation;
  const cwd = inDet?.cache_write_tokens_details ?? inDet?.cacheWriteTokensDetails;
  const raw5m = u.ephemeral_5m_input_tokens ?? u.cacheWrite5mTokens ?? cc?.ephemeral_5m_input_tokens ?? cc?.ephemeral5mInputTokens ?? cwd?.ttl_30m_tokens ?? cwd?.ttl30mTokens;
  const raw1h = u.ephemeral_1h_input_tokens ?? u.cacheWrite1hTokens ?? cc?.ephemeral_1h_input_tokens ?? cc?.ephemeral1hInputTokens ?? cwd?.ttl_12h_tokens ?? cwd?.ttl12hTokens;
  const has5m = raw5m !== undefined;
  const has1h = raw1h !== undefined;
  let cacheWrite5mTokens = nonNegInt(raw5m);
  let cacheWrite1hTokens = nonNegInt(raw1h);

  const rawTotalWrite = u.cacheWrite ?? u.cacheCreationInputTokens ?? u.cacheWriteTokens ?? inDet?.cache_write_tokens ?? inDet?.cacheWriteTokens;
  let cacheWriteTokens = nonNegInt(rawTotalWrite);
  if (rawTotalWrite === undefined) {
    cacheWriteTokens = cacheWrite5mTokens + cacheWrite1hTokens;
  } else if (has1h && !has5m) {
    cacheWrite1hTokens = Math.min(cacheWrite1hTokens, cacheWriteTokens);
    cacheWrite5mTokens = cacheWriteTokens - cacheWrite1hTokens;
  } else if (has5m && !has1h) {
    cacheWrite5mTokens = Math.min(cacheWrite5mTokens, cacheWriteTokens);
    cacheWrite1hTokens = cacheWriteTokens - cacheWrite5mTokens;
  } else if (!has5m && !has1h) {
    cacheWrite5mTokens = cacheWriteTokens;
    cacheWrite1hTokens = 0;
  } else {
    cacheWriteTokens = Math.max(cacheWriteTokens, cacheWrite5mTokens + cacheWrite1hTokens);
  }

  const autoInc =
    u.inputTokensIncludesCached === true || u.cachedContentTokenCount !== undefined ||
    inDet?.cached_tokens !== undefined || inDet?.cachedTokens !== undefined;
  const isInclusive = semantics === "inclusive" || (semantics === "auto" && autoInc);
  const uncachedInputTokens = isInclusive ? Math.max(0, rawInput - cacheReadTokens - cacheWriteTokens) : rawInput;

  return {
    uncachedInputTokens, outputTokens, reasoningOutputTokens, cacheReadTokens,
    cacheWriteTokens, cacheWrite5mTokens, cacheWrite1hTokens,
    totalContextTokens: uncachedInputTokens + cacheReadTokens + cacheWriteTokens,
  };
}

export interface CompactionEconomics {
  readonly remainingRequestScale: number;
  readonly remainingRequestStddevK: number;
  readonly windowReserveTokens: number;
  readonly firstCompactionRequestScale: number;
  readonly subsequentCompactionMargin: number;
  /** Minimum provider requests since the last compaction before economics may compact again. */
  readonly minimumRequestsSinceCompaction: number;
}

export const DEFAULT_COMPACTION_ECONOMICS: Readonly<CompactionEconomics> = Object.freeze({
  remainingRequestScale: 1,
  remainingRequestStddevK: 0,
  windowReserveTokens: 16384,
  firstCompactionRequestScale: 2,
  subsequentCompactionMargin: 1.5,
  minimumRequestsSinceCompaction: 2,
});

export interface SolPiConfig {
  cacheWriteReadRatio: number;
  actionFusionConfig: {
    enabled: boolean;
    timeoutMs: number;
    barrier: boolean;
    defaultValidators: Record<string, string>;
    thenRun: {
      enabled: boolean;
      timeoutSec: number;
      maxOutputChars: number;
    };
  };
  pricingCliffAdvisoryConfig: {
    enabled: boolean;
  };
  observationPackConfig: {
    enabled: boolean;
    minBytesThreshold: number;
    fullReplayTurns: number;
    headLines: number;
    tailLines: number;
    archiveDir: string;
    maxArchiveFiles: number;
    maxArchiveBytes: number;
    recallMaxBytes: number;
    recallMaxLines: number;
  };
  evidencePreservingReducerConfig: {
    enabled: boolean;
    provider: string;
    model: string;
    minBytesThreshold: number;
    maxInputBytes: number;
    maxProviderChars: number;
    timeoutMs: number;
    maxCallsPerSession: number;
    cacheEntries: number;
    minAcceptedRatio: number;
    failClosedOnQuoteMismatch: boolean;
    verifyExitCode: boolean;
    redactSecrets: boolean;
  };
  onlineContextCompactConfig: {
    enabled: boolean;
    respectPricingCliffs: boolean;
    tokenPressureThreshold: number;
    warnRatio: number;
    keepRecentTokens: number;
    outputReserveTokens: number;
    economics: CompactionEconomics;
    compactOnSubtaskBoundary: boolean;
    maxCompactionsPerSession: number;
  };
  missionBridgeConfig: {
    enabled: boolean;
    fixPlanMaxBytes: number;
    traces: boolean;
    traceMaxBytes: number;
    traceDir: string;
    trail: boolean;
  };
}

/** Legacy shipped value of observationPackConfig.archiveDir; resolved to a safe per-user dir. */
export const LEGACY_ARCHIVE_DIR = "/tmp/pi-obs-pack";

export const DEFAULT_CONFIG: SolPiConfig = {
  cacheWriteReadRatio: 12.5,
  actionFusionConfig: {
    enabled: true,
    timeoutMs: 15000,
    barrier: true,
    thenRun: { enabled: true, timeoutSec: 120, maxOutputChars: 4000 },
    defaultValidators: {
      ".go": "go vet ./...",
      ".rs": "cargo check --quiet",
      ".nix": "nix-instantiate --parse",
      ".sh": "bash -n",
      ".json": "python3 -I -m json.tool",
      ".py": "python3 -I -m py_compile",
    },
  },
  pricingCliffAdvisoryConfig: {
    enabled: true,
  },
  observationPackConfig: {
    enabled: true,
    minBytesThreshold: 10240,
    fullReplayTurns: 2,
    headLines: 20,
    tailLines: 15,
    archiveDir: "",
    maxArchiveFiles: 200,
    maxArchiveBytes: 64 * 1024 * 1024,
    recallMaxBytes: 16384,
    recallMaxLines: 200,
  },
  evidencePreservingReducerConfig: {
    enabled: true,
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    minBytesThreshold: 4096,
    maxInputBytes: 600000,
    maxProviderChars: 600000,
    timeoutMs: 90000,
    maxCallsPerSession: 12,
    cacheEntries: 64,
    minAcceptedRatio: 1,
    failClosedOnQuoteMismatch: true,
    verifyExitCode: true,
    redactSecrets: true,
  },
  onlineContextCompactConfig: {
    enabled: true,
    respectPricingCliffs: true,
    tokenPressureThreshold: 180000,
    warnRatio: 0.85,
    keepRecentTokens: 20000,
    outputReserveTokens: 8192,
    economics: { ...DEFAULT_COMPACTION_ECONOMICS },
    compactOnSubtaskBoundary: true,
    maxCompactionsPerSession: 0,
  },
  missionBridgeConfig: {
    enabled: true,
    fixPlanMaxBytes: 262144,
    traces: true,
    traceMaxBytes: 983040,
    traceDir: "",
    trail: true,
  },
};

const warned = new Set<string>();
export function warnOnce(msg: string): void {
  if (warned.has(msg)) return;
  warned.add(msg);
  console.warn(`[sol-pi] ${msg}`);
}

function defaultConfigPath(): string {
  return path.resolve(MODULE_DIR, "..", "..", "sol-pi.json");
}

const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

export function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function cloneDefaults(): SolPiConfig {
  return structuredClone(DEFAULT_CONFIG);
}

const UPSTREAM_TOP_KEYS = new Set<string>([
  "version",
  "actionFusion",
  "observationPack",
  "evidencePreservingReducer",
  "evidencePreservingReducerModel",
  "evidencePreservingReducerProvider",
  "onlineContextCompact",
  "cacheWriteReadRatio",
  "pi",
]);

const PI_KEYS = new Set<string>([
  "ref",
  "pricingCliffAdvisory",
  "actionFusion",
  "observationPack",
  "evidencePreservingReducer",
  "onlineContextCompact",
  "missionBridge",
]);

interface Field {
  kind: "bool" | "num" | "str";
  int?: boolean;
  min?: number;
  nonEmpty?: boolean;
}

type SectionSpec = Record<string, Field>;

const ACTION_FUSION_SPEC: SectionSpec = {
  timeoutMs: { kind: "num", int: true, min: 1 },
  barrier: { kind: "bool" },
};

const THEN_RUN_SPEC: SectionSpec = {
  enabled: { kind: "bool" },
  timeoutSec: { kind: "num", int: true, min: 1 },
  maxOutputChars: { kind: "num", int: true, min: 1 },
};

const OBSERVATION_PACK_SPEC: SectionSpec = {
  minBytesThreshold: { kind: "num", int: true, min: 1 },
  fullReplayTurns: { kind: "num", int: true, min: 0 },
  headLines: { kind: "num", int: true, min: 0 },
  tailLines: { kind: "num", int: true, min: 0 },
  archiveDir: { kind: "str" },
  maxArchiveFiles: { kind: "num", int: true, min: 1 },
  maxArchiveBytes: { kind: "num", int: true, min: 1 },
  recallMaxBytes: { kind: "num", int: true, min: 1 },
  recallMaxLines: { kind: "num", int: true, min: 1 },
};

const REDUCER_SPEC: SectionSpec = {
  provider: { kind: "str" },
  model: { kind: "str" },
  minBytesThreshold: { kind: "num", int: true, min: 1 },
  maxInputBytes: { kind: "num", int: true, min: 1 },
  maxProviderChars: { kind: "num", int: true, min: 1 },
  timeoutMs: { kind: "num", int: true, min: 1 },
  maxCallsPerSession: { kind: "num", int: true, min: 0 },
  cacheEntries: { kind: "num", int: true, min: 1 },
  minAcceptedRatio: { kind: "num", min: 0 },
  failClosedOnQuoteMismatch: { kind: "bool" },
  verifyExitCode: { kind: "bool" },
  redactSecrets: { kind: "bool" },
};

const ECONOMICS_SPEC: SectionSpec = {
  remainingRequestScale: { kind: "num", min: 0 },
  remainingRequestStddevK: { kind: "num", min: 0 },
  windowReserveTokens: { kind: "num", int: true, min: 0 },
  firstCompactionRequestScale: { kind: "num", min: 0 },
  subsequentCompactionMargin: { kind: "num", min: 0 },
  minimumRequestsSinceCompaction: { kind: "num", int: true, min: 0 },
};

const ONLINE_COMPACT_SPEC: SectionSpec = {
  respectPricingCliffs: { kind: "bool" },
  tokenPressureThreshold: { kind: "num", int: true, min: 1 },
  warnRatio: { kind: "num", min: 0 },
  keepRecentTokens: { kind: "num", int: true, min: 1 },
  outputReserveTokens: { kind: "num", int: true, min: 0 },
  compactOnSubtaskBoundary: { kind: "bool" },
  maxCompactionsPerSession: { kind: "num", int: true, min: 0 },
};

const MISSION_BRIDGE_SPEC: SectionSpec = {
  enabled: { kind: "bool" },
  fixPlanMaxBytes: { kind: "num", int: true, min: 1024 },
  traces: { kind: "bool" },
  traceMaxBytes: { kind: "num", int: true, min: 4096 },
  traceDir: { kind: "str" },
  trail: { kind: "bool" },
};

function checkKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, where: string, errors: string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) errors.push(`unknown key ${where}${key}`);
  }
}

function applySection(
  spec: SectionSpec,
  obj: Record<string, unknown>,
  target: Record<string, unknown>,
  where: string,
  errors: string[],
): void {
  for (const [key, value] of Object.entries(obj)) {
    const field = spec[key];
    if (!field) {
      errors.push(`unknown key ${where}${key}`);
      continue;
    }
    if (FORBIDDEN_KEYS.has(key)) {
      errors.push(`forbidden key ${where}${key}`);
      continue;
    }
    if (field.kind === "bool") {
      if (typeof value !== "boolean") errors.push(`${where}${key} must be boolean`);
      else target[key] = value;
    } else if (field.kind === "num") {
      const min = field.min ?? 0;
      if (typeof value !== "number" || !Number.isFinite(value) || value < min || (field.int && !Number.isSafeInteger(value))) {
        errors.push(`${where}${key} must be a ${field.int ? "safe integer" : "finite number"} >= ${min}`);
      } else {
        target[key] = value;
      }
    } else {
      if (typeof value !== "string" || (field.nonEmpty && value.trim() === "")) {
        errors.push(`${where}${key} must be a non-empty string`);
      } else {
        target[key] = field.nonEmpty ? value.trim() : value;
      }
    }
  }
}

function applyObjectSection(
  spec: SectionSpec,
  value: unknown,
  target: Record<string, unknown>,
  where: string,
  errors: string[],
): void {
  if (!isObj(value)) {
    errors.push(`${where} must be an object`);
    return;
  }
  applySection(spec, value, target, `${where}.`, errors);
}

export function parseSolPiConfig(raw: unknown, file = "sol-pi.json"): { config: SolPiConfig; errors: string[] } {
  const cfg = cloneDefaults();
  const errors: string[] = [];
  if (!isObj(raw)) {
    return { config: cfg, errors: ["root must be a JSON object"] };
  }
  checkKeys(raw, UPSTREAM_TOP_KEYS, "", errors);
  if (raw.version !== 1) errors.push(`${file}: version must be 1`);

  const FLAG_MAP: [string, "actionFusionConfig" | "observationPackConfig" | "evidencePreservingReducerConfig" | "onlineContextCompactConfig"][] = [
    ["actionFusion", "actionFusionConfig"],
    ["observationPack", "observationPackConfig"],
    ["evidencePreservingReducer", "evidencePreservingReducerConfig"],
    ["onlineContextCompact", "onlineContextCompactConfig"],
  ];
  for (const [flag, section] of FLAG_MAP) {
    const value = raw[flag];
    if (value === undefined) continue;
    if (typeof value !== "boolean") errors.push(`${flag} must be boolean`);
    else cfg[section].enabled = value;
  }

  const ratio = raw.cacheWriteReadRatio;
  if (ratio !== undefined) {
    if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio < 0) {
      errors.push("cacheWriteReadRatio must be a finite non-negative number");
    } else {
      cfg.cacheWriteReadRatio = ratio;
    }
  }

  const ep = cfg.evidencePreservingReducerConfig;
  const provider = raw.evidencePreservingReducerProvider;
  if (provider !== undefined) {
    if (typeof provider !== "string" || provider.trim() === "") errors.push("evidencePreservingReducerProvider must be a non-empty string");
    else ep.provider = provider.trim();
  }
  const model = raw.evidencePreservingReducerModel;
  if (model !== undefined) {
    if (typeof model !== "string" || model.trim() === "") errors.push("evidencePreservingReducerModel must be a non-empty string");
    else ep.model = model.trim();
  }

  if (raw.pi !== undefined) {
    if (!isObj(raw.pi)) {
      errors.push("pi must be an object");
    } else {
      const piNs = raw.pi;
      checkKeys(piNs, PI_KEYS, "pi.", errors);
      if (piNs.ref !== undefined && typeof piNs.ref !== "string") errors.push("pi.ref must be a string");
      if (piNs.pricingCliffAdvisory !== undefined) {
        if (typeof piNs.pricingCliffAdvisory !== "boolean") errors.push("pi.pricingCliffAdvisory must be boolean");
        else cfg.pricingCliffAdvisoryConfig.enabled = piNs.pricingCliffAdvisory;
      }
      if (piNs.actionFusion !== undefined) {
        if (!isObj(piNs.actionFusion)) {
          errors.push("pi.actionFusion must be an object");
        } else {
          const { defaultValidators, thenRun, ...rest } = piNs.actionFusion;
          applySection(ACTION_FUSION_SPEC, rest, cfg.actionFusionConfig as unknown as Record<string, unknown>, "pi.actionFusion.", errors);
          if (defaultValidators !== undefined) {
            if (!isObj(defaultValidators)) {
              errors.push("pi.actionFusion.defaultValidators must be an object");
            } else {
              const map: Record<string, string> = { ...cfg.actionFusionConfig.defaultValidators };
              for (const [ext, command] of Object.entries(defaultValidators)) {
                if (!ext.startsWith(".")) errors.push(`pi.actionFusion.defaultValidators: key must start with '.': ${ext}`);
                else if (FORBIDDEN_KEYS.has(ext)) errors.push(`pi.actionFusion.defaultValidators: forbidden key ${ext}`);
                else if (typeof command !== "string" || command.trim() === "") {
                  errors.push(`pi.actionFusion.defaultValidators.${ext} must be a non-empty string`);
                } else map[ext] = command;
              }
              cfg.actionFusionConfig.defaultValidators = map;
            }
          }
          if (thenRun !== undefined) {
            applyObjectSection(THEN_RUN_SPEC, thenRun, cfg.actionFusionConfig.thenRun as unknown as Record<string, unknown>, "pi.actionFusion.thenRun", errors);
          }
        }
      }
      if (piNs.observationPack !== undefined) {
        applyObjectSection(OBSERVATION_PACK_SPEC, piNs.observationPack, cfg.observationPackConfig as unknown as Record<string, unknown>, "pi.observationPack", errors);
      }
      if (piNs.evidencePreservingReducer !== undefined) {
        applyObjectSection(REDUCER_SPEC, piNs.evidencePreservingReducer, ep as unknown as Record<string, unknown>, "pi.evidencePreservingReducer", errors);
      }
      if (piNs.onlineContextCompact !== undefined) {
        if (!isObj(piNs.onlineContextCompact)) {
          errors.push("pi.onlineContextCompact must be an object");
        } else {
          const { economics, ...rest } = piNs.onlineContextCompact;
          applySection(ONLINE_COMPACT_SPEC, rest, cfg.onlineContextCompactConfig as unknown as Record<string, unknown>, "pi.onlineContextCompact.", errors);
          if (economics !== undefined) {
            applyObjectSection(ECONOMICS_SPEC, economics, cfg.onlineContextCompactConfig.economics as unknown as Record<string, unknown>, "pi.onlineContextCompact.economics", errors);
          }
        }
      }
      if (piNs.missionBridge !== undefined) {
        applyObjectSection(MISSION_BRIDGE_SPEC, piNs.missionBridge, cfg.missionBridgeConfig as unknown as Record<string, unknown>, "pi.missionBridge", errors);
      }
    }
  }
  return { config: cfg, errors };
}

let cachedDefaultSolPiConfig: { path: string; mtimeNs: bigint; size: bigint; config: SolPiConfig } | undefined;

export function loadSolPiConfig(file?: string, onWarn: (msg: string) => void = warnOnce): SolPiConfig {
  const target = file ?? defaultConfigPath();
  const canUseCache = file === undefined && onWarn === warnOnce;
  if (canUseCache && cachedDefaultSolPiConfig?.path === target) {
    const st = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
    if (st && cachedDefaultSolPiConfig.mtimeNs === st.mtimeNs && cachedDefaultSolPiConfig.size === st.size) {
      return structuredClone(cachedDefaultSolPiConfig.config);
    }
  }
  let text: string;
  let loadedStat: fs.BigIntStats | undefined;
  try {
    const fd = fs.openSync(target, "r");
    try {
      if (canUseCache) loadedStat = fs.fstatSync(fd, { bigint: true });
      text = fs.readFileSync(fd, "utf-8");
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") onWarn(`cannot load ${target}: ${err.message}; using defaults`);
    return cloneDefaults();
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    onWarn(`cannot parse ${target}: ${(e as Error).message}; using defaults`);
    return cloneDefaults();
  }
  const { config, errors } = parseSolPiConfig(raw, target);
  if (errors.length > 0) {
    onWarn(`invalid config ${target}: ${errors.join("; ")}; using defaults`);
    return cloneDefaults();
  }
  if (canUseCache && loadedStat) {
    cachedDefaultSolPiConfig = {
      path: target,
      mtimeNs: loadedStat.mtimeNs,
      size: loadedStat.size,
      config: structuredClone(config),
    };
  }
  return config;
}

const EDIT_TOOLS = new Set(["edit", "write", "ast_edit"]);

export function isEditTool(name: string): boolean {
  return EDIT_TOOLS.has(name);
}

const SEGMENT_SPLIT = /&&|\|\||[;|\n]/;
const SEGMENT_PREFIX = String.raw`^[\s({!]*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*|sudo|time|env|command|nice|nohup|exec)\s+)*`;
const BUILD_TARGET = String.raw`(?:go\s+(?:test|build|vet)|cargo\s+(?:test|build|check|clippy)|make|npm\s+(?:test|run)|bun\s+test|pytest|nix\s+build|nix-build|ctest|cmake\s+--build)(?:\s|$)`;
const BUILD_SEGMENT = new RegExp(SEGMENT_PREFIX + BUILD_TARGET);

export function isBuildOrTestCommand(command: string): boolean {
  return command.split(SEGMENT_SPLIT).some((seg) => BUILD_SEGMENT.test(seg));
}

export const DIAGNOSTIC_COMMAND =
  /(?:^|[;&|()\s])(?:lake\s+build|lake\s+env\s+lean|lean|coq|cargo(?:\s+(?:build|test|check))?|rustc|zig\s+build|pytest|python(?:3)?\s+-m\s+(?:pytest|unittest|py_compile)|ruff|mypy|ctest|cmake\s+--build|ninja|make|npm\s+test|pnpm\s+test|yarn\s+test|bun\s+test|vitest|jest|tsc|eslint|go\s+(?:test|build|vet)|gradle|mvn|bazel\s+test)(?:\s|$)/i;

export function verifyQuotesInRawLog(quotes: string[], rawLog: string): boolean {
  return quotes.every((q) => q.trim().length > 0 && rawLog.includes(q));
}

export interface CompactionAdvice {
  level: "ok" | "warn" | "exceeded";
  cliff: number;
  inputTokens: number;
  shouldCompact: boolean;
  autoApply: false;
  message: string;
}

let cliffCatalog: ModelCatalogData | null | undefined;
export function setPricingCliffCatalog(c: ModelCatalogData | null | undefined): void {
  cliffCatalog = c;
}

export function pricingCliffFor(modelId: string, config: SolPiConfig = loadSolPiConfig()): number {
  const c = config?.onlineContextCompactConfig;
  if (c?.respectPricingCliffs) {
    if (cliffCatalog === undefined) cliffCatalog = loadModelCatalog(MODULE_DIR);
    const t = lookupCompactionThreshold(cliffCatalog, modelId);
    if (t !== undefined) return t;
  }
  const fallback = c?.tokenPressureThreshold;
  return typeof fallback === "number" && Number.isFinite(fallback) && fallback > 0
    ? fallback
    : DEFAULT_CONFIG.onlineContextCompactConfig.tokenPressureThreshold;
}

export function effectiveCacheWriteReadRatio(
  baseRatio: number,
  cacheWrite1hTokens?: number,
): number {
  const safeBase =
    typeof baseRatio === "number" && Number.isFinite(baseRatio) && baseRatio >= 0
      ? baseRatio
      : DEFAULT_CONFIG.cacheWriteReadRatio;
  if (safeBase === 0) return 0;
  const has1h =
    typeof cacheWrite1hTokens === "number" && Number.isFinite(cacheWrite1hTokens) && cacheWrite1hTokens > 0;
  return has1h ? Math.max(safeBase, 20.0) : safeBase;
}

const DATED_SUFFIX_RE = /[-@]\d{6,8}$/;
const slug = (id: string) => (id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id).trim().toLowerCase().replace(/\./g, "-");

function lookupCatalogPricing(cat: ModelCatalogData | null | undefined, modelId: string): Record<string, unknown> | undefined {
  if (!cat || !isObj(cat.models) || typeof modelId !== "string" || !modelId.trim()) return undefined;
  const models = cat.models as Record<string, unknown>;
  const direct = models[modelId];
  if (isObj(direct) && isObj(direct.pricing)) return direct.pricing;
  const want = slug(modelId);
  const base = want.replace(DATED_SUFFIX_RE, "");
  let fb: Record<string, unknown> | undefined;
  for (const [k, e] of Object.entries(models)) {
    if (!isObj(e) || !isObj(e.pricing)) continue;
    const m = typeof e.model_id === "string" ? slug(e.model_id) : "";
    const ks = slug(k);
    if (m === want || ks === want) return e.pricing;
    if (base !== want && !fb && (m === base || ks === base)) fb = e.pricing;
  }
  return fb;
}

export function catalogCacheWriteReadRatio(modelId: string, fallbackRatio?: number, cacheWrite1hTokens?: number): number {
  if (cliffCatalog === undefined) cliffCatalog = loadModelCatalog(MODULE_DIR);
  const p = lookupCatalogPricing(cliffCatalog, modelId);
  const r = p?.cache_read_per_1m;
  const w = p?.cache_write_per_1m;
  const w1h = p?.cache_write_1h_per_1m;
  const has1h = typeof cacheWrite1hTokens === "number" && Number.isFinite(cacheWrite1hTokens) && cacheWrite1hTokens > 0;
  if (typeof r === "number" && Number.isFinite(r) && r > 0) {
    if (has1h && typeof w1h === "number" && Number.isFinite(w1h) && w1h >= 0) return w1h / r;
    if (typeof w === "number" && Number.isFinite(w) && w >= 0) return effectiveCacheWriteReadRatio(w / r, cacheWrite1hTokens);
  }
  return effectiveCacheWriteReadRatio(fallbackRatio ?? DEFAULT_CONFIG.cacheWriteReadRatio, cacheWrite1hTokens);
}

export function cacheBreakEvenVisits(w: number, r: number, storageTermRatio = 0): number {
  if (
    typeof w !== "number" || typeof r !== "number" || typeof storageTermRatio !== "number" ||
    !Number.isFinite(w) || !Number.isFinite(r) || !Number.isFinite(storageTermRatio) ||
    r < 0 || r >= 1 || w < r || storageTermRatio < 0
  ) return 0;
  return (w - r + storageTermRatio) / (1 - r);
}

export interface CompactionBreakEvenParams {
  currentContextTokens: number;
  compactedContextTokens: number;
  writeMultiplier: number;
  readMultiplier: number;
  reReadTaxTokens?: number;
  uncompactedCliffMultiplier?: number;
}

export function compactionBreakEvenTurns(p: CompactionBreakEvenParams): number {
  const { currentContextTokens: c, compactedContextTokens: cp, writeMultiplier: w, readMultiplier: r } = p;
  const rr = p.reReadTaxTokens ?? 0;
  const cm = p.uncompactedCliffMultiplier ?? 1;
  if (![c, cp, w, r, rr, cm].every(Number.isFinite) || c <= 0 || cp < 0 || w < 0 || r <= 0 || rr < 0 || cm < 1) return Infinity;
  const save = r * (cm * c - cp);
  if (save <= 0) return Infinity;
  const up = (w - r) * cp + rr;
  return up <= 0 ? 1 : Math.max(1, up / save);
}

export function evaluateOnlineCompaction(
  inputTokens: number,
  modelId: string,
  cacheWriteReadRatio?: number,
  config: SolPiConfig = loadSolPiConfig(),
): CompactionAdvice {
  const safeInputTokens =
    typeof inputTokens === "number" && Number.isFinite(inputTokens) && inputTokens >= 0 ? inputTokens : 0;
  const rawRatio = cacheWriteReadRatio ?? config?.cacheWriteReadRatio;
  const ratio =
    typeof rawRatio === "number" && Number.isFinite(rawRatio) && rawRatio >= 0
      ? rawRatio
      : DEFAULT_CONFIG.cacheWriteReadRatio;
  const cliff = pricingCliffFor(modelId, config);
  const rawWarnRatio = config?.onlineContextCompactConfig?.warnRatio;
  const warnRatio =
    typeof rawWarnRatio === "number" && Number.isFinite(rawWarnRatio) && rawWarnRatio > 0 && rawWarnRatio <= 1
      ? rawWarnRatio
      : DEFAULT_CONFIG.onlineContextCompactConfig.warnRatio;
  const warnAt = cliff * warnRatio;
  const base = { cliff, inputTokens: safeInputTokens, autoApply: false as const };
  if (safeInputTokens >= cliff) {
    return {
      ...base,
      level: "exceeded",
      shouldCompact: true,
      message: `Pricing Cliff reached for ${modelId}: ${safeInputTokens} >= ${cliff} tokens. Cache write costs ${ratio}x a cache read; recommend compacting (/compact) at the next subtask boundary.`,
    };
  }
  if (safeInputTokens >= warnAt) {
    return {
      ...base,
      level: "warn",
      shouldCompact: false,
      message: `Approaching Pricing Cliff for ${modelId}: ${safeInputTokens}/${cliff} tokens (cache write ${ratio}x read). Plan a compaction before crossing.`,
    };
  }
  return {
    ...base,
    level: "ok",
    shouldCompact: false,
    message: `Context ${safeInputTokens}/${cliff} tokens for ${modelId}.`,
  };
}

export function extractWrittenPath(input: Record<string, unknown> | undefined): string | null {
  if (!input) return null;
  const p = input.path ?? input.file_path;
  return typeof p === "string" && p ? p : null;
}

export function extractWrittenPaths(input: Record<string, unknown> | undefined): string[] {
  const out: string[] = [];
  const one = extractWrittenPath(input);
  if (one) out.push(one);
  const many = input?.paths;
  if (Array.isArray(many)) for (const p of many) if (typeof p === "string" && p) out.push(p);
  return out;
}

export const USD_MICRODOLLARS = 1_000_000n;
export const USD_NANODOLLARS = 1_000_000_000n;
export const TOKENS_PER_MILLION = 1_000_000n;
const BPS_ONE = 10_000n;
const DECIMAL_RE = /^\+?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

function parseDecimalScaledBigInt(raw: number | string | undefined, scaleDigits: number): bigint {
  if (raw === undefined || raw === null) return 0n;
  let s: string;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return 0n;
    s = raw.toString();
  } else if (typeof raw === "string") {
    s = raw.trim();
    if (!s || s.startsWith("-")) return 0n;
  } else {
    return 0n;
  }
  const m = DECIMAL_RE.exec(s);
  if (!m) return 0n;
  const intPart = m[1] ?? "";
  const fracPart = m[2] ?? "";
  if (!intPart && !fracPart) return 0n;
  const expVal = m[3] ? Number.parseInt(m[3], 10) : 0;
  if (!Number.isSafeInteger(expVal)) return 0n;
  const digits = intPart + fracPart;
  const shift = expVal - fracPart.length + scaleDigits;
  if (shift >= 0) {
    if (shift > 32) return 0n;
    return BigInt(digits + "0".repeat(shift));
  }
  const cut = digits.length + shift;
  if (cut < 0) return 0n;
  const kept = cut === 0 ? "0" : digits.slice(0, cut);
  const nextDigit = digits[cut] ?? "0";
  const base = BigInt(kept);
  return nextDigit >= "5" ? base + 1n : base;
}

const COST_DENOM = TOKENS_PER_MILLION * BPS_ONE;

export function roundDivBigIntHalfEven(numerator: bigint, denominator: bigint): bigint {
  if (numerator <= 0n || denominator <= 0n) return 0n;
  const q = numerator / denominator;
  const twiceR = (numerator % denominator) * 2n;
  return twiceR > denominator || (twiceR === denominator && (q & 1n) === 1n) ? q + 1n : q;
}

const roundDivBigInt = roundDivBigIntHalfEven;

export function allocateNanoLargestRemainder(totalNano: bigint, weights: readonly (bigint | number)[]): bigint[] {
  const n = weights.length;
  if (n === 0) return [];
  if (totalNano <= 0n) return new Array<bigint>(n).fill(0n);
  const hasFrac = weights.some((w) => typeof w === "number" && Number.isFinite(w) && w > 0 && !Number.isInteger(w));
  const scaled = new Array<bigint>(n);
  let sum = 0n;
  for (let i = 0; i < n; i++) {
    const w = weights[i];
    const v =
      typeof w === "bigint"
        ? w > 0n ? (hasFrac ? w * USD_NANODOLLARS : w) : 0n
        : typeof w === "number" && Number.isFinite(w) && w > 0
          ? (hasFrac ? parseDecimalScaledBigInt(w, 9) : BigInt(Math.trunc(w)))
          : 0n;
    scaled[i] = v;
    sum += v;
  }
  if (sum <= 0n) return new Array<bigint>(n).fill(0n);
  const alloc = new Array<bigint>(n);
  const rems = new Array<bigint>(n);
  let assigned = 0n;
  for (let i = 0; i < n; i++) {
    const prod = totalNano * scaled[i];
    alloc[i] = prod / sum;
    rems[i] = prod % sum;
    assigned += alloc[i];
  }
  const leftover = Number(totalNano - assigned);
  if (leftover > 0) {
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => (rems[b] > rems[a] ? 1 : rems[b] < rems[a] ? -1 : a - b));
    for (let k = 0; k < leftover && k < n; k++) alloc[order[k]] += 1n;
  }
  return alloc;
}

/**
 * Convert a USD-per-1M-tokens rate into integer nanodollars per 1M tokens without float drift.
 */
export function parseRatePer1MTokensNano(rateUsdPer1M: number | string | undefined): bigint {
  return parseDecimalScaledBigInt(rateUsdPer1M, 9);
}

export function nanodollarsToMicros(nano: bigint): bigint {
  return roundDivBigInt(nano, 1_000n);
}

export function nanodollarsToUsd(nano: bigint): number {
  return Number(nano) / 1_000_000_000;
}

export function formatUsdFromNano(nano: bigint, decimals = 6): string {
  const safeDecimals = Number.isInteger(decimals) && decimals >= 0 && decimals <= 9 ? decimals : 6;
  const safeNano = nano > 0n ? nano : 0n;
  const scale = 10n ** BigInt(9 - safeDecimals);
  const rounded = roundDivBigInt(safeNano, scale);
  const divisor = 10n ** BigInt(safeDecimals);
  const whole = rounded / divisor;
  if (safeDecimals === 0) return `$${whole}`;
  const frac = (rounded % divisor).toString().padStart(safeDecimals, "0");
  return `$${whole}.${frac}`;
}

export interface PricingRatesInput {
  inputPer1m?: number | string;
  outputPer1m?: number | string;
  cacheReadPer1m?: number | string;
  cacheWritePer1m?: number | string;
  cacheWrite5mPer1m?: number | string;
  cacheWrite1hPer1m?: number | string;
  longContextThreshold?: number;
  longContextInputMultiplier?: number;
  longContextOutputMultiplier?: number;
  longContextCacheReadMultiplier?: number;
  longContextCacheWriteMultiplier?: number;
}

export interface PricingRatesNano {
  inputPer1mNano: bigint;
  outputPer1mNano: bigint;
  cacheReadPer1mNano: bigint;
  cacheWrite5mPer1mNano: bigint;
  cacheWrite1hPer1mNano: bigint;
  longContextThreshold?: number;
  longContextInputMultiplierBps?: bigint;
  longContextOutputMultiplierBps?: bigint;
  longContextCacheReadMultiplierBps?: bigint;
  longContextCacheWriteMultiplierBps?: bigint;
}

function multiplierToBps(mult: number | undefined): bigint {
  if (typeof mult !== "number" || !Number.isFinite(mult) || mult <= 0) return BPS_ONE;
  const parsed = parseDecimalScaledBigInt(mult, 4);
  return parsed > 0n ? parsed : BPS_ONE;
}

export function ratesPer1MToNano(rates: PricingRatesInput): PricingRatesNano {
  const inputPer1mNano = parseRatePer1MTokensNano(rates.inputPer1m);
  const outputPer1mNano = parseRatePer1MTokensNano(rates.outputPer1m);
  const cacheReadPer1mNano = parseRatePer1MTokensNano(rates.cacheReadPer1m);
  const cacheWrite5mPer1mNano =
    rates.cacheWrite5mPer1m !== undefined
      ? parseRatePer1MTokensNano(rates.cacheWrite5mPer1m)
      : parseRatePer1MTokensNano(rates.cacheWritePer1m);
  const cacheWrite1hPer1mNano =
    rates.cacheWrite1hPer1m !== undefined
      ? parseRatePer1MTokensNano(rates.cacheWrite1hPer1m)
      : cacheWrite5mPer1mNano > 0n
        ? inputPer1mNano * 2n
        : 0n;
  const threshold =
    typeof rates.longContextThreshold === "number" &&
    Number.isFinite(rates.longContextThreshold) &&
    rates.longContextThreshold > 0
      ? Math.trunc(rates.longContextThreshold)
      : undefined;
  return {
    inputPer1mNano,
    outputPer1mNano,
    cacheReadPer1mNano,
    cacheWrite5mPer1mNano,
    cacheWrite1hPer1mNano,
    ...(threshold !== undefined
      ? {
          longContextThreshold: threshold,
          longContextInputMultiplierBps: multiplierToBps(rates.longContextInputMultiplier),
          longContextOutputMultiplierBps: multiplierToBps(rates.longContextOutputMultiplier),
          longContextCacheReadMultiplierBps: multiplierToBps(rates.longContextCacheReadMultiplier),
          longContextCacheWriteMultiplierBps: multiplierToBps(rates.longContextCacheWriteMultiplier),
        }
      : {}),
  };
}

export interface TurnCostBreakdown {
  inputNano: bigint;
  outputNano: bigint;
  cacheReadNano: bigint;
  cacheWrite5mNano: bigint;
  cacheWrite1hNano: bigint;
  totalNano: bigint;
  totalMicros: bigint;
  totalUsd: number;
  longContextApplied: boolean;
  contextTokens: number;
  normalizedUsage: NormalizedTurnUsage;
}

const tokNum = (t: number, r: bigint, m: bigint): bigint => (t > 0 && r > 0n && m > 0n ? BigInt(t) * r * m : 0n);

function computeTurnNums(usage: TurnUsage | undefined, rates: PricingRatesNano, opts?: { inputSemantics?: InputTokenSemantics }) {
  const norm = normalizeTurnUsage(usage, opts?.inputSemantics ?? "exclusive");
  const lc = Boolean(rates.longContextThreshold && rates.longContextThreshold > 0 && norm.totalContextTokens > rates.longContextThreshold);
  const im = lc ? (rates.longContextInputMultiplierBps ?? BPS_ONE) : BPS_ONE;
  const om = lc ? (rates.longContextOutputMultiplierBps ?? BPS_ONE) : BPS_ONE;
  const rm = lc ? (rates.longContextCacheReadMultiplierBps ?? BPS_ONE) : BPS_ONE;
  const wm = lc ? (rates.longContextCacheWriteMultiplierBps ?? BPS_ONE) : BPS_ONE;
  return {
    norm, lc,
    nums: [
      tokNum(norm.uncachedInputTokens, rates.inputPer1mNano, im),
      tokNum(norm.outputTokens, rates.outputPer1mNano, om),
      tokNum(norm.cacheReadTokens, rates.cacheReadPer1mNano, rm),
      tokNum(norm.cacheWrite5mTokens, rates.cacheWrite5mPer1mNano, wm),
      tokNum(norm.cacheWrite1hTokens, rates.cacheWrite1hPer1mNano, wm),
    ] as [bigint, bigint, bigint, bigint, bigint],
  };
}

function numsToBreakdown(norm: NormalizedTurnUsage, lc: boolean, nums: readonly [bigint, bigint, bigint, bigint, bigint]): TurnCostBreakdown {
  const inputNano = roundDivBigIntHalfEven(nums[0], COST_DENOM);
  const outputNano = roundDivBigIntHalfEven(nums[1], COST_DENOM);
  const cacheReadNano = roundDivBigIntHalfEven(nums[2], COST_DENOM);
  const cacheWrite5mNano = roundDivBigIntHalfEven(nums[3], COST_DENOM);
  const cacheWrite1hNano = roundDivBigIntHalfEven(nums[4], COST_DENOM);
  const totalNano = inputNano + outputNano + cacheReadNano + cacheWrite5mNano + cacheWrite1hNano;
  return {
    inputNano, outputNano, cacheReadNano, cacheWrite5mNano, cacheWrite1hNano, totalNano,
    totalMicros: nanodollarsToMicros(totalNano), totalUsd: nanodollarsToUsd(totalNano),
    longContextApplied: lc, contextTokens: norm.totalContextTokens, normalizedUsage: norm,
  };
}

export function computeTurnCostNano(
  usage: TurnUsage | undefined,
  rates: PricingRatesNano,
  opts?: { inputSemantics?: InputTokenSemantics },
): TurnCostBreakdown {
  const { norm, lc, nums } = computeTurnNums(usage, rates, opts);
  return numsToBreakdown(norm, lc, nums);
}

export interface PricingLedgerSnapshot {
  turnCount: number;
  longContextTurns: number;
  uncachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  inputNano: bigint;
  outputNano: bigint;
  cacheReadNano: bigint;
  cacheWrite5mNano: bigint;
  cacheWrite1hNano: bigint;
  totalNano: bigint;
  totalMicros: bigint;
  totalUsd: number;
  totalUsdFormatted: string;
  cacheHitRatePct: number;
}

/** Exact unrounded BigInt numerator ledger (scale `1e-19` USD); defers Banker's rounding to `snapshot()`. */
export class PricingLedger {
  private turns = 0;
  private longCtxTurns = 0;
  private tok: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0];
  private nums: [bigint, bigint, bigint, bigint, bigint] = [0n, 0n, 0n, 0n, 0n];

  recordTurn(usage: TurnUsage | undefined, rates: PricingRatesNano, opts?: { inputSemantics?: InputTokenSemantics }): TurnCostBreakdown {
    const { norm, lc, nums } = computeTurnNums(usage, rates, opts);
    this.turns += 1;
    if (lc) this.longCtxTurns += 1;
    this.tok[0] += norm.uncachedInputTokens;
    this.tok[1] += norm.outputTokens;
    this.tok[2] += norm.reasoningOutputTokens;
    this.tok[3] += norm.cacheReadTokens;
    this.tok[4] += norm.cacheWrite5mTokens;
    this.tok[5] += norm.cacheWrite1hTokens;
    for (let i = 0; i < 5; i++) this.nums[i] += nums[i];
    return numsToBreakdown(norm, lc, nums);
  }

  snapshot(): PricingLedgerSnapshot {
    const inputNano = roundDivBigIntHalfEven(this.nums[0], COST_DENOM);
    const outputNano = roundDivBigIntHalfEven(this.nums[1], COST_DENOM);
    const cacheReadNano = roundDivBigIntHalfEven(this.nums[2], COST_DENOM);
    const cacheWrite5mNano = roundDivBigIntHalfEven(this.nums[3], COST_DENOM);
    const cacheWrite1hNano = roundDivBigIntHalfEven(this.nums[4], COST_DENOM);
    const totalNano = inputNano + outputNano + cacheReadNano + cacheWrite5mNano + cacheWrite1hNano;
    const totalInput = this.tok[0] + this.tok[3] + this.tok[4] + this.tok[5];
    return {
      turnCount: this.turns, longContextTurns: this.longCtxTurns,
      uncachedInputTokens: this.tok[0], outputTokens: this.tok[1], reasoningOutputTokens: this.tok[2],
      cacheReadTokens: this.tok[3], cacheWrite5mTokens: this.tok[4], cacheWrite1hTokens: this.tok[5],
      inputNano, outputNano, cacheReadNano, cacheWrite5mNano, cacheWrite1hNano, totalNano,
      totalMicros: nanodollarsToMicros(totalNano), totalUsd: nanodollarsToUsd(totalNano),
      totalUsdFormatted: formatUsdFromNano(totalNano),
      cacheHitRatePct: totalInput > 0 ? Math.round((this.tok[3] / totalInput) * 100) : 0,
    };
  }

  reset(): void {
    this.turns = 0;
    this.longCtxTurns = 0;
    this.tok = [0, 0, 0, 0, 0, 0];
    this.nums = [0n, 0n, 0n, 0n, 0n];
  }
}

export function formatGenAiUsageAttributes(
  usage: TurnUsage | undefined,
  opts?: {
    conversationId?: string;
    model?: string;
    responseModel?: string;
    provider?: string;
    operationName?: string;
    costBreakdown?: TurnCostBreakdown;
    inputSemantics?: InputTokenSemantics;
  },
): Record<string, string | number> {
  const norm = opts?.costBreakdown?.normalizedUsage ?? normalizeTurnUsage(usage, opts?.inputSemantics ?? "exclusive");
  const attrs: Record<string, string | number> = {
    "gen_ai.operation.name": opts?.operationName ?? "chat",
    "gen_ai.usage.input_tokens": norm.uncachedInputTokens,
    "gen_ai.usage.output_tokens": norm.outputTokens,
    "gen_ai.usage.reasoning.output_tokens": norm.reasoningOutputTokens,
    "gen_ai.usage.cache_read.input_tokens": norm.cacheReadTokens,
    "gen_ai.usage.cache_creation.input_tokens": norm.cacheWriteTokens,
  };
  if (norm.cacheWrite5mTokens > 0) attrs["gen_ai.usage.cache_creation.ephemeral_5m_input_tokens"] = norm.cacheWrite5mTokens;
  if (norm.cacheWrite1hTokens > 0) attrs["gen_ai.usage.cache_creation.ephemeral_1h_input_tokens"] = norm.cacheWrite1hTokens;
  if (opts?.conversationId) attrs["gen_ai.conversation.id"] = opts.conversationId;
  if (opts?.model) {
    attrs["gen_ai.request.model"] = opts.model;
    attrs["gen_ai.response.model"] = opts.responseModel ?? opts.model;
  } else if (opts?.responseModel) {
    attrs["gen_ai.response.model"] = opts.responseModel;
  }
  if (opts?.provider) {
    attrs["gen_ai.provider.name"] = opts.provider;
    attrs["gen_ai.system"] = opts.provider;
  }
  if (opts?.costBreakdown) {
    attrs["gen_ai.usage.cost.amount"] = opts.costBreakdown.totalUsd;
    attrs["gen_ai.usage.cost_usd"] = opts.costBreakdown.totalUsd;
  }
  return attrs;
}

export interface CacheCompactionBreakEvenAdvice {
  breakEvenVisits: number;
  expectedRemainingVisits: number;
  worthInvalidatingCache: boolean;
  writeReadRatio: number;
}

export function evaluateCacheInvalidationBreakEven(params: {
  writeMultiplier: number;
  readMultiplier: number;
  expectedRemainingVisits: number;
  cacheWrite1hTokens?: number;
  storageTermRatio?: number;
}): CacheCompactionBreakEvenAdvice {
  const safeRemaining =
    typeof params.expectedRemainingVisits === "number" &&
    Number.isFinite(params.expectedRemainingVisits) &&
    params.expectedRemainingVisits >= 0
      ? params.expectedRemainingVisits
      : 0;
  const breakEvenVisits = cacheBreakEvenVisits(
    params.writeMultiplier,
    params.readMultiplier,
    params.storageTermRatio ?? 0,
  );
  const baseRatio =
    typeof params.readMultiplier === "number" &&
    Number.isFinite(params.readMultiplier) &&
    params.readMultiplier > 0 &&
    typeof params.writeMultiplier === "number" &&
    Number.isFinite(params.writeMultiplier) &&
    params.writeMultiplier >= 0
      ? params.writeMultiplier / params.readMultiplier
      : DEFAULT_CONFIG.cacheWriteReadRatio;
  const writeReadRatio = effectiveCacheWriteReadRatio(baseRatio, params.cacheWrite1hTokens);
  const worthInvalidatingCache =
    breakEvenVisits === 0 ? safeRemaining > 0 : safeRemaining >= breakEvenVisits;
  return {
    breakEvenVisits,
    expectedRemainingVisits: safeRemaining,
    worthInvalidatingCache,
    writeReadRatio,
  };
}
