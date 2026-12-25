import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  getBareModelAliases,
  getConsensusModels,
  getLowFallbackEntry,
  getModelLifecycleMeta,
  getPiDefaultModel,
  getPiRoleToTier,
  getPiTierModel,
  loadModelCatalog,
  lookupCompactionThreshold,
  normalizeCanonicalModelId,
  parseCanonicalModelId,
  resolveCatalogPath,
  safeJsonParse,
} from "./model-catalog";
import {
  computeOptimalThinkingLevel,
  formatCompactModelDiagnostics,
  formatLifecycleAdvisory,
  getGitStatusAsync,
  loadQuotaUsage,
  parseRateLimitDiagnostics,
} from "./model-hub-commands";

let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, msg?: string) {
  if (ok) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}${msg ? `: ${msg}` : ""}`);
    fail++;
  }
}

// 1. Live repo catalog loads cleanly
const catalog = loadModelCatalog();
check("loadModelCatalog loads canonical catalog.json", Boolean(catalog?.harnesses?.pi?.tiers));

// 2. Dynamic tier & role helpers match live catalog values
const expectedLow = catalog?.harnesses?.pi?.tiers?.Low?.model;
const expectedHigh = catalog?.harnesses?.pi?.tiers?.High?.model;
const expectedXHigh = catalog?.harnesses?.pi?.tiers?.XHigh?.model;
const expectedMax = catalog?.harnesses?.pi?.tiers?.Max?.model;

check("getPiTierModel Low matches catalog", getPiTierModel("Low") === expectedLow);
check("getPiDefaultModel matches default tier High", getPiDefaultModel() === expectedHigh);
check("getPiRoleToTier contains @smol -> Low", getPiRoleToTier()["@smol"] === "Low");
check("getPiRoleToTier contains @review -> XHigh", getPiRoleToTier()["@review"] === "XHigh");

const bare = getBareModelAliases();
check("getBareModelAliases sonnet resolves via catalog", bare.sonnet === expectedHigh);
check("getBareModelAliases haiku resolves via catalog", bare.haiku === expectedLow);
check("getBareModelAliases opus resolves via catalog", bare.opus === expectedXHigh);
check("getBareModelAliases fable resolves via catalog", bare.fable === expectedMax);

const consensus = getConsensusModels();
check("getConsensusModels returns >= 3 distinct models", consensus.length >= 3);
check(
  "getLowFallbackEntry matches pi Low tier",
  getLowFallbackEntry().model === expectedLow && Boolean(getLowFallbackEntry().provider)
);

// 3. Synthetic isolated temp repo catalog verifies true dynamic resolution (no hardcodes)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-cat-"));
try {
  const catDir = path.join(tmp, "agent", "models");
  fs.mkdirSync(catDir, { recursive: true });
  fs.writeFileSync(
    path.join(catDir, "catalog.json"),
    JSON.stringify(
      {
        role_aliases: { "@smol": "Low", "@good": "High", "@review": "XHigh" },
        legacy_aliases: { haiku: "Low", sonnet: "High", opus: "XHigh" },
        consensus_models: [
          { id: "vendor-a/m1", label: "Vendor A M1" },
          { id: "vendor-b/m2", label: "Vendor B M2" },
          { id: "vendor-c/m3", label: "Vendor C M3" },
        ],
        harnesses: {
          pi: {
            default_tier: "High",
            tiers: {
              Low: { provider: "vendor-x", model: "vendor-x/fast-v9", effort: "low" },
              High: { provider: "vendor-a", model: "vendor-a/maker-v9", effort: "high" },
              XHigh: { provider: "vendor-b", model: "vendor-b/checker-v9", effort: "xhigh" },
            },
          },
        },
      },
      null,
      2
    )
  );

  check("synthetic repo getPiTierModel Low", getPiTierModel("Low", tmp) === "vendor-x/fast-v9");
  check("synthetic repo getPiDefaultModel", getPiDefaultModel(tmp) === "vendor-a/maker-v9");
  check("synthetic repo getBareModelAliases sonnet", getBareModelAliases(tmp).sonnet === "vendor-a/maker-v9");
  check("synthetic repo getConsensusModels", getConsensusModels(tmp)[0]?.id === "vendor-a/m1");
  check("synthetic repo getLowFallbackEntry", getLowFallbackEntry(tmp).provider === "vendor-x");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// 4. Negative & symlink safety checks for loadModelCatalog (dir / >4 MiB / malformed / symlink / whitespace)
{
  const dirRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-cat-dir-"));
  try {
    fs.mkdirSync(path.join(dirRepo, "agent", "models", "catalog.json"), { recursive: true });
    check("loadModelCatalog rejects directory catalog.json without fallthrough", loadModelCatalog(dirRepo) === null);
    check("getPiTierModel falls back to default when catalog.json is a directory", getPiTierModel("Low", dirRepo) === "opencode-go/deepseek-v4.1-flash");
  } finally {
    fs.rmSync(dirRepo, { recursive: true, force: true });
  }

  const bigRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-cat-big-"));
  try {
    const catDir = path.join(bigRepo, "agent", "models");
    fs.mkdirSync(catDir, { recursive: true });
    fs.writeFileSync(path.join(catDir, "catalog.json"), " ".repeat(4 * 1024 * 1024 + 1));
    check("loadModelCatalog rejects > 4 MiB catalog.json without fallthrough", loadModelCatalog(bigRepo) === null);
  } finally {
    fs.rmSync(bigRepo, { recursive: true, force: true });
  }

  const badRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-cat-bad-"));
  try {
    const catDir = path.join(badRepo, "agent", "models");
    fs.mkdirSync(catDir, { recursive: true });
    fs.writeFileSync(path.join(catDir, "catalog.json"), "{not-valid-json");
    check("loadModelCatalog rejects malformed JSON catalog.json", loadModelCatalog(badRepo) === null);
  } finally {
    fs.rmSync(badRepo, { recursive: true, force: true });
  }

  const symRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-cat-sym-"));
  try {
    const catDir = path.join(symRepo, "agent", "models");
    fs.mkdirSync(catDir, { recursive: true });
    const targetPath = path.join(symRepo, "real-catalog.json");
    fs.writeFileSync(
      targetPath,
      JSON.stringify({
        role_aliases: { " @smol ": " Low " },
        harnesses: {
          pi: {
            default_tier: " High ",
            tiers: {
              " Low ": { model: " vendor-sym/fast-v1 " },
              " High ": { model: " vendor-sym/maker-v1 " },
            },
          },
        },
      }),
    );
    fs.symlinkSync(targetPath, path.join(catDir, "catalog.json"));
    check("loadModelCatalog allows symlinked catalog.json", loadModelCatalog(symRepo) !== null);
    check("getPiTierModel trims whitespace-padded tier arg and catalog keys/values", getPiTierModel("  low  ", symRepo) === "vendor-sym/fast-v1");
    check("getPiDefaultModel trims whitespace-padded default_tier and keys", getPiDefaultModel(symRepo) === "vendor-sym/maker-v1");
    check("getPiRoleToTier trims whitespace-padded alias keys/values", getPiRoleToTier(symRepo)["@smol"] === "Low");
  } finally {
    fs.rmSync(symRepo, { recursive: true, force: true });
  }
}

// 5. lookupCompactionThreshold: Pricing Cliff single source (catalog.json models.*.compaction_threshold)
{
  const cat = {
    models: {
      "anthropic/claude-haiku-5-5": { model_id: " claude-haiku-5-5 ", compaction_threshold: 90000 },
      "x/none": { model_id: "none-1", compaction_threshold: null },
      "x/ws": { model_id: "   ", compaction_threshold: 50000 },
    },
  };
  check("lookupCompactionThreshold: provider-prefixed id", lookupCompactionThreshold(cat, "anthropic/claude-haiku-5-5") === 90000);
  check("lookupCompactionThreshold: dotted id and -YYYYMMDD date suffix", lookupCompactionThreshold(cat, "claude-haiku-5.5") === 90000 && lookupCompactionThreshold(cat, "claude-haiku-5-5-20261101") === 90000);
  check("lookupCompactionThreshold: @YYYYMMDD and @YYYYMM date suffixes", lookupCompactionThreshold(cat, "claude-haiku-5-5@20261101") === 90000 && lookupCompactionThreshold(cat, "anthropic/claude-haiku-5.5@202611") === 90000);
  check("lookupCompactionThreshold: whitespace-padded modelId and catalog model_id", lookupCompactionThreshold(cat, "  anthropic/ claude-haiku-5-5  ") === 90000 && lookupCompactionThreshold(cat, "   ") === undefined);
  check("lookupCompactionThreshold: non-matching suffixes (5-50, xhaiku, -123, -202601019, -abcdefgh)", lookupCompactionThreshold(cat, "claude-haiku-5-50") === undefined && lookupCompactionThreshold(cat, "xclaude-haiku-5-5") === undefined && lookupCompactionThreshold(cat, "claude-haiku-5-5-123") === undefined && lookupCompactionThreshold(cat, "claude-haiku-5-5-202601019") === undefined && lookupCompactionThreshold(cat, "claude-haiku-5-5-abcdefgh") === undefined);
  check("lookupCompactionThreshold: null threshold / missing catalog -> undefined", lookupCompactionThreshold(cat, "none-1") === undefined && lookupCompactionThreshold(null, "claude-haiku-5-5") === undefined);
}

// 6. Cycle 25 Lane B: default resolveCatalogPath / loadModelCatalog cache invalidation on cwd, HOME, deletion, and >4 MiB
{
  const origCwd = process.cwd();
  const origHome = process.env.HOME;
  const cwdBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-cat-cwd-")));
  const cwdRepoA = path.join(cwdBase, "repo-a");
  const cwdRepoB = path.join(cwdBase, "repo-b");
  const altHome = path.join(cwdBase, "alt-home");
  fs.mkdirSync(path.join(cwdRepoA, "agent", "models"), { recursive: true });
  fs.mkdirSync(path.join(cwdRepoB, "agent", "models"), { recursive: true });
  fs.mkdirSync(altHome, { recursive: true });

  const catPathA = path.join(cwdRepoA, "agent", "models", "catalog.json");
  const catPathB = path.join(cwdRepoB, "agent", "models", "catalog.json");
  fs.writeFileSync(
    catPathA,
    JSON.stringify({
      harnesses: { pi: { default_tier: "Low", tiers: { Low: { provider: "cwd-a", model: "cwd-a/low-v1", effort: "low" } } } },
    }),
  );
  fs.writeFileSync(
    catPathB,
    JSON.stringify({
      harnesses: { pi: { default_tier: "Low", tiers: { Low: { provider: "cwd-b", model: "cwd-b/low-v2", effort: "low" } } } },
    }),
  );

  try {
    const baseCat1 = loadModelCatalog();
    const baseCat2 = loadModelCatalog();
    check("default loadModelCatalog caches parsed object reference across repeated calls", baseCat1 !== null && baseCat1 === baseCat2);

    process.env.HOME = altHome;
    const afterHomeCat = loadModelCatalog();
    const afterHomeCat2 = loadModelCatalog();
    check(
      "HOME change invalidates cached default catalog and re-caches under new HOME",
      afterHomeCat !== null && afterHomeCat !== baseCat1 && afterHomeCat === afterHomeCat2,
    );
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;

    process.chdir(cwdRepoA);
    check("cwd change to repo-a invalidates cached resolveCatalogPath()", resolveCatalogPath() === catPathA);
    check("cwd change to repo-a invalidates cached loadModelCatalog()", getPiTierModel("Low") === "cwd-a/low-v1");

    process.chdir(cwdRepoB);
    check("cwd change to repo-b switches resolveCatalogPath() to repo-b", resolveCatalogPath() === catPathB);
    check("cwd change to repo-b switches getPiTierModel('Low') to repo-b", getPiTierModel("Low") === "cwd-b/low-v2");

    // Deleting cached catalog.json invalidates cache and falls back cleanly
    fs.unlinkSync(catPathB);
    check(
      "deleting cached default catalog.json invalidates path cache and falls back to __dirname catalog",
      resolveCatalogPath() !== catPathB && getPiTierModel("Low") === expectedLow,
    );

    // Oversize replacement (> 4 MiB) invalidates cachedCatalog without fallthrough
    process.chdir(cwdRepoA);
    check("returning to repo-a reloads repo-a catalog", getPiTierModel("Low") === "cwd-a/low-v1");
    fs.writeFileSync(catPathA, " ".repeat(4 * 1024 * 1024 + 1));
    check("oversized default catalog.json invalidates cache and returns null without fallthrough", loadModelCatalog() === null);
  } finally {
    process.chdir(origCwd);
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    fs.rmSync(cwdBase, { recursive: true, force: true });
  }
  check("restoring origCwd restores canonical catalog", getPiTierModel("Low") === expectedLow);
}

// 7. Cycle 25 Lane B: isolated module (__dirname outside repo) verifies null non-caching and HOME fallback switching
{
  const origCwd = process.cwd();
  const origHome = process.env.HOME;
  const isoRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-cat-iso-")));
  const isoModDir = path.join(isoRoot, "mod");
  const emptyCwd = path.join(isoRoot, "empty-cwd");
  const home1 = path.join(isoRoot, "home-1");
  const home2 = path.join(isoRoot, "home-2");
  const home2Dotfiles = path.join(isoRoot, "home-2-dotfiles");
  const home3 = path.join(isoRoot, "home-3");
  fs.mkdirSync(isoModDir, { recursive: true });
  fs.mkdirSync(emptyCwd, { recursive: true });
  fs.mkdirSync(home1, { recursive: true });
  fs.mkdirSync(path.join(home2, ".pi", "agent"), { recursive: true });
  fs.mkdirSync(path.join(home2Dotfiles, "agent", "harnesses", "pi"), { recursive: true });
  fs.mkdirSync(path.join(home2Dotfiles, "agent", "models"), { recursive: true });
  fs.mkdirSync(home3, { recursive: true });

  const isoModPath = path.join(isoModDir, "model-catalog.ts");
  fs.copyFileSync(path.join(import.meta.dir, "model-catalog.ts"), isoModPath);

  const routingTarget = path.join(home2Dotfiles, "agent", "harnesses", "pi", "model-routing.json");
  fs.writeFileSync(routingTarget, "{}");
  fs.symlinkSync(routingTarget, path.join(home2, ".pi", "agent", "model-routing.json"));
  fs.writeFileSync(
    path.join(home2Dotfiles, "agent", "models", "catalog.json"),
    JSON.stringify({
      harnesses: { pi: { tiers: { Low: { provider: "home2", model: "home2/routed-low", effort: "low" } } } },
    }),
  );

  try {
    const iso = await import(pathToFileURL(isoModPath).href);
    process.chdir(emptyCwd);
    process.env.HOME = home1;

    check("isolated resolveCatalogPath returns null when no catalog exists", iso.resolveCatalogPath() === null);
    check("isolated loadModelCatalog returns null when no catalog exists", iso.loadModelCatalog() === null);

    // Materialize canonical dotfiles catalog under home1 WITHOUT changing cwd or HOME: proves null was NOT cached
    const home1CatDir = path.join(home1, "go", "src", "github.com", "kpango", "dotfiles", "agent", "models");
    fs.mkdirSync(home1CatDir, { recursive: true });
    const home1CatPath = path.join(home1CatDir, "catalog.json");
    fs.writeFileSync(
      home1CatPath,
      JSON.stringify({
        harnesses: { pi: { tiers: { Low: { provider: "home1", model: "home1/canonical-low", effort: "low" } } } },
      }),
    );
    check("null path is never cached: creating catalog under same HOME/cwd resolves immediately", iso.resolveCatalogPath() === home1CatPath);
    check("isolated getPiTierModel loads newly created HOME catalog", iso.getPiTierModel("Low") === "home1/canonical-low");

    // Switch HOME to home2 (resolves via ~/.pi/agent/model-routing.json symlink)
    process.env.HOME = home2;
    check("switching HOME invalidates cache and resolves via ~/.pi/agent/model-routing.json symlink", iso.getPiTierModel("Low") === "home2/routed-low");

    // Switch HOME to empty home3 -> invalidates and returns null
    process.env.HOME = home3;
    check("switching HOME to empty dir invalidates cache and returns null", iso.resolveCatalogPath() === null && iso.loadModelCatalog() === null);
  } finally {
    process.chdir(origCwd);
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    fs.rmSync(isoRoot, { recursive: true, force: true });
  }
}

// 8. Cycle 25 Lane B: WeakMap index defensive-copy isolation, {} vs non-object checks, and first-entry tier precedence
{
  // Mutating returned objects/arrays from live cached catalog (WeakMap hit path) does not poison subsequent reads
  const roles1 = getPiRoleToTier();
  roles1["@smol"] = "POISONED";
  roles1["@injected"] = "Max";
  delete roles1["@review"];
  const roles2 = getPiRoleToTier();
  check(
    "getPiRoleToTier returns defensive copy isolating WeakMap cache from caller mutation",
    roles2["@smol"] === "Low" && roles2["@review"] === "XHigh" && !("@injected" in roles2),
  );

  const bare1 = getBareModelAliases();
  bare1.sonnet = "poison/model";
  delete bare1.haiku;
  const bare2 = getBareModelAliases();
  check(
    "getBareModelAliases returns defensive copy isolating WeakMap cache from caller mutation",
    bare2.sonnet === expectedHigh && bare2.haiku === expectedLow,
  );

  const cons1 = getConsensusModels();
  const origFirstId = cons1[0]?.id;
  const origFirstLabel = cons1[0]?.label;
  const origLen = cons1.length;
  if (cons1[0]) {
    cons1[0].id = "poison/id";
    cons1[0].label = "Poison Label";
  }
  cons1.push({ id: "extra/m", label: "Extra" });
  const cons2 = getConsensusModels();
  check(
    "getConsensusModels returns fresh array and fresh item objects isolating WeakMap cache",
    cons2.length === origLen && cons2[0]?.id === origFirstId && cons2[0]?.label === origFirstLabel,
  );

  const low1 = getLowFallbackEntry();
  const origLowModel = low1.model;
  const origLowProv = low1.provider;
  const origLowEffort = low1.effort;
  low1.model = "poison/low";
  low1.provider = "poison";
  low1.effort = "max";
  const low2 = getLowFallbackEntry();
  check(
    "getLowFallbackEntry returns defensive copy isolating WeakMap cache from caller mutation",
    low2.model === origLowModel && low2.provider === origLowProv && low2.effort === origLowEffort,
  );

  // Static fallback index (catalog === null) also returns defensive copies, and {} vs non-object / first-entry precedence holds
  const edgeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-cat-edge-"));
  try {
    const missingRepo = path.join(edgeRoot, "missing");
    fs.mkdirSync(path.join(missingRepo, "agent", "models", "catalog.json"), { recursive: true });
    const nullRoles = getPiRoleToTier(missingRepo);
    nullRoles["@smol"] = "POISON";
    const nullCons = getConsensusModels(missingRepo);
    if (nullCons[0]) nullCons[0].id = "poison";
    const nullLow = getLowFallbackEntry(missingRepo);
    nullLow.provider = "poison";
    check(
      "static null-catalog fallback index also returns defensive copies",
      getPiRoleToTier(missingRepo)["@smol"] === "Low" &&
        getConsensusModels(missingRepo)[0]?.id === "anthropic/claude-sonnet-5-5" &&
        getLowFallbackEntry(missingRepo).provider === "opencode-go",
    );

    const emptyObjRepo = path.join(edgeRoot, "empty-obj");
    fs.mkdirSync(path.join(emptyObjRepo, "agent", "models"), { recursive: true });
    fs.writeFileSync(
      path.join(emptyObjRepo, "agent", "models", "catalog.json"),
      JSON.stringify({
        role_aliases: {},
        legacy_aliases: {},
        consensus_models: [],
        harnesses: {
          pi: {
            tiers: {
              Low: { provider: "first-prov", model: "first-prov/low-winner", effort: "minimal" },
              " low ": { provider: "second-prov", model: "second-prov/low-loser", effort: "high" },
              High: { provider: "incomplete-first" },
              " high ": { provider: "second-high", model: "second-high/should-not-win" },
            },
          },
        },
      }),
    );
    check(
      "empty {} role_aliases and legacy_aliases stay {} (do not fall back to defaults)",
      Object.keys(getPiRoleToTier(emptyObjRepo)).length === 0 && Object.keys(getBareModelAliases(emptyObjRepo)).length === 0,
    );
    check(
      "empty [] consensus_models falls back to DEFAULT_CONSENSUS",
      getConsensusModels(emptyObjRepo).length === 3 && getConsensusModels(emptyObjRepo)[0]?.id === "anthropic/claude-sonnet-5-5",
    );
    check(
      "first-entry tier precedence selects first matching lowercased key and does not fall through to duplicate key",
      getPiTierModel("low", emptyObjRepo) === "first-prov/low-winner" &&
        getLowFallbackEntry(emptyObjRepo).provider === "first-prov" &&
        getLowFallbackEntry(emptyObjRepo).effort === "minimal" &&
        getPiTierModel("high", emptyObjRepo) === "anthropic/claude-sonnet-5-5",
    );

    const nonObjRepo = path.join(edgeRoot, "non-obj");
    fs.mkdirSync(path.join(nonObjRepo, "agent", "models"), { recursive: true });
    fs.writeFileSync(
      path.join(nonObjRepo, "agent", "models", "catalog.json"),
      JSON.stringify({
        role_aliases: ["not-an-object"],
        legacy_aliases: null,
        consensus_models: [{ id: "  ", label: "" }],
      }),
    );
    check(
      "non-object role_aliases/legacy_aliases and blank consensus_models fall back to defaults",
      getPiRoleToTier(nonObjRepo)["@smol"] === "Low" &&
        Boolean(getBareModelAliases(nonObjRepo).sonnet) &&
        getConsensusModels(nonObjRepo).length === 3,
    );
  } finally {
    fs.rmSync(edgeRoot, { recursive: true, force: true });
  }
}

// 9. Cycle 41 Lane B: zero-relative-import guard, prototype-safe parsing, O(1) snapshot lookup, canonical normalization, lifecycle & hub command helpers
{
  const modSrc = fs.readFileSync(path.join(import.meta.dir, "model-catalog.ts"), "utf-8");
  const hasRelativeImport = /(?:^|\n)\s*import\s+[\s\S]*?\sfrom\s+["']\./.test(modSrc);
  check("model-catalog.ts keeps zero relative imports for standalone loading", !hasRelativeImport);

  // Prototype-safe JSON parsing strips __proto__, constructor, prototype without polluting Object.prototype
  const rawPoison =
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"evil":1}},"prototype":{"x":2},"role_aliases":{"__proto__":"Max","constructor":"Max","prototype":"Max","@smol":"Low"},"legacy_aliases":{"__proto__":"Max","haiku":"Low"}}';
  const safeParsed = safeJsonParse<Record<string, any>>(rawPoison);
  check(
    "safeJsonParse strips __proto__, constructor, and prototype keys cleanly",
    !Object.hasOwn(safeParsed, "__proto__") &&
      !Object.hasOwn(safeParsed, "constructor") &&
      !Object.hasOwn(safeParsed, "prototype") &&
      !Object.hasOwn(safeParsed.role_aliases, "__proto__") &&
      !("polluted" in ({} as Record<string, unknown>)) &&
      !("evil" in ({} as Record<string, unknown>)),
  );

  const protoRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-cat-proto-"));
  try {
    const catDir = path.join(protoRepo, "agent", "models");
    fs.mkdirSync(catDir, { recursive: true });
    fs.writeFileSync(path.join(catDir, "catalog.json"), rawPoison);
    const loadedProto = loadModelCatalog(protoRepo);
    const rolesProto = getPiRoleToTier(protoRepo);
    const bareProto = getBareModelAliases(protoRepo);
    check(
      "loadModelCatalog and lookup helpers strip prototype-pollution keys",
      loadedProto !== null &&
        !Object.hasOwn(loadedProto as Record<string, unknown>, "__proto__") &&
        rolesProto["@smol"] === "Low" &&
        !Object.hasOwn(rolesProto, "__proto__") &&
        !Object.hasOwn(rolesProto, "constructor") &&
        !Object.hasOwn(rolesProto, "prototype") &&
        !Object.hasOwn(bareProto, "__proto__"),
    );
  } finally {
    fs.rmSync(protoRepo, { recursive: true, force: true });
  }

  // O(1) snapshot compaction threshold lookup + strict miss boundaries (including gpt-6.2-mini)
  const snapCat = {
    models: {
      "anthropic/claude-haiku-5-5": { model_id: "claude-haiku-5-5", compaction_threshold: 90000 },
      "openai/gpt-6.2": { model_id: "gpt-6.2", compaction_threshold: 140000 },
    },
  };
  check(
    "O(1) lookupCompactionThreshold matches dated snapshots and rejects non-snapshot suffixes",
    lookupCompactionThreshold(snapCat, "claude-haiku-5-5-20261101") === 90000 &&
      lookupCompactionThreshold(snapCat, "openai/gpt-6.2@202611") === 140000 &&
      lookupCompactionThreshold(snapCat, "claude-haiku-5-50") === undefined &&
      lookupCompactionThreshold(snapCat, "gpt-6.2-mini") === undefined,
  );

  // Canonical model ID normalization & parsing
  check(
    "normalizeCanonicalModelId handles provider aliases, variants, and dot/hyphen slugs",
    normalizeCanonicalModelId("openai-codex/gpt-6.2-astra:xhigh") === "openai/gpt-6-2-astra" &&
      normalizeCanonicalModelId("openai/gpt-6.2-astra:high", { target: "pi" }) === "openai-codex/gpt-6-2-astra" &&
      normalizeCanonicalModelId("antigravity/gemini-3.8-flash:free") === "antigravity-cli/gemini-3-8-flash" &&
      normalizeCanonicalModelId("anthropic/claude-sonnet-5.5:nitro", { keepVariant: true }) === "anthropic/claude-sonnet-5-5:nitro" &&
      normalizeCanonicalModelId("opencode-go/qwen3:8b") === "opencode-go/qwen3:8b",
  );
  const parsedParts = parseCanonicalModelId("antigravity/gemini-3.8-flash:batch");
  check(
    "parseCanonicalModelId extracts provider, model, variant, canonical, and slug",
    parsedParts.provider === "antigravity-cli" &&
      parsedParts.model === "gemini-3-8-flash" &&
      parsedParts.variant === "batch" &&
      parsedParts.canonical === "antigravity-cli/gemini-3-8-flash",
  );

  // Lifecycle metadata lookup + formatLifecycleAdvisory
  const lifecycleCat = {
    models: {
      "anthropic/claude-sonnet-4-5": {
        model_id: "claude-sonnet-4-5",
        lifecycle: {
          status: "deprecated" as const,
          sunset_at: "2026-12-31",
          replacement: "anthropic/claude-sonnet-5-5",
        },
      },
      "openai/gpt-5-legacy": {
        model_id: "gpt-5-legacy",
        status: "retired" as const,
        replacement: "openai/gpt-6.2-astra",
      },
      "anthropic/claude-sonnet-5-5": {
        model_id: "claude-sonnet-5-5",
        lifecycle: { status: "active" as const },
      },
    },
  };
  const lcDep = getModelLifecycleMeta(lifecycleCat, "anthropic/claude-sonnet-4.5-20260601");
  const lcRet = getModelLifecycleMeta(lifecycleCat, "openai-codex/gpt-5-legacy");
  const lcAct = getModelLifecycleMeta(lifecycleCat, "anthropic/claude-sonnet-5-5");
  check(
    "getModelLifecycleMeta resolves deprecated/retired/active entries and snapshots",
    lcDep?.status === "deprecated" &&
      lcDep.sunset_at === "2026-12-31" &&
      lcDep.replacement === "anthropic/claude-sonnet-5-5" &&
      lcRet?.status === "retired" &&
      lcAct?.status === "active",
  );
  const advDep = formatLifecycleAdvisory(lifecycleCat, "anthropic/claude-sonnet-4-5");
  const advAct = formatLifecycleAdvisory(lifecycleCat, "anthropic/claude-sonnet-5-5");
  check(
    "formatLifecycleAdvisory emits warning only for deprecated/retired models",
    Boolean(advDep?.includes("deprecated") && advDep.includes("2026-12-31") && advDep.includes("claude-sonnet-5-5")) &&
      advAct === undefined,
  );

  // model-hub-commands.ts additive helpers: providerEffort, quota JSON prototype safety, rate-limit diagnostics, compact summary, git TTL coalescing
  const optClaude = computeOptimalThinkingLevel("implement", "anthropic/claude-sonnet-5-5");
  const optGemini = computeOptimalThinkingLevel("research", "antigravity-cli/gemini-4-hydrogen");
  check(
    "computeOptimalThinkingLevel attaches provider-native effort descriptors additively",
    optClaude.recommendedLevel === "high" &&
      optClaude.providerEffort?.parameter === "output_config.effort" &&
      optClaude.providerEffort.adaptive === true &&
      optGemini.recommendedLevel === "low" &&
      optGemini.providerEffort?.parameter === "thinking_level",
  );

  const qHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-proto-"));
  try {
    const qDir = path.join(qHome, ".pi", "agent", "quota");
    fs.mkdirSync(qDir, { recursive: true });
    fs.writeFileSync(
      path.join(qDir, "opencode-go.json"),
      '{"__proto__":{"pollutedQuota":1},"fiveHourPct":18,"weeklyPct":42}',
    );
    const q = loadQuotaUsage({}, qHome);
    check(
      "loadQuotaUsage strips prototype keys and returns exact two-key shape",
      q.fiveHourPct === 18 &&
        q.weeklyPct === 42 &&
        Object.keys(q).sort().join(",") === "fiveHourPct,weeklyPct" &&
        !("pollutedQuota" in ({} as Record<string, unknown>)),
    );
  } finally {
    fs.rmSync(qHome, { recursive: true, force: true });
  }

  const rlDiag = parseRateLimitDiagnostics(
    {
      "anthropic-ratelimit-requests-limit": "100",
      "anthropic-ratelimit-requests-remaining": "12",
      "anthropic-ratelimit-unified-5h-utilization": "0.78",
      "anthropic-ratelimit-unified-7d-utilization": "0.35",
    },
    429,
  );
  const rlIetf = parseRateLimitDiagnostics({ ratelimit: 'limit=100, r=4, t=12' }, 429);
  check(
    "parseRateLimitDiagnostics parses Anthropic unified utilization, spend-cap 429, and IETF RateLimit",
    rlDiag.remainingRequests === 12 &&
      rlDiag.fiveHourUtilizationPct === 78 &&
      rlDiag.weeklyUtilizationPct === 35 &&
      rlDiag.isSpendCap === true &&
      rlIetf.remainingRequests === 4 &&
      rlIetf.retryAfterMs === 12_000,
  );

  const compactLine = formatCompactModelDiagnostics({
    modelId: "anthropic/claude-sonnet-4-5",
    tier: "High",
    contextTokens: 45_200,
    contextLimit: 200_000,
    quota: { fiveHourPct: 15, weeklyPct: 40 },
    lifecycle: lcDep,
    verifiedFresh: true,
  });
  check(
    "formatCompactModelDiagnostics formats compact <=90-char telemetry line",
    compactLine.length <= 90 &&
      compactLine.includes("High:claude-sonnet-4-5") &&
      compactLine.includes("45.2K/200.0K(23%)") &&
      compactLine.includes("q:15%/40%"),
  );

  const [gitA, gitB] = await Promise.all([getGitStatusAsync(process.cwd()), getGitStatusAsync(process.cwd())]);
  const gitC = await getGitStatusAsync(process.cwd());
  check(
    "getGitStatusAsync singleflight coalescing and 1.5s TTL cache return consistent copies",
    gitA !== null &&
      gitB !== null &&
      gitC !== null &&
      gitA.branch === gitB.branch &&
      gitB.branch === gitC.branch &&
      gitA !== gitC,
  );
}

console.log(`\nmodel-catalog: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
