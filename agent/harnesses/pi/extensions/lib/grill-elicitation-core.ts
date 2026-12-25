/**
 * Grill Elicitation Core Library for Pi Coding Agent
 *
 * Implements the interactive design-tree interview protocol to prevent
 * cognitive drift, clarify requirements, and autonomously synthesize
 * CONTEXT.md invariants.
 */

import * as crypto from "node:crypto";

export type DecisionType = "type1" | "type2";

export type EpistemicStatus = "verified" | "indeterminate" | "falsified";

export type GrillDepth = "skip" | "fast_confirm" | "standard_tree" | "deep_adversarial";

export type AmbiguityCategory =
  | "lexical"
  | "syntactic"
  | "semantic"
  | "vagueness"
  | "scope"
  | "constraints"
  | "verification";

export interface PreResolvedFact {
  slot: string;
  value: string;
  source: string;
  confidence?: number;
}

export interface AssumptionRecord {
  id: string;
  statement: string;
  decisionType: DecisionType;
  source: "repo" | "user" | "default";
  verified: boolean;
  epistemicStatus?: EpistemicStatus;
}

export interface PreMortemRisk {
  failureMode: string;
  likelihood: "high" | "med" | "low";
  impact: "high" | "med" | "low";
  mitigation: string;
  verificationCheck?: string;
}

export interface ClarityAxes {
  goal: number;
  boundaries: number;
  edgeCases: number;
  nonGoals: number;
  verification: number;
}

export interface ClarityBreakdown {
  score: number;
  readyForExecution: boolean;
  axes: ClarityAxes;
  unresolvedType1Count: number;
  unresolvedType2Count: number;
  totalActiveCount: number;
  answeredCount: number;
  prunedCount: number;
  remainingDimensions: string[];
}

export interface AmbiguityReport {
  goal: string;
  initialClarity: ClarityBreakdown;
  detectedGaps: Array<{ category: AmbiguityCategory; signal: string; priority: DecisionType }>;
  preResolvedCount: number;
  recommendedDepth: GrillDepth;
  fastConfirmEligible: boolean;
  xyProbeRecommended: boolean;
}

export interface QuestionLintIssue {
  code:
    | "OPTION_COUNT"
    | "MISSING_RATIONALE"
    | "DUPLICATE_QUESTION"
    | "ALREADY_GROUNDED"
    | "OPEN_ENDED_PROHIBITED"
    | "MISSING_TRADEOFF";
  severity: "error" | "warn";
  message: string;
}

export interface DecisionConflict {
  nodeA: string;
  nodeB: string;
  description: string;
}

export interface AcceptanceCriterion {
  given: string;
  when: string;
  then: string;
  sourceId?: string;
  earsId?: string;
  verificationCheck?: string;
}

export interface ContrastiveOption extends OptionItem {
  gains?: string;
  givesUp?: string;
  reversibility?: DecisionType;
}

export interface AdaptiveTreeOptions {
  maxRootQuestions?: number;
  maxTotalNodes?: number;
  preResolvedConfidenceThreshold?: number;
  type1PreResolvedConfidenceThreshold?: number;
}

export interface ProbeUtilityBreakdown {
  utility: number;
  eig: number;
  type1Regret: number;
  fanout: number;
  redundancy: number;
  preResolvedOverlap: number;
  cognitiveCost: number;
  failureSignatureBoost: number;
}

export interface ProbeStoppingDecision {
  stop: boolean;
  reason: "no_pending_questions" | "unresolved_type1" | "evoi_below_threshold" | "continue";
  maxUtility: number;
  threshold: number;
  unresolvedType1Count: number;
  bestCandidateId?: string;
}

export type EarsPattern =
  | "ubiquitous"
  | "event_driven"
  | "state_driven"
  | "unwanted"
  | "optional"
  | "complex";

export interface EarsRequirement {
  id: string;
  sourceId: string;
  sourceNodeId?: string;
  decisionType: DecisionType;
  pattern: EarsPattern;
  precondition?: string;
  feature?: string;
  trigger?: string;
  system: string;
  modal: "SHALL" | "SHALL NOT";
  response: string;
  clause: string;
  verificationCheck?: string;
}

export interface EarsLintIssue {
  code:
    | "EARS_MISSING_MODAL"
    | "EARS_WEAK_MODAL"
    | "EARS_INVALID_ORDER"
    | "EARS_PASSIVE_VOICE"
    | "EARS_AMBIGUOUS_TERM"
    | "EARS_COMPOUND_CLAUSE";
  severity: "error" | "warn";
  message: string;
}

export interface SpecValidationIssue {
  code: string;
  severity: "error" | "warn";
  targetId?: string;
  message: string;
  remediation: string;
}

export interface SpecValidationCoverage {
  type1Total: number;
  type1Resolved: number;
  type1EarsCovered: number;
  type1GwtCovered: number;
  type1NegativeGwtCovered?: number;
  earsValidCount: number;
  earsTotalCount: number;
  unverifiedType1Assumptions: number;
  groundedFactCount: number;
  vacuousGwtCount: number;
}

export interface SpecValidationResult {
  ok: boolean;
  preflightScore: number;
  blockingErrors: SpecValidationIssue[];
  warnings: SpecValidationIssue[];
  coverage: SpecValidationCoverage;
}

export interface ExpandedMissionSpec {
  topic: string;
  clarifiedGoal: string;
  clarity: ClarityBreakdown;
  depth: GrillDepth;
  preResolvedFacts: PreResolvedFact[];
  decisionMatrix: Array<{
    decisionId: string;
    nodeId: string;
    level: number;
    category: string;
    decisionType: DecisionType;
    question: string;
    selected: string;
    rationale: string;
  }>;
  invariants: string[];
  boundaries: string[];
  nonGoals: string[];
  assumptions: AssumptionRecord[];
  preMortem: PreMortemRisk[];
  earsRequirements: EarsRequirement[];
  acceptanceCriteria: AcceptanceCriterion[];
  verifierRubric: string[];
  conflicts: DecisionConflict[];
  validation: SpecValidationResult;
  markdown: string;
  signOffRequired: boolean;
  cacheEnvelope?: PromptCacheEnvelope;
}

export interface OptionItem {
  label: string;
  description: string;
  recommended?: boolean;
  rationale?: string;
  gains?: string;
  givesUp?: string;
  reversibility?: DecisionType;
}

export interface DesignTreeNode {
  id: string;
  parentId?: string;
  level: 1 | 2 | 3 | 4; // 1: Architecture & Boundaries, 2: Behavior & Edge Cases, 3: Consistency & Compatibility, 4: Implementation & Tests
  category: string;
  question: string;
  background?: string;
  options: OptionItem[];
  recommendedIndex: number;
  selectedOption?: string;
  rationale?: string;
  answeredAt?: string;
  decisionType?: DecisionType;
  triggerOption?: string;
  informationGain?: number;
  evidenceRefs?: string[];
  failureSeverityScore?: number;
  pruned?: boolean;
  prunedReason?: string;
}

export interface SupersededAnswer {
  nodeId: string;
  previousOption: string;
  revisedAt: string;
}

export interface InterviewSession {
  id: string;
  topic: string;
  createdAt: string;
  updatedAt: string;
  nodes: DesignTreeNode[];
  status: "in_progress" | "completed" | "cancelled";
  currentQuestionIndex: number;
  goal?: string;
  depth?: GrillDepth;
  preResolvedFacts?: PreResolvedFact[];
  assumptions?: AssumptionRecord[];
  nonGoals?: string[];
  preMortemRisks?: PreMortemRisk[];
  acceptanceCriteria?: AcceptanceCriterion[];
  clarity?: ClarityBreakdown;
  supersededAnswers?: SupersededAnswer[];
  revision?: number;
  compactionCount?: number;
}

export interface GrillSessionCheckpoint {
  schemaVersion: 1;
  revision: number;
  sessionKey: string;
  checksum: string;
  compactionCount: number;
  session: InterviewSession;
  savedAt: string;
}

export type GrillEvent =
  | {
      type: "SessionStarted";
      revision: number;
      timestamp: string;
      sessionKey?: string;
      session: InterviewSession;
    }
  | {
      type: "NodeAdded";
      revision: number;
      timestamp: string;
      sessionKey?: string;
      node: DesignTreeNode;
    }
  | {
      type: "AnswerRecorded";
      revision: number;
      timestamp: string;
      sessionKey?: string;
      nodeId: string;
      selectedOption: string;
      rationale?: string;
    }
  | {
      type: "AnswerRevised";
      revision: number;
      timestamp: string;
      sessionKey?: string;
      nodeId: string;
      newOption: string;
      rationale?: string;
      previousOption?: string;
    }
  | {
      type: "Type2DefaultsAccepted";
      revision: number;
      timestamp: string;
      sessionKey?: string;
      acceptedIds?: string[];
    }
  | {
      type: "ContextSynthesized";
      revision: number;
      timestamp: string;
      sessionKey?: string;
      contextPath?: string;
    }
  | {
      type: "SessionCompacted";
      revision: number;
      timestamp: string;
      sessionKey?: string;
      compactionCount?: number;
    };

export type CheckpointDeserializationResult =
  | { ok: true; checkpoint: GrillSessionCheckpoint; migratedFrom?: number }
  | { ok: false; error: string };

export type FailureRiskBucket =
  | "silent-green-ci"
  | "symlink-config-drift"
  | "silent-key-drop"
  | "compaction-noop"
  | "concurrency-lock"
  | "hook-loop-cap"
  | "write-scope-guard"
  | "general-operational";

export interface TrailLearningDoc {
  id: string;
  title: string;
  date: string;
  scope: string;
  status: string;
  touches: string[];
  filePath: string;
  fileBasename: string;
  decided: string[];
  ruledOut: string[];
  watchOut: string[];
}

export interface FailureSignature {
  learningId: string;
  fileBasename: string;
  title: string;
  date: string;
  bucket: FailureRiskBucket;
  score: number;
  pathMatchScore: number;
  lexicalScore: number;
  recencyWeight: number;
  matchedTouches: string[];
  decided: string[];
  ruledOut: string[];
  watchOut: string[];
}

export interface FailureBankSynthesis {
  facts: PreResolvedFact[];
  ruledOutOptions: Array<{
    learningId: string;
    bucket: FailureRiskBucket;
    option: ContrastiveOption;
  }>;
  preMortemRisks: PreMortemRisk[];
  preflightNodes: Omit<DesignTreeNode, "id">[];
}

/**
 * Creates a new design-tree interview session.
 */
export function createInterviewSession(topic: string, initialNodes?: Omit<DesignTreeNode, "id">[]): InterviewSession {
  const id = `grill-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();

  const session: InterviewSession = {
    id,
    topic: topic.trim() || "System Design",
    createdAt: now,
    updatedAt: now,
    nodes: [],
    status: "in_progress",
    currentQuestionIndex: 0,
  };

  if (initialNodes && initialNodes.length > 0) {
    for (const node of initialNodes) {
      addQuestionNode(session, node);
    }
  }

  return session;
}

/**
 * Adds a new question node to the interview session.
 */
export function addQuestionNode(
  session: InterviewSession,
  node: Omit<DesignTreeNode, "id">
): DesignTreeNode {
  const id = `q${session.nodes.length + 1}`;
  const fullNode: DesignTreeNode = {
    ...node,
    id,
  };

  // Ensure recommendedIndex is within bounds
  if (fullNode.options.length > 0) {
    if (fullNode.recommendedIndex < 0 || fullNode.recommendedIndex >= fullNode.options.length) {
      fullNode.recommendedIndex = 0;
    }
    // Tag the recommended option
    fullNode.options = fullNode.options.map((opt, idx) => ({
      ...opt,
      recommended: idx === fullNode.recommendedIndex,
    }));
  }

  session.nodes.push(fullNode);
  session.updatedAt = new Date().toISOString();
  return fullNode;
}

/**
 * Records an answer for a specific question node in the interview session.
 */
/**
 * Resolve which option a `selectedLabel` refers to. Exact label match wins;
 * otherwise the option whose label is the LONGEST one contained in the selected
 * label (so a short label like "A" does not shadow the actually-chosen "AB").
 * Returns -1 when nothing matches. Guarantees a single unambiguous selection.
 */
export function resolveSelectedOptionIndex(options: OptionItem[], selectedLabel: string): number {
  const exact = options.findIndex((o) => o.label === selectedLabel);
  if (exact !== -1) return exact;
  let best = -1;
  let bestLen = -1;
  options.forEach((o, i) => {
    if (o.label && selectedLabel.includes(o.label) && o.label.length > bestLen) {
      best = i;
      bestLen = o.label.length;
    }
  });
  return best;
}

const TYPE1_HINT_RE =
  /(?:auth|security|secret|token|credential|schema|migration|protocol|public\s+api|breaking|architecture|boundar|flock|lock|concurrency|symlink|permission|database|contract|認証|セキュリティ|権限|スキーマ|移行|互換性|境界|アーキテクチャ|並列|排他)/i;

export function inferDecisionType(node: Pick<DesignTreeNode, "level" | "category" | "question" | "decisionType">): DecisionType {
  if (node.decisionType === "type1" || node.decisionType === "type2") return node.decisionType;
  if (node.level === 1) return "type1";
  if (TYPE1_HINT_RE.test(`${node.category} ${node.question}`)) return "type1";
  return "type2";
}

function matchesTriggerOption(parentSelected: string | undefined, triggerOption: string | undefined): boolean {
  if (!triggerOption) return true;
  if (!parentSelected) return false;
  const sel = parentSelected.trim().toLowerCase();
  const trig = triggerOption.trim();
  const negated = trig.startsWith("!");
  const needle = (negated ? trig.slice(1) : trig).trim().toLowerCase();
  if (!needle) return true;
  const hit = sel === needle || sel.includes(needle);
  return negated ? !hit : hit;
}

function hasParentCycle(id: string, byId: ReadonlyMap<string, DesignTreeNode>): boolean {
  const seen = new Set<string>();
  for (let cur: string | undefined = id; cur; cur = byId.get(cur)?.parentId) {
    if (seen.has(cur)) return true;
    seen.add(cur);
  }
  return false;
}

export function refreshPrunedNodes(session: InterviewSession): void {
  const byId = new Map(session.nodes.map((n) => [n.id, n]));
  const cyclic = new Set(session.nodes.filter((n) => n.parentId && hasParentCycle(n.id, byId)).map((n) => n.id));
  for (let pass = 0, max = Math.max(1, session.nodes.length); pass < max; pass++) {
    let changed = false;
    for (const node of session.nodes) {
      if (node.pruned && node.prunedReason?.startsWith("manual")) continue;
      const p = node.parentId ? byId.get(node.parentId) : undefined;
      let nextPruned = false, nextReason: string | undefined;
      if (cyclic.has(node.id)) { nextPruned = true; nextReason = `cyclic parentId on ${node.id}`; }
      else if (p?.pruned) { nextPruned = true; nextReason = `parent ${p.id} pruned`; }
      else if (p && node.triggerOption && p.selectedOption && !matchesTriggerOption(p.selectedOption, node.triggerOption)) {
        nextPruned = true; nextReason = `${p.id} selected "${p.selectedOption}" (!= "${node.triggerOption}")`;
      }
      if (Boolean(node.pruned) !== nextPruned || node.prunedReason !== nextReason) {
        node.pruned = nextPruned; node.prunedReason = nextReason; changed = true;
      }
    }
    if (!changed) break;
  }
}

function isAskablePendingNode(session: InterviewSession, node: DesignTreeNode): boolean {
  if (node.selectedOption || node.pruned) return false;
  if (!node.parentId) return true;
  const parent = session.nodes.find((n) => n.id === node.parentId);
  if (!parent) return true;
  if (parent.pruned) return false;
  if (!parent.selectedOption) return false;
  if (node.triggerOption && !matchesTriggerOption(parent.selectedOption, node.triggerOption)) return false;
  return true;
}

function activeNodesOf(session: InterviewSession): DesignTreeNode[] {
  refreshPrunedNodes(session);
  return session.nodes.filter((n) => !n.pruned);
}

export function recordAnswer(
  session: InterviewSession,
  nodeId: string,
  selectedOption: string,
  rationale?: string
): boolean {
  const trimmedSelection = (selectedOption || "").trim();
  if (!trimmedSelection) {
    return false;
  }
  const node = session.nodes.find((n) => n.id === nodeId);
  if (!node) return false;
  refreshPrunedNodes(session);
  if (node.pruned) return false;
  const parent = node.parentId ? session.nodes.find((n) => n.id === node.parentId) : undefined;
  if (parent && (parent.pruned || !parent.selectedOption || (node.triggerOption && !matchesTriggerOption(parent.selectedOption, node.triggerOption)))) return false;

  node.selectedOption = trimmedSelection;
  const matchedIdx = resolveSelectedOptionIndex(node.options, trimmedSelection);
  const matchedOption = matchedIdx !== -1 ? node.options[matchedIdx] : undefined;

  node.rationale = rationale || matchedOption?.rationale || `Selected: ${trimmedSelection}`;
  node.answeredAt = new Date().toISOString();

  refreshPrunedNodes(session);
  const nextPending = getNextPendingQuestion(session);
  session.currentQuestionIndex = nextPending
    ? session.nodes.findIndex((n) => n.id === nextPending.id)
    : session.nodes.length;

  const active = session.nodes.filter((n) => !n.pruned);
  const allAnswered = active.length > 0 && active.every((n) => Boolean(n.selectedOption));
  if (allAnswered) {
    session.status = "completed";
  }

  session.clarity = computeClarityScore(session);
  session.updatedAt = new Date().toISOString();
  return true;
}

const TOKEN_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "what", "how", "should", "does",
  "from", "into", "are", "is", "in", "of", "to", "be", "or", "an", "as", "by",
  "on", "at", "it", "must", "can", "will", "not", "all", "any", "when",
]);

const TOKEN_EXTRACT_RE = /[a-z0-9]{2,}|[\u3040-\u30ff\u4e00-\u9fff]{2,}/gi;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * Pure, deterministic bilingual (EN + JA) tokenizer for Jaccard similarity & overlap scoring.
 */
export function tokenizeNormalized(text: string): Set<string> {
  const out = new Set<string>();
  const matches = String(text ?? "").toLowerCase().match(TOKEN_EXTRACT_RE);
  if (!matches) return out;
  for (const tok of matches) {
    if (!TOKEN_STOPWORDS.has(tok)) out.add(tok);
  }
  return out;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter++;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

const LEVEL_EIG_WEIGHTS: Record<number, number> = {
  1: 1.0,
  2: 0.8,
  3: 0.65,
  4: 0.5,
};

/**
 * Closed-form EVOI probe utility scorer for a candidate design-tree question.
 * Pure and deterministic: zero network, zero randomness, zero wall-clock reads.
 */
export function probeUtility(node: DesignTreeNode, session: InterviewSession): ProbeUtilityBreakdown {
  const opts = node.options ?? [];

  let eig: number;
  if (typeof node.informationGain === "number" && Number.isFinite(node.informationGain)) {
    eig = clamp01(node.informationGain);
  } else if (opts.length < 2) {
    eig = 0;
  } else {
    const levelWeight = LEVEL_EIG_WEIGHTS[node.level] ?? 0.5;
    const clampedOptCount = Math.min(4, Math.max(2, opts.length));
    const optionEntropy = Math.log2(clampedOptCount) / 2;
    const optTokenSets = opts.map((o) => tokenizeNormalized(`${o.label} ${o.description}`));
    let pairCount = 0;
    let jaccardSum = 0;
    for (let i = 0; i < optTokenSets.length; i++) {
      for (let j = i + 1; j < optTokenSets.length; j++) {
        jaccardSum += jaccardSimilarity(optTokenSets[i], optTokenSets[j]);
        pairCount++;
      }
    }
    const avgPairwiseJaccard = pairCount > 0 ? jaccardSum / pairCount : 0;
    const contrastiveness = clamp01(1 - avgPairwiseJaccard);
    eig = clamp01(levelWeight * optionEntropy * contrastiveness);
  }

  const type1Regret = inferDecisionType(node) === "type1" ? 1.0 : 0.0;

  let activeChildren = 0;
  for (const candidate of session.nodes) {
    if (candidate.parentId === node.id && !candidate.pruned) {
      activeChildren++;
    }
  }
  const fanout = clamp01(activeChildren / 3);

  const qTokens = tokenizeNormalized(`${node.category} ${node.question}`);
  let redundancy = 0;
  for (const other of session.nodes) {
    if (other.id === node.id || !other.selectedOption) continue;
    const otherTokens = tokenizeNormalized(`${other.category} ${other.question}`);
    const sim = jaccardSimilarity(qTokens, otherTokens);
    if (sim > redundancy) redundancy = sim;
  }
  redundancy = clamp01(redundancy);

  const qFullTokens = tokenizeNormalized(
    `${node.category} ${node.question} ${opts.map((o) => o.label).join(" ")}`
  );
  const qLower = `${node.category} ${node.question}`.toLowerCase();
  let preResolvedOverlap = 0;
  for (const fact of session.preResolvedFacts ?? []) {
    const conf = clamp01(fact.confidence ?? 1.0);
    const slotLower = fact.slot.trim().toLowerCase();
    const slotToks = tokenizeNormalized(fact.slot);
    const factToks = tokenizeNormalized(`${fact.slot} ${fact.value}`);

    let slotRatio = 0;
    if (slotLower.length >= 3 && qLower.includes(slotLower)) {
      slotRatio = 1.0;
    } else if (slotToks.size > 0) {
      let hits = 0;
      for (const tok of slotToks) {
        if (qFullTokens.has(tok)) hits++;
      }
      slotRatio = hits / slotToks.size;
    }

    let factRatio = 0;
    if (factToks.size > 0) {
      let hits = 0;
      for (const tok of factToks) {
        if (qFullTokens.has(tok)) hits++;
      }
      factRatio = hits / factToks.size;
    }

    const overlap = conf * Math.max(slotRatio, factRatio);
    if (overlap > preResolvedOverlap) preResolvedOverlap = overlap;
  }
  preResolvedOverlap = clamp01(preResolvedOverlap);

  const rec = opts[node.recommendedIndex];
  const cognitiveCost = clamp01(
    (opts.length < 2 || opts.length > 4 ? 0.5 : 0) +
      (!rec?.rationale || rec.rationale.trim().length < 4 ? 0.25 : 0) +
      (node.question.length > 220 ? 0.25 : 0)
  );

  let failureSignatureBoost = 0;
  if (typeof node.failureSeverityScore === "number" && Number.isFinite(node.failureSeverityScore) && node.failureSeverityScore > 0) {
    failureSignatureBoost = round4(0.2 * clamp01(node.failureSeverityScore));
  } else if (node.evidenceRefs?.some((ref) => ref.includes(".trail/learnings/"))) {
    failureSignatureBoost = 0.1;
  }

  const utility = round4(
    0.4 * eig +
      0.35 * type1Regret +
      0.15 * fanout +
      failureSignatureBoost -
      0.35 * redundancy -
      0.45 * preResolvedOverlap -
      0.1 * cognitiveCost
  );

  return {
    utility,
    eig: round4(eig),
    type1Regret: round4(type1Regret),
    fanout: round4(fanout),
    redundancy: round4(redundancy),
    preResolvedOverlap: round4(preResolvedOverlap),
    cognitiveCost: round4(cognitiveCost),
    failureSignatureBoost: round4(failureSignatureBoost),
  };
}

/**
 * Evaluates EVOI optimal stopping. Never recommends stopping while any active Type-1
 * irreversible door remains unanswered (INV-P3).
 */
export function evaluateProbeStopping(
  session: InterviewSession,
  tauStop?: number
): ProbeStoppingDecision {
  refreshPrunedNodes(session);
  const threshold =
    tauStop !== undefined && Number.isFinite(tauStop)
      ? tauStop
      : session.depth === "fast_confirm"
        ? 0.2
        : 0.12;

  const activePending = session.nodes.filter((n) => !n.pruned && !n.selectedOption);
  const unresolvedType1Count = activePending.filter((n) => inferDecisionType(n) === "type1").length;
  const askable = activePending.filter((n) => isAskablePendingNode(session, n));

  if (askable.length === 0) {
    if (unresolvedType1Count > 0) {
      return {
        stop: false,
        reason: "unresolved_type1",
        maxUtility: 0,
        threshold,
        unresolvedType1Count,
      };
    }
    return {
      stop: true,
      reason: "no_pending_questions",
      maxUtility: 0,
      threshold,
      unresolvedType1Count: 0,
    };
  }

  const scored = askable
    .map((node, idx) => ({
      node,
      idx,
      typeRank: inferDecisionType(node) === "type1" ? 0 : 1,
      utility: probeUtility(node, session).utility,
    }))
    .sort((a, b) => {
      if (a.typeRank !== b.typeRank) return a.typeRank - b.typeRank;
      if (a.utility !== b.utility) return b.utility - a.utility;
      if (a.node.level !== b.node.level) return a.node.level - b.node.level;
      return a.idx - b.idx;
    });

  const best = scored[0];
  if (unresolvedType1Count > 0) {
    return {
      stop: false,
      reason: "unresolved_type1",
      maxUtility: best.utility,
      threshold,
      unresolvedType1Count,
      bestCandidateId: best.node.id,
    };
  }

  if (best.utility < threshold) {
    return {
      stop: true,
      reason: "evoi_below_threshold",
      maxUtility: best.utility,
      threshold,
      unresolvedType1Count: 0,
      bestCandidateId: best.node.id,
    };
  }

  return {
    stop: false,
    reason: "continue",
    maxUtility: best.utility,
    threshold,
    unresolvedType1Count: 0,
    bestCandidateId: best.node.id,
  };
}

/**
 * Retrieves the next unanswered question node, or null if all are answered.
 * Prioritizes active Type-1 irreversible nodes, descending EVOI probeUtility,
 * lower levels (1..4), then insertion index.
 */
export function getNextPendingQuestion(session: InterviewSession): DesignTreeNode | null {
  refreshPrunedNodes(session);
  const candidates = session.nodes
    .map((node, index) => ({ node, index }))
    .filter(({ node }) => isAskablePendingNode(session, node))
    .map((entry) => ({
      ...entry,
      typeRank: inferDecisionType(entry.node) === "type1" ? 0 : 1,
      utility: probeUtility(entry.node, session).utility,
    }));
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (a.typeRank !== b.typeRank) return a.typeRank - b.typeRank;
    if (a.utility !== b.utility) return b.utility - a.utility;
    if (a.node.level !== b.node.level) return a.node.level - b.node.level;
    return a.index - b.index;
  });

  return candidates[0].node;
}

/**
 * Generates default structured questions for a given topic across all 4 levels.
 */
export function generateDefaultInterviewTree(topic: string): Omit<DesignTreeNode, "id">[] {
  return [
    {
      level: 1,
      category: "Architecture & Boundaries",
      question: `What is the architectural boundary and responsibility scope for "${topic}"?`,
      background: `Clarifies module segregation, data flow, and whether this belongs to core, extension, or dedicated service.`,
      options: [
        {
          label: "In-process Native Extension",
          description: "Implement directly within the host runtime process for maximum performance and zero IPC overhead.",
          recommended: true,
          rationale: "Aligns with Ponytail stdlib-first and platform-native principles; minimizes operational complexity.",
        },
        {
          label: "Decoupled Daemon / External Service",
          description: "Run as an independent background daemon communicating via Unix socket or HTTP.",
          recommended: false,
          rationale: "Provides process isolation but introduces IPC serialization latency and lifecycle management overhead.",
        },
        {
          label: "Dynamic Plugin Hook",
          description: "Expose runtime hook points allowing custom third-party scripts to be loaded dynamically.",
          recommended: false,
          rationale: "High flexibility but potential security and stability hazards; violates YAGNI if only 1 consumer exists.",
        },
      ],
      recommendedIndex: 0,
    },
    {
      level: 2,
      category: "Behavior & Edge Cases",
      question: `How should edge cases, failures, and non-interactive environments be handled?`,
      background: `Ensures robust error propagation, timeout recovery, and headless automation safety.`,
      options: [
        {
          label: "Deterministic Fallback with Structured Error Details",
          description: "Never crash or hang indefinitely; return explicit typed fallback defaults and structured error details.",
          recommended: true,
          rationale: "Fulfills Vald Law 5 (never discard errors) and guarantees CI/headless safety without interactive prompts.",
        },
        {
          label: "Fail-fast Panic / Throw",
          description: "Immediately throw an unrecoverable exception or exit on any unexpected condition.",
          recommended: false,
          rationale: "Strict, but disrupts batch workflows and multi-agent coordination without offering self-healing.",
        },
        {
          label: "Silent Best-effort Recovery",
          description: "Catch and swallow errors, returning partial or empty results.",
          recommended: false,
          rationale: "Strictly prohibited by Vald Law 5 and Ponytail safety invariants.",
        },
      ],
      recommendedIndex: 0,
    },
    {
      level: 3,
      category: "Consistency & Compatibility",
      question: `What consistency invariants, naming conventions, and compatibility guarantees apply?`,
      background: `Guarantees backward compatibility with existing configs, single source of truth, and idiomatic naming.`,
      options: [
        {
          label: "Strict SSoT Alignment & Kebab-case Conventions",
          description: "Enforce single source of truth (agent/ hierarchy) and standard naming conventions with zero intermediate symlinks.",
          recommended: true,
          rationale: "Complies with dotfiles SSoT rules and multi-harness consistency verified by sync-verify.sh.",
        },
        {
          label: "Permissive Legacy Shim Support",
          description: "Maintain multiple legacy alias mappings and backward-compatible bridge shims indefinitely.",
          recommended: false,
          rationale: "Adds cognitive load and technical debt; violates Ponytail minimal code principle.",
        },
      ],
      recommendedIndex: 0,
    },
    {
      level: 4,
      category: "Implementation & Tests",
      question: `What is the verification strategy and test coverage requirement?`,
      background: `Defines automated test execution, deterministic assertions, and CI gating commands.`,
      options: [
        {
          label: "Standalone Bun Unit Tests + Multi-harness Suite",
          description: "Author deterministic standalone unit tests (100% pass) and verify with validate-harness.sh.",
          recommended: true,
          rationale: "Fast, isolated, reproducible execution with zero external server dependencies.",
        },
        {
          label: "End-to-end Integration Only",
          description: "Rely solely on manual interactive testing and full system E2E runs.",
          recommended: false,
          rationale: "Slow, non-deterministic, and prone to silent regressions.",
        },
      ],
      recommendedIndex: 0,
    },
  ];
}

const Q_PREFIX_RE = /^q/;
const BULLET_ANSI_RE = /(?:\x1b\]|\u009d)[^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)?|(?:\x1b[PX^_]|[\u0090\u0098\u009e\u009f])[^\x07\x1b\u009c]*(?:\x1b\\|\u009c|\x07)?|(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/gu;
const BULLET_INVISIBLE_RE = /[\u0080-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;
const BULLET_UNSAFE_RE = /[\r\n\t\u0000-\u001f\u007f\u2028\u2029]/g;
const CRLF_RE = /\r\n/g;

/**
 * Formats a question node as a markdown prompt with recommended badges.
 */
export function formatQuestionPrompt(node: DesignTreeNode, index?: number): string {
  const qNum = index !== undefined ? index + 1 : node.id.replace(Q_PREFIX_RE, "");
  const lines: string[] = [];
  const dType = inferDecisionType(node);
  const typeTag = dType === "type1" ? "[Type-1 Irreversible]" : "[Type-2 Reversible]";

  lines.push(`### [Grill Q${qNum}] ${node.question}`);
  lines.push("");
  lines.push(`- **Decision Scope**: ${typeTag} | **Level ${node.level}** (${node.category})`);
  if (node.evidenceRefs && node.evidenceRefs.length > 0) {
    lines.push(`- **Grounded Evidence**: ${node.evidenceRefs.map(sanitizeBulletText).join(", ")}`);
  }
  lines.push("");
  if (node.background) {
    lines.push(node.background);
    lines.push("");
  }

  node.options.forEach((opt, idx) => {
    const isRec = idx === node.recommendedIndex || opt.recommended;
    const badge = isRec ? " [Recommended]" : "";
    const box = isRec ? "[x]" : "[ ]";
    lines.push(`- ${box} **Option ${String.fromCharCode(65 + idx)}${badge}** ${opt.label}: ${opt.description}`);
  });

  lines.push("");
  const recOpt = node.options[node.recommendedIndex] || node.options[0];
  if (recOpt) {
    lines.push(`**推奨理由**: ${recOpt.rationale || "Adheres to simplicity, performance, and robustness."}`);
  }

  return lines.join("\n");
}

