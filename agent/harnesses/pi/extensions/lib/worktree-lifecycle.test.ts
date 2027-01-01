/**
 * Lifecycle unit tests for worktree-core.ts:
 * - allocateWorktree stale/dangling/valid reuse & cleanup
 * - releaseWorktree prune-before-branch-delete on missing/broken worktrees
 * - listAllocatedWorktrees filtering of patches and non-worktree entries
 * - collectWorktreeDiff 2-arg exclusion of .worktreeinclude from common repo root
 * - WorktreeMergeQueue snapshot/drain semantics and unique integration IDs
 */

import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  clearAgentDiscoveryCache,
  getAgentDiscoveryCacheSizeForTest,
  loadAgentsFromDir,
} from "./agent-discovery-core";
import {
  WorktreeMergeQueue,
  allocateWorktree,
  clearScopePatternCacheForTest,
  collectWorktreeDiff,
  detectPathOverlap,
  getScopePatternCacheSizeForTest,
  getWorktreeBaseDir,
  getWorktreeLeaseDir,
  hydrateWorktreeIncludes,
  listAllocatedWorktrees,
  parseMergeTreeConflictsZ,
  parsePorcelainZPaths,
  parseScopePattern,
  persistWorktreePatch,
  reapStaleWorktrees,
  releaseWorktree,
  runGitAsync,
} from "./worktree-core";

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

function initTempRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execSync(
    'git init -q && git -c user.email=test@local -c user.name=test -c commit.gpgsign=false commit -q --allow-empty -m "init"',
    { cwd: dir },
  );
  return dir;
}

const repo = initTempRepo("wt-lifecycle-");

