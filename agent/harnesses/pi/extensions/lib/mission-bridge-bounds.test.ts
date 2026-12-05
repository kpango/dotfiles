/**
 * Bounds, LRU cache, and determinism unit tests for mission-bridge.ts.
 *
 * Standalone executable script via `bun` (emits `<N> passed` and passes `bun build --no-bundle`).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MAX_MISSION_CACHE_ENTRIES,
  appendEvolutionTrace,
  compareTrailEntries,
  detectMission,
  formatMissionSnapshot,
  missionCompactionGuidance,
  missionResumeReminder,
  normalizeFailureSignature,
  parseFixPlan,
  readTrailIndex,
  sanitizePromptData,
  trailCompactionHint,
  type MissionCacheEntry,
  type MissionSnapshot,
} from "./mission-bridge";

let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
    fail++;
  }
}

function makeSnapshot(overrides: Partial<MissionSnapshot> = {}): MissionSnapshot {
  return {
    path: "/tmp/repo/@fix_plan.md",
    slug: "demo",
    goal: "Keep mission summary bounded",
    scale: "medium",
    definitionOfDone: { total: 4, done: 2, remaining: ["check-1", "check-2"] },
    tasks: {
      total: 4,
      done: 1,
      inProgress: 1,
      blocked: 0,
      pending: 2,
      next: ["T2", "T3", "T4"],
      blockedIds: [],
    },
    gateReady: false,
    ...overrides,
  };
}

function fixPlanContent(slug: string, goal = "Keep mission summary bounded"): string {
  return [
    `# @fix_plan.md — mission: ${slug}`,
    `- goal: ${goal}`,
    "- scale: medium",
    "## Definition of Done",
    "- [x] check-1",
    "- [ ] check-2",
    "## Tasks",
    "| task-id | status |",
    "|---|---|",
    "| T1 | done |",
    "| T2 | pending |",
  ].join("\n");
}

async function main() {
  // 1. Normal compact snapshot
  {
    const text = formatMissionSnapshot(makeSnapshot());
    check(
      "normal snapshot preserves slug, scale, goal, DoD, and next ids",
      text.includes('Mission "demo" (medium): Keep mission summary bounded') &&
        text.includes("DoD 2/4; tasks 1/4 done, 1 in progress, 0 blocked, 2 pending (next: T2, T3, T4)") &&
        text.length <= 600,
      `len=${text.length}`,
    );
  }

  // 2. Goal at exact 220 chars is NOT truncated
  {
    const exactGoal = "g".repeat(220);
    const text = formatMissionSnapshot(makeSnapshot({ goal: exactGoal }));
    const line1 = text.split("\n")[0];
    check(
      "goal at exact 220 chars is preserved without ellipsis",
      line1.endsWith(exactGoal) && !line1.endsWith("..."),
    );
  }

  // 3. Goal > 220 chars is capped <= 220 chars with ellipsis
  {
    const longGoal = "x".repeat(450);
    const text = formatMissionSnapshot(makeSnapshot({ goal: longGoal }));
    const line1 = text.split("\n")[0];
    const colonIdx = line1.indexOf(": ");
    const renderedGoal = line1.slice(colonIdx + 2);
    check(
      "goal > 220 chars is truncated to <= 220 chars with ellipsis",
      renderedGoal.length === 220 && renderedGoal.endsWith("...") && !renderedGoal.includes("x".repeat(221)),
      `renderedGoal.length=${renderedGoal.length}`,
    );
  }

  // 4. blockedIds with exactly 8 items is not truncated
  {
    const eightBlocked = Array.from({ length: 8 }, (_, i) => `B${i + 1}`);
    const text = formatMissionSnapshot(
      makeSnapshot({
        tasks: {
          total: 10,
          done: 2,
          inProgress: 0,
          blocked: 8,
          pending: 0,
          next: ["N1", "N2"],
          blockedIds: eightBlocked,
        },
      }),
    );
    check(
      "8 blockedIds fit without ...+N marker",
      text.includes("(blocked: B1, B2, B3, B4, B5, B6, B7, B8)") && !text.includes("...+"),
      text,
    );
  }

  // 5. blockedIds > 8 items truncates to 8 with ...+N and takes precedence over next
  {
    const manyBlocked = Array.from({ length: 15 }, (_, i) => `B${i + 1}`);
    const manyNext = Array.from({ length: 12 }, (_, i) => `N${i + 1}`);
    const text = formatMissionSnapshot(
      makeSnapshot({
        tasks: {
          total: 20,
          done: 0,
          inProgress: 0,
          blocked: 15,
          pending: 5,
          next: manyNext,
          blockedIds: manyBlocked,
        },
      }),
    );
    check(
      "blockedIds > 8 truncates to 8 items with ...+7",
      text.includes("(blocked: B1, B2, B3, B4, B5, B6, B7, B8...+7)") && !text.includes("B9") && !text.includes("next:"),
      text,
    );
  }

  // 6. next > 8 items truncates to 8 with ...+N when no blockedIds
  {
    const manyNext = Array.from({ length: 12 }, (_, i) => `T${i + 1}`);
    const text = formatMissionSnapshot(
      makeSnapshot({
        tasks: {
          total: 12,
          done: 0,
          inProgress: 1,
          blocked: 0,
          pending: 11,
          next: manyNext,
          blockedIds: [],
        },
      }),
    );
    check(
      "next > 8 truncates to 8 items with ...+4",
      text.includes("(next: T1, T2, T3, T4, T5, T6, T7, T8...+4)") && !text.includes("T9"),
      text,
    );
  }

  // 7. Malformed @fix_plan.md parsed by parseFixPlan never exceeds ~600 chars
  {
    const taskRows = Array.from({ length: 40 }, (_, i) => `| task-${i}-${"z".repeat(80)} | blocked |`);
    const malformed = [
      `# @fix_plan.md — mission: ${"m".repeat(300)}`,
      `- goal: ${"g".repeat(1000)}`,
      `- scale: ${"mega".repeat(100)}`,
      "## Definition of Done",
      "- [ ] item 1",
      "## Tasks",
      "| task-id | status |",
      "|---|---|",
      ...taskRows,
    ].join("\n");
    const parsed = parseFixPlan(malformed)!;
    const text = formatMissionSnapshot(parsed);
    check(
      "malformed @fix_plan.md parsed snapshot stays <= 600 chars",
      parsed !== null && text.length <= 600 && text.split("\n").length === 2,
      `len=${text.length}`,
    );
  }

  // 8. Adversarial directly-constructed MissionSnapshot with huge fields & 50 long blockedIds stays <= 600 chars
  {
    const hugeBlocked = Array.from({ length: 50 }, (_, i) => `blk-${i}-${"a".repeat(80)}`);
    const adversarial = makeSnapshot({
      slug: "s".repeat(500),
      scale: "scale".repeat(100),
      goal: "g".repeat(1000),
      tasks: {
        total: 100,
        done: 10,
        inProgress: 10,
        blocked: 50,
        pending: 30,
        next: hugeBlocked,
        blockedIds: hugeBlocked,
      },
    });
    const text = formatMissionSnapshot(adversarial);
    check(
      "adversarial MissionSnapshot stays <= 600 chars and preserves ...+ truncation marker",
      text.length <= 600 && /\.\.\.\+\d+/.test(text),
      `len=${text.length}`,
    );
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mission-bridge-bounds-"));
  try {
    // 9. Live @fix_plan.md appearance after initial miss (never hidden by negative caching)
    {
      const repoDir = path.join(tmpRoot, "live-appear");
      const nestedDir = path.join(repoDir, "pkg", "sub");
      fs.mkdirSync(nestedDir, { recursive: true });
      const cache = new Map<string, MissionCacheEntry>();

      const miss = await detectMission(nestedDir, { cache });
      check("detectMission miss returns null without storing negative cache entry", miss === null && cache.size === 0);

      const planFile = path.join(repoDir, "@fix_plan.md");
      fs.writeFileSync(planFile, fixPlanContent("live-appear"));

      const appeared = await detectMission(nestedDir, { cache });
      const cachedHit = await detectMission(nestedDir, { cache });
      check(
        "detectMission immediately sees newly created @fix_plan.md after miss and caches snapshot",
        appeared !== null && appeared.slug === "live-appear" && appeared.path === planFile && cachedHit === appeared && cache.size === 1,
      );
    }

    // 10. detectMission max-32 LRU cache eviction, hit refresh, and in-place stale update
    {
      const lruRoot = path.join(tmpRoot, "lru");
      const cache = new Map<string, MissionCacheEntry>();
      const dirs: string[] = [];
      const plans: string[] = [];

      for (let i = 0; i <= MAX_MISSION_CACHE_ENTRIES; i++) {
        const d = path.join(lruRoot, `m${String(i).padStart(2, "0")}`);
        fs.mkdirSync(d, { recursive: true });
        const p = path.join(d, "@fix_plan.md");
        fs.writeFileSync(p, fixPlanContent(`slug-${i}`));
        dirs.push(d);
        plans.push(p);
      }

      const snap0 = await detectMission(dirs[0], { cache });
      for (let i = 1; i < MAX_MISSION_CACHE_ENTRIES; i++) {
        await detectMission(dirs[i], { cache });
      }
      check(
        "detectMission fills cache up to MAX_MISSION_CACHE_ENTRIES (32)",
        cache.size === MAX_MISSION_CACHE_ENTRIES && [...cache.keys()][0] === plans[0],
        `size=${cache.size}`,
      );

      // Hit on dirs[0] refreshes its LRU position to the MRU tail; plans[1] becomes oldest.
      const snap0Again = await detectMission(dirs[0], { cache });
      const keysAfterHit = [...cache.keys()];
      check(
        "detectMission cache hit preserves snapshot identity and refreshes LRU order",
        snap0Again === snap0 &&
          cache.size === MAX_MISSION_CACHE_ENTRIES &&
          keysAfterHit[0] === plans[1] &&
          keysAfterHit[keysAfterHit.length - 1] === plans[0],
      );

      // Inserting 33rd entry evicts oldest (plans[1]), keeping refreshed plans[0].
      const snap32 = await detectMission(dirs[MAX_MISSION_CACHE_ENTRIES], { cache });
      check(
        "detectMission evicts oldest LRU entry at 32 cap while retaining refreshed entry",
        snap32?.slug === `slug-${MAX_MISSION_CACHE_ENTRIES}` &&
          cache.size === MAX_MISSION_CACHE_ENTRIES &&
          !cache.has(plans[1]) &&
          cache.has(plans[0]) &&
          cache.has(plans[MAX_MISSION_CACHE_ENTRIES]),
        `size=${cache.size}`,
      );

      // Modifying an already-cached file at capacity 32 updates in place without evicting another entry.
      fs.writeFileSync(plans[2], fixPlanContent("slug-2-updated", "Updated goal text for mtime/size change"));
      const bumpedTime = new Date(Date.now() + 5000);
      fs.utimesSync(plans[2], bumpedTime, bumpedTime);
      const updated2 = await detectMission(dirs[2], { cache });
      check(
        "detectMission stale-entry update at cap 32 replaces in place without evicting peers",
        updated2?.slug === "slug-2-updated" &&
          cache.size === MAX_MISSION_CACHE_ENTRIES &&
          cache.has(plans[0]) &&
          cache.has(plans[MAX_MISSION_CACHE_ENTRIES]) &&
          [...cache.keys()].at(-1) === plans[2],
        `size=${cache.size}`,
      );
    }

    // 11. readTrailIndex short-circuits on non-positive / non-finite limits and floors fractional limits
    {
      const trailRoot = path.join(tmpRoot, "trail-limits");
      const learnDir = path.join(trailRoot, ".trail", "learnings");
      fs.mkdirSync(learnDir, { recursive: true });
      fs.writeFileSync(path.join(learnDir, "one.md"), "# First learning\nbody\n");
      fs.writeFileSync(path.join(learnDir, "two.md"), "# Second learning\nbody\n");
      fs.writeFileSync(path.join(learnDir, "three.md"), "# Third learning\nbody\n");

      const zero = await readTrailIndex(trailRoot, 0);
      const neg = await readTrailIndex(trailRoot, -4);
      const subOne = await readTrailIndex(trailRoot, 0.75);
      const nanRes = await readTrailIndex(trailRoot, Number.NaN);
      const infRes = await readTrailIndex(trailRoot, Number.POSITIVE_INFINITY);
      check(
        "readTrailIndex returns empty { count: 0, newest: [] } when limit <= 0, < 1, or non-finite",
        zero.count === 0 &&
          zero.newest.length === 0 &&
          neg.count === 0 &&
          neg.newest.length === 0 &&
          subOne.count === 0 &&
          subOne.newest.length === 0 &&
          nanRes.count === 0 &&
          nanRes.newest.length === 0 &&
          infRes.count === 0 &&
          infRes.newest.length === 0,
      );

      const fractional = await readTrailIndex(trailRoot, 2.9);
      check(
        "readTrailIndex floors positive fractional limit (2.9 -> 2)",
        fractional.count === 3 && fractional.newest.length === 2,
        `count=${fractional.count}, newest=${fractional.newest.length}`,
      );
    }

    // 12. compareTrailEntries reflexivity (=== 0) and readTrailIndex tie-break determinism
    {
      const sample = { file: "2026-12-01-tie.md", mtimeMs: 1_700_000_000_000 };
      const earlierName = { file: "2026-12-01-alpha.md", mtimeMs: 1_700_000_000_000 };
      check(
        "compareTrailEntries returns 0 on identical mtimeMs + file and is antisymmetric on ties",
        compareTrailEntries(sample, { ...sample }) === 0 &&
          compareTrailEntries(sample, earlierName) < 0 &&
          compareTrailEntries(earlierName, sample) > 0,
      );

      const fixedDate = new Date(1_700_000_000_000);
      const files: Array<[string, string]> = [
        ["alpha.md", "# Alpha decision\nbody\n"],
        ["bravo.md", "# Bravo decision\nbody\n"],
        ["charlie.md", "# Charlie decision\nbody\n"],
        ["delta.md", "# Delta decision\nbody\n"],
        ["echo-untitled.md", "No H1 heading in this note\n"],
      ];

      const makeRepo = (name: string, ordered: Array<[string, string]>): string => {
        const r = path.join(tmpRoot, name);
        const dir = path.join(r, ".trail", "learnings");
        fs.mkdirSync(dir, { recursive: true });
        for (const [fname, content] of ordered) {
          const full = path.join(dir, fname);
          fs.writeFileSync(full, content);
          fs.utimesSync(full, fixedDate, fixedDate);
        }
        return r;
      };

      const forwardRepo = makeRepo("trail-tie-fwd", files);
      const reverseRepo = makeRepo("trail-tie-rev", [...files].reverse());

      const fwdAll = await readTrailIndex(forwardRepo, 5);
      const revAll = await readTrailIndex(reverseRepo, 5);
      const fwdTop3 = await readTrailIndex(forwardRepo, 3);
      const revTop3 = await readTrailIndex(reverseRepo, 3);

      check(
        "readTrailIndex orders mtimeMs ties deterministically independent of creation order and filters untitled headers",
        fwdAll.count === 5 &&
          JSON.stringify(fwdAll) === JSON.stringify(revAll) &&
          fwdAll.newest.map((e) => e.file).join(",") === "delta.md,charlie.md,bravo.md,alpha.md" &&
          fwdAll.newest.map((e) => e.title).join(",") ===
            "Delta decision,Charlie decision,Bravo decision,Alpha decision" &&
          JSON.stringify(fwdTop3) === JSON.stringify(revTop3) &&
          fwdTop3.newest.map((e) => e.file).join(",") === "delta.md,charlie.md",
        `fwdAll=${fwdAll.newest.map((e) => e.file).join(",")}`,
      );
    }

    // 13. Cycle 42 Lane B: Unicode Tag / BiDi / Zero-Width / OSC / CSI / control sanitization
    {
      const normal = "日本語テスト — Ship v2.1 (100% ok)";
      check("sanitizePromptData leaves normal ASCII and UTF-8 text identical", sanitizePromptData(normal) === normal);

      const dirty =
        "safe\u{E0001}\u{E0069}\u{E007F}\u200B\u200F\u2060\u206F\uFEFF" +
        "\u202A\u202E\u2066\u2069\x1b[31mred\x1b[0m\x1b]0;pwn\x07\x1b]8;;https://evil\x1b\\link\x1b]8;;\x1b\\" +
        "\x1bP1$r\x1b\\\x00\x07\x7f\x9fend";
      const clean = sanitizePromptData(dirty);
      check(
        "sanitizePromptData strips Unicode Tags, zero-width, BiDi, CSI/OSC/DCS, and control chars",
        clean === "saferedlinkend",
        JSON.stringify(clean),
      );

      const injectedPlan = [
        `# @fix_plan.md — mission: demo\u{E0041}\u202E\x1b]0;evil\x07`,
        `- goal: Keep\u200B clean\x1b[31m goal\x1b[0m`,
        "- scale: medium\uFEFF",
        "## Definition of Done",
        "- [ ] check\u2066-1",
        "## Tasks",
        "| task-id | status |",
        "|---|---|",
        "| T1\u{E0020}\x1b[33m | blocked |",
      ].join("\n");
      const snap = parseFixPlan(injectedPlan)!;
      const formatted = formatMissionSnapshot(snap);
      const guidance = missionCompactionGuidance(snap);
      const reminder = missionResumeReminder(snap);
      check(
        "sanitization propagates across parseFixPlan, formatMissionSnapshot, guidance, and reminder without XML wrappers",
        snap.slug === "demo" &&
          snap.goal === "Keep clean goal" &&
          snap.tasks.blockedIds[0] === "T1" &&
          formatted.split("\n").length === 2 &&
          !formatted.includes("<mission_state_data>") &&
          !guidance.includes("\x1b") &&
          !reminder.includes("\u202E"),
        `slug=${JSON.stringify(snap.slug)} goal=${JSON.stringify(snap.goal)}`,
      );
    }

    // 14. missionResumeReminder & trailCompactionHint enforce MAX_SNAPSHOT_CHARS (600)
    {
      const hugeBlocked = Array.from({ length: 50 }, (_, i) => `blk-${i}-${"b".repeat(60)}`);
      const advSnap = makeSnapshot({
        slug: "s".repeat(300),
        tasks: {
          total: 60,
          done: 5,
          inProgress: 5,
          blocked: 50,
          pending: 0,
          next: hugeBlocked,
          blockedIds: hugeBlocked,
        },
      });
      const rem = missionResumeReminder(advSnap);
      const hint = trailCompactionHint({
        count: 99,
        newest: [{ file: "huge.md", title: `Title\u202E\x1b]0;x\x07 ${"t".repeat(1000)}`, mtimeMs: 1 }],
      });
      check(
        "missionResumeReminder caps adversarial blocked snapshot <= 600 chars while keeping escalation notice",
        rem.length <= 600 && rem.includes("escalate to the human"),
        `len=${rem.length}`,
      );
      check(
        "trailCompactionHint sanitizes and caps oversized title <= 600 chars",
        hint.length <= 600 && !hint.includes("\u202E") && !hint.includes("\x1b") && hint.includes("trail ask"),
        `len=${hint.length}`,
      );
    }

    // 15. detectMission: symlink target refusal, symlinked ancestor allowed, and same-size/same-mtime inode-swap
    {
      const secretFile = path.join(tmpRoot, "secret.md");
      fs.writeFileSync(secretFile, fixPlanContent("secret-slug"));
      const symTargetDir = path.join(tmpRoot, "sym-target-mission");
      fs.mkdirSync(symTargetDir, { recursive: true });
      fs.symlinkSync(secretFile, path.join(symTargetDir, "@fix_plan.md"));
      const refused = await detectMission(symTargetDir);
      check("detectMission refuses symlinked @fix_plan.md target", refused === null);

      const realParent = path.join(tmpRoot, "real-ancestor-mission");
      fs.mkdirSync(realParent, { recursive: true });
      const realPlan = path.join(realParent, "@fix_plan.md");
      fs.writeFileSync(realPlan, fixPlanContent("anc-A", "Goal AAAA"));
      const symAncestor = path.join(tmpRoot, "sym-ancestor-link");
      fs.symlinkSync(realParent, symAncestor);
      const cache = new Map<string, MissionCacheEntry>();
      const viaSymAncestor = await detectMission(symAncestor, { cache });
      check(
        "detectMission permits symlinked ancestor directory above cwd",
        viaSymAncestor !== null && viaSymAncestor.slug === "anc-A",
      );

      // Same-size & same-mtime atomic rename inode swap must invalidate cache
      const origStat = fs.statSync(realPlan);
      const swapTmp = path.join(realParent, "@fix_plan.md.tmp");
      fs.writeFileSync(swapTmp, fixPlanContent("anc-B", "Goal BBBB"));
      fs.utimesSync(swapTmp, origStat.atime, origStat.mtime);
      fs.renameSync(swapTmp, realPlan);
      const afterSwapStat = fs.statSync(realPlan);
      const afterSwap = await detectMission(symAncestor, { cache });
      check(
        "detectMission invalidates cache on same-size/same-mtime inode-swap rename",
        afterSwapStat.size === origStat.size &&
          afterSwapStat.ino !== origStat.ino &&
          afterSwap !== null &&
          afterSwap.slug === "anc-B" &&
          afterSwap.goal === "Goal BBBB",
        `slug=${afterSwap?.slug}`,
      );
    }

    // 16. readTrailIndex: symlink target refusal + symlinked ancestor allowed + 4KB bounded prefix read + title sanitization
    {
      const realLearnDir = path.join(tmpRoot, "trail-sec-repo", ".trail", "learnings");
      fs.mkdirSync(realLearnDir, { recursive: true });
      const outsideNote = path.join(tmpRoot, "outside-learning.md");
      fs.writeFileSync(outsideNote, "# Outside Secret\nbody\n");
      fs.symlinkSync(outsideNote, path.join(realLearnDir, "linked.md"));
      fs.writeFileSync(path.join(realLearnDir, "clean.md"), "# Clean\u{E0042}\u202E\x1b[31m Note\x1b[0m\nbody\n");
      // Heading placed strictly past 4096 bytes must NOT be discovered by 4KB prefix read
      fs.writeFileSync(path.join(realLearnDir, "late-heading.md"), `${"x".repeat(4200)}\n# Hidden Past 4KB\n`);

      const symRepo = path.join(tmpRoot, "trail-sec-repo-link");
      fs.symlinkSync(path.join(tmpRoot, "trail-sec-repo"), symRepo);
      const idx = await readTrailIndex(symRepo, 5);
      check(
        "readTrailIndex skips symlinked .md files, caps reads to 4KB prefix, sanitizes titles, and allows symlinked ancestor",
        idx.count === 2 &&
          idx.newest.length === 1 &&
          idx.newest[0].file === "clean.md" &&
          idx.newest[0].title === "Clean Note",
        JSON.stringify(idx),
      );

      // Symlinked .trail/learnings directory itself must be refused
      const symTrailRepo = path.join(tmpRoot, "sym-trail-dir-repo");
      fs.mkdirSync(path.join(symTrailRepo, ".trail"), { recursive: true });
      fs.symlinkSync(realLearnDir, path.join(symTrailRepo, ".trail", "learnings"));
      const symDirIdx = await readTrailIndex(symTrailRepo, 5);
      check(
        "readTrailIndex refuses symlinked .trail/learnings directory",
        symDirIdx.count === 0 && symDirIdx.newest.length === 0,
      );
    }

    // 17. appendEvolutionTrace: 0700/0600 perms, symlink refusal, fail-closed cap default, and opt-in rotation
    {
      const trDir = path.join(tmpRoot, "trace-c42", "sub");
      const trFile = path.join(trDir, "trace.jsonl");
      const okWrite = await appendEvolutionTrace(trFile, { signature: "s:1", task: "t", target: "a.ts" }, 180);
      const dirMode = fs.statSync(trDir).mode & 0o777;
      const fileMode = fs.statSync(trFile).mode & 0o777;
      check(
        "appendEvolutionTrace creates 0700 dir and 0600 file",
        okWrite && dirMode === 0o700 && fileMode === 0o600,
        `dir=${dirMode.toString(8)} file=${fileMode.toString(8)}`,
      );

      // Symlink target refused without mutating victim
      const victim = path.join(tmpRoot, "trace-victim.txt");
      fs.writeFileSync(victim, "untouched");
      const symTrace = path.join(trDir, "sym.jsonl");
      fs.symlinkSync(victim, symTrace);
      const symOk = await appendEvolutionTrace(symTrace, { signature: "s:2", task: "t", target: "a.ts" }, 4096);
      check(
        "appendEvolutionTrace refuses symlink target without mutating victim",
        !symOk && fs.readFileSync(victim, "utf8") === "untouched",
      );

      // Fill past cap: default fails closed; opt-in { rotate: true } rotates to .1 and writes fresh
      fs.writeFileSync(trFile, `${JSON.stringify({ signature: "old", task: "t", target: "a.ts" })}\n`.repeat(4));
      const failClosed = await appendEvolutionTrace(trFile, { signature: "s:new", task: "t", target: "a.ts" }, 180);
      const rotated = await appendEvolutionTrace(
        trFile,
        { signature: "s:rotated", task: "t", target: "a.ts" },
        180,
        { rotate: true },
      );
      const rotatedCur = fs.readFileSync(trFile, "utf8").trim();
      const rotatedBak = fs.existsSync(`${trFile}.1`) ? fs.readFileSync(`${trFile}.1`, "utf8") : "";
      check(
        "appendEvolutionTrace fails closed by default at cap and rotates to .1 when opts.rotate is true",
        !failClosed &&
          rotated &&
          JSON.parse(rotatedCur).signature === "s:rotated" &&
          rotatedBak.includes('"signature":"old"'),
        `failClosed=${failClosed} rotated=${rotated}`,
      );
    }

    // 18. normalizeFailureSignature: strips OSC/DCS/CSI escapes and normalizes UUIDs and Windows paths
    {
      const winOut =
        "\x1b]0;build-title\x07\x1bP1$r\x1b\\\x1b[31mERROR\x1b[0m C:\\Users\\dev\\repo\\pkg\\x.go:42: req 550e8400-e29b-41d4-a716-446655440000 failed";
      const posixOut =
        "\x1b]8;;https://example.com\x1b\\ERROR\x1b]8;;\x1b\\ /home/ci/repo/pkg/x.go:99: req 123e4567-e89b-12d3-a456-426614174000 failed";
      const uncOut = "ERROR \\\\filesrv\\share\\repo\\pkg\\x.go:7: req ffffffff-ffff-4fff-8fff-ffffffffffff failed";
      const sWin = normalizeFailureSignature("af:.go", winOut);
      const sPosix = normalizeFailureSignature("af:.go", posixOut);
      const sUnc = normalizeFailureSignature("af:.go", uncOut);
      check(
        "normalizeFailureSignature strips OSC/DCS/CSI and normalizes UUIDs and Windows drive/UNC paths identically to POSIX",
        sWin === sPosix &&
          sWin === sUnc &&
          sWin.includes("<path>") &&
          sWin.includes("<uuid>") &&
          !sWin.includes("build-title") &&
          !sWin.includes("550e8400") &&
          !sWin.includes("c:\\"),
        `win=${sWin} posix=${sPosix} unc=${sUnc}`,
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log(`\nSummary: ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
