/**
 * WA5/T6: per-model context pressure (85% pre-warning / 100% Pricing Cliff) surfaced by
 * context-economy.ts (statusline + /economy) and model-failover.ts (candidate advice).
 * Thresholds come from sol-pi-core (pricingCliffFor / evaluateOnlineCompaction); nothing
 * here may auto-compact or auto-switch (grill D3), and the three extensions that react to
 * turn_end (sol-pi / context-economy / model-failover) must not double-notify.
 */
import { describe, expect, test } from "bun:test";
import {
  registerContextEconomy as contextEconomy,
  contextTokensFromUsage,
  nextStepGuidance,
} from "../context-hub";
import {
  registerModelFailover as modelFailover,
  buildFailoverAdvice,
  type ModelRoutingConfig,
} from "../model-hub";
import { register as registerSolPi } from "../sol-pi";
import {
  buildSessionTelemetryRecord,
  cacheHitRatePercent,
  estimateSessionCostWithRates,
  processReplToolResult,
  resolveModelPricing,
  sanitizeTokenStats,
} from "./context-hub-commands";
import { ReplContextStore } from "./repl-context-core";
import { lookupCompactionThreshold, type ModelCatalogData } from "./model-catalog";
import {
  COMPACTION_FAILED_RESUME_REMINDER,
  DEFAULT_CONFIG,
  evaluateOnlineCompaction,
  initialOnlineState,
  resolveArchiveDir,
  setPricingCliffCatalog,
  type CompactionDecision,
  type SolPiConfig,
} from "./sol-pi-core";
import { cacheBreakEvenVisits, effectiveCacheWriteReadRatio, pricingCliffFor } from "./sol-pi-pricing-core";
import {
  countLinesPreservingTrailingEmpty,
  flushSelectedCompactionImpl,
  handleTurnEnd,
  requestContextTokens,
  systemPromptChars,
  type Ctx,
  type SolPiRuntimeHost,
  type SolPiSessionState,
} from "./sol-pi-runtime";

const config: SolPiConfig = DEFAULT_CONFIG;
const routing: ModelRoutingConfig = {
  tiers: {
    High: {
      model: "anthropic/claude-sonnet-5-5",
      fallbacks: [
        { model: "anthropic/claude-haiku-5-5", trigger: "token_exhaustion" },
        { model: "openai/gpt-6.2-sol", trigger: "token_exhaustion" },
      ],
    },
    Low: {
      model: "anthropic/claude-haiku-5-5",
      fallbacks: [{ model: "openai/gpt-6.2-sol", trigger: "token_exhaustion" }],
    },
  },
};

interface Harness {
  handlers: Record<string, ((...a: any[]) => any)[]>;
  commands: Record<string, any>;
  sideEffects: string[];
  pi: any;
  notes: { msg: string; level: string }[];
  status: string[];
  ctx: any;
}
function harness(modelProvider: string, modelId: string): Harness {
  const h: Harness = { handlers: {}, commands: {}, sideEffects: [], pi: undefined, notes: [], status: [], ctx: undefined };
  h.pi = new Proxy(
    {
      on: (n: string, fn: any) => void (h.handlers[n] ??= []).push(fn),
      registerCommand: (n: string, d: any) => void (h.commands[n] = d),
      // Tool registration is not a side effect (no model/compaction mutation): keep it
      // out of the sideEffects recorder so ob_recall / online_plan registration stays inert.
      registerTool: (_t: any) => void 0,
      // Session-entry journaling of the online state (upstream appends one entry per
      // provider request) is bookkeeping, not a model/compaction side effect.
      appendEntry: () => void 0,
      // A TUI entry renderer only affects display (SoL-Pi durable checkpoints).
      registerEntryRenderer: () => void 0,
    },
    {
      get(t: any, k: string) {
        if (k in t) return t[k];
        // setModel / compact / sendUserMessage / anything else = a side-effect API.
        return (...a: any[]) => void h.sideEffects.push(String(k));
      },
    }
  );
  h.ctx = {
    model: { provider: modelProvider, id: modelId },
    ui: {
      notify: (msg: string, level: string) => h.notes.push({ msg, level }),
      setStatus: (_k: string, v: string) => h.status.push(v),
      theme: { fg: (_c: string, t: string) => t },
    },
    compact: () => h.sideEffects.push("ctx.compact"),
    modelRegistry: { find: () => (h.sideEffects.push("registry.find"), undefined) },
  };
  return h;
}
async function turnEnd(h: Harness, tokens: number, model?: string) {
  const event = { message: { model, usage: { inputTokens: tokens } } };
  for (const fn of h.handlers["turn_end"] ?? []) await fn(event, h.ctx);
}

