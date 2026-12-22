import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import registerModelRoles from "../model-roles";
import {
  getBareModelAliases,
  getConsensusModels,
  getPiRoleToTier,
  getPiTierModel,
  loadModelCatalog,
  lookupCompactionThreshold,
} from "./model-catalog";
import {
  AimdConcurrencyPacer,
  CircuitBreakerRegistry,
  KNOWN_THINKING_MAPS,
  ROLE_DEFINITIONS,
  clampThinkingForModel,
  clampThinkingLevelDown,
  computeJitteredBackoffMs,
  evaluateSignedRescue,
  extractFailureMeta,
  isThinkingLevelSupported,
  isValidRoleRef,
  loadModelRoutingJson,
  parseRateLimitResetMs,
  parseRetryAfterMs,
  resolveModelCapabilities,
  resolveRoleCandidateChain,
  resolveSubRouteCandidate,
  scoreComplexityTier,
  selectPhysicalCandidate,
  sharedCircuitBreaker,
  type RoutingFileShape,
  type ThinkingCapableModel,
} from "./model-roles-core";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) pass++;
  else {
    fail++;
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
  }
}

const repoRoutingPath = path.resolve(import.meta.dir, "..", "..", "model-routing.json");
const routing = loadModelRoutingJson([repoRoutingPath]);
check("loads repo pi/model-routing.json", routing !== null && Boolean(routing.tiers?.High));

const slowRole = ROLE_DEFINITIONS.find((r) => r.id === "slow")!;
const slowChain = resolveRoleCandidateChain(routing, slowRole);
check("slow role resolves Max tier primary first", slowChain.length >= 2 && slowChain[0].provider === "anthropic");

const tinyRole = ROLE_DEFINITIONS.find((r) => r.id === "tiny")!;
const tinyChain = resolveRoleCandidateChain(routing, tinyRole);
check(
  "tiny role resolves the Low tier cloud primary first (no local hoisting)",
  tinyChain[0]?.provider === "opencode-go" && tinyChain[0]?.modelId === "deepseek-v4.1-flash",
);

const syntheticRouting: RoutingFileShape = {
  default_tier: "High",
  tiers: {
    High: {
      model: "anthropic/claude-sonnet-5-5",
      effort: "high",
      fallbacks: [
        { model: "openai/gpt-6.2-sol", effort: "high", trigger: "rate_limit" },
        { model: "opencode-go/qwen4-max", effort: "high", trigger: "cost_saver" },
      ],
    },
  },
};

const goodRole = ROLE_DEFINITIONS.find((r) => r.id === "good")!;
const chain = resolveRoleCandidateChain(syntheticRouting, goodRole);
const models = new Map<string, { provider: string; id: string; authed: boolean }>([
  ["anthropic/claude-sonnet-5-5", { provider: "anthropic", id: "claude-sonnet-5-5", authed: true }],
  ["openai/gpt-6.2-sol", { provider: "openai", id: "gpt-6.2-sol", authed: false }],
  ["opencode-go/qwen4-max", { provider: "opencode-go", id: "qwen4-max", authed: true }],
]);

const lookup = {
  find: (p: string, id: string) => models.get(`${p}/${id}`),
  isAvailable: (m: { authed: boolean }) => m.authed,
};

const userPick = selectPhysicalCandidate(chain, { reason: "user" }, lookup);
check("user turn selects primary physical model", userPick?.model.id === "claude-sonnet-5-5");

const stickyPick = selectPhysicalCandidate(
  chain,
  { reason: "tool_result", previous: { model: models.get("opencode-go/qwen4-max")!, thinkingLevel: "high" } },
  lookup,
);
check("tool follow-up stays sticky on previous physical model", stickyPick?.model.id === "qwen4-max");

const failoverPick = selectPhysicalCandidate(
  chain,
  { reason: "retry", failed: { model: models.get("anthropic/claude-sonnet-5-5")!, thinkingLevel: "high" } },
  lookup,
);
check("failed primary skips unauthed fallback and picks next authed model", failoverPick?.model.id === "qwen4-max");

// Downward clamping & API rejection protection
check(
  "clampThinkingForModel: kimi-k3.1-pro medium:null clamps downward to low",
  clampThinkingForModel("medium", {
    provider: "opencode-go",
    id: "kimi-k3.1-pro",
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
  }) === "low",
);
check(
  "clampThinkingForModel: anthropic/claude-opus-5-5 caps xhigh/max to high",
  clampThinkingForModel("xhigh", {
    provider: "anthropic",
    id: "claude-opus-5-5",
    reasoning: true,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
  }) === "high",
);
check(
  "clampThinkingForModel: non-reasoning model returns off",
  clampThinkingForModel("high", { provider: "typesafe", id: "jev", reasoning: false }) === "off",
);

// All 10 virtual role/* definitions validate and resolve to non-empty physical candidate chains
check(
  "isValidRoleRef accepts all 10 ROLE_DEFINITIONS and rejects unknown",
  ROLE_DEFINITIONS.every((r) => isValidRoleRef(`role/${r.id}`)) &&
    !isValidRoleRef("role/unknown") &&
    !isValidRoleRef("openai/gpt-6.2-astra"),
);

