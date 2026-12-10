/** Evolution Hub: Continual Harness Refinement, Skill Synthesis, and SKILL.state. */

import { access } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DomainEntry, RunUpdateOptions, SkillStateRuntimeState, Store } from "./lib/evolution-hub-runtime";
import { stripEphemeralPaths, type TaskExecutionTrace } from "./lib/skill-synthesizer-core";

export * from "./lib/skill-synthesizer-core";
export type { DomainEntry, RunUpdateOptions, Store };

type RT = typeof import("./lib/evolution-hub-runtime");
let rtS: RT | undefined;
let rtP: Promise<RT> | undefined;
const R = (): RT => (rtS ??= require("./lib/evolution-hub-runtime") as RT);
const L = (): Promise<RT> =>
  rtS ? Promise.resolve(rtS) : (rtP ??= import("./lib/evolution-hub-runtime").then((m) => ((rtS = m), m), (e) => { rtP = undefined; throw e; }));
const resolveUserHome = (): string => process.env.HOME || os.homedir();
const stringEnum = <const T extends readonly string[]>(values: T, opts?: Record<string, unknown>) =>
  Type.Unsafe<T[number]>({ ...opts, type: "string", enum: [...values] });
const pathExistsAsync = (p: string): Promise<boolean> => access(p).then(() => true, () => false);

let skillStateDirEpoch = 0;

const HarnessRefineParams = Type.Object({
  mode: Type.Optional(stringEnum(["scan", "dry-run", "apply", "bundle", "check-regressions", "models-update", "net-budget"])),
  target: Type.Optional(Type.String({ description: "net-budget target" })),
  beforeFile: Type.Optional(Type.String({ description: "net-budget before" })),
  afterFile: Type.Optional(Type.String({ description: "net-budget after" })),
  apply: Type.Optional(Type.Boolean({ description: "Apply update" })),
  catalogAction: Type.Optional(stringEnum(["check", "dry-run", "apply", "sync"])),
  daysWindow: Type.Optional(Type.Integer({ description: "Days (7)" })),
});
const SynthesizeSkillParams = Type.Object({
  name: Type.Optional(Type.String({ description: "Kebab name" })),
  description: Type.Optional(Type.String({ description: "Summary (<=160c)" })),
  overwrite: Type.Optional(Type.Boolean({ description: "Overwrite" })),
});
const SkillStateDeclareParams = Type.Object({
  domain: Type.String({ description: "Domain" }),
  fields: Type.String({ description: "{type,listMerge?} JSON" }),
});
const SkillStateUpdateParams = Type.Object({
  domain: Type.String({ description: "Domain" }),
  patch: Type.String({ description: "JSON patch" }),
  reasoning: Type.Optional(Type.String({ description: "Reason (discarded)" })),
});
const SkillStateGetParams = Type.Object({ domain: Type.String({ description: "Domain" }) });

export function registerContinualHarness(pi: ExtensionAPI) {
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let sessionGen = 0;
  const cancelTimer = async () => {
    sessionGen++;
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    await cancelTimer();
    const gen = sessionGen;
    if (process.env.PI_SUBAGENT === "1") return;
    const home = resolveUserHome();
    const ledgerPath = path.join(home, ".pi", "agent", "telemetry", "refinement-ledger.json");
    if (!(await pathExistsAsync(ledgerPath)) || gen !== sessionGen) return;
    const sessionsDir = path.join(home, ".pi", "agent", "sessions");
    startupTimer = setTimeout(() => {
      startupTimer = undefined;
      if (gen !== sessionGen) return;
      void L()
        .then((rt) => (gen !== sessionGen ? [] : rt.evaluateAppliedRegressions(sessionsDir, ledgerPath)))
        .then((n) => gen === sessionGen && n.length > 0 && ctx?.ui?.notify?.(`[continual-harness] ${n.join(" | ")}`, "warning"))
        .catch(() => {});
    }, 1500);
    startupTimer.unref?.();
  });
  pi.on("session_before_switch", cancelTimer);
  pi.on("session_shutdown", cancelTimer);

  pi.registerTool({
    name: "harness_refine",
    exposure: "deferred",
    label: "Harness Continual Refinement",
    description: "Scan telemetry and refine harness.",
    parameters: HarnessRefineParams,
    execute: async (_id: string, params: any, _sig: any, _upd: any, ctx: any) => (await L()).executeRefine(params, ctx),
  });

  pi.registerCommand("refine", {
    description: "Continual harness refinement (/refine [scan | dry-run | apply | bundle | check-regressions | models-update])",
    handler: async (args, ctx) => (await L()).runRefineCommand(args, ctx),
  });

  pi.registerCommand("models-update", {
    description: "Update & Pareto-optimize SSoT model catalog (/models-update [check | dry-run | apply | sync])",
    handler: async (args, ctx) => (await L()).runModelsUpdateCommand(args, ctx),
  });
}