describe("per-model thresholds come from sol-pi-core (no second copy)", () => {
  const cases: [string, number, number][] = [
    ["anthropic/claude-haiku-5-5", 90_000, 76_500],
    ["openai/gpt-6.2-sol", 250_000, 212_500],
    ["anthropic/claude-sonnet-5-5", 180_000, 153_000],
  ];
  for (const [model, cliff, warnAt] of cases) {
    test(`${model}: ok below ${warnAt}, warn at ${warnAt}, exceeded at ${cliff}`, () => {
      expect(evaluateOnlineCompaction(warnAt - 1, model, undefined, config).level).toBe("ok");
      const w = evaluateOnlineCompaction(warnAt, model, undefined, config);
      expect(w.level).toBe("warn");
      expect(w.cliff).toBe(cliff);
      expect(evaluateOnlineCompaction(cliff, model, undefined, config).level).toBe("exceeded");
    });
  }
  test("a catalog compaction_threshold change is honoured by context-economy (single source)", async () => {
    setPricingCliffCatalog({ models: { "anthropic/claude-haiku-5-5": { model_id: "claude-haiku-5-5", compaction_threshold: 1000 } } });
    try {
      const h = harness("anthropic", "claude-haiku-5-5");
      contextEconomy(h.pi, { loadConfig: () => config });
      await turnEnd(h, 1000);
      expect(h.status.at(-1)).toContain("cliff 100%");
    } finally {
      setPricingCliffCatalog(undefined);
    }
  });
  test("the onlineContextCompact kill switch (shipped state) does not hide the badge", async () => {
    const killed: SolPiConfig = { ...config, onlineContextCompactConfig: { ...config.onlineContextCompactConfig, enabled: false } };
    const h = harness("anthropic", "claude-haiku-5-5");
    contextEconomy(h.pi, { loadConfig: () => killed });
    await turnEnd(h, 95_000);
    expect(h.status.at(-1)).toContain("cliff");
  });
});

describe("nextStepGuidance / contextTokensFromUsage", () => {
  test("ok -> empty; warn -> plan /compact; exceeded -> /compact + ratio 12.5x", () => {
    const m = "anthropic/claude-haiku-5-5";
    expect(nextStepGuidance(evaluateOnlineCompaction(1000, m, 12.5, config), 12.5)).toBe("");
    const w = nextStepGuidance(evaluateOnlineCompaction(80_000, m, 12.5, config), 12.5);
    expect(w).toContain("89%");
    expect(w).toContain("/compact");
    expect(w).toContain("12.5x");
    const e = nextStepGuidance(evaluateOnlineCompaction(95_000, m, 12.5, config), 12.5);
    expect(e).toContain("Pricing Cliff 超過");
    expect(e).toContain("/compact");
    expect(e).toContain("12.5x");
  });
  test("sums fresh + cache read + cache write (same as sol-pi.ts)", () => {
    expect(contextTokensFromUsage({ inputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 4 })).toBe(7);
    expect(contextTokensFromUsage(undefined)).toBe(0);
  });
});

describe("context-economy: statusline / report only, never notifies, never acts", () => {
  test("85% shows warn badge, 100% shows cliff badge, ok shows none", async () => {
    const h = harness("anthropic", "claude-haiku-5-5");
    contextEconomy(h.pi, { loadConfig: () => config });
    await turnEnd(h, 10_000);
    expect(h.status.at(-1)).not.toContain("cliff");
    await turnEnd(h, 76_500);
    expect(h.status.at(-1)).toContain("85% of cliff");
    await turnEnd(h, 90_000);
    expect(h.status.at(-1)).toContain("🔴 cliff 100%");
  });
  test("/economy includes the next-step guidance", async () => {
    const h = harness("anthropic", "claude-haiku-5-5");
    contextEconomy(h.pi, { loadConfig: () => config });
    await turnEnd(h, 95_000);
    await h.commands["economy"].handler("", h.ctx);
    expect(h.notes.at(-1)!.msg).toContain("Pricing Cliff 超過");
    expect(h.notes.at(-1)!.msg).toContain("95,000/90,000");
  });
  test("no notify and no side-effect API at any level", async () => {
    const h = harness("anthropic", "claude-haiku-5-5");
    contextEconomy(h.pi, { loadConfig: () => config });
    for (const t of [10_000, 76_500, 90_000, 200_000]) await turnEnd(h, t);
    expect(h.notes).toEqual([]);
    expect(h.sideEffects).toEqual([]);
  });
  test("disabled pricingCliffAdvisory -> no badge", async () => {
    const off: SolPiConfig = { ...config, pricingCliffAdvisoryConfig: { enabled: false } };
    const h = harness("anthropic", "claude-haiku-5-5");
    contextEconomy(h.pi, { loadConfig: () => off });
    await turnEnd(h, 95_000);
    expect(h.status.at(-1)).not.toContain("cliff");
  });
});