const liveProviders = new Map<string, { provider: string; id: string; reasoning: boolean }>([
  ["anthropic/claude-sonnet-5-5", { provider: "anthropic", id: "claude-sonnet-5-5", reasoning: true }],
  ["anthropic/claude-fable-5-2", { provider: "anthropic", id: "claude-fable-5-2", reasoning: true }],
  ["anthropic/claude-opus-5-5", { provider: "anthropic", id: "claude-opus-5-5", reasoning: true }],
  ["anthropic/claude-haiku-5-5", { provider: "anthropic", id: "claude-haiku-5-5", reasoning: true }],
  ["openai-codex/gpt-6.2-astra", { provider: "openai-codex", id: "gpt-6.2-astra", reasoning: true }],
  ["openai-codex/gpt-6.2-sol", { provider: "openai-codex", id: "gpt-6.2-sol", reasoning: true }],
  ["opencode-go/deepseek-v4.1-flash", { provider: "opencode-go", id: "deepseek-v4.1-flash", reasoning: true }],
  ["opencode-go/kimi-k3.1-pro", { provider: "opencode-go", id: "kimi-k3.1-pro", reasoning: true }],
  ["opencode-go/qwen4-max", { provider: "opencode-go", id: "qwen4-max", reasoning: true }],
  ["antigravity/gemini-4-argon", { provider: "antigravity", id: "gemini-4-argon", reasoning: true }],
  ["antigravity/gemini-4-hydrogen", { provider: "antigravity", id: "gemini-4-hydrogen", reasoning: true }],
]);

for (const role of ROLE_DEFINITIONS) {
  const cands = resolveRoleCandidateChain(routing, role);
  const picked = selectPhysicalCandidate(
    cands,
    { reason: "user" },
    {
      find: (p, id) =>
        liveProviders.get(`${p}/${id}`) ??
        (p === "openai"
          ? liveProviders.get(`openai-codex/${id}`)
          : p === "antigravity-cli"
            ? liveProviders.get(`antigravity/${id}`)
            : undefined),
      isAvailable: () => true,
    },
  );
  check(`role/${role.id} resolves to a physical model`, picked !== null && Boolean(picked.model.id));
}

// Default loadModelRoutingJson returns cached reference on repeated calls when file unchanged
const defaultRouting1 = loadModelRoutingJson();
const defaultRouting2 = loadModelRoutingJson();
check("loadModelRoutingJson caches default path across repeated calls", defaultRouting1 !== null && defaultRouting1 === defaultRouting2);

// Sticky routing escapes degraded/unavailable previous model
{
  const degradedMap = new Map<string, { provider: string; id: string; authed: boolean }>([
    ["anthropic/claude-sonnet-5-5", { provider: "anthropic", id: "claude-sonnet-5-5", authed: false }],
    ["opencode-go/qwen4-max", { provider: "opencode-go", id: "qwen4-max", authed: true }],
  ]);
  const escaped = selectPhysicalCandidate(
    chain,
    { reason: "tool_result", previous: { model: degradedMap.get("anthropic/claude-sonnet-5-5")!, thinkingLevel: "high" } },
    {
      find: (p, id) => degradedMap.get(`${p}/${id}`),
      isAvailable: (m) => m.authed,
    },
  );
  check("sticky routing escapes unavailable previous model", escaped?.model.id === "qwen4-max");
}