/**
 * Synthesizes domain glossary and system invariants into CONTEXT.md format.
 */
export function sanitizeBulletText(s: string): string {
  return String(s ?? "").replace(BULLET_ANSI_RE, "").replace(BULLET_INVISIBLE_RE, "").replace(BULLET_UNSAFE_RE, " ");
}

export interface SynthesizeContextOptions { mergeMode?: "prepend" | "append"; canonicalPrefix?: boolean; }

export function synthesizeContext(
  rawSession: InterviewSession,
  existingContext?: string,
  opts?: SynthesizeContextOptions
): string {
  const mergeMode = opts?.mergeMode ?? "prepend", canon = opts?.canonicalPrefix === true;
  const sessionId = sanitizeBulletText(rawSession.id), sessionTopic = sanitizeBulletText(rawSession.topic);
  const glossary = new Set<string>(), invariants = new Set<string>(), boundaries = new Set<string>(), constraints = new Set<string>(), preMortem = new Set<string>();
  const sb = sanitizeBulletText;

  glossary.add(`- **${sessionTopic}**: Domain component scoped during Grilling elicitation${canon ? "." : ` session ${sessionId}.`}`);
  for (const fact of rawSession.preResolvedFacts ?? []) {
    glossary.add(`- **Repo Fact (${sb(fact.slot)})**: ${sb(fact.value)} [src: ${sb(fact.source)}]`);
  }

  let decisionIdx = 0;
  for (const rawNode of activeNodesOf(rawSession)) {
    decisionIdx++;
    const category = sb(rawNode.category), question = sb(rawNode.question);
    const rationale = rawNode.rationale === undefined ? undefined : sb(rawNode.rationale);
    const chosen = sb(rawNode.selectedOption || (rawNode.options[rawNode.recommendedIndex]?.label ?? "Standard"));
    const dTag = rawNode.decisionType || rawNode.evidenceRefs?.length || rawSession.goal || rawSession.nonGoals?.length ? ` [D${decisionIdx}:${inferDecisionType(rawNode)}]` : "";
    glossary.add(`- **${category} Design Choice**${dTag}: ${chosen} — selected for ${question}`);
    if (rawNode.level === 1) boundaries.add(`- Allowed dependency direction: ${sessionTopic} operates within ${chosen} without circular dependencies.`);
    else if (rawNode.level === 2) invariants.add(`- Invariant-1 (Behavior & Error Handling): ${chosen} — ${rationale || "Deterministic error propagation."}`);
    else if (rawNode.level === 3) invariants.add(`- Invariant-2 (Consistency): ${chosen} — adheres to SSoT naming and configuration contracts.`);
    else if (rawNode.level === 4) { invariants.add(`- Invariant-3 (Verification): Tests must pass with 100% success rate.`); constraints.add(`- Test constraint: ${chosen}`); }
  }

  for (const ng of rawSession.nonGoals ?? []) { const c = sb(ng).trim(); if (c) constraints.add(`- Non-Goal (Out of Scope): ${c}`); }
  for (const a of rawSession.assumptions ?? []) constraints.add(`- Assumption [${sb(a.id)}/${a.decisionType}/${a.epistemicStatus ?? (a.verified ? "verified" : "unverified")}]: ${sb(a.statement)} (src: ${a.source})`);
  for (const r of rawSession.preMortemRisks ?? []) preMortem.add(`- **Pre-Mortem (${r.likelihood}/${r.impact})**: ${sb(r.failureMode)} -> Mitigation: ${sb(r.mitigation)}`);
  for (const ac of rawSession.acceptanceCriteria ?? []) preMortem.add(`- **GWT**: Given ${sb(ac.given)}, When ${sb(ac.when)}, Then ${sb(ac.then)}`);

  if (!boundaries.size) {
    boundaries.add(`- Allowed dependency direction: Caller -> ${sessionTopic} (Strict unidirectional dependency).`);
    boundaries.add(`- Error handling protocol: Structured error returns without silent swallowing.`);
  }
  if (!invariants.size) {
    invariants.add(`- Invariant-1 (Precondition): Valid configuration and parameters must be supplied.`);
    invariants.add(`- Invariant-2 (State Transition): Session status moves monotonically from in_progress to completed.`);
    invariants.add(`- Invariant-3 (Postcondition): Output artifacts adhere strictly to standardized schemas.`);
  }
  if (!constraints.size) {
    constraints.add(`- Constraints: Zero external runtime overhead; POSIX and Bun compatible.`);
    constraints.add(`- Non-Goals: Out-of-scope speculative generality or unnecessary third-party dependencies.`);
  }

  const ord = (s: Set<string>) => (canon ? [...s].sort(cmpUtf16) : [...s]);
  const secs: Array<{ header: string; items: string[] }> = [
    { header: "## 1. ドメイン用語集 (Domain Glossary)", items: ord(glossary) },
    { header: "## 2. システム不変条件 (System Invariants)", items: ord(invariants) },
    { header: "## 3. 責務境界と入出力規約 (Boundary & Contracts)", items: ord(boundaries) },
    { header: "## 4. 既知の制約と非目標 (Constraints & Non-Goals)", items: ord(constraints) },
  ];
  if (preMortem.size) secs.push({ header: "## 5. 事前検死と検証契約 (Pre-Mortem & Verification)", items: ord(preMortem) });
  if (canon) secs.push({ header: "## Session Provenance", items: [`- **Last Session**: \`${sessionId}\``] });

  if (existingContext && existingContext.trim().length > 0) {
    let norm = existingContext.includes("\r\n") ? existingContext.replace(CRLF_RE, "\n") : existingContext;
    if (canon) norm = canonicalizePromptText(norm);
    let updated = norm.trim();
    const seen = new Set(updated.split("\n"));
    for (const sec of secs) {
      const fresh: string[] = [];
      for (const raw of sec.items) {
        const item = canon ? raw.normalize("NFC") : raw;
        if (!seen.has(item)) { fresh.push(item); seen.add(item); }
      }
      if (!fresh.length) continue;
      const hIdx = updated.indexOf(sec.header);
      if (hIdx !== -1) {
        const after = hIdx + sec.header.length;
        let pos = after;
        if (mergeMode === "append") {
          const next = /\n## /.exec(updated.slice(after));
          pos = next ? after + next.index : updated.length;
          while (pos > after && updated.charCodeAt(pos - 1) === 10) pos--;
        }
        updated = updated.slice(0, pos) + "\n" + fresh.join("\n") + updated.slice(pos);
      } else updated += `\n\n${sec.header}\n${fresh.join("\n")}`;
    }
    return canon ? canonicalizePromptText(updated) : updated + "\n";
  }

  const lines: string[] = [`# CONTEXT — ${sessionTopic}`, ""];
  for (const sec of secs) lines.push(sec.header, ...sec.items, "");
  const rendered = lines.join("\n");
  return canon ? canonicalizePromptText(rendered) : rendered;
}

/**
 * Formats a status report for the interview session.
 */
