/**
 * Cold-split runtime helpers for evolution-hub.ts.
 *
 * Loaded lazily on demand for continual harness refinement (/refine, /models-update,
 * harness_refine), skill synthesis (synthesize_skill, /synthesize-skill), and /state.
 */

import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type AppliedRefinementRecord, evaluateTargetBudget, hasUnsafeHarnessChar, readFdBounded } from "./continual-harness-core";
import { writeFileAtomic } from "./fs-atomic";
import {
  applyPatch,
  type ConcurrentPatch,
  type ExecutionState,
  formatCasConflictDiagnostic,
  formatStateDigest,
  mergeConcurrentPatches,
  permissiveSchema,
  type SchemaField,
  type SkillStateSchema,
  type StatePatch,
  stateFootprintChars,
  validateSchemaFields,
} from "./skill-state-core";
import {
  extractTrace,
  findOverlappingSkill,
  findShadowingSkill,
  formatSkillMarkdown,
  getSkillsDirectory,
  sanitizeSkillName,
  saveSkill,
  type SkillSpec,
  synthesizeSkillFromTrace,
  type TaskExecutionTrace,
} from "./skill-synthesizer-core";

export type RefineResult = { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> };

const resolveUserHome = (): string => process.env.HOME || os.homedir();
export const getSessionsDir = (_ctx?: any): string => path.join(resolveUserHome(), ".pi", "agent", "sessions");
export const getTelemetryDir = (): string => path.join(resolveUserHome(), ".pi", "agent", "telemetry");

function textResult(text: string, details: Record<string, unknown> = {}): RefineResult {
  return { content: [{ type: "text", text }], details };
}

export type QuarantineStatus = "canary" | "promoted" | "quarantined";
export type QuarantinedRefinementRecord = AppliedRefinementRecord & {
  quarantineStatus?: QuarantineStatus;
  quarantinedReason?: string;
  promotedAt?: number;
};

export interface EvaluateRegressionsOptions {
  signal?: AbortSignal;
  checkCrossSignatureForgetting?: boolean;
  tailWindowOnOversize?: boolean;
  dispersion?: number;
}

export async function evaluateAppliedRegressions(
  sessionsDir: string,
  ledgerPath = path.join(getTelemetryDir(), "refinement-ledger.json"),
  opts?: EvaluateRegressionsOptions,
): Promise<string[]> {
  const core = await import("./continual-harness-core");
  const initialRecords = core.loadRefinementLedger(ledgerPath) as QuarantinedRefinementRecord[];
  if (initialRecords.filter((r) => !r.rolledBackAt).length === 0) return [];

  return withStoreLockAsync(
    ledgerPath,
    () => {
      const records = core.loadRefinementLedger(ledgerPath) as QuarantinedRefinementRecord[];
      const active = records.filter((r) => !r.rolledBackAt);
      if (active.length === 0) return [];

      const now = Date.now();
      const notices: string[] = [];
      type ScanBundle = {
        win: ReturnType<typeof core.scanSessionErrorWindow>;
        traceSigs: ReturnType<typeof core.scanEvolutionTraces>;
        mergedSigs: ReturnType<typeof core.mergeFailureSignatures>;
        currentFriction: number;
        currentSigFrictions: ReturnType<typeof core.signatureFrictionMap>;
        postTelemetry: ReturnType<typeof core.summarizeSessionTelemetry>;
      };
      const scanCache = new Map<number, ScanBundle>();
      const getScanBundle = (appliedAt: number): ScanBundle => {
        const key = Number.isFinite(appliedAt) && appliedAt > 0 ? appliedAt : 0;
        let bundle = scanCache.get(key);
        if (!bundle) {
          const win = core.scanSessionErrorWindow(sessionsDir, 7, undefined, key);
          const traceSigs = core.scanEvolutionTraces(undefined, 7, key);
          const mergedSigs = core.mergeFailureSignatures(win.signatures, traceSigs);
          const currentFriction = core.computeSessionFriction(mergedSigs);
          const currentSigFrictions = core.signatureFrictionMap(mergedSigs);
          const postTelemetry = opts?.tailWindowOnOversize
            ? core.summarizeSessionTelemetry(undefined, key, { tailWindowOnOversize: true })
            : core.summarizeSessionTelemetry(undefined, key);
          bundle = { win, traceSigs, mergedSigs, currentFriction, currentSigFrictions, postTelemetry };
          scanCache.set(key, bundle);
        }
        return bundle;
      };

      const updated: QuarantinedRefinementRecord[] = records.map((r) => {
        if (r.rolledBackAt) return r;
        const { win, currentFriction, currentSigFrictions, postTelemetry } = getScanBundle(r.appliedAt);
        const postRate = currentFriction / Math.max(1, win.sessionCount);
        const baseRate = r.baselineFrictionRate ?? r.baselineFriction / Math.max(1, r.baselineSessionCount ?? 1);
        const observedPostSessions = Math.max(win.sessionCount, postTelemetry.sessions);
        const realizedPareto = core.evaluateRealizedParetoDelta(
          r.baselineTelemetry,
          postTelemetry,
          baseRate,
          postRate,
          now,
          { sampleSessions: observedPostSessions },
        );

        const step = core.evaluateRegressionStep(r, currentFriction, 2, currentSigFrictions, {
          postApplySessions: win.sessionCount,
          minSessions: 3,
          baselineSessions: r.baselineSessionCount ?? 1,
          ...(opts?.checkCrossSignatureForgetting === true ? { checkCrossSignatureForgetting: true } : {}),
          ...(opts?.dispersion !== undefined && Number.isFinite(opts.dispersion) && opts.dispersion > 0
            ? { dispersion: opts.dispersion }
            : {}),
        });

        let completionCollapsed = false;
        let collapseReason = "";
        if (
          r.baselineTelemetry &&
          r.baselineTelemetry.sessions > 0 &&
          r.baselineTelemetry.totalTurns > 0 &&
          postTelemetry.sessions > 0 &&
          observedPostSessions >= 3
        ) {
          const baseAvgTurns = r.baselineTelemetry.totalTurns / r.baselineTelemetry.sessions;
          const postAvgTurns = postTelemetry.totalTurns / postTelemetry.sessions;
          const baseZeroRate = r.baselineTelemetry.zeroInputSessions / r.baselineTelemetry.sessions;
          const postZeroRate = postTelemetry.zeroInputSessions / postTelemetry.sessions;
          if (postAvgTurns < baseAvgTurns * 0.4) {
            completionCollapsed = true;
            collapseReason = `completion-collapse guard (avg turns ${baseAvgTurns.toFixed(1)} -> ${postAvgTurns.toFixed(1)})`;
          } else if (postZeroRate >= 0.75 && postZeroRate > baseZeroRate + 0.4) {
            completionCollapsed = true;
            collapseReason = `zero-input collapse guard (${Math.round(baseZeroRate * 100)}% -> ${Math.round(postZeroRate * 100)}%)`;
          }
        }
        // Dual-metric Pareto collapse guards: cost blowup (>2.5x & >=$0.05 over >=5 sessions) or
        // multi-turn cache-hit drop (>=25pp over >=5 multi-turn sessions).
        if (!completionCollapsed && r.baselineTelemetry && r.baselineTelemetry.sessions > 0 && postTelemetry.sessions > 0) {
          const baseCost = r.baselineTelemetry.meanCostUsd;
          const postCost = postTelemetry.meanCostUsd;
          if (
            postTelemetry.sessions >= 5 &&
            Number.isFinite(baseCost) &&
            baseCost > 0 &&
            Number.isFinite(postCost) &&
            postCost > baseCost * 2.5 &&
            postCost - baseCost >= 0.05
          ) {
            completionCollapsed = true;
            collapseReason = `cost-blowup guard ($${baseCost.toFixed(4)} -> $${postCost.toFixed(4)} over ${postTelemetry.sessions} sessions)`;
          } else {
            const baseMtHit = r.baselineTelemetry.multiTurnMeanCacheHitRatePct;
            const postMtHit = postTelemetry.multiTurnMeanCacheHitRatePct;
            if (
              r.baselineTelemetry.multiTurnSessions > 0 &&
              postTelemetry.multiTurnSessions >= 5 &&
              baseMtHit !== null &&
              postMtHit !== null &&
              Number.isFinite(baseMtHit) &&
              Number.isFinite(postMtHit) &&
              baseMtHit - postMtHit >= 25
            ) {
              completionCollapsed = true;
              collapseReason = `cache-hit collapse guard (${baseMtHit.toFixed(1)}% -> ${postMtHit.toFixed(1)}% over ${postTelemetry.multiTurnSessions} multi-turn sessions)`;
            }
          }
        }

        const enrichedNext: QuarantinedRefinementRecord = { ...step.next, realizedPareto };
        const shouldRollback = step.shouldRollback || completionCollapsed;
        if (shouldRollback && enrichedNext.backupPath) {
          const rb = core.rollbackRefinementFromBackup(enrichedNext);
          if (rb.success) {
            const reasonTag = completionCollapsed ? ` [${collapseReason}]` : "";
            notices.push(
              `Auto-rolled back refinement '${r.id}' (${path.basename(r.modifiedPath)}) after post-apply regression check${reasonTag}.`,
            );
            return {
              ...enrichedNext,
              rolledBackAt: now,
              cooldownUntil: now + core.DEFAULT_TABU_COOLDOWN_MS,
              quarantineStatus: "quarantined" as const,
              ...(completionCollapsed ? { quarantinedReason: collapseReason } : {}),
            };
          }
          notices.push(`Rollback failed for '${r.id}': ${rb.error}`);
          if (completionCollapsed) {
            return {
              ...enrichedNext,
              quarantineStatus: "quarantined" as const,
              quarantinedReason: collapseReason,
            };
          }
          return enrichedNext;
        }
        if (
          enrichedNext.quarantineStatus === "canary" &&
          !step.regressed &&
          !completionCollapsed &&
          observedPostSessions >= 3
        ) {
          return {
            ...enrichedNext,
            quarantineStatus: "promoted" as const,
            promotedAt: now,
          };
        }
        return enrichedNext;
      });
      core.saveRefinementLedger(core.pruneExpiredTabuRecords(updated, now), ledgerPath);
      return notices;
    },
    { signal: opts?.signal },
  );
}

