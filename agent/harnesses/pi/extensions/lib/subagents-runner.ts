import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  discoverAgents,
  mapToolNames,
  resolveModelTier,
  toChildCliModelArg,
  type AgentConfig,
} from "./agent-discovery-core";
import {
  ROLE_DEFINITIONS,
  clampThinkingForModel,
  computeJitteredBackoffMs,
  getOllamaHealthSnapshot,
  isOllamaModelReady,
  isValidRoleRef,
  loadModelRoutingJson,
  parseRetryAfterMs,
  resolveModelCapabilities,
  resolveRoleCandidateChain,
  sharedCircuitBreaker,
  type ThinkingLevel,
} from "./model-roles-core";
import { loadVerifiedModels, pickVerified } from "./verified-models";


export type AgentCategory = "coding" | "research" | "benchmark" | "testing" | "debugging" | "review" | "general";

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
export const MAX_AGGREGATE_PARALLEL_CHARS = 128 * 1024;

/**
 * Subagent recursion depth cap (max 2).
 * The interactive session is depth 0; each spawn passes `PI_SUBAGENT_DEPTH=<parent+1>`
 * to the child. A spawn that would create depth > cap is refused.
 */
export const MAX_SUBAGENT_RECURSION_DEPTH = 2;

export type SubagentDepthCheck = { ok: true; currentDepth: number; childDepth: number } | { ok: false; error: string };

export function checkSubagentSpawnDepth(
  env: Record<string, string | undefined>,
  maxDepth = MAX_SUBAGENT_RECURSION_DEPTH,
): SubagentDepthCheck {
  const raw = (env.PI_SUBAGENT_DEPTH ?? "").trim();
  let currentDepth: number;
  if (raw !== "") {
    if (!/^\d+$/.test(raw)) {
      return { ok: false, error: `[E_SUBAGENT_DEPTH] Invalid PI_SUBAGENT_DEPTH="${raw}" (expected a non-negative integer); refusing to spawn.` };
    }
    currentDepth = Number.parseInt(raw, 10);
  } else {
    // A child spawned before depth propagation existed only carries PI_SUBAGENT=1.
    currentDepth = env.PI_SUBAGENT === "1" ? 1 : 0;
  }
  const childDepth = currentDepth + 1;
  if (childDepth > maxDepth) {
    return {
      ok: false,
      error: `[E_SUBAGENT_DEPTH] Subagent recursion depth limit reached: this agent runs at depth ${currentDepth}; spawning would create depth ${childDepth} > max ${maxDepth}. Do the work in this agent instead of delegating further.`,
    };
  }
  return { ok: true, currentDepth, childDepth };
}

export const ESSENTIAL_SUBAGENT_EXTENSIONS = [
  "security-gate.ts",
  "vald-guard.ts",
  "rtk-optimizer.ts",
  "hashline-edit.ts",
  "ttsr-guard.ts",
  "model-roles.ts",
] as const;

// Pi's jiti rewrites only `import.meta.<prop>` for sync require() (bare `import.meta` is a SyntaxError
// there); jiti and Bun both define `__dirname`, so `import.meta.dir` is not needed.
const RUNNER_DIR =
  typeof __dirname === "string" && __dirname.startsWith("/") && !__dirname.startsWith("/data:")
    ? __dirname
    : import.meta.url.startsWith("file://")
      ? path.dirname(fileURLToPath(import.meta.url))
      : path.join(os.homedir(), ".pi", "agent", "extensions", "lib");
const EXT_DIR = path.resolve(RUNNER_DIR, "..");

export interface SubagentResultEnvelope {
  schemaVersion: 1;
  agent: string;
  status: "success" | "failed" | "timed_out" | "skipped";
  exitCode: number;
  summary: string;
  durationMs?: number;
  model?: string;
  failoverModel?: string;
  retries?: number;
  timedOut?: boolean;
  truncated?: boolean;
  worktree?: {
    branchName: string;
    modifiedFiles: string[];
    patchPath?: string;
    patchHandle?: string;
  };
}

export interface SingleResult {
  agent: string;
  agentSource: string;
  task: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  model?: string;
  step?: number;
  stepId?: string;
  durationMs?: number;
  worktree?: string;
  patchPath?: string;
  patchHandle?: string;
  modifiedFiles?: string[];
  retries?: number;
  failoverModel?: string;
  envelope?: SubagentResultEnvelope;
}

export interface SubagentDetails {
  mode: "single" | "parallel" | "chain" | "workflow";
  results: SingleResult[];
  workflowDag?: Array<{
    id: string;
    agent: string;
    status: "pending" | "running" | "success" | "failed" | "skipped";
    durationMs?: number;
    dependsOn?: string[];
  }>;
}

export interface WorkflowStep {
  id: string;
  agent: string;
  task: string;
  dependsOn?: string[];
  worktree?: boolean;
  ownsPaths?: string[];
  cwd?: string;
  model?: string;
  effort?: string;
  retries?: number;
}

export interface RunAgentOptions {
  targetCwd?: string;
  step?: number;
  stepId?: string;
  modelOverride?: string;
  effortOverride?: string;
  parentProvider?: string;
  retries?: number;
  correlationId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: SubagentDetails }) => void;
  makeDetails?: (results: SingleResult[]) => SubagentDetails;
}

export interface SubagentCliArgsOptions {
  effectiveModel?: string;
  effectiveEffort?: string;
  effectiveTools: string[];
  promptFile?: string;
  task: string;
  parentProvider?: string;
  extensionsDir?: string;
  hooksPiDir?: string;
  antigravityBridgePath?: string;
  fullExtensions?: boolean;
  childDepth?: number;
  maxDepth?: number;
}

export function inferTaskCategory(agentName: string, taskText = ""): AgentCategory {
  const normAgent = agentName.toLowerCase();
  const normTask = taskText.toLowerCase();

  if (
    normAgent.includes("perf") ||
    normAgent.includes("benchmark") ||
    normTask.includes("benchmark") ||
    normTask.includes("criterion") ||
    normTask.includes("pprof")
  ) {
    return "benchmark";
  }

  if (
    normAgent.includes("debugger") ||
    normAgent.includes("ci-investigator") ||
    normTask.includes("debug") ||
    normTask.includes("root-cause") ||
    normTask.includes("trace")
  ) {
    return "debugging";
  }

  if (
    normAgent.includes("test_writer") ||
    normAgent.includes("test") ||
    normTask.includes("unit test") ||
    normTask.includes("go test") ||
    normTask.includes("cargo test") ||
    normTask.includes("pytest") ||
    normTask.includes("run test")
  ) {
    return "testing";
  }

  if (
    normAgent.endsWith("-expert") ||
    normAgent.includes("worker") ||
    normTask.includes("implement") ||
    normTask.includes("refactor") ||
    normTask.includes("edit") ||
    normTask.includes("write code")
  ) {
    return "coding";
  }

  if (
    normAgent.includes("research") ||
    normAgent.includes("explorer") ||
    normAgent.includes("explore") ||
    normAgent.includes("spec_miner") ||
    normTask.includes("survey") ||
    normTask.includes("search") ||
    normTask.includes("research") ||
    normTask.includes("explore")
  ) {
    return "research";
  }

  if (
    normAgent.includes("reviewer") ||
    normAgent.includes("challenger") ||
    normAgent.includes("auditor") ||
    normAgent.includes("audit") ||
    normTask.includes("review")
  ) {
    return "review";
  }

  return "general";
}

/**
 * Automatically infer the optimal specialized agent from task description and repository context.
 * Enables effortless delegation when the agent name is omitted or specified as "auto".
 */
export function inferAgentFromTask(taskText: string, targetCwd?: string, availableAgents?: AgentConfig[]): string {
  const t = (taskText || "").toLowerCase();
  const checkDir = targetCwd || process.cwd();

  const normDir = checkDir.replace(/\\/g, "/").toLowerCase();
  const cwdIsVald = normDir.includes("vdaas/vald") || /(^|\/)vald(\/|$)/.test(normDir);
  if (cwdIsVald || t.includes("vald") || t.includes("vald law")) {
    if (!availableAgents || availableAgents.some((a) => a.name === "vald-reviewer")) {
      return "vald-reviewer";
    }
  }

  if (
    t.includes("go test") ||
    t.includes("golang") ||
    t.includes("go.mod") ||
    t.includes("goroutine") ||
    /\bgo\b|goの|goで|go製|goコード/.test(t)
  ) {
    return "go-expert";
  }

  if (
    t.includes("rust") ||
    t.includes("cargo") ||
    t.includes("crates.io") ||
    t.includes("lifetime") ||
    t.includes("borrow checker") ||
    /\brs\b|\.rs\b/.test(t)
  ) {
    return "rust-expert";
  }

  if (
    t.includes("c++") ||
    t.includes("cpp") ||
    t.includes("cmake") ||
    t.includes("clang++") ||
    t.includes("vcpkg") ||
    /\bcpp\b|\.cpp\b/.test(t)
  ) {
    return "cpp-expert";
  }

  if (
    t.includes("python") ||
    t.includes("pytorch") ||
    t.includes("pytest") ||
    t.includes("pip ") ||
    t.includes("pyproject") ||
    /\bpy\b|\.py\b/.test(t)
  ) {
    return "python-expert";
  }

  if (
    t.includes("k8s") ||
    t.includes("kubernetes") ||
    t.includes("helm") ||
    t.includes("kustomize") ||
    t.includes("crd") ||
    t.includes("manifest")
  ) {
    return "k8s-expert";
  }

  if (
    t.includes("nix") ||
    t.includes("nixos") ||
    t.includes("nix-darwin") ||
    t.includes("home-manager") ||
    t.includes("flake.nix")
  ) {
    return "nix-expert";
  }

  if (
    t.includes("github action") ||
    t.includes("github actions") ||
    t.includes("workflow") ||
    t.includes(".github/workflows") ||
    t.includes("ci/cd")
  ) {
    return "github-actions-expert";
  }

  if (
    t.includes("proto") ||
    t.includes("protobuf") ||
    t.includes("grpc") ||
    t.includes("buf lint") ||
    /\.proto\b/.test(t)
  ) {
    return "proto-expert";
  }

  if (
    t.includes("ann ") ||
    t.includes("vector search") ||
    t.includes("simd") ||
    t.includes("arcflare") ||
    t.includes("ngtaq")
  ) {
    return "ann-perf-engineer";
  }

  if (
    t.includes("benchmark") ||
    t.includes("perf") ||
    t.includes("pprof") ||
    t.includes("criterion") ||
    t.includes("profiling") ||
    t.includes("latency") ||
    t.includes("throughput")
  ) {
    return "perf-analyzer";
  }

  if (
    t.includes("security") ||
    t.includes("vulnerability") ||
    t.includes("cve") ||
    t.includes("owasp") ||
    t.includes("auth") ||
    t.includes("secret") ||
    t.includes("token leak")
  ) {
    return "security-audit";
  }

  if (
    t.includes("debug") ||
    t.includes("root cause") ||
    t.includes("panic") ||
    t.includes("segfault") ||
    t.includes("crash") ||
    t.includes("failure") ||
    t.includes("stack trace")
  ) {
    return "debugger";
  }

  if (
    t.includes("review") ||
    t.includes("audit") ||
    t.includes("inspect") ||
    t.includes("verify")
  ) {
    return "code-reviewer";
  }

  if (
    t.includes("arch linux") ||
    t.includes("pacman") ||
    t.includes("aur") ||
    t.includes("systemd") ||
    t.includes("sway") ||
    t.includes("wayland")
  ) {
    return "arch-ops";
  }

  if (
    t.includes("unifi") ||
    t.includes("ubiquiti") ||
    t.includes("udm pro") ||
    t.includes("gatewayconfigurationerror") ||
    t.includes("geoip")
  ) {
    return "unifi-expert";
  }

  try {
    if (fs.existsSync(path.join(checkDir, "go.mod"))) return "go-expert";
    if (fs.existsSync(path.join(checkDir, "Cargo.toml"))) return "rust-expert";
    if (fs.existsSync(path.join(checkDir, "CMakeLists.txt"))) return "cpp-expert";
    if (
      fs.existsSync(path.join(checkDir, "pyproject.toml")) ||
      fs.existsSync(path.join(checkDir, "requirements.txt"))
    ) {
      return "python-expert";
    }
    if (fs.existsSync(path.join(checkDir, "flake.nix"))) return "nix-expert";
  } catch {}

  return "code-reviewer";
}

