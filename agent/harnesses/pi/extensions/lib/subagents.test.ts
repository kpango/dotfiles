/**
 * pi/extensions/subagents.ts の tools: フロントマター変換テスト。
 *
 * agent-hooks-and-pi-agents-unification ミッション(2026-09-03)で、pi/agents/*.md の生成器
 * (agent/scripts/gen-pi-agents.sh、廃止済み)が持っていた PascalCase(Claude Code式) →
 * lowercase(pi-coding-agent式)変換ロジックを subagents.ts 側(実行時)へ移植した際の回帰テスト。
 * `bun run agent/harnesses/pi/extensions/lib/subagents.test.ts` で実行(他テストスクリプトと同じ「PASS/FAILカウンタ +
 * 非ゼロexit」スタイル、bun:testフレームワークは使わない — pi/extensions/lib/cli-bridge.test.ts参照)。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import subagentExt, {
  discoverAgents,
  loadAgentsFromDir,
  loadAgentsFromDirForTest,
  mapToolNames,
  resolveModelTier,
  selectNextFailoverModel,
  inferTaskCategory,
  inferAgentFromTask,
  toChildCliModelArg,
  calculateEffectiveConcurrency,
  runTasksInParallelPool,
  validateWorkflowDag,
  executeWorkflowDag,
  interpolateWorkflowTask,
  makeFailedStepResult,
  capTaskOutput,
  resolveAgentTools,
  buildSubagentCliArgs,
  detectConcurrentCodingSteps,
  formatBoundedDagHandoff,
  ESSENTIAL_SUBAGENT_EXTENSIONS,
  type WorkflowStep,
  CATEGORY_CONCURRENCY_LIMITS,
} from "../subagents";
import { sharedCircuitBreaker } from "./model-roles-core";
import {
  WorktreeMergeQueue,
  allocateWorktree,
  collectWorktreeDiff,
  detectPathOverlap,
  hydrateWorktreeIncludes,
  parsePorcelainPaths,
  persistWorktreePatch,
  releaseWorktree,
} from "./worktree-core";
import {
  discoverAgents as discoverAgentsCore,
  loadAgentsFromDir as loadAgentsFromDirCore,
  loadAgentsFromDirForTest as loadAgentsFromDirForTestCore,
  mapToolNames as mapToolNamesCore,
  resolveModelTier as resolveModelTierCore,
  toChildCliModelArg as toChildCliModelArgCore,
  clearAgentDiscoveryCache,
} from "./agent-discovery-core";
import {
  MAX_AGGREGATE_PARALLEL_CHARS,
  MAX_IN_MEMORY_STDERR_CHARS,
  MAX_IN_MEMORY_STDOUT_CHARS,
  ON_UPDATE_PREVIEW_CHARS,
  appendBoundedTail,
  classifySubagentFailure,
  clearEssentialExtensionsCache,
  executeSubagentTool,
  formatParallelAggregateSummary,
  getActiveSubagentPgidsCountForTest,
  getEssentialExtensionsCacheSizeForTest,
  runSingleAgent,
  sleepAbortable,
  withRepoWorktreeMutex,
} from "./subagents-runner";

let pass = 0;
let fail = 0;
function check(desc: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`ok: ${desc}`);
    pass++;
  } else {
    console.log(`FAIL: ${desc}${detail ? ` (${detail})` : ""}`);
    fail++;
  }
}
function eq(desc: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(desc, a === e, `got ${a}, want ${e}`);
}

// 1. agent/agents/*.md で実際に使われている全6トークン(Read/Write/Edit/Bash/Grep/Glob、
// 2026-09-03時点でAgent/Workflow/Skillは未使用だがMAPPING表には含める)の変換
eq(
  "mapToolNames: 実使用中の6トークン",
  mapToolNames("Read, Write, Edit, Bash, Grep, Glob"),
  ["read", "write", "edit", "bash", "grep", "find", "ls"],
);

// 2. Glob は find,ls の2トークンへ展開される(gen-pi-agents.sh MAPPING と同一契約)
eq("mapToolNames: Glob単体は[find, ls]へ展開", mapToolNames("Glob"), ["find", "ls"]);

// 3. Agent/Workflow/Skill(将来agent/agents/*.mdで使われた場合に備えた契約)
eq(
  "mapToolNames: Agent/Workflow/Skillは小文字化のみ",
  mapToolNames("Agent, Workflow, Skill"),
  ["agent", "workflow", "skill"],
);

// 4. MAPPING表に無い未知トークンは.toLowerCase()フォールバック(gen-pi-agents.shの
// `MAPPING.get(t, [t.lower()])` と同一契約)
eq("mapToolNames: 未知トークンはlowercaseフォールバック", mapToolNames("SomeFutureTool"), ["somefuturetool"]);

// 5. 配列入力(bracket構文 `tools: [Read, Write]` 経由でparseFrontmatterがarrayを返すケース)も
// 同じ変換を通ること
eq("mapToolNames: 配列入力も変換される", mapToolNames(["Read", "Glob"]), ["read", "find", "ls"]);

// 6. 空文字列・空配列は空配列を返す(fall through, agent.tools=[]でも subagents.ts 側の
// `if (agent.tools && agent.tools.length > 0)` により --tools フラグ自体が付与されない)
eq("mapToolNames: 空文字列は空配列", mapToolNames(""), []);

// 7. loadAgentsFromDir end-to-end: 一時ディレクトリに agent/agents/*.md 実物と同じ書式の
// フロントマターを持つ .md を置き、実際に変換された AgentConfig.tools を確認する
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-test-"));
fs.writeFileSync(
  path.join(tmpDir, "go-expert.md"),
  `---
name: go-expert
description: Go language specialist.
tools: Read, Write, Edit, Bash, Grep, Glob
model: sonnet
---

Go implementation specialist.
`,
);
const loaded = loadAgentsFromDirForTest(tmpDir, "user");
check("loadAgentsFromDir: 1件読み込み", loaded.length === 1, `got ${loaded.length}`);
if (loaded.length === 1) {
  eq("loadAgentsFromDir: name", loaded[0].name, "go-expert");
  eq("loadAgentsFromDir: tools変換結果", loaded[0].tools, ["read", "write", "edit", "bash", "grep", "find", "ls"]);
}
fs.rmSync(tmpDir, { recursive: true, force: true });

// 8. 実際のagent/agents/*.md(25件、正典)を全件Readし、パースエラー無く変換できることを確認する
// (mission worktreeのrepoRootから相対解決。CIやworktree環境でも動くようimport.meta.urlから解決)
{
  const filePath = fs.realpathSync(new URL(import.meta.url).pathname);
  const repoRoot = path.resolve(path.dirname(filePath), "..", "..", "..", "..", "..");
  const realAgentsDir = path.join(repoRoot, "agent", "agents");
  const realLoaded = loadAgentsFromDirForTest(realAgentsDir, "user");
  const expectedCount = fs.readdirSync(realAgentsDir).filter((f) => f.endsWith(".md")).length;
  check(
    `実agent/agents/*.md 全${expectedCount}件がパース成功`,
    realLoaded.length === expectedCount,
    `got ${realLoaded.length}, want ${expectedCount}`,
  );
  const badTools = realLoaded.filter((a) => a.tools && a.tools.some((t) => /[A-Z]/.test(t)));
  check("実agent/agents/*.md 全件でtools:に大文字が残っていない", badTools.length === 0, JSON.stringify(badTools.map((a) => a.name)));
  const knownLower = new Set(["read", "write", "edit", "bash", "grep", "find", "ls", "agent", "workflow", "skill"]);
  const unknownTools = realLoaded.flatMap((a) => (a.tools ?? []).filter((t) => !knownLower.has(t)));
  check("実agent/agents/*.md 全件でtools:がpi既知語彙に収まる", unknownTools.length === 0, JSON.stringify(unknownTools));
}

// 検証済みモデル一覧(CLI取得キャッシュ)のフィクスチャ。resolveModelTier はこの一覧に載るモデルだけを返す。
const verifiedDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-verified-"));
process.env.AGENT_MODEL_LIST_DIR = verifiedDir;
const writeVerified = (cli: string, status: string, models: string[]) =>
  fs.writeFileSync(path.join(verifiedDir, `${cli}.json`), JSON.stringify({ cli, status, fetched_at: Date.now() / 1000, models }));
const VERIFIED_PI = [
  "opencode-go/deepseek-v4.1-flash",
  "opencode-go/kimi-k3.1-pro",
  "opencode-go/qwen4-max",
  "anthropic/claude-sonnet-5-5",
  "anthropic/claude-opus-5-5",
  "anthropic/claude-fable-5-2",
  "openai-codex/gpt-6.2-sol",
  "openai-codex/gpt-6.2-astra",
];
const VERIFIED_AGY = ["antigravity-cli/gemini-4-hydrogen", "antigravity-cli/claude-sonnet-5-5"];
writeVerified("pi", "ok", VERIFIED_PI);
writeVerified("agy", "ok", VERIFIED_AGY);

// 9. resolveModelTier 抽象モデルTierマッピングテスト
eq("resolveModelTier: inherit -> undefined", resolveModelTier("inherit"), undefined);
eq("resolveModelTier: Inherit -> undefined", resolveModelTier("Inherit"), undefined);
eq("resolveModelTier: Low -> deepseek-v4.1-flash (default)", resolveModelTier("Low"), "opencode-go/deepseek-v4.1-flash");
eq("resolveModelTier: Low (context: code_research) -> deepseek-v4.1-flash", resolveModelTier("Low", { type: "code_research" }), "opencode-go/deepseek-v4.1-flash");
eq("resolveModelTier: Low (context: code tools + task) -> deepseek-v4.1-flash", resolveModelTier("Low", { tools: ["read", "grep", "find"], task: "shard scan codebase" }), "opencode-go/deepseek-v4.1-flash");
eq("resolveModelTier: Low (context: web_research) -> gemini-4-hydrogen", resolveModelTier("Low", { type: "web_research" }), "antigravity-cli/gemini-4-hydrogen");
eq("resolveModelTier: Low (context: web tools + doc task) -> gemini-4-hydrogen", resolveModelTier("Low", { tools: ["fetch"], task: "research documentation" }), "antigravity-cli/gemini-4-hydrogen");
eq("resolveModelTier: Low-Code -> deepseek-v4.1-flash", resolveModelTier("Low-Code"), "opencode-go/deepseek-v4.1-flash");
eq("resolveModelTier: Low-Web -> gemini-4-hydrogen", resolveModelTier("Low-Web"), "antigravity-cli/gemini-4-hydrogen");
eq("resolveModelTier: Medium -> kimi-k3.1-pro", resolveModelTier("Medium"), "opencode-go/kimi-k3.1-pro");
eq("resolveModelTier: High -> claude-sonnet-5-5 (primary)", resolveModelTier("High"), "anthropic/claude-sonnet-5-5");
eq("resolveModelTier: High (trigger: rate_limit) -> antigravity-cli/claude-sonnet-5-5", resolveModelTier("High", { trigger: "rate_limit" }), "antigravity-cli/claude-sonnet-5-5");
eq("resolveModelTier: High (trigger: token_exhaustion) -> gpt-6.2-sol", resolveModelTier("High", { trigger: "token_exhaustion" }), "openai-codex/gpt-6.2-sol");
eq("resolveModelTier: High (trigger: cost_saver) -> qwen4-max", resolveModelTier("High", { trigger: "cost_saver" }), "opencode-go/qwen4-max");
eq("resolveModelTier: High (fallbackIndex: 1) -> gpt-6.2-sol", resolveModelTier("High", { fallbackIndex: 1 }), "openai-codex/gpt-6.2-sol");
eq("resolveModelTier: XHigh (trigger: rate_limit) -> claude-opus-5-5", resolveModelTier("XHigh", { trigger: "rate_limit" }), "anthropic/claude-opus-5-5");
eq("resolveModelTier: XHigh (trigger: token_exhaustion) -> kimi-k3.1-pro", resolveModelTier("XHigh", { trigger: "token_exhaustion" }), "opencode-go/kimi-k3.1-pro");
eq("resolveModelTier: XHigh -> gpt-6.2-astra", resolveModelTier("XHigh"), "openai-codex/gpt-6.2-astra");
eq("resolveModelTier: Max -> claude-fable-5-2", resolveModelTier("Max"), "anthropic/claude-fable-5-2");
eq("resolveModelTier: Max (trigger: token_exhaustion) -> claude-opus-5-5", resolveModelTier("Max", { trigger: "token_exhaustion" }), "anthropic/claude-opus-5-5");
eq("resolveModelTier: low (lowercase) -> deepseek-v4.1-flash", resolveModelTier("low"), "opencode-go/deepseek-v4.1-flash");
eq("resolveModelTier: high (lowercase) -> claude-sonnet-5-5", resolveModelTier("high"), "anthropic/claude-sonnet-5-5");
eq("resolveModelTier: @smol -> deepseek-v4.1-flash", resolveModelTier("@smol"), "opencode-go/deepseek-v4.1-flash");
eq("resolveModelTier: @fast -> deepseek-v4.1-flash", resolveModelTier("@fast"), "opencode-go/deepseek-v4.1-flash");
eq("resolveModelTier: @good -> claude-sonnet-5-5", resolveModelTier("@good"), "anthropic/claude-sonnet-5-5");
eq("resolveModelTier: @review -> gpt-6.2-astra", resolveModelTier("@review"), "openai-codex/gpt-6.2-astra");
eq("resolveModelTier: @slow -> claude-fable-5-2", resolveModelTier("@slow"), "anthropic/claude-fable-5-2");
eq("resolveModelTier: @plan -> claude-fable-5-2", resolveModelTier("@plan"), "anthropic/claude-fable-5-2");

// 検証済み一覧に無いモデルは返さない(親モデル継承 = undefined)。一覧が使えない場合も何も許可しない。
eq("resolveModelTier: concrete model not in verified list -> undefined", resolveModelTier("anthropic/claude-haiku-5-5"), undefined);
writeVerified("agy", "unavailable", []);
eq("resolveModelTier: agy unavailable -> antigravity-cli route rejected", resolveModelTier("Low-Web"), undefined);
eq("resolveModelTier: pi list still serves other providers", resolveModelTier("Medium"), "opencode-go/kimi-k3.1-pro");
writeVerified("pi", "unavailable", []);
eq("resolveModelTier: no verified list at all -> undefined (fail-closed)", resolveModelTier("High"), undefined);
writeVerified("pi", "ok", VERIFIED_PI);
writeVerified("agy", "ok", VERIFIED_AGY);
eq("resolveModelTier: sonnet bare alias -> claude-sonnet-5-5", resolveModelTier("sonnet"), "anthropic/claude-sonnet-5-5");
eq("resolveModelTier: model absent from the verified list is not passed through", resolveModelTier("custom-model"), undefined);

// 9c. parseFrontmatter quoted scalar stripping (e.g. model: "@smol")
{
  const qDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-quoted-"));
  fs.writeFileSync(
    path.join(qDir, "quoted-role.md"),
    `---
name: quoted-role
description: "Quoted role test"
tools: Read, Grep
model: "@smol"
---

Test quoted role.
`,
  );
  const qLoaded = loadAgentsFromDirForTest(qDir, "user");
  check("loadAgentsFromDir: quoted @smol parsed without quotes", qLoaded.length === 1 && qLoaded[0].modelTier === "@smol", qLoaded[0]?.modelTier);
  eq("loadAgentsFromDir: quoted @smol resolves via model-routing", qLoaded[0]?.model, "opencode-go/deepseek-v4.1-flash");
  fs.rmSync(qDir, { recursive: true, force: true });
}

// 9b. Regression (cycle3 L4): model failover must re-resolve from the RAW tier,
// never from an already-resolved concrete id. agent.model is resolved at load
// time ("High" -> "anthropic/claude-sonnet-5-5"); if the spawn path fed that
// concrete id back into resolveModelTier for failover, no fallback was reachable
// and failover silently no-op'd. These lock the invariant that the spawn threads
// the raw tier (modelResolutionSource), so agents MUST carry modelTier.
eq(
  "L4 regression: concrete id + trigger is a dead no-op (returns same id)",
  resolveModelTier("anthropic/claude-sonnet-5-5", { trigger: "rate_limit" }),
  "anthropic/claude-sonnet-5-5"
);
eq(
  "L4 regression: raw tier + rate_limit DOES reach the fallback",
  resolveModelTier("High", { trigger: "rate_limit" }),
  "antigravity-cli/claude-sonnet-5-5"
);
check(
  "L4 regression: raw-tier failover differs from resolved primary (failover guard fires)",
  resolveModelTier("High", { trigger: "rate_limit" }) !== resolveModelTier("High")
);

// 10. inferTaskCategory tests
eq("inferTaskCategory: go-expert -> coding", inferTaskCategory("go-expert"), "coding");
eq("inferTaskCategory: teamwork_preview_worker -> coding", inferTaskCategory("teamwork_preview_worker"), "coding");
eq("inferTaskCategory: task with implement -> coding", inferTaskCategory("general", "implement cache layer"), "coding");
eq("inferTaskCategory: research -> research", inferTaskCategory("research"), "research");
eq("inferTaskCategory: task with survey -> research", inferTaskCategory("unknown", "survey documentation"), "research");
eq("inferTaskCategory: perf-analyzer -> benchmark", inferTaskCategory("perf-analyzer"), "benchmark");
eq("inferTaskCategory: ann-expert -> coding", inferTaskCategory("ann-expert"), "coding");
eq("inferTaskCategory: ann-expert benchmark task -> benchmark", inferTaskCategory("ann-expert", "run ann-benchmarks"), "benchmark");
eq("inferTaskCategory: task with criterion -> benchmark", inferTaskCategory("unknown", "run criterion benchmark"), "benchmark");
eq("inferTaskCategory: debugger -> debugging", inferTaskCategory("debugger"), "debugging");
eq("inferTaskCategory: ci-investigator -> debugging", inferTaskCategory("ci-investigator"), "debugging");
eq("inferTaskCategory: teamwork_preview_test_writer -> testing", inferTaskCategory("teamwork_preview_test_writer"), "testing");
eq("inferTaskCategory: task with go test -> testing", inferTaskCategory("unknown", "run go test ./..."), "testing");
eq("inferTaskCategory: security-adversarial-reviewer -> review", inferTaskCategory("security-adversarial-reviewer"), "review");

// 11. Concurrency limits & calculateEffectiveConcurrency tests
eq("CATEGORY_CONCURRENCY_LIMITS: coding=3", CATEGORY_CONCURRENCY_LIMITS.coding, 3);
eq("CATEGORY_CONCURRENCY_LIMITS: research=16", CATEGORY_CONCURRENCY_LIMITS.research, 16);
eq("CATEGORY_CONCURRENCY_LIMITS: benchmark=4", CATEGORY_CONCURRENCY_LIMITS.benchmark, 4);
eq("CATEGORY_CONCURRENCY_LIMITS: testing=12", CATEGORY_CONCURRENCY_LIMITS.testing, 12);
eq("CATEGORY_CONCURRENCY_LIMITS: debugging=4", CATEGORY_CONCURRENCY_LIMITS.debugging, 4);

eq(
  "calculateEffectiveConcurrency: homogeneous research -> 16",
  calculateEffectiveConcurrency([
    { agent: "research", task: "scan 1" },
    { agent: "research", task: "scan 2" },
  ]),
  16
);

eq(
  "calculateEffectiveConcurrency: homogeneous coding -> 3",
  calculateEffectiveConcurrency([
    { agent: "go-expert", task: "code" },
    { agent: "rust-expert", task: "code" },
  ]),
  3
);

eq(
  "calculateEffectiveConcurrency: homogeneous testing -> 12",
  calculateEffectiveConcurrency([
    { agent: "teamwork_preview_test_writer", task: "author test" },
    { agent: "general", task: "run unit test" },
  ]),
  12
);

eq(
  "calculateEffectiveConcurrency: mixed coding + benchmark -> 3 (most constrained)",
  calculateEffectiveConcurrency([
    { agent: "go-expert", task: "code" },
    { agent: "perf-analyzer", task: "benchmark" },
  ]),
  3
);

// 12. runTasksInParallelPool tests
{
  const items = Array.from({ length: 25 }, (_, i) => i);
  let activeConcurrency = 0;
  let maxObservedConcurrency = 0;

  const results = await runTasksInParallelPool(items, 8, async (item) => {
    activeConcurrency++;
    if (activeConcurrency > maxObservedConcurrency) {
      maxObservedConcurrency = activeConcurrency;
    }
    // Simulate brief asynchronous tick
    await new Promise((r) => setTimeout(r, 5));
    activeConcurrency--;
    return item * 2;
  });

  check("runTasksInParallelPool: completes all 25 items", results.length === 25);
  check("runTasksInParallelPool: preserves item ordering", results[10] === 20 && results[24] === 48);
  check(
    "runTasksInParallelPool: respects max concurrency 8",
    maxObservedConcurrency <= 8 && maxObservedConcurrency > 1,
    `max observed was ${maxObservedConcurrency}`
  );
  const poolNaN = await runTasksInParallelPool(["a", "b"], Number.NaN, async (x) => x.toUpperCase());
  eq("runTasksInParallelPool: NaN concurrency falls back to 1", poolNaN, ["A", "B"]);
  const abortedCtrl = new AbortController();
  abortedCtrl.abort();
  const abortedDag = await executeWorkflowDag(os.tmpdir(), [], [
    { id: "s1", agent: "go-expert", task: "first" },
    { id: "s2", agent: "go-expert", task: "second", dependsOn: ["s1"] },
  ], { signal: abortedCtrl.signal });
  check("executeWorkflowDag: pre-aborted signal returns failed results cleanly",
    !abortedDag.allSucceeded && abortedDag.results.length === 2 && abortedDag.results.every((r) => r.exitCode === 1));
  check("executeWorkflowDag: pre-aborted steps report 'Aborted before execution'",
    abortedDag.results.every((r) => r.stderr.includes("Aborted before execution")));
  {
    let calls = 0;
    const pre = new AbortController();
    pre.abort();
    const preRes = await runTasksInParallelPool([1, 2, 3], 2, async (x) => {
      calls++;
      return x;
    }, undefined, pre.signal);
    check("runTasksInParallelPool: pre-aborted signal invokes worker 0 times and returns []",
      calls === 0 && Array.isArray(preRes) && preRes.length === 0);

    let midCalls = 0;
    const mid = new AbortController();
    const progress: number[] = [];
    const midRes = await runTasksInParallelPool([1, 2, 3, 4, 5], 1, async (x) => {
      midCalls++;
      mid.abort();
      return x * 10;
    }, (c) => progress.push(c), mid.signal);
    check("runTasksInParallelPool: mid-run abort stops queued items without holes",
      midCalls === 1 && midRes.length === 1 && midRes[0] === 10 && !midRes.includes(undefined as any) && progress.length === 1);

    const mid2 = new AbortController();
    const mid2Res = await runTasksInParallelPool([1, 2, 3, 4], 2, async (x) => {
      if (x === 1) mid2.abort();
      await new Promise((r) => setTimeout(r, 5));
      return x;
    }, undefined, mid2.signal);
    check("runTasksInParallelPool: concurrent mid-run abort returns dense defined results",
      mid2Res.length >= 1 && mid2Res.length <= 2 && mid2Res.every((r) => r !== undefined));
  }
}

// 13. validateWorkflowDag tests
{
  const validLinear: WorkflowStep[] = [
    { id: "step-1", agent: "go-expert", task: "implement" },
    { id: "step-2", agent: "arch-ops", task: "test", dependsOn: ["step-1"] },
  ];
  check("validateWorkflowDag: valid linear DAG", validateWorkflowDag(validLinear).valid);

  const validDiamond: WorkflowStep[] = [
    { id: "spec", agent: "go-expert", task: "spec" },
    { id: "worker-1", agent: "arch-ops", task: "w1", dependsOn: ["spec"] },
    { id: "worker-2", agent: "rust-expert", task: "w2", dependsOn: ["spec"] },
    { id: "review", agent: "code-reviewer", task: "rev", dependsOn: ["worker-1", "worker-2"] },
  ];
  check("validateWorkflowDag: valid diamond DAG", validateWorkflowDag(validDiamond).valid);

  const emptySteps: WorkflowStep[] = [];
  check("validateWorkflowDag: empty steps rejected", !validateWorkflowDag(emptySteps).valid);

  const duplicateIds: WorkflowStep[] = [
    { id: "dup", agent: "go-expert", task: "t1" },
    { id: "dup", agent: "rust-expert", task: "t2" },
  ];
  const dupRes = validateWorkflowDag(duplicateIds);
  check("validateWorkflowDag: duplicate step id rejected", !dupRes.valid && dupRes.error?.includes("Duplicate") === true);

  const unknownDep: WorkflowStep[] = [
    { id: "step-1", agent: "go-expert", task: "t1", dependsOn: ["ghost-step"] },
  ];
  const ghostRes = validateWorkflowDag(unknownDep);
  check("validateWorkflowDag: unknown dependency rejected", !ghostRes.valid && ghostRes.error?.includes("unknown step") === true);

  const selfDep: WorkflowStep[] = [
    { id: "self", agent: "go-expert", task: "t1", dependsOn: ["self"] },
  ];
  const selfRes = validateWorkflowDag(selfDep);
  check("validateWorkflowDag: self-dependency rejected", !selfRes.valid && selfRes.error?.includes("cannot depend on itself") === true);

  const cyclic: WorkflowStep[] = [
    { id: "a", agent: "go-expert", task: "t1", dependsOn: ["b"] },
    { id: "b", agent: "arch-ops", task: "t2", dependsOn: ["a"] },
  ];
  const cycRes = validateWorkflowDag(cyclic);
  check("validateWorkflowDag: cycle detected", !cycRes.valid && cycRes.error?.includes("Cycle detected") === true);

  // Iterative skipped-step propagation when root fails immediately (unknown agent, zero spawns)
  const { results: skipResults, allSucceeded: skipOk } = await executeWorkflowDag(
    os.tmpdir(),
    [],
    [
      { id: "root", agent: "nonexistent-agent", task: "fail fast" },
      { id: "mid", agent: "nonexistent-agent", task: "wait", dependsOn: ["root"] },
      { id: "leaf", agent: "nonexistent-agent", task: "wait", dependsOn: ["mid"] },
    ],
  );
  check("executeWorkflowDag: iterative skip marks downstream steps without recursion",
    !skipOk &&
    skipResults.length === 3 &&
    skipResults[0].exitCode === 1 &&
    skipResults[1].stdout.includes("Skipped:") &&
    skipResults[2].stdout.includes("Skipped:"));
}

// 15. resolveAgentTools capability negotiation tests
{
  const reviewer = resolveAgentTools("security-audit");
  eq("resolveAgentTools: security-audit minimal set (no Write/Edit)", reviewer, ["Bash", "Read", "Grep", "Glob"]);
  eq("resolveAgentTools: adversarial-reviewer minimal set", resolveAgentTools("perf-simd-adversarial-reviewer"), ["Bash", "Read", "Grep", "Glob"]);
  eq("resolveAgentTools: code-reviewer minimal set", resolveAgentTools("code-reviewer"), ["Bash", "Read", "Grep", "Glob"]);
  const expert = resolveAgentTools("go-expert");
  check(
    "resolveAgentTools: expert default includes Write/Edit",
    expert.includes("Write") && expert.includes("Edit"),
    `got ${expert.join(",")}`
  );
  check(
    "resolveAgentTools: mapped tokens valid for --tools (Glob expands via mapToolNames)",
    mapToolNames(expert).every((t) => /^[a-z]+$/.test(t)),
    mapToolNames(expert).join(",")
  );
}{
  const normalText = "Short output string";
  eq("capTaskOutput: under cap preserved untouched", capTaskOutput("go-expert", normalText, 100), normalText);

  const massiveText = "line of data\n".repeat(500);
  const capped = capTaskOutput("go-expert", massiveText, 200);
  check("capTaskOutput: over cap truncated", capped.length < massiveText.length);
  check("capTaskOutput: includes log pointer", capped.includes("Full log:"));
  check("capTaskOutput: includes truncation notice", capped.includes("Output truncated"));

  // L1 regression: an output exceeding the byte cap but with FEW long lines must
  // NOT duplicate the middle lines (head/tail windows must not overlap).
  const fewLongLines = Array.from({ length: 40 }, (_, i) => `MARK${i}=` + "z".repeat(2000)).join("\n");
  const cappedFew = capTaskOutput("go-expert", fewLongLines, 64 * 1024);
  check("capTaskOutput: truncates a few-long-line over-cap output", cappedFew.includes("Output truncated"));
  const dupCount = (cappedFew.match(/MARK20=/g) || []).length;
  check("capTaskOutput: middle line not duplicated across head/tail", dupCount === 1);
  // Byte-length label reflects true UTF-8 byte size (not UTF-16 code units).
  const multibyte = "\u00e9".repeat(50000); // each 'é' is 2 UTF-8 bytes; length=50000, bytes=100000
  const cappedMb = capTaskOutput("go-expert", multibyte, 64 * 1024);
  check("capTaskOutput: reports true UTF-8 byte length in notice", cappedMb.includes("100000 bytes"));
}

// L1 regression: workflow dependency-output interpolation must be literal (no
// String.replace `$` pattern interpretation, no regex-metachar step ids).
check(
  "interpolate: $&/$$/$1 in dep output are inserted literally",
  interpolateWorkflowTask("Use {spec.output} here", [{ id: "spec", output: "a $& b $$ c $1 d" }]) ===
    "Use a $& b $$ c $1 d here"
);
check(
  "interpolate: bare {id} and {id.output} both replaced",
  interpolateWorkflowTask("A={a} B={b.output}", [{ id: "a", output: "AA" }, { id: "b", output: "BB" }]) === "A=AA B=BB"
);
check(
  "interpolate: regex-metachar step id handled literally",
  interpolateWorkflowTask("x {a.b.output} y", [{ id: "a.b", output: "OUT" }]) === "x OUT y"
);
check(
  "interpolate: {a} does not collide with {a2}",
  interpolateWorkflowTask("{a} {a2}", [{ id: "a", output: "X" }, { id: "a2", output: "Y" }]) === "X Y"
);
check(
  "interpolate: no deps returns task unchanged",
  interpolateWorkflowTask("literal {notADep} text", []) === "literal {notADep} text"
);
check(
  "interpolate: single-pass avoids re-interpolating {stepB} or $&/$1 emitted by {stepA}",
  interpolateWorkflowTask("A={stepA} B={stepB.output}", [
    { id: "stepA", output: "fromA {stepB} $& $$ $1" },
    { id: "stepB", output: "REAL_B" },
  ]) === "A=fromA {stepB} $& $$ $1 B=REAL_B"
);
check(
  "interpolate: Object.prototype keys are safe when absent or explicitly provided",
  interpolateWorkflowTask("{toString} {constructor} {spec}", [{ id: "spec", output: "OK" }]) ===
    "{toString} {constructor} OK" &&
    interpolateWorkflowTask("{toString} {constructor}", [{ id: "toString", output: "SAFE" }]) ===
      "SAFE {constructor}"
);

// L1 regression: inferAgentFromTask must match the Vald repo as a path COMPONENT,
// not a bare substring, so unrelated dirs are not misrouted to vald-reviewer.
eq("inferAgent: unrelated /home/x/vald-benchmarks go task -> go-expert",
  inferAgentFromTask("write a go test", "/home/x/vald-benchmarks"), "go-expert");
eq("inferAgent: unrelated /home/x/klausvald rust task -> rust-expert",
  inferAgentFromTask("refactor rust cargo code", "/home/x/klausvald"), "rust-expert");
eq("inferAgent: real vdaas/vald -> vald-reviewer",
  inferAgentFromTask("fix x", "/home/kpango/go/src/github.com/vdaas/vald"), "vald-reviewer");
eq("inferAgent: /opt/vald component -> vald-reviewer",
  inferAgentFromTask("fix x", "/opt/vald"), "vald-reviewer");
eq("inferAgent: explicit 'vald law' task text -> vald-reviewer",
  inferAgentFromTask("check vald law compliance", "/home/x/other"), "vald-reviewer");

// L1 regression: a workflow step whose task throws (e.g. on abort) is converted
// to a failed StepResult so the DAG scheduler records it and degrades gracefully
// instead of crashing the whole workflow / leaking an unhandled rejection.
{
  const r = makeFailedStepResult("build", "go-expert", "compile the pkg", "Subagent was aborted", 12);
  eq("makeFailedStepResult: exitCode is 1", r.exitCode, 1);
  eq("makeFailedStepResult: carries the stepId", r.stepId, "build");
  eq("makeFailedStepResult: carries the agent", r.agent, "go-expert");
  eq("makeFailedStepResult: carries durationMs", r.durationMs, 12);
  check("makeFailedStepResult: stderr names the step and error",
    r.stderr.includes("build") && r.stderr.includes("Subagent was aborted"));
  check("makeFailedStepResult: empty stdout", r.stdout === "");
}

eq("toChildCliModelArg: antigravity-cli -> antigravity",
  toChildCliModelArg("antigravity-cli/claude-sonnet-5-5"), "antigravity/claude-sonnet-5-5");
eq("toChildCliModelArg: antigravity-cli slugifies dots to hyphens",
  toChildCliModelArg("antigravity-cli/gemini-3.8-flash"), "antigravity/gemini-3-8-flash");
eq("toChildCliModelArg: anthropic passthrough",
  toChildCliModelArg("anthropic/claude-sonnet-5-5"), "anthropic/claude-sonnet-5-5");
eq("toChildCliModelArg: openai -> openai-codex",
  toChildCliModelArg("openai/gpt-6.2-astra"), "openai-codex/gpt-6.2-astra");
eq("toChildCliModelArg: openai preserves effort suffix",
  toChildCliModelArg("openai/gpt-6.2-sol:high"), "openai-codex/gpt-6.2-sol:high");
eq("toChildCliModelArg: openai-codex passthrough",
  toChildCliModelArg("openai-codex/gpt-6.2-astra"), "openai-codex/gpt-6.2-astra");
eq("toChildCliModelArg: role/review passthrough",
  toChildCliModelArg("role/review"), "role/review");

// role/* passthrough & failover progression
writeVerified("pi", "unavailable", []);
eq("resolveModelTier: valid role/fast passes through even when verified cache is empty",
  resolveModelTier("role/fast"), "role/fast");
eq("resolveModelTier: invalid role/nonexistent is rejected",
  resolveModelTier("role/nonexistent"), undefined);
writeVerified("pi", "ok", VERIFIED_PI);

{
  const tried = new Set<string>(["anthropic/claude-sonnet-5-5"]);
  const f1 = selectNextFailoverModel("High", "rate_limit", tried);
  eq("selectNextFailoverModel: first rate_limit picks antigravity-cli/claude-sonnet-5-5", f1, "antigravity-cli/claude-sonnet-5-5");
  if (f1) {
    tried.add(f1);
    tried.add(toChildCliModelArg(f1));
  }
  const f2 = selectNextFailoverModel("High", "rate_limit", tried);
  eq("selectNextFailoverModel: second failover advances to next untried candidate (gpt-6.2-sol)", f2, "openai-codex/gpt-6.2-sol");
  if (f2) {
    tried.add(f2);
    tried.add(toChildCliModelArg(f2));
  }
  const f3 = selectNextFailoverModel("High", "rate_limit", tried);
  eq("selectNextFailoverModel: third failover advances to qwen4-max", f3, "opencode-go/qwen4-max");
  if (f3) tried.add(f3);
  const f4 = selectNextFailoverModel("High", "rate_limit", tried);
  eq("selectNextFailoverModel: returns undefined once all fallbacks exhausted", f4, undefined);
}

// buildSubagentCliArgs selective resource/extension loading tests
{
  const tmpExt = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-args-"));
  const fakeBridge = path.join(tmpExt, "bridge-index.ts");
  fs.writeFileSync(fakeBridge, "");
  for (const name of ESSENTIAL_SUBAGENT_EXTENSIONS) {
    fs.writeFileSync(path.join(tmpExt, name), "");
  }
  const args = buildSubagentCliArgs({
    effectiveModel: "anthropic/claude-sonnet-5-5",
    effectiveEffort: "high",
    effectiveTools: ["read", "grep"],
    task: "inspect",
    extensionsDir: tmpExt,
    hooksPiDir: tmpExt,
    antigravityBridgePath: fakeBridge,
    fullExtensions: false,
  });
  check("buildSubagentCliArgs includes --no-session --no-context-files --offline --no-extensions --no-skills --no-mcp",
    args.includes("--no-session") &&
    args.includes("--no-context-files") &&
    args.includes("--offline") &&
    args.includes("--no-extensions") &&
    args.includes("--no-skills") &&
    args.includes("--no-mcp"));
  check("buildSubagentCliArgs selectively loads all 6 essential extensions",
    ESSENTIAL_SUBAGENT_EXTENSIONS.every((n) => args.includes(path.join(tmpExt, n))));
  check("buildSubagentCliArgs omits antigravity bridge when non-antigravity model",
    !args.includes(fakeBridge));

  const agyArgs = buildSubagentCliArgs({
    effectiveModel: "antigravity-cli/gemini-4-hydrogen",
    effectiveTools: ["read"],
    task: "research",
    extensionsDir: tmpExt,
    hooksPiDir: tmpExt,
    antigravityBridgePath: fakeBridge,
    fullExtensions: false,
  });
  check("buildSubagentCliArgs includes antigravity bridge for antigravity model",
    agyArgs.includes(fakeBridge) && agyArgs.includes("antigravity/gemini-4-hydrogen"));

  // Default directory order should prefer sibling checkout (MODULE_DIR) / PI_CODING_AGENT_DIR over ~/.pi/agent/extensions
  const defaultOrderArgs = buildSubagentCliArgs({
    effectiveModel: "role/fast",
    effectiveTools: ["read"],
    task: "check",
    fullExtensions: false,
  });
  const extRepoDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  check("buildSubagentCliArgs resolves sibling model-roles.ts from checkout before ~/.pi/agent",
    defaultOrderArgs.includes(path.join(extRepoDir, "model-roles.ts")));

  // PI_CODING_AGENT_DIR bridge override should be honored when antigravityBridgePath is omitted
  const fakeAgentDir = path.join(tmpExt, "agent-dir");
  const customBridge = path.join(fakeAgentDir, "npm", "node_modules", "@estebanforge", "pi-antigravity-bridge", "extensions", "index.ts");
  fs.mkdirSync(path.dirname(customBridge), { recursive: true });
  fs.writeFileSync(customBridge, "");
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = fakeAgentDir;
  try {
    const envBridgeArgs = buildSubagentCliArgs({
      effectiveModel: "antigravity-cli/gemini-4-hydrogen",
      effectiveTools: ["read"],
      task: "env-bridge",
      extensionsDir: tmpExt,
      hooksPiDir: tmpExt,
      fullExtensions: false,
    });
    check("buildSubagentCliArgs prefers PI_CODING_AGENT_DIR antigravity bridge",
      envBridgeArgs.includes(customBridge));
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  }
  fs.rmSync(tmpExt, { recursive: true, force: true });
}

// role/* failover, shared circuit breaker, worktree porcelain/diff persistence, and DAG isolation
{
  const roleTried = new Set<string>(["opencode-go/deepseek-v4.1-flash"]);
  const roleFailover = selectNextFailoverModel("role/fast", "rate_limit", roleTried, {
    currentModel: "opencode-go/deepseek-v4.1-flash",
    preferDifferentProvider: true,
  });
  eq("selectNextFailoverModel: role/fast rate_limit selects verified fallback", roleFailover, "antigravity-cli/gemini-4-hydrogen");

  sharedCircuitBreaker.recordFailure("antigravity-cli/gemini-4-hydrogen", { status: 429, cooldownMs: 60_000 });
  const roleSkipsCooldown = selectNextFailoverModel("role/fast", "rate_limit", roleTried, {
    currentModel: "opencode-go/deepseek-v4.1-flash",
    preferDifferentProvider: true,
  });
  check("selectNextFailoverModel: role/fast skips cooldown-tripped provider", roleSkipsCooldown !== "antigravity-cli/gemini-4-hydrogen");
  sharedCircuitBreaker.clear();

  eq("worktree parsePorcelainPaths handles quoted spaces and renames",
    parsePorcelainPaths('M  "a b.txt"\nR  old.go -> new.go\n?? added.ts\n'),
    ["a b.txt", "new.go", "added.ts"]);
  eq("worktree parsePorcelainPaths decodes C-octal UTF-8 escapes and quoted rename arrows",
    parsePorcelainPaths('M  "\\343\\201\\202.txt"\nR  "old -> 1.txt" -> "new -> 2.txt"\nC  a.ts -> "b\\t2.ts"\n'),
    ["あ.txt", "new -> 2.txt", "b\t2.ts"]);

  // End-to-end worktree committed + untracked diff capture & patch persistence
  const wtRepo = fs.mkdtempSync(path.join(os.tmpdir(), "wt-diff-"));
  try {
    const { execSync } = await import("node:child_process");
    execSync("git init -q && git -c user.email=a@b -c user.name=a -c commit.gpgsign=false commit -q --allow-empty -m init", { cwd: wtRepo });
    const alloc = allocateWorktree(wtRepo, "step-1");
    check("allocateWorktree returns baseSha", alloc.success && Boolean(alloc.baseSha));
    fs.writeFileSync(path.join(alloc.worktreePath, "committed.txt"), "hello\n");
    execSync("git add committed.txt && git -c user.email=a@b -c user.name=a -c commit.gpgsign=false commit -q -m wt-edit", { cwd: alloc.worktreePath });
    fs.writeFileSync(path.join(alloc.worktreePath, "untracked file.txt"), "world\n");
    fs.writeFileSync(path.join(alloc.worktreePath, "blob.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    const collected = collectWorktreeDiff(alloc.worktreePath, alloc.baseSha ?? "HEAD");
    check("collectWorktreeDiff captures committed and untracked files",
      collected.files.includes("committed.txt") &&
      collected.files.includes("untracked file.txt") &&
      collected.diff.includes("+hello") &&
      collected.diff.includes("+world"));
    check("collectWorktreeDiff emits binary summary for NUL-byte untracked files",
      collected.files.includes("blob.dat") &&
      collected.diff.includes("Binary files /dev/null and b/blob.dat differ (4 bytes)"));
    const patchPath = persistWorktreePatch(wtRepo, alloc.branchName, collected.diff);
    check("persistWorktreePatch writes non-empty patch file", Boolean(patchPath && fs.existsSync(patchPath)));
    releaseWorktree(wtRepo, alloc.worktreePath, alloc.branchName);
    check("patch file survives releaseWorktree cleanup", Boolean(patchPath && fs.existsSync(patchPath)));
  } finally {
    fs.rmSync(wtRepo, { recursive: true, force: true });
  }

  const concurrentSet = detectConcurrentCodingSteps([
    { id: "spec", agent: "code-reviewer", task: "plan" },
    { id: "c1", agent: "go-expert", task: "implement a", dependsOn: ["spec"] },
    { id: "c2", agent: "rust-expert", task: "implement b", dependsOn: ["spec"] },
    { id: "seq", agent: "go-expert", task: "implement c", dependsOn: ["c1", "c2"] },
  ]);
  check("detectConcurrentCodingSteps isolates parallel c1/c2 but not sequential seq",
    concurrentSet.has("c1") && concurrentSet.has("c2") && !concurrentSet.has("seq"));

  const bigOut = "line\n".repeat(1200);
  const bounded = formatBoundedDagHandoff("c1", bigOut, "coding", "test-dag-handoff");
  check("formatBoundedDagHandoff condenses >4KB output with LCM/REPL pointer",
    bounded.length < bigOut.length && bounded.includes("lcm="));
  const blinded = formatBoundedDagHandoff(
    "c1",
    "Patch ready.\n- authorConfidence: 0.99\n\"selfScore\": 100\napi_key=supersecretvalue123\nBearer ghp_1234567890abcdef1234\nFiles: a.ts",
    "review",
    "test-dag-handoff",
  );
  check("formatBoundedDagHandoff masks authorConfidence/selfScore for review downstream",
    !blinded.includes("authorConfidence") && !blinded.includes("selfScore") && blinded.includes("Files: a.ts"));
  check("formatBoundedDagHandoff redacts secrets and keeps CJK condensed output within 4KB",
    !blinded.includes("supersecretvalue123") &&
    !blinded.includes("ghp_1234567890abcdef1234") &&
    Buffer.byteLength(formatBoundedDagHandoff("cjk", "あ".repeat(2000), "coding", "test-dag-handoff"), "utf-8") <= 4096);

  // Wave 4: agent-discovery-core leaf parity, ownsPaths overlap, .worktreeinclude & WorktreeMergeQueue
  check("agent-discovery-core exports discoverAgents independently", typeof discoverAgentsCore === "function");
  check("agent-discovery-core prunes dead getExtensionsDir export",
    !("getExtensionsDir" in (await import("./agent-discovery-core"))));
  {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cache-"));
    try {
      clearAgentDiscoveryCache();
      const agentMd = path.join(cacheDir, "cached-worker.md");
      fs.writeFileSync(agentMd, "---\nname: cached-worker\ndescription: v1\ntools: Read\n---\nPrompt v1\n");
      const first = loadAgentsFromDirForTest(cacheDir, "project");
      const second = loadAgentsFromDirForTest(cacheDir, "project");
      fs.writeFileSync(agentMd, "---\nname: cached-worker\ndescription: v2-updated\ntools: Read, Edit\n---\nPrompt v2\n");
      const nextTime = new Date(Date.now() + 2000);
      fs.utimesSync(agentMd, nextTime, nextTime);
      const third = loadAgentsFromDirForTest(cacheDir, "project");
      check("agent-discovery-core caches across identical stats and invalidates on file mtime/size change",
        first.length === 1 && second.length === 1 &&
        first[0].description === "v1" && second[0].description === "v1" &&
        third.length === 1 && third[0].description === "v2-updated" &&
        (third[0].tools ?? []).includes("edit"));

      // Frontmatter edge cases: UTF-8 BOM, CRLF, YAML block list, inline comment, folded description
      const edgeMd = path.join(cacheDir, "edge-agent.md");
      fs.writeFileSync(
        edgeMd,
        "\uFEFF---\r\nname: edge-agent\r\ndescription: >\r\n  Handles colons: safely\r\n  across lines\r\nmodel: \"@smol\" # fast tier\r\ntools:\r\n  - Read\r\n  - Glob\r\n---\r\nEdge prompt\r\n",
      );
      const edgeLoaded = loadAgentsFromDirForTest(cacheDir, "project").find((a) => a.name === "edge-agent");
      check("agent-discovery-core parses BOM, CRLF, YAML block lists, inline comments, and folded description",
        Boolean(edgeLoaded) &&
        edgeLoaded?.description === "Handles colons: safely across lines" &&
        edgeLoaded?.modelTier === "@smol" &&
        JSON.stringify(edgeLoaded?.tools) === JSON.stringify(["read", "find", "ls"]));
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  }
  {
    const tools: string[] = [];
    const cmds: string[] = [];
    subagentExt({
      registerTool: (t: any) => tools.push(t.name),
      registerCommand: (n: string) => cmds.push(n),
    } as any);
    check("subagents default extension registers subagent tool and 3 commands lazily",
      tools.includes("subagent") && cmds.includes("agent-list") && cmds.includes("agent") && cmds.includes("workflow"));
  }
  check("detectPathOverlap catches exact and directory prefix overlaps",
    detectPathOverlap(["src/auth/"], ["src/auth/login.ts"]) &&
    detectPathOverlap(["src/a.ts"], ["src/a.ts"]) &&
    !detectPathOverlap(["src/auth/*"], ["src/billing/*"]));
  check("detectPathOverlap handles extension globs, root wildcards, and single-level vs nested precision",
    detectPathOverlap(["src/*.ts"], ["src/a.ts"]) &&
    !detectPathOverlap(["src/*.ts"], ["src/*.go"]) &&
    !detectPathOverlap(["src/*.ts"], ["src/sub/a.ts"]) &&
    detectPathOverlap(["src/**/*.ts"], ["src/sub/a.ts"]) &&
    detectPathOverlap(["**"], ["src/sub/a.ts"]) &&
    detectPathOverlap(["./src//auth/../billing/a.ts"], ["src/billing/a.ts"]));

  const { execSync } = await import("node:child_process");
  const mqRepo = fs.mkdtempSync(path.join(os.tmpdir(), "wt-mq-test-"));
  try {
    execSync("git init -q && git -c user.email=a@b -c user.name=a -c commit.gpgsign=false commit -q --allow-empty -m init", { cwd: mqRepo });
    fs.writeFileSync(path.join(mqRepo, ".worktreeinclude"), "existing_link\ncache_dir\nmissing_dir\ncache_dir\n../escape\n");
    fs.mkdirSync(path.join(mqRepo, "cache_dir"));
    fs.writeFileSync(path.join(mqRepo, "cache_dir", "warm.bin"), "ok");
    fs.mkdirSync(path.join(mqRepo, "existing_link"));

    const wtA = allocateWorktree(mqRepo, "mq-a");
    const wtB = allocateWorktree(mqRepo, "mq-b");
    check("WorktreeMergeQueue test worktrees allocated", wtA.success && wtB.success);
    if (wtA.success && wtB.success) {
      // Create a dangling symlink at existing_link in wtA to verify hydration doesn't abort subsequent entries
      fs.symlinkSync(path.join(mqRepo, "nonexistent-target"), path.join(wtA.worktreePath, "existing_link"));
      const linked = hydrateWorktreeIncludes(mqRepo, wtA.worktreePath);
      check("hydrateWorktreeIncludes symlinks .worktreeinclude cache_dir safely despite dangling/duplicate/escape entries",
        linked.length === 1 &&
        linked.includes("cache_dir") &&
        fs.existsSync(path.join(wtA.worktreePath, "cache_dir", "warm.bin")));

      fs.writeFileSync(path.join(wtA.worktreePath, "modA.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(wtB.worktreePath, "modB.ts"), "export const b = 2;\n");

      const queue = new WorktreeMergeQueue(mqRepo);
      queue.enqueue({ taskId: "a", worktreePath: wtA.worktreePath, branchName: wtA.branchName, baseSha: wtA.baseSha });
      queue.enqueue({ taskId: "b", worktreePath: wtB.worktreePath, branchName: wtB.branchName, baseSha: wtB.baseSha });
      const report = await queue.process({ landToRepo: true });
      check("WorktreeMergeQueue merges two disjoint coding worktrees cleanly",
        report.merged.length === 2 &&
        report.failed.length === 0 &&
        fs.existsSync(path.join(mqRepo, "modA.ts")) &&
        fs.existsSync(path.join(mqRepo, "modB.ts")));
      releaseWorktree(mqRepo, wtA.worktreePath, wtA.branchName);
      releaseWorktree(mqRepo, wtB.worktreePath, wtB.branchName);
    }

    // Conflict rollback + detached-HEAD worker/repo safety
    fs.writeFileSync(path.join(mqRepo, "shared.txt"), "base\n");
    execSync("git add shared.txt && git -c user.email=a@b -c user.name=a -c commit.gpgsign=false commit -q -m shared-base", { cwd: mqRepo });
    const wtC1 = allocateWorktree(mqRepo, "mq-c1");
    const wtC2 = allocateWorktree(mqRepo, "mq-c2");
    const wtC3 = allocateWorktree(mqRepo, "mq-c3");
    if (wtC1.success && wtC2.success && wtC3.success) {
      fs.writeFileSync(path.join(wtC1.worktreePath, "shared.txt"), "from-c1\n");
      // Detach wtC1 HEAD to test detached-HEAD worker commit merging
      execSync("git checkout --detach -q", { cwd: wtC1.worktreePath });
      fs.writeFileSync(path.join(wtC2.worktreePath, "shared.txt"), "from-c2-conflict\n");
      fs.writeFileSync(path.join(wtC3.worktreePath, "clean.txt"), "clean-c3\n");
      const q2 = new WorktreeMergeQueue(mqRepo);
      q2.enqueue({ taskId: "c1", worktreePath: wtC1.worktreePath, branchName: wtC1.branchName });
      q2.enqueue({ taskId: "c2", worktreePath: wtC2.worktreePath, branchName: wtC2.branchName });
      q2.enqueue({ taskId: "c3", worktreePath: wtC3.worktreePath, branchName: wtC3.branchName });
      const rep2 = await q2.process({
        landToRepo: true,
        verifyFn: async (_p, item) => {
          if (item.taskId === "c3") throw new Error("verify boom");
          return { ok: true };
        },
      });
      check("WorktreeMergeQueue rolls back conflict and verifyFn throw while preserving earlier merge",
        rep2.merged.length === 1 &&
        rep2.merged[0].taskId === "c1" &&
        rep2.failed.some((f) => f.taskId === "c2" && f.status === "conflict" && (f.conflictedFiles ?? []).includes("shared.txt")) &&
        rep2.failed.some((f) => f.taskId === "c3" && f.status === "verify_failed" && f.error === "verify boom") &&
        fs.readFileSync(path.join(mqRepo, "shared.txt"), "utf-8") === "from-c1\n" &&
        !fs.existsSync(path.join(mqRepo, "clean.txt")));
      releaseWorktree(mqRepo, wtC1.worktreePath, wtC1.branchName);
      releaseWorktree(mqRepo, wtC2.worktreePath, wtC2.branchName);
      releaseWorktree(mqRepo, wtC3.worktreePath, wtC3.branchName);
    }
  } finally {
    fs.rmSync(mqRepo, { recursive: true, force: true });
  }
}

// Symlinked .md agent discovery (valid file symlink loaded; broken/directory symlinks ignored)
{
  const symRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-symlink-"));
  try {
    clearAgentDiscoveryCache();
    const targetDir = path.join(symRoot, "targets");
    const agentsDir = path.join(symRoot, "agents");
    const subDir = path.join(targetDir, "nested-dir");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });

    const realMd = path.join(targetDir, "linked-expert.md");
    fs.writeFileSync(
      realMd,
      "---\nname: linked-expert\ndescription: Symlinked agent\ntools: Read, Glob\n---\nLinked prompt.\n",
    );
    fs.symlinkSync(realMd, path.join(agentsDir, "linked-expert.md"));
    fs.symlinkSync(path.join(targetDir, "missing.md"), path.join(agentsDir, "broken-agent.md"));
    fs.symlinkSync(subDir, path.join(agentsDir, "dir-agent.md"));

    const symLoaded = loadAgentsFromDirForTest(agentsDir, "user");
    const symCached = loadAgentsFromDirForTest(agentsDir, "user");
    check(
      "loadAgentsFromDir: loads valid symlinked .md and ignores broken/directory symlinks",
      symLoaded.length === 1 &&
        symLoaded[0].name === "linked-expert" &&
        JSON.stringify(symLoaded[0].tools) === JSON.stringify(["read", "find", "ls"]) &&
        symCached.length === 1 &&
        symCached[0].name === "linked-expert",
      `got ${symLoaded.map((a) => a.name).join(",")}`,
    );
  } finally {
    fs.rmSync(symRoot, { recursive: true, force: true });
  }
}

