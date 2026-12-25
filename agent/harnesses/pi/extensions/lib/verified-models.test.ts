/**
 * lib/verified-models.ts のテスト。`bun test` の単一ファイル実行で動く PASS/FAIL カウンタ形式。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acquireRefreshLock,
  getVerifiedCacheDiagnostics,
  loadVerifiedModels,
  pickVerified,
  toPiSelector,
  verifiedModelDir,
  isVerifiedCacheFresh,
  refreshVerifiedModels,
  refreshVerifiedModelsAsync,
  verifiedRefetchTargets,
  MAX_CLOCK_SKEW_MS,
  MAX_VERIFIED_BYTES,
  VERIFIED_MAX_AGE_MS,
  VERIFIED_REFRESH_INTERVAL_MS,
  VERIFIED_FAILURE_RETRY_MS,
} from "./verified-models";

let pass = 0;
let fail = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass++;
  else {
    fail++;
    console.error(`FAIL: ${name}\n  actual:   ${JSON.stringify(actual)}\n  expected: ${JSON.stringify(expected)}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verified-models-"));
const NOW = 1_800_000_000_000;
const write = (cli: string, rec: object) => fs.writeFileSync(path.join(tmp, `${cli}.json`), JSON.stringify(rec));
const fresh = NOW / 1000 - 60;

eq("empty dir -> empty set (fail-closed)", [...loadVerifiedModels(NOW, tmp)], []);

write("pi", { status: "ok", fetched_at: fresh, models: ["anthropic/claude-opus-5-5", "openai-codex/gpt-6.2-astra"] });
write("agy", { status: "ok", fetched_at: fresh, models: ["antigravity-cli/gemini-4-hydrogen"] });
eq("ok lists are unioned", [...loadVerifiedModels(NOW, tmp)].sort(), [
  "anthropic/claude-opus-5-5",
  "antigravity-cli/gemini-4-hydrogen",
  "openai-codex/gpt-6.2-astra",
]);

write("agy", { status: "unavailable", fetched_at: fresh, models: ["antigravity-cli/gemini-4-hydrogen"] });
eq("unavailable status contributes nothing even if models are present", loadVerifiedModels(NOW, tmp).has("antigravity-cli/gemini-4-hydrogen"), false);

write("agy", { status: "ok", fetched_at: NOW / 1000 - VERIFIED_MAX_AGE_MS / 1000 - 1, models: ["antigravity-cli/gemini-4-hydrogen"] });
eq("stale list is ignored", loadVerifiedModels(NOW, tmp).has("antigravity-cli/gemini-4-hydrogen"), false);

fs.writeFileSync(path.join(tmp, "agy.json"), "{not json");
eq("corrupt cache is ignored, other CLI still counts", loadVerifiedModels(NOW, tmp).has("anthropic/claude-opus-5-5"), true);

eq("toPiSelector: openai -> openai-codex", toPiSelector("openai/gpt-6.2-sol"), "openai-codex/gpt-6.2-sol");
eq("toPiSelector: effort suffix stripped", toPiSelector("anthropic/claude-opus-5-5:xhigh"), "anthropic/claude-opus-5-5");
eq("toPiSelector: other providers untouched", toPiSelector("opencode-go/kimi-k3.1-pro"), "opencode-go/kimi-k3.1-pro");

const v = loadVerifiedModels(NOW, tmp);
eq("pickVerified: verified ref", pickVerified("anthropic/claude-opus-5-5:high", v), "anthropic/claude-opus-5-5");
eq("pickVerified: openai alias resolves to verified codex model", pickVerified("openai/gpt-6.2-astra", v), "openai-codex/gpt-6.2-astra");
eq("pickVerified: unlisted model rejected", pickVerified("anthropic/claude-haiku-5-5", v), undefined);
eq("pickVerified: undefined input", pickVerified(undefined, v), undefined);
{
  const slugDir = fs.mkdtempSync(path.join(os.tmpdir(), "verified-slug-"));
  fs.writeFileSync(path.join(slugDir, "agy.json"), JSON.stringify({ status: "ok", fetched_at: fresh, models: ["antigravity-cli/gemini-3.8-flash"] }));
  const sv = loadVerifiedModels(NOW, slugDir);
  eq("pickVerified: antigravity hyphenated slug matches dotted agy cache", pickVerified("antigravity-cli/gemini-3-8-flash", sv), "antigravity-cli/gemini-3-8-flash");
  fs.rmSync(slugDir, { recursive: true, force: true });
}

eq("verifiedModelDir: AGENT_MODEL_LIST_DIR wins", verifiedModelDir({ AGENT_MODEL_LIST_DIR: "/x" }, "/h"), "/x");
eq("verifiedModelDir: XDG_CACHE_HOME", verifiedModelDir({ XDG_CACHE_HOME: "/c" }, "/h"), "/c/agent-model-lists");
eq("verifiedModelDir: home fallback", verifiedModelDir({}, "/h"), "/h/.cache/agent-model-lists");

// --- session_start 再取得ゲート -------------------------------------------------
const gate = fs.mkdtempSync(path.join(os.tmpdir(), "verified-gate-"));
const writeGate = (cli: string, rec: object) => fs.writeFileSync(path.join(gate, `${cli}.json`), JSON.stringify(rec));

eq("gate: empty dir is stale", isVerifiedCacheFresh(NOW, gate), false);
writeGate("pi", { status: "ok", fetched_at: fresh, models: [] });
eq("gate: one CLI missing is stale", isVerifiedCacheFresh(NOW, gate), false);
writeGate("agy", { status: "ok", fetched_at: fresh, models: [] });
eq("gate: both fresh is fresh", isVerifiedCacheFresh(NOW, gate), true);
writeGate("agy", { status: "ok", fetched_at: NOW / 1000 - VERIFIED_REFRESH_INTERVAL_MS / 1000 - 1, models: [] });
eq("gate: older than refresh interval is stale", isVerifiedCacheFresh(NOW, gate), false);
writeGate("agy", { status: "unavailable", fetched_at: fresh, models: [] });
eq("gate: unavailable is stale", isVerifiedCacheFresh(NOW, gate), false);
eq(
  "targets: one unavailable but recent CLI is not refetched",
  verifiedRefetchTargets(NOW, gate),
  [],
);
writeGate("agy", {
  status: "unavailable",
  fetched_at: NOW / 1000 - VERIFIED_FAILURE_RETRY_MS / 1000 - 1,
  models: [],
});
eq("targets: failed CLI retried after failure interval", verifiedRefetchTargets(NOW, gate), ["agy"]);
writeGate("agy", { status: "ok", fetched_at: fresh, models: [] });
eq("targets: fresh ok cache needs nothing", verifiedRefetchTargets(NOW, gate), []);
eq("targets: missing record is due", verifiedRefetchTargets(NOW, path.join(gate, "missing")), ["pi", "agy"]);

let runs = 0;
let fetched: string[] = [];
refreshVerifiedModels("/x/fetch-harness-models.py", {
  now: NOW,
  dir: gate,
  run: (_p, clis) => {
    runs++;
    fetched = clis;
  },
});
eq("refresh: fresh cache skips the CLI fetch", runs, 0);
writeGate("agy", {
  status: "unavailable",
  fetched_at: NOW / 1000 - VERIFIED_FAILURE_RETRY_MS / 1000 - 1,
  models: [],
});
refreshVerifiedModels("/x/fetch-harness-models.py", {
  now: NOW,
  dir: gate,
  run: (_p, clis) => {
    runs++;
    fetched = clis;
  },
});
eq("refresh: only the failing CLI is refetched", fetched, ["agy"]);
writeGate("agy", { status: "ok", fetched_at: NOW / 1000 - VERIFIED_REFRESH_INTERVAL_MS / 1000 - 1, models: [] });
refreshVerifiedModels("/x/fetch-harness-models.py", { now: NOW, dir: gate, run: () => runs++ });
eq("refresh: stale ok cache runs the CLI fetch", runs, 2);
// 上の run はキャッシュを書き換えないので、まだ stale のまま = 再度 fetch が走る。
refreshVerifiedModels("/x/fetch-harness-models.py", {
  now: NOW,
  dir: gate,
  run: () => {
    throw new Error("boom");
  },
});
eq("refresh: fetch errors are swallowed", runs, 2);
let bgCalls = 0;
refreshVerifiedModelsAsync("/x/fetch-harness-models.py", {
  now: NOW,
  dir: gate,
  spawnBg: () => {
    bgCalls++;
  },
});
eq("refreshAsync: stale ok cache spawns background refresh", bgCalls, 1);
fs.rmSync(gate, { recursive: true, force: true });

// --- Cycle 41 Lane B regressions -----------------------------------------------
{
  // 1. MAX_VERIFIED_BYTES cap rejects > 2 MiB cache fail-closed while preserving other CLI
  const capDir = fs.mkdtempSync(path.join(os.tmpdir(), "verified-cap-"));
  try {
    fs.writeFileSync(
      path.join(capDir, "pi.json"),
      JSON.stringify({ status: "ok", fetched_at: fresh, models: ["anthropic/claude-opus-5-5"] }),
    );
    fs.writeFileSync(
      path.join(capDir, "agy.json"),
      `{"status":"ok","fetched_at":${fresh},"models":["${"a".repeat(MAX_VERIFIED_BYTES + 64)}"]}`,
    );
    const loaded = loadVerifiedModels(NOW, capDir);
    eq("cap: oversize agy.json is ignored while valid pi.json still loads", [...loaded], ["anthropic/claude-opus-5-5"]);
    eq("cap: oversize agy.json marks cache not fresh", isVerifiedCacheFresh(NOW, capDir), false);
    eq("cap: oversize agy.json is due for refetch", verifiedRefetchTargets(NOW, capDir), ["agy"]);
  } finally {
    fs.rmSync(capDir, { recursive: true, force: true });
  }

  // 2. Prototype-safe JSON parsing
  const protoDir = fs.mkdtempSync(path.join(os.tmpdir(), "verified-proto-"));
  try {
    fs.writeFileSync(
      path.join(protoDir, "pi.json"),
      `{"__proto__":{"pollutedVerified":1},"constructor":{"prototype":{"evilVerified":1}},"status":"ok","fetched_at":${fresh},"models":["openai-codex/gpt-6.2-astra"]}`,
    );
    const pv = loadVerifiedModels(NOW, protoDir);
    eq("proto: verified JSON strips prototype keys and loads models", [...pv], ["openai-codex/gpt-6.2-astra"]);
    eq("proto: Object.prototype remains clean", "pollutedVerified" in ({} as Record<string, unknown>) || "evilVerified" in ({} as Record<string, unknown>), false);
  } finally {
    fs.rmSync(protoDir, { recursive: true, force: true });
  }

  // 3. Future clock-skew guard (MAX_CLOCK_SKEW_MS)
  const skewDir = fs.mkdtempSync(path.join(os.tmpdir(), "verified-skew-"));
  try {
    const futureSec = NOW / 1000 + MAX_CLOCK_SKEW_MS / 1000 + 120;
    fs.writeFileSync(
      path.join(skewDir, "pi.json"),
      JSON.stringify({ status: "ok", fetched_at: fresh, models: ["anthropic/claude-opus-5-5"] }),
    );
    fs.writeFileSync(
      path.join(skewDir, "agy.json"),
      JSON.stringify({ status: "ok", fetched_at: futureSec, models: ["antigravity-cli/gemini-4-argon"] }),
    );
    eq("clock-skew: future fetched_at is excluded from loadVerifiedModels", [...loadVerifiedModels(NOW, skewDir)], ["anthropic/claude-opus-5-5"]);
    eq("clock-skew: future fetched_at fails freshness check", isVerifiedCacheFresh(NOW, skewDir), false);
    eq("clock-skew: future fetched_at triggers refetch", verifiedRefetchTargets(NOW, skewDir), ["agy"]);
    const diag = getVerifiedCacheDiagnostics(NOW, skewDir);
    const agyDiag = diag.find((d) => d.cli === "agy");
    const piDiag = diag.find((d) => d.cli === "pi");
    eq("diagnostics: pi reports fresh usable count=1", { status: piDiag?.status, count: piDiag?.count, fresh: piDiag?.fresh, usable: piDiag?.usable }, { status: "ok", count: 1, fresh: true, usable: true });
    eq("diagnostics: agy reports clock_skew_future unusable", { usable: agyDiag?.usable, fresh: agyDiag?.fresh, reason: agyDiag?.reason }, { usable: false, fresh: false, reason: "clock_skew_future" });
  } finally {
    fs.rmSync(skewDir, { recursive: true, force: true });
  }

  // 4. O(1) normalized alias & dot-hyphen lookup in pickVerified
  {
    const idxSet = new Set(["openai-codex/gpt-6.2-astra", "antigravity-cli/gemini-3.8-flash"]);
    eq("pickVerified: openai hyphenated alias matches dotted codex cache", pickVerified("openai/gpt-6-2-astra:xhigh", idxSet), "openai-codex/gpt-6-2-astra");
    eq("pickVerified: antigravity alias matches antigravity-cli dotted cache", pickVerified("antigravity/gemini-3-8-flash:low", idxSet), "antigravity/gemini-3-8-flash");
    eq("pickVerified: unverified model remains rejected", pickVerified("openai/gpt-6-2-mini", idxSet), undefined);
  }

  // 5. Singleflight + atomic lockfile without leaving stale .lock files
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "verified-lock-"));
  try {
    const release1 = acquireRefreshLock(lockDir, NOW);
    eq("lock: first acquire succeeds", release1 !== null, true);
    eq("lock: concurrent acquire is rejected while held", acquireRefreshLock(lockDir, NOW + 1000), null);
    release1?.();
    eq(
      "lock: release removes .refresh.lock leaving zero lock files",
      fs.readdirSync(lockDir).filter((f) => f.endsWith(".lock")),
      [],
    );

    // Stale lockfile written by dead/hung process (> 90s old) is automatically reaped
    const staleLockPath = path.join(lockDir, ".refresh.lock");
    fs.writeFileSync(staleLockPath, `999999\n${NOW - 120_000}\n`);
    const staleDate = new Date(NOW - 120_000);
    fs.utimesSync(staleLockPath, staleDate, staleDate);
    const release2 = acquireRefreshLock(lockDir, NOW);
    eq("lock: stale lockfile > 90s is reaped and reacquired", release2 !== null, true);
    release2?.();

    // refreshVerifiedModelsAsync with useLock=true cleans up .refresh.lock even when spawnBg throws
    let lockedRuns = 0;
    refreshVerifiedModelsAsync("/x/fetch-harness-models.py", {
      now: NOW,
      dir: lockDir,
      useLock: true,
      spawnBg: () => {
        lockedRuns++;
        throw new Error("spawn error");
      },
    });
    eq("refreshAsync: useLock=true invokes spawnBg and releases lock on throw", lockedRuns, 1);
    eq(
      "refreshAsync: zero .lock files remain after locked run",
      fs.readdirSync(lockDir).filter((f) => f.endsWith(".lock")),
      [],
    );

    // Custom spawnBg default (useLock omitted) creates zero .lock files and allows immediate retries
    let customRuns = 0;
    refreshVerifiedModelsAsync("/x/fetch-harness-models.py", { now: NOW, dir: lockDir, spawnBg: () => customRuns++ });
    refreshVerifiedModelsAsync("/x/fetch-harness-models.py", { now: NOW, dir: lockDir, spawnBg: () => customRuns++ });
    eq("refreshAsync: custom spawnBg bypasses lockfile for deterministic retries", customRuns, 2);
    eq(
      "refreshAsync: custom spawnBg leaves zero .lock files",
      fs.readdirSync(lockDir).filter((f) => f.endsWith(".lock")),
      [],
    );
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }

  // 6. Rapid same-tick identical-size overwrite resilience (Linux 1-4ms coarse mtime tick)
  const tickDir = fs.mkdtempSync(path.join(os.tmpdir(), "verified-tick-"));
  try {
    fs.writeFileSync(
      path.join(tickDir, "pi.json"),
      JSON.stringify({ status: "ok", fetched_at: fresh, models: ["anthropic/claude-opus-5-5"] }),
    );
    let allObserved = true;
    for (let i = 0; i < 6; i++) {
      const staleTs = NOW / 1000 - VERIFIED_REFRESH_INTERVAL_MS / 1000 - 1;
      const rec =
        i % 2 === 0
          ? { status: "ok", fetched_at: fresh, models: ["antigravity-cli/gemini-4-argon"] }
          : { status: "ok", fetched_at: staleTs, models: ["antigravity-cli/gemini-4-argon"] };
      fs.writeFileSync(path.join(tickDir, "agy.json"), JSON.stringify(rec));
      const expectedFresh = i % 2 === 0;
      if (isVerifiedCacheFresh(NOW, tickDir) !== expectedFresh) {
        allObserved = false;
        break;
      }
    }
    eq("coarse-tick: rapid back-to-back identical-size overwrites are always observed", allObserved, true);
  } finally {
    fs.rmSync(tickDir, { recursive: true, force: true });
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nverified-models: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
