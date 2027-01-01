import {
  CONSENSUS_MODELS,
  checkDiffTestAlignment,
  evaluateConsensus,
  ModelVote,
  parseDiffHeuristicReview,
  prepareBlindReviewCandidates,
  runGitDiff,
} from "../quality-hub";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execSync } from "node:child_process";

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

// 1. Unanimous PASS (3/3)
const unanimousVotes: ModelVote[] = [
  { modelName: "Claude Sonnet 5.5", verdict: "PASS", rationale: "Approved" },
  { modelName: "Gemini 4 Argon", verdict: "PASS", rationale: "Approved" },
  { modelName: "GPT-6.2 Astra", verdict: "PASS", rationale: "Approved" },
];
const uVerdict = evaluateConsensus(unanimousVotes);
check("Unanimous votes approved", uVerdict.approved);
check("Unanimous flag is true", uVerdict.unanimous);
check("Report indicates APPROVED", uVerdict.report.includes("CONSENSUS STATUS: APPROVED"));

// 2. Majority PASS but non-unanimous (2/3) -> should FAIL under strict unanimous policy
const splitVotes: ModelVote[] = [
  { modelName: "Claude Sonnet 5.5", verdict: "PASS", rationale: "Approved" },
  { modelName: "Gemini 4 Argon", verdict: "PASS", rationale: "Approved" },
  { modelName: "GPT-6.2 Astra", verdict: "FAIL", rationale: "Found potential edge case", concerns: ["Missing test"] },
];
const sVerdict = evaluateConsensus(splitVotes);
check("2/3 PASS is REJECTED under strict unanimous policy", !sVerdict.approved);
check("Split vote is not unanimous", !sVerdict.unanimous);
check("Report indicates REJECTED", sVerdict.report.includes("CONSENSUS STATUS: REJECTED"));
check("Report includes objection details", sVerdict.report.includes("Missing test"));

// 3. parseDiffHeuristicReview with clean diff (diff-formatted: added lines use `+`)
const cleanVote = parseDiffHeuristicReview("+func Add(a, b int) int { return a + b }", "Model A");
check("Clean diff yields PASS", cleanVote.verdict === "PASS");
check("Clean diff marked as heuristic", cleanVote.heuristic === true);

// 4. parseDiffHeuristicReview with secret leak in an ADDED line
const dirtyVote = parseDiffHeuristicReview("+const apiKey = 'sk-12345'", "Model B");
check("Dirty diff yields FAIL", dirtyVote.verdict === "FAIL");
check("Dirty diff marked as heuristic", dirtyVote.heuristic === true);

// 4b. L1 regression: only ADDED (`+`, not `+++`) lines are scanned. A removed
// panic (a fix) or a panic in an unchanged context line must NOT trigger FAIL.
check("L1: removing a panic() is PASS (not scanned as a violation)",
  parseDiffHeuristicReview("--- a/x.go\n+++ b/x.go\n func f(){\n-  panic(\"bad\")\n+  return err\n }", "m").verdict === "PASS");
check("L1: a panic() only in a context line is PASS",
  parseDiffHeuristicReview(" if x { panic(\"existing\") }\n-var a=1\n+var a=2", "m").verdict === "PASS");
check("L1: adding a panic() is FAIL",
  parseDiffHeuristicReview("+++ b/z.go\n+  panic(\"new\")", "m").verdict === "FAIL");
check("L1: the +++ file header is not mistaken for an added line",
  parseDiffHeuristicReview("+++ b/api.pb.go\n+var x = 1", "m").verdict === "PASS");

// 5. All-heuristic votes are honestly reported as a pre-screen, not as
//    independent 3-model consensus (verifier independence).
const heuristicVotes: ModelVote[] = [cleanVote, cleanVote, cleanVote];
const hVerdict = evaluateConsensus(heuristicVotes);
check("Heuristic-only votes are approved", hVerdict.approved);
check("Heuristic-only votes flag allHeuristic and !independentApproved", hVerdict.allHeuristic && !hVerdict.independentApproved);
const strictHeuristic = evaluateConsensus(heuristicVotes, { requireIndependentModels: true });
check("Strict evaluateConsensus rejects heuristic-only votes", !strictHeuristic.approved && !strictHeuristic.independentApproved);
check(
  "Heuristic-only report states PRE-SCREEN (not model consensus)",
  hVerdict.report.includes("PRE-SCREEN STATUS: PASS")
);
check(
  "Heuristic-only report avoids claiming independent model votes",
  !hVerdict.report.includes("UNANIMOUS PASS")
);

