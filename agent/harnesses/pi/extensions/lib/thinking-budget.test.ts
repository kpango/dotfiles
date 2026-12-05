import {
  registerThinkingBudget as thinkingBudgetExt,
  clampThinkingLevelDown,
  computeOptimalThinkingLevel,
  computeReasoningSandwichLevel,
  estimateTokenCostSavings,
  inferSandwichPhase,
  isInvalidEffortErrorMessage,
  resolveModelFamilyGuidance,
} from "../model-hub";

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

// 1. Claude model optimization
const claudeExplore = computeOptimalThinkingLevel("explore", "anthropic/claude-sonnet-5-5");
check("Claude explore gets low thinking", claudeExplore.recommendedLevel === "low");

const claudeReview = computeOptimalThinkingLevel("review", "anthropic/claude-opus-5-5");
check("Claude review gets max thinking", claudeReview.recommendedLevel === "max");

const claudeImpl = computeOptimalThinkingLevel("implement", "anthropic/claude-sonnet-5-5");
check("Claude implement gets high thinking", claudeImpl.recommendedLevel === "high");

// 2. Gemini model optimization
const geminiResearch = computeOptimalThinkingLevel("research", "antigravity-cli/gemini-4-hydrogen");
check("Gemini research gets low thinking", geminiResearch.recommendedLevel === "low");

const geminiReview = computeOptimalThinkingLevel("review", "antigravity-cli/gemini-4-argon");
check("Gemini review gets high thinking", geminiReview.recommendedLevel === "high");

// 3. Prompt cache savings estimation
const savings = estimateTokenCostSavings(100000, 0.8);
check("Token cache estimate tracks cached volume", savings.cachedTokens === 80000);
check("Token cache savings ratio is ~72%", savings.savingsRatioPercent === 72);

// 4. Reasoning Sandwich (pi-agent-improvement.pdf #9)
check("sandwich phase: initial prompt -> plan", inferSandwichPhase([], "architect the cache layer") === "plan");
check("sandwich phase: after edit -> implement", inferSandwichPhase(["read", "edit"], "apply next fix") === "implement");
check("sandwich phase: edit followed by read/grep stays implement (no premature verify jump)", inferSandwichPhase(["edit", "read", "grep", "read"], "continue fixing next file") === "implement");
check("sandwich phase: edit followed by lsp enters verify", inferSandwichPhase(["edit", "lsp"], "inspect diagnostics") === "verify");
check("sandwich phase: edit followed by bash test enters verify", inferSandwichPhase(["edit", "bash"], "inspect test output") === "verify");
check("sandwich phase: verify prompt -> verify", inferSandwichPhase(["edit"], "run verify tests before commit") === "verify");
check("sandwich phase: mixed implement + trailing verify keeps implement (no premature xhigh)", inferSandwichPhase([], "implement the fix and run tests to verify") === "implement");
check("sandwich phase: edit + mixed implement/verify prompt stays implement", inferSandwichPhase(["edit"], "implement the fix and run tests to verify") === "implement");
check("sandwich phase: JA implement/verify/plan prompts classify accurately",
  inferSandwichPhase([], "キャッシュ層を実装して") === "implement" &&
  inferSandwichPhase(["edit"], "テストを実行して検証して") === "verify" &&
  inferSandwichPhase([], "設計して調査して") === "plan" &&
  inferSandwichPhase(["edit"], "バグを修正してテストで検証して") === "implement");
