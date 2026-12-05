import { callDecide, clearDecideCache, getDecideCacheSize, repoRoot } from "./shared";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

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

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const root = path.resolve(__dirname, "../../../..");

// 1. Initial state
clearDecideCache();
check("Cache is initially empty", getDecideCacheSize() === 0);

// 2. First call populates cache
const req = {
  family: "security_gate",
  command: "ls -la",
};
const start1 = performance.now();
const res1 = callDecide(root, req, { allowed: true });
const dur1 = performance.now() - start1;

check("First call succeeds", typeof res1 === "object");
check("Cache size increases to 1", getDecideCacheSize() === 1);

// 3. Second call hits cache (orders of magnitude faster)
const start2 = performance.now();
const res2 = callDecide(root, req, { allowed: true });
const dur2 = performance.now() - start2;

check("Second call hits cache and returns equal result", JSON.stringify(res1) === JSON.stringify(res2));
check("Cached call is significantly faster than first call", dur2 < dur1 || dur2 < 2.0, `dur1=${dur1.toFixed(2)}ms, dur2=${dur2.toFixed(2)}ms`);

// 4. Cache clear
clearDecideCache();
check("Cache cleared", getDecideCacheSize() === 0);

// Prepare isolated temp repo with a counting fake decide.py for deterministic cache tests
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-cache-test-"));
try {
  const fakeHooksDir = path.join(tmpDir, "fake-repo", "agent", "scripts", "hooks");
  fs.mkdirSync(fakeHooksDir, { recursive: true });
  const fakeRoot = path.join(tmpDir, "fake-repo");
  const counterFile = path.join(tmpDir, "exec-count.txt");
  const fakeDecidePy = path.join(fakeHooksDir, "decide.py");

  fs.writeFileSync(
    fakeDecidePy,
    `import json, os, sys
req = json.loads(sys.stdin.read())
cnt_path = ${JSON.stringify(counterFile)}
n = 0
if os.path.exists(cnt_path):
    with open(cnt_path, "r", encoding="utf-8") as f:
        n = int(f.read().strip() or "0")
n += 1
with open(cnt_path, "w", encoding="utf-8") as f:
    f.write(str(n))
rules_ver = None
rf = req.get("rules_file")
if isinstance(rf, str) and os.path.exists(rf):
    with open(rf, "r", encoding="utf-8") as f:
        rules_ver = json.loads(f.read()).get("ver")
out = {
    "decision": "allow",
    "n": n,
    "cmd": req.get("command", ""),
    "rules_ver": rules_ver,
    "nested": {"tags": ["orig"]},
    "payload_len": len(req.get("blob", "")),
}
sys.stdout.write(json.dumps(out))
`,
    "utf-8",
  );

  const readExecCount = (): number => {
    if (!fs.existsSync(counterFile)) return 0;
    return Number.parseInt(fs.readFileSync(counterFile, "utf-8").trim() || "0", 10);
  };

  // 5. True LRU eviction order (capacity=2: insert A, insert B, touch A, insert C -> B evicted, A retained)
  clearDecideCache();
  fs.rmSync(counterFile, { force: true });
  const lruOpts = { maxCacheSize: 2 };
  const lruA1 = callDecide<{ n: number }>(fakeRoot, { command: "A" }, { n: -1 }, lruOpts);
  const lruB1 = callDecide<{ n: number }>(fakeRoot, { command: "B" }, { n: -1 }, lruOpts);
  const lruA2 = callDecide<{ n: number }>(fakeRoot, { command: "A" }, { n: -1 }, lruOpts); // refreshes A as MRU
  const lruC1 = callDecide<{ n: number }>(fakeRoot, { command: "C" }, { n: -1 }, lruOpts); // evicts B (LRU)
  const countBeforeCheck = readExecCount();
  const lruA3 = callDecide<{ n: number }>(fakeRoot, { command: "A" }, { n: -1 }, lruOpts); // should still hit
  const countAfterA3 = readExecCount();
  const lruB2 = callDecide<{ n: number }>(fakeRoot, { command: "B" }, { n: -1 }, lruOpts); // should miss
  const countAfterB2 = readExecCount();
  check(
    "LRU eviction: touched entry A survives while untouched LRU entry B is evicted",
    lruA1.n === 1 &&
      lruB1.n === 2 &&
      lruA2.n === 1 &&
      lruC1.n === 3 &&
      countBeforeCheck === 3 &&
      lruA3.n === 1 &&
      countAfterA3 === 3 &&
      lruB2.n === 4 &&
      countAfterB2 === 4 &&
      getDecideCacheSize() === 2,
    `n=[${lruA1.n},${lruB1.n},${lruA2.n},${lruC1.n},${lruA3.n},${lruB2.n}] counts=[${countBeforeCheck},${countAfterA3},${countAfterB2}] size=${getDecideCacheSize()}`,
  );

  // 6. Canonical JSON key ordering hit (nested & top-level key permutations share one cache entry)
  clearDecideCache();
  fs.rmSync(counterFile, { force: true });
  const canon1 = callDecide<{ n: number }>(
    fakeRoot,
    { family: "security_shell", command: "echo hi", meta: { z: 2, a: 1 } },
    { n: -1 },
  );
  const canon2 = callDecide<{ n: number }>(
    fakeRoot,
    { meta: { a: 1, z: 2 }, command: "echo hi", family: "security_shell" },
    { n: -1 },
  );
  check(
    "Canonical JSON key ordering produces cache hit",
    canon1.n === 1 && canon2.n === 1 && readExecCount() === 1 && getDecideCacheSize() === 1,
    `n1=${canon1.n} n2=${canon2.n} execs=${readExecCount()} size=${getDecideCacheSize()}`,
  );

  // 7. >64 KiB payload cache bypass (still executes decide.py, never populates cache)
  clearDecideCache();
  fs.rmSync(counterFile, { force: true });
  const bigBlob = "x".repeat(70 * 1024);
  const big1 = callDecide<{ n: number; payload_len: number }>(
    fakeRoot,
    { command: "big", blob: bigBlob },
    { n: -1, payload_len: -1 },
  );
  const sizeAfterBig1 = getDecideCacheSize();
  const big2 = callDecide<{ n: number; payload_len: number }>(
    fakeRoot,
    { command: "big", blob: bigBlob },
    { n: -1, payload_len: -1 },
  );
  check(
    "Oversized (>64 KiB) payload bypasses cache while still executing decide.py",
    big1.n === 1 &&
      big1.payload_len === bigBlob.length &&
      sizeAfterBig1 === 0 &&
      big2.n === 2 &&
      getDecideCacheSize() === 0,
    `n1=${big1.n} n2=${big2.n} len=${big1.payload_len} size=${sizeAfterBig1}`,
  );

  // 8. structuredClone mutation isolation (mutating returned values on store or hit never corrupts cache)
  clearDecideCache();
  const mutReq = { command: "clone-check" };
  const m1 = callDecide<{ decision: string; nested: { tags: string[] } }>(fakeRoot, mutReq, {
    decision: "fallback",
    nested: { tags: [] },
  });
  m1.decision = "mutated-1";
  m1.nested.tags.push("corrupted-1");
  const m2 = callDecide<{ decision: string; nested: { tags: string[] } }>(fakeRoot, mutReq, {
    decision: "fallback",
    nested: { tags: [] },
  });
  const hit1Clean = m2.decision === "allow" && JSON.stringify(m2.nested.tags) === '["orig"]';
  m2.decision = "mutated-2";
  m2.nested.tags.push("corrupted-2");
  const m3 = callDecide<{ decision: string; nested: { tags: string[] } }>(fakeRoot, mutReq, {
    decision: "fallback",
    nested: { tags: [] },
  });
  const hit2Clean = m3.decision === "allow" && JSON.stringify(m3.nested.tags) === '["orig"]';
  check("structuredClone isolates cached entries from caller mutations", hit1Clean && hit2Clean);

  // 9. policy/rules_file mtime invalidation + env override invalidation
  clearDecideCache();
  fs.rmSync(counterFile, { force: true });
  const rulesFile = path.join(tmpDir, "rules.json");
  fs.writeFileSync(rulesFile, JSON.stringify({ ver: 1 }), "utf-8");
  const pol1 = callDecide<{ n: number; rules_ver: number }>(
    fakeRoot,
    { command: "policy-check", rules_file: rulesFile },
    { n: -1, rules_ver: -1 },
    { statCacheTtlMs: 25 },
  );
  // Modify rules_file content + mtime and wait past statCacheTtlMs
  fs.writeFileSync(rulesFile, JSON.stringify({ ver: 2, extra: "updated" }), "utf-8");
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(rulesFile, future, future);
  sleepSync(40);
  const pol2 = callDecide<{ n: number; rules_ver: number }>(
    fakeRoot,
    { command: "policy-check", rules_file: rulesFile },
    { n: -1, rules_ver: -1 },
    { statCacheTtlMs: 25 },
  );
  check(
    "rules_file mtime change auto-invalidates cache after stat TTL",
    pol1.rules_ver === 1 && pol2.rules_ver === 2 && pol1.n === 1 && pol2.n === 2,
    `pol1=${JSON.stringify(pol1)} pol2=${JSON.stringify(pol2)}`,
  );

  // Env override invalidation (immediate, without waiting for stat TTL)
  const prevDaemon = process.env.AGENT_DECIDE_DAEMON;
  try {
    process.env.AGENT_DECIDE_DAEMON = "0";
    const env1 = callDecide<{ n: number }>(fakeRoot, { command: "env-check" }, { n: -1 });
    process.env.AGENT_DECIDE_DAEMON = "1";
    const env2 = callDecide<{ n: number }>(fakeRoot, { command: "env-check" }, { n: -1 });
    check(
      "AGENT_DECIDE_DAEMON env change immediately invalidates cache key",
      env1.n !== env2.n && env1.n > 0 && env2.n > env1.n,
      `env1=${env1.n} env2=${env2.n}`,
    );
  } finally {
    if (prevDaemon === undefined) delete process.env.AGENT_DECIDE_DAEMON;
    else process.env.AGENT_DECIDE_DAEMON = prevDaemon;
  }

  // 10. memoized repoRoot() + clearDecideCache() reset
  clearDecideCache();
  const realHookDir = path.join(tmpDir, "sym-repo", "agent", "hooks", "pi");
  const linkDir = path.join(tmpDir, "sym-links");
  fs.mkdirSync(realHookDir, { recursive: true });
  fs.mkdirSync(linkDir, { recursive: true });
  const realHookFile = path.join(realHookDir, "sample.ts");
  fs.writeFileSync(realHookFile, "// sample\n", "utf-8");
  const symHookFile = path.join(linkDir, "sample.ts");
  fs.symlinkSync(realHookFile, symHookFile);
  const symUrl = pathToFileURL(symHookFile).href;
  const expectedRoot = fs.realpathSync(path.join(tmpDir, "sym-repo"));

  const missingUrl = pathToFileURL(path.join(linkDir, "does-not-exist.ts")).href;
  check("repoRoot returns null for missing path without caching failure", repoRoot(missingUrl) === null);

  const rRoot1 = repoRoot(symUrl);
  check("repoRoot resolves 3 levels up through symlink", rRoot1 === expectedRoot, `got=${rRoot1} expected=${expectedRoot}`);

  // Remove symlink; memoized hit should still return expectedRoot until clearDecideCache()
  fs.unlinkSync(symHookFile);
  const rRoot2 = repoRoot(symUrl);
  check("repoRoot memoizes non-null resolution", rRoot2 === expectedRoot, `got=${rRoot2}`);

  clearDecideCache();
  const rRoot3 = repoRoot(symUrl);
  check("clearDecideCache clears repoRoot memoization", rRoot3 === null, `got=${rRoot3}`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nhook-cache: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
