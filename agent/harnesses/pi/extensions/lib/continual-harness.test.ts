/**
 * Tests for Continual Harness Refinement Core Library
 *
 * Verifies session error scanning, failure signature aggregation,
 * proposal generation, syntax validation, and safe proposal application.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  scanSessionErrors,
  scanSessionErrorWindow,
  scanEvolutionTraces,
  summarizeSessionTelemetry,
  mergeFailureSignatures,
  generateRefinements,
  validateProposalSyntax,
  validateProposalRrsiPreflight,
  applyProposal,
  annealedMaxLines,
  computeParetoFrontier,
  computeSessionFriction,
  signatureFrictionMap,
  evaluateRegressionStep,
  isValidRefinementRecord,
  loadRefinementLedger,
  rollbackRefinementFromBackup,
  saveRefinementLedger,
  type AppliedRefinementRecord,
  type FailureSignature,
  ALWAYS_LOADED_COMPONENTS,
  HARNESS_MAX_INPUT_BYTES,
  classifyHarnessComponent,
  classifyHarnessScope,
  clusterHarnessTraces,
  countEvidenceQuoteMismatches,
  detectActionFusionMisses,
  detectPricingCliffCrossings,
  estimateHarnessTokens,
  evaluateTargetBudget,
  hasUnsafeHarnessChar,
  readFdBounded,
  readHarnessTextFile,
  readRegularTextFileBounded,
  DEFAULT_TABU_COOLDOWN_MS,
  computePoissonMixtureEValue,
  computeRecencyWeight,
  computeTabuCooldownMs,
  parseJsonObjectLine,
  redactTraceSecrets,
  wilsonLowerBound,
  validateHarnessTarget,
  validateNetTokenBudget,
} from "./continual-harness-core";
import { DEFAULT_CONFIG, setPricingCliffCatalog, type SolPiConfig } from "./sol-pi-core";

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

console.log("=== Running Continual Harness Refinement Tests ===\n");

// Setup temporary directory for test sessions and configs
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "continual-harness-test-"));
const testSessionsDir = path.join(tempDir, "sessions");
fs.mkdirSync(testSessionsDir, { recursive: true });

try {
  // --------------------------------------------------------------------------
  // Test 1: Log Scanning & Failure Signature Extraction
  // --------------------------------------------------------------------------
  // Create mock recent session file with various error events
  const session1 = path.join(testSessionsDir, "session_recent.jsonl");
  const lines = [
    JSON.stringify({ type: "tool_use", tool: "read", params: { file: "test.ts" } }),
    JSON.stringify({ type: "error", error: "Security Gate blocked modification to protected path: /etc/passwd" }),
    JSON.stringify({ type: "turn", model: "anthropic/claude-sonnet-5-5", error: "429 Too Many Requests: rate_limit_exceeded" }),
    JSON.stringify({ type: "turn", model: "anthropic/claude-sonnet-5-5", error: "rate limit reached on provider anthropic" }),
    JSON.stringify({ type: "error", model: "anthropic/claude-sonnet-5-5", error: "token_exhaustion: context window maximum context length exceeded" }),
    JSON.stringify({ type: "tool_result", tool: "bash", exitCode: 1, isError: true, output: "Command failed: exit code 1" }),
    JSON.stringify({ type: "tool_result", tool: "bash", exitCode: 2, isError: true, output: "Command failed: syntax error" }),
    JSON.stringify({ type: "tool_result", tool: "bash", exitCode: 1, isError: true, output: "Command failed: timeout" }),
  ];
  fs.writeFileSync(session1, lines.join("\n"), "utf-8");

  // Create an old session that should be excluded by daysWindow
  const sessionOld = path.join(testSessionsDir, "session_old.jsonl");
  fs.writeFileSync(sessionOld, JSON.stringify({ error: "old 429 rate limit" }), "utf-8");
  const oldTime = (Date.now() - 15 * 24 * 60 * 60 * 1000) / 1000;
  fs.utimesSync(sessionOld, oldTime, oldTime);

  const signatures = scanSessionErrors(testSessionsDir, 7);

  check("Scan finds failure signatures", signatures.length > 0);
  const hookSig = signatures.find((s) => s.category === "hook_rejection");
  check("Hook rejection signature detected", Boolean(hookSig && hookSig.occurrences === 1));

  const rateLimitSig = signatures.find((s) => s.category === "rate_limit");
  check("Rate limit signature detected", Boolean(rateLimitSig && rateLimitSig.occurrences === 2));
  check("Rate limit identified model anthropic/claude-sonnet-5-5", rateLimitSig?.model === "anthropic/claude-sonnet-5-5");

  const tokenSig = signatures.find((s) => s.category === "token_exhaustion");
  check("Token exhaustion signature detected", Boolean(tokenSig && tokenSig.occurrences === 1));

  const toolSig = signatures.find((s) => s.category === "tool_error");
  check("Tool error signature detected with 3 occurrences", Boolean(toolSig && toolSig.occurrences === 3));

  // Non-existent directory handling
  const emptyScan = scanSessionErrors(path.join(tempDir, "non_existent_dir"), 7);
  check("Missing sessions dir returns empty array gracefully", Array.isArray(emptyScan) && emptyScan.length === 0);

  // --------------------------------------------------------------------------
  // Test 2: Proposal Generation
  // --------------------------------------------------------------------------
  const mockRouting = {
    $schema: "../../models/schema.json",
    harness: "pi",
    default_tier: "High",
    tiers: {
      High: {
        provider: "anthropic",
        model: "anthropic/claude-sonnet-5-5",
        effort: "high",
        fallbacks: [
          { provider: "antigravity-cli", model: "antigravity-cli/claude-sonnet-5-5", effort: "high", trigger: "rate_limit" },
        ],
      },
      Low: {
        provider: "antigravity-cli",
        model: "antigravity-cli/gemini-4-hydrogen",
        effort: "low",
        fallbacks: [],
      },
    },
  };

  const mockSettings = {
    version: 1,
    defaultProvider: "anthropic",
    defaultModel: "anthropic/claude-sonnet-5-5",
    defaultThinkingLevel: "high",
    modelThinkingLevels: {
      "anthropic/claude-sonnet-5-5": "high",
    },
    compaction: {
      reserveTokens: 16384,
      keepRecentTokens: 32768,
    },
    retry: {
      enabled: true,
      maxRetries: 3,
      baseDelayMs: 2000,
    },
  };

  const proposals = generateRefinements(signatures, mockRouting, mockSettings);

  check("Proposals generated from signatures", proposals.length > 0);

  // Check token exhaustion refinement in sol-pi.json
  const tokenProp = proposals.find((p) => p.diffType === "thinking_budget");
  check("Token budget proposal generated", Boolean(tokenProp));
  check(
    "Token proposal lowers model thinking level to medium",
    tokenProp?.proposedPatch.modelThinkingLevels["anthropic/claude-sonnet-5-5"] === "medium"
  );
  check(
    "Token proposal increases compaction reserveTokens to 24576+",
    tokenProp?.proposedPatch.compaction.reserveTokens >= 24576
  );

  // Check retry tuning proposal
  const retryProp = proposals.find((p) => p.diffType === "retry_tuning");
  check("Retry tuning proposal generated", Boolean(retryProp));
  check("Retry tuning increases maxRetries to 5", retryProp?.proposedPatch.retry.maxRetries === 5);

  // --------------------------------------------------------------------------
  // Test 3: Proposal Syntax Validation
  // --------------------------------------------------------------------------
  const validCheck = validateProposalSyntax(tokenProp!, JSON.stringify(mockSettings, null, 2));
  check("Valid proposal passes validation", validCheck.valid === true);

  // Corrupted base content
  const badBaseCheck = validateProposalSyntax(tokenProp!, "{ invalid json content");
  check("Invalid base content fails validation", badBaseCheck.valid === false);

  // Corrupted proposal patch missing required tiers in model-routing
  const badRoutingProp = {
    id: "test_bad",
    targetFile: "model-routing.json",
    rationale: "bad test",
    diffType: "routing_fallback" as const,
    proposedPatch: { corrupted: true },
    confidence: 0.5,
  };
  const badRoutingCheck = validateProposalSyntax(badRoutingProp, JSON.stringify(mockRouting, null, 2));
  check("Malformed model-routing proposal fails schema validation", badRoutingCheck.valid === false);

  // --------------------------------------------------------------------------
  // Test 4: Proposal Application with Backup
  // --------------------------------------------------------------------------
  const repoMockRoot = path.join(tempDir, "repo");
  const configDir = path.join(repoMockRoot, "agent", "harnesses", "pi");
  fs.mkdirSync(configDir, { recursive: true });

  const solPiFile = path.join(configDir, "sol-pi.json");
  fs.writeFileSync(solPiFile, JSON.stringify(mockSettings, null, 2), "utf-8");

  const applyRes = applyProposal(repoMockRoot, tokenProp!);
  check("applyProposal succeeds", applyRes.success === true);
  check("applyProposal returns modifiedPath", applyRes.modifiedPath === solPiFile);
  check("applyProposal created backup file", Boolean(applyRes.backupPath && fs.existsSync(applyRes.backupPath)));

  // Verify backup contains original settings
  const backupContent = fs.readFileSync(applyRes.backupPath!, "utf-8");
  const backupObj = JSON.parse(backupContent);
  check("Backup retains original high thinking level", backupObj.modelThinkingLevels["anthropic/claude-sonnet-5-5"] === "high");

  // Verify modified file contains applied patch
  const modifiedContent = fs.readFileSync(solPiFile, "utf-8");
  const modifiedObj = JSON.parse(modifiedContent);
  check("Applied file has updated medium thinking level", modifiedObj.modelThinkingLevels["anthropic/claude-sonnet-5-5"] === "medium");


  // --------------------------------------------------------------------------
  // Test 5: Harness² C1-C8 mapping, INV/DOM tags, trace validation
  // --------------------------------------------------------------------------
  const COMPONENT_TABLE: Array<[string, string | null]> = [
    ["agent/harnesses/pi/SYSTEM.md", "C1"],
    ["agent/rules/impact-scope.md", "C2"],
    ["agent/rules/sub/dir/x.md", "C2"],
    ["a/./rules/b.md", "C2"],
    ["agent/rules/x.txt", null],
    ["agent/rules", null],
    ["agent/context/library/EXPERIENCE.md", "C3"],
    ["AGENTS.md", "C4"],
    ["agent/harnesses/claude/CLAUDE.md", "C4"],
    ["agent/agents/code-reviewer.md", "C5"],
    ["agent/agents/.md", null],
    ["agent/skills/swarm-evolve/SKILL.md", "C6"],
    ["agent/skills/a/b/SKILL.md", null],
    ["skills/SKILL.md", null],
    ["SKILL.md", null],
    ["agent/scripts/evolve/harness2-offline.py", "C7"],
    ["agent/scripts/x.sh", null],
    ["agent/other/x.py", null],
    ["agent/harnesses/pi/extensions/lib/x.ts", "C8"],
    ["agent/hooks/pi/security-gate.ts", "C8"],
    ["hooks/pi/x.ts", "C8"],
    ["pi/x.ts", null],
    ["agent/hooks/claude/x.sh", null],
    ["agent/other/x.ts", null],
    ["README.md", null],
  ];
  for (const [target, expected] of COMPONENT_TABLE) {
    check(`classify ${target} -> ${expected}`, classifyHarnessComponent(target) === expected, `got ${classifyHarnessComponent(target)}`);
  }
  check("classify rejects non-string", classifyHarnessComponent(42 as any) === null);
  check("scope: 1 task -> DOM", classifyHarnessScope(["t1", "t1"]) === "DOM");
  check("scope: 2 tasks -> INV", classifyHarnessScope(["t1", "t2"]) === "INV");

  const FULLWIDTH_A = String.fromCodePoint(0xff21); // code point order: below U+10400
  const DESERET = String.fromCodePoint(0x10400); // UTF-16 code unit order: below U+FF21
  const TRACES = [
    ...["t1", "t2", "t3"].map((task) => ({ signature: "Hook  Rejected", task, target: "agent/rules/x.md", manifest: ["agent/scripts/a.py", "agent/rules/x.md"] })),
    ...["t1", "t1", "t1"].map((task) => ({ signature: "dom failure", task, target: "agent/scripts/a.py" })),
    ...["t1", "t2"].map((task) => ({ signature: "noise", task, target: "agent/rules/x.md" })),
    ...["t1", "t2", "t3"].map((task) => ({ signature: "unclassified", task, target: "agent/other/x.ts" })),
    { signature: "tie", task: "t1", target: "agent/rules/b.md", manifest: ["agent/scripts/b.py", "agent/scripts/a.py"] },
    { signature: "tie", task: "t1", target: "agent/rules/a.md" },
    { signature: "tie", task: "t2", target: "agent/rules/a.md" },
    { signature: "tie", task: "t2", target: "agent/rules/b.md" },
    { signature: DESERET, task: "t1", target: "agent/rules/x.md" },
    { signature: FULLWIDTH_A, task: "t1", target: "agent/rules/x.md" },
    ...["t1", "t2", "t3"].map((task) => ({ signature: "normalized target", task, target: "agent//rules/./n.md" })),
  ];
  const clusters = clusterHarnessTraces(TRACES, 3);
  const bySig = (s: string) => clusters.find((c) => c.signature === s)!;
  check("cluster INV tag", bySig("hook rejected").scope === "INV" && bySig("hook rejected").tasks === 3);
  check("cluster DOM tag", bySig("dom failure").scope === "DOM" && bySig("dom failure").component === "C7");
  check("cluster below min occurrences is rejected", bySig("noise").status === "rejected" && bySig("noise").reason === "below_min_occurrences");
  check("cluster unclassified target is rejected", bySig("unclassified").reason === "unclassified_target");
  check("cluster tie on target picks the lexicographically first", bySig("tie").target === "agent/rules/a.md");
  check("cluster accepted keeps component", bySig("hook rejected").status === "accepted" && bySig("hook rejected").component === "C2");
  check("cluster manifests are sorted and deduplicated", JSON.stringify(bySig("hook rejected").manifests) === JSON.stringify(["agent/rules/x.md", "agent/scripts/a.py"]));
  check("cluster manifests union across traces", JSON.stringify(bySig("tie").manifests) === JSON.stringify(["agent/scripts/a.py", "agent/scripts/b.py"]));
  check("cluster target is normalized like PurePosixPath", bySig("normalized target").target === "agent/rules/n.md");
  check(
    "cluster order is by code point, not UTF-16 code unit",
    clusters.map((c) => c.signature).indexOf(FULLWIDTH_A.toLowerCase()) < clusters.map((c) => c.signature).indexOf(DESERET.toLowerCase()),
  );
  const throws = (fn: () => unknown) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  const tr = (o: any) => [{ signature: "s", task: "t", target: "agent/rules/x.md", ...o }];
  check("cluster fails closed on non-string task", throws(() => clusterHarnessTraces(tr({ task: 1 }))));
  check("cluster fails closed on unsafe char in signature", throws(() => clusterHarnessTraces(tr({ signature: "a" + String.fromCodePoint(0x200b) + "b" }))));
  check("cluster fails closed on newline in task", throws(() => clusterHarnessTraces(tr({ task: "a\nb" }))));
  check("cluster fails closed on blank signature", throws(() => clusterHarnessTraces(tr({ signature: "   " }))));
  check("cluster fails closed on overlong signature (200 ok, 201 not)", !throws(() => clusterHarnessTraces(tr({ signature: "a".repeat(200) }))) && throws(() => clusterHarnessTraces(tr({ signature: "a".repeat(201) }))));
  check("cluster fails closed on '..' target", throws(() => clusterHarnessTraces(tr({ target: "../x.md" }))));
  check("cluster fails closed on absolute target", throws(() => clusterHarnessTraces(tr({ target: "/x.md" }))));
  check("cluster fails closed on target with a space", throws(() => clusterHarnessTraces(tr({ target: "a b.md" }))));
  check("cluster fails closed on non-object record", throws(() => clusterHarnessTraces([null as any])));

  const TARGET_OK = ["agent/rules/x.md", "a//b/./c.md", "a..b/c.md", "x@1+2/y_z-w.md"];
  const TARGET_BAD = ["", ".", "./", "/abs.md", "../x.md", "a/../b.md", "a b.md", "a;b.md", "a\nb.md", "a\0b.md", "あ.md", "a".repeat(301)];
  for (const t of TARGET_OK) check(`target ok: ${JSON.stringify(t)}`, !throws(() => validateHarnessTarget(t)));
  for (const t of TARGET_BAD) check(`target rejected: ${JSON.stringify(t).slice(0, 40)}`, throws(() => validateHarnessTarget(t)));
  check("target rejected: non-string", throws(() => validateHarnessTarget(7)));

  const cp = String.fromCodePoint;
  const UNSAFE_TABLE = [
    "abc", "あい", "a b", "tab\there", "x\ny", "z\0z", "a" + cp(0x200b), "a" + cp(0xa0), "a" + cp(0x2028), cp(0x3164), "a" + cp(0xfe0f),
    "a" + cp(0xe0100), "e" + cp(0x301), "😀", cp(0xfffe), cp(0xe000), String.fromCharCode(0xd800), cp(0x180b), cp(0x1d159), cp(0x34f),
    cp(0xad), cp(0x378), cp(0x1680), cp(0x2800), cp(0xfeff), "漢字",
  ];
  check("unsafe-char table has both verdicts", UNSAFE_TABLE.some(hasUnsafeHarnessChar) && UNSAFE_TABLE.some((s) => !hasUnsafeHarnessChar(s)));

  // --------------------------------------------------------------------------
  // Test 6: Net Token Budget (delta <= 0, UTF-8 byte estimate, fail-closed)
  // --------------------------------------------------------------------------
  check("tokens: ceil(bytes/4)", estimateHarnessTokens("") === 0 && estimateHarnessTokens("abcd") === 1 && estimateHarnessTokens("abcde") === 2);
  check("tokens: multibyte counted in bytes", estimateHarnessTokens("あ") === 1 && estimateHarnessTokens("あい") === 2);
  const eq = validateNetTokenBudget("abcd", "wxyz");
  check("budget: delta == 0 is ok", eq.ok && eq.delta === 0 && eq.before === 1 && eq.after === 1);
  const shrink = validateNetTokenBudget("abcdefgh", "abcd");
  check("budget: shrink is ok", shrink.ok && shrink.delta === -1);
  const grow = validateNetTokenBudget("abcd", "abcde");
  check("budget: delta == +1 is rejected", !grow.ok && grow.delta === 1 && grow.error === undefined);
  const cjk = validateNetTokenBudget("abcdefghijkl", "あいうえお");
  check("budget: CJK growth cannot hide behind a char count", !cjk.ok && cjk.delta === 1, JSON.stringify(cjk));
  const bad = (b: any, a: any) => {
    const r = validateNetTokenBudget(b, a);
    return !r.ok && typeof r.error === "string" && Number.isNaN(r.delta) && !(r.delta <= 0);
  };
  check("budget: non-string before fails closed (delta NaN)", bad(123, "a"));
  check("budget: undefined after fails closed", bad("a", undefined));
  check("budget: null fails closed", bad(null, null));
  check("budget: over 1 MiB (ASCII) fails closed", bad("a", "a".repeat(HARNESS_MAX_INPUT_BYTES + 1)));
  check("budget: over 1 MiB in bytes (multibyte, fewer chars) fails closed", bad("a", "あ".repeat(400000)));
  check("budget: exactly 1 MiB is accepted as input", validateNetTokenBudget("a", "a".repeat(HARNESS_MAX_INPUT_BYTES)).error === undefined);
  check("budget: lone surrogate fails closed", bad("a", String.fromCharCode(0xd800)));
  const c6 = evaluateTargetBudget("agent/skills/x/SKILL.md", "abcd", "abcde");
  check("target budget: always-loaded C6 growth is not accepted", c6.component === "C6" && c6.enforced && !c6.accepted && c6.reason === "net_token_budget");
  const c1 = evaluateTargetBudget("agent/harnesses/pi/SYSTEM.md", "abcd", "abcd");
  check("target budget: always-loaded C1 delta 0 accepted", c1.enforced && c1.accepted && c1.reason === undefined);
  const c8 = evaluateTargetBudget("agent/harnesses/pi/extensions/x.ts", "abcd", "abcdefgh");
  check("target budget: on-demand C8 growth is not enforced", c8.component === "C8" && !c8.enforced && c8.accepted);
  const c3 = evaluateTargetBudget("agent/context/library/EXPERIENCE.md", "", "abcdefgh");
  check("target budget: C3 growth is not enforced", !c3.enforced && c3.accepted);
  const un = evaluateTargetBudget("README.md", "abcd", "abcd");
  check("target budget: unclassified target is rejected (unclassified_target)", !un.accepted && un.reason === "unclassified_target" && un.component === null && !un.enforced);
  const inv1 = evaluateTargetBudget("agent/rules/x.md", 1 as any, "a");
  check("target budget: invalid input is never accepted (enforced target)", !inv1.accepted && inv1.reason === "invalid_input" && Number.isNaN(inv1.delta));
  const inv2 = evaluateTargetBudget("agent/scripts/x.py", 1 as any, "a");
  check("target budget: invalid input is never accepted (unenforced target)", !inv2.accepted && inv2.reason === "invalid_input");
  check("always-loaded set is exactly C1,C2,C4,C6", [...ALWAYS_LOADED_COMPONENTS].sort().join(",") === "C1,C2,C4,C6");

  // --------------------------------------------------------------------------
  // Test 7: Harness² detection patterns
  // --------------------------------------------------------------------------
  const use = (tool: string, extra: any = {}) => ({ type: "tool_use", tool, ...extra });
  const bash = (command: string, extra: any = {}) => use("bash", { params: { command }, ...extra });
  const misses = (events: any[], cfg: SolPiConfig = DEFAULT_CONFIG) => detectActionFusionMisses(events, cfg);
  check("action_fusion_miss: edit,edit -> 1", misses([use("edit"), use("edit")]) === 1);
  check("action_fusion_miss: write,write,write is one unvalidated batch -> 1", misses([use("write"), use("write"), use("write")]) === 1);
  check("action_fusion_miss: single edit -> 0", misses([use("edit"), use("read")]) === 0);
  check("action_fusion_miss: edit,bash(go test),edit -> 0", misses([use("edit"), bash("go test ./..."), use("edit")]) === 0);
  check("action_fusion_miss: batch of edits then one build -> 0", misses([use("edit"), use("edit"), use("write"), bash("make test")]) === 0);
  check("action_fusion_miss: edit,read,edit -> 1", misses([use("edit"), use("read"), use("edit")]) === 1);
  check("action_fusion_miss: edit,bash(ls),edit -> 1", misses([use("edit"), bash("ls"), use("edit")]) === 1);
  check("action_fusion_miss: validator output on the edits -> 0", misses([use("edit", { validator: { ok: true } }), use("edit", { validator: "ok" })]) === 0);
  check(
    "action_fusion_miss: validator output on a later event clears the run",
    misses([use("edit"), { type: "tool_result", tool: "edit", validator: { ok: true } }, use("edit")]) === 0,
  );
  check("action_fusion_miss: tool_result events are not edits", misses([use("edit"), { type: "tool_result", tool: "edit" }, { type: "tool_result", tool: "edit" }]) === 0);
  check("action_fusion_miss: ast_edit counts as edit", misses([use("ast_edit"), use("edit")]) === 1);
  check("action_fusion_miss: turn boundary closes a run (two unvalidated batches -> 2)", misses([use("edit"), use("edit"), { type: "turn" }, use("edit"), use("edit")]) === 2);
  check("action_fusion_miss: turn_end boundary closes a run", misses([use("edit"), use("edit"), { type: "turn_end" }]) === 1);
  check("action_fusion_miss: a lone edit per turn never counts", misses([use("edit"), { type: "turn" }, use("edit"), { type: "turn" }]) === 0);
  for (const validator of [
    "bash -n x.sh", "python3 -I -m py_compile x.py", "python3 -m py_compile x.py", "python3 -m json.tool x.json",
    "nix-instantiate --parse x.nix", "go vet ./...", "go vet ./pkg/...", "cargo check --quiet", "FOO=1 bash -n x.sh", "cd d && bash -n x.sh", "sudo bash -n x.sh",
    "/usr/bin/bash -n x.sh",
  ]) {
    check(`action_fusion_miss: validator command clears the run: ${validator}`, misses([use("edit"), use("edit"), bash(validator)]) === 0);
  }
  for (const notValidator of ["bash x.sh", "python3 x.py", "ls", "echo bash -n", "cat x.sh", "python3 -m http.server"]) {
    check(`action_fusion_miss: not a validator: ${notValidator}`, misses([use("edit"), use("edit"), bash(notValidator)]) === 1);
  }
  const customVal: SolPiConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  customVal.actionFusionConfig.defaultValidators[".zz"] = "mycheck --strict";
  check(
    "action_fusion_miss: validators come from the sol-pi config (custom entry)",
    misses([use("edit"), use("edit"), bash("mycheck --strict f.zz")], customVal) === 0 && misses([use("edit"), use("edit"), bash("mycheck --strict f.zz")]) === 1,
  );
  const customPath: SolPiConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  customPath.actionFusionConfig.defaultValidators[".zz"] = "mycheck --strict ./...";
  check("action_fusion_miss: trailing path-like args of a validator entry are ignored", misses([use("edit"), use("edit"), bash("mycheck --strict ./sub/...")], customPath) === 0);
  check(
    "action_fusion_miss: a call logged as tool_call and tool_use with the same id counts once",
    misses([use("edit", { id: "c1" }), { type: "tool_call", tool: "edit", id: "c1" }]) === 0,
  );
  check(
    "action_fusion_miss: duplicate without ids (same tool+args back to back, different type) counts once",
    misses([use("edit", { params: { path: "a" } }), { type: "tool_call", tool: "edit", params: { path: "a" } }]) === 0,
  );
  check(
    "action_fusion_miss: same type twice is two calls",
    misses([use("edit", { params: { path: "a" } }), use("edit", { params: { path: "a" } })]) === 1,
  );
  check("action_fusion_miss: different ids are different calls", misses([use("edit", { id: "c1" }), use("edit", { id: "c2" })]) === 1);

  const HAIKU = "anthropic/claude-haiku-5-5";
  const tok = (model: string, n: any) => ({ type: "turn", model, inputTokens: n });
  const cross = (events: any[], cfg: SolPiConfig = DEFAULT_CONFIG) => detectPricingCliffCrossings(events, cfg);
  const c1x = cross([tok(HAIKU, 50000), tok(HAIKU, 95000)]);
  check("pricing_cliff_crossed: 50K -> 95K crosses the 90K cliff", c1x.length === 1 && c1x[0].cliff === 90000 && c1x[0].from === 50000 && c1x[0].to === 95000 && c1x[0].model === HAIKU);
  check("pricing_cliff_crossed: staying below -> 0", cross([tok(HAIKU, 50000), tok(HAIKU, 60000)]).length === 0);
  check("pricing_cliff_crossed: first observation already above the cliff is not a crossing", cross([tok(HAIKU, 95000)]).length === 0);
  check("pricing_cliff_crossed: staying above after the first observation -> 0", cross([tok(HAIKU, 95000), tok(HAIKU, 96000)]).length === 0);
  check("pricing_cliff_crossed: re-crossing after compaction counts again", cross([tok(HAIKU, 50000), tok(HAIKU, 95000), tok(HAIKU, 40000), tok(HAIKU, 95000)]).length === 2);
  check("pricing_cliff_crossed: models are tracked independently", cross([tok(HAIKU, 50000), tok("other/x", 50000), tok(HAIKU, 95000), tok("other/x", 95000)]).length === 1);
  check("pricing_cliff_crossed: unknown model uses the token-pressure threshold", cross([tok("other/x", 170000), tok("other/x", 190000)]).length === 1);
  const cacheEv = (u: any) => ({ model: HAIKU, usage: u });
  const cc = cross([cacheEv({ input_tokens: 1000 }), cacheEv({ input_tokens: 1000, cache_read_input_tokens: 60000, cache_creation_input_tokens: 40000 })]);
  check("pricing_cliff_crossed: snake_case cache read/write tokens are summed", cc.length === 1 && cc[0].to === 101000, JSON.stringify(cc));
  const cc2 = cross([cacheEv({ inputTokens: 1000 }), cacheEv({ inputTokens: 1000, cacheReadInputTokens: 60000, cacheWriteTokens: 40000 })]);
  check("pricing_cliff_crossed: camelCase cache tokens are summed", cc2.length === 1 && cc2[0].to === 101000);
  const cc3 = cross([{ message: { model: HAIKU, usage: { input_tokens: 1000 } } }, { message: { model: HAIKU, usage: { input_tokens: 95000 } } }]);
  check("pricing_cliff_crossed: {message:{model,usage}} events are read", cc3.length === 1 && cc3[0].model === HAIKU);
  check("pricing_cliff_crossed: contextTokens is read", cross([{ model: HAIKU, contextTokens: 10 }, { model: HAIKU, contextTokens: 95000 }]).length === 1);
  for (const invalid of [-1, Number.NaN, "95000", Infinity, null]) {
    check(`pricing_cliff_crossed: invalid token value ${String(invalid)} is ignored`, cross([tok(HAIKU, 50000), tok(HAIKU, invalid)]).length === 0);
  }
  check("pricing_cliff_crossed: an invalid cache value invalidates the event", cross([cacheEv({ input_tokens: 1000 }), cacheEv({ input_tokens: 95000, cache_read_input_tokens: "x" })]).length === 0);
  const lowCliff: SolPiConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  lowCliff.onlineContextCompactConfig.respectPricingCliffs = false;
  lowCliff.onlineContextCompactConfig.tokenPressureThreshold = 1000;
  check("pricing_cliff_crossed: cliff value comes from sol-pi-core (catalog compaction_threshold, else default threshold)", cross([tok(HAIKU, 500), tok(HAIKU, 5000)], lowCliff).length === 1 && cross([tok(HAIKU, 500), tok(HAIKU, 5000)]).length === 0);
  setPricingCliffCatalog({ models: { [HAIKU]: { model_id: "claude-haiku-5-5", compaction_threshold: 1000 } } });
  check("pricing_cliff_crossed: a catalog compaction_threshold change is honoured (single source)", cross([tok(HAIKU, 500), tok(HAIKU, 5000)]).length === 1);
  setPricingCliffCatalog(undefined);
  const offCfg: SolPiConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  offCfg.pricingCliffAdvisoryConfig.enabled = false;
  check("pricing_cliff_crossed: pricingCliffAdvisoryConfig.enabled=false disables detection", cross([tok(HAIKU, 50000), tok(HAIKU, 95000)], offCfg).length === 0);
  const killCfg: SolPiConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  killCfg.onlineContextCompactConfig.enabled = false; // shipped sol-pi.json state (onlineContextCompact kill switch)
  check("pricing_cliff_crossed: the onlineContextCompact kill switch does not disable detection", cross([tok(HAIKU, 50000), tok(HAIKU, 95000)], killCfg).length === 1);

  check("evidence_quote_mismatch: substring quote -> 0", countEvidenceQuoteMismatches([{ quotes: ["a b"], rawLog: "xx a b yy" }]) === 0);
  check("evidence_quote_mismatch: fabricated quote -> 1", countEvidenceQuoteMismatches([{ quotes: ["zzz"], rawLog: "xx a b yy" }]) === 1);
  check("evidence_quote_mismatch: blank quote -> 1", countEvidenceQuoteMismatches([{ quotes: ["  "], rawLog: "xx   yy" }]) === 1);
  check("evidence_quote_mismatch: non-string quote -> 1", countEvidenceQuoteMismatches([{ quotes: [1], rawLog: "1" }]) === 1);
  check("evidence_quote_mismatch: events without quotes/rawLog are ignored", countEvidenceQuoteMismatches([{ quotes: ["a"] }, { rawLog: "a" }, {}]) === 0);
  check("evidence_quote_mismatch: counts per violating event", countEvidenceQuoteMismatches([{ quotes: ["a"], rawLog: "a" }, { quotes: ["b"], rawLog: "a" }]) === 1);

  // Integration: the patterns surface as FailureSignatures through scanSessionErrors
  const harnessDir = path.join(tempDir, "harness-sessions");
  fs.mkdirSync(harnessDir, { recursive: true });
  fs.writeFileSync(
    path.join(harnessDir, "s.jsonl"),
    [use("edit"), use("edit"), tok(HAIKU, 50000), tok(HAIKU, 95000), { type: "reduce", quotes: ["fabricated"], rawLog: "real log" }]
      .map((e) => JSON.stringify(e))
      .join("\n"),
    "utf-8",
  );
  const hsigs = scanSessionErrors(harnessDir, 7, DEFAULT_CONFIG);
  const hsig = (id: string) => hsigs.find((s) => s.signatureId === id);
  check("scan: action_fusion_miss signature", hsig("action_fusion_miss:edit_without_validation")?.category === "action_fusion_miss" && hsig("action_fusion_miss:edit_without_validation")?.occurrences === 1);
  check("scan: pricing_cliff_crossed signature carries the model", hsig(`pricing_cliff_crossed:${HAIKU}`)?.model === HAIKU);
  check("scan: evidence_quote_mismatch signature", hsig("evidence_quote_mismatch:reducer")?.category === "evidence_quote_mismatch");
  const brokenCfg: SolPiConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  (brokenCfg as any).pricingCliffAdvisoryConfig = null;
  const origErr = console.error;
  const logged: string[] = [];
  console.error = (...a: any[]) => void logged.push(a.join(" "));
  let brokenSigs: FailureSignature[] = [];
  let brokenThrew = false;
  try {
    brokenSigs = scanSessionErrors(harnessDir, 7, brokenCfg);
  } catch {
    brokenThrew = true;
  } finally {
    console.error = origErr;
  }
  check("scan: a malformed advisory config section does not break the scan", !brokenThrew && brokenSigs.some((s) => s.category === "evidence_quote_mismatch"));
  check("scan: the broken detector is reported, the others still run", logged.some((m) => m.includes("pricing_cliff_crossed")) && brokenSigs.some((s) => s.category === "action_fusion_miss") && !brokenSigs.some((s) => s.category === "pricing_cliff_crossed"));

  // --------------------------------------------------------------------------
  // Test 8: bounded file reads for the net-budget tool (each case runs in a child process with a timeout)
  // --------------------------------------------------------------------------
  const rdir = fs.realpathSync(fs.mkdtempSync(path.join(tempDir, "reader-")));
  const outside = path.join(tempDir, "escape.md");
  fs.writeFileSync(outside, "outside");
  fs.writeFileSync(path.join(rdir, "ok.md"), "hello");
  fs.writeFileSync(path.join(rdir, "exact.md"), "a".repeat(HARNESS_MAX_INPUT_BYTES));
  fs.writeFileSync(path.join(rdir, "big.md"), "a".repeat(HARNESS_MAX_INPUT_BYTES + 1));
  fs.writeFileSync(path.join(rdir, "bad.md"), Buffer.from([0x61, 0xff, 0xfe]));
  fs.writeFileSync(path.join(rdir, "bom.md"), Buffer.from([0xef, 0xbb, 0xbf, 0x61]));
  fs.mkdirSync(path.join(rdir, "dir"));
  const mkfifo = spawnSync("mkfifo", [path.join(rdir, "fifo.md")]);
  check("reader setup: mkfifo", mkfifo.status === 0, String(mkfifo.stderr));
  fs.symlinkSync("/dev/zero", path.join(rdir, "zero.md"));
  fs.symlinkSync("/etc/passwd", path.join(rdir, "passwd.md"));
  fs.symlinkSync("ok.md", path.join(rdir, "link-ok.md"));
  fs.symlinkSync("fifo.md", path.join(rdir, "link-fifo.md"));
  fs.symlinkSync(path.join("..", "escape.md"), path.join(rdir, "link-escape.md"));
  const corePath = path.join(__dirname, "continual-harness-core.ts");
  const READER = `
const m = await import(process.env.CORE_PATH);
try {
  const t = m.readHarnessTextFile(process.env.ROOT, process.env.P);
  console.log(JSON.stringify({ ok: true, len: t.length }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, msg: String(e && e.message) }));
}
`;
  const readIn = (p: string) => {
    const r = spawnSync(process.execPath, ["-e", READER], { env: { ...process.env, CORE_PATH: corePath, ROOT: rdir, P: p }, timeout: 10000, encoding: "utf-8" });
    if (r.error || r.signal) return { ok: false, msg: `HUNG/KILLED ${r.error?.message ?? r.signal}`, hung: true } as any;
    try {
      return JSON.parse(r.stdout.trim().split("\n").pop()!);
    } catch {
      return { ok: false, msg: `bad child output: ${r.stdout} ${r.stderr}`, hung: false } as any;
    }
  };
  const rejects = (name: string, p: string, re: RegExp) => {
    const r = readIn(p);
    check(`reader: ${name}`, r.ok === false && !r.hung && re.test(r.msg), JSON.stringify(r));
  };
  const accepts = (name: string, p: string, len: number) => {
    const r = readIn(p);
    check(`reader: ${name}`, r.ok === true && r.len === len, JSON.stringify(r));
  };
  accepts("regular file inside the repo", "ok.md", 5);
  accepts("absolute path inside the repo", path.join(rdir, "ok.md"), 5);
  accepts("symlink to a file inside the repo", "link-ok.md", 5);
  accepts("exactly 1 MiB", "exact.md", HARNESS_MAX_INPUT_BYTES);
  accepts("UTF-8 BOM is kept like Python's decode", "bom.md", 2);
  rejects("1 MiB + 1 byte", "big.md", /exceeds/);
  rejects("FIFO does not hang", "fifo.md", /not a regular file/);
  rejects("symlink to a FIFO does not hang", "link-fifo.md", /not a regular file/);
  rejects("symlink to /dev/zero (outside) does not hang", "zero.md", /outside the repository/);
  rejects("symlink to /etc/passwd (outside)", "passwd.md", /outside the repository/);
  rejects("symlink escaping with ..", "link-escape.md", /outside the repository/);
  rejects("'..' path to an existing outside file", "../escape.md", /outside the repository/);
  rejects("absolute path outside the repo", outside, /outside the repository/);
  rejects("/etc/passwd", "/etc/passwd", /outside the repository/);
  rejects("/proc/self/maps", "/proc/self/maps", /outside the repository/);
  rejects("directory", "dir", /not a regular file/);
  rejects("invalid UTF-8", "bad.md", /UTF-8/);
  rejects("missing file", "missing.md", /ENOENT|no such file/i);
  check("reader: NUL in path is rejected before touching the filesystem", throws(() => readHarnessTextFile(rdir, "ok.md\0x")));
  rejects("empty path", "", /invalid file path/);
  const growPath = path.join(rdir, "grow.bin");
  fs.writeFileSync(growPath, Buffer.alloc(HARNESS_MAX_INPUT_BYTES + 5, 0x61));
  const gfd = fs.openSync(growPath, "r");
  let growMsg = "";
  try {
    readFdBounded(gfd);
  } catch (e: any) {
    growMsg = e.message;
  } finally {
    fs.closeSync(gfd);
  }
  check("reader: a file that is larger than its fstat size stops at the cap", /exceeds/.test(growMsg), growMsg);
  const sfd = fs.openSync(path.join(rdir, "exact.md"), "r");
  let smallMsg = "";
  try {
    readFdBounded(sfd, 10);
  } catch (e: any) {
    smallMsg = e.message;
  } finally {
    fs.closeSync(sfd);
  }
  check("reader: readFdBounded honours a smaller cap", /exceeds 10 bytes/.test(smallMsg), smallMsg);

  // --------------------------------------------------------------------------
  // Test 9: parity with agent/scripts/evolve/harness2-offline.py (same inputs through both)
  // --------------------------------------------------------------------------
  const repoRoot = path.resolve(__dirname, "..", "..", "..", "..", "..");
  const PY_PARITY = `
import importlib.util, json, sys, tempfile
from pathlib import Path
sys.stdin.reconfigure(encoding="utf-8")
root = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("h2", root / "agent/scripts/evolve/harness2-offline.py")
m = importlib.util.module_from_spec(spec)
sys.modules["h2"] = m
spec.loader.exec_module(m)
d = json.load(sys.stdin)
keys = ("signature", "count", "tasks", "scope", "target", "component", "status", "reason", "manifests")

def load_traces(rows):
    out = []
    for t in rows:
        where = "trace"
        out.append({"signature": m.norm_sig(m.req_str(t, "signature", where, 200)), "task": m.req_str(t, "task", where, 200),
                    "target": m.check_target(m.req_str(t, "target", where, m.MAX_TARGET_CHARS), where),
                    "message": "", "manifest": m.parse_manifest(t, where)})
    return out

def py_rejects(rows):
    try:
        load_traces(rows)
        return False
    except m.Fail:
        return True

out = {
    "components": [m.classify(t) for t in d["targets"]],
    "tokens": [m.est_tokens(t) for t in d["texts"]],
    "clusters": [{k: c[k] for k in keys} for c in m.cluster_traces(load_traces(d["traces"]), d["min_occ"])],
    "unsafe": [m.has_unsafe(s) for s in d["unsafe"]],
    "target_ok": [not py_rejects([{"signature": "s", "task": "t", "target": t}]) for t in d["target_cases"]],
    "trace_reject": [py_rejects([r]) for r in d["bad_traces"]],
    "budget": [],
}
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    for i, c in enumerate(d["budget"]):
        tgt = "c%d/%s" % (i, c["target"])
        if c["before"] is not None:
            p = base / tgt
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(c["before"], encoding="utf-8")
        cand = {"id": "c%d" % i, "signature": "s", "target": tgt, "new_text": c["after"],
                "probes": [{"name": "p", "before": False, "after": True}]}
        r = m.evaluate(cand, {"s": {"scope": "INV"}}, base, "0", lambda _c: None)
        out["budget"].append({"delta": r["delta_tokens"], "reasons": r["reasons"]})
print(json.dumps(out))
`;
  const TEXTS = ["", "a", "abcd", "abcde", "あ", "あい", "あいうえお", "😀", "x".repeat(4097), "line1\nline2\n\ttab"];
  const BUDGET_CASES: Array<{ target: string; before: string | null; after: string }> = [
    { target: "agent/harnesses/pi/SYSTEM.md", before: "abcd", after: "abcde" },
    { target: "agent/harnesses/pi/SYSTEM.md", before: "abcd", after: "wxyz" },
    { target: "agent/rules/x.md", before: "abcdefgh", after: "あいうえお" },
    { target: "agent/rules/x.md", before: "abcdefghijkl", after: "あいうえ" },
    { target: "agent/rules/x.md", before: null, after: "new rule" },
    { target: "CLAUDE.md", before: "abcd", after: "abcdefgh" },
    { target: "agent/context/library/EXPERIENCE.md", before: "abcd", after: "abcdefghijklmnop" },
    { target: "agent/agents/x.md", before: "abcd", after: "abcdefghijklmnop" },
    { target: "agent/scripts/x.py", before: "abcd", after: "abcdefghijklmnop" },
    { target: "agent/harnesses/pi/extensions/x.ts", before: "abcd", after: "abcdefghijklmnop" },
    { target: "agent/harnesses/pi/extensions/x.ts", before: "abcdefgh", after: "abcd" },
    { target: "README.md", before: "abcd", after: "abcd" },
    { target: "README.md", before: "abcd", after: "abcdefghijklmnop" },
    { target: "agent/other/x.ts", before: "abcd", after: "abcdefghijklmnop" },
  ];
  const BAD_TRACES = [
    { signature: "s", task: "t", target: "agent/rules/x.md" },
    { signature: "s", task: "t", target: "../x.md" },
    { signature: "s", task: "t", target: "/abs.md" },
    { signature: "s", task: "t", target: "a b.md" },
    { signature: "s", task: "a\nb", target: "x.md" },
    { signature: "   ", task: "t", target: "x.md" },
    { signature: "a" + cp(0x200b), task: "t", target: "x.md" },
    { signature: "a".repeat(200), task: "t", target: "x.md" },
    { signature: "a".repeat(201), task: "t", target: "x.md" },
    { signature: "s", task: "t".repeat(201), target: "x.md" },
    { signature: "s", task: "t", target: "a".repeat(301) },
    { signature: "s", task: "t", target: "x.md", manifest: "x" },
    { signature: "s", task: "t", target: "x.md", manifest: [1] },
    { signature: "s", task: "t", target: "x.md", manifest: ["../x.md"] },
    { signature: "s", task: "t", target: "x.md", manifest: ["a".repeat(301)] },
    { signature: "s", task: "t", target: "x.md", manifest: Array.from({ length: 33 }, () => "x.md") },
    { signature: "s", task: 1, target: "x.md" },
    { signature: "あ".repeat(200), task: "t", target: "x.md" },
    { signature: "あ".repeat(201), task: "t", target: "x.md" },
  ];
  const pyRun = spawnSync("python3", ["-I", "-B", "-c", PY_PARITY, repoRoot], {
    input: JSON.stringify({ targets: COMPONENT_TABLE.map(([t]) => t), texts: TEXTS, traces: TRACES, min_occ: 3, budget: BUDGET_CASES, unsafe: UNSAFE_TABLE, target_cases: [...TARGET_OK, ...TARGET_BAD], bad_traces: BAD_TRACES }),
    encoding: "utf-8",
  });
  check("parity: harness2-offline.py ran", pyRun.status === 0, pyRun.stderr);
  if (pyRun.status === 0) {
    const py = JSON.parse(pyRun.stdout);
    check("parity: C1-C8 classification matches Python", JSON.stringify(COMPONENT_TABLE.map(([t]) => classifyHarnessComponent(t))) === JSON.stringify(py.components));
    check("parity: token estimate matches Python", JSON.stringify(TEXTS.map(estimateHarnessTokens)) === JSON.stringify(py.tokens));
    check("parity: clusters (INV/DOM, component, status, order, target normalization) match Python", JSON.stringify(clusters) === JSON.stringify(py.clusters), `${JSON.stringify(clusters)} vs ${JSON.stringify(py.clusters)}`);
    check("parity: unsafe-character verdicts match Python has_unsafe", JSON.stringify(UNSAFE_TABLE.map(hasUnsafeHarnessChar)) === JSON.stringify(py.unsafe), `${JSON.stringify(UNSAFE_TABLE.map(hasUnsafeHarnessChar))} vs ${JSON.stringify(py.unsafe)}`);
    check(
      "parity: target validation matches Python check_target",
      JSON.stringify([...TARGET_OK, ...TARGET_BAD].map((t) => !throws(() => validateHarnessTarget(t)))) === JSON.stringify(py.target_ok),
    );
    check(
      "parity: trace validation (length, control chars, target, type) matches Python",
      JSON.stringify(BAD_TRACES.map((r) => throws(() => clusterHarnessTraces([r as any])))) === JSON.stringify(py.trace_reject),
      `${JSON.stringify(BAD_TRACES.map((r) => throws(() => clusterHarnessTraces([r as any]))))} vs ${JSON.stringify(py.trace_reject)}`,
    );
    BUDGET_CASES.forEach((c, i) => {
      const v = evaluateTargetBudget(c.target, c.before ?? "", c.after);
      const reasons: string[] = py.budget[i].reasons;
      const pyReason = reasons.includes("unclassified_target") ? "unclassified_target" : reasons.includes("net_token_budget") ? "net_token_budget" : undefined;
      const deltaOk = v.component === null ? py.budget[i].delta === null : v.delta === py.budget[i].delta;
      check(`parity: budget case ${i} (${c.target}) delta+verdict+reason match Python`, deltaOk && v.accepted === (pyReason === undefined) && v.reason === pyReason, `${JSON.stringify(v)} vs ${JSON.stringify(py.budget[i])}`);
    });
  }


  // --------------------------------------------------------------------------
  // Test 10: collect-evidence.sh --traces (JSONL for harness2-offline.py; bad rows are dropped, not fatal)
  // --------------------------------------------------------------------------
  const collectScript = path.join(repoRoot, "agent", "skills", "swarm-evolve", "scripts", "collect-evidence.sh");
  const cHome = fs.mkdtempSync(path.join(tempDir, "collect-home-"));
  const cRepo = fs.mkdtempSync(path.join(tempDir, "collect-repo-"));
  spawnSync("git", ["init", "-q", cRepo]);
  const cLogDir = path.join(cHome, ".claude", "session-data", "swarm");
  fs.mkdirSync(cLogDir, { recursive: true });
  const cLog = path.join(cLogDir, "evolve-log.jsonl");
  const repoName = path.basename(cRepo);
  const nowIso = new Date().toISOString().slice(0, 19) + "Z";
  const day = nowIso.slice(0, 10);
  const row = (o: any) => JSON.stringify({ ts: nowIso, repo: repoName, hook: "h", category: "c", ...o });
  const collectEnv: Record<string, string> = { ...(process.env as Record<string, string>), HOME: cHome };
  delete collectEnv.SWARM_STATE_DIR;
  const runCollect = (...args: string[]) => spawnSync("bash", [collectScript, cRepo, "30", "--traces", ...args], { env: collectEnv, encoding: "utf-8", timeout: 60000 });
  fs.writeFileSync(
    cLog,
    [
      row({}),
      row({ hook: "ok2" }),
      "{broken json",
      "[1,2]",
      "42",
      row({ ts: 12345 }),
      row({ hook: null }),
      row({ category: ["x"] }),
      row({ hook: "a" + cp(0x200b) + "b" }),
      row({ hook: "a" + cp(0xa0) + "b" }),
      row({ hook: "a" + cp(0x2028) + "b" }),
      row({ hook: "a" + cp(1) + "b" }),
      row({ hook: "a\tb" }),
      row({ hook: "a" + "x".repeat(250) }),
      row({ hook: "a" + cp(0xfe0f) }),
      row({ hook: "あいう", category: "漢字" }),
      row({ repo: "other" }),
      row({ ts: "2000-01-01T00:00:00Z" }),
      row({ ts: "short" }),
    ].join("\n") + "\n",
  );
  const tgt = "agent/skills/swarm-evolve/SKILL.md";
  const cr = runCollect(tgt);
  check("collect --traces: exit 0 despite broken/odd rows", cr.status === 0, String(cr.stderr));
  const crRows = cr.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  check(
    "collect --traces: only valid rows survive, in trace format",
    JSON.stringify(crRows.map((r) => r.signature)) === JSON.stringify(["h:c", "ok2:c", "あいう:漢字"]) &&
      crRows.every((r) => r.task === day && r.target === tgt && typeof r.message === "string"),
    cr.stdout,
  );
  const PY_LOAD = `
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("h2", Path(sys.argv[1]) / "agent/scripts/evolve/harness2-offline.py")
m = importlib.util.module_from_spec(spec)
sys.modules["h2"] = m
spec.loader.exec_module(m)
rows, _ = m.load_traces(Path(sys.argv[2]))
print(len(rows))
`;
  const pyLoad = (file: string) => spawnSync("python3", ["-I", "-B", "-c", PY_LOAD, repoRoot, file], { encoding: "utf-8" });
  const trFile = path.join(tempDir, "collected.jsonl");
  fs.writeFileSync(trFile, cr.stdout);
  const pl = pyLoad(trFile);
  check("collect --traces: harness2-offline.py accepts the whole output", pl.status === 0 && pl.stdout.trim() === "3", String(pl.stderr));
  for (const bad of ["", "/abs.md", "a/../b.md", "a b.md", "a;b.md", "a".repeat(301)]) {
    const r = runCollect(bad);
    check(`collect --traces: bad target ${JSON.stringify(bad).slice(0, 24)} -> exit 2, no output`, r.status === 2 && r.stdout === "", `${r.status} ${r.stdout}`);
  }
  const rMissing = spawnSync("bash", [collectScript, cRepo, "30", "--traces"], { env: collectEnv, encoding: "utf-8" });
  check("collect --traces: missing target -> exit 2", rMissing.status === 2);
  fs.writeFileSync(cLog, Array.from({ length: 10500 }, (_, i) => row({ hook: `h${i % 7}` })).join("\n") + "\n");
  const capped = runCollect("x.md");
  check("collect --traces: output is capped at 10000 rows", capped.status === 0 && capped.stdout.split("\n").filter(Boolean).length === 10000);
  fs.writeFileSync(trFile, capped.stdout);
  const pl2 = pyLoad(trFile);
  check("collect --traces: the capped output is accepted by harness2-offline.py", pl2.status === 0 && pl2.stdout.trim() === "10000", String(pl2.stderr));
  fs.rmSync(cLog);
  const noLog = runCollect("x.md");
  check("collect --traces: no log -> empty output, exit 0", noLog.status === 0 && noLog.stdout === "");

} finally {
  // Clean up temporary directory
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

// --------------------------------------------------------------------------
// Real session layout and entry shape (pre-migration host 19.0.1):
// sessions/<encoded-cwd>/<timestamp>_<id>.jsonl, entries {type:"message", message:{role, model, usage:{input,cacheRead,cacheWrite}, content:[toolCall blocks]}}
// --------------------------------------------------------------------------
{
  const HAIKU = "anthropic/claude-haiku-5-5";
  // The shared tempDir is already removed at this point, so this block owns its scratch dir.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch-real-"));
  process.on("exit", () => fs.rmSync(tempDir, { recursive: true, force: true }));
  const root = fs.mkdtempSync(path.join(tempDir, "real-sessions-"));
  const proj = path.join(root, "--home-user-repo--");
  fs.mkdirSync(path.join(proj, "20261120T000000_abc"), { recursive: true });
  const call = (id: string, name: string, args: object) => ({ type: "toolCall", id, name, arguments: args });
  const asst = (content: object[], input: number) => ({ type: "message", message: { role: "assistant", model: HAIKU, usage: { input, output: 10, cacheRead: 0, cacheWrite: 0 }, content } });
  const lines = [
    { type: "message", message: { role: "user", content: "go" } },
    asst([call("c1", "edit", { path: "a.ts" }), call("c2", "write", { path: "b.ts" })], 1000),
    { type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "edit", isError: false, content: [] } },
    asst([], 95000),
  ];
  fs.writeFileSync(path.join(proj, "20261120T000000_abc.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  // sub-agent session one level deeper
  fs.writeFileSync(path.join(proj, "20261120T000000_abc", "sub1.jsonl"), JSON.stringify({ type: "message", message: { role: "user", content: "x" } }) + "\n");
  setPricingCliffCatalog({ models: { [HAIKU]: { model_id: "claude-haiku-5-5", compaction_threshold: 90000 } } });
  const sigs = scanSessionErrors(root, 7, JSON.parse(JSON.stringify(DEFAULT_CONFIG)));
  setPricingCliffCatalog(undefined);
  const ids = sigs.map((s) => s.signatureId);
  check("real Pi layout: sessions/<cwd>/<ts>_<id>.jsonl is scanned (nested dir)", sigs.length > 0, JSON.stringify(ids));
  check("real Pi entry shape: action_fusion_miss from assistant toolCall blocks", ids.includes("action_fusion_miss:edit_without_validation"), JSON.stringify(ids));
  check("real Pi entry shape: pricing_cliff_crossed from message.usage {input,cacheRead,cacheWrite}", ids.includes(`pricing_cliff_crossed:${HAIKU}`), JSON.stringify(ids));
  // each case in its own sessions root so signatures cannot leak between cases
  const scanOne = (name: string, relFile: string, entries: object[]) => {
    const r = fs.mkdtempSync(path.join(tempDir, `${name}-`));
    const f = path.join(r, relFile);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, entries.map((l) => JSON.stringify(l)).join("\n") + "\n");
    setPricingCliffCatalog({ models: { [HAIKU]: { model_id: "claude-haiku-5-5", compaction_threshold: 90000 } } });
    try {
      return scanSessionErrors(r, 7, JSON.parse(JSON.stringify(DEFAULT_CONFIG))).map((s) => s.signatureId);
    } finally {
      setPricingCliffCatalog(undefined);
    }
  };
  const user = (text: string) => ({ type: "message", message: { role: "user", content: text } });
  const twoEdits = [asst([call("e1", "edit", { path: "a.ts" }), call("e2", "edit", { path: "b.ts" })], 10)];
  // sub-agent sessions live two directories down: <cwd>/<ts>_<id>/<agentId>.jsonl
  check("real Pi layout: a sub-agent session two levels deep is scanned", scanOne("deep", "proj/20261120T000000_abc/sub1.jsonl", [user("go"), ...twoEdits]).includes("action_fusion_miss:edit_without_validation"));
  // context size = input + cacheRead + cacheWrite
  check("real Pi usage: cacheRead and cacheWrite are summed into the context size", scanOne("cache", "proj/a.jsonl", [
    asst([], 1000),
    { type: "message", message: { role: "assistant", model: HAIKU, usage: { input: 1000, output: 5, cacheRead: 60000, cacheWrite: 30000 }, content: [] } },
  ]).includes(`pricing_cliff_crossed:${HAIKU}`));
  // a user message starts a new turn: one edit per turn is not an unvalidated batch
  check("real Pi turn boundary: one edit in each of two user turns is not an action_fusion_miss", !scanOne("turns", "proj/b.jsonl", [
    user("one"), asst([call("t1", "edit", { path: "a.ts" })], 10),
    user("two"), asst([call("t2", "edit", { path: "b.ts" })], 10),
  ]).includes("action_fusion_miss:edit_without_validation"));
  check("real Pi turn boundary: two edits inside one turn are an action_fusion_miss (control)", scanOne("oneturn", "proj/c.jsonl", [
    user("one"), asst([call("t1", "edit", { path: "a.ts" }), call("t2", "write", { path: "b.ts" })], 10),
  ]).includes("action_fusion_miss:edit_without_validation"));
  // model_usage entries (auxiliary calls) and errored assistant messages (usage 0) are not context-size observations
  check("real Pi entries: a small model_usage entry between two large messages is not a Pricing Cliff crossing", !scanOne("mu", "proj/g.jsonl", [
    asst([], 95000), { type: "model_usage", model: HAIKU, usage: { input: 1000, output: 5 } }, asst([], 96000),
  ]).includes(`pricing_cliff_crossed:${HAIKU}`));
  check("real Pi entries: an errored assistant message with usage 0 does not reset the observed context size", !scanOne("err0", "proj/h.jsonl", [
    asst([], 95000),
    { type: "message", message: { role: "assistant", model: HAIKU, stopReason: "error", errorMessage: "aborted", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, content: [] } },
    asst([], 96000),
  ]).includes(`pricing_cliff_crossed:${HAIKU}`));
  // conversational text and usage numbers must not look like failures
  const quiet = scanOne("quiet", "proj/d.jsonl", [
    user("please review security-gate and vald-guard, max_tokens, rate limit 429"),
    asst([], 14290),
    { type: "model_usage", model: HAIKU, usage: { input: 14290, output: 42429 } },
  ]);
  check("real Pi entries: token counts and prose do not create rate_limit / hook_rejection signatures", quiet.length === 0, JSON.stringify(quiet));
  check("real Pi entries: a file:line suffix (foo.go:429) in an error is not a rate_limit", !scanOne("fl", "proj/fl.jsonl", [
    { type: "message", message: { role: "toolResult", toolCallId: "x", toolName: "bash", isError: true, content: [{ type: "text", text: "pkg/foo.go:429:7: undefined: bar" }] } },
  ]).some((s) => s.startsWith("rate_limit")));
  check("real Pi entries: a real 429 in an error is still a rate_limit (control)", scanOne("fl2", "proj/fl2.jsonl", [
    { type: "message", message: { role: "toolResult", toolCallId: "x", toolName: "bash", isError: true, content: [{ type: "text", text: "HTTP 429 from the provider" }] } },
  ]).some((s) => s.startsWith("rate_limit")));
  check("real Pi entries: an isError toolResult from the gate is a hook_rejection", scanOne("rej", "proj/e.jsonl", [
    { type: "message", message: { role: "toolResult", toolCallId: "x", toolName: "write", isError: true, content: [{ type: "text", text: "Security Gate blocked write" }] } },
  ]).includes("hook_rejection:pretooluse_hook"));
  check("real Pi entries: an assistant stopReason:error with a 429 is a rate_limit", scanOne("rl", "proj/f.jsonl", [
    { type: "message", message: { role: "assistant", model: HAIKU, stopReason: "error", errorMessage: "429 Too Many Requests", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, content: [] } },
  ]).includes(`rate_limit:${HAIKU}`));
  // a symlinked directory must not be followed
  const outside = fs.mkdtempSync(path.join(tempDir, "outside-"));
  fs.writeFileSync(path.join(outside, "x.jsonl"), JSON.stringify({ error: "hook rejected: security-gate" }) + "\n");
  const root2 = fs.mkdtempSync(path.join(tempDir, "symlink-sessions-"));
  fs.symlinkSync(outside, path.join(root2, "linked"));
  check("real Pi layout: a symlinked directory is not followed", scanSessionErrors(root2, 7).length === 0);

  // --------------------------------------------------------------------------
  // Harness² 2-consecutive-regression auto-rollback (pi-agent-improvement.pdf #21)
  // --------------------------------------------------------------------------
  const rbDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch-rollback-test-"));
  const targetCfg = path.join(rbDir, "sol-pi.json");
  const backupCfg = `${targetCfg}.bak.100`;
  fs.writeFileSync(backupCfg, '{"version":1,"actionFusion":true}\n', "utf-8");
  fs.writeFileSync(targetCfg, '{"version":1,"actionFusion":false}\n', "utf-8");
  const ledgerFile = path.join(rbDir, "refinement-ledger.json");

  const friction = computeSessionFriction([
    { signatureId: "a", category: "tool_error", occurrences: 3, sampleErrorMessage: "x", lastSeen: 1 },
    { signatureId: "b", category: "rate_limit", occurrences: 2, sampleErrorMessage: "y", lastSeen: 1 },
  ]);
  check("computeSessionFriction sums occurrences", friction === 5);

  const rec0: AppliedRefinementRecord = {
    id: "ref-1",
    appliedAt: 100,
    modifiedPath: targetCfg,
    backupPath: backupCfg,
    baselineFriction: 5,
    consecutiveRegressions: 0,
  };
  const step1 = evaluateRegressionStep(rec0, 7, 2);
  check("1st regression increments count to 1 without rollback", step1.regressed && step1.next.consecutiveRegressions === 1 && !step1.shouldRollback);
  const recovered = evaluateRegressionStep(step1.next, 4, 2);
  check("improvement resets consecutiveRegressions to 0", !recovered.regressed && recovered.next.consecutiveRegressions === 0 && !recovered.shouldRollback);
  const r1 = evaluateRegressionStep(recovered.next, 6, 2);
  const r2 = evaluateRegressionStep(r1.next, 8, 2);
  check("2nd consecutive regression triggers rollback", r2.next.consecutiveRegressions === 2 && r2.shouldRollback);

  const rbRes = rollbackRefinementFromBackup(r2.next);
  check("rollbackRefinementFromBackup restores original backup", rbRes.success && fs.readFileSync(targetCfg, "utf-8").includes('"actionFusion":true'));

  saveRefinementLedger([{ ...r2.next, rolledBackAt: Date.now() }], ledgerFile);
  const reloadedLedger = loadRefinementLedger(ledgerFile);
  check("refinement ledger round-trips cleanly", reloadedLedger.length === 1 && Boolean(reloadedLedger[0].rolledBackAt));
  fs.rmSync(rbDir, { recursive: true, force: true });

  // --------------------------------------------------------------------------
  // Pi 1.7.0 split schema (sol-pi.json + settings.json), evolve-traces, telemetry
  // --------------------------------------------------------------------------
  const splitDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch-split-test-"));
  try {
    const tracesDir = path.join(splitDir, "traces");
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(
      path.join(tracesDir, "repo-1234.jsonl"),
      [
        JSON.stringify({ signature: "af:.sh:syntax error", task: "dotfiles", target: "agent/install.sh", message: "line 10" }),
        JSON.stringify({ signature: "af:.sh:syntax error", task: "dotfiles", target: "agent/install.sh", message: "line 10" }),
        JSON.stringify({ signature: "af:.json:traceback", task: "dotfiles", target: ".claude/worktrees/mission-old/x.json", message: "FileNotFoundError" }),
      ].join("\n") + "\n",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tracesDir, "fx-noise-1234.jsonl"),
      JSON.stringify({ signature: "af:.json:bad", task: "fx-noise", target: "bad.json", message: "fixture" }) + "\n",
      "utf-8",
    );
    const traceSigs = scanEvolutionTraces(tracesDir, 7);
    check("scanEvolutionTraces keeps real af:* traces and filters fx-* / .claude/worktrees/ noise", traceSigs.length === 1 && traceSigs[0].occurrences === 2 && traceSigs[0].category === "action_fusion_miss");

    const effortSessDir = path.join(splitDir, "effort-sessions");
    fs.mkdirSync(effortSessDir, { recursive: true });
    fs.writeFileSync(
      path.join(effortSessDir, "s1.jsonl"),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          stopReason: "error",
          errorMessage: '400 {"type":"error","error":{"type":"invalid_request_error","message":"Invalid effort level"}}',
          content: [],
        },
      }) + "\n",
      "utf-8",
    );
    const effortSigs = scanSessionErrors(effortSessDir, 7);
    check("scanSessionErrors detects 400 Invalid effort level as invalid_effort", effortSigs.some((s) => s.category === "invalid_effort" && s.model === "claude-opus-5-5"));
    const effortProps = generateRefinements(
      effortSigs,
      { default_tier: "XHigh", tiers: { XHigh: { model: "anthropic/claude-opus-5-5", effort: "xhigh", fallbacks: [] } } },
      {
        version: 1,
        settingsJson: {
          defaultProvider: "anthropic",
          defaultModel: "claude-opus-5-5",
          defaultThinkingLevel: "xhigh",
        },
      },
    );
    check(
      "invalid_effort generates settings.json and model-routing.json clamp proposals",
      effortProps.some((p) => p.targetFile === "settings.json" && p.proposedPatch.defaultThinkingLevel === "high") &&
        effortProps.some((p) => p.targetFile === "model-routing.json" && p.proposedPatch.tiers.XHigh.effort === "high"),
    );

    const telPath = path.join(splitDir, "sessions.jsonl");
    fs.writeFileSync(
      telPath,
      [
        JSON.stringify({ turns: 3, inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0, cacheHitRatePct: 90, estimatedCostUsd: 0.01 }),
        JSON.stringify({ turns: 1, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRatePct: 0, estimatedCostUsd: 0 }),
      ].join("\n") + "\n",
      "utf-8",
    );
    const telSum = summarizeSessionTelemetry(telPath);
    check("summarizeSessionTelemetry aggregates sessions, multi-turn hit, and zero-input count", telSum.sessions === 2 && telSum.totalTurns === 4 && telSum.zeroInputSessions === 1 && telSum.multiTurnSessions === 1 && telSum.multiTurnMeanCacheHitRatePct === 90 && telSum.meanCacheHitRatePct === 45);

    const merged = mergeFailureSignatures(
      [{ signatureId: "token_exhaustion:general", category: "token_exhaustion", occurrences: 2, firstSeen: 1, lastSeen: 2, sampleErrorMessage: "context_length_exceeded" }],
      [{ signatureId: "tool_error:bash", category: "tool_error", occurrences: 4, firstSeen: 1, lastSeen: 2, sampleErrorMessage: "exit 1" }],
    );
    const splitProposals = generateRefinements(merged, { tiers: {} }, {
      version: 1,
      onlineContextCompact: false,
      pi: { onlineContextCompact: { tokenPressureThreshold: 180000 } },
      settingsJson: {
        defaultProvider: "anthropic",
        defaultModel: "claude-opus-5-5",
        compaction: { reserveTokens: 16384 },
        retry: { maxRetries: 3, baseDelayMs: 2000 },
      },
    });
    const solProp = splitProposals.find((p) => p.targetFile === "sol-pi.json");
    const settingsCompProp = splitProposals.find((p) => p.id === "refine_settings_compaction_reserve");
    const settingsRetryProp = splitProposals.find((p) => p.id === "refine_settings_retry_tuning");
    check("split schema: generates sol-pi.json proposal", Boolean(solProp && solProp.proposedPatch.onlineContextCompact === true));
    check("split schema: generates settings.json compaction proposal", Boolean(settingsCompProp && settingsCompProp.proposedPatch.compaction.reserveTokens === 24576));
    check("split schema: generates settings.json retry proposal", Boolean(settingsRetryProp && settingsRetryProp.proposedPatch.retry.maxRetries === 5));
    check("split schema: validateProposalSyntax accepts settings.json", validateProposalSyntax(settingsCompProp!, JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-opus-5-5" })).valid === true);

    // Wave 3: Telemetry cache_inefficiency + AHE manifest + RRSI preflight + per-signature regression
    const lowCacheProps = generateRefinements(
      [{ signatureId: "pricing_cliff_crossed:opus", category: "pricing_cliff_crossed", model: "opus", occurrences: 3, firstSeen: 1, lastSeen: 2, sampleErrorMessage: "cliff" }],
      { tiers: {} },
      {
        version: 1,
        pi: { onlineContextCompact: { tokenPressureThreshold: 180000, warnRatio: 0.85 } },
        settingsJson: { defaultProvider: "anthropic", defaultModel: "claude-opus-5-5", notices: { cacheMisses: false, compactionCosts: false } },
      },
      { sessions: 4, totalTurns: 12, zeroInputSessions: 0, multiTurnSessions: 3, multiTurnMeanCacheHitRatePct: 28, meanCacheHitRatePct: 25, meanCostUsd: 0.05 },
    );
    const cacheNoticeProp = lowCacheProps.find((p) => p.id === "refine_settings_telemetry_cache_hit_low");
    const cliffProp = lowCacheProps.find((p) => p.id.startsWith("refine_sol_pi_pricing_cliff_"));
    check("telemetry <50% cache hit emits cache_tuning proposal with AHE manifest", Boolean(cacheNoticeProp?.aheManifest && cacheNoticeProp.proposedPatch.notices.cacheMisses === true));
    check("pricing_cliff_crossed >=2 emits sol-pi threshold tightening proposal", Boolean(cliffProp && cliffProp.proposedPatch.pi.onlineContextCompact.tokenPressureThreshold === 160000));

    const rrsiGood = validateProposalRrsiPreflight(cacheNoticeProp!, JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-opus-5-5", notices: { cacheMisses: false, compactionCosts: false } }, null, 2) + "\n", { requireManifest: true });
    check("RRSI preflight accepts valid AHE proposal within budget", rrsiGood.valid && rrsiGood.changedLines > 0);
    const rrsiLeak = validateProposalRrsiPreflight({ ...cacheNoticeProp!, proposedPatch: { note: "eval_answer_secret" } }, "{}", { requireManifest: true });
    check("RRSI preflight rejects benchmark leakage", !rrsiLeak.valid && rrsiLeak.reason === "rrsi_leakage");

    const sigMap0 = signatureFrictionMap([{ signatureId: "sig:target", category: "tool_error", occurrences: 2, firstSeen: 1, lastSeen: 1, sampleErrorMessage: "x" }]);
    const recAhe: AppliedRefinementRecord = {
      id: "ahe-1",
      appliedAt: 100,
      modifiedPath: targetCfg,
      backupPath: backupCfg,
      baselineFriction: 10,
      consecutiveRegressions: 0,
      aheManifest: { rootCause: "x", predictedFixes: ["sig:target"], regressionRisks: [] },
      baselineSignatureFrictions: sigMap0,
    };
    const sigReg = evaluateRegressionStep(recAhe, 5, 2, { "sig:target": 4 });
    check("AHE targeted signature regression triggers immediate rollback even if global friction dropped", sigReg.regressed && sigReg.shouldRollback);

    // Wave 4: Always-Valid sinceMs partition, minSessions floor, Tabu cooldown, and Pareto archive
    const {
      computePatchHash,
      loadTabuCooldowns,
      evaluateRealizedParetoDelta,
      computeParetoFrontier,
    } = await import("./continual-harness-core");
    const partSessDir = path.join(splitDir, "partition-sessions");
    fs.mkdirSync(partSessDir, { recursive: true });
    fs.writeFileSync(
      path.join(partSessDir, "p1.jsonl"),
      [
        JSON.stringify({ timestamp: 1000, isError: true, toolName: "bash", error: "old pre-apply failure" }),
        JSON.stringify({ timestamp: 5000, isError: true, toolName: "bash", error: "post-apply failure" }),
      ].join("\n") + "\n",
      "utf-8",
    );
    const postOnlySigs = scanSessionErrors(partSessDir, 7, undefined, 3000);
    check("sinceMs=3000 partitions out pre-apply timestamp=1000 failures", postOnlySigs.length === 1 && postOnlySigs[0].occurrences === 1);

    const minGate = evaluateRegressionStep(rec0, 10, 2, undefined, { postApplySessions: 2, minSessions: 3, baselineSessions: 2 });
    check("Always-Valid minSessions floor suppresses rollback when postApplySessions < minSessions", !minGate.regressed && !minGate.shouldRollback);
    const overFloor = evaluateRegressionStep(rec0, 30, 1, undefined, { postApplySessions: 3, minSessions: 3, baselineSessions: 3 });
    check("Always-Valid normalized e-value triggers rollback when rate regresses with >= minSessions", overFloor.regressed && overFloor.shouldRollback);

    const pHash = computePatchHash(cacheNoticeProp!);
    const tabu = loadTabuCooldowns([{ ...rec0, patchHash: pHash, rolledBackAt: Date.now(), cooldownUntil: Date.now() + 60_000 }]);
    const supProps = generateRefinements(
      [],
      { tiers: {} },
      { version: 1, settingsJson: { defaultProvider: "anthropic", defaultModel: "claude-opus-5-5", notices: { cacheMisses: false, compactionCosts: false } } },
      { sessions: 4, totalTurns: 12, zeroInputSessions: 0, multiTurnSessions: 3, multiTurnMeanCacheHitRatePct: 28, meanCacheHitRatePct: 25, meanCostUsd: 0.05 },
      { tabuHashes: tabu },
    );
    check("Tabu cooldown suppresses re-proposing rolled-back patchHash", !supProps.some((p) => p.id === cacheNoticeProp!.id));

    const delta = evaluateRealizedParetoDelta(
      { sessions: 2, totalTurns: 4, zeroInputSessions: 0, multiTurnSessions: 2, multiTurnMeanCacheHitRatePct: 40, meanCacheHitRatePct: 40, meanCostUsd: 0.10 },
      { sessions: 2, totalTurns: 4, zeroInputSessions: 0, multiTurnSessions: 2, multiTurnMeanCacheHitRatePct: 75, meanCacheHitRatePct: 75, meanCostUsd: 0.04 },
      2.0,
      0.5,
    );
    check("evaluateRealizedParetoDelta computes negative cost/friction deltas and positive cache delta", delta.costDeltaUsd < 0 && delta.hitRateDeltaPct === 35 && delta.frictionRateDelta < 0);
    const front = computeParetoFrontier([
      { id: "best", targetFile: "sol-pi.json", appliedAt: 1, costDeltaUsd: -0.05, hitRateDeltaPct: 30, frictionRateDelta: -1 },
      { id: "worse", targetFile: "sol-pi.json", appliedAt: 2, costDeltaUsd: 0.02, hitRateDeltaPct: 5, frictionRateDelta: 0.5 },
    ]);
    check("computeParetoFrontier marks dominated variant", !front[0].dominated && Boolean(front[1].dominated));

    // Round 61: corrupt/oversized JSONL tolerance
    const corruptSessDir = path.join(splitDir, "corrupt-sessions");
    fs.mkdirSync(corruptSessDir, { recursive: true });
    fs.writeFileSync(
      path.join(corruptSessDir, "c.jsonl"),
      [
        '{"type":"message","message":{"role":"user","content":"429 rate_limit truncated',
        '{"oversized":"' + "a".repeat(300_000) + '","error":"429"}',
        JSON.stringify({ isError: true, toolName: "bash", error: "real error" }),
      ].join("\n") + "\n",
      "utf-8",
    );
    const corruptSigs = scanSessionErrors(corruptSessDir, 7);
    check("Round 61: truncated/oversized JSONL lines skipped without false rate_limit", corruptSigs.length === 1 && corruptSigs[0].category === "tool_error");

    const corruptTelPath = path.join(splitDir, "corrupt-tel.jsonl");
    fs.writeFileSync(
      corruptTelPath,
      [
        "null",
        "[1,2,3]",
        "{broken",
        JSON.stringify({ turns: -5, inputTokens: 100, cacheHitRatePct: 250, estimatedCostUsd: -1 }),
        JSON.stringify({ turns: 2, inputTokens: 500, cacheHitRatePct: 80, estimatedCostUsd: 0.02 }),
      ].join("\n") + "\n",
      "utf-8",
    );
    const corruptTel = summarizeSessionTelemetry(corruptTelPath);
    check("Round 61: summarizeSessionTelemetry ignores non-object JSON and clamps/sanitizes metrics", corruptTel.sessions === 2 && corruptTel.totalTurns === 2 && corruptTel.meanCostUsd === 0.01 && corruptTel.meanCacheHitRatePct === 90);

    // Round 62: sequential e-value bounds
    const hugeSpike = evaluateRegressionStep({ ...rec0, baselineFriction: 0.0001, baselineSessionCount: 1 }, 10000, 1, undefined, { postApplySessions: 10, minSessions: 3, baselineSessions: 1, eValueThreshold: 0.5 });
    check("Round 62: sequential e-value is finite and capped at 1e9", Number.isFinite(hugeSpike.eValue) && hugeSpike.eValue! <= 1e9 && hugeSpike.shouldRollback);
    const nanFriction = evaluateRegressionStep(rec0, Number.NaN, 1, undefined, { postApplySessions: 4, minSessions: 0, baselineSessions: -2 });
    check("Round 62: NaN friction & negative minSessions/baselineSessions degrade safely", !nanFriction.regressed && !nanFriction.shouldRollback && nanFriction.eValue === 1);

    // Round 63: Tabu expiry pruning
    const { pruneExpiredTabuRecords } = await import("./continual-harness-core");
    const nowTs = 1_000_000;
    const prunedTabu = pruneExpiredTabuRecords([
      { ...rec0, id: "active-1" },
      { ...rec0, id: "expired-rb", rolledBackAt: nowTs - 10_000, cooldownUntil: nowTs - 1, patchHash: "oldhash" },
      { ...rec0, id: "live-rb", rolledBackAt: nowTs - 1_000, cooldownUntil: nowTs + 60_000, patchHash: "livehash" },
    ], nowTs);
    check("Round 63: pruneExpiredTabuRecords drops expired rollbacks while preserving active and live Tabu entries", prunedTabu.map((r) => r.id).join(",") === "active-1,live-rb");
    check("Round 63: loadTabuCooldowns ignores expired & non-finite cooldowns", !loadTabuCooldowns([{ ...rec0, rolledBackAt: Number.NaN, patchHash: "bad" }], nowTs).has("bad"));

    // Round 64: Pareto non-dominated ranking & NaN handling
    const { rankParetoFrontier } = await import("./continual-harness-core");
    const ranked = rankParetoFrontier([
      { id: "nan-bad", targetFile: "sol-pi.json", appliedAt: 1, costDeltaUsd: Number.NaN, hitRateDeltaPct: 99, frictionRateDelta: -5 },
      { id: "dominated", targetFile: "sol-pi.json", appliedAt: 2, costDeltaUsd: 0.05, hitRateDeltaPct: 0, frictionRateDelta: 0.5 },
      { id: "front-cost", targetFile: "sol-pi.json", appliedAt: 3, costDeltaUsd: -0.09, hitRateDeltaPct: 5, frictionRateDelta: -0.5 },
      { id: "front-fric", targetFile: "sol-pi.json", appliedAt: 4, costDeltaUsd: -0.02, hitRateDeltaPct: 10, frictionRateDelta: -1.5 },
    ]);
    check("Round 64: rankParetoFrontier places non-dominated frontier first sorted by friction/cost/hitRate", ranked[0].id === "front-fric" && ranked[1].id === "front-cost" && !ranked[0].dominated && !ranked[1].dominated);
    check("Round 64: non-finite Pareto entry is marked dominated and ranked last", Boolean(ranked[3].dominated) && ranked[3].id === "nan-bad");

    // Round 65: rollback backup hash guard against overwriting newer edits
    const rbGuardDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch-rb-guard-"));
    try {
      const cfgDir = path.join(rbGuardDir, "agent", "harnesses", "pi");
      fs.mkdirSync(cfgDir, { recursive: true });
      const cfgFile = path.join(cfgDir, "sol-pi.json");
      const baseCfg = { version: 1, onlineContextCompact: false };
      fs.writeFileSync(cfgFile, JSON.stringify(baseCfg, null, 2), "utf-8");
      const rbProp = {
        id: "test_rb_guard",
        targetFile: "sol-pi.json",
        rationale: "test hash guard",
        diffType: "cache_tuning" as const,
        proposedPatch: { version: 1, onlineContextCompact: true },
        confidence: 0.9,
      };
      const applied = applyProposal(rbGuardDir, rbProp);
      check("Round 65: applyProposal returns appliedFileHash", Boolean(applied.success && applied.appliedFileHash));
      // Simulate newer manual edit after refinement apply
      fs.writeFileSync(cfgFile, JSON.stringify({ ...baseCfg, manualEdit: true }, null, 2), "utf-8");
      const blockedRb = rollbackRefinementFromBackup({
        id: rbProp.id,
        appliedAt: Date.now(),
        modifiedPath: applied.modifiedPath,
        backupPath: applied.backupPath!,
        appliedFileHash: applied.appliedFileHash,
        baselineFriction: 1,
        consecutiveRegressions: 2,
      });
      check("Round 65: rollback refuses to overwrite newer manual edits when appliedFileHash mismatches", !blockedRb.success && Boolean(blockedRb.error?.includes("refusing to overwrite")) && fs.readFileSync(cfgFile, "utf-8").includes('"manualEdit": true'));
    } finally {
      fs.rmSync(rbGuardDir, { recursive: true, force: true });
    }

    // --------------------------------------------------------------------------
    // Security & determinism hardening: canonical patch hash, Pareto NaN guard,
    // ledger symlink/backup/validation, tabu maxEntries clamp, scan symlinks
    // --------------------------------------------------------------------------
    const secDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch-sec-hardening-"));
    try {
      // 1. computePatchHash key-order independence + Tabu bypass resistance
      const pOrderA = {
        targetFile: "sol-pi.json",
        proposedPatch: { z: 1, nested: { b: 2, a: [{ y: 10, x: 20 }, "k"] }, a: true },
      };
      const pOrderB = {
        proposedPatch: { a: true, nested: { a: [{ x: 20, y: 10 }, "k"], b: 2 }, z: 1 },
        targetFile: "sol-pi.json",
      };
      const pDiff = {
        targetFile: "sol-pi.json",
        proposedPatch: { a: true, nested: { a: [{ x: 20, y: 99 }, "k"], b: 2 }, z: 1 },
      };
      const hA = computePatchHash(pOrderA);
      const hB = computePatchHash(pOrderB);
      const hDiff = computePatchHash(pDiff);
      check("computePatchHash returns 16-hex digest independent of nested key order", /^[0-9a-f]{16}$/.test(hA) && hA === hB);
      check("computePatchHash distinguishes changed patch values", hA !== hDiff);
      const tabuReordered = loadTabuCooldowns([
        { ...rec0, patchHash: hA, rolledBackAt: Date.now(), cooldownUntil: Date.now() + 60_000 },
      ]);
      check("Tabu cooldown blocks reordered equivalent patch", tabuReordered.has(hB));

      // 2. evaluateRealizedParetoDelta NaN/Infinity sanitization
      const nanDelta = evaluateRealizedParetoDelta(
        {
          sessions: 2,
          totalTurns: 4,
          zeroInputSessions: 0,
          multiTurnSessions: 1,
          multiTurnMeanCacheHitRatePct: Number.NaN,
          meanCacheHitRatePct: 40,
          meanCostUsd: 0.1,
        },
        {
          sessions: 2,
          totalTurns: 4,
          zeroInputSessions: 0,
          multiTurnSessions: 1,
          multiTurnMeanCacheHitRatePct: Number.POSITIVE_INFINITY,
          meanCacheHitRatePct: Number.NaN,
          meanCostUsd: Number.NaN,
        },
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NaN,
      );
      check(
        "evaluateRealizedParetoDelta produces all finite fields when inputs contain NaN/Infinity",
        Number.isFinite(nanDelta.costDeltaUsd) &&
          nanDelta.costDeltaUsd === 0 &&
          Number.isFinite(nanDelta.hitRateDeltaPct) &&
          nanDelta.hitRateDeltaPct === 0 &&
          Number.isFinite(nanDelta.frictionRateDelta) &&
          nanDelta.frictionRateDelta === 0 &&
          Number.isFinite(nanDelta.evaluatedAt),
      );
      const baseZeroDelta = evaluateRealizedParetoDelta(
        {
          sessions: 1,
          totalTurns: 1,
          zeroInputSessions: 0,
          multiTurnSessions: 0,
          multiTurnMeanCacheHitRatePct: null,
          meanCacheHitRatePct: Number.NaN,
          meanCostUsd: Number.NEGATIVE_INFINITY,
        },
        undefined,
        Number.POSITIVE_INFINITY,
        0.75,
        12345,
      );
      check(
        "evaluateRealizedParetoDelta defaults non-finite base values and rates to 0",
        baseZeroDelta.costDeltaUsd === 0 &&
          baseZeroDelta.hitRateDeltaPct === 0 &&
          baseZeroDelta.frictionRateDelta === 0.75 &&
          baseZeroDelta.evaluatedAt === 12345,
      );

      // 3. pruneExpiredTabuRecords maxEntries clamp + ledger validation/backup/symlinks
      const manyRecs = Array.from({ length: 60 }, (_, idx) => ({
        ...rec0,
        id: `rec-${idx}`,
        appliedAt: idx + 1,
      }));
      check("pruneExpiredTabuRecords clamps NaN maxEntries to 50", pruneExpiredTabuRecords(manyRecs, Date.now(), Number.NaN).length === 50);
      check("pruneExpiredTabuRecords clamps Infinity maxEntries to 50", pruneExpiredTabuRecords(manyRecs, Date.now(), Number.POSITIVE_INFINITY).length === 50);
      check("pruneExpiredTabuRecords clamps <= 0 maxEntries to 1", pruneExpiredTabuRecords(manyRecs, Date.now(), -3).length === 1);

      const minimalValid = { id: "min-1", appliedAt: 100, modifiedPath: "/tmp/a", backupPath: "/tmp/a.bak" };
      check("isValidRefinementRecord accepts minimal record omitting optional fields", isValidRefinementRecord(minimalValid));
      check(
        "isValidRefinementRecord rejects invalid/malformed records",
        !isValidRefinementRecord(null) &&
          !isValidRefinementRecord([]) &&
          !isValidRefinementRecord({ ...minimalValid, appliedAt: Number.NaN }) &&
          !isValidRefinementRecord({ id: "x", appliedAt: 10 }),
      );

      // Ledger save creates .bak (0o600), falls back on missing/corrupt primary, filters invalid items
      const ledgerPath = path.join(secDir, "ledger", "refinement-ledger.json");
      const bakPath = `${ledgerPath}.bak`;
      saveRefinementLedger([minimalValid as AppliedRefinementRecord], ledgerPath);
      check("saveRefinementLedger writes primary with 0o600 permissions", (fs.statSync(ledgerPath).mode & 0o777) === 0o600);
      saveRefinementLedger([{ ...minimalValid, id: "min-2" } as AppliedRefinementRecord], ledgerPath);
      check(
        "saveRefinementLedger backs up previous valid array to .bak with 0o600",
        fs.existsSync(bakPath) &&
          (fs.statSync(bakPath).mode & 0o777) === 0o600 &&
          JSON.parse(fs.readFileSync(bakPath, "utf-8"))[0].id === "min-1",
      );

      // Corrupt primary falls back to .bak cleanly
      fs.writeFileSync(ledgerPath, "{corrupt json", "utf-8");
      const fallbackCorrupt = loadRefinementLedger(ledgerPath);
      check("loadRefinementLedger falls back to .bak when primary is corrupt", fallbackCorrupt.length === 1 && fallbackCorrupt[0].id === "min-1");

      // Corrupt primary is NOT copied to .bak on next save
      saveRefinementLedger([{ ...minimalValid, id: "min-3" } as AppliedRefinementRecord], ledgerPath);
      check("saveRefinementLedger preserves good .bak when overwriting corrupt primary", JSON.parse(fs.readFileSync(bakPath, "utf-8"))[0].id === "min-1");

      // Missing primary falls back to .bak
      fs.unlinkSync(ledgerPath);
      const fallbackMissing = loadRefinementLedger(ledgerPath);
      check("loadRefinementLedger falls back to .bak when primary is missing", fallbackMissing.length === 1 && fallbackMissing[0].id === "min-1");

      // Filtering invalid elements inside valid JSON array
      fs.writeFileSync(
        ledgerPath,
        JSON.stringify([minimalValid, null, { id: "bad", appliedAt: "nope" }, { ...minimalValid, id: "min-ok" }]),
        "utf-8",
      );
      const filteredLedger = loadRefinementLedger(ledgerPath);
      check("loadRefinementLedger filters invalid entries while keeping minimal valid records", filteredLedger.map((r) => r.id).join(",") === "min-1,min-ok");

      // Dangling & live symlink rejection on save/load
      const symTarget = path.join(secDir, "sym-target.json");
      fs.writeFileSync(symTarget, "ORIGINAL\n", "utf-8");
      const liveSymLedger = path.join(secDir, "live-sym-ledger.json");
      fs.symlinkSync(symTarget, liveSymLedger);
      let threwLiveSym = false;
      try {
        saveRefinementLedger([minimalValid as AppliedRefinementRecord], liveSymLedger);
      } catch {
        threwLiveSym = true;
      }
      check("saveRefinementLedger rejects live symlink without modifying target", threwLiveSym && fs.readFileSync(symTarget, "utf-8") === "ORIGINAL\n");

      const danglingTarget = path.join(secDir, "dangling-target-should-not-exist.json");
      const danglingSymLedger = path.join(secDir, "dangling-sym-ledger.json");
      fs.symlinkSync(danglingTarget, danglingSymLedger);
      let threwDanglingSym = false;
      try {
        saveRefinementLedger([minimalValid as AppliedRefinementRecord], danglingSymLedger);
      } catch {
        threwDanglingSym = true;
      }
      check("saveRefinementLedger rejects dangling symlink via lstatSync", threwDanglingSym && !fs.existsSync(danglingTarget));

      fs.writeFileSync(`${liveSymLedger}.bak`, JSON.stringify([minimalValid]), "utf-8");
      check("loadRefinementLedger rejects symlinked primary and does not fall back to .bak", loadRefinementLedger(liveSymLedger).length === 0);

      const missingPrimaryForSymBak = path.join(secDir, "missing-primary.json");
      fs.symlinkSync(symTarget, `${missingPrimaryForSymBak}.bak`);
      check("loadRefinementLedger rejects symlinked .bak on fallback", loadRefinementLedger(missingPrimaryForSymBak).length === 0);

      // 4. scanSessionErrorWindow & scanEvolutionTraces symlink handling & sinceMs bounds
      const realSessionsTarget = path.join(secDir, "real-sessions");
      fs.mkdirSync(realSessionsTarget, { recursive: true });
      fs.writeFileSync(
        path.join(realSessionsTarget, "valid.jsonl"),
        JSON.stringify({ timestamp: 5000, isError: true, toolName: "bash", error: "valid post failure" }) + "\n",
        "utf-8",
      );
      const outsideSessFile = path.join(secDir, "outside-secret.jsonl");
      fs.writeFileSync(
        outsideSessFile,
        JSON.stringify({ timestamp: 5000, error: "hook rejected: security-gate" }) + "\n",
        "utf-8",
      );
      fs.symlinkSync(outsideSessFile, path.join(realSessionsTarget, "linked-file.jsonl"));

      // Top-level symlinked sessionsDir must still work, while symlinked file inside is skipped
      const topLinkedSessionsDir = path.join(secDir, "linked-sessions-root");
      fs.symlinkSync(realSessionsTarget, topLinkedSessionsDir);
      const winTopSym = scanSessionErrorWindow(topLinkedSessionsDir, 7, undefined, 3000);
      check(
        "scanSessionErrorWindow allows top-level symlinked sessionsDir while rejecting symlinked session files",
        winTopSym.sessionCount === 1 &&
          winTopSym.signatures.length === 1 &&
          winTopSym.signatures[0].category === "tool_error",
      );

      // Stale file skipped when sinceMs > 0 and untimestamped line after pre-sinceMs event skipped
      const staleSessDir = path.join(secDir, "stale-sess");
      fs.mkdirSync(staleSessDir, { recursive: true });
      const staleFile = path.join(staleSessDir, "stale.jsonl");
      fs.writeFileSync(staleFile, JSON.stringify({ error: "hook rejected: security-gate" }) + "\n", "utf-8");
      const staleTimeSec = 1;
      fs.utimesSync(staleFile, staleTimeSec, staleTimeSec);
      const mixedFile = path.join(staleSessDir, "mixed.jsonl");
      fs.writeFileSync(
        mixedFile,
        [
          JSON.stringify({ timestamp: 1000, isError: true, toolName: "bash", error: "old error" }),
          "raw untimestamped hook rejected: security-gate",
          JSON.stringify({ timestamp: 5000, isError: true, toolName: "read", error: "new read error" }),
        ].join("\n") + "\n",
        "utf-8",
      );
      const staleWin = scanSessionErrorWindow(staleSessDir, Number.NaN, undefined, 3000);
      check(
        "scanSessionErrorWindow skips stale files and pre-sinceMs untimestamped lines safely",
        staleWin.sessionCount === 1 &&
          staleWin.signatures.length === 1 &&
          staleWin.signatures[0].signatureId === "tool_error:read",
      );

      // scanEvolutionTraces allows top-level symlinked tracesDir and rejects symlinked trace files
      const realTracesTarget = path.join(secDir, "real-traces");
      fs.mkdirSync(realTracesTarget, { recursive: true });
      fs.writeFileSync(
        path.join(realTracesTarget, "real-1.jsonl"),
        JSON.stringify({ signature: "af:.ts:lint", task: "dotfiles", target: "a.ts", message: "lint" }) + "\n",
        "utf-8",
      );
      const outsideTrace = path.join(secDir, "outside-trace.jsonl");
      fs.writeFileSync(
        outsideTrace,
        JSON.stringify({ signature: "af:.py:sym", task: "dotfiles", target: "b.py", message: "sym" }) + "\n",
        "utf-8",
      );
      fs.symlinkSync(outsideTrace, path.join(realTracesTarget, "linked-trace.jsonl"));
      const topLinkedTracesDir = path.join(secDir, "linked-traces-root");
      fs.symlinkSync(realTracesTarget, topLinkedTracesDir);
      const traceRes = scanEvolutionTraces(topLinkedTracesDir, 7);
      check(
        "scanEvolutionTraces allows top-level symlinked tracesDir while skipping symlinked trace files",
        traceRes.length === 1 && traceRes[0].signatureId === "evolve:af:.ts:lint",
      );
    } finally {
      fs.rmSync(secDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(splitDir, { recursive: true, force: true });
  }
}

// --------------------------------------------------------------------------
// Cycle 17: telemetry / applyProposal containment and numeric edge hardening
// --------------------------------------------------------------------------
{
  const c17Dir = fs.mkdtempSync(path.join(os.tmpdir(), "ch-c17-"));
  try {
    const telLine = JSON.stringify({ turns: 3, inputTokens: 10, cacheHitRatePct: 50, estimatedCostUsd: 0.1 }) + "\n";
    const realTel = path.join(c17Dir, "real-sessions.jsonl");
    fs.writeFileSync(realTel, telLine, "utf-8");
    check("C17: summarizeSessionTelemetry reads regular file", summarizeSessionTelemetry(realTel).sessions === 1);
    const linkTel = path.join(c17Dir, "sessions.jsonl");
    fs.symlinkSync(realTel, linkTel);
    check("C17: summarizeSessionTelemetry refuses symlinked sessions.jsonl", summarizeSessionTelemetry(linkTel).sessions === 0);
    const bigTel = path.join(c17Dir, "big.jsonl");
    fs.writeFileSync(bigTel, telLine.repeat(Math.ceil((4 * 1024 * 1024 + 1) / telLine.length)), "utf-8");
    check("C17: summarizeSessionTelemetry refuses oversized telemetry", summarizeSessionTelemetry(bigTel).sessions === 0);
    check(
      "C17: summarizeSessionTelemetry treats NaN/negative sinceMs as 0",
      summarizeSessionTelemetry(realTel, Number.NaN).sessions === 1 && summarizeSessionTelemetry(realTel, -5).sessions === 1,
    );

    const repo = path.join(c17Dir, "repo");
    const cfgDir = path.join(repo, "agent", "harnesses", "pi");
    fs.mkdirSync(cfgDir, { recursive: true });
    const outsideFile = path.join(c17Dir, "outside.json");
    const outsideBody = JSON.stringify({ version: 1, onlineContextCompact: false }, null, 2);
    fs.writeFileSync(outsideFile, outsideBody, "utf-8");
    const mkProp = (targetFile: string) => ({
      id: "c17_prop",
      targetFile,
      rationale: "c17 test",
      diffType: "cache_tuning" as const,
      proposedPatch: { version: 1, onlineContextCompact: true },
      confidence: 0.9,
    });
    const escRes = applyProposal(repo, mkProp("../../../../outside.json"));
    check(
      "C17: applyProposal rejects ../ repoRoot escape without modifying outside file",
      escRes.success === false && /escapes repoRoot/.test(escRes.error ?? "") && fs.readFileSync(outsideFile, "utf-8") === outsideBody,
    );
    const escRes2 = applyProposal(repo, mkProp("../../../../../../../../etc/passwd"));
    check("C17: applyProposal rejects ../../etc/passwd", escRes2.success === false && /escapes repoRoot/.test(escRes2.error ?? ""));

    const linkedCfg = path.join(cfgDir, "sol-pi.json");
    fs.symlinkSync(outsideFile, linkedCfg);
    const linkRes = applyProposal(repo, mkProp("sol-pi.json"));
    check(
      "C17: applyProposal rejects symlinked target without modifying it",
      linkRes.success === false &&
        /symlink/.test(linkRes.error ?? "") &&
        fs.readFileSync(outsideFile, "utf-8") === outsideBody &&
        fs.readdirSync(cfgDir).every((n) => !n.includes(".bak.")),
    );
    fs.rmSync(linkedCfg);

    const bigCfg = path.join(cfgDir, "big.json");
    fs.writeFileSync(bigCfg, " ".repeat(1024 * 1024 + 1), "utf-8");
    const bigRes = applyProposal(repo, mkProp("big.json"));
    check("C17: applyProposal rejects oversized target", bigRes.success === false && /too large/.test(bigRes.error ?? ""));

    const dirCfg = path.join(cfgDir, "dir.json");
    fs.mkdirSync(dirCfg);
    check("C17: applyProposal rejects non-regular target", applyProposal(repo, mkProp("dir.json")).success === false);

    const okCfg = path.join(cfgDir, "ok.json");
    fs.writeFileSync(okCfg, JSON.stringify({ version: 1, onlineContextCompact: false }), "utf-8");
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const first = applyProposal(repo, mkProp("ok.json"));
      const second = applyProposal(repo, mkProp("ok.json"));
      check(
        "C17: applyProposal backups never collide within the same ms and are 0600",
        first.success === true &&
          second.success === true &&
          Boolean(first.backupPath && second.backupPath && first.backupPath !== second.backupPath) &&
          (fs.statSync(first.backupPath!).mode & 0o777) === 0o600,
      );
    } finally {
      Date.now = realNow;
    }

    check(
      "C17: annealedMaxLines clamps NaN/Infinity/negative inputs",
      annealedMaxLines() === 80 &&
        annealedMaxLines(Number.NaN) === 80 &&
        annealedMaxLines(-3) === 80 &&
        annealedMaxLines(Number.POSITIVE_INFINITY) === 80 &&
        annealedMaxLines(0, Number.NaN) === 80 &&
        annealedMaxLines(0, -1) === 80 &&
        annealedMaxLines(0, 0) === 80 &&
        annealedMaxLines(1000) === 10 &&
        annealedMaxLines(0, 40) === 40,
    );

    const pf = computeParetoFrontier([
      { id: "good", appliedAt: 1, costDeltaUsd: -1, hitRateDeltaPct: 10, frictionRateDelta: -0.1 },
      { id: "nan", appliedAt: 2, costDeltaUsd: Number.NaN, hitRateDeltaPct: 99, frictionRateDelta: -9 },
      { id: "inf", appliedAt: 3, costDeltaUsd: Number.NEGATIVE_INFINITY, hitRateDeltaPct: 99, frictionRateDelta: -9 },
      { id: "worse", appliedAt: 4, costDeltaUsd: 1, hitRateDeltaPct: 0, frictionRateDelta: 0.1 },
    ] as any);
    const byId = (id: string) => pf.find((e) => e.id === id)!;
    check(
      "C17: computeParetoFrontier ignores non-finite axes in dominance",
      !byId("good").dominated && Boolean(byId("nan").dominated) && Boolean(byId("inf").dominated) && Boolean(byId("worse").dominated),
    );
  } finally {
    fs.rmSync(c17Dir, { recursive: true, force: true });
  }
}

// --------------------------------------------------------------------------
// Cycle 27: streaming indexOf("\n") cursor parity, MAX_TRACE_FILES stale cutoff,
// Dirent walk depth/symlink handling, and O_NOFOLLOW bounded reader
// --------------------------------------------------------------------------
{
  const c27Dir = fs.mkdtempSync(path.join(os.tmpdir(), "ch-c27-"));
  try {
    // 1. Streaming cursor CRLF vs LF parity + trailing-newline / bare-CR / sinceMs edge cases
    const lfDir = path.join(c27Dir, "cursor-lf");
    const crlfDir = path.join(c27Dir, "cursor-crlf");
    fs.mkdirSync(lfDir, { recursive: true });
    fs.mkdirSync(crlfDir, { recursive: true });

    const logicalLines = [
      "",
      "   ",
      JSON.stringify({ timestamp: 1000, type: "turn", role: "user" }),
      "untimestamped pre-sinceMs hook rejected: security-gate",
      JSON.stringify({ timestamp: 5000, type: "turn", role: "user" }),
      "",
      "  " + JSON.stringify({ timestamp: 5100, isError: true, toolName: "bash", error: "crlf/lf parity failure" }) + "\r",
      "{corrupt json line that must be skipped",
      JSON.stringify({ timestamp: 5200, model: "anthropic/claude-sonnet-5-5", error: "429 rate_limit" }),
      "",
      JSON.stringify({ timestamp: 5300, isError: true, toolName: "edit", error: "final line without trailing newline" }),
    ];
    fs.writeFileSync(path.join(lfDir, "s.jsonl"), logicalLines.join("\n"), "utf-8");
    fs.writeFileSync(path.join(crlfDir, "s.jsonl"), logicalLines.join("\r\n"), "utf-8");

    const lfWin = scanSessionErrorWindow(lfDir, 7, DEFAULT_CONFIG, 3000);
    const crlfWin = scanSessionErrorWindow(crlfDir, 7, DEFAULT_CONFIG, 3000);
    const normSigs = (sigs: FailureSignature[]) =>
      sigs.map((s) => ({ id: s.signatureId, cat: s.category, n: s.occurrences, msg: s.sampleErrorMessage }));
    check(
      "C27: streaming cursor produces identical window counts and signatures across LF and CRLF",
      lfWin.sessionCount === 1 &&
        crlfWin.sessionCount === 1 &&
        lfWin.turnCount === 1 &&
        crlfWin.turnCount === 1 &&
        JSON.stringify(normSigs(lfWin.signatures)) === JSON.stringify(normSigs(crlfWin.signatures)) &&
        lfWin.signatures.length === 3,
      `${JSON.stringify(lfWin)} vs ${JSON.stringify(crlfWin)}`,
    );

    // 2. Exact MAX_SESSION_LINES (200,000) physical-line boundary parity (empty lines count)
    const MAX_LINES = 200_000;
    for (const [label, eol] of [
      ["LF", "\n"],
      ["CRLF", "\r\n"],
    ] as const) {
      const boundDir = path.join(c27Dir, `bound-${label}`);
      fs.mkdirSync(boundDir, { recursive: true });
      const lineAtCap = JSON.stringify({ type: "turn", isError: true, toolName: "bash", error: "at-200000" });
      const linePastCap = JSON.stringify({ type: "turn", isError: true, toolName: "read", error: "at-200001" });
      // 199,999 empty lines -> physical lines 1..199,999; lineAtCap is physical line 200,000; linePastCap is 200,001
      const payload = eol.repeat(MAX_LINES - 1) + lineAtCap + eol + linePastCap + eol;
      fs.writeFileSync(path.join(boundDir, "cap.jsonl"), payload, "utf-8");
      const win = scanSessionErrorWindow(boundDir, 7, DEFAULT_CONFIG);
      const ids = win.signatures.map((s) => s.signatureId);
      check(
        `C27: ${label} MAX_SESSION_LINES boundary includes physical line 200000 and excludes 200001`,
        win.sessionCount === 1 &&
          win.turnCount === 1 &&
          ids.includes("tool_error:bash") &&
          !ids.includes("tool_error:read"),
        JSON.stringify({ sessionCount: win.sessionCount, turnCount: win.turnCount, ids }),
      );

      const overDir = path.join(c27Dir, `over-${label}`);
      fs.mkdirSync(overDir, { recursive: true });
      // 200,000 empty lines -> linePastCap sits at physical line 200,001 and must not be scanned
      fs.writeFileSync(path.join(overDir, "over.jsonl"), eol.repeat(MAX_LINES) + linePastCap + eol, "utf-8");
      const overWin = scanSessionErrorWindow(overDir, 7, DEFAULT_CONFIG);
      check(
        `C27: ${label} 200000 leading empty lines cap out before physical line 200001`,
        overWin.sessionCount === 0 && overWin.turnCount === 0 && overWin.signatures.length === 0,
        JSON.stringify(overWin),
      );
    }

    // 3. Dirent walk depth ceiling (depths 0..3 included, depth 4 excluded, nested symlinked dir skipped)
    const walkDir = path.join(c27Dir, "walk-depth");
    const d4Dir = path.join(walkDir, "l1", "l2", "l3", "l4");
    fs.mkdirSync(d4Dir, { recursive: true });
    const mkErr = (toolName: string) => JSON.stringify({ isError: true, toolName, error: `${toolName} failed` }) + "\n";
    fs.writeFileSync(path.join(walkDir, "d0.jsonl"), mkErr("d0"), "utf-8");
    fs.writeFileSync(path.join(walkDir, "l1", "d1.jsonl"), mkErr("d1"), "utf-8");
    fs.writeFileSync(path.join(walkDir, "l1", "l2", "d2.jsonl"), mkErr("d2"), "utf-8");
    fs.writeFileSync(path.join(walkDir, "l1", "l2", "l3", "d3.jsonl"), mkErr("d3"), "utf-8");
    fs.writeFileSync(path.join(d4Dir, "d4.jsonl"), mkErr("d4"), "utf-8");
    const outsideWalkDir = path.join(c27Dir, "walk-outside");
    fs.mkdirSync(outsideWalkDir, { recursive: true });
    fs.writeFileSync(path.join(outsideWalkDir, "leak.jsonl"), mkErr("leak"), "utf-8");
    fs.symlinkSync(outsideWalkDir, path.join(walkDir, "l1", "sym-subdir"));

    const walkWin = scanSessionErrorWindow(walkDir, 7, DEFAULT_CONFIG);
    const walkIds = walkWin.signatures.map((s) => s.signatureId).sort();
    check(
      "C27: Dirent walk scans depths 0..3 while excluding depth 4 and nested symlinked subdirs",
      walkWin.sessionCount === 4 &&
        JSON.stringify(walkIds) === JSON.stringify(["tool_error:d0", "tool_error:d1", "tool_error:d2", "tool_error:d3"]),
      JSON.stringify(walkIds),
    );

    // 4. Stale traces (by daysWindow and by sinceMs) must NOT consume MAX_TRACE_FILES (100)
    const capTracesDir = path.join(c27Dir, "traces-cap");
    fs.mkdirSync(capTracesDir, { recursive: true });
    for (let i = 0; i < 220; i++) {
      const p = path.join(capTracesDir, `trace-${String(i).padStart(3, "0")}.jsonl`);
      fs.writeFileSync(p, "{}\n", "utf-8");
    }
    const dirOrder = fs.readdirSync(capTracesDir);
    const staleSec = Math.floor((Date.now() - 30 * 24 * 60 * 60 * 1000) / 1000);
    const staleLine = JSON.stringify({ signature: "af:.py:stale", task: "dotfiles", target: "agent/stale.py", message: "stale" }) + "\n";
    const freshLine = JSON.stringify({ signature: "af:.ts:fresh", task: "dotfiles", target: "agent/fresh.ts", message: "fresh" }) + "\n";
    for (let i = 0; i < dirOrder.length; i++) {
      const fp = path.join(capTracesDir, dirOrder[i]);
      if (i < 110) {
        fs.writeFileSync(fp, staleLine, "utf-8");
        fs.utimesSync(fp, staleSec, staleSec);
      } else {
        fs.writeFileSync(fp, freshLine, "utf-8");
      }
    }
    const capSigs = scanEvolutionTraces(capTracesDir, 7);
    const freshSig = capSigs.find((s) => s.signatureId === "evolve:af:.ts:fresh");
    check(
      "C27: 110 stale traces before fresh traces consume 0 of MAX_TRACE_FILES while capping fresh at 100",
      !capSigs.some((s) => s.signatureId === "evolve:af:.py:stale") && Boolean(freshSig && freshSig.occurrences === 100),
      JSON.stringify(capSigs),
    );

    const sinceTracesDir = path.join(c27Dir, "traces-since");
    fs.mkdirSync(sinceTracesDir, { recursive: true });
    for (let i = 0; i < 125; i++) {
      fs.writeFileSync(path.join(sinceTracesDir, `t-${String(i).padStart(3, "0")}.jsonl`), "{}\n", "utf-8");
    }
    const sinceOrder = fs.readdirSync(sinceTracesDir);
    const nowMs = Date.now();
    const preSinceSec = Math.floor((nowMs - 2 * 60 * 60 * 1000) / 1000); // 2h ago (within 7d window, but < sinceMs)
    const sinceCutoffMs = nowMs - 60 * 60 * 1000; // 1h ago
    for (let i = 0; i < sinceOrder.length; i++) {
      const fp = path.join(sinceTracesDir, sinceOrder[i]);
      if (i < 110) {
        fs.writeFileSync(fp, staleLine, "utf-8");
        fs.utimesSync(fp, preSinceSec, preSinceSec);
      } else {
        fs.writeFileSync(fp, freshLine, "utf-8");
      }
    }
    const sinceSigs = scanEvolutionTraces(sinceTracesDir, 7, sinceCutoffMs);
    check(
      "C27: 110 pre-sinceMs traces do not consume MAX_TRACE_FILES, preserving all 15 post-sinceMs traces",
      sinceSigs.length === 1 && sinceSigs[0].signatureId === "evolve:af:.ts:fresh" && sinceSigs[0].occurrences === 15,
      JSON.stringify(sinceSigs),
    );

    // 5. readRegularTextFileBounded O_NOFOLLOW, non-file, FIFO, size, and minMtimeMs guards + end-to-end symlink rejection
    const guardDir = path.join(c27Dir, "nof-guards");
    fs.mkdirSync(guardDir, { recursive: true });
    const regPath = path.join(guardDir, "regular.jsonl");
    fs.writeFileSync(regPath, "hello-c27\n", "utf-8");
    const regLoaded = readRegularTextFileBounded(regPath, 1024);
    check(
      "C27: readRegularTextFileBounded reads regular file within maxBytes",
      Boolean(regLoaded && regLoaded.text === "hello-c27\n" && Number.isFinite(regLoaded.mtimeMs)),
    );
    check("C27: readRegularTextFileBounded rejects oversized file", readRegularTextFileBounded(regPath, 4) === null);
    check(
      "C27: readRegularTextFileBounded rejects file older than minMtimeMs",
      readRegularTextFileBounded(regPath, 1024, Date.now() + 60_000) === null,
    );

    const liveSym = path.join(guardDir, "live-sym.jsonl");
    fs.symlinkSync(regPath, liveSym);
    check("C27: readRegularTextFileBounded rejects live symlink via O_NOFOLLOW", readRegularTextFileBounded(liveSym, 1024) === null);

    const danglingSym = path.join(guardDir, "dangling-sym.jsonl");
    fs.symlinkSync(path.join(guardDir, "does-not-exist.jsonl"), danglingSym);
    check("C27: readRegularTextFileBounded rejects dangling symlink", readRegularTextFileBounded(danglingSym, 1024) === null);
    check("C27: readRegularTextFileBounded rejects directory", readRegularTextFileBounded(guardDir, 1024) === null);
    check("C27: readRegularTextFileBounded rejects NUL path and negative maxBytes", readRegularTextFileBounded(`${regPath}\0x`, 1024) === null && readRegularTextFileBounded(regPath, -1) === null);

    const fifoPath = path.join(guardDir, "pipe.jsonl");
    const mkfifoRes = spawnSync("mkfifo", [fifoPath]);
    if (mkfifoRes.status === 0) {
      check("C27: readRegularTextFileBounded skips FIFO without blocking", readRegularTextFileBounded(fifoPath, 1024) === null);
    }

    // End-to-end O_NOFOLLOW symlink rejection across session, trace, and telemetry scans
    const secretSess = path.join(guardDir, "secret-session.jsonl");
    fs.writeFileSync(secretSess, JSON.stringify({ isError: true, toolName: "bash", error: "secret" }) + "\n", "utf-8");
    const symOnlySessDir = path.join(guardDir, "sym-sessions");
    fs.mkdirSync(symOnlySessDir, { recursive: true });
    fs.symlinkSync(secretSess, path.join(symOnlySessDir, "s1.jsonl"));
    fs.symlinkSync(path.join(guardDir, "missing.jsonl"), path.join(symOnlySessDir, "dangling.jsonl"));
    const symSessWin = scanSessionErrorWindow(symOnlySessDir, 7, DEFAULT_CONFIG);
    check(
      "C27: scanSessionErrorWindow rejects live and dangling symlinked session files",
      symSessWin.sessionCount === 0 && symSessWin.signatures.length === 0,
    );

    const secretTrace = path.join(guardDir, "secret-trace.jsonl");
    fs.writeFileSync(secretTrace, freshLine, "utf-8");
    const symOnlyTracesDir = path.join(guardDir, "sym-traces");
    fs.mkdirSync(symOnlyTracesDir, { recursive: true });
    for (let i = 0; i < 105; i++) {
      fs.symlinkSync(secretTrace, path.join(symOnlyTracesDir, `sym-${String(i).padStart(3, "0")}.jsonl`));
    }
    fs.writeFileSync(path.join(symOnlyTracesDir, "real.jsonl"), freshLine, "utf-8");
    const symTraceSigs = scanEvolutionTraces(symOnlyTracesDir, 7);
    check(
      "C27: scanEvolutionTraces rejects symlinked traces without consuming MAX_TRACE_FILES",
      symTraceSigs.length === 1 && symTraceSigs[0].occurrences === 1,
      JSON.stringify(symTraceSigs),
    );

    const secretTel = path.join(guardDir, "secret-tel.jsonl");
    fs.writeFileSync(secretTel, JSON.stringify({ turns: 4, inputTokens: 100, cacheHitRatePct: 80, estimatedCostUsd: 0.05 }) + "\n", "utf-8");
    const liveSymTel = path.join(guardDir, "sym-tel.jsonl");
    const danglingSymTel = path.join(guardDir, "dangling-tel.jsonl");
    fs.symlinkSync(secretTel, liveSymTel);
    fs.symlinkSync(path.join(guardDir, "no-such-tel.jsonl"), danglingSymTel);
    const symParentDir = path.join(guardDir, "linked-tel-dir");
    const realTelDir = path.join(guardDir, "real-tel-dir");
    fs.mkdirSync(realTelDir, { recursive: true });
    fs.writeFileSync(path.join(realTelDir, "sessions.jsonl"), fs.readFileSync(secretTel, "utf-8"), "utf-8");
    fs.symlinkSync(realTelDir, symParentDir);
    check(
      "C27: summarizeSessionTelemetry rejects live/dangling file symlinks via O_NOFOLLOW while allowing symlinked parent dir",
      summarizeSessionTelemetry(liveSymTel).sessions === 0 &&
        summarizeSessionTelemetry(danglingSymTel).sessions === 0 &&
        summarizeSessionTelemetry(path.join(symParentDir, "sessions.jsonl")).sessions === 1,
    );
  } finally {
    fs.rmSync(c27Dir, { recursive: true, force: true });
  }
}

// --------------------------------------------------------------------------
// Cycle 43 Lane B: Secret/entropy redaction, prototype-pollution guards,
// Poisson mixture e-process & opt-in forgetting, Wilson/recency/Tabu/Pareto,
// FIFO/symlink TOCTOU refusal & durable 0600 atomic writes, newest-first streaming
// --------------------------------------------------------------------------
{
  const c43Dir = fs.mkdtempSync(path.join(os.tmpdir(), "ch-c43-"));
  try {
    // 1. Secret & entropy redaction + ReDoS linear-time budget (< 5ms on 64KB)
    const fakeAntKey = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
    const fakeOpenAiKey = "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890";
    const fakeGhToken = "ghp_1234567890abcdefghijklmnopqrstuvwx";
    const fakeAwsKey = "AKIAIOSFODNN7EXAMPLE";
    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const fakeHighEntropy = "a9F3kLm8Qp2Xz7Vb4Nc6Rt1Yw5Hj0Sd9Kf2Ge8Ux";
    const fakePem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestbody\n-----END RSA PRIVATE KEY-----";
    const fakeUri = "postgres://dbuser:MySuperSecret99@db.internal:5432/prod";
    const dirty = [
      `\x1b[31mERR\x1b[0m \x1b]0;title\x07`,
      `ant=${fakeAntKey}`,
      `oai=${fakeOpenAiKey}`,
      `gh=${fakeGhToken}`,
      `aws=${fakeAwsKey}`,
      `auth=Bearer ${fakeHighEntropy}`,
      `jwt=${fakeJwt}`,
      `uri=${fakeUri}`,
      `pem=${fakePem}`,
      `tok=${fakeHighEntropy}`,
      `bidi=safe\u202e\u200btext`,
      `keep=anthropic/claude-sonnet-5-5 agent/harnesses/pi/extensions/lib/continual-harness-core.ts`,
    ].join(" ");
    const scrubbed = redactTraceSecrets(dirty);
    check(
      "C43: redactTraceSecrets scrubs credentials, JWT, PEM, URI pass, Bearer, high-entropy, ANSI, and BiDi",
      !scrubbed.includes(fakeAntKey) &&
        !scrubbed.includes(fakeOpenAiKey) &&
        !scrubbed.includes(fakeGhToken) &&
        !scrubbed.includes(fakeAwsKey) &&
        !scrubbed.includes(fakeJwt) &&
        !scrubbed.includes("MySuperSecret99") &&
        !scrubbed.includes("MIIEowIBAAKCAQEAtestbody") &&
        !scrubbed.includes(fakeHighEntropy) &&
        !scrubbed.includes("\x1b") &&
        !hasUnsafeHarnessChar(scrubbed) &&
        scrubbed.includes("[REDACTED:anthropic_key]") &&
        scrubbed.includes("[REDACTED:api_key]") &&
        scrubbed.includes("[REDACTED:github_token]") &&
        scrubbed.includes("[REDACTED:aws_key]") &&
        scrubbed.includes("[REDACTED:jwt]") &&
        scrubbed.includes("[REDACTED:uri_pass]") &&
        scrubbed.includes("[REDACTED:private_key]") &&
        scrubbed.includes("[REDACTED:high_entropy]") &&
        scrubbed.includes("anthropic/claude-sonnet-5-5") &&
        scrubbed.includes("agent/harnesses/pi/extensions/lib/continual-harness-core.ts"),
      scrubbed,
    );

    // End-to-end session & trace secret redaction
    const redSessDir = path.join(c43Dir, "redact-sess");
    fs.mkdirSync(redSessDir, { recursive: true });
    fs.writeFileSync(
      path.join(redSessDir, "s1.jsonl"),
      JSON.stringify({ isError: true, toolName: "bash", error: `auth failed with ${fakeAntKey} and ${fakeGhToken}` }) + "\n",
      "utf-8",
    );
    const redSessSigs = scanSessionErrors(redSessDir, 7, DEFAULT_CONFIG);
    check(
      "C43: scanSessionErrors redacts secrets in sampleErrorMessage",
      redSessSigs.length === 1 &&
        !redSessSigs[0].sampleErrorMessage.includes(fakeAntKey) &&
        !redSessSigs[0].sampleErrorMessage.includes(fakeGhToken) &&
        redSessSigs[0].sampleErrorMessage.includes("[REDACTED:anthropic_key]") &&
        !hasUnsafeHarnessChar(redSessSigs[0].sampleErrorMessage),
    );

    const redTraceDir = path.join(c43Dir, "redact-traces");
    fs.mkdirSync(redTraceDir, { recursive: true });
    fs.writeFileSync(
      path.join(redTraceDir, "real-trace.jsonl"),
      JSON.stringify({ signature: "af:.sh:leak", task: "dotfiles", target: "a.sh", message: `Bearer ${fakeHighEntropy} ${fakeAwsKey}` }) + "\n",
      "utf-8",
    );
    const redTraceSigs = scanEvolutionTraces(redTraceDir, 7);
    check(
      "C43: scanEvolutionTraces redacts secrets in sampleErrorMessage",
      redTraceSigs.length === 1 &&
        !redTraceSigs[0].sampleErrorMessage.includes(fakeHighEntropy) &&
        !redTraceSigs[0].sampleErrorMessage.includes(fakeAwsKey) &&
        redTraceSigs[0].sampleErrorMessage.includes("[REDACTED:aws_key]"),
    );

    // Linear-time ReDoS check on 64KB adversarial inputs (< 5ms after JIT warmup)
    redactTraceSecrets("warmup " + fakeAntKey);
    const advPayloads = [
      "-----BEGIN RSA PRIVATE KEY-----".repeat(2048),
      "a".repeat(65536),
      "aB1/".repeat(16384),
      "Bearer " + "x".repeat(65500),
    ];
    let maxRedosMs = 0;
    for (const p of advPayloads) {
      const t0 = performance.now();
      redactTraceSecrets(p);
      const elapsed = performance.now() - t0;
      if (elapsed > maxRedosMs) maxRedosMs = elapsed;
    }
    check("C43: redactTraceSecrets runs in < 5ms on 64KB adversarial payloads (ReDoS-safe)", maxRedosMs < 5, `maxRedosMs=${maxRedosMs.toFixed(3)}`);

    // 2. Object.create(null) & __proto__/constructor/prototype protection
    const protoMap = signatureFrictionMap([
      { signatureId: "__proto__", category: "tool_error", occurrences: 9, firstSeen: 1, lastSeen: 1, sampleErrorMessage: "x" },
      { signatureId: "constructor", category: "tool_error", occurrences: 8, firstSeen: 1, lastSeen: 1, sampleErrorMessage: "x" },
      { signatureId: "prototype", category: "tool_error", occurrences: 7, firstSeen: 1, lastSeen: 1, sampleErrorMessage: "x" },
      { signatureId: "tool_error:bash", category: "tool_error", occurrences: 3, firstSeen: 1, lastSeen: 1, sampleErrorMessage: "x" },
    ]);
    check(
      "C43: signatureFrictionMap uses Object.create(null) and drops prototype keys",
      Object.getPrototypeOf(protoMap) === null &&
        !("__proto__" in protoMap) &&
        !("constructor" in protoMap) &&
        !("prototype" in protoMap) &&
        protoMap["tool_error:bash"] === 3,
    );

    const parsedClean = parseJsonObjectLine('{"__proto__":{"polluted":true},"constructor":{"a":1},"prototype":{"b":2},"tool":"bash","nested":{"__proto__":{"x":1},"ok":true}}');
    check(
      "C43: parseJsonObjectLine strips __proto__/constructor/prototype recursively without polluting Object.prototype",
      parsedClean !== null &&
        parsedClean !== "corrupt_json" &&
        !Object.prototype.hasOwnProperty.call(parsedClean, "__proto__") &&
        !Object.prototype.hasOwnProperty.call(parsedClean, "constructor") &&
        !Object.prototype.hasOwnProperty.call(parsedClean, "prototype") &&
        !Object.prototype.hasOwnProperty.call(parsedClean.nested, "__proto__") &&
        parsedClean.tool === "bash" &&
        parsedClean.nested.ok === true &&
        ({} as any).polluted === undefined,
    );

    const protoPatch = JSON.parse('{"version":1,"__proto__":{"polluted":true}}');
    const protoSyntax = validateProposalSyntax(
      { id: "p_proto", targetFile: "sol-pi.json", rationale: "r", diffType: "cache_tuning", proposedPatch: protoPatch, confidence: 0.5 },
      JSON.stringify({ version: 1 }),
    );
    check("C43: validateProposalSyntax rejects patches containing __proto__/constructor/prototype keys", !protoSyntax.valid);

    // 3. Poisson mixture e-process calibration, alpha threshold & opt-in cross-signature forgetting
    // Deterministic seeded Poisson sampler (Knuth algorithm with LCG) verifying null false-rollback rate <= 0.05
    let seed = 1337;
    const randU = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed + 1) / 4294967297;
    };
    const samplePoisson = (lambda: number): number => {
      const L = Math.exp(-lambda);
      let k = 0;
      let p = 1;
      do {
        k++;
        p *= randU();
      } while (p > L);
      return k - 1;
    };
    const TRIALS = 400;
    let falseAlarms = 0;
    for (let t = 0; t < TRIALS; t++) {
      let cumK = 0;
      let crossed = false;
      for (let n = 1; n <= 20; n++) {
        cumK += samplePoisson(2.0);
        if (n >= 3 && computePoissonMixtureEValue(cumK, n, 2.0, 10) >= 20) {
          crossed = true;
          break;
        }
      }
      if (crossed) falseAlarms++;
    }
    check(
      "C43: Poisson mixture e-process maintains anytime-valid H0 false-alarm rate <= 0.05 at alpha=0.05",
      falseAlarms / TRIALS <= 0.05,
      `falseAlarms=${falseAlarms}/${TRIALS}`,
    );

    const forgetRec: AppliedRefinementRecord = {
      id: "forget-rec",
      appliedAt: 100,
      modifiedPath: path.join(c43Dir, "x.json"),
      backupPath: path.join(c43Dir, "x.bak"),
      baselineFriction: 100,
      baselineSessionCount: 3,
      baselineFrictionRate: 100 / 3,
      consecutiveRegressions: 0,
      aheManifest: { rootCause: "rate_limit", predictedFixes: ["rate_limit:opus"], regressionRisks: [] },
      baselineSignatureFrictions: { "rate_limit:opus": 5, "hook_rejection:security-gate": 0 },
    };
    const defaultNoForget = evaluateRegressionStep(
      forgetRec,
      6,
      2,
      { "rate_limit:opus": 0, "hook_rejection:security-gate": 6 },
      { postApplySessions: 3, minSessions: 3, baselineSessions: 3 },
    );
    const optInForget = evaluateRegressionStep(
      forgetRec,
      6,
      2,
      { "rate_limit:opus": 0, "hook_rejection:security-gate": 6 },
      { postApplySessions: 3, minSessions: 3, baselineSessions: 3, checkCrossSignatureForgetting: true },
    );
    check(
      "C43: cross-signature forgetting is strictly opt-in (default off, opt-in catches non-target regression)",
      !defaultNoForget.shouldRollback &&
        optInForget.shouldRollback &&
        optInForget.regressed &&
        Boolean(optInForget.forgettingSignatures?.includes("hook_rejection:security-gate")),
    );

    const alphaGate = evaluateRegressionStep(
      { ...forgetRec, baselineFriction: 6, baselineFrictionRate: 2.0 },
      10,
      1,
      undefined,
      { postApplySessions: 3, minSessions: 3, baselineSessions: 3, alpha: 0.05 },
    );
    check(
      "C43: evaluateRegressionStep supports opt-in alpha -> 1/alpha threshold without breaking default 2.0",
      Number.isFinite(alphaGate.eValue) && alphaGate.eValue! > 1 && alphaGate.eValue! < 20 && !alphaGate.shouldRollback,
      `eValue=${alphaGate.eValue}`,
    );

    // 4. Wilson lower bound, recency decay, INV scope opt-in, Tabu backoff, Pareto epsilon/holdout, multiset RRSI
    check(
      "C43: wilsonLowerBound is bounded and increases with sample size",
      wilsonLowerBound(0, 0) === 0 &&
        wilsonLowerBound(1, 1) < wilsonLowerBound(50, 50) &&
        wilsonLowerBound(50, 50) > 0.9 &&
        wilsonLowerBound(50, 50) <= 1,
    );
    check(
      "C43: computeRecencyWeight decays with exponential half-life",
      computeRecencyWeight(1000, 1000, 48) === 1 &&
        Math.abs(computeRecencyWeight(0, 48 * 3600 * 1000, 48) - 0.5) < 1e-9 &&
        Math.abs(computeRecencyWeight(0, 96 * 3600 * 1000, 48) - 0.25) < 1e-9,
    );
    check(
      "C43: computeTabuCooldownMs applies capped exponential backoff",
      computeTabuCooldownMs(0) === DEFAULT_TABU_COOLDOWN_MS &&
        computeTabuCooldownMs(1) === DEFAULT_TABU_COOLDOWN_MS * 2 &&
        computeTabuCooldownMs(2) === DEFAULT_TABU_COOLDOWN_MS * 4 &&
        computeTabuCooldownMs(10) === DEFAULT_TABU_COOLDOWN_MS * 8 &&
        computeTabuCooldownMs(Number.NaN) === DEFAULT_TABU_COOLDOWN_MS,
    );

    const domSig: FailureSignature = {
      signatureId: "token_exhaustion:general",
      category: "token_exhaustion",
      occurrences: 2,
      firstSeen: 1,
      lastSeen: 2,
      sampleErrorMessage: "context_length_exceeded",
      distinctSessions: 1,
    };
    const invSig: FailureSignature = { ...domSig, distinctSessions: 2 };
    const scopeSettings = { version: 1, onlineContextCompact: false };
    check(
      "C43: generateRefinements requireInvariantScope is opt-in (default allows 1 session, opt-in requires >= 2)",
      generateRefinements([domSig], { tiers: {} }, scopeSettings).length === 1 &&
        generateRefinements([domSig], { tiers: {} }, scopeSettings, undefined, { requireInvariantScope: true }).length === 0 &&
        generateRefinements([invSig], { tiers: {} }, scopeSettings, undefined, { requireInvariantScope: true }).length === 1,
    );

    const paretoEps = computeParetoFrontier(
      [
        { id: "noisy-small", targetFile: "sol-pi.json", appliedAt: 1, costDeltaUsd: -0.5, hitRateDeltaPct: 50, frictionRateDelta: -5, sampleSessions: 3 },
        { id: "proven-a", targetFile: "sol-pi.json", appliedAt: 2, costDeltaUsd: -0.1, hitRateDeltaPct: 10, frictionRateDelta: -1, sampleSessions: 50 },
        { id: "proven-near", targetFile: "sol-pi.json", appliedAt: 3, costDeltaUsd: -0.11, hitRateDeltaPct: 10.01, frictionRateDelta: -1.01, sampleSessions: 50 },
      ],
      { epsilon: 0.05, minHoldoutSessions: 10 },
    );
    const pById = (id: string) => paretoEps.find((e) => e.id === id)!;
    check(
      "C43: computeParetoFrontier opt-in epsilon and minHoldoutSessions disqualify small samples and prevent noise dominance",
      Boolean(pById("noisy-small").dominated) && !pById("proven-a").dominated && !pById("proven-near").dominated,
    );

    // Multiset RRSI diff catches duplicate-line additions & extended secret leakage
    const dupBase = JSON.stringify({ items: ["a", "a"] }, null, 2) + "\n";
    const dupProp = {
      id: "rrsi_dup",
      targetFile: "sol-pi.json",
      rationale: "dup test",
      diffType: "cache_tuning" as const,
      proposedPatch: { items: ["a", "a", "a", "a"] },
      confidence: 0.8,
    };
    const dupRrsi = validateProposalRrsiPreflight(dupProp, dupBase);
    const secLeakRrsi = validateProposalRrsiPreflight(
      { ...dupProp, proposedPatch: { key: fakeAntKey } },
      "{}\n",
    );
    check(
      "C43: validateProposalRrsiPreflight counts multiset duplicate-line additions and rejects credential leakage",
      dupRrsi.valid && dupRrsi.changedLines >= 2 && !secLeakRrsi.valid && secLeakRrsi.reason === "rrsi_leakage",
      JSON.stringify({ dupRrsi, secLeakRrsi }),
    );

    // 5. FIFO & symlink refusal in applyProposal, saveRefinementLedger, rollbackRefinementFromBackup + 0600 atomic write hygiene
    const fifoRepo = path.join(c43Dir, "fifo-repo");
    const fifoCfgDir = path.join(fifoRepo, "agent", "harnesses", "pi");
    fs.mkdirSync(fifoCfgDir, { recursive: true });
    const fifoCfg = path.join(fifoCfgDir, "fifo.json");
    const mkFifo1 = spawnSync("mkfifo", [fifoCfg]);
    const validSolProp = {
      id: "c43_fifo_prop",
      targetFile: "fifo.json",
      rationale: "fifo check",
      diffType: "cache_tuning" as const,
      proposedPatch: { version: 1, onlineContextCompact: true },
      confidence: 0.9,
    };
    if (mkFifo1.status === 0) {
      const fifoApply = applyProposal(fifoRepo, validSolProp);
      check(
        "C43: applyProposal refuses FIFO target without blocking",
        !fifoApply.success && /symlink or not a regular file/.test(fifoApply.error ?? ""),
      );

      const fifoLedger = path.join(c43Dir, "fifo-ledger.json");
      spawnSync("mkfifo", [fifoLedger]);
      let threwFifoLedger = false;
      try {
        saveRefinementLedger([], fifoLedger);
      } catch (e: any) {
        threwFifoLedger = /refusing to write unsafe refinement ledger/.test(e?.message ?? "");
      }
      check("C43: saveRefinementLedger refuses FIFO primary without blocking", threwFifoLedger);

      const regTarget = path.join(c43Dir, "rb-target.json");
      fs.writeFileSync(regTarget, '{"version":1}\n', "utf-8");
      const rbFifoRes = rollbackRefinementFromBackup({
        id: "rb-fifo",
        appliedAt: 1,
        modifiedPath: regTarget,
        backupPath: fifoCfg,
        baselineFriction: 1,
        consecutiveRegressions: 2,
      });
      check("C43: rollbackRefinementFromBackup refuses FIFO backupPath without blocking", !rbFifoRes.success);
    }

    // Symlinked intermediate parent directory escaping repoRoot in applyProposal
    const escapeOutsideDir = path.join(c43Dir, "outside-parent");
    fs.mkdirSync(escapeOutsideDir, { recursive: true });
    fs.writeFileSync(path.join(escapeOutsideDir, "sol-pi.json"), JSON.stringify({ version: 1, onlineContextCompact: false }), "utf-8");
    const symParentRepo = path.join(c43Dir, "sym-parent-repo");
    fs.mkdirSync(path.join(symParentRepo, "agent", "harnesses"), { recursive: true });
    fs.symlinkSync(escapeOutsideDir, path.join(symParentRepo, "agent", "harnesses", "pi"));
    const symParentApply = applyProposal(symParentRepo, { ...validSolProp, targetFile: "sol-pi.json" });
    check(
      "C43: applyProposal rejects symlinked intermediate directory escaping repoRoot",
      !symParentApply.success && /escapes repoRoot/.test(symParentApply.error ?? ""),
    );

    // Durable 0600 atomic write leaves zero .tmp files
    const atomicCfg = path.join(fifoCfgDir, "atomic-ok.json");
    fs.writeFileSync(atomicCfg, JSON.stringify({ version: 1, onlineContextCompact: false }), "utf-8");
    const atomicRes = applyProposal(fifoRepo, { ...validSolProp, targetFile: "atomic-ok.json" });
    check(
      "C43: applyProposal writes 0o600 config atomically with zero leftover .tmp files",
      atomicRes.success &&
        (fs.statSync(atomicCfg).mode & 0o777) === 0o600 &&
        fs.readdirSync(fifoCfgDir).every((n) => !n.endsWith(".tmp")),
    );

    // 6. Newest-session prioritization & per-call scratch streaming across 64 KiB chunk boundary
    const prioDir = path.join(c43Dir, "newest-prio");
    fs.mkdirSync(prioDir, { recursive: true });
    const baseSec = Math.floor(Date.now() / 1000) - 3600;
    for (let i = 0; i < 10; i++) {
      const p = path.join(prioDir, `sess-${String(i).padStart(2, "0")}.jsonl`);
      const toolName = i >= 6 ? "newest_tool" : "older_tool";
      fs.writeFileSync(p, JSON.stringify({ isError: true, toolName, error: `err ${i}` }) + "\n", "utf-8");
      const tsSec = baseSec + i * 60;
      fs.utimesSync(p, tsSec, tsSec);
    }
    const prioWin = scanSessionErrorWindow(prioDir, 7, DEFAULT_CONFIG, 0, 4);
    const newestSig = prioWin.signatures.find((s) => s.signatureId === "tool_error:newest_tool");
    const olderSig = prioWin.signatures.find((s) => s.signatureId === "tool_error:older_tool");
    check(
      "C43: scanSessionErrorWindow prioritizes newest mtime sessions when capped and tracks distinctSessions",
      prioWin.sessionCount === 4 &&
        Boolean(newestSig && newestSig.occurrences === 4 && newestSig.distinctSessions === 4) &&
        olderSig === undefined,
      JSON.stringify(prioWin),
    );

    // Cross-64KiB chunk CRLF split & per-call scratch isolation in readFdBounded
    const chunkDir = path.join(c43Dir, "chunk-split");
    fs.mkdirSync(chunkDir, { recursive: true });
    const padLine = " ".repeat(65535) + "\r\n"; // '\r' at byte 65535 (end of 1st 64KiB chunk), '\n' at byte 65536 (start of 2nd chunk)
    const afterBoundaryLine = JSON.stringify({ isError: true, toolName: "chunk_tool", error: "split crlf ok" }) + "\r\n";
    const chunkFile = path.join(chunkDir, "split.jsonl");
    fs.writeFileSync(chunkFile, padLine + afterBoundaryLine, "utf-8");
    const chunkWin = scanSessionErrorWindow(chunkDir, 7, DEFAULT_CONFIG);
    check(
      "C43: chunked line scanner preserves CRLF split across 64 KiB boundary",
      chunkWin.sessionCount === 1 && chunkWin.signatures.some((s) => s.signatureId === "tool_error:chunk_tool"),
    );

    const isoA = path.join(c43Dir, "iso-a.txt");
    const isoB = path.join(c43Dir, "iso-b.txt");
    fs.writeFileSync(isoA, "AAAA1111", "utf-8");
    fs.writeFileSync(isoB, "BBBB2222", "utf-8");
    const fdA = fs.openSync(isoA, "r");
    const fdB = fs.openSync(isoB, "r");
    try {
      const bufA = readFdBounded(fdA, 64);
      const bufB = readFdBounded(fdB, 64);
      check("C43: readFdBounded per-call scratch returns isolated buffers", bufA.toString("utf-8") === "AAAA1111" && bufB.toString("utf-8") === "BBBB2222");
    } finally {
      fs.closeSync(fdA);
      fs.closeSync(fdB);
    }
  } finally {
    fs.rmSync(c43Dir, { recursive: true, force: true });
  }
}

// --------------------------------------------------------------------------
// Summary
// --------------------------------------------------------------------------
console.log(`\ncontinual-harness-core: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