// Shared circuit breaker, Retry-After parsing, jitter backoff, and catalog capabilities
{
  const br = new CircuitBreakerRegistry();
  br.recordFailure("openai/gpt-6.2-astra", { status: 429, retryAfterMs: 10_000, now: 1000 });
  check("CircuitBreakerRegistry opens circuit on 429 for both model and provider alias", !br.isHealthy("openai-codex/gpt-6.2-astra", 2000) && !br.isHealthy("openai/gpt-6.2-sol", 2000));
  check("CircuitBreakerRegistry recovers after cooldown", br.isHealthy("openai/gpt-6.2-astra", 12_000));
  br.recordFailure("anthropic/claude-sonnet-5-5", { status: 429, cooldownMs: 5000, now: 1000 });
  br.recordSuccess("anthropic/claude-sonnet-5-5");
  check("CircuitBreakerRegistry.recordSuccess resets cooldown", br.isHealthy("anthropic/claude-sonnet-5-5", 2000));

  check("parseRetryAfterMs parses numeric seconds", parseRetryAfterMs("12") === 12_000);
  check("parseRetryAfterMs parses stderr retry-after text", parseRetryAfterMs("rate limit, retry after 7s") === 7000);
  check("parseRetryAfterMs parses HTTP-date relative to now and clamps past date to 0",
    parseRetryAfterMs("Wed, 21 Oct 2015 07:28:15 GMT", Date.parse("Wed, 21 Oct 2015 07:28:00 GMT")) === 15_000 &&
    parseRetryAfterMs("Wed, 21 Oct 2015 07:27:00 GMT", Date.parse("Wed, 21 Oct 2015 07:28:00 GMT")) === 0 &&
    parseRetryAfterMs("error 429 unknown") === undefined);
  check("parseRateLimitResetMs parses epoch seconds, compound durations, and relative seconds",
    parseRateLimitResetMs("1700000010", 1_700_000_000_000) === 10_000 &&
    parseRateLimitResetMs("1m30s") === 90_000 &&
    parseRateLimitResetMs("12.5") === 12_500);
  check("computeJitteredBackoffMs honors Retry-After floor", computeJitteredBackoffMs(1, { baseMs: 500, retryAfterMs: 4000, rand: () => 0.1 }) === 4000);
  check("computeJitteredBackoffMs applies full jitter", computeJitteredBackoffMs(2, { baseMs: 1000, maxMs: 10_000, rand: () => 0.5 }) === 1000);

  const dsCap = resolveModelCapabilities("opencode-go/deepseek-v4.1-flash");
  check("deepseek-v4.1-flash medium clamps downward to low", clampThinkingForModel("medium", dsCap) === "low");
  const nonReasoningCap = resolveModelCapabilities("typesafe/jev");
  check("catalog reasoning:false forces typesafe/jev to off", clampThinkingForModel("high", nonReasoningCap) === "off");

  // Wave 4: 3-state HALF_OPEN single-probe circuit breaker & 500/502/504 handling
  const br3 = new CircuitBreakerRegistry();
  br3.recordFailure("openai/gpt-6.2-sol", { status: 502, cooldownMs: 5000, now: 1000 });
  br3.recordFailure("openai/gpt-6.2-sol", { status: 504, cooldownMs: 5000, now: 1100 });
  check("3-state breaker opens after repeated 502/504", br3.getState("openai/gpt-6.2-sol", 2000) === "OPEN" && !br3.isHealthy("openai/gpt-6.2-sol", 2000));
  check("3-state breaker transitions to HALF_OPEN after cooldown", br3.getState("openai/gpt-6.2-sol", 7000) === "HALF_OPEN");
  check("3-state breaker allows first HALF_OPEN probe", br3.tryAcquireProbe("openai/gpt-6.2-sol", 7000) === true);
  check("3-state breaker blocks concurrent second HALF_OPEN probe", br3.tryAcquireProbe("openai/gpt-6.2-sol", 7100) === false && !br3.isHealthy("openai/gpt-6.2-sol", 7100));
  br3.recordFailure("openai/gpt-6.2-sol", { status: 503, cooldownMs: 5000, now: 7200 });
  check("failed HALF_OPEN probe immediately re-opens circuit", br3.getState("openai/gpt-6.2-sol", 7300) === "OPEN");
  br3.recordSuccess("openai/gpt-6.2-sol");
  check("recordSuccess resets 3-state breaker to CLOSED", br3.getState("openai/gpt-6.2-sol", 7400) === "CLOSED");

  // Round 21: HALF_OPEN probe lease TTL expiration, NaN lease guard, and releaseProbe
  const brLease = new CircuitBreakerRegistry();
  brLease.recordFailure("openai/gpt-6.2-sol", { status: 429, cooldownMs: 2000, now: 1000 });
  check("probe lease: HALF_OPEN after cooldown", brLease.getState("openai/gpt-6.2-sol", 3000) === "HALF_OPEN");
  check("probe lease: NaN lease falls back safely to 30s and acquires", brLease.tryAcquireProbe("openai/gpt-6.2-sol", 3000, Number.NaN) === true);
  check("probe lease: concurrent acquire blocked before TTL", brLease.tryAcquireProbe("openai/gpt-6.2-sol", 32_999) === false);
  check("probe lease: expired 30s TTL allows new probe", brLease.tryAcquireProbe("openai/gpt-6.2-sol", 33_000, 1500) === true);
  brLease.releaseProbe("openai/gpt-6.2-sol");
  check("probe lease: releaseProbe frees HALF_OPEN slot immediately", brLease.isHealthy("openai/gpt-6.2-sol", 33_050) && brLease.tryAcquireProbe("openai/gpt-6.2-sol", 33_050) === true);
  brLease.recordFailure("anthropic/claude-sonnet-5-5", { status: 429, cooldownMs: 5000, now: 1000 });
  brLease.releaseProbe("anthropic/claude-sonnet-5-5");
  check("probe lease: releaseProbe does not alter OPEN circuit", brLease.getState("anthropic/claude-sonnet-5-5", 2000) === "OPEN");

  // Round 23: Single 502 keeps circuit CLOSED; explicit allowedFails=1 opens provider-level key
  const br502 = new CircuitBreakerRegistry();
  br502.recordFailure("openai/gpt-6.2-sol", { status: 502, cooldownMs: 3000, now: 1000 });
  check("single 502 keeps circuit CLOSED", br502.getState("openai/gpt-6.2-sol", 1100) === "CLOSED" && br502.isHealthy("openai/gpt-6.2-astra", 1100));
  br502.recordFailure("openai/gpt-6.2-astra", { status: 502, allowedFails: 1, cooldownMs: 3000, now: 1200 });
  check("502 with allowedFails=1 opens provider-level circuit", br502.getState("openai/gpt-6.2-sol", 1300) === "OPEN");

  // Wave 4: Unified KNOWN_THINKING_MAPS + sub_routes
  check("KNOWN_THINKING_MAPS covers kimi-k3.1-pro and claude-sonnet-5-5",
    Boolean(KNOWN_THINKING_MAPS["opencode-go/kimi-k3.1-pro"] && KNOWN_THINKING_MAPS["anthropic/claude-sonnet-5-5"]));
  check("clampThinkingLevelDown clamps xhigh -> high on claude-sonnet-5-5 via shared KNOWN_THINKING_MAPS",
    clampThinkingLevelDown("xhigh", { provider: "anthropic", id: "claude-sonnet-5-5" }) === "high" &&
    !isThinkingLevelSupported({ provider: "opencode-go", id: "kimi-k3.1-pro" }, "medium"));
  const webSub = resolveSubRouteCandidate(routing, "web_research");
  const codeSub = resolveSubRouteCandidate(routing, "code_research");
  check("resolveSubRouteCandidate exposes Low.sub_routes",
    webSub?.modelId === "gemini-4-hydrogen" && codeSub?.modelId === "deepseek-v4.1-flash");

  // Round 30: resolveSubRouteCandidate edge cases (null routing, unqualified+provider, effort override/fallback, blank)
  check("resolveSubRouteCandidate returns null on missing/blank/unqualified",
    resolveSubRouteCandidate(null, "web_research") === null &&
    resolveSubRouteCandidate({ tiers: { Low: { sub_routes: { web_research: { model: "   " } } } } }, "web_research") === null &&
    resolveSubRouteCandidate({ tiers: { Low: { sub_routes: { web_research: { model: "bare-only" } } } } }, "web_research") === null);
  const subExplicitProv = resolveSubRouteCandidate(
    { tiers: { Low: { sub_routes: { code_research: { provider: "opencode-go", model: "deepseek-v4.1-flash", effort: "bogus" } } } } },
    "code_research",
  );
  const subOverride = resolveSubRouteCandidate(routing, "web_research", "medium");
  const subOffKeepsConfig = resolveSubRouteCandidate(routing, "web_research", "off");
  check("resolveSubRouteCandidate handles explicit provider, bogus effort fallback, and requestedThinking overrides",
    subExplicitProv?.provider === "opencode-go" &&
    subExplicitProv.modelId === "deepseek-v4.1-flash" &&
    subExplicitProv.thinkingLevel === "low" &&
    subOverride?.thinkingLevel === "medium" &&
    subOffKeepsConfig?.thinkingLevel === "low");

  // Round 38: model-catalog.ts corrupt JSON / malformed shape resilience
  const corruptRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cat-corrupt-"));
  try {
    fs.mkdirSync(path.join(corruptRoot, "agent", "models"), { recursive: true });
    const catFile = path.join(corruptRoot, "agent", "models", "catalog.json");
    fs.writeFileSync(catFile, "[]");
    check("loadModelCatalog rejects non-object JSON array", loadModelCatalog(corruptRoot) === null);
    fs.writeFileSync(
      catFile,
      JSON.stringify({
        role_aliases: "corrupt",
        legacy_aliases: ["bad"],
        consensus_models: [{ id: "", label: "bad" }, null],
        models: { bad: null, arr: [] },
        harnesses: { pi: { tiers: "not-an-object" } },
      }),
    );
    check("model-catalog helpers fall back cleanly on malformed field types",
      getPiTierModel("Low", corruptRoot) === "opencode-go/deepseek-v4.1-flash" &&
      getPiRoleToTier(corruptRoot)["@smol"] === "Low" &&
      Boolean(getBareModelAliases(corruptRoot).sonnet) &&
      getConsensusModels(corruptRoot).length >= 3 &&
      lookupCompactionThreshold(loadModelCatalog(corruptRoot), "claude-haiku-5-5") === undefined);
  } finally {
    fs.rmSync(corruptRoot, { recursive: true, force: true });
  }

  // Round 26: KNOWN_THINKING_MAPS covers all Pi model-routing.json primary & fallback models
  const routingRefs = new Set<string>();
  for (const tierCfg of Object.values(routing?.tiers ?? {})) {
    if (tierCfg.model) routingRefs.add(tierCfg.model);
    for (const fb of tierCfg.fallbacks ?? []) {
      if (fb.model) routingRefs.add(fb.model);
    }
    for (const sr of Object.values(tierCfg.sub_routes ?? {})) {
      if (sr.model) routingRefs.add(sr.model);
    }
  }
  const missingMaps = [...routingRefs].filter((ref) => !KNOWN_THINKING_MAPS[ref]);
  check("KNOWN_THINKING_MAPS covers every model in pi/model-routing.json", missingMaps.length === 0, missingMaps.join(","));
  check("KNOWN_THINKING_MAPS clamps antigravity/claude-sonnet-5-5 xhigh -> high and typesafe/jev -> off",
    clampThinkingLevelDown("xhigh", { provider: "antigravity", id: "claude-sonnet-5-5" }) === "high" &&
    clampThinkingLevelDown("high", { provider: "typesafe", id: "jev" }) === "off");

  // Round 27: Align KNOWN_THINKING_MAPS with models.json and active pi models in catalog.json
  const repoModelsJson = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dir, "..", "..", "models.json"), "utf-8"),
  ) as { providers?: Record<string, { models?: Array<{ id?: string }> }> };
  const missingModelsJson: string[] = [];
  for (const [prov, pCfg] of Object.entries(repoModelsJson.providers ?? {})) {
    for (const m of pCfg.models ?? []) {
      const ref = `${prov}/${m.id}`;
      if (m.id && !KNOWN_THINKING_MAPS[ref]) missingModelsJson.push(ref);
    }
  }
  const cat = loadModelCatalog(path.resolve(import.meta.dir, "..", "..", "..", "..", ".."));
  const activePiCatalog = Object.entries((cat?.models ?? {}) as Record<string, { status?: string; harness_support?: string[]; reasoning?: boolean }>)
    .filter(([, v]) => v?.status === "active" && Array.isArray(v.harness_support) && v.harness_support.includes("pi"));
  const missingCatMaps = activePiCatalog.filter(([k]) => !KNOWN_THINKING_MAPS[k]).map(([k]) => k);
  const nonReasoningOk = activePiCatalog
    .filter(([, v]) => v?.reasoning === false)
    .every(([k]) => resolveModelCapabilities(k)?.reasoning === false && clampThinkingLevelDown("high", resolveModelCapabilities(k)) === "off");
  check("KNOWN_THINKING_MAPS aligns with models.json and active pi catalog.json entries",
    missingModelsJson.length === 0 && missingCatMaps.length === 0 && nonReasoningOk,
    `models.json=[${missingModelsJson.join(",")}] catalog=[${missingCatMaps.join(",")}]`);

  // Cycle 4 Lane B: resolveRoleCandidateChain deduplicates via canonicalCatalogKey preserving first-seen order
  const aliasDupRouting: RoutingFileShape = {
    tiers: {
      High: {
        model: "openai-codex/gpt-6.2-sol",
        effort: "high",
        fallbacks: [
          { model: "openai/gpt-6.2-sol", effort: "medium" },
          { model: "antigravity/gemini-4-argon", effort: "high" },
          { model: "antigravity-cli/gemini-4-argon", effort: "low" },
          { model: "anthropic/claude-sonnet-5-5", effort: "high" },
        ],
      },
      Medium: {
        model: "openai/gpt-6.2-sol",
        fallbacks: [
          { model: "openai-codex/gpt-6.2-sol" },
          { model: "antigravity-cli/gemini-4-argon" },
          { model: "antigravity/gemini-4-argon" },
        ],
      },
    },
  };
  const dedupHigh = resolveRoleCandidateChain(aliasDupRouting, { id: "good", name: "Good", tier: "High", defaultEffort: "high" });
  const dedupMed = resolveRoleCandidateChain(aliasDupRouting, { id: "smol", name: "Smol", tier: "Medium", defaultEffort: "low" });
  check("resolveRoleCandidateChain deduplicates canonical aliases preserving first-seen provider order",
    dedupHigh.length === 3 &&
    dedupHigh[0].provider === "openai-codex" &&
    dedupHigh[1].provider === "antigravity" &&
    dedupHigh[2].provider === "anthropic" &&
    dedupMed.length === 2 &&
    dedupMed[0].provider === "openai" &&
    dedupMed[1].provider === "antigravity-cli");

  // Cycle 4 Lane B: model-roles.ts after_provider_response parity & cold routing for role/tiny & role/memory
  {
    const prevFetch = globalThis.fetch;
    try {
      sharedCircuitBreaker.clear();
      const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<void> | void> = {};
      const virtualModels = new Map<string, { route: (req: unknown, ctx: unknown) => { model: { provider: string; id: string }; thinkingLevel: string } }>();
      let bgProbeCalls = 0;
      globalThis.fetch = (async () => {
        bgProbeCalls++;
        return new Response("{}", { status: 503 });
      }) as typeof fetch;

      registerModelRoles({
        on: (name: string, fn: any) => {
          handlers[name] = fn;
        },
        registerVirtualModel: (def: any) => {
          virtualModels.set(`${def.provider}/${def.id}`, def);
        },
      } as any);

      check("model-roles registers role/tiny and role/memory without eager network calls",
        virtualModels.has("role/tiny") && virtualModels.has("role/memory") && bgProbeCalls === 0);

      const tinyRoute = virtualModels.get("role/tiny")!.route(
        { reason: "user", thinkingLevel: "low" },
        {
          modelRegistry: {
            find: (p: string, id: string) => liveProviders.get(`${p}/${id}`),
            hasConfiguredAuth: () => true,
          },
        },
      );
      const memoryRoute = virtualModels.get("role/memory")!.route(
        { reason: "user", thinkingLevel: "low" },
        {
          modelRegistry: {
            find: (p: string, id: string) => liveProviders.get(`${p}/${id}`),
            hasConfiguredAuth: () => true,
          },
        },
      );
      check("role/tiny and role/memory route immediately to the Low tier cloud primary without stalling",
        tinyRoute.model.provider === "opencode-go" &&
        tinyRoute.model.id === "deepseek-v4.1-flash" &&
        memoryRoute.model.provider === "opencode-go" &&
        memoryRoute.model.id === "deepseek-v4.1-flash");

      const afterHook = handlers.after_provider_response;
      check("model-roles registers after_provider_response handler", typeof afterHook === "function");

      const failCases: Array<{ label: string; ref: string; event: unknown }> = [
        { label: "nested 402 statusCode", ref: "openai/gpt-6.2-sol", event: { error: { statusCode: 402 } } },
        { label: "insufficient_quota", ref: "anthropic/claude-sonnet-5-5", event: { status: 400, error: { type: "insufficient_quota" } } },
        { label: "credit balance is too low", ref: "anthropic/claude-opus-5-5", event: { errorMessage: "Your credit balance is too low" } },
        { label: "WS 1006", ref: "opencode-go/qwen4-max", event: { message: "websocket closed 1006" } },
        { label: "WS 1011", ref: "opencode-go/kimi-k3.1-pro", event: { errorMessage: "ws 1011 server error" } },
        { label: "WS 1012", ref: "antigravity-cli/gemini-4-argon", event: { message: "disconnect 1012" } },
        { label: "WS 1013", ref: "antigravity-cli/gemini-4-hydrogen", event: { errorMessage: "try again later 1013" } },
        { label: "socket hang up", ref: "openai-codex/gpt-6.2-astra", event: { message: "socket hang up" } },
        { label: "premature close", ref: "anthropic/claude-haiku-5-5", event: { errorMessage: "premature close" } },
        { label: "EPIPE code", ref: "opencode-go/deepseek-v4.1-flash", event: { code: "EPIPE" } },
      ];
      for (const fc of failCases) {
        const [prov, id] = fc.ref.split("/");
        sharedCircuitBreaker.clear();
        await afterHook(fc.event, { model: { provider: prov, id } });
        check(`after_provider_response trips circuit breaker on ${fc.label}`, !sharedCircuitBreaker.isHealthy(fc.ref));
      }

      // HTTP 200 mid-stream overloaded_error must trip breaker rather than recording success
      sharedCircuitBreaker.clear();
      await afterHook(
        { status: 200, body: "event: error\ndata: overloaded_error" },
        { model: { provider: "anthropic", id: "claude-sonnet-5-5" } },
      );
      check("after_provider_response trips breaker on HTTP 200 mid-stream overloaded_error", !sharedCircuitBreaker.isHealthy("anthropic/claude-sonnet-5-5"));

      // Clean HTTP 2xx fast-path restores breaker health without calling extractFailureMeta (headers/retryAfterMs untouched)
      let cleanMetaReads = 0;
      const clean200Event: Record<string, unknown> = { status: 200 };
      for (const prop of ["headers", "retryAfterMs", "retryAfter", "statusCode"]) {
        Object.defineProperty(clean200Event, prop, {
          enumerable: true,
          get() {
            cleanMetaReads++;
            return undefined;
          },
        });
      }
      await afterHook(clean200Event, { model: { provider: "anthropic", id: "claude-sonnet-5-5" } });
      check(
        "after_provider_response clean HTTP 200 fast-path restores breaker health without extractFailureMeta reads",
        sharedCircuitBreaker.isHealthy("anthropic/claude-sonnet-5-5") && cleanMetaReads === 0,
        `cleanMetaReads=${cleanMetaReads}`,
      );

      // Clean HTTP 204 also takes fast-path; benign HTTP 200 with body falls through and still records success
      sharedCircuitBreaker.recordFailure("anthropic/claude-sonnet-5-5", { status: 429, cooldownMs: 5000 });
      const clean204Event: Record<string, unknown> = { status: 204 };
      Object.defineProperty(clean204Event, "headers", {
        enumerable: true,
        get() {
          cleanMetaReads++;
          return undefined;
        },
      });
      await afterHook(clean204Event, { model: { provider: "anthropic", id: "claude-sonnet-5-5" } });
      check(
        "after_provider_response clean HTTP 204 fast-path restores breaker health without extractFailureMeta reads",
        sharedCircuitBreaker.isHealthy("anthropic/claude-sonnet-5-5") && cleanMetaReads === 0,
        `cleanMetaReads=${cleanMetaReads}`,
      );

      sharedCircuitBreaker.recordFailure("anthropic/claude-sonnet-5-5", { status: 429, cooldownMs: 5000 });
      await afterHook(
        { status: 200, body: 'data: {"type":"message_stop"}' },
        { model: { provider: "anthropic", id: "claude-sonnet-5-5" } },
      );
      check(
        "after_provider_response HTTP 200 with benign SSE body still restores breaker health",
        sharedCircuitBreaker.isHealthy("anthropic/claude-sonnet-5-5"),
      );

      // HTTP 200 with transport error message bypasses fast-path and trips breaker
      await afterHook(
        { status: 200, message: "socket hang up" },
        { model: { provider: "anthropic", id: "claude-sonnet-5-5" } },
      );
      check(
        "after_provider_response HTTP 200 with transport error message bypasses fast-path and trips breaker",
        !sharedCircuitBreaker.isHealthy("anthropic/claude-sonnet-5-5"),
      );
    } finally {
      globalThis.fetch = prevFetch;
      sharedCircuitBreaker.clear();
    }
  }
}