function extractBoundedText(raw: unknown, max: number): string {
  if (typeof raw === "string") return raw.slice(0, max);
  if (Array.isArray(raw)) {
    let out = "";
    for (const p of raw) {
      if (p && typeof p === "object" && typeof (p as any).text === "string") {
        out = out ? `${out}\n${(p as any).text}` : (p as any).text;
        if (out.length >= max) return out.slice(0, max);
      }
    }
    return out;
  }
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (Array.isArray(o.content)) return extractBoundedText(o.content, max);
    const s = o.stdout ?? o.output ?? o.text;
    if (typeof s === "string") return s.slice(0, max);
  }
  return "";
}

function projectTraceParams(tool: string, raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const p = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (tool === "bash" && typeof p.command === "string") out.command = stripEphemeralPaths(p.command.slice(0, 1024));
  for (const [k, lim] of [["path", 512], ["file_path", 512], ["pattern", 256]] as const) {
    if (typeof p[k] === "string") out[k] = stripEphemeralPaths((p[k] as string).slice(0, lim));
  }
  return out;
}

export function registerSkillSynthesizer(pi: ExtensionAPI, deps: { skillsDir?: string } = {}) {
  const accumulatedEvents: any[] = [];
  let lastTrace: TaskExecutionTrace | null = null;
  let capturedObjective = false;
  const synthState = {
    accumulatedEvents,
    getLastTrace: () => lastTrace,
    setLastTrace: (t: TaskExecutionTrace) => {
      lastTrace = t;
    },
  };

  const resetSynth = async () => {
    accumulatedEvents.length = 0;
    lastTrace = null;
    capturedObjective = false;
  };
  pi.on("session_start", resetSynth);
  pi.on("session_before_switch", resetSynth);
  pi.on("session_shutdown", resetSynth);

  const pushEvent = (ev: any) => {
    accumulatedEvents.push(ev);
    if (accumulatedEvents.length > 500) accumulatedEvents.splice(0, accumulatedEvents.length - 500);
    lastTrace = null;
  };

  pi.on("tool_result", async (event, ctx) => {
    const e = event as any;
    const toolName = String(e?.toolName || e?.tool || "");
    const params = projectTraceParams(toolName, e?.input || e?.params);
    const exitCode = e?.details?.exitCode;
    const isGitDiff = toolName === "bash" && typeof params.command === "string" && params.command.includes("git diff");
    const rawIsError = Boolean(e?.isError || e?.error);
    const rawOut = e?.content ?? e?.result;
    const boundedResult =
      toolName === "bash"
        ? extractBoundedText(rawOut, isGitDiff ? 16_384 : 2048)
        : rawIsError || toolName === "edit" || toolName === "ast_edit"
          ? extractBoundedText(rawOut, 512)
          : undefined;
    pushEvent({
      type: "tool_result",
      tool: toolName,
      toolName,
      params,
      ...(boundedResult ? { result: boundedResult } : {}),
      ...(typeof exitCode === "number" ? { details: { exitCode } } : {}),
      isError: rawIsError,
      cwd: ctx?.cwd,
      timestamp: Date.now(),
    });
  });

  pi.on("agent_end", async (event, ctx) => {
    if (!capturedObjective && Array.isArray((event as any)?.messages)) {
      for (const msg of (event as any).messages) {
        if (msg && (msg.role === "user" || msg.type === "user")) {
          const text = extractBoundedText(msg.content, 512).trim();
          if (text) {
            pushEvent({ role: "user", content: text });
            capturedObjective = true;
            break;
          }
        }
      }
    }
    if (ctx?.cwd && lastTrace) lastTrace.cwd = ctx.cwd;
  });

  pi.registerTool({
    name: "synthesize_skill",
    exposure: "deferred",
    label: "Synthesize Skill",
    description: "Synthesize SKILL.md from trace.",
    parameters: SynthesizeSkillParams,
    async execute(_id, params, _sig, _upd, ctx) {
      return (await L()).executeSynthesizeSkill(params, ctx, deps, synthState);
    },
  });

  pi.registerCommand("synthesize-skill", {
    description: "Synthesize SKILL.md from current session execution trace (/synthesize-skill [name] [--overwrite])",
    handler: async (args, ctx) => (await L()).runSynthesizeSkillCommand(args, ctx, synthState),
  });
}

