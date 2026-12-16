import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  registerModelFailover as extension,
  buildFailoverAdvice,
  buildQuotaAdvice,
  canonicalizeModelRef,
  classifyProviderFailure,
  evaluateQuotaGuard,
  findRegistryModel,
  loadQuotaUsage,
  resolveFailoverCandidates,
  splitModelRef,
  type ModelRoutingConfig,
  type QuotaGuardPolicy,
  type QuotaUsage,
} from "../model-hub";
import {
  AimdConcurrencyPacer,
  CircuitBreakerRegistry,
  MAX_BREAKER_ENTRIES,
  evaluateSignedRescue,
  getInFlightLocalCount,
  getOllamaHealthSnapshot,
  getOllamaHealthSnapshotSWR,
  getOllamaProbeFailureCount,
  isLocalCapacitySaturated,
  parseDurationTokenMs,
  probeOllamaHealthAsync,
  releaseLocalSlot,
  resetLocalConcurrencyForTest,
  resetOllamaWarmupCooldownForTest,
  scoreComplexityTier,
  setOllamaHealthSnapshotForTest,
  sharedCircuitBreaker,
  tryAcquireLocalSlot,
  warmupOllamaModelAsync,
} from "./model-roles-core";
import { loadSolPiConfig } from "./sol-pi-core";
import { loadModelCatalog } from "./model-catalog";
import { isVerifiedCacheFresh, loadVerifiedModels, pickVerified, verifiedRefetchTargets } from "./verified-models";

let pass = 0;
let fail = 0;