// Runner helpers: bounded tail, transient failure classification, abortable sleep, timeout & chain literal handoff
{
  check(
    "runner constants: stdout 512KB, stderr 128KB, onUpdate preview 4096 chars",
    MAX_IN_MEMORY_STDOUT_CHARS === 512 * 1024 &&
      MAX_IN_MEMORY_STDERR_CHARS === 128 * 1024 &&
      ON_UPDATE_PREVIEW_CHARS === 4096,
  );

  const under = appendBoundedTail("abc", "def", 200, false);
  eq("appendBoundedTail: under cap preserves untouched", under, { text: "abcdef", truncated: false });

  const over1 = appendBoundedTail("a".repeat(80), "b".repeat(80), 120, false);
  const over2 = appendBoundedTail(over1.text, "TAIL_END", 120, over1.truncated);
  check(
    "appendBoundedTail: over cap adds single truncation marker and retains newest tail",
    over1.truncated &&
      over1.text.length <= 120 &&
      over2.truncated &&
      over2.text.length <= 120 &&
      over2.text.endsWith("TAIL_END") &&
      (over2.text.match(/earlier output truncated/g) || []).length === 1,
  );

  const c402 = classifySubagentFailure("HTTP 402 insufficient_quota");
  const cQuota = classifySubagentFailure("exceeded quota limit");
  const cCtx = classifySubagentFailure("error: context_length_exceeded");
  const cHangup = classifySubagentFailure("socket hang up");
  const cPremature = classifySubagentFailure("premature close on stream");
  const c1011 = classifySubagentFailure("ws 1011 internal error");
  const c1013 = classifySubagentFailure("ws 1013 try again later");
  const c502 = classifySubagentFailure("HTTP 502 bad gateway");
  const c504 = classifySubagentFailure("HTTP 504 gateway timeout");
  const cBoundary = classifySubagentFailure("request id 14020 on port 5020 code 10110 status 5049");
  check(
    "classifySubagentFailure: aligns Cycle 4 patterns with word boundaries",
    c402.isRateLimit &&
      c402.status === 402 &&
      cQuota.isRateLimit &&
      cCtx.isTokenExhaustion &&
      cHangup.isNetwork &&
      cPremature.isNetwork &&
      c1011.isNetwork &&
      c1013.isNetwork &&
      c502.isNetwork &&
      c502.status === 502 &&
      c504.isNetwork &&
      c504.status === 504 &&
      !cBoundary.isRateLimit &&
      !cBoundary.isTokenExhaustion &&
      !cBoundary.isNetwork,
  );

  const preAborted = new AbortController();
  preAborted.abort();
  let sleepThrew = false;
  try {
    await sleepAbortable(5000, preAborted.signal);
  } catch (err: any) {
    sleepThrew = err?.message === "Subagent was aborted";
  }
  check("sleepAbortable: pre-aborted signal rejects immediately", sleepThrew);

  const midCtrl = new AbortController();
  setTimeout(() => midCtrl.abort(), 15);
  let midThrew = false;
  try {
    await sleepAbortable(5000, midCtrl.signal);
  } catch (err: any) {
    midThrew = err?.message === "Subagent was aborted";
  }
  check("sleepAbortable: mid-sleep abort rejects promptly", midThrew);

  const dummyAgents = [
    {
      name: "dummy-worker",
      description: "Dummy",
      tools: ["read"],
      systemPrompt: "",
      source: "project" as const,
      filePath: "/tmp/dummy.md",
    },
  ];
  let preSpawnAborted = false;
  try {
    await runSingleAgent(os.tmpdir(), dummyAgents, "dummy-worker", "noop", { signal: preAborted.signal });
  } catch (err: any) {
    preSpawnAborted = err?.message === "Subagent was aborted";
  }
  check("runSingleAgent: throws immediately if opts.signal is already aborted", preSpawnAborted);

  // Spawn-level tests with a temporary fake `pi` binary on PATH
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-pi-bin-"));
  const prevPath = process.env.PATH ?? "";
  const prevTimeoutEnv = process.env.PI_SUBAGENT_TIMEOUT_MS;
  try {
    const fakePi = path.join(fakeBinDir, "pi");
    fs.writeFileSync(
      fakePi,
      `#!/bin/sh
if [ "$FAKE_PI_MODE" = "sleep" ]; then
  sleep 5
  exit 0
fi
if [ "$FAKE_PI_MODE" = "big" ]; then
  python3 -c 'print("Z" * 10000)' 2>/dev/null || printf '%0.sZ' $(seq 1 10000)
  exit 0
fi
# chain mode: print last argument literally
for last in "$@"; do :; done
printf '%s\n' "$last"
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${fakeBinDir}:${prevPath}`;

    process.env.FAKE_PI_MODE = "sleep";
    const timedOutRes = await runSingleAgent(os.tmpdir(), dummyAgents, "dummy-worker", "hang", {
      timeoutMs: 60,
      retries: 1,
    });
    check(
      "runSingleAgent: timeoutMs kills child, ensures non-zero exit, and appends timeout marker",
      timedOutRes.exitCode !== 0 && timedOutRes.stderr.includes("[Subagent timed out after 60ms]"),
      `exitCode=${timedOutRes.exitCode}, stderr=${JSON.stringify(timedOutRes.stderr)}`,
    );

    process.env.PI_SUBAGENT_TIMEOUT_MS = "55";
    const envTimedOutRes = await runSingleAgent(os.tmpdir(), dummyAgents, "dummy-worker", "hang", {
      retries: 1,
    });
    delete process.env.PI_SUBAGENT_TIMEOUT_MS;
    check(
      "runSingleAgent: honors PI_SUBAGENT_TIMEOUT_MS env fallback",
      envTimedOutRes.exitCode !== 0 && envTimedOutRes.stderr.includes("[Subagent timed out after 55ms]"),
      `exitCode=${envTimedOutRes.exitCode}, stderr=${JSON.stringify(envTimedOutRes.stderr)}`,
    );

    process.env.FAKE_PI_MODE = "big";
    let maxPreviewLen = 0;
    const bigRes = await runSingleAgent(os.tmpdir(), dummyAgents, "dummy-worker", "big", {
      retries: 1,
      onUpdate: (partial) => {
        const len = partial.content[0]?.text.length ?? 0;
        if (len > maxPreviewLen) maxPreviewLen = len;
      },
      makeDetails: (results) => ({ mode: "single", results }),
    });
    check(
      "runSingleAgent: caps onUpdate streamed preview text to 4096 chars",
      bigRes.exitCode === 0 && maxPreviewLen > 0 && maxPreviewLen <= ON_UPDATE_PREVIEW_CHARS,
      `maxPreviewLen=${maxPreviewLen}`,
    );

    process.env.FAKE_PI_MODE = "echo";
    const chainProj = fs.mkdtempSync(path.join(os.tmpdir(), "fake-pi-chain-"));
    try {
      fs.mkdirSync(path.join(chainProj, ".pi", "agents"), { recursive: true });
      fs.writeFileSync(
        path.join(chainProj, ".pi", "agents", "dummy-worker.md"),
        "---\nname: dummy-worker\ndescription: Dummy\ntools: Read\n---\n",
      );
      const chainOut = await executeSubagentTool(
        {
          chain: [
            { agent: "dummy-worker", task: "alpha $& $1 beta" },
            { agent: "dummy-worker", task: "next:{previous}" },
          ],
        },
        undefined,
        undefined,
        { cwd: chainProj },
      );
      check(
        "executeSubagentTool chain: {previous} inserts $&/$1 literally",
        !chainOut.isError && chainOut.content[0]?.text === "next:alpha $& $1 beta",
        `got ${JSON.stringify(chainOut.content[0]?.text)}`,
      );
    } finally {
      fs.rmSync(chainProj, { recursive: true, force: true });
    }
  } finally {
    delete process.env.FAKE_PI_MODE;
    if (prevTimeoutEnv === undefined) delete process.env.PI_SUBAGENT_TIMEOUT_MS;
    else process.env.PI_SUBAGENT_TIMEOUT_MS = prevTimeoutEnv;
    process.env.PATH = prevPath;
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  }
}

// Lazy discovery wrapper parity against agent-discovery-core
{
  const parityRoot = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-parity-"));
  try {
    const projAgents = path.join(parityRoot, ".pi", "agents");
    fs.mkdirSync(projAgents, { recursive: true });
    fs.writeFileSync(
      path.join(projAgents, "parity-agent.md"),
      "---\nname: parity-agent\ndescription: Parity check\ntools: Read, Glob\nmodel: High\n---\nParity body\n",
    );
    clearAgentDiscoveryCache();
    const viaWrapperDir = loadAgentsFromDir(projAgents, "project");
    const viaCoreDir = loadAgentsFromDirCore(projAgents, "project");
    eq("lazy wrapper parity: loadAgentsFromDir matches core", viaWrapperDir, viaCoreDir);

    const viaWrapperForTest = loadAgentsFromDirForTest(projAgents, "project");
    const viaCoreForTest = loadAgentsFromDirForTestCore(projAgents, "project");
    eq("lazy wrapper parity: loadAgentsFromDirForTest matches core", viaWrapperForTest, viaCoreForTest);

    const viaWrapperDiscover = discoverAgents(parityRoot);
    const viaCoreDiscover = discoverAgentsCore(parityRoot);
    eq("lazy wrapper parity: discoverAgents matches core", viaWrapperDiscover, viaCoreDiscover);

    eq("lazy wrapper parity: mapToolNames matches core", mapToolNames("Read, Glob, Grep"), mapToolNamesCore("Read, Glob, Grep"));
    eq(
      "lazy wrapper parity: resolveModelTier matches core",
      resolveModelTier("High", { trigger: "rate_limit" }),
      resolveModelTierCore("High", { trigger: "rate_limit" }),
    );
    eq(
      "lazy wrapper parity: toChildCliModelArg matches core",
      toChildCliModelArg("antigravity-cli/gemini-3.8-flash"),
      toChildCliModelArgCore("antigravity-cli/gemini-3.8-flash"),
    );
  } finally {
    fs.rmSync(parityRoot, { recursive: true, force: true });
  }
}

// buildSubagentCliArgs essential extension path caching, deduplication, and bounded LRU eviction
{
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ext-cache-test-"));
  try {
    const dirA = path.join(cacheRoot, "dirA");
    const dirB = path.join(cacheRoot, "dirB");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    fs.writeFileSync(path.join(dirA, "security-gate.ts"), "");
    fs.writeFileSync(path.join(dirB, "security-gate.ts"), "");
    fs.writeFileSync(path.join(dirB, "vald-guard.ts"), "");

    clearEssentialExtensionsCache();
    eq("clearEssentialExtensionsCache resets cache size to 0", getEssentialExtensionsCacheSizeForTest(), 0);

    // First-seen order preservation & deduplication when extensionsDir === hooksPiDir (with trailing slash)
    const dedupArgs = buildSubagentCliArgs({
      effectiveTools: ["read"],
      task: "dedup",
      extensionsDir: dirA,
      hooksPiDir: dirB,
      fullExtensions: false,
    });
    const secIdxA = dedupArgs.indexOf(path.join(dirA, "security-gate.ts"));
    const secIdxB = dedupArgs.indexOf(path.join(dirB, "security-gate.ts"));
    const valdIdxB = dedupArgs.indexOf(path.join(dirB, "vald-guard.ts"));
    check(
      "buildSubagentCliArgs preserves first-seen extDirs priority (dirA over dirB)",
      secIdxA >= 0 && secIdxB === -1 && valdIdxB >= 0,
      `secIdxA=${secIdxA}, secIdxB=${secIdxB}, valdIdxB=${valdIdxB}`,
    );

    const dupDirArgs = buildSubagentCliArgs({
      effectiveTools: ["read"],
      task: "dup-dir",
      extensionsDir: dirA,
      hooksPiDir: `${dirA}${path.sep}`,
      fullExtensions: false,
    });
    const secCount = dupDirArgs.filter((a) => a === path.join(dirA, "security-gate.ts")).length;
    check("buildSubagentCliArgs deduplicates identical resolved extDirs", secCount === 1, `secCount=${secCount}`);

    // Cache hit & invalidation via clearEssentialExtensionsCache()
    const invDir = path.join(cacheRoot, "inv");
    fs.mkdirSync(invDir, { recursive: true });
    const invSec = path.join(invDir, "security-gate.ts");
    const invVald = path.join(invDir, "vald-guard.ts");
    fs.writeFileSync(invSec, "");

    clearEssentialExtensionsCache();
    const firstArgs = buildSubagentCliArgs({
      effectiveTools: ["read"],
      task: "cache-1",
      extensionsDir: invDir,
      hooksPiDir: invDir,
      fullExtensions: false,
    });
    fs.unlinkSync(invSec);
    fs.writeFileSync(invVald, "");

    // Trailing slash resolves to the same cache key and returns cached paths
    const cachedArgs = buildSubagentCliArgs({
      effectiveTools: ["read"],
      task: "cache-2",
      extensionsDir: `${invDir}${path.sep}`,
      hooksPiDir: invDir,
      fullExtensions: false,
    });
    check(
      "buildSubagentCliArgs hits extension-path cache for normalized identical key",
      cachedArgs.includes(invSec) && !cachedArgs.includes(invVald) && firstArgs.includes(invSec),
    );

    clearEssentialExtensionsCache();
    const refreshedArgs = buildSubagentCliArgs({
      effectiveTools: ["read"],
      task: "cache-3",
      extensionsDir: invDir,
      hooksPiDir: invDir,
      fullExtensions: false,
    });
    check(
      "clearEssentialExtensionsCache invalidates cached extension paths",
      !refreshedArgs.includes(invSec) && refreshedArgs.includes(invVald),
    );

    // Bounded LRU eviction (max 32 entries)
    clearEssentialExtensionsCache();
    const hotDir = path.join(cacheRoot, "hot");
    fs.mkdirSync(hotDir, { recursive: true });
    const hotSec = path.join(hotDir, "security-gate.ts");
    const hotVald = path.join(hotDir, "vald-guard.ts");
    fs.writeFileSync(hotSec, "");
    buildSubagentCliArgs({
      effectiveTools: ["read"],
      task: "hot-init",
      extensionsDir: hotDir,
      hooksPiDir: hotDir,
      fullExtensions: false,
    });
    fs.unlinkSync(hotSec);
    fs.writeFileSync(hotVald, "");

    for (let i = 0; i < 31; i++) {
      buildSubagentCliArgs({
        effectiveTools: ["read"],
        task: `fill-${i}`,
        extensionsDir: path.join(cacheRoot, `extra-${i}`),
        fullExtensions: false,
      });
    }
    // Touch hotDir to refresh its LRU position before inserting the 33rd entry
    const hotHitArgs = buildSubagentCliArgs({
      effectiveTools: ["read"],
      task: "hot-refresh",
      extensionsDir: hotDir,
      hooksPiDir: hotDir,
      fullExtensions: false,
    });
    buildSubagentCliArgs({
      effectiveTools: ["read"],
      task: "evict-oldest",
      extensionsDir: path.join(cacheRoot, "extra-32"),
      fullExtensions: false,
    });
    const hotAfterEvict = buildSubagentCliArgs({
      effectiveTools: ["read"],
      task: "hot-after",
      extensionsDir: hotDir,
      hooksPiDir: hotDir,
      fullExtensions: false,
    });
    check(
      "essentialExtensionsCache enforces max 32 bounded LRU eviction",
      getEssentialExtensionsCacheSizeForTest() === 32 &&
        hotHitArgs.includes(hotSec) &&
        hotAfterEvict.includes(hotSec) &&
        !hotAfterEvict.includes(hotVald),
      `size=${getEssentialExtensionsCacheSizeForTest()}`,
    );
    clearEssentialExtensionsCache();
  } finally {
    fs.rmSync(cacheRoot, { recursive: true, force: true });
  }
}

// Cycle 26: validateWorkflowDag Kahn topological validation & executeWorkflowDag single-pass progress accounting
{
  const blankId = validateWorkflowDag([{ id: "   ", agent: "go-expert", task: "noop" }]);
  check(
    "validateWorkflowDag: whitespace-only step id rejected",
    !blankId.valid && blankId.error?.includes("valid non-empty 'id'") === true,
  );

  const dupStep = validateWorkflowDag([
    { id: "same", agent: "go-expert", task: "t1" },
    { id: "other", agent: "go-expert", task: "t2" },
    { id: "same", agent: "rust-expert", task: "t3" },
  ]);
  check(
    "validateWorkflowDag: non-adjacent duplicate step id rejected with Duplicate",
    !dupStep.valid && dupStep.error?.includes("Duplicate") === true,
  );

  const lateUnknownDep = validateWorkflowDag([
    { id: "s1", agent: "go-expert", task: "t1" },
    { id: "s2", agent: "go-expert", task: "t2", dependsOn: ["s1", "missing-step"] },
  ]);
  check(
    "validateWorkflowDag: multi-dep unknown step rejected",
    !lateUnknownDep.valid && lateUnknownDep.error?.includes("unknown step") === true,
  );

  const lateSelfDep = validateWorkflowDag([
    { id: "s1", agent: "go-expert", task: "t1" },
    { id: "s2", agent: "go-expert", task: "t2", dependsOn: ["s1", "s2"] },
  ]);
  check(
    "validateWorkflowDag: multi-dep self-dependency rejected",
    !lateSelfDep.valid && lateSelfDep.error?.includes("cannot depend on itself") === true,
  );

  const threeCycle = validateWorkflowDag([
    { id: "n1", agent: "go-expert", task: "t1", dependsOn: ["n3"] },
    { id: "n2", agent: "go-expert", task: "t2", dependsOn: ["n1"] },
    { id: "n3", agent: "go-expert", task: "t3", dependsOn: ["n2"] },
  ]);
  check(
    "validateWorkflowDag: 3-node cycle rejected with Cycle detected",
    !threeCycle.valid && threeCycle.error?.includes("Cycle detected") === true,
  );

  const prefixThenCycle = validateWorkflowDag([
    { id: "ok-root", agent: "go-expert", task: "root" },
    { id: "cyc-a", agent: "go-expert", task: "a", dependsOn: ["ok-root", "cyc-b"] },
    { id: "cyc-b", agent: "go-expert", task: "b", dependsOn: ["cyc-a"] },
  ]);
  check(
    "validateWorkflowDag: acyclic prefix excluded when reporting downstream cycle step",
    !prefixThenCycle.valid &&
      prefixThenCycle.error?.includes("Cycle detected") === true &&
      prefixThenCycle.error?.includes('"cyc-a"') === true,
    prefixThenCycle.error,
  );

  const dupValidDep = validateWorkflowDag([
    { id: "base", agent: "go-expert", task: "base" },
    { id: "child", agent: "go-expert", task: "child", dependsOn: ["base", "base"] },
  ]);
  check("validateWorkflowDag: duplicate valid dependsOn entries deduplicated cleanly", dupValidDep.valid);

  const deepLinear: WorkflowStep[] = Array.from({ length: 2500 }, (_, i) => ({
    id: `deep-${i}`,
    agent: "go-expert",
    task: "noop",
    ...(i > 0 ? { dependsOn: [`deep-${i - 1}`] } : {}),
  }));
  check("validateWorkflowDag: 2500-step deep linear chain validates iteratively without stack overflow", validateWorkflowDag(deepLinear).valid);

  const dagFakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "dag-fake-pi-"));
  const dagNoGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "dag-nogit-"));
  const dagRepo = fs.mkdtempSync(path.join(os.tmpdir(), "dag-wt-repo-"));
  const origPath = process.env.PATH ?? "";
  try {
    fs.writeFileSync(
      path.join(dagFakeBin, "pi"),
      `#!/bin/sh
for last in "$@"; do :; done
case "$last" in
  *FAIL_STEP*)
    echo "simulated step failure" >&2
    exit 1
    ;;
  WRITE_FILE:*)
    fname="\${last#WRITE_FILE:}"
    printf 'ok-%s\\n' "$fname" > "$fname"
    printf 'wrote %s\\n' "$fname"
    exit 0
    ;;
  *)
    printf '%s\\n' "$last"
    exit 0
    ;;
esac
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${dagFakeBin}:${origPath}`;

    const dagAgents = [
      {
        name: "dag-worker",
        description: "DAG test worker",
        tools: ["read", "write"],
        systemPrompt: "",
        source: "project" as const,
        filePath: "/tmp/dag-worker.md",
      },
    ];

    const summaries: string[] = [];
    const mixedDag = await executeWorkflowDag(
      dagNoGitDir,
      dagAgents,
      [
        // Intentionally includes "Skipped:" in a succeeded step's stdout to verify single-pass disjoint counting
        { id: "ok-1", agent: "dag-worker", task: "suite ok (0 Skipped: none)", retries: 1 },
        { id: "ok-2", agent: "dag-worker", task: "after:{ok-1.output}", dependsOn: ["ok-1"], retries: 1 },
        { id: "bad-1", agent: "dag-worker", task: "FAIL_STEP", retries: 1 },
        { id: "skip-1", agent: "dag-worker", task: "blocked-1", dependsOn: ["bad-1"], retries: 1 },
        { id: "skip-2", agent: "dag-worker", task: "blocked-2", dependsOn: ["skip-1"], retries: 1 },
      ],
      {
        correlationId: `c26-dag-progress-${Date.now()}`,
        onUpdate: (partial) => {
          const txt = partial.content[0]?.text ?? "";
          if (txt) summaries.push(txt);
        },
        makeDetails: (results) => ({ mode: "workflow", results }),
      },
    );

    const progressRe =
      /^\[Workflow DAG\] Progress: (\d+)\/5 \| Active: (\d+) \| Succeeded: (\d+) \| Failed: (\d+) \| Skipped: (\d+)$/;
    const allPartitionsExact =
      summaries.length > 0 &&
      summaries.every((line) => {
        const m = progressRe.exec(line);
        if (!m) return false;
        const totalDone = Number(m[1]);
        const succ = Number(m[3]);
        const failCnt = Number(m[4]);
        const skipCnt = Number(m[5]);
        return totalDone === succ + failCnt + skipCnt;
      });
    const finalSummary = summaries[summaries.length - 1] ?? "";
    check(
      "executeWorkflowDag: broadcastProgress emits exact disjoint single-pass counts on every update",
      allPartitionsExact,
      JSON.stringify(summaries),
    );
    check(
      "executeWorkflowDag: final progress summary reports Succeeded: 2 | Failed: 1 | Skipped: 2",
      !mixedDag.allSucceeded &&
        mixedDag.results.length === 5 &&
        finalSummary.includes("Progress: 5/5") &&
        finalSummary.includes("Succeeded: 2 | Failed: 1 | Skipped: 2"),
      finalSummary,
    );

    const { execSync } = await import("node:child_process");
    execSync("git init -q && git -c user.email=a@b -c user.name=a -c commit.gpgsign=false commit -q --allow-empty -m init", {
      cwd: dagRepo,
    });
    const wtSummaries: string[] = [];
    const wtDag = await executeWorkflowDag(
      dagRepo,
      dagAgents,
      [
        { id: "wt-1", agent: "dag-worker", task: "WRITE_FILE:mod1.txt", worktree: true, ownsPaths: ["mod1.txt"], retries: 1 },
        { id: "wt-2", agent: "dag-worker", task: "WRITE_FILE:mod2.txt", worktree: true, ownsPaths: ["mod2.txt"], retries: 1 },
        { id: "wt-3", agent: "dag-worker", task: "WRITE_FILE:mod1.txt", worktree: true, ownsPaths: ["mod1.txt"], dependsOn: ["wt-1"], retries: 1 },
      ],
      {
        correlationId: `c26-dag-wt-${Date.now()}`,
        onUpdate: (partial) => {
          const txt = partial.content[0]?.text ?? "";
          if (txt) wtSummaries.push(txt);
        },
        makeDetails: (results) => ({ mode: "workflow", results }),
      },
    );
    const lastWtSummary = wtSummaries[wtSummaries.length - 1] ?? "";
    check(
      "executeWorkflowDag: worktree + ownsPaths multi-step DAG reuses cached cores and succeeds",
      wtDag.allSucceeded &&
        wtDag.results.length === 3 &&
        lastWtSummary.includes("Progress: 3/3") &&
        lastWtSummary.includes("Succeeded: 3 | Failed: 0 | Skipped: 0"),
      lastWtSummary,
    );
  } finally {
    process.env.PATH = origPath;
    fs.rmSync(dagFakeBin, { recursive: true, force: true });
    fs.rmSync(dagNoGitDir, { recursive: true, force: true });
    fs.rmSync(dagRepo, { recursive: true, force: true });
  }
}