try {
  // 1. allocateWorktree: fresh allocation, valid reuse, stale orphan dir, dangling symlink
  const a1 = allocateWorktree(repo, "task-alpha");
  check(
    "allocateWorktree creates fresh worktree with .git file",
    a1.success && fs.existsSync(a1.worktreePath) && fs.existsSync(path.join(a1.worktreePath, ".git")),
  );

  const a1Reuse = allocateWorktree(repo, "task-alpha");
  check(
    "allocateWorktree reuses existing valid worktree",
    a1Reuse.success && a1Reuse.worktreePath === a1.worktreePath,
  );

  // Orphan directory without .git at worktreePath (plus pre-existing branch from a1)
  fs.rmSync(a1.worktreePath, { recursive: true, force: true });
  fs.mkdirSync(a1.worktreePath, { recursive: true });
  fs.writeFileSync(path.join(a1.worktreePath, "orphan.txt"), "stale", "utf-8");
  const a1Recovered = allocateWorktree(repo, "task-alpha");
  check(
    "allocateWorktree removes stale orphan dir, prunes, and reallocates cleanly",
    a1Recovered.success &&
      fs.existsSync(path.join(a1Recovered.worktreePath, ".git")) &&
      !fs.existsSync(path.join(a1Recovered.worktreePath, "orphan.txt")),
  );

  // Dangling symlink at worktreePath
  const danglingId = "task-dangling";
  const danglingPath = path.join(getWorktreeBaseDir(repo), danglingId);
  fs.symlinkSync(path.join(repo, "does-not-exist-target"), danglingPath);
  const aDangling = allocateWorktree(repo, danglingId);
  check(
    "allocateWorktree removes dangling symlink via lstatSync and allocates worktree",
    aDangling.success &&
      fs.existsSync(path.join(aDangling.worktreePath, ".git")) &&
      !fs.lstatSync(aDangling.worktreePath).isSymbolicLink(),
  );

  // 2. listAllocatedWorktrees: excludes patches, plain files, orphan dirs, dangling symlinks
  const baseDir = getWorktreeBaseDir(repo);
  persistWorktreePatch(repo, a1Recovered.branchName, "diff --git a/x b/x\n");
  fs.writeFileSync(path.join(baseDir, "stray-file.txt"), "junk", "utf-8");
  fs.mkdirSync(path.join(baseDir, "orphan-dir"), { recursive: true });
  fs.symlinkSync(path.join(repo, "missing-target"), path.join(baseDir, "dangling-entry"));

  const listed = listAllocatedWorktrees(repo);
  check(
    "listAllocatedWorktrees includes valid worktrees and excludes patches/stray entries",
    listed.includes(a1Recovered.worktreePath) &&
      listed.includes(aDangling.worktreePath) &&
      !listed.some((p) => path.basename(p) === "patches") &&
      !listed.some((p) => path.basename(p) === "stray-file.txt") &&
      !listed.some((p) => path.basename(p) === "orphan-dir") &&
      !listed.some((p) => path.basename(p) === "dangling-entry"),
  );

  // 3. releaseWorktree: missing directory still prunes and deletes branch
  fs.rmSync(a1Recovered.worktreePath, { recursive: true, force: true });
  const relMissing = releaseWorktree(repo, a1Recovered.worktreePath, a1Recovered.branchName);
  const branchesAfterMissing = execSync("git branch --list", { cwd: repo, encoding: "utf-8" });
  check(
    "releaseWorktree prunes missing worktree and deletes branch",
    relMissing.success && !branchesAfterMissing.includes(a1Recovered.branchName),
  );

  // releaseWorktree on orphan non-worktree directory returns failure error without throwing
  const orphanReleaseDir = path.join(baseDir, "orphan-dir");
  const relOrphan = releaseWorktree(repo, orphanReleaseDir);
  check(
    "releaseWorktree returns error when git worktree remove fails on non-worktree dir",
    !relOrphan.success && Boolean(relOrphan.error),
  );

  // Clean dangling worktree normally
  const relDangling = releaseWorktree(repo, aDangling.worktreePath, aDangling.branchName);
  check("releaseWorktree removes valid worktree cleanly", relDangling.success);

  // 4. collectWorktreeDiff: excludes untracked .worktreeinclude from common repo root and worktree
  fs.writeFileSync(path.join(repo, ".worktreeinclude"), "cache_dir\nlocal_cache\n", "utf-8");
  fs.mkdirSync(path.join(repo, "cache_dir"), { recursive: true });
  fs.writeFileSync(path.join(repo, "cache_dir", "dep.bin"), "cached", "utf-8");

  const wtDiff = allocateWorktree(repo, "diff-include");
  check("allocateWorktree for diff test succeeds", wtDiff.success);
  if (wtDiff.success) {
    hydrateWorktreeIncludes(repo, wtDiff.worktreePath);
    fs.mkdirSync(path.join(wtDiff.worktreePath, "local_cache"), { recursive: true });
    fs.writeFileSync(path.join(wtDiff.worktreePath, "local_cache", "tmp.txt"), "skip", "utf-8");
    fs.writeFileSync(path.join(wtDiff.worktreePath, "feature.ts"), "export const x = 1;\n", "utf-8");

    const collected = collectWorktreeDiff(wtDiff.worktreePath, wtDiff.baseSha ?? "HEAD");
    check(
      "collectWorktreeDiff keeps 2-arg signature",
      collectWorktreeDiff.length <= 2,
    );
    check(
      "collectWorktreeDiff excludes .worktreeinclude paths from diff/files/untrackedFiles",
      collected.files.includes("feature.ts") &&
        collected.untrackedFiles.includes("feature.ts") &&
        collected.diff.includes("feature.ts") &&
        !collected.files.includes("cache_dir") &&
        !collected.files.some((f) => f.startsWith("local_cache")) &&
        !collected.untrackedFiles.includes("cache_dir") &&
        !collected.untrackedFiles.some((f) => f.startsWith("local_cache")) &&
        !collected.diff.includes("cache_dir") &&
        !collected.diff.includes("local_cache"),
    );
    releaseWorktree(repo, wtDiff.worktreePath, wtDiff.branchName);
  }

  // 5. WorktreeMergeQueue: snapshot/drain at start of process() & unique integration IDs
  const mq1 = allocateWorktree(repo, "mq-one");
  const mq2 = allocateWorktree(repo, "mq-two");
  check("WorktreeMergeQueue worker worktrees allocated", mq1.success && mq2.success);
  if (mq1.success && mq2.success) {
    fs.writeFileSync(path.join(mq1.worktreePath, "one.txt"), "1\n", "utf-8");
    fs.writeFileSync(path.join(mq2.worktreePath, "two.txt"), "2\n", "utf-8");

    const queue = new WorktreeMergeQueue(repo);
    queue.enqueue({
      taskId: "one",
      worktreePath: mq1.worktreePath,
      branchName: mq1.branchName,
      baseSha: mq1.baseSha,
    });

    let sizeInsideVerify = -1;
    let reEnqueued = false;
    const report1 = await queue.process({
      landToRepo: true,
      verifyFn: async () => {
        sizeInsideVerify = queue.size();
        if (!reEnqueued) {
          reEnqueued = true;
          queue.enqueue({
            taskId: "two",
            worktreePath: mq2.worktreePath,
            branchName: mq2.branchName,
            baseSha: mq2.baseSha,
          });
        }
        return { ok: true };
      },
    });

    check(
      "WorktreeMergeQueue drains queue before processing and leaves concurrent enqueues for next batch",
      sizeInsideVerify === 0 &&
        report1.merged.length === 1 &&
        report1.merged[0].taskId === "one" &&
        queue.size() === 1 &&
        fs.existsSync(path.join(repo, "one.txt")) &&
        !fs.existsSync(path.join(repo, "two.txt")),
    );

    const report2 = await queue.process({ landToRepo: true });
    check(
      "WorktreeMergeQueue processes subsequently enqueued item in next batch",
      report2.merged.length === 1 &&
        report2.merged[0].taskId === "two" &&
        queue.size() === 0 &&
        fs.existsSync(path.join(repo, "two.txt")),
    );

    // Failed integration worktree allocation also drains batch cleanly
    queue.enqueue({
      taskId: "bad-base",
      worktreePath: mq1.worktreePath,
      branchName: mq1.branchName,
    });
    const badAllocReport = await queue.process({ baseRef: "refs/heads/does-not-exist" });
    check(
      "WorktreeMergeQueue drains batch and marks skipped when integration worktree allocation fails",
      queue.size() === 0 &&
        badAllocReport.merged.length === 0 &&
        badAllocReport.failed.length === 1 &&
        badAllocReport.failed[0].status === "skipped",
    );

    releaseWorktree(repo, mq1.worktreePath, mq1.branchName);
    releaseWorktree(repo, mq2.worktreePath, mq2.branchName);
  }
} finally {
  fs.rmSync(repo, { recursive: true, force: true });
}

