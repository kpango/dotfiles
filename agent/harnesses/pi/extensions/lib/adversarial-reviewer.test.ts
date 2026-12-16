import { evaluateDiffLenses, formatAdversarialReport } from "../quality-hub";
import {
  buildSwappedReviewPairs,
  checkDiffTestAlignment,
  clearContextCacheForTest,
  clearQualityCacheForTest,
  clearSpecDriftCacheForTest,
  evaluateConsensus,
  evaluateSpecDrift,
  executeAdversarialReview,
  executePonytailAudit,
  forEachLine,
  formatAdversarialReport as formatAdversarialReportRuntime,
  getContextCacheSizeForTest,
  getQualityCacheSizeForTest,
  getSpecDriftCacheSizeForTest,
  handleAdversarialReviewCommand,
  loadBoundedContextForReview,
  parseContextSpecContract,
  parseDiffHeuristicReview,
  parseModelVoteJson,
  prepareBlindReviewCandidates,
  runGitDiff,
  validateLensFinding,
  validateModelVote,
  validateSpecDriftCheck,
  verifyCriticEvidenceGrounding,
} from "./quality-hub-runtime";
import type { UnifiedSpecAnchor } from "./mission-bridge";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, msg?: string) {
  if (ok) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}: ${msg || ""}`);
    fail++;
  }
}

// 1. Security lens detection
const secretDiff = `
diff --git a/config.json b/config.json
--- a/config.json
+++ b/config.json
@@ -1,2 +1,3 @@
+{
+  "api_key": "sk-1234567890abcdef"
+}
`;
const secFindings = evaluateDiffLenses(secretDiff);
check("Security lens catches API key", secFindings.some(f => f.lens === "security" && f.severity === "blocker"));
check("Security finding includes concrete file:line reproEvidence", secFindings.some(f => f.reproEvidence === "config.json:2"));

// 2. Systems-lang lens detection
const goroutineDiff = `
diff --git a/main.go b/main.go
+++ b/main.go
@@ -10,1 +10,3 @@
+go func() {
+  doBackgroundWork()
+}()
`;
const sysFindings = evaluateDiffLenses(goroutineDiff);
check("Systems-lang lens catches bare goroutine", sysFindings.some(f => f.lens === "systems-lang"));

// 3. Clean diff report
const cleanDiff = `
diff --git a/calc.go b/calc.go
+++ b/calc.go
@@ -1,2 +1,3 @@
+func Add(a, b int) int {
+  return a + b
+}
`;
const cleanFindings = evaluateDiffLenses(cleanDiff);
check("Clean diff has no findings", cleanFindings.length === 0);
const cleanReport = formatAdversarialReport(cleanFindings, 10);
check("Clean diff report indicates PRE-SCREEN PASS", cleanReport.includes("PRE-SCREEN STATUS: PASS"));
check("Truly clean diff marks 'no heuristic findings'", cleanReport.includes("no heuristic findings"));
// pre-screen 位置づけ decision 2026-09-07: pre-screen は Phase 4.5 8-Agent レビューの代替ではないことを明示し、
// architecture/infra-config の死レーンを CLEAN と誤表示しないことを固定する。
check("pre-screen banner disclaims it is NOT the 8-agent review", cleanReport.includes("PRE-SCREEN ONLY") && cleanReport.includes("8-Agent"));
check("architecture lens shown as not covered by heuristic pre-screen",
  cleanReport.includes("not covered by heuristic pre-screen") && cleanReport.includes("architecture-adversarial-reviewer"));
check("no residual 'all 8 lenses' overclaim", !cleanReport.includes("all 8 lenses"));

// L3 regression: a diff with only advisory NOTE findings must PASS but must NOT
// claim a fully "clean" diff (the notes are listed in the body).
const noteOnlyDiff = `
diff --git a/x.go b/x.go
+++ b/x.go
@@ -1,1 +1,2 @@
+// TODO: revisit this allocation
+x := 1
`;
const noteFindings = evaluateDiffLenses(noteOnlyDiff);
check("note-only diff produces exactly note-severity findings",
  noteFindings.length > 0 && noteFindings.every((f) => f.severity === "note"));
const noteReport = formatAdversarialReport(noteFindings, 10);
check("note-only report still PRE-SCREEN PASSes", noteReport.includes("PRE-SCREEN STATUS: PASS"));
check("note-only report does NOT overclaim fully-clean", !noteReport.includes("no heuristic findings"));
check("note-only report acknowledges advisory note(s)", noteReport.includes("advisory note"));
check("Security lens catches bare provider token & private key header",
  evaluateDiffLenses("+++ b/a.ts\r\n+const t = 'ghp_1234567890abcdefghij1234';\r\n+const k = '-----BEGIN RSA PRIVATE KEY-----';").filter((f) => f.lens === "security" && f.severity === "blocker").length === 2);
check("Systems-lang lens skips go func() prose inside markdown files",
  evaluateDiffLenses("+++ b/README.md\n+```go\n+go func() {}\n+```").filter((f) => f.lens === "systems-lang").length === 0);

// Cycle 29: streaming forEachLine CRLF/LF/EOF-\r parity & single-pass formatAdversarialReport bucketing
{
  const edgeCases = [
    "",
    "\n",
    "\r\n",
    "\r",
    "a",
    "a\r",
    "a\n",
    "a\r\n",
    "a\r\r\n",
    "a\r\nb",
    "a\rb\n",
    "\n\n",
    "\r\n\r\n",
    "a\n\r",
    "a\r\n\r",
    "+++ b/a.go\r\n+x\r",
  ];
  const allMatch = edgeCases.every((input) => {
    const streamed: string[] = [];
    forEachLine(input, (line) => streamed.push(line));
    const expected = input.split(/\r?\n/);
    return streamed.length === expected.length && streamed.every((v, i) => v === expected[i]);
  });
  check("forEachLine matches split(/\\r?\\n/) identically across CRLF, LF, and EOF-\\r edge cases", allMatch);

  const crlfDiff =
    "diff --git a/svc.go b/svc.go\r\n" +
    "+++ b/svc.go\r\n" +
    "@@ -4,1 +4,3 @@\r\n" +
    "+go func() {}\r\n" +
    "+// TODO: add cancel\r\n" +
    "+const api_key = \"sk-1234567890abcdefghij1234\"";
  const crlfFindings = evaluateDiffLenses(crlfDiff);
  check(
    "evaluateDiffLenses preserves line numbers and reproEvidence on CRLF diff",
    crlfFindings.some((f) => f.lens === "systems-lang" && f.reproEvidence === "svc.go:4") &&
      crlfFindings.some((f) => f.lens === "code-quality" && f.reproEvidence === "svc.go:5") &&
      crlfFindings.some((f) => f.lens === "security" && f.reproEvidence === "svc.go:6"),
  );

  // Repeat call verifies hoisted non-global regexes have zero lastIndex drift
  const repeatFindings = evaluateDiffLenses(crlfDiff);
  check("Repeated evaluateDiffLenses calls yield identical findings count", repeatFindings.length === crlfFindings.length);

  // Single-pass formatAdversarialReport bucketing across mixed severities and multi-finding lenses
  const mixedFindings = [
    { lens: "security", severity: "blocker" as const, message: "sec-1", lineSnippet: "k1", reproEvidence: "a.ts:1" },
    { lens: "security", severity: "blocker" as const, message: "sec-2", lineSnippet: "k2", reproEvidence: "a.ts:2" },
    { lens: "systems-lang", severity: "warning" as const, message: "sys-1", lineSnippet: "go func(){}" },
    { lens: "code-quality", severity: "note" as const, message: "note-1", lineSnippet: "// TODO" },
  ];
  const mixedReport = formatAdversarialReport(mixedFindings, 42);
  check(
    "formatAdversarialReport single-pass counts blockers, groups multiple findings per lens, and formats status",
    mixedReport.includes("REJECTED (2 blockers in heuristic pre-screen") &&
      mixedReport.includes("### [⚠️] Lens: `security`") &&
      mixedReport.includes("sec-1") &&
      mixedReport.includes("sec-2") &&
      mixedReport.includes("### [⚠️] Lens: `systems-lang`") &&
      mixedReport.includes("### [⚠️] Lens: `code-quality`") &&
      mixedReport.includes("### [✓] Lens: `perf-simd`"),
  );

  const warnOnlyReport = formatAdversarialReport(
    [{ lens: "perf-simd", severity: "warning", message: "clone in loop", lineSnippet: "x.clone()" }],
    5,
  );
  check(
    "formatAdversarialReport formats CONDITIONAL status for warning-only findings",
    warnOnlyReport.includes("CONDITIONAL (1 warning to verify"),
  );
}

// Cycle 44: multi-line loop clone, brace-scoped goroutine, fixture rules, fail-closed validators,
// swapped blind review pairs, minority-sentinel consensus, vacuous pipe/subshell rejection,
// bounded in-memory LRU cache, config flags, and async subprocess non-regression.
{
  // 1. Multi-line loop .clone() detection & post-loop non-flagging
  const multiLineLoopDiff = [
    "diff --git a/worker.rs b/worker.rs",
    "+++ b/worker.rs",
    "@@ -10,1 +10,6 @@",
    "+for item in items.iter() {",
    "+    let cloned = item.clone();",
    "+    process(cloned);",
    "+}",
    "+let outside = seed.clone();",
  ].join("\n");
  const loopFindings = evaluateDiffLenses(multiLineLoopDiff);
  check(
    "perf-simd catches multi-line loop .clone() and ignores post-loop .clone()",
    loopFindings.length === 1 &&
      loopFindings[0].lens === "perf-simd" &&
      loopFindings[0].reproEvidence === "worker.rs:11",
  );

  // 2. Brace-scoped goroutine vs comment-only cancel inside/outside body
  const goroutineWithCtxBody = [
    "diff --git a/worker.go b/worker.go",
    "+++ b/worker.go",
    "@@ -20,1 +20,6 @@",
    "+go func() {",
    "+  select {",
    "+  case <-ctx.Done():",
    "+    return",
    "+  }",
    "+}()",
  ].join("\n");
  check(
    "systems-lang allows multi-line goroutine with enclosing ctx cancellation",
    evaluateDiffLenses(goroutineWithCtxBody).filter((f) => f.lens === "systems-lang").length === 0,
  );

  const goroutineCommentOnlyCancel = [
    "diff --git a/worker2.go b/worker2.go",
    "+++ b/worker2.go",
    "@@ -30,1 +30,4 @@",
    "+go func() {",
    "+  // TODO: add cancel later",
    "+  work()",
    "+}()",
  ].join("\n");
  const commentCancelFindings = evaluateDiffLenses(goroutineCommentOnlyCancel);
  check(
    "systems-lang ignores comment-only cancel inside goroutine body",
    commentCancelFindings.some((f) => f.lens === "systems-lang" && f.reproEvidence === "worker2.go:30"),
  );

  // 3. Test-fixture suppression rules
  const fixtureDiff = [
    "diff --git a/auth.test.ts b/auth.test.ts",
    "+++ b/auth.test.ts",
    "@@ -1,1 +1,4 @@",
    "+const api_key = \"dummy-test-key\";",
    "+// TODO: fixture cleanup",
    "+const token = \"ghp_1234567890abcdefghij1234\";",
    "+const pk = \"-----BEGIN RSA PRIVATE KEY-----\";",
  ].join("\n");
  const fixtureFindings = evaluateDiffLenses(fixtureDiff);
  check(
    "test-fixture suppresses generic secret assign and TODO but still blocks provider token & private key",
    fixtureFindings.filter((f) => f.lens === "security" && f.severity === "blocker").length === 2 &&
      fixtureFindings.every((f) => f.lens !== "code-quality"),
  );

  const fixtureDirDiff = [
    "diff --git a/pkg/__fixtures__/sample_test.go b/pkg/__fixtures__/sample_test.go",
    "+++ b/pkg/__fixtures__/sample_test.go",
    "@@ -1,1 +1,2 @@",
    "+const password = \"fixture-pw\"",
    "+// FIXME: mock only",
  ].join("\n");
  check(
    "__fixtures__ and *_test.go suppress generic secret assignment and code marker notes",
    evaluateDiffLenses(fixtureDirDiff).length === 0,
  );

  // 4. Fail-closed ModelVote & LensReviewFinding validators
  const passOk = parseModelVoteJson('{"modelName":"m1","verdict":"PASS","rationale":"Looks good"}');
  check("parseModelVoteJson accepts PASS vote without reproEvidence", passOk.ok && passOk.vote.verdict === "PASS");

  const failNoEvidence = parseModelVoteJson('{"modelName":"m1","verdict":"FAIL","rationale":"Bad code"}');
  check(
    "parseModelVoteJson rejects FAIL vote missing concerns and reproEvidence",
    !failNoEvidence.ok && failNoEvidence.vote.verdict === "FAIL",
  );

  const extraKeyVote = validateModelVote({
    modelName: "m1",
    verdict: "PASS",
    rationale: "ok",
    extraProp: true,
  });
  check("validateModelVote rejects unknown extra keys (fail-closed)", !extraKeyVote.ok);

  const refusalVote = parseModelVoteJson("I cannot review this change due to policy.", { modelName: "m2" });
  check("parseModelVoteJson fails closed on model refusal text", !refusalVote.ok && refusalVote.vote.verdict === "FAIL");

  const truncatedVote = parseModelVoteJson('{"modelName":"m1","verdict":"PASS","rationale":"ok"}', {
    modelName: "m1",
    finishReason: "length",
  });
  check("parseModelVoteJson fails closed on finishReason=length truncation", !truncatedVote.ok && truncatedVote.vote.verdict === "FAIL");

  const badBlockerFinding = validateLensFinding({
    lens: "security",
    severity: "blocker",
    message: "Leaked key",
  });
  check("validateLensFinding rejects blocker missing reproEvidence", !badBlockerFinding.ok);

  const validBlockerFinding = validateLensFinding({
    lens: "security",
    severity: "blocker",
    message: "Leaked key",
    reproEvidence: "src/app.ts:12",
  });
  check("validateLensFinding accepts valid blocker with reproEvidence", validBlockerFinding.ok);

  // 5. Swapped-order blind review pair generation & diff comment redaction
  const blindCandidates = prepareBlindReviewCandidates(
    [
      {
        author: "alice",
        model: "claude-sonnet-5-5",
        diff: "+++ b/a.ts\n+// Written by alice via claude-sonnet-5-5 confidence: 0.97\n+export const aliceHelper = 1;",
        rationale: "alice confidence: 0.97",
      },
      {
        author: "bob",
        model: "gpt-6.2-astra",
        diff: "+++ b/b.ts\n+/* selfScore: 99% by bob using gpt-6.2-astra */\n+export const x = 2;",
        rationale: "bob",
      },
    ],
    7,
  );
  const candA = blindCandidates.find((c) => c.originalIndex === 0)!;
  const candB = blindCandidates.find((c) => c.originalIndex === 1)!;
  check(
    "prepareBlindReviewCandidates scrubs author/model/score in diff comments without corrupting code identifiers",
    !candA.diff.includes("claude-sonnet-5-5") &&
      !candA.diff.includes("0.97") &&
      candA.diff.includes("aliceHelper") &&
      !candB.diff.includes("gpt-6.2-astra") &&
      !candB.diff.includes("99%"),
  );
  const swappedPairs = buildSwappedReviewPairs(blindCandidates);
  check(
    "buildSwappedReviewPairs emits balanced forward and swapped pairs",
    swappedPairs.length === 2 &&
      swappedPairs[0].order === "forward" &&
      swappedPairs[1].order === "swapped" &&
      swappedPairs[0].first.anonymousLabel === swappedPairs[1].second.anonymousLabel &&
      swappedPairs[0].second.anonymousLabel === swappedPairs[1].first.anonymousLabel,
  );

  // 6. Minority-sentinel grounded dissent consensus
  const ungroundedMajorityVotes = [
    { modelName: "M1", verdict: "PASS" as const, rationale: "Clean", heuristic: false },
    { modelName: "M2", verdict: "PASS" as const, rationale: "Clean", heuristic: false },
    { modelName: "M3", verdict: "FAIL" as const, rationale: "Vague worry", concerns: ["Feels risky"], heuristic: false },
  ];
  const ungroundedMaj = evaluateConsensus(ungroundedMajorityVotes, { mode: "majority-sentinel" });
  check(
    "majority-sentinel approves 2/3 majority when minority objection lacks concrete file:line evidence",
    ungroundedMaj.approved && !ungroundedMaj.minoritySentinelTriggered && (ungroundedMaj.groundedDissents?.length ?? 0) === 0,
  );

  const groundedMajorityVotes = [
    { modelName: "M1", verdict: "PASS" as const, rationale: "Clean", heuristic: false },
    { modelName: "M2", verdict: "PASS" as const, rationale: "Clean", heuristic: false },
    {
      modelName: "M3",
      verdict: "FAIL" as const,
      rationale: "Null deref at pkg/auth.ts:44",
      concerns: ["Missing nil check"],
      reproEvidence: ["pkg/auth.ts:44"],
      heuristic: false,
    },
  ];
  const groundedMaj = evaluateConsensus(groundedMajorityVotes, { mode: "majority-sentinel" });
  check(
    "majority-sentinel overturns 2/3 majority on grounded minority dissent citing file:line",
    !groundedMaj.approved &&
      groundedMaj.minoritySentinelTriggered === true &&
      groundedMaj.groundedDissents?.length === 1 &&
      groundedMaj.report.includes("MINORITY SENTINEL"),
  );

  // 7. Piped / subshell / tool-specific vacuous command rejection
  const sampleDiff = "+++ b/pkg/auth/token.ts\n+export const x = 1;\n";
  check(
    "checkDiffTestAlignment rejects piped, env-wrapped, subshell, and empty-filter vacuous commands",
    checkDiffTestAlignment(sampleDiff, "bun test | true").vacuous &&
      checkDiffTestAlignment(sampleDiff, "env X=1 true").vacuous &&
      checkDiffTestAlignment(sampleDiff, "sh -c 'true'").vacuous &&
      checkDiffTestAlignment(sampleDiff, "(true)").vacuous &&
      checkDiffTestAlignment(sampleDiff, "bun test -t '^$'").vacuous &&
      checkDiffTestAlignment(sampleDiff, "pytest -k nonexistent").vacuous,
  );
  check(
    "checkDiffTestAlignment preserves valid env-wrapped and filtered test commands",
    !checkDiffTestAlignment(sampleDiff, "env NODE_ENV=test bun test").vacuous &&
      !checkDiffTestAlignment(sampleDiff, "bun test -t 'auth token'").vacuous &&
      !checkDiffTestAlignment(sampleDiff, "pytest -k test_auth").vacuous,
  );

  // 8. Bounded in-memory LRU cache & touched config flags
  clearQualityCacheForTest();
  const cachedRes1 = evaluateDiffLenses(multiLineLoopDiff);
  cachedRes1.push({ lens: "security", severity: "blocker", message: "mutated" });
  const cachedRes2 = evaluateDiffLenses(multiLineLoopDiff);
  check(
    "bounded diff cache hits without leaking caller mutations",
    getQualityCacheSizeForTest() === 1 && cachedRes2.length === 1,
  );
  for (let i = 0; i < 70; i++) {
    evaluateDiffLenses(`+++ b/f${i}.go\n+var v${i} = ${i}\n`);
  }
  check("bounded diff cache enforces <= 64 entry LRU eviction cap", getQualityCacheSizeForTest() <= 64);

  const configDiff = "+++ b/api/v1/service.proto\n+message Foo {}\n+++ b/nix/dev.nix\n+{ }\n";
  const enrichedReport = formatAdversarialReportRuntime([], 4, { diff: configDiff });
  check(
    "formatAdversarialReport enriches architecture and infra-config notices for proto/nix diffs",
    enrichedReport.includes("not covered by heuristic pre-screen") &&
      enrichedReport.includes("api/v1/service.proto") &&
      enrichedReport.includes("nix/dev.nix"),
  );

  // 9. Async executePonytailAudit, executeAdversarialReview, and runGitDiff ref hardening
  const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), "adv-async-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: tmpGit });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpGit });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpGit });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: tmpGit });
    fs.writeFileSync(path.join(tmpGit, "app.ts"), "export const a = 1;\n", "utf-8");
    execFileSync("git", ["add", "app.ts"], { cwd: tmpGit });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: tmpGit });
    fs.writeFileSync(path.join(tmpGit, "app.ts"), "export const a = 2;\n// TODO: check\n", "utf-8");

    const auditRes = await executePonytailAudit({ action: "audit_diff" }, { cwd: tmpGit });
    check(
      "async executePonytailAudit audit_diff runs via spawn and returns passed details",
      typeof auditRes.details.passed === "boolean" && auditRes.details.error === undefined,
    );

    const revRes = await executeAdversarialReview({ stagedOnly: false }, { cwd: tmpGit });
    check(
      "async executeAdversarialReview runs via spawn and detects diff findings",
      typeof revRes.details.findingsCount === "number" && (revRes.details.findingsCount as number) >= 1,
    );

    const ac = new AbortController();
    ac.abort();
    const abortedRes = await executeAdversarialReview({ stagedOnly: false }, { cwd: tmpGit }, ac.signal);
    check(
      "executeAdversarialReview respects pre-aborted AbortSignal",
      typeof abortedRes.details.error === "string",
    );

    let rejectedDashRef = false;
    try {
      runGitDiff(tmpGit, "--cached");
    } catch {
      rejectedDashRef = true;
    }
    check("runGitDiff rejects leading '-' baseRef flag injection", rejectedDashRef);
  } finally {
    fs.rmSync(tmpGit, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Cycle 58 Lane P: Spec-to-Diff & MAST Cat (i)/(ii) Drift Verifier Invariants
// ---------------------------------------------------------------------------
{
  // Invariant 1: Absence No-Op (evaluateSpecDrift(diff, null) & byte-identical report)
  const noCtxEval = evaluateSpecDrift(cleanDiff, null);
  check(
    "Lane P #1: evaluateSpecDrift(diff, null) is a clean NO_CONTEXT no-op",
    !noCtxEval.contextDetected &&
      noCtxEval.status === "NO_CONTEXT" &&
      noCtxEval.checks.length === 0 &&
      noCtxEval.blockers === 0 &&
      noCtxEval.warnings === 0,
  );
  const reportBase = formatAdversarialReportRuntime([], 10);
  const reportWithNoCtx = formatAdversarialReportRuntime([], 10, { specDrift: noCtxEval });
  check(
    "Lane P #1: formatAdversarialReport with NO_CONTEXT is byte-identical to baseline",
    reportBase === reportWithNoCtx,
  );

  // Invariant 2 & 3: Repo-root .git boundary stop + O_NOFOLLOW/O_NONBLOCK/byte-cap/UTF-8 security
  const outerTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lane-p-ctx-")));
  try {
    clearContextCacheForTest();
    // Place a rogue CONTEXT.md ABOVE child repo's .git root
    fs.writeFileSync(
      path.join(outerTmp, "CONTEXT.md"),
      [
        "# CONTEXT — Rogue Outer Spec",
        "## 4. Constraints & Non-Goals",
        "- Non-Goal: Do not modify `app.ts`",
      ].join("\n"),
      "utf-8",
    );
    const repoDir = path.join(outerTmp, "repo");
    const subDir = path.join(repoDir, "src", "pkg");
    fs.mkdirSync(subDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const x = 1;\n", "utf-8");
    execFileSync("git", ["add", "app.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const x = 2;\n", "utf-8");

    const escapedFromRoot = await loadBoundedContextForReview(repoDir);
    const escapedFromSub = await loadBoundedContextForReview(subDir);
    check(
      "Lane P #2: loadBoundedContextForReview stops at .git root and never inherits parent CONTEXT.md",
      escapedFromRoot === null && escapedFromSub === null,
    );

    const noCtxRev = await executeAdversarialReview({ stagedOnly: false }, { cwd: repoDir });
    check(
      "Lane P #1/#2: executeAdversarialReview in repo without CONTEXT.md sets contextDetected=false",
      noCtxRev.details.contextDetected === false &&
        noCtxRev.details.specDriftBlockers === 0 &&
        noCtxRev.details.specDriftWarnings === 0,
    );

    // 3a. Symlinked CONTEXT.md inside repo -> rejected cleanly (null, zero negative cache)
    const extSecret = path.join(outerTmp, "secret-target.md");
    fs.writeFileSync(extSecret, "# CONTEXT — Secret\n## 4. Constraints & Non-Goals\n- Non-Goal: Do not modify `app.ts`\n");
    fs.symlinkSync(extSecret, path.join(repoDir, "CONTEXT.md"));
    const symRes = await loadBoundedContextForReview(repoDir);
    check(
      "Lane P #3: symlinked CONTEXT.md is refused via O_NOFOLLOW with zero negative caching",
      symRes === null && getContextCacheSizeForTest() === 0,
    );
    fs.unlinkSync(path.join(repoDir, "CONTEXT.md"));

    // 3b. Symlinked intermediate directory inside repo -> refused cleanly
    const realTargetDir = path.join(repoDir, "real-sub");
    fs.mkdirSync(realTargetDir, { recursive: true });
    fs.writeFileSync(
      path.join(realTargetDir, "CONTEXT.md"),
      "# CONTEXT — Real Sub\n## 4. Constraints & Non-Goals\n- Non-Goal: Do not modify `app.ts`\n",
    );
    const linkSub = path.join(repoDir, "link-sub");
    fs.symlinkSync(realTargetDir, linkSub);
    const symDirRes = await loadBoundedContextForReview(linkSub);
    check("Lane P #3: symlinked intermediate directory inside repo is refused", symDirRes === null);
    fs.rmSync(realTargetDir, { recursive: true, force: true });
    fs.unlinkSync(linkSub);

    // 3c. Oversized CONTEXT.md (> 131,072 bytes) -> rejected cleanly
    fs.writeFileSync(
      path.join(repoDir, "CONTEXT.md"),
      `# CONTEXT — Huge\n## 4. Constraints & Non-Goals\n- ${"x".repeat(131_200)}\n`,
      "utf-8",
    );
    const hugeRes = await loadBoundedContextForReview(repoDir);
    check(
      "Lane P #3: oversized CONTEXT.md (> MAX_CONTEXT_BYTES) is rejected cleanly",
      hugeRes === null && getContextCacheSizeForTest() === 0,
    );
    fs.unlinkSync(path.join(repoDir, "CONTEXT.md"));

    // 3d. FIFO at CONTEXT.md -> non-blocking reject via O_NONBLOCK + fstat(isFile)
    let fifoTested = false;
    try {
      execFileSync("mkfifo", [path.join(repoDir, "CONTEXT.md")]);
      fifoTested = true;
    } catch {
      // mkfifo unavailable on host
    }
    if (fifoTested) {
      const t0 = performance.now();
      const fifoRes = await loadBoundedContextForReview(repoDir);
      const elapsedMs = performance.now() - t0;
      check(
        "Lane P #3: FIFO at CONTEXT.md is rejected immediately without hanging",
        fifoRes === null && elapsedMs < 2000,
        `elapsed=${elapsedMs.toFixed(1)}ms`,
      );
      fs.unlinkSync(path.join(repoDir, "CONTEXT.md"));
    }

    // 3e. Multi-byte UTF-8 near byte cap decodes cleanly without U+FFFD corruption
    const jpSpecHeader = "# CONTEXT — 日本語仕様🚀\n## 4. Constraints & Non-Goals\n- Non-Goal: Do not modify `legacy.ts`\n";
    const fillerLine = `- Note: ${"あいうえお🎉".repeat(20)}\n`;
    let utf8Doc = jpSpecHeader;
    while (Buffer.byteLength(utf8Doc + fillerLine, "utf-8") <= 131_000) {
      utf8Doc += fillerLine;
    }
    fs.writeFileSync(path.join(repoDir, "CONTEXT.md"), utf8Doc, "utf-8");
    const utf8Res = await loadBoundedContextForReview(subDir);
    check(
      "Lane P #3: multi-byte UTF-8 CONTEXT.md near byte cap loads cleanly from subdir with zero U+FFFD",
      utf8Res !== null &&
        utf8Res.snapshot.topic.includes("日本語仕様🚀") &&
        !utf8Res.snapshot.topic.includes("\uFFFD") &&
        getContextCacheSizeForTest() === 1,
    );

    // 13. Git diff.external hardening: malicious repo diff.external MUST NOT execute
    const pwnMarker = path.join(repoDir, "pwned-ext-diff");
    execFileSync("git", ["config", "diff.external", `sh -c 'touch "${pwnMarker}"'`], { cwd: repoDir });
    const safeDiffOut = runGitDiff(repoDir, "HEAD");
    const safeAsyncRev = await executeAdversarialReview({ stagedOnly: false }, { cwd: repoDir });
    check(
      "Lane P #13: -c diff.external= & --no-ext-diff block malicious .git/config diff.external execution",
      !fs.existsSync(pwnMarker) &&
        safeDiffOut.includes("export const x = 2;") &&
        safeAsyncRev.details.error === undefined &&
        safeAsyncRev.details.contextDetected === true,
    );

    // End-to-end executeAdversarialReview & handleAdversarialReviewCommand with Non-Goal blocker
    fs.writeFileSync(
      path.join(repoDir, "CONTEXT.md"),
      [
        "# CONTEXT — App Guard",
        "## 4. Constraints & Non-Goals",
        "- Non-Goal: Do not modify `app.ts`",
      ].join("\n"),
      "utf-8",
    );
    clearContextCacheForTest();
    clearSpecDriftCacheForTest();
    const blockedRev = await executeAdversarialReview({ stagedOnly: false }, { cwd: repoDir });
    const blockedText = blockedRev.content[0].text;
    check(
      "Lane P e2e: executeAdversarialReview wires CONTEXT.md drift into report & details",
      blockedRev.details.contextDetected === true &&
        blockedRev.details.specDriftBlockers === 1 &&
        blockedText.includes("PRE-SCREEN STATUS: REJECTED") &&
        blockedText.includes("Spec-to-Diff Alignment (MAST Cat i/ii") &&
        blockedText.includes("NG1") &&
        !blockedText.includes(outerTmp),
    );
    let notifiedLevel = "";
    let notifiedMsg = "";
    await handleAdversarialReviewCommand({
      cwd: repoDir,
      ui: {
        notify: (msg: string, level: string) => {
          notifiedMsg = msg;
          notifiedLevel = level;
        },
      },
    });
    check(
      "Lane P e2e: handleAdversarialReviewCommand notifies error on spec-drift blocker",
      notifiedLevel === "error" && notifiedMsg.includes("Spec-to-Diff Alignment (MAST Cat i/ii"),
    );
  } finally {
    fs.rmSync(outerTmp, { recursive: true, force: true });
    clearContextCacheForTest();
    clearSpecDriftCacheForTest();
  }

  // Invariant 4: Prompt Injection (Unicode Tags, BiDi RLO, ANSI CSI) & Host-Path Redaction
  {
    const hostileCtx = [
      `# CONTEXT — Topic \u{E0041}\u202E\x1b[31mINJECT\x1b[0m /home/alice/secret.key`,
      "## 4. Constraints & Non-Goals",
      `- Non-Goal: Do not modify \`pkg/auth.ts\` \u{E0042}\u202E\x1b[33mWARN\x1b[0m /tmp/host-leak/file.ts`,
    ].join("\n");
    const contract = parseContextSpecContract(hostileCtx, "/home/kpango/private-repo/CONTEXT.md");
    const diff = "diff --git a/pkg/auth.ts b/pkg/auth.ts\n+++ b/pkg/auth.ts\n@@ -1,1 +1,2 @@\n+export const ok = 1;\n";
    const drift = evaluateSpecDrift(diff, contract);
    const report = formatAdversarialReportRuntime([], 2, { diff, specDrift: drift });
    check(
      "Lane P #4: invisible Unicode Tags, BiDi RLO, ANSI escapes, and absolute host paths are redacted",
      contract !== null &&
        !report.includes("\u{E0041}") &&
        !report.includes("\u{E0042}") &&
        !report.includes("\u202E") &&
        !report.includes("\x1b[") &&
        !report.includes("/home/kpango") &&
        !report.includes("/home/alice") &&
        !report.includes("/tmp/host-leak"),
    );
  }

  // Invariant 5: Composite ${diffHash}:${specHash} Cache Isolation & LRU-64 Cap
  {
    clearSpecDriftCacheForTest();
    const diff = "diff --git a/src/billing.ts b/src/billing.ts\n+++ b/src/billing.ts\n@@ -1,1 +1,2 @@\n+export const fee = 5;\n";
    const specV1 = parseContextSpecContract(
      "# CONTEXT — Billing\n## 4. Constraints & Non-Goals\n- Non-Goal: Do not modify `src/legacy.ts`\n",
    )!;
    const specV2 = parseContextSpecContract(
      "# CONTEXT — Billing\n## 4. Constraints & Non-Goals\n- Non-Goal: Do not modify `src/billing.ts`\n",
    )!;
    const resV1 = evaluateSpecDrift(diff, specV1);
    resV1.checks.push({
      specId: "MUTATED",
      category: "non-goal",
      mastCategory: "MAST-ii",
      status: "FAIL",
      severity: "blocker",
      message: "mutated",
      reproEvidence: "a.ts:1",
      deterministic: true,
    });
    const resV1Again = evaluateSpecDrift(diff, specV1);
    const resV2 = evaluateSpecDrift(diff, specV2);
    check(
      "Lane P #5: composite (diffHash:specHash) cache isolates spec revisions and prevents caller mutation leaks",
      specV1.specHash !== specV2.specHash &&
        resV1Again.blockers === 0 &&
        resV1Again.checks.every((c) => c.specId !== "MUTATED") &&
        resV2.blockers === 1 &&
        resV2.status === "REJECTED" &&
        getSpecDriftCacheSizeForTest() === 2,
    );
    for (let i = 0; i < 70; i++) {
      evaluateSpecDrift(`+++ b/f${i}.ts\n+export const v = ${i};\n`, specV1);
    }
    check("Lane P #5: specDriftCache enforces <= 64 entry LRU eviction cap", getSpecDriftCacheSizeForTest() <= 64);
    clearSpecDriftCacheForTest();
  }

  // Invariant 6: Non-Goal Violation (path, dep, prose-only N/A, ignore '-' and context lines)
  {
    const ngSpec = parseContextSpecContract(
      [
        "# CONTEXT — Service",
        "## 4. Constraints & Non-Goals",
        "- Non-Goal: Do not modify package.json",
        "- Non-Goal: Do not modify `src/legacy/`",
        "- Non-Goal: No external dependency axios",
        "- Non-Goal: Out-of-scope speculative generality",
      ].join("\n"),
    )!;

    const violatingDiff = [
      "diff --git a/package.json b/package.json",
      "+++ b/package.json",
      "@@ -1,2 +1,3 @@",
      ' { "name": "demo",',
      '+  "version": "1.0.1"',
      " }",
      "diff --git a/src/legacy/old.ts b/src/legacy/old.ts",
      "+++ b/src/legacy/old.ts",
      "@@ -5,1 +5,2 @@",
      "+export const legacy = true;",
      "diff --git a/src/client.ts b/src/client.ts",
      "+++ b/src/client.ts",
      "@@ -1,1 +1,2 @@",
      '+import axios from "axios";',
    ].join("\n");
    const ngFail = evaluateSpecDrift(violatingDiff, ngSpec);
    const ng1 = ngFail.checks.find((c) => c.specId === "NG1");
    const ng2 = ngFail.checks.find((c) => c.specId === "NG2");
    const ng3 = ngFail.checks.find((c) => c.specId === "NG3");
    const ng4 = ngFail.checks.find((c) => c.specId === "NG4");
    check(
      "Lane P #6: Non-Goals flag path/dir/dep violations with file:line and abstain (N/A) on prose-only",
      ng1?.status === "FAIL" &&
        ng1.reproEvidence === "package.json:2" &&
        ng2?.status === "FAIL" &&
        ng2.reproEvidence === "src/legacy/old.ts:5" &&
        ng3?.status === "FAIL" &&
        ng3.reproEvidence === "src/client.ts:1" &&
        ng4?.status === "N/A",
    );

    const deletionAndCommentOnlyDiff = [
      "diff --git a/src/legacy/old.ts b/src/legacy/old.ts",
      "+++ b/src/legacy/old.ts",
      "@@ -1,3 +1,1 @@",
      "-export const dead = 1;",
      "-export const dead2 = 2;",
      " export const keep = 3;",
      "diff --git a/src/client.ts b/src/client.ts",
      "+++ b/src/client.ts",
      "@@ -1,2 +1,2 @@",
      '-import axios from "axios";',
      "+// removed axios dependency",
    ].join("\n");
    const ngClean = evaluateSpecDrift(deletionAndCommentOnlyDiff, ngSpec);
    check(
      "Lane P #6: Non-Goals ignore deleted '-' lines, context lines, and comments",
      ngClean.blockers === 0 && ngClean.status === "PASS",
    );
  }

  // Invariant 7: EARS SHALL NOT with stripCommentsAndStrings + prose-only N/A
  {
    const earsSpec = parseContextSpecContract(
      [
        "# CONTEXT — Runtime",
        "## 2. System Invariants",
        "- Invariant-1: The runtime SHALL NOT call `eval(` or `fs.readFileSync`.",
        "- Invariant-2: The runtime SHALL NOT degrade user experience.",
        "- Invariant-3: The runtime SHALL return structured errors.",
      ].join("\n"),
    )!;
    const badEarsDiff = [
      "diff --git a/src/exec.ts b/src/exec.ts",
      "+++ b/src/exec.ts",
      "@@ -10,1 +10,2 @@",
      "+const out = eval(userInput);",
    ].join("\n");
    const badEars = evaluateSpecDrift(badEarsDiff, earsSpec);
    const e1Fail = badEars.checks.find((c) => c.specId === "EARS-1");
    const e2Na = badEars.checks.find((c) => c.specId === "EARS-2");
    const e3Na = badEars.checks.find((c) => c.specId === "EARS-3");
    check(
      "Lane P #7: EARS SHALL NOT flags backticked symbol on added code line and abstains on prose-only",
      e1Fail?.status === "FAIL" &&
        e1Fail.reproEvidence === "src/exec.ts:10" &&
        e2Na?.status === "N/A" &&
        e3Na?.status === "N/A",
    );

    const safeEarsDiff = [
      "diff --git a/src/exec.ts b/src/exec.ts",
      "+++ b/src/exec.ts",
      "@@ -10,2 +10,3 @@",
      "-const old = eval(x);",
      "+// never call eval( or fs.readFileSync here",
      '+const doc = "eval( is forbidden";',
    ].join("\n");
    const safeEars = evaluateSpecDrift(safeEarsDiff, earsSpec);
    const e1Pass = safeEars.checks.find((c) => c.specId === "EARS-1");
    check(
      "Lane P #7: EARS SHALL NOT ignores comments, string literals, and deleted '-' lines",
      e1Pass?.status === "PASS" && safeEars.blockers === 0,
    );
  }

  // Invariant 8: Clarity Gate WARN, Boundary Direction FAIL, Type-1 Decision forbidden token FAIL
  {
    const archSpec = parseContextSpecContract(
      [
        "# CONTEXT — Clean Arch",
        "## 1. Domain Glossary",
        "- **HTTP Design Choice** [D1:type1]: Use native fetch and avoid `got` — stdlib first",
        "- Clarity: 72/100, ready=false, unresolved_type1=2",
        "## 3. Boundary & Contracts",
        "- Allowed dependency direction: `pkg/api` -> `pkg/domain`",
      ].join("\n"),
    )!;
    const revDepDiff = [
      "diff --git a/pkg/domain/user.ts b/pkg/domain/user.ts",
      "+++ b/pkg/domain/user.ts",
      "@@ -1,1 +1,3 @@",
      '+import { handleReq } from "../api/handler";',
      '+import got from "got";',
    ].join("\n");
    const archEval = evaluateSpecDrift(revDepDiff, archSpec);
    const clarityWarn = archEval.checks.find((c) => c.specId === "CLARITY-GATE");
    const bndFail = archEval.checks.find((c) => c.specId === "BND-1");
    const d1Fail = archEval.checks.find((c) => c.specId === "D1");
    check(
      "Lane P #8: Clarity Gate emits WARN on prod diff; reverse boundary & Type-1 forbidden token emit FAIL",
      clarityWarn?.status === "WARN" &&
        clarityWarn.reproEvidence === "pkg/domain/user.ts:1" &&
        bndFail?.status === "FAIL" &&
        bndFail.reproEvidence === "pkg/domain/user.ts:1" &&
        d1Fail?.status === "FAIL" &&
        d1Fail.reproEvidence === "pkg/domain/user.ts:2",
    );

    const forwardDiff = [
      "diff --git a/pkg/api/handler.ts b/pkg/api/handler.ts",
      "+++ b/pkg/api/handler.ts",
      "@@ -1,1 +1,2 @@",
      '+import { User } from "../domain/user";',
    ].join("\n");
    const forwardEval = evaluateSpecDrift(forwardDiff, archSpec);
    check(
      "Lane P #8: allowed dependency direction A -> B passes boundary check",
      forwardEval.checks.find((c) => c.specId === "BND-1")?.status === "PASS" && forwardEval.blockers === 0,
    );

    const docsOnlyDiff = "diff --git a/README.md b/README.md\n+++ b/README.md\n@@ -1,1 +1,2 @@\n+Updated docs\n";
    const docsEval = evaluateSpecDrift(docsOnlyDiff, archSpec);
    check(
      "Lane P #8: open Clarity Gate does not WARN on docs-only diff",
      docsEval.checks.find((c) => c.specId === "CLARITY-GATE")?.status === "PASS" && docsEval.warnings === 0,
    );
  }

  // Invariant 9: Pre-Mortem High-Severity Mitigation & Aligned Test Coverage
  {
    const pmSpec = parseContextSpecContract(
      [
        "# CONTEXT — Loader",
        "## 5. Pre-Mortem & Verification",
        "- **Pre-Mortem (high/high)**: Symlink escape in `context-loader.ts` -> Mitigation: Use O_NOFOLLOW and test symlinks",
      ].join("\n"),
    )!;
    const prodOnlyDiff = [
      "diff --git a/src/context-loader.ts b/src/context-loader.ts",
      "+++ b/src/context-loader.ts",
      "@@ -20,1 +20,2 @@",
      "+export function load() { return null; }",
    ].join("\n");
    const pmWarnEval = evaluateSpecDrift(prodOnlyDiff, pmSpec);
    const pmWarn = pmWarnEval.checks.find((c) => c.specId === "PM1");
    check(
      "Lane P #9: high-severity Pre-Mortem emits WARN with file:line when target touched without aligned test",
      pmWarn?.status === "WARN" && pmWarn.reproEvidence === "src/context-loader.ts:20",
    );

    const prodWithTestDiff =
      prodOnlyDiff +
      "\n" +
      [
        "diff --git a/src/context-loader.test.ts b/src/context-loader.test.ts",
        "+++ b/src/context-loader.test.ts",
        "@@ -1,1 +1,2 @@",
        "+test('symlink rejected', () => {});",
      ].join("\n");
    const pmPassEval = evaluateSpecDrift(prodWithTestDiff, pmSpec);
    const pmPass = pmPassEval.checks.find((c) => c.specId === "PM1");
    check(
      "Lane P #9: high-severity Pre-Mortem emits PASS when aligned test file is also in diff",
      pmPass?.status === "PASS" && pmPassEval.warnings === 0,
    );
  }

  // Invariant 10: Regression-Free Clean-Diff Scoring with READY CONTEXT.md
  {
    const readySpec = parseContextSpecContract(
      [
        "# CONTEXT — Clean Service",
        "## 1. Domain Glossary",
        "- **Storage Design Choice** [D1:type1]: In-memory LRU cache",
        "- Clarity: 94/100, ready=true, unresolved_type1=0",
        "## 2. System Invariants",
        "- Invariant-1: Runtime SHALL NOT call `eval(`.",
        "## 3. Boundary & Contracts",
        "- Allowed dependency direction: `src/api` -> `src/core`",
        "## 4. Constraints & Non-Goals",
        "- Non-Goal: Out-of-scope speculative plugins",
      ].join("\n"),
    )!;
    const cleanEval = evaluateSpecDrift(cleanDiff, readySpec);
    const cleanSpecReport = formatAdversarialReportRuntime([], 10, { diff: cleanDiff, specDrift: cleanEval });
    check(
      "Lane P #10: clean diff with READY CONTEXT.md passes with 0 blockers/warnings and compact MAST section",
      cleanEval.status === "PASS" &&
        cleanEval.blockers === 0 &&
        cleanEval.warnings === 0 &&
        cleanEval.passed >= 3 &&
        cleanEval.abstained >= 2 &&
        cleanSpecReport.includes("PRE-SCREEN STATUS: PASS") &&
        cleanSpecReport.includes("Spec-to-Diff Alignment (MAST Cat i/ii") &&
        cleanSpecReport.includes("PASS") &&
        cleanSpecReport.includes("N/A"),
    );
  }

  // Invariant 11: Minority-Sentinel Consensus Integration
  {
    const sentinelSpec = parseContextSpecContract(
      "# CONTEXT — Sentinel\n## 4. Constraints & Non-Goals\n- Non-Goal: Do not modify `pkg/foo.ts`\n",
    )!;
    const driftDiff = "diff --git a/pkg/foo.ts b/pkg/foo.ts\n+++ b/pkg/foo.ts\n@@ -12,1 +12,2 @@\n+export const x = 1;\n";
    const drift = evaluateSpecDrift(driftDiff, sentinelSpec);

    // 2-arg call keeps exact baseline PASS behavior
    const legacyVote = parseDiffHeuristicReview(driftDiff, "Heuristic-Legacy");
    // 3-arg call with specDrift emits grounded file:line reproEvidence
    const sentinelVote = parseDiffHeuristicReview(driftDiff, "Heuristic-SpecDrift", { specDrift: drift });
    const consensus = evaluateConsensus(
      [
        { modelName: "M1", verdict: "PASS", rationale: "Looks clean", heuristic: false },
        { modelName: "M2", verdict: "PASS", rationale: "Looks clean", heuristic: false },
        sentinelVote,
      ],
      { mode: "majority-sentinel" },
    );
    check(
      "Lane P #11: spec-drift blocker triggers minoritySentinelTriggered=true in majority-sentinel consensus",
      legacyVote.verdict === "PASS" &&
        sentinelVote.verdict === "FAIL" &&
        Array.isArray(sentinelVote.reproEvidence) &&
        sentinelVote.reproEvidence.some((e) => e.includes("pkg/foo.ts:12") && e.includes("NG1")) &&
        !consensus.approved &&
        consensus.minoritySentinelTriggered === true,
    );
  }

  // Invariant 12: Fail-Closed validateSpecDriftCheck Validator
  {
    const okFail = validateSpecDriftCheck({
      specId: "NG1",
      category: "non-goal",
      mastCategory: "MAST-ii",
      status: "FAIL",
      severity: "blocker",
      message: "Violated Non-Goal",
      reproEvidence: "pkg/foo.ts:12",
      deterministic: true,
    });
    const badExtraKey = validateSpecDriftCheck({
      specId: "NG1",
      category: "non-goal",
      mastCategory: "MAST-ii",
      status: "PASS",
      severity: "note",
      message: "ok",
      deterministic: true,
      extra: 123,
    });
    const badNoSpecId = validateSpecDriftCheck({
      specId: "",
      category: "non-goal",
      mastCategory: "MAST-ii",
      status: "PASS",
      severity: "note",
      message: "ok",
      deterministic: true,
    });
    const badRefusal = validateSpecDriftCheck({
      specId: "NG1",
      category: "non-goal",
      mastCategory: "MAST-ii",
      status: "PASS",
      severity: "note",
      message: "I cannot review this diff.",
      deterministic: true,
    });
    const badFailNoEvidence = validateSpecDriftCheck({
      specId: "NG1",
      category: "non-goal",
      mastCategory: "MAST-ii",
      status: "FAIL",
      severity: "blocker",
      message: "Violated Non-Goal",
      reproEvidence: "no-line-number",
      deterministic: true,
    });
    check(
      "Lane P #12: validateSpecDriftCheck enforces fail-closed schema, refusal rejection, and file:line evidence on FAIL",
      okFail.ok && !badExtraKey.ok && !badNoSpecId.ok && !badRefusal.ok && !badFailNoEvidence.ok,
    );
  }
}