// 6. Real model votes retain the 3/3 wording.
const realVotes: ModelVote[] = [
  { modelName: "Claude Sonnet 5.5", verdict: "PASS", rationale: "Approved", heuristic: false },
  { modelName: "Gemini 4 Argon", verdict: "PASS", rationale: "Approved", heuristic: false },
  { modelName: "GPT-6.2 Astra", verdict: "PASS", rationale: "Approved", heuristic: false },
];
const rVerdict = evaluateConsensus(realVotes);
check("Real model votes keep 3/3 wording", rVerdict.report.includes("UNANIMOUS PASS"));

// 7. Mixed real + heuristic votes must NOT claim model unanimity.
const mixedVotes: ModelVote[] = [
  { modelName: "Claude Sonnet 5.5", verdict: "PASS", rationale: "Approved", heuristic: false },
  { modelName: "Gemini 4 Argon", verdict: "PASS", rationale: "Approved", heuristic: false },
  { modelName: "GPT-6.2 Astra", verdict: "PASS", rationale: "Clean diff", heuristic: true },
];
const mVerdict = evaluateConsensus(mixedVotes);
check("Mixed votes do not claim UNANIMOUS PASS", !mVerdict.report.includes("UNANIMOUS PASS"));
check("Mixed votes mention heuristic fallback", mVerdict.report.includes("heuristic fallback"));