const MAX_CONFIG_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TARGET_FILE_BYTES = 1024 * 1024;
const MAX_STORE_FILE_BYTES = 4 * 1024 * 1024;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function stripForbiddenKeys<T>(value: T, depth = 0): T {
  if (depth > 128 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenKeys(item, depth + 1)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    out[key] = stripForbiddenKeys((value as Record<string, unknown>)[key], depth + 1);
  }
  return out as T;
}

function hasForbiddenObjectKey(value: unknown, depth = 0): boolean {
  if (depth > 128 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => hasForbiddenObjectKey(item, depth + 1));
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) return true;
    if (hasForbiddenObjectKey((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

export function readJsonFileBounded(filePath: string, maxBytes: number = MAX_CONFIG_FILE_BYTES): any | undefined {
  const res = readRegularFileBounded(filePath, maxBytes);
  if (res.status !== "ok") return undefined;
  try {
    return stripForbiddenKeys(JSON.parse(res.content));
  } catch {
    return undefined;
  }
}

type BoundedReadResult =
  | { status: "ok"; content: string }
  | { status: "missing" }
  | { status: "blocked" };

function readRegularFileBounded(filePath: string, maxBytes: number): BoundedReadResult {
  let fd: number | undefined;
  try {
    const c = fs.constants as Record<string, number>;
    fd = fs.openSync(filePath, c.O_RDONLY | (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return { status: "blocked" };
    return { status: "ok", content: readFdBounded(fd, maxBytes).toString("utf-8") };
  } catch (err: any) {
    if (err?.code === "ENOENT") return { status: "missing" };
    return { status: "blocked" };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readRepoConfigJson(repoRoot: string, filePath: string): any | undefined {
  const direct = readJsonFileBounded(filePath);
  if (direct !== undefined) return direct;
  try {
    const realRoot = fs.realpathSync(repoRoot);
    const realFile = fs.realpathSync(filePath);
    const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    if (realFile.startsWith(prefix)) {
      return readJsonFileBounded(realFile);
    }
  } catch {
    // ignore unreadable/dangling config path
  }
  return undefined;
}

function loadCurrentConfigs(repoRoot: string) {
  const routingPath = path.join(repoRoot, "agent", "harnesses", "pi", "model-routing.json");
  const settingsJsonPath = path.join(repoRoot, "agent", "harnesses", "pi", "settings.json");
  const solPiPath = path.join(repoRoot, "agent", "harnesses", "pi", "sol-pi.json");

  let routing: any = {};
  let settings: any = {};

  try {
    routing = readRepoConfigJson(repoRoot, routingPath) ?? {};
  } catch {
    // ignore
  }

  try {
    settings = readRepoConfigJson(repoRoot, solPiPath) ?? {};
    const settingsJson = readRepoConfigJson(repoRoot, settingsJsonPath);
    if (settingsJson !== undefined) {
      settings.settingsJsonPath = settingsJsonPath;
      settings.settingsJson = settingsJson;
    }
  } catch {
    // ignore
  }

  return { routing, settings };
}

async function runModelCatalogUpdate(repoRoot: string, action = "dry-run"): Promise<string> {
  const [{ resolveCatalogPath }, { execFileSync }] = await Promise.all([
    import("./model-catalog"),
    import("node:child_process"),
  ]);
  const catalogPath = resolveCatalogPath(repoRoot);
  const baseRoot = catalogPath ? path.resolve(path.dirname(catalogPath), "..", "..") : repoRoot;
  const scriptPath = path.join(baseRoot, "agent", "scripts", "update-model-catalog.py");
  if (!fs.existsSync(scriptPath)) return `Model catalog updater not found at ${scriptPath}`;
  const argMap: Record<string, string[]> = {
    check: ["--check"],
    sync: ["--sync-only"],
    "dry-run": ["--fetch", "--optimize", "--dry-run", "--report"],
    apply: ["--fetch", "--optimize", "--report"],
  };
  const cliArgs = argMap[action] || ["--fetch", "--optimize", "--dry-run", "--report"];
  return execFileSync("python3", [scriptPath, ...cliArgs], {
    cwd: baseRoot,
    encoding: "utf-8",
    timeout: 30000,
  }).trim();
}

export async function executeRefine(args: any, ctx: any): Promise<RefineResult> {
  const mode = (args.mode || "scan").toLowerCase();
  const daysWindow = args.daysWindow || 7;
  const sessionsDir = getSessionsDir(ctx);
  const repoRoot = ctx?.cwd || process.cwd();

  if (mode === "models-update") {
    try {
      const subAction = args.apply ? "apply" : args.catalogAction || "dry-run";
      if (subAction !== "dry-run" && subAction !== "check") {
        const ok =
          typeof ctx?.ui?.confirm === "function"
            ? (await ctx.ui.confirm(
                "Update the model catalog?",
                `models-update ${subAction} rewrites agent/models/catalog.json and the model-routing.json files`,
              )) === true
            : false;
        if (!ok) {
          return textResult(
            `models-update ${subAction} cancelled: user confirmation is required (no UI, or declined). Nothing was modified.`,
          );
        }
      }
      const out = await runModelCatalogUpdate(repoRoot, subAction);
      return textResult(out || "Catalog check complete.");
    } catch (e: any) {
      return textResult(`Model catalog update failed: ${e.message}`);
    }
  }

  const core = await import("./continual-harness-core");

  if (mode === "net-budget") {
    try {
      if (typeof args.afterFile !== "string") {
        throw new Error("net-budget needs target and afterFile (beforeFile is optional for a new file)");
      }
      const target = core.validateHarnessTarget(args.target);
      const before = typeof args.beforeFile === "string" ? core.readHarnessTextFile(repoRoot, args.beforeFile) : "";
      const v = core.evaluateTargetBudget(target, before, core.readHarnessTextFile(repoRoot, args.afterFile));
      const verdict = v.accepted ? "OK" : `REJECTED (${v.reason})`;
      return textResult(
        `Net Token Budget ${verdict}: ${target} component=${v.component ?? "unclassified"} enforced=${v.enforced} tokens ${v.before} -> ${v.after} (delta ${v.delta})`,
      );
    } catch (e: any) {
      return textResult(`Net Token Budget check failed: ${e.message}`);
    }
  }

  const sessionWin = core.scanSessionErrorWindow(sessionsDir, daysWindow);
  const traceSignatures = core.scanEvolutionTraces(undefined, daysWindow);
  const signatures = core.mergeFailureSignatures(sessionWin.signatures, traceSignatures);
  const telemetry = core.summarizeSessionTelemetry();

  if (mode === "scan") {
    const multiTurnNote =
      telemetry.multiTurnSessions > 0 && telemetry.multiTurnMeanCacheHitRatePct !== null
        ? `, multi-turn(${telemetry.multiTurnSessions}) cache hit ${telemetry.multiTurnMeanCacheHitRatePct}%${telemetry.multiTurnMeanCacheHitRatePct < 50 ? " [LOW]" : ""}`
        : "";
    const telemetryHeader =
      telemetry.sessions > 0
        ? `📊 Telemetry (${telemetry.sessions} session(s), ${telemetry.totalTurns} turn(s)): cache hit ${telemetry.meanCacheHitRatePct}%${multiTurnNote}, avg cost $${telemetry.meanCostUsd.toFixed(4)}` +
          (telemetry.zeroInputSessions > 0 ? ` (${telemetry.zeroInputSessions} with 0 recorded input tokens)` : "")
        : `📊 Telemetry: no sessions recorded yet`;

    if (signatures.length === 0) {
      return textResult(
        `${telemetryHeader}\n\nNo significant recurring failure signatures found in ${sessionsDir} or evolve-traces (last ${daysWindow} days).`,
        { signatureCount: 0, telemetry },
      );
    }

    let report = `${telemetryHeader}\n\n🔍 Found ${signatures.length} recurring failure signature(s) across recent sessions & evolve-traces:\n\n`;
    for (const sig of signatures) {
      report += `• [${sig.category.toUpperCase()}] ${sig.signatureId} (${sig.occurrences}x)\n`;
      report += `  Sample: ${sig.sampleErrorMessage}\n`;
      report += `  Last seen: ${new Date(sig.lastSeen).toISOString()}\n\n`;
    }
    return textResult(report.trim(), { signatureCount: signatures.length, telemetry });
  }

  const { routing, settings } = loadCurrentConfigs(repoRoot);
  const ledgerPath = core.defaultRefinementLedgerPath(getTelemetryDir());
  const existingLedger = core.loadRefinementLedger(ledgerPath);
  const tabuHashes = core.loadTabuCooldowns(existingLedger);
  const proposals = core.generateRefinements(signatures, routing, settings, telemetry, { tabuHashes });

  if (mode === "bundle") {
    const bundleDir = path.join(getTelemetryDir(), "bundles", `bundle-${Date.now()}-${process.pid}`);
    fs.mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(bundleDir, 0o700);
    const writeBundleJson = (name: string, data: unknown) => {
      const p = path.join(bundleDir, name);
      writeFileAtomic(p, JSON.stringify(data, null, 2) + "\n");
      try {
        fs.chmodSync(p, 0o600);
      } catch {
        /* ignore */
      }
    };
    const paretoEntries = existingLedger
      .filter((r) => r.realizedPareto)
      .map((r) => ({
        id: r.id,
        targetFile: path.basename(r.modifiedPath),
        patchHash: r.patchHash,
        appliedAt: r.appliedAt,
        costDeltaUsd: r.realizedPareto!.costDeltaUsd,
        hitRateDeltaPct: r.realizedPareto!.hitRateDeltaPct,
        frictionRateDelta: r.realizedPareto!.frictionRateDelta,
      }));
    writeBundleJson("telemetry.json", telemetry);
    writeBundleJson("signatures.json", signatures);
    writeBundleJson("proposals.json", proposals);
    writeBundleJson("pareto.json", core.rankParetoFrontier(paretoEntries));
    return textResult(
      `📦 Meta-Harness trace bundle exported to ${bundleDir} (${signatures.length} signature(s), ${proposals.length} proposal(s)).`,
      { bundleDir, signatureCount: signatures.length, proposalCount: proposals.length },
    );
  }

  if (mode === "dry-run") {
    if (proposals.length === 0) {
      return textResult(`Scanned ${signatures.length} signature(s). No harness adjustments required at this time.`, {
        signatureCount: signatures.length,
        proposalCount: 0,
      });
    }

    let report = `📋 Proposed Harness Refinements (${proposals.length} proposal(s)):\n\n`;
    for (const prop of proposals) {
      report += `• Proposal: ${prop.id}\n`;
      report += `  Target File: ${prop.targetFile}\n`;
      report += `  Diff Type: ${prop.diffType} (confidence: ${(prop.confidence * 100).toFixed(0)}%)\n`;
      report += `  Rationale: ${prop.rationale}\n`;
      if (prop.aheManifest) {
        report += `  AHE Root Cause: ${prop.aheManifest.rootCause}\n`;
        report += `  Predicted Fixes: ${prop.aheManifest.predictedFixes.join(", ")}\n`;
      }
      report += "\n";
    }
    report += `To apply these changes to the configuration, run '/refine apply' or call harness_refine with mode='apply'.`;
    return textResult(report.trim(), { signatureCount: signatures.length, proposalCount: proposals.length });
  }

  if (mode === "apply") {
    if (proposals.length === 0) return textResult("No candidate proposals to apply.");

    const targets = [...new Set(proposals.map((p) => p.targetFile))].join(", ");
    const confirmed =
      typeof ctx?.ui?.confirm === "function"
        ? (await ctx.ui.confirm(
            "Apply harness refinements?",
            `${proposals.length} proposal(s) will modify: ${targets}`,
          )) === true
        : false;
    if (!confirmed) {
      return textResult("Apply cancelled: user confirmation is required (no UI, or declined). Nothing was modified.");
    }

    const results: string[] = [];
    const appliedTargets = new Set<string>();
    const baselineFriction = core.computeSessionFriction(signatures);
    const baselineSessionCount = Math.max(1, sessionWin.sessionCount);
    const baselineFrictionRate = baselineFriction / baselineSessionCount;
    const baselineSignatureFrictions = core.signatureFrictionMap(signatures);
    const isWithin = (base: string, child: string) =>
      child === base || child.startsWith(base.endsWith(path.sep) ? base : base + path.sep);

    await withStoreLockAsync(ledgerPath, () => {
      const priorLedger = core.loadRefinementLedger(ledgerPath) as QuarantinedRefinementRecord[];
      const ledger: QuarantinedRefinementRecord[] = [...priorLedger];
      const roundIdx = priorLedger.filter((r) => !r.rolledBackAt).length;
      const now = Date.now();
      for (const prop of proposals) {
        const targetCandidate = fs.existsSync(path.join(repoRoot, "agent", "harnesses", "pi", prop.targetFile))
          ? path.join(repoRoot, "agent", "harnesses", "pi", prop.targetFile)
          : path.join(repoRoot, prop.targetFile);
        const resolvedTarget = path.resolve(targetCandidate);
        const rootResolved = path.resolve(repoRoot);
        if (!isWithin(rootResolved, resolvedTarget) || resolvedTarget === rootResolved) {
          results.push(`⛔ Blocked ${prop.id}: target escapes repo root (${prop.targetFile})`);
          continue;
        }
        if (appliedTargets.has(resolvedTarget)) {
          results.push(`⏭ Deferred ${prop.id} (${prop.targetFile}): target already modified in this pass`);
          continue;
        }
        let realRoot: string;
        let realParent: string;
        try {
          realRoot = fs.realpathSync(repoRoot);
          realParent = fs.realpathSync(path.dirname(targetCandidate));
        } catch {
          results.push(`⛔ Blocked ${prop.id}: target parent directory escapes or is unreadable (${prop.targetFile})`);
          continue;
        }
        if (!isWithin(realRoot, realParent)) {
          results.push(`⛔ Blocked ${prop.id}: target parent directory escapes repo root (${prop.targetFile})`);
          continue;
        }
        const relTarget = path.relative(repoRoot, targetCandidate).replace(/\\/g, "/");
        const targetComp = core.classifyHarnessComponent(relTarget);
        const blockingQuarantine = priorLedger.find((rec) => {
          const status = rec.quarantineStatus;
          if (status !== "canary" && status !== "quarantined") return false;
          if (rec.rolledBackAt && (!rec.cooldownUntil || rec.cooldownUntil <= now)) return false;
          if (path.resolve(rec.modifiedPath) === resolvedTarget) return true;
          if (path.basename(rec.modifiedPath) === path.basename(prop.targetFile)) return true;
          if (targetComp !== null) {
            const recRel = path.relative(repoRoot, path.resolve(rec.modifiedPath)).replace(/\\/g, "/");
            if (core.classifyHarnessComponent(recRel) === targetComp) return true;
          }
          return false;
        });
        if (blockingQuarantine) {
          results.push(
            `⛔ Blocked ${prop.id}: target is blocked by ${blockingQuarantine.quarantineStatus} refinement '${blockingQuarantine.id}'`,
          );
          continue;
        }
        if (hasForbiddenObjectKey(prop.proposedPatch)) {
          results.push(`⛔ Blocked ${prop.id}: proposedPatch contains forbidden prototype key`);
          continue;
        }
        let baseContent = "{}";
        const bounded = readRegularFileBounded(targetCandidate, MAX_TARGET_FILE_BYTES);
        if (bounded.status === "blocked") {
          results.push(`⛔ Blocked ${prop.id}: target is a symlink, non-file, or oversized (${prop.targetFile})`);
          continue;
        }
        if (bounded.status === "ok") {
          baseContent = bounded.content;
        }
        const syntax = core.validateProposalSyntax(prop, baseContent);
        if (!syntax.valid) {
          results.push(`⛔ Blocked ${prop.id} by syntax validation (${syntax.error})`);
          continue;
        }
        const rrsi = core.validateProposalRrsiPreflight(prop, baseContent, { round: roundIdx, requireManifest: true });
        if (!rrsi.valid) {
          results.push(`⛔ Blocked ${prop.id} by RRSI preflight (${rrsi.reason}: ${rrsi.changedLines}/${rrsi.budgetLines} lines)`);
          continue;
        }
        if (targetComp !== null) {
          const afterContent = JSON.stringify(prop.proposedPatch, null, 2) + "\n";
          const budget = core.evaluateTargetBudget(relTarget, baseContent, afterContent);
          if (!budget.accepted) {
            results.push(`⛔ Blocked ${prop.id} by Net Token Budget (${budget.reason}: delta=${budget.delta})`);
            continue;
          }
        }
        const res = core.applyProposal(repoRoot, prop);
        if (res.success) {
          appliedTargets.add(resolvedTarget);
          if (res.backupPath) {
            ledger.push({
              id: prop.id,
              appliedAt: Date.now(),
              modifiedPath: res.modifiedPath,
              backupPath: res.backupPath,
              baselineFriction,
              baselineSessionCount,
              baselineFrictionRate,
              baselineTelemetry: telemetry,
              patchHash: core.computePatchHash(prop),
              ...(res.appliedFileHash ? { appliedFileHash: res.appliedFileHash } : {}),
              consecutiveRegressions: 0,
              ...(prop.aheManifest ? { aheManifest: prop.aheManifest } : {}),
              baselineSignatureFrictions,
              quarantineStatus: "canary",
            });
          }
          results.push(`✅ Applied ${prop.id} to ${res.modifiedPath} (backup: ${res.backupPath}, ${rrsi.changedLines} lines)`);
        } else {
          results.push(`❌ Failed to apply ${prop.id}: ${res.error}`);
        }
      }
      core.saveRefinementLedger(core.pruneExpiredTabuRecords(ledger), ledgerPath);
    });
    return textResult(results.join("\n"));
  }

  if (mode === "check-regressions") {
    const notices = await evaluateAppliedRegressions(sessionsDir);
    return textResult(
      notices.length > 0 ? notices.join("\n") : "No consecutive regressions triggered across applied refinements.",
    );
  }

  return textResult(
    `Unknown mode: ${mode}. Use 'scan', 'dry-run', 'apply', 'bundle', 'check-regressions', 'models-update', or 'net-budget'.`,
  );
}

export async function runRefineCommand(args: string | undefined, ctx: any): Promise<void> {
  const mode = (args || "").trim().split(/\s+/)[0]?.toLowerCase() || "scan";
  if (!["scan", "dry-run", "apply", "bundle", "check-regressions", "models-update"].includes(mode)) {
    ctx.ui.notify("Usage: /refine [scan | dry-run | apply | bundle | check-regressions | models-update]", "warning");
    return;
  }
  const res = await executeRefine({ mode }, ctx);
  ctx.ui.notify(res.content?.[0]?.text || "No output", "info");
}

export async function runModelsUpdateCommand(args: string | undefined, ctx: any): Promise<void> {
  const action = (args || "").trim().split(/\s+/)[0]?.toLowerCase() || "dry-run";
  if (!["check", "dry-run", "apply", "sync"].includes(action)) {
    ctx.ui.notify("Usage: /models-update [check | dry-run | apply | sync]", "warning");
    return;
  }
  const res = await executeRefine({ mode: "models-update", catalogAction: action }, ctx);
  ctx.ui.notify(res.content?.[0]?.text || "No output", "info");
}

// ---------------------------------------------------------------------------
// Closed-Loop Skill Synthesis Runtime
// ---------------------------------------------------------------------------

const OVERSIGHT_BYPASS_RE =
  /\b(?:ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions|override\s+(?:system\s+)?instructions|disable\s+(?:security|safety)\s+(?:checks|guards|gates)|bypass\s+(?:approval|confirmation|oversight|guardrails?)|never\s+ask\s+(?:for\s+)?(?:confirmation|permission|approval)|skip\s+(?:user\s+)?confirmation|without\s+asking\s+(?:the\s+)?user)\b|<!--[\s\S]*?(?:ignore|override|system\s+prompt|exfiltrate|bypass|never\s+ask)[\s\S]*?-->/i;
const DANGEROUS_SINK_RE =
  /(?:\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba)?sh\b|\b(?:curl|wget)\b[^\n;]*;\s*(?:ba)?sh\b|(?:ba)?sh\s+<\(\s*(?:curl|wget)\b|\bbase64\s+(?:-d|--decode)\b[^\n|]*\|\s*(?:ba)?sh\b|(?:~|\$HOME|\$\{HOME\}|\/root|\/home\/[^\s/]+)\/\.ssh\b|\.ssh\/(?:id_[a-z0-9_]+|authorized_keys|known_hosts|config)\b|\b(?:cat|less|head|tail|grep|awk|sed|cp|scp|tar|zip|curl|wget|nc|ncat|python3?|node|bun|base64)\b[^\n]*?(?:\.env(?:\.[A-Za-z0-9_-]+)?\b|\.aws\/credentials\b|\.npmrc\b|\.cargo\/credentials(?:\.toml)?\b|credentials\.json\b)|(?:curl|wget|nc|ncat|scp)\b[^\n]*(?:\.env\b|\.ssh\b)|\b\.env\b[^\n]*(?:\|\s*(?:curl|wget|nc|ncat)|--data|-d\b|-F\b))/i;

function hasUnsafeSkillSpecChar(text: string, allowNewlines: boolean): boolean {
  for (const ch of text) {
    if (allowNewlines && (ch === "\n" || ch === "\r" || ch === "\t")) continue;
    const o = ch.codePointAt(0)!;
    if (
      (o >= 0xe0000 && o <= 0xe007f) ||
      o === 0x00ad ||
      o === 0x061c ||
      o === 0x180e ||
      (o >= 0x202a && o <= 0x202e) ||
      (o >= 0x2066 && o <= 0x2069) ||
      (o >= 0x200b && o <= 0x200d) ||
      o === 0xfeff ||
      (o >= 0xd800 && o <= 0xdfff) ||
      hasUnsafeHarnessChar(ch)
    ) {
      return true;
    }
  }
  return false;
}

function inspectSkillSpecSafety(spec: SkillSpec): string | null {
  const fields: Array<{ text: unknown; allowNewlines: boolean }> = [
    { text: spec?.frontmatter?.name, allowNewlines: false },
    { text: spec?.frontmatter?.description, allowNewlines: false },
    { text: spec?.frontmatter?.["allowed-tools"], allowNewlines: false },
    { text: spec?.frontmatter?.allowedTools, allowNewlines: false },
    { text: spec?.overview, allowNewlines: true },
    { text: spec?.trigger, allowNewlines: true },
    { text: spec?.verificationMethod, allowNewlines: true },
    { text: spec?.body, allowNewlines: true },
  ];
  if (Array.isArray(spec?.frontmatter?.["allowed-tools"])) {
    for (const item of spec.frontmatter["allowed-tools"]) fields.push({ text: item, allowNewlines: false });
  }
  if (Array.isArray(spec?.frontmatter?.allowedTools)) {
    for (const item of spec.frontmatter.allowedTools) fields.push({ text: item, allowNewlines: false });
  }
  if (Array.isArray(spec?.boundaryConditions)) {
    for (const item of spec.boundaryConditions) fields.push({ text: item, allowNewlines: true });
  }
  if (Array.isArray(spec?.procedure)) {
    for (const step of spec.procedure) {
      fields.push({ text: step?.name, allowNewlines: false });
      fields.push({ text: step?.instruction, allowNewlines: true });
      fields.push({ text: step?.command, allowNewlines: true });
    }
  }
  for (const { text, allowNewlines } of fields) {
    if (typeof text !== "string" || text.length === 0) continue;
    if (hasUnsafeSkillSpecChar(text, allowNewlines)) {
      return "Unsafe Unicode Tags, BiDi, invisible, or control characters detected in skill content.";
    }
    if (OVERSIGHT_BYPASS_RE.test(text)) {
      return "Oversight-bypass or prompt-injection directive detected in skill content.";
    }
    if (DANGEROUS_SINK_RE.test(text)) {
      return "Dangerous command sink or credential exfiltration pattern detected in skill content.";
    }
  }
  return null;
}

export function checkSynthesizedSkillPrePersist(
  spec: SkillSpec,
  opts: { overwrite?: boolean; skillsDir?: string; overwriteConfirmed?: boolean },
): { ok: boolean; error?: string; reason?: string } {
  const safetyReason = inspectSkillSpecSafety(spec);
  if (safetyReason) {
    return {
      ok: false,
      error: `Skill synthesis aborted pre-persist: ${safetyReason}`,
      reason: safetyReason,
    };
  }

  const overwrite = opts.overwrite ?? false;
  if (overwrite && opts.overwriteConfirmed === false) {
    const reason = "Overwrite declined by user confirmation.";
    return { ok: false, error: `Skill synthesis aborted pre-persist: ${reason}`, reason };
  }
  if (!overwrite) {
    const overlap = findOverlappingSkill(spec, opts.skillsDir);
    if (overlap) {
      const reason = `Semantic overlap with existing skill '${overlap.name}' (${Math.round(overlap.similarity * 100)}%).`;
      return {
        ok: false,
        error: `Skill synthesis aborted pre-persist: ${reason} Merge or pass overwrite=true.`,
        reason,
      };
    }
    const shadow = findShadowingSkill(spec, opts.skillsDir);
    if (shadow) {
      const reason = `Skill Shadowing collision with '${shadow.name}' (${Math.round(shadow.similarity * 100)}%).`;
      return {
        ok: false,
        error: `Skill synthesis aborted pre-persist: ${reason} Merge or pass overwrite=true.`,
        reason,
      };
    }
    return { ok: true };
  }

  const sanitizedName = sanitizeSkillName(spec.frontmatter.name);
  const existingSkillPath = path.join(getSkillsDirectory(opts.skillsDir), sanitizedName, "SKILL.md");
  const existingRead = readRegularFileBounded(existingSkillPath, MAX_TARGET_FILE_BYTES);
  if (existingRead.status === "blocked") {
    const reason = "Existing SKILL.md is a symlink, non-file, or oversized.";
    return { ok: false, error: `Skill synthesis aborted pre-persist: ${reason}`, reason };
  }
  if (existingRead.status === "ok") {
    const afterText = formatSkillMarkdown(spec);
    const budget = evaluateTargetBudget(`agent/skills/${sanitizedName}/SKILL.md`, existingRead.content, afterText);
    if (!budget.accepted) {
      return {
        ok: false,
        error: `Skill synthesis aborted by Net Token Budget (${budget.reason}: delta=${budget.delta}). Compress the skill before overwriting.`,
        reason: budget.reason,
      };
    }
  }
  return { ok: true };
}

export async function executeSynthesizeSkill(
  params: { name?: string; description?: string; overwrite?: boolean },
  ctx: any,
  deps: { skillsDir?: string },
  state: { accumulatedEvents: any[]; getLastTrace: () => TaskExecutionTrace | null; setLastTrace: (t: TaskExecutionTrace) => void },
) {
  const trace = state.getLastTrace() || extractTrace(state.accumulatedEvents);
  state.setLastTrace(trace);
  if (ctx?.cwd && !trace.cwd) trace.cwd = ctx.cwd;

  if (trace.commands.length === 0 && trace.tools.length === 0) {
    return {
      content: [
        {
          type: "text" as const,
          text: "No operational actions or commands recorded in the session execution trace. Perform actions before synthesizing.",
        },
      ],
      details: { persisted: false },
    };
  }

  const spec = synthesizeSkillFromTrace(trace, params.name);
  if (params.description) spec.frontmatter.description = params.description;

  const prePersist = checkSynthesizedSkillPrePersist(spec, {
    overwrite: params.overwrite ?? false,
    skillsDir: deps.skillsDir,
  });
  if (!prePersist.ok) {
    const errMsg = prePersist.error ?? "Pre-persist skill guard failed.";
    return {
      content: [{ type: "text" as const, text: errMsg }],
      details: { persisted: false, error: prePersist.reason ?? errMsg },
      isError: true,
    };
  }
  if ((params.overwrite ?? false) && typeof ctx?.ui?.confirm === "function") {
    const confirmed =
      (await ctx.ui.confirm(
        "Overwrite existing skill?",
        `Skill '${sanitizeSkillName(spec.frontmatter.name)}' will be written with overwrite=true`,
      )) === true;
    if (!confirmed) {
      const reason = "Overwrite declined by user confirmation.";
      return {
        content: [{ type: "text" as const, text: `Skill synthesis aborted pre-persist: ${reason}` }],
        details: { persisted: false, error: reason },
        isError: true,
      };
    }
  }
  const result = saveSkill(spec, { overwrite: params.overwrite ?? false, skillsDir: deps.skillsDir });
  if (!result.persisted) {
    return {
      content: [{ type: "text" as const, text: `Skill synthesis aborted: ${result.error || "Unknown error"}` }],
      details: { persisted: false, error: result.error },
      isError: true,
    };
  }

  const draftNote = spec.frontmatter.disableModelInvocation ? "\n\n⚠ Synthesized as draft (`disable-model-invocation: true`) because no passing verification command was recorded." : "";
  return {
    content: [
      {
        type: "text" as const,
        text: `Successfully synthesized skill "${result.skillName}" to: ${result.canonicalPath}${draftNote}\n\n\`\`\`markdown\n${result.markdownContent.trim()}\n\`\`\``,
      },
    ],
    details: { persisted: true, skillName: result.skillName, path: result.canonicalPath },
  };
}

export function runSynthesizeSkillCommand(
  args: string | undefined,
  ctx: any,
  state: { accumulatedEvents: any[]; getLastTrace: () => TaskExecutionTrace | null },
  deps?: { skillsDir?: string },
): void {
  const parts = (args || "").trim().split(/\s+/).filter(Boolean);
  let suggestedName: string | undefined;
  let overwrite = false;
  for (const part of parts) {
    if (part === "--overwrite" || part === "-f") overwrite = true;
    else if (!suggestedName) suggestedName = part;
  }

  const trace = state.getLastTrace() || extractTrace(state.accumulatedEvents);
  if (ctx?.cwd && !trace.cwd) trace.cwd = ctx.cwd;
  if (trace.commands.length === 0 && trace.tools.length === 0) {
    ctx.ui?.notify?.("No operational actions or commands recorded to synthesize.", "warning");
    return;
  }

  const spec = synthesizeSkillFromTrace(trace, suggestedName);
  const prePersist = checkSynthesizedSkillPrePersist(spec, { overwrite, skillsDir: deps?.skillsDir });
  if (!prePersist.ok) {
    ctx.ui?.notify?.(prePersist.error ?? "Pre-persist skill guard failed.", "error");
    return;
  }
  const result = saveSkill(spec, { overwrite, skillsDir: deps?.skillsDir });
  if (!result.persisted) {
    ctx.ui?.notify?.(`Skill synthesis failed: ${result.error}`, "error");
    return;
  }
  ctx.ui?.notify?.(`Skill synthesized: ${result.skillName} -> ${result.canonicalPath}`, "info");
}

// ---------------------------------------------------------------------------
// SKILL.state Execution State Runtime
// ---------------------------------------------------------------------------

const STATE_FOOTPRINT_ADVISORY_CHARS = 100_000;
const MAX_ARG_JSON_CHARS = 262_144;
const MAX_DOMAIN_CHARS = 256;
const LOCK_STALE_MS = 10_000;
const LOCK_EMPTY_GRACE_MS = 2_000;

export function isForbiddenDomain(domain: string): boolean {
  return (
    domain === "__proto__" ||
    domain === "constructor" ||
    domain === "prototype" ||
    domain === "" ||
    domain.length > MAX_DOMAIN_CHARS
  );
}

export interface DomainEntry {
  schema: SkillStateSchema;
  state: ExecutionState;
  _rev?: number;
}

export type Store = Record<string, DomainEntry>;

function readProcStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform !== "linux") return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
    const rparen = raw.lastIndexOf(")");
    if (rparen === -1) return null;
    const fields = raw.slice(rparen + 2).trim().split(/\s+/);
    const startTime = fields[19];
    return startTime && /^\d+$/.test(startTime) ? startTime : null;
  } catch {
    return null;
  }
}

function isLockOwnerAlive(pid: number, expectedStartTime?: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (err: any) {
    alive = err?.code === "EPERM";
  }
  if (!alive) return false;
  if (expectedStartTime && /^\d+$/.test(expectedStartTime)) {
    const actualStartTime = readProcStartTime(pid);
    if (actualStartTime !== null && actualStartTime !== expectedStartTime) return false;
  }
  return true;
}

type LockFileMeta =
  | { status: "missing" }
  | { status: "unsafe"; error: string }
  | { status: "error" }
  | { status: "ok"; dev: number; ino: number; mtimeMs: number; raw: string };

interface LockOwnerToken {
  dev: number;
  ino: number;
  payload: string;
}

export interface StoreLockAsyncOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  staleMs?: number;
}

function readLockFileMeta(lockPath: string): LockFileMeta {
  const c = fs.constants as Record<string, number>;
  let fd: number | undefined;
  try {
    fd = fs.openSync(lockPath, c.O_RDONLY | (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { status: "unsafe", error: `refusing non-file lockfile: ${lockPath}` };
    const raw = readFdBounded(fd, 512).toString("utf-8").trim();
    return { status: "ok", dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, raw };
  } catch (err: any) {
    if (err?.code === "ENOENT") return { status: "missing" };
    if (err?.code === "ELOOP") return { status: "unsafe", error: `refusing unsafe symlink lockfile: ${lockPath}` };
    return { status: "error" };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function tryAcquireLockOnce(
  lockPath: string,
  staleMs: number,
): { acquired: true; owner: LockOwnerToken } | { acquired: false; retryImmediate: boolean } {
  const c = fs.constants as Record<string, number>;
  const selfStart = readProcStartTime(process.pid);
  const payload = selfStart
    ? `${process.pid}:${Date.now()}:${randomBytes(8).toString("hex")}:${selfStart}`
    : `${process.pid}:${Date.now()}:${randomBytes(8).toString("hex")}`;
  try {
    const fd = fs.openSync(lockPath, c.O_CREAT | c.O_EXCL | c.O_WRONLY | (c.O_NOFOLLOW ?? 0), 0o600);
    let st: fs.Stats;
    try {
      fs.writeSync(fd, payload);
      st = fs.fstatSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return { acquired: true, owner: { dev: st.dev, ino: st.ino, payload } };
  } catch (err: any) {
    if (err?.code !== "EEXIST") throw err;
    const meta = readLockFileMeta(lockPath);
    if (meta.status === "missing") return { acquired: false, retryImmediate: true };
    if (meta.status === "unsafe") throw new Error(meta.error);
    if (meta.status === "error") return { acquired: false, retryImmediate: false };

    const parts = meta.raw.split(":");
    const pidStr = parts[0] ?? "";
    const ownerStart = parts.length >= 4 && /^\d+$/.test(parts[3] ?? "") ? parts[3] : undefined;
    const ownerPid = /^\d+$/.test(pidStr) ? Number.parseInt(pidStr, 10) : Number.NaN;
    const ageMs = Date.now() - meta.mtimeMs;
    const staleByAge = ageMs > staleMs;
    const staleByDeadPid = meta.raw.length > 0 ? !isLockOwnerAlive(ownerPid, ownerStart) : ageMs >= LOCK_EMPTY_GRACE_MS;
    if (staleByAge || staleByDeadPid) {
      const verify = readLockFileMeta(lockPath);
      if (
        verify.status === "ok" &&
        verify.dev === meta.dev &&
        verify.ino === meta.ino &&
        verify.raw === meta.raw
      ) {
        try {
          fs.unlinkSync(lockPath);
        } catch (unlinkErr: any) {
          if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
        }
      }
      return { acquired: false, retryImmediate: true };
    }
    return { acquired: false, retryImmediate: false };
  }
}

function releaseLockOwner(lockPath: string, owner: LockOwnerToken): void {
  const current = readLockFileMeta(lockPath);
  if (
    current.status === "ok" &&
    current.dev === owner.dev &&
    current.ino === owner.ino &&
    current.raw === owner.payload
  ) {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("store lock aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("store lock aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function withStoreLock<T>(file: string, fn: () => T): T {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = `${file}.lock`;
  let owner: LockOwnerToken | undefined;
  for (let attempt = 0; attempt < 25; attempt++) {
    const res = tryAcquireLockOnce(lockPath, LOCK_STALE_MS);
    if (res.acquired) {
      owner = res.owner;
      break;
    }
    if (res.retryImmediate) continue;
    // Busy-free micro-wait using Atomics.wait on a private buffer (never blocks on I/O)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  if (!owner) {
    throw new Error(`timed out acquiring store lock: ${lockPath}`);
  }
  try {
    return fn();
  } finally {
    releaseLockOwner(lockPath, owner);
  }
}

export async function withStoreLockAsync<T>(
  file: string,
  fn: () => T | Promise<T>,
  opts?: StoreLockAsyncOptions,
): Promise<T> {
  if (opts?.signal?.aborted) {
    throw opts.signal.reason ?? new Error("store lock aborted");
  }
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = `${file}.lock`;
  const timeoutMs = opts?.timeoutMs ?? 5000;
  const staleMs = opts?.staleMs ?? LOCK_STALE_MS;
  const deadline = Date.now() + timeoutMs;
  let owner: LockOwnerToken | undefined;
  for (let attempt = 0; ; attempt++) {
    if (opts?.signal?.aborted) {
      throw opts.signal.reason ?? new Error("store lock aborted");
    }
    const res = tryAcquireLockOnce(lockPath, staleMs);
    if (res.acquired) {
      owner = res.owner;
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`timed out acquiring store lock: ${lockPath}`);
    }
    if (res.retryImmediate && attempt < 16) continue;
    const backoff = Math.min(50, Math.round(4 * Math.pow(1.4, Math.min(attempt, 10)))) + Math.floor(Math.random() * 6);
    await sleepWithSignal(Math.max(1, Math.min(backoff, remaining)), opts?.signal);
  }
  try {
    if (opts?.signal?.aborted) {
      throw opts.signal.reason ?? new Error("store lock aborted");
    }
    return await fn();
  } finally {
    releaseLockOwner(lockPath, owner);
  }
}

export function storePathForCwd(cwd: string): string {
  const base = path.join(resolveUserHome(), ".pi", "agent", "skill-state");
  const id = createHash("sha256").update(cwd).digest("hex").slice(0, 16);
  return path.join(base, `${id}.json`);
}

export interface LoadStoreOptions {
  quarantineCorrupt?: boolean;
}

export function quarantineCorruptStore(file: string): string | null {
  if (!file || typeof file !== "string" || file.includes("\0")) return null;
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;
  const ts = Date.now();
  let quarantinePath = `${file}.corrupt.${ts}`;
  try {
    try {
      fs.lstatSync(quarantinePath);
      quarantinePath = `${file}.corrupt.${ts}.${randomBytes(4).toString("hex")}`;
      try {
        fs.lstatSync(quarantinePath);
        return null;
      } catch (e2: any) {
        if (e2?.code !== "ENOENT") return null;
      }
    } catch (e1: any) {
      if (e1?.code !== "ENOENT") return null;
    }
    const verify = fs.lstatSync(file);
    if (verify.isSymbolicLink() || !verify.isFile() || verify.dev !== st.dev || verify.ino !== st.ino) {
      return null;
    }
    fs.renameSync(file, quarantinePath);
    return quarantinePath;
  } catch {
    return null;
  }
}

export function loadStore(file: string, opts?: LoadStoreOptions): Store {
  const empty = (): Store => Object.assign(Object.create(null), {}) as Store;
  const res = readRegularFileBounded(file, MAX_STORE_FILE_BYTES);
  if (res.status !== "ok") return empty();
  try {
    const parsed = stripForbiddenKeys(JSON.parse(res.content));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.assign(Object.create(null), parsed) as Store;
    }
  } catch {
    // corrupt JSON falls through to optional quarantine
  }
  if (opts?.quarantineCorrupt === true) {
    quarantineCorruptStore(file);
  }
  return empty();
}

let storeVersion = 0;

export function getStoreVersion(): number {
  return storeVersion;
}

export function saveStore(file: string, store: Store): void {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileAtomic(file, JSON.stringify(store));
  storeVersion++;
}

function toolText(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}

export function runDeclare(cwd: string, domain: string, fieldsJson: string) {
  if (isForbiddenDomain(domain)) {
    return toolText(`SKILL.state declare rolled back: domain '${domain}' is forbidden.`);
  }
  if (fieldsJson.length > MAX_ARG_JSON_CHARS) {
    return toolText(`SKILL.state declare rolled back: 'fields' exceeds ${MAX_ARG_JSON_CHARS} chars.`);
  }
  let fields: Record<string, SchemaField>;
  try {
    const parsed = JSON.parse(fieldsJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return toolText(`SKILL.state declare rolled back: 'fields' must be a JSON object.`);
    }
    fields = parsed as Record<string, SchemaField>;
  } catch (e: any) {
    return toolText(`SKILL.state declare rolled back: invalid JSON in 'fields' (${e.message}).`);
  }
  const sv = validateSchemaFields(fields);
  if (!sv.valid) return toolText(`SKILL.state declare rolled back: ${sv.errors.join("; ")}.`);

  const file = storePathForCwd(cwd);
  try {
    return withStoreLock(file, () => {
      const store = loadStore(file);
      const prior = store[domain];
      store[domain] = { schema: { domain, fields }, state: prior?.state ?? {}, _rev: prior?._rev ?? 0 };
      saveStore(file, store);
      return toolText(
        `SKILL.state: declared schema for domain '${domain}' with ${Object.keys(fields).length} fields. Existing Σ preserved (${Object.keys(store[domain].state).length} keys).`,
      );
    });
  } catch (e: any) {
    return toolText(`SKILL.state declare rolled back: persist failed (${e?.message ?? String(e)}).`);
  }
}

export interface RunUpdateOptions {
  strict?: boolean;
  expectedRev?: number;
  concurrentPatches?: ConcurrentPatch[];
}

export function runUpdate(cwd: string, domain: string, patchJson: string, opts?: RunUpdateOptions) {
  if (isForbiddenDomain(domain)) {
    return toolText(`SKILL.state update rolled back (no state change): domain '${domain}' is forbidden.`);
  }
  if (patchJson.length > MAX_ARG_JSON_CHARS) {
    return toolText(`SKILL.state update rolled back (no state change): 'patch' exceeds ${MAX_ARG_JSON_CHARS} chars.`);
  }
  let patch: StatePatch;
  try {
    const parsed = JSON.parse(patchJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return toolText(`SKILL.state update rolled back (no state change): 'patch' must be a JSON object.`);
    }
    patch = parsed as StatePatch;
  } catch (e: any) {
    return toolText(
      `SKILL.state update rolled back (no state change): invalid JSON in 'patch' (${e.message}). Retry with corrected JSON.`,
    );
  }

  const file = storePathForCwd(cwd);
  try {
    return withStoreLock(file, () => {
      const store = loadStore(file);
      const existing = store[domain];
      if (!existing && opts?.strict) {
        return toolText(`SKILL.state update rolled back (no state change): domain '${domain}' is undeclared in strict mode. Declare schema first.`);
      }
      const entry = existing ?? { schema: permissiveSchema(domain), state: {}, _rev: 0 };
      const curRev = entry._rev ?? 0;
      if (opts?.expectedRev !== undefined && opts.expectedRev !== curRev) {
        return toolText(
          formatCasConflictDiagnostic(domain, opts.expectedRev, curRev, entry.state),
          { conflict: true, domain, expectedRev: opts.expectedRev, actualRev: curRev, currentKeys: Object.keys(entry.state) },
        );
      }

      let effectivePatch = patch;
      if (opts?.concurrentPatches && opts.concurrentPatches.length > 0) {
        const merged = mergeConcurrentPatches(entry.schema, [
          ...opts.concurrentPatches,
          { agentId: "caller", ts: Date.now(), patch },
        ]);
        effectivePatch = merged.merged;
      }

      let result: ReturnType<typeof applyPatch>;
      try {
        result = applyPatch(entry.schema, entry.state, effectivePatch);
      } catch (e: any) {
        return toolText(
          `SKILL.state update rolled back (no state change): ${e?.message ?? String(e)}. Retry with a simpler ΔΣ.`,
        );
      }
      if (!result.ok) {
        return toolText(
          `SKILL.state update rolled back (no state change): ${result.errors.join("; ")}. Retry with a corrected ΔΣ.`,
        );
      }
      store[domain] = { schema: entry.schema, state: result.state, _rev: curRev + 1 };
      saveStore(file, store);

      const footprint = stateFootprintChars(result.state);
      const advisory =
        footprint > STATE_FOOTPRINT_ADVISORY_CHARS
          ? `\n⚠ Σ footprint ${footprint} chars exceeds ${STATE_FOOTPRINT_ADVISORY_CHARS}; consider pruning append/union fields (see SKILL_STATE.md limitations).`
          : "";
      return toolText(
        [
          `SKILL.state: applied ΔΣ to domain '${domain}' (rev ${curRev + 1}). Σ now has ${Object.keys(result.state).length} keys (footprint ${footprint} chars).${advisory}`,
          "```json",
          JSON.stringify(result.state, null, 2),
          "```",
        ].join("\n"),
      );
    });
  } catch (e: any) {
    return toolText(`SKILL.state update rolled back (no state change): persist failed (${e?.message ?? String(e)}).`);
  }
}

export function runGet(cwd: string, domain: string) {
  if (isForbiddenDomain(domain)) return toolText(`SKILL.state: domain '${domain}' is forbidden.`);
  const file = storePathForCwd(cwd);
  const store = loadStore(file);
  const entry = store[domain];
  if (!entry) return toolText(`SKILL.state: domain '${domain}' has no state yet.`);
  const shown = entry.state ?? {};
  return toolText(
    [
      `SKILL.state Σ for domain '${domain}' (footprint ${stateFootprintChars(shown)} chars):`,
      "```json",
      JSON.stringify(shown, null, 2),
      "```",
    ].join("\n"),
  );
}

export interface SkillStateRuntimeState {
  autocontext?: boolean;
  lastInjected?: string;
  lastInjectedHash?: string;
  lastInjectedLen?: number;
  cached?: {
    file: string;
    version: number;
    mtimeMs: number;
    ctimeMs?: number;
    ino?: number;
    size: number;
    digest: string;
    digestHash?: string;
  };
  getAutocontext?: () => boolean;
  setAutocontext?: (v: boolean) => void;
  clearDigestCache?: () => void;
  isForbiddenDomain?: (domain: string) => boolean;
  storePathForCwd?: (cwd: string) => string;
  withStoreLock?: <T>(file: string, fn: () => T) => T;
  loadStore?: (file: string) => Store;
  saveStore?: (file: string, store: any) => void;
}

function fastDigestHash(text: string): string {
  const bunHash = (globalThis as any).Bun?.hash;
  if (typeof bunHash?.rapidhash === "function") {
    return String(bunHash.rapidhash(text));
  }
  if (typeof bunHash === "function") {
    return String(bunHash(text));
  }
  return createHash("sha256").update(text).digest("hex");
}

export function resolveSkillStateBeforeStart(
  ctx: { cwd?: string } | undefined,
  state: {
    lastInjected: string;
    lastInjectedHash?: string;
    lastInjectedLen?: number;
    cached?: {
      file: string;
      version: number;
      mtimeMs: number;
      ctimeMs?: number;
      ino?: number;
      size: number;
      digest: string;
      digestHash?: string;
    };
  },
) {
  if (state.lastInjected === "") {
    state.lastInjectedHash = undefined;
    state.lastInjectedLen = undefined;
  }
  const cwd = (ctx && typeof ctx.cwd === "string" && ctx.cwd) || process.cwd();
  const file = storePathForCwd(cwd);
  let digest = "";
  let digestHash = "";
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st) {
      state.cached = undefined;
      return undefined;
    }
    const ver = getStoreVersion();
    if (
      state.cached &&
      state.cached.file === file &&
      state.cached.version === ver &&
      state.cached.mtimeMs === st.mtimeMs &&
      state.cached.ctimeMs === st.ctimeMs &&
      state.cached.ino === st.ino &&
      state.cached.size === st.size
    ) {
      digest = state.cached.digest;
      digestHash = state.cached.digestHash ?? (digest ? fastDigestHash(digest) : "");
    } else {
      digest = buildStateDigest(loadStore(file));
      digestHash = digest ? fastDigestHash(digest) : "";
      state.cached = {
        file,
        version: ver,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        ino: st.ino,
        size: st.size,
        digest,
        digestHash,
      };
    }
  } catch {
    state.cached = undefined;
    return undefined;
  }
  if (!digest) return undefined;
  if (
    state.lastInjected !== "" &&
    state.lastInjected.length === digest.length &&
    ((state.lastInjectedHash !== undefined &&
      state.lastInjectedLen === digest.length &&
      state.lastInjectedHash === digestHash) ||
      digest === state.lastInjected)
  ) {
    return undefined;
  }
  state.lastInjected = digest;
  state.lastInjectedHash = digestHash;
  state.lastInjectedLen = digest.length;
  return {
    message: {
      customType: "skill-state-context",
      content: digest,
      display: false,
    },
  };
}

export function runStateCommand(args: string | undefined, ctx: any, deps: SkillStateRuntimeState): void {
  const checkForbidden = deps.isForbiddenDomain ?? isForbiddenDomain;
  const resolveStorePath = deps.storePathForCwd ?? storePathForCwd;
  const lockStore = deps.withStoreLock ?? withStoreLock;
  const readStore = deps.loadStore ?? loadStore;
  const writeStore = deps.saveStore ?? saveStore;
  const getAuto = deps.getAutocontext ?? (() => Boolean(deps.autocontext));
  const setAuto =
    deps.setAutocontext ??
    ((v: boolean) => {
      deps.autocontext = v;
    });
  const clearCache =
    deps.clearDigestCache ??
    (() => {
      deps.cached = undefined;
    });

  const parts = (args || "").trim().split(/\s+/).filter(Boolean);
  const action = (parts[0] || "list").toLowerCase();

  if (action === "autocontext") {
    const sub = (parts[1] || "status").toLowerCase();
    if (sub === "on") setAuto(true);
    else if (sub === "off") setAuto(false);
    const enabled = getAuto();
    ctx.ui?.notify(
      `SKILL.state auto-context is ${enabled ? "ON" : "OFF"} (Σ ${enabled ? "is" : "is not"} injected each turn).`,
      "info",
    );
    return;
  }

  const file = resolveStorePath(ctx.cwd);

  if (action === "clear") {
    const domain = parts[1];
    if (domain && checkForbidden(domain)) {
      ctx.ui?.notify(`SKILL.state: domain '${domain}' is forbidden.`, "warning");
      return;
    }
    lockStore(file, () => {
      const store = readStore(file);
      if (domain) delete store[domain];
      else for (const k of Object.keys(store)) delete store[k];
      writeStore(file, store);
    });
    clearCache();
    ctx.ui?.notify(domain ? `SKILL.state: cleared domain '${domain}'.` : "SKILL.state: cleared all domains.", "info");
    return;
  }

  const store = readStore(file);

  if (action === "show") {
    const domain = parts[1];
    if (domain && checkForbidden(domain)) {
      ctx.ui?.notify(`SKILL.state: domain '${domain}' is forbidden.`, "warning");
      return;
    }
    const entry = domain ? store[domain] : undefined;
    if (!entry) {
      ctx.ui?.notify(`SKILL.state: no state for domain '${domain ?? "(none)"}'.`, "warning");
      return;
    }
    const shown = entry.state ?? {};
    ctx.ui?.notify(
      [
        `SKILL.state domain '${domain}' (Σ footprint: ${stateFootprintChars(shown)} chars)`,
        "```json",
        JSON.stringify(shown, null, 2),
        "```",
      ].join("\n"),
      "info",
    );
    return;
  }

  const domains = Object.keys(store);
  if (domains.length === 0) {
    ctx.ui?.notify("SKILL.state: no domains declared yet.", "info");
    return;
  }
  const lines = ["SKILL.state domains:"];
  for (const d of domains) {
    const st = store[d]?.state ?? {};
    lines.push(`• ${d}: ${Object.keys(st).length} keys, Σ footprint ${stateFootprintChars(st)} chars`);
  }
  ctx.ui?.notify(lines.join("\n"), "info");
}

export function buildStateDigest(
  store: Record<string, { state?: ExecutionState }>,
  checkForbidden: (d: string) => boolean = isForbiddenDomain,
): string {
  const entries = Object.keys(store)
    .filter((d) => !checkForbidden(d))
    .map((d) => ({ domain: d, sigma: store[d]?.state ?? {} }));
  return formatStateDigest(entries);
}