export function resolveAgentTools(agentName: string): string[] {
  const n = (agentName || "").toLowerCase();
  if (
    n === "security-audit" ||
    n === "code-reviewer" ||
    n === "vald-reviewer" ||
    n.includes("adversarial-reviewer") ||
    n.includes("auditor") ||
    n.includes("reviewer")
  ) {
    return ["Bash", "Read", "Grep", "Glob"];
  }
  return ["Bash", "Read", "Grep", "Glob", "Write", "Edit"];
}

export function calculateEffectiveConcurrency(tasks: Array<{ agent: string; task: string }>): number {
  if (!tasks || tasks.length === 0) return DEFAULT_CONCURRENCY;
  const categories = tasks.map((t) => inferTaskCategory(t.agent, t.task));
  const uniqueCats = Array.from(new Set(categories));
  if (uniqueCats.length === 1) {
    return CATEGORY_CONCURRENCY_LIMITS[uniqueCats[0]] || DEFAULT_CONCURRENCY;
  }
  const limits = uniqueCats.map((c) => CATEGORY_CONCURRENCY_LIMITS[c] || DEFAULT_CONCURRENCY);
  return Math.min(...limits);
}

export function buildSubagentEnvelope(
  res: Omit<SingleResult, "envelope">,
  opts?: {
    status?: SubagentResultEnvelope["status"];
    timedOut?: boolean;
    truncated?: boolean;
  },
): SubagentResultEnvelope {
  const status =
    opts?.status ?? (opts?.timedOut ? "timed_out" : res.exitCode === 0 ? "success" : "failed");
  const rawSummary = res.stdout.trim() || res.stderr.trim() || "(no output)";
  const summary = rawSummary.length > 500 ? `${rawSummary.slice(0, 497)}...` : rawSummary;
  return {
    schemaVersion: 1,
    agent: res.agent,
    status,
    exitCode: res.exitCode,
    summary,
    ...(res.durationMs !== undefined ? { durationMs: res.durationMs } : {}),
    ...(res.model ? { model: res.model } : {}),
    ...(res.failoverModel ? { failoverModel: res.failoverModel } : {}),
    ...(res.retries !== undefined ? { retries: res.retries } : {}),
    ...(opts?.timedOut !== undefined ? { timedOut: opts.timedOut } : {}),
    ...(opts?.truncated !== undefined ? { truncated: opts.truncated } : {}),
    ...(res.worktree
      ? {
          worktree: {
            branchName: res.worktree,
            modifiedFiles: res.modifiedFiles ?? [],
            ...(res.patchPath ? { patchPath: res.patchPath } : {}),
            ...(res.patchHandle ? { patchHandle: res.patchHandle } : {}),
          },
        }
      : {}),
  };
}

export function makeFailedStepResult(
  stepId: string,
  agent: string,
  task: string,
  errorMessage: string,
  durationMs = 0,
): SingleResult {
  const base: Omit<SingleResult, "envelope"> = {
    agent,
    agentSource: "unknown",
    task,
    exitCode: 1,
    stdout: "",
    stderr: `Step "${stepId}" failed: ${errorMessage}`,
    stepId,
    durationMs,
  };
  return {
    ...base,
    envelope: buildSubagentEnvelope(base, { status: "failed" }),
  };
}

export async function runTasksInParallelPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  onItemProgress?: (completed: number, total: number, itemResult: R) => void,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0 || signal?.aborted) return [];
  const results: Array<R | undefined> = new Array(items.length);
  const done: boolean[] = new Array(items.length).fill(false);
  let nextIndex = 0;
  let completedCount = 0;

  const safeConcurrency = Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 1;
  const poolSize = Math.max(1, Math.min(safeConcurrency, items.length));
  const workers = Array.from({ length: poolSize }, async () => {
    while (nextIndex < items.length && !signal?.aborted) {
      const idx = nextIndex++;
      const res = await worker(items[idx], idx);
      results[idx] = res;
      done[idx] = true;
      completedCount++;
      if (onItemProgress) {
        onItemProgress(completedCount, items.length, res);
      }
    }
  });

  await Promise.all(workers);
  return results.filter((_, i) => done[i]) as R[];
}

const MAX_ESSENTIAL_EXTENSIONS_CACHE_ENTRIES = 32;
const essentialExtensionsCache = new Map<string, string[]>();

export function clearEssentialExtensionsCache(): void {
  essentialExtensionsCache.clear();
}

export function getEssentialExtensionsCacheSizeForTest(): number {
  return essentialExtensionsCache.size;
}

function resolveEssentialExtensions(
  agentDir: string,
  extensionsDir?: string,
  hooksPiDir?: string,
): string[] {
  const resolvedAgentDir = path.resolve(agentDir);
  const resolvedExtDir = extensionsDir ? path.resolve(extensionsDir) : "";
  const resolvedHooksPiDir = hooksPiDir ? path.resolve(hooksPiDir) : "";
  const cacheKey = `${resolvedAgentDir}\0${resolvedExtDir}\0${resolvedHooksPiDir}`;

  const cached = essentialExtensionsCache.get(cacheKey);
  if (cached !== undefined) {
    essentialExtensionsCache.delete(cacheKey);
    essentialExtensionsCache.set(cacheKey, cached);
    return cached;
  }

  const rawExtDirs = [
    ...(extensionsDir ? [extensionsDir] : []),
    ...(hooksPiDir ? [hooksPiDir] : []),
    EXT_DIR,
    path.resolve(EXT_DIR, "..", "..", "..", "hooks", "pi"),
    path.join(agentDir, "extensions"),
    path.join(os.homedir(), ".pi", "agent", "extensions"),
  ];
  const seenDirs = new Set<string>();
  const extDirs: string[] = [];
  for (const dir of rawExtDirs) {
    const norm = path.resolve(dir);
    if (seenDirs.has(norm)) continue;
    seenDirs.add(norm);
    extDirs.push(dir);
  }

  const resolvedPaths: string[] = [];
  for (const fileName of ESSENTIAL_SUBAGENT_EXTENSIONS) {
    for (const dir of extDirs) {
      const candidate = path.join(dir, fileName);
      if (fs.existsSync(candidate)) {
        resolvedPaths.push(candidate);
        break;
      }
    }
  }

  while (essentialExtensionsCache.size >= MAX_ESSENTIAL_EXTENSIONS_CACHE_ENTRIES) {
    const oldest = essentialExtensionsCache.keys().next().value;
    if (oldest === undefined) break;
    essentialExtensionsCache.delete(oldest);
  }
  essentialExtensionsCache.set(cacheKey, resolvedPaths);
  return resolvedPaths;
}

const SUBAGENT_BLOCKED_ENV_VARS = new Set<string>([
  "LD_PRELOAD",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "NODE_OPTIONS",
  "BASH_ENV",
  "ENV",
  "IFS",
  "PROMPT_COMMAND",
  "PS4",
]);

export function sanitizeSubagentEnv(
  baseEnv: Record<string, string | undefined>,
  opts?: { childDepth?: number; maxDepth?: number },
): Record<string, string> {
  const maxDepth = opts?.maxDepth ?? MAX_SUBAGENT_RECURSION_DEPTH;
  const isLeafDepth =
    typeof opts?.childDepth === "number" && Number.isFinite(opts.childDepth) && opts.childDepth >= maxDepth;
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SUBAGENT_BLOCKED_ENV_VARS.has(key)) continue;
    if (isLeafDepth && key === "PI_SUBAGENT_FULL_EXTENSIONS") continue;
    sanitized[key] = value;
  }
  return sanitized;
}

export function buildSubagentCliArgs(opts: SubagentCliArgsOptions): string[] {
  const args: string[] = ["-p", "--no-session", "--no-context-files", "--offline"];
  const maxDepth = opts.maxDepth ?? MAX_SUBAGENT_RECURSION_DEPTH;
  const isLeafDepth =
    typeof opts.childDepth === "number" && Number.isFinite(opts.childDepth) && opts.childDepth >= maxDepth;
  const fullExt = isLeafDepth ? false : (opts.fullExtensions ?? process.env.PI_SUBAGENT_FULL_EXTENSIONS === "1");

  const cliModel = opts.effectiveModel ? toChildCliModelArg(opts.effectiveModel) : undefined;
  if (cliModel) {
    args.push("--model", cliModel);
  }
  if (opts.effectiveEffort) {
    args.push("--thinking", opts.effectiveEffort);
  }
  const effectiveTools = isLeafDepth
    ? opts.effectiveTools.filter((tool) => tool.toLowerCase() !== "subagent")
    : opts.effectiveTools;
  args.push("--tools", effectiveTools.join(","));

  if (!fullExt) {
    args.push("--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-mcp");

    const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
    for (const extPath of resolveEssentialExtensions(agentDir, opts.extensionsDir, opts.hooksPiDir)) {
      args.push("-e", extPath);
    }

    const needsAntigravityBridge =
      Boolean(cliModel && cliModel.startsWith("antigravity/")) ||
      (!cliModel && opts.parentProvider === "antigravity");
    if (needsAntigravityBridge) {
      const agentBridge = path.join(
        agentDir,
        "npm",
        "node_modules",
        "@estebanforge",
        "pi-antigravity-bridge",
        "extensions",
        "index.ts",
      );
      const homeBridge = path.join(
        os.homedir(),
        ".pi",
        "agent",
        "npm",
        "node_modules",
        "@estebanforge",
        "pi-antigravity-bridge",
        "extensions",
        "index.ts",
      );
      const bridgeEntry =
        opts.antigravityBridgePath ?? (fs.existsSync(agentBridge) ? agentBridge : homeBridge);
      if (fs.existsSync(bridgeEntry)) {
        args.push("-e", bridgeEntry);
      }
    }
  }

  if (opts.promptFile) {
    args.push("--append-system-prompt", opts.promptFile);
  }
  args.push(opts.task);
  return args;
}

function extractProviderPrefix(modelRef: string | undefined): string | undefined {
  if (!modelRef) return undefined;
  const normalized = toChildCliModelArg(modelRef);
  const slash = normalized.indexOf("/");
  if (slash <= 0) return undefined;
  const prov = normalized.slice(0, slash);
  if (prov === "openai-codex") return "openai";
  if (prov === "antigravity") return "antigravity-cli";
  return prov;
}

export function selectNextFailoverModel(
  source: string | undefined,
  trigger: "rate_limit" | "token_exhaustion" | undefined,
  triedModels: ReadonlySet<string>,
  opts?: { currentModel?: string; preferDifferentProvider?: boolean },
): string | undefined {
  if (!source) return undefined;
  const currentProv = extractProviderPrefix(opts?.currentModel);
  const preferDiff = Boolean(opts?.preferDifferentProvider && currentProv);
  const ollamaSnap = getOllamaHealthSnapshot();

  const isUntriedAndHealthy = (cand: string | undefined): cand is string => {
    if (!cand) return false;
    if (triedModels.has(cand) || triedModels.has(toChildCliModelArg(cand))) return false;
    if (!sharedCircuitBreaker.isHealthy(cand)) return false;
    if (cand.startsWith("ollama/") && !isOllamaModelReady(cand, ollamaSnap, { requireWarm: false })) {
      return false;
    }
    return true;
  };

  if (isValidRoleRef(source)) {
    const roleId = source.slice("role/".length);
    const roleDef = ROLE_DEFINITIONS.find((r) => r.id === roleId);
    if (!roleDef) return undefined;
    const routing = loadModelRoutingJson();
    const chain = resolveRoleCandidateChain(routing, roleDef, undefined, { preferLocalAvailable: false });
    const verified = loadVerifiedModels();
    const verifiedCands = chain
      .map((c) => ({
        model: pickVerified(`${c.provider}/${c.modelId}`, verified),
        trigger: c.trigger,
      }))
      .filter((c): c is { model: string; trigger: string | undefined } => isUntriedAndHealthy(c.model));

    if (verifiedCands.length === 0) return undefined;
    if (trigger && preferDiff) {
      const trigDiff = verifiedCands.find(
        (c) => c.trigger === trigger && extractProviderPrefix(c.model) !== currentProv,
      );
      if (trigDiff) return trigDiff.model;
    }
    if (trigger) {
      const trig = verifiedCands.find((c) => c.trigger === trigger);
      if (trig) return trig.model;
    }
    if (preferDiff) {
      const diff = verifiedCands.find((c) => extractProviderPrefix(c.model) !== currentProv);
      if (diff) return diff.model;
    }
    return verifiedCands[0].model;
  }

  const ordered: string[] = [];
  if (trigger) {
    const trig = resolveModelTier(source, { trigger });
    if (isUntriedAndHealthy(trig)) ordered.push(trig);
  }

  const primary = resolveModelTier(source);
  for (let idx = 0; idx < 8; idx++) {
    const cand = resolveModelTier(source, { fallbackIndex: idx });
    if (!cand) break;
    if (idx > 0 && cand === primary) break;
    if (isUntriedAndHealthy(cand) && !ordered.includes(cand)) {
      ordered.push(cand);
    }
  }

  if (ordered.length === 0) return undefined;
  if (preferDiff) {
    const diff = ordered.find((c) => extractProviderPrefix(c) !== currentProv);
    if (diff) return diff;
  }
  return ordered[0];
}