export function formatStatusReport(session: InterviewSession): string {
  const clarity = computeClarityScore(session);
  const active = activeNodesOf(session);
  const total = active.length;
  const answered = active.filter((n) => Boolean(n.selectedOption)).length;
  const percent = total > 0 ? Math.round((answered / total) * 100) : 0;
  const filled = Math.round((clarity.score / 100) * 10);
  const meterBar = `[${"█".repeat(filled)}${"░".repeat(10 - filled)}]`;

  const lines: string[] = [
    `📊 **Grill Interview Status Report: ${session.topic}**`,
    `• Session ID: \`${session.id}\``,
    `• Status: **${session.status.toUpperCase()}** (${answered}/${total} answered, ${percent}%)`,
    `• Clarity Score: **${clarity.score}/100** ${meterBar} (Type-1 remaining: ${clarity.unresolvedType1Count}, Pruned: ${clarity.prunedCount})`,
    "",
  ];

  if (session.nodes.length > 0) {
    lines.push("### Design Tree Decisions:");
    session.nodes.forEach((node, idx) => {
      if (node.pruned) {
        lines.push(`🚫 **Q${idx + 1} (${node.category})**: ${node.question} *(Pruned: ${node.prunedReason || "branch skipped"})*`);
        return;
      }
      const isAnswered = Boolean(node.selectedOption);
      const icon = isAnswered ? "✅" : "⏳";
      const dTag = inferDecisionType(node) === "type1" ? "[T1]" : "[T2]";
      lines.push(`${icon} **Q${idx + 1} ${dTag} (${node.category})**: ${node.question}`);
      if (isAnswered) {
        lines.push(`   └ Selected: **${node.selectedOption}**`);
        if (node.rationale) {
          lines.push(`     Rationale: ${node.rationale}`);
        }
      } else {
        const rec = node.options[node.recommendedIndex]?.label || "Option A";
        lines.push(`   └ [Pending] Recommended: **${rec}**`);
      }
    });
  } else {
    lines.push("No questions registered yet. Use \`addQuestionNode\` or start with default tree.");
  }

  const conflicts = detectDecisionConflicts(session);
  if (conflicts.length > 0) {
    lines.push("", "### ⚠️ Detected Conflicts:");
    for (const c of conflicts) {
      lines.push(`- ${c.nodeA} vs ${c.nodeB}: ${c.description}`);
    }
  }

  const nextQ = getNextPendingQuestion(session);
  if (nextQ) {
    lines.push("");
    lines.push("---");
    lines.push("**Next Question To Answer:**");
    lines.push(formatQuestionPrompt(nextQ));
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 2026-12 SOTA Grounded Elicitation, Clarity Scoring & Prompt Expansion
// ---------------------------------------------------------------------------

const VAGUE_TERMS_RE =
  /(?:よしなに|適切に|いい感じ|うまく|なるべく|高速に?|柔軟に?|など|適宜|必要に応じて|fast|quick|clean|robust|scalable|improve|better|flexible|appropriately|somehow|maybe|etc\.?)/gi;
const TYPE1_GOAL_RE =
  /(?:auth|security|secret|credential|schema|migrat|protocol|public\s+api|breaking|architecture|refactor\s+core|database|concurrent|flock|symlink|permission|sandbox|hook|認証|セキュリティ|権限|スキーマ|移行|互換性|アーキテクチャ|並列|排他|設計変更)/gi;
const VERIFY_HINT_RE =
  /(?:test|verify|assert|pytest|bun\s+test|shellcheck|validate|benchmark|pass|失敗ゼロ|テスト|検証|確認)/i;
const SCOPE_HINT_RE =
  /(?:\.[a-z]{1,4}\b|\/|agent\/|src\/|cmd\/|pkg\/|module|function|hook|skill|extension)/i;
const NON_GOAL_HINT_RE = /(?:don't|do not|never|exclude|out of scope|without|しない|除く|変更しない|禁止)/i;

/**
 * Computes the 5-axis 0-100 Clarity Score for an interview session.
 */
export function computeClarityScore(session: InterviewSession): ClarityBreakdown {
  const active = activeNodesOf(session);
  const prunedCount = session.nodes.length - active.length;
  const answered = active.filter((n) => Boolean(n.selectedOption));
  const unresolvedType1 = active.filter((n) => !n.selectedOption && inferDecisionType(n) === "type1");
  const unresolvedType2 = active.filter((n) => !n.selectedOption && inferDecisionType(n) === "type2");

  const factsCount = session.preResolvedFacts?.length ?? 0;
  const hasGoal = Boolean((session.goal || session.topic || "").trim());
  const goalAxis = Math.min(20, (hasGoal ? 12 : 0) + Math.min(8, factsCount * 4));

  const lvl1 = active.filter((n) => n.level === 1);
  const lvl1Ans = lvl1.filter((n) => Boolean(n.selectedOption)).length;
  const boundariesAxis =
    lvl1.length > 0
      ? Math.round((lvl1Ans / lvl1.length) * 16) + Math.min(4, factsCount * 2)
      : hasGoal
        ? Math.min(20, 12 + Math.min(8, factsCount * 4))
        : 0;

  const lvl23 = active.filter((n) => n.level === 2 || n.level === 3);
  const lvl23Ans = lvl23.filter((n) => Boolean(n.selectedOption)).length;
  const edgeCasesAxis =
    lvl23.length > 0 ? Math.round((lvl23Ans / lvl23.length) * 20) : active.length === 0 && hasGoal ? 12 : 0;

  const hasNonGoals = (session.nonGoals?.length ?? 0) > 0;
  const hasPreMortem = (session.preMortemRisks?.length ?? 0) > 0;
  const nonGoalsAxis = hasNonGoals && hasPreMortem ? 20 : hasNonGoals || hasPreMortem ? 16 : session.status === "completed" ? 14 : 6;

  const lvl4 = active.filter((n) => n.level === 4);
  const lvl4Ans = lvl4.filter((n) => Boolean(n.selectedOption)).length;
  const hasAc = (session.acceptanceCriteria?.length ?? 0) > 0;
  const verificationAxis =
    lvl4.length > 0
      ? Math.round((lvl4Ans / lvl4.length) * 16) + (hasAc ? 4 : session.status === "completed" ? 4 : 0)
      : hasAc
        ? 20
        : session.status === "completed"
          ? 16
          : 6;

  const axes: ClarityAxes = {
    goal: Math.min(20, goalAxis),
    boundaries: Math.min(20, boundariesAxis),
    edgeCases: Math.min(20, edgeCasesAxis),
    nonGoals: Math.min(20, nonGoalsAxis),
    verification: Math.min(20, verificationAxis),
  };

  const score = Math.min(100, axes.goal + axes.boundaries + axes.edgeCases + axes.nonGoals + axes.verification);
  const remainingDimensions = (Object.entries(axes) as Array<[keyof ClarityAxes, number]>)
    .filter(([, v]) => v < 16)
    .map(([k]) => k);

  const readyForExecution =
    score >= (session.depth === "deep_adversarial" ? 95 : 85) &&
    unresolvedType1.length === 0 &&
    (active.length === 0 ? Boolean(session.goal && SCOPE_HINT_RE.test(session.goal)) : answered.length === active.length);

  return {
    score,
    readyForExecution,
    axes,
    unresolvedType1Count: unresolvedType1.length,
    unresolvedType2Count: unresolvedType2.length,
    totalActiveCount: active.length,
    answeredCount: answered.length,
    prunedCount,
    remainingDimensions,
  };
}

/**
 * Analyzes an initial prompt/goal + optional codebase-grounded facts to score
 * initial Clarity and select the minimum necessary interview depth.
 */
export function analyzePromptAmbiguity(
  goal: string,
  preResolvedFacts: PreResolvedFact[] = []
): AmbiguityReport {
  const cleanGoal = sanitizeBulletText(goal).trim();
  const gaps: AmbiguityReport["detectedGaps"] = [];

  const vagueMatches = [...new Set(cleanGoal.match(VAGUE_TERMS_RE) ?? [])];
  for (const term of vagueMatches.slice(0, 4)) {
    gaps.push({ category: "vagueness", signal: term, priority: "type2" });
  }

  const type1Matches = [...new Set(cleanGoal.match(TYPE1_GOAL_RE) ?? [])];
  for (const sig of type1Matches.slice(0, 4)) {
    gaps.push({ category: "constraints", signal: `Type-1 sensitivity: ${sig}`, priority: "type1" });
  }

  const factSlots = new Set(preResolvedFacts.map((f) => f.slot.toLowerCase()));
  const hasScope = SCOPE_HINT_RE.test(cleanGoal) || factSlots.has("scope") || factSlots.has("files");
  if (!hasScope) {
    gaps.push({ category: "scope", signal: "target files/symbols unspecified", priority: "type1" });
  }
  const hasVerify = VERIFY_HINT_RE.test(cleanGoal) || factSlots.has("tests") || factSlots.has("verify");
  if (!hasVerify) {
    gaps.push({ category: "verification", signal: "verification contract unspecified", priority: "type2" });
  }
  const hasNonGoal = NON_GOAL_HINT_RE.test(cleanGoal) || factSlots.has("non_goals");
  if (!hasNonGoal && cleanGoal.length < 120) {
    gaps.push({ category: "semantic", signal: "explicit non-goals/exclusions missing", priority: "type2" });
  }

  const tempSession: InterviewSession = {
    id: "analyze-preview",
    topic: cleanGoal || "Untitled Goal",
    goal: cleanGoal,
    createdAt: "",
    updatedAt: "",
    nodes: [],
    status: "in_progress",
    currentQuestionIndex: 0,
    preResolvedFacts,
    nonGoals: hasNonGoal ? ["Explicit in prompt"] : undefined,
    acceptanceCriteria: hasVerify ? [{ given: "Existing repo", when: "Change applied", then: "Checks pass" }] : undefined,
  };
  const initialClarity = computeClarityScore(tempSession);
  const vaguePenalty = Math.min(24, vagueMatches.length * 8);
  const type1Penalty = Math.min(24, type1Matches.length * 8);
  const adjustedScore = Math.max(10, Math.min(100, initialClarity.score - vaguePenalty - type1Penalty + (hasScope ? 10 : -10)));
  const finalClarity: ClarityBreakdown = {
    ...initialClarity,
    score: adjustedScore,
    readyForExecution: adjustedScore >= 85 && gaps.every((g) => g.priority !== "type1"),
  };

  const type1GapCount = gaps.filter((g) => g.priority === "type1").length;
  const recommendedDepth: GrillDepth =
    gaps.length === 0 && adjustedScore >= 90
      ? "skip"
      : type1GapCount === 0 && gaps.length <= 2 && adjustedScore >= 65
        ? "fast_confirm"
        : type1GapCount >= 2 || adjustedScore < 45
          ? "deep_adversarial"
          : "standard_tree";

  const fastConfirmEligible = recommendedDepth === "fast_confirm" || recommendedDepth === "skip";
  const xyProbeRecommended = vagueMatches.length > 0 && !hasScope;

  return {
    goal: cleanGoal,
    initialClarity: finalClarity,
    detectedGaps: gaps,
    preResolvedCount: preResolvedFacts.length,
    recommendedDepth,
    fastConfirmEligible,
    xyProbeRecommended,
  };
}

/**
 * Deterministic pre-ask question linter: enforces 2-4 options, concrete rationale,
 * no open-ended "どうしますか?", no duplicates, and no redundant pre-resolved facts.
 */
export function lintQuestionNode(
  node: Omit<DesignTreeNode, "id">,
  session?: InterviewSession
): QuestionLintIssue[] {
  const issues: QuestionLintIssue[] = [];
  const opts = node.options ?? [];

  if (opts.length < 2 || opts.length > 4) {
    issues.push({
      code: "OPTION_COUNT",
      severity: "error",
      message: `Expected 2-4 MECE options, got ${opts.length}.`,
    });
  }
  if (/どうしますか|freeform|anything else\?/i.test(node.question) && opts.length < 2) {
    issues.push({
      code: "OPEN_ENDED_PROHIBITED",
      severity: "error",
      message: "Open-ended questions without 2-4 concrete options are prohibited.",
    });
  }
  for (const opt of opts) {
    if (!opt.description || opt.description.trim().length < 4) {
      issues.push({
        code: "MISSING_TRADEOFF",
        severity: "warn",
        message: `Option "${opt.label}" lacks a concrete trade-off description.`,
      });
    }
  }
  const rec = opts[node.recommendedIndex];
  if (opts.length > 0 && (!rec || !rec.rationale || rec.rationale.trim().length < 4)) {
    issues.push({
      code: "MISSING_RATIONALE",
      severity: "warn",
      message: "Recommended option should include an explicit rationale.",
    });
  }
  if (session) {
    const qNorm = node.question.trim().toLowerCase();
    if (session.nodes.some((n) => n.question.trim().toLowerCase() === qNorm)) {
      issues.push({
        code: "DUPLICATE_QUESTION",
        severity: "error",
        message: `Duplicate question text already registered in session: "${node.question}".`,
      });
    }
    for (const fact of session.preResolvedFacts ?? []) {
      const slot = fact.slot.trim().toLowerCase();
      if (slot.length >= 3 && qNorm.includes(slot)) {
        issues.push({
          code: "ALREADY_GROUNDED",
          severity: "warn",
          message: `Slot "${fact.slot}" is already pre-resolved (${fact.source}: ${fact.value}).`,
        });
      }
    }
  }
  return issues;
}

/**
 * Revises an earlier answer and transitively resets dependent child nodes so the
 * decision tree stays consistent after backtracking.
 */
export function reviseAnswer(
  session: InterviewSession,
  nodeId: string,
  newOption: string,
  rationale?: string
): { updated: boolean; resetNodeIds: string[] } {
  const target = session.nodes.find((n) => n.id === nodeId);
  if (!target || !newOption.trim()) {
    return { updated: false, resetNodeIds: [] };
  }

  const queue: string[] = [nodeId];
  const resetNodeIds: string[] = [];
  const seen = new Set<string>([nodeId]);

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const child of session.nodes) {
      if (child.parentId === cur && !seen.has(child.id)) {
        seen.add(child.id);
        queue.push(child.id);
        child.selectedOption = undefined;
        child.rationale = undefined;
        child.answeredAt = undefined;
        child.pruned = false;
        child.prunedReason = undefined;
        resetNodeIds.push(child.id);
      }
    }
  }

  const previousOption = target.selectedOption?.trim();
  const nextTrimmed = newOption.trim();
  if (previousOption && previousOption !== nextTrimmed) {
    if (!Array.isArray(session.supersededAnswers)) {
      session.supersededAnswers = [];
    }
    session.supersededAnswers.push({
      nodeId: target.id,
      previousOption,
      revisedAt: new Date().toISOString(),
    });
  }

  session.status = "in_progress";
  const ok = recordAnswer(session, nodeId, newOption, rationale);
  return { updated: ok, resetNodeIds };
}

/**
 * Fast-path escape hatch: accepts [Recommended] defaults for all remaining active
 * Type-2 (reversible) nodes while refusing to auto-accept irreversible Type-1 doors.
 */
export function acceptRemainingType2Defaults(session: InterviewSession): {
  acceptedIds: string[];
  remainingType1Ids: string[];
} {
  const acceptedIds: string[] = [];
  let progressed = true;

  while (progressed) {
    progressed = false;
    refreshPrunedNodes(session);
    const askableType2 = session.nodes.filter(
      (n) => isAskablePendingNode(session, n) && inferDecisionType(n) === "type2"
    );
    for (const node of askableType2) {
      const rec = node.options[node.recommendedIndex] ?? node.options[0];
      if (!rec) continue;
      if (recordAnswer(session, node.id, rec.label, rec.rationale)) {
        acceptedIds.push(node.id);
        progressed = true;
      }
    }
  }

  refreshPrunedNodes(session);
  const remainingType1Ids = session.nodes
    .filter((n) => !n.pruned && !n.selectedOption && inferDecisionType(n) === "type1")
    .map((n) => n.id);

  return { acceptedIds, remainingType1Ids };
}

const CONFLICT_PAIRS: ReadonlyArray<[RegExp, RegExp, string]> = [
  [/\bfail[- ]?fast\b|\bthrow\b/i, /\bsilent\b|\bswallow\b|\bnever crash\b/i, "Fail-fast panic conflicts with silent/never-crash fallback."],
  [/\bzero dependencies\b|\bstdlib[- ]?only\b/i, /\bexternal daemon\b|\bthird[- ]?party\b/i, "Zero-dependency constraint conflicts with external daemon/third-party dependency."],
  [/\bread[- ]?only\b/i, /\bauto[- ]?mutate\b|\bdirect write\b/i, "Read-only invariant conflicts with direct mutating writes."],
  [/\bstrict\s+ssot\b|\bsingle\s+source\s+of\s+truth\b/i, /\blegacy\s+shim\b|\bmanual\s+symlink\b/i, "Strict SSoT invariant conflicts with legacy shims or manual symlinks."],
  [/\bstateless\b|\bin[- ]?memory\s+ephemeral\b/i, /\bsqlite\b|\bpostgres\b|\bwal\b|\blocal\s+db\b|\bpersistent\s+db\b/i, "Stateless/ephemeral invariant conflicts with persistent local database storage."],
  [/\bsynchronous\b|\bblocking\s+sync\b|\bstrong\s+consistency\b/i, /\bfire[- ]?and[- ]?forget\b|\beventual\s+drop\b/i, "Synchronous/strong-consistency contract conflicts with fire-and-forget semantics."],
  [/\bstrict\s+(?:additive\s+)?backward[- ]?compat\b|\bno\s+breaking\b/i, /\bbreaking\s+cutover\b|\bbreaking\s+change\b/i, "Strict backward-compatibility contract conflicts with breaking cutover."],
  [/\bminimal[- ]?path\b|\bposix[- ]?only\b|\bportable\s+sh\b/i, /\bhost[- ]?only\b|\bsystemd[- ]?only\b|\bgnu[- ]?only\b/i, "Minimal-PATH/POSIX portability constraint conflicts with host/GNU-only tooling."],
];

/**
 * Detects cross-answer contradictions across answered decision-tree nodes.
 */
export function detectDecisionConflicts(session: InterviewSession): DecisionConflict[] {
  const conflicts: DecisionConflict[] = [];
  const answered = activeNodesOf(session).filter((n) => Boolean(n.selectedOption));
  for (let i = 0; i < answered.length; i++) {
    for (let j = i + 1; j < answered.length; j++) {
      const a = answered[i];
      const b = answered[j];
      const txtA = `${a.selectedOption || ""} ${a.rationale || ""}`;
      const txtB = `${b.selectedOption || ""} ${b.rationale || ""}`;
      for (const [re1, re2, desc] of CONFLICT_PAIRS) {
        if ((re1.test(txtA) && re2.test(txtB)) || (re2.test(txtA) && re1.test(txtB))) {
          conflicts.push({ nodeA: a.id, nodeB: b.id, description: desc });
        }
      }
    }
  }
  return conflicts;
}

// ---------------------------------------------------------------------------
// Adaptive Repo-Grounded Tree Generator (Pillar 1)
// ---------------------------------------------------------------------------

type DomainPackId =
  | "auth_security"
  | "data_storage"
  | "ipc_concurrency"
  | "api_contract"
  | "infra_harness"
  | "general_architecture";

interface AdaptiveNodeTemplate extends Omit<DesignTreeNode, "id" | "parentId"> {
  templateKey: string;
  parentKey?: string;
  slotKeywords: string[];
  decisionType: DecisionType;
}

const DOMAIN_PACK_TRIGGERS: ReadonlyArray<{ id: Exclude<DomainPackId, "general_architecture">; pattern: RegExp }> = [
  {
    id: "auth_security",
    pattern: /(?:auth|jwt|oauth|secret|token|credential|permission|sandbox|hook|rbac|acl|認証|権限|トークン|秘密|セキュリティ)/i,
  },
  {
    id: "data_storage",
    pattern: /(?:sqlite|postgres|mysql|redis|db|database|schema|migrat|storage|state|jsonl|persist|スキーマ|移行|データベース|永続)/i,
  },
  {
    id: "ipc_concurrency",
    pattern: /(?:ipc|socket|daemon|flock|lock|concurrent|parallel|worktree|mutex|queue|並列|排他|ロック|ソケット|デーモン)/i,
  },
  {
    id: "api_contract",
    pattern: /(?:api|cli|flag|proto|protobuf|grpc|contract|breaking|compat|mcp|tool|sdk|互換性|契約|インターフェース)/i,
  },
  {
    id: "infra_harness",
    pattern: /(?:systemd|nix|flake|ci|github\s+action|skill|symlink|makefile|harness|dotfile|deploy|ユニット|シンボリックリンク)/i,
  },
];

function buildDomainPackTemplates(pack: DomainPackId, cleanGoal: string): AdaptiveNodeTemplate[] {
  switch (pack) {
    case "auth_security":
      return [
        {
          templateKey: "auth_root",
          level: 1,
          category: "Auth & Trust Boundary",
          decisionType: "type1",
          question: `What credential and trust-boundary model should govern "${cleanGoal}"?`,
          background: "Establishes the irreversible authentication boundary, credential lifetime, and privilege surface.",
          slotKeywords: ["auth", "credential", "trust", "token", "jwt", "mtls", "policy", "permission"],
          options: [
            {
              label: "Short-lived Token / JWT",
              description: "Verify signed short-lived tokens at the boundary with bounded replay windows.",
              recommended: true,
              rationale: "Stateless verification with explicit TTL bounds and straightforward rotation.",
              gains: "Low-latency stateless verification with bounded replay window",
              givesUp: "Requires clock-skew leeway and revocation cache management",
              reversibility: "type1",
            },
            {
              label: "mTLS / Signed Local Key",
              description: "Authenticate peers with mutual TLS or local asymmetric keys without bearer tokens.",
              recommended: false,
              rationale: "Eliminates bearer replay risk at the cost of key distribution and rotation lifecycle.",
              gains: "Cryptographic peer identity without bearer token replay",
              givesUp: "Certificate and key lifecycle rotation overhead",
              reversibility: "type1",
            },
            {
              label: "Read-Only Local Policy Gate",
              description: "Restrict operations to read-only local policy inspection without secret material.",
              recommended: false,
              rationale: "Minimizes attack surface when mutating credentials are unnecessary.",
              gains: "Zero secret material held or transmitted in process",
              givesUp: "Cannot authorize mutating or remote privileged operations",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "auth_jwt_ttl",
          parentKey: "auth_root",
          triggerOption: "JWT",
          level: 2,
          category: "Token Lifecycle",
          decisionType: "type2",
          question: "How should token expiration, clock skew, and revocation be enforced?",
          background: "Controls replay exposure and zero-downtime signing key rotation.",
          slotKeywords: ["ttl", "expiry", "revocation", "refresh", "leeway", "jwks"],
          options: [
            {
              label: "15m Access TTL + JTI Revocation Cache",
              description: "Expire access tokens after 15 minutes with 30s leeway and a bounded JTI deny list.",
              recommended: true,
              rationale: "Balances replay containment with deterministic revocation lookup.",
              gains: "Immediate revocation with bounded memory footprint",
              givesUp: "Requires synchronized revocation cache across workers",
              reversibility: "type2",
            },
            {
              label: "Dual-Key JWKS Overlap Rotation",
              description: "Serve overlapping active/next signing keys during rotation windows.",
              recommended: false,
              rationale: "Prevents 401 spikes across key rollover events.",
              gains: "Zero-downtime signing key rotation",
              givesUp: "Adds dual-key verification state",
              reversibility: "type1",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "auth_egress_guard",
          parentKey: "auth_root",
          triggerOption: "!Read-Only",
          level: 2,
          category: "Egress & Secret Guard",
          decisionType: "type1",
          question: "How should credential-bearing execution paths block secret exfiltration?",
          background: "Mitigates lethal-trifecta exfiltration across untrusted inputs and network/tool egress.",
          slotKeywords: ["egress", "sandbox", "trifecta", "secret", "exfiltration", "redaction"],
          options: [
            {
              label: "Fail-Closed Allowlist + Secret Redaction",
              description: "Block unlisted destinations and scrub secret tokens before logging or tool output.",
              recommended: true,
              rationale: "Prevents accidental leakage in logs and unapproved outbound paths.",
              gains: "Deterministic fail-closed egress enforcement",
              givesUp: "Requires explicit allowlist maintenance for new endpoints",
              reversibility: "type1",
            },
            {
              label: "Isolated Subprocess Sandbox with Scrubbed Env",
              description: "Spawn untrusted work inside a restricted subprocess with minimal environment variables.",
              recommended: false,
              rationale: "Separates secret-bearing host state from untrusted execution.",
              gains: "OS-level process boundary isolation",
              givesUp: "Subprocess startup latency and IPC marshaling",
              reversibility: "type1",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "auth_verify",
          level: 4,
          category: "Security Verification",
          decisionType: "type2",
          question: `Which security verification gate must pass for "${cleanGoal}"?`,
          background: "Defines the deterministic test suite validating trust boundaries and denial paths.",
          slotKeywords: ["verify", "test", "audit", "security_test"],
          options: [
            {
              label: "Adversarial Boundary Unit Suite + Negative Auth Fixtures",
              description: "Verify valid tokens, expired/forged tokens, and fail-closed denials deterministically.",
              recommended: true,
              rationale: "Proves both positive contracts and fail-closed rejection invariants.",
              gains: "Reproducible offline security regression coverage",
              givesUp: "Requires maintaining negative fixture payloads",
              reversibility: "type2",
            },
            {
              label: "Static Policy Lint + Fixture Replay Suite",
              description: "Lint policy declarations and replay recorded decision fixtures.",
              recommended: false,
              rationale: "Low overhead when auth surface is purely declarative.",
              gains: "Sub-second execution in CI",
              givesUp: "Does not exercise runtime cryptographic edge cases",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
      ];

    case "data_storage":
      return [
        {
          templateKey: "storage_root",
          level: 1,
          category: "Persistence & Schema Contract",
          decisionType: "type1",
          question: `Which persistence model and schema boundary should back "${cleanGoal}"?`,
          background: "Determines durability semantics, concurrency primitives, and migration compatibility.",
          slotKeywords: ["storage", "database", "db", "persistence", "sqlite", "jsonl", "schema"],
          options: [
            {
              label: "SQLite Embedded Database",
              description: "Store structured state in a local SQLite database with ACID transactions.",
              recommended: true,
              rationale: "Provides atomic multi-row transactions and indexed queries without an external server.",
              gains: "ACID transactions and indexed relational queries",
              givesUp: "Requires schema migration discipline and busy-timeout handling",
              reversibility: "type1",
            },
            {
              label: "Atomic File / JSONL Append Log",
              description: "Persist records as line-delimited JSON files updated via atomic temp-file rename.",
              recommended: false,
              rationale: "Human-inspectable POSIX storage with zero database engine dependencies.",
              gains: "Zero DB engine dependency and inspectable plain-text records",
              givesUp: "No secondary indexes or multi-entity relational joins",
              reversibility: "type1",
            },
            {
              label: "In-Memory Ephemeral Cache",
              description: "Keep bounded state strictly in process memory with deterministic eviction.",
              recommended: false,
              rationale: "Zero disk overhead when durability across restarts is not required.",
              gains: "Zero disk I/O and bounded restart state",
              givesUp: "All state resets on process restart",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "storage_sqlite_wal",
          parentKey: "storage_root",
          triggerOption: "SQLite",
          level: 2,
          category: "SQLite Durability & Migration",
          decisionType: "type1",
          question: "How should SQLite journal mode and schema migration rollback be enforced?",
          background: "Prevents writer lock starvation and irreversible partial schema migrations.",
          slotKeywords: ["wal", "journal", "migration", "rollback", "busy_timeout"],
          options: [
            {
              label: "WAL Mode + Transactional Versioned Migrations",
              description: "Enable WAL with busy_timeout and apply schema upgrades inside versioned transactions.",
              recommended: true,
              rationale: "Allows concurrent readers while ensuring atomic schema upgrades.",
              gains: "High read concurrency with atomic schema transitions",
              givesUp: "Requires WAL/SHM sidecar files on local POSIX filesystem",
              reversibility: "type1",
            },
            {
              label: "DELETE Journal + Single-Writer Exclusive Lock",
              description: "Use classic rollback journal serialized under an explicit single-writer lock.",
              recommended: false,
              rationale: "Simpler single-file layout on network or constrained filesystems.",
              gains: "Single-file database footprint without WAL sidecars",
              givesUp: "Readers block while writers hold the exclusive lock",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "storage_jsonl_lock",
          parentKey: "storage_root",
          triggerOption: "JSONL",
          level: 2,
          category: "JSONL Atomicity & Locking",
          decisionType: "type1",
          question: "How should JSONL writes prevent torn lines and symlink overwrites?",
          background: "Protects append-only logs and snapshot files under concurrent writers.",
          slotKeywords: ["flock", "rename", "atomic", "rotation", "jsonl_lock"],
          options: [
            {
              label: "Atomic Temp-File Rename + Exclusive flock",
              description: "Acquire advisory flock, reject symlinks, write temp file 0600, and rename atomically.",
              recommended: true,
              rationale: "Eliminates partial writes and concurrent lost updates on POSIX filesystems.",
              gains: "Atomic reader visibility and symlink-safe updates",
              givesUp: "Full-file rewrite cost on large snapshots",
              reversibility: "type1",
            },
            {
              label: "Bounded O_APPEND Writes with Size Cap Rotation",
              description: "Append single lines under PIPE_BUF with fail-closed cap and opt-in .1 rotation.",
              recommended: false,
              rationale: "O(1) append throughput for structured trace logs.",
              gains: "Constant-time append with bounded disk usage",
              givesUp: "Requires explicit rotation policy at cap",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "storage_verify",
          level: 4,
          category: "Persistence Verification",
          decisionType: "type2",
          question: `Which persistence verification suite must validate "${cleanGoal}"?`,
          background: "Confirms durability, crash/symlink safety, and schema round-trip fidelity.",
          slotKeywords: ["verify", "test", "integrity"],
          options: [
            {
              label: "Crash-Recovery + Symlink & Contention Unit Suite",
              description: "Test atomic writes, symlink refusal, and concurrent writer invariants offline.",
              recommended: true,
              rationale: "Catches data-loss and race regressions before deployment.",
              gains: "High-confidence durability coverage without external services",
              givesUp: "Requires temp-dir fixture scaffolding",
              reversibility: "type2",
            },
            {
              label: "Schema Round-Trip Fixture Tests",
              description: "Validate serialization and migration fixtures across version boundaries.",
              recommended: false,
              rationale: "Covers schema parity with minimal runtime.",
              gains: "Minimal test runtime",
              givesUp: "Does not exercise filesystem lock contention",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
      ];

    case "ipc_concurrency":
      return [
        {
          templateKey: "ipc_root",
          level: 1,
          category: "Concurrency & Transport Boundary",
          decisionType: "type1",
          question: `Which transport and concurrency boundary should coordinate "${cleanGoal}"?`,
          background: "Sets cross-process communication, lock ownership, and failure isolation.",
          slotKeywords: ["ipc", "concurrency", "transport", "socket", "flock", "lock", "daemon", "queue"],
          options: [
            {
              label: "Unix Domain Socket Daemon",
              description: "Coordinate requests through a local Unix domain socket with explicit framing.",
              recommended: true,
              rationale: "Sub-millisecond local RPC with strict filesystem permission boundaries.",
              gains: "Low-latency structured IPC with peer isolation",
              givesUp: "Socket lifecycle, stale-path cleanup, and permission hardening",
              reversibility: "type1",
            },
            {
              label: "File-Lock Worktree Isolation",
              description: "Coordinate concurrent workers via advisory flock files and isolated worktrees.",
              recommended: false,
              rationale: "Eliminates resident daemon lifecycle management.",
              gains: "Zero resident daemon; POSIX advisory lock coordination",
              givesUp: "Coarser lock granularity under burst contention",
              reversibility: "type1",
            },
            {
              label: "In-Process Bounded Queue",
              description: "Serialize work inside a single process using a bounded FIFO queue.",
              recommended: false,
              rationale: "Simplest model when cross-process sharing is not required.",
              gains: "Zero IPC serialization overhead",
              givesUp: "Single-process scope only; no cross-process coordination",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "ipc_socket_sec",
          parentKey: "ipc_root",
          triggerOption: "Unix Domain Socket",
          level: 2,
          category: "Socket Hardening",
          decisionType: "type1",
          question: "How should Unix domain sockets guard against stale paths and symlink hijacking?",
          background: "Prevents local privilege escalation and restart deadlocks on unclean shutdown.",
          slotKeywords: ["stale", "nofollow", "0600", "chmod", "socket_sec"],
          options: [
            {
              label: "0700 Dir + 0600 Socket + O_NOFOLLOW Stale Unlink",
              description: "Place socket in a 0700 directory, bind 0600, and unlink only verified non-symlink sockets.",
              recommended: true,
              rationale: "Standard POSIX defense against symlink races and stale socket stalls.",
              gains: "Portable POSIX socket hygiene and safe restarts",
              givesUp: "Requires careful lstat/connect verification before unlink",
              reversibility: "type1",
            },
            {
              label: "Peer-UID Verified Ephemeral Runtime Dir Socket",
              description: "Bind inside XDG_RUNTIME_DIR and verify SO_PEERCRED UID on each connection.",
              recommended: false,
              rationale: "Kernel-enforced peer identity check on Linux.",
              gains: "Kernel-authenticated peer UID per request",
              givesUp: "Linux-specific SO_PEERCRED portability constraint",
              reversibility: "type1",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "ipc_flock_timeout",
          parentKey: "ipc_root",
          triggerOption: "File-Lock",
          level: 2,
          category: "Lock Timeout & Recovery",
          decisionType: "type2",
          question: "How should file-lock contention and potential deadlocks be bounded?",
          background: "Ensures non-blocking failure reporting instead of infinite CI hangs.",
          slotKeywords: ["timeout", "deadlock", "retry", "backoff"],
          options: [
            {
              label: "Bounded Lock Timeout with Fail-Closed Error",
              description: "Wait up to a strict timeout ceiling and return a typed contention error on expiry.",
              recommended: true,
              rationale: "Prevents unbounded hangs while preserving lock exclusivity.",
              gains: "Deterministic upper bound on wait latency",
              givesUp: "Callers must handle contention retry explicitly",
              reversibility: "type2",
            },
            {
              label: "Exponential Backoff Retry up to Cap then Fail-Closed",
              description: "Retry non-blocking lock acquisition with bounded jitterless backoff before failing.",
              recommended: false,
              rationale: "Smooths short burst contention without blocking indefinitely.",
              gains: "Higher completion rate under brief lock bursts",
              givesUp: "Adds retry state and slightly longer tail latency",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "ipc_verify",
          level: 4,
          category: "Concurrency Verification",
          decisionType: "type2",
          question: `Which concurrency verification check must gate "${cleanGoal}"?`,
          background: "Proves deterministic mutual exclusion and clean resource teardown.",
          slotKeywords: ["verify", "test", "race"],
          options: [
            {
              label: "Parallel Contention + Stale-Resource Fault-Injection Tests",
              description: "Exercise concurrent workers, stale locks/sockets, and zero leaked FD/timer checks.",
              recommended: true,
              rationale: "Directly verifies race-resistance and teardown invariants.",
              gains: "Deterministic coverage of lock contention and cleanup",
              givesUp: "Slightly longer test execution than pure unit checks",
              reversibility: "type2",
            },
            {
              label: "Single-Process State Machine Unit Tests",
              description: "Verify lock/queue transitions deterministically in-memory.",
              recommended: false,
              rationale: "Sub-second feedback loop for protocol state transitions.",
              gains: "Minimal test runtime",
              givesUp: "Does not exercise real OS kernel lock/socket calls",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
      ];

    case "api_contract":
      return [
        {
          templateKey: "api_root",
          level: 1,
          category: "Compatibility & Contract Boundary",
          decisionType: "type1",
          question: `What backward-compatibility contract applies to "${cleanGoal}"?`,
          background: "Protects existing callers, wire formats, and test suites from silent breakage.",
          slotKeywords: ["api", "contract", "compat", "breaking", "version", "cli", "proto", "mcp"],
          options: [
            {
              label: "Strict Additive Backward-Compatible Extension",
              description: "Add only optional fields/exports while preserving 100% of existing signatures and semantics.",
              recommended: true,
              rationale: "Eliminates coordinated rollout risk and preserves existing caller suites.",
              gains: "Zero breakage for existing callers and tests",
              givesUp: "Cannot remove or rename legacy fields immediately",
              reversibility: "type2",
            },
            {
              label: "Versioned Breaking Cutover",
              description: "Introduce a new contract version with explicit breaking changes and migration path.",
              recommended: false,
              rationale: "Produces a minimal schema when legacy semantics cannot be preserved safely.",
              gains: "Minimal target schema without legacy aliases",
              givesUp: "Requires coordinated caller migration and deprecation window",
              reversibility: "type1",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "api_breaking_window",
          parentKey: "api_root",
          triggerOption: "Breaking",
          level: 3,
          category: "Migration & Deprecation Contract",
          decisionType: "type1",
          question: "How will existing consumers transition across the breaking cutover?",
          background: "Prevents unannounced breakage for downstream tools and scripts.",
          slotKeywords: ["deprecation", "migration", "cutover", "rollback"],
          options: [
            {
              label: "Dual-Read Adapter for 1 Cycle + Explicit Deprecation Notice",
              description: "Accept both v1 and v2 inputs for one release cycle while logging deprecation diagnostics.",
              recommended: true,
              rationale: "Gives consumers deterministic migration visibility without sudden outages.",
              gains: "Safe staged rollout with zero sudden caller failures",
              givesUp: "Temporary dual-parser maintenance during transition cycle",
              reversibility: "type1",
            },
            {
              label: "Flag-Gated Atomic Cutover with Instant Rollback",
              description: "Switch all callers behind an explicit version flag with verified rollback toggle.",
              recommended: false,
              rationale: "Keeps code paths separated without long-lived compatibility adapters.",
              gains: "Isolated v2 code path with rapid rollback",
              givesUp: "Requires synchronized caller flag flip",
              reversibility: "type1",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "api_additive_defaults",
          parentKey: "api_root",
          triggerOption: "Additive",
          level: 2,
          category: "Default & Unknown-Field Policy",
          decisionType: "type2",
          question: "How should omitted optional fields and unknown input keys be handled?",
          background: "Prevents typo-induced silent misconfiguration and unstable defaults.",
          slotKeywords: ["default", "unknown", "strict", "validation"],
          options: [
            {
              label: "Deterministic Defaults + Fail-Closed Unknown Key Rejection",
              description: "Apply explicit defaults for omitted optional fields and reject unrecognized keys.",
              recommended: true,
              rationale: "Catches schema typos early without breaking valid minimal callers.",
              gains: "Strict typo detection with ergonomic optional fields",
              givesUp: "Callers passing extra experimental fields are rejected",
              reversibility: "type2",
            },
            {
              label: "Deterministic Defaults + Ignore Unknown Keys",
              description: "Apply explicit defaults and ignore unrecognized keys for forward tolerance.",
              recommended: false,
              rationale: "Supports rolling upgrades where newer clients talk to older servers.",
              gains: "Forward-tolerant deserialization",
              givesUp: "Misspelled optional fields are silently ignored",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "api_verify",
          level: 4,
          category: "Contract Verification",
          decisionType: "type2",
          question: `Which contract test suite must verify "${cleanGoal}"?`,
          background: "Enforces wire/API compatibility and schema invariants in CI.",
          slotKeywords: ["verify", "test", "contract_test"],
          options: [
            {
              label: "Backward-Compat Golden Matrix + Schema Validation Tests",
              description: "Assert existing fixtures pass verbatim alongside new negative schema tests.",
              recommended: true,
              rationale: "Proves both zero regression and strict validation of new fields.",
              gains: "Comprehensive compatibility and boundary coverage",
              givesUp: "Requires maintaining golden fixtures",
              reversibility: "type2",
            },
            {
              label: "Export Signature & Type-Check Snapshot Tests",
              description: "Verify exported TypeScript/CLI signatures and help output snapshots.",
              recommended: false,
              rationale: "Minimal check for surface-level API stability.",
              gains: "Minimal test maintenance",
              givesUp: "Does not verify deep behavioral edge cases",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
      ];

    case "infra_harness":
      return [
        {
          templateKey: "infra_root",
          level: 1,
          category: "SSoT & Deployment Boundary",
          decisionType: "type1",
          question: `Which SSoT and deployment mechanism should own "${cleanGoal}"?`,
          background: "Enforces single source of truth across multi-harness configs and host services.",
          slotKeywords: ["ssot", "symlink", "harness", "systemd", "makefile", "generator", "deploy", "nix"],
          options: [
            {
              label: "Repo SSoT + Generator / Make Target",
              description: "Edit canonical source files under agent/ and deploy exclusively via Makefile targets.",
              recommended: true,
              rationale: "Guarantees multi-harness parity and zero stray manual symlinks.",
              gains: "Reproducible multi-harness parity verified in CI",
              givesUp: "Requires updating generator or make targets instead of ad-hoc edits",
              reversibility: "type1",
            },
            {
              label: "Host Systemd User Unit",
              description: "Manage service unit files under systemd/user/ with host-only daemon-reload activation.",
              recommended: false,
              rationale: "Native Linux lifecycle supervision and journald integration for resident services.",
              gains: "Managed restart supervision and journald logging",
              givesUp: "Host-only activation requiring daemon-reload and rollback verification",
              reversibility: "type1",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "infra_gen_gate",
          parentKey: "infra_root",
          triggerOption: "Generator",
          level: 4,
          category: "Harness Parity Gate",
          decisionType: "type2",
          question: "Which harness parity checks must pass before completion?",
          background: "Prevents drift between canonical agent/ sources and generated tool outputs.",
          slotKeywords: ["parity", "validate", "shellcheck", "verify"],
          options: [
            {
              label: "validate-harness.sh + Standalone Unit Suites",
              description: "Run multi-harness parity validation plus targeted unit tests.",
              recommended: true,
              rationale: "Verifies generated outputs, symlink maps, and runtime invariants together.",
              gains: "Full multi-harness drift detection",
              givesUp: "Takes slightly longer than targeted single-file lint",
              reversibility: "type2",
            },
            {
              label: "gen-harness-parity.py --check + Targeted Shellcheck",
              description: "Verify parity generator drift and POSIX shellcheck compliance.",
              recommended: false,
              rationale: "Focused verification for pure config/script changes.",
              gains: "Targeted sub-second feedback",
              givesUp: "Does not run TypeScript runtime suites",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "infra_systemd_rollback",
          parentKey: "infra_root",
          triggerOption: "Systemd",
          level: 2,
          category: "Systemd Rollback Safety",
          decisionType: "type1",
          question: "How should host systemd unit changes handle restart failures?",
          background: "Avoids leaving essential user services degraded after unit edits.",
          slotKeywords: ["daemon-reload", "rollback", "restart", "health"],
          options: [
            {
              label: "daemon-reload + Active Health Probe + Unit Rollback",
              description: "Reload systemd, verify active status after restart, and revert unit on failure.",
              recommended: true,
              rationale: "Provides bounded blast radius for host-level service changes.",
              gains: "Deterministic service health verification and recovery",
              givesUp: "Requires explicit health check command per unit",
              reversibility: "type1",
            },
            {
              label: "Pre-Activation systemd-analyze verify Gate",
              description: "Validate unit syntax and paths with systemd-analyze before restarting.",
              recommended: false,
              rationale: "Catches malformed unit directives prior to reload.",
              gains: "Zero-impact preflight syntax check",
              givesUp: "Does not catch runtime crash loops after activation",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
      ];

    case "general_architecture":
    default:
      return [
        {
          templateKey: "gen_root",
          level: 1,
          category: "Architecture & Boundaries",
          decisionType: "type1",
          question: `What architectural boundary should govern "${cleanGoal}"?`,
          background: "Defines ownership boundary, fault isolation, and runtime deployment shape.",
          slotKeywords: ["architecture", "boundary", "runtime", "daemon", "plugin", "module"],
          options: [
            {
              label: "In-Process Native Module",
              description: "Implement directly in the host runtime with zero IPC overhead and stdlib-first dependencies.",
              recommended: true,
              rationale: "Minimizes operational footprint and avoids serialization overhead.",
              gains: "Zero IPC overhead and minimal operational complexity",
              givesUp: "Shares host process fault domain",
              reversibility: "type1",
            },
            {
              label: "Decoupled Daemon Service",
              description: "Run as a separate local background process communicating over structured IPC.",
              recommended: false,
              rationale: "Isolates faults and lifecycle at the cost of IPC and process supervision.",
              gains: "Independent fault isolation and restart lifecycle",
              givesUp: "IPC serialization latency and daemon management overhead",
              reversibility: "type1",
            },
            {
              label: "Plugin Hook Extension",
              description: "Attach behavior via host lifecycle hook callbacks within extension budget limits.",
              recommended: false,
              rationale: "Integrates non-invasively with existing host events.",
              gains: "Composable lifecycle integration without core edits",
              givesUp: "Bound to host hook ordering and latency budgets",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "gen_daemon_ipc",
          parentKey: "gen_root",
          triggerOption: "Decoupled Daemon",
          level: 2,
          category: "Daemon IPC & Restart Policy",
          decisionType: "type1",
          question: "How should the decoupled daemon expose IPC and recover from crashes?",
          background: "Prevents orphaned processes and unauthenticated local sockets.",
          slotKeywords: ["ipc", "restart", "crash", "socket"],
          options: [
            {
              label: "Local Unix Socket + Bounded Backoff Restart",
              description: "Serve over a 0600 Unix socket with bounded restart backoff on exit.",
              recommended: true,
              rationale: "Combines local access isolation with deterministic crash recovery.",
              gains: "Local permission isolation and bounded crash recovery",
              givesUp: "Requires stale-socket cleanup logic",
              reversibility: "type1",
            },
            {
              label: "Stdio JSON-RPC Supervised Child Process",
              description: "Communicate over stdin/stdout pipes tied directly to parent process lifetime.",
              recommended: false,
              rationale: "Eliminates socket files and guarantees cleanup on parent exit.",
              gains: "Zero filesystem socket state; automatic parent-bound teardown",
              givesUp: "Cannot be shared across unrelated client processes",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "gen_error_policy",
          level: 2,
          category: "Behavior & Error Handling",
          decisionType: "type2",
          question: "How should unexpected inputs and runtime failures be handled?",
          background: "Enforces structured error propagation and headless automation safety.",
          slotKeywords: ["error", "fallback", "failure", "edge", "timeout"],
          options: [
            {
              label: "Deterministic Structured Fallback with Explicit Error Details",
              description: "Return typed fallback state and explicit error details without swallowing failures.",
              recommended: true,
              rationale: "Preserves error visibility while keeping batch and CI pipelines stable.",
              gains: "Headless-safe error handling with full diagnostic context",
              givesUp: "Callers must inspect returned error fields",
              reversibility: "type2",
            },
            {
              label: "Fail-Fast Boundary Validation Error",
              description: "Reject invalid inputs immediately with an explicit error at the entry boundary.",
              recommended: false,
              rationale: "Prevents invalid state from propagating deeper into execution.",
              gains: "Strict fail-closed boundary invariants",
              givesUp: "Aborts partial batch processing on first malformed item",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
        {
          templateKey: "gen_verify",
          level: 4,
          category: "Implementation & Verification",
          decisionType: "type2",
          question: `Which verification strategy must prove "${cleanGoal}" works without regressions?`,
          background: "Defines deterministic automated checks required before completion.",
          slotKeywords: ["verify", "test", "coverage", "ci"],
          options: [
            {
              label: "Deterministic Standalone Unit Tests + Repo Lint Gate",
              description: "Author isolated deterministic unit tests and run the repository lint/validation checks.",
              recommended: true,
              rationale: "Reproducible offline verification with zero external server dependencies.",
              gains: "Hermetic offline determinism and high regression detection",
              givesUp: "Requires crafting focused fixture cases",
              reversibility: "type2",
            },
            {
              label: "Contract Fixture Replay + Integration Smoke Suite",
              description: "Replay golden fixtures and verify end-to-end command wiring.",
              recommended: false,
              rationale: "Validates real wiring across module boundaries.",
              gains: "End-to-end wiring confidence",
              givesUp: "Coarser failure localization than unit assertions",
              reversibility: "type2",
            },
          ],
          recommendedIndex: 0,
        },
      ];
  }
}

function findMatchingPreResolvedFact(
  tpl: AdaptiveNodeTemplate,
  facts: PreResolvedFact[]
): PreResolvedFact | undefined {
  let best: PreResolvedFact | undefined;
  let bestConf = -1;
  for (const fact of facts) {
    const slotLower = fact.slot.trim().toLowerCase();
    const slotToks = tokenizeNormalized(fact.slot);
    const hit = tpl.slotKeywords.some((kw) => slotLower.includes(kw) || slotToks.has(kw));
    if (!hit) continue;
    const conf = clamp01(fact.confidence ?? 0.9);
    if (conf > bestConf) {
      bestConf = conf;
      best = fact;
    }
  }
  return best;
}

function matchOptionIndexForFactValue(options: OptionItem[], factValue: string): number {
  const needle = factValue.trim().toLowerCase();
  if (!needle) return -1;
  const valToks = tokenizeNormalized(factValue);
  let bestIdx = -1;
  let bestScore = 0;

  options.forEach((opt, idx) => {
    const labelLower = opt.label.toLowerCase();
    const descLower = opt.description.toLowerCase();
    let score = 0;
    if (labelLower === needle) {
      score = 100;
    } else if (labelLower.includes(needle) || needle.includes(labelLower)) {
      score = 50 + Math.min(labelLower.length, needle.length);
    } else if (descLower.includes(needle)) {
      score = 30 + needle.length;
    } else if (valToks.size > 0) {
      const optToks = tokenizeNormalized(`${opt.label} ${opt.description}`);
      let hits = 0;
      for (const tok of valToks) {
        if (optToks.has(tok)) hits++;
      }
      if (hits > 0) score = (hits / valToks.size) * 20;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  });
  return bestIdx;
}

/**
 * Deterministically builds an adaptive, domain-grounded design tree with conditional
 * parentId/triggerOption follow-ups, contrastive options, and INV-P3-safe pre-resolved
 * fact pruning (Type-2 pruned at confidence >= 0.85; Type-1 pruned ONLY at confidence >= 0.95).
 * Recomputes 1-based parentId ("q1".."qk") strictly after pruning/capping so zero dangling
 * parentIds occur.
 */
export function buildAdaptiveInterviewTree(
  goal: string,
  preResolvedFacts: PreResolvedFact[] = [],
  opts?: AdaptiveTreeOptions
): Omit<DesignTreeNode, "id">[] {
  const cleanGoal = sanitizeBulletText(goal).trim() || "System Design";
  const maxRootQuestions = Math.max(1, Math.floor(opts?.maxRootQuestions ?? 4));
  const maxTotalNodes = Math.max(1, Math.floor(opts?.maxTotalNodes ?? 8));
  const type2Threshold = clamp01(opts?.preResolvedConfidenceThreshold ?? 0.85);
  const type1Threshold = clamp01(opts?.type1PreResolvedConfidenceThreshold ?? 0.95);

  const factCorpus = preResolvedFacts.map((f) => `${f.slot} ${f.value}`).join(" ");
  const classifyCorpus = `${cleanGoal} ${factCorpus}`;
  const matchedPacks: DomainPackId[] = [];
  for (const { id, pattern } of DOMAIN_PACK_TRIGGERS) {
    if (pattern.test(classifyCorpus)) {
      matchedPacks.push(id);
    }
  }
  if (matchedPacks.length === 0) {
    matchedPacks.push("general_architecture");
  }

  // Collect templates across matched packs, keeping at most 1 Level-4 verification gate.
  const rawTemplates: AdaptiveNodeTemplate[] = [];
  let hasLevel4Gate = false;
  for (const pack of matchedPacks) {
    for (const tpl of buildDomainPackTemplates(pack, cleanGoal)) {
      if (tpl.level === 4 && !tpl.parentKey) {
        if (hasLevel4Gate) continue;
        hasLevel4Gate = true;
      }
      rawTemplates.push({
        ...tpl,
        options: tpl.options.map((o) => ({ ...o })),
        evidenceRefs: tpl.evidenceRefs ? [...tpl.evidenceRefs] : undefined,
      });
    }
  }

  // Pass 1: Match pre-resolved facts; prune only above threshold (INV-P3: Type-1 >= 0.95).
  const prunedParents = new Map<string, { resolvedValue: string; source: string }>();
  const keptAfterFacts: AdaptiveNodeTemplate[] = [];

  for (const tpl of rawTemplates) {
    const matchedFact = findMatchingPreResolvedFact(tpl, preResolvedFacts);
    if (!matchedFact) {
      keptAfterFacts.push(tpl);
      continue;
    }
    const conf = clamp01(matchedFact.confidence ?? 0.9);
    const threshold = tpl.decisionType === "type1" ? type1Threshold : type2Threshold;
    const optIdx = matchOptionIndexForFactValue(tpl.options, matchedFact.value);

    if (conf >= threshold) {
      const resolvedValue = optIdx !== -1 ? tpl.options[optIdx].label : matchedFact.value;
      prunedParents.set(tpl.templateKey, { resolvedValue, source: matchedFact.source });
      continue;
    }

    if (conf >= 0.5) {
      if (optIdx !== -1) {
        tpl.recommendedIndex = optIdx;
        tpl.options = tpl.options.map((o, idx) => ({ ...o, recommended: idx === optIdx }));
      }
      const refs = new Set(tpl.evidenceRefs ?? []);
      if (matchedFact.source.trim()) refs.add(matchedFact.source.trim());
      tpl.evidenceRefs = [...refs];
    }
    keptAfterFacts.push(tpl);
  }

  // Pass 2: Promote matching children of pruned parents & drop dead conditional branches.
  const surviving: AdaptiveNodeTemplate[] = [];
  for (const tpl of keptAfterFacts) {
    if (!tpl.parentKey) {
      surviving.push(tpl);
      continue;
    }
    const prunedParent = prunedParents.get(tpl.parentKey);
    if (!prunedParent) {
      surviving.push(tpl);
      continue;
    }
    if (matchesTriggerOption(prunedParent.resolvedValue, tpl.triggerOption)) {
      const refs = new Set(tpl.evidenceRefs ?? []);
      if (prunedParent.source.trim()) refs.add(prunedParent.source.trim());
      surviving.push({
        ...tpl,
        parentKey: undefined,
        triggerOption: undefined,
        evidenceRefs: refs.size > 0 ? [...refs] : undefined,
      });
    }
  }

  // Pass 3: Enforce root budget and total node cap while preserving parent-child integrity.
  const roots = surviving.filter((n) => !n.parentKey);
  const children = surviving.filter((n) => Boolean(n.parentKey));

  const rootOrder = roots
    .map((n, idx) => ({ n, idx }))
    .sort((a, b) => {
      const tA = a.n.decisionType === "type1" ? 0 : 1;
      const tB = b.n.decisionType === "type1" ? 0 : 1;
      if (tA !== tB) return tA - tB;
      if (a.n.level !== b.n.level) return a.n.level - b.n.level;
      return a.idx - b.idx;
    })
    .slice(0, Math.min(maxRootQuestions, maxTotalNodes));

  const selectedKeys = new Set<string>(rootOrder.map((r) => r.n.templateKey));
  const selectedSet = new Set<AdaptiveNodeTemplate>(rootOrder.map((r) => r.n));

  const candidateChildren = children
    .filter((c) => c.parentKey && selectedKeys.has(c.parentKey))
    .map((n, idx) => ({ n, idx }))
    .sort((a, b) => {
      const tA = a.n.decisionType === "type1" ? 0 : 1;
      const tB = b.n.decisionType === "type1" ? 0 : 1;
      if (tA !== tB) return tA - tB;
      if (a.n.level !== b.n.level) return a.n.level - b.n.level;
      return a.idx - b.idx;
    });

  for (const { n } of candidateChildren) {
    if (selectedSet.size >= maxTotalNodes) break;
    selectedSet.add(n);
    selectedKeys.add(n.templateKey);
  }

  // Preserve topological parent-before-child deterministic ordering.
  const ordered: AdaptiveNodeTemplate[] = [];
  const placed = new Set<string>();
  const remaining = surviving.filter((n) => selectedSet.has(n));
  let madeProgress = true;
  while (ordered.length < remaining.length && madeProgress) {
    madeProgress = false;
    for (const node of remaining) {
      if (placed.has(node.templateKey)) continue;
      if (!node.parentKey || placed.has(node.parentKey)) {
        ordered.push(node);
        placed.add(node.templateKey);
        madeProgress = true;
      }
    }
  }

  // Pass 4: Recompute 1-based parentId ("q1".."qk") strictly AFTER pruning & capping.
  const keyToId = new Map<string, string>();
  ordered.forEach((node, idx) => {
    keyToId.set(node.templateKey, `q${idx + 1}`);
  });

  return ordered.map((tpl) => {
    const out: Omit<DesignTreeNode, "id"> = {
      level: tpl.level,
      category: tpl.category,
      question: tpl.question,
      background: tpl.background,
      options: tpl.options.map((o) => ({ ...o })),
      recommendedIndex: tpl.recommendedIndex,
      decisionType: tpl.decisionType,
    };
    if (tpl.parentKey) {
      const resolvedParent = keyToId.get(tpl.parentKey);
      if (resolvedParent) {
        out.parentId = resolvedParent;
        if (tpl.triggerOption) out.triggerOption = tpl.triggerOption;
      }
    }
    if (tpl.evidenceRefs && tpl.evidenceRefs.length > 0) {
      out.evidenceRefs = [...tpl.evidenceRefs];
    }
    if (tpl.informationGain !== undefined) {
      out.informationGain = tpl.informationGain;
    }
    return out;
  });
}

// ---------------------------------------------------------------------------
// EARS Spec Compiler & Normative Linter (Pillar 2)
// ---------------------------------------------------------------------------

const NON_GOAL_PREFIX_RE = /^(?:(?:do\s+not|don't|never|no)\s+)+/i;
const EARS_STATE_HINT_RE = /(?:concurrent|lock|flock|daemon|mode|running|session|queue|parallel|durability|socket|並列|排他)/i;
const EARS_UNWANTED_HINT_RE = /(?:error|fail|edge\s*case|crash|timeout|deadlock|stale|corrupt|exfiltrat|exception|reject|rollback|guard|障害|エラー|失敗)/i;

const EARS_SHALL_UPPER_RE = /\bSHALL(?:\s+NOT)?\b/;
const EARS_SHALL_ALL_RE = /\bSHALL(?:\s+NOT)?\b/g;
const EARS_WEAK_MODAL_RE = /\b(?:shall|SHOULD|should|MAY|may|MIGHT|might|COULD|could|WOULD|would|WILL|will|try\s+to)\b|(?:かもしれない|できれば|なるべく|検討する)/;
const EARS_PASSIVE_VOICE_RE = /\bSHALL(?:\s+NOT)?\s+be\s+[a-z]+(?:ed|en)\b/;
const EARS_AMBIGUOUS_TERM_RE =
  /\b(?:fast|quick|quickly|robust|clean|cleanly|flexible|flexibly|scalable|appropriately|adequately|properly|somehow|maybe|etc\.?|user-friendly|easy\s+to|reasonable|reasonably|as\s+needed)\b|(?:よしなに|適切に|いい感じ|うまく|なるべく|高速に?|柔軟に?|適宜|必要に応じて)/i;

function cleanEarsFragment(text: string): string {
  return sanitizeBulletText(text).trim().replace(/\.+$/, "");
}

function stripNonGoalNegationPrefix(ng: string): string {
  const cleaned = cleanEarsFragment(ng);
  const stripped = cleaned.replace(NON_GOAL_PREFIX_RE, "").trim();
  return stripped || cleaned;
}

/**
 * Deterministic EARS clause linter enforcing RFC 8174 uppercase SHALL/SHALL NOT,
 * canonical EARS temporal keyword ordering, active voice, singularity, and EN/JA unambiguity.
 */
export function lintEarsClause(clause: string): EarsLintIssue[] {
  const issues: EarsLintIssue[] = [];
  const text = String(clause ?? "").trim();

  if (!EARS_SHALL_UPPER_RE.test(text)) {
    issues.push({
      code: "EARS_MISSING_MODAL",
      severity: "error",
      message: "EARS clause must include uppercase RFC 8174 modal 'SHALL' or 'SHALL NOT'.",
    });
  }

  const weakMatch = text.match(EARS_WEAK_MODAL_RE);
  if (weakMatch) {
    issues.push({
      code: "EARS_WEAK_MODAL",
      severity: "error",
      message: `Weak or lowercase modal "${weakMatch[0]}" detected; use uppercase 'SHALL' or 'SHALL NOT'.`,
    });
  }

  // Canonical EARS order: WHILE -> WHERE -> (WHEN | IF -> THEN) -> SHALL
  const posWhile = text.search(/\bWHILE\b/);
  const posWhere = text.search(/\bWHERE\b/);
  const posWhen = text.search(/\bWHEN\b/);
  const posIf = text.search(/\bIF\b/);
  const posThen = text.search(/\bTHEN\b/);
  const posShall = text.search(/\bSHALL\b/);

  let orderInvalid = false;
  if (posWhen !== -1 && posIf !== -1) orderInvalid = true;
  if (posIf !== -1 && posThen === -1) orderInvalid = true;
  if (posThen !== -1 && posIf === -1) orderInvalid = true;
  if (posIf !== -1 && posThen !== -1 && posIf >= posThen) orderInvalid = true;
  if (posShall !== -1) {
    for (const p of [posWhile, posWhere, posWhen, posIf, posThen]) {
      if (p !== -1 && p > posShall) orderInvalid = true;
    }
  }
  const orderedPositions = [
    posWhile,
    posWhere,
    posWhen !== -1 && posIf !== -1 ? Math.min(posWhen, posIf) : Math.max(posWhen, posIf),
    posThen,
    posShall,
  ].filter((p) => p !== -1);
  for (let i = 1; i < orderedPositions.length; i++) {
    if (orderedPositions[i] <= orderedPositions[i - 1]) {
      orderInvalid = true;
      break;
    }
  }
  if (orderInvalid) {
    issues.push({
      code: "EARS_INVALID_ORDER",
      severity: "error",
      message: "EARS keywords must follow canonical order: WHILE -> WHERE -> WHEN / IF..THEN -> SHALL.",
    });
  }

  if (EARS_PASSIVE_VOICE_RE.test(text)) {
    issues.push({
      code: "EARS_PASSIVE_VOICE",
      severity: "warn",
      message: "Passive voice ('SHALL be <past-participle>') obscures actor responsibility; prefer active verbs.",
    });
  }

  const ambMatch = text.match(EARS_AMBIGUOUS_TERM_RE);
  if (ambMatch) {
    issues.push({
      code: "EARS_AMBIGUOUS_TERM",
      severity: "warn",
      message: `Ambiguous or unmeasurable term "${ambMatch[0]}" detected in EARS clause.`,
    });
  }

  const shallMatches = text.match(EARS_SHALL_ALL_RE) ?? [];
  if (shallMatches.length > 1) {
    issues.push({
      code: "EARS_COMPOUND_CLAUSE",
      severity: "warn",
      message: "Compound clause with multiple SHALL statements violates ISO 29148 singularity.",
    });
  }

  return issues;
}

/**
 * Compiles active decisions (D1..Dn), Pre-Mortem risks (PM1..PMk), and explicit Non-Goals (NG1..NGm)
 * into canonical EARS requirements. Never leaks pruned nodes or unselected options.
 */
export function compileEarsRequirements(session: InterviewSession): EarsRequirement[] {
  const system = cleanEarsFragment(session.topic || session.goal || "system") || "system";
  const active = activeNodesOf(session);
  const byId = new Map<string, DesignTreeNode>(session.nodes.map((n) => [n.id, n]));
  const reqs: EarsRequirement[] = [];

  active.forEach((node, idx) => {
    const decisionId = `D${idx + 1}`;
    const dType = inferDecisionType(node);
    const rec = node.options[node.recommendedIndex] ?? node.options[0];
    const selected = cleanEarsFragment(node.selectedOption || rec?.label || "Unresolved");
    const category = cleanEarsFragment(node.category);
    const id = `E${reqs.length + 1}`;

    if (node.parentId && node.triggerOption) {
      const parent = byId.get(node.parentId);
      const parentCat = cleanEarsFragment(parent?.category || "architecture");
      const rawTrig = node.triggerOption.trim();
      const isNegated = rawTrig.startsWith("!");
      // Never leak unselected options on negated triggers ("!Read-Only"): use parent's active choice instead.
      const featureVal = isNegated
        ? cleanEarsFragment(
            parent?.selectedOption ||
              parent?.options[parent.recommendedIndex]?.label ||
              "active branch"
          )
        : cleanEarsFragment(rawTrig);
      const feature = `${parentCat} selects ${featureVal}`;
      const isUnwanted = node.level === 2 && EARS_UNWANTED_HINT_RE.test(`${node.category} ${node.question}`);
      if (isUnwanted) {
        const trigger = `a ${category.toLowerCase()} fault occurs`;
        const response = `enforce ${selected}`;
        reqs.push({
          id,
          sourceId: decisionId,
          sourceNodeId: node.id,
          decisionType: dType,
          pattern: "complex",
          feature,
          trigger,
          system,
          modal: "SHALL",
          response,
          clause: `WHERE ${feature}, IF ${trigger}, THEN the ${system} SHALL ${response}.`,
        });
      } else {
        const response = `enforce ${selected} for ${category}`;
        reqs.push({
          id,
          sourceId: decisionId,
          sourceNodeId: node.id,
          decisionType: dType,
          pattern: "optional",
          feature,
          system,
          modal: "SHALL",
          response,
          clause: `WHERE ${feature}, the ${system} SHALL ${response}.`,
        });
      }
      return;
    }

    if (node.level === 4) {
      const trigger = `verification runs for ${system}`;
      const response = `pass ${selected} with zero failures`;
      reqs.push({
        id,
        sourceId: decisionId,
        sourceNodeId: node.id,
        decisionType: dType,
        pattern: "event_driven",
        trigger,
        system,
        modal: "SHALL",
        response,
        clause: `WHEN ${trigger}, the ${system} SHALL ${response}.`,
      });
      return;
    }

    if (node.level === 2) {
      const corpus = `${node.category} ${node.question}`;
      const isState = EARS_STATE_HINT_RE.test(corpus);
      const isUnwanted = EARS_UNWANTED_HINT_RE.test(corpus);
      if (isState && isUnwanted) {
        const precondition = `${system} operates under ${category}`;
        const trigger = `a ${category.toLowerCase()} fault occurs`;
        const response = `enforce ${selected}`;
        reqs.push({
          id,
          sourceId: decisionId,
          sourceNodeId: node.id,
          decisionType: dType,
          pattern: "complex",
          precondition,
          trigger,
          system,
          modal: "SHALL",
          response,
          clause: `WHILE ${precondition}, IF ${trigger}, THEN the ${system} SHALL ${response}.`,
        });
      } else if (isUnwanted) {
        const trigger = `an error or edge case occurs in ${category}`;
        const response = `enforce ${selected}`;
        reqs.push({
          id,
          sourceId: decisionId,
          sourceNodeId: node.id,
          decisionType: dType,
          pattern: "unwanted",
          trigger,
          system,
          modal: "SHALL",
          response,
          clause: `IF ${trigger}, THEN the ${system} SHALL ${response}.`,
        });
      } else if (isState) {
        const precondition = `${system} executes ${category}`;
        const response = `maintain ${selected}`;
        reqs.push({
          id,
          sourceId: decisionId,
          sourceNodeId: node.id,
          decisionType: dType,
          pattern: "state_driven",
          precondition,
          system,
          modal: "SHALL",
          response,
          clause: `WHILE ${precondition}, the ${system} SHALL ${response}.`,
        });
      } else {
        const trigger = `${category} is invoked`;
        const response = `enforce ${selected}`;
        reqs.push({
          id,
          sourceId: decisionId,
          sourceNodeId: node.id,
          decisionType: dType,
          pattern: "event_driven",
          trigger,
          system,
          modal: "SHALL",
          response,
          clause: `WHEN ${trigger}, the ${system} SHALL ${response}.`,
        });
      }
      return;
    }

    const response = `enforce ${selected} for ${category}`;
    reqs.push({
      id,
      sourceId: decisionId,
      sourceNodeId: node.id,
      decisionType: dType,
      pattern: "ubiquitous",
      system,
      modal: "SHALL",
      response,
      clause: `The ${system} SHALL ${response}.`,
    });
  });

  (session.preMortemRisks ?? []).forEach((risk, idx) => {
    const id = `E${reqs.length + 1}`;
    const trigger = cleanEarsFragment(risk.failureMode);
    const response = cleanEarsFragment(risk.mitigation);
    const verificationCheck = risk.verificationCheck ? cleanEarsFragment(risk.verificationCheck) : undefined;
    reqs.push({
      id,
      sourceId: `PM${idx + 1}`,
      decisionType: risk.impact === "high" ? "type1" : "type2",
      pattern: "unwanted",
      trigger,
      system,
      modal: "SHALL",
      response,
      clause: `IF ${trigger}, THEN the ${system} SHALL ${response}.`,
      verificationCheck,
    });
  });

  (session.nonGoals ?? []).forEach((ng, idx) => {
    const response = stripNonGoalNegationPrefix(ng);
    if (!response) return;
    const id = `E${reqs.length + 1}`;
    reqs.push({
      id,
      sourceId: `NG${idx + 1}`,
      decisionType: "type2",
      pattern: "ubiquitous",
      system,
      modal: "SHALL NOT",
      response,
      clause: `The ${system} SHALL NOT ${response}.`,
    });
  });

  return reqs;
}

function lowerEarsToAcceptanceCriteria(
  earsRequirements: EarsRequirement[],
  facts: PreResolvedFact[]
): AcceptanceCriterion[] {
  const baseFact = facts[0];
  return earsRequirements.map((req) => {
    let given: string;
    if (req.precondition && req.feature) {
      given = `${req.precondition} and ${req.feature}`;
    } else if (req.precondition) {
      given = req.precondition;
    } else if (req.feature) {
      given = req.feature;
    } else if (baseFact) {
      given = `${req.system} operates with grounded baseline (${sanitizeBulletText(baseFact.slot)}=${sanitizeBulletText(baseFact.value)})`;
    } else {
      given = `${req.system} is initialized under contract ${req.sourceId}`;
    }

    const when = req.trigger
      ? req.trigger
      : req.modal === "SHALL NOT"
        ? `${req.system} executes changes within declared scope`
        : `${req.system} exercises ${req.sourceId} contract boundary`;

    const verifySuffix = req.verificationCheck ? ` [verify: ${req.verificationCheck}]` : "";
    const then = `${req.system} ${req.modal} ${req.response}${verifySuffix}`;

    return {
      given,
      when,
      then,
      sourceId: req.sourceId,
      earsId: req.id,
      verificationCheck: req.verificationCheck,
    };
  });
}

// ---------------------------------------------------------------------------
// 6-Pass Fail-Closed Preflight Validator (Pillar 3)
// ---------------------------------------------------------------------------

const DEFAULT_FALLBACK_NON_GOAL =
  "Out-of-scope refactors, unrequested new dependencies, and edits outside declared lane ownership.";
const PLACEHOLDER_CHOICE_RE = /^(?:unresolved|tbd|pending|n\/a|\?+)$/i;
const VACUOUS_GWT_RE =
  /(?:execution\s+touches|behavior\s+satisfies|^checks\s+pass$|^tests\s+pass$|^works\s+as\s+expected$|^it\s+works$)/i;
const NEGATIVE_GWT_RE =
  /\b(?:shall\s+not|must\s+not|never|reject(?:s|ed|ing)?|refus(?:e|es|ed|ing)|deny|denied|denies|forbid(?:s|den)?|block(?:s|ed|ing)?|fail[- ]?closed|abort(?:s|ed|ing)?|prevent(?:s|ed|ing)?|error(?:\s+code)?|eloop|eisdir|eacces|eperm|einval|unauthorized|forbidden|40[0134]|ok\s*[=:]\s*false)\b|(?:拒否|禁止|遮断|エラー|失敗|しない)/i;
const VACUOUS_VERIFY_CMD_RE =
  /^(?:true|:|exit\s+0|echo\b|skip\b)|(?:\|\||;|&&|\|)\s*(?:true|:|exit\s+0)\s*$|--(?:skip-tests|pass-with-no-tests|passWithNoTests)\b|\bpytest\b[^\n]*--collect-only\b|\bcargo\s+test\b[^\n]*--list\b/i;
const VERIFY_TAG_EXTRACT_RE = /\[verify:\s*([^\]]+)\]/i;
const NEGATED_CONTRACT_PREFIX_RE = /^(?:no|zero|without|never|disallow|avoid|prevent|forbid|deny|block)\b/i;
const NON_GOAL_ACTION_FILLER = new Set([
  "use", "add", "introduce", "allow", "enable", "include", "create", "make", "run", "modify", "alter", "change", "touch",
]);

function extractNonGoalCoreTokens(ng: string): Set<string> {
  const stripped = stripNonGoalNegationPrefix(ng);
  const rawToks = tokenizeNormalized(stripped);
  const core = new Set<string>();
  for (const tok of rawToks) {
    if (!NON_GOAL_ACTION_FILLER.has(tok)) core.add(tok);
  }
  return core.size > 0 ? core : rawToks;
}

/**
 * Runs 6 deterministic, fail-closed preflight validation passes over an ExpandedMissionSpec:
 * 1. Type-1 Door Integrity
 * 2. Ungrounded Assumption Audit
 * 3. EARS Syntax & Smell Gate
 * 4. GWT Traceability & Non-Vacuity
 * 5. Contradiction & Non-Goal Guard
 * 6. Satisficing & Pre-Mortem Gate
 */
export function validateExpandedSpec(
  spec: ExpandedMissionSpec,
  session?: InterviewSession,
  opts?: { requireNegativeGwt?: boolean }
): SpecValidationResult {
  const blockingErrors: SpecValidationIssue[] = [];
  const warnings: SpecValidationIssue[] = [];
  const add = (code: string, severity: "error" | "warn", message: string, remediation: string, targetId?: string) =>
    (severity === "error" ? blockingErrors : warnings).push(
      targetId === undefined ? { code, severity, message, remediation } : { code, severity, targetId, message, remediation }
    );

  const sessionNodeById = new Map<string, DesignTreeNode>((session?.nodes ?? []).map((n) => [n.id, n]));
  const type1Decisions = spec.decisionMatrix.filter((d) => d.decisionType === "type1");

  // Pass 1: Type-1 Door Integrity
  if (spec.clarity.unresolvedType1Count > 0) {
    add("UNRESOLVED_TYPE1", "error", `${spec.clarity.unresolvedType1Count} irreversible Type-1 decision(s) remain unresolved.`, "Record explicit user answers for every active Type-1 node before sign-off.");
  }

  let type1Resolved = 0;
  for (const d of type1Decisions) {
    const sel = d.selected.trim(), rat = d.rationale.trim(), sNode = sessionNodeById.get(d.nodeId);
    const isPlaceholder = !sel || PLACEHOLDER_CHOICE_RE.test(sel);
    if (isPlaceholder) {
      add("TYPE1_PLACEHOLDER_CHOICE", "error", `Type-1 decision ${d.decisionId} has placeholder or empty selection "${d.selected}".`, `Select a concrete option for ${d.nodeId} (${d.category}).`, d.decisionId);
    }
    const missingRationale = !rat || rat.length < 4 || /^pending\b/i.test(rat);
    if (missingRationale) {
      add("TYPE1_MISSING_RATIONALE", "error", `Type-1 decision ${d.decisionId} lacks a concrete rationale.`, `Record an explicit architectural rationale for ${d.nodeId}.`, d.decisionId);
    }
    const answeredInSession = session ? Boolean(sNode?.selectedOption) : spec.clarity.unresolvedType1Count === 0;
    if (!isPlaceholder && !missingRationale && answeredInSession) type1Resolved++;
  }

  // Pass 2: Ungrounded Assumption Audit (three-valued epistemicStatus + verified boolean compat)
  let unverifiedType1Assumptions = 0;
  for (const a of spec.assumptions ?? []) {
    const epistemic: EpistemicStatus = a.epistemicStatus ?? (a.verified ? "verified" : "indeterminate");
    if (epistemic === "falsified") {
      if (a.decisionType === "type1") unverifiedType1Assumptions++;
      add("FALSIFIED_ASSUMPTION", "error", `Falsified ${a.decisionType} assumption ${a.id}: "${a.statement}".`, "Remove or revise the falsified assumption and update dependent decisions.", a.id);
    } else if (a.decisionType === "type1" && epistemic === "indeterminate" && a.source === "default") {
      unverifiedType1Assumptions++;
      add("UNVERIFIED_TYPE1_ASSUMPTION", "error", `Unverified default Type-1 assumption ${a.id}: "${a.statement}".`, "Verify the assumption against codebase evidence or get explicit user confirmation.", a.id);
    }
  }

  const groundedFactCount = spec.preResolvedFacts?.length ?? 0;
  const anyType1HasEvidence = type1Decisions.some((d) => Boolean(sessionNodeById.get(d.nodeId)?.evidenceRefs?.length));
  if (groundedFactCount === 0 && !anyType1HasEvidence) {
    if (spec.depth === "deep_adversarial") {
      add("UNGROUNDED_DEEP_SPEC", "error", "deep_adversarial spec has zero grounded codebase facts and zero Type-1 evidenceRefs.", "Populate preResolvedFacts or attach file:line evidenceRefs via codebase/trail scan.");
    } else if (type1Decisions.length > 0) {
      add("TYPE1_NO_EVIDENCE_REF", "warn", "No preResolvedFacts or Type-1 evidenceRefs ground the architectural decisions.", "Attach codebase file:line evidence references to Type-1 decisions.", type1Decisions[0].decisionId);
    }
  }

  // Pass 3: EARS Syntax & Smell Gate
  const earsReqs = spec.earsRequirements ?? [];
  let earsValidCount = 0;
  for (const req of earsReqs) {
    let hasError = false;
    for (const li of lintEarsClause(req.clause)) {
      if (li.severity === "error") hasError = true;
      add(li.code, li.severity, `${req.id}: ${li.message}`, `Rewrite ${req.id} using canonical uppercase EARS syntax (SHALL / SHALL NOT).`, req.id);
    }
    if (!hasError) earsValidCount++;
  }

  let type1EarsCovered = 0;
  for (const d of type1Decisions) {
    if (earsReqs.some((r) => r.sourceId === d.decisionId)) type1EarsCovered++;
    else add("TYPE1_UNCOVERED_BY_EARS", "error", `Type-1 decision ${d.decisionId} (${d.category}) has no linked EARS requirement.`, `Compile an explicit EARS SHALL/SHALL NOT clause linked to ${d.decisionId}.`, d.decisionId);
  }

  // Pass 4: GWT Traceability & Non-Vacuity
  const criteria = spec.acceptanceCriteria ?? [];
  let vacuousGwtCount = 0;
  const nonVacuous = new Set<AcceptanceCriterion>();
  criteria.forEach((ac, idx) => {
    const gwtId = `GWT${idx + 1}`;
    const given = (ac.given || "").trim(), when = (ac.when || "").trim(), then = (ac.then || "").trim();
    if (!given || !when || !then || VACUOUS_GWT_RE.test(given) || VACUOUS_GWT_RE.test(when) || VACUOUS_GWT_RE.test(then)) {
      vacuousGwtCount++;
      add("VACUOUS_GWT_CRITERION", "error", `${gwtId} contains empty or vacuous boilerplate text.`, `Replace ${gwtId} with an observable, EARS-backed Given/When/Then criterion.`, gwtId);
    } else nonVacuous.add(ac);
    const verifyCmd = (ac.verificationCheck || then.match(VERIFY_TAG_EXTRACT_RE)?.[1] || "").trim();
    if (verifyCmd && VACUOUS_VERIFY_CMD_RE.test(verifyCmd)) {
      add("VACUOUS_VERIFICATION_CMD", "error", `${gwtId} uses vacuous verification command "${verifyCmd}".`, "Specify a real, non-vacuous test or validation command.", gwtId);
    }
  });

  (spec.preMortem ?? []).forEach((pm, idx) => {
    const pmId = `PM${idx + 1}`, vCmd = (pm.verificationCheck || "").trim();
    if (vCmd && VACUOUS_VERIFY_CMD_RE.test(vCmd)) {
      add("VACUOUS_VERIFICATION_CMD", "error", `Pre-Mortem ${pmId} uses vacuous verification command "${vCmd}".`, `Provide a real test/verification check for ${pmId}.`, pmId);
    } else if (pm.impact === "high" && !vCmd) {
      add("PREMORTEM_UNVERIFIED", "warn", `High-impact Pre-Mortem risk ${pmId} ("${pm.failureMode}") lacks a verificationCheck.`, `Attach a concrete verificationCheck command to ${pmId}.`, pmId);
    }
  });

  const earsIdsByDecision = new Map<string, Set<string>>();
  for (const r of earsReqs) {
    let set = earsIdsByDecision.get(r.sourceId);
    if (!set) { set = new Set(); earsIdsByDecision.set(r.sourceId, set); }
    set.add(r.id);
  }

  let type1GwtCovered = 0, type1NegativeGwtCovered = 0;
  for (const d of type1Decisions) {
    const linkedEars = earsIdsByDecision.get(d.decisionId), selLower = d.selected.trim().toLowerCase();
    const linked = criteria.filter((ac) => {
      if (ac.sourceId === d.decisionId || (ac.earsId && linkedEars?.has(ac.earsId)) || (ac.sourceId && linkedEars?.has(ac.sourceId))) return true;
      const body = `${ac.given} ${ac.when} ${ac.then}`.toLowerCase();
      return body.includes(d.decisionId.toLowerCase()) || (selLower.length >= 3 && body.includes(selLower));
    });
    if (linked.length > 0) {
      type1GwtCovered++;
      if (linked.some((ac) => nonVacuous.has(ac) && NEGATIVE_GWT_RE.test(ac.then || ""))) type1NegativeGwtCovered++;
      else add("TYPE1_MISSING_NEGATIVE_GWT", spec.depth === "deep_adversarial" || opts?.requireNegativeGwt ? "error" : "warn", `Type-1 decision ${d.decisionId} (${d.category}) lacks a negative GWT criterion.`, `Add a non-vacuous fail-closed/rejection GWT criterion for ${d.decisionId}.`, d.decisionId);
    } else add("TYPE1_UNCOVERED_BY_GWT", "error", `Type-1 decision ${d.decisionId} (${d.category}) has no traceable Given/When/Then criterion.`, `Add a non-vacuous GWT acceptance criterion verifying ${d.decisionId}.`, d.decisionId);
  }

  // Pass 5: Contradiction & Non-Goal Guard
  const seenConflictKeys = new Set<string>();
  const reportConflict = (c: DecisionConflict) => {
    const key = `${c.nodeA}|${c.nodeB}|${c.description}`;
    if (seenConflictKeys.has(key)) return;
    seenConflictKeys.add(key);
    add("DECISION_CONFLICT", "error", `${c.nodeA} vs ${c.nodeB}: ${c.description}`, `Revise ${c.nodeA} or ${c.nodeB} via reviseAnswer() to eliminate the contradiction.`, `${c.nodeA}/${c.nodeB}`);
  };
  for (const c of spec.conflicts ?? []) reportConflict(c);
  if (session) {
    for (const c of detectDecisionConflicts(session)) reportConflict(c);
  } else {
    for (let i = 0; i < spec.decisionMatrix.length; i++) {
      for (let j = i + 1; j < spec.decisionMatrix.length; j++) {
        const a = spec.decisionMatrix[i], b = spec.decisionMatrix[j];
        const txtA = `${a.selected} ${a.rationale}`, txtB = `${b.selected} ${b.rationale}`;
        for (const [re1, re2, desc] of CONFLICT_PAIRS) {
          if ((re1.test(txtA) && re2.test(txtB)) || (re2.test(txtA) && re1.test(txtB))) {
            reportConflict({ nodeA: a.nodeId, nodeB: b.nodeId, description: desc });
          }
        }
      }
    }
  }

  const explicitNonGoals = (spec.nonGoals ?? []).filter((ng) => ng.trim().length > 0 && ng.trim() !== DEFAULT_FALLBACK_NON_GOAL);
  for (const ng of explicitNonGoals) {
    const ngCore = extractNonGoalCoreTokens(ng);
    if (ngCore.size === 0) continue;
    for (const d of spec.decisionMatrix) {
      const selTrim = d.selected.trim();
      if (!selTrim || NEGATED_CONTRACT_PREFIX_RE.test(selTrim)) continue;
      const selToks = tokenizeNormalized(selTrim);
      let hits = 0;
      for (const tok of ngCore) if (selToks.has(tok)) hits++;
      if (ngCore.size <= 2 ? hits === ngCore.size : hits >= 2 && hits / ngCore.size >= 0.6) {
        add("NON_GOAL_VIOLATION", "error", `Decision ${d.decisionId} ("${d.selected}") violates Non-Goal "${ng}".`, `Revise ${d.nodeId} to honor Non-Goal "${ng}" or explicitly amend Non-Goals.`, d.decisionId);
      }
    }
  }

  // Pass 6: Satisficing & Pre-Mortem Gate
  if (type1Decisions.length > 0 && (spec.preMortem?.length ?? 0) === 0) {
    add("MISSING_TYPE1_PREMORTEM", spec.depth === "deep_adversarial" ? "error" : "warn", "Spec contains irreversible Type-1 doors without any Pre-Mortem failure mitigation.", "Record at least one Pre-Mortem failure mode, mitigation, and verificationCheck.");
  }

  if (explicitNonGoals.length === 0) {
    add("DEFAULT_ONLY_NON_GOALS", "warn", "Non-Goals contain only the generic fallback statement; explicit scope boundaries are missing.", "Specify concrete out-of-scope Non-Goals for this task.");
  }

  const preflightScore = Math.max(0, Math.min(100, 100 - blockingErrors.length * 20 - warnings.length * 5));
  return {
    ok: blockingErrors.length === 0, preflightScore, blockingErrors, warnings,
    coverage: { type1Total: type1Decisions.length, type1Resolved, type1EarsCovered, type1GwtCovered, type1NegativeGwtCovered, earsValidCount, earsTotalCount: earsReqs.length, unverifiedType1Assumptions, groundedFactCount, vacuousGwtCount },
  };
}

/**
 * Compiles Q&A decisions, pre-resolved facts, Non-Goals, EARS clauses, Pre-Mortem mitigations,
 * non-vacuous GWT criteria, and 6-pass preflight validation into a KV-cache-friendly
 * Expanded Mission Specification & Contract Sign-Off Card.
 */
export function compileExpandedPrompt(session: InterviewSession): ExpandedMissionSpec {
  const clarity = computeClarityScore(session);
  const active = activeNodesOf(session);
  const conflicts = detectDecisionConflicts(session);
  const depth: GrillDepth = session.depth ?? (clarity.unresolvedType1Count > 0 ? "deep_adversarial" : "standard_tree");

  const decisionMatrix = active.map((node, idx) => {
    const rec = node.options[node.recommendedIndex] ?? node.options[0];
    const selected = sanitizeBulletText(node.selectedOption || rec?.label || "Unresolved");
    const rationale = sanitizeBulletText(node.rationale || rec?.rationale || "Pending explicit decision");
    return {
      decisionId: `D${idx + 1}`,
      nodeId: node.id,
      level: node.level,
      category: sanitizeBulletText(node.category),
      decisionType: inferDecisionType(node),
      question: sanitizeBulletText(node.question),
      selected,
      rationale,
    };
  });

  const sb = sanitizeBulletText;
  const facts = session.preResolvedFacts ?? [];
  const nonGoals = (session.nonGoals?.length ? session.nonGoals : [DEFAULT_FALLBACK_NON_GOAL]).map(sb);
  const assumptions = session.assumptions ?? [], preMortem = session.preMortemRisks ?? [];
  const fmtNode = (n: DesignTreeNode) => `${sb(n.category)}: ${sb(n.selectedOption || n.options[n.recommendedIndex]?.label || "TBD")}`;
  const boundaries = active.filter((n) => n.level === 1 || n.level === 3).map(fmtNode);
  const invariants = active.filter((n) => n.level === 2 || n.level === 4).map(fmtNode);
  const earsRequirements = compileEarsRequirements(session);
  const acceptanceCriteria: AcceptanceCriterion[] = session.acceptanceCriteria?.length
    ? session.acceptanceCriteria : lowerEarsToAcceptanceCriteria(earsRequirements, facts);
  const verifierRubric = [
    `Verify Clarity Gate: ${clarity.score}/100 (Type-1 unresolved=${clarity.unresolvedType1Count}, conflicts=${conflicts.length})`,
    ...decisionMatrix.filter((d) => d.decisionType === "type1").map((d) => `[Type-1 Contract ${d.decisionId}] Enforce "${d.selected}" (${d.category})`),
    ...nonGoals.map((ng) => `[Non-Goal Guard] Confirm diff does not violate: ${ng}`),
    ...preMortem.map((r) => `[Pre-Mortem Check] ${sb(r.verificationCheck || r.mitigation)}`),
  ];
  const draftSpec: ExpandedMissionSpec = {
    topic: session.topic, clarifiedGoal: session.goal || session.topic, clarity, depth, preResolvedFacts: facts,
    decisionMatrix, invariants, boundaries, nonGoals, assumptions, preMortem, earsRequirements, acceptanceCriteria, verifierRubric, conflicts,
    validation: { ok: true, preflightScore: 100, blockingErrors: [], warnings: [], coverage: { type1Total: 0, type1Resolved: 0, type1EarsCovered: 0, type1GwtCovered: 0, type1NegativeGwtCovered: 0, earsValidCount: 0, earsTotalCount: 0, unverifiedType1Assumptions: 0, groundedFactCount: facts.length, vacuousGwtCount: 0 } },
    markdown: "", signOffRequired: false,
  };
  const validation = validateExpandedSpec(draftSpec, session);
  const signOffRequired = !validation.ok || !clarity.readyForExecution || clarity.unresolvedType1Count > 0 || conflicts.length > 0;
  const md: string[] = [
    `# Expanded Mission Spec — ${sb(session.topic)}`, "",
    `- **Clarified Goal**: ${sb(session.goal || session.topic)}`,
    `- **Clarity Score**: **${clarity.score}/100** | **Depth**: \`${depth}\` | **Ready**: \`${clarity.readyForExecution}\``,
    `- **Preflight Validation**: \`${validation.ok ? "PASS" : "BLOCKED"}\` (**${validation.preflightScore}/100**, errors=${validation.blockingErrors.length}, warnings=${validation.warnings.length})`, "",
    "## 1. Grounded Codebase Facts (Pre-Resolved)",
    ...(facts.length ? facts.map((f) => `- \`${sb(f.slot)}\`: ${sb(f.value)} *(${sb(f.source)})*`) : ["- None recorded; populate via codebase/trail scan before branching."]), "",
    "## 2. Decision Matrix (`D1..Dn`)", "| ID | Door | Category | Selected Contract | Rationale |", "| --- | --- | --- | --- | --- |",
    ...decisionMatrix.map((d) => `| ${d.decisionId} | ${d.decisionType} | ${d.category} | ${d.selected} | ${d.rationale} |`), "",
    "## 3. Non-Goals & Constraints", ...nonGoals.map((ng) => `- ${ng}`), "",
    "## 4. EARS Requirements (`E1..En`)",
    ...(earsRequirements.length ? earsRequirements.map((r) => `- **${r.id}** [\`${r.sourceId}\` / \`${r.pattern}\`]: ${r.clause}`) : ["- No EARS requirements compiled."]), "",
    "## 5. Pre-Mortem Mitigations & Given/When/Then ACs",
    ...(preMortem.length ? preMortem.map((r) => `- **[${r.likelihood}/${r.impact}] ${sb(r.failureMode)}**: ${sb(r.mitigation)}`) : ["- Verify deterministic failure handling, rollback safety, and boundary assertions."]),
    ...acceptanceCriteria.map((ac) => `- **GWT**: Given ${sb(ac.given)} | When ${sb(ac.when)} | Then ${sb(ac.then)}`), "",
    "## 6. Critic / Checker Verification Rubric", ...verifierRubric.map((v) => `- [ ] ${v}`), "",
  ];
  return { ...draftSpec, validation, markdown: md.join("\n"), signOffRequired, cacheEnvelope: compilePromptCacheEnvelope(session) };
}

// ---------------------------------------------------------------------------
// C59 Lane P: Compaction-Safe Checkpoint, Event Sourcing & Rehydration Brief
// ---------------------------------------------------------------------------

const CHECKPOINT_SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_CANONICAL_DEPTH = 64;

const ALLOWED_CHECKPOINT_KEYS = new Set([
  "schemaVersion",
  "revision",
  "sessionKey",
  "checksum",
  "compactionCount",
  "session",
  "savedAt",
]);

const ALLOWED_SESSION_KEYS = new Set([
  "id",
  "topic",
  "createdAt",
  "updatedAt",
  "nodes",
  "status",
  "currentQuestionIndex",
  "goal",
  "depth",
  "preResolvedFacts",
  "assumptions",
  "nonGoals",
  "preMortemRisks",
  "acceptanceCriteria",
  "clarity",
  "supersededAnswers",
  "revision",
  "compactionCount",
]);

const ALLOWED_NODE_KEYS = new Set([
  "id",
  "parentId",
  "level",
  "category",
  "question",
  "background",
  "options",
  "recommendedIndex",
  "selectedOption",
  "rationale",
  "answeredAt",
  "decisionType",
  "triggerOption",
  "informationGain",
  "evidenceRefs",
  "failureSeverityScore",
  "pruned",
  "prunedReason",
]);

const ALLOWED_OPTION_KEYS = new Set([
  "label",
  "description",
  "recommended",
  "rationale",
  "gains",
  "givesUp",
  "reversibility",
]);

const ALLOWED_FACT_KEYS = new Set(["slot", "value", "source", "confidence"]);
const ALLOWED_ASSUMPTION_KEYS = new Set([
  "id",
  "statement",
  "decisionType",
  "source",
  "verified",
  "epistemicStatus",
]);
const ALLOWED_PREMORTEM_KEYS = new Set([
  "failureMode",
  "likelihood",
  "impact",
  "mitigation",
  "verificationCheck",
]);
const ALLOWED_AC_KEYS = new Set([
  "given",
  "when",
  "then",
  "sourceId",
  "earsId",
  "verificationCheck",
]);
const ALLOWED_SUPERSEDED_KEYS = new Set(["nodeId", "previousOption", "revisedAt"]);
const ALLOWED_CLARITY_AXES_KEYS = new Set([
  "goal",
  "boundaries",
  "edgeCases",
  "nonGoals",
  "verification",
]);
const ALLOWED_CLARITY_KEYS = new Set([
  "score",
  "readyForExecution",
  "axes",
  "unresolvedType1Count",
  "unresolvedType2Count",
  "totalActiveCount",
  "answeredCount",
  "prunedCount",
  "remainingDimensions",
]);

const VALID_DEPTHS = new Set<GrillDepth>(["skip", "fast_confirm", "standard_tree", "deep_adversarial"]);
const VALID_SESSION_STATUS = new Set(["in_progress", "completed", "cancelled"]);
const VALID_RISK_LEVELS = new Set(["high", "med", "low"]);
const VALID_ASSUMPTION_SOURCES = new Set(["repo", "user", "default"]);
const VALID_EPISTEMIC_STATUS = new Set<EpistemicStatus>(["verified", "indeterminate", "falsified"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return `Unexpected ${label} key: ${key}`;
    }
  }
  return null;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function canonicalizeJsonInner(value: unknown, depth: number, seen: Set<object>): string {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new RangeError(`canonicalizeJson: max nesting depth (${MAX_CANONICAL_DEPTH}) exceeded`);
  }
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "string") return JSON.stringify(value);
  if (t === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (t !== "object") return "null";

  const obj = value as object;
  if (seen.has(obj)) {
    throw new TypeError("canonicalizeJson: circular reference detected");
  }
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const parts = obj.map((item) =>
        item === undefined ? "null" : canonicalizeJsonInner(item, depth + 1, seen)
      );
      return `[${parts.join(",")}]`;
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    const parts: string[] = [];
    for (const k of keys) {
      const v = rec[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalizeJsonInner(v, depth + 1, seen)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Pure deterministic key-sorted JSON serializer for checksum stability and cache-safe output.
 */
export function canonicalizeJson(value: unknown): string {
  return canonicalizeJsonInner(value, 0, new Set<object>());
}

function computeCheckpointChecksum(payload: {
  schemaVersion: 1;
  revision: number;
  sessionKey: string;
  compactionCount: number;
  session: InterviewSession;
  savedAt: string;
}): string {
  return crypto.createHash("sha256").update(canonicalizeJson(payload), "utf8").digest("hex");
}

function validateOptionItemRecord(raw: unknown): string | null {
  if (!isPlainRecord(raw)) return "OptionItem must be a plain object";
  const keyErr = hasOnlyAllowedKeys(raw, ALLOWED_OPTION_KEYS, "OptionItem");
  if (keyErr) return keyErr;
  if (typeof raw.label !== "string" || typeof raw.description !== "string") {
    return "OptionItem requires string label and description";
  }
  if (raw.recommended !== undefined && typeof raw.recommended !== "boolean") return "OptionItem.recommended must be boolean";
  if (raw.rationale !== undefined && typeof raw.rationale !== "string") return "OptionItem.rationale must be string";
  if (raw.gains !== undefined && typeof raw.gains !== "string") return "OptionItem.gains must be string";
  if (raw.givesUp !== undefined && typeof raw.givesUp !== "string") return "OptionItem.givesUp must be string";
  if (raw.reversibility !== undefined && raw.reversibility !== "type1" && raw.reversibility !== "type2") {
    return "OptionItem.reversibility must be type1 or type2";
  }
  return null;
}

function validateDesignTreeNodeRecord(raw: unknown): string | null {
  if (!isPlainRecord(raw)) return "DesignTreeNode must be a plain object";
  const keyErr = hasOnlyAllowedKeys(raw, ALLOWED_NODE_KEYS, "DesignTreeNode");
  if (keyErr) return keyErr;
  if (typeof raw.id !== "string" || !raw.id.trim()) return "DesignTreeNode.id must be non-empty string";
  if (raw.level !== 1 && raw.level !== 2 && raw.level !== 3 && raw.level !== 4) {
    return "DesignTreeNode.level must be 1..4";
  }
  if (typeof raw.category !== "string" || typeof raw.question !== "string") {
    return "DesignTreeNode requires string category and question";
  }
  if (!Array.isArray(raw.options)) return "DesignTreeNode.options must be array";
  for (const opt of raw.options) {
    const optErr = validateOptionItemRecord(opt);
    if (optErr) return optErr;
  }
  if (!isNonNegativeInt(raw.recommendedIndex)) return "DesignTreeNode.recommendedIndex must be non-negative int";
  if (raw.parentId !== undefined && typeof raw.parentId !== "string") return "DesignTreeNode.parentId must be string";
  if (raw.background !== undefined && typeof raw.background !== "string") return "DesignTreeNode.background must be string";
  if (raw.selectedOption !== undefined && typeof raw.selectedOption !== "string") return "DesignTreeNode.selectedOption must be string";
  if (raw.rationale !== undefined && typeof raw.rationale !== "string") return "DesignTreeNode.rationale must be string";
  if (raw.answeredAt !== undefined && typeof raw.answeredAt !== "string") return "DesignTreeNode.answeredAt must be string";
  if (raw.decisionType !== undefined && raw.decisionType !== "type1" && raw.decisionType !== "type2") {
    return "DesignTreeNode.decisionType must be type1 or type2";
  }
  if (raw.triggerOption !== undefined && typeof raw.triggerOption !== "string") return "DesignTreeNode.triggerOption must be string";
  if (raw.informationGain !== undefined && (typeof raw.informationGain !== "number" || !Number.isFinite(raw.informationGain))) {
    return "DesignTreeNode.informationGain must be finite number";
  }
  if (raw.evidenceRefs !== undefined && !isStringArray(raw.evidenceRefs)) return "DesignTreeNode.evidenceRefs must be string[]";
  if (
    raw.failureSeverityScore !== undefined &&
    (typeof raw.failureSeverityScore !== "number" || !Number.isFinite(raw.failureSeverityScore))
  ) {
    return "DesignTreeNode.failureSeverityScore must be finite number";
  }
  if (raw.pruned !== undefined && typeof raw.pruned !== "boolean") return "DesignTreeNode.pruned must be boolean";
  if (raw.prunedReason !== undefined && typeof raw.prunedReason !== "string") return "DesignTreeNode.prunedReason must be string";
  return null;
}

function validateInterviewSessionRecord(raw: unknown): { ok: true; session: InterviewSession } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) return { ok: false, error: "InterviewSession must be a plain object" };
  const keyErr = hasOnlyAllowedKeys(raw, ALLOWED_SESSION_KEYS, "InterviewSession");
  if (keyErr) return { ok: false, error: keyErr };

  if (typeof raw.id !== "string" || !raw.id.trim()) return { ok: false, error: "InterviewSession.id must be non-empty string" };
  if (typeof raw.topic !== "string") return { ok: false, error: "InterviewSession.topic must be string" };
  if (typeof raw.createdAt !== "string" || typeof raw.updatedAt !== "string") {
    return { ok: false, error: "InterviewSession requires string createdAt/updatedAt" };
  }
  if (typeof raw.status !== "string" || !VALID_SESSION_STATUS.has(raw.status)) {
    return { ok: false, error: "InterviewSession.status invalid" };
  }
  if (!isNonNegativeInt(raw.currentQuestionIndex)) {
    return { ok: false, error: "InterviewSession.currentQuestionIndex must be non-negative int" };
  }
  if (!Array.isArray(raw.nodes)) return { ok: false, error: "InterviewSession.nodes must be array" };
  for (const node of raw.nodes) {
    const nErr = validateDesignTreeNodeRecord(node);
    if (nErr) return { ok: false, error: nErr };
  }
  if (raw.goal !== undefined && typeof raw.goal !== "string") return { ok: false, error: "InterviewSession.goal must be string" };
  if (raw.depth !== undefined && (typeof raw.depth !== "string" || !VALID_DEPTHS.has(raw.depth as GrillDepth))) {
    return { ok: false, error: "InterviewSession.depth invalid" };
  }
  if (raw.preResolvedFacts !== undefined) {
    if (!Array.isArray(raw.preResolvedFacts)) return { ok: false, error: "preResolvedFacts must be array" };
    for (const f of raw.preResolvedFacts) {
      if (!isPlainRecord(f)) return { ok: false, error: "PreResolvedFact must be plain object" };
      const fkErr = hasOnlyAllowedKeys(f, ALLOWED_FACT_KEYS, "PreResolvedFact");
      if (fkErr) return { ok: false, error: fkErr };
      if (typeof f.slot !== "string" || typeof f.value !== "string" || typeof f.source !== "string") {
        return { ok: false, error: "PreResolvedFact requires string slot/value/source" };
      }
      if (f.confidence !== undefined && (typeof f.confidence !== "number" || !Number.isFinite(f.confidence))) {
        return { ok: false, error: "PreResolvedFact.confidence must be finite number" };
      }
    }
  }
  if (raw.assumptions !== undefined) {
    if (!Array.isArray(raw.assumptions)) return { ok: false, error: "assumptions must be array" };
    for (const a of raw.assumptions) {
      if (!isPlainRecord(a)) return { ok: false, error: "AssumptionRecord must be plain object" };
      const akErr = hasOnlyAllowedKeys(a, ALLOWED_ASSUMPTION_KEYS, "AssumptionRecord");
      if (akErr) return { ok: false, error: akErr };
      if (typeof a.id !== "string" || typeof a.statement !== "string" || typeof a.verified !== "boolean") {
        return { ok: false, error: "AssumptionRecord requires string id/statement and boolean verified" };
      }
      if (a.decisionType !== "type1" && a.decisionType !== "type2") {
        return { ok: false, error: "AssumptionRecord.decisionType invalid" };
      }
      if (typeof a.source !== "string" || !VALID_ASSUMPTION_SOURCES.has(a.source)) {
        return { ok: false, error: "AssumptionRecord.source invalid" };
      }
      if (
        a.epistemicStatus !== undefined &&
        (typeof a.epistemicStatus !== "string" || !VALID_EPISTEMIC_STATUS.has(a.epistemicStatus as EpistemicStatus))
      ) {
        return { ok: false, error: "AssumptionRecord.epistemicStatus invalid" };
      }
    }
  }
  if (raw.nonGoals !== undefined && !isStringArray(raw.nonGoals)) {
    return { ok: false, error: "nonGoals must be string[]" };
  }
  if (raw.preMortemRisks !== undefined) {
    if (!Array.isArray(raw.preMortemRisks)) return { ok: false, error: "preMortemRisks must be array" };
    for (const pm of raw.preMortemRisks) {
      if (!isPlainRecord(pm)) return { ok: false, error: "PreMortemRisk must be plain object" };
      const pmkErr = hasOnlyAllowedKeys(pm, ALLOWED_PREMORTEM_KEYS, "PreMortemRisk");
      if (pmkErr) return { ok: false, error: pmkErr };
      if (typeof pm.failureMode !== "string" || typeof pm.mitigation !== "string") {
        return { ok: false, error: "PreMortemRisk requires string failureMode/mitigation" };
      }
      if (
        typeof pm.likelihood !== "string" ||
        !VALID_RISK_LEVELS.has(pm.likelihood) ||
        typeof pm.impact !== "string" ||
        !VALID_RISK_LEVELS.has(pm.impact)
      ) {
        return { ok: false, error: "PreMortemRisk likelihood/impact invalid" };
      }
      if (pm.verificationCheck !== undefined && typeof pm.verificationCheck !== "string") {
        return { ok: false, error: "PreMortemRisk.verificationCheck must be string" };
      }
    }
  }
  if (raw.acceptanceCriteria !== undefined) {
    if (!Array.isArray(raw.acceptanceCriteria)) return { ok: false, error: "acceptanceCriteria must be array" };
    for (const ac of raw.acceptanceCriteria) {
      if (!isPlainRecord(ac)) return { ok: false, error: "AcceptanceCriterion must be plain object" };
      const ackErr = hasOnlyAllowedKeys(ac, ALLOWED_AC_KEYS, "AcceptanceCriterion");
      if (ackErr) return { ok: false, error: ackErr };
      if (typeof ac.given !== "string" || typeof ac.when !== "string" || typeof ac.then !== "string") {
        return { ok: false, error: "AcceptanceCriterion requires string given/when/then" };
      }
      if (ac.sourceId !== undefined && typeof ac.sourceId !== "string") return { ok: false, error: "AcceptanceCriterion.sourceId must be string" };
      if (ac.earsId !== undefined && typeof ac.earsId !== "string") return { ok: false, error: "AcceptanceCriterion.earsId must be string" };
      if (ac.verificationCheck !== undefined && typeof ac.verificationCheck !== "string") {
        return { ok: false, error: "AcceptanceCriterion.verificationCheck must be string" };
      }
    }
  }
  if (raw.supersededAnswers !== undefined) {
    if (!Array.isArray(raw.supersededAnswers)) return { ok: false, error: "supersededAnswers must be array" };
    for (const sa of raw.supersededAnswers) {
      if (!isPlainRecord(sa)) return { ok: false, error: "SupersededAnswer must be plain object" };
      const sakErr = hasOnlyAllowedKeys(sa, ALLOWED_SUPERSEDED_KEYS, "SupersededAnswer");
      if (sakErr) return { ok: false, error: sakErr };
      if (typeof sa.nodeId !== "string" || typeof sa.previousOption !== "string" || typeof sa.revisedAt !== "string") {
        return { ok: false, error: "SupersededAnswer requires string nodeId/previousOption/revisedAt" };
      }
    }
  }
  if (raw.clarity !== undefined) {
    if (!isPlainRecord(raw.clarity)) return { ok: false, error: "clarity must be plain object" };
    const ckErr = hasOnlyAllowedKeys(raw.clarity, ALLOWED_CLARITY_KEYS, "ClarityBreakdown");
    if (ckErr) return { ok: false, error: ckErr };
    if (
      typeof raw.clarity.score !== "number" ||
      !Number.isFinite(raw.clarity.score) ||
      typeof raw.clarity.readyForExecution !== "boolean" ||
      !isPlainRecord(raw.clarity.axes)
    ) {
      return { ok: false, error: "clarity fields invalid" };
    }
    const axErr = hasOnlyAllowedKeys(raw.clarity.axes, ALLOWED_CLARITY_AXES_KEYS, "ClarityAxes");
    if (axErr) return { ok: false, error: axErr };
    for (const ax of ALLOWED_CLARITY_AXES_KEYS) {
      const v = raw.clarity.axes[ax];
      if (typeof v !== "number" || !Number.isFinite(v)) return { ok: false, error: `ClarityAxes.${ax} invalid` };
    }
    for (const cField of [
      "unresolvedType1Count",
      "unresolvedType2Count",
      "totalActiveCount",
      "answeredCount",
      "prunedCount",
    ]) {
      if (!isNonNegativeInt(raw.clarity[cField])) return { ok: false, error: `ClarityBreakdown.${cField} invalid` };
    }
    if (!isStringArray(raw.clarity.remainingDimensions)) {
      return { ok: false, error: "ClarityBreakdown.remainingDimensions must be string[]" };
    }
  }
  if (raw.revision !== undefined && !isNonNegativeInt(raw.revision)) {
    return { ok: false, error: "InterviewSession.revision must be non-negative int" };
  }
  if (raw.compactionCount !== undefined && !isNonNegativeInt(raw.compactionCount)) {
    return { ok: false, error: "InterviewSession.compactionCount must be non-negative int" };
  }

  return { ok: true, session: JSON.parse(canonicalizeJson(raw)) as InterviewSession };
}

/**
 * Serializes an InterviewSession into a canonical key-sorted v1 GrillSessionCheckpoint
 * protected by an integrity SHA-256 checksum.
 */
export function serializeInterviewCheckpoint(
  session: InterviewSession,
  meta?: {
    revision?: number;
    sessionKey?: string;
    compactionCount?: number;
    savedAt?: string;
  }
): string {
  const cloned = JSON.parse(canonicalizeJson(session)) as InterviewSession;
  const revision = isNonNegativeInt(meta?.revision)
    ? meta.revision
    : isNonNegativeInt(cloned.revision)
      ? cloned.revision
      : 1;
  const sessionKey = (meta?.sessionKey || cloned.id || "grill-session").trim();
  const compactionCount = isNonNegativeInt(meta?.compactionCount)
    ? meta.compactionCount
    : isNonNegativeInt(cloned.compactionCount)
      ? cloned.compactionCount
      : 0;
  const savedAt = typeof meta?.savedAt === "string" ? meta.savedAt : new Date().toISOString();

  const body = {
    schemaVersion: 1 as const,
    revision,
    sessionKey,
    compactionCount,
    session: cloned,
    savedAt,
  };
  const checksum = computeCheckpointChecksum(body);
  const checkpoint: GrillSessionCheckpoint = {
    ...body,
    checksum,
  };
  return canonicalizeJson(checkpoint);
}

/**
 * Versioned upcaster & fail-closed validator (`v0` bare InterviewSession -> `v1` GrillSessionCheckpoint).
 */
export function migrateCheckpoint(raw: unknown): CheckpointDeserializationResult {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: "Checkpoint must be a plain JSON object" };
  }

  // Legacy v0 bare InterviewSession upcaster
  if (!("schemaVersion" in raw)) {
    const validated = validateInterviewSessionRecord(raw);
    if (!validated.ok) {
      return { ok: false, error: `Invalid v0 InterviewSession: ${validated.error}` };
    }
    const s = validated.session;
    const revision = isNonNegativeInt(s.revision) ? s.revision : 1;
    const compactionCount = isNonNegativeInt(s.compactionCount) ? s.compactionCount : 0;
    const savedAt = s.updatedAt || s.createdAt || "";
    const body = {
      schemaVersion: 1 as const,
      revision,
      sessionKey: s.id,
      compactionCount,
      session: s,
      savedAt,
    };
    const checksum = computeCheckpointChecksum(body);
    return {
      ok: true,
      checkpoint: { ...body, checksum },
      migratedFrom: 0,
    };
  }

  if (raw.schemaVersion !== 1) {
    return { ok: false, error: `Unsupported checkpoint schemaVersion: ${String(raw.schemaVersion)}` };
  }

  const keyErr = hasOnlyAllowedKeys(raw, ALLOWED_CHECKPOINT_KEYS, "GrillSessionCheckpoint");
  if (keyErr) return { ok: false, error: keyErr };

  if (!isNonNegativeInt(raw.revision)) {
    return { ok: false, error: "Checkpoint revision must be a non-negative integer" };
  }
  if (typeof raw.sessionKey !== "string" || !raw.sessionKey.trim()) {
    return { ok: false, error: "Checkpoint sessionKey must be a non-empty string" };
  }
  if (!isNonNegativeInt(raw.compactionCount)) {
    return { ok: false, error: "Checkpoint compactionCount must be a non-negative integer" };
  }
  if (typeof raw.savedAt !== "string") {
    return { ok: false, error: "Checkpoint savedAt must be a string" };
  }
  if (typeof raw.checksum !== "string" || !CHECKPOINT_SHA256_HEX_RE.test(raw.checksum)) {
    return { ok: false, error: "Checkpoint checksum must be a 64-char lowercase SHA-256 hex digest" };
  }

  const sessionRes = validateInterviewSessionRecord(raw.session);
  if (!sessionRes.ok) {
    return { ok: false, error: `Invalid checkpoint session: ${sessionRes.error}` };
  }

  const expected = computeCheckpointChecksum({
    schemaVersion: 1,
    revision: raw.revision,
    sessionKey: raw.sessionKey,
    compactionCount: raw.compactionCount,
    session: sessionRes.session,
    savedAt: raw.savedAt,
  });

  const gotBuf = Buffer.from(raw.checksum, "hex");
  const expBuf = Buffer.from(expected, "hex");
  if (gotBuf.length !== expBuf.length || !crypto.timingSafeEqual(gotBuf, expBuf)) {
    return { ok: false, error: "Checkpoint checksum mismatch (tampered or corrupted payload)" };
  }

  return {
    ok: true,
    checkpoint: {
      schemaVersion: 1,
      revision: raw.revision,
      sessionKey: raw.sessionKey,
      checksum: raw.checksum,
      compactionCount: raw.compactionCount,
      session: sessionRes.session,
      savedAt: raw.savedAt,
    },
  };
}

/**
 * Parses and validates a serialized GrillSessionCheckpoint (fail-closed on malformed JSON,
 * unknown fields, unsupported version, or 1-byte checksum mismatch).
 */
export function deserializeInterviewCheckpoint(raw: string | unknown): CheckpointDeserializationResult {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: false, error: "Checkpoint payload is empty" };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch (err: any) {
      return { ok: false, error: `Invalid checkpoint JSON: ${err?.message || String(err)}` };
    }
  }
  return migrateCheckpoint(parsed);
}

/**
 * Validates a decoded WAL JSONL record as a typed GrillEvent.
 */
export function validateGrillEvent(raw: unknown): { ok: true; event: GrillEvent } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) return { ok: false, error: "GrillEvent must be plain object" };
  if (typeof raw.type !== "string") return { ok: false, error: "GrillEvent.type must be string" };
  if (!isNonNegativeInt(raw.revision)) return { ok: false, error: "GrillEvent.revision must be non-negative int" };
  if (typeof raw.timestamp !== "string") return { ok: false, error: "GrillEvent.timestamp must be string" };
  if (raw.sessionKey !== undefined && typeof raw.sessionKey !== "string") {
    return { ok: false, error: "GrillEvent.sessionKey must be string" };
  }

  switch (raw.type) {
    case "SessionStarted": {
      const sr = validateInterviewSessionRecord(raw.session);
      if (!sr.ok) return { ok: false, error: sr.error };
      return {
        ok: true,
        event: {
          type: "SessionStarted",
          revision: raw.revision,
          timestamp: raw.timestamp,
          sessionKey: raw.sessionKey,
          session: sr.session,
        },
      };
    }
    case "NodeAdded": {
      const nr = validateDesignTreeNodeRecord(raw.node);
      if (nr) return { ok: false, error: nr };
      return {
        ok: true,
        event: {
          type: "NodeAdded",
          revision: raw.revision,
          timestamp: raw.timestamp,
          sessionKey: raw.sessionKey,
          node: JSON.parse(canonicalizeJson(raw.node)) as DesignTreeNode,
        },
      };
    }
    case "AnswerRecorded": {
      if (typeof raw.nodeId !== "string" || typeof raw.selectedOption !== "string") {
        return { ok: false, error: "AnswerRecorded requires string nodeId and selectedOption" };
      }
      if (raw.rationale !== undefined && typeof raw.rationale !== "string") {
        return { ok: false, error: "AnswerRecorded.rationale must be string" };
      }
      return {
        ok: true,
        event: {
          type: "AnswerRecorded",
          revision: raw.revision,
          timestamp: raw.timestamp,
          sessionKey: raw.sessionKey,
          nodeId: raw.nodeId,
          selectedOption: raw.selectedOption,
          rationale: raw.rationale,
        },
      };
    }
    case "AnswerRevised": {
      if (typeof raw.nodeId !== "string" || typeof raw.newOption !== "string") {
        return { ok: false, error: "AnswerRevised requires string nodeId and newOption" };
      }
      if (raw.rationale !== undefined && typeof raw.rationale !== "string") {
        return { ok: false, error: "AnswerRevised.rationale must be string" };
      }
      if (raw.previousOption !== undefined && typeof raw.previousOption !== "string") {
        return { ok: false, error: "AnswerRevised.previousOption must be string" };
      }
      return {
        ok: true,
        event: {
          type: "AnswerRevised",
          revision: raw.revision,
          timestamp: raw.timestamp,
          sessionKey: raw.sessionKey,
          nodeId: raw.nodeId,
          newOption: raw.newOption,
          rationale: raw.rationale,
          previousOption: raw.previousOption,
        },
      };
    }
    case "Type2DefaultsAccepted": {
      if (raw.acceptedIds !== undefined && !isStringArray(raw.acceptedIds)) {
        return { ok: false, error: "Type2DefaultsAccepted.acceptedIds must be string[]" };
      }
      return {
        ok: true,
        event: {
          type: "Type2DefaultsAccepted",
          revision: raw.revision,
          timestamp: raw.timestamp,
          sessionKey: raw.sessionKey,
          acceptedIds: raw.acceptedIds,
        },
      };
    }
    case "ContextSynthesized": {
      if (raw.contextPath !== undefined && typeof raw.contextPath !== "string") {
        return { ok: false, error: "ContextSynthesized.contextPath must be string" };
      }
      return {
        ok: true,
        event: {
          type: "ContextSynthesized",
          revision: raw.revision,
          timestamp: raw.timestamp,
          sessionKey: raw.sessionKey,
          contextPath: raw.contextPath,
        },
      };
    }
    case "SessionCompacted": {
      if (raw.compactionCount !== undefined && !isNonNegativeInt(raw.compactionCount)) {
        return { ok: false, error: "SessionCompacted.compactionCount must be non-negative int" };
      }
      return {
        ok: true,
        event: {
          type: "SessionCompacted",
          revision: raw.revision,
          timestamp: raw.timestamp,
          sessionKey: raw.sessionKey,
          compactionCount: raw.compactionCount,
        },
      };
    }
    default:
      return { ok: false, error: `Unknown GrillEvent type: ${raw.type}` };
  }
}

/**
 * Pure deterministic reducer applying a GrillEvent to an InterviewSession (used for WAL tail replay).
 */
export function applyGrillEvent(session: InterviewSession | null, event: GrillEvent): InterviewSession | null {
  if (event.type === "SessionStarted") {
    const started = JSON.parse(canonicalizeJson(event.session)) as InterviewSession;
    started.revision = event.revision;
    if (event.timestamp) started.updatedAt = event.timestamp;
    return started;
  }
  if (!session) return null;

  const next = JSON.parse(canonicalizeJson(session)) as InterviewSession;
  switch (event.type) {
    case "NodeAdded": {
      const exists = next.nodes.some((n) => n.id === event.node.id);
      if (!exists) {
        next.nodes.push(JSON.parse(canonicalizeJson(event.node)) as DesignTreeNode);
      }
      next.clarity = computeClarityScore(next);
      break;
    }
    case "AnswerRecorded": {
      recordAnswer(next, event.nodeId, event.selectedOption, event.rationale);
      const target = next.nodes.find((n) => n.id === event.nodeId);
      if (target && event.timestamp) target.answeredAt = event.timestamp;
      break;
    }
    case "AnswerRevised": {
      reviseAnswer(next, event.nodeId, event.newOption, event.rationale);
      const target = next.nodes.find((n) => n.id === event.nodeId);
      if (target && event.timestamp) target.answeredAt = event.timestamp;
      if (next.supersededAnswers && next.supersededAnswers.length > 0 && event.timestamp) {
        next.supersededAnswers[next.supersededAnswers.length - 1].revisedAt = event.timestamp;
      }
      break;
    }
    case "Type2DefaultsAccepted": {
      acceptRemainingType2Defaults(next);
      break;
    }
    case "ContextSynthesized": {
      break;
    }
    case "SessionCompacted": {
      next.compactionCount =
        event.compactionCount !== undefined ? event.compactionCount : (next.compactionCount ?? 0) + 1;
      break;
    }
  }
  next.revision = event.revision;
  if (event.timestamp) next.updatedAt = event.timestamp;
  return next;
}

/**
 * Emits a compact, deterministic, timestamp-free, injection-sanitized Markdown rehydration brief
 * containing predictive-sufficiency state for `/compact` boundary handoff.
 * Byte-identical for a given `(session, revision, compactionCount)` to preserve KV prompt-cache stability.
 */
export function buildCompactionRehydrationBrief(
  session: InterviewSession,
  opts?: { revision?: number; compactionCount?: number; maxChars?: number; maxTokens?: number; profile?: TokenEstimatorProfile }
): string {
  const clarity = computeClarityScore(session), maxChars = Math.max(400, Math.floor(opts?.maxChars ?? 4000));
  const hdr = ["## Grill Session Rehydration Brief", sessionMetaLine(session, clarity.score, opts?.revision, opts?.compactionCount), `- **Goal**: ${ct(session.goal || session.topic)}`];
  const t1: string[] = [], t2: string[] = [];
  activeNodesOf(session).forEach((n, i) => {
    if (!n.selectedOption) return;
    const rat = ct(n.rationale);
    (inferDecisionType(n) === "type1" ? t1 : t2).push(`- **D${i + 1}** (\`${sanitizeBulletText(n.id)}\`, ${ct(n.category)}): **${ct(n.selectedOption)}**${rat ? ` — ${rat}` : ""}`);
  });
  const byId = new Map(session.nodes.map((n) => [n.id, n]));
  const sup = (session.supersededAnswers ?? []).map((e) => {
    const cur = byId.get(e.nodeId)?.selectedOption;
    return `- **${ct(e.nodeId)}**: rejected \`${ct(e.previousOption)}\` -> **DO NOT REVERT** (active: **${cur ? ct(cur) : "pending"}**)`;
  });
  const ngs = (session.nonGoals ?? []).map(ct).filter(Boolean).map((x) => `- ${x}`);
  const risks = (session.preMortemRisks ?? []).map((r) => `- [${r.likelihood}/${r.impact}] ${ct(r.failureMode)} -> ${ct(r.mitigation)}`);
  const nq = getNextPendingQuestion(session);
  const nqLines = nq
    ? [
        `- **${ct(nq.id)}** [${inferDecisionType(nq)} | L${nq.level} | ${ct(nq.category)}]: ${ct(nq.question)}`,
        ...nq.options.map((o, i) => `  - ${String.fromCharCode(65 + i)}: **${ct(o.label)}**${i === nq.recommendedIndex ? " [Recommended]" : ""} — ${ct(o.description)}`),
      ]
    : ["- None pending; ready for `expand_prompt` or `synthesize_context`."];
  const secs: Array<{ tier: 0 | 1 | 2; h: string; l: string[]; on: boolean }> = [
    { tier: 0, h: "### Resolved Type-1 Decisions (`D1..Dn`)", l: t1.length ? t1 : ["- None resolved yet."], on: true },
    { tier: 2, h: "### Resolved Type-2 Decisions", l: t2, on: t2.length > 0 },
    { tier: 0, h: "### Superseded (DO NOT REVERT)", l: sup, on: sup.length > 0 },
    { tier: 1, h: "### Non-Goals", l: ngs, on: ngs.length > 0 },
    { tier: 1, h: "### Active Pre-Mortem Risks", l: risks, on: risks.length > 0 },
    { tier: 0, h: "### Next Pending Question", l: nqLines, on: true },
  ];
  const render = () => { const a = [...hdr]; for (const s of secs) if (s.on) a.push("", s.h, ...s.l); return a.join("\n"); };
  let out = render();
  if (opts?.maxTokens !== undefined) {
    const budget = Math.max(1, Math.floor(opts.maxTokens)), ev: TokenEstimateOptions = { profile: opts.profile, mode: "safe" };
    if (estimateTokens(out, ev) > budget) {
      for (const tier of [2, 1] as const) {
        for (let i = secs.length - 1; i >= 0 && estimateTokens(out, ev) > budget; i--) {
          if (!secs[i].on || secs[i].tier !== tier) continue;
          while (secs[i].l.length && estimateTokens(out, ev) > budget) {
            secs[i].l.pop();
            if (!secs[i].l.length) secs[i].on = false;
            out = render();
          }
        }
      }
      if (estimateTokens(out, ev) > budget && secs[5].l.length > 1) { secs[5].l = [secs[5].l[0]]; out = render(); }
      if (estimateTokens(out, ev) > budget) out = truncateToTokenBudget(out, budget, ev).text;
    }
  }
  if ((opts?.maxTokens === undefined || opts?.maxChars !== undefined) && out.length > maxChars) {
    out = out.slice(0, snapSurrogateSafe(out, Math.max(0, maxChars - 16))).trimEnd() + "\n...[truncated]";
  }
  return out;
}

// ---------------------------------------------------------------------------
// C59 Lane P: .trail/learnings/*.md Failure-Signature Question Bank
// ---------------------------------------------------------------------------

const FRONTMATTER_DELIMITER_RE = /^---\s*$/;
const YAML_KV_RE = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/;
const YAML_LIST_ITEM_RE = /^\s*-\s+(.*)$/;
const MD_H2_RE = /^##\s+(.+?)\s*$/;
const MD_H3_PLUS_RE = /^#{3,6}\s+/;
const LEADING_HEADING_PREFIX_RE = /^#{1,6}\s+/;
const LEADING_BULLET_PREFIX_RE = /^[-*+]\s+/;
const MULTI_SPACE_RE = /\s{2,}/g;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function sanitizeLearningItem(raw: string): string {
  let cleaned = sanitizeBulletText(raw).trim();
  cleaned = cleaned.replace(LEADING_BULLET_PREFIX_RE, "").trim();
  cleaned = cleaned.replace(LEADING_HEADING_PREFIX_RE, "").trim();
  cleaned = cleaned.replace(MULTI_SPACE_RE, " ").trim();
  return cleaned;
}

function extractSectionItems(sectionLines: string[]): string[] {
  const items: string[] = [];
  let paragraphBuf: string[] = [];

  const flushParagraph = () => {
    if (paragraphBuf.length === 0) return;
    const joined = sanitizeLearningItem(paragraphBuf.join(" "));
    if (joined) items.push(joined);
    paragraphBuf = [];
  };

  for (const rawLine of sectionLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed === "---") {
      flushParagraph();
      continue;
    }
    if (MD_H3_PLUS_RE.test(trimmed)) {
      flushParagraph();
      continue;
    }
    if (/^[-*+]\s+/.test(trimmed)) {
      flushParagraph();
      const bullet = sanitizeLearningItem(trimmed);
      if (bullet) items.push(bullet);
      continue;
    }
    // Continuation of previous bullet when indented, otherwise paragraph accumulation
    if (/^\s{2,}/.test(rawLine) && items.length > 0 && paragraphBuf.length === 0) {
      const cont = sanitizeLearningItem(trimmed);
      if (cont) {
        items[items.length - 1] = `${items[items.length - 1]} ${cont}`;
      }
      continue;
    }
    paragraphBuf.push(trimmed);
  }
  flushParagraph();
  return items;
}

/**
 * Pure parser for `.trail/learnings/*.md` documents.
 * Extracts YAML frontmatter (`id`, `title`, `date`, `scope`, `status`, `touches[]`) and
 * the three canonical sections (`## Decided`, `## Tried and ruled out`, `## Watch out`).
 * Returns `null` for inactive (`status !== "active"`) or malformed documents, and sanitizes
 * all text to prevent markdown/newline/heading injection.
 */
export function parseTrailLearningDoc(markdown: string, filePath: string): TrailLearningDoc | null {
  if (typeof markdown !== "string" || !markdown.trim()) return null;
  const normalized = markdown.includes("\r\n") ? markdown.replace(CRLF_RE, "\n") : markdown;
  const lines = normalized.split("\n");
  if (!FRONTMATTER_DELIMITER_RE.test(lines[0] || "")) return null;

  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (FRONTMATTER_DELIMITER_RE.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) return null;

  const meta: Record<string, string> = {};
  const touches: string[] = [];
  let inTouchesList = false;

  for (let i = 1; i < endIdx; i++) {
    const line = lines[i];
    if (inTouchesList) {
      const listMatch = line.match(YAML_LIST_ITEM_RE);
      if (listMatch) {
        const cleanedTouch = sanitizeLearningItem(unquoteYamlScalar(listMatch[1]));
        if (cleanedTouch) touches.push(cleanedTouch);
        continue;
      }
      if (line.trim() === "") continue;
      inTouchesList = false;
    }

    const kv = line.match(YAML_KV_RE);
    if (!kv) continue;
    const key = kv[1].trim().toLowerCase();
    const rawVal = kv[2].trim();
    if (key === "touches") {
      if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
        const inner = rawVal.slice(1, -1).trim();
        if (inner) {
          for (const part of inner.split(",")) {
            const cleanedTouch = sanitizeLearningItem(unquoteYamlScalar(part));
            if (cleanedTouch) touches.push(cleanedTouch);
          }
        }
      } else if (!rawVal) {
        inTouchesList = true;
      } else {
        const cleanedTouch = sanitizeLearningItem(unquoteYamlScalar(rawVal));
        if (cleanedTouch) touches.push(cleanedTouch);
      }
      continue;
    }
    meta[key] = sanitizeLearningItem(unquoteYamlScalar(rawVal));
  }

  const status = (meta.status || "").trim().toLowerCase();
  if (status !== "active") {
    return null;
  }

  const fileBasename = (filePath.split(/[\\/]/).pop() || filePath).trim();
  const id = meta.id || fileBasename.replace(/\.md$/i, "");
  const title = meta.title || id;
  const date = meta.date || "";
  const scope = meta.scope || "repo";

  const bodyLines = lines.slice(endIdx + 1);
  let currentSection: "decided" | "ruledOut" | "watchOut" | "other" = "other";
  const buckets: Record<"decided" | "ruledOut" | "watchOut", string[]> = {
    decided: [],
    ruledOut: [],
    watchOut: [],
  };

  for (const line of bodyLines) {
    const h2 = line.match(MD_H2_RE);
    if (h2) {
      const heading = h2[1].trim().toLowerCase();
      if (heading === "decided") currentSection = "decided";
      else if (heading === "tried and ruled out") currentSection = "ruledOut";
      else if (heading === "watch out") currentSection = "watchOut";
      else currentSection = "other";
      continue;
    }
    if (currentSection !== "other") {
      buckets[currentSection].push(line);
    }
  }

  return {
    id,
    title,
    date,
    scope,
    status: "active",
    touches,
    filePath: sanitizeLearningItem(filePath),
    fileBasename: sanitizeLearningItem(fileBasename),
    decided: extractSectionItems(buckets.decided),
    ruledOut: extractSectionItems(buckets.ruledOut),
    watchOut: extractSectionItems(buckets.watchOut),
  };
}

const RISK_BUCKET_PATTERNS: ReadonlyArray<{ bucket: FailureRiskBucket; re: RegExp }> = [
  {
    bucket: "silent-green-ci",
    re: /(?:green\s+bun|false\s+green|pass[- ]?with[- ]?no[- ]?tests|zero\s+assert|silent\s+green|ci\s+pass|0\s+test|collect[- ]only)/i,
  },
  {
    bucket: "symlink-config-drift",
    re: /(?:symlink|eloop|o_nofollow|config\s+drift|rewrites?\s+the\s+symlink|canonical\s+config|dotfile|managed\s+copy)/i,
  },
  {
    bucket: "silent-key-drop",
    re: /(?:silently?\s+drops?|unregistered\s+key|unknown\s+key|additionalproperties|schema\s+drop|strip.*key)/i,
  },
  {
    bucket: "compaction-noop",
    re: /(?:compact|rehydrat|checkpoint|session\s+loss|context\s+reset|no-?op\s+compact|occ\s+boundary)/i,
  },
  {
    bucket: "concurrency-lock",
    re: /(?:flock|lock|deadlock|race|concurrent|cas\b|stale\s+socket|worktree\s+conflict|torn\s+write|atomic)/i,
  },
  {
    bucket: "hook-loop-cap",
    re: /(?:hook\s+loop|infinite\s+loop|re-?entr|recursion|max\s+hop|budget\s+cap|dead\s+loop)/i,
  },
  {
    bucket: "write-scope-guard",
    re: /(?:write-?protected|write-?scope|budget-?guard|secret|credential|exfiltrat)/i,
  },
];

export function classifyFailureRiskBucket(text: string): FailureRiskBucket {
  for (const { bucket, re } of RISK_BUCKET_PATTERNS) {
    if (re.test(text)) return bucket;
  }
  return "general-operational";
}

function parseIsoDateMs(dateStr: string | Date | undefined): number | null {
  if (!dateStr) return null;
  if (dateStr instanceof Date) {
    const ms = dateStr.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const m = String(dateStr).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? ms : null;
}

function normalizeRelPath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").toLowerCase();
}

function pathBasename(p: string): string {
  const norm = normalizeRelPath(p);
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? norm : norm.slice(idx + 1);
}

function pathDirPrefix(p: string): string {
  const norm = normalizeRelPath(p);
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? "" : norm.slice(0, idx + 1);
}

/**
 * Scores active TrailLearningDocs against a goal and optional touched file list using
 * path-prefix/basename matching, bilingual tokenizeNormalized Jaccard similarity, and
 * exponential recency decay (180-day half-life). Pure and deterministic.
 */
export function extractFailureSignatures(
  learnings: TrailLearningDoc[],
  goal: string,
  touchedFiles: string[] = [],
  nowDate?: string | Date
): FailureSignature[] {
  const activeDocs = learnings.filter((d) => d.status.toLowerCase() === "active");
  if (activeDocs.length === 0) return [];

  let refMs = parseIsoDateMs(nowDate);
  if (refMs === null) {
    for (const d of activeDocs) {
      const ms = parseIsoDateMs(d.date);
      if (ms !== null && (refMs === null || ms > refMs)) {
        refMs = ms;
      }
    }
  }

  const goalTokens = tokenizeNormalized(goal);
  const goalLower = String(goal || "").toLowerCase();
  const normTouched = touchedFiles.map(normalizeRelPath).filter(Boolean);
  const touchedBasenames = new Set(normTouched.map(pathBasename).filter((b) => b.length >= 3));
  const touchedDirs = normTouched.map(pathDirPrefix).filter(Boolean);

  const signatures: FailureSignature[] = [];

  for (const doc of activeDocs) {
    let pathMatchScore = 0;
    const matchedTouches: string[] = [];

    for (const rawTouch of doc.touches) {
      const nt = normalizeRelPath(rawTouch);
      if (!nt) continue;
      const tb = pathBasename(nt);
      const td = pathDirPrefix(nt);
      let touchScore = 0;

      if (normTouched.includes(nt) || (nt.length >= 4 && goalLower.includes(nt))) {
        touchScore = 1.0;
      } else if (
        normTouched.some((f) => (td && f.startsWith(td)) || (pathDirPrefix(f) && nt.startsWith(pathDirPrefix(f)))) ||
        touchedDirs.some((d) => nt.startsWith(d))
      ) {
        touchScore = 0.75;
      } else if ((tb.length >= 4 && touchedBasenames.has(tb)) || (tb.length >= 5 && goalLower.includes(tb))) {
        touchScore = 0.65;
      }

      if (touchScore > 0) {
        matchedTouches.push(rawTouch);
        if (touchScore > pathMatchScore) pathMatchScore = touchScore;
      }
    }

    const docCorpus = `${doc.title} ${doc.touches.join(" ")} ${doc.decided.join(" ")} ${doc.watchOut.join(" ")}`;
    const docTokens = tokenizeNormalized(docCorpus);
    const jaccard = jaccardSimilarity(goalTokens, docTokens);
    let goalCoverage = 0;
    if (goalTokens.size > 0) {
      let hits = 0;
      for (const tok of goalTokens) {
        if (docTokens.has(tok)) hits++;
      }
      goalCoverage = hits / goalTokens.size;
    }
    const lexicalScore = clamp01(0.5 * jaccard + 0.5 * goalCoverage);

    let recencyWeight = 1.0;
    const docMs = parseIsoDateMs(doc.date);
    if (refMs !== null && docMs !== null) {
      const ageDays = Math.max(0, (refMs - docMs) / 86_400_000);
      recencyWeight = Math.max(0.15, Math.min(1.0, Math.exp(-Math.LN2 * (ageDays / 180))));
    }

    if (pathMatchScore === 0 && lexicalScore < 0.08) {
      continue;
    }

    const baseRelevance =
      pathMatchScore > 0
        ? 0.55 * pathMatchScore + 0.45 * lexicalScore
        : lexicalScore;
    const score = round4(clamp01(baseRelevance * (0.35 + 0.65 * recencyWeight)));

    const bucketCorpus = `${doc.watchOut.join(" ")} ${doc.title} ${doc.decided.join(" ")}`;
    const bucket = classifyFailureRiskBucket(bucketCorpus);

    signatures.push({
      learningId: doc.id,
      fileBasename: doc.fileBasename,
      title: doc.title,
      date: doc.date,
      bucket,
      score,
      pathMatchScore: round4(pathMatchScore),
      lexicalScore: round4(lexicalScore),
      recencyWeight: round4(recencyWeight),
      matchedTouches,
      decided: doc.decided,
      ruledOut: doc.ruledOut,
      watchOut: doc.watchOut,
    });
  }

  signatures.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    return a.learningId.localeCompare(b.learningId);
  });

  return signatures;
}

const BUCKET_TEMPLATES: Record<
  FailureRiskBucket,
  {
    decisionType: DecisionType;
    category: string;
    mitigation: string;
    verificationCheck: string;
    recLabel: string;
    recDesc: string;
    altLabel: string;
    altDesc: string;
  }
> = {
  "silent-green-ci": {
    decisionType: "type2",
    category: "Pre-Flight: CI Non-Vacuity Guard",
    mitigation: "Assert positive assertion count and real test execution without vacuous filters",
    verificationCheck: "bun test && assert non-zero test count",
    recLabel: "Enforce Non-Zero Assertions + Negative Fault Fixtures",
    recDesc: "Require explicit positive and negative assertions so green runs cannot hide skipped checks.",
    altLabel: "Minimal Smoke Assertion Gate",
    altDesc: "Run only happy-path unit smoke checks with manual verification for edge cases.",
  },
  "symlink-config-drift": {
    decisionType: "type1",
    category: "Pre-Flight: Symlink & SSoT Drift Guard",
    mitigation: "Refuse symlinks with O_NOFOLLOW/followSymlinks:false and regenerate from canonical SSoT",
    verificationCheck: "Verify O_NOFOLLOW ELOOP refusal and canonical SSoT parity",
    recLabel: "Refuse Symlinks (O_NOFOLLOW) + Canonical SSoT Write",
    recDesc: "Enforce O_NOFOLLOW / followSymlinks:false on target writes and keep repo SSoT authoritative.",
    altLabel: "Managed Copy Sync with Parity Check",
    altDesc: "Maintain a managed copy verified by parity check rather than mutating symlink targets directly.",
  },
  "silent-key-drop": {
    decisionType: "type2",
    category: "Pre-Flight: Strict Schema Allowlist Guard",
    mitigation: "Validate inputs against explicit key allowlist and reject unknown keys fail-closed",
    verificationCheck: "Run schema allowlist negative-key unit test",
    recLabel: "Fail-Closed Key Allowlist Validation",
    recDesc: "Reject unregistered or misspelled keys immediately rather than silently stripping them.",
    altLabel: "Schema Check + Explicit Warning Diagnostic",
    altDesc: "Log a structured warning for unknown keys while preserving strict validation on required fields.",
  },
  "compaction-noop": {
    decisionType: "type1",
    category: "Pre-Flight: Compaction Persistence Guard",
    mitigation: "Persist versioned SHA-256 checkpoint + WAL atomically and rehydrate on session reset",
    verificationCheck: "Run simulated /compact checkpoint persistence and rehydration test",
    recLabel: "Atomic Checkpoint + WAL Rehydration Across /compact",
    recDesc: "Write atomic checksummed checkpoints with CAS revision guard and lazy rehydration.",
    altLabel: "Manual Export Handoff Only",
    altDesc: "Require explicit manual handoff export before compaction without automatic WAL recovery.",
  },
  "concurrency-lock": {
    decisionType: "type1",
    category: "Pre-Flight: Concurrency & CAS Guard",
    mitigation: "Guard concurrent state transitions with monotonic revision CAS and atomic temp-file rename",
    verificationCheck: "Run concurrent CAS conflict and torn-write recovery test",
    recLabel: "Monotonic CAS Revision + Atomic Durable Rename",
    recDesc: "Reject stale revisions fail-closed and write updates via O_EXCL temp file + fsync + rename.",
    altLabel: "Single-Writer Exclusive Lock",
    altDesc: "Serialize writers under a bounded exclusive file lock with fail-closed timeout.",
  },
  "hook-loop-cap": {
    decisionType: "type2",
    category: "Pre-Flight: Hook Re-Entrancy & Loop Cap",
    mitigation: "Enforce explicit max-hop/re-entrancy bounds and deterministic termination on hooks",
    verificationCheck: "Run bounded recursion/loop-cap unit test",
    recLabel: "Strict Re-Entrancy Guard + Hard Hop Cap",
    recDesc: "Track visited state and fail-closed at a deterministic iteration ceiling.",
    altLabel: "Timeout-Only Circuit Breaker",
    altDesc: "Abort execution solely via monotonic wall-clock deadline.",
  },
  "write-scope-guard": {
    decisionType: "type1",
    category: "Pre-Flight: Write-Scope & Secret Boundary",
    mitigation: "Restrict writes strictly to declared owned paths and refuse credential/protected targets",
    verificationCheck: "Verify git status owned-file scope and zero secret/protected writes",
    recLabel: "Strict Owned-Path Allowlist + Fail-Closed Boundary",
    recDesc: "Gate every write to explicitly declared paths and reject protected or credential targets.",
    altLabel: "Read-Only Audit Preview Before Write",
    altDesc: "Emit dry-run diff for review before committing any filesystem writes.",
  },
  "general-operational": {
    decisionType: "type2",
    category: "Pre-Flight: Historical Failure Guard",
    mitigation: "Apply deterministic fail-closed boundary validation and regression test for past failure",
    verificationCheck: "Run deterministic regression test covering historical failure signature",
    recLabel: "Fail-Closed Guard + Dedicated Regression Fixture",
    recDesc: "Add explicit boundary validation and an automated negative fixture covering this failure mode.",
    altLabel: "Diagnostic Warning + Manual Checklist",
    altDesc: "Emit structured warning diagnostics without adding a blocking gate.",
  },
};

function truncateSummary(text: string, maxLen: number): string {
  const clean = sanitizeLearningItem(text);
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}

/**
 * Deterministically synthesizes `.trail/learnings/` failure signatures into:
 * 1. `PreResolvedFact` entries from `## Decided`
 * 2. Explicit non-recommended `ContrastiveOption` entries from `## Tried and ruled out`
 * 3. `PreMortemRisk` records + capped (`<= 2`) high-EVOI pre-flight `DesignTreeNode`s from `## Watch out`
 *    (filtered through `lintQuestionNode` and ranked by `probeUtility`).
 */
export function synthesizeFailureBank(
  signatures: FailureSignature[],
  existingFacts: PreResolvedFact[] = [],
  opts?: { maxPreflightNodes?: number; session?: InterviewSession }
): FailureBankSynthesis {
  const maxPreflightNodes = Math.min(2, Math.max(0, Math.floor(opts?.maxPreflightNodes ?? 2)));
  const existingKeys = new Set(
    existingFacts.map((f) => `${f.slot.trim().toLowerCase()}|${f.value.trim().toLowerCase()}`)
  );

  const facts: PreResolvedFact[] = [];
  const ruledOutOptions: FailureBankSynthesis["ruledOutOptions"] = [];
  const preMortemRisks: PreMortemRisk[] = [];
  const candidateNodes: Array<{ node: Omit<DesignTreeNode, "id">; sigScore: number }> = [];
  const seenRiskModes = new Set<string>();
  const seenBucketsForNodes = new Set<FailureRiskBucket>();

  for (const sig of signatures) {
    const sourceRef = `.trail/learnings/${sig.fileBasename}#${sig.learningId}`;
    const tpl = BUCKET_TEMPLATES[sig.bucket];

    // 1. ## Decided -> PreResolvedFact
    for (const decidedItem of sig.decided.slice(0, 2)) {
      const slot = truncateSummary(`${sig.bucket} (${sig.learningId})`, 64);
      const value = truncateSummary(decidedItem, 180);
      const key = `${slot.toLowerCase()}|${value.toLowerCase()}`;
      if (!value || existingKeys.has(key)) continue;
      existingKeys.add(key);
      facts.push({
        slot,
        value,
        source: sourceRef,
        confidence: round4(clamp01(0.65 + 0.25 * sig.score)),
      });
    }

    // 2. ## Tried and ruled out -> non-recommended ContrastiveOption
    let firstRuledOutOption: ContrastiveOption | undefined;
    for (const ruledOutItem of sig.ruledOut.slice(0, 2)) {
      const cleanDesc = truncateSummary(ruledOutItem, 180);
      if (!cleanDesc) continue;
      const opt: ContrastiveOption = {
        label: `Ruled-Out (${sig.learningId}): ${truncateSummary(ruledOutItem, 48)}`,
        description: cleanDesc,
        recommended: false,
        rationale: `Avoid repeating approach ruled out in ${sig.learningId}.`,
        gains: "Previously attempted shortcut",
        givesUp: `Previously tried and ruled out in ${sig.learningId}`,
        reversibility: "type2",
      };
      if (!firstRuledOutOption) firstRuledOutOption = opt;
      ruledOutOptions.push({
        learningId: sig.learningId,
        bucket: sig.bucket,
        option: opt,
      });
    }

    // 3. ## Watch out -> PreMortemRisk + candidate high-EVOI pre-flight DesignTreeNode
    for (const watchItem of sig.watchOut.slice(0, 2)) {
      const cleanWatch = truncateSummary(watchItem, 180);
      if (!cleanWatch) continue;
      const failureMode = `[${sig.bucket}] ${cleanWatch}`;
      const riskKey = failureMode.toLowerCase();
      if (!seenRiskModes.has(riskKey)) {
        seenRiskModes.add(riskKey);
        preMortemRisks.push({
          failureMode,
          likelihood: sig.score >= 0.55 ? "high" : sig.score >= 0.3 ? "med" : "low",
          impact: tpl.decisionType === "type1" ? "high" : "med",
          mitigation: `${tpl.mitigation} (ref: ${sig.learningId})`,
          verificationCheck: tpl.verificationCheck,
        });
      }
    }

    if (sig.watchOut.length > 0 && !seenBucketsForNodes.has(sig.bucket)) {
      seenBucketsForNodes.add(sig.bucket);
      const topWatch = truncateSummary(sig.watchOut[0], 120);
      const options: ContrastiveOption[] = [
        {
          label: tpl.recLabel,
          description: tpl.recDesc,
          recommended: true,
          rationale: `Directly mitigates recurring ${sig.bucket} pitfall recorded in ${sig.learningId}.`,
          gains: `Prevents recurrence of ${sig.bucket} failure`,
          givesUp: "Adds explicit pre-flight guard and test fixture",
          reversibility: tpl.decisionType,
        },
        {
          label: tpl.altLabel,
          description: tpl.altDesc,
          recommended: false,
          rationale: "Lighter-weight option when risk surface is strictly bounded.",
          gains: "Lower upfront implementation effort",
          givesUp: `Weaker automated protection against ${sig.bucket}`,
          reversibility: "type2",
        },
      ];
      if (firstRuledOutOption) {
        options.push({ ...firstRuledOutOption });
      }

      const candidate: Omit<DesignTreeNode, "id"> = {
        level: tpl.decisionType === "type1" ? 1 : 2,
        category: tpl.category,
        decisionType: tpl.decisionType,
        question: `Prior learning ${sig.learningId} warns "${topWatch}" — which pre-flight safeguard should govern this change?`,
        background: `Synthesized from ${sourceRef} (bucket: ${sig.bucket}, relevance: ${sig.score}).`,
        options,
        recommendedIndex: 0,
        evidenceRefs: [sourceRef],
        failureSeverityScore: round4(clamp01(sig.score > 0 ? sig.score : 0.5)),
      };

      const lintIssues = lintQuestionNode(candidate, opts?.session);
      const hasBlockingLintError = lintIssues.some((issue) => issue.severity === "error");
      if (!hasBlockingLintError) {
        candidateNodes.push({ node: candidate, sigScore: sig.score });
      }
    }
  }

  // Rank candidate pre-flight nodes by EVOI probeUtility descending and cap to maxPreflightNodes (<= 2)
  const previewSession: InterviewSession = opts?.session ?? {
    id: "failure-bank-preview",
    topic: "Failure Bank Preview",
    createdAt: "",
    updatedAt: "",
    nodes: [],
    status: "in_progress",
    currentQuestionIndex: 0,
    preResolvedFacts: existingFacts,
  };

  const ranked = candidateNodes
    .map((entry, idx) => ({
      ...entry,
      idx,
      utility: probeUtility({ ...entry.node, id: `fb${idx + 1}` }, previewSession).utility,
    }))
    .sort((a, b) => {
      if (a.utility !== b.utility) return b.utility - a.utility;
      if (a.sigScore !== b.sigScore) return b.sigScore - a.sigScore;
      return a.idx - b.idx;
    })
    .slice(0, maxPreflightNodes)
    .map((entry) => entry.node);

  return {
    facts,
    ruledOutOptions,
    preMortemRisks,
    preflightNodes: ranked,
  };
}

// C62 Lane P: Canonical Prefix Determinism, Token Estimator & Cache Envelope
export type TokenEstimatorProfile = "o200k" | "claude" | "gemini";
export interface TokenEstimateOptions { profile?: TokenEstimatorProfile; mode?: "balanced" | "safe"; messageOverhead?: number; }
export interface TokenEstimateBreakdown { asciiWordChars: number; cjkChars: number; emojiCount: number; opaqueChars: number; codePunctChars: number; whitespaceRuns: number; newlineCount: number; jsonTablePenalty: number; }
export interface TokenEstimateResult { tokens: number; minTokens: number; maxTokens: number; safeTokens: number; chars: number; utf8Bytes: number; breakdown: TokenEstimateBreakdown; }
export interface PromptCacheEnvelope {
  staticPrefix: string; appendOnlyHistory: string; volatileSuffix: string; prefixHash: string; historyHash: string; promptCacheKey: string;
  prefixTokens: TokenEstimateResult; totalTokens: TokenEstimateResult;
  cacheEligibility: { openai: boolean; anthropicMin1024: boolean; anthropicMin2048: boolean; geminiMin4096: boolean; mistral: boolean };
}

const cmpUtf16 = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const ct = (s?: string) => sanitizeBulletText(s ?? "").trim();
const sessionMetaLine = (s: InterviewSession, score: number, r?: number, c?: number) =>
  `- **Session**: \`${ct(s.id)}\` | **Revision**: \`${isNonNegativeInt(r) ? r : isNonNegativeInt(s.revision) ? s.revision : 1}\` | **Compactions**: \`${isNonNegativeInt(c) ? c : isNonNegativeInt(s.compactionCount) ? s.compactionCount : 0}\` | **Clarity**: **${score}/100** | **Status**: \`${s.status}\``;
const inR = (x: number, r: number[]) => { for (let k = 0; k < r.length; k += 2) if (x >= r[k] && x <= r[k + 1]) return true; return false; };

export function canonicalizePromptText(text: string): string {
  const n = String(text ?? "").normalize("NFC").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "");
  return n ? n + "\n" : "";
}

export function computeCanonicalPrefixHash(prefix: string, schemaVersion = "grill-prefix-v1") {
  const c = canonicalizePromptText(prefix);
  const sha256 = crypto.createHash("sha256").update(`${schemaVersion}\0${c}`, "utf8").digest("hex");
  return { sha256, promptCacheKey: `grill-v1-${sha256.slice(0, 24)}`, byteLength: Buffer.byteLength(c, "utf8") };
}

export function detectPrefixCacheInvalidation(prevHash: string, nextHash: string, prevPrefix: string, nextPrefix: string) {
  const a = canonicalizePromptText(prevPrefix), b = canonicalizePromptText(nextPrefix);
  const aB = Buffer.from(a, "utf8"), bB = Buffer.from(b, "utf8"), minL = Math.min(aB.length, bB.length), maxL = Math.max(aB.length, bB.length);
  let common = 0, firstDivergenceLine = -1;
  while (common < minL && aB[common] === bB[common]) common++;
  if (a !== b) {
    const aL = a.split("\n"), bL = b.split("\n");
    for (let i = 0; i < Math.max(aL.length, bL.length); i++) if (aL[i] !== bL[i]) { firstDivergenceLine = i + 1; break; }
  }
  return { invalidated: prevHash !== nextHash || a !== b, commonPrefixBytes: common, commonPrefixRatio: maxL ? round4(common / maxL) : 1, firstDivergenceLine };
}

const WORD_R = [48, 57, 65, 90, 97, 122, 95, 95, 43, 43, 47, 47, 61, 61];
const CJK_R = [0x3000, 0x30ff, 0x3400, 0x9fff, 0xac00, 0xd7af, 0xf900, 0xfaff, 0xff00, 0xffef, 0x20000, 0x2fa1f];
const EMOJI_R = [0x1f000, 0x1fbff, 0x2600, 0x27bf];
const COMB_R = [0x0300, 0x036f, 0x3099, 0x309a, 0xfe00, 0xfe0f, 0x200d, 0x200d];

export function estimateTokenBreakdown(text: string, opts?: TokenEstimateOptions): TokenEstimateResult {
  const s = String(text ?? ""), oh = Math.max(0, Math.floor(opts?.messageOverhead ?? 0)), chars = s.length, utf8Bytes = Buffer.byteLength(s, "utf8");
  let aw = 0, cjk = 0, em = 0, op = 0, cp = 0, wr = 0, nl = 0, ot = 0, jt = 0, wMin = 0, wBal = 0, wMax = 0;
  const sc = (k: number) => s.charCodeAt(k);
  for (let i = 0; i < chars; ) {
    const ch = sc(i);
    if (ch === 32 || ch === 9) {
      let r = 0; while (i < chars && (sc(i) === 32 || sc(i) === 9)) { i++; r++; }
      wr++; wMin += Math.max(0.05, (r >> 2) * 0.6); wBal += Math.max(0.12, (r >> 2) * 0.85); wMax += Math.max(0.25, Math.ceil(r / 4));
    } else if (ch === 10 || ch === 13) { i += ch === 13 && sc(i + 1) === 10 ? 2 : 1; nl++; }
    else if (inR(ch, WORD_R)) {
      let r = 0, dig = false, peq = false, sl = false, up = false;
      while (i < chars && inR(sc(i), WORD_R)) {
        const c = sc(i++); r++;
        if (c >= 48 && c <= 57) dig = true; else if (c === 43 || c === 61) peq = true; else if (c === 47) sl = true; else if (c >= 65 && c <= 90) up = true;
      }
      if (r >= 16 && (dig || peq || (sl && up))) op += r; else aw += r;
    } else if (ch < 128) { cp++; if ("{}[]:,\"|".includes(s[i++])) jt++; }
    else {
      const p = s.codePointAt(i) ?? ch; i += p > 0xffff ? 2 : 1;
      if (inR(p, EMOJI_R)) em++; else if (inR(p, CJK_R)) cjk++; else ot++;
    }
  }
  const jtp = round4(Math.min(cjk, jt) * 0.35);
  const breakdown: TokenEstimateBreakdown = { asciiWordChars: aw, cjkChars: cjk, emojiCount: em, opaqueChars: op, codePunctChars: cp, whitespaceRuns: wr, newlineCount: nl, jsonTablePenalty: jtp };
  if (!chars) return { tokens: oh, minTokens: oh, maxTokens: oh, safeTokens: oh, chars: 0, utf8Bytes: 0, breakdown };
  const m = opts?.profile === "claude" ? 1.15 : opts?.profile === "gemini" ? 1.05 : 1, v = [aw, cjk, em, op, cp, ot, nl, jtp];
  const dot = (w: number[], ws: number) => v.reduce((a, x, k) => a + x * w[k], ws) * m;
  const bal = dot([0.26, 0.85, 2.2, 0.68, 0.42, 0.55, 0.5, 1], wBal), balanced = Math.max(1, Math.ceil(bal));
  const minTokens = Math.max(1, Math.min(balanced, Math.floor(dot([0.2, 0.62, 1.5, 0.52, 0.28, 0.35, 0.25, 0.5], wMin)))) + oh;
  const safeTokens = Math.max(balanced, Math.ceil(bal * 1.15)) + oh;
  const maxTokens = Math.max(safeTokens, Math.ceil(dot([0.34, 1.45, 3, 0.88, 0.65, 0.9, 1, 1.3], wMax)) + oh);
  return { tokens: opts?.mode === "safe" ? safeTokens : balanced + oh, minTokens, maxTokens, safeTokens, chars, utf8Bytes, breakdown };
}

export const estimateTokens = (text: string, opts?: TokenEstimateOptions) => estimateTokenBreakdown(text, opts).tokens;

function snapSurrogateSafe(s: string, idx: number): number {
  let i = Math.max(0, Math.min(idx, s.length));
  if (i > 0 && i < s.length && (s.charCodeAt(i - 1) & 0xfc00) === 0xd800 && (s.charCodeAt(i) & 0xfc00) === 0xdc00) i--;
  while (i > 0 && i < s.length && (inR(s.charCodeAt(i), COMB_R) || s.charCodeAt(i - 1) === 0x200d)) {
    i--; if (i > 0 && (s.charCodeAt(i - 1) & 0xfc00) === 0xd800) i--;
  }
  return i;
}

export function truncateToTokenBudget(text: string, maxTokens: number, opts?: TokenEstimateOptions & { suffix?: string }) {
  const s = String(text ?? ""), ev: TokenEstimateOptions = { ...opts, mode: opts?.mode ?? "safe" };
  const budget = Math.max(0, Math.floor(maxTokens)), originalTokens = estimateTokens(s, ev);
  if (originalTokens <= budget) return { text: s, truncated: false, tokens: originalTokens, originalTokens };
  if (!budget) return { text: "", truncated: s.length > 0, tokens: estimateTokens("", ev), originalTokens };
  const rs = opts?.suffix ?? "\n...[truncated]", suf = rs && estimateTokens(rs, ev) <= budget ? rs : "";
  let lo = 0, hi = s.length, best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1, safe = snapSurrogateSafe(s, mid);
    if (estimateTokens(s.slice(0, safe).trimEnd() + suf, ev) <= budget) { best = safe; lo = mid + 1; } else hi = mid - 1;
  }
  const nl = s.lastIndexOf("\n", best), out = s.slice(0, nl > best * 0.85 ? snapSurrogateSafe(s, nl) : best).trimEnd() + suf;
  return { text: out, truncated: true, tokens: estimateTokens(out, ev), originalTokens };
}

export function compilePromptCacheEnvelope(session: InterviewSession, opts?: TokenEstimateOptions & { schemaVersion?: string }): PromptCacheEnvelope {
  const facts = [...new Set((session.preResolvedFacts ?? []).map((f) => `- \`${ct(f.slot)}\`: ${ct(f.value)} *(${ct(f.source)})*`))].sort(cmpUtf16);
  const rawNg = (session.nonGoals ?? []).map(ct).filter(Boolean);
  const ngs = [...new Set(rawNg.length ? rawNg : [DEFAULT_FALLBACK_NON_GOAL])].sort(cmpUtf16);
  const staticPrefix = canonicalizePromptText([
    `# Grill Static Prefix — ${ct(session.topic)}`, `- **Clarified Goal**: ${ct(session.goal || session.topic)}`, "",
    "## Grounded Codebase Facts", ...(facts.length ? facts : ["- None recorded."]), "", "## Non-Goals & Constraints", ...ngs.map((ng) => `- ${ng}`),
  ].join("\n"));
  const hLines: string[] = [];
  activeNodesOf(session).forEach((n, i) => {
    if (!n.selectedOption) return;
    const rat = ct(n.rationale);
    hLines.push(`- **D${i + 1}** (\`${ct(n.id)}\` | ${inferDecisionType(n)} | ${ct(n.category)}): **${ct(n.selectedOption)}**${rat ? ` — ${rat}` : ""}`);
  });
  const appendOnlyHistory = canonicalizePromptText(hLines.join("\n"));
  const cl = computeClarityScore(session), cf = detectDecisionConflicts(session), nq = getNextPendingQuestion(session);
  const volatileSuffix = canonicalizePromptText([
    "## Volatile Session State", sessionMetaLine(session, cl.score),
    ...(cf.length ? [`- **Conflicts**: ${cf.map((c) => `${c.nodeA}<->${c.nodeB}`).join(", ")}`] : []),
    ...(session.supersededAnswers?.length ? [`- **Superseded**: ${session.supersededAnswers.map((x) => `${sanitizeBulletText(x.nodeId)}!=${sanitizeBulletText(x.previousOption)}`).join("; ")}`] : []),
    ...(nq ? [`- **Next Pending**: \`${ct(nq.id)}\` (${inferDecisionType(nq)}) — ${ct(nq.question)}`] : []),
  ].join("\n"));
  const pH = computeCanonicalPrefixHash(staticPrefix, opts?.schemaVersion), hH = computeCanonicalPrefixHash(appendOnlyHistory, opts?.schemaVersion);
  const prefixTokens = estimateTokenBreakdown(staticPrefix, opts), pt = prefixTokens.tokens;
  const totalTokens = estimateTokenBreakdown([staticPrefix, appendOnlyHistory, volatileSuffix].filter(Boolean).join("\n"), opts);
  return {
    staticPrefix, appendOnlyHistory, volatileSuffix, prefixHash: pH.sha256, historyHash: hH.sha256, promptCacheKey: pH.promptCacheKey, prefixTokens, totalTokens,
    cacheEligibility: { openai: pt >= 1024, anthropicMin1024: pt >= 1024, anthropicMin2048: pt >= 2048, geminiMin4096: pt >= 4096, mistral: pt >= 64 },
  };
}