describe("model-failover advisory", () => {
  test("ok level -> undefined", () => {
    expect(buildFailoverAdvice(1000, "anthropic/claude-sonnet-5-5", routing, config)).toBeUndefined();
  });
  test("no candidates -> undefined (nothing candidate-specific to say)", () => {
    expect(buildFailoverAdvice(95_000, "anthropic/claude-haiku-5-5x-unknown", routing, config)).toBeUndefined();
    expect(buildFailoverAdvice(95_000, "anthropic/claude-sonnet-5-5", undefined, config)).toBeUndefined();
  });
  test("candidate whose cliff <= current tokens is flagged; roomy candidate is not", () => {
    const a = buildFailoverAdvice(160_000, "anthropic/claude-sonnet-5-5", routing, config)!;
    expect(a.level).toBe("warn");
    expect(a.message).toContain("anthropic/claude-haiku-5-5 (cliff 90000 <= 現在 160000");
    expect(a.message).toContain("openai/gpt-6.2-sol (cliff 250000: 余裕あり)");
    expect(a.message).toContain("12.5x");
    expect(a.message).toContain("自動切替はしません");
  });
  test("exceeded wording at 100%", () => {
    const a = buildFailoverAdvice(180_000, "anthropic/claude-sonnet-5-5", routing, config)!;
    expect(a.level).toBe("exceeded");
    expect(a.message).toContain("Pricing Cliff 到達");
  });
  test("turn_end: notifies once per (model, level), never calls setModel/compact", async () => {
    const h = harness("anthropic", "claude-sonnet-5-5");
    modelFailover(h.pi, { loadConfig: () => config, loadRouting: () => routing });
    await turnEnd(h, 10_000);
    expect(h.notes).toHaveLength(0);
    await turnEnd(h, 160_000);
    await turnEnd(h, 161_000);
    expect(h.notes).toHaveLength(1);
    await turnEnd(h, 180_000);
    expect(h.notes).toHaveLength(2);
    await turnEnd(h, 181_000);
    expect(h.notes).toHaveLength(2);
    expect(h.sideEffects).toEqual([]);
  });
  test("onlineContextCompact kill switch alone does not silence the failover advisory", async () => {
    const killed: SolPiConfig = { ...config, onlineContextCompactConfig: { ...config.onlineContextCompactConfig, enabled: false } };
    const h = harness("anthropic", "claude-sonnet-5-5");
    modelFailover(h.pi, { loadConfig: () => killed, loadRouting: () => routing });
    await turnEnd(h, 500_000);
    expect(h.notes.length).toBeGreaterThan(0);
  });
  test("disabled pricingCliffAdvisory -> failover advisory is silent", async () => {
    const off: SolPiConfig = { ...config, pricingCliffAdvisoryConfig: { enabled: false } };
    const h = harness("anthropic", "claude-sonnet-5-5");
    modelFailover(h.pi, { loadConfig: () => off, loadRouting: () => routing });
    await turnEnd(h, 500_000);
    expect(h.notes).toEqual([]);
  });
  test("turn_end handler never invokes setModel even for an exceeded context (explicit spy)", async () => {
    const h = harness("anthropic", "claude-sonnet-5-5");
    modelFailover(h.pi, { loadConfig: () => config, loadRouting: () => routing });
    await turnEnd(h, 500_000);
    expect(h.sideEffects).not.toContain("setModel");
    expect(h.sideEffects).not.toContain("ctx.compact");
  });
});

describe("no duplicate notifications across sol-pi / context-economy / model-failover", () => {
  test("one 85% crossing = exactly one SoL-Pi toast + one failover toast + zero economy toasts; repeats are silent", async () => {
    const h = harness("anthropic", "claude-sonnet-5-5");
    registerSolPi(h.pi, () => config);
    contextEconomy(h.pi, { loadConfig: () => config });
    modelFailover(h.pi, { loadConfig: () => config, loadRouting: () => routing });
    await turnEnd(h, 160_000);
    const sol = h.notes.filter((n) => n.msg.startsWith("[SoL-Pi]"));
    const fo = h.notes.filter((n) => n.msg.startsWith("[model-failover]"));
    expect(sol).toHaveLength(1);
    expect(fo).toHaveLength(1);
    expect(h.notes).toHaveLength(2);
    expect(fo[0].msg).not.toContain("recommend compacting");
    await turnEnd(h, 161_000);
    expect(h.notes).toHaveLength(2);
    expect(h.sideEffects).toEqual([]);
  });
});

describe("lookupCompactionThreshold WeakMap index & edge cases", () => {
  test("exact, dotted, and date-suffixed (-/@) lookups match while partial suffixes do not", () => {
    const cat: ModelCatalogData = {
      models: {
        "anthropic/claude-haiku-5-5": { model_id: "claude-haiku-5-5", compaction_threshold: 90_000 },
        "openai/gpt-6.2-sol": { model_id: "gpt-6.2-sol", compaction_threshold: 250_000 },
      },
    };
    expect(lookupCompactionThreshold(cat, "anthropic/claude-haiku-5-5")).toBe(90_000);
    expect(lookupCompactionThreshold(cat, "claude-haiku-5.5")).toBe(90_000);
    expect(lookupCompactionThreshold(cat, "claude-haiku-5-5@20260101")).toBe(90_000);
    expect(lookupCompactionThreshold(cat, "claude-haiku-5-5-20261101")).toBe(90_000);
    expect(lookupCompactionThreshold(cat, "claude-haiku-5.5@202601")).toBe(90_000);
    expect(lookupCompactionThreshold(cat, "gpt-6-2-sol@20260101")).toBe(250_000);

    // Negative partial / non-date suffixes must NOT match
    expect(lookupCompactionThreshold(cat, "claude-haiku-5-50")).toBeUndefined();
    expect(lookupCompactionThreshold(cat, "xclaude-haiku-5-5")).toBeUndefined();
    expect(lookupCompactionThreshold(cat, "claude-haiku-5-5-123")).toBeUndefined();
    expect(lookupCompactionThreshold(cat, "claude-haiku-5-5-202601019")).toBeUndefined();
  });

  test("preserves first-match order on normalized collisions and invalidates on catalog.models reassignment", () => {
    const cat: ModelCatalogData = {
      models: {
        first: { model_id: "claude-haiku-5-5", compaction_threshold: 90_000 },
        second: { model_id: "claude-haiku-5.5", compaction_threshold: 120_000 },
      },
    };
    expect(lookupCompactionThreshold(cat, "claude-haiku-5-5")).toBe(90_000);
    expect(lookupCompactionThreshold(cat, "claude-haiku-5.5@20260101")).toBe(90_000);

    // Reassigning catalog.models must bypass the previous WeakMap index
    cat.models = {
      "vendor/new-model": { model_id: "new-model", compaction_threshold: 42_000 },
    };
    expect(lookupCompactionThreshold(cat, "claude-haiku-5-5")).toBeUndefined();
    expect(lookupCompactionThreshold(cat, "vendor/new-model")).toBe(42_000);
    expect(lookupCompactionThreshold(cat, "new-model@20260101")).toBe(42_000);
  });

  test("skips empty catalog model_id (have) and empty query modelId (want)", () => {
    const cat: ModelCatalogData = {
      models: {
        emptyBare: { model_id: "", compaction_threshold: 1000 },
        emptyAfterSlash: { model_id: "provider/", compaction_threshold: 2000 },
        valid: { model_id: "claude-haiku-5-5", compaction_threshold: 90_000 },
      },
    };
    expect(lookupCompactionThreshold(cat, "")).toBeUndefined();
    expect(lookupCompactionThreshold(cat, "provider/")).toBeUndefined();
    expect(lookupCompactionThreshold(cat, "-20260101")).toBeUndefined();
    expect(lookupCompactionThreshold(cat, "@20260101")).toBeUndefined();
    expect(lookupCompactionThreshold(cat, "claude-haiku-5-5@20260101")).toBe(90_000);
  });
});