function writeHardenedTempLog(prefix: string, content: string): string {
  const safePrefix = (prefix.replace(/[^\w.-]+/g, "_") || "subagent").slice(0, 48);
  let tmpLog = path.join(
    os.tmpdir(),
    `${safePrefix}-${Date.now()}-${randomBytes(6).toString("hex")}.log`,
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(tmpLog, content, { encoding: "utf-8", flag: "wx", mode: 0o600 });
      break;
    } catch (err: any) {
      if (err?.code === "EEXIST" && attempt < 2) {
        tmpLog = path.join(
          os.tmpdir(),
          `${safePrefix}-${Date.now()}-${randomBytes(6).toString("hex")}.log`,
        );
        continue;
      }
      break;
    }
  }
  return tmpLog;
}

export function capTaskOutput(agentName: string, output: string, cap = PER_TASK_OUTPUT_CAP): string {
  if (!output) return output;
  const byteLen = Buffer.byteLength(output, "utf-8");
  if (byteLen <= cap) return output;
  const safeName = agentName.replace(/[^\w.-]+/g, "_");
  const tmpLog = writeHardenedTempLog(`pi-subagent-${safeName}`, output);

  let bufferHint = "";
  try {
    const { globalReplStore } = require("./repl-context-core") as typeof import("./repl-context-core");
    const stored = globalReplStore.store(output, `subagent:${safeName}`);
    if (stored && (stored.bufferId || stored.handle)) {
      bufferHint = ` Use repl_filter (bufferId: ${stored.handle || stored.bufferId}) to query the full output.`;
    }
  } catch {}

  const lines = output.split("\n");
  const HEAD_LINES = 25;
  const TAIL_LINES = 25;
  const head = lines.slice(0, HEAD_LINES).join("\n");
  const tailStart = Math.max(HEAD_LINES, lines.length - TAIL_LINES);
  const tail = lines.slice(tailStart).join("\n");
  return `${head}\n\n... [Output truncated (${byteLen} bytes exceeds ${cap} byte cap). Full log: ${tmpLog}.${bufferHint}] ...\n\n${tail}`;
}

export function formatParallelAggregateSummary(
  results: SingleResult[],
  effectiveConcurrency: number,
  maxAggregateChars = MAX_AGGREGATE_PARALLEL_CHARS,
): string {
  const successCount = results.filter((r) => r.exitCode === 0).length;
  const header = `Parallel (${effectiveConcurrency} concurrent): ${successCount}/${results.length} succeeded`;
  const rawOutputs = results.map((r) => r.stdout.trim() || r.stderr.trim() || "(no output)");
  const summaries = results.map(
    (r, idx) => `### [${r.agent}] ${r.exitCode === 0 ? "✓ Success" : "✗ Failed"}\n\n${rawOutputs[idx]}`,
  );
  const fullBody = `${header}\n\n${summaries.join("\n\n---\n\n")}`;
  if (fullBody.length <= maxAggregateChars) {
    return fullBody;
  }

  const tmpLog = writeHardenedTempLog("pi-subagent-parallel-aggregate", fullBody);
  let bufferHint = "";
  try {
    const { globalReplStore } = require("./repl-context-core") as typeof import("./repl-context-core");
    const stored = globalReplStore.store(fullBody, "subagent:parallel-aggregate");
    if (stored && (stored.bufferId || stored.handle)) {
      bufferHint = ` Use repl_filter (bufferId: ${stored.handle || stored.bufferId}) to query.`;
    }
  } catch {}

  const notice = `[Aggregate output capped (${fullBody.length} chars exceeds ${maxAggregateChars} char budget). Full transcript: ${tmpLog}.${bufferHint}]`;
  const overhead = header.length + notice.length + 16 + results.length * 64;
  const budgetForItems = Math.max(256, maxAggregateChars - overhead);
  const perItemCap = Math.max(128, Math.floor(budgetForItems / Math.max(1, results.length)));

  const boundedSummaries = results.map((r, idx) => {
    const out = rawOutputs[idx];
    const itemHeader = `### [${r.agent}] ${r.exitCode === 0 ? "✓ Success" : "✗ Failed"}\n\n`;
    if (out.length <= perItemCap) {
      return `${itemHeader}${out}`;
    }
    const marker = `\n... [truncated ${out.length} -> ${perItemCap} chars] ...\n`;
    const bodyBudget = Math.max(64, perItemCap - marker.length);
    const headLen = Math.ceil(bodyBudget * 0.6);
    const tailLen = Math.max(0, bodyBudget - headLen);
    const condensed = `${out.slice(0, headLen)}${marker}${tailLen > 0 ? out.slice(-tailLen) : ""}`;
    return `${itemHeader}${condensed}`;
  });

  const combined = `${header}\n\n${notice}\n\n${boundedSummaries.join("\n\n---\n\n")}`;
  if (combined.length <= maxAggregateChars) {
    return combined;
  }
  return combined.slice(0, Math.max(0, maxAggregateChars - 3)) + "...";
}

export function validateWorkflowDag(steps: WorkflowStep[]): { valid: boolean; error?: string } {
  if (!steps || steps.length === 0) {
    return { valid: false, error: "Workflow steps array cannot be empty." };
  }

  const idSet = new Set<string>();
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const s of steps) {
    if (!s.id || typeof s.id !== "string" || !s.id.trim()) {
      return { valid: false, error: "Step missing valid non-empty 'id'." };
    }
    if (idSet.has(s.id)) {
      return { valid: false, error: `Duplicate step id "${s.id}". Step IDs must be unique.` };
    }
    idSet.add(s.id);
    inDegree.set(s.id, 0);
  }

  for (const s of steps) {
    if (s.dependsOn && s.dependsOn.length > 0) {
      const seenDeps = new Set<string>();
      for (const dep of s.dependsOn) {
        if (!idSet.has(dep)) {
          return { valid: false, error: `Step "${s.id}" depends on unknown step "${dep}".` };
        }
        if (dep === s.id) {
          return { valid: false, error: `Step "${s.id}" cannot depend on itself.` };
        }
        if (seenDeps.has(dep)) continue;
        seenDeps.add(dep);
        inDegree.set(s.id, (inDegree.get(s.id) ?? 0) + 1);
        let list = dependents.get(dep);
        if (!list) {
          list = [];
          dependents.set(dep, list);
        }
        list.push(s.id);
      }
    }
  }

  const queue: string[] = [];
  for (const s of steps) {
    if ((inDegree.get(s.id) ?? 0) === 0) {
      queue.push(s.id);
    }
  }

  let head = 0;
  let processed = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    processed++;
    const nextList = dependents.get(cur);
    if (!nextList) continue;
    for (const nextId of nextList) {
      const nextDeg = (inDegree.get(nextId) ?? 0) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0) {
        queue.push(nextId);
      }
    }
  }

  if (processed < steps.length) {
    const cyclicStep = steps.find((s) => (inDegree.get(s.id) ?? 0) > 0) ?? steps[0];
    return { valid: false, error: `Cycle detected in workflow dependencies involving step "${cyclicStep.id}".` };
  }

  return { valid: true };
}

export function interpolateWorkflowTask(
  task: string,
  depOutputs: Array<{ id: string; output: string }>,
): string {
  if (depOutputs.length === 0) return task;
  const outputMap = new Map<string, string>();
  for (const { id, output } of depOutputs) {
    outputMap.set(id, output);
  }
  const escapedIds = Array.from(outputMap.keys())
    .sort((a, b) => b.length - a.length)
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (escapedIds.length === 0) return task;
  const pattern = new RegExp(`\\{(${escapedIds.join("|")})(?:\\.output)?\\}`, "g");
  return task.replace(pattern, (match, id: string) => {
    const val = outputMap.get(id);
    return val !== undefined ? val : match;
  });
}

export function detectConcurrentCodingSteps(steps: WorkflowStep[]): Set<string> {
  const ancestors = new Map<string, Set<string>>();
  const stepById = new Map(steps.map((s) => [s.id, s] as const));

  const getAncestors = (id: string, visiting = new Set<string>()): Set<string> => {
    const cached = ancestors.get(id);
    if (cached) return cached;
    const set = new Set<string>();
    if (visiting.has(id)) return set;
    visiting.add(id);
    const step = stepById.get(id);
    for (const dep of step?.dependsOn ?? []) {
      set.add(dep);
      for (const a of getAncestors(dep, visiting)) set.add(a);
    }
    visiting.delete(id);
    ancestors.set(id, set);
    return set;
  };

  const codingIds = steps
    .filter((s) => inferTaskCategory(s.agent, s.task) === "coding")
    .map((s) => s.id);

  const concurrent = new Set<string>();
  for (let i = 0; i < codingIds.length; i++) {
    for (let j = i + 1; j < codingIds.length; j++) {
      const a = codingIds[i];
      const b = codingIds[j];
      const aAnc = getAncestors(a);
      const bAnc = getAncestors(b);
      if (!aAnc.has(b) && !bAnc.has(a)) {
        concurrent.add(a);
        concurrent.add(b);
      }
    }
  }
  return concurrent;
}

function redactSecretsForHandoff(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[bpas]-[A-Za-z0-9-]{12,})\b/g, "[REDACTED_TOKEN]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{12,}/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|secret|password|token|private_key)\s*[:=]\s*["']?)([^\s"',;}{]{6,})(["']?)/gi, "$1[REDACTED]$3");
}

function sliceUtf8ByBytes(text: string, maxBytes: number, fromEnd = false): string {
  if (maxBytes <= 0 || !text) return "";
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return text;
  if (!fromEnd) {
    let end = Math.min(text.length, maxBytes);
    while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf-8") > maxBytes) {
      end -= Math.max(1, Math.floor((Buffer.byteLength(text.slice(0, end), "utf-8") - maxBytes) / 3));
    }
    if (end > 0 && end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    return text.slice(0, end);
  }
  let start = Math.max(0, text.length - maxBytes);
  while (start < text.length && Buffer.byteLength(text.slice(start), "utf-8") > maxBytes) {
    start += Math.max(1, Math.floor((Buffer.byteLength(text.slice(start), "utf-8") - maxBytes) / 3));
  }
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start++;
  }
  return text.slice(start);
}

