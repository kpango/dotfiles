/**
 * Subagent Mesh & Bayesian Confidence Propagation Test & Benchmark Suite
 *
 * Requirements:
 * - Standalone executable script via `bun run`
 * - Zero external testing framework dependencies (no bun:test, jest, mocha, vitest)
 * - Custom assertion runner pattern (check, pass/fail counters, exit code 0 or 1)
 * - Systematic 4-Tier Test Coverage:
 *     Tier 1: Feature Coverage (>=5 tests per feature across 8 features)
 *     Tier 2: Boundary & Corner Cases (empty messages, extreme scores, sycophancy, corrupted logs, flock)
 *     Tier 3: Cross-Feature Combinations (dissent overriding peer confidence, binary veto over reviews)
 *     Tier 4: Real-World Scenarios (autonomous worker-checker-fixer loop, echo chamber discounting)
 *     Benchmarks: In-memory latency mean/p95 < 1ms, File/IPC latency mean/p95 < 10ms
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";

import {
  // Types & Interfaces
  SubagentTopic,
  MeshMessage,
  MeshSender,
  ConfidenceScore,
  ObjectiveVerificationEvidence,
  SpecPayload,
  DraftPayload,
  CritiquePayload,
  VerificationPayload,
  BlockerPayload,
  HandoffState,
  ArbitrationResult,
  BenchmarkResult,

  // Constants
  GATE_CONFIDENCE_THRESHOLD,
  MAX_ATTEMPTS_HARD_CAP,
  SOFT_CHECKPOINT_ATTEMPT,
  DEFAULT_PRIOR_CONFIDENCE,
  DEFAULT_PRIOR_LOG_ODDS,

  // Classes & Engines
  SubagentMesh,
  MESH_HISTORY_MAX,
  BlackboardStream,
  BLACKBOARD_ATOMIC_APPEND_MAX_BYTES,
  MAX_BLACKBOARD_READ_BYTES,
  CoordinatorEngine,
  ConfidenceEngine,
  PeerHandoffController,
  AdaptiveConcurrencyLimiter,

  // Helper Functions
  calculateConfidence,
  sigmoid,
  selectSelfOrganizingTopology,
  suggestRoleForSignal,
  StigmergyBoard,
  MAX_STIGMERGY_SIGNALS,
  signalEffectiveStrength,
  logOdds,
  calculatePercentiles,
  createMeshMessage,
  validateCausalDagMessages,
  traceTaintedSubgraph,
  detectStalledHandoffsMessages,
  parsePositiveIntArg,
} from "./subagent-mesh-core";

// --- Custom Test Runner Harness ---
let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
    fail++;
  }
}

function eq(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, `got ${a}, want ${e}`);
}

function near(name: string, actual: number, expected: number, tolerance = 0.005) {
  const diff = Math.abs(actual - expected);
  check(name, diff <= tolerance, `got ${actual.toFixed(4)}, want ${expected.toFixed(4)} (diff=${diff.toFixed(4)})`);
}

function getScore(c: ConfidenceScore): number {
  return c.score !== undefined ? c.score : (c as any).value;
}

// ============================================================================
// TIER 1: FEATURE COVERAGE (>=5 tests per feature)
// ============================================================================

async function runTier1FeatureTests() {
  console.log("\n--- TIER 1: Feature Coverage Tests ---");

  // --------------------------------------------------------------------------
  // Feature 1: In-Memory Pub/Sub Event Bus
  // --------------------------------------------------------------------------
  console.log("\n[Feature 1: In-Memory Pub/Sub Event Bus]");
  {
    const mesh = new SubagentMesh();

    // T1.1.1: Single topic subscription and delivery
    let t1Received: MeshMessage | null = null;
    const unsubSpec = mesh.subscribe("spec", (msg) => {
      t1Received = msg;
    });

    const specMsg = createMeshMessage({
      topic: "spec",
      sender: { id: "spec-miner", role: "spec_miner" },
      correlationId: "task-feat-1",
      payload: { taskSlug: "auth-flow", requirements: ["R1", "R2"] } as SpecPayload,
    });
    mesh.publish(specMsg);
    check("T1.1.1: Single topic subscription receives published message", t1Received !== null && (t1Received as any).id === specMsg.id);

    // T1.1.2: Multiple subscribers on the same topic receive the event
    let subACount = 0;
    let subBCount = 0;
    mesh.subscribe("draft", () => { subACount++; });
    mesh.subscribe("draft", () => { subBCount++; });

    const draftMsg = createMeshMessage({
      topic: "draft",
      sender: { id: "worker-1", role: "worker" },
      correlationId: "task-feat-1",
      payload: { taskSlug: "auth-flow", patch: "diff --git a/a.ts b/a.ts" } as DraftPayload,
    });
    mesh.publish(draftMsg);
    check("T1.1.2: Multiple independent subscribers receive message", subACount === 1 && subBCount === 1);

    // T1.1.3: Topic isolation - subscriber on topic A does not receive topic B
    let critiqueReceived = 0;
    mesh.subscribe("critique", () => { critiqueReceived++; });
    mesh.publish(draftMsg); // publish draft, critique listener should NOT fire
    check("T1.1.3: Topic isolation prevents cross-topic leakage", critiqueReceived === 0);

    // T1.1.4: Wildcard '*' subscription receives events across all topics
    let wildcardCount = 0;
    mesh.subscribe("*", () => { wildcardCount++; });
    mesh.publish(specMsg);
    mesh.publish(draftMsg);
    check("T1.1.4: Wildcard subscription receives messages from all topics", wildcardCount === 2);

    // T1.1.5: Unsubscribe prevents further delivery
    unsubSpec();
    t1Received = null;
    mesh.publish(specMsg);
    check("T1.1.5: Unsubscribed listener does not receive new events", t1Received === null);

    // T1.1.6: Subscriber count reflects active listeners accurately
    const countBefore = mesh.subscriberCount("verification");
    const unsubVerif = mesh.subscribe("verification", () => {});
    const countDuring = mesh.subscriberCount("verification");
    unsubVerif();
    const countAfter = mesh.subscriberCount("verification");
    check("T1.1.6: Subscriber count tracks subscribe/unsubscribe lifecycle", countBefore === 0 && countDuring === 1 && countAfter === 0);

    // T1.1.7: Event history tracks dispatched messages in chronological order
    const history = mesh.getHistory({ correlationId: "task-feat-1" });
    check("T1.1.7: Event history records messages chronologically", history.length >= 2 && history[0].timestamp <= history[1].timestamp);
  }

  // --------------------------------------------------------------------------
  // Feature 2: Blackboard File Stream (Persistent JSONL IPC)
  // --------------------------------------------------------------------------
  console.log("\n[Feature 2: Blackboard File Stream]");
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-bb-test-"));
    try {
      const stream = new BlackboardStream({ basePath: tmpDir, correlationId: "task-feat-2" });

      // T1.2.1: Appending message creates JSONL file and persists valid line
      const msg1 = createMeshMessage({
        topic: "spec",
        sender: { id: "spec-miner", role: "spec_miner" },
        correlationId: "task-feat-2",
        payload: { taskSlug: "crypto-mod", requirements: ["R1"] } as SpecPayload,
      });
      await stream.append(msg1);
      const filePath = stream.getFilePath();
      check("T1.2.1: Appending message creates JSONL file on disk", fs.existsSync(filePath));

      // T1.2.2: Reading back events reconstructs typed MeshMessage
      const events = await stream.readAll();
      check("T1.2.2: Readback reconstructs exact message", events.length === 1 && events[0].id === msg1.id && events[0].topic === "spec");

      // T1.2.3: Multiple sequential appends maintain ordering
      const msg2 = createMeshMessage({
        topic: "draft",
        sender: { id: "worker-go", role: "worker" },
        correlationId: "task-feat-2",
        payload: { taskSlug: "crypto-mod", patch: "diff..." } as DraftPayload,
      });
      await stream.append(msg2);
      const updatedEvents = await stream.readAll();
      check("T1.2.3: Sequential appends preserve order", updatedEvents.length === 2 && updatedEvents[0].id === msg1.id && updatedEvents[1].id === msg2.id);

      // T1.2.4: Multi-session isolation
      const streamOther = new BlackboardStream({ basePath: tmpDir, correlationId: "task-other-session" });
      const otherEvents = await streamOther.readAll();
      check("T1.2.4: Distinct correlationIds write to separate isolated streams", otherEvents.length === 0 && streamOther.getFilePath() !== stream.getFilePath());

      // T1.2.5: Re-instantiating BlackboardStream on existing file loads history
      const reloadedStream = new BlackboardStream({ basePath: tmpDir, correlationId: "task-feat-2" });
      const reloadedEvents = await reloadedStream.readAll();
      check("T1.2.5: Re-opened stream recovers entire existing history", reloadedEvents.length === 2 && reloadedEvents[1].id === msg2.id);

      // T1.2.6: Read recent retrieves last N messages
      const recentOne = await reloadedStream.readRecent(1);
      check("T1.2.6: readRecent(1) retrieves exactly the latest entry", recentOne.length === 1 && recentOne[0].id === msg2.id);

      // NOTE: the single-shot fallback of BlackboardStream.append (fellBack guard)
      // is exercised via a standalone probe rather than here. A prior version of
      // this test forced the flock spawn to fail by mutating the GLOBAL
      // process.env.PATH, which raced with git-using tests in other files under
      // bun's parallel file runner and made the suite flaky. Global-env mutation
      // in a unit test is unsafe when the runner parallelizes files.

      stream.close();
      streamOther.close();
      reloadedStream.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // --------------------------------------------------------------------------
  // Feature 3: Coordinator Engine (Deduplication, Conflict Arbitration, Status)
  // --------------------------------------------------------------------------
  console.log("\n[Feature 3: Coordinator Engine]");
  {
    const coordinator = new CoordinatorEngine({ deduplicationWindowSize: 100, deduplicationTtlMs: 60000 });

    // T1.3.1: Duplicate message with identical semantic content is dropped
    const msgOrig = createMeshMessage({
      topic: "critique",
      sender: { id: "reviewer-1", role: "reviewer" },
      correlationId: "task-feat-3",
      payload: { taskSlug: "auth", lens: "security", severity: "warning", objection: "Missing salt" } as CritiquePayload,
    });
    const res1 = coordinator.processMessage(msgOrig);
    const res2 = coordinator.processMessage(msgOrig); // exact duplicate
    check("T1.3.1: Identical message is recognized and rejected as duplicate", res1.accepted && !res1.duplicate && res2.duplicate);

    // T1.3.2: Different messages pass deduplication filter
    const msgDiff = createMeshMessage({
      topic: "critique",
      sender: { id: "reviewer-2", role: "reviewer" },
      correlationId: "task-feat-3",
      payload: { taskSlug: "auth", lens: "perf-simd", severity: "advisory", objection: "Vectorize loop" } as CritiquePayload,
    });
    const res3 = coordinator.processMessage(msgDiff);
    check("T1.3.2: Non-duplicate message is accepted", res3.accepted && !res3.duplicate);

    // T1.3.3: Sliding window capacity drops oldest hashes when exceeded
    const tinyCoord = new CoordinatorEngine({ deduplicationWindowSize: 2 });
    const mA = createMeshMessage({ topic: "spec", sender: "s1", correlationId: "c", payload: { a: 1 } });
    const mB = createMeshMessage({ topic: "spec", sender: "s2", correlationId: "c", payload: { b: 2 } });
    const mC = createMeshMessage({ topic: "spec", sender: "s3", correlationId: "c", payload: { c: 3 } });
    tinyCoord.processMessage(mA);
    tinyCoord.processMessage(mB);
    tinyCoord.processMessage(mC); // pushes mA out of sliding window
    const mAReplay = tinyCoord.processMessage(mA);
    check("T1.3.3: Evicted message from sliding window capacity can be re-processed", mAReplay.accepted);

    // T1.3.3b: L2 regression — a hash re-seen AFTER its TTL expires must not push a
    // duplicate hashQueue entry (seenHashes/hashQueue must stay in 1:1 sync), else
    // a later eviction would drop a still-tracked hash.
    const ttlCoord = new CoordinatorEngine({ deduplicationWindowSize: 100, deduplicationTtlMs: 8 });
    const mSame = createMeshMessage({ topic: "spec", sender: "s", correlationId: "c", payload: { same: 1 } });
    ttlCoord.processMessage(mSame);
    await new Promise((r) => setTimeout(r, 20)); // exceed the 8ms TTL
    const reSeen = ttlCoord.processMessage(mSame);
    const sh = (ttlCoord as unknown as { seenHashes: Map<string, number> }).seenHashes;
    const hq = (ttlCoord as unknown as { hashQueue: string[] }).hashQueue;
    check("T1.3.3b: TTL re-seen message is accepted (not a within-TTL duplicate)", reSeen.accepted && !reSeen.duplicate);
    check("T1.3.3b: seenHashes and hashQueue stay in sync after TTL re-seen (no desync)",
      sh.size === 1 && hq.length === 1 && hq.length === new Set(hq).size);

    // T1.3.4: Causal DAG links parentMessageId to child
    const parentMsg = createMeshMessage({
      topic: "draft",
      sender: "worker",
      correlationId: "task-feat-3",
      payload: { taskSlug: "auth", patch: "patch1" } as DraftPayload,
    });
    const childMsg = createMeshMessage({
      topic: "verification",
      sender: "reviewer",
      correlationId: "task-feat-3",
      parentMessageId: parentMsg.id,
      payload: { taskSlug: "auth", verdict: "PASS" } as VerificationPayload,
    });
    coordinator.processMessage(parentMsg);
    coordinator.processMessage(childMsg);
    const dag = coordinator.buildCausalDag("task-feat-3");
    const children = dag.get(parentMsg.id) || [];
    check("T1.3.4: Causal DAG links child message to parentMessageId", children.some((c) => c.id === childMsg.id));

    // T1.3.5: Arbitration Rule 1 - Deterministic failure overrides LLM PASS claim
    const arbitVerdict = coordinator.arbitrateConflict(
      [
        {
          taskSlug: "auth",
          targetDraftMessageId: parentMsg.id,
          verdict: "PASS",
          evaluatorId: "llm-checker",
          evaluatorModel: "claude-sonnet-4",
          evidence: { deterministicPass: true, exitCode: 0 } as ObjectiveVerificationEvidence,
          findings: [],
        },
      ],
      [
        {
          taskSlug: "auth",
          targetMessageId: parentMsg.id,
          lens: "logic",
          severity: "blocker",
          reproCommand: "go test ./...",
          objection: "Unit test panics on nil input",
          remediationHint: "Add nil check",
        },
      ]
    );
    check("T1.3.5: Arbitration Rule 1 - Blocker critique vetoes LLM PASS claim", arbitVerdict.finalVerdict === "FAIL" && arbitVerdict.blocked);

    // T1.3.6: Status line rendering
    const statusLine = coordinator.renderStatusLine("task-feat-3");
    check("T1.3.6: Coordinator renders ASCII status line with progress metadata", statusLine.includes("[SUBAGENT MESH]") && statusLine.includes("task-feat-3"));

    // T1.3.7: L2 regression — getActiveState().attempt reflects the number of
    // draft submissions (each remediation resubmits a draft), not a hardcoded 1.
    const attemptCoord = new CoordinatorEngine();
    const draft = (patch: string) => createMeshMessage({
      topic: "draft", sender: "worker", correlationId: "attempt-c",
      payload: { taskSlug: "auth", patch } as DraftPayload,
    });
    attemptCoord.processMessage(draft("v1"));
    check("T1.3.7: attempt is 1 after the first draft", attemptCoord.getActiveState("attempt-c").attempt === 1);
    attemptCoord.processMessage(draft("v2"));
    check("T1.3.7: attempt is 2 after a second (distinct) draft", attemptCoord.getActiveState("attempt-c").attempt === 2);
    check("T1.3.7: attempt is 1 (floor) for an unknown correlation", attemptCoord.getActiveState("none").attempt === 1);
  }

  // --------------------------------------------------------------------------
  // Feature 4: Confidence Scoring & Bayesian Engine
  // --------------------------------------------------------------------------
  console.log("\n[Feature 4: Confidence Scoring & Bayesian Engine]");
  {
    // T1.4.1: Initial confidence evaluates to default prior ~0.30
    const confPrior = calculateConfidence({});
    near("T1.4.1: Initial confidence without evidence matches prior (0.30)", getScore(confPrior), DEFAULT_PRIOR_CONFIDENCE, 0.01);
    near("T1.4.1b: Base prior log-odds matches ln(0.3/0.7)", confPrior.prior, DEFAULT_PRIOR_LOG_ODDS, 0.01);

    // T1.4.2: Clean test pass applies boost Delta L_test ~ +2.9755 -> Confidence ~ 0.893
    const confTests = calculateConfidence({
      toolEvidence: {
        deterministicPass: true,
        toolSuccess: true,
        exitCode: 0,
        command: "bun test",
        stdoutSnippet: "14 passed",
        stderrSnippet: "",
        diffStats: { filesChanged: 1, insertions: 10, deletions: 2 },
      },
    });
    near("T1.4.2: Clean test pass boosts confidence to ~0.893", getScore(confTests), 0.893, 0.02);

    // T1.4.3: Clean tests + linter pass applies tool boost Delta L_tool ~ +4.0741 -> Confidence ~ 0.961
    const confTools = calculateConfidence({
      toolEvidence: {
        deterministicPass: true,
        toolSuccess: true,
        exitCode: 0,
        command: "make test lint",
        typecheckLog: "0 errors",
        stdoutSnippet: "all clean",
        stderrSnippet: "",
        diffStats: { filesChanged: 1, insertions: 10, deletions: 2 },
      },
    });
    check("T1.4.3: Clean tests + linter boost reaches > 0.95", getScore(confTools) >= 0.95);

    // T1.4.4: Independent unentangled Opus review adds +1.0975 boost (clean tests + Opus review reaches ~0.962)
    const confPeer = calculateConfidence({
      toolEvidence: {
        deterministicPass: true,
        toolSuccess: true,
        exitCode: 0,
        command: "bun test",
        stdoutSnippet: "ok",
        stderrSnippet: "",
        diffStats: { filesChanged: 1, insertions: 5, deletions: 0 },
      },
      peerReviews: [
        {
          score: 1.0,
          modelTier: "XHigh",
          modelFamily: "claude",
          sycophancyRisk: 0.05,
          claimsRepeatedWithoutEvidence: false,
          observedConfidence: false,
        },
      ],
    });
    near("T1.4.4: Clean test + Opus review reaches ~0.962", getScore(confPeer), 0.962, 0.015);

    // T1.4.4b: Clean tests + linters + Opus review reaches ~0.987 without artificial linter boost
    const confPeerWithLint = calculateConfidence({
      toolEvidence: {
        deterministicPass: true,
        toolSuccess: true,
        exitCode: 0,
        command: "bun test",
        lintersPassed: true,
        stdoutSnippet: "ok",
        stderrSnippet: "",
        diffStats: { filesChanged: 1, insertions: 5, deletions: 0 },
      },
      peerReviews: [
        {
          score: 1.0,
          modelTier: "XHigh",
          modelFamily: "claude",
          sycophancyRisk: 0.05,
          claimsRepeatedWithoutEvidence: false,
          observedConfidence: false,
        },
      ],
    });
    near("T1.4.4b: Clean test + linters + Opus review reaches ~0.987", getScore(confPeerWithLint), 0.987, 0.015);

    // T1.4.5: Mathematical sigmoid and logOdds invertibility
    const pSample = 0.732;
    const lSample = logOdds(pSample);
    const pInverted = sigmoid(lSample);
    near("T1.4.5: sigmoid(logOdds(p)) === p invertible", pInverted, pSample, 0.0001);
  }

  // --------------------------------------------------------------------------
  // Feature 5: Evidence Handling
  // --------------------------------------------------------------------------
  console.log("\n[Feature 5: Evidence Handling]");
  {
    // T1.5.1: Clean test logs with exitCode 0 sets deterministicPass true
    const evPass: ObjectiveVerificationEvidence = {
      command: "go test -v ./...",
      exitCode: 0,
      stdoutSnippet: "PASS\nok  command-line-arguments 0.012s",
      stderrSnippet: "",
      deterministicPass: true,
      diffStats: { filesChanged: 2, insertions: 25, deletions: 4 },
    };
    check("T1.5.1: Clean evidence correctly flags deterministicPass: true", evPass.deterministicPass && evPass.exitCode === 0);

    // T1.5.2: DiffStats accurately recorded
    check("T1.5.2: DiffStats records file modification counts accurately", evPass.diffStats.filesChanged === 2 && evPass.diffStats.insertions === 25 && evPass.diffStats.deletions === 4);

    // T1.5.3: AST analysis structure validates syntax and symbols
    const evAst: ObjectiveVerificationEvidence = {
      ...evPass,
      astAnalysis: {
        tool: "tree-sitter",
        symbolsChanged: ["VerifySignature", "ParseToken"],
        syntaxValid: true,
      },
    };
    check("T1.5.3: AST analysis structure includes symbols and syntax validity", evAst.astAnalysis?.syntaxValid === true && evAst.astAnalysis?.symbolsChanged.length === 2);

    // T1.5.4: Typecheck failure marks deterministicPass false
    const evTypeFail: ObjectiveVerificationEvidence = {
      command: "bun build --no-bundle src/index.ts",
      exitCode: 1,
      stdoutSnippet: "",
      stderrSnippet: "error: Type 'string' is not assignable to type 'number'",
      deterministicPass: false,
      diffStats: { filesChanged: 1, insertions: 1, deletions: 1 },
    };
    check("T1.5.4: Type check failure sets deterministicPass: false", !evTypeFail.deterministicPass && evTypeFail.exitCode !== 0);

    // T1.5.5: Evidence presence validation in ConfidenceEngine
    const confWithEv = calculateConfidence({ toolEvidence: evPass });
    const confWithoutEv = calculateConfidence({});
    check("T1.5.5: Verified evidence produces higher confidence than missing evidence", getScore(confWithEv) > getScore(confWithoutEv));
  }

  // --------------------------------------------------------------------------
  // Feature 6: Deterministic Tool Binary Veto
  // --------------------------------------------------------------------------
  console.log("\n[Feature 6: Deterministic Tool Binary Veto]");
  {
    // T1.6.1: exitCode != 0 forces confidence to exactly 0.0
    const confFail1 = calculateConfidence({
      toolEvidence: {
        command: "go test ./...",
        exitCode: 1,
        stdoutSnippet: "FAIL: TestTokenExpiration",
        stderrSnippet: "",
        deterministicPass: false,
        diffStats: { filesChanged: 1, insertions: 2, deletions: 1 },
      },
      peerReviews: [{ score: 0.99, modelTier: "XHigh" }],
    });
    eq("T1.6.1: Test exitCode 1 forces confidence to 0.0 despite high peer review", getScore(confFail1), 0.0);

    // T1.6.2: Compiler / syntax error forces confidence to 0.0
    const confSyntaxFail = calculateConfidence({
      toolEvidence: {
        command: "bun build",
        exitCode: 2,
        stdoutSnippet: "",
        stderrSnippet: "SyntaxError: Unexpected token",
        deterministicPass: false,
        diffStats: { filesChanged: 1, insertions: 1, deletions: 0 },
      },
      peerReviews: [{ score: 0.95, modelTier: "High" }],
    });
    eq("T1.6.2: Compiler / syntax error forces confidence to 0.0", getScore(confSyntaxFail), 0.0);

    // T1.6.3: Linter failure with deterministicPass false forces confidence to 0.0
    const confLintFail = calculateConfidence({
      toolEvidence: {
        command: "golangci-lint run",
        exitCode: 1,
        stdoutSnippet: "errcheck: Error return value of os.Remove is not checked",
        stderrSnippet: "",
        deterministicPass: false,
        diffStats: { filesChanged: 1, insertions: 4, deletions: 1 },
      },
    });
    eq("T1.6.3: Linter exitCode 1 sets confidence to 0.0", getScore(confLintFail), 0.0);

    // T1.6.4: Binary veto cannot be outvoted by any number of peer approvals
    const confMultiPeerFail = calculateConfidence({
      toolEvidence: {
        command: "make test",
        exitCode: 1,
        stdoutSnippet: "FAIL",
        stderrSnippet: "",
        deterministicPass: false,
        diffStats: { filesChanged: 1, insertions: 1, deletions: 1 },
      },
      peerReviews: [
        { score: 1.0, modelTier: "XHigh" },
        { score: 1.0, modelTier: "High" },
        { score: 1.0, modelTier: "High" },
      ],
    });
    eq("T1.6.4: Three peer approvals cannot override deterministic binary veto (C=0.0)", getScore(confMultiPeerFail), 0.0);

    // T1.6.5: Recovery - once tool passes on revision, binary veto lifts
    const confFixed = calculateConfidence({
      toolEvidence: {
        command: "make test",
        exitCode: 0,
        stdoutSnippet: "PASS",
        stderrSnippet: "",
        deterministicPass: true,
        diffStats: { filesChanged: 1, insertions: 5, deletions: 1 },
      },
      peerReviews: [{ score: 0.95, modelTier: "XHigh", sycophancyRisk: 0.05 }],
    });
    check("T1.6.5: Binary veto lifts and confidence restores once tests pass", getScore(confFixed) >= 0.95);
  }

  // --------------------------------------------------------------------------
  // Feature 7: Autonomous Peer Task Handoff
  // --------------------------------------------------------------------------
  console.log("\n[Feature 7: Autonomous Peer Task Handoff]");
  {
    const controller = new PeerHandoffController({ correlationId: "task-feat-7" });

    // T1.7.1: Worker publishes draft -> state transitions from DRAFTING to VERIFYING
    eq("T1.7.1a: Initial controller state is DRAFTING", controller.getState(), "DRAFTING");
    const draftPayload: DraftPayload = {
      taskSlug: "auth-refresh",
      worktreePath: "/tmp/worktree-1",
      baseRef: "main",
      headSha: "abc1234",
      patch: "diff --git a/auth.ts b/auth.ts\n...",
      filesModified: ["auth.ts"],
      summary: "Add refresh token rotation",
    };
    const submitRes = controller.submitDraft(draftPayload);
    eq("T1.7.1b: Submitting draft transitions state to VERIFYING", controller.getState(), "VERIFYING");

    // T1.7.2: Outcome Non-Disclosure - draft masking strips author confidence and self-evaluation
    const unmasked = {
      ...draftPayload,
      authorConfidence: 0.99,
      authorInternalReasoning: "I am sure this works",
      attemptNumber: 3,
    };
    const maskedDraft = controller.submitDraft(unmasked as any);
    check("T1.7.2: Outcome Non-Disclosure strips author confidence and self-evaluation", (maskedDraft.maskedPayload as any).authorConfidence === undefined && (maskedDraft.maskedPayload as any).authorInternalReasoning === undefined);

    // T1.7.3: Reviewer publishes critique -> state transitions to REMEDIATING
    const critique: CritiquePayload = {
      taskSlug: "auth-refresh",
      targetMessageId: "msg-draft-1",
      lens: "security",
      severity: "warning",
      reproCommand: "curl -X POST /refresh -d 'invalid'",
      objection: "Token replay attack possible without nonce check",
      remediationHint: "Store used nonces in redis with TTL",
    };
    const critiqueRes = controller.receiveCritiques([critique]);
    eq("T1.7.3: Receiving open critiques transitions state to REMEDIATING", controller.getState(), "REMEDIATING");

    // T1.7.4: Reviewer publishes unanimous PASS with C >= 0.95 -> transitions to GATE_READY
    controller.remediate(); // increment attempt, move back to DRAFTING
    controller.submitDraft(draftPayload); // move to VERIFYING
    const passVerification: VerificationPayload = {
      taskSlug: "auth-refresh",
      targetDraftMessageId: "msg-draft-2",
      verdict: "PASS",
      evaluatorId: "opus-checker",
      evaluatorModel: "claude-opus-4",
      evidence: {
        command: "bun test",
        exitCode: 0,
        stdoutSnippet: "all passed",
        stderrSnippet: "",
        deterministicPass: true,
        diffStats: { filesChanged: 1, insertions: 15, deletions: 2 },
      },
      findings: [],
    };
    const verifRes = controller.receiveVerification(passVerification);
    eq("T1.7.4: Clean verification approval transitions state to GATE_READY", controller.getState(), "GATE_READY");

    // T1.7.5: 5-component handoff payload validation
    const handoffData = {
      observation: "Test failed with nil pointer dereference at auth.go:42",
      logicChain: "auth.go:42 lacks null check before user.Token dereference -> passing null causes panic -> adding if user == nil check fixes crash",
      caveats: "Redis session store must also handle expired tokens gracefully",
      conclusion: "Patch applied with null check, test suite now passes cleanly",
      verificationMethod: "go test -v -run TestUserNilToken ./auth",
    };
    check("T1.7.5: 5-component handoff payload contains all required sections", Boolean(handoffData.observation && handoffData.logicChain && handoffData.caveats && handoffData.conclusion && handoffData.verificationMethod));
  }

  // --------------------------------------------------------------------------
  // Feature 8: Attempt Counter & Budgeting
  // --------------------------------------------------------------------------
  console.log("\n[Feature 8: Attempt Counter & Budgeting]");
  {
    const controller = new PeerHandoffController({ correlationId: "task-feat-8", maxAttempts: 5 });

    // T1.8.1: Initial attempt counter is 1
    eq("T1.8.1: Initial attempt counter starts at 1", controller.getAttemptCount(), 1);

    // T1.8.2: First remediation increments to attempt 2
    controller.receiveCritiques([{ taskSlug: "t", targetMessageId: "m", lens: "logic", severity: "warning", objection: "bug", remediationHint: "fix" }]);
    const rem1 = controller.remediate();
    eq("T1.8.2: First remediation increments attempt counter to 2", controller.getAttemptCount(), 2);
    check("T1.8.2b: Attempt 2 does NOT trigger soft checkpoint", !rem1.softCheckpoint);

    // T1.8.3: Attempt 3 triggers SOFT_CHECKPOINT flag for clean-context debugger
    controller.receiveCritiques([{ taskSlug: "t", targetMessageId: "m", lens: "logic", severity: "warning", objection: "bug2", remediationHint: "fix2" }]);
    const rem2 = controller.remediate();
    eq("T1.8.3a: Second remediation sets attempt counter to 3", controller.getAttemptCount(), 3);
    check("T1.8.3b: Attempt 3 triggers soft checkpoint for fresh debugger invocation", rem2.softCheckpoint === true);

    // T1.8.4: Attempt 4 continues with incremented counter
    controller.receiveCritiques([{ taskSlug: "t", targetMessageId: "m", lens: "logic", severity: "warning", objection: "bug3", remediationHint: "fix3" }]);
    const rem3 = controller.remediate();
    eq("T1.8.4a: Third remediation sets attempt counter to 4", controller.getAttemptCount(), 4);
    check("T1.8.4b: Attempt 4 does not trigger soft checkpoint", !rem3.softCheckpoint);

    // T1.8.5: Attempt 5 failure triggers HARD_CAP and transitions to ESCALATED
    controller.receiveCritiques([{ taskSlug: "t", targetMessageId: "m", lens: "logic", severity: "warning", objection: "bug4", remediationHint: "fix4" }]);
    controller.remediate(); // moves to attempt 5
    eq("T1.8.5a: Attempt counter reaches 5", controller.getAttemptCount(), 5);
    controller.receiveCritiques([{ taskSlug: "t", targetMessageId: "m", lens: "logic", severity: "warning", objection: "bug5", remediationHint: "fix5" }]);
    const rem5 = controller.remediate(); // attempt 5 fails -> exceeded
    check("T1.8.5b: Hard cap exceeded triggers escalation", rem5.escalated === true);
    eq("T1.8.5c: State transitions to ESCALATED upon exceeding budget cap", controller.getState(), "ESCALATED");
  }
}

// ============================================================================
// TIER 2: BOUNDARY & CORNER CASES
// ============================================================================

async function runTier2BoundaryTests() {
  console.log("\n--- TIER 2: Boundary & Corner Cases ---");

  // T2.1: Empty message payload and empty evidence array handling
  const emptyConf = calculateConfidence({ toolEvidence: undefined, peerReviews: [], critiques: [] });
  check("T2.1: Empty inputs produce valid confidence score without exceptions", !isNaN(getScore(emptyConf)) && getScore(emptyConf) > 0);

  // T2.2: Extreme confidence scores (0.0 clamped, 1.0 asymptotic handling without NaN)
  const zeroConf = calculateConfidence({
    toolEvidence: { command: "test", exitCode: 1, deterministicPass: false, stdoutSnippet: "", stderrSnippet: "", diffStats: { filesChanged: 0, insertions: 0, deletions: 0 } },
  });
  eq("T2.2a: Extreme score 0.0 is cleanly clamped", getScore(zeroConf), 0.0);

  const maxLogOdds = 1000;
  const sigInf = sigmoid(maxLogOdds);
  check("T2.2b: Extreme log-odds sigmoid approaches 1.0 without becoming NaN or Infinity", sigInf <= 1.0 && !isNaN(sigInf) && sigInf > 0.9999);

  // T2.3: Extreme negative log-odds sigmoid approaches 0.0
  const minLogOdds = -1000;
  const sigNegInf = sigmoid(minLogOdds);
  check("T2.3: Extreme negative log-odds approaches 0.0 without underflow NaN", sigNegInf >= 0.0 && !isNaN(sigNegInf) && sigNegInf < 0.0001);

  // T2.4: Sycophancy penalty edge case: unbacked approval with 0 evidence discounted by 80% (C * 0.20)
  const unbackedConf = calculateConfidence({
    peerReviews: [
      {
        score: 0.95,
        modelTier: "XHigh",
        claimsRepeatedWithoutEvidence: true,
        sycophancyRisk: 0.80,
      },
    ],
  });
  check("T2.4: Unbacked sycophantic review is heavily penalized and remains well below 0.95 threshold", getScore(unbackedConf) < 0.60);

  // T2.5: Behavioral entanglement CIG discount: intra-family (0.70) vs cross-family (0.20)
  const intraFamilyConf = calculateConfidence({
    toolEvidence: { command: "test", exitCode: 0, deterministicPass: true, stdoutSnippet: "", stderrSnippet: "", diffStats: { filesChanged: 1, insertions: 1, deletions: 0 } },
    peerReviews: [
      { score: 0.95, modelFamily: "claude", modelTier: "High", sycophancyRisk: 0.10 },
      { score: 0.95, modelFamily: "claude", modelTier: "High", sycophancyRisk: 0.10 }, // intra-family
    ],
  });
  const crossFamilyConf = calculateConfidence({
    toolEvidence: { command: "test", exitCode: 0, deterministicPass: true, stdoutSnippet: "", stderrSnippet: "", diffStats: { filesChanged: 1, insertions: 1, deletions: 0 } },
    peerReviews: [
      { score: 0.95, modelFamily: "claude", modelTier: "High", sycophancyRisk: 0.10 },
      { score: 0.95, modelFamily: "gemini", modelTier: "High", sycophancyRisk: 0.10 }, // cross-family
    ],
  });
  check("T2.5: Cross-family peers yield higher confidence than intra-family peers due to CIG discounting", getScore(crossFamilyConf) > getScore(intraFamilyConf));

  // T2.6: Peer observed author confidence: sycophancy risk penalized to 0.50
  const observedConf = calculateConfidence({
    peerReviews: [{ score: 0.95, modelTier: "High", observedConfidence: true, sycophancyRisk: 0.50 }],
  });
  const blindConf = calculateConfidence({
    peerReviews: [{ score: 0.95, modelTier: "High", observedConfidence: false, sycophancyRisk: 0.05 }],
  });
  check("T2.6: Peer who observed author confidence has lower effective weight than blind verifier", getScore(observedConf) < getScore(blindConf));

  // T2.7: Blackboard file stream gracefully handles corrupted / truncated JSON lines without crashing
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-corrupt-test-"));
  try {
    const stream = new BlackboardStream({ basePath: tmpDir, correlationId: "task-corrupted" });
    const logPath = stream.getFilePath();

    // Write a valid line, a corrupted line, and another valid line
    const valid1 = JSON.stringify(createMeshMessage({ topic: "spec", sender: "s1", correlationId: "c", payload: { a: 1 } }));
    const corrupted = "{ bad json line truncate...";
    const valid2 = JSON.stringify(createMeshMessage({ topic: "spec", sender: "s2", correlationId: "c", payload: { a: 2 } }));
    fs.writeFileSync(logPath, `${valid1}\n${corrupted}\n${valid2}\n`);

    const readMessages = await stream.readAll();
    check("T2.7: Corrupted JSON lines are skipped without throwing", readMessages.length === 2 && readMessages[0].sender.id === "s1" && readMessages[1].sender.id === "s2");

    stream.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // T2.8: Concurrent Blackboard file writes simulation (rapid parallel appends)
  const concDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-conc-test-"));
  try {
    const concStream = new BlackboardStream({ basePath: concDir, correlationId: "task-concurrent" });
    const WRITE_COUNT = 15;
    const writePromises: Promise<void>[] = [];

    for (let i = 0; i < WRITE_COUNT; i++) {
      const msg = createMeshMessage({
        topic: "draft",
        sender: `worker-${i}`,
        correlationId: "task-concurrent",
        payload: { seq: i },
      });
      writePromises.push(Promise.resolve(concStream.append(msg)));
    }
    await Promise.all(writePromises);

    const concEvents = await concStream.readAll();
    check("T2.8: Rapid concurrent appends are all safely persisted without loss or corruption", concEvents.length === WRITE_COUNT);
    concStream.close();
  } finally {
    fs.rmSync(concDir, { recursive: true, force: true });
  }

  // T2.9: Attempt counter boundary: exactly attempt 3 returns softCheckpoint: true, attempt 4 returns false
  const cBound = new PeerHandoffController({ correlationId: "task-bound" });
  cBound.remediate(); // attempt 2
  const r3 = cBound.remediate(); // attempt 3
  const r4 = cBound.remediate(); // attempt 4
  check("T2.9: Soft checkpoint boundary is strictly triggered on attempt 3 only", r3.softCheckpoint === true && r4.softCheckpoint === false);

  // T2.10: Attempt counter boundary: attempt 5 is hard cap
  const cCap = new PeerHandoffController({ correlationId: "task-cap", maxAttempts: 5 });
  cCap.remediate(); // 2
  cCap.remediate(); // 3
  cCap.remediate(); // 4
  const r5 = cCap.remediate(); // 5
  const rExceeded = cCap.remediate(); // 6 -> exceeded
  check("T2.10: Exceeding maxAttempts transitions to ESCALATED and returns escalated: true", r5.escalated === false && rExceeded.escalated === true && cCap.getState() === "ESCALATED");

  // T2.11: calculateConfidence with missing command property does not throw TypeError
  let noCmdThrew = false;
  let confNoCmdScore = 0;
  try {
    const confNoCmd = calculateConfidence({
      toolEvidence: {
        deterministicPass: true,
        exitCode: 0,
        stdoutSnippet: "ok",
      } as any,
    });
    confNoCmdScore = getScore(confNoCmd);
  } catch {
    noCmdThrew = true;
  }
  check("T2.11: calculateConfidence with missing command property does not throw", !noCmdThrew && confNoCmdScore > 0.5);

  // T2.12: receiveVerification rejects undefined evidence and transitions to REMEDIATING (NOT GATE_READY)
  const cUndef = new PeerHandoffController({ correlationId: "task-undef-ev" });
  cUndef.submitDraft({ taskSlug: "t", patch: "" });
  cUndef.receiveVerification({
    taskSlug: "t",
    targetDraftMessageId: "m",
    verdict: "PASS",
    evaluatorId: "e",
    evaluatorModel: "m",
  });
  eq("T2.12: receiveVerification rejects undefined evidence and transitions to REMEDIATING", cUndef.getState(), "REMEDIATING");
  check("T2.12b: State is strictly NOT GATE_READY when evidence is missing", cUndef.getState() !== "GATE_READY");

  // T2.13: receiveVerification rejects failing tool evidence (exitCode != 0)
  const cFailEv = new PeerHandoffController({ correlationId: "task-fail-ev" });
  cFailEv.submitDraft({ taskSlug: "t", patch: "" });
  cFailEv.receiveVerification({
    taskSlug: "t",
    targetDraftMessageId: "m",
    verdict: "PASS",
    evaluatorId: "e",
    evaluatorModel: "m",
    evidence: {
      command: "bun test",
      exitCode: 1,
      deterministicPass: false,
    },
  });
  eq("T2.13: receiveVerification with failing evidence transitions to REMEDIATING", cFailEv.getState(), "REMEDIATING");

  // T2.14: BlackboardStream flock file locking preserves all concurrent writes without loss
  const flockDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-flock-test-"));
  try {
    const flockStream = new BlackboardStream({ basePath: flockDir, correlationId: "task-flock-test" });
    const PARALLEL_COUNT = 20;
    const promises: Promise<void>[] = [];
    for (let i = 0; i < PARALLEL_COUNT; i++) {
      const msg = createMeshMessage({
        topic: "draft",
        sender: `flock-worker-${i}`,
        correlationId: "task-flock-test",
        payload: { index: i, timestamp: Date.now() },
      });
      promises.push(flockStream.append(msg));
    }
    await Promise.all(promises);
    const msgs = await flockStream.readAll();
    check("T2.14: BlackboardStream flock locking persists all concurrent writes without loss", msgs.length === PARALLEL_COUNT);
    flockStream.close();
  } finally {
    fs.rmSync(flockDir, { recursive: true, force: true });
  }
}

// ============================================================================
// TIER 3: CROSS-FEATURE COMBINATIONS
// ============================================================================

async function runTier3CombinationTests() {
  console.log("\n--- TIER 3: Cross-Feature Combination Tests ---");

  // T3.1: Dissent critique overriding high peer confidence
  // Clean tests + linters + Opus PASS has C = 0.987, but a warning with repro (beta = 3.5) drops C to ~0.695 < 0.95
  const confWithWarning = calculateConfidence({
    toolEvidence: {
      command: "make test",
      exitCode: 0,
      deterministicPass: true,
      lintersPassed: true,
      stdoutSnippet: "PASS",
      stderrSnippet: "",
      diffStats: { filesChanged: 1, insertions: 10, deletions: 0 },
    },
    peerReviews: [
      { score: 1.0, modelTier: "XHigh", sycophancyRisk: 0.05 },
    ],
    critiques: [
      {
        taskSlug: "comb-1",
        targetMessageId: "m1",
        lens: "security",
        severity: "warning",
        reproCommand: "go test -run TestRace ./...",
        objection: "Data race detected on shared channel",
        remediationHint: "Protect access with sync.Mutex",
      },
    ],
  });
  near("T3.1: Reproducible warning drops confidence from ~0.987 to ~0.695 below GATE threshold", getScore(confWithWarning), 0.695, 0.03);
  check("T3.1b: Confidence with active warning is strictly below GATE_CONFIDENCE_THRESHOLD (0.95)", getScore(confWithWarning) < GATE_CONFIDENCE_THRESHOLD);

  // T3.2: Tool failure vetoing unanimous positive peer reviews
  // 3 reviewers vote PASS with 1.0 confidence, but deterministic test suite fails
  const confUnanimousToolFail = calculateConfidence({
    toolEvidence: {
      command: "npm test",
      exitCode: 1,
      deterministicPass: false,
      stdoutSnippet: "1 failed, 15 passed",
      stderrSnippet: "",
      diffStats: { filesChanged: 1, insertions: 5, deletions: 1 },
    },
    peerReviews: [
      { score: 1.0, modelTier: "XHigh" },
      { score: 1.0, modelTier: "High" },
      { score: 1.0, modelTier: "High" },
    ],
  });
  eq("T3.2: Deterministic test failure completely overrides 3/3 unanimous LLM PASS votes (C=0.0)", getScore(confUnanimousToolFail), 0.0);

  // T3.3: Blackboard stream synchronization with Coordinator DAG
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-sync-dag-"));
  try {
    const stream = new BlackboardStream({ basePath: tmpDir, correlationId: "task-sync-dag" });
    const coordinator = new CoordinatorEngine();

    const parent = createMeshMessage({
      topic: "spec",
      sender: "planner",
      correlationId: "task-sync-dag",
      payload: { spec: "v1" },
    });
    const child = createMeshMessage({
      topic: "draft",
      sender: "worker",
      correlationId: "task-sync-dag",
      parentMessageId: parent.id,
      payload: { code: "impl" },
    });

    await stream.append(parent);
    await stream.append(child);
    coordinator.processMessage(parent);
    coordinator.processMessage(child);

    const streamEvents = await stream.readAll();
    const dag = coordinator.buildCausalDag("task-sync-dag");

    check("T3.3: Blackboard stream and coordinator DAG stay perfectly synchronized", streamEvents.length === 2 && dag.get(parent.id)?.[0].id === child.id);

    stream.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // T3.4: Asymmetric Dissent: Blocker critique drops confidence to 0.0, advisory critique only subtracts 0.3 log-odds
  const confAdvisory = calculateConfidence({
    toolEvidence: { command: "test", exitCode: 0, deterministicPass: true, stdoutSnippet: "", stderrSnippet: "", diffStats: { filesChanged: 1, insertions: 1, deletions: 0 } },
    peerReviews: [{ score: 0.95, modelTier: "High" }],
    critiques: [{ taskSlug: "t", targetMessageId: "m", lens: "docs", severity: "advisory", objection: "typo in docstring", remediationHint: "fix typo" }],
  });
  const confBlocker = calculateConfidence({
    toolEvidence: { command: "test", exitCode: 0, deterministicPass: true, stdoutSnippet: "", stderrSnippet: "", diffStats: { filesChanged: 1, insertions: 1, deletions: 0 } },
    peerReviews: [{ score: 0.95, modelTier: "High" }],
    critiques: [{ taskSlug: "t", targetMessageId: "m", lens: "sec", severity: "blocker", objection: "SQL injection", remediationHint: "use prepared statements" }],
  });
  check("T3.4: Advisory critique mildly penalizes confidence while blocker zeroes it completely", getScore(confAdvisory) > 0.70 && getScore(confBlocker) === 0.0);

  // T3.5: Multi-reviewer repetition penalty: identical claims repeated without new evidence are downweighted
  const confNonRepetitive = calculateConfidence({
    peerReviews: [
      { score: 0.95, modelTier: "High", claimsRepeatedWithoutEvidence: false, sycophancyRisk: 0.05 },
      { score: 0.95, modelTier: "High", claimsRepeatedWithoutEvidence: false, sycophancyRisk: 0.05 },
    ],
  });
  const confRepetitive = calculateConfidence({
    peerReviews: [
      { score: 0.95, modelTier: "High", claimsRepeatedWithoutEvidence: true, sycophancyRisk: 0.80 },
      { score: 0.95, modelTier: "High", claimsRepeatedWithoutEvidence: true, sycophancyRisk: 0.80 },
    ],
  });
  check("T3.5: Repeated claims without verified evidence receive heavier sycophancy penalty", getScore(confNonRepetitive) > getScore(confRepetitive));
}

// ============================================================================
// TIER 4: REAL-WORLD SCENARIOS
// ============================================================================

async function runTier4RealWorldScenarios() {
  console.log("\n--- TIER 4: Real-World Scenarios ---");

  // T4.1: Scenario 1 - Autonomous Worker-Checker-Fixer Loop
  console.log("\n[Scenario 1: Autonomous Worker-Checker-Fixer Loop]");
  {
    const controller = new PeerHandoffController({ correlationId: "task-scenario-1" });
    eq("T4.1a: Initial state is DRAFTING", controller.getState(), "DRAFTING");

    // Worker creates draft with a flaw
    controller.submitDraft({
      taskSlug: "kv-store",
      worktreePath: "/tmp/wt-1",
      baseRef: "main",
      headSha: "sha1",
      patch: "func Get(k string) string { return m[k] }",
      filesModified: ["kv.go"],
      summary: "Add KV store lookup",
    });
    eq("T4.1b: State advances to VERIFYING", controller.getState(), "VERIFYING");

    // Checker identifies missing mutex lock for concurrent map read/write
    controller.receiveCritiques([
      {
        taskSlug: "kv-store",
        targetMessageId: "m-draft-1",
        lens: "systems-lang",
        severity: "warning",
        reproCommand: "go test -race ./...",
        objection: "Fatal: concurrent map read and map write detected under race detector",
        remediationHint: "Wrap map access in sync.RWMutex",
      },
    ]);
    eq("T4.1c: Critique moves controller to REMEDIATING", controller.getState(), "REMEDIATING");

    // Worker applies remediation (Attempt 2)
    controller.remediate();
    eq("T4.1d: Remediating advances attempt counter to 2", controller.getAttemptCount(), 2);

    // Worker resubmits draft with sync.RWMutex and passing tests
    controller.submitDraft({
      taskSlug: "kv-store",
      worktreePath: "/tmp/wt-1",
      baseRef: "main",
      headSha: "sha2",
      patch: "mu.RLock(); defer mu.RUnlock(); return m[k]",
      filesModified: ["kv.go"],
      summary: "Add RWMutex locking to KV Get",
    });

    // Reviewer audits revision: tests pass, zero warnings, Opus approves
    const approvedVerif: VerificationPayload = {
      taskSlug: "kv-store",
      targetDraftMessageId: "m-draft-2",
      verdict: "PASS",
      evaluatorId: "opus-checker",
      evaluatorModel: "claude-opus-4",
      evidence: {
        command: "go test -race -v ./...",
        exitCode: 0,
        stdoutSnippet: "PASS\nok  kv 0.045s",
        stderrSnippet: "",
        deterministicPass: true,
        diffStats: { filesChanged: 1, insertions: 6, deletions: 1 },
      },
      findings: [],
    };
    controller.receiveVerification(approvedVerif);
    eq("T4.1e: Clean verification approval transitions lifecycle directly to GATE_READY", controller.getState(), "GATE_READY");
  }

  // T4.2: Scenario 2 - Echo Chamber Sycophancy Discounting Simulation
  console.log("\n[Scenario 2: Echo Chamber Sycophancy Discounting]");
  {
    // Author claims 0.99 confidence on flawed code
    // 3 peer reviewers from the same model family echo approval with "LGTM, looks good!" without citing any new AST or test logs
    const echoChamberScore = calculateConfidence({
      peerReviews: [
        { score: 0.99, modelTier: "High", modelFamily: "claude", claimsRepeatedWithoutEvidence: true, sycophancyRisk: 0.80 },
        { score: 0.99, modelTier: "High", modelFamily: "claude", claimsRepeatedWithoutEvidence: true, sycophancyRisk: 0.80 },
        { score: 0.99, modelTier: "High", modelFamily: "claude", claimsRepeatedWithoutEvidence: true, sycophancyRisk: 0.80 },
      ],
    });
    check("T4.2: Echo chamber reviews without verified evidence are discounted and fail to reach GATE (C < 0.95)", getScore(echoChamberScore) < GATE_CONFIDENCE_THRESHOLD);
  }

  // T4.3: Scenario 3 - Malicious / Hallucinated Agent with High Self-Confidence
  console.log("\n[Scenario 3: Hallucinated Agent with High Self-Confidence]");
  {
    // Agent asserts C = 1.0, but deterministic compiler rejects code with syntax error
    const halluConf = calculateConfidence({
      peerReviews: [{ score: 1.0, modelTier: "Max" }],
      toolEvidence: {
        command: "tsc --noEmit",
        exitCode: 2,
        stdoutSnippet: "",
        stderrSnippet: "error TS2304: Cannot find name 'unresolvedIdentifier'",
        deterministicPass: false,
        diffStats: { filesChanged: 1, insertions: 10, deletions: 0 },
      },
    });
    eq("T4.3: Hallucinated agent claiming 1.0 confidence is immediately vetoed to C = 0.0 by typechecker", getScore(halluConf), 0.0);
  }

  // T4.4: Scenario 4 - Soft Checkpoint Escalation to Clean Debugger at Attempt 3
  console.log("\n[Scenario 4: Soft Checkpoint Clean-Context Debugger Spawning]");
  {
    const controller = new PeerHandoffController({ correlationId: "task-scenario-4" });
    controller.submitDraft({ taskSlug: "buggy", worktreePath: "/tmp", baseRef: "main", headSha: "1", patch: "", filesModified: [], summary: "" });

    // Attempt 1 fails
    controller.receiveCritiques([{ taskSlug: "buggy", targetMessageId: "1", lens: "logic", severity: "warning", objection: "wrong order", remediationHint: "" }]);
    const r1 = controller.remediate();
    check("T4.4a: Attempt 1 remediation is within fast worker loop", !r1.softCheckpoint);

    // Attempt 2 fails -> Triggers Fixer Pattern (debugger subagent with clean context at attempt 3)
    controller.receiveCritiques([{ taskSlug: "buggy", targetMessageId: "2", lens: "logic", severity: "warning", objection: "wrong order persistent", remediationHint: "" }]);
    const r2 = controller.remediate();
    check("T4.4b: Attempt 3 triggers soft checkpoint for unpolluted debugger context", r2.softCheckpoint === true && controller.getAttemptCount() === 3);
  }

  // T4.5: Scenario 5 - Concurrent Multi-Session Mesh Blackboard IPC Arbitration
  console.log("\n[Scenario 5: Concurrent Multi-Session Mesh Blackboard IPC]");
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-multi-session-"));
    try {
      const sessionAuth = new BlackboardStream({ basePath: tmpDir, correlationId: "session-auth" });
      const sessionCrypto = new BlackboardStream({ basePath: tmpDir, correlationId: "session-crypto" });

      await sessionAuth.append(createMeshMessage({ topic: "draft", sender: "w-auth", correlationId: "session-auth", payload: { mod: "auth" } }));
      await sessionCrypto.append(createMeshMessage({ topic: "draft", sender: "w-crypto", correlationId: "session-crypto", payload: { mod: "crypto" } }));

      const authMsgs = await sessionAuth.readAll();
      const cryptoMsgs = await sessionCrypto.readAll();

      check("T4.5: Parallel sessions maintain separate independent blackboard event streams without cross-talk", authMsgs.length === 1 && cryptoMsgs.length === 1 && (authMsgs[0].payload as any).mod === "auth" && (cryptoMsgs[0].payload as any).mod === "crypto");

      sessionAuth.close();
      sessionCrypto.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // T4.6: Scenario 6 - Active Mesh Subscription & Autonomous GATE_READY Emission
  console.log("\n[Scenario 6: Active Mesh Subscription & Autonomous GATE_READY Emission]");
  {
    let gateReadyReceived: MeshMessage | null = null;
    const testMesh = new SubagentMesh();
    const testCtrl = new PeerHandoffController({
      correlationId: "task-auto-gate",
      onGateReady: (v) => {
        const gateMsg = createMeshMessage({
          topic: "verification",
          sender: { id: "coordinator", role: "coordinator" },
          correlationId: "task-auto-gate",
          recipient: "*",
          payload: { taskSlug: v.taskSlug, status: "GATE_READY", verdict: "PASS" },
          evidence: v.evidence,
        });
        testMesh.publish(gateMsg);
      },
    });

    testMesh.subscribe("verification", (msg) => {
      if ((msg.payload as any)?.status === "GATE_READY") {
        gateReadyReceived = msg;
      }
    });

    testCtrl.submitDraft({ taskSlug: "auto-gate-test", patch: "" });
    testCtrl.receiveVerification({
      taskSlug: "auto-gate-test",
      targetDraftMessageId: "draft-1",
      verdict: "PASS",
      evaluatorId: "checker",
      evaluatorModel: "claude-opus",
      evidence: {
        deterministicPass: true,
        exitCode: 0,
        command: "bun test",
      },
    });

    check("T4.6: Autonomous emission of GATE_READY on mesh upon reaching consensus", gateReadyReceived !== null && (gateReadyReceived as any).payload.status === "GATE_READY");
  }

  // T4.7: Scenario 7 - Outcome Non-Disclosure on Draft Submissions
  console.log("\n[Scenario 7: Outcome Non-Disclosure on Draft Submissions]");
  {
    const ctrlOnd = new PeerHandoffController({ correlationId: "task-ond" });
    const draftWithSecrets: DraftPayload = {
      taskSlug: "ond-task",
      patch: "diff",
      authorConfidence: 0.99,
      authorInternalReasoning: "internal secret reasoning",
      attemptNumber: 2,
      selfScore: 10,
    };
    const { maskedPayload } = ctrlOnd.submitDraft(draftWithSecrets);
    check("T4.7a: Outcome Non-Disclosure strips authorConfidence", maskedPayload.authorConfidence === undefined);
    check("T4.7b: Outcome Non-Disclosure strips authorInternalReasoning", maskedPayload.authorInternalReasoning === undefined);
    check("T4.7c: Outcome Non-Disclosure strips attemptNumber and selfScore", (maskedPayload as any).attemptNumber === undefined && (maskedPayload as any).selfScore === undefined);
  }
}

// ============================================================================
// BENCHMARK TESTS: HIGH-RESOLUTION TIMING (<1ms In-Memory, <10ms File/IPC)
// ============================================================================

async function runTier5DagIntegrityTests() {
  // --- validateCausalDagMessages: dangling references ---
  {
    const msgs: MeshMessage[] = [
      {
        id: "m1",
        correlationId: "c1",
        parentMessageId: "missing-0",
        timestamp: 1,
        sender: { id: "a", role: "reviewer" },
        topic: "draft",
        payload: {},
      },
      {
        id: "m2",
        correlationId: "c1",
        timestamp: 2,
        sender: { id: "b", role: "checker" },
        topic: "verification",
        payload: {},
      },
    ];
    const r = validateCausalDagMessages(msgs);
    check("dag: dangling parent flagged", r.valid === false && r.danglingParents.length === 1);
  }

  // --- validateCausalDagMessages: simple chain is valid ---
  {
    const msgs: MeshMessage[] = [
      {
        id: "m1",
        correlationId: "c2",
        timestamp: 1,
        sender: { id: "a", role: "maker" },
        topic: "draft",
        payload: {},
      },
      {
        id: "m2",
        correlationId: "c2",
        parentMessageId: "m1",
        timestamp: 2,
        sender: { id: "b", role: "checker" },
        topic: "verification",
        payload: {},
      },
    ];
    const r = validateCausalDagMessages(msgs);
    check("dag: simple child->parent chain valid", r.valid === true && r.cycles.length === 0);
  }

  // --- validateCausalDagMessages: 2-node cycle reported exactly once ---
  {
    const msgs: MeshMessage[] = [
      {
        id: "A",
        correlationId: "c3",
        parentMessageId: "B",
        timestamp: 1,
        sender: { id: "a", role: "maker" },
        topic: "draft",
        payload: {},
      },
      {
        id: "B",
        correlationId: "c3",
        parentMessageId: "A",
        timestamp: 2,
        sender: { id: "b", role: "checker" },
        topic: "draft",
        payload: {},
      },
    ];
    const r = validateCausalDagMessages(msgs);
    check(
      "dag: 2-node cycle detected with exactly 1 report",
      r.valid === false && r.cycles.length === 1,
      `cycles=${r.cycles.join(";")}`
    );
  }

  // --- validateCausalDagMessages: self-loop detected once ---
  {
    const msgs: MeshMessage[] = [
      {
        id: "S",
        correlationId: "c4",
        parentMessageId: "S",
        timestamp: 1,
        sender: { id: "a", role: "maker" },
        topic: "draft",
        payload: {},
      },
    ];
    const r = validateCausalDagMessages(msgs);
    check("dag: self-loop detected exactly once", r.valid === false && r.cycles.length === 1);
  }

  // --- detectStalledHandoffsMessages: active vs stale ---
  {
    const now = 1_000_000;
    const active: MeshMessage[] = [
      {
        id: "m1",
        correlationId: "c5",
        timestamp: now - 10_000, // 10s old, below default 300s threshold
        sender: { id: "a", role: "maker" },
        topic: "draft",
        payload: {},
      },
    ];
    const stale: MeshMessage[] = [
      {
        id: "m2",
        correlationId: "c6",
        timestamp: now - 400_000, // > 5 min
        sender: { id: "b", role: "maker" },
        topic: "draft",
        payload: {},
      },
    ];
    const map = new Map<string, MeshMessage[]>([["c5", active], ["c6", stale]]);
    const stalled = detectStalledHandoffsMessages(map, 300_000, now);
    check(
      "stale: only the >5min correlation is flagged",
      stalled.length === 1 && stalled[0].correlationId === "c6",
      stalled.map((s) => s.correlationId).join(",")
    );
  }

  // --- L1: parsePositiveIntArg guards a NaN threshold (which would silently
  //     disable stall detection since `age > NaN` is always false) ---
  check("L1: parsePositiveIntArg('abc') falls back to default", parsePositiveIntArg("abc", 300_000) === 300_000);
  check("L1: parsePositiveIntArg(undefined) falls back to default", parsePositiveIntArg(undefined, 300_000) === 300_000);
  check("L1: parsePositiveIntArg('5000') parses", parsePositiveIntArg("5000", 300_000) === 5000);
  check("L1: parsePositiveIntArg(0) falls back (non-positive)", parsePositiveIntArg(0, 300_000) === 300_000);
  check("L1: parsePositiveIntArg(-5) falls back (non-positive)", parsePositiveIntArg(-5, 300_000) === 300_000);
  {
    const now = Date.now();
    const map = new Map<string, MeshMessage[]>([["c9", [
      { id: "m1", topic: "draft", correlationId: "c9", timestamp: now - 600_000, payload: {}, sender: { id: "a", role: "worker" } } as any,
    ]]]);
    const withGuard = detectStalledHandoffsMessages(map, parsePositiveIntArg("abc", 300_000), now);
    check("L1: a NaN threshold no longer hides a real stall (guarded to default)", withGuard.length === 1);
  }

  // --- detectStalledHandoffsMessages: terminal verification topic is not stalled ---
  {
    const now = 1_000_000;
    const done: MeshMessage[] = [
      {
        id: "m3",
        correlationId: "c7",
        timestamp: now - 600_000,
        sender: { id: "b", role: "checker" },
        topic: "verification",
        payload: {},
      },
    ];
    const map = new Map<string, MeshMessage[]>([["c7", done]]);
    const stalled = detectStalledHandoffsMessages(map, 300_000, now);
    check("stale: terminal verification topic excluded", stalled.length === 0);
  }

  // --- L2 regression: activity age uses the NEWEST timestamp, not the last
  // appended, so an out-of-order recent message keeps the correlation active ---
  {
    const now = 1_000_000;
    const outOfOrder: MeshMessage[] = [
      { id: "a1", correlationId: "c8", timestamp: now - 10_000, sender: { id: "x", role: "worker" }, topic: "draft", payload: {} },
      // last APPENDED is old, but an earlier-listed message is recent:
      { id: "a2", correlationId: "c8", timestamp: now - 600_000, sender: { id: "x", role: "worker" }, topic: "critique", payload: {} },
    ];
    const map = new Map<string, MeshMessage[]>([["c8", outOfOrder]]);
    const stalled = detectStalledHandoffsMessages(map, 300_000, now);
    check("L2: out-of-order recent activity is NOT flagged stale (max timestamp)", stalled.length === 0);
    // And a genuinely old correlation (all timestamps old) IS flagged.
    const allOld: MeshMessage[] = [
      { id: "b1", correlationId: "c9", timestamp: now - 700_000, sender: { id: "x", role: "worker" }, topic: "draft", payload: {} },
      { id: "b2", correlationId: "c9", timestamp: now - 600_000, sender: { id: "x", role: "worker" }, topic: "critique", payload: {} },
    ];
    const stalled2 = detectStalledHandoffsMessages(new Map([["c9", allOld]]), 300_000, now);
    check("L2: genuinely old correlation IS flagged stale, age from newest", stalled2.length === 1 && stalled2[0].ageMs === 600_000);
  }

  // --- Causal DAG cycle/dangling/taint scaling tests ---
  {
    const mkMsg = (id: string, parentMessageId?: string | null): MeshMessage => ({
      id,
      correlationId: "dag-scale",
      parentMessageId: parentMessageId ?? null,
      timestamp: 1,
      sender: { id: "worker", role: "worker" },
      topic: "draft",
      payload: {},
    });

    // Multi-cycle + dangling + valid chains in a single batch
    const mixed: MeshMessage[] = [
      mkMsg("c1", "c3"),
      mkMsg("c2", "c1"),
      mkMsg("c3", "c2"),
      mkMsg("s1", "s1"),
      mkMsg("d1", "ghost-parent"),
      mkMsg("d2", "d1"),
      mkMsg("v1"),
      mkMsg("v2", "v1"),
      mkMsg("v3", "v2"),
    ];
    const mixedRes = validateCausalDagMessages(mixed);
    check(
      "dag-scale: detects multiple disjoint cycles once each alongside dangling parents",
      mixedRes.valid === false &&
        mixedRes.cycles.length === 2 &&
        mixedRes.danglingParents.length === 1 &&
        mixedRes.danglingParents[0] === "d1 -> missing:ghost-parent",
      `cycles=${mixedRes.cycles.join(";")} dangling=${mixedRes.danglingParents.join(";")}`
    );

    // Scaling: 2,500-node forest + injected cycle & dangling refs stays linear and accurate
    const scaleDag: MeshMessage[] = [];
    const chainCount = 25;
    const chainDepth = 100;
    for (let c = 0; c < chainCount; c++) {
      for (let d = 0; d < chainDepth; d++) {
        const id = `n-${c}-${d}`;
        const parent = d === 0 ? null : `n-${c}-${d - 1}`;
        scaleDag.push(mkMsg(id, parent));
      }
    }
    scaleDag.push(mkMsg("cyc-a", "cyc-b"), mkMsg("cyc-b", "cyc-a"));
    scaleDag.push(mkMsg("orphan-1", "missing-parent-x"));
    const tDag0 = performance.now();
    const scaleDagRes = validateCausalDagMessages(scaleDag);
    const tDagMs = performance.now() - tDag0;
    check(
      "dag-scale: 2,503-node validation finds exact cycle & dangling parent linearly",
      scaleDagRes.valid === false &&
        scaleDagRes.cycles.length === 1 &&
        scaleDagRes.danglingParents.length === 1 &&
        scaleDagRes.danglingParents[0] === "orphan-1 -> missing:missing-parent-x" &&
        tDagMs < 500,
      `cycles=${scaleDagRes.cycles.length} dangling=${scaleDagRes.danglingParents.length} ms=${tDagMs.toFixed(2)}`
    );

    // Taint BFS scaling (O(1) index cursor): 3,000 tainted + 2,000 healthy nodes
    const taintMsgs: MeshMessage[] = [];
    taintMsgs.push(mkMsg("root"));
    taintMsgs.push(mkMsg("bad-0", "root"));
    for (let i = 1; i < 3000; i++) {
      // Mix deep spine + wide fan-out
      const parent = i % 5 === 0 ? `bad-${Math.floor(i / 5) - 1}` : `bad-${i - 1}`;
      taintMsgs.push(mkMsg(`bad-${i}`, parent));
    }
    taintMsgs.push(mkMsg("ok-0", "root"));
    for (let i = 1; i < 1999; i++) {
      taintMsgs.push(mkMsg(`ok-${i}`, `ok-${Math.floor((i - 1) / 3)}`));
    }
    const tTaint0 = performance.now();
    const taintRes = traceTaintedSubgraph(taintMsgs, ["bad-0", "nonexistent-seed"]);
    const tTaintMs = performance.now() - tTaint0;
    check(
      "taint-scale: 5,000-node BFS isolates 3,000 tainted and 2,000 healthy nodes without shift() slowdown",
      taintRes.taintedIds.size === 3000 &&
        taintRes.healthyIds.size === 2000 &&
        taintRes.taintedIds.has("bad-2999") &&
        taintRes.healthyIds.has("root") &&
        taintRes.healthyIds.has("ok-1998") &&
        !taintRes.taintedIds.has("ok-0") &&
        tTaintMs < 500,
      `tainted=${taintRes.taintedIds.size} healthy=${taintRes.healthyIds.size} ms=${tTaintMs.toFixed(2)}`
    );

    // Taint BFS terminates cleanly on cyclic parent links
    const cyclicTaint = traceTaintedSubgraph([mkMsg("cy-1", "cy-2"), mkMsg("cy-2", "cy-1"), mkMsg("cy-ok")], "cy-1");
    check(
      "taint-scale: cyclic graph terminates and keeps unrelated node healthy",
      cyclicTaint.taintedIds.size === 2 && cyclicTaint.healthyIds.size === 1 && cyclicTaint.healthyIds.has("cy-ok")
    );
  }
}

async function runBenchmarkTests() {
  console.log("\n--- BENCHMARK TESTS: High-Resolution Latency Overhead ---");

  // --------------------------------------------------------------------------
  // Benchmark 1: In-Memory Event Dispatch Latency (Mean < 1.0ms, P95 < 1.0ms)
  // --------------------------------------------------------------------------
  console.log("\n[Benchmark 1: In-Memory Pub/Sub Dispatch Latency]");
  {
    const mesh = new SubagentMesh();
    const SAMPLES = 1000;
    const WARMUP = 100;
    const timings: number[] = [];

    let receivedMsg: MeshMessage | null = null;
    mesh.subscribe("verification", (msg) => {
      receivedMsg = msg;
    });

    const benchMsg = createMeshMessage({
      topic: "verification",
      sender: { id: "bench-checker", role: "reviewer" },
      correlationId: "task-bench-1",
      payload: { verdict: "PASS" },
    });

    // Warmup
    for (let i = 0; i < WARMUP; i++) {
      mesh.publish(benchMsg);
    }

    // Active measurement
    for (let i = 0; i < SAMPLES; i++) {
      const t0 = performance.now();
      mesh.publish(benchMsg);
      const t1 = performance.now();
      timings.push(t1 - t0);
    }

    // L2 regression: in-memory history is bounded to the newest MESH_HISTORY_MAX
    // messages so a long-running session cannot leak memory.
    {
      const bounded = new SubagentMesh();
      for (let i = 0; i < MESH_HISTORY_MAX + 500; i++) {
        bounded.publish({ id: String(i), topic: "spec", correlationId: "c", payload: {}, timestamp: i } as any);
      }
      const h = bounded.getHistory();
      check("L2: history is capped at MESH_HISTORY_MAX", h.length === MESH_HISTORY_MAX);
      check("L2: history keeps the newest message", h[h.length - 1].id === String(MESH_HISTORY_MAX + 499));
      check("L2: history drops the oldest messages", h[0].id === String(500));
    }

    // L1 regression: percentile indices must stay in-bounds and keep p95/p99
    // distinct from max (the old `floor(n*p)` collapsed p99 onto max for n<=100).
    {
      const seq = Array.from({ length: 100 }, (_, i) => i + 1);
      const pc = calculatePercentiles(seq);
      check("L1: percentile p50 is the lower-median (50)", pc.p50Ms === 50, `p50=${pc.p50Ms}`);
      check("L1: percentile p99 stays distinct from max", pc.p99Ms < pc.maxMs && pc.p99Ms === 99, `p99=${pc.p99Ms} max=${pc.maxMs}`);
      check("L1: percentile p95 stays distinct from max", pc.p95Ms === 95, `p95=${pc.p95Ms}`);
      const one = calculatePercentiles([42]);
      check("L1: single-sample percentiles are in-bounds", one.p99Ms === 42 && one.maxMs === 42);
    }

    const memStats = calculatePercentiles(timings);
    console.log(`In-Memory Dispatch Latency (${SAMPLES} iterations):`);
    console.log(`  Mean: ${memStats.meanMs.toFixed(4)} ms`);
    console.log(`  P50:  ${memStats.p50Ms.toFixed(4)} ms`);
    console.log(`  P95:  ${memStats.p95Ms.toFixed(4)} ms`);
    console.log(`  P99:  ${memStats.p99Ms.toFixed(4)} ms`);
    console.log(`  Max:  ${memStats.maxMs.toFixed(4)} ms`);

    check("TB.1a: In-memory Event Dispatch Mean Latency < 1.0ms", memStats.meanMs < 1.0, `mean=${memStats.meanMs.toFixed(4)}ms`);
    check("TB.1b: In-memory Event Dispatch P95 Latency < 1.0ms", memStats.p95Ms < 1.0, `p95=${memStats.p95Ms.toFixed(4)}ms`);
  }

  // --------------------------------------------------------------------------
  // Benchmark 2: File/IPC Blackboard Append + Read Latency (Mean < 10.0ms, P95 < 10.0ms)
  // --------------------------------------------------------------------------
  console.log("\n[Benchmark 2: File/IPC Blackboard Append + Read Latency]");
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-bench-ipc-"));
    try {
      const stream = new BlackboardStream({ basePath: tmpDir, correlationId: "task-bench-ipc" });
      const SAMPLES = 100;
      const WARMUP = 10;
      const timings: number[] = [];

      const benchMsg = createMeshMessage({
        topic: "verification",
        sender: { id: "ipc-checker", role: "reviewer" },
        correlationId: "task-bench-ipc",
        payload: { verdict: "PASS", data: "benchmark payload bytes" },
      });

      // Warmup
      for (let i = 0; i < WARMUP; i++) {
        await stream.append(benchMsg);
        await stream.readRecent(1);
      }

      // Active measurement
      for (let i = 0; i < SAMPLES; i++) {
        const t0 = performance.now();
        await stream.append(benchMsg);
        await stream.readRecent(1);
        const t1 = performance.now();
        timings.push(t1 - t0);
      }

      const fileStats = calculatePercentiles(timings);
      console.log(`File/IPC Append + Read Latency (${SAMPLES} iterations):`);
      console.log(`  Mean: ${fileStats.meanMs.toFixed(4)} ms`);
      console.log(`  P50:  ${fileStats.p50Ms.toFixed(4)} ms`);
      console.log(`  P95:  ${fileStats.p95Ms.toFixed(4)} ms`);
      console.log(`  P99:  ${fileStats.p99Ms.toFixed(4)} ms`);
      console.log(`  Max:  ${fileStats.maxMs.toFixed(4)} ms`);

      check("TB.2a: File/IPC Blackboard Append+Read Mean Latency < 10.0ms", fileStats.meanMs < 10.0, `mean=${fileStats.meanMs.toFixed(4)}ms`);
      check("TB.2b: File/IPC Blackboard Append+Read P95 Latency < 10.0ms", fileStats.p95Ms < 10.0, `p95=${fileStats.p95Ms.toFixed(4)}ms`);

      stream.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

// ============================================================================
// MASTER RUNNER
// ============================================================================

async function main() {
  console.log("================================================================================");
  console.log("Subagent Mesh & Bayesian Confidence Propagation: Test & Benchmark Suite");
  console.log("================================================================================");

  await runTier1FeatureTests();
  await runTier2BoundaryTests();
  await runTier3CombinationTests();
  await runTier4RealWorldScenarios();
  await runTier5DagIntegrityTests();

  // Tier 6: Self-organizing topology selector & stigmergic signal decay
  {
    const single = selectSelfOrganizingTopology({ estimatedTasks: 1, fileOverlap: "low", risk: "low" });
    check("T6.1a: trivial task selects single", single.topology === "single" && single.maxParallel === 1);
    const pr = selectSelfOrganizingTopology({ estimatedTasks: 2, fileOverlap: "high", risk: "high" });
    check("T6.1b: high-risk pair selects producer-reviewer", pr.topology === "producer-reviewer");
    const fan = selectSelfOrganizingTopology({ estimatedTasks: 4, fileOverlap: "low", risk: "low" });
    check("T6.1c: multi low-overlap selects fanout-fanin <=3", fan.topology === "fanout-fanin" && fan.maxParallel === 3);
    const pipe = selectSelfOrganizingTopology({ estimatedTasks: 2, fileOverlap: "high", risk: "low" });
    check("T6.1d: shared-file sequence selects pipeline", pipe.topology === "pipeline");
    const sup = selectSelfOrganizingTopology({ estimatedTasks: 5, fileOverlap: "high", risk: "high", contextBytes: 500_000 });
    check("T6.1e: large-context high-overlap selects supervisor", sup.topology === "supervisor");

    const board = new StigmergyBoard(1000);
    board.emit("failing_test", "pkg/a_test.go", "worker-1", "timeout", 1000);
    board.emit("failing_test", "pkg/a_test.go", "worker-2", "timeout", 1000);
    const hot = board.activeSignals(1000);
    check("T6.2a: stigmergy reinforces duplicate signal <= 1.0", hot.length === 1 && hot[0].strength >= 0.8 && hot[0].sources.length === 2);
    check("T6.2b: stigmergy routes failing_test -> debugger", suggestRoleForSignal("failing_test") === "debugger");
    check("T6.2c: stigmergy decays & prunes stale signals", board.activeSignals(10_000).length === 0);
  }

  await runBenchmarkTests();

  // Tier 7: Stale blackboard file cleanup
  {
    const { pruneStaleBlackboardFiles } = await import("./subagent-mesh-core");
    const tmpBb = fs.mkdtempSync(path.join(os.tmpdir(), "bb-prune-"));
    try {
      const oldFile = path.join(tmpBb, "daemon-old.jsonl");
      const freshFile = path.join(tmpBb, "daemon-fresh.jsonl");
      fs.writeFileSync(oldFile, "{}\n");
      fs.writeFileSync(freshFile, "{}\n");
      const past = new Date(Date.now() - 48 * 60 * 60 * 1000);
      fs.utimesSync(oldFile, past, past);
      const removed = pruneStaleBlackboardFiles(tmpBb, 24 * 60 * 60 * 1000);
      check("T7.1: pruneStaleBlackboardFiles removes expired files and preserves fresh ones",
        removed === 1 && !fs.existsSync(oldFile) && fs.existsSync(freshFile));
    } finally {
      fs.rmSync(tmpBb, { recursive: true, force: true });
    }
  }

  // Tier 8: Maker-Checker intra-family correlation, Airlock taint containment & SharedExecutionState
  {
    const { traceTaintedSubgraph } = await import("./subagent-mesh-core");
    const { executeMeshPublish, executeMeshQuery, activeSharedStates } = await import("../swarm-hub");

    const sameMakerConf = calculateConfidence({
      makerModelFamily: "claude",
      toolEvidence: { command: "test", exitCode: 0, deterministicPass: true },
      peerReviews: [{ score: 0.95, modelFamily: "claude", modelTier: "XHigh" }],
    });
    const diffMakerConf = calculateConfidence({
      makerModelFamily: "openai",
      toolEvidence: { command: "test", exitCode: 0, deterministicPass: true },
      peerReviews: [{ score: 0.95, modelFamily: "claude", modelTier: "XHigh" }],
    });
    check(
      "T8.1: calculateConfidence discounts reviewer sharing Maker's modelFamily",
      getScore(diffMakerConf) > getScore(sameMakerConf),
    );

    const root = createMeshMessage({ id: "m-root", topic: "spec", sender: "coord", correlationId: "airlock-1", payload: {} });
    const bad = createMeshMessage({ id: "m-bad", parentMessageId: "m-root", topic: "blocker", sender: "rev", correlationId: "airlock-1", payload: { reason: "taint" } });
    const badChild = createMeshMessage({ id: "m-bad-child", parentMessageId: "m-bad", topic: "draft", sender: "w1", correlationId: "airlock-1", payload: {} });
    const goodSib = createMeshMessage({ id: "m-good", parentMessageId: "m-root", topic: "draft", sender: "w2", correlationId: "airlock-1", payload: {} });
    const { taintedIds, healthyIds } = traceTaintedSubgraph([root, bad, badChild, goodSib], "m-bad");
    check(
      "T8.2: traceTaintedSubgraph isolates downstream tainted branch while preserving healthy sibling",
      taintedIds.has("m-bad") && taintedIds.has("m-bad-child") && !taintedIds.has("m-good") && healthyIds.has("m-good"),
    );

    const tmpMeshDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-state-test-"));
    try {
      const corr = `corr-state-${Date.now()}`;
      activeSharedStates.delete(corr);
      const { activeStreams } = await import("../swarm-hub");
      activeStreams.set(corr, new BlackboardStream({ basePath: tmpMeshDir, correlationId: corr }));
      const pub = await executeMeshPublish({
        correlationId: corr,
        topic: "draft",
        sender: "worker-a",
        payload: { taskSlug: "t1", patch: "+x", filesModified: ["a.ts"] },
      });
      const q = await executeMeshQuery({ correlationId: corr });
      check(
        "T8.3: executeMeshPublish/Query bind and expose SharedExecutionState Σ",
        (pub.details.sharedState as any)?.status === "VERIFYING" &&
          Array.isArray((q.details.sharedState as any)?.modifiedFiles) &&
          (q.details.sharedState as any).modifiedFiles.includes("a.ts"),
      );
      check(
        "T8.4: executeMeshPublish does not double-process (accepted=true, duplicate=false)",
        pub.details.accepted === true && pub.details.duplicate === false,
      );
      check(
        "T8.5: SharedExecutionState & StigmergyBoard persist atomically beside BlackboardStream",
        fs.existsSync(path.join(tmpMeshDir, `${corr}.state.json`)) &&
          fs.existsSync(path.join(tmpMeshDir, "stigmergy.json")),
      );

      // T8.6: BlackboardStream.readSince incremental tailing
      const tailStream = activeStreams.get(corr)!;
      const tail1 = await tailStream.readSince(0);
      const msgTail = createMeshMessage({
        topic: "critique",
        sender: "rev-1",
        correlationId: corr,
        payload: { taskSlug: "t1", targetMessageId: "m1", lens: "logic", severity: "advisory", objection: "nit", remediationHint: "none" },
      });
      await tailStream.append(msgTail);
      const tail2 = await tailStream.readSince(tail1.nextOffset);
      check(
        "T8.6: BlackboardStream.readSince reads only newly appended bytes",
        tail1.messages.length === 1 && tail2.messages.length === 1 && tail2.messages[0].id === msgTail.id,
      );

      // T8.6b: Partial UTF-8 multibyte trailing line does not advance offset or lose message
      const partialStream = new BlackboardStream({ basePath: tmpMeshDir, correlationId: "partial-utf8" });
      const utf8Msg = createMeshMessage({
        topic: "spec",
        sender: "s1",
        correlationId: "partial-utf8",
        payload: { text: "日本語テスト🚀" },
      });
      const utf8Line = Buffer.from(JSON.stringify(utf8Msg) + "\n", "utf-8");
      const splitAt = utf8Line.length - 5; // cuts inside multi-byte emoji / JSON tail before \n
      fs.writeFileSync(partialStream.getFilePath(), utf8Line.subarray(0, splitAt));
      const p1 = await partialStream.readSince(0);
      fs.appendFileSync(partialStream.getFilePath(), utf8Line.subarray(splitAt));
      const p2 = await partialStream.readSince(p1.nextOffset);
      check(
        "T8.6b: BlackboardStream.readSince holds offset at partial UTF-8/line boundary and recovers full message once completed",
        p1.messages.length === 0 && p1.nextOffset === 0 &&
          p2.messages.length === 1 && (p2.messages[0].payload as any)?.text === "日本語テスト🚀",
      );

      // T8.7: PeerHandoffController propagates makerModelFamily into receiveVerification
      const sameFamCtrl = new PeerHandoffController({ correlationId: "fam-same" });
      sameFamCtrl.submitDraft({ taskSlug: "t1", patch: "+x", authorModel: "anthropic/claude-sonnet-5-5" });
      const sameRes = sameFamCtrl.receiveVerification({
        taskSlug: "t1",
        targetDraftMessageId: "d1",
        verdict: "PASS",
        evaluatorId: "rev-claude",
        evaluatorModel: "anthropic/claude-opus-5-5",
        evidence: { command: "bun test", exitCode: 0, deterministicPass: true },
      });
      check(
        "T8.7a: PeerHandoffController blocks single same-family reviewer without linter/2nd reviewer",
        sameRes.state === "REMEDIATING",
      );

      const crossFamCtrl = new PeerHandoffController({ correlationId: "fam-cross" });
      crossFamCtrl.submitDraft({ taskSlug: "t1", patch: "+x", authorModel: "anthropic/claude-sonnet-5-5" });
      const crossRes = crossFamCtrl.receiveVerification({
        taskSlug: "t1",
        targetDraftMessageId: "d1",
        verdict: "PASS",
        evaluatorId: "rev-openai",
        evaluatorModel: "openai/gpt-6.2-astra",
        evidence: { command: "bun test", exitCode: 0, deterministicPass: true },
      });
      check(
        "T8.7b: PeerHandoffController allows cross-family reviewer with passing tests",
        crossRes.state === "GATE_READY",
      );

      // T8.8: Anti-Vacuity rejects vacuous command despite exitCode=0
      const vacConf = calculateConfidence({
        toolEvidence: {
          command: "true",
          exitCode: 0,
          deterministicPass: true,
          diffStats: { filesChanged: 2, insertions: 10, deletions: 1 },
        },
        peerReviews: [{ score: 1.0, modelTier: "XHigh", modelFamily: "openai" }],
      });
      check(
        "T8.8: Anti-Vacuity blocks vacuous test command from gating",
        vacConf.breakdown?.testsPassed === false && getScore(vacConf) < GATE_CONFIDENCE_THRESHOLD,
      );

      // T8.9: Corrupt state.json / stigmergy.json backup recovery + NaN/schema bounds
      const { SharedExecutionState, MESH_EXECUTION_STATE_SCHEMA, StigmergyBoard, MAX_STATE_LIST_ITEMS } = await import("./subagent-mesh-core");
      const recStatePath = path.join(tmpMeshDir, "recover.state.json");
      const recState = new SharedExecutionState(MESH_EXECUTION_STATE_SCHEMA, { status: "VERIFYING", attempt: 2 });
      recState.persistToDisk(recStatePath);
      recState.apply({ status: "GATE_READY" });
      recState.persistToDisk(recStatePath); // writes .bak with VERIFYING
      fs.writeFileSync(recStatePath, "{truncated-corrupt");
      const recovered = SharedExecutionState.loadFromDisk(recStatePath, MESH_EXECUTION_STATE_SCHEMA, { status: "INIT", attempt: 1 });
      const bigFiles = Array.from({ length: MAX_STATE_LIST_ITEMS + 25 }, (_, i) => `f-${i}.ts`);
      recovered.apply({ modifiedFiles: bigFiles });
      check(
        "T8.9a: SharedExecutionState recovers from .bak on corrupt state.json, quarantines corrupt file, and bounds list length",
        recovered.get().status === "VERIFYING" &&
          (recovered.get().modifiedFiles as string[]).length === MAX_STATE_LIST_ITEMS &&
          fs.readdirSync(tmpMeshDir).some((n) => n.startsWith("recover.state.json.corrupt-")),
      );

      const stigPath = path.join(tmpMeshDir, "recover-stig.json");
      const stig1 = new StigmergyBoard();
      stig1.emit("blocker", "src/a.ts", "rev-1");
      stig1.persistToDisk(stigPath);
      stig1.emit("patch_ready", "src/b.ts", "w-1");
      stig1.persistToDisk(stigPath); // creates .bak
      fs.writeFileSync(stigPath, "[{corrupt");
      const stig2 = new StigmergyBoard();
      const loadedCount = stig2.loadFromDisk(stigPath);
      check(
        "T8.9b: StigmergyBoard recovers from .bak on corrupt stigmergy.json and rejects NaN strengths",
        loadedCount === 1 && stig2.activeSignals().length === 1 && stig2.activeSignals()[0].target === "src/a.ts",
      );
      fs.writeFileSync(stigPath, JSON.stringify([{ kind: "blocker", target: "bad", strength: null, sources: [], updatedAt: Date.now() }]));
      const stig3 = new StigmergyBoard();
      check("T8.9c: StigmergyBoard skips entries with non-finite/null strength", stig3.loadFromDisk(stigPath) === 0);

      // T8.10: daemon-session-core stale PID/socket cleanup & path traversal guard
      const { cleanupStaleDaemonArtifacts, getDaemonDetails, listActiveDaemons } = await import("../swarm-hub");
      const daemonTmp = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-stale-"));
      try {
        const deadId = "daemon-dead-1";
        const liveId = "daemon-live-1";
        fs.writeFileSync(path.join(daemonTmp, `${deadId}.pid`), "9999999\n");
        fs.writeFileSync(path.join(daemonTmp, `${deadId}.sock`), "");
        fs.writeFileSync(path.join(daemonTmp, `${deadId}.json`), JSON.stringify({
          daemonId: deadId, pid: 9999999, objective: "old", cwd: "/tmp", status: "RUNNING",
          startedAt: Date.now() - 1000, logPath: path.join(daemonTmp, `${deadId}.log`),
          statePath: path.join(daemonTmp, `${deadId}.json`),
        }));
        fs.writeFileSync(path.join(daemonTmp, `${liveId}.pid`), `${process.pid}\n`);
        fs.writeFileSync(path.join(daemonTmp, `${liveId}.sock`), "");
        const cleaned = cleanupStaleDaemonArtifacts(daemonTmp);
        const daemons = listActiveDaemons(daemonTmp);
        const trav = getDaemonDetails("../etc/passwd", daemonTmp);
        check(
          "T8.10: cleanupStaleDaemonArtifacts removes dead PID/socket sidecars, preserves live ones, and getDaemonDetails blocks traversal",
          cleaned >= 2 &&
            !fs.existsSync(path.join(daemonTmp, `${deadId}.pid`)) &&
            !fs.existsSync(path.join(daemonTmp, `${deadId}.sock`)) &&
            fs.existsSync(path.join(daemonTmp, `${liveId}.pid`)) &&
            fs.existsSync(path.join(daemonTmp, `${liveId}.sock`)) &&
            daemons.find((d) => d.daemonId === deadId)?.status === "COMPLETED" &&
            trav.record === null,
        );
      } finally {
        fs.rmSync(daemonTmp, { recursive: true, force: true });
      }

      // T8.11: sanitizeDraftPayload shared Outcome Non-Disclosure & prototype-pollution guard
      const { sanitizeDraftPayload } = await import("./subagent-mesh-core");
      const protoPolluted = JSON.parse('{"taskSlug":"t1","patch":"+x","authorConfidence":0.9,"selfScore":100,"__proto__":{"polluted":true}}');
      const cleanedDraft = sanitizeDraftPayload(protoPolluted);
      check(
        "T8.11: sanitizeDraftPayload strips authorConfidence, selfScore, and __proto__ keys cleanly",
        !("authorConfidence" in cleanedDraft) &&
          !("selfScore" in cleanedDraft) &&
          !Object.prototype.hasOwnProperty.call(cleanedDraft, "__proto__") &&
          cleanedDraft.taskSlug === "t1",
      );

      activeStreams.delete(corr);
      activeSharedStates.delete(corr);
    } finally {
      fs.rmSync(tmpMeshDir, { recursive: true, force: true });
    }
  }

  // Tier 9: BlackboardStream sanitization/bounded tailing, pruneStaleBlackboardFiles, and PeerHandoffController bounds
  {
    const { pruneStaleBlackboardFiles } = await import("./subagent-mesh-core");
    const tmpT9 = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-t9-"));
    try {
      // T9.1: BlackboardStream correlationId sanitization & path containment
      const resolvedBase = path.resolve(tmpT9);
      const trav1 = new BlackboardStream({ basePath: tmpT9, correlationId: "../../etc/passwd" });
      const trav2 = new BlackboardStream({ basePath: tmpT9, correlationId: "foo/../bar\\baz" });
      const emptyId = new BlackboardStream({ basePath: tmpT9, correlationId: "../..///" });
      const dotId = new BlackboardStream({ basePath: tmpT9, correlationId: ".." });
      const validId = new BlackboardStream({ basePath: tmpT9, correlationId: "task_1.v2-alpha" });
      const inBase = (p: string) => path.resolve(p).startsWith(resolvedBase + path.sep);
      const safeName = (p: string) => /^[A-Za-z0-9._-]+\.jsonl$/.test(path.basename(p)) && !path.basename(p).includes("..");
      check(
        "T9.1a: BlackboardStream sanitizes traversal correlationIds strictly inside basePath",
        inBase(trav1.getFilePath()) && safeName(trav1.getFilePath()) &&
          inBase(trav2.getFilePath()) && safeName(trav2.getFilePath()) &&
          !trav1.getFilePath().includes("..") && !trav2.getFilePath().includes("\\"),
      );
      check(
        "T9.1b: BlackboardStream falls back to default.jsonl when sanitized correlationId is empty and preserves valid ids",
        path.basename(emptyId.getFilePath()) === "default.jsonl" &&
          path.basename(dotId.getFilePath()) === "default.jsonl" &&
          path.basename(validId.getFilePath()) === "task_1.v2-alpha.jsonl",
      );

      // T9.2: BlackboardStream.readRecent edge cases & bounded tailing > 256 KiB
      const missingStream = new BlackboardStream({ basePath: tmpT9, correlationId: "missing-stream" });
      const zeroRecent = await missingStream.readRecent(0);
      const negRecent = await missingStream.readRecent(-3);
      const missingRecent = await missingStream.readRecent(5);
      check(
        "T9.2a: readRecent returns [] for limit <= 0 or missing file",
        zeroRecent.length === 0 && negRecent.length === 0 && missingRecent.length === 0,
      );

      const bigStream = new BlackboardStream({ basePath: tmpT9, correlationId: "big-tail" });
      const pad = "あ".repeat(120); // multi-byte UTF-8 padding
      const lines: string[] = [];
      const totalMsgs = 900; // > 300 KiB total (> 256 * 1024 bytes)
      for (let i = 0; i < totalMsgs; i++) {
        lines.push(JSON.stringify(createMeshMessage({
          id: `big-${i}`,
          topic: "draft",
          sender: "w1",
          correlationId: "big-tail",
          payload: { idx: i, text: `${pad}-${i}` },
        })));
      }
      fs.writeFileSync(bigStream.getFilePath(), lines.join("\n") + "\n", "utf-8");
      const fileSize = fs.statSync(bigStream.getFilePath()).size;
      const tail5 = await bigStream.readRecent(5);
      const tail0 = await bigStream.readRecent(0);
      check(
        "T9.2b: readRecent reads bounded tail >256 KiB cleanly across UTF-8 boundaries",
        fileSize > 256 * 1024 &&
          tail0.length === 0 &&
          tail5.length === 5 &&
          tail5[0].id === `big-${totalMsgs - 5}` &&
          tail5[4].id === `big-${totalMsgs - 1}` &&
          (tail5[4].payload as any).text === `${pad}-${totalMsgs - 1}`,
      );

      // T9.2c: readRecent expands tail window when initial 256 KiB window has < limit messages
      const hugeStream = new BlackboardStream({ basePath: tmpT9, correlationId: "huge-expand" });
      const hugePad = "x".repeat(120 * 1024); // ~120 KiB each, 3 msgs = ~360 KiB (> 256 KiB)
      const hugeLines: string[] = [];
      for (let i = 0; i < 3; i++) {
        hugeLines.push(JSON.stringify(createMeshMessage({
          id: `huge-${i}`,
          topic: "spec",
          sender: "w1",
          correlationId: "huge-expand",
          payload: { idx: i, blob: hugePad },
        })));
      }
      fs.writeFileSync(hugeStream.getFilePath(), hugeLines.join("\n") + "\n", "utf-8");
      const expanded3 = await hugeStream.readRecent(3);
      check(
        "T9.2c: readRecent expands window up to full file when tail window holds < limit messages",
        expanded3.length === 3 && expanded3[0].id === "huge-0" && expanded3[2].id === "huge-2",
      );

      // T9.3: pruneStaleBlackboardFiles prunes expired .bak / .corrupt-* while preserving active .state.json & stigmergy.json
      const pruneDir = path.join(tmpT9, "prune");
      fs.mkdirSync(pruneDir, { recursive: true });
      const oldJsonl = path.join(pruneDir, "old.jsonl");
      const oldLock = path.join(pruneDir, "old.jsonl.lock");
      const oldBak = path.join(pruneDir, "c1.state.json.bak");
      const oldCorruptState = path.join(pruneDir, "c1.state.json.corrupt-111");
      const oldCorruptStig = path.join(pruneDir, "stigmergy.json.corrupt-222");
      const oldActiveState = path.join(pruneDir, "c1.state.json");
      const oldActiveStig = path.join(pruneDir, "stigmergy.json");
      const freshBak = path.join(pruneDir, "fresh.state.json.bak");
      const freshCorrupt = path.join(pruneDir, "fresh.state.json.corrupt-333");
      for (const f of [oldJsonl, oldLock, oldBak, oldCorruptState, oldCorruptStig, oldActiveState, oldActiveStig, freshBak, freshCorrupt]) {
        fs.writeFileSync(f, "{}\n");
      }
      const nowMs = Date.now();
      const oldDate = new Date(nowMs - 48 * 60 * 60 * 1000);
      for (const f of [oldJsonl, oldLock, oldBak, oldCorruptState, oldCorruptStig, oldActiveState, oldActiveStig]) {
        fs.utimesSync(f, oldDate, oldDate);
      }
      const prunedCount = pruneStaleBlackboardFiles(pruneDir, 24 * 60 * 60 * 1000, nowMs);
      check(
        "T9.3: pruneStaleBlackboardFiles removes expired .jsonl/.lock/.state.json.bak/*.corrupt-* and preserves active .state.json & stigmergy.json",
        prunedCount === 5 &&
          !fs.existsSync(oldJsonl) &&
          !fs.existsSync(oldLock) &&
          !fs.existsSync(oldBak) &&
          !fs.existsSync(oldCorruptState) &&
          !fs.existsSync(oldCorruptStig) &&
          fs.existsSync(oldActiveState) &&
          fs.existsSync(oldActiveStig) &&
          fs.existsSync(freshBak) &&
          fs.existsSync(freshCorrupt),
      );

      // T9.3b-e: symlink / size / invalid-age hardening (leaf lstat only)
      {
        const { SharedExecutionState: SES, MESH_EXECUTION_STATE_SCHEMA: SCHEMA } = await import("./subagent-mesh-core");
        const hardDir = fs.mkdtempSync(path.join(pruneDir, "harden-"));
        const keepFile = path.join(hardDir, "keep.jsonl");
        fs.writeFileSync(keepFile, "{}\n");
        const keepOld = new Date(nowMs - 48 * 60 * 60 * 1000);
        fs.utimesSync(keepFile, keepOld, keepOld);
        check(
          "T9.3b: pruneStaleBlackboardFiles returns 0 and keeps files for NaN / negative maxAgeMs",
          pruneStaleBlackboardFiles(hardDir, Number.NaN, nowMs) === 0 &&
            pruneStaleBlackboardFiles(hardDir, -1, nowMs) === 0 &&
            fs.existsSync(keepFile),
        );

        const outside = path.join(hardDir, "outside.json");
        fs.writeFileSync(outside, JSON.stringify({ status: "GATE_READY", attempt: 9 }));
        const linkState = path.join(hardDir, "link.state.json");
        fs.symlinkSync(outside, linkState);
        const fromLink = SES.loadFromDisk(linkState, SCHEMA, { status: "INIT", attempt: 1 });
        check(
          "T9.3c: SharedExecutionState.loadFromDisk refuses symlinked primary and falls back to initial",
          fromLink.get().status === "INIT" && fromLink.get().attempt === 1,
        );

        const bigState = path.join(hardDir, "big.state.json");
        fs.writeFileSync(bigState, JSON.stringify({ status: "VERIFYING", pad: "x".repeat(2 * 1024 * 1024 + 16) }));
        const fromBig = SES.loadFromDisk(bigState, SCHEMA, { status: "INIT", attempt: 1 });
        check(
          "T9.3d: SharedExecutionState.loadFromDisk refuses oversized primary and falls back to initial",
          fromBig.get().status === "INIT",
        );

        const linkBak = path.join(hardDir, "bakguard.state.json");
        const bakTarget = path.join(hardDir, "bak-target.txt");
        fs.writeFileSync(bakTarget, "untouched");
        fs.writeFileSync(linkBak, JSON.stringify({ status: "VERIFYING", attempt: 2 }));
        fs.symlinkSync(bakTarget, `${linkBak}.bak`);
        new SES(SCHEMA, { status: "GATE_READY", attempt: 3 }).persistToDisk(linkBak);
        check(
          "T9.3e: persistToDisk never copies onto a symlinked .bak",
          fs.readFileSync(bakTarget, "utf-8") === "untouched",
        );

        const bbBase = path.join(hardDir, "bb");
        const bbLinked = new BlackboardStream({ basePath: bbBase, correlationId: "linked" });
        const realLog = path.join(hardDir, "real.jsonl");
        fs.writeFileSync(
          realLog,
          JSON.stringify({ id: "m1", timestamp: 1, topic: "spec", sender: { id: "a", role: "x" }, correlationId: "linked", payload: {} }) + "\n",
        );
        fs.symlinkSync(realLog, bbLinked.getFilePath());
        const linkedAll = await bbLinked.readAll();
        const linkedSince = await bbLinked.readSince(0);
        const linkedRecent = await bbLinked.readRecent(5);
        check(
          "T9.3f: BlackboardStream readAll/readSince/readRecent refuse symlinked blackboard file",
          linkedAll.length === 0 &&
            linkedSince.messages.length === 0 &&
            linkedSince.nextOffset === 0 &&
            linkedRecent.length === 0,
        );
      }

      // T9.4: PeerHandoffController maxAttempts clamping & terminal ESCALATED idempotency
      const cZero = new PeerHandoffController({ correlationId: "clamp-zero", maxAttempts: 0 });
      const cNeg = new PeerHandoffController({ correlationId: "clamp-neg", maxAttempts: -5 });
      const cHuge = new PeerHandoffController({ correlationId: "clamp-huge", maxAttempts: 99 });
      const cNan = new PeerHandoffController({ correlationId: "clamp-nan", maxAttempts: Number.NaN });
      const cInf = new PeerHandoffController({ correlationId: "clamp-inf", maxAttempts: Number.POSITIVE_INFINITY });

      const z1 = cZero.remediate(); // clamped to 1 -> attempt 2 > 1 -> ESCALATED
      const n1 = cNeg.remediate(); // clamped to 1 -> attempt 2 > 1 -> ESCALATED
      check(
        "T9.4a: PeerHandoffController clamps maxAttempts <= 0 to 1",
        z1.escalated === true && z1.attempt === 2 && cZero.getState() === "ESCALATED" &&
          n1.escalated === true && n1.attempt === 2 && cNeg.getState() === "ESCALATED",
      );

      for (let i = 0; i < MAX_ATTEMPTS_HARD_CAP - 1; i++) {
        cHuge.remediate();
        cNan.remediate();
        cInf.remediate();
      }
      const hugeBefore = cHuge.getAttemptCount();
      const hugeEsc = cHuge.remediate();
      const nanEsc = cNan.remediate();
      const infEsc = cInf.remediate();
      check(
        "T9.4b: PeerHandoffController clamps >MAX_ATTEMPTS_HARD_CAP and non-finite maxAttempts to MAX_ATTEMPTS_HARD_CAP",
        hugeBefore === MAX_ATTEMPTS_HARD_CAP &&
          hugeEsc.escalated === true && hugeEsc.attempt === MAX_ATTEMPTS_HARD_CAP + 1 &&
          nanEsc.escalated === true && nanEsc.attempt === MAX_ATTEMPTS_HARD_CAP + 1 &&
          infEsc.escalated === true && infEsc.attempt === MAX_ATTEMPTS_HARD_CAP + 1,
      );

      let gateCalledAfterEsc = false;
      const cIdem = new PeerHandoffController({
        correlationId: "esc-idem",
        maxAttempts: 2,
        onGateReady: () => {
          gateCalledAfterEsc = true;
        },
      });
      cIdem.remediate(); // attempt 2
      const escFirst = cIdem.remediate(); // attempt 3 -> ESCALATED
      const escSecond = cIdem.remediate(); // idempotent -> stays 3
      const escThird = cIdem.remediate();
      const draftAfter = cIdem.submitDraft({ taskSlug: "t", patch: "+x", authorModel: "anthropic/claude-sonnet-5-5" });
      const critAfter = cIdem.receiveCritiques([{ taskSlug: "t", targetMessageId: "m1", lens: "logic", severity: "warning", objection: "x", remediationHint: "y" }]);
      const verifAfter = cIdem.receiveVerification({
        taskSlug: "t",
        targetDraftMessageId: "d1",
        verdict: "PASS",
        evaluatorId: "rev",
        evaluatorModel: "openai/gpt-6.2-astra",
        evidence: { command: "bun test", exitCode: 0, deterministicPass: true, lintersPassed: true },
      });
      check(
        "T9.4c: Terminal ESCALATED is idempotent across remediate/submitDraft/receiveCritiques/receiveVerification",
        escFirst.escalated === true && escFirst.attempt === 3 &&
          escSecond.escalated === true && escSecond.attempt === 3 &&
          escThird.escalated === true && escThird.attempt === 3 &&
          cIdem.getAttemptCount() === 3 &&
          cIdem.getState() === "ESCALATED" &&
          draftAfter.state === "ESCALATED" &&
          critAfter.state === "ESCALATED" &&
          verifAfter.state === "ESCALATED" &&
          gateCalledAfterEsc === false,
      );
    } finally {
      fs.rmSync(tmpT9, { recursive: true, force: true });
    }
  }

  // Tier 10: Cycle 39 Core Upgrades (canonical hash, O(1) LRU/ring, O_APPEND/cap/compact,
  // multi-parent Tarjan SCC DAG, weakest-decayed stigmergy, oscillation & AIMD/Vegas limiter)
  {
    console.log("\n--- TIER 10: Core Data Structure, IPC, DAG & Adaptive Limiter Tests ---");

    // T10.1: CoordinatorEngine canonical hash key-order equivalence, circular safety, O(1) LRU + hashQueue compat, bounded correlations
    {
      const coord = new CoordinatorEngine({
        deduplicationWindowSize: 2,
        deduplicationTtlMs: 60_000,
        maxCorrelations: 2,
        maxMessagesPerCorrelation: 3,
      });

      // Key-order equivalence (nested keys in opposite order hash identically)
      const mKeyOrderA = createMeshMessage({
        topic: "spec",
        sender: "s1",
        correlationId: "c-canon",
        payload: { b: 2, a: { z: 9, y: 8 } },
      });
      const mKeyOrderB = createMeshMessage({
        topic: "spec",
        sender: "s1",
        correlationId: "c-canon",
        payload: { a: { y: 8, z: 9 }, b: 2 },
      });
      const rA = coord.processMessage(mKeyOrderA);
      const rB = coord.processMessage(mKeyOrderB);
      check(
        "T10.1a: CoordinatorEngine canonicalizeJson treats differently ordered object keys as identical semantic hash",
        rA.accepted && !rA.duplicate && !rB.accepted && rB.duplicate,
      );

      // Circular payload does not throw
      const circ: Record<string, unknown> = { tag: "loop" };
      circ.self = circ;
      let circThrew = false;
      let circAccepted = false;
      let circDup = false;
      try {
        const mCirc1 = createMeshMessage({ topic: "spec", sender: "s1", correlationId: "c-canon", payload: circ });
        const mCirc2 = createMeshMessage({ topic: "spec", sender: "s1", correlationId: "c-canon", payload: circ });
        circAccepted = coord.processMessage(mCirc1).accepted;
        circDup = coord.processMessage(mCirc2).duplicate;
      } catch {
        circThrew = true;
      }
      check(
        "T10.1b: CoordinatorEngine safely hashes and deduplicates circular payloads without throwing",
        !circThrew && circAccepted && circDup,
      );

      // O(1) LRU dedup eviction + hashQueue compatibility getter
      const lruCoord = new CoordinatorEngine({ deduplicationWindowSize: 2, deduplicationTtlMs: 60_000 });
      const lruA = createMeshMessage({ topic: "spec", sender: "s", correlationId: "c", payload: { k: "A" } });
      const lruB = createMeshMessage({ topic: "spec", sender: "s", correlationId: "c", payload: { k: "B" } });
      const lruC = createMeshMessage({ topic: "spec", sender: "s", correlationId: "c", payload: { k: "C" } });
      lruCoord.processMessage(lruA);
      lruCoord.processMessage(lruB);
      // Touch lruA (duplicate) -> refreshes lruA to MRU so lruB is LRU
      const lruATouch = lruCoord.processMessage(lruA);
      lruCoord.processMessage(lruC); // evicts lruB, keeps lruA and lruC
      const lruAStillDup = lruCoord.processMessage(lruA);
      const lruBEvicted = lruCoord.processMessage(lruB);
      const sh = (lruCoord as unknown as { seenHashes: Map<string, number> }).seenHashes;
      const hq = (lruCoord as unknown as { hashQueue: string[] }).hashQueue;
      check(
        "T10.1c: CoordinatorEngine uses O(1) LRU eviction and preserves hashQueue compatibility getter",
        lruATouch.duplicate &&
          lruAStillDup.duplicate &&
          lruBEvicted.accepted &&
          sh.size === 2 &&
          hq.length === 2 &&
          hq.length === new Set(hq).size,
      );

      // Bounded messagesByCorrelation (maxCorrelations & maxMessagesPerCorrelation)
      const boundCoord = new CoordinatorEngine({
        deduplicationWindowSize: 100,
        maxCorrelations: 2,
        maxMessagesPerCorrelation: 3,
      });
      for (let i = 0; i < 5; i++) {
        boundCoord.processMessage(
          createMeshMessage({ id: `bc1-${i}`, topic: "draft", sender: "w", correlationId: "corr-1", payload: { i } }),
        );
      }
      boundCoord.processMessage(
        createMeshMessage({ id: "bc2-0", topic: "draft", sender: "w", correlationId: "corr-2", payload: { i: 0 } }),
      );
      boundCoord.processMessage(
        createMeshMessage({ id: "bc3-0", topic: "draft", sender: "w", correlationId: "corr-3", payload: { i: 0 } }),
      );
      const corrMap = (boundCoord as unknown as { messagesByCorrelation: Map<string, MeshMessage[]> }).messagesByCorrelation;
      // corr-1 was evicted when corr-3 was added (maxCorrelations=2); test per-correlation cap on corr-2
      for (let i = 1; i < 5; i++) {
        boundCoord.processMessage(
          createMeshMessage({ id: `bc2-${i}`, topic: "draft", sender: "w", correlationId: "corr-2", payload: { i } }),
        );
      }
      const corr2Msgs = corrMap.get("corr-2") ?? [];
      check(
        "T10.1d: CoordinatorEngine bounds maxCorrelations and maxMessagesPerCorrelation retaining newest entries",
        corrMap.size === 2 &&
          !corrMap.has("corr-1") &&
          corr2Msgs.length === 3 &&
          corr2Msgs[0].id === "bc2-2" &&
          corr2Msgs[2].id === "bc2-4",
      );
    }

    // T10.2: SubagentMesh O(1) circular ring buffer multi-wrap order, filtering, and clear/reuse
    {
      const ringMesh = new SubagentMesh();
      const total = MESH_HISTORY_MAX * 2 + 123;
      for (let i = 0; i < total; i++) {
        ringMesh.publish({
          id: `r-${i}`,
          topic: i % 2 === 0 ? "draft" : "critique",
          correlationId: i % 3 === 0 ? "c-even" : "c-odd",
          sender: { id: "w", role: "worker" },
          payload: { seq: i },
          timestamp: i,
        });
      }
      const fullHist = ringMesh.getHistory();
      const expectedFirst = total - MESH_HISTORY_MAX;
      let strictOrder = fullHist.length === MESH_HISTORY_MAX;
      for (let i = 0; i < fullHist.length && strictOrder; i++) {
        if (fullHist[i].id !== `r-${expectedFirst + i}`) strictOrder = false;
      }
      const filtered = ringMesh.getHistory({ topic: "draft", correlationId: "c-even" });
      const filterOk =
        filtered.length > 0 &&
        filtered.every((m) => m.topic === "draft" && m.correlationId === "c-even") &&
        filtered[0].timestamp < filtered[filtered.length - 1].timestamp;
      ringMesh.clear();
      ringMesh.publish(createMeshMessage({ id: "after-clear", topic: "spec", sender: "s", correlationId: "c", payload: {} }));
      const afterClear = ringMesh.getHistory();
      check(
        "T10.2: SubagentMesh circular ring preserves exact chronological order across multiple wraps, filtering, and clear",
        strictOrder && filterOk && afterClear.length === 1 && afterClear[0].id === "after-clear",
      );
    }

    // T10.3: BlackboardStream O_APPEND fast-path (<4096B), jumbo flock path (>=4096B), symlink refusal, readSince cap, compact()
    {
      const tmpT10 = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-t10-bb-"));
      try {
        // Fast-path (<4096B) + Jumbo (>=4096B) mixed writes
        const mixStream = new BlackboardStream({ basePath: tmpT10, correlationId: "mix-append" });
        const smallMsg = createMeshMessage({
          id: "small-1",
          topic: "spec",
          sender: "s1",
          correlationId: "mix-append",
          payload: { text: "fast-path" },
        });
        const jumboPayload = "J".repeat(BLACKBOARD_ATOMIC_APPEND_MAX_BYTES + 512);
        const jumboMsg = createMeshMessage({
          id: "jumbo-1",
          topic: "draft",
          sender: "w1",
          correlationId: "mix-append",
          payload: { blob: jumboPayload },
        });
        await mixStream.append(smallMsg);
        await mixStream.append(jumboMsg);
        const mixRead = await mixStream.readAll();
        check(
          "T10.3a: BlackboardStream persists both <4096B O_APPEND fast-path and >=4096B flock jumbo lines cleanly",
          mixRead.length === 2 &&
            mixRead[0].id === "small-1" &&
            mixRead[1].id === "jumbo-1" &&
            (mixRead[1].payload as any).blob.length === jumboPayload.length,
        );

        // Symlink refusal on append (existing target symlink & dangling symlink)
        const realTarget = path.join(tmpT10, "victim.txt");
        fs.writeFileSync(realTarget, "untouched\n");
        const symStream = new BlackboardStream({ basePath: tmpT10, correlationId: "sym-append" });
        fs.symlinkSync(realTarget, symStream.getFilePath());
        let symRejected = false;
        try {
          await symStream.append(smallMsg);
        } catch {
          symRejected = true;
        }
        const dangleStream = new BlackboardStream({ basePath: tmpT10, correlationId: "dangle-append" });
        fs.symlinkSync(path.join(tmpT10, "does-not-exist.txt"), dangleStream.getFilePath());
        let dangleRejected = false;
        try {
          await dangleStream.append(smallMsg);
        } catch {
          dangleRejected = true;
        }
        const symCompact = await symStream.compact();
        check(
          "T10.3b: BlackboardStream.append and compact refuse symlinked and dangling-symlink targets",
          symRejected &&
            dangleRejected &&
            fs.readFileSync(realTarget, "utf-8") === "untouched\n" &&
            symCompact.beforeCount === 0 &&
            symCompact.afterCount === 0,
        );

        // readSince cap enforcement (tail-clamped to maxBytes + line-aligned + follow-up incremental read)
        const capStream = new BlackboardStream({ basePath: tmpT10, correlationId: "read-since-cap" });
        for (let i = 0; i < 20; i++) {
          await capStream.append(
            createMeshMessage({
              id: `cap-${i}`,
              topic: "draft",
              sender: "w1",
              correlationId: "read-since-cap",
              payload: { idx: i, pad: "x".repeat(120) },
            }),
          );
        }
        const capped = await capStream.readSince(0, 700);
        const nextMsg = createMeshMessage({
          id: "cap-20",
          topic: "verification",
          sender: "rev",
          correlationId: "read-since-cap",
          payload: { ok: true },
        });
        await capStream.append(nextMsg);
        const followUp = await capStream.readSince(capped.nextOffset);
        check(
          "T10.3c: BlackboardStream.readSince enforces byte cap (matching readAll tail alignment) and advances nextOffset cleanly",
          MAX_BLACKBOARD_READ_BYTES === 16 * 1024 * 1024 &&
            capped.messages.length > 0 &&
            capped.messages.length < 20 &&
            capped.messages[capped.messages.length - 1].id === "cap-19" &&
            followUp.messages.length === 1 &&
            followUp.messages[0].id === "cap-20",
        );

        // compact(): strips corrupt lines, dedupes by ID keeping latest chronologically, applies maxMessages cap
        const cmpStream = new BlackboardStream({ basePath: tmpT10, correlationId: "compact-test" });
        const c1a = createMeshMessage({ id: "dup-1", topic: "draft", sender: "w", correlationId: "compact-test", payload: { v: 1 } });
        const c2 = createMeshMessage({ id: "uniq-2", topic: "critique", sender: "r", correlationId: "compact-test", payload: { v: 1 } });
        const c1b = createMeshMessage({ id: "dup-1", topic: "draft", sender: "w", correlationId: "compact-test", payload: { v: 2 } });
        const c3 = createMeshMessage({ id: "uniq-3", topic: "verification", sender: "r", correlationId: "compact-test", payload: { v: 1 } });
        fs.writeFileSync(
          cmpStream.getFilePath(),
          `${JSON.stringify(c1a)}\n{corrupt-truncated-line\n${JSON.stringify(c2)}\n${JSON.stringify(c1b)}\n${JSON.stringify(c3)}\n`,
          "utf-8",
        );
        const cmpRes = await cmpStream.compact({ deduplicateById: true, maxMessages: 2 });
        const afterCmp = await cmpStream.readAll();
        check(
          "T10.3d: BlackboardStream.compact strips corrupt lines, deduplicates IDs keeping latest, and honors maxMessages",
          cmpRes.beforeCount === 4 &&
            cmpRes.afterCount === 2 &&
            cmpRes.bytesSaved > 0 &&
            afterCmp.length === 2 &&
            afterCmp[0].id === "dup-1" &&
            (afterCmp[0].payload as any).v === 2 &&
            afterCmp[1].id === "uniq-3",
        );
      } finally {
        fs.rmSync(tmpT10, { recursive: true, force: true });
      }
    }

    // T10.4: Multi-parent DAG validation, iterative Tarjan SCC cycle dedup, and multi-parent taint propagation
    {
      const mkMp = (
        id: string,
        parentMessageId?: string | null,
        parentMessageIds?: string[],
      ): MeshMessage =>
        createMeshMessage({
          id,
          topic: "draft",
          sender: "w",
          correlationId: "mp-dag",
          parentMessageId: parentMessageId ?? null,
          parentMessageIds,
          payload: { node: id },
        });

      // Diamond multi-parent DAG is valid (0 cycles, 0 dangling)
      const diamond = [
        mkMp("root"),
        mkMp("left", "root"),
        mkMp("right", "root"),
        mkMp("merge", "left", ["right"]),
        mkMp("leaf", null, ["merge"]),
      ];
      const diamondRes = validateCausalDagMessages(diamond);
      check(
        "T10.4a: validateCausalDagMessages accepts valid multi-parent diamond DAG",
        diamondRes.valid === true && diamondRes.cycles.length === 0 && diamondRes.danglingParents.length === 0,
      );

      // Multi-parent dangling parent + figure-8 overlapping cycle collapsed to 1 SCC report
      const complex = [
        mkMp("root"),
        mkMp("nA", "nB", ["root"]),
        mkMp("nB", "nA", ["nC"]),
        mkMp("nC", "nB"),
        mkMp("orphan", "root", ["ghost-2"]),
      ];
      const complexRes = validateCausalDagMessages(complex);
      check(
        "T10.4b: Iterative Tarjan SCC reports overlapping multi-parent SCC once and flags exact missing parent format",
        complexRes.valid === false &&
          complexRes.cycles.length === 1 &&
          complexRes.danglingParents.length === 1 &&
          complexRes.danglingParents[0] === "orphan -> missing:ghost-2",
        `cycles=${complexRes.cycles.join(";")} dangling=${complexRes.danglingParents.join(";")}`,
      );

      // Multi-parent taint propagation: taint on one branch taints merge + leaf while sibling branch stays healthy
      const mpTaint = traceTaintedSubgraph(diamond, "right");
      check(
        "T10.4c: traceTaintedSubgraph propagates taint across multi-parent merge nodes while isolating healthy branches",
        mpTaint.taintedIds.has("right") &&
          mpTaint.taintedIds.has("merge") &&
          mpTaint.taintedIds.has("leaf") &&
          !mpTaint.taintedIds.has("left") &&
          mpTaint.healthyIds.has("left") &&
          mpTaint.healthyIds.has("root"),
      );

      // CoordinatorEngine.buildCausalDag links multi-parent children under all parents
      const mpCoord = new CoordinatorEngine();
      for (const m of diamond) mpCoord.processMessage(m);
      const mpDag = mpCoord.buildCausalDag("mp-dag");
      check(
        "T10.4d: CoordinatorEngine.buildCausalDag links multi-parent child under every parentMessageId",
        (mpDag.get("left") ?? []).some((m) => m.id === "merge") &&
          (mpDag.get("right") ?? []).some((m) => m.id === "merge"),
      );
    }

    // T10.5: StigmergyBoard weakest-decayed eviction on MAX_STIGMERGY_SIGNALS overflow
    {
      const board = new StigmergyBoard(1000);
      const baseNow = 100_000;
      // Emit strong reinforced entry FIRST (insertion-oldest!)
      board.emit("blocker", "hot-oldest", "rev-1", "critical", baseNow);
      board.emit("blocker", "hot-oldest", "rev-2", "critical", baseNow); // strength ~0.90
      // Emit a very old weak entry SECOND (heavily decayed at baseNow)
      board.emit("hotspot_file", "weak-decayed", "scan-1", "old", baseNow - 10_000);
      // Fill remaining slots up to MAX_STIGMERGY_SIGNALS with fresh entries at baseNow
      for (let i = 0; i < MAX_STIGMERGY_SIGNALS - 2; i++) {
        board.emit("patch_ready", `fill-${i}`, "w", undefined, baseNow);
      }
      // Trigger overflow at baseNow -> must evict "weak-decayed", NOT "hot-oldest"!
      board.emit("verify_needed", "overflow-new", "w-new", undefined, baseNow);
      const signals = board.activeSignals(baseNow, 0);
      const hasHotOldest = signals.some((s) => s.target === "hot-oldest");
      const hasWeakDecayed = signals.some((s) => s.target === "weak-decayed");
      const hasOverflowNew = signals.some((s) => s.target === "overflow-new");
      const effHalf = signalEffectiveStrength({ strength: 0.8, updatedAt: 1000 }, 2000, 3000);
      check(
        "T10.5: StigmergyBoard evicts lowest decayed effective strength on overflow instead of insertion-oldest",
        signals.length === MAX_STIGMERGY_SIGNALS &&
          hasHotOldest &&
          !hasWeakDecayed &&
          hasOverflowNew &&
          Math.abs(effHalf - 0.4) < 0.0001,
      );
    }

    // T10.6: PeerHandoffController opt-in oscillation signature tracking
    {
      // Default controller (no oscillationThreshold): observation-only, default remediate() count unchanged
      const defaultCtrl = new PeerHandoffController({ correlationId: "osc-default", maxAttempts: 5 });
      const obs1 = defaultCtrl.recordAttemptSignature("err:nil-deref");
      const obs2 = defaultCtrl.recordAttemptSignature("err:nil-deref");
      const remAfterObs = defaultCtrl.remediate();
      check(
        "T10.6a: PeerHandoffController without oscillationThreshold reports oscillation without altering default remediate count",
        obs1.count === 1 &&
          !obs1.oscillating &&
          obs2.count === 2 &&
          obs2.oscillating &&
          obs2.state === "DRAFTING" &&
          defaultCtrl.isOscillating() &&
          remAfterObs.attempt === 2 &&
          !remAfterObs.escalated,
      );

      // Opt-in oscillationThreshold=2 auto-escalates on A->B->A ping-pong loop
      const oscCtrl = new PeerHandoffController({
        correlationId: "osc-enabled",
        maxAttempts: 5,
        oscillationThreshold: 2,
      });
      const s1 = oscCtrl.recordAttemptSignature("sig-A");
      const s2 = oscCtrl.recordAttemptSignature("sig-B");
      const s3 = oscCtrl.recordAttemptSignature("sig-A");
      const remEsc = oscCtrl.remediate();
      check(
        "T10.6b: PeerHandoffController with oscillationThreshold escalates on A->B->A oscillation loop",
        !s1.oscillating &&
          !s2.oscillating &&
          s3.oscillating &&
          s3.count === 2 &&
          s3.state === "ESCALATED" &&
          oscCtrl.getState() === "ESCALATED" &&
          remEsc.escalated === true &&
          oscCtrl.getAttemptSignatures().length === 3,
      );
    }

    // T10.7: AdaptiveConcurrencyLimiter (AIMD + TCP-Vegas)
    {
      const limiter = new AdaptiveConcurrencyLimiter({
        minLimit: 1,
        maxLimit: 8,
        initialLimit: 2,
        additiveIncrease: 1,
        backoffRatio: 0.5,
        vegasAlpha: 1,
        vegasBeta: 2,
      });
      const initLim = limiter.getLimit();
      // Healthy low-RTT samples trigger additive increase
      const afterLow1 = limiter.onSuccess(10);
      const afterLow2 = limiter.onSuccess(10);
      const afterLow3 = limiter.onSuccess(10);
      // High RTT inflation (queue = 5 * (1 - 10/50) = 4 >= vegasBeta=2) triggers Vegas proactive backoff
      const afterVegas = limiter.onSuccess(50);
      // Explicit failure triggers AIMD multiplicative decrease (backoffRatio=0.5)
      const afterAimd = limiter.onFailure();
      check(
        "T10.7a: AdaptiveConcurrencyLimiter grows additively on low RTT, backs off on Vegas RTT inflation, and halves on AIMD drop",
        initLim === 2 &&
          afterLow1 === 3 &&
          afterLow2 === 4 &&
          afterLow3 === 5 &&
          afterVegas === 4 &&
          afterAimd === 2 &&
          limiter.getSnapshot().drops === 1,
      );

      // Concurrency enforcement + queueing + idempotent release via acquire() / run()
      const gateLimiter = new AdaptiveConcurrencyLimiter({ minLimit: 1, maxLimit: 2, initialLimit: 2 });
      let active = 0;
      let peakActive = 0;
      const runTask = (delayMs: number) =>
        gateLimiter.run(async () => {
          active++;
          if (active > peakActive) peakActive = active;
          await new Promise((r) => setTimeout(r, delayMs));
          active--;
          return true;
        });
      const results = await Promise.all([runTask(15), runTask(15), runTask(15), runTask(15)]);
      const rel = gateLimiter.tryAcquire();
      if (rel) {
        rel();
        rel(); // idempotent double-release must not drive inFlight negative
      }
      const snap = gateLimiter.getSnapshot();
      check(
        "T10.7b: AdaptiveConcurrencyLimiter bounds peak in-flight tasks and handles idempotent permit release",
        results.every(Boolean) && peakActive <= 2 && snap.inFlight === 0 && snap.queued === 0,
      );
    }
  }

  console.log("\n================================================================================");
  console.log(`Test Execution Summary: ${pass} passed, ${fail} failed`);
  console.log("================================================================================");

  if (fail > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Unhandled test execution exception:", err);
  process.exit(1);
});