function eq<T>(name: string, actual: T, expected: T) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}`);
    console.error(`  actual:   ${JSON.stringify(actual)}`);
    console.error(`  expected: ${JSON.stringify(expected)}`);
    fail++;
  }
}

// Fixture mirrors the real model-routing.json tier/fallback shape.
const routing: ModelRoutingConfig = {
  tiers: {
    Low: {
      model: "opencode-go/deepseek-v4.1-flash",
      fallbacks: [
        { model: "ollama/gpt-oss-20b", trigger: "token_exhaustion" },
        { model: "antigravity-cli/gemini-4-hydrogen", trigger: "rate_limit" },
      ],
    },
    Medium: {
      model: "opencode-go/kimi-k3.1-pro",
      fallbacks: [
        { model: "opencode-go/qwen4-max", trigger: "token_exhaustion" },
        { model: "antigravity-cli/gemini-4-hydrogen", trigger: "rate_limit" },
      ],
    },
    High: {
      model: "anthropic/claude-sonnet-5-5",
      fallbacks: [
        { model: "antigravity-cli/claude-sonnet-5-5", trigger: "rate_limit" },
        { model: "openai/gpt-6.2-sol", trigger: "token_exhaustion" },
        { model: "antigravity-cli/gemini-4-argon", trigger: "cost_saver" },
      ],
    },
    XHigh: {
      model: "openai/gpt-6.2-astra",
      fallbacks: [
        { model: "antigravity-cli/gemini-4-argon", trigger: "rate_limit" },
        { model: "anthropic/claude-opus-5-5", trigger: "cost_saver" },
        { model: "opencode-go/kimi-k3.1-pro", trigger: "token_exhaustion" },
      ],
    },
    Max: {
      model: "anthropic/claude-fable-5-2",
      fallbacks: [
        { model: "anthropic/claude-opus-5-5", trigger: "token_exhaustion" },
        { model: "openai/gpt-6.2-astra", trigger: "rate_limit" },
        { model: "antigravity-cli/gemini-4-argon", trigger: "cost_saver" },
      ],
    },
  },
};

// 1. rate_limit on a tier primary resolves to that tier's rate_limit fallback.
eq(
  "rate_limit on High primary -> antigravity-cli/claude-sonnet-5-5",
  resolveFailoverCandidates(routing, "anthropic/claude-sonnet-5-5", "rate_limit"),
  ["antigravity-cli/claude-sonnet-5-5"]
);

// 2. token_exhaustion on a tier primary resolves to that tier's token_exhaustion fallback.
eq(
  "token_exhaustion on High primary -> openai/gpt-6.2-sol",
  resolveFailoverCandidates(routing, "anthropic/claude-sonnet-5-5", "token_exhaustion"),
  ["openai/gpt-6.2-sol"]
);

// 3. rate_limit on Low primary.
eq(
  "rate_limit on Low primary -> gemini-4-hydrogen",
  resolveFailoverCandidates(routing, "opencode-go/deepseek-v4.1-flash", "rate_limit"),
  ["antigravity-cli/gemini-4-hydrogen"]
);

// 4. token_exhaustion on Medium primary.
eq(
  "token_exhaustion on Medium primary -> opencode-go/qwen4-max",
  resolveFailoverCandidates(routing, "opencode-go/kimi-k3.1-pro", "token_exhaustion"),
  ["opencode-go/qwen4-max"]
);

// 5. Unknown model (not in routing at all) yields no candidates (safe no-op).
eq(
  "unknown model -> []",
  resolveFailoverCandidates(routing, "someprovider/unknown-model", "rate_limit"),
  []
);

// 6. Forward-only chain progression: already on the rate_limit fallback, hitting
//    rate_limit again finds no further rate_limit entry -> chain exhausted.
eq(
  "chain exhausted: on antigravity-cli/claude-sonnet-5-5, rate_limit again -> []",
  resolveFailoverCandidates(routing, "antigravity-cli/claude-sonnet-5-5", "rate_limit"),
  []
);

// 7. Home-tier preference: kimi-k3.1-pro is Medium's primary AND XHigh's token_exhaustion
//    fallback. token_exhaustion must resolve via the Medium home tier, not XHigh.
eq(
  "home-tier preference: kimi-k3.1-pro token_exhaustion -> qwen4-max (Medium home)",
  resolveFailoverCandidates(routing, "opencode-go/kimi-k3.1-pro", "token_exhaustion"),
  ["opencode-go/qwen4-max"]
);

// 8. Model that is a tier primary shared as another tier's fallback:
//    openai/gpt-6.2-astra is XHigh primary -> its rate_limit fallback.
eq(
  "openai/gpt-6.2-astra (XHigh primary) rate_limit -> gemini-4-argon",
  resolveFailoverCandidates(routing, "openai/gpt-6.2-astra", "rate_limit"),
  ["antigravity-cli/gemini-4-argon"]
);

// 8b. Cross-tier fall-through (regression): antigravity-cli/gemini-4-argon is a
//     TERMINAL cost_saver fallback in High (dead-end) but a MID-CHAIN rate_limit
//     fallback in XHigh. A token_exhaustion hit must NOT commit to the High dead-end;
//     it must fall through to XHigh and find the downstream token_exhaustion fallback.
//     This is the real 2-hop scenario: XHigh rate_limit -> gemini-4-argon, then
//     a later token_exhaustion -> kimi-k3.1-pro.
eq(
  "fall-through: shared model, token_exhaustion -> kimi-k3.1-pro (via XHigh, not High dead-end)",
  resolveFailoverCandidates(routing, "antigravity-cli/gemini-4-argon", "token_exhaustion"),
  ["opencode-go/kimi-k3.1-pro"]
);

// 8c. Same shared model, rate_limit: no forward rate_limit entry exists after its
//     position in any containing tier -> genuinely exhausted -> [].
eq(
  "fall-through: shared model, rate_limit fully exhausted -> []",
  resolveFailoverCandidates(routing, "antigravity-cli/gemini-4-argon", "rate_limit"),
  []
);

// 9. No matching trigger in the tier (Low has no cost_saver-style token match at end).
eq(
  "no matching trigger -> []",
  resolveFailoverCandidates(
    { tiers: { High: { model: "a/b", fallbacks: [{ model: "a/c", trigger: "rate_limit" }] } } },
    "a/b",
    "token_exhaustion"
  ),
  []
);

// 10. Undefined / empty routing is handled safely.
eq("undefined routing -> []", resolveFailoverCandidates(undefined, "a/b", "rate_limit"), []);
eq("empty tiers -> []", resolveFailoverCandidates({ tiers: {} }, "a/b", "rate_limit"), []);

// 11. splitModelRef parses provider/modelId, rejects malformed refs.
eq("splitModelRef anthropic/claude-sonnet-5-5", splitModelRef("anthropic/claude-sonnet-5-5"), {
  provider: "anthropic",
  modelId: "claude-sonnet-5-5",
});
eq("splitModelRef keeps nested slashes in id", splitModelRef("prov/a/b"), {
  provider: "prov",
  modelId: "a/b",
});
eq("splitModelRef no slash -> undefined", splitModelRef("noslash"), undefined);
eq("splitModelRef leading slash -> undefined", splitModelRef("/x"), undefined);
eq("splitModelRef trailing slash -> undefined", splitModelRef("x/"), undefined);

// 12. Quota guard: pure decision, usage loading, and the turn_end wiring (advisory only).
const qPolicy: QuotaGuardPolicy = {
  enabled: true,
  fiveHourMaxPct: 20,
  weeklyMaxPct: 50,
  highVolumeSubagentDefault: "opencode-go/deepseek-v4.1-flash",
};
eq("quota: disabled policy -> not enabled", evaluateQuotaGuard({ ...qPolicy, enabled: false }, { fiveHourPct: 99, weeklyPct: 99 }).enabled, false);
eq("quota: undefined policy -> not enabled", evaluateQuotaGuard(undefined, { fiveHourPct: 99, weeklyPct: 99 }).enabled, false);
eq("quota: under both limits -> over=false", evaluateQuotaGuard(qPolicy, { fiveHourPct: 19, weeklyPct: 49 }).over, false);
eq("quota: 5h at limit -> over", evaluateQuotaGuard(qPolicy, { fiveHourPct: 20, weeklyPct: 0 }).over, true);
eq("quota: weekly over -> recommend model", evaluateQuotaGuard(qPolicy, { fiveHourPct: 0, weeklyPct: 60 }).recommend, "opencode-go/deepseek-v4.1-flash");
eq("quota: unknown usage -> over=null (not fine)", evaluateQuotaGuard(qPolicy, { fiveHourPct: null, weeklyPct: null }).over, null);
eq("quota: advice only when over", buildQuotaAdvice(evaluateQuotaGuard(qPolicy, { fiveHourPct: 1, weeklyPct: 1 })), undefined);
eq("quota: advice mentions model", buildQuotaAdvice(evaluateQuotaGuard(qPolicy, { fiveHourPct: 30, weeklyPct: 1 }))?.includes("deepseek-v4.1-flash"), true);
eq("quota: env usage parsed", loadQuotaUsage({ OPENCODE_GO_USAGE_5H_PCT: "25", OPENCODE_GO_USAGE_WEEK_PCT: "7" }, "/nonexistent-home"), { fiveHourPct: 25, weeklyPct: 7 });
eq("quota: out-of-range/garbage env -> null", loadQuotaUsage({ OPENCODE_GO_USAGE_5H_PCT: "250", OPENCODE_GO_USAGE_WEEK_PCT: "abc" }, "/nonexistent-home"), { fiveHourPct: null, weeklyPct: null });

{
  const handlers: Array<(e: unknown, ctx: unknown) => Promise<void>> = [];
  const starts: Array<() => Promise<void>> = [];
  const pi: any = {
    on: (name: string, h: any) => (name === "turn_end" ? handlers.push(h) : name === "session_start" ? starts.push(h) : undefined),
  };
  const notes: string[] = [];
  const ctx = { ui: { notify: (m: string) => notes.push(m) } };
  let usage: QuotaUsage = { fiveHourPct: 30, weeklyPct: 0 };
  let refreshed = 0;
  extension(pi, {
    loadConfig: () => ({ pricingCliffAdvisoryConfig: { enabled: false } }) as any,
    loadRouting: () => ({ tiers: {}, routingPolicy: { openCodeGoQuotaGuard: qPolicy } }),
    loadQuota: () => usage,
    refreshModels: () => {
      refreshed++;
    },
  });
  const fire = async () => {
    for (const h of handlers) await h({}, ctx);
  };
  await fire();
  await fire();
  eq("quota wiring: notifies once while the state is unchanged", notes.length, 1);
  usage = { fiveHourPct: 1, weeklyPct: 1 };
  await fire();
  usage = { fiveHourPct: 30, weeklyPct: 0 };
  await fire();
  eq("quota wiring: re-notifies after recovering and crossing again", notes.length, 2);
  for (const s of starts) await s();
  await fire();
  eq("quota wiring: session_start resets", notes.length, 3);
  eq("session_start refreshes the verified model lists", refreshed, 1);
}

// 13. Provider alias resolution for Pi runtime providers (openai-codex, antigravity).
eq("canonicalizeModelRef openai-codex -> openai", canonicalizeModelRef("openai-codex/gpt-6.2-astra"), "openai/gpt-6.2-astra");
eq("canonicalizeModelRef antigravity -> antigravity-cli", canonicalizeModelRef("antigravity/gemini-4-argon"), "antigravity-cli/gemini-4-argon");
eq(
  "alias lookup: openai-codex/gpt-6.2-astra rate_limit -> antigravity-cli/gemini-4-argon",
  resolveFailoverCandidates(routing, "openai-codex/gpt-6.2-astra", "rate_limit"),
  ["antigravity-cli/gemini-4-argon"]
);
eq(
  "alias lookup: antigravity/gemini-4-argon token_exhaustion -> opencode-go/kimi-k3.1-pro",
  resolveFailoverCandidates(routing, "antigravity/gemini-4-argon", "token_exhaustion"),
  ["opencode-go/kimi-k3.1-pro"]
);
{
  const regCalls: string[] = [];
  const fakeReg = {
    find: (p: string, id: string) => {
      regCalls.push(`${p}/${id}`);
      if (p === "openai-codex" && id === "gpt-6.2-sol") return { provider: p, id };
      if (p === "antigravity" && id === "gemini-4-argon") return { provider: p, id };
      if (p === "openai" && id === "direct-hit") return { provider: p, id };
      return undefined;
    },
  };
  eq("findRegistryModel prefers direct match", findRegistryModel(fakeReg, "openai", "direct-hit"), { provider: "openai", id: "direct-hit" });
  eq("findRegistryModel maps openai -> openai-codex", findRegistryModel(fakeReg, "openai", "gpt-6.2-sol"), { provider: "openai-codex", id: "gpt-6.2-sol" });
  eq("findRegistryModel maps antigravity-cli -> antigravity", findRegistryModel(fakeReg, "antigravity-cli", "gemini-4-argon"), { provider: "antigravity", id: "gemini-4-argon" });
  eq("findRegistryModel returns undefined when absent", findRegistryModel(fakeReg, "anthropic", "missing"), undefined);
}

// 14. Cascade failover, context headroom sorting, circuit breaker, and thinking clamp on failover
{
  const cascaded = resolveFailoverCandidates(routing, "antigravity-cli/claude-sonnet-5-5", "rate_limit", {
    cascade: true,
  });
  eq(
    "cascade: antigravity-cli/claude-sonnet-5-5 rate_limit cascades to cross-trigger High fallbacks",
    cascaded,
    ["openai/gpt-6.2-sol", "antigravity-cli/gemini-4-argon"],
  );

  const breaker = new CircuitBreakerRegistry();
  breaker.recordFailure("antigravity-cli/claude-sonnet-5-5", { status: 429, cooldownMs: 60_000, now: 1000 });
  const healthyCascaded = resolveFailoverCandidates(routing, "anthropic/claude-sonnet-5-5", "rate_limit", {
    cascade: true,
    isHealthy: (ref) => breaker.isHealthy(ref, 2000),
  });
  eq(
    "cascade + isHealthy skips cooldown-tripped antigravity-cli provider",
    healthyCascaded,
    ["openai/gpt-6.2-sol"],
  );

  const adv = buildFailoverAdvice(
    240_000,
    "anthropic/claude-haiku-5-5",
    {
      tiers: {
        Low: {
          model: "opencode-go/deepseek-v4.1-flash",
          fallbacks: [
            { model: "anthropic/claude-haiku-5-5", trigger: "rate_limit" },
            { model: "ollama/gpt-oss-20b", trigger: "token_exhaustion", max_context_tokens: 65536 },
          ],
        },
      },
    },
    loadSolPiConfig(),
  );
  eq("buildFailoverAdvice quantifies cold cache write vs warm /compact", Boolean(adv?.message.includes("warm /compact")), true);

  // after_provider_response 429 trips circuit breaker, switches model, and clamps xhigh -> high on opus
  const handlers: Record<string, any> = {};
  let currentThinking: any = "xhigh";
  const switched: string[] = [];
  const cb = new CircuitBreakerRegistry();
  const fakePi: any = {
    on: (name: string, fn: any) => void (handlers[name] = fn),
    getThinkingLevel: () => currentThinking,
    setThinkingLevel: (lvl: any) => {
      currentThinking = lvl;
    },
    setModel: async (m: any) => {
      switched.push(`${m.provider}/${m.id}`);
      return true;
    },
  };
  extension(fakePi, {
    loadConfig: () => ({ pricingCliffAdvisoryConfig: { enabled: false } }) as any,
    loadRouting: () => ({
      tiers: {
        XHigh: {
          model: "openai/gpt-6.2-astra",
          fallbacks: [{ model: "anthropic/claude-opus-5-5", trigger: "rate_limit" }],
        },
      },
    }),
    loadQuota: () => ({ fiveHourPct: null, weeklyPct: null }),
    refreshModels: () => {},
    breaker: cb,
  });
  await handlers.after_provider_response(
    { status: 429, headers: { "retry-after": "20" } },
    {
      model: { provider: "openai-codex", id: "gpt-6.2-astra" },
      modelRegistry: {
        find: (p: string, id: string) =>
          p === "anthropic" && id === "claude-opus-5-5"
            ? { provider: "anthropic", id: "claude-opus-5-5", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: null, max: null } }
            : undefined,
      },
      ui: { notify: () => {} },
    },
  );
  eq("after_provider_response 429 switches to fallback model", switched, ["anthropic/claude-opus-5-5"]);
  eq("after_provider_response clamps thinking xhigh -> high on fallback", currentThinking, "high");
  eq("after_provider_response records cooldown on failed provider", cb.isHealthy("openai-codex/gpt-6.2-astra"), false);

  // Wave 4: 500/502/504, WS 1006/1012, HTTP-200 mid-stream overloaded_error, quotaOver & cache affinity
  eq("classifyProviderFailure detects 502", classifyProviderFailure({ status: 502 }).failed, true);
  eq("classifyProviderFailure detects WS 1006 disconnect", classifyProviderFailure({ errorMessage: "websocket closed 1006" }).failed, true);
  eq("classifyProviderFailure detects HTTP 200 mid-stream overloaded_error", classifyProviderFailure({ status: 200, body: '{"error":{"type":"overloaded_error"}}' }).failed, true);

  const quotaRanked = resolveFailoverCandidates(routing, "anthropic/claude-opus-5-5", "rate_limit", {
    cascade: true,
    quotaOver: true,
  });
  eq("quotaOver demotes opencode-go candidates behind non-opencode-go", quotaRanked[quotaRanked.length - 1]?.startsWith("opencode-go/"), true);

  const warmIntra = resolveFailoverCandidates(
    {
      tiers: {
        Max: {
          model: "anthropic/claude-fable-5-2",
          fallbacks: [
            { model: "openai/gpt-6.2-astra", trigger: "rate_limit", max_context_tokens: 250_000 },
            { model: "anthropic/claude-opus-5-5", trigger: "rate_limit", max_context_tokens: 200_000 },
          ],
        },
      },
    },
    "anthropic/claude-fable-5-2",
    "rate_limit",
    { cascade: true, currentTokens: 80_000, keepRecentTokens: 20_000 },
  );
  eq("rate_limit with large context prefers healthy intra-provider fallback for KV-cache affinity", warmIntra[0], "anthropic/claude-opus-5-5");

  let sleptMs = 0;
  const h2: Record<string, any> = {};
  extension(
    { on: (n: string, fn: any) => void (h2[n] = fn), setModel: async () => false } as any,
    {
      loadConfig: () => ({ pricingCliffAdvisoryConfig: { enabled: false } }) as any,
      loadRouting: () => ({ tiers: {} }),
      loadQuota: () => ({ fiveHourPct: null, weeklyPct: null }),
      refreshModels: () => {},
      breaker: new CircuitBreakerRegistry(),
      sleepFn: async (ms: number) => { sleptMs = ms; },
    },
  );
  await h2.after_provider_response(
    { status: 200, body: "event: error\ndata: overloaded_error", headers: { "retry-after": "2" } },
    { model: { provider: "anthropic", id: "claude-sonnet-5-5" }, modelRegistry: { find: () => undefined }, ui: { notify: () => {} } },
  );
  eq("after_provider_response triggers jittered backoff >= Retry-After when no fallback available", sleptMs >= 2000, true);

  // Round 22: HALF_OPEN probe released if pi.setModel throws during failover
  const cbProbe = new CircuitBreakerRegistry();
  cbProbe.recordFailure("anthropic/claude-opus-5-5", { status: 429, cooldownMs: 1000, now: Date.now() - 2000 });
  eq("probe release test: target starts HALF_OPEN", cbProbe.getState("anthropic/claude-opus-5-5"), "HALF_OPEN");
  const h3: Record<string, any> = {};
  extension(
    {
      on: (n: string, fn: any) => void (h3[n] = fn),
      setModel: async () => {
        throw new Error("boom");
      },
    } as any,
    {
      loadConfig: () => ({ pricingCliffAdvisoryConfig: { enabled: false } }) as any,
      loadRouting: () => ({
        tiers: {
          XHigh: {
            model: "openai/gpt-6.2-astra",
            fallbacks: [{ model: "anthropic/claude-opus-5-5", trigger: "rate_limit" }],
          },
        },
      }),
      loadQuota: () => ({ fiveHourPct: null, weeklyPct: null }),
      refreshModels: () => {},
      breaker: cbProbe,
    },
  );
  await h3.after_provider_response(
    { status: 429 },
    {
      model: { provider: "openai", id: "gpt-6.2-astra" },
      modelRegistry: { find: (p: string, id: string) => ({ provider: p, id }) },
      ui: { notify: () => {} },
    },
  );
  eq("probe release test: HALF_OPEN probe released after setModel throw", cbProbe.isHealthy("anthropic/claude-opus-5-5"), true);

  // Round 25: classifyProviderFailure extracts retry-after-ms and x-ratelimit-reset headers
  eq("classifyProviderFailure reads retry-after-ms header", classifyProviderFailure({ status: 429, headers: { "Retry-After-Ms": "1500" } }).retryAfterMs, 1500);
  eq("classifyProviderFailure reads x-ratelimit-reset-requests duration", classifyProviderFailure({ status: 429, headers: { "X-RateLimit-Reset-Requests": "1m15s" } }).retryAfterMs, 75_000);

  // Round 33: deduplication & exact-trigger preservation under quotaOver on token_exhaustion
  const dupQuota = resolveFailoverCandidates(
    {
      tiers: {
        Medium: {
          model: "anthropic/claude-sonnet-5-5",
          fallbacks: [
            { model: "opencode-go/kimi-k3.1-pro", trigger: "token_exhaustion" },
            { model: "openai-codex/gpt-6.2-sol", trigger: "rate_limit" },
            { model: "openai/gpt-6.2-sol", trigger: "cost_saver" },
          ],
        },
      },
    },
    "anthropic/claude-sonnet-5-5",
    "token_exhaustion",
    { cascade: true, quotaOver: true },
  );
  eq("resolveFailoverCandidates deduplicates canonical aliases and keeps exact trigger ahead of quotaOver cascade",
    dupQuota,
    ["opencode-go/kimi-k3.1-pro", "openai-codex/gpt-6.2-sol"]);

  // Round 34: cache-affinity skips undersized same-provider fallback, NaN currentTokens falls back to cross-provider
  const cacheVsSize = resolveFailoverCandidates(
    {
      tiers: {
        Max: {
          model: "anthropic/claude-fable-5-2",
          fallbacks: [
            { model: "anthropic/claude-haiku-5-5", trigger: "rate_limit", compaction_threshold: 50_000 },
            { model: "openai/gpt-6.2-astra", trigger: "rate_limit", max_context_tokens: 250_000 },
          ],
        },
      },
    },
    "anthropic/claude-fable-5-2",
    "rate_limit",
    { cascade: true, currentTokens: 80_000, keepRecentTokens: 20_000 },
  );
  eq("cache-sensitive rate_limit skips undersized same-provider model in favor of fitting cross-provider",
    cacheVsSize,
    ["openai/gpt-6.2-astra", "anthropic/claude-haiku-5-5"]);

  const nanTokens = resolveFailoverCandidates(
    {
      tiers: {
        Max: {
          model: "anthropic/claude-fable-5-2",
          fallbacks: [
            { model: "anthropic/claude-opus-5-5", trigger: "rate_limit" },
            { model: "openai/gpt-6.2-astra", trigger: "rate_limit" },
          ],
        },
      },
    },
    "anthropic/claude-fable-5-2",
    "rate_limit",
    { cascade: true, currentTokens: Number.NaN },
  );
  eq("rate_limit with NaN currentTokens prefers cross-provider fallback",
    nanTokens[0],
    "openai/gpt-6.2-astra");

  // Round 37: verified-models.ts corrupt non-object JSON, blank model strings, and non-positive fetched_at resilience
  const vmDir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-corrupt-"));
  try {
    fs.writeFileSync(path.join(vmDir, "pi.json"), "null");
    fs.writeFileSync(
      path.join(vmDir, "agy.json"),
      JSON.stringify({ status: "ok", fetched_at: 1_800_000_000 - 10, models: ["", "  ", 42, "antigravity-cli/gemini-4-hydrogen"] }),
    );
    const loadedVm = loadVerifiedModels(1_800_000_000_000, vmDir);
    eq("verified-models rejects null JSON, blank/non-string entries, and keeps valid models", [...loadedVm], ["antigravity-cli/gemini-4-hydrogen"]);
    eq("isVerifiedCacheFresh returns false on null JSON pi.json", isVerifiedCacheFresh(1_800_000_000_000, vmDir), false);
    eq("verifiedRefetchTargets includes pi when pi.json is null JSON", verifiedRefetchTargets(1_800_000_000_000, vmDir), ["pi"]);
    eq("pickVerified rejects blank string", pickVerified("   ", loadedVm), undefined);
  } finally {
    fs.rmSync(vmDir, { recursive: true, force: true });
  }

  // Cycle 4 Stage 6: classifyProviderFailure 402, WS 1011/1013/socket/pipe, quota strings, and token_exhaustion separation
  eq("classifyProviderFailure detects HTTP 402 as rate_limit", {
    failed: classifyProviderFailure({ status: 402 }).failed,
    trigger: classifyProviderFailure({ status: 402 }).trigger,
    status: classifyProviderFailure({ status: 402 }).status,
  }, { failed: true, trigger: "rate_limit", status: 402 });
  for (const [label, ev] of [
    ["WS 1011", { errorMessage: "WebSocket closed with code 1011" }],
    ["WS 1013", { errorMessage: "WebSocket 1013 try again later" }],
    ["premature close", { message: "premature close" }],
    ["socket hang up", { errorMessage: "socket hang up" }],
    ["EPIPE", { code: "EPIPE", message: "write EPIPE" }],
    ["ECONNABORTED", { code: "ECONNABORTED" }],
    ["insufficient_quota", { status: 429, error: { code: "insufficient_quota", message: "quota reached" } }],
    ["credit balance is too low", { status: 400, errorMessage: "Your credit balance is too low to access the API" }],
    ["exceeded your current quota", { errorMessage: "You exceeded your current quota" }],
  ] as const) {
    const res = classifyProviderFailure(ev);
    eq(`classifyProviderFailure ${label} -> rate_limit`, { failed: res.failed, trigger: res.trigger }, { failed: true, trigger: "rate_limit" });
  }
  for (const [label, ev] of [
    ["context_length_exceeded", { status: 400, error: { code: "context_length_exceeded", message: "context_length_exceeded" } }],
    ["maximum context length", { status: 400, errorMessage: "This model's maximum context length is 128000 tokens" }],
    ["prompt is too long", { status: 413, errorMessage: "prompt is too long: 210000 tokens" }],
  ] as const) {
    const res = classifyProviderFailure(ev);
    eq(`classifyProviderFailure ${label} -> token_exhaustion`, { failed: res.failed, trigger: res.trigger }, { failed: true, trigger: "token_exhaustion" });
  }

  // Cycle 4 Stage 6: HALF_OPEN probe slots are NOT acquired for unregistered/unconfigured candidates
  const cbPrecheck = new CircuitBreakerRegistry();
  const past = Date.now() - 2000;
  cbPrecheck.recordFailure("antigravity-cli/unregistered-model", { status: 429, cooldownMs: 1000, now: past });
  cbPrecheck.recordFailure("anthropic/claude-opus-5-5", { status: 429, cooldownMs: 1000, now: past });
  cbPrecheck.recordFailure("openai-codex/gpt-6.2-sol", { status: 429, cooldownMs: 1000, now: past });
  const acquiredTargets: string[] = [];
  const origTryAcquire = cbPrecheck.tryAcquireProbe.bind(cbPrecheck);
  cbPrecheck.tryAcquireProbe = (ref: string, ...rest: any[]) => {
    acquiredTargets.push(ref);
    return origTryAcquire(ref, ...rest);
  };
  const hPrecheck: Record<string, any> = {};
  const switchedPrecheck: string[] = [];
  extension(
    {
      on: (n: string, fn: any) => void (hPrecheck[n] = fn),
      setModel: async (m: any) => {
        switchedPrecheck.push(`${m.provider}/${m.id}`);
        return true;
      },
    } as any,
    {
      loadConfig: () => ({ pricingCliffAdvisoryConfig: { enabled: false } }) as any,
      loadRouting: () => ({
        tiers: {
          Medium: {
            model: "opencode-go/kimi-k3.1-pro",
            fallbacks: [
              { model: "invalid-no-slash", trigger: "rate_limit" },
              { model: "antigravity-cli/unregistered-model", trigger: "rate_limit" },
              { model: "anthropic/claude-opus-5-5", trigger: "rate_limit" },
              { model: "openai/gpt-6.2-sol", trigger: "rate_limit" },
            ],
          },
        },
      }),
      loadQuota: () => ({ fiveHourPct: null, weeklyPct: null }),
      refreshModels: () => {},
      breaker: cbPrecheck,
    },
  );
  await hPrecheck.after_provider_response(
    { status: 429 },
    {
      model: { provider: "opencode-go", id: "kimi-k3.1-pro" },
      modelRegistry: {
        find: (p: string, id: string) => {
          if (p === "anthropic" && id === "claude-opus-5-5") return { provider: p, id, authed: false };
          if (p === "openai-codex" && id === "gpt-6.2-sol") return { provider: p, id, authed: true };
          return undefined;
        },
        hasConfiguredAuth: (m: any) => m.authed === true,
      },
      ui: { notify: () => {} },
    },
  );
  eq("executeAttemptFailover validates candidate before HALF_OPEN tryAcquireProbe", acquiredTargets, ["openai/gpt-6.2-sol"]);
  eq("executeAttemptFailover skips unconfigured HALF_OPEN and switches to configured fallback", switchedPrecheck, ["openai-codex/gpt-6.2-sol"]);
  eq("unregistered HALF_OPEN candidate stays probe-free and healthy", cbPrecheck.isHealthy("antigravity-cli/unregistered-model"), true);
  eq("unconfigured HALF_OPEN candidate stays probe-free and healthy", cbPrecheck.isHealthy("anthropic/claude-opus-5-5"), true);

  // Cycle 4 Stage 6: PI_SUBAGENT=1 skips default refreshModels spawning while preserving deps.refreshModels hook
  const origSubagent = process.env.PI_SUBAGENT;
  process.env.PI_SUBAGENT = "1";
  try {
    let hookCalled = 0;
    const hHook: Record<string, any> = {};
    extension(
      { on: (n: string, fn: any) => void (hHook[n] = fn) } as any,
      {
        loadConfig: () => ({ pricingCliffAdvisoryConfig: { enabled: false } }) as any,
        loadRouting: () => ({ tiers: {} }),
        loadQuota: () => ({ fiveHourPct: null, weeklyPct: null }),
        refreshModels: () => {
          hookCalled++;
        },
      },
    );
    await hHook.session_start?.();
    eq("PI_SUBAGENT=1 still invokes explicit deps.refreshModels hook", hookCalled, 1);

    const hDefault: Record<string, any> = {};
    extension(
      { on: (n: string, fn: any) => void (hDefault[n] = fn) } as any,
      {
        loadConfig: () => ({ pricingCliffAdvisoryConfig: { enabled: false } }) as any,
        loadRouting: () => ({ tiers: {} }),
        loadQuota: () => ({ fiveHourPct: null, weeklyPct: null }),
      },
    );
    let defaultThrew = false;
    try {
      await hDefault.session_start?.();
    } catch {
      defaultThrew = true;
    }
    eq("PI_SUBAGENT=1 default refreshModels skips catalog refresh cleanly", defaultThrew, false);
  } finally {
    if (origSubagent === undefined) delete process.env.PI_SUBAGENT;
    else process.env.PI_SUBAGENT = origSubagent;
  }

  // Cycle 15 Lane A: compound whitespace parseDurationTokenMs & header integration
  eq("parseDurationTokenMs parses '1m 30s'", parseDurationTokenMs("1m 30s"), 90_000);
  eq("parseDurationTokenMs parses '2h 5m 500ms' clamped to 300s", parseDurationTokenMs("2h 5m 500ms"), 300_000);
  eq("parseDurationTokenMs parses '1m 5s 250ms'", parseDurationTokenMs("1m 5s 250ms"), 65_250);
  eq("parseDurationTokenMs trims extra internal/outer whitespace", parseDurationTokenMs("  1m   30s  "), 90_000);
  eq("parseDurationTokenMs rejects blank string", parseDurationTokenMs("   "), undefined);
  eq(
    "classifyProviderFailure parses spaced x-ratelimit-reset-requests",
    classifyProviderFailure({ status: 429, headers: { "X-RateLimit-Reset-Requests": "1m 30s" } }).retryAfterMs,
    90_000,
  );
  eq(
    "classifyProviderFailure parses spaced retry-after clamped at 300s",
    classifyProviderFailure({ status: 429, headers: { "Retry-After": "2h 5m 500ms" } }).retryAfterMs,
    300_000,
  );

  // Cycle 15 Lane A: CircuitBreakerRegistry NaN/negative/overflow sanitization, clamping, & explicit jitter
  const cbSan = new CircuitBreakerRegistry();
  cbSan.recordFailure("openai/gpt-6.2-sol", { status: 429, cooldownMs: Number.NaN, now: 1000 });
  eq("NaN cooldownMs falls back to 15s default (OPEN at +14.999s)", cbSan.getState("openai/gpt-6.2-sol", 15_999), "OPEN");
  eq("NaN cooldownMs transitions to HALF_OPEN at +15s", cbSan.getState("openai/gpt-6.2-sol", 16_000), "HALF_OPEN");

  cbSan.recordFailure("anthropic/claude-sonnet-5-5", { status: 429, cooldownMs: Number.POSITIVE_INFINITY, now: 1000 });
  eq("Infinity cooldownMs falls back to 15s default", cbSan.getState("anthropic/claude-sonnet-5-5", 16_000), "HALF_OPEN");

  const cbSingle502 = new CircuitBreakerRegistry();
  cbSingle502.recordFailure("anthropic/claude-haiku-5-5", { status: 502, retryAfterMs: Number.NaN, now: 1000 });
  eq("NaN retryAfterMs on single 502 does not open circuit", cbSingle502.getState("anthropic/claude-haiku-5-5", 1000), "CLOSED");
  cbSingle502.recordFailure("opencode-go/qwen4-max", { status: 502, retryAfterMs: -500, cooldownMs: -1, now: 1000 });
  eq("negative retryAfterMs does not force circuit OPEN prematurely when cooldownMs=-1", cbSingle502.getState("opencode-go/qwen4-max", 1000), "CLOSED");

  const cbClamp = new CircuitBreakerRegistry();
  cbClamp.recordFailure("openai/gpt-6.2-sol", { status: 429, cooldownMs: 50, now: 1000 });
  eq("underflow cooldownMs=50 clamps to 1000ms (OPEN at +999ms)", cbClamp.getState("openai/gpt-6.2-sol", 1999), "OPEN");
  eq("underflow cooldownMs=50 clamps to 1000ms (HALF_OPEN at +1000ms)", cbClamp.getState("openai/gpt-6.2-sol", 2000), "HALF_OPEN");
  cbClamp.recordFailure("anthropic/claude-sonnet-5-5", { status: 429, cooldownMs: 1_000_000, now: 1000 });
  eq("overflow cooldownMs clamps to 300s (OPEN at +299.999s)", cbClamp.getState("anthropic/claude-sonnet-5-5", 300_999), "OPEN");
  eq("overflow cooldownMs clamps to 300s (HALF_OPEN at +300s)", cbClamp.getState("anthropic/claude-sonnet-5-5", 301_000), "HALF_OPEN");

  const cbJitter = new CircuitBreakerRegistry();
  cbJitter.recordFailure("openai/gpt-6.2-sol", {
    status: 429,
    cooldownMs: 10_000,
    now: 1000,
    jitterRatio: 0.2,
    rand: () => 0.5,
  });
  eq("explicit jitterRatio=0.2 & rand=0.5 extends 10s cooldown to 11s (OPEN at +10.999s)", cbJitter.getState("openai/gpt-6.2-sol", 11_999), "OPEN");
  eq("explicit jitterRatio=0.2 & rand=0.5 reaches HALF_OPEN at +11s", cbJitter.getState("openai/gpt-6.2-sol", 12_000), "HALF_OPEN");
  cbJitter.recordFailure("anthropic/claude-sonnet-5-5", {
    status: 429,
    cooldownMs: 280_000,
    now: 1000,
    jitterRatio: 0.5,
    jitterRand: () => 1,
  });
  eq("explicit jittered cooldown still clamps to 300s max", cbJitter.getState("anthropic/claude-sonnet-5-5", 301_000), "HALF_OPEN");

  eq("CircuitBreakerRegistry ignores NaN/negative now on getState/isHealthy",
    cbClamp.getState("anthropic/claude-sonnet-5-5", Number.NaN) !== undefined &&
    typeof cbClamp.isHealthy("anthropic/claude-sonnet-5-5", -10) === "boolean",
    true);

  // Cycle 15 Lane A: 256-entry bounded eviction preserving active & OPEN keys
  const cbBound = new CircuitBreakerRegistry();
  cbBound.recordFailure("active/model", { status: 429, cooldownMs: 60_000, now: 1000 });
  for (let i = 0; i < 255; i++) {
    cbBound.recordFailure(`closed-${i}/m`, { status: 502, now: 2000 + i });
  }
  eq("breaker bounds entries at MAX_BREAKER_ENTRIES (256) evicting oldest non-OPEN first", cbBound.size, MAX_BREAKER_ENTRIES);
  eq("breaker eviction preserves OPEN active/model over older CLOSED entries", cbBound.getState("active/model", 5000), "OPEN");
  // Updating active/model when full must preserve active/model, and inserting new key evicts oldest non-OPEN.
  cbBound.recordFailure("active/model", { status: 429, cooldownMs: 60_000, now: 5000 });
  cbBound.recordFailure("fresh-closed/m", { status: 502, now: 6000 });
  eq("breaker size stays <= 256 after updating active key and adding new key", cbBound.size, MAX_BREAKER_ENTRIES);
  eq("active/model remains OPEN after update at capacity", cbBound.getState("active/model", 10_000), "OPEN");

  // When all entries are OPEN, inserting another OPEN entry evicts oldest OPEN entries.
  const cbAllOpen = new CircuitBreakerRegistry();
  for (let i = 0; i < 200; i++) {
    cbAllOpen.recordFailure(`open-${i}/m`, { status: 429, cooldownMs: 60_000, now: 10_000 + i });
  }
  eq("all-OPEN breaker caps at MAX_BREAKER_ENTRIES (256)", cbAllOpen.size, MAX_BREAKER_ENTRIES);
  eq("all-OPEN breaker keeps newest OPEN entry", cbAllOpen.getState("open-199/m", 20_000), "OPEN");

  // Cycle 15 Lane A: probeOllamaHealthAsync body cancellation, timeout abort cleanup, and default probe coalescing
  let cancelCount = 0;
  const nonOkSnap = await probeOllamaHealthAsync({
    noCache: true,
    fetchFn: (async () =>
      ({
        ok: false,
        status: 503,
        bodyUsed: false,
        body: {
          cancel: async () => {
            cancelCount++;
          },
        },
      }) as unknown as Response) as typeof fetch,
  });
  eq("probeOllamaHealthAsync cancels unused bodies on non-ok responses", { alive: nonOkSnap.alive, cancelCount }, { alive: false, cancelCount: 2 });

  const timedOutSnap = await probeOllamaHealthAsync({
    noCache: true,
    timeoutMs: 20,
    fetchFn: (async () => new Promise<Response>(() => {})) as typeof fetch,
  });
  eq("probeOllamaHealthAsync aborts and settles on hanging fetch", timedOutSnap.alive, false);

  const prevGlobalFetch = globalThis.fetch;
  setOllamaHealthSnapshotForTest(null);
  let defaultFetchCalls = 0;
  try {
    globalThis.fetch = (async (url: string | URL) => {
      defaultFetchCalls++;
      await new Promise((r) => setTimeout(r, 15));
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "gpt-oss-20b:latest" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    }) as typeof fetch;
    const [s1, s2] = await Promise.all([probeOllamaHealthAsync(), probeOllamaHealthAsync()]);
    eq("probeOllamaHealthAsync coalesces concurrent default probes via ollamaProbeInFlight",
      { calls: defaultFetchCalls, alive1: s1.alive, alive2: s2.alive },
      { calls: 2, alive1: true, alive2: true });
  } finally {
    globalThis.fetch = prevGlobalFetch;
    setOllamaHealthSnapshotForTest(null);
  }

  // Cycle 25 Lane B: single-pass homeTiers/otherTiers partitioning & lazy once-per-call loadModelCatalog()
  let tierReads = 0;
  const spyTiers: Record<string, any> = {};
  const rawSpyTiers: Record<string, any> = {
    Max: {
      model: "anthropic/claude-fable-5-2",
      fallbacks: [
        { model: "openai/gpt-6.2-astra", trigger: "rate_limit" },
        { model: "wrong/from-max", trigger: "rate_limit" },
      ],
    },
    XHigh: {
      model: "openai/gpt-6.2-astra",
      fallbacks: [
        { model: "right/from-xhigh", trigger: "rate_limit" },
        { model: "antigravity-cli/gemini-4-argon", trigger: "cost_saver" },
      ],
    },
    Backup: {
      model: "antigravity-cli/gemini-4-argon",
      fallbacks: [{ model: "only/token-fb", trigger: "token_exhaustion" }],
    },
    Overflow: {
      model: "vendor/primary",
      fallbacks: [
        { model: "antigravity-cli/gemini-4-argon", trigger: "cost_saver" },
        { model: "overflow/rate-fb", trigger: "rate_limit" },
      ],
    },
  };
  for (const [k, v] of Object.entries(rawSpyTiers)) {
    Object.defineProperty(spyTiers, k, {
      enumerable: true,
      get() {
        tierReads++;
        return v;
      },
    });
  }
  const spyRes = resolveFailoverCandidates({ tiers: spyTiers }, "openai-codex/gpt-6.2-astra", "rate_limit");
  eq(
    "single-pass partition prefers canonicalized homeTier (XHigh) even when non-home Max precedes it",
    spyRes,
    ["right/from-xhigh"],
  );
  eq(
    "single-pass partition reads each tier property once across all tiers",
    tierReads,
    Object.keys(rawSpyTiers).length,
  );
  eq(
    "single-pass partition falls through exhausted homeTier (Backup) to downstream otherTier (Overflow)",
    resolveFailoverCandidates({ tiers: spyTiers }, "antigravity/gemini-4-argon", "rate_limit"),
    ["overflow/rate-fb"],
  );

  // Lazy once-per-call loadModelCatalog() in resolveFailoverCandidates + cwd/HOME cache invalidation parity
  const origCwd = process.cwd();
  const origHome = process.env.HOME;
  const tmpFailoverRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-failover-cat-")));
  const tmpRepo = path.join(tmpFailoverRoot, "repo");
  const tmpHome = path.join(tmpFailoverRoot, "home");
  fs.mkdirSync(path.join(tmpRepo, "agent", "models"), { recursive: true });
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.writeFileSync(
    path.join(tmpRepo, "agent", "models", "catalog.json"),
    JSON.stringify({
      models: {
        "vendor-a/small": { compaction_threshold: 40_000 },
        "vendor-b/large": { compaction_threshold: 180_000 },
        "vendor-c/medium": { context_window: 120_000 },
        "vendor-d/xlarge": { context_window: 240_000 },
      },
    }),
  );
  try {
    process.chdir(tmpRepo);
    const loadedCat = loadModelCatalog();
    const rawModels = loadedCat?.models;
    let modelsReads = 0;
    if (loadedCat) {
      Object.defineProperty(loadedCat, "models", {
        configurable: true,
        enumerable: true,
        get() {
          modelsReads++;
          return rawModels;
        },
      });
    }

    const catBackedRouting: ModelRoutingConfig = {
      tiers: {
        High: {
          model: "primary/maker",
          fallbacks: [
            { model: "vendor-a/small", trigger: "cost_saver" },
            { model: "vendor-b/large", trigger: "cost_saver" },
            { model: "vendor-c/medium", trigger: "cost_saver" },
            { model: "vendor-d/xlarge", trigger: "cost_saver" },
          ],
        },
      },
    };

    // 1) Non-cascade call never touches catalog models
    resolveFailoverCandidates(catBackedRouting, "primary/maker", "rate_limit");
    eq("non-cascade resolveFailoverCandidates performs 0 catalog model lookups", modelsReads, 0);

    // 2) Cascade call where all candidates provide inline limits never touches catalog models
    resolveFailoverCandidates(
      {
        tiers: {
          High: {
            model: "primary/maker",
            fallbacks: [
              { model: "vendor-a/small", trigger: "cost_saver", max_context_tokens: 50_000 },
              { model: "vendor-b/large", trigger: "cost_saver", compaction_threshold: 200_000 },
            ],
          },
        },
      },
      "primary/maker",
      "token_exhaustion",
      { cascade: true, currentTokens: 100_000 },
    );
    eq("cascade with inline limits performs 0 catalog model lookups", modelsReads, 0);

    // 3) Cascade across 4 catalog-backed candidates loads catalog models ONCE and ranks accurately
    const rankedFromCat = resolveFailoverCandidates(catBackedRouting, "primary/maker", "token_exhaustion", {
      cascade: true,
      currentTokens: 100_000,
    });
    eq(
      "cascade across 4 catalog-backed candidates evaluates loadModelCatalog()?.models once",
      modelsReads,
      1,
    );
    eq(
      "cascade ranks catalog-backed candidates by compaction_threshold/context_window headroom",
      rankedFromCat,
      ["vendor-d/xlarge", "vendor-b/large", "vendor-c/medium", "vendor-a/small"],
    );

    // 4) Mutating HOME invalidates cached catalog reference cleanly
    process.env.HOME = tmpHome;
    const reloadedAfterHome = loadModelCatalog();
    eq(
      "HOME change invalidates cached catalog reference used by failover",
      reloadedAfterHome !== null && reloadedAfterHome !== loadedCat,
      true,
    );
  } finally {
    process.chdir(origCwd);
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    fs.rmSync(tmpFailoverRoot, { recursive: true, force: true });
  }
}

// Cycle 41 Lane A: model-scoped breaker isolation, SWR + probe failures, warmup breaker gate, VRAM saturation, AIMD & SRR
{
  const cbIso = new CircuitBreakerRegistry();
  cbIso.recordFailure("anthropic/claude-haiku-5-5", { status: 429, cooldownMs: 8000, now: 1000, scope: "model" });
  eq("scope:'model' trips target model", cbIso.isHealthy("anthropic/claude-haiku-5-5", 2000), false);
  eq("scope:'model' leaves sibling anthropic/claude-sonnet-5-5 healthy", cbIso.isHealthy("anthropic/claude-sonnet-5-5", 2000), true);

  cbIso.recordFailure("anthropic/claude-opus-5-5", { status: 429, cooldownMs: 8000, now: 2000 });
  eq("default provider scope still trips sibling anthropic models", cbIso.isHealthy("anthropic/claude-sonnet-5-5", 3000), false);

  try {
    setOllamaHealthSnapshotForTest(null);
    const snap1 = await probeOllamaHealthAsync({
      now: 1000,
      fetchFn: (async (url: string | URL) =>
        new Response(JSON.stringify({ models: String(url).endsWith("/api/tags") ? [{ name: "gpt-oss-20b" }] : [] }), { status: 200 })) as typeof fetch,
    });
    eq("probeOllamaHealthAsync caches fresh snapshot for SWR", { alive: snap1.alive, stale: getOllamaHealthSnapshotSWR(5000, 10_000, 60_000)?.stale }, { alive: true, stale: false });

    const singleErr = await probeOllamaHealthAsync({
      now: 15_000,
      fetchFn: (async () => {
        throw new Error("ETIMEDOUT");
      }) as unknown as typeof fetch,
    });
    eq(
      "single probe timeout preserves installedModels while default TTL returns null past freshTtl",
      {
        installed: singleErr.installedModels.has("gpt-oss-20b"),
        failures: getOllamaProbeFailureCount(),
        defaultSnapNull: getOllamaHealthSnapshot(15_000, 10_000) === null,
        swrStale: getOllamaHealthSnapshotSWR(15_000, 10_000, 60_000)?.stale,
      },
      { installed: true, failures: 1, defaultSnapNull: true, swrStale: true },
    );
  } finally {
    setOllamaHealthSnapshotForTest(null);
  }

  // External AbortSignal cancels probeOllamaHealthAsync cleanly
  const extAc = new AbortController();
  extAc.abort();
  const extAbortedSnap = await probeOllamaHealthAsync({
    noCache: true,
    signal: extAc.signal,
    fetchFn: (async () => new Promise<Response>(() => {})) as typeof fetch,
  });
  eq("probeOllamaHealthAsync honors pre-aborted external AbortSignal", extAbortedSnap.alive, false);

  // Warmup breaker gate & local concurrency cap
  try {
    resetOllamaWarmupCooldownForTest();
    sharedCircuitBreaker.clear();
    sharedCircuitBreaker.recordFailure("ollama", { status: 429, cooldownMs: 5000, now: 1000 });
    eq("warmupOllamaModelAsync gated when ollama circuit OPEN", warmupOllamaModelAsync("ollama/gpt-oss-20b", { now: 2000, fetchFn: (async () => new Response("{}")) as typeof fetch }), false);
    sharedCircuitBreaker.clear();

    resetLocalConcurrencyForTest();
    eq("local slot acquire 1/1 succeeds", tryAcquireLocalSlot("ollama/gpt-oss-20b", 1), true);
    eq("local slot acquire 2/1 rejected at saturation", tryAcquireLocalSlot("ollama/gpt-oss-20b", 1), false);
    eq("isLocalCapacitySaturated(1) true while slot held", isLocalCapacitySaturated(1), true);
    releaseLocalSlot("ollama/gpt-oss-20b");
    eq("local slot released cleanly", { inFlight: getInFlightLocalCount(), saturated: isLocalCapacitySaturated(1) }, { inFlight: 0, saturated: false });
  } finally {
    resetLocalConcurrencyForTest();
    resetOllamaWarmupCooldownForTest();
    sharedCircuitBreaker.clear();
  }

  // AIMD header-proactive backoff + complexity & signed rescue
  const aimd = new AimdConcurrencyPacer({ initialLimit: 6, minLimit: 1, maxLimit: 10, decreaseFactor: 0.5, minRemainingRequests: 2 });
  aimd.recordSuccess({ key: "openai", latencyMs: 120, headers: { "x-ratelimit-remaining-requests": "1" }, now: 1000 });
  eq("AimdConcurrencyPacer shrinks proactively on low x-ratelimit-remaining-requests", { limit: aimd.getLimit("openai"), hedge: aimd.shouldAllowHedge("openai", 1000) }, { limit: 3, hedge: false });

  const tierScore = scoreComplexityTier({ promptTokens: 10_000, constraintCount: 2, domain: "coding" });
  eq("scoreComplexityTier recommends High for medium-large coding task with constraints", tierScore.recommendedTier, "High");

  const rescueMaxStop = evaluateSignedRescue({ currentTier: "Medium", alreadyEscalated: 2, maxEscalations: 2, failureClass: "verification_failed" });
  eq("evaluateSignedRescue stops at maxEscalations cap", rescueMaxStop.action, "stop");
}

console.log(`\nmodel-failover: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