export function formatBoundedDagHandoff(
  depId: string,
  output: string,
  targetCategory: AgentCategory,
  correlationId: string,
): string {
  let clean = redactSecretsForHandoff(output.trim());
  if (targetCategory === "review") {
    clean = clean
      .replace(/^\s*(?:[-*]\s*)?(?:["']?(?:authorConfidence|authorInternalReasoning|selfScore|confidence)["']?)\s*[:=].*$/gim, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  const cleanBytes = Buffer.byteLength(clean, "utf-8");
  if (cleanBytes <= DAG_HANDOFF_INLINE_CAP) {
    return clean;
  }

  let pointerParts: string[] = [];
  try {
    const { ImmutableLcmStore } = require("./lcm-core") as typeof import("./lcm-core");
    const lcmRec = new ImmutableLcmStore(correlationId).append(`dag-handoff:${depId}`, clean);
    pointerParts.push(`lcm=${lcmRec.id}`);
  } catch {}
  try {
    const { globalReplStore } = require("./repl-context-core") as typeof import("./repl-context-core");
    const replRec = globalReplStore.store(clean, `dag:${depId}`);
    if (replRec?.handle || replRec?.bufferId) {
      pointerParts.push(`repl=${replRec.handle || replRec.bufferId}`);
    }
  } catch {}

  const ptr = pointerParts.length > 0 ? pointerParts.join(", ") : "archived";
  const notice = `\n\n... [DAG handoff from "${depId}" condensed (${cleanBytes}B); full output at ${ptr}] ...\n\n`;
  const remainingBytes = Math.max(256, DAG_HANDOFF_INLINE_CAP - Buffer.byteLength(notice, "utf-8"));
  const headBudget = Math.floor(remainingBytes * 0.6);
  const tailBudget = remainingBytes - headBudget;
  const head = sliceUtf8ByBytes(clean, headBudget, false).trimEnd();
  const tail = sliceUtf8ByBytes(clean, tailBudget, true).trimStart();
  return `${head}${notice}${tail}`;
}

const SHUTDOWN_SIGKILL_GRACE_MS = 1500;
const activeSubagentPgids = new Set<number>();
const escalatingSubagentPgids = new Set<number>();
let shutdownSweepRegistered = false;

function sweepActiveSubagentPgids(signal: NodeJS.Signals = "SIGTERM"): number[] {
  const signaled: number[] = [];
  for (const pgid of Array.from(activeSubagentPgids)) {
    try {
      process.kill(-pgid, signal);
      signaled.push(pgid);
    } catch {
      activeSubagentPgids.delete(pgid);
      escalatingSubagentPgids.delete(pgid);
    }
  }
  return signaled;
}

function sweepActiveSubagentPgidsOnExit(): void {
  for (const pgid of Array.from(activeSubagentPgids)) {
    const sig: NodeJS.Signals = escalatingSubagentPgids.has(pgid) ? "SIGKILL" : "SIGTERM";
    try {
      process.kill(-pgid, sig);
    } catch {}
    activeSubagentPgids.delete(pgid);
    escalatingSubagentPgids.delete(pgid);
  }
}

function ensureShutdownSweepRegistered(): void {
  if (shutdownSweepRegistered) return;
  shutdownSweepRegistered = true;
  process.once("exit", sweepActiveSubagentPgidsOnExit);
  const reRaiseIfUnhandled = (sig: NodeJS.Signals) => {
    if (process.listenerCount(sig) === 0) {
      try {
        process.kill(process.pid, sig);
      } catch {}
    }
  };
  const handleSignal = (sig: NodeJS.Signals) => {
    const signaled = sweepActiveSubagentPgids("SIGTERM");
    if (signaled.length === 0) {
      reRaiseIfUnhandled(sig);
      return;
    }
    for (const pgid of signaled) {
      escalatingSubagentPgids.add(pgid);
    }
    const graceTimer = setTimeout(() => {
      for (const pgid of signaled) {
        if (activeSubagentPgids.has(pgid)) {
          try {
            process.kill(-pgid, "SIGKILL");
          } catch {}
          activeSubagentPgids.delete(pgid);
        }
        escalatingSubagentPgids.delete(pgid);
      }
      reRaiseIfUnhandled(sig);
    }, SHUTDOWN_SIGKILL_GRACE_MS);
    graceTimer.unref?.();
  };
  process.once("SIGINT", () => handleSignal("SIGINT"));
  process.once("SIGTERM", () => handleSignal("SIGTERM"));
}

export function getActiveSubagentPgidsCountForTest(): number {
  return activeSubagentPgids.size;
}

const stigmergyLocks = new Map<string, Promise<void>>();

export async function withStigmergyLock<T>(stigPath: string, fn: () => Promise<T> | T): Promise<T> {
  const absPath = path.resolve(stigPath);
  let key: string;
  try {
    key = path.join(fs.realpathSync(path.dirname(absPath)), path.basename(absPath));
  } catch {
    key = absPath;
  }
  const prev = stigmergyLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(
    () => current,
    () => current,
  );
  stigmergyLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (stigmergyLocks.get(key) === chained) {
      stigmergyLocks.delete(key);
    }
  }
}

const repoWorktreeLocks = new Map<string, Promise<void>>();
const TRANSIENT_WORKTREE_ERROR_RE =
  /\b(?:EMFILE|EAGAIN|EBUSY|ENFILE|ETXTBSY)\b|index\.lock|config\.lock|File exists|Unable to create .*\.lock|cannot lock ref/i;

export async function withRepoWorktreeMutex<T>(repoRoot: string, fn: () => Promise<T> | T): Promise<T> {
  let key: string;
  try {
    key = fs.realpathSync(repoRoot);
  } catch {
    key = path.resolve(repoRoot);
  }
  const prev = repoWorktreeLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(
    () => current,
    () => current,
  );
  repoWorktreeLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (repoWorktreeLocks.get(key) === chained) {
      repoWorktreeLocks.delete(key);
    }
  }
}

async function allocateWorktreeWithMutex(
  repoRoot: string,
  taskId: string,
  wtCoreArg?: Awaited<ReturnType<typeof loadWorktreeCore>>,
  signal?: AbortSignal,
): Promise<{ worktreePath: string; branchName: string; baseSha?: string; success: boolean; error?: string }> {
  const wtCore = wtCoreArg ?? (await loadWorktreeCore());
  return withRepoWorktreeMutex(repoRoot, async () => {
    let lastAlloc: { worktreePath: string; branchName: string; baseSha?: string; success: boolean; error?: string } = {
      worktreePath: "",
      branchName: "",
      success: false,
      error: "worktree allocation did not run",
    };
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (signal?.aborted) {
        return { ...lastAlloc, success: false, error: "Subagent was aborted" };
      }
      lastAlloc = wtCore.allocateWorktree(repoRoot, taskId);
      if (lastAlloc.success) {
        wtCore.hydrateWorktreeIncludes(repoRoot, lastAlloc.worktreePath);
        return lastAlloc;
      }
      if (attempt < 3 && TRANSIENT_WORKTREE_ERROR_RE.test(lastAlloc.error ?? "")) {
        await sleepAbortable(25 * attempt, signal);
        continue;
      }
      break;
    }
    return lastAlloc;
  });
}

async function releaseWorktreeWithMutex(
  repoRoot: string,
  worktreePath: string,
  branchName?: string,
  wtCoreArg?: Awaited<ReturnType<typeof loadWorktreeCore>>,
): Promise<{ success: boolean; error?: string }> {
  const wtCore = wtCoreArg ?? (await loadWorktreeCore());
  return withRepoWorktreeMutex(repoRoot, async () => {
    let lastRes: { success: boolean; error?: string } = { success: false, error: "release did not run" };
    for (let attempt = 1; attempt <= 3; attempt++) {
      lastRes = wtCore.releaseWorktree(repoRoot, worktreePath, branchName);
      if (lastRes.success) return lastRes;
      if (attempt < 3 && TRANSIENT_WORKTREE_ERROR_RE.test(lastRes.error ?? "")) {
        await sleepAbortable(25 * attempt);
        continue;
      }
      break;
    }
    return lastRes;
  });
}

let worktreeCorePromise: Promise<typeof import("./worktree-core")> | null = null;
function loadWorktreeCore() {
  if (!worktreeCorePromise) worktreeCorePromise = import("./worktree-core");
  return worktreeCorePromise;
}

let meshCorePromise: Promise<typeof import("./subagent-mesh-core")> | null = null;
function loadMeshCore() {
  if (!meshCorePromise) meshCorePromise = import("./subagent-mesh-core");
  return meshCorePromise;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
  const safeName = agentName.replace(/[^\w.-]+/g, "_");
  const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
  await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600, flag: "wx" });
  return { dir: tmpDir, filePath };
}

async function preserveWorktreeChanges(
  repoRoot: string,
  allocatedWt: { worktreePath: string; branchName: string; baseSha?: string },
  correlationId: string,
  res: SingleResult,
  wtCoreArg?: Awaited<ReturnType<typeof loadWorktreeCore>>,
): Promise<boolean> {
  const { collectWorktreeDiff, persistWorktreePatch } = wtCoreArg ?? (await loadWorktreeCore());
  const diffData = collectWorktreeDiff(allocatedWt.worktreePath, allocatedWt.baseSha ?? "HEAD");
  if (diffData.files.length === 0 && !diffData.diff.trim()) return false;

  res.worktree = allocatedWt.branchName;
  res.modifiedFiles = diffData.files;

  const patchPath = persistWorktreePatch(repoRoot, allocatedWt.branchName, diffData.diff);
  if (patchPath) res.patchPath = patchPath;

  let lcmHandle = "";
  let replHandle = "";
  if (diffData.diff.trim()) {
    try {
      const { ImmutableLcmStore } = await import("./lcm-core");
      const rec = new ImmutableLcmStore(correlationId || "worktree").append(
        `worktree-diff:${allocatedWt.branchName}`,
        diffData.diff,
      );
      lcmHandle = rec.id;
      res.patchHandle = rec.id;
    } catch {}
    try {
      const { globalReplStore } = await import("./repl-context-core");
      const stored = globalReplStore.store(diffData.diff, `worktree:${allocatedWt.branchName}`);
      replHandle = stored?.handle || stored?.bufferId || "";
    } catch {}
  }

  const diffBytes = Buffer.byteLength(diffData.diff, "utf-8");
  const metaParts = [
    `diff=${diffBytes}B`,
    ...(patchPath ? [`patch=${patchPath}`] : []),
    ...(lcmHandle ? [`lcm=${lcmHandle}`] : []),
    ...(replHandle ? [`repl=${replHandle}`] : []),
  ];
  res.stdout += `\n\n[Worktree ${allocatedWt.branchName} modified: ${diffData.files.join(", ")} | ${metaParts.join(" | ")}]`;
  if (diffData.diff.trim() && diffBytes <= 2048) {
    res.stdout += `\n\`\`\`diff\n${diffData.diff.trim()}\n\`\`\``;
  }
  if (res.envelope) {
    res.envelope.worktree = {
      branchName: allocatedWt.branchName,
      modifiedFiles: diffData.files,
      ...(patchPath ? { patchPath } : {}),
      ...(lcmHandle ? { patchHandle: lcmHandle } : {}),
    };
  }
  return true;
}

export const MAX_IN_MEMORY_STDOUT_CHARS = 512 * 1024;
export const MAX_IN_MEMORY_STDERR_CHARS = 128 * 1024;
export const ON_UPDATE_PREVIEW_CHARS = 4096;
export const ON_UPDATE_COALESCE_MS = 50;
export const STDIO_DRAIN_GRACE_MS = 500;

export function appendBoundedTail(
  current: string,
  chunk: string,
  maxChars: number,
  alreadyTruncated: boolean,
): { text: string; truncated: boolean } {
  if (!chunk) return { text: current, truncated: alreadyTruncated };
  const next = current + chunk;
  if (!alreadyTruncated && next.length <= maxChars) {
    return { text: next, truncated: false };
  }
  const marker = `[... earlier output truncated; retaining last ${maxChars} chars ...]\n`;
  const budget = Math.max(0, maxChars - marker.length);
  const rawBody =
    alreadyTruncated && current.startsWith(marker) ? current.slice(marker.length) + chunk : next;
  const tail = rawBody.length > budget ? rawBody.slice(-budget) : rawBody;
  return { text: marker + tail, truncated: true };
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("Subagent was aborted"));
  }
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      reject(new Error("Subagent was aborted"));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function classifySubagentFailure(combined: string): {
  isRateLimit: boolean;
  isTokenExhaustion: boolean;
  isNetwork: boolean;
  status?: number;
} {
  const lower = combined.toLowerCase();
  const isRateLimit =
    /\b(?:402|429|529)\b|rate[_ ]?limit|too many requests|overloaded|insufficient_quota|credit balance is too low|exceeded your current quota|\bquota\b/.test(
      lower,
    );
  const isTokenExhaustion =
    lower.includes("prompt is too long") ||
    lower.includes("context_overflow") ||
    lower.includes("maximum context length") ||
    lower.includes("context_length_exceeded");
  const isNetwork =
    /\b(?:econnreset|etimedout|epipe|econnaborted)\b|fetch failed|stream disconnected|websocket closed|socket hang up|premature[_ ]close|\b(?:502|503|504|1006|1011|1012|1013)\b|service unavailable|bad gateway|gateway timeout/.test(
      lower,
    );
  const status = /\b429\b/.test(lower)
    ? 429
    : /\b402\b/.test(lower)
      ? 402
      : /\b529\b/.test(lower)
        ? 529
        : /\b503\b/.test(lower)
          ? 503
          : /\b502\b/.test(lower)
            ? 502
            : /\b504\b/.test(lower)
              ? 504
              : undefined;
  return { isRateLimit, isTokenExhaustion, isNetwork, status };
}