// Hardening: symlinked worktree entries, symlinked patch targets, bounded agent discovery
const hardRepo = initTempRepo("wt-harden-");
const hardTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wt-harden-agents-"));
try {
  const hardBase = getWorktreeBaseDir(hardRepo);
  fs.mkdirSync(hardBase, { recursive: true });
  const realTarget = path.join(hardTmp, "fake-worktree");
  fs.mkdirSync(path.join(realTarget, ".git"), { recursive: true });
  fs.symlinkSync(realTarget, path.join(hardBase, "linked-entry"), "dir");
  const hardListed = listAllocatedWorktrees(hardRepo);
  check(
    "listAllocatedWorktrees skips symlinked directory entries even when target contains .git",
    !hardListed.some((p) => path.basename(p) === "linked-entry"),
  );

  const patchDir = path.join(hardBase, "patches");
  fs.mkdirSync(patchDir, { recursive: true });
  const victim = path.join(hardTmp, "victim.txt");
  fs.writeFileSync(victim, "original", "utf-8");
  fs.symlinkSync(victim, path.join(patchDir, "pi-wt-evil.patch"));
  const refused = persistWorktreePatch(hardRepo, "pi-wt-evil", "diff --git a/x b/x\n");
  check(
    "persistWorktreePatch refuses to overwrite a symlinked patch target",
    refused === undefined && fs.readFileSync(victim, "utf-8") === "original",
  );
  const okPatch = persistWorktreePatch(hardRepo, "pi-wt-fine", "diff --git a/x b/x\n");
  check(
    "persistWorktreePatch writes regular patch file with 0600 mode",
    okPatch !== undefined &&
      fs.readFileSync(okPatch, "utf-8") === "diff --git a/x b/x\n" &&
      (fs.statSync(okPatch).mode & 0o777) === 0o600,
  );

  clearAgentDiscoveryCache();
  const agentDirs: string[] = [];
  for (let i = 0; i < 70; i++) {
    const d = path.join(hardTmp, `agents-${i}`);
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, "a.md"), `---\nname: agent-${i}\ndescription: d\n---\nbody\n`, "utf-8");
    agentDirs.push(d);
    loadAgentsFromDir(d, "project");
  }
  check(
    "agentDirCache is bounded at 64 entries",
    getAgentDiscoveryCacheSizeForTest() === 64,
    `size=${getAgentDiscoveryCacheSizeForTest()}`,
  );

  const bigDir = path.join(hardTmp, "agents-big");
  fs.mkdirSync(bigDir);
  fs.writeFileSync(path.join(bigDir, "small.md"), "---\nname: small\ndescription: d\n---\nbody\n", "utf-8");
  fs.writeFileSync(
    path.join(bigDir, "huge.md"),
    `---\nname: huge\ndescription: d\n---\n${"x".repeat(1024 * 1024 + 1)}`,
    "utf-8",
  );
  let bigAgents: ReturnType<typeof loadAgentsFromDir> = [];
  let bigThrew = false;
  try {
    bigAgents = loadAgentsFromDir(bigDir, "project");
  } catch {
    bigThrew = true;
  }
  check(
    "loadAgentsFromDir skips > 1 MiB .md agent file without throwing",
    !bigThrew && bigAgents.length === 1 && bigAgents[0].name === "small",
  );
  clearAgentDiscoveryCache();

  // 6. parseScopePattern bounded LRU cache (max 256) and eviction order
  clearScopePatternCacheForTest();
  check(
    "clearScopePatternCacheForTest resets cache size to 0",
    getScopePatternCacheSizeForTest() === 0,
  );
  const firstParsed = parseScopePattern("src/p0/*.ts");
  const firstParsedHit = parseScopePattern("src/p0/*.ts");
  check(
    "parseScopePattern returns identical cached reference on cache hit",
    firstParsed !== null &&
      firstParsed === firstParsedHit &&
      getScopePatternCacheSizeForTest() === 1,
  );
  const secondParsed = parseScopePattern("src/p1/*.ts");
  for (let i = 2; i < 256; i++) {
    parseScopePattern(`src/p${i}/*.ts`);
  }
  check(
    "parseScopePattern cache reaches bound 256",
    getScopePatternCacheSizeForTest() === 256,
    `size=${getScopePatternCacheSizeForTest()}`,
  );
  // Touch p0 to promote it to MRU before adding the 257th entry; p1 should be evicted, not p0.
  const promotedP0 = parseScopePattern("src/p0/*.ts");
  parseScopePattern("src/p256/*.ts");
  const p0AfterEvict = parseScopePattern("src/p0/*.ts");
  const p1AfterEvict = parseScopePattern("src/p1/*.ts");
  check(
    "parseScopePattern LRU evicts least-recently-used entry at bound 256 and retains promoted hit",
    getScopePatternCacheSizeForTest() === 256 &&
      promotedP0 === firstParsed &&
      p0AfterEvict === firstParsed &&
      p1AfterEvict !== null &&
      p1AfterEvict !== secondParsed,
  );
  check(
    "parseScopePattern returns null for empty or dot patterns without breaking cache",
    parseScopePattern("   ") === null && parseScopePattern(".") === null,
  );
  clearScopePatternCacheForTest();

  // 7. detectPathOverlap parity across cold and cached repeated runs
  const overlapCases: Array<{
    name: string;
    a: readonly string[];
    b: readonly string[];
    expected: boolean;
  }> = [
    { name: "exact", a: ["src/a.ts"], b: ["src/a.ts"], expected: true },
    { name: "dir prefix", a: ["src/auth/"], b: ["src/auth/login.ts"], expected: true },
    { name: "disjoint globs", a: ["src/auth/*"], b: ["src/billing/*"], expected: false },
    { name: "extension mismatch", a: ["src/*.ts"], b: ["src/*.go"], expected: false },
    { name: "single-level vs nested", a: ["src/*.ts"], b: ["src/sub/a.ts"], expected: false },
    { name: "double-star nested", a: ["src/**/*.ts"], b: ["src/sub/a.ts"], expected: true },
    { name: "root wildcard", a: ["**"], b: ["src/sub/a.ts"], expected: true },
    { name: "normalized dot segments", a: ["./src//auth/../billing/a.ts"], b: ["src/billing/a.ts"], expected: true },
    { name: "null-parsed entries only", a: ["", "."], b: ["src/a.ts"], expected: false },
    { name: "mixed null and valid entry", a: ["", "src/a.ts"], b: ["src/a.ts"], expected: true },
  ];
  const coldResults = overlapCases.map((c) => detectPathOverlap(c.a, c.b));
  const warmResults1 = overlapCases.map((c) => detectPathOverlap(c.a, c.b));
  const warmResults2 = overlapCases.map((c) => detectPathOverlap(c.a, c.b));
  check(
    "detectPathOverlap produces identical results across cold and cached repeated runs",
    overlapCases.every(
      (c, i) =>
        coldResults[i] === c.expected &&
        warmResults1[i] === c.expected &&
        warmResults2[i] === c.expected,
    ),
  );
  clearScopePatternCacheForTest();

  // 8. hydrateWorktreeIncludes symlink-escape rejection vs legitimate intra-repo symlinks
  const outsideTarget = path.join(hardTmp, "outside-cache");
  fs.mkdirSync(outsideTarget, { recursive: true });
  fs.writeFileSync(path.join(outsideTarget, "secret.txt"), "secret", "utf-8");

  const siblingPrefixTarget = `${hardRepo}-sibling`;
  fs.mkdirSync(siblingPrefixTarget, { recursive: true });
  fs.writeFileSync(path.join(siblingPrefixTarget, "trap.txt"), "trap", "utf-8");

  try {
    const intraRealCache = path.join(hardRepo, "real_cache");
    fs.mkdirSync(intraRealCache, { recursive: true });
    fs.writeFileSync(path.join(intraRealCache, "ok.bin"), "intra-ok", "utf-8");

    fs.symlinkSync(outsideTarget, path.join(hardRepo, "escape_link"), "dir");
    fs.symlinkSync(siblingPrefixTarget, path.join(hardRepo, "sibling_escape"), "dir");
    fs.symlinkSync("real_cache", path.join(hardRepo, "intra_link"), "dir");

    fs.writeFileSync(
      path.join(hardRepo, ".worktreeinclude"),
      "escape_link\nsibling_escape\nintra_link\nreal_cache\n",
      "utf-8",
    );

    const wtSymlink = allocateWorktree(hardRepo, "wt-symlink-check");
    check("allocateWorktree for symlink containment check succeeds", wtSymlink.success);
    if (wtSymlink.success) {
      const linked = hydrateWorktreeIncludes(hardRepo, wtSymlink.worktreePath);
      check(
        "hydrateWorktreeIncludes rejects outside and prefix-sibling symlink escapes while allowing intra-repo symlinks",
        !linked.includes("escape_link") &&
          !linked.includes("sibling_escape") &&
          linked.includes("intra_link") &&
          linked.includes("real_cache") &&
          !fs.existsSync(path.join(wtSymlink.worktreePath, "escape_link")) &&
          !fs.existsSync(path.join(wtSymlink.worktreePath, "sibling_escape")) &&
          fs.existsSync(path.join(wtSymlink.worktreePath, "intra_link", "ok.bin")) &&
          fs.existsSync(path.join(wtSymlink.worktreePath, "real_cache", "ok.bin")),
        `linked=${JSON.stringify(linked)}`,
      );
      releaseWorktree(hardRepo, wtSymlink.worktreePath, wtSymlink.branchName);
    }

    const missingRootRes = hydrateWorktreeIncludes(path.join(hardTmp, "missing-repo-root"), hardTmp);
    check(
      "hydrateWorktreeIncludes falls back gracefully when repoRoot is missing",
      Array.isArray(missingRootRes) && missingRootRes.length === 0,
    );
  } finally {
    fs.rmSync(siblingPrefixTarget, { recursive: true, force: true });
  }
} finally {
  fs.rmSync(hardRepo, { recursive: true, force: true });
  fs.rmSync(hardTmp, { recursive: true, force: true });
}