check("sandwich level: frontier implement -> high", computeReasoningSandwichLevel("implement", "anthropic/claude-opus-5-5") === "high");
check("sandwich level: frontier verify -> xhigh", computeReasoningSandwichLevel("verify", "anthropic/claude-opus-5-5") === "xhigh");
check("sandwich level: flash implement -> low", computeReasoningSandwichLevel("implement", "opencode-go/deepseek-v4.1-flash") === "low");
check(
  "sandwich level: word-boundary keeps gemini-4-argon, minimax-m3, qwen4-max frontier",
  computeReasoningSandwichLevel("plan", "antigravity-cli/gemini-4-argon") === "xhigh" &&
    computeReasoningSandwichLevel("implement", "antigravity-cli/gemini-4-argon") === "high" &&
    computeReasoningSandwichLevel("verify", "antigravity-cli/gemini-4-argon") === "xhigh" &&
    computeReasoningSandwichLevel("plan", "minimax/minimax-m3") === "xhigh" &&
    computeReasoningSandwichLevel("implement", "minimax/minimax-m3") === "high" &&
    computeReasoningSandwichLevel("plan", "qwen/qwen4-max") === "xhigh" &&
    computeReasoningSandwichLevel("plan", "qwen/qwen3.8-max") === "xhigh",
);
check(
  "sandwich level: mini/nano/smol/tiny use compact sandwich tiers",
  computeReasoningSandwichLevel("plan", "openai/gpt-5-mini") === "medium" &&
    computeReasoningSandwichLevel("implement", "openai/gpt-5-mini") === "low" &&
    computeReasoningSandwichLevel("verify", "openai/gpt-5-mini") === "high" &&
    computeReasoningSandwichLevel("plan", "openai/gpt-5-nano") === "medium" &&
    computeReasoningSandwichLevel("implement", "openai/gpt-5-nano") === "low" &&
    computeReasoningSandwichLevel("verify", "openai/gpt-5-nano") === "high" &&
    computeReasoningSandwichLevel("plan", "huggingface/smol-v2") === "medium" &&
    computeReasoningSandwichLevel("implement", "huggingface/smol-v2") === "low" &&
    computeReasoningSandwichLevel("implement", "tiny-1b") === "low",
);
check("model family profile: claude", resolveModelFamilyGuidance("anthropic/claude-opus-5-5").family === "claude");
check("model family profile: openai", resolveModelFamilyGuidance("openai-codex/gpt-6.2-astra").family === "openai");
check("model family profile: gemini", resolveModelFamilyGuidance("antigravity/gemini-4-argon").family === "gemini");
check("model family profile: deepseek/kimi", resolveModelFamilyGuidance("opencode-go/kimi-k3.1-pro").family === "deepseek-kimi-qwen");

// 5. Downward-only thinkingLevelMap clamping & 400 effort fallback
const kimiMap = { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" } as const;
check(
  "downward clamp: xhigh on kimi clamps DOWN to high (not up to max)",
  clampThinkingLevelDown("xhigh", { reasoning: true, thinkingLevelMap: kimiMap }) === "high",
);
check(
  "downward clamp: medium on kimi clamps DOWN to low",
  clampThinkingLevelDown("medium", { reasoning: true, thinkingLevelMap: kimiMap }) === "low",
);
check(
  "downward clamp: ceiling high prevents xhigh escalation",
  clampThinkingLevelDown("xhigh", { reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } }, "high") === "high",
);
check(
  "downward clamp: non-reasoning model clamps to off",
  clampThinkingLevelDown("high", { reasoning: false }) === "off",
);
check(
  "effort error detection matches 400 Invalid effort level",
  isInvalidEffortErrorMessage('400 {"type":"error","error":{"type":"invalid_request_error","message":"Invalid effort level"}}'),
);