describe("sol-pi-pricing-core non-finite & invalid bounds safety", () => {
  test("evaluateOnlineCompaction sanitizes non-finite and negative inputTokens to 0", () => {
    for (const badTokens of [NaN, Infinity, -Infinity, -1, -50_000]) {
      const adv = evaluateOnlineCompaction(badTokens, "anthropic/claude-haiku-5-5", 12.5, config);
      expect(adv.inputTokens).toBe(0);
      expect(adv.level).toBe("ok");
      expect(adv.shouldCompact).toBe(false);
      expect(adv.cliff).toBe(90_000);
    }
  });

  test("evaluateOnlineCompaction guards invalid warnRatio (<=0, >1, non-finite) to default 0.85", () => {
    for (const badWarnRatio of [0, -0.5, 1.01, 2, NaN, Infinity, -Infinity]) {
      const badCfg: SolPiConfig = {
        ...config,
        onlineContextCompactConfig: {
          ...config.onlineContextCompactConfig,
          warnRatio: badWarnRatio,
        },
      };
      // 90_000 * 0.85 = 76_500
      expect(evaluateOnlineCompaction(76_499, "claude-haiku-5.5", 12.5, badCfg).level).toBe("ok");
      expect(evaluateOnlineCompaction(76_500, "claude-haiku-5.5", 12.5, badCfg).level).toBe("warn");
      expect(evaluateOnlineCompaction(90_000, "claude-haiku-5.5", 12.5, badCfg).level).toBe("exceeded");
    }

    const ratioOneCfg: SolPiConfig = {
      ...config,
      onlineContextCompactConfig: { ...config.onlineContextCompactConfig, warnRatio: 1 },
    };
    expect(evaluateOnlineCompaction(89_999, "claude-haiku-5-5", 12.5, ratioOneCfg).level).toBe("ok");
    expect(evaluateOnlineCompaction(90_000, "claude-haiku-5-5", 12.5, ratioOneCfg).level).toBe("exceeded");
  });

  test("pricingCliffFor and effectiveCacheWriteReadRatio handle dotted/hyphenated slugs and non-finite inputs", () => {
    expect(pricingCliffFor("claude-haiku-5.5", config)).toBe(90_000);
    expect(pricingCliffFor("anthropic/claude-haiku-5-5@20260101", config)).toBe(90_000);

    for (const badThreshold of [NaN, Infinity, -Infinity, 0, -100]) {
      const badCfg: SolPiConfig = {
        ...config,
        onlineContextCompactConfig: {
          ...config.onlineContextCompactConfig,
          tokenPressureThreshold: badThreshold,
        },
      };
      expect(pricingCliffFor("unknown/model", badCfg)).toBe(180_000);
    }

    expect(effectiveCacheWriteReadRatio(NaN, 0)).toBe(12.5);
    expect(effectiveCacheWriteReadRatio(Infinity, 100)).toBe(20.0);
    expect(effectiveCacheWriteReadRatio(-5, 0)).toBe(12.5);
    expect(effectiveCacheWriteReadRatio(0, 100)).toBe(0);
    expect(effectiveCacheWriteReadRatio(12.5, NaN)).toBe(12.5);
    expect(effectiveCacheWriteReadRatio(12.5, Infinity)).toBe(12.5);
    expect(effectiveCacheWriteReadRatio(12.5, 1)).toBe(20.0);
  });

  test("cacheBreakEvenVisits handles multi-tier multipliers and guards invalid bounds", () => {
    expect(cacheBreakEvenVisits(1.25, 0.1)).toBeCloseTo(1.15 / 0.9, 12);
    expect(cacheBreakEvenVisits(2.0, 0.1)).toBeCloseTo(1.9 / 0.9, 12);
    expect(cacheBreakEvenVisits(1.25, 0.25)).toBeCloseTo(1.0 / 0.75, 12);
    expect(cacheBreakEvenVisits(1.0, 0.1)).toBe(1);
    expect(cacheBreakEvenVisits(0.1, 0.1)).toBe(0);
    expect(cacheBreakEvenVisits(0, 0)).toBe(0);

    for (const [w, r] of [
      [1, 1],
      [1.25, 1],
      [2.0, 1.5],
      [1.25, -0.1],
      [0.05, 0.1],
      [NaN, 0.1],
      [1.25, NaN],
      [Infinity, 0.1],
      [1.25, Infinity],
      [1.25, -Infinity],
    ] as const) {
      const out = cacheBreakEvenVisits(w, r);
      expect(Number.isFinite(out)).toBe(true);
      expect(out).toBe(0);
    }
  });
});