export async function runSingleAgent(
  defaultCwd: string,
  agents: AgentConfig[],
  agentName: string,
  task: string,
  targetCwdOrOptions?: string | RunAgentOptions,
  stepArg?: number,
  signalArg?: AbortSignal,
  onUpdateArg?: (partial: { content: Array<{ type: "text"; text: string }>; details: SubagentDetails }) => void,
  makeDetailsArg?: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
  const agentStartMs = performance.now();
  const opts: RunAgentOptions =
    typeof targetCwdOrOptions === "object"
      ? targetCwdOrOptions
      : {
          targetCwd: targetCwdOrOptions,
          step: stepArg,
          signal: signalArg,
          onUpdate: onUpdateArg,
          makeDetails: makeDetailsArg,
        };

  const agent = agents.find((a) => a.name === agentName);
  if (!agent) {
    const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
    const baseRes: Omit<SingleResult, "envelope"> = {
      agent: agentName,
      agentSource: "unknown",
      task,
      exitCode: 1,
      stdout: "",
      stderr: `Unknown agent: "${agentName}". Available agents: ${available}`,
      step: opts.step,
      stepId: opts.stepId,
      durationMs: Math.round(performance.now() - agentStartMs),
    };
    return {
      ...baseRes,
      envelope: buildSubagentEnvelope(baseRes, { status: "failed" }),
    };
  }

  if (opts.signal?.aborted) {
    throw new Error("Subagent was aborted");
  }

  const depth = checkSubagentSpawnDepth(process.env);
  if (!depth.ok) {
    const baseRes: Omit<SingleResult, "envelope"> = {
      agent: agentName,
      agentSource: agent.source,
      task,
      exitCode: 1,
      stdout: "",
      stderr: depth.error,
      step: opts.step,
      stepId: opts.stepId,
      durationMs: Math.round(performance.now() - agentStartMs),
    };
    return {
      ...baseRes,
      envelope: buildSubagentEnvelope(baseRes, { status: "failed" }),
    };
  }

  const envTimeoutMs = Number(process.env.PI_SUBAGENT_TIMEOUT_MS);
  const timeoutMs =
    opts.timeoutMs !== undefined
      ? Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? opts.timeoutMs
        : undefined
      : Number.isFinite(envTimeoutMs) && envTimeoutMs > 0
        ? envTimeoutMs
        : undefined;

  const { spawn } = await import("node:child_process");
  const modelResolutionSource = opts.modelOverride ?? agent.modelTier ?? agent.model;
  let effectiveModel =
    opts.modelOverride !== undefined
      ? resolveModelTier(opts.modelOverride)
      : (resolveModelTier(modelResolutionSource) ?? agent.model);
  let effectiveEffort = opts.effortOverride ?? agent.effort;
  if (effectiveEffort && effectiveModel && !isValidRoleRef(effectiveModel)) {
    const cap = resolveModelCapabilities(effectiveModel);
    if (cap) {
      effectiveEffort = clampThinkingForModel(effectiveEffort as ThinkingLevel, cap);
    }
  }
  const hasMultiProviderChain = Boolean(
    modelResolutionSource &&
      selectNextFailoverModel(modelResolutionSource, "rate_limit", new Set(effectiveModel ? [effectiveModel] : [])),
  );
  const maxAttempts = Math.max(1, opts.retries ?? (hasMultiProviderChain ? 3 : 2));
  let attempt = 0;
  let finalExitCode = 1;
  let finalStdout = "";
  let finalStderr = "";
  let lastFailoverModel: string | undefined;
  let lastAttemptTimedOut = false;
  let attemptStdoutTruncated = false;
  let attemptStderrTruncated = false;
  const triedModels = new Set<string>();

  while (attempt < maxAttempts) {
    attempt++;
    if (effectiveModel) {
      triedModels.add(effectiveModel);
      triedModels.add(toChildCliModelArg(effectiveModel));
    }
    const effectiveTools = agent.tools && agent.tools.length > 0 ? agent.tools : mapToolNames(resolveAgentTools(agent.name));

    let tmpDir: string | null = null;
    let tmpPromptFile: string | null = null;
    let localStdout = "";
    let localStderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;

    try {
      if (opts.signal?.aborted) {
        throw new Error("Subagent was aborted");
      }
      if (agent.systemPrompt) {
        const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
        tmpDir = tmp.dir;
        tmpPromptFile = tmp.filePath;
      }
      if (opts.signal?.aborted) {
        throw new Error("Subagent was aborted");
      }

      const args = buildSubagentCliArgs({
        effectiveModel,
        effectiveEffort,
        effectiveTools,
        promptFile: tmpPromptFile ?? undefined,
        task,
        parentProvider: opts.parentProvider,
        childDepth: depth.childDepth,
        maxDepth: MAX_SUBAGENT_RECURSION_DEPTH,
      });

      let wasAborted = false;
      let wasTimedOut = false;
      const exitCode = await new Promise<number>((resolve) => {
        const env: Record<string, string> = {
          ...sanitizeSubagentEnv(process.env, {
            childDepth: depth.childDepth,
            maxDepth: MAX_SUBAGENT_RECURSION_DEPTH,
          }),
          PI_SUBAGENT: "1",
          PI_SUBAGENT_DEPTH: String(depth.childDepth),
          PI_PARENT_PID: String(process.pid),
          ...(opts.correlationId ? { PI_CORRELATION_ID: opts.correlationId } : {}),
          PI_SUBAGENT_NAME: agent.name,
        };

        let proc: ReturnType<typeof spawn>;
        try {
          proc = spawn("pi", args, {
            cwd: opts.targetCwd ?? defaultCwd,
            env,
            stdio: ["ignore", "pipe", "pipe"],
            detached: true,
          });
        } catch {
          resolve(1);
          return;
        }

        const pid = typeof proc.pid === "number" && proc.pid > 0 ? proc.pid : undefined;
        if (pid !== undefined) {
          ensureShutdownSweepRegistered();
          activeSubagentPgids.add(pid);
        }

        const stdoutDecoder = new StringDecoder("utf8");
        const stderrDecoder = new StringDecoder("utf8");
        let hasExited = false;
        let settled = false;
        let escalating = false;
        let exitCodeFromExit: number | undefined;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        let updateTimer: ReturnType<typeof setTimeout> | undefined;
        let abortListener: (() => void) | undefined;
        let lastUpdateAt = -Infinity;
        let hasPendingUpdate = false;

        const emitUpdate = () => {
          hasPendingUpdate = false;
          if (!opts.onUpdate || !opts.makeDetails) return;
          lastUpdateAt = performance.now();
          const previewStdout =
            localStdout.length > ON_UPDATE_PREVIEW_CHARS
              ? localStdout.slice(-ON_UPDATE_PREVIEW_CHARS)
              : localStdout;
          const previewStderr =
            localStderr.length > ON_UPDATE_PREVIEW_CHARS
              ? localStderr.slice(-ON_UPDATE_PREVIEW_CHARS)
              : localStderr;
          opts.onUpdate({
            content: [{ type: "text", text: previewStdout || "(subagent executing...)" }],
            details: opts.makeDetails([
              {
                agent: agentName,
                agentSource: agent.source,
                task,
                exitCode: 0,
                stdout: previewStdout,
                stderr: previewStderr,
                model: effectiveModel,
                step: opts.step,
                stepId: opts.stepId,
              },
            ]),
          });
        };

        const scheduleUpdate = () => {
          if (!opts.onUpdate || !opts.makeDetails || settled) return;
          const now = performance.now();
          const elapsed = now - lastUpdateAt;
          if (elapsed >= ON_UPDATE_COALESCE_MS) {
            if (updateTimer) {
              clearTimeout(updateTimer);
              updateTimer = undefined;
            }
            emitUpdate();
            return;
          }
          hasPendingUpdate = true;
          if (!updateTimer) {
            const delay = Math.max(1, Math.ceil(ON_UPDATE_COALESCE_MS - elapsed));
            updateTimer = setTimeout(() => {
              updateTimer = undefined;
              if (!settled && hasPendingUpdate) {
                emitUpdate();
              }
            }, delay);
            updateTimer.unref?.();
          }
        };

        const cleanup = () => {
          if (killTimer) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
            timeoutTimer = undefined;
          }
          if (drainTimer) {
            clearTimeout(drainTimer);
            drainTimer = undefined;
          }
          if (updateTimer) {
            clearTimeout(updateTimer);
            updateTimer = undefined;
          }
          if (abortListener && opts.signal) {
            opts.signal.removeEventListener("abort", abortListener);
            abortListener = undefined;
          }
          if (pid !== undefined) {
            activeSubagentPgids.delete(pid);
            escalatingSubagentPgids.delete(pid);
          }
        };

        const settle = (code: number) => {
          if (settled) return;
          settled = true;
          const stdoutTail = stdoutDecoder.end();
          if (stdoutTail) {
            const nextStdout = appendBoundedTail(
              localStdout,
              stdoutTail,
              MAX_IN_MEMORY_STDOUT_CHARS,
              stdoutTruncated,
            );
            localStdout = nextStdout.text;
            stdoutTruncated = nextStdout.truncated;
            hasPendingUpdate = true;
          }
          const stderrTail = stderrDecoder.end();
          if (stderrTail) {
            const nextStderr = appendBoundedTail(
              localStderr,
              stderrTail,
              MAX_IN_MEMORY_STDERR_CHARS,
              stderrTruncated,
            );
            localStderr = nextStderr.text;
            stderrTruncated = nextStderr.truncated;
          }
          if (hasPendingUpdate && opts.onUpdate && opts.makeDetails) {
            emitUpdate();
          }
          cleanup();
          resolve(code);
        };

        proc.stdout?.on("error", () => {});
        proc.stderr?.on("error", () => {});
        proc.stdout?.on("data", (chunk: Buffer | string) => {
          const decoded = typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
          if (!decoded) return;
          const nextStdout = appendBoundedTail(
            localStdout,
            decoded,
            MAX_IN_MEMORY_STDOUT_CHARS,
            stdoutTruncated,
          );
          localStdout = nextStdout.text;
          stdoutTruncated = nextStdout.truncated;
          scheduleUpdate();
        });

        proc.stderr?.on("data", (chunk: Buffer | string) => {
          const decoded = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
          if (!decoded) return;
          const nextStderr = appendBoundedTail(
            localStderr,
            decoded,
            MAX_IN_MEMORY_STDERR_CHARS,
            stderrTruncated,
          );
          localStderr = nextStderr.text;
          stderrTruncated = nextStderr.truncated;
        });

        const killGroup = (sig: NodeJS.Signals) => {
          if (pid !== undefined) {
            try {
              process.kill(-pid, sig);
              return;
            } catch {}
          }
          if (!hasExited) {
            try {
              proc.kill(sig);
            } catch {}
          }
        };

        const terminateProc = () => {
          if (settled || escalating) return;
          escalating = true;
          killGroup("SIGTERM");
          if (!killTimer && !hasExited) {
            killTimer = setTimeout(() => {
              killTimer = undefined;
              if (!hasExited) killGroup("SIGKILL");
            }, 3000);
            killTimer.unref?.();
          }
        };

        proc.once("exit", (code, sig) => {
          hasExited = true;
          if (pid !== undefined) {
            activeSubagentPgids.delete(pid);
            escalatingSubagentPgids.delete(pid);
          }
          exitCodeFromExit = code ?? (sig ? 1 : 0);
          if (killTimer) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
          if (!settled && !drainTimer) {
            drainTimer = setTimeout(() => {
              drainTimer = undefined;
              try { proc.stdout?.destroy(); } catch {}
              try { proc.stderr?.destroy(); } catch {}
              settle(exitCodeFromExit ?? 0);
            }, STDIO_DRAIN_GRACE_MS);
            drainTimer.unref?.();
          }
        });

        proc.once("close", (code, sig) => {
          settle(code ?? exitCodeFromExit ?? (sig ? 1 : 0));
        });

        proc.once("error", () => {
          settle(1);
        });

        if (timeoutMs !== undefined) {
          timeoutTimer = setTimeout(() => {
            wasTimedOut = true;
            terminateProc();
          }, timeoutMs);
          timeoutTimer.unref?.();
        }

        if (opts.signal) {
          const killProc = () => {
            wasAborted = true;
            terminateProc();
          };
          if (opts.signal.aborted) killProc();
          else {
            abortListener = killProc;
            opts.signal.addEventListener("abort", killProc, { once: true });
          }
        }
      });

      finalExitCode = wasTimedOut && exitCode === 0 ? 1 : exitCode;
      finalStdout = localStdout;
      finalStderr = localStderr;
      lastAttemptTimedOut = wasTimedOut;
      attemptStdoutTruncated = stdoutTruncated;
      attemptStderrTruncated = stderrTruncated;

      if (wasAborted) throw new Error("Subagent was aborted");
      if (wasTimedOut) {
        finalStderr += `${finalStderr && !finalStderr.endsWith("\n") ? "\n" : ""}[Subagent timed out after ${timeoutMs}ms]`;
        break;
      }
      if (exitCode === 0) {
        if (effectiveModel && !isValidRoleRef(effectiveModel)) {
          sharedCircuitBreaker.recordSuccess(effectiveModel);
        }
        break;
      }

      const combined = `${localStdout} ${localStderr}`;
      const { isRateLimit, isTokenExhaustion, isNetwork, status: failureStatus } = classifySubagentFailure(combined);

      const retryAfterMs = parseRetryAfterMs(combined.toLowerCase());
      if (isRateLimit || isNetwork) {
        const breakerKey =
          effectiveModel && !isValidRoleRef(effectiveModel)
            ? effectiveModel
            : (opts.parentProvider ?? "unknown");
        sharedCircuitBreaker.recordFailure(breakerKey, {
          status: failureStatus,
          retryAfterMs,
        });
      }

      if (attempt < maxAttempts && (isRateLimit || isTokenExhaustion || isNetwork)) {
        const trigger = isRateLimit ? "rate_limit" : isTokenExhaustion ? "token_exhaustion" : undefined;
        const failover = selectNextFailoverModel(modelResolutionSource, trigger, triedModels, {
          currentModel: effectiveModel,
          preferDifferentProvider: isRateLimit || isNetwork,
        });
        if (failover && failover !== effectiveModel) {
          lastFailoverModel = failover;
          finalStderr += `\n[Auto-Recovery] Attempt ${attempt} encountered ${isRateLimit ? "rate limit" : isTokenExhaustion ? "token limit" : "network error"}. Escalating model: ${effectiveModel} -> ${failover}\n`;
          effectiveModel = failover;
          if (effectiveEffort && !isValidRoleRef(failover)) {
            const cap = resolveModelCapabilities(failover);
            if (cap) {
              effectiveEffort = clampThinkingForModel(effectiveEffort as ThinkingLevel, cap);
            }
          }
        } else {
          const waitMs = computeJitteredBackoffMs(attempt, {
            baseMs: 1000,
            maxMs: 30_000,
            retryAfterMs,
          });
          await sleepAbortable(waitMs, opts.signal);
        }
        continue;
      }
      break;
    } finally {
      if (tmpPromptFile) {
        try { fs.unlinkSync(tmpPromptFile); } catch {}
      }
      if (tmpDir) {
        try { fs.rmdirSync(tmpDir); } catch {}
      }
    }
  }

  const durationMs = Math.round(performance.now() - agentStartMs);
  const cappedStdout = capTaskOutput(agentName, finalStdout);
  const wasTruncated =
    attemptStdoutTruncated ||
    attemptStderrTruncated ||
    Buffer.byteLength(finalStdout, "utf-8") > PER_TASK_OUTPUT_CAP;
  const baseRes: Omit<SingleResult, "envelope"> = {
    agent: agentName,
    agentSource: agent.source,
    task,
    exitCode: finalExitCode,
    stdout: cappedStdout,
    stderr: finalStderr,
    model: effectiveModel,
    step: opts.step,
    stepId: opts.stepId,
    durationMs,
    retries: attempt - 1,
    failoverModel: lastFailoverModel,
  };
  return {
    ...baseRes,
    envelope: buildSubagentEnvelope(baseRes, {
      timedOut: lastAttemptTimedOut,
      truncated: wasTruncated,
    }),
  };
}

