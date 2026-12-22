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
import { buildProviderEffortDescriptor } from "./model-hub-commands";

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
  const nonReasoningModel = { provider: "typesafe", id: "jev", reasoning: false };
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
  ctx2.model = nonReasoningModel;
  await handlers2.model_select({ model: nonReasoningModel }, ctx2);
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
  ctx2.model = nonReasoningModel;
  await handlers2.model_select({ model: nonReasoningModel }, ctx2);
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
  ctx2.model = nonReasoningModel;
  await handlers2.model_select({ model: nonReasoningModel }, ctx2);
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

// 7. Cycle 81 Regressions (B-1, B-2, B-3)
{
  // B-1: Per-model rejectedByModel fallback preserves session userCap, shares canonical aliases,
  // and guards against stale lastApplied.modelKey misattribution.
  const c81Handlers: Record<string, any> = {};
  let c81Level: any = "high";
  thinkingBudgetExt({
    on: (ev: string, fn: any) => void (c81Handlers[ev] = fn),
    registerCommand: () => {},
    getThinkingLevel: () => c81Level,
    setThinkingLevel: (lvl: any) => {
      c81Level = lvl;
    },
  } as any);

  const fullMap = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } as const;
  const modelA = { provider: "anthropic", id: "claude-sonnet-5-5", reasoning: true, thinkingLevelMap: fullMap };
  const modelB = { provider: "anthropic", id: "claude-opus-5-5", reasoning: true, thinkingLevelMap: fullMap };
  const codexModel = { provider: "openai-codex", id: "gpt-6.2-astra", reasoning: true, thinkingLevelMap: fullMap };
  const openaiAliasModel = { provider: "openai", id: "gpt-6.2-astra", reasoning: true, thinkingLevelMap: fullMap };

  const c81Ctx: any = { cwd: process.cwd(), model: modelA };
  await c81Handlers.session_start({}, c81Ctx);
  c81Level = "xhigh";
  await c81Handlers.thinking_level_select({ level: "xhigh", previousLevel: "high" }, c81Ctx);
  await c81Handlers.before_agent_start({ prompt: "verify" }, c81Ctx);
  await c81Handlers.message_end(
    { message: { stopReason: "error", errorMessage: '400 {"error":{"message":"Invalid effort level"}}' } },
    c81Ctx,
  );
  const modelAFellBackToHigh = c81Level === "high";

  // Switching Model A -> Model B restores userCap ("xhigh")
  c81Ctx.model = modelB;
  await c81Handlers.model_select({ model: modelB }, c81Ctx);
  const modelBRestoredXhigh = c81Level === "xhigh";
  await c81Handlers.before_agent_start({ prompt: "verify" }, c81Ctx);
  const modelBKeepsXhighOnVerify = c81Level === "xhigh";

  // Returning to Model A keeps its per-model rejection ("high")
  c81Ctx.model = modelA;
  await c81Handlers.model_select({ model: modelA }, c81Ctx);
  const modelAReturnStaysHigh = c81Level === "high";
  await c81Handlers.before_agent_start({ prompt: "verify" }, c81Ctx);
  const modelAVerifyStaysHigh = c81Level === "high";

  // Canonical alias openai-codex/* <-> openai/* shares rejectedByModel entry
  c81Ctx.model = codexModel;
  await c81Handlers.model_select({ model: codexModel }, c81Ctx);
  const codexRestoredXhigh = c81Level === "xhigh";
  await c81Handlers.before_agent_start({ prompt: "verify" }, c81Ctx);
  await c81Handlers.message_end(
    { message: { stopReason: "error", errorMessage: "Invalid effort level" } },
    c81Ctx,
  );
  const codexFellBackToHigh = c81Level === "high";

  c81Ctx.model = openaiAliasModel;
  await c81Handlers.model_select({ model: openaiAliasModel }, c81Ctx);
  const aliasSharedRejection = c81Level === "high";
  await c81Handlers.before_agent_start({ prompt: "verify" }, c81Ctx);
  const aliasVerifyStaysHigh = c81Level === "high";

  c81Ctx.model = modelB;
  await c81Handlers.model_select({ model: modelB }, c81Ctx);
  const modelBStillRestoresXhigh = c81Level === "xhigh";

  check(
    "C81 [B-1a]: per-model rejectedByModel falls back without clobbering userCap and shares canonical openai-codex/* <-> openai/* aliases",
    modelAFellBackToHigh &&
      modelBRestoredXhigh &&
      modelBKeepsXhighOnVerify &&
      modelAReturnStaysHigh &&
      modelAVerifyStaysHigh &&
      codexRestoredXhigh &&
      codexFellBackToHigh &&
      aliasSharedRejection &&
      aliasVerifyStaysHigh &&
      modelBStillRestoresXhigh,
    JSON.stringify({
      modelAFellBackToHigh,
      modelBRestoredXhigh,
      modelBKeepsXhighOnVerify,
      modelAReturnStaysHigh,
      modelAVerifyStaysHigh,
      codexRestoredXhigh,
      codexFellBackToHigh,
      aliasSharedRejection,
      aliasVerifyStaysHigh,
      modelBStillRestoresXhigh,
    }),
  );

  // Stale lastApplied.modelKey must not misattribute an older model's level to a newly active model
  const staleHandlers: Record<string, any> = {};
  let staleLevel: any = "max";
  thinkingBudgetExt({
    on: (ev: string, fn: any) => void (staleHandlers[ev] = fn),
    registerCommand: () => {},
    getThinkingLevel: () => staleLevel,
    setThinkingLevel: (lvl: any) => {
      staleLevel = lvl;
    },
  } as any);
  const modelX = { provider: "anthropic", id: "claude-opus-5-5", reasoning: true, thinkingLevelMap: fullMap };
  const modelY = { provider: "anthropic", id: "claude-fable-5-2", reasoning: true, thinkingLevelMap: fullMap };
  const staleCtx: any = { cwd: process.cwd(), model: modelX };
  await staleHandlers.session_start({}, staleCtx);
  await staleHandlers.thinking_level_select({ level: "max", previousLevel: "high" }, staleCtx);
  // Apply "high" on modelX -> lastApplied = { modelKey: "anthropic/claude-opus-5-5", level: "high" }
  await staleHandlers.before_agent_start({ prompt: "implement fix" }, staleCtx);
  const appliedHighOnX = staleLevel === "high";
  // Swap ctx.model to modelY with active level "max" without calling model_select (lastApplied remains stale for modelX/"high")
  staleCtx.model = modelY;
  staleLevel = "max";
  await staleHandlers.message_end(
    { message: { stopReason: "error", errorMessage: "Invalid effort level" } },
    staleCtx,
  );
  // Must reject modelY's active "max" (falling back to "xhigh"), NOT stale "high" from modelX
  const yRejectedMaxNotHigh = staleLevel === "xhigh";
  await staleHandlers.before_agent_start({ prompt: "implement fix" }, staleCtx);
  const yHighStillAllowed = staleLevel === "high";
  staleCtx.model = modelX;
  await staleHandlers.model_select({ model: modelX }, staleCtx);
  const xUntaintedRestoresMax = staleLevel === "max";

  check(
    "C81 [B-1b]: stale lastApplied.modelKey does not misattribute rejected effort across models",
    appliedHighOnX && yRejectedMaxNotHigh && yHighStillAllowed && xUntaintedRestoresMax,
    JSON.stringify({ appliedHighOnX, yRejectedMaxNotHigh, yHighStillAllowed, xUntaintedRestoresMax, staleLevel }),
  );

  // B-2: computeOptimalThinkingLevel("review", ...) caps non-opus/non-fable Claude models at high while preserving max for opus/fable
  const revSonnetBare = computeOptimalThinkingLevel("review", "claude-sonnet-5-5");
  const revSonnetPref = computeOptimalThinkingLevel("review", "anthropic/claude-sonnet-5-5");
  const revHaiku = computeOptimalThinkingLevel("review", "anthropic/claude-haiku-4-5");
  const revOpus = computeOptimalThinkingLevel("review", "anthropic/claude-opus-5-5");
  const revFable = computeOptimalThinkingLevel("review", "anthropic/claude-fable-5-2");

  check(
    "C81 [B-2]: computeOptimalThinkingLevel('review', ...) returns high for sonnet/haiku and max for opus/fable",
    revSonnetBare.recommendedLevel === "high" &&
      revSonnetBare.maxThinkingTokens === 16384 &&
      revSonnetBare.providerEffort?.provider === "anthropic" &&
      revSonnetBare.providerEffort?.value === "high" &&
      revSonnetPref.recommendedLevel === "high" &&
      revSonnetPref.maxThinkingTokens === 16384 &&
      revSonnetPref.providerEffort?.value === "high" &&
      revHaiku.recommendedLevel === "high" &&
      revHaiku.maxThinkingTokens === 16384 &&
      revHaiku.providerEffort?.value === "high" &&
      revOpus.recommendedLevel === "max" &&
      revOpus.maxThinkingTokens === 32768 &&
      revOpus.providerEffort?.provider === "anthropic" &&
      revOpus.providerEffort?.value === "max" &&
      revFable.recommendedLevel === "max" &&
      revFable.maxThinkingTokens === 32768 &&
      revFable.providerEffort?.provider === "anthropic" &&
      revFable.providerEffort?.value === "max",
    JSON.stringify({
      sonnetBare: revSonnetBare.recommendedLevel,
      sonnetPref: revSonnetPref.recommendedLevel,
      haiku: revHaiku.recommendedLevel,
      opus: revOpus.recommendedLevel,
      fable: revFable.recommendedLevel,
    }),
  );

  // B-3: buildProviderEffortDescriptor maps OpenAI off -> "none" and classifies provider-prefixed and bare gpt-oss as generic
  const solOff = buildProviderEffortDescriptor("openai/gpt-6.2-sol", "off");
  const astraOff = buildProviderEffortDescriptor("openai-codex/gpt-6.2-astra", "off");
  const solHigh = buildProviderEffortDescriptor("openai/gpt-6.2-sol", "high");
  const prefixedGptOssOff = buildProviderEffortDescriptor("opencode-go/gpt-oss-20b", "off");
  const prefixedGptOssHigh = buildProviderEffortDescriptor("opencode-go/gpt-oss-20b", "high");
  const bareGptOssHigh = buildProviderEffortDescriptor("gpt-oss-20b", "high");

  check(
    "C81 [B-3]: buildProviderEffortDescriptor emits OpenAI reasoning_effort='none' for off and classifies opencode-go/gpt-oss-20b & gpt-oss-20b as generic",
    solOff.provider === "openai" &&
      solOff.parameter === "reasoning_effort" &&
      solOff.value === "none" &&
      astraOff.provider === "openai" &&
      astraOff.parameter === "reasoning_effort" &&
      astraOff.value === "none" &&
      solHigh.provider === "openai" &&
      solHigh.parameter === "reasoning_effort" &&
      solHigh.value === "high" &&
      prefixedGptOssOff.provider === "generic" &&
      prefixedGptOssOff.parameter === "effort" &&
      prefixedGptOssOff.value === "off" &&
      prefixedGptOssHigh.provider === "generic" &&
      prefixedGptOssHigh.parameter === "effort" &&
      prefixedGptOssHigh.value === "high" &&
      bareGptOssHigh.provider === "generic" &&
      bareGptOssHigh.parameter === "effort" &&
      bareGptOssHigh.value === "high" &&
      resolveModelFamilyGuidance("opencode-go/gpt-oss-20b").family === "generic" &&
      resolveModelFamilyGuidance("gpt-oss-20b").family === "generic" &&
      resolveModelFamilyGuidance("openai/gpt-6.2-sol").family === "openai" &&
      resolveModelFamilyGuidance("openai-codex/gpt-6.2-astra").family === "openai",
    JSON.stringify({ solOff, astraOff, solHigh, prefixedGptOssOff, prefixedGptOssHigh, bareGptOssHigh }),
  );
}

console.log(`\nthinking-budget: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