// 6. Extension wiring: before_agent_start never escalates above session default high, and falls back on 400 effort error
{
  const handlers: Record<string, any> = {};
  let activeLevel: any = "high";
  const applied: string[] = [];
  thinkingBudgetExt({
    on: (ev: string, fn: any) => void (handlers[ev] = fn),
    registerCommand: () => {},
    getThinkingLevel: () => activeLevel,
    setThinkingLevel: (lvl: any) => {
      activeLevel = lvl;
      applied.push(lvl);
    },
  } as any);
  const ctx = {
    cwd: process.cwd(),
    model: { provider: "anthropic", id: "claude-opus-5-5", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } },
  };
  await handlers.session_start({}, ctx);
  await handlers.before_agent_start({ prompt: "architect the cache layer" }, ctx);
  check("before_agent_start does not escalate session default high to xhigh", activeLevel === "high" && applied.length === 0);

  // Explicit xhigh selection via thinking_level_select rejected at runtime -> falls back cleanly
  activeLevel = "xhigh";
  await handlers.thinking_level_select?.({ level: "xhigh", previousLevel: "high" }, ctx);
  await handlers.before_agent_start({ prompt: "verify" }, ctx);
  await handlers.message_end({ message: { stopReason: "error", errorMessage: "Invalid effort level" } }, ctx);
  check("400 Invalid effort level triggers fallback to high", activeLevel === "high");

  // Wave 4 Overthinking Stop-Loss: 3 identical tool errors cap implement thinking down to low
  await handlers.session_start({}, ctx);
  activeLevel = "high";
  for (let i = 0; i < 3; i++) {
    await handlers.tool_result({ toolName: "bash", isError: true, input: { command: "go test ./..." } }, ctx);
  }
  await handlers.before_agent_start({ prompt: "fix failing test" }, ctx);
  check("Overthinking stop-loss caps repeated failing tool loop to low on implement", activeLevel === "low");

  // Round 36: Failed edit does not count as progress; 2 no-progress turns cap plan -> medium, then success recovers
  activeLevel = "high";
  await handlers.session_start({}, ctx);
  await handlers.tool_result({ toolName: "edit", isError: true, input: { path: "a.ts" } }, ctx);
  await handlers.turn_end({}, ctx);
  await handlers.tool_result({ toolName: "edit", isError: true, input: { path: "b.ts" } }, ctx);
  await handlers.turn_end({}, ctx);
  await handlers.before_agent_start({ prompt: "計画を見直して" }, ctx);
  const cappedToMedium = activeLevel === "medium";
  await handlers.tool_result({ toolName: "edit", isError: false, input: { path: "a.ts" } }, ctx);
  await handlers.turn_end({}, ctx);
  await handlers.before_agent_start({ prompt: "continue implementing" }, ctx);
  check("Overthinking stop-loss counts failed edit as no-progress and recovers after successful edit",
    cappedToMedium && activeLevel === "high");

  // Cycle 4 Stage 6: userCap vs temporary clamped lastApplied across model switches
  const cmds: Record<string, (args: string | undefined, ctx: any) => Promise<void>> = {};
  const handlers2: Record<string, any> = {};
  let lvl2: any = "high";
  const opusModel = { provider: "anthropic", id: "claude-opus-5-5", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: null, max: null } };
  const sonnetModel = { provider: "anthropic", id: "claude-sonnet-5-5", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: null, max: null } };
  const ollamaModel = { provider: "ollama", id: "gpt-oss-20b", reasoning: false };
  thinkingBudgetExt({
    on: (ev: string, fn: any) => void (handlers2[ev] = fn),
    registerCommand: (name: string, def: any) => void (cmds[name] = def.handler),
    getThinkingLevel: () => lvl2,
    setThinkingLevel: (lvl: any) => {
      lvl2 = lvl;
    },
  } as any);

  const ctx2: any = { cwd: process.cwd(), model: opusModel, ui: { notify: () => {} } };
  await handlers2.session_start({}, ctx2);
  // Switch to non-reasoning model -> clamped to "off" temporarily
  ctx2.model = ollamaModel;
  await handlers2.model_select({ model: ollamaModel }, ctx2);
  await handlers2.before_agent_start({ prompt: "implement fix" }, ctx2);
  const clampedToOff = lvl2 === "off";
  // Switch away to reasoning model -> must NOT remain trapped at "off"/"low"
  ctx2.model = sonnetModel;
  await handlers2.model_select({ model: sonnetModel }, ctx2);
  const restoredOnSelect = lvl2 === "high";
  await handlers2.before_agent_start({ prompt: "implement fix" }, ctx2);
  check("switching away from off-clamped model restores userCap (not trapped at off/low)", clampedToOff && restoredOnSelect && lvl2 === "high");

  // Direct failover clamp (setThinkingLevel without touching lastApplied) also must not trap userCap
  lvl2 = "off";
  ctx2.model = ollamaModel;
  await handlers2.model_select({ model: ollamaModel }, ctx2);
  ctx2.model = sonnetModel;
  await handlers2.model_select({ model: sonnetModel }, ctx2);
  check("direct failover off-clamp followed by model_select restores userCap on next reasoning model", lvl2 === "high");

  // Explicit thinking_level_select("off") sets userCap = "off" across model switches
  lvl2 = "off";
  await handlers2.thinking_level_select({ level: "off", previousLevel: "high" }, ctx2);
  ctx2.model = opusModel;
  await handlers2.model_select({ model: opusModel }, ctx2);
  await handlers2.before_agent_start({ prompt: "verify" }, ctx2);
  check("explicit thinking_level_select off persists across model switches", lvl2 === "off");

  // Explicit /thinking-budget high and /thinking-budget off update userCap
  await cmds["thinking-budget"]("high", ctx2);
  ctx2.model = ollamaModel;
  await handlers2.model_select({ model: ollamaModel }, ctx2);
  ctx2.model = sonnetModel;
  await handlers2.model_select({ model: sonnetModel }, ctx2);
  const recoveredViaCmd = lvl2 === "high";
  await cmds["thinking-budget"]("off", ctx2);
  ctx2.model = opusModel;
  await handlers2.model_select({ model: opusModel }, ctx2);
  check("/thinking-budget <level> sets explicit userCap (high recovers, off persists)", recoveredViaCmd && lvl2 === "off");

  // Cycle 15: 3 consecutive explore-only turns downshift plan -> medium, succeeding edit immediately recovers high
  await handlers.session_start({}, ctx);
  activeLevel = "high";
  for (const toolName of ["read", "grep", "find"]) {
    await handlers.tool_result({ toolName, isError: false, input: { path: "src/app.ts" } }, ctx);
    await handlers.turn_end({}, ctx);
  }
  await handlers.before_agent_start({ prompt: "architect the cache layer" }, ctx);
  const exploreDownshiftedToMedium = activeLevel === "medium";
  await handlers.tool_result({ toolName: "edit", isError: false, input: { path: "src/app.ts" } }, ctx);
  await handlers.before_agent_start({ prompt: "continue implementing" }, ctx);
  check(
    "3 consecutive explore-only turns downshift plan to medium and succeeding edit immediately recovers high",
    exploreDownshiftedToMedium && activeLevel === "high",
  );

  // Cycle 15: rejectedByModel LRU cache stays bounded at 64 entries and promotes on access
  const lruHandlers: Record<string, any> = {};
  let lruLevel: any = "xhigh";
  thinkingBudgetExt({
    on: (ev: string, fn: any) => void (lruHandlers[ev] = fn),
    registerCommand: () => {},
    getThinkingLevel: () => lruLevel,
    setThinkingLevel: (lvl: any) => {
      lruLevel = lvl;
    },
  } as any);
  const makeModel = (idx: number) => ({
    provider: "test",
    id: `model-${idx}`,
    reasoning: true,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
  });
  const lruCtx: any = { cwd: process.cwd(), model: makeModel(0) };
  await lruHandlers.session_start({}, lruCtx);
  for (let i = 0; i < 64; i++) {
    lruCtx.model = makeModel(i);
    await lruHandlers.thinking_level_select({ level: "xhigh", previousLevel: "high" }, lruCtx);
    await lruHandlers.model_select({ model: lruCtx.model }, lruCtx);
    await lruHandlers.message_end({ message: { stopReason: "error", errorMessage: "Invalid effort level" } }, lruCtx);
  }
  // Access model-0 to promote it as most-recently-used; model-1 is now oldest
  await lruHandlers.thinking_level_select({ level: "xhigh", previousLevel: "high" }, lruCtx);
  lruCtx.model = makeModel(0);
  await lruHandlers.model_select({ model: lruCtx.model }, lruCtx);
  const promotedStillRejected = lruLevel === "high";
  // Adding 65th rejected model evicts model-1 while keeping model-0
  lruCtx.model = makeModel(64);
  await lruHandlers.thinking_level_select({ level: "xhigh", previousLevel: "high" }, lruCtx);
  await lruHandlers.model_select({ model: lruCtx.model }, lruCtx);
  await lruHandlers.message_end({ message: { stopReason: "error", errorMessage: "Invalid effort level" } }, lruCtx);

  await lruHandlers.thinking_level_select({ level: "xhigh", previousLevel: "high" }, lruCtx);
  lruCtx.model = makeModel(0);
  await lruHandlers.model_select({ model: lruCtx.model }, lruCtx);
  const m0Retained = lruLevel === "high";

  await lruHandlers.thinking_level_select({ level: "xhigh", previousLevel: "high" }, lruCtx);
  lruCtx.model = makeModel(1);
  await lruHandlers.model_select({ model: lruCtx.model }, lruCtx);
  const m1Evicted = lruLevel === "xhigh";

  await lruHandlers.thinking_level_select({ level: "xhigh", previousLevel: "high" }, lruCtx);
  lruCtx.model = makeModel(64);
  await lruHandlers.model_select({ model: lruCtx.model }, lruCtx);
  const m64Retained = lruLevel === "high";

  check(
    "rejectedByModel LRU stays bounded at 64 entries and promotes on access",
    promotedStillRejected && m0Retained && m1Evicted && m64Retained,
  );
}

console.log(`\nthinking-budget: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