export function computeDagCriticalDepths(steps: WorkflowStep[]): Map<string, number> {
  const idSet = new Set(steps.map((s) => s.id));
  const inDeg = new Map<string, number>();
  const depsOut = new Map<string, string[]>();
  for (const s of steps) {
    inDeg.set(s.id, 0);
    depsOut.set(s.id, []);
  }
  for (const s of steps) {
    const seen = new Set<string>();
    for (const d of s.dependsOn || []) {
      if (!idSet.has(d) || d === s.id || seen.has(d)) continue;
      seen.add(d);
      inDeg.set(s.id, (inDeg.get(s.id) ?? 0) + 1);
      depsOut.get(d)!.push(s.id);
    }
  }
  const topo: string[] = [];
  for (const s of steps) {
    if ((inDeg.get(s.id) ?? 0) === 0) topo.push(s.id);
  }
  let head = 0;
  while (head < topo.length) {
    const cur = topo[head++];
    for (const nextId of depsOut.get(cur) || []) {
      const nextDeg = (inDeg.get(nextId) ?? 0) - 1;
      inDeg.set(nextId, nextDeg);
      if (nextDeg === 0) topo.push(nextId);
    }
  }
  const depths = new Map<string, number>();
  for (let i = topo.length - 1; i >= 0; i--) {
    const id = topo[i];
    let maxChild = -1;
    for (const nextId of depsOut.get(id) || []) {
      const d = depths.get(nextId) ?? 0;
      if (d > maxChild) maxChild = d;
    }
    depths.set(id, maxChild + 1);
  }
  for (const s of steps) {
    if (!depths.has(s.id)) depths.set(s.id, 0);
  }
  return depths;
}

