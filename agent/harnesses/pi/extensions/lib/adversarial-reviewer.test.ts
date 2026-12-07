import { evaluateDiffLenses, formatAdversarialReport } from "../quality-hub";
import {
  buildSwappedReviewPairs,
  checkDiffTestAlignment,
  clearQualityCacheForTest,
  evaluateConsensus,
  executeAdversarialReview,
  executePonytailAudit,
  forEachLine,
  formatAdversarialReport as formatAdversarialReportRuntime,
  getQualityCacheSizeForTest,
  parseModelVoteJson,
  prepareBlindReviewCandidates,
  runGitDiff,
  validateLensFinding,
  validateModelVote,
} from "./quality-hub-runtime";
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

console.log(`\nadversarial-reviewer: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
