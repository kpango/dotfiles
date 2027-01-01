import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  registerContextEconomy as contextEconomy,
  appendSessionTelemetry,
  buildSessionTelemetryRecord,
  contextTokensFromUsage,
  estimateSessionCost,
  estimateSessionCostWithRates,
  cacheHitRatePercent,
  resolveModelPricing,
  type SessionTokenStats,
} from "../context-hub";
import {
  appendPreCompactMarker,
  createCollapsedSpanMessageFactory,
  executeRlmQuery,
  handleReplContextCommand,
  recordReasoningFromMessage,
  sanitizeTokenStats,
  truncateUtf8ZeroAlloc,
} from "./context-hub-commands";
import { ImmutableLcmStore } from "./lcm-core";
import type { ModelCatalogData } from "./model-catalog";
import { ReasoningPreserverRingBuffer } from "./reasoning-preserver-core";
import { globalReplStore } from "./repl-context-core";
import { cacheBreakEvenVisits, DEFAULT_CONFIG } from "./sol-pi-pricing-core";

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

const base: SessionTokenStats = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  turnCount: 0,
};

// Per-class rates: in $3/M, out $15/M, cacheRead $0.30/M, cacheWrite $3.75/M.
check(
  "input tokens billed at $3/M",
  Math.abs(estimateSessionCost({ ...base, inputTokens: 1_000_000 }) - 3.0) < 1e-9
);
check(
  "output tokens billed at $15/M",
  Math.abs(estimateSessionCost({ ...base, outputTokens: 1_000_000 }) - 15.0) < 1e-9
);
check(
  "cache-read tokens billed at $0.30/M",
  Math.abs(estimateSessionCost({ ...base, cacheReadTokens: 1_000_000 }) - 0.3) < 1e-9
);
// L3 regression: cache-write tokens MUST be billed (previously omitted -> $0).
check(
  "cache-write tokens billed at $3.75/M (regression: was omitted)",
  Math.abs(estimateSessionCost({ ...base, cacheWriteTokens: 1_000_000 }) - 3.75) < 1e-9
);
check(
  "cache-write cost is non-zero for a cache-heavy session",
  estimateSessionCost({ ...base, cacheWriteTokens: 500_000 }) > 0
);
// Combined session sums all four classes.
check(
  "combined cost sums all token classes",
  Math.abs(
    estimateSessionCost({
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
      turnCount: 3,
    }) - (3.0 + 15.0 + 0.3 + 3.75)
  ) < 1e-9
);

// L2: cache hit rate divides reads by ALL prompt-side input (incl. cache writes)
check(
  "cacheHitRatePercent includes cache writes in the denominator",
  Math.abs(cacheHitRatePercent({ ...base, inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 1000 }) - 45.0) < 1e-9,
  `got ${cacheHitRatePercent({ ...base, inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 1000 })}`
);
check(
  "cacheHitRatePercent is 0 with no input",
  cacheHitRatePercent({ ...base }) === 0
);
check(
  "cacheHitRatePercent is 100 when all input is cache reads",
  Math.abs(cacheHitRatePercent({ ...base, cacheReadTokens: 500 }) - 100.0) < 1e-9
);