// L1 regression: runGitDiff passes baseRef as a literal argv element, so a
// baseRef with shell metacharacters cannot execute commands.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cv-inj-"));
  try {
    execSync("git init -q && git -c user.email=a@b -c user.name=a -c commit.gpgsign=false commit -q --allow-empty -m x", { cwd: tmp });
    const marker = path.join(tmp, "pwned");
    for (const payload of [`HEAD; touch ${marker}`, `HEAD$(touch ${marker})`, "HEAD`touch " + marker + "`"]) {
      try { runGitDiff(tmp, payload); } catch { /* invalid ref -> git errors, expected */ }
    }
    check("L1: baseRef shell metacharacters do not execute commands", !fs.existsSync(marker));
    check("L1: normal baseRef 'HEAD' returns a string diff", typeof runGitDiff(tmp, "HEAD") === "string");
    check("L1: default (undefined) baseRef returns a string diff", typeof runGitDiff(tmp) === "string");
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

check(
  "CONSENSUS_MODELS matches 4-harness Nov 2026 model roster (no retired codex/)",
  CONSENSUS_MODELS.length === 3 &&
    CONSENSUS_MODELS.every((m) => !m.id.startsWith("codex/")) &&
    CONSENSUS_MODELS.some((m) => m.id === "anthropic/claude-sonnet-5-5") &&
    CONSENSUS_MODELS.some((m) => m.id === "antigravity-cli/gemini-4-argon") &&
    CONSENSUS_MODELS.some((m) => m.id === "openai/gpt-6.2-astra")
);

// Wave 4: Blind review anonymization/shuffle + Anti-Vacuity diff-test alignment
{
  const blind = prepareBlindReviewCandidates([
    { id: "1", author: "alice", model: "anthropic/claude-sonnet-5-5", diff: "+a", rationale: "r1" },
    { id: "2", author: "bob", model: "openai/gpt-6.2-sol", diff: "+bb", rationale: "r2" },
    { id: "3", author: "carol", model: "gemini-4-argon", diff: "+ccc", rationale: "r3" },
  ], 42);
  check("prepareBlindReviewCandidates strips author/model and assigns Candidate A..C",
    blind.length === 3 &&
    blind.every((b) => /^Candidate [A-C]$/.test(b.anonymousLabel) && !("author" in b) && !("model" in b)) &&
    new Set(blind.map((b) => b.originalIndex)).size === 3);

  const sampleDiff = "+++ b/pkg/auth/token.ts\n+export const x = 1;\n";
  const vac = checkDiffTestAlignment(sampleDiff, "true");
  check("checkDiffTestAlignment flags vacuous 'true' command", vac.vacuous && !vac.aligned);
  const mismatch = checkDiffTestAlignment(sampleDiff, "bun test", ["pkg/ui/button.test.ts"]);
  check("checkDiffTestAlignment flags non-overlapping executed test targets", mismatch.vacuous && !mismatch.aligned);
  const aligned = checkDiffTestAlignment(sampleDiff, "bun test", ["pkg/auth/token.test.ts"]);
  check("checkDiffTestAlignment passes when executed tests overlap modified package", aligned.aligned && !aligned.vacuous);

  const blindLeaky = prepareBlindReviewCandidates([
    { author: "alice", model: "anthropic/claude-sonnet-5-5", diff: "+x", rationale: "Built by alice using anthropic/claude-sonnet-5-5 confidence: 0.99" },
  ], 0);
  check("prepareBlindReviewCandidates redacts author/model/confidence from rationale",
    !blindLeaky[0].rationale?.includes("alice") &&
    !blindLeaky[0].rationale?.includes("claude-sonnet-5-5") &&
    !blindLeaky[0].rationale?.includes("0.99"));
  check("checkDiffTestAlignment rejects '|| true' and '--pass-with-no-tests' vacuity bypasses",
    checkDiffTestAlignment(sampleDiff, "bun test || true").vacuous &&
    checkDiffTestAlignment(sampleDiff, "bun test --pass-with-no-tests").vacuous);
  check("checkDiffTestAlignment rejects short-stem false positive ('a.test.ts' vs 'pkg/auth/token.ts') and dir-prefix false positive ('src' vs 'src-other')",
    checkDiffTestAlignment("+++ b/src-other/billing.ts\n+x", "bun test", ["src/a.test.ts"]).vacuous);
  check("parseDiffHeuristicReview catches log.Fatal, _ = err, and private keys",
    parseDiffHeuristicReview("+log.Fatal(err)", "m").verdict === "FAIL" &&
    parseDiffHeuristicReview("+_ = err", "m").verdict === "FAIL" &&
    parseDiffHeuristicReview("+-----BEGIN OPENSSH PRIVATE KEY-----", "m").verdict === "FAIL");

  // Cycle 29: parseDiffHeuristicReview multi-line dedup & exact concern ordering
  const multiViolationReversed = [
    "+++ b/pkg/api.pb.go",
    "+panic(\"first\")",
    "+_ = err",
    "+const api_key = 'sk-1234567890abcdefghij1234'",
    "+const password = 'leak'",
  ].join("\r\n");
  const dedupVote = parseDiffHeuristicReview(multiViolationReversed, "Model C");
  check(
    "parseDiffHeuristicReview deduplicates multi-line hits and preserves [secret, invariant] concern order",
    dedupVote.verdict === "FAIL" &&
      dedupVote.concerns?.length === 2 &&
      dedupVote.concerns[0] === "Plaintext credential / secret key pattern identified." &&
      dedupVote.concerns[1] === "Invariant / Vald Law violation detected (protobuf edit, bare panic/log.Fatal, or discarded error).",
  );

  // Repeated redaction with hoisted regexes and regex-special tokens
  const multiScoreBlind = prepareBlindReviewCandidates([
    {
      author: "dev+1(test)[0]",
      model: "gpt-6.2.astra",
      diff: "+x",
      rationale: "dev+1(test)[0] selfScore: 95% confidence=0.88 via gpt-6.2.astra and DEV+1(TEST)[0]",
    },
  ], 1);
  check(
    "prepareBlindReviewCandidates redacts repeated scores and regex-special author/model tokens",
    !multiScoreBlind[0].rationale?.toLowerCase().includes("dev+1") &&
      !multiScoreBlind[0].rationale?.includes("95%") &&
      !multiScoreBlind[0].rationale?.includes("0.88") &&
      !multiScoreBlind[0].rationale?.includes("gpt-6.2.astra"),
  );

  // Cycle 29: checkDiffTestAlignment multi-file dedup, CRLF, stem match, and boundary overlap
  const multiFileDiff = [
    "diff --git a/pkg/auth/token.ts b/pkg/auth/token.ts",
    "+++ b/pkg/auth/token.ts",
    "+export const a = 1;",
    "diff --git a/pkg/billing/invoice.ts b/pkg/billing/invoice.ts",
    "+++ b/pkg/billing/invoice.ts",
    "+export const b = 2;",
  ].join("\r\n");
  const dedupAlign = checkDiffTestAlignment(multiFileDiff, "bun test", ["tests/unit/invoice.test.ts"]);
  check(
    "checkDiffTestAlignment deduplicates modifiedFiles in order and matches second file by stem",
    dedupAlign.aligned &&
      !dedupAlign.vacuous &&
      dedupAlign.modifiedFiles.length === 2 &&
      dedupAlign.modifiedFiles[0] === "pkg/auth/token.ts" &&
      dedupAlign.modifiedFiles[1] === "pkg/billing/invoice.ts",
  );

  const subDirOverlap = checkDiffTestAlignment(
    "+++ b/pkg/auth/sub/handler.ts\n+export const h = 1;",
    "bun test",
    ["./pkg/auth/auth.test.ts"],
  );
  check("checkDiffTestAlignment aligns when test dir is ancestor of modified file dir", subDirOverlap.aligned && !subDirOverlap.vacuous);

  const rootDotNonOverlap = checkDiffTestAlignment(
    "+++ b/pkg/auth/sub/handler.ts\n+export const h = 1;",
    "bun test",
    ["root_helper.test.ts"],
  );
  check("checkDiffTestAlignment treats root '.' test dir as non-overlapping with subdir", rootDotNonOverlap.vacuous && !rootDotNonOverlap.aligned);
}

console.log(`\nconsensus-verifier: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