// Cycle 44 Lane B: hardening regressions (common-dir, injection guards, leases/locks, -z parsing, symlink escapes, landToRepo)
const c44Repo = initTempRepo("wt-c44-");
const c44Tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wt-c44-ext-"));
try {
  // 9. Linked-worktree common-dir resolution
  const linkedParent = path.join(c44Tmp, "linked-checkout");
  execSync(`git worktree add -q -b linked-host "${linkedParent}" HEAD`, { cwd: c44Repo });
  const mainBaseDir = getWorktreeBaseDir(c44Repo);
  const linkedBaseDir = getWorktreeBaseDir(linkedParent);
  check(
    "C44: getWorktreeBaseDir resolves shared git-common-dir from linked worktree",
    fs.realpathSync(path.dirname(mainBaseDir)) === fs.realpathSync(path.dirname(linkedBaseDir)) &&
      path.basename(linkedBaseDir) === "pi-worktrees",
    `main=${mainBaseDir}, linked=${linkedBaseDir}`,
  );
  const nestedFromLinked = allocateWorktree(linkedParent, "from-linked");
  check(
    "C44: allocateWorktree succeeds when invoked from inside a linked worktree",
    nestedFromLinked.success &&
      fs.existsSync(path.join(nestedFromLinked.worktreePath, ".git")) &&
      listAllocatedWorktrees(c44Repo).includes(nestedFromLinked.worktreePath),
  );
  if (nestedFromLinked.success) {
    releaseWorktree(linkedParent, nestedFromLinked.worktreePath, nestedFromLinked.branchName);
  }
  execSync(`git worktree remove --force "${linkedParent}" && git branch -D linked-host`, { cwd: c44Repo });

  // 10. Injection rejection for taskId and baseRef (-- / .. / .lock / NUL / empty) without throwing
  const badTaskIds = ["", "   ", "..", "../escape", "a/b", "--force", "-b", "bad.lock", ".leases", "patches", "a\0b"];
  let injectionThrew = false;
  let allBadIdsRejected = true;
  for (const badId of badTaskIds) {
    try {
      const res = allocateWorktree(c44Repo, badId);
      if (res.success || !res.error) allBadIdsRejected = false;
    } catch {
      injectionThrew = true;
    }
  }
  const badBaseRefs = ["--exec=evil", "-n", "HEAD..main", "foo.lock", "HEAD\0x", "HEAD@{0}", ""];
  let allBadRefsRejected = true;
  for (const badRef of badBaseRefs) {
    try {
      const res = allocateWorktree(c44Repo, "valid-ref-check", badRef);
      if (res.success || !res.error) allBadRefsRejected = false;
    } catch {
      injectionThrew = true;
    }
  }
  check(
    "C44: allocateWorktree rejects unsafe taskId and baseRef injections without throwing",
    !injectionThrew && allBadIdsRejected && allBadRefsRejected,
  );

  // 11. Locked-worktree deletion orphan recovery, lease 0600 tracking, .leases exclusion, and lease reaping + detached rescue
  const wtLock = allocateWorktree(c44Repo, "locked-orphan");
  const leaseDir = getWorktreeLeaseDir(c44Repo);
  const leaseFile = path.join(leaseDir, "locked-orphan.json");
  check(
    "C44: allocateWorktree writes 0600 atomic lease and excludes .leases from listAllocatedWorktrees",
    wtLock.success &&
      fs.existsSync(leaseFile) &&
      (fs.statSync(leaseFile).mode & 0o777) === 0o600 &&
      !listAllocatedWorktrees(c44Repo).some((p) => path.basename(p) === ".leases"),
  );

  // Verify worktree is locked in git metadata, then delete directory on disk and recover via allocateWorktree & releaseWorktree
  const wtListBeforeRm = execSync("git worktree list --porcelain", { cwd: c44Repo, encoding: "utf-8" });
  fs.rmSync(wtLock.worktreePath, { recursive: true, force: true });
  const wtLockRecovered = allocateWorktree(c44Repo, "locked-orphan");
  check(
    "C44: allocateWorktree unlocks and recovers externally deleted locked worktree cleanly",
    wtListBeforeRm.includes("locked") &&
      wtLockRecovered.success &&
      fs.existsSync(path.join(wtLockRecovered.worktreePath, ".git")),
  );

  // Delete directory again while locked and verify releaseWorktree unlocks, prunes, deletes branch & lease
  fs.rmSync(wtLockRecovered.worktreePath, { recursive: true, force: true });
  const relLockedDeleted = releaseWorktree(c44Repo, wtLockRecovered.worktreePath, wtLockRecovered.branchName);
  const branchesAfterLockedRel = execSync("git branch --list", { cwd: c44Repo, encoding: "utf-8" });
  check(
    "C44: releaseWorktree unlocks externally deleted locked worktree, prunes, and drops branch + lease",
    relLockedDeleted.success &&
      !branchesAfterLockedRel.includes(wtLockRecovered.branchName) &&
      !fs.existsSync(leaseFile),
  );

  // releaseWorktree guards against primary repoRoot and non-pi-wt branches
  const relPrimary = releaseWorktree(c44Repo, c44Repo);
  const wtGuard = allocateWorktree(c44Repo, "guard-branch");
  const relWrongBranch = wtGuard.success ? releaseWorktree(c44Repo, wtGuard.worktreePath, "main") : { success: true };
  check(
    "C44: releaseWorktree refuses primary repoRoot and non-pi-wt branch deletion",
    !relPrimary.success && !relWrongBranch.success && fs.existsSync(wtGuard.worktreePath),
  );
  if (wtGuard.success) {
    releaseWorktree(c44Repo, wtGuard.worktreePath, wtGuard.branchName);
  }

  // reapStaleWorktrees: skips live PID, reaps dead PID, rescues detached HEAD under refs/pi-rescue/<safeId>
  const wtAlive = allocateWorktree(c44Repo, "lease-alive");
  const wtStaleDetached = allocateWorktree(c44Repo, "lease-detached");
  if (wtAlive.success && wtStaleDetached.success) {
    fs.writeFileSync(path.join(wtStaleDetached.worktreePath, "rescued.txt"), "rescue-data\n", "utf-8");
    execSync(
      'git checkout --detach -q && git add rescued.txt && git -c user.email=t@l -c user.name=t -c commit.gpgsign=false commit -q -m "detached-work"',
      { cwd: wtStaleDetached.worktreePath },
    );
    const detachedSha = execSync("git rev-parse HEAD", { cwd: wtStaleDetached.worktreePath, encoding: "utf-8" }).trim();
    const staleLeasePath = path.join(leaseDir, "lease-detached.json");
    const staleLeaseObj = JSON.parse(fs.readFileSync(staleLeasePath, "utf-8"));
    staleLeaseObj.pid = 999_999_999;
    staleLeaseObj.updatedAt = new Date(Date.now() - 3_600_000).toISOString();
    fs.writeFileSync(staleLeasePath, JSON.stringify(staleLeaseObj, null, 2), "utf-8");

    const reapRes = reapStaleWorktrees(c44Repo, {
      isPidAlive: (pid) => pid === process.pid,
    });
    const rescuedSha = execSync("git rev-parse --verify refs/pi-rescue/lease-detached", {
      cwd: c44Repo,
      encoding: "utf-8",
    }).trim();
    check(
      "C44: reapStaleWorktrees skips live lease, reaps stale locked worktree, and saves refs/pi-rescue/<id>",
      reapRes.skipped.includes("lease-alive") &&
        reapRes.reaped.includes("lease-detached") &&
        reapRes.rescuedRefs.includes("refs/pi-rescue/lease-detached") &&
        rescuedSha === detachedSha &&
        fs.existsSync(wtAlive.worktreePath) &&
        !fs.existsSync(wtStaleDetached.worktreePath),
      JSON.stringify(reapRes),
    );
    releaseWorktree(c44Repo, wtAlive.worktreePath, wtAlive.branchName);
  }

  // 12. parsePorcelainZPaths & parseMergeTreeConflictsZ edge cases
  const zSample =
    'M  plain.txt\0' +
    '?? line1\nline2.txt\0' +
    'A  quote"name.ts\0' +
    'M  arrow -> literal.go\0' +
    'R  new -> target.ts\0old -> source.ts\0' +
    'C  copied "file".rs\0origin.rs\0';
  const zParsed = parsePorcelainZPaths(zSample);
  check(
    "C44: parsePorcelainZPaths preserves newlines, quotes, literal arrows, and consumes rename/copy old paths",
    JSON.stringify(zParsed) ===
      JSON.stringify([
        "plain.txt",
        "line1\nline2.txt",
        'quote"name.ts',
        "arrow -> literal.go",
        "new -> target.ts",
        'copied "file".rs',
      ]),
    JSON.stringify(zParsed),
  );

  const mtSample =
    "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\0" +
    "src/a.ts\0" +
    "dir/b -> c.go\0" +
    "\0" +
    "1\0src/a.ts\0Auto-merging\0Auto-merging src/a.ts\n\0" +
    "1\0src/a.ts\0CONFLICT (contents)\0CONFLICT (content): Merge conflict in src/a.ts\n\0";
  const mtConflicts = parseMergeTreeConflictsZ(mtSample);
  check(
    "C44: parseMergeTreeConflictsZ extracts conflicted paths up to NUL-NUL boundary without prose",
    JSON.stringify(mtConflicts) === JSON.stringify(["src/a.ts", "dir/b -> c.go"]),
    JSON.stringify(mtConflicts),
  );

  // 13. Untracked symlink escape refusal in collectWorktreeDiff (direct symlink + parent-dir symlink)
  const outsideSecret = path.join(c44Tmp, "outside-secret.txt");
  fs.writeFileSync(outsideSecret, "TOP_SECRET_MARKER_DO_NOT_LEAK\n", "utf-8");
  const outsideDir = path.join(c44Tmp, "outside-dir");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "nested-secret.txt"), "NESTED_SECRET_MARKER\n", "utf-8");

  const wtSym = allocateWorktree(c44Repo, "untracked-sym-escape");
  if (wtSym.success) {
    fs.symlinkSync(outsideSecret, path.join(wtSym.worktreePath, "direct-link.txt"));
    fs.symlinkSync(outsideDir, path.join(wtSym.worktreePath, "dir-link"), "dir");
    fs.writeFileSync(path.join(wtSym.worktreePath, "legit.txt"), "safe-content\n", "utf-8");
    const symDiff = collectWorktreeDiff(wtSym.worktreePath, wtSym.baseSha ?? "HEAD");
    check(
      "C44: collectWorktreeDiff refuses untracked symlink and parent-dir symlink secret escapes",
      symDiff.diff.includes("+safe-content") &&
        !symDiff.diff.includes("TOP_SECRET_MARKER_DO_NOT_LEAK") &&
        !symDiff.diff.includes("NESTED_SECRET_MARKER"),
    );

    // Optional CoW copy mode for hydrateWorktreeIncludes
    fs.writeFileSync(path.join(c44Repo, ".worktreeinclude"), "copy_asset.txt\n", "utf-8");
    fs.writeFileSync(path.join(c44Repo, "copy_asset.txt"), "copy-payload\n", "utf-8");
    const copied = hydrateWorktreeIncludes(c44Repo, wtSym.worktreePath, { mode: "copy" });
    const copiedDst = path.join(wtSym.worktreePath, "copy_asset.txt");
    check(
      "C44: hydrateWorktreeIncludes supports optional copy mode without symlinking",
      copied.includes("copy_asset.txt") &&
        fs.existsSync(copiedDst) &&
        !fs.lstatSync(copiedDst).isSymbolicLink() &&
        fs.readFileSync(copiedDst, "utf-8") === "copy-payload\n",
    );
    fs.rmSync(path.join(c44Repo, "copy_asset.txt"), { force: true });
    fs.rmSync(path.join(c44Repo, ".worktreeinclude"), { force: true });
    releaseWorktree(c44Repo, wtSym.worktreePath, wtSym.branchName);
  }

  // 14. WorktreeMergeQueue landToRepo: fail-closed on tracked dirty & untracked collision, allow non-colliding .worktreeinclude
  fs.writeFileSync(path.join(c44Repo, "tracked.txt"), "base\n", "utf-8");
  execSync(
    'git add tracked.txt && git -c user.email=t@l -c user.name=t -c commit.gpgsign=false commit -q -m "add tracked"',
    { cwd: c44Repo },
  );

  // 14a: Tracked dirty repoRoot fails closed without throwing
  const wtDirty = allocateWorktree(c44Repo, "land-dirty");
  if (wtDirty.success) {
    fs.writeFileSync(path.join(wtDirty.worktreePath, "incoming-dirty.txt"), "hello\n", "utf-8");
    fs.writeFileSync(path.join(c44Repo, "tracked.txt"), "local-uncommitted-edit\n", "utf-8");
    const qDirty = new WorktreeMergeQueue(c44Repo);
    qDirty.enqueue({
      taskId: "land-dirty",
      worktreePath: wtDirty.worktreePath,
      branchName: wtDirty.branchName,
      baseSha: wtDirty.baseSha,
    });
    const repDirty = await qDirty.process({ landToRepo: true });
    check(
      "C44: landToRepo fails closed with landed=false when repoRoot has tracked dirty changes",
      repDirty.merged.length === 1 &&
        repDirty.landed === false &&
        Boolean(repDirty.landError) &&
        !fs.existsSync(path.join(c44Repo, "incoming-dirty.txt")),
      JSON.stringify(repDirty),
    );
    execSync("git checkout -- tracked.txt", { cwd: c44Repo });
    releaseWorktree(c44Repo, wtDirty.worktreePath, wtDirty.branchName);
  }

  // 14b: Untracked file colliding with incoming path fails closed without clobbering
  const wtCollide = allocateWorktree(c44Repo, "land-collide");
  if (wtCollide.success) {
    fs.writeFileSync(path.join(wtCollide.worktreePath, "collide.txt"), "from-worker\n", "utf-8");
    fs.writeFileSync(path.join(c44Repo, "collide.txt"), "local-untracked\n", "utf-8");
    const qCollide = new WorktreeMergeQueue(c44Repo);
    qCollide.enqueue({
      taskId: "land-collide",
      worktreePath: wtCollide.worktreePath,
      branchName: wtCollide.branchName,
      baseSha: wtCollide.baseSha,
    });
    const repCollide = await qCollide.process({ landToRepo: true });
    check(
      "C44: landToRepo fails closed on untracked collision without overwriting local file",
      repCollide.merged.length === 1 &&
        repCollide.landed === false &&
        (repCollide.landError ?? "").includes("collide.txt") &&
        fs.readFileSync(path.join(c44Repo, "collide.txt"), "utf-8") === "local-untracked\n",
      JSON.stringify(repCollide),
    );
    fs.rmSync(path.join(c44Repo, "collide.txt"), { force: true });
    releaseWorktree(c44Repo, wtCollide.worktreePath, wtCollide.branchName);
  }

  // 14c: Non-colliding untracked .worktreeinclude + cache_dir allows clean fast-forward landing
  fs.writeFileSync(path.join(c44Repo, ".worktreeinclude"), "cache_dir\n", "utf-8");
  fs.mkdirSync(path.join(c44Repo, "cache_dir"), { recursive: true });
  fs.writeFileSync(path.join(c44Repo, "cache_dir", "warm.bin"), "ok", "utf-8");
  const wtAllowed = allocateWorktree(c44Repo, "land-allowed");
  if (wtAllowed.success) {
    fs.writeFileSync(path.join(wtAllowed.worktreePath, "clean-land.txt"), "landed-ok\n", "utf-8");
    const qAllowed = new WorktreeMergeQueue(c44Repo);
    qAllowed.enqueue({
      taskId: "land-allowed",
      worktreePath: wtAllowed.worktreePath,
      branchName: wtAllowed.branchName,
      baseSha: wtAllowed.baseSha,
    });
    const repAllowed = await qAllowed.process({ landToRepo: true });
    check(
      "C44: landToRepo allows non-colliding untracked .worktreeinclude and lands cleanly",
      repAllowed.merged.length === 1 &&
        repAllowed.landed === true &&
        repAllowed.landError === undefined &&
        fs.existsSync(path.join(c44Repo, "clean-land.txt")),
      JSON.stringify(repAllowed),
    );
    releaseWorktree(c44Repo, wtAllowed.worktreePath, wtAllowed.branchName);
  }

  // 15. runGitAsync helper read-only & pre-aborted signal check
  const asyncHead = (await runGitAsync(c44Repo, ["rev-parse", "HEAD"], { readOnly: true })).trim();
  const preAborted = new AbortController();
  preAborted.abort();
  let asyncAborted = false;
  try {
    await runGitAsync(c44Repo, ["rev-parse", "HEAD"], { readOnly: true, signal: preAborted.signal });
  } catch (err: any) {
    asyncAborted = String(err?.message ?? "").includes("aborted");
  }
  check(
    "C44: runGitAsync executes read-only commands and honors AbortSignal",
    /^[0-9a-f]{40}$/.test(asyncHead) && asyncAborted,
  );
} finally {
  fs.rmSync(c44Repo, { recursive: true, force: true });
  fs.rmSync(c44Tmp, { recursive: true, force: true });
}

console.log(`\nworktree-lifecycle.test: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