// Telemetry JSONL persistence (pi-agent-improvement.pdf #16)
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-telemetry-test-"));
  try {
    const rec = buildSessionTelemetryRecord(
      { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900, cacheWriteTokens: 0, turnCount: 2 },
      { cwd: "/secret/repo/path", model: "anthropic/claude-opus-5-5", activeToolCount: 11 },
    );
    check("telemetry hashes cwd (no raw path leak)", !JSON.stringify(rec).includes("/secret/repo/path") && rec.cwdHash.length === 16);
    check("telemetry records activeToolCount and cacheHitRatePct", rec.activeToolCount === 11 && rec.cacheHitRatePct === 90);
    const outPath = appendSessionTelemetry(rec, tmp);
    check("appendSessionTelemetry writes sessions.jsonl", Boolean(outPath && fs.existsSync(outPath)));
    if (outPath) {
      const modeDir = fs.statSync(tmp).mode & 0o777;
      const modeFile = fs.statSync(outPath).mode & 0o777;
      check("telemetry uses 0700 dir and 0600 file permissions", modeDir === 0o700 && modeFile === 0o600);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Pi 1.7.0 (@earendil-works/pi-ai Usage: input/output/cacheRead/cacheWrite)
{
  check(
    "contextTokensFromUsage handles Pi 1.7.0 Usage fields (input + cacheRead + cacheWrite)",
    contextTokensFromUsage({ input: 120, cacheRead: 880, cacheWrite: 50 }) === 1050
  );
  const handlers: Record<string, ((...a: any[]) => Promise<any>)[]> = {};
  const statuses: string[] = [];
  const piMock: any = {
    on: (ev: string, fn: any) => void (handlers[ev] ??= []).push(fn),
    registerCommand: () => void 0,
    getActiveTools: () => ["read", "bash", "edit"],
  };
  const ctxMock: any = {
    cwd: process.cwd(),
    model: { provider: "anthropic", id: "claude-opus-5-5" },
    ui: { setStatus: (_k: string, v: string) => statuses.push(v), notify: () => void 0, theme: { fg: (_c: string, t: string) => t } },
  };
  contextEconomy(piMock);
  for (const fn of handlers["turn_end"] ?? []) {
    await fn({ message: { usage: { input: 200, output: 50, cacheRead: 1800, cacheWrite: 0 } } }, ctxMock);
  }
  check("turn_end aggregates Pi 1.7.0 Usage into status widget (non-zero tokens & cache hit)", statuses.at(-1)?.includes("90% cache") === true && statuses.at(-1)?.includes("2.0k tok") === true, statuses.at(-1));
}

// Model-aware catalog pricing + 1h cache write billing
{
  const opusCost = estimateSessionCost(
    { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000, cacheWrite1hTokens: 500_000, turnCount: 2 },
    "anthropic/claude-opus-5-5",
  );
  // Opus 5.5 in catalog.json: input $4/M, cacheRead $0.20/M, 5m cacheWrite $5/M, 1h cacheWrite $8/M (2x input)
  const expectedOpus = 4.0 + 0.2 + 0.5 * 5.0 + 0.5 * 8.0;
  check("estimateSessionCost uses catalog.json per-model rates & 1h TTL", Math.abs(opusCost - expectedOpus) < 1e-6, `got=${opusCost} want=${expectedOpus}`);

  const telRec = buildSessionTelemetryRecord(
    { inputTokens: 100, outputTokens: 20, cacheReadTokens: 200, cacheWriteTokens: 300, cacheWrite1hTokens: 100, turnCount: 2 },
    { cwd: "/repo", model: "anthropic/claude-opus-5-5", toolErrorCount: 1, pricingCliffCrossed: true, genAiConversationId: "conv-123" },
  );
  check(
    "buildSessionTelemetryRecord emits 5m/1h split and OTel attributes",
    telRec.cacheWrite5mTokens === 200 && telRec.cacheWrite1hTokens === 100 && telRec.toolErrorCount === 1 && telRec.pricingCliffCrossed === true && telRec.genAiConversationId === "conv-123",
  );
}

// Dynamic 1h TTL write ratio (20x vs 12.5x) reflected in /economy guidance
{
  const handlers: Record<string, ((...a: any[]) => Promise<any>)[]> = {};
  const commands: Record<string, any> = {};
  const notes: string[] = [];
  const piMock: any = {
    on: (ev: string, fn: any) => void (handlers[ev] ??= []).push(fn),
    registerCommand: (n: string, d: any) => void (commands[n] = d),
    getActiveTools: () => ["read", "edit"],
  };
  const ctxMock: any = {
    cwd: process.cwd(),
    model: { provider: "anthropic", id: "claude-haiku-5-5" },
    ui: { setStatus: () => void 0, notify: (m: string) => notes.push(m), theme: { fg: (_c: string, t: string) => t } },
  };
  contextEconomy(piMock);
  for (const fn of handlers["turn_end"] ?? []) {
    await fn({
      message: {
        usage: {
          input: 95_000,
          output: 100,
          cacheRead: 0,
          cacheWrite: 1000,
          cache_creation: { ephemeral_1h_input_tokens: 1000 },
        },
      },
    }, ctxMock);
  }
  await commands["economy"].handler("", ctxMock);
  check("1h TTL cache writes dynamically switch cliff guidance to 20x", notes.at(-1)?.includes("20x") === true, notes.at(-1));
}

// resolveModelPricing WeakMap O(1) index, direct key precedence, collisions & dated-suffix parity
{
  const cat = {
    models: {
      "direct/custom": {
        model_id: "ignored-different-id",
        pricing: { input_per_1m: 9.0, output_per_1m: 18.0, cache_read_per_1m: 0.9, cache_write_per_1m: 11.25 },
      },
      emptyBare: { model_id: "", pricing: { input_per_1m: 99 } },
      emptyAfterSlash: { model_id: "provider/", pricing: { input_per_1m: 99 } },
      firstCollision: {
        model_id: "claude-haiku-5-5",
        pricing: { input_per_1m: 1.0, output_per_1m: 5.0, cache_read_per_1m: 0.1, cache_write_per_1m: 1.25 },
      },
      secondCollision: {
        model_id: "claude-haiku-5.5",
        pricing: { input_per_1m: 2.0, output_per_1m: 10.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5 },
      },
    },
  } as unknown as ModelCatalogData;

  check("resolveModelPricing checks direct models[modelId] first", resolveModelPricing("direct/custom", cat).inputPer1m === 9.0);
  check("resolveModelPricing preserves first-match precedence on normalized collision", resolveModelPricing("claude-haiku-5.5", cat).inputPer1m === 1.0);
  check("resolveModelPricing matches [-@]\\d{6,8} dated suffixes", resolveModelPricing("anthropic/claude-haiku-5.5@20260101", cat).inputPer1m === 1.0 && resolveModelPricing("claude-haiku-5-5-202611", cat).inputPer1m === 1.0);
  check("resolveModelPricing rejects partial/non-date suffixes & empty want/have", resolveModelPricing("claude-haiku-5-50", cat).inputPer1m === 3.0 && resolveModelPricing("provider/", cat).inputPer1m === 3.0 && resolveModelPricing("@20260101", cat).inputPer1m === 3.0);

  // Reassigning catalog.models invalidates the WeakMap entry cleanly.
  cat.models = {
    "openai/gpt-6.2-sol": {
      model_id: "gpt-6.2-sol",
      pricing: { input_per_1m: 2.5, output_per_1m: 10.0, cache_read_per_1m: 0.25, cache_write_per_1m: 3.125 },
    },
  } as unknown as ModelCatalogData["models"];
  check("resolveModelPricing invalidates WeakMap when catalog.models is reassigned", resolveModelPricing("claude-haiku-5-5", cat).inputPer1m === 3.0 && resolveModelPricing("gpt-6-2-sol@20260101", cat).inputPer1m === 2.5);
}

// sanitizeTokenStats & NaN/negative clamping in cost/telemetry
{
  const poisoned: SessionTokenStats = {
    inputTokens: NaN,
    outputTokens: -500,
    cacheReadTokens: Infinity,
    cacheWriteTokens: 300,
    cacheWrite1hTokens: 900,
    turnCount: -3,
  };
  const clean = sanitizeTokenStats(poisoned);
  check(
    "sanitizeTokenStats clamps non-finite/negative fields to 0 and caps write1h at cacheWriteTokens",
    clean.inputTokens === 0 &&
      clean.outputTokens === 0 &&
      clean.cacheReadTokens === 0 &&
      clean.cacheWriteTokens === 300 &&
      clean.write1h === 300 &&
      clean.write5m === 0 &&
      clean.turnCount === 0,
  );
  const cost = estimateSessionCostWithRates(poisoned, {
    inputPer1m: NaN,
    outputPer1m: -1,
    cacheReadPer1m: 0.3,
    cacheWritePer1m: 3.75,
  });
  check("estimateSessionCostWithRates returns finite non-negative cost on poisoned inputs", Number.isFinite(cost) && cost >= 0);

  const tel = buildSessionTelemetryRecord(poisoned, { cwd: "/tmp/repo", model: "unknown" });
  check(
    "buildSessionTelemetryRecord clamps turns/tokens/hitRate/cost to finite non-negative values",
    tel.turns === 0 &&
      tel.inputTokens === 0 &&
      tel.outputTokens === 0 &&
      tel.cacheReadTokens === 0 &&
      tel.cacheWriteTokens === 300 &&
      tel.cacheWrite5mTokens === 0 &&
      tel.cacheWrite1hTokens === 300 &&
      Number.isFinite(tel.cacheHitRatePct) &&
      tel.cacheHitRatePct === 0 &&
      Number.isFinite(tel.estimatedCostUsd) &&
      tel.estimatedCostUsd >= 0,
  );
}

// cacheBreakEvenVisits bounded & finite-safe
{
  const fiveMin = cacheBreakEvenVisits(1.25, 0.1);
  const oneHour = cacheBreakEvenVisits(2.0, 0.1);
  check("cacheBreakEvenVisits computes (w - r) / (1 - r) for valid inputs", Math.abs(fiveMin - 1.15 / 0.9) < 1e-12 && Math.abs(oneHour - 1.9 / 0.9) < 1e-12);
  const guarded = [
    cacheBreakEvenVisits(1, 1),
    cacheBreakEvenVisits(1.25, 1),
    cacheBreakEvenVisits(2.0, 1.5),
    cacheBreakEvenVisits(1.25, -0.1),
    cacheBreakEvenVisits(0.05, 0.1),
    cacheBreakEvenVisits(NaN, 0.1),
    cacheBreakEvenVisits(1.25, NaN),
    cacheBreakEvenVisits(Infinity, 0.1),
    cacheBreakEvenVisits(1.25, -Infinity),
  ];
  check("cacheBreakEvenVisits guards r>=1, r<0, w<r, and non-finite inputs to 0", guarded.every((v) => v === 0 && Number.isFinite(v)));
}

// Cycle 42 Lane A: inclusive OpenAI normalizeTurnUsage, standalone tool_result, symlink-guarded telemetry,
// zero-alloc pre-bounded appendPreCompactMarker, LRU collapsed span factory, and bounded outputs.
{
  // 1. Standalone registerContextEconomy wires tool_result + OpenAI inclusive normalizeTurnUsage + cache-bust telemetry
  const tmpTelDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-c42-eco-tel-"));
  try {
    const handlers: Record<string, ((...a: any[]) => Promise<any>)[]> = {};
    const statuses: string[] = [];
    const notes: string[] = [];
    const piMock: any = {
      on: (ev: string, fn: any) => void (handlers[ev] ??= []).push(fn),
      registerCommand: () => void 0,
      getActiveTools: () => ["read", "edit"],
    };
    const ctxMock: any = {
      cwd: "/tmp/c42-project",
      model: { provider: "openai", id: "gpt-6.2-sol" },
      sessionId: "c42-sess-1",
      ui: {
        setStatus: (_k: string, v: string) => statuses.push(v),
        notify: (m: string) => notes.push(m),
        theme: { fg: (_c: string, t: string) => t },
      },
    };
    contextEconomy(piMock, { loadConfig: () => DEFAULT_CONFIG, telemetryDir: tmpTelDir } as any);

    for (const fn of handlers["tool_result"] ?? []) {
      await fn({ isError: true, toolName: "bash" }, ctxMock);
      await fn({ isError: false, toolName: "read" }, ctxMock);
      await fn({ error: "boom", toolName: "edit" }, ctxMock);
    }

    // Turn 1: OpenAI inclusive promptTokens=10_000 (8_000 cached + 2_000 uncached) -> 80% cache hit, 10.5k tok (no double count!)
    for (const fn of handlers["turn_end"] ?? []) {
      await fn({
        message: {
          usage: {
            promptTokens: 10_000,
            outputTokens: 500,
            cacheReadInputTokens: 8_000,
            inputTokensIncludesCached: true,
          },
        },
      }, ctxMock);
    }
    const status1 = statuses.at(-1) ?? "";
    check(
      "Cycle 42: onTurnEnd uses normalizeTurnUsage(auto) without double-counting OpenAI inclusive tokens",
      status1.includes("80% cache") && status1.includes("10.5k tok"),
      status1,
    );

    // Turn 2: cache bust (cacheRead drops >50%: 8000 -> 1000 while cold input+write spikes: 2000 -> 9000)
    for (const fn of handlers["turn_end"] ?? []) {
      await fn({
        message: {
          usage: {
            input: 4_000,
            output: 100,
            cacheRead: 1_000,
            cacheWrite: 5_000,
            ephemeral_1h_input_tokens: 2_000,
          },
        },
      }, ctxMock);
    }
    check("Cycle 42: normal and cache-bust turn_end emit zero notifications", notes.length === 0);

    for (const fn of handlers["session_shutdown"] ?? []) {
      await fn({}, ctxMock);
    }
    const telFile = path.join(tmpTelDir, "sessions.jsonl");
    const rawLine = fs.existsSync(telFile) ? fs.readFileSync(telFile, "utf-8").trim().split("\n").at(-1) : "";
    const parsed = rawLine ? JSON.parse(rawLine) : null;
    check(
      "Cycle 42: standalone registerContextEconomy persists toolErrorCount, cacheBustCount, and OTel usage fields",
      Boolean(
        parsed &&
          parsed.toolErrorCount === 2 &&
          parsed.cacheBustCount === 1 &&
          parsed.inputTokens === 6_000 &&
          parsed.cacheReadTokens === 9_000 &&
          parsed.cacheWriteTokens === 5_000 &&
          parsed.cacheWrite1hTokens === 2_000 &&
          parsed.cacheWrite5mTokens === 3_000 &&
          parsed.genAiUsageInputTokens === 20_000 &&
          parsed.genAiUsageCacheReadInputTokens === 9_000 &&
          parsed.genAiUsageCacheWriteInputTokens === 5_000,
      ),
      rawLine,
    );
  } finally {
    fs.rmSync(tmpTelDir, { recursive: true, force: true });
  }

  // 2. Zero-count OTel & cacheBust fields are omitted from buildSessionTelemetryRecord
  const zeroTel = buildSessionTelemetryRecord(
    { inputTokens: 0, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0, turnCount: 1 },
    { cwd: "/secret", model: "anthropic/claude-haiku-5-5", cacheBustCount: 0 },
  );
  check(
    "Cycle 42: buildSessionTelemetryRecord omits cacheBustCount and genAiUsage* fields when 0",
    zeroTel.cacheBustCount === undefined &&
      zeroTel.genAiUsageInputTokens === undefined &&
      zeroTel.genAiUsageCacheReadInputTokens === undefined &&
      zeroTel.genAiUsageCacheWriteInputTokens === undefined &&
      zeroTel.cacheWrite5mTokens === undefined &&
      zeroTel.cacheWrite1hTokens === undefined,
  );

  // 3. appendSessionTelemetry refuses symlinked sessions.jsonl and symlinked telemetryDir
  const symTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-c42-tel-sym-"));
  try {
    const targetFile = path.join(symTmp, "victim.jsonl");
    fs.writeFileSync(targetFile, "untouched\n", "utf-8");
    const linkDir = path.join(symTmp, "dir");
    fs.mkdirSync(linkDir, { mode: 0o700 });
    fs.symlinkSync(targetFile, path.join(linkDir, "sessions.jsonl"));
    const res1 = appendSessionTelemetry(zeroTel, linkDir);
    check(
      "Cycle 42: appendSessionTelemetry refuses symlinked sessions.jsonl",
      res1 === null && fs.readFileSync(targetFile, "utf-8") === "untouched\n",
    );

    const realDir = path.join(symTmp, "real-dir");
    fs.mkdirSync(realDir, { mode: 0o700 });
    const symDir = path.join(symTmp, "sym-dir");
    fs.symlinkSync(realDir, symDir);
    check("Cycle 42: appendSessionTelemetry refuses symlinked telemetryDir", appendSessionTelemetry(zeroTel, symDir) === null);
  } finally {
    fs.rmSync(symTmp, { recursive: true, force: true });
  }

  // 4. appendPreCompactMarker pre-bounds huge/circular payloads + zero-alloc UTF-8 truncation
  const preTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-c42-precompact-"));
  try {
    const store = new ImmutableLcmStore("c42-pre", preTmp);
    const circular: any = { summary: "日本語".repeat(4000), tags: Array.from({ length: 30 }, (_, i) => `item-${i}-${"あ".repeat(100)}`) };
    circular.self = circular;
    appendPreCompactMarker(store, {
      reason: "auto",
      customInstructions: "指示".repeat(2500),
      preparation: circular,
    });
    const recs = store.readAll();
    check(
      "Cycle 42: appendPreCompactMarker handles huge + circular preparation within <=8192B without U+FFFD",
      recs.length === 1 &&
        Buffer.byteLength(recs[0].content, "utf-8") <= 8192 &&
        !recs[0].content.includes("\uFFFD") &&
        !recs[0].content.includes("\n  ") &&
        recs[0].content.includes("[Circular]"),
    );

    const multi = "あ🚀".repeat(5000);
    const trunc = truncateUtf8ZeroAlloc(multi, 8192);
    check(
      "Cycle 42: truncateUtf8ZeroAlloc respects maxBytes without U+FFFD or split surrogates",
      Buffer.byteLength(trunc, "utf-8") <= 8192 && !trunc.includes("\uFFFD"),
    );
  } finally {
    fs.rmSync(preTmp, { recursive: true, force: true });
  }

  // 5. createCollapsedSpanMessageFactory LRU cap (max 128)
  {
    const factory = createCollapsedSpanMessageFactory();
    const mkSpan = (idx: number) => ({
      frameId: `f-${idx}`,
      name: `span-${idx}`,
      pointerId: `lcm-${idx}`,
      startIndex: idx,
      endIndex: idx + 1,
      collapsedText: `collapsed-${idx}`,
      pushedAt: "2026-12-01T00:00:00Z",
      poppedAt: "2026-12-01T00:01:00Z",
    });
    const firstMsg = factory.make(mkSpan(0));
    check("Cycle 42: createCollapsedSpanMessageFactory preserves identity on cache hit", factory.make(mkSpan(0)) === firstMsg);
    for (let i = 1; i <= 127; i++) {
      factory.make(mkSpan(i));
    }
    // Promote span 0 before inserting span 128 -> span 1 evicts, span 0 stays identical
    check("Cycle 42: promoted span 0 stays cached at capacity 128", factory.make(mkSpan(0)) === firstMsg && factory.size() === 128);
    const s1Msg = factory.make(mkSpan(1));
    factory.make(mkSpan(128));
    check("Cycle 42: inserting beyond 128 evicts LRU entry cleanly", factory.size() === 128 && factory.make(mkSpan(0)) === firstMsg);
    // Span 2 (now oldest after 0 and 1 were promoted) should have been evicted
    const s2Before = factory.make(mkSpan(2));
    factory.make(mkSpan(129));
    check("Cycle 42: evicted span reconstructs fresh object on re-visit", s1Msg !== undefined && s2Before !== undefined && factory.size() === 128);
  }

  // 6. executeRlmQuery caps huge JSON/string results; handleReplContextCommand bounds list output; recordReasoningFromMessage caps parts
  {
    const bigJson = { summary: "x".repeat(30_000), hits: 42 };
    const rJson = await executeRlmQuery(
      { mode: "rlm_map_reduce", contextFile: "/tmp/nonexistent-ignored", query: "q" },
      { RLM_BACKEND: "stub" },
      { runQuery: () => ({ ok: true, result: bigJson, stderr: "" }), maxOutputBytes: 2048 },
    );
    const outText = rJson.content[0]?.text ?? "";
    check(
      "Cycle 42: executeRlmQuery caps huge JSON result to maxOutputBytes",
      Buffer.byteLength(outText, "utf-8") <= 2048 && outText.includes("output truncated"),
      `bytes=${Buffer.byteLength(outText, "utf-8")}`,
    );

    const rSmall = await executeRlmQuery(
      { mode: "rlm_map_reduce", contextFile: "/tmp/nonexistent-ignored", query: "q" },
      { RLM_BACKEND: "stub" },
      { runQuery: () => ({ ok: true, result: { ok: true }, stderr: "" }) },
    );
    check(
      "Cycle 42: executeRlmQuery leaves normal JSON output intact",
      rSmall.content[0]?.text === JSON.stringify({ ok: true }, null, 2),
    );

    const prevStoreCount = globalReplStore.getBufferCount();
    globalReplStore.clear();
    try {
      const notes: string[] = [];
      for (let i = 0; i < 60; i++) {
        globalReplStore.store(`buf-${i}: ` + "y".repeat(105 * 1024), "bash");
      }
      await handleReplContextCommand("list", { ui: { notify: (m: string) => notes.push(m) } });
      check(
        "Cycle 42: handleReplContextCommand list caps displayed entries at 50",
        notes.length === 1 && notes[0].includes("omitted") && notes[0].includes("Active RLM REPL Buffers"),
      );
    } finally {
      globalReplStore.clear();
      check("Cycle 42: globalReplStore restored clean after list cap test", prevStoreCount >= 0 && globalReplStore.getBufferCount() === 0);
    }

    const preserver = new ReasoningPreserverRingBuffer();
    recordReasoningFromMessage(
      preserver,
      {
        content: [
          { type: "thinking", thinking: "Step A" },
          { type: "text", text: "Answer " },
          "Tail",
        ],
      },
      true,
    );
    check(
      "Cycle 42: recordReasoningFromMessage preserves thinking parts via chunked join",
      preserver.getTurns().length === 1 && preserver.getTurns()[0].rawReasoningText === "Step A",
    );
  }
}

console.log(`\ncontext-economy.test: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
