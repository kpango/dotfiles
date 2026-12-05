/**
 * Quality Hub for Pi Coding Agent
 *
 * Consolidates adversarial review pre-screen, consensus pre-screen, Ponytail guard, and Grill elicitation.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type {
  BlindReviewCandidate,
  BlindReviewCandidateInput,
  ConsensusVerdict,
  DiffTestAlignmentResult,
  LensReviewFinding,
  ModelVote,
} from "./lib/quality-hub-runtime";

export type {
  BlindReviewCandidate,
  BlindReviewCandidateInput,
  ConsensusVerdict,
  DiffTestAlignmentResult,
  LensReviewFinding,
  ModelVote,
};

type RT = typeof import("./lib/quality-hub-runtime");
let rtS: RT | undefined;
let rtP: Promise<RT> | undefined;
const requireRuntime = (): RT => (rtS ??= require("./lib/quality-hub-runtime") as RT);
const loadRuntime = (): Promise<RT> =>
  rtS
    ? Promise.resolve(rtS)
    : (rtP ??= import("./lib/quality-hub-runtime").then(
        (m) => ((rtS = m), m),
        (err) => {
          rtP = undefined;
          throw err;
        },
      ));
const stringEnum = <const T extends readonly string[]>(values: T, opts?: Record<string, unknown>) =>
  Type.Unsafe<T[number]>({ ...opts, type: "string", enum: [...values] });

const AdversarialReviewParams = Type.Object({
  stagedOnly: Type.Optional(Type.Boolean({ description: "Staged" })),
});

const ConsensusVerificationParams = Type.Object({
  baseRef: Type.Optional(Type.String({ description: "Base (HEAD)" })),
});

const PonytailAuditParams = Type.Object({
  action: stringEnum(["audit_code", "audit_diff", "ladder"]),
  code: Type.Optional(Type.String({ description: "Code" })),
  language: Type.Optional(Type.String({ description: "Lang" })),
  diff: Type.Optional(Type.String({ description: "Diff" })),
  path: Type.Optional(Type.String({ description: "Path" })),
});

const GrillInterviewParams = Type.Object({
  action: stringEnum(["start", "ask", "answer", "synthesize_context", "status"]),
  topic: Type.Optional(Type.String({ description: "Topic" })),
  question: Type.Optional(Type.String({ description: "Question" })),
  category: Type.Optional(Type.String({ description: "Category" })),
  options: Type.Optional(Type.Array(Type.String(), { description: "Options" })),
  recommendedIndex: Type.Optional(Type.Integer({ description: "Rec idx" })),
  selectedOption: Type.Optional(Type.String({ description: "Selected" })),
  nodeId: Type.Optional(Type.String({ description: "Node ID" })),
});

export const REVIEW_LENSES = [
  "security",
  "architecture",
  "perf-simd",
  "code-quality",
  "docs-comment",
  "systems-lang",
  "shell-config",
  "infra-config",
] as const;

export const HEURISTIC_LENSES: ReadonlySet<string> = new Set([
  "security",
  "perf-simd",
  "code-quality",
  "docs-comment",
  "systems-lang",
  "shell-config",
]);

export const CONSENSUS_MODELS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5 (Anthropic)" },
  { id: "antigravity-cli/gemini-4-argon", label: "Gemini 4 Argon (Google DeepMind)" },
  { id: "openai/gpt-6.2-astra", label: "GPT-6.2 Astra (OpenAI)" },
];

export function evaluateDiffLenses(diff: string): LensReviewFinding[] {
  return requireRuntime().evaluateDiffLenses(diff);
}
export function formatAdversarialReport(findings: LensReviewFinding[], totalDiffLines: number): string {
  return requireRuntime().formatAdversarialReport(findings, totalDiffLines);
}
export function runGitDiff(cwd: string, baseRef?: string): string {
  return requireRuntime().runGitDiff(cwd, baseRef);
}
export function evaluateConsensus(
  votes: ModelVote[],
  options?: { requireIndependentModels?: boolean },
): ConsensusVerdict {
  return requireRuntime().evaluateConsensus(votes, options);
}
export function parseDiffHeuristicReview(diff: string, modelName: string): ModelVote {
  return requireRuntime().parseDiffHeuristicReview(diff, modelName);
}
export function prepareBlindReviewCandidates(
  candidates: BlindReviewCandidateInput[],
  seed?: number,
): BlindReviewCandidate[] {
  return requireRuntime().prepareBlindReviewCandidates(candidates, seed);
}
export function checkDiffTestAlignment(
  diff: string,
  command: string,
  executedFiles?: string[],
): DiffTestAlignmentResult {
  return requireRuntime().checkDiffTestAlignment(diff, command, executedFiles);
}

export function registerAdversarialReviewer(pi: ExtensionAPI) {
  pi.registerTool({
    name: "run_adversarial_review",
    exposure: "deferred",
    label: "Adversarial Pre-Screen",
    description: "Regex diff pre-screen (6 lenses).",
    parameters: AdversarialReviewParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return (await loadRuntime()).executeAdversarialReview(params as { stagedOnly?: boolean }, ctx);
    },
  });

  pi.registerCommand("adversarial-review", {
    description: "Run heuristic adversarial PRE-SCREEN on current changes (not Phase 4.5 replacement)",
    handler: async (_args, ctx) => (await loadRuntime()).handleAdversarialReviewCommand(ctx),
  });
}

export function registerConsensusVerifier(pi: ExtensionAPI) {
  pi.registerTool({
    name: "run_consensus_verification",
    exposure: "deferred",
    label: "Consensus Pre-Screen",
    description: "Heuristic diff pre-screen (not 3-model).",
    parameters: ConsensusVerificationParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return (await loadRuntime()).executeConsensusVerification(params as { baseRef?: string }, ctx);
    },
  });

  pi.registerCommand("consensus", {
    description: "Run deterministic heuristic pre-screen on current changes (not independent model consensus)",
    handler: async (_args, ctx) => (await loadRuntime()).handleConsensusCommand(ctx),
  });
}

export function registerPonytailGuard(pi: ExtensionAPI) {
  pi.registerTool({
    name: "ponytail_audit",
    exposure: "deferred",
    label: "Ponytail Anti-Overengineering Guard",
    description: "Audit code/diffs on Ponytail ladder.",
    parameters: PonytailAuditParams,
    execute: async (_toolCallId: string, params: any, _signal: any, _onUpdate: any, ctx: any) =>
      (await loadRuntime()).executePonytailAudit(params, ctx),
  });

  pi.registerCommand("ponytail", {
    description: "Ponytail anti-overengineering audit (/ponytail [ladder | check <path> | diff])",
    handler: async (args, ctx) => (await loadRuntime()).handlePonytailCommand(args, ctx),
  });
}

export function registerGrillElicitation(pi: ExtensionAPI) {
  const sessionState: { session: any } = { session: null };
  const resetGrillSession = async () => {
    sessionState.session = null;
  };
  pi.on?.("session_start", resetGrillSession);
  pi.on?.("session_before_switch", resetGrillSession);
  pi.on?.("session_shutdown", resetGrillSession);

  pi.registerTool({
    name: "grill_interview",
    exposure: "deferred",
    label: "Interactive Design Elicitation",
    description: "Design-tree interview for CONTEXT.md.",
    parameters: GrillInterviewParams,
    execute: async (_toolCallId: string, params: any, _signal: any, _onUpdate: any, ctx: any) =>
      (await loadRuntime()).handleGrillInterviewAction(sessionState, params, ctx),
  });

  pi.registerCommand("grill", {
    description: "Design-tree interview and CONTEXT.md synthesis (/grill [topic | synthesize | status])",
    handler: async (args, ctx) => (await loadRuntime()).handleGrillCommand(sessionState, args, ctx),
  });
}

export default function (pi: ExtensionAPI) {
  registerAdversarialReviewer(pi);
  registerConsensusVerifier(pi);
  registerPonytailGuard(pi);
  registerGrillElicitation(pi);
}