describe("resolveModelPricing WeakMap index & dated-suffix parity", () => {
  test("direct lookup takes precedence, WeakMap caches O(1) index, and invalidates on models reassignment", () => {
    const models: Record<string, any> = {
      "anthropic/claude-haiku-5-5": {
        model_id: "claude-haiku-5-5",
        pricing: { input_per_1m: 1.0, output_per_1m: 5.0, cache_read_per_1m: 0.1, cache_write_per_1m: 1.25 },
      },
      "collision-second": {
        model_id: "claude-haiku-5.5",
        pricing: { input_per_1m: 9.0, output_per_1m: 9.0, cache_read_per_1m: 0.9, cache_write_per_1m: 9.0 },
      },
      "empty-have": { model_id: "", pricing: { input_per_1m: 99 } },
      "empty-slash": { model_id: "vendor/", pricing: { input_per_1m: 99 } },
    };
    const cat = { models } as unknown as ModelCatalogData;

    expect(resolveModelPricing("anthropic/claude-haiku-5-5", cat).inputPer1m).toBe(1.0);
    expect(resolveModelPricing("claude-haiku-5.5", cat).inputPer1m).toBe(1.0);
    expect(resolveModelPricing("claude-haiku-5.5@20260101", cat).inputPer1m).toBe(1.0);
    expect(resolveModelPricing("claude-haiku-5-5-202601", cat).inputPer1m).toBe(1.0);
    expect(resolveModelPricing("claude-haiku-5-50", cat).inputPer1m).toBe(3.0);
    expect(resolveModelPricing("claude-haiku-5-5-123", cat).inputPer1m).toBe(3.0);
    expect(resolveModelPricing("", cat).inputPer1m).toBe(3.0);
    expect(resolveModelPricing("vendor/", cat).inputPer1m).toBe(3.0);
    expect(resolveModelPricing("-20260101", cat).inputPer1m).toBe(3.0);

    // Mutating the same models object in-place reuses the cached WeakMap entry (proving O(1) index hit).
    models["late-added"] = {
      model_id: "late-model",
      pricing: { input_per_1m: 7.0, output_per_1m: 14.0, cache_read_per_1m: 0.7, cache_write_per_1m: 8.75 },
    };
    expect(resolveModelPricing("late-model", cat).inputPer1m).toBe(3.0);
    // Direct models[modelId] check still resolves immediately before index lookup.
    expect(resolveModelPricing("late-added", cat).inputPer1m).toBe(7.0);

    // Reassigning catalog.models invalidates the WeakMap index.
    cat.models = {
      "late-added": {
        model_id: "late-model",
        pricing: { input_per_1m: 7.0, output_per_1m: 14.0, cache_read_per_1m: 0.7, cache_write_per_1m: 8.75 },
      },
    } as unknown as ModelCatalogData["models"];
    expect(resolveModelPricing("late-model@20260101", cat).inputPer1m).toBe(7.0);
    expect(resolveModelPricing("claude-haiku-5-5", cat).inputPer1m).toBe(3.0);
  });
});

describe("sanitizeTokenStats & cost/telemetry NaN/negative safety", () => {
  test("clamps non-finite and negative fields consistently across hit rate, cost, and telemetry", () => {
    const dirty = {
      inputTokens: -100,
      outputTokens: NaN,
      cacheReadTokens: 100,
      cacheWriteTokens: 100,
      cacheWrite1hTokens: 250,
      turnCount: Infinity,
    };
    const clean = sanitizeTokenStats(dirty);
    expect(clean).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 100,
      cacheWriteTokens: 100,
      cacheWrite1hTokens: 100,
      write1h: 100,
      write5m: 0,
      turnCount: 0,
    });
    expect(cacheHitRatePercent(dirty)).toBe(50);

    const cost = estimateSessionCostWithRates(dirty, {
      inputPer1m: 3,
      outputPer1m: 15,
      cacheReadPer1m: 0.3,
      cacheWritePer1m: 3.75,
    });
    expect(Number.isFinite(cost)).toBe(true);
    // 100 cacheRead @ $0.3/M + 100 write1h @ max(3.75, 6.0) = $6/M
    expect(cost).toBeCloseTo((100 / 1_000_000) * 0.3 + (100 / 1_000_000) * 6.0, 12);

    const tel = buildSessionTelemetryRecord(
      { ...dirty, cacheWriteTokens: -50, cacheWrite1hTokens: 10 },
      { cwd: "/repo", model: "unknown" },
    );
    expect(tel.turns).toBe(0);
    expect(tel.inputTokens).toBe(0);
    expect(tel.outputTokens).toBe(0);
    expect(tel.cacheWriteTokens).toBe(0);
    expect(tel.cacheWrite5mTokens).toBeUndefined();
    expect(tel.cacheWrite1hTokens).toBeUndefined();
    expect(tel.cacheHitRatePct).toBe(100);
    expect(Number.isFinite(tel.estimatedCostUsd)).toBe(true);
    expect(tel.estimatedCostUsd).toBeGreaterThanOrEqual(0);
  });
});