export async function executeWorkflowDag(
  defaultCwd: string,
  agents: AgentConfig[],
  steps: WorkflowStep[],
  options?: {
    correlationId?: string;
    parentProvider?: string;
    signal?: AbortSignal;
    adaptiveLimiter?: {
      getLimit(): number;
      onSuccess(rttMs: number): number;
      onFailure(): number;
    };
    onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: SubagentDetails }) => void;
    makeDetails?: (results: SingleResult[]) => SubagentDetails;
  },
): Promise<{ results: SingleResult[]; allSucceeded: boolean }> {
  const correlationId = options?.correlationId ?? `wf-${Date.now().toString(36)}`;
  const maxTotalConcurrency = Math.max(...Object.values(CATEGORY_CONCURRENCY_LIMITS));
  const concurrentCodingIds = detectConcurrentCodingSteps(steps);
  const criticalDepths = computeDagCriticalDepths(steps);
  const stepInputIndex = new Map<string, number>();
  steps.forEach((s, idx) => stepInputIndex.set(s.id, idx));
  const orderedSteps = [...steps].sort(
    (a, b) =>
      (criticalDepths.get(b.id) ?? 0) - (criticalDepths.get(a.id) ?? 0) ||
      (stepInputIndex.get(a.id) ?? 0) - (stepInputIndex.get(b.id) ?? 0),
  );
  const stepResults = new Map<string, SingleResult>();
  const remainingDeps = new Map<string, Set<string>>();
  const dependents = new Map<string, string[]>();
  const stepCategories = new Map<string, AgentCategory>();
  const activeOwnedPaths = new Map<string, string[]>();
  const completedWorktrees: Array<{
    stepId: string;
    worktreePath: string;
    branchName: string;
    baseSha?: string;
    ownsPaths?: string[];
    hasChanges: boolean;
    exitCode: number;
    res: SingleResult;
  }> = [];
  const activeByCategory: Record<AgentCategory, number> = {
    coding: 0,
    research: 0,
    benchmark: 0,
    testing: 0,
    debugging: 0,
    review: 0,
    general: 0,
  };

  for (const s of steps) {
    const deps = new Set(s.dependsOn || []);
    remainingDeps.set(s.id, deps);
    stepCategories.set(s.id, inferTaskCategory(s.agent, s.task));
    for (const d of deps) {
      if (!dependents.has(d)) dependents.set(d, []);
      dependents.get(d)!.push(s.id);
    }
  }

  const activePromises = new Set<Promise<void>>();
  let dagWtCore: Awaited<ReturnType<typeof loadWorktreeCore>> | null = null;
  let dagWtCorePending: Promise<Awaited<ReturnType<typeof loadWorktreeCore>>> | null = null;
  const getDagWorktreeCore = (): Promise<Awaited<ReturnType<typeof loadWorktreeCore>>> => {
    if (!dagWtCorePending) {
      dagWtCorePending = loadWorktreeCore().then(
        (mod) => {
          dagWtCore = mod;
          return mod;
        },
        (err) => {
          dagWtCorePending = null;
          throw err;
        },
      );
    }
    return dagWtCorePending;
  };

  let dagMeshCore: Awaited<ReturnType<typeof loadMeshCore>> | null = null;
  let dagMeshCorePending: Promise<Awaited<ReturnType<typeof loadMeshCore>>> | null = null;
  const getDagMeshCore = (): Promise<Awaited<ReturnType<typeof loadMeshCore>>> => {
    if (!dagMeshCorePending) {
      dagMeshCorePending = loadMeshCore().then(
        (mod) => {
          dagMeshCore = mod;
          return mod;
        },
        (err) => {
          dagMeshCorePending = null;
          throw err;
        },
      );
    }
    return dagMeshCorePending;
  };

  let adaptiveLimiter: {
    getLimit(): number;
    onSuccess(rttMs: number): number;
    onFailure(): number;
  } | null = options?.adaptiveLimiter ?? null;
  if (!adaptiveLimiter && !options?.signal?.aborted && steps.length > 0) {
    try {
      const { AdaptiveConcurrencyLimiter } = dagMeshCore ?? (await getDagMeshCore());
      adaptiveLimiter = new AdaptiveConcurrencyLimiter({
        minLimit: 1,
        maxLimit: maxTotalConcurrency,
        initialLimit: maxTotalConcurrency,
      });
    } catch {}
  }

  function broadcastProgress() {
    if (options?.onUpdate && options?.makeDetails) {
      const allRes: SingleResult[] = [];
      let completed = 0;
      let failed = 0;
      let skipped = 0;
      for (const r of stepResults.values()) {
        allRes.push(r);
        if (r.exitCode === 0) {
          completed++;
        } else if (r.stdout.includes("Skipped:")) {
          skipped++;
        } else {
          failed++;
        }
      }
      const activeNames = activePromises.size;

      const summary = `[Workflow DAG] Progress: ${allRes.length}/${steps.length} | Active: ${activeNames} | Succeeded: ${completed} | Failed: ${failed} | Skipped: ${skipped}`;
      options.onUpdate({
        content: [{ type: "text", text: summary }],
        details: options.makeDetails(allRes),
      });
    }
  }

  async function scheduleReady(): Promise<void> {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const s of orderedSteps) {
        if (stepResults.has(s.id)) continue;
        if (activeOwnedPaths.has(s.id)) continue;
        const deps = remainingDeps.get(s.id);
        if (!deps || deps.size > 0) continue;
        if (options?.signal?.aborted) return;

        const failedDep = (s.dependsOn || []).find((d) => {
          const depRes = stepResults.get(d);
          return !depRes || depRes.exitCode !== 0;
        });

        if (failedDep) {
          const baseSkipped: Omit<SingleResult, "envelope"> = {
            agent: s.agent,
            agentSource: "workflow",
            task: s.task,
            exitCode: 1,
            stdout: `Skipped: dependency "${failedDep}" did not succeed.`,
            stderr: `Blocked by upstream failure in step "${failedDep}".`,
            stepId: s.id,
            durationMs: 0,
          };
          const skippedResult: SingleResult = {
            ...baseSkipped,
            envelope: buildSubagentEnvelope(baseSkipped, { status: "skipped" }),
          };
          stepResults.set(s.id, skippedResult);
          for (const nextId of dependents.get(s.id) || []) {
            remainingDeps.get(nextId)?.delete(s.id);
          }
          broadcastProgress();
          progressed = true;
          continue;
        }

        const stepCat = stepCategories.get(s.id) ?? "general";
        const effectiveTotalCap = adaptiveLimiter
          ? Math.min(maxTotalConcurrency, adaptiveLimiter.getLimit())
          : maxTotalConcurrency;
        if (
          activePromises.size >= effectiveTotalCap ||
          activeByCategory[stepCat] >= CATEGORY_CONCURRENCY_LIMITS[stepCat]
        ) {
          continue;
        }

        if (Array.isArray(s.ownsPaths) && s.ownsPaths.length > 0 && activeOwnedPaths.size > 0) {
          const { detectPathOverlap } = dagWtCore ?? (await getDagWorktreeCore());
          let blockedByWriteContract = false;
          for (const activePaths of activeOwnedPaths.values()) {
            if (detectPathOverlap(s.ownsPaths, activePaths)) {
              blockedByWriteContract = true;
              break;
            }
          }
          if (blockedByWriteContract) continue;
        }

        const depOutputs: Array<{ id: string; output: string }> = [];
        for (const depId of s.dependsOn || []) {
          const depRes = stepResults.get(depId);
          if (depRes) {
            depOutputs.push({
              id: depId,
              output: formatBoundedDagHandoff(depId, depRes.stdout, stepCat, correlationId),
            });
          }
        }
        const interpolatedTask = interpolateWorkflowTask(s.task, depOutputs);
        const shouldIsolateWorktree =
          s.worktree === true || (s.worktree === undefined && !s.cwd && concurrentCodingIds.has(s.id));

        activeOwnedPaths.set(s.id, s.ownsPaths ?? []);
        activeByCategory[stepCat]++;
        const taskPromise = (async () => {
          const taskStart = performance.now();
          let targetCwd = s.cwd;
          let allocatedWt: { worktreePath: string; branchName: string; baseSha?: string } | null = null;
          let res: SingleResult | undefined;
          let hasChanges = false;
          try {
            if (shouldIsolateWorktree) {
              const wtMod = dagWtCore ?? (await getDagWorktreeCore());
              const safeTaskId = `${correlationId}-${s.id}`;
              const alloc = await allocateWorktreeWithMutex(defaultCwd, safeTaskId, wtMod, options?.signal);
              if (alloc.success) {
                targetCwd = alloc.worktreePath;
                allocatedWt = alloc;
              }
            }
            const t0 = performance.now();
            res = await runSingleAgent(
              defaultCwd,
              agents,
              s.agent,
              interpolatedTask,
              {
                targetCwd,
                stepId: s.id,
                modelOverride: s.model,
                effortOverride: s.effort,
                parentProvider: options?.parentProvider,
                retries: s.retries,
                correlationId,
                signal: options?.signal,
              },
            );

            res.stepId = s.id;
            res.durationMs = performance.now() - t0;
            if (res.envelope) res.envelope.durationMs = res.durationMs;

            if (adaptiveLimiter) {
              if (res.exitCode === 0) {
                adaptiveLimiter.onSuccess(Math.max(0.001, res.durationMs));
              } else {
                const failure = classifySubagentFailure(`${res.stdout} ${res.stderr}`);
                if (failure.isRateLimit || failure.isNetwork) {
                  adaptiveLimiter.onFailure();
                }
              }
            }

            if (allocatedWt) {
              const wtMod = dagWtCore ?? (await getDagWorktreeCore());
              hasChanges = await preserveWorktreeChanges(defaultCwd, allocatedWt, correlationId, res, wtMod);
              completedWorktrees.push({
                stepId: s.id,
                worktreePath: allocatedWt.worktreePath,
                branchName: allocatedWt.branchName,
                baseSha: allocatedWt.baseSha,
                ownsPaths: s.ownsPaths,
                hasChanges,
                exitCode: res.exitCode,
                res,
              });
            }

            stepResults.set(s.id, res);

            try {
              const { BlackboardStream, StigmergyBoard } = dagMeshCore ?? (await getDagMeshCore());
              const stream = new BlackboardStream({ correlationId });
              await stream.append({
                id: `evt-${s.id}-${Date.now()}`,
                topic: res.exitCode === 0 ? "verification" : "critique",
                sender: { id: s.agent, role: "worker" },
                correlationId,
                timestamp: Date.now(),
                payload: {
                  stepId: s.id,
                  agent: s.agent,
                  exitCode: res.exitCode,
                  durationMs: res.durationMs,
                  outputPreview: res.stdout.slice(0, 300),
                },
              });
              if (res.exitCode !== 0 || hasChanges) {
                const stigPath = path.join(path.dirname(stream.getFilePath()), "stigmergy.json");
                await withStigmergyLock(stigPath, () => {
                  const board = new StigmergyBoard();
                  board.loadFromDisk(stigPath);
                  if (res!.exitCode !== 0) {
                    board.emit("failing_test", s.id, s.agent, res!.stderr.slice(0, 120));
                    board.persistToDisk(stigPath);
                  } else if (hasChanges) {
                    board.emit("patch_ready", res!.modifiedFiles?.[0] ?? s.id, s.agent);
                    board.persistToDisk(stigPath);
                  }
                });
              }
            } catch {}

            for (const nextId of dependents.get(s.id) || []) {
              remainingDeps.get(nextId)?.delete(s.id);
            }
          } catch (err: any) {
            const errMsg = err?.message ?? String(err);
            if (adaptiveLimiter) {
              const failure = classifySubagentFailure(errMsg);
              if (failure.isRateLimit || failure.isNetwork) {
                adaptiveLimiter.onFailure();
              }
            }
            stepResults.set(s.id, makeFailedStepResult(s.id, s.agent, interpolatedTask, errMsg, performance.now() - taskStart));
            if (allocatedWt) {
              completedWorktrees.push({
                stepId: s.id,
                worktreePath: allocatedWt.worktreePath,
                branchName: allocatedWt.branchName,
                baseSha: allocatedWt.baseSha,
                ownsPaths: s.ownsPaths,
                hasChanges: false,
                exitCode: 1,
                res: stepResults.get(s.id)!,
              });
            }
            for (const nextId of dependents.get(s.id) || []) {
              remainingDeps.get(nextId)?.delete(s.id);
            }
          } finally {
            activeOwnedPaths.delete(s.id);
            if (allocatedWt && (!hasChanges || (res && res.exitCode !== 0))) {
              const wtMod = dagWtCore ?? (await getDagWorktreeCore());
              await releaseWorktreeWithMutex(defaultCwd, allocatedWt.worktreePath, allocatedWt.branchName, wtMod);
            }
            broadcastProgress();
          }
        })();

        activePromises.add(taskPromise);
        taskPromise.finally(() => {
          activeByCategory[stepCat] = Math.max(0, activeByCategory[stepCat] - 1);
          activePromises.delete(taskPromise);
        });

        const latestTotalCap = adaptiveLimiter
          ? Math.min(maxTotalConcurrency, adaptiveLimiter.getLimit())
          : maxTotalConcurrency;
        if (activePromises.size >= latestTotalCap) break;
      }
    }
  }

  try {
    while (stepResults.size < steps.length) {
      await scheduleReady();
      if (activePromises.size === 0) {
        break;
      }
      await Promise.race(activePromises);
    }

    const mergeCandidates = completedWorktrees.filter((w) => w.hasChanges && w.exitCode === 0);
    if (mergeCandidates.length >= 2) {
      try {
        const { WorktreeMergeQueue } = dagWtCore ?? (await getDagWorktreeCore());
        const queue = new WorktreeMergeQueue(defaultCwd);
        for (const w of mergeCandidates) {
          queue.enqueue({
            taskId: w.stepId,
            worktreePath: w.worktreePath,
            branchName: w.branchName,
            baseSha: w.baseSha,
            ownsPaths: w.ownsPaths,
          });
        }
        const report = await queue.process({ landToRepo: false });
        for (const f of report.failed) {
          const item = mergeCandidates.find((c) => c.stepId === f.taskId);
          if (item) {
            item.res.stdout += `\n\n[WorktreeMergeQueue ${f.status}: ${f.conflictedFiles?.join(", ") || f.error || ""}]`;
          }
        }
        if (report.merged.length > 0 && report.integrationHead) {
          const lastMerged = mergeCandidates.find((c) => c.stepId === report.merged[report.merged.length - 1].taskId);
          if (lastMerged) {
            lastMerged.res.stdout += `\n[WorktreeMergeQueue integrated ${report.merged.length}/${mergeCandidates.length} branch(es) @ ${report.integrationHead.slice(0, 8)}]`;
          }
        }
      } catch {}
    }
  } finally {
    const remaining = completedWorktrees.filter((w) => w.hasChanges && w.exitCode === 0);
    if (remaining.length > 0) {
      const wtMod = dagWtCore ?? (await getDagWorktreeCore());
      for (const w of remaining) {
        await releaseWorktreeWithMutex(defaultCwd, w.worktreePath, w.branchName, wtMod);
      }
    }
  }

  const finalResults = steps.map(
    (s) =>
      stepResults.get(s.id) ??
      makeFailedStepResult(s.id, s.agent, s.task, options?.signal?.aborted ? "Aborted before execution" : "Unscheduled due to upstream abort/deadlock", 0),
  );
  const allSucceeded = finalResults.every((r) => r.exitCode === 0);
  return { results: finalResults, allSucceeded };
}