// Cycle 25 Lane A: Google RetryInfo, x-ratelimit-reset-at / x-codex-*-reset-at headers, and single-lookup thinking clamp
{
  const nowMs = 1_700_000_000_000;

  // Google RetryInfo string durations & clamping
  check(
    "extractFailureMeta parses google.rpc.RetryInfo string durations in error.details",
    extractFailureMeta({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }] } }, nowMs).retryAfterMs === 12_000 &&
    extractFailureMeta({ error: { details: [{ "@type": "google.rpc.RetryInfo", retryDelay: "500ms" }] } }, nowMs).retryAfterMs === 500 &&
    extractFailureMeta({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1.5s" }] } }, nowMs).retryAfterMs === 1_500 &&
    extractFailureMeta({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "0s" }] } }, nowMs).retryAfterMs === 0 &&
    extractFailureMeta({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1m30s" }] } }, nowMs).retryAfterMs === 90_000 &&
    extractFailureMeta({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "999s" }] } }, nowMs).retryAfterMs === 300_000,
  );

  // Google RetryInfo protobuf { seconds, nanos }, numeric seconds, top-level details, absent @type, and array guard
  check(
    "extractFailureMeta parses protobuf {seconds,nanos}, numeric seconds, and top-level details",
    extractFailureMeta({ details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: { seconds: 2, nanos: 500_000_000 } }] }, nowMs).retryAfterMs === 2_500 &&
    extractFailureMeta({ details: [{ retryDelay: { seconds: "3", nanos: 0 } }] }, nowMs).retryAfterMs === 3_000 &&
    extractFailureMeta({ details: [{ retryDelay: { nanos: 750_000_000 } }] }, nowMs).retryAfterMs === 750 &&
    extractFailureMeta({ error: { details: [{ retryDelay: 4.5 }] } }, nowMs).retryAfterMs === 4_500 &&
    extractFailureMeta({ error: { details: [{ retryDelay: 500 }] } }, nowMs).retryAfterMs === 300_000 &&
    extractFailureMeta({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", retryDelay: "15s" }, { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "8s" }] } }, nowMs).retryAfterMs === 8_000 &&
    extractFailureMeta({ error: { details: { "@type": "google.rpc.RetryInfo", retryDelay: "9s" } }, details: [{ retryDelay: {} }, { retryDelay: { seconds: -1 } }] }, nowMs).retryAfterMs === undefined,
  );

  // Priority order: retryAfterMs > HTTP headers > structured RetryInfo > unstructured message-text fallback
  check(
    "extractFailureMeta enforces priority: retryAfterMs > HTTP headers > RetryInfo > message text",
    extractFailureMeta(
      {
        retryAfterMs: 3_000,
        headers: { "retry-after": "10", "x-ratelimit-reset-at": "1700000020" },
        error: { message: "retry in 5s", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "25s" }] },
      },
      nowMs,
    ).retryAfterMs === 3_000 &&
    extractFailureMeta(
      {
        headers: { "x-ratelimit-reset-at": "1700000020" },
        error: { message: "retry in 5s", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "25s" }] },
      },
      nowMs,
    ).retryAfterMs === 20_000 &&
    extractFailureMeta(
      {
        error: { message: "Please retry in 5s", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "25s" }] },
      },
      nowMs,
    ).retryAfterMs === 25_000 &&
    extractFailureMeta(
      {
        error: { message: "Please retry in 5s", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "0s" }] },
      },
      nowMs,
    ).retryAfterMs === 0 &&
    extractFailureMeta({ error: { message: "Please retry in 5s" } }, nowMs).retryAfterMs === 5_000,
  );

  // x-ratelimit-reset-at, x-codex-primary-reset-at, x-codex-secondary-reset-at headers
  check(
    "extractFailureMeta reads x-ratelimit-reset-at and x-codex-*-reset-at headers",
    extractFailureMeta({ headers: { "X-RateLimit-Reset-At": "1700000015" } }, nowMs).retryAfterMs === 15_000 &&
    extractFailureMeta({ headers: new Headers({ "x-codex-primary-reset-at": "1700000030" }) }, nowMs).retryAfterMs === 30_000 &&
    extractFailureMeta({ headers: { "x-codex-secondary-reset-at": new Date(nowMs + 45_000).toISOString() } }, nowMs).retryAfterMs === 45_000,
  );

  // Single-lookup clampThinkingLevelDown / clampThinkingForModel & model === undefined semantics
  let effortReads = 0;
  let mapReads = 0;
  const spyModel: ThinkingCapableModel = {
    provider: "custom",
    id: "spy-model",
    reasoning: true,
    get supportedEfforts() {
      effortReads++;
      return ["off", "minimal"];
    },
    get thinkingLevelMap() {
      mapReads++;
      return { off: "off", minimal: null, low: null, medium: null, high: null, xhigh: null, max: null };
    },
  };
  const clampedDown = clampThinkingLevelDown("max", spyModel);
  const downEffortReads = effortReads;
  const downMapReads = mapReads;

  effortReads = 0;
  mapReads = 0;
  const clampedModel = clampThinkingForModel("max", spyModel);
  const modelEffortReads = effortReads;
  const modelMapReads = mapReads;

  check(
    "clampThinkingLevelDown and clampThinkingForModel perform at most one catalog/meta lookup per call",
    clampedDown === "off" &&
    downEffortReads === 1 &&
    downMapReads === 1 &&
    clampedModel === "off" &&
    modelEffortReads === 1 &&
    modelMapReads === 1,
    `down=(${downEffortReads},${downMapReads}) model=(${modelEffortReads},${modelMapReads})`,
  );

  check(
    "isThinkingLevelSupported / clampThinkingLevelDown / clampThinkingForModel preserve model === undefined semantics",
    isThinkingLevelSupported(undefined, "max") === true &&
    clampThinkingLevelDown("xhigh", undefined) === "xhigh" &&
    clampThinkingLevelDown("xhigh", undefined, "medium") === "medium" &&
    clampThinkingLevelDown("xhigh", undefined, undefined, new Set(["xhigh"])) === "high" &&
    clampThinkingForModel("xhigh", undefined) === "xhigh",
  );
}