export const withStoreLock = <T>(file: string, fn: () => T): T => R().withStoreLock(file, fn);
export const storePathForCwd = (cwd: string): string => R().storePathForCwd(cwd);
export const loadStore = (file: string): Store => R().loadStore(file);
export const saveStore = (file: string, store: Store): void => (skillStateDirEpoch++, R().saveStore(file, store));
export const runDeclare = (cwd: string, domain: string, fieldsJson: string) => (skillStateDirEpoch++, R().runDeclare(cwd, domain, fieldsJson));
export const runUpdate = (cwd: string, domain: string, patchJson: string, opts?: RunUpdateOptions) => (skillStateDirEpoch++, R().runUpdate(cwd, domain, patchJson, opts));
export const runGet = (cwd: string, domain: string) => R().runGet(cwd, domain);

export function registerSkillState(pi: ExtensionAPI) {
  const state: SkillStateRuntimeState & { lastInjected: string } = { autocontext: true, lastInjected: "" };
  let dirMemo: { home: string; exists: boolean; epoch: number } | undefined;
  const reset = async () => { state.lastInjected = ""; state.cached = undefined; dirMemo = undefined; };
  const invalidate = () => { state.cached = undefined; dirMemo = undefined; skillStateDirEpoch++; };
  pi.on("session_start", reset);
  pi.on("session_before_switch", reset);
  pi.on("session_tree", reset);
  pi.on("session_shutdown", reset);

  pi.on("before_agent_start", async (_event: unknown, ctx: ExtensionContext) => {
    if (!state.autocontext || process.env.PI_SUBAGENT === "1") return;
    const home = resolveUserHome();
    if (!dirMemo || dirMemo.home !== home || dirMemo.epoch !== skillStateDirEpoch) {
      dirMemo = { home, exists: await pathExistsAsync(path.join(home, ".pi", "agent", "skill-state")), epoch: skillStateDirEpoch };
    }
    if (!dirMemo.exists) { state.cached = undefined; return; }
    return (await L()).resolveSkillStateBeforeStart(ctx, state);
  });

  pi.registerTool({
    name: "skill_state_declare",
    exposure: "deferred",
    label: "Skill State Declare",
    description: "SKILL.state: declare domain schema.",
    parameters: SkillStateDeclareParams,
    execute: async (_id, params, _sig, _upd, ctx) => (invalidate(), (await L()).runDeclare(ctx.cwd, params.domain, params.fields)),
  });

  pi.registerTool({
    name: "skill_state_update",
    exposure: "deferred",
    label: "Skill State Update",
    description: "SKILL.state: apply ΔΣ patch (null=del).",
    parameters: SkillStateUpdateParams,
    execute: async (_id, params, _sig, _upd, ctx) => (invalidate(), (await L()).runUpdate(ctx.cwd, params.domain, params.patch)),
  });

  pi.registerTool({
    name: "skill_state_get",
    exposure: "deferred",
    label: "Skill State Get",
    description: "SKILL.state: get domain Σ JSON.",
    parameters: SkillStateGetParams,
    execute: async (_id, params, _sig, _upd, ctx) => (await L()).runGet(ctx.cwd, params.domain),
  });

  pi.registerCommand("state", {
    description:
      "Inspect SKILL.state execution state (/state [list|show <domain>|clear [domain]|autocontext [on|off|status]])",
    handler: async (args, ctx) => (await L()).runStateCommand(args, ctx, state),
  });
}

export default function (pi: ExtensionAPI) {
  registerContinualHarness(pi);
  registerSkillSynthesizer(pi);
  registerSkillState(pi);
}