export async function executeSubagentTool(params: any, signal: AbortSignal | undefined, onUpdate: any, ctx: any) {
  // Refuse before any mode dispatch so no chain/parallel/DAG step can spawn past the cap.
  const depth = checkSubagentSpawnDepth(process.env);
  if (!depth.ok) {
    return {
      content: [{ type: "text" as const, text: depth.error }],
      isError: true,
      details: { mode: "single" as const, results: [] },
    };
  }
  const agents = discoverAgents(ctx.cwd);
  const hasChain = (params.chain?.length ?? 0) > 0;
  const hasTasks = (params.tasks?.length ?? 0) > 0;
  const hasWorkflow = (params.workflow?.length ?? 0) > 0;
  const hasSingle = Boolean(params.task && !hasChain && !hasTasks && !hasWorkflow);
  const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle) + Number(hasWorkflow);

  const makeDetails = (mode: "single" | "parallel" | "chain" | "workflow") => (results: SingleResult[]): SubagentDetails => ({
    mode,
    results,
  });

  if (modeCount !== 1) {
    const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
    return {
      content: [
        {
          type: "text" as const,
          text: `Invalid parameters. Provide exactly one of 'task' (with optional 'agent'), 'tasks', 'chain', or 'workflow'.\nAvailable agents: ${available}`,
        },
      ],
      details: makeDetails("single")([]),
    };
  }

  if (hasSingle && params.task) {
    const targetCwd = params.cwd ? path.resolve(ctx.cwd, params.cwd) : ctx.cwd;
    const targetAgent = (!params.agent || params.agent.toLowerCase() === "auto")
      ? inferAgentFromTask(params.task, targetCwd, agents)
      : params.agent;
    const result = await runSingleAgent(
      ctx.cwd,
      agents,
      targetAgent,
      params.task,
      {
        targetCwd: params.cwd,
        parentProvider: ctx.model?.provider,
        signal,
        onUpdate,
        makeDetails: makeDetails("single"),
      },
    );
    const isError = result.exitCode !== 0;
    const text = result.stdout.trim() || (isError ? result.stderr.trim() || "Agent failed." : "(no output)");
    return {
      content: [{ type: "text" as const, text }],
      isError,
      details: makeDetails("single")([result]),
    };
  }

  if (params.chain && params.chain.length > 0) {
    const results: SingleResult[] = [];
    let previousOutput = "";
    const chainCorrelationId = `chain-${Date.now().toString(36)}`;

    for (let i = 0; i < params.chain.length; i++) {
      const step = params.chain[i];
      const targetCwd = step.cwd ? path.resolve(ctx.cwd, step.cwd) : ctx.cwd;
      const targetAgent = (!step.agent || step.agent.toLowerCase() === "auto")
        ? inferAgentFromTask(step.task, targetCwd, agents)
        : step.agent;
      const targetCategory = inferTaskCategory(targetAgent, step.task);
      const boundedPrev =
        i > 0
          ? formatBoundedDagHandoff(`chain-step-${i}`, previousOutput, targetCategory, chainCorrelationId)
          : "";
      const taskWithContext = step.task.replace(/\{previous\}/g, () => boundedPrev);

      const result = await runSingleAgent(
        ctx.cwd,
        agents,
        targetAgent,
        taskWithContext,
        {
          targetCwd: step.cwd,
          step: i + 1,
          parentProvider: ctx.model?.provider,
          correlationId: chainCorrelationId,
          signal,
          onUpdate: (partial) => {
            if (onUpdate) {
              onUpdate({
                content: partial.content,
                details: makeDetails("chain")([...results, partial.details.results[0]]),
              });
            }
          },
          makeDetails: makeDetails("chain"),
        },
      );

      results.push(result);
      if (result.exitCode !== 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Chain failed at step ${i + 1} (${targetAgent}):\n${result.stderr || result.stdout}`,
            },
          ],
          isError: true,
          details: makeDetails("chain")(results),
        };
      }
      previousOutput = result.stdout.trim();
    }

    return {
      content: [{ type: "text" as const, text: previousOutput || "(chain complete with no output)" }],
      details: makeDetails("chain")(results),
    };
  }

  if (params.tasks && params.tasks.length > 0) {
    if (params.tasks.length > MAX_PARALLEL_TASKS) {
      return {
        content: [{ type: "text" as const, text: `Too many parallel tasks (${params.tasks.length}). Max allowed is ${MAX_PARALLEL_TASKS}.` }],
        isError: true,
        details: makeDetails("parallel")([]),
      };
    }

    const effectiveTasks = params.tasks.map((t: any) => {
      const targetCwd = t.cwd ? path.resolve(ctx.cwd, t.cwd) : ctx.cwd;
      return {
        ...t,
        agent: (!t.agent || t.agent.toLowerCase() === "auto")
          ? inferAgentFromTask(t.task, targetCwd, agents)
          : t.agent,
      };
    });

    let effectiveConcurrency = calculateEffectiveConcurrency(effectiveTasks);
    try {
      const { selectSelfOrganizingTopology } = await loadMeshCore();
      const { detectPathOverlap } = await loadWorktreeCore();
      const categories = effectiveTasks.map((t: any) => inferTaskCategory(t.agent, t.task));
      const hasCoding = categories.some((c: AgentCategory) => c === "coding");
      const hasRisky = hasCoding || categories.some((c: AgentCategory) => c === "review" || c === "debugging");
      if (hasCoding || effectiveTasks.length <= 2) {
        let overlap: "low" | "high" = "low";
        const hasExplicitContracts = effectiveTasks.some((t: any) => Array.isArray(t.ownsPaths) && t.ownsPaths.length > 0);
        if (hasExplicitContracts) {
          for (let i = 0; i < effectiveTasks.length && overlap === "low"; i++) {
            for (let j = i + 1; j < effectiveTasks.length; j++) {
              if (detectPathOverlap(effectiveTasks[i].ownsPaths, effectiveTasks[j].ownsPaths)) {
                overlap = "high";
                break;
              }
            }
          }
        } else {
          const seenFiles = new Set<string>();
          for (const t of effectiveTasks) {
            const mentioned = new Set<string>(t.task.match(/[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8}/g) ?? []);
            for (const f of mentioned) {
              if (seenFiles.has(f)) {
                overlap = "high";
                break;
              }
              seenFiles.add(f);
            }
            if (overlap === "high") break;
          }
        }
        const topo = selectSelfOrganizingTopology({
          estimatedTasks: effectiveTasks.length,
          fileOverlap: overlap,
          risk: hasRisky ? "high" : "low",
        });
        effectiveConcurrency = Math.max(1, Math.min(effectiveConcurrency, topo.maxParallel));
      }
    } catch {}
    const parallelCorrelationId = `par-${Date.now().toString(36)}`;
    const completedParallelWts: Array<{
      taskId: string;
      worktreePath: string;
      branchName: string;
      baseSha?: string;
      ownsPaths?: string[];
      res: SingleResult;
    }> = [];
    let allResults: SingleResult[];
    try {
      allResults = await runTasksInParallelPool(
        effectiveTasks,
        effectiveConcurrency,
        async (t: any, idx: number) => {
          let targetCwd = t.cwd;
          let allocatedWt: { worktreePath: string; branchName: string; baseSha?: string } | null = null;
          const category = inferTaskCategory(t.agent, t.task);

          if (category === "coding" && !targetCwd) {
            const safeId = `subagent-${idx + 1}-${Date.now().toString(36)}`;
            const alloc = await allocateWorktreeWithMutex(ctx.cwd, safeId, undefined, signal);
            if (alloc.success) {
              targetCwd = alloc.worktreePath;
              allocatedWt = alloc;
            }
          }

          let hasChanges = false;
          let res: SingleResult | undefined;
          try {
            res = await runSingleAgent(
              ctx.cwd,
              agents,
              t.agent,
              t.task,
              {
                targetCwd,
                step: idx + 1,
                parentProvider: ctx.model?.provider,
                correlationId: parallelCorrelationId,
                signal,
                makeDetails: makeDetails("parallel"),
              },
            );

            if (allocatedWt) {
              hasChanges = await preserveWorktreeChanges(ctx.cwd, allocatedWt, parallelCorrelationId, res);
              if (hasChanges && res.exitCode === 0) {
                completedParallelWts.push({
                  taskId: `task-${idx + 1}`,
                  worktreePath: allocatedWt.worktreePath,
                  branchName: allocatedWt.branchName,
                  baseSha: allocatedWt.baseSha,
                  ownsPaths: t.ownsPaths,
                  res,
                });
              }
            }

            return res;
          } finally {
            if (allocatedWt && (!hasChanges || (res && res.exitCode !== 0))) {
              await releaseWorktreeWithMutex(ctx.cwd, allocatedWt.worktreePath, allocatedWt.branchName);
            }
          }
        },
        (completed, total, latest) => {
          if (onUpdate) {
            onUpdate({
              content: [
                {
                  type: "text",
                  text: `[Parallel Pool] Running with concurrency ${effectiveConcurrency} | Progress: ${completed}/${total} tasks completed (Latest: ${latest.agent} ${latest.exitCode === 0 ? "✓" : "✗"})`,
                },
              ],
              details: makeDetails("parallel")([]),
            });
          }
        },
        signal,
      );

      if (completedParallelWts.length >= 2) {
        try {
          const { WorktreeMergeQueue } = await loadWorktreeCore();
          const queue = new WorktreeMergeQueue(ctx.cwd);
          for (const w of completedParallelWts) queue.enqueue(w);
          const report = await queue.process({ landToRepo: false });
          for (const f of report.failed) {
            const item = completedParallelWts.find((w) => w.taskId === f.taskId);
            if (item) item.res.stdout += `\n\n[WorktreeMergeQueue ${f.status}: ${f.conflictedFiles?.join(", ") || f.error || ""}]`;
          }
        } catch {}
      }
    } finally {
      if (completedParallelWts.length > 0) {
        for (const w of completedParallelWts) {
          await releaseWorktreeWithMutex(ctx.cwd, w.worktreePath, w.branchName);
        }
      }
    }

    return {
      content: [
        {
          type: "text" as const,
          text: formatParallelAggregateSummary(allResults, effectiveConcurrency),
        },
      ],
      details: makeDetails("parallel")(allResults),
    };
  }

  if (params.workflow && params.workflow.length > 0) {
    const effectiveWorkflow = params.workflow.map((s: any) => {
      const targetCwd = s.cwd ? path.resolve(ctx.cwd, s.cwd) : ctx.cwd;
      return {
        ...s,
        agent: (!s.agent || s.agent.toLowerCase() === "auto")
          ? inferAgentFromTask(s.task, targetCwd, agents)
          : s.agent,
      };
    });
    const validation = validateWorkflowDag(effectiveWorkflow);
    if (!validation.valid) {
      return {
        content: [{ type: "text" as const, text: `Invalid workflow DAG:\n${validation.error}` }],
        isError: true,
        details: makeDetails("workflow")([]),
      };
    }

    const { results: wfResults, allSucceeded } = await executeWorkflowDag(
      ctx.cwd,
      agents,
      effectiveWorkflow,
      {
        parentProvider: ctx.model?.provider,
        signal,
        onUpdate,
        makeDetails: (r) => makeDetails("workflow")(r),
      },
    );

    const summaries = wfResults.map((r) => {
      const icon = r.exitCode === 0 ? "✓" : r.stdout.includes("Skipped:") ? "⊘" : "✗";
      const out = r.stdout.trim() || r.stderr.trim() || "(no output)";
      return `### [${r.stepId || r.agent}] (${r.agent}) ${icon} ${
        r.exitCode === 0 ? "Success" : r.stdout.includes("Skipped:") ? "Skipped" : "Failed"
      }${r.failoverModel ? ` (Failover: ${r.failoverModel})` : ""}${
        r.worktree ? ` [Worktree: ${r.worktree}]` : ""
      }\n\n${out}`;
    });

    const successCount = wfResults.filter((r) => r.exitCode === 0).length;
    const total = wfResults.length;

    return {
      content: [
        {
          type: "text" as const,
          text: `Workflow DAG: ${successCount}/${total} steps succeeded${
            allSucceeded
              ? " (All steps completed successfully)"
              : " (Some steps failed or were skipped)"
          }\n\n${summaries.join("\n\n---\n\n")}`,
        },
      ],
      isError: !allSucceeded,
      details: makeDetails("workflow")(wfResults),
    };
  }

  return {
    content: [{ type: "text" as const, text: "No actions executed." }],
    details: makeDetails("single")([]),
  };
}

export async function handleAgentListCommand(ctx: any): Promise<void> {
  const agents = discoverAgents(ctx.cwd);
  if (agents.length === 0) {
    ctx.ui.notify("No specialized subagents found in ~/.pi/agent/agents or .pi/agents", "warning");
    return;
  }

  let msg = `Available Subagents (${agents.length}):\n`;
  for (const a of agents) {
    msg += `\n• ${a.name} [${a.source}]: ${a.description.slice(0, 80)}...`;
  }
  ctx.ui.notify(msg, "info");
}

export async function handleAgentCommand(pi: ExtensionAPI, args: string | undefined, ctx: any): Promise<void> {
  if (!args || !args.trim()) {
    ctx.ui.notify("Usage: /agent [name|auto] <task>", "warning");
    return;
  }
  const agents = discoverAgents(ctx.cwd);
  const spaceIdx = args.indexOf(" ");
  let targetAgent = "auto";
  let taskText = args.trim();

  if (spaceIdx !== -1) {
    const candidateName = args.slice(0, spaceIdx).trim();
    if (candidateName.toLowerCase() === "auto" || agents.some((a) => a.name === candidateName)) {
      targetAgent = candidateName;
      taskText = args.slice(spaceIdx + 1).trim();
    }
  }

  if (targetAgent === "auto") {
    targetAgent = inferAgentFromTask(taskText, ctx.cwd, agents);
  }

  ctx.ui.notify(`Auto-routing to agent [${targetAgent}]...`, "info");
  void pi.sendUserMessage(`Delegate to subagent "${targetAgent}" with task: ${taskText}`);
}

export async function handleWorkflowCommand(args: string | undefined, ctx: any): Promise<void> {
  const sub = (args || "status").trim().toLowerCase();
  const wtMod = await loadWorktreeCore();
  if (sub === "cleanup") {
    const list = wtMod.listAllocatedWorktrees(ctx.cwd);
    let cleaned = 0;
    for (const wt of list) {
      const res = await releaseWorktreeWithMutex(ctx.cwd, wt, undefined, wtMod);
      if (res.success) cleaned++;
    }
    ctx.ui.notify(`Cleaned up ${cleaned}/${list.length} workflow task worktrees.`, "info");
  } else {
    const activeWts = wtMod.listAllocatedWorktrees(ctx.cwd);
    ctx.ui.notify(
      `Autonomous Multi-Agent Workflow Engine\n\n• Supported Modes: single, parallel pool, sequential chain, and dynamic DAG (with dependency interpolation and auto-worktree isolation)\n• Active Worktrees: ${activeWts.length}\n• SSoT Concurrency Bounds: Coding(${CATEGORY_CONCURRENCY_LIMITS.coding}), Research(${CATEGORY_CONCURRENCY_LIMITS.research}), Testing(${CATEGORY_CONCURRENCY_LIMITS.testing}), Benchmark(${CATEGORY_CONCURRENCY_LIMITS.benchmark}), Debugging(${CATEGORY_CONCURRENCY_LIMITS.debugging}), Review(${CATEGORY_CONCURRENCY_LIMITS.review})`,
      "info",
    );
  }
}
