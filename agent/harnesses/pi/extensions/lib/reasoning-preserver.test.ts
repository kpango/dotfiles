/**
 * Unit Tests for Reasoning Preserver Core
 *
 * Tests <think> block extraction, unclosed tag handling, token budget
 * compaction into <think-summary>, and circular overthinking loop detection.
 */

import contextHubDefault, { registerReasoningPreserver as reasoningPreserver } from "../context-hub";
import {
  DEFAULT_REASONING_CONFIG,
  extractThinkingBlocks,
  extractReasoningBlocks,
  estimateTokens,
  detectReasoningLoops,
  compressReasoningTrace,
  processTurnReasoning,
  sanitizeReasoningForProvider,
  ReasoningPreserverRingBuffer,
  LOOP_BREAKER_DIRECTIVE,
  type PreservedTurnContext,
} from "./reasoning-preserver-core";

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

function eq<T>(name: string, actual: T, expected: T, msg?: string) {
  const ok = actual === expected;
  check(name, ok, msg || `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// 1. Basic <think> extraction
const standardInput = "<think>We need to check the filesystem first.</think>Here is the directory listing.";
const extracted1 = extractThinkingBlocks(standardInput);
eq("Standard <think> extraction thinking text", extracted1.thinking, "We need to check the filesystem first.");
eq("Standard <think> extraction visible text", extracted1.visibleText, "Here is the directory listing.");
eq("Standard <think> hasUnclosedTag is false", extracted1.hasUnclosedTag, false);

// 2. Spec-compatible alias extractReasoningBlocks
const specExtracted = extractReasoningBlocks(standardInput);
eq("extractReasoningBlocks returns thinking", specExtracted.thinking, "We need to check the filesystem first.");
eq("extractReasoningBlocks returns answer", specExtracted.answer, "Here is the directory listing.");

// 3. Multiple <think> blocks
const multiInput = "<think>Step 1: check git status.</think>Running git status...\n<think>Step 2: inspect diff.</think>Here is the diff.";
const extracted2 = extractThinkingBlocks(multiInput);
check(
  "Multiple think blocks joined",
  extracted2.thinking.includes("Step 1: check git status.") && extracted2.thinking.includes("Step 2: inspect diff.")
);
check(
  "Multiple visible segments preserved",
  extracted2.visibleText.includes("Running git status...") && extracted2.visibleText.includes("Here is the diff.")
);

// 4. Text without <think> tags
const noThinkInput = "Just a direct response to the user with no internal monologue.";
const extracted3 = extractThinkingBlocks(noThinkInput);
eq("No think tag yields empty thinking", extracted3.thinking, "");
eq("No think tag preserves full visible text", extracted3.visibleText, noThinkInput);
eq("No think tag hasUnclosedTag is false", extracted3.hasUnclosedTag, false);

// 5. Unclosed <think> tag handling
const unclosedInput = "<think>I am pondering the meaning of life and never closed this tag";
const extracted4 = extractThinkingBlocks(unclosedInput);
eq(
  "Unclosed tag captures thinking text up to EOF",
  extracted4.thinking,
  "I am pondering the meaning of life and never closed this tag"
);
eq("Unclosed tag flags hasUnclosedTag true", extracted4.hasUnclosedTag, true);

// 6. Token estimation
const shortText = "Hello world";
const tokens = estimateTokens(shortText);
check("estimateTokens produces reasonable token count (~3)", tokens >= 2 && tokens <= 4);

// 7. Compacting reasoning trace into <think-summary>
const verboseTrace = `
Need to investigate the memory leak.
Step 1: Run heap profiler on port 6060.
Found memory retention in cache map.
Therefore: We should implement an LRU eviction policy with TTL.
Conclusion: Replace Map with LRUCache to resolve leak.
`;
const compressed = compressReasoningTrace(verboseTrace, 50);
check("compressReasoningTrace outputs <think-summary>", compressed.startsWith("<think-summary tokens="));
check("compressReasoningTrace preserves conclusion", compressed.includes("Conclusion: Replace Map with LRUCache"));
// L1 regression: targetTokenLimit must actually bound the summary body (was a dead param).
const manyKeyLines = Array.from({ length: 40 }, (_, i) => `Step: perform action number ${i} with detailed rationale text`).join("\n");
const budgeted = compressReasoningTrace(manyKeyLines, 20); // 20 tokens ~= 80 chars
const bodyMatch = budgeted.match(/<think-summary tokens="(\d+)">\n([\s\S]*)\n<\/think-summary>/);
check("compressReasoningTrace enforces targetTokenLimit (body <= budget*4 chars)",
  bodyMatch !== null && bodyMatch[2].length <= 20 * 4);
check("compressReasoningTrace reports token estimate within budget",
  bodyMatch !== null && parseInt(bodyMatch[1], 10) <= 20);
check("compressReasoningTrace still fits a small trace under budget without truncation marker",
  !compressReasoningTrace("Conclusion: done cleanly.", 1024).includes("[truncated to token budget]"));

// 8. Loop detection across >3 turns without tool calls
const loopTurn1 = "Let me analyze the log again. The server returned 502 bad gateway.";
const loopTurn2 = "Let me analyze the log again. The server returned 502 bad gateway.";
const loopTurn3 = "Let me analyze the log again. The server returned 502 bad gateway.";
const isLoop = detectReasoningLoops([loopTurn1, loopTurn2, loopTurn3], 3);
check("detectReasoningLoops detects identical reasoning across 3 turns", isLoop === true);

const diverseTurn1 = "Investigating connection timeouts in gateway.";
const diverseTurn2 = "Found packet drop at firewall ruleset.";
const diverseTurn3 = "Applying network rule to allow port 443 traffic.";
const isNotLoop = detectReasoningLoops([diverseTurn1, diverseTurn2, diverseTurn3], 3);
check("detectReasoningLoops returns false for progressive reasoning", isNotLoop === false);

// 9. ReasoningPreserverRingBuffer: multi-turn tracking and loop detection
const buffer = new ReasoningPreserverRingBuffer({
  maxReasoningTokens: 100, // low threshold to test compaction
  loopDetectionWindow: 3,
  compressionThreshold: 60,
  targetSummaryTokens: 20,
});

// Turn 1: Normal
buffer.recordTurn("<think>Step 1: Reading file A.</think>Done reading.", false);
check("Turn 1 recorded", buffer.size() === 1);
check("No loop on turn 1", buffer.isLoopActive() === false);

// Turn 2: Repetitive
buffer.recordTurn("<think>Checking the same file again and pondering.</think>", false);
check("Turn 2 recorded", buffer.size() === 2);
check("No loop on turn 2", buffer.isLoopActive() === false);

// Turn 3: Repetitive
buffer.recordTurn("<think>Checking the same file again and pondering.</think>", false);
check("Turn 3 recorded", buffer.size() === 3);

// Turn 4: Repetitive without tool calls
buffer.recordTurn("<think>Checking the same file again and pondering.</think>", false);
check("Loop detected on turn 4 (3 consecutive identical turns without tool calls)", buffer.isLoopActive() === true);

const promptContext = buffer.formatContextForPrompt();
check("Prompt context contains loop breaker directive", promptContext.includes(LOOP_BREAKER_DIRECTIVE));

// 10. Intervening tool call breaks the loop
const bufferWithTools = new ReasoningPreserverRingBuffer({ loopDetectionWindow: 3 });
bufferWithTools.recordTurn("<think>Checking system state.</think>", false);
bufferWithTools.recordTurn("<think>Checking system state.</think>", true); // tool called here
bufferWithTools.recordTurn("<think>Checking system state.</think>", false);
check("Intervening tool call prevents loop false positive", bufferWithTools.isLoopActive() === false);

// 11. Token budget compaction in ring buffer
const budgetBuffer = new ReasoningPreserverRingBuffer({
  maxReasoningTokens: 100,
  compressionThreshold: 80,
  targetSummaryTokens: 30,
});

const longReasoning1 = `<think>
${"Very detailed long analysis line. ".repeat(20)}
Therefore: First deduction made.
</think>Done 1`;

const longReasoning2 = `<think>
${"Another extensive explanation line. ".repeat(20)}
Therefore: Second deduction made.
</think>Done 2`;

const longReasoning3 = `<think>
${"Third extensive reasoning line. ".repeat(20)}
Therefore: Third deduction made.
</think>Done 3`;

budgetBuffer.recordTurn(longReasoning1, true);
budgetBuffer.recordTurn(longReasoning2, true);
budgetBuffer.recordTurn(longReasoning3, true);

const turns = budgetBuffer.getTurns();
check("Older turn was compressed when budget exceeded", turns[0].isCompressed === true);
check("Older turn has <think-summary>", turns[0].preservedText.includes("<think-summary"));
check("Recent turn remains uncompressed", turns[2].isCompressed === false);

// 12. Extension before_agent_start transition gating (post-compaction / failover / loop) and session_start reset
{
  const handlers: Record<string, ((...a: any[]) => Promise<any>)[]> = {};
  const piMock: any = {
    on: (ev: string, fn: any) => void (handlers[ev] ??= []).push(fn),
    registerCommand: () => void 0,
  };
  reasoningPreserver(piMock);
  const runBefore = async () => {
    let out: any;
    for (const fn of handlers["before_agent_start"] ?? []) out = await fn({}, {});
    return out;
  };
  const emitEvent = async (ev: string, payload: any = {}) => {
    for (const fn of handlers[ev] ?? []) await fn(payload, {});
  };
  const emitTurnEnd = async (txt: string) => {
    await emitEvent("turn_start", {});
    await emitEvent("turn_end", { message: { content: txt } });
  };

  check("Extension: empty before_agent_start returns undefined", (await runBefore()) === undefined);
  await emitTurnEnd("<think>Deduce X</think>Done");
  check("Extension: suppresses every-turn injection on normal turns (KV-cache safe)", (await runBefore()) === undefined);

  await emitEvent("session_compact", {});
  const afterCompact = await runBefore();
  check(
    "Extension: injects preserved-reasoning-context once after session_compact",
    afterCompact?.message?.customType === "preserved-reasoning-context" && afterCompact?.message?.content.includes("Deduce X"),
  );
  check("Extension: suppresses duplicate injection after post-compaction delivery", (await runBefore()) === undefined);

  await emitEvent("model_select", {});
  const afterFailover = await runBefore();
  check(
    "Extension: injects preserved-reasoning-context once after model_select failover",
    afterFailover?.message?.customType === "preserved-reasoning-context" && afterFailover?.message?.content.includes("Deduce X"),
  );
  check("Extension: suppresses duplicate injection after post-failover delivery", (await runBefore()) === undefined);

  // Overthinking loop breaks normal suppression immediately
  await emitTurnEnd("<think>Repeating the exact same reasoning step without tool progress.</think>");
  await emitTurnEnd("<think>Repeating the exact same reasoning step without tool progress.</think>");
  await emitTurnEnd("<think>Repeating the exact same reasoning step without tool progress.</think>");
  const afterLoop = await runBefore();
  check(
    "Extension: injects immediately when circular reasoning loop is active",
    afterLoop?.message?.customType === "preserved-reasoning-context" && afterLoop?.message?.content.includes(LOOP_BREAKER_DIRECTIVE),
  );

  await emitEvent("session_start", {});
  check("Extension: session_start clears ring buffer and pending triggers", (await runBefore()) === undefined);
}

// 13. Cycle 3: skip empty/whitespace thinking parts, guard recordTurn on non-empty contentText, collapse excess blank lines
{
  const checkEmptyThinkingSkipped = async (label: string, registerFn: (pi: any) => void) => {
    const handlers: Record<string, ((...a: any[]) => Promise<any>)[]> = {};
    registerFn({
      on: (ev: string, fn: any) => void (handlers[ev] ??= []).push(fn),
      registerTool: () => void 0,
      registerCommand: () => void 0,
      getActiveTools: () => [],
    });
    const ctxMock: any = {
      cwd: process.cwd(),
      ui: { setStatus: () => void 0, notify: () => void 0, theme: { fg: (_c: string, t: string) => t } },
    };
    const emit = async (ev: string, payload: any = {}) => {
      let last: any;
      for (const fn of handlers[ev] ?? []) last = await fn(payload, ctxMock);
      return last;
    };

    // Whitespace-only thinking + whitespace-only text must not record a turn or emit <think></think>
    await emit("turn_start", {});
    await emit("turn_end", {
      message: {
        content: [
          { type: "thinking", thinking: "   \n\t " },
          { type: "text", text: "   " },
        ],
      },
    });
    await emit("session_compact", {});
    check(`${label}: whitespace-only thinking/text does not preserve context`, (await emit("before_agent_start", {})) === undefined);

    // Empty thinking + visible text must not emit <think></think>
    await emit("turn_start", {});
    await emit("turn_end", {
      message: {
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: "Visible answer only" },
        ],
      },
    });
    await emit("session_compact", {});
    check(`${label}: empty thinking part does not preserve <think></think>`, (await emit("before_agent_start", {})) === undefined);

    // Real thinking IS preserved
    await emit("turn_start", {});
    await emit("turn_end", {
      message: {
        content: [
          { type: "thinking", thinking: "Real reasoning step" },
          { type: "text", text: "Answer" },
        ],
      },
    });
    await emit("session_compact", {});
    const injected = await emit("before_agent_start", {});
    check(
      `${label}: non-empty thinking part is preserved after compaction`,
      injected?.message?.customType === "preserved-reasoning-context" &&
        injected?.message?.content.includes("Real reasoning step") &&
        !injected?.message?.content.includes("<think></think>"),
    );
  };

  await checkEmptyThinkingSkipped("registerReasoningPreserver", reasoningPreserver);
  await checkEmptyThinkingSkipped("contextHubDefault", contextHubDefault);

  const blankCollapse = extractThinkingBlocks("Alpha\n\n<think>   </think>\n\n\nBeta");
  eq("extractThinkingBlocks skips whitespace think block", blankCollapse.thinking, "");
  eq("extractThinkingBlocks collapses excess blank lines cleanly", blankCollapse.visibleText, "Alpha\n\nBeta");

  eq("compressReasoningTrace returns empty for whitespace-only trace", compressReasoningTrace("  \n\n\t "), "");
  const cleanSummary = compressReasoningTrace("Conclusion: First\n\n\n\nTherefore: Second", 256);
  check(
    "compressReasoningTrace collapses excess blank lines in summary",
    cleanSummary.includes("Conclusion: First") && cleanSummary.includes("Therefore: Second") && !cleanSummary.includes("\n\n\n"),
  );
}

// 14. Cycle 24 Lane C: extractThinkingBlocks fast-path, Set-based line overlap, reused normalizedTurns 4-grams, hoisted DEDUCTION_PATTERN_RE
{
  const noThinkExcessBlanks = extractThinkingBlocks(
    "  First paragraph\n\n\n\nSecond paragraph\r\n   \r\n\t\r\nThird paragraph  ",
  );
  eq("extractThinkingBlocks fast-path keeps thinking empty", noThinkExcessBlanks.thinking, "");
  eq(
    "extractThinkingBlocks fast-path collapses excess blank lines in visibleText",
    noThinkExcessBlanks.visibleText,
    "First paragraph\n\nSecond paragraph\n\nThird paragraph",
  );
  eq(
    "extractThinkingBlocks fast-path sets answer alias identically",
    noThinkExcessBlanks.answer,
    noThinkExcessBlanks.visibleText,
  );
  eq("extractThinkingBlocks fast-path hasUnclosedTag is false", noThinkExcessBlanks.hasUnclosedTag, false);

  const upperThink = extractThinkingBlocks("<THINK>Uppercase reasoning</THINK>\n\n\nVisible output");
  eq("extractThinkingBlocks handles uppercase <THINK> outside fast-path", upperThink.thinking, "Uppercase reasoning");
  eq("extractThinkingBlocks trims uppercase <THINK> visible output", upperThink.visibleText, "Visible output");
  eq("extractThinkingBlocks uppercase <THINK> hasUnclosedTag is false", upperThink.hasUnclosedTag, false);

  const nonThinkTag = extractThinkingBlocks("<thinking>literal</thinking>\n\n\nBody");
  eq("extractThinkingBlocks ignores non-<think> tag with <think prefix", nonThinkTag.thinking, "");
  eq(
    "extractThinkingBlocks collapses blank lines for non-<think> tag",
    nonThinkTag.visibleText,
    "<thinking>literal</thinking>\n\nBody",
  );

  // Step 2: Set-based common line overlap (>= 2 distinct normalized lines > 15 chars, 0 4-grams)
  const lineLoopTurns = [
    "alpha\nabcdefghijklmnop1\nqrstuvwxyzabcdef2",
    "beta\nqrstuvwxyzabcdef2\nabcdefghijklmnop1",
    "gamma\nabcdefghijklmnop1\nqrstuvwxyzabcdef2",
  ];
  eq("detectReasoningLoops detects >=2 distinct common lines via Set overlap", detectReasoningLoops(lineLoopTurns, 3), true);

  const singleDuplicatedLineTurns = [
    "alpha\nabcdefghijklmnop1\nabcdefghijklmnop1",
    "beta\nabcdefghijklmnop1",
    "gamma\nabcdefghijklmnop1",
  ];
  eq(
    "detectReasoningLoops does not double-count duplicate line within first turn",
    detectReasoningLoops(singleDuplicatedLineTurns, 3),
    false,
  );

  // Step 3: Reused normalizedTurns 4-gram overlap (lines <= 15 chars so step 2 skips; 6 shared words = 3 4-grams)
  const ngramLoopTurns = [
    "intro one\ncheck socket\ntimeout retry\nlogic now\nend1",
    "intro two\nCheck, SOCKET\ntimeout! retry\nlogic now\nend2",
    "intro three\ncheck socket\ntimeout retry\nlogic now\nend3",
  ];
  eq("detectReasoningLoops detects >=3 common 4-grams from reused normalizedTurns", detectReasoningLoops(ngramLoopTurns, 3), true);

  const ngramBelowThresholdTurns = [
    "intro one\ncheck socket\ntimeout retry\nlogic\nend1",
    "intro two\ncheck socket\ntimeout retry\nlogic\nend2",
    "intro three\ncheck socket\ntimeout retry\nlogic\nend3",
  ];
  eq("detectReasoningLoops returns false when only 2 common 4-grams match", detectReasoningLoops(ngramBelowThresholdTurns, 3), false);

  // Hoisted stateless DEDUCTION_PATTERN_RE parity across repeated calls
  const deductionTrace = "filler line\nTHEREFORE: keep first\nhypothesis: keep second\n- bullet third";
  const comp1 = compressReasoningTrace(deductionTrace, 256);
  const comp2 = compressReasoningTrace(deductionTrace, 256);
  eq("compressReasoningTrace is deterministic across repeated calls", comp1, comp2);
  check(
    "compressReasoningTrace keeps case-insensitive deduction and bullet lines while dropping filler",
    comp1.includes("THEREFORE: keep first") &&
      comp1.includes("hypothesis: keep second") &&
      comp1.includes("- bullet third") &&
      !comp1.includes("filler line"),
  );
}

// 15. Cycle 42 Lane C: <THINK> vs <thinking> indexOf scanner, sanitizeReasoningForProvider, ring eviction, re-verification stalls
{
  const mixedUnicode = extractThinkingBlocks(
    "<thinking>ignore literal</thinking>Prefix \u0130 <THINK>actual thought</THINK>Suffix",
  );
  eq("extractThinkingBlocks skips <thinking> and extracts <THINK> after Unicode char", mixedUnicode.thinking, "actual thought");
  eq(
    "extractThinkingBlocks preserves <thinking> in visibleText alongside <THINK> removal",
    mixedUnicode.visibleText,
    "<thinking>ignore literal</thinking>Prefix \u0130 Suffix",
  );
  eq("extractThinkingBlocks mixed <thinking>/<THINK> hasUnclosedTag is false", mixedUnicode.hasUnclosedTag, false);

  const mixedUnclosed = extractThinkingBlocks("<thinking>outer</thinking><think>unclosed inner");
  eq("extractThinkingBlocks captures unclosed <think> after <thinking>", mixedUnclosed.thinking, "unclosed inner");
  eq("extractThinkingBlocks preserves <thinking> before unclosed <think>", mixedUnclosed.visibleText, "<thinking>outer</thinking>");
  eq("extractThinkingBlocks unclosed after <thinking> sets hasUnclosedTag", mixedUnclosed.hasUnclosedTag, true);

  // sanitizeReasoningForProvider: cross-provider drops opaqueEnvelope, preserves <think-summary>, filters empty/unsigned blocks
  const summaryFallback = compressReasoningTrace("Conclusion: Use atomic rename.", 128);
  const anthTurn: PreservedTurnContext = {
    turnId: "t1",
    rawReasoningText: "Conclusion: Use atomic rename.",
    preservedText: summaryFallback,
    tokenEstimate: estimateTokens(summaryFallback),
    isLoopDetected: false,
    isCompressed: true,
    hasToolCall: true,
    timestamp: 1000,
    opaqueEnvelope: {
      provider: "anthropic",
      originModel: "claude-sonnet-4",
      blocks: [
        { type: "thinking", thinking: "signed thought", signature: "sig-ok" },
        { type: "thinking", thinking: "unsigned thought" },
        { type: "thinking", thinking: "   ", signature: "sig-empty" },
        { type: "redacted_thinking", data: "opaque-redacted" },
        { type: "redacted_thinking", data: "" },
        null,
      ],
    },
  };
  const crossProvider = sanitizeReasoningForProvider([anthTurn], "openai-responses", "gpt-5");
  eq("sanitizeReasoningForProvider drops foreign envelope on cross-provider failover", crossProvider[0]?.opaqueEnvelope, undefined);
  eq(
    "sanitizeReasoningForProvider preserves <think-summary> plaintext fallback on failover",
    crossProvider[0]?.preservedText,
    summaryFallback,
  );
  eq("sanitizeReasoningForProvider does not mutate original turn envelope", anthTurn.opaqueEnvelope?.blocks.length, 6);

  const sameProvider = sanitizeReasoningForProvider([anthTurn], "anthropic", "claude-sonnet-4");
  eq("sanitizeReasoningForProvider keeps valid signed/redacted blocks for matching provider", sameProvider[0]?.opaqueEnvelope?.blocks.length, 2);

  const allUnsignedTurn: PreservedTurnContext = {
    ...anthTurn,
    opaqueEnvelope: {
      provider: "anthropic",
      blocks: [{ type: "thinking", thinking: "no signature" }],
    },
  };
  const sanitizedEmpty = sanitizeReasoningForProvider([allUnsignedTurn], "anthropic");
  eq("sanitizeReasoningForProvider drops envelope when all blocks are unsigned or empty", sanitizedEmpty[0]?.opaqueEnvelope, undefined);

  const openrouterTurn: PreservedTurnContext = {
    ...anthTurn,
    opaqueEnvelope: {
      provider: "openrouter",
      originModel: "anthropic/claude-sonnet-4",
      blocks: [{ type: "thinking", thinking: "router thought", signature: "sig-or" }],
    },
  };
  eq(
    "sanitizeReasoningForProvider drops openrouter envelope across upstream vendors",
    sanitizeReasoningForProvider([openrouterTurn], "openrouter", "deepseek/deepseek-r1")[0]?.opaqueEnvelope,
    undefined,
  );
  eq(
    "sanitizeReasoningForProvider keeps openrouter envelope within same upstream vendor",
    sanitizeReasoningForProvider([openrouterTurn], "openrouter", "anthropic/claude-opus-4")[0]?.opaqueEnvelope?.blocks.length,
    1,
  );

  // Ring buffer maxTurns & maxTotalBytes eviction + defaults
  check(
    "DEFAULT_REASONING_CONFIG defaults maxTurns >= 64 and maxTotalBytes >= 256 KiB",
    (DEFAULT_REASONING_CONFIG.maxTurns ?? 0) >= 64 && (DEFAULT_REASONING_CONFIG.maxTotalBytes ?? 0) >= 256 * 1024,
  );

  const maxTurnsBuf = new ReasoningPreserverRingBuffer({ maxTurns: 3 });
  for (let i = 1; i <= 5; i++) {
    maxTurnsBuf.recordTurn(`<think>Unique step ${i}</think>`, true, `turn-${i}`);
  }
  const keptByTurns = maxTurnsBuf.getTurns();
  eq("ReasoningPreserverRingBuffer maxTurns evicts oldest turns", keptByTurns.length, 3);
  eq("ReasoningPreserverRingBuffer maxTurns retains newest turns in order", keptByTurns.map((t) => t.turnId).join(","), "turn-3,turn-4,turn-5");

  const maxBytesBuf = new ReasoningPreserverRingBuffer({ maxTotalBytes: 220 });
  maxBytesBuf.recordTurn(`<think>${"A".repeat(100)}</think>`, true, "b1");
  maxBytesBuf.recordTurn(`<think>${"B".repeat(100)}</think>`, true, "b2");
  maxBytesBuf.recordTurn(`<think>${"C".repeat(100)}</think>`, true, "b3");
  check("ReasoningPreserverRingBuffer maxTotalBytes enforces byte cap", maxBytesBuf.getTotalBytes() <= 220);
  eq("ReasoningPreserverRingBuffer maxTotalBytes retains latest turns", maxBytesBuf.getTurns().map((t) => t.turnId).join(","), "b2,b3");

  // Strict tiny targetTokenLimit in compressReasoningTrace
  const tinyCompressed = compressReasoningTrace("Conclusion: " + "x".repeat(200), 5);
  const tinyMatch = tinyCompressed.match(/<think-summary tokens="(\d+)">\n([\s\S]*)\n<\/think-summary>/);
  check(
    "compressReasoningTrace strictly bounds tiny targetTokenLimit body and tokens",
    tinyMatch !== null && tinyMatch[2].length <= 20 && parseInt(tinyMatch[1], 10) <= 5,
  );

  // Re-verification / self-doubt stall detection
  const stallTurns = [
    "Wait, let me double-check the lockfile parsing logic.",
    "Hold on, let me verify that branch condition one more time.",
    "Actually, let me re-examine whether I might have missed an edge case.",
  ];
  eq("detectReasoningLoops catches repeated re-verification / self-doubt stalls", detectReasoningLoops(stallTurns, 3), true);

  const nonStallTurns = [
    "Wait, let me double-check the failing test line.",
    "Found root cause in parser state machine transition.",
    "Updated transition table and verified clean output.",
  ];
  eq("detectReasoningLoops does not trigger when only one turn re-checks before progress", detectReasoningLoops(nonStallTurns, 3), false);
}

console.log(`\nreasoning-preserver.test: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