// Cycle 35 Lane B: agent-discovery-core parser, TOCTOU/FIFO/DT_UNKNOWN, word-boundary sub-routes, and HOME discovery
{
  const c35Root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-c35-lane-b-"));
  const origHome = process.env.HOME;
  try {
    clearAgentDiscoveryCache();

    // 1. Quote-aware flow array tools & inline comment preservation
    const parseDir = path.join(c35Root, "parse");
    fs.mkdirSync(parseDir, { recursive: true });
    fs.writeFileSync(
      path.join(parseDir, "flow-tools.md"),
      `---
name: flow-tools
description: Quote-aware flow array
tools: ["Read", "Bash(git log, diff)", 'Write', Glob] # inline comment
---
Flow body.
`,
    );

    // 2. Prototype-pollution guard + forbidden block-scalar / list skipping
    fs.writeFileSync(
      path.join(parseDir, "proto-guard.md"),
      `---
__proto__: |
  name: hijacked-proto
  description: polluted-proto
constructor: >
  model: High
  tools: Write
prototype:
  - name: hijacked-list
name: safe-agent
description: Clean description
tools: Read
---
Safe body.
`,
    );

    const parsedAgents = loadAgentsFromDirCore(parseDir, "project");
    const flowAgent = parsedAgents.find((a) => a.name === "flow-tools");
    const safeAgent = parsedAgents.find((a) => a.name === "safe-agent");
    eq(
      "C35: parseFrontmatter preserves commas inside quoted [...] flow arrays",
      flowAgent?.tools,
      ["read", "bash(git log, diff)", "write", "find", "ls"],
    );
    check(
      "C35: parseFrontmatter blocks __proto__/constructor/prototype and discards their block/list lines",
      Boolean(safeAgent) &&
        safeAgent?.name === "safe-agent" &&
        safeAgent?.description === "Clean description" &&
        safeAgent?.modelTier === undefined &&
        JSON.stringify(safeAgent?.tools) === JSON.stringify(["read"]) &&
        !("polluted-proto" in ({} as Record<string, unknown>)) &&
        parsedAgents.every((a) => a.name !== "hijacked-proto" && a.name !== "hijacked-list"),
      JSON.stringify(safeAgent),
    );

    // 3. Word-boundary sub-route classification (no false substring matches)
    eq(
      "C35: resolveModelTier word-boundary: Docker does not false-match doc -> web_research",
      resolveModelTierCore("Low", { task: "Configure Docker container" }),
      "opencode-go/deepseek-v4.1-flash",
    );
    eq(
      "C35: resolveModelTier word-boundary: Docker + code tools stays on code_research",
      resolveModelTierCore("Low", { tools: ["read", "bash"], prompt: "Manage Docker Compose and Dockerfile builds" }),
      "opencode-go/deepseek-v4.1-flash",
    );
    eq(
      "C35: resolveModelTier word-boundary: fast does not false-match ast and suppress web_research",
      resolveModelTierCore("Low", { task: "fast research on HTTP/3" }),
      "antigravity-cli/gemini-4-hydrogen",
    );
    eq(
      "C35: resolveModelTier word-boundary: last does not false-match ast and suppress web_research",
      resolveModelTierCore("Low", { tools: [], task: "last documentation lookup" }),
      "antigravity-cli/gemini-4-hydrogen",
    );
    eq(
      "C35: resolveModelTier word-boundary: genuine AST keyword still routes to code_research",
      resolveModelTierCore("Low", { task: "parse AST nodes for docs" }),
      "opencode-go/deepseek-v4.1-flash",
    );

    // 4. FIFO, oversize > 1 MiB, plain dir .md skipped safely while symlinked .md still loads
    const ioDir = path.join(c35Root, "io");
    const extTargetDir = path.join(c35Root, "ext-targets");
    fs.mkdirSync(ioDir, { recursive: true });
    fs.mkdirSync(extTargetDir, { recursive: true });
    fs.writeFileSync(
      path.join(ioDir, "regular.md"),
      "---\nname: regular-ok\ndescription: Normal agent\ntools: Read\n---\nRegular.\n",
    );
    const linkedTarget = path.join(extTargetDir, "linked-ok.md");
    fs.writeFileSync(
      linkedTarget,
      "---\nname: linked-ok\ndescription: Symlinked agent\ntools: Grep\n---\nLinked.\n",
    );
    fs.symlinkSync(linkedTarget, path.join(ioDir, "linked-ok.md"));
    fs.writeFileSync(
      path.join(ioDir, "oversize.md"),
      `---\nname: oversize\ndescription: Too large\n---\n${"x".repeat(1024 * 1024 + 1)}`,
    );
    fs.mkdirSync(path.join(ioDir, "plain-dir.md"));
    const { spawnSync } = await import("node:child_process");
    const fifoPath = path.join(ioDir, "trap.md");
    const mkfifoRes = spawnSync("mkfifo", [fifoPath]);
    const hasFifo = !mkfifoRes.error && mkfifoRes.status === 0;

    clearAgentDiscoveryCache();
    const ioLoaded = loadAgentsFromDirCore(ioDir, "project");
    const ioCached = loadAgentsFromDirCore(ioDir, "project");
    const ioNames = ioLoaded.map((a) => a.name).sort();
    const ioCachedNames = ioCached.map((a) => a.name).sort();
    check(
      `C35: loadAgentsFromDir skips ${hasFifo ? "FIFO/" : ""}oversize/dir .md without blocking and loads symlinked .md`,
      JSON.stringify(ioNames) === JSON.stringify(["linked-ok", "regular-ok"]) &&
        JSON.stringify(ioCachedNames) === JSON.stringify(["linked-ok", "regular-ok"]),
      `got ${JSON.stringify(ioNames)}`,
    );

    // 5. DT_UNKNOWN Dirent resilience (sshfs/FUSE where isFile/isSymbolicLink/isDirectory all return false)
    const dtDir = path.join(c35Root, "dt-unknown");
    fs.mkdirSync(dtDir, { recursive: true });
    fs.writeFileSync(
      path.join(dtDir, "fuse-agent.md"),
      "---\nname: fuse-agent\ndescription: DT_UNKNOWN agent\ntools: Read\n---\nFUSE body.\n",
    );
    fs.mkdirSync(path.join(dtDir, "fuse-dir.md"));
    const origIsFile = fs.Dirent.prototype.isFile;
    const origIsSymlink = fs.Dirent.prototype.isSymbolicLink;
    const origIsDir = fs.Dirent.prototype.isDirectory;
    try {
      clearAgentDiscoveryCache();
      fs.Dirent.prototype.isFile = () => false;
      fs.Dirent.prototype.isSymbolicLink = () => false;
      fs.Dirent.prototype.isDirectory = () => false;
      const dtLoaded = loadAgentsFromDirCore(dtDir, "project");
      check(
        "C35: loadAgentsFromDir loads .md and ignores dir .md under DT_UNKNOWN dirents",
        dtLoaded.length === 1 && dtLoaded[0].name === "fuse-agent",
        `got ${JSON.stringify(dtLoaded.map((a) => a.name))}`,
      );
    } finally {
      fs.Dirent.prototype.isFile = origIsFile;
      fs.Dirent.prototype.isSymbolicLink = origIsSymlink;
      fs.Dirent.prototype.isDirectory = origIsDir;
    }

    // 6. discoverAgents honors process.env.HOME dynamically
    const fakeHome = path.join(c35Root, "fake-home");
    const fakeCwd = path.join(c35Root, "fake-cwd");
    fs.mkdirSync(path.join(fakeHome, ".pi", "agent", "agents"), { recursive: true });
    fs.mkdirSync(path.join(fakeCwd, ".pi", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".pi", "agent", "agents", "home-only.md"),
      "---\nname: home-only\ndescription: From dynamic HOME\ntools: Read\n---\nHome.\n",
    );
    fs.writeFileSync(
      path.join(fakeCwd, ".pi", "agents", "proj-only.md"),
      "---\nname: proj-only\ndescription: From project cwd\ntools: Edit\n---\nProject.\n",
    );
    clearAgentDiscoveryCache();
    process.env.HOME = fakeHome;
    const discovered = discoverAgentsCore(fakeCwd);
    const homeAgent = discovered.find((a) => a.name === "home-only");
    const projAgent = discovered.find((a) => a.name === "proj-only");
    check(
      "C35: discoverAgents honors process.env.HOME for user agent directory",
      homeAgent?.source === "user" && projAgent?.source === "project" && discovered.length === 2,
      JSON.stringify(discovered.map((a) => `${a.source}:${a.name}`)),
    );
  } finally {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    clearAgentDiscoveryCache();
    fs.rmSync(c35Root, { recursive: true, force: true });
  }
}