// Cycle 41 Lane A: opt-in model-scoped breaker, AIMD & signed rescue
{
  // 1. Opt-in model-scoped vs default provider-scoped breaker isolation
  const brScoped = new CircuitBreakerRegistry();
  brScoped.recordFailure("openai/gpt-6.2-astra", { status: 429, cooldownMs: 10_000, now: 1000, scope: "model" });
  check(
    "opt-in scope:'model' isolates openai/gpt-6.2-astra (and alias) from sibling openai/gpt-6.2-sol",
    !brScoped.isHealthy("openai/gpt-6.2-astra", 2000) &&
    !brScoped.isHealthy("openai-codex/gpt-6.2-astra", 2000) &&
    brScoped.isHealthy("openai/gpt-6.2-sol", 2000),
  );
  brScoped.recordModelScopedFailure("openai/gpt-6.2-sol", { status: 429, cooldownMs: 10_000, now: 2000 });
  brScoped.recordSuccess("openai/gpt-6.2-astra", { scope: "model" });
  check(
    "model-scoped recordSuccess clears only target model while keeping sibling model-scoped failure active",
    brScoped.isHealthy("openai/gpt-6.2-astra", 3000) &&
    !brScoped.isHealthy("openai/gpt-6.2-sol", 3000),
  );
  brScoped.recordFailure("openai/gpt-6.2-astra", { status: 429, cooldownMs: 10_000, now: 3000 });
  check(
    "default recordFailure remains provider-scoped and trips sibling models",
    !brScoped.isHealthy("openai/gpt-6.2-mini", 4000),
  );

  // 2. AimdConcurrencyPacer, scoreComplexityTier, evaluateSignedRescue
  const pacer = new AimdConcurrencyPacer({ initialLimit: 4, minLimit: 1, maxLimit: 8, decreaseFactor: 0.5 });
  pacer.recordSuccess({ key: "anthropic", latencyMs: 250, headers: { "x-ratelimit-remaining-requests": "50" }, now: 1000 });
  const afterInc = pacer.getLimit("anthropic");
  pacer.recordThrottle({ key: "anthropic", status: 429, retryAfterMs: 3000, now: 1100 });
  const afterThrottle = pacer.getLimit("anthropic");
  check(
    "AimdConcurrencyPacer performs additive increase, multiplicative decrease, cooldown block, and disables hedging on 429",
    afterInc === 5 &&
    afterThrottle === 2 &&
    pacer.tryAcquire("anthropic", 2000) === false &&
    pacer.shouldAllowHedge("anthropic", 2000) === false &&
    pacer.tryAcquire("anthropic", 4200) === true,
  );

  const lowAssess = scoreComplexityTier({ promptTokens: 500, domain: "trivial" });
  const archAssess = scoreComplexityTier({
    promptTokens: 65_000,
    constraintCount: 4,
    fileCount: 5,
    domain: "architecture",
    isVerification: true,
  });
  check(
    "scoreComplexityTier distinguishes trivial Low tasks from high-constraint architecture Max tasks",
    lowAssess.recommendedTier === "Low" &&
    archAssess.recommendedTier === "Max" &&
    archAssess.score >= 80,
  );

  const rescueVerify = evaluateSignedRescue({
    currentTier: "Low",
    failureClass: "verification_failed",
    confidence: 0.2,
    estimatedCostMultiplier: 2,
  });
  const keepHighConf = evaluateSignedRescue({
    currentTier: "Low",
    failureClass: "none",
    confidence: 0.95,
    estimatedCostMultiplier: 4,
  });
  const stayRateLimit = evaluateSignedRescue({
    currentTier: "High",
    failureClass: "rate_limit",
  });
  const blockHarm = evaluateSignedRescue({
    currentTier: "Medium",
    failureClass: "harmful_override",
  });
  check(
    "evaluateSignedRescue escalates on low-confidence verification failure, holds high-confidence, and blocks harmful/infra escalation",
    rescueVerify.action === "escalate" &&
    rescueVerify.targetTier === "Medium" &&
    rescueVerify.signedScore > 0 &&
    keepHighConf.action === "keep" &&
    stayRateLimit.action === "failover_same_tier" &&
    blockHarm.action === "stop",
  );
}

console.log(`model-roles-core: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