function makeRuntimeHost(cfg: SolPiConfig = config): {
  host: SolPiRuntimeHost;
  sent: { customType?: string; content?: string }[];
  notes: { msg: string; level?: string }[];
} {
  const sent: { customType?: string; content?: string }[] = [];
  const notes: { msg: string; level?: string }[] = [];
  const s: SolPiSessionState = {
    config: cfg,
    state: initialOnlineState(),
    archiveDir: resolveArchiveDir(cfg),
    journal: undefined,
    archived: new Map(),
    recentTools: [],
    editedFiles: new Set(),
    lastValidatorFailed: false,
    postFailureBash: 0,
    lastLevel: "ok",
    lastAdvice: "",
    lastUsage: undefined,
    cacheWrite1hTokens: 0,
    reducerCalls: 0,
    pendingBoundary: undefined,
    selected: undefined,
    activeDebt: undefined,
    compactionInFlight: false,
    requestPending: false,
    compactionRefused: false,
    observedMessages: [],
    lastInjectedPlanHash: "",
    missionCache: new Map(),
    repoRootCache: new Map(),
    traceKeys: new Set(),
    mission: null,
    repoRoot: null,
    trailIndex: undefined,
    tracesWritten: 0,
    lastTraceFile: undefined,
    missionScannedCwd: null,
    missionDirty: true,
    missionLastNullCheckAt: 0,
    stats: { packed: 0, rawBytes: 0, savedBytes: 0, reduced: 0, reducedFallback: 0, recalled: 0, compactions: 0 },
  };
  const pi = {
    appendEntry: () => void 0,
    sendMessage: (msg: { customType?: string; content?: string }) => void sent.push(msg),
  } as unknown as SolPiRuntimeHost["pi"];
  const host: SolPiRuntimeHost = {
    pi,
    s,
    loadConfig: () => cfg,
    persist: () => void 0,
    notify: (_ctx, msg, level) => void notes.push({ msg, level }),
  };
  return { host, sent, notes };
}

const sampleDecision = {
  compact: true,
  reason: "boundary_profitable",
  archiveTokens: 20_000,
  memoTokens: 2_000,
  postCompactionTokens: 10_000,
  incrementalCacheCostRatio: 0.25,
} as unknown as CompactionDecision;