// Cycle 39 Lane A: UTF-8 split-chunk streaming, hasExited SIGKILL escalation, inherited-FD exit-vs-close,
// chain {previous} redaction/bounding, capTaskOutput 0o600 temp files, SubagentResultEnvelope & parallel cap,
// and per-repo worktree mutex serialization
{
  const c39BinDir = fs.mkdtempSync(path.join(os.tmpdir(), "c39-fake-pi-"));
  const c39Proj = fs.mkdtempSync(path.join(os.tmpdir(), "c39-proj-"));
  const c39OrigPath = process.env.PATH ?? "";
  const c39OrigMode = process.env.FAKE_PI_MODE;
  const createdLogs: string[] = [];
  let leakedChildPid: number | undefined;

  try {
    const gcPidFile = path.join(c39BinDir, "grandchild.pid");
    fs.writeFileSync(
      path.join(c39BinDir, "pi"),
      `#!/bin/sh
if [ "$FAKE_PI_MODE" = "utf8_split" ]; then
  bun -e '
    const a = Buffer.from("あ🚀", "utf8");
    process.stdout.write(a.subarray(0, 2));
    setTimeout(() => {
      process.stdout.write(a.subarray(2, 5));
      setTimeout(() => {
        process.stdout.write(a.subarray(5));
        process.exit(0);
      }, 25);
    }, 25);
  '
  exit $?
fi
if [ "$FAKE_PI_MODE" = "ignore_term" ]; then
  trap '' TERM
  sleep 30
  exit 0
fi
if [ "$FAKE_PI_MODE" = "inherited_fd" ]; then
  printf 'parent-done\n'
  (sleep 10) &
  echo $! > "${gcPidFile}"
  exit 0
fi
if [ "$FAKE_PI_MODE" = "parent_pid" ]; then
  printf 'ppid=%s\n' "$PI_PARENT_PID"
  exit 0
fi
if [ "$FAKE_PI_MODE" = "chain_secret" ]; then
  for last in "$@"; do :; done
  case "$last" in
    STEP1_BIG)
      python3 -c 'print("secret api_key=supersecret999 Bearer ghp_1234567890abcdef1234 " + ("X" * 5200))' 2>/dev/null || {
        printf 'secret api_key=supersecret999 Bearer ghp_1234567890abcdef1234 '
        printf '%0.sX' $(seq 1 5200)
        printf '\n'
      }
      exit 0
      ;;
    *)
      printf '%s\n' "$last"
      exit 0
      ;;
  esac
fi
for last in "$@"; do :; done
printf '%s\n' "$last"
`,
      { mode: 0o755 },
    );

    fs.mkdirSync(path.join(c39Proj, ".pi", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(c39Proj, ".pi", "agents", "c39-worker.md"),
      "---\nname: c39-worker\ndescription: C39 worker\ntools: Read\n---\n",
    );
    const c39Agents = [
      {
        name: "c39-worker",
        description: "C39 worker",
        tools: ["read"],
        systemPrompt: "",
        source: "project" as const,
        filePath: path.join(c39Proj, ".pi", "agents", "c39-worker.md"),
      },
    ];

    process.env.PATH = `${c39BinDir}:${c39OrigPath}`;

    // 1. Split multi-byte UTF-8 streaming decode + coalesced onUpdate + PI_PARENT_PID + envelope
    process.env.FAKE_PI_MODE = "utf8_split";
    const utf8Updates: string[] = [];
    const utf8Res = await runSingleAgent(c39Proj, c39Agents, "c39-worker", "utf8", {
      retries: 1,
      onUpdate: (partial) => {
        utf8Updates.push(partial.content[0]?.text ?? "");
      },
      makeDetails: (results) => ({ mode: "single", results }),
    });
    check(
      "C39: split multi-byte UTF-8 chunks decode cleanly without U+FFFD",
      utf8Res.exitCode === 0 &&
        utf8Res.stdout.trim() === "あ🚀" &&
        !utf8Res.stdout.includes("\uFFFD") &&
        utf8Updates.length >= 1 &&
        utf8Updates[utf8Updates.length - 1] === "あ🚀" &&
        utf8Updates.every((u) => !u.includes("\uFFFD")),
      `stdout=${JSON.stringify(utf8Res.stdout)}, updates=${JSON.stringify(utf8Updates)}`,
    );
    check(
      "C39: SubagentResultEnvelope populated on runSingleAgent success",
      utf8Res.envelope?.schemaVersion === 1 &&
        utf8Res.envelope.status === "success" &&
        utf8Res.envelope.exitCode === 0 &&
        utf8Res.envelope.summary === "あ🚀" &&
        typeof utf8Res.envelope.durationMs === "number" &&
        utf8Res.envelope.durationMs >= 0,
      JSON.stringify(utf8Res.envelope),
    );

    process.env.FAKE_PI_MODE = "parent_pid";
    const ppidRes = await runSingleAgent(c39Proj, c39Agents, "c39-worker", "ppid", { retries: 1 });
    check(
      "C39: child receives PI_PARENT_PID matching current process.pid",
      ppidRes.exitCode === 0 && ppidRes.stdout.trim() === `ppid=${process.pid}`,
      JSON.stringify(ppidRes.stdout),
    );

    // 2. Inherited-FD exit-vs-close recovery (grandchild holds stdout open after parent exits)
    process.env.FAKE_PI_MODE = "inherited_fd";
    const tFd0 = performance.now();
    const fdRes = await runSingleAgent(c39Proj, c39Agents, "c39-worker", "fd", { retries: 1 });
    const fdElapsed = performance.now() - tFd0;
    if (fs.existsSync(gcPidFile)) {
      const parsed = Number.parseInt(fs.readFileSync(gcPidFile, "utf-8").trim(), 10);
      if (Number.isFinite(parsed) && parsed > 0) leakedChildPid = parsed;
    }
    check(
      "C39: exit-vs-close stdio-drain grace settles cleanly when grandchild holds stdout FD",
      fdRes.exitCode === 0 &&
        fdRes.stdout.trim() === "parent-done" &&
        fdElapsed < 2500 &&
        getActiveSubagentPgidsCountForTest() === 0,
      `elapsed=${Math.round(fdElapsed)}ms, exit=${fdRes.exitCode}, stdout=${JSON.stringify(fdRes.stdout)}`,
    );

    // 3. hasExited SIGKILL escalation when child traps SIGTERM
    process.env.FAKE_PI_MODE = "ignore_term";
    const tKill0 = performance.now();
    const killRes = await runSingleAgent(c39Proj, c39Agents, "c39-worker", "trap-term", {
      timeoutMs: 80,
      retries: 1,
    });
    const killElapsed = performance.now() - tKill0;
    check(
      "C39: hasExited SIGKILL escalation kills SIGTERM-ignoring child within ~4s",
      killRes.exitCode !== 0 &&
        killRes.stderr.includes("[Subagent timed out after 80ms]") &&
        killRes.envelope?.status === "timed_out" &&
        killRes.envelope?.timedOut === true &&
        killElapsed >= 2500 &&
        killElapsed < 5500 &&
        getActiveSubagentPgidsCountForTest() === 0,
      `elapsed=${Math.round(killElapsed)}ms, exit=${killRes.exitCode}`,
    );

    // 4. Chain-mode {previous} secret redaction & >4KB bounding via formatBoundedDagHandoff
    process.env.FAKE_PI_MODE = "chain_secret";
    const chainBounded = await executeSubagentTool(
      {
        chain: [
          { agent: "c39-worker", task: "STEP1_BIG" },
          { agent: "c39-worker", task: "STEP2:{previous}" },
        ],
      },
      undefined,
      undefined,
      { cwd: c39Proj },
    );
    const chainText = chainBounded.content[0]?.text ?? "";
    check(
      "C39: chain-mode {previous} redacts secrets and bounds >4KB handoff",
      !chainBounded.isError &&
        chainText.startsWith("STEP2:") &&
        !chainText.includes("supersecret999") &&
        !chainText.includes("ghp_1234567890abcdef1234") &&
        chainText.includes("DAG handoff from") &&
        Buffer.byteLength(chainText, "utf-8") <= 4096 + 32,
      `bytes=${Buffer.byteLength(chainText, "utf-8")}`,
    );

    // 5. capTaskOutput hardened temp log creation (0o600 + unique random suffix)
    const bigSample = "secure-log-line\n".repeat(400);
    const capped1 = capTaskOutput("sec-agent", bigSample, 200);
    const capped2 = capTaskOutput("sec-agent", bigSample, 200);
    const m1 = /Full log: ([^\s.]+\.log)/.exec(capped1);
    const m2 = /Full log: ([^\s.]+\.log)/.exec(capped2);
    const logPath1 = m1?.[1] ?? "";
    const logPath2 = m2?.[1] ?? "";
    if (logPath1) createdLogs.push(logPath1);
    if (logPath2) createdLogs.push(logPath2);
    check(
      "C39: capTaskOutput writes unique 0o600 temp log files in os.tmpdir()",
      Boolean(logPath1 && logPath2) &&
        logPath1 !== logPath2 &&
        fs.existsSync(logPath1) &&
        (fs.statSync(logPath1).mode & 0o777) === 0o600 &&
        fs.readFileSync(logPath1, "utf-8") === bigSample,
      `log1=${logPath1}, mode=${logPath1 && fs.existsSync(logPath1) ? (fs.statSync(logPath1).mode & 0o777).toString(8) : "missing"}`,
    );

    // 6. Parallel aggregate summary cap + transcript offload
    const bigParallelResults = Array.from({ length: 4 }, (_, idx) => ({
      agent: `worker-${idx}`,
      agentSource: "project",
      task: "t",
      exitCode: 0,
      stdout: `ITEM_${idx}_START ` + "A".repeat(1500) + ` ITEM_${idx}_END`,
      stderr: "",
    }));
    const cappedAgg = formatParallelAggregateSummary(bigParallelResults, 4, 2200);
    const aggLogMatch = /Full transcript: ([^\s.]+\.log)/.exec(cappedAgg);
    const aggLogPath = aggLogMatch?.[1] ?? "";
    if (aggLogPath) createdLogs.push(aggLogPath);
    check(
      "C39: formatParallelAggregateSummary bounds oversized parallel summaries and writes 0o600 transcript",
      MAX_AGGREGATE_PARALLEL_CHARS === 128 * 1024 &&
        cappedAgg.length <= 2200 &&
        cappedAgg.includes("Aggregate output capped") &&
        Boolean(aggLogPath) &&
        fs.existsSync(aggLogPath) &&
        (fs.statSync(aggLogPath).mode & 0o777) === 0o600,
      `len=${cappedAgg.length}, aggLog=${aggLogPath}`,
    );

    // 7. Per-repo worktree mutex serialization (withRepoWorktreeMutex)
    let activeSame = 0;
    let maxActiveSame = 0;
    const orderSame: number[] = [];
    const mutexLink = path.join(c39BinDir, "proj-link");
    fs.symlinkSync(c39Proj, mutexLink);
    await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        withRepoWorktreeMutex(idx % 2 === 0 ? c39Proj : mutexLink, async () => {
          activeSame++;
          if (activeSame > maxActiveSame) maxActiveSame = activeSame;
          await new Promise((r) => setTimeout(r, 8));
          orderSame.push(idx);
          activeSame--;
        }),
      ),
    );
    eq("C39: withRepoWorktreeMutex serializes concurrent ops for canonical repo path", maxActiveSame, 1);
    eq("C39: withRepoWorktreeMutex preserves FIFO completion across all 6 callers", orderSame.length, 6);
  } finally {
    if (leakedChildPid !== undefined) {
      try {
        process.kill(leakedChildPid, "SIGKILL");
      } catch {}
    }
    if (c39OrigMode === undefined) delete process.env.FAKE_PI_MODE;
    else process.env.FAKE_PI_MODE = c39OrigMode;
    process.env.PATH = c39OrigPath;
    for (const p of createdLogs) {
      try {
        fs.unlinkSync(p);
      } catch {}
    }
    fs.rmSync(c39BinDir, { recursive: true, force: true });
    fs.rmSync(c39Proj, { recursive: true, force: true });
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