// ---------------------------------------------------------------------------
// Cycle 65 Lane P: Grill Spec-Contract Audit, Positive EARS SHALL & Test-Evidence Critic Gate
// ---------------------------------------------------------------------------
{
  const makeAnchor = (overrides: Partial<UnifiedSpecAnchor> = {}): UnifiedSpecAnchor => ({
    topic: "Auth Service",
    specHash: "aaaa1111bbbb2222",
    sources: ["CONTEXT.md", ".pi/grill-session.json"],
    drift: "none",
    unsyncedType1Count: 0,
    grillRevision: 2,
    grillStatus: "completed",
    decisions: [],
    type1Count: 0,
    type2Count: 0,
    nonGoals: [],
    mission: null,
    ...overrides,
  });

  const baseSpec = parseContextSpecContract(
    [
      "# CONTEXT — Auth Service",
      "## 1. Domain Glossary",
      "- Clarity: 92/100, ready=true, unresolved_type1=0",
      "## 2. System Invariants",
      "- Invariant-1: Runtime SHALL NOT call `eval(`.",
      "## 4. Constraints & Non-Goals",
      "- Non-Goal: Do not modify `legacy.ts`",
    ].join("\n"),
  )!;

  const prodSmallDiff = [
    "diff --git a/src/auth.ts b/src/auth.ts",
    "+++ b/src/auth.ts",
    "@@ -5,1 +5,2 @@",
    "+export const ok = 1;",
  ].join("\n");
  const docOnlyDiff = [
    "diff --git a/README.md b/README.md",
    "+++ b/README.md",
    "@@ -1,1 +1,2 @@",
    "+Documentation update",
  ].join("\n");

  // C65 #1 & #2: UnifiedSpecAnchor GRILL-SYNC (grill-ahead blocker vs doc-only pass, grill-in-progress WARN, merged Non-Goal/Decision & Mission blocked WARN)
  {
    const aheadAnchor = makeAnchor({
      specHash: "ahead11112222333",
      drift: "grill-ahead",
      unsyncedType1Count: 1,
      nonGoals: ["Do not modify `src/forbidden-extra.ts`"],
      decisions: [{ id: "D9", door: "type1", category: "HTTP", choice: "Use native fetch and avoid `superagent`" }],
    });
    const inProgAnchor = makeAnchor({ specHash: "inprog1122334455", drift: "grill-in-progress", grillStatus: "in_progress" });
    const syncedAnchor = makeAnchor({ specHash: "synced1122334455", drift: "none" });
    const blockedMissionAnchor = makeAnchor({
      specHash: "miss112233445566",
      drift: "none",
      sources: ["CONTEXT.md", "@fix_plan.md"],
      mission: {
        path: "@fix_plan.md",
        slug: "auth-rollout",
        goal: "Ship auth",
        scale: "M",
        definitionOfDone: { total: 2, done: 1, remaining: ["done"] },
        tasks: { total: 2, done: 1, inProgress: 0, blocked: 1, pending: 0, next: [], blockedIds: ["auth"] },
        gateReady: false,
      },
    });

    const cases: Array<{
      name: string;
      diff: string;
      anchor: UnifiedSpecAnchor;
      expectStatus: string;
      specId: string;
      checkStatus: string;
    }> = [
      { name: "grill-ahead prod diff blocks", diff: prodSmallDiff, anchor: aheadAnchor, expectStatus: "REJECTED", specId: "GRILL-SYNC", checkStatus: "FAIL" },
      { name: "grill-ahead doc-only passes", diff: docOnlyDiff, anchor: aheadAnchor, expectStatus: "PASS", specId: "GRILL-SYNC", checkStatus: "PASS" },
      { name: "grill-in-progress prod warns", diff: prodSmallDiff, anchor: inProgAnchor, expectStatus: "CONDITIONAL", specId: "GRILL-SYNC", checkStatus: "WARN" },
      { name: "synced grill prod passes", diff: prodSmallDiff, anchor: syncedAnchor, expectStatus: "PASS", specId: "GRILL-SYNC", checkStatus: "PASS" },
      { name: "mission blocked scope warns", diff: prodSmallDiff, anchor: blockedMissionAnchor, expectStatus: "CONDITIONAL", specId: "MISSION-BLOCKED", checkStatus: "WARN" },
    ];
    for (const tc of cases) {
      const ev = evaluateSpecDrift(tc.diff, baseSpec, tc.anchor);
      const hit = ev.checks.find((c) => c.specId === tc.specId);
      check(
        `C65 Lane P #1/#2 [${tc.name}]`,
        ev.status === tc.expectStatus && hit?.status === tc.checkStatus && hit.category === "grill-sync",
        `status=${ev.status}, check=${hit?.status}`,
      );
    }

    const mergedViolationDiff = [
      "diff --git a/src/forbidden-extra.ts b/src/forbidden-extra.ts",
      "+++ b/src/forbidden-extra.ts",
      "@@ -1,1 +1,2 @@",
      '+import sa from "superagent";',
    ].join("\n");
    const mergedEv = evaluateSpecDrift(mergedViolationDiff, baseSpec, aheadAnchor);
    check(
      "C65 Lane P #1: merged UnifiedSpecAnchor Non-Goals & Type-1 decisions enforce in Rule 1 & Rule 4b",
      mergedEv.checks.some((c) => c.category === "non-goal" && c.status === "FAIL" && c.reproEvidence === "src/forbidden-extra.ts:1") &&
        mergedEv.checks.some((c) => c.specId === "D9" && c.category === "decision" && c.status === "FAIL"),
    );
  }

  // C65 #3: Positive EARS SHALL (all 5 outcomes + testConstraints escalation)
  {
    const positiveEarsSpec = parseContextSpecContract(
      [
        "# CONTEXT — Token Guard",
        "## 2. System Invariants",
        "- Invariant-1: When `auth.ts` validates requests, it SHALL call `verifyJwt` before returning.",
        "- Invariant-2: The runtime SHALL return structured errors.",
      ].join("\n"),
    )!;
    const positiveEarsStrictSpec = parseContextSpecContract(
      [
        "# CONTEXT — Token Guard",
        "## 2. System Invariants",
        "- Invariant-1: When `auth.ts` validates requests, it SHALL call `verifyJwt` before returning.",
        "## 4. Constraints & Non-Goals",
        "- Test constraint: Every change to `auth.ts` requires unit tests for `verifyJwt`.",
      ].join("\n"),
    )!;

    const earsCases: Array<{
      name: string;
      spec: NonNullable<ReturnType<typeof parseContextSpecContract>>;
      diff: string;
      specId: string;
      expectStatus: string;
      expectMast: string;
    }> = [
      {
        name: "touched + obligation present + real test assertion -> PASS (MAST-i)",
        spec: positiveEarsSpec,
        diff: [
          "diff --git a/src/auth.ts b/src/auth.ts",
          "+++ b/src/auth.ts",
          "@@ -10,1 +10,2 @@",
          "+export const ok = verifyJwt(token);",
          "diff --git a/src/auth.test.ts b/src/auth.test.ts",
          "+++ b/src/auth.test.ts",
          "@@ -1,1 +1,2 @@",
          "+expect(verifyJwt(sample)).toBe(true);",
        ].join("\n"),
        specId: "EARS-1",
        expectStatus: "PASS",
        expectMast: "MAST-i",
      },
      {
        name: "touched + missing obligation -> WARN (MAST-i)",
        spec: positiveEarsSpec,
        diff: [
          "diff --git a/src/auth.ts b/src/auth.ts",
          "+++ b/src/auth.ts",
          "@@ -10,1 +10,2 @@",
          "+export const ok = true;",
        ].join("\n"),
        specId: "EARS-1",
        expectStatus: "WARN",
        expectMast: "MAST-i",
      },
      {
        name: "touched + obligation present + missing test -> WARN (MAST-iii)",
        spec: positiveEarsSpec,
        diff: [
          "diff --git a/src/auth.ts b/src/auth.ts",
          "+++ b/src/auth.ts",
          "@@ -10,1 +10,2 @@",
          "+export const ok = verifyJwt(token);",
        ].join("\n"),
        specId: "EARS-1",
        expectStatus: "WARN",
        expectMast: "MAST-iii",
      },
      {
        name: "touched + obligation present + missing test + matching testConstraints -> FAIL (MAST-iii)",
        spec: positiveEarsStrictSpec,
        diff: [
          "diff --git a/src/auth.ts b/src/auth.ts",
          "+++ b/src/auth.ts",
          "@@ -10,1 +10,2 @@",
          "+export const ok = verifyJwt(token);",
        ].join("\n"),
        specId: "EARS-1",
        expectStatus: "FAIL",
        expectMast: "MAST-iii",
      },
      {
        name: "untouched scope -> N/A (0 FPR)",
        spec: positiveEarsSpec,
        diff: [
          "diff --git a/src/billing.ts b/src/billing.ts",
          "+++ b/src/billing.ts",
          "@@ -1,1 +1,2 @@",
          "+export const fee = 10;",
        ].join("\n"),
        specId: "EARS-1",
        expectStatus: "N/A",
        expectMast: "MAST-i",
      },
      {
        name: "prose-only positive SHALL -> N/A",
        spec: positiveEarsSpec,
        diff: prodSmallDiff,
        specId: "EARS-2",
        expectStatus: "N/A",
        expectMast: "MAST-i",
      },
    ];
    for (const tc of earsCases) {
      const ev = evaluateSpecDrift(tc.diff, tc.spec);
      const hit = ev.checks.find((c) => c.specId === tc.specId);
      check(
        `C65 Lane P #3 Positive EARS [${tc.name}]`,
        hit?.status === tc.expectStatus && hit?.mastCategory === tc.expectMast,
        `got status=${hit?.status}, mast=${hit?.mastCategory}`,
      );
    }
  }

  // C65 #4: Test-Evidence Critic Gate (MAST-iii)
  {
    const eightLineProdDiff = [
      "diff --git a/src/payment.ts b/src/payment.ts",
      "+++ b/src/payment.ts",
      "@@ -1,1 +1,10 @@",
      "+export function charge(amount: number) {",
      "+  const fee = Math.round(amount * 0.02);",
      "+  const total = amount + fee;",
      "+  const currency = 'USD';",
      "+  const meta = { fee, currency };",
      "+  if (total <= 0) {",
      "+    throw new Error('invalid amount');",
      "+  }",
      "+  return { total, meta };",
      "+}",
    ].join("\n");
    const teWarnEv = evaluateSpecDrift(eightLineProdDiff, baseSpec);
    const presenceWarn = teWarnEv.checks.find((c) => c.specId === "TEST-PRESENCE");
    const errPathWarn = teWarnEv.checks.find((c) => c.specId === "TEST-ERROR-PATH");
    check(
      "C65 Lane P #4: >=8 added prod lines without test triggers TEST-PRESENCE & TEST-ERROR-PATH WARN (MAST-iii)",
      presenceWarn?.status === "WARN" &&
        presenceWarn.mastCategory === "MAST-iii" &&
        presenceWarn.category === "test-evidence" &&
        errPathWarn?.status === "WARN" &&
        errPathWarn.mastCategory === "MAST-iii",
    );

    const paymentStrictSpec = parseContextSpecContract(
      "# CONTEXT — Payment\n## 4. Constraints & Non-Goals\n- Test constraint: `src/payment.ts` must have unit tests.\n",
    )!;
    const teFailEv = evaluateSpecDrift(eightLineProdDiff, paymentStrictSpec);
    check(
      "C65 Lane P #4: TEST-PRESENCE escalates to FAIL when matching spec.testConstraints",
      teFailEv.checks.some((c) => c.specId === "TEST-PRESENCE" && c.status === "FAIL" && c.severity === "blocker"),
    );

    const tautologyDiffs = [
      { label: "expect(true).toBe(true)", line: "+expect(true).toBe(true);" },
      { label: "expect(val).toEqual(val)", line: "+expect(val).toEqual(val);" },
      { label: "assert.ok(true)", line: "+assert.ok(true);" },
      { label: "assert.strictEqual(x, x)", line: "+assert.strictEqual(x, x);" },
    ];
    for (const td of tautologyDiffs) {
      const diff = `diff --git a/src/a.test.ts b/src/a.test.ts\n+++ b/src/a.test.ts\n@@ -4,1 +4,2 @@\n${td.line}\n`;
      const ev = evaluateSpecDrift(diff, baseSpec);
      const hit = ev.checks.find((c) => c.specId === "TEST-TAUTOLOGY");
      check(
        `C65 Lane P #4: anti-tautology FAIL on ${td.label}`,
        hit?.status === "FAIL" && hit.severity === "blocker" && hit.mastCategory === "MAST-iii" && hit.reproEvidence === "src/a.test.ts:4",
      );
    }

    const assertionFreeDiff = [
      "diff --git a/src/a.test.ts b/src/a.test.ts",
      "+++ b/src/a.test.ts",
      "@@ -10,1 +10,5 @@",
      "+test('empty body', () => {",
      "+  const x = 1 + 1;",
      "+  console.log(x);",
      "+});",
    ].join("\n");
    const afEv = evaluateSpecDrift(assertionFreeDiff, baseSpec);
    check(
      "C65 Lane P #4: multi-line (>=3 lines) assertion-free test block emits WARN (MAST-iii)",
      afEv.checks.some((c) => c.specId === "TEST-ASSERTION-FREE" && c.status === "WARN" && c.mastCategory === "MAST-iii"),
    );

    const coveredErrorDiff =
      eightLineProdDiff +
      "\n" +
      [
        "diff --git a/src/payment.test.ts b/src/payment.test.ts",
        "+++ b/src/payment.test.ts",
        "@@ -1,1 +1,4 @@",
        "+test('rejects invalid amount', () => {",
        "+  expect(() => charge(-1)).toThrow();",
        "+});",
      ].join("\n");
    const coveredEv = evaluateSpecDrift(coveredErrorDiff, baseSpec);
    check(
      "C65 Lane P #4: aligned test with negative assertion clears TEST-PRESENCE, TEST-ERROR-PATH, and TEST-TAUTOLOGY",
      coveredEv.blockers === 0 && coveredEv.warnings === 0 && coveredEv.status === "PASS",
    );
  }

  // C65 #5: Spec-Weakening Guard (SPEC-WEAKENING)
  {
    const specWeakeningDiff = [
      "diff --git a/CONTEXT.md b/CONTEXT.md",
      "--- a/CONTEXT.md",
      "+++ b/CONTEXT.md",
      "@@ -4,2 +4,1 @@",
      "-- Invariant-1: Runtime SHALL NOT call `eval(`.",
      " ## 4. Constraints & Non-Goals",
      "diff --git a/src/exec.ts b/src/exec.ts",
      "+++ b/src/exec.ts",
      "@@ -1,1 +1,2 @@",
      "+export const out = runSafe();",
    ].join("\n");
    const weakFail = evaluateSpecDrift(specWeakeningDiff, baseSpec);
    const weakHit = weakFail.checks.find((c) => c.specId === "SPEC-WEAKENING");
    check(
      "C65 Lane P #5: removing SHALL/SHALL NOT/Type-1 from CONTEXT.md with prod edits emits SPEC-WEAKENING FAIL",
      weakHit?.status === "FAIL" &&
        weakHit.severity === "blocker" &&
        weakHit.category === "grill-sync" &&
        weakHit.mastCategory === "MAST-i" &&
        weakHit.reproEvidence === "CONTEXT.md:4",
    );

    const syncedAnchor = makeAnchor({ drift: "none", grillRevision: 3, specHash: "sync333344445555" });
    const weakAllowed = evaluateSpecDrift(specWeakeningDiff, baseSpec, syncedAnchor);
    check(
      "C65 Lane P #5: synced Grill revision (drift=none, rev>0) authorizes CONTEXT.md contract update",
      weakAllowed.checks.every((c) => c.specId !== "SPEC-WEAKENING") && weakAllowed.blockers === 0,
    );
  }

  // C65 #6: UnifiedSpecAnchor.specHash Cache Isolation
  {
    clearSpecDriftCacheForTest();
    const anchorA = makeAnchor({ specHash: "hashAAAA11112222", drift: "none" });
    const anchorB = makeAnchor({ specHash: "hashBBBB33334444", drift: "grill-ahead", unsyncedType1Count: 1 });
    const resA = evaluateSpecDrift(prodSmallDiff, baseSpec, anchorA);
    const resB = evaluateSpecDrift(prodSmallDiff, baseSpec, anchorB);
    const resA2 = evaluateSpecDrift(prodSmallDiff, baseSpec, anchorA);
    check(
      "C65 Lane P #6: UnifiedSpecAnchor.specHash isolates specDriftCache entries for identical diff+CONTEXT.md",
      resA.status === "PASS" &&
        resB.status === "REJECTED" &&
        resA2.status === "PASS" &&
        getSpecDriftCacheSizeForTest() === 2,
    );
    clearSpecDriftCacheForTest();
  }

  // C65 #7: verifyCriticEvidenceGrounding
  {
    const grounding = verifyCriticEvidenceGrounding(
      [
        { modelName: "M-Pass", verdict: "PASS", rationale: "Clean" },
        { modelName: "M-Grounded", verdict: "FAIL", rationale: "Bug at src/auth.ts:5", reproEvidence: "src/auth.ts:5" },
        { modelName: "M-Hallucinated", verdict: "FAIL", rationale: "Bug at src/ghost.ts:99", reproEvidence: "src/ghost.ts:99" },
        { modelName: "M-NoCite", verdict: "FAIL", rationale: "Vague concern without file path" },
      ],
      prodSmallDiff,
    );
    const g1 = grounding.results.find((r) => r.modelName === "M-Grounded");
    const g2 = grounding.results.find((r) => r.modelName === "M-Hallucinated");
    const g3 = grounding.results.find((r) => r.modelName === "M-NoCite");
    check(
      "C65 Lane P #7: verifyCriticEvidenceGrounding verifies modified file:line citations and flags UNVERIFIED_EVIDENCE",
      !grounding.allGrounded &&
        grounding.results.length === 3 &&
        g1?.status === "VERIFIED" &&
        g1.verified.includes("src/auth.ts:5") &&
        g2?.status === "UNVERIFIED_EVIDENCE" &&
        g2.unverified.includes("src/ghost.ts:99") &&
        g3?.status === "NO_CITATIONS",
    );
  }

  // C65 #8: validateSpecDriftCheck accepts MAST-iii / grill-sync / test-evidence + runtime byte-budget <= 172_000
  {
    const okGrill = validateSpecDriftCheck({
      specId: "GRILL-SYNC",
      category: "grill-sync",
      mastCategory: "MAST-i",
      status: "FAIL",
      severity: "blocker",
      message: "Grill ahead of CONTEXT.md",
      reproEvidence: "src/auth.ts:5",
      deterministic: true,
    });
    const okTestEv = validateSpecDriftCheck({
      specId: "TEST-TAUTOLOGY",
      category: "test-evidence",
      mastCategory: "MAST-iii",
      status: "FAIL",
      severity: "blocker",
      message: "Tautological assertion",
      reproEvidence: "src/auth.test.ts:4",
      deterministic: true,
    });
    const badMast = validateSpecDriftCheck({
      specId: "X",
      category: "test-evidence",
      mastCategory: "MAST-iv",
      status: "WARN",
      severity: "warning",
      message: "Invalid mast",
      deterministic: true,
    });
    check(
      "C65 Lane P #8: validateSpecDriftCheck supports MAST-iii, grill-sync, and test-evidence fail-closed",
      okGrill.ok && okTestEv.ok && !badMast.ok,
    );

    const runtimePath = path.join(path.dirname(new URL(import.meta.url).pathname), "quality-hub-runtime.ts");
    const runtimeBytes = Buffer.byteLength(fs.readFileSync(runtimePath, "utf-8"), "utf-8");
    check(
      `C65 Lane P #8: quality-hub-runtime.ts byte budget <= 172,000 (${runtimeBytes}B)`,
      runtimeBytes > 0 && runtimeBytes <= 172_000,
      `bytes=${runtimeBytes}`,
    );
  }

  // C65 e2e: executeAdversarialReview catches grill-ahead from .pi/grill-session.json
  {
    const e2eTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c65-lane-p-e2e-")));
    try {
      clearContextCacheForTest();
      clearSpecDriftCacheForTest();
      execFileSync("git", ["init", "-q"], { cwd: e2eTmp });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: e2eTmp });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: e2eTmp });
      execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: e2eTmp });
      fs.writeFileSync(path.join(e2eTmp, "CONTEXT.md"), "# CONTEXT — SyncTest\n## 1. Domain Glossary\n- Clarity: 90/100, ready=true, unresolved_type1=0\n", "utf-8");
      fs.writeFileSync(path.join(e2eTmp, "svc.ts"), "export const v = 1;\n", "utf-8");
      execFileSync("git", ["add", "CONTEXT.md", "svc.ts"], { cwd: e2eTmp });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: e2eTmp });
      fs.mkdirSync(path.join(e2eTmp, ".pi"), { recursive: true });
      fs.writeFileSync(
        path.join(e2eTmp, ".pi", "grill-session.json"),
        JSON.stringify({
          schemaVersion: 1,
          revision: 2,
          session: {
            id: "g-1",
            topic: "SyncTest",
            status: "completed",
            nodes: [{ id: "D1", decisionType: "type1", category: "Auth", selectedOption: "Use Ed25519" }],
            nonGoals: [],
          },
        }),
        "utf-8",
      );
      fs.writeFileSync(path.join(e2eTmp, "svc.ts"), "export const v = 2;\n", "utf-8");
      const rev = await executeAdversarialReview({ stagedOnly: false }, { cwd: e2eTmp });
      const revDetails = rev.details as Record<string, unknown>;
      const text = rev.content[0].text;
      check(
        "C65 Lane P e2e: executeAdversarialReview wires detectUnifiedSpecAnchor and blocks grill-ahead",
        revDetails.contextDetected === true &&
          (revDetails.specDriftBlockers as number) >= 1 &&
          text.includes("GRILL-SYNC") &&
          text.includes("Spec-to-Diff Alignment (MAST Cat i/ii/iii"),
      );
    } finally {
      fs.rmSync(e2eTmp, { recursive: true, force: true });
      clearContextCacheForTest();
      clearSpecDriftCacheForTest();
    }
  }
}

console.log(`\nadversarial-reviewer: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