describe("sol-pi-runtime helpers & compaction/turn_end guards", () => {
  test("countLinesPreservingTrailingEmpty matches split('\\n').length contract", () => {
    const cases: [string, number][] = [
      ["", 0],
      ["a", 1],
      ["\n", 2],
      ["a\nb", 2],
      ["a\nb\n", 3],
      ["\n\n", 3],
      ["line1\r\nline2\r\n", 3],
    ];
    for (const [input, expected] of cases) {
      expect(countLinesPreservingTrailingEmpty(input)).toBe(expected);
      expect(countLinesPreservingTrailingEmpty(input)).toBe(input === "" ? 0 : input.split("\n").length);
    }
  });

  test("systemPromptChars matches Array.prototype.join('\\n').length exactly across shapes", () => {
    const cases: unknown[] = [
      undefined,
      null,
      42,
      "",
      "hello world",
      [],
      [""],
      ["a"],
      ["a", "bb"],
      ["a", null, "bb"],
      ["a", undefined, "bb"],
      [null, undefined],
      ["a", 123, true, null, "z"],
      new Array(3),
    ];
    for (const raw of cases) {
      const expected = Array.isArray(raw) ? raw.join("\n").length : typeof raw === "string" ? raw.length : 0;
      expect(systemPromptChars(raw)).toBe(expected);
    }

    const { host } = makeRuntimeHost();
    const ctx = { getSystemPrompt: () => ["abcd", null, "efgh"] as unknown as string } as Ctx;
    // "abcd\n\nefgh".length === 10 -> Math.ceil(10 / 4) === 3
    expect(requestContextTokens(host.s, ctx)).toBe(3);
  });

  test("flushSelectedCompactionImpl resets compactionInFlight and activeDebt when ctx.compact or mission refresh throws (no deadlock)", async () => {
    const { host, sent } = makeRuntimeHost();

    // 1. Pre-compact throw during mission refresh (inside try block before ctx.compact)
    host.s.selected = { decision: sampleDecision };
    let compactCalls = 0;
    const throwingCwdCtx: Ctx = {
      get cwd(): string {
        throw new Error("mission refresh cwd failure");
      },
      compact: () => {
        compactCalls++;
      },
    };
    await expect(flushSelectedCompactionImpl(host, throwingCwdCtx)).rejects.toThrow("mission refresh cwd failure");
    expect(compactCalls).toBe(0);
    expect(host.s.compactionInFlight).toBe(false);
    expect(host.s.activeDebt).toBeUndefined();
    expect(sent.at(-1)?.content).toContain(COMPACTION_FAILED_RESUME_REMINDER);

    // 2. Synchronous throw inside ctx.compact
    host.s.selected = { decision: sampleDecision };
    const syncThrowCtx: Ctx = {
      cwd: "/tmp",
      compact: () => {
        compactCalls++;
        throw new Error("compact sync boom");
      },
    };
    await expect(flushSelectedCompactionImpl(host, syncThrowCtx)).rejects.toThrow("compact sync boom");
    expect(compactCalls).toBe(1);
    expect(host.s.compactionInFlight).toBe(false);
    expect(host.s.activeDebt).toBeUndefined();

    // 3. Subsequent compaction proceeds cleanly (proving compactionInFlight is not deadlocked)
    host.s.selected = { decision: sampleDecision };
    const healthyCtx: Ctx = {
      cwd: "/tmp",
      compact: (opts) => {
        compactCalls++;
        opts?.onComplete?.({});
      },
    };
    await flushSelectedCompactionImpl(host, healthyCtx);
    expect(compactCalls).toBe(2);
    expect(host.s.compactionInFlight).toBe(false);
    expect(host.s.activeDebt).toBeUndefined();
  });

  test("handleTurnEnd short-circuits stopReason aborted/error before toolResults.find", () => {
    for (const stopReason of ["aborted", "error"] as const) {
      const cfg: SolPiConfig = {
        ...config,
        pricingCliffAdvisoryConfig: { enabled: false },
        onlineContextCompactConfig: {
          ...config.onlineContextCompactConfig,
          enabled: true,
          compactOnSubtaskBoundary: false,
        },
      };
      const { host } = makeRuntimeHost(cfg);
      host.s.pendingBoundary = { toolCallId: "tc-boundary" };
      let findCalls = 0;
      let abortCalls = 0;
      const rawResults = [{ toolCallId: "tc-boundary", toolName: "update_plan", isError: false }];
      const trackedResults = new Proxy(rawResults, {
        get(target, prop, receiver) {
          if (prop === "find") {
            return (...args: Parameters<typeof rawResults.find>) => {
              findCalls++;
              return target.find(...args);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const ctx: Ctx = {
        compact: () => void 0,
        abort: () => void abortCalls++,
      };
      handleTurnEnd(host, { message: { stopReason }, toolResults: trackedResults }, ctx);
      expect(findCalls).toBe(0);
      expect(host.s.selected).toBeUndefined();
      expect(abortCalls).toBe(0);
    }

    // Positive control: normal stopReason proceeds to toolResults.find
    const cfg: SolPiConfig = {
      ...config,
      pricingCliffAdvisoryConfig: { enabled: false },
      onlineContextCompactConfig: {
        ...config.onlineContextCompactConfig,
        enabled: true,
        compactOnSubtaskBoundary: false,
      },
    };
    const { host } = makeRuntimeHost(cfg);
    host.s.pendingBoundary = { toolCallId: "tc-boundary" };
    let findCalls = 0;
    const rawResults = [{ toolCallId: "tc-boundary", toolName: "update_plan", isError: true }];
    const trackedResults = new Proxy(rawResults, {
      get(target, prop, receiver) {
        if (prop === "find") {
          return (...args: Parameters<typeof rawResults.find>) => {
            findCalls++;
            return target.find(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    handleTurnEnd(host, { message: { stopReason: "stop" }, toolResults: trackedResults }, { compact: () => void 0 });
    expect(findCalls).toBe(1);
  });

  test("handleTurnEnd skips effectiveCacheWriteReadRatio on disabled advisory or undefined tokens", () => {
    const makeSpyConfig = (enabled: boolean) => {
      let ratioReads = 0;
      const cfg: SolPiConfig = {
        ...config,
        pricingCliffAdvisoryConfig: { enabled },
      };
      Object.defineProperty(cfg, "cacheWriteReadRatio", {
        enumerable: true,
        get() {
          ratioReads++;
          return 12.5;
        },
      });
      return { cfg, getRatioReads: () => ratioReads };
    };

    // Disabled advisory fast-path: never reads cacheWriteReadRatio
    const disabled = makeSpyConfig(false);
    const { host: hOff, notes: notesOff } = makeRuntimeHost(disabled.cfg);
    handleTurnEnd(
      hOff,
      { message: { model: "anthropic/claude-haiku-5-5", usage: { inputTokens: 100_000 } } },
      { model: { id: "anthropic/claude-haiku-5-5" } },
    );
    expect(disabled.getRatioReads()).toBe(0);
    expect(hOff.s.lastAdvice).toBe("");
    expect(hOff.s.lastLevel).toBe("ok");
    expect(notesOff).toEqual([]);

    // Enabled advisory, but usage has no context tokens (undefined): computes tokens before ratio
    const noTokens = makeSpyConfig(true);
    const { host: hNoTok } = makeRuntimeHost(noTokens.cfg);
    handleTurnEnd(
      hNoTok,
      { message: { model: "anthropic/claude-haiku-5-5", usage: { output: 42 } } },
      { model: { id: "anthropic/claude-haiku-5-5" } },
    );
    expect(noTokens.getRatioReads()).toBe(0);
    expect(hNoTok.s.lastLevel).toBe("ok");

    // Enabled advisory with valid tokens: evaluates ratio once and updates advice
    const enabled = makeSpyConfig(true);
    const { host: hOn, notes: notesOn } = makeRuntimeHost(enabled.cfg);
    handleTurnEnd(
      hOn,
      { message: { model: "anthropic/claude-haiku-5-5", usage: { inputTokens: 100_000 } } },
      { model: { id: "anthropic/claude-haiku-5-5" } },
    );
    expect(enabled.getRatioReads()).toBe(1);
    expect(hOn.s.lastLevel).toBe("exceeded");
    expect(notesOn).toHaveLength(1);
  });
});

describe("Cycle 42 Lane A: inclusive OpenAI usage, optional multiplier, O(1) REPL fast-path & quiet cache-bust", () => {
  test("onTurnEnd uses normalizeTurnUsage(auto) so inclusive promptTokens never double-counts cached tokens", async () => {
    const h = harness("openai", "gpt-6.2-sol");
    contextEconomy(h.pi, { loadConfig: () => config });
    const ev = {
      message: {
        model: "openai/gpt-6.2-sol",
        usage: {
          promptTokens: 220_000,
          outputTokens: 1_000,
          cacheReadInputTokens: 200_000,
          inputTokensIncludesCached: true,
        },
      },
    };
    for (const fn of h.handlers["turn_end"] ?? []) await fn(ev, h.ctx);
    // gpt-6.2-sol cliff = 250_000, warn = 212_500 -> 220_000 is 88% (warn, NOT exceeded 420_000!)
    expect(h.status.at(-1)).toContain("88% of cliff");
    expect(h.status.at(-1)).not.toContain("🔴 cliff");
    expect(h.notes).toEqual([]);
    expect(h.sideEffects).toEqual([]);
  });

  test("standalone registerContextEconomy wires tool_result without polluting turn_end notes", async () => {
    const h = harness("anthropic", "claude-haiku-5-5");
    contextEconomy(h.pi, { loadConfig: () => config });
    expect(Array.isArray(h.handlers["tool_result"])).toBe(true);
    expect(h.handlers["tool_result"].length).toBe(1);
    for (const fn of h.handlers["tool_result"]) await fn({ isError: true }, h.ctx);
    await turnEnd(h, 95_000);
    expect(h.notes).toEqual([]);
    expect(h.sideEffects).toEqual([]);
  });

  test("estimateSessionCostWithRates preserves 2.0x default and supports optional extendedWriteMultiplier", () => {
    const stats = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000, cacheWrite1hTokens: 1_000_000, turnCount: 1 };
    const defaultCost = estimateSessionCostWithRates(stats, {
      inputPer1m: 3,
      outputPer1m: 15,
      cacheReadPer1m: 0.3,
      cacheWritePer1m: 3.75,
    });
    const customCost = estimateSessionCostWithRates(stats, {
      inputPer1m: 3,
      outputPer1m: 15,
      cacheReadPer1m: 0.3,
      cacheWritePer1m: 3.75,
      extendedWriteMultiplier: 2.5,
    });
    expect(defaultCost).toBeCloseTo(6.0, 9);
    expect(customCost).toBeCloseTo(7.5, 9);
  });

  test("processReplToolResult fast-paths small strings on ReplContextStore without altering >100KB interception", () => {
    const store = new ReplContextStore();
    const small = { toolName: "bash", input: { command: "cat a.txt" }, content: [{ type: "text", text: "short output" }] };
    expect(processReplToolResult(small, config, store)).toBeUndefined();
    const medium = { toolName: "bash", input: { command: "cat m.txt" }, content: [{ type: "text", text: "m".repeat(20_000) }] };
    expect(processReplToolResult(medium, config, store)).toBeUndefined();
    const large = { toolName: "bash", input: { command: "cat big.txt" }, content: [{ type: "text", text: "b".repeat(120_000) }] };
    const res = processReplToolResult(large, config, store);
    expect(res?.content?.[0]?.text).toContain("#repl_buf_");
  });

  test("buildSessionTelemetryRecord omits cacheBustCount and genAiUsage* at zero and emits when positive", () => {
    const zero = buildSessionTelemetryRecord(
      { inputTokens: 0, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, turnCount: 1 },
      { cwd: "/secret", model: "unknown", cacheBustCount: 0 },
    );
    expect(zero.cacheBustCount).toBeUndefined();
    expect(zero.genAiUsageInputTokens).toBeUndefined();
    expect(zero.genAiUsageCacheReadInputTokens).toBeUndefined();
    expect(zero.genAiUsageCacheWriteInputTokens).toBeUndefined();

    const active = buildSessionTelemetryRecord(
      { inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 50, turnCount: 2 },
      { cwd: "/secret", model: "anthropic/claude-haiku-5-5", cacheBustCount: 2 },
    );
    expect(active.cacheBustCount).toBe(2);
    expect(active.genAiUsageInputTokens).toBe(450);
    expect(active.genAiUsageCacheReadInputTokens).toBe(300);
    expect(active.genAiUsageCacheWriteInputTokens).toBe(50);
  });
});
