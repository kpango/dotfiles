/**
 * Bounds, LRU cache, and determinism unit tests for mission-bridge.ts.
 *
 * Standalone executable script via `bun` (emits `<N> passed` and passes `bun build --no-bundle`).
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MAX_CONTEXT_CACHE_ENTRIES,
  MAX_CONTEXT_SNAPSHOT_CHARS,
  MAX_GRILL_CACHE_ENTRIES,
  MAX_GRILL_NODES,
  MAX_GRILL_SESSION_BYTES,
  MAX_MISSION_CACHE_ENTRIES,
  MAX_UNIFIED_ANCHOR_CHARS,
  appendEvolutionTrace,
  compareTrailEntries,
  contextCompactionGuidance,
  contextResumeReminder,
  detectContext,
  detectGrillSession,
  detectMission,
  detectUnifiedSpecAnchor,
  formatContextSnapshot,
  formatMastAlignmentBlock,
  formatMissionSnapshot,
  mergeSpecAnchor,
  missionCompactionGuidance,
  missionResumeReminder,
  normalizeFailureSignature,
  parseContextMd,
  parseFixPlan,
  parseGrillSessionCheckpoint,
  readRegularFileTextNoFollow,
  readTrailIndex,
  sanitizePromptData,
  trailCompactionHint,
  unifiedCompactionGuidance,
  unifiedResumeReminder,
  type ContextCacheEntry,
  type ContextSnapshot,
  type GrillCacheEntry,
  type MissionCacheEntry,
  type MissionSnapshot,
} from "./mission-bridge";
import { createInterviewSession, serializeInterviewCheckpoint, synthesizeContext } from "./grill-elicitation-core";
import {
  BlackboardStream,
  CoordinatorEngine,
  PeerHandoffController,
  SharedExecutionState,
  StigmergyBoard,
  SubagentMesh,
} from "./subagent-mesh-core";
import {
  executeMeshPublish,
  executeMeshQuery,
  readRecentRelayEvents,
  renderDashboardText,
  runSwarmCommand,
  type MeshRuntimeState,
} from "./swarm-hub-runtime";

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

    // 19. parseContextMd: Grill synthesizeContext fidelity, Clarity Gate line, matrix fallback, and unrelated markdown rejection
    {
      const session = createInterviewSession("Auth Gateway Hardening");
      session.goal = "Harden auth gateway without breaking public API";
      session.nonGoals = ["No third-party auth SDK", "Do not rewrite token wire format"];
      session.preMortemRisks = [
        {
          failureMode: "Token replay under clock skew",
          likelihood: "medium",
          impact: "high",
          mitigation: "Enforce 30s leeway and jti nonce cache",
        },
      ];
      session.acceptanceCriteria = [
        {
          given: "Valid bearer token",
          when: "Gateway validates signature",
          then: "Returns 200 and preserves existing claims",
        },
      ];
      session.nodes = [
        {
          id: "n1",
          level: 1,
          category: "Boundary",
          question: "How should auth keys rotate?",
          decisionType: "type1",
          options: [
            { label: "Dual-key JWKS overlap", description: "Zero-downtime rotation", rationale: "Avoids token invalidation" },
            { label: "Single key swap", description: "Simpler", rationale: "Causes brief 401 spike" },
          ],
          recommendedIndex: 0,
          selectedOption: "Dual-key JWKS overlap",
          rationale: "Zero-downtime Type-1 contract",
        },
        {
          id: "n2",
          level: 2,
          category: "Logging",
          question: "Log level for rejected requests?",
          decisionType: "type2",
          options: [
            { label: "Structured warn", description: "Balanced", rationale: "Low noise" },
            { label: "Debug only", description: "Quiet", rationale: "Harder triage" },
          ],
          recommendedIndex: 0,
          selectedOption: "Structured warn",
          rationale: "Reversible observability setting",
        },
      ];
      const grillMd =
        synthesizeContext(session) +
        "\n- Clarity Gate: 92/100 (ready=true, unresolved_type1=0, depth=standard_tree)\n";
      const snapA = parseContextMd(grillMd, "/repo-a/CONTEXT.md");
      const snapB = parseContextMd(grillMd, "/repo-b/CONTEXT.md");
      check(
        "parseContextMd parses synthesizeContext output + Clarity Gate line with path-independent 16-hex contentHash",
        snapA !== null &&
          snapB !== null &&
          snapA.topic === "Auth Gateway Hardening" &&
          snapA.type1Count === 1 &&
          snapA.type2Count === 1 &&
          snapA.decisions[0].id === "D1" &&
          snapA.decisions[0].door === "type1" &&
          snapA.decisions[1].id === "D2" &&
          snapA.nonGoals.length === 2 &&
          snapA.preMortemCount === 1 &&
          snapA.gwtCount === 1 &&
          snapA.clarityScore === 92 &&
          snapA.clarityReady === true &&
          snapA.unresolvedType1 === 0 &&
          /^[0-9a-f]{16}$/.test(snapA.contentHash) &&
          snapA.contentHash === snapB.contentHash,
        JSON.stringify(snapA),
      );

      // Matrix fallback format (Expanded Mission Spec)
      const matrixMd = [
        "# CONTEXT — Matrix Contract",
        "## 2. Decision Matrix (`D1..Dn`)",
        "| ID | Door | Category | Selected Contract | Rationale |",
        "| --- | --- | --- | --- | --- |",
        "| D1 | type2 | Cache | LRU-32 | Reversible |",
        "| D2 | type1 | Security | O_NOFOLLOW | Irreversible |",
        "## 3. Non-Goals & Constraints",
        "- Never touch production secrets",
      ].join("\n");
      const matSnap = parseContextMd(matrixMd, "/x/CONTEXT.md");
      check(
        "parseContextMd parses Decision Matrix fallback and prioritizes type1 ahead of type2",
        matSnap !== null &&
          matSnap.type1Count === 1 &&
          matSnap.type2Count === 1 &&
          matSnap.decisions[0].id === "D2" &&
          matSnap.decisions[0].door === "type1" &&
          matSnap.nonGoals[0] === "Never touch production secrets",
        JSON.stringify(matSnap),
      );

      // Unrelated markdown returns null
      const unrelated = "# My README\n\n## Installation\n- Run `bun install`\n## Usage\n- Enjoy\n";
      check("parseContextMd returns null on unrelated markdown", parseContextMd(unrelated, "/x/README.md") === null);
    }

    // 20. Adversarial CONTEXT.md: <= 600 char cap across all 4 formatters, type1 priority, and ...+N marker
    {
      const decisionLines = Array.from({ length: 50 }, (_, i) => {
        const door = i % 5 === 0 ? "type1" : "type2";
        return `- **Cat${i} Design Choice** [D${i + 1}:${door}]: Choice-${i + 1}-${"c".repeat(60)} — selected for Q${i + 1}`;
      });
      const ngLines = Array.from({ length: 40 }, (_, i) => `- Non-Goal (Out of Scope): Never do bad thing #${i + 1} ${"n".repeat(70)}`);
      const advMd = [
        `# CONTEXT — ${"T".repeat(300)}`,
        "- Clarity Gate: 70/100 (ready=false, unresolved_type1=2, depth=deep_adversarial)",
        "## 1. ドメイン用語集 (Domain Glossary)",
        ...decisionLines,
        "## 4. 既知の制約と非目標 (Constraints & Non-Goals)",
        ...ngLines,
      ].join("\n");
      const parsed = parseContextMd(advMd, "/tmp/adv/CONTEXT.md")!;
      const snapTxt = formatContextSnapshot(parsed);
      const compTxt = contextCompactionGuidance(parsed);
      const remTxt = contextResumeReminder(parsed);
      const mastTxt = formatMastAlignmentBlock(parsed, makeSnapshot());
      const firstT1 = snapTxt.indexOf("[T1]");
      const firstT2 = snapTxt.indexOf("[T2]");
      check(
        "adversarial CONTEXT.md stays <= 600 chars across all formatters, prioritizes type1 first, and keeps ...+N",
        parsed !== null &&
          parsed.type1Count === 10 &&
          parsed.type2Count === 40 &&
          parsed.decisions.every((d) => d.door === "type1") &&
          snapTxt.length <= MAX_CONTEXT_SNAPSHOT_CHARS &&
          compTxt.length <= MAX_CONTEXT_SNAPSHOT_CHARS &&
          remTxt.length <= MAX_CONTEXT_SNAPSHOT_CHARS &&
          mastTxt.length <= MAX_CONTEXT_SNAPSHOT_CHARS &&
          firstT1 >= 0 &&
          (firstT2 === -1 || firstT1 < firstT2) &&
          /\.\.\.\+\d+/.test(snapTxt) &&
          /\.\.\.\+\d+/.test(compTxt) &&
          /\.\.\.\+\d+/.test(remTxt) &&
          /\.\.\.\+\d+/.test(mastTxt),
        `lens=${snapTxt.length}/${compTxt.length}/${remTxt.length}/${mastTxt.length}`,
      );
    }

    // 21. Linear-time ReDoS guard (< 50 ms on 128 KiB pathological markdown)
    {
      const evilLines: string[] = ["# CONTEXT — ReDoS Stress", "## 1. ドメイン用語集 (Domain Glossary)"];
      while (evilLines.join("\n").length < 120_000) {
        evilLines.push(`- **${"*".repeat(2200)} [D${"1".repeat(2200)}`);
        evilLines.push(`| ${"|".repeat(500)} [D99:type1`);
        evilLines.push(`- Non-Goal (${"(".repeat(1000)}`);
      }
      const payload = evilLines.join("\n").slice(0, 131_072);
      const t0 = performance.now();
      const res = parseContextMd(payload, "/tmp/redos/CONTEXT.md");
      const elapsedMs = performance.now() - t0;
      check(
        "parseContextMd processes 128 KiB pathological markdown in < 50 ms (linear-time ReDoS guard)",
        res !== null && elapsedMs < 50,
        `elapsedMs=${elapsedMs.toFixed(2)}`,
      );
    }

    // 22. Sanitization parity: soft hyphen (U+00AD), Variation Selectors (U+FE00..U+FE0F, U+E0100..U+E01EF), BiDi, Tags, ANSI
    {
      const dirtyExtras = "A\u00ADB\uFE00C\uFE0FD\u{E0100}E\u{E01EF}F\u202EG\u{E0041}H\x1b]8;;https://evil\x1b\\I\x1b]8;;\x1b\\";
      const cleanExtras = sanitizePromptData(dirtyExtras);
      check(
        "sanitizePromptData strips U+00AD soft hyphen and Variation Selectors (U+FE00..U+FE0F, U+E0100..U+E01EF)",
        cleanExtras === "ABCDEFGHI",
        JSON.stringify(cleanExtras),
      );

      const dirtyContextMd = [
        `# CONTEXT — Safe\u00ADTopic\uFE0F\u{E0100}\u202E\x1b[31m`,
        "## 1. ドメイン用語集 (Domain Glossary)",
        `- **Auth Design Choice** [D1:type1]: Keep\u00ADToken\uFE0F\x1b]0;pwn\x07 — selected for Q1`,
        "## 4. 既知の制約と非目標 (Constraints & Non-Goals)",
        `- Non-Goal (Out of Scope): No\u{E01EF}Leak\u{E0069}\x1bP1$r\x1b\\`,
      ].join("\n");
      const snap = parseContextMd(dirtyContextMd, "/tmp/dirty/CONTEXT.md")!;
      const allOut = [
        formatContextSnapshot(snap),
        contextCompactionGuidance(snap),
        contextResumeReminder(snap),
        formatMastAlignmentBlock(snap, null),
      ].join("\n");
      check(
        "CONTEXT.md parse and formatters strip U+00AD, Variation Selectors, BiDi, Tags, and ANSI escapes",
        snap.topic === "SafeTopic" &&
          snap.decisions[0].choice === "KeepToken" &&
          snap.nonGoals[0] === "NoLeak" &&
          !/[\u00AD\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u202E\u{E0000}-\u{E007F}\x1b]/u.test(allOut),
        `topic=${JSON.stringify(snap.topic)} choice=${JSON.stringify(snap.decisions[0]?.choice)}`,
      );
    }

    // 23. KV-cache hygiene: zero VOLATILE_RE tokens, zero host absolute paths, NFC normalized, byte-identical determinism
    {
      const VOLATILE_RE =
        /\b(?:timestamp|session_id|random_nonce)\b|\$\(date\b[^)]*\)|\bdate\s+\+%|\b(?:uuidgen|mktemp)\b|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}|\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b|\$(?:RANDOM|SRANDOM|EPOCHSECONDS|BASHPID|\$)|\b(?:Date\.now|datetime\.now|time\.time)\s*\(|\bnew\s+Date\s*\(|\bgit\s+rev-parse\s+HEAD\b|\{\{\s*(?:date|timestamp|session_id|cwd)\s*\}\}|\/tmp\/(?!\*)/u;
      // NFD decomposed input ("e\u0301") should normalize to NFC ("\u00e9")
      const nfdMd = [
        "# CONTEXT — Cafe\u0301 Spec",
        "- Clarity Gate: 95/100 (ready=true, unresolved_type1=0, depth=fast_confirm)",
        "## 1. ドメイン用語集 (Domain Glossary)",
        "- **API Design Choice** [D1:type1]: Stable re\u0301sponse schema — selected for Q1",
        "## 4. 既知の制約と非目標 (Constraints & Non-Goals)",
        "- Non-Goal (Out of Scope): Avoid breaking clients",
      ].join("\n");
      const snap = parseContextMd(nfdMd, "/tmp/secret-host-dir/CONTEXT.md")!;
      const mission = makeSnapshot({ path: "/tmp/secret-mission-dir/@fix_plan.md" });
      const outputs1 = [
        formatContextSnapshot(snap),
        contextCompactionGuidance(snap),
        contextResumeReminder(snap),
        formatMastAlignmentBlock(snap, mission),
      ];
      const outputs2 = [
        formatContextSnapshot(snap),
        contextCompactionGuidance(snap),
        contextResumeReminder(snap),
        formatMastAlignmentBlock(snap, mission),
      ];
      const allClean = outputs1.every(
        (s) =>
          s === s.normalize("NFC") &&
          !VOLATILE_RE.test(s) &&
          !s.includes("/tmp/secret-host-dir") &&
          !s.includes("/tmp/secret-mission-dir"),
      );
      check(
        "CONTEXT.md formatters are NFC-normalized, free of VOLATILE_RE/host paths, and byte-identical across calls",
        allClean && JSON.stringify(outputs1) === JSON.stringify(outputs2) && outputs1[0].includes("Caf\u00e9"),
        outputs1[0],
      );
    }

    // 24. detectContext & readRegularFileTextNoFollow: O_NOFOLLOW, ancestor symlink, split UTF-8, oversize, no negative cache, LRU-32, ino/dev invalidation
    {
      const ctxMd = (topic: string, extra = "") =>
        [
          `# CONTEXT — ${topic}`,
          "## 1. ドメイン用語集 (Domain Glossary)",
          `- **Core Design Choice** [D1:type1]: Choice for ${topic} — selected for Q1`,
          "## 4. 既知の制約と非目標 (Constraints & Non-Goals)",
          "- Non-Goal (Out of Scope): Out of scope",
          extra,
        ].join("\n");

      // Symlinked leaf target refused
      const secretCtx = path.join(tmpRoot, "secret-context.md");
      fs.writeFileSync(secretCtx, ctxMd("SecretLeak"));
      const symLeafDir = path.join(tmpRoot, "sym-leaf-ctx");
      fs.mkdirSync(symLeafDir, { recursive: true });
      fs.symlinkSync(secretCtx, path.join(symLeafDir, "CONTEXT.md"));
      const refusedCtx = await detectContext(symLeafDir);
      const refusedRaw = await readRegularFileTextNoFollow(path.join(symLeafDir, "CONTEXT.md"));
      check(
        "detectContext and readRegularFileTextNoFollow refuse symlinked leaf target",
        refusedCtx === null && refusedRaw === null,
      );

      // Split multi-byte Japanese UTF-8 prefix read produces zero U+FFFD
      const utf8File = path.join(tmpRoot, "jp-utf8.txt");
      fs.writeFileSync(utf8File, "あいうえお日本語テスト".repeat(10), "utf8");
      // Each Japanese char is 3 bytes; cap at 10 bytes splits the 4th char mid-sequence
      const prefix10 = await readRegularFileTextNoFollow(utf8File, 10);
      check(
        "readRegularFileTextNoFollow handles split multi-byte UTF-8 boundary cleanly with zero U+FFFD",
        prefix10 === "あいう" && !prefix10.includes("\uFFFD"),
        JSON.stringify(prefix10),
      );

      // Symlinked ancestor directory allowed + no negative caching + oversize eviction
      const realCtxParent = path.join(tmpRoot, "real-ctx-ancestor");
      const realCtxNested = path.join(realCtxParent, "sub");
      fs.mkdirSync(realCtxNested, { recursive: true });
      const symCtxAncestor = path.join(tmpRoot, "sym-ctx-ancestor");
      fs.symlinkSync(realCtxParent, symCtxAncestor);
      const ctxCache = new Map<string, ContextCacheEntry>();

      const missCtx = await detectContext(path.join(symCtxAncestor, "sub"), { cache: ctxCache });
      check(
        "detectContext miss returns null without storing negative cache entry",
        missCtx === null && ctxCache.size === 0,
      );

      const realCtxFile = path.join(realCtxParent, "CONTEXT.md");
      fs.writeFileSync(realCtxFile, ctxMd("Anc-A"));
      const viaAnc = await detectContext(path.join(symCtxAncestor, "sub"), { cache: ctxCache });
      check(
        "detectContext permits symlinked ancestor and immediately discovers newly created CONTEXT.md",
        viaAnc !== null && viaAnc.topic === "Anc-A" && ctxCache.size === 1,
      );

      // Same-size & same-mtime atomic rename inode swap invalidates detectContext cache
      const origCtxStat = fs.statSync(realCtxFile);
      const swapCtxTmp = path.join(realCtxParent, "CONTEXT.md.tmp");
      fs.writeFileSync(swapCtxTmp, ctxMd("Anc-B"));
      fs.utimesSync(swapCtxTmp, origCtxStat.atime, origCtxStat.mtime);
      fs.renameSync(swapCtxTmp, realCtxFile);
      const afterCtxStat = fs.statSync(realCtxFile);
      const afterCtxSwap = await detectContext(path.join(symCtxAncestor, "sub"), { cache: ctxCache });
      check(
        "detectContext invalidates cache on same-size/same-mtime inode-swap rename",
        afterCtxStat.size === origCtxStat.size &&
          afterCtxStat.ino !== origCtxStat.ino &&
          afterCtxSwap !== null &&
          afterCtxSwap.topic === "Anc-B",
        `topic=${afterCtxSwap?.topic}`,
      );

      // Simulated dev mismatch invalidates both detectContext and detectMission cache
      const ctxCacheKey = [...ctxCache.keys()][0];
      const existingCtxEntry = ctxCache.get(ctxCacheKey)!;
      ctxCache.set(ctxCacheKey, { ...existingCtxEntry, dev: (existingCtxEntry.dev ?? 0) + 999999 });
      const afterDevMismatch = await detectContext(path.join(symCtxAncestor, "sub"), { cache: ctxCache });
      check(
        "detectContext invalidates cache on dev mismatch and refreshes dev",
        afterDevMismatch !== null &&
          afterDevMismatch !== existingCtxEntry.snapshot &&
          ctxCache.get(ctxCacheKey)?.dev === afterCtxStat.dev,
      );

      // Oversize CONTEXT.md returns null and evicts cached entry
      const oversizeRes = await detectContext(path.join(symCtxAncestor, "sub"), { cache: ctxCache, maxBytes: 16 });
      check(
        "detectContext returns null and evicts cache entry when file exceeds maxBytes",
        oversizeRes === null && !ctxCache.has(ctxCacheKey),
      );

      // LRU-32 eviction & MRU refresh for detectContext
      const lruCtxRoot = path.join(tmpRoot, "ctx-lru");
      const lruCache = new Map<string, ContextCacheEntry>();
      const ctxDirs: string[] = [];
      const ctxFiles: string[] = [];
      for (let i = 0; i <= MAX_CONTEXT_CACHE_ENTRIES; i++) {
        const d = path.join(lruCtxRoot, `c${String(i).padStart(2, "0")}`);
        fs.mkdirSync(d, { recursive: true });
        const f = path.join(d, "CONTEXT.md");
        fs.writeFileSync(f, ctxMd(`Topic-${i}`));
        ctxDirs.push(d);
        ctxFiles.push(f);
      }
      const c0 = await detectContext(ctxDirs[0], { cache: lruCache });
      for (let i = 1; i < MAX_CONTEXT_CACHE_ENTRIES; i++) {
        await detectContext(ctxDirs[i], { cache: lruCache });
      }
      const c0Hit = await detectContext(ctxDirs[0], { cache: lruCache });
      const c32 = await detectContext(ctxDirs[MAX_CONTEXT_CACHE_ENTRIES], { cache: lruCache });
      check(
        "detectContext enforces LRU-32 eviction and refreshes MRU order on hit",
        c0Hit === c0 &&
          c32?.topic === `Topic-${MAX_CONTEXT_CACHE_ENTRIES}` &&
          lruCache.size === MAX_CONTEXT_CACHE_ENTRIES &&
          !lruCache.has(ctxFiles[1]) &&
          lruCache.has(ctxFiles[0]) &&
          lruCache.has(ctxFiles[MAX_CONTEXT_CACHE_ENTRIES]),
        `size=${lruCache.size}`,
      );
    }

    // 25. swarm-hub-runtime integration: renderDashboardText, spec topic + deltaOnly + spec_drift, symlinked relay log refusal, dispatchSwarmMode Trap #4
    {
      const ctxSnap: ContextSnapshot = {
        path: "/tmp/private/CONTEXT.md",
        topic: "Mesh\u202E\x1b[31m Spec\x1b[0m",
        decisions: [
          { id: "D2", door: "type2", category: "UI", choice: "Compact view" },
          { id: "D1", door: "type1", category: "Security", choice: "O_NOFOLLOW\u00AD enforced" },
        ],
        type1Count: 1,
        type2Count: 1,
        nonGoals: ["No\x1b]0;pwn\x07 external daemons"],
        invariantsCount: 2,
        boundariesCount: 1,
        preMortemCount: 1,
        gwtCount: 2,
        clarityScore: 80,
        clarityReady: false,
        unresolvedType1: 1,
        contentHash: "0123456789abcdef",
      };
      const dash = renderDashboardText(
        {
          missionTitle: "Mission\x1b[31m X\x1b[0m",
          currentPhase: "Phase 1\u202E",
          totalTasks: 2,
          completedTasks: 1,
          tasks: [{ title: "Task\u00AD 1", completed: true, raw: "- [x] Task 1" }],
        },
        ["/wt/a\x1b]0;x\x07"],
        ctxSnap,
      );
      const t1Idx = dash.indexOf("D1[T1]");
      const t2Idx = dash.indexOf("D2[T2]");
      check(
        "renderDashboardText renders Spec Contract (CONTEXT.md), prioritizes T1, shows Clarity advisory, and sanitizes TUI output",
        dash.includes("Spec Contract (CONTEXT.md)") &&
          dash.includes("80/100 NOT-READY") &&
          dash.includes("WARN: 1 Type-1 unresolved") &&
          dash.includes("No external daemons") &&
          t1Idx > 0 &&
          t2Idx > t1Idx &&
          !/[\x1b\u202E\u00AD]/u.test(dash),
        dash,
      );

      // Mesh spec topic -> SharedExecutionState + deltaOnly + spec_ready + draft spec_drift -> verify_needed
      const meshDir = path.join(tmpRoot, "mesh-spec");
      fs.mkdirSync(meshDir, { recursive: true });
      const corrId = "c55-spec-test";
      const meshState: MeshRuntimeState = {
        globalMesh: new SubagentMesh(),
        globalCoordinator: new CoordinatorEngine(),
        globalStigmergy: new StigmergyBoard(),
        activeControllers: new Map<string, PeerHandoffController>(),
        activeStreams: new Map<string, BlackboardStream>([
          [corrId, new BlackboardStream({ basePath: meshDir, correlationId: corrId })],
        ]),
        activeSharedStates: new Map<string, SharedExecutionState>(),
      };

      const specPub = await executeMeshPublish(meshState, {
        topic: "spec",
        correlationId: corrId,
        sender: { id: "planner", role: "architect" },
        payload: {
          specHash: "abc123def4567890",
          clarityScore: 94,
          clarityReady: true,
          unresolvedType1: 0,
          type1DecisionIds: ["D1", "D3"],
          nonGoalCount: 2,
        },
      });
      const deltaRes = await executeMeshQuery(meshState, { correlationId: corrId, deltaOnly: true });
      const deltaState = (deltaRes.details as any).stateDelta;
      const specSignals = meshState.globalStigmergy.activeSignals();

      const driftPub = await executeMeshPublish(meshState, {
        topic: "draft",
        correlationId: corrId,
        sender: { id: "worker-1", role: "worker" },
        payload: {
          taskSlug: "impl",
          summary: "Implemented stale draft",
          filesModified: ["src/a.ts"],
          specHash: "stale00000000000",
        },
      });
      const afterDriftSignals = meshState.globalStigmergy.activeSignals();
      const verifyNeededDrift = afterDriftSignals.find(
        (s) => s.kind === "verify_needed" && typeof s.note === "string" && s.note.includes("spec_drift"),
      );
      check(
        "mesh spec topic populates SharedExecutionState + deltaOnly + spec_ready, and mismatched draft.specHash emits verify_needed + specDrift",
        specPub.details.published === true &&
          deltaState?.specHash === "abc123def4567890" &&
          deltaState?.clarityScore === 94 &&
          deltaState?.clarityReady === true &&
          Array.isArray(deltaState?.type1DecisionIds) &&
          deltaState.type1DecisionIds.join(",") === "D1,D3" &&
          deltaState?.nonGoalCount === 2 &&
          specSignals.some((s) => s.kind === "spec_ready") &&
          (driftPub.details as any).specDrift?.detected === true &&
          (driftPub.details as any).specDrift?.expectedSpecHash === "abc123def4567890" &&
          Boolean(verifyNeededDrift),
        JSON.stringify({ deltaState, specDrift: (driftPub.details as any).specDrift, verifyNeededDrift }),
      );

      // readRecentRelayEvents refuses symlinked events.log
      const relayDir = path.join(tmpRoot, "relay-sym");
      fs.mkdirSync(relayDir, { recursive: true });
      const realLog = path.join(tmpRoot, "real-events.log");
      fs.writeFileSync(realLog, `${Date.now()}\t[swarm-relay:init] repo=/tmp/r mission=m1\n`);
      fs.symlinkSync(realLog, path.join(relayDir, "events.log"));
      const relayEvs = readRecentRelayEvents(relayDir, "/tmp/r");
      check("readRecentRelayEvents refuses symlinked events.log (O_NOFOLLOW)", relayEvs.length === 0);

      // dispatchSwarmMode inserts CONTEXT.md pointer BEFORE Goal: (Trap #4)
      const swarmDir = path.join(tmpRoot, "swarm-dispatch-ctx");
      fs.mkdirSync(swarmDir, { recursive: true });
      fs.writeFileSync(
        path.join(swarmDir, "CONTEXT.md"),
        [
          "# CONTEXT — Dispatch Guard",
          "- Clarity Gate: 90/100 (ready=true, unresolved_type1=0)",
          "## 1. ドメイン用語集 (Domain Glossary)",
          "- **Core Design Choice** [D1:type1]: Keep Goal suffix intact — selected for Q1",
        ].join("\n"),
      );
      const sentMsgs: string[] = [];
      const mockPi: any = {
        sendUserMessage: async (text: string) => {
          sentMsgs.push(text);
        },
      };
      await runSwarmCommand(mockPi, "--auto inspect harness settings", {
        cwd: swarmDir,
        isIdle: () => true,
        ui: { notify: () => {} },
      } as any);
      check(
        "runSwarmCommand dispatchSwarmMode inserts CONTEXT.md alignment pointer BEFORE Goal: (preserving Trap #4 suffix)",
        sentMsgs.length === 1 &&
          sentMsgs[0].includes("Active CONTEXT.md [hash=") &&
          sentMsgs[0].indexOf("Active CONTEXT.md") < sentMsgs[0].indexOf("Goal:\n") &&
          sentMsgs[0].endsWith("Goal:\ninspect harness settings"),
        sentMsgs[0],
      );
    }

    // 26. C63 Lane P: FIFO (mkfifo) non-blocking refusal (< 200ms) across @fix_plan.md, CONTEXT.md, .pi/grill-session.json
    {
      const fifoRepo = path.join(tmpRoot, "fifo-repo");
      const fifoPiDir = path.join(fifoRepo, ".pi");
      fs.mkdirSync(fifoPiDir, { recursive: true });
      const planFifo = path.join(fifoRepo, "@fix_plan.md");
      const ctxFifo = path.join(fifoRepo, "CONTEXT.md");
      const grillFifo = path.join(fifoPiDir, "grill-session.json");
      const mk1 = spawnSync("mkfifo", [planFifo]);
      const mk2 = spawnSync("mkfifo", [ctxFifo]);
      const mk3 = spawnSync("mkfifo", [grillFifo]);
      check(
        "mkfifo creates named pipes for non-blocking test fixtures",
        mk1.status === 0 && mk2.status === 0 && mk3.status === 0,
      );
      const t0 = performance.now();
      const [mRes, cRes, gRes, rawRes] = await Promise.all([
        detectMission(fifoRepo),
        detectContext(fifoRepo),
        detectGrillSession(fifoRepo),
        readRegularFileTextNoFollow(ctxFifo),
      ]);
      const elapsedMs = performance.now() - t0;
      check(
        "FIFO named pipes at @fix_plan.md, CONTEXT.md, and .pi/grill-session.json fail closed in < 200ms without blocking",
        mRes === null && cRes === null && gRes === null && rawRes === null && elapsedMs < 200,
        `elapsedMs=${elapsedMs.toFixed(2)}`,
      );
    }

    // 27. C63 Lane P: intermediate .pi/ symlink refusal vs symlinked ancestor above cwd allowed + leaf symlink refusal
    {
      const makeGrillJson = (topic: string, rev = 2, choice = "Dual-key JWKS") => {
        const s = createInterviewSession(topic);
        s.status = "in_progress";
        s.nonGoals = ["No external daemon"];
        s.nodes = [
          {
            id: "n1",
            level: 1,
            category: "Security",
            question: "Key rotation?",
            decisionType: "type1",
            options: [{ label: choice, description: "Safe" }],
            recommendedIndex: 0,
            selectedOption: choice,
          },
        ];
        return serializeInterviewCheckpoint(s, { revision: rev, savedAt: "2026-12-01T00:00:00.000Z" });
      };

      const outsidePi = path.join(tmpRoot, "outside-pi");
      fs.mkdirSync(outsidePi, { recursive: true });
      fs.writeFileSync(path.join(outsidePi, "grill-session.json"), makeGrillJson("SecretPi"));

      const symPiRepo = path.join(tmpRoot, "sym-pi-repo");
      fs.mkdirSync(symPiRepo, { recursive: true });
      fs.symlinkSync(outsidePi, path.join(symPiRepo, ".pi"));
      const refusedSymPi = await detectGrillSession(symPiRepo);
      check("detectGrillSession refuses symlinked intermediate .pi/ directory", refusedSymPi === null);

      const symLeafRepo = path.join(tmpRoot, "sym-leaf-grill");
      fs.mkdirSync(path.join(symLeafRepo, ".pi"), { recursive: true });
      fs.symlinkSync(path.join(outsidePi, "grill-session.json"), path.join(symLeafRepo, ".pi", "grill-session.json"));
      const refusedLeaf = await detectGrillSession(symLeafRepo);
      check("detectGrillSession refuses symlinked .pi/grill-session.json leaf", refusedLeaf === null);

      const realAncRepo = path.join(tmpRoot, "real-anc-grill");
      const realAncSub = path.join(realAncRepo, "pkg", "sub");
      fs.mkdirSync(path.join(realAncRepo, ".pi"), { recursive: true });
      fs.mkdirSync(realAncSub, { recursive: true });
      fs.writeFileSync(path.join(realAncRepo, ".pi", "grill-session.json"), makeGrillJson("AncestorOK", 3));
      const symAncLink = path.join(tmpRoot, "sym-anc-grill-link");
      fs.symlinkSync(realAncRepo, symAncLink);
      const viaAnc = await detectGrillSession(path.join(symAncLink, "pkg", "sub"));
      check(
        "detectGrillSession allows symlinked ancestor above cwd while walking up to real .pi/grill-session.json",
        viaAnc !== null && viaAnc.topic === "AncestorOK" && viaAnc.revision === 3 && viaAnc.decisions[0]?.id === "D1",
        JSON.stringify(viaAnc),
      );
    }

    // 28. C63 Lane P: detectGrillSession zero negative cache, same-size/same-mtime inode-swap invalidation, dev mismatch, LRU-32
    {
      const grillPayload = (topic: string, choice: string) =>
        JSON.stringify({
          schemaVersion: 1,
          revision: 4,
          savedAt: "2026-12-01T00:00:00.000Z",
          compactionCount: 1,
          session: {
            id: "grill-fixed",
            topic,
            status: "completed",
            nodes: [{ id: "n1", level: 1, decisionType: "type1", category: "Arch", selectedOption: choice }],
            nonGoals: ["No shims"],
          },
        });

      const repo = path.join(tmpRoot, "grill-cache-repo");
      fs.mkdirSync(repo, { recursive: true });
      const cache = new Map<string, GrillCacheEntry>();
      const miss = await detectGrillSession(repo, { cache });
      check("detectGrillSession miss returns null without storing negative cache entry", miss === null && cache.size === 0);

      fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
      const gFile = path.join(repo, ".pi", "grill-session.json");
      fs.writeFileSync(gFile, grillPayload("Swap-A", "Choice-AAAA"));
      const snapA = await detectGrillSession(repo, { cache });
      const snapAHit = await detectGrillSession(repo, { cache });
      check(
        "detectGrillSession immediately discovers new checkpoint and caches snapshot",
        snapA !== null && snapA.topic === "Swap-A" && snapAHit === snapA && cache.size === 1,
      );

      // Same-size & same-mtime inode-swap atomic rename must invalidate cache
      const origStat = fs.statSync(gFile);
      const swapTmp = path.join(repo, ".pi", "grill-session.json.tmp");
      fs.writeFileSync(swapTmp, grillPayload("Swap-B", "Choice-BBBB"));
      fs.utimesSync(swapTmp, origStat.atime, origStat.mtime);
      fs.renameSync(swapTmp, gFile);
      const afterStat = fs.statSync(gFile);
      const snapB = await detectGrillSession(repo, { cache });
      check(
        "detectGrillSession invalidates cache on same-size/same-mtime inode-swap rename",
        afterStat.size === origStat.size &&
          afterStat.ino !== origStat.ino &&
          snapB !== null &&
          snapB.topic === "Swap-B" &&
          snapB.decisions[0]?.choice === "Choice-BBBB",
        `topic=${snapB?.topic}`,
      );

      // dev mismatch invalidation + oversize eviction
      const cKey = [...cache.keys()][0];
      const existing = cache.get(cKey)!;
      cache.set(cKey, { ...existing, dev: (existing.dev ?? 0) + 777777 });
      const afterDev = await detectGrillSession(repo, { cache });
      const oversized = await detectGrillSession(repo, { cache, maxBytes: 32 });
      check(
        "detectGrillSession invalidates on dev mismatch and evicts cache entry on oversize",
        afterDev !== null && afterDev !== existing.snapshot && oversized === null && !cache.has(cKey),
      );

      // LRU-32 eviction and MRU refresh
      const lruRoot = path.join(tmpRoot, "grill-lru");
      const lruCache = new Map<string, GrillCacheEntry>();
      const dirs: string[] = [];
      const files: string[] = [];
      for (let i = 0; i <= MAX_GRILL_CACHE_ENTRIES; i++) {
        const d = path.join(lruRoot, `g${String(i).padStart(2, "0")}`);
        fs.mkdirSync(path.join(d, ".pi"), { recursive: true });
        const f = path.join(d, ".pi", "grill-session.json");
        fs.writeFileSync(f, grillPayload(`Topic-${i}`, `Choice-${i}`));
        dirs.push(d);
        files.push(f);
      }
      const g0 = await detectGrillSession(dirs[0], { cache: lruCache });
      for (let i = 1; i < MAX_GRILL_CACHE_ENTRIES; i++) await detectGrillSession(dirs[i], { cache: lruCache });
      const g0Hit = await detectGrillSession(dirs[0], { cache: lruCache });
      const g32 = await detectGrillSession(dirs[MAX_GRILL_CACHE_ENTRIES], { cache: lruCache });
      check(
        "detectGrillSession enforces LRU-32 eviction and refreshes MRU order on hit",
        g0Hit === g0 &&
          g32?.topic === `Topic-${MAX_GRILL_CACHE_ENTRIES}` &&
          lruCache.size === MAX_GRILL_CACHE_ENTRIES &&
          !lruCache.has(files[1]) &&
          lruCache.has(files[0]) &&
          lruCache.has(files[MAX_GRILL_CACHE_ENTRIES]),
        `size=${lruCache.size}`,
      );
    }

    // 29. C63 Lane P: fail-closed malformed / adversarial .pi/grill-session.json (prototype pollution, oversize, schemaVersion, 500+ nodes, sanitization)
    {
      const protoPayload =
        '{"__proto__":{"pollutedC63":true},"constructor":{"prototype":{"pollutedC63b":true}},"schemaVersion":1,"revision":5,' +
        '"session":{"__proto__":{"pollutedC63c":true},"id":"s1","status":"in_progress","topic":"Safe\\u00ADTopic\\u202E\\u001b[31m",' +
        '"nodes":[' +
        '{"__proto__":{"pollutedC63d":true},"id":"n1","level":1,"decisionType":"type1","category":"Auth\\uFE0F","selectedOption":"Use\\u200B OAuth\\u001b]0;pwn\\u0007"},' +
        '{"id":"n2","level":1,"decisionType":"type1","category":"SkipPruned","selectedOption":"PrunedChoice","pruned":true},' +
        '{"id":"n3","level":1,"decisionType":"type1","category":"Unanswered","selectedOption":"   "}' +
        '],"nonGoals":["No\\u202E Leaks\\u001b[32m"]}}';
      const parsedProto = parseGrillSessionCheckpoint(protoPayload, "/tmp/proto/.pi/grill-session.json");
      const protoUntouched =
        !("pollutedC63" in ({} as any)) &&
        !("pollutedC63b" in ({} as any)) &&
        !("pollutedC63c" in ({} as any)) &&
        !("pollutedC63d" in ({} as any));
      check(
        "parseGrillSessionCheckpoint prevents prototype pollution, skips pruned/unanswered nodes, and sanitizes ANSI/BiDi/invisible chars",
        protoUntouched &&
          parsedProto !== null &&
          parsedProto.topic === "SafeTopic" &&
          parsedProto.decisions.length === 1 &&
          parsedProto.decisions[0].id === "D1" &&
          parsedProto.decisions[0].choice === "Use OAuth" &&
          parsedProto.unresolvedType1 === 1 &&
          parsedProto.nonGoals[0] === "No Leaks",
        JSON.stringify(parsedProto),
      );

      // Fail closed on wrong schemaVersion, non-plain root, truncated/malformed JSON, oversized payload
      const badSchema = parseGrillSessionCheckpoint(JSON.stringify({ schemaVersion: 2, session: { status: "completed", topic: "X", nodes: [] } }));
      const badRoot = parseGrillSessionCheckpoint("[1,2,3]");
      const truncated = parseGrillSessionCheckpoint('{"schemaVersion":1,"session":{"status":"in_progress","topic":"Cut');
      const huge = JSON.stringify({
        schemaVersion: 1,
        session: { status: "completed", topic: "T", nodes: [{ id: "n1", level: 1, selectedOption: "x".repeat(MAX_GRILL_SESSION_BYTES + 1024) }] },
      });
      const hugeRes = parseGrillSessionCheckpoint(huge);
      check(
        "parseGrillSessionCheckpoint fails closed on schemaVersion!==1, non-plain JSON, truncated JSON, and >MAX_GRILL_SESSION_BYTES",
        badSchema === null && badRoot === null && truncated === null && hugeRes === null,
      );

      // 500 nodes capped to MAX_GRILL_NODES (256)
      const manyNodes = Array.from({ length: 500 }, (_, i) => ({
        id: `n${i + 1}`,
        level: i % 2 === 0 ? 1 : 2,
        decisionType: i % 2 === 0 ? "type1" : "type2",
        category: "C",
        selectedOption: `Opt-${i + 1}`,
      }));
      const capped500 = parseGrillSessionCheckpoint(
        JSON.stringify({ schemaVersion: 1, revision: 1, session: { status: "completed", topic: "Many", nodes: manyNodes } }),
      );
      check(
        "parseGrillSessionCheckpoint caps scanned nodes at MAX_GRILL_NODES (256)",
        capped500 !== null &&
          capped500.decisions.length === MAX_GRILL_NODES &&
          capped500.type1Count + capped500.type2Count === MAX_GRILL_NODES,
        `len=${capped500?.decisions.length}`,
      );
    }

    // 30. C63 Lane P: Unified 3-source merge, drift states, 50+ decision overflow, Non-Goals >=35% survival, mission blockedIds, badges
    {
      const ctxMd = [
        "# CONTEXT — Payment Core",
        "- Clarity Gate: 88/100 (ready=true, unresolved_type1=0)",
        "## 1. ドメイン用語集 (Domain Glossary)",
        "- **Ledger Design Choice** [D1:type1]: Single-entry log — selected for Q1",
        "- **Logs Design Choice** [D2:type2]: JSON stdout — selected for Q2",
        "## 4. 既知の制約と非目標 (Constraints & Non-Goals)",
        "- Non-Goal (Out of Scope): Never store raw PAN",
      ].join("\n");
      const ctxSnap = parseContextMd(ctxMd, "/repo/CONTEXT.md")!;

      const grillAhead = parseGrillSessionCheckpoint(
        JSON.stringify({
          schemaVersion: 1,
          revision: 7,
          session: {
            id: "g-7",
            topic: "Payment Core",
            status: "completed",
            clarity: { score: 94, readyForExecution: true, unresolvedType1Count: 0 },
            nodes: [
              { id: "n1", level: 1, decisionType: "type1", category: "Ledger", selectedOption: "Double-entry immutable ledger" },
              { id: "n2", level: 2, decisionType: "type2", category: "Logs", selectedOption: "JSON stdout" },
              { id: "n3", level: 1, decisionType: "type1", category: "Idempotency", selectedOption: "24h UUID key" },
            ],
            nonGoals: ["Never store raw PAN", "No cross-region sync writes"],
          },
        }),
        "/repo/.pi/grill-session.json",
      )!;
      const blockedMission = makeSnapshot({
        slug: "pay-core",
        tasks: { total: 6, done: 2, inProgress: 1, blocked: 2, pending: 1, next: ["T3", "T4"], blockedIds: ["BLK-1", "BLK-2"] },
      });

      const merged = mergeSpecAnchor(ctxSnap, grillAhead, blockedMission)!;
      const guidance = unifiedCompactionGuidance(merged);
      const reminder = unifiedResumeReminder(merged);
      check(
        "mergeSpecAnchor merges 3 sources with Grill T1 precedence, detects grill-ahead drift + unsyncedType1Count=2, and emits [grill-rev=7; UNSYNCED-CONTEXT]",
        merged !== null &&
          merged.sources.join("+") === "CONTEXT.md+.pi/grill-session.json+@fix_plan.md" &&
          merged.drift === "grill-ahead" &&
          merged.unsyncedType1Count === 2 &&
          merged.decisions[0].id === "D1" &&
          merged.decisions[0].choice === "Double-entry immutable ledger" &&
          merged.decisions[1].id === "D3" &&
          merged.decisions[1].door === "type1" &&
          merged.decisions[2].id === "D2" &&
          merged.decisions[2].door === "type2" &&
          merged.nonGoals.length === 2 &&
          guidance.length <= MAX_UNIFIED_ANCHOR_CHARS &&
          guidance.includes("[grill-rev=7; UNSYNCED-CONTEXT]") &&
          guidance.includes("Non-Goals:") &&
          guidance.includes("BLK-1") &&
          reminder.length <= MAX_CONTEXT_SNAPSHOT_CHARS &&
          reminder.includes("[grill-rev=7; UNSYNCED-CONTEXT]") &&
          reminder.includes("BLK-1"),
        `drift=${merged?.drift} unsynced=${merged?.unsyncedType1Count}\n${guidance}\n---\n${reminder}`,
      );

      // Verify all remaining drift states: none, grill-in-progress, context-only (cancelled Grill ignored), mission-only, and null
      const syncedGrill = parseGrillSessionCheckpoint(
        JSON.stringify({
          schemaVersion: 1,
          revision: 3,
          session: {
            status: "completed",
            topic: "Payment Core",
            nodes: [{ id: "n1", level: 1, decisionType: "type1", category: "Ledger", selectedOption: "Single-entry log" }],
            nonGoals: ["Never store raw PAN"],
          },
        }),
      )!;
      const inProgGrill = parseGrillSessionCheckpoint(
        JSON.stringify({
          schemaVersion: 1,
          revision: 4,
          session: {
            status: "in_progress",
            topic: "Payment Core",
            nodes: [{ id: "n1", level: 1, decisionType: "type1", category: "Ledger", selectedOption: "Single-entry log" }],
            nonGoals: ["Never store raw PAN"],
          },
        }),
      )!;
      const cancelledGrill = parseGrillSessionCheckpoint(
        JSON.stringify({
          schemaVersion: 1,
          revision: 9,
          session: { status: "cancelled", topic: "Aborted", nodes: [{ id: "n1", level: 1, selectedOption: "Bad" }] },
        }),
      )!;
      const aNone = mergeSpecAnchor(ctxSnap, syncedGrill, null)!;
      const aInProg = mergeSpecAnchor(ctxSnap, inProgGrill, null)!;
      const aCtxOnly = mergeSpecAnchor(ctxSnap, cancelledGrill, null)!;
      const aMissionOnly = mergeSpecAnchor(null, cancelledGrill, makeSnapshot({ gateReady: true }))!;
      const aEmpty = mergeSpecAnchor(null, cancelledGrill, null);
      const gateRem = unifiedResumeReminder(aMissionOnly);
      check(
        "mergeSpecAnchor classifies none, grill-in-progress, context-only (ignoring cancelled Grill), mission-only, and null",
        aNone.drift === "none" &&
          aInProg.drift === "grill-in-progress" &&
          aCtxOnly.drift === "context-only" &&
          aCtxOnly.sources.join("+") === "CONTEXT.md" &&
          aMissionOnly.drift === "mission-only" &&
          aEmpty === null &&
          gateRem.includes("gate-ready"),
      );

      // 50+ decisions overflow: T1 ahead of T2, ...+N elision, Non-Goals survive with >=35% floor, <= cap
      const overflowNodes = Array.from({ length: 60 }, (_, i) => ({
        id: `n${i + 1}`,
        level: i < 10 ? 1 : 2,
        decisionType: i < 10 ? "type1" : "type2",
        category: `Cat${i}`,
        selectedOption: `LongDecisionChoice-${i + 1}-${"z".repeat(50)}`,
      }));
      const overflowGrill = parseGrillSessionCheckpoint(
        JSON.stringify({
          schemaVersion: 1,
          revision: 12,
          session: {
            status: "completed",
            topic: "Overflow Spec " + "X".repeat(120),
            nodes: overflowNodes,
            nonGoals: ["Never break backwards wire compatibility", "Never add third-party runtime deps"],
          },
        }),
      )!;
      const overflowAnchor = mergeSpecAnchor(null, overflowGrill, blockedMission)!;
      const overGuid = unifiedCompactionGuidance(overflowAnchor);
      const overRem = unifiedResumeReminder(overflowAnchor);
      const t1Pos = overGuid.indexOf("[T1]");
      const t2Pos = overGuid.indexOf("[T2]");
      check(
        "50+ decision overflow preserves T1 first, elides with ...+N, keeps Non-Goals intact, and enforces <= 900 / <= 600 caps",
        overGuid.length <= MAX_UNIFIED_ANCHOR_CHARS &&
          overRem.length <= MAX_CONTEXT_SNAPSHOT_CHARS &&
          t1Pos > 0 &&
          (t2Pos === -1 || t1Pos < t2Pos) &&
          /\.\.\.\+\d+/.test(overGuid) &&
          /\.\.\.\+\d+/.test(overRem) &&
          overGuid.includes("Non-Goals:") &&
          overGuid.includes("Never break backwards") &&
          overRem.includes("Non-Goals:") &&
          overGuid.includes("BLK-1"),
        `guidLen=${overGuid.length} remLen=${overRem.length}`,
      );

      // End-to-end detectUnifiedSpecAnchor from disk
      const uniRepo = path.join(tmpRoot, "unified-disk-repo");
      fs.mkdirSync(path.join(uniRepo, ".pi"), { recursive: true });
      fs.writeFileSync(path.join(uniRepo, "CONTEXT.md"), ctxMd);
      fs.writeFileSync(path.join(uniRepo, "@fix_plan.md"), fixPlanContent("uni-mission"));
      fs.writeFileSync(
        path.join(uniRepo, ".pi", "grill-session.json"),
        JSON.stringify({
          schemaVersion: 1,
          revision: 2,
          session: {
            status: "in_progress",
            topic: "Payment Core",
            nodes: [{ id: "n1", level: 1, decisionType: "type1", category: "Ledger", selectedOption: "Event sourced" }],
            nonGoals: ["Never store raw PAN"],
          },
        }),
      );
      const detectedUni = await detectUnifiedSpecAnchor(uniRepo);
      check(
        "detectUnifiedSpecAnchor reads all 3 disk sources in parallel and returns unified anchor",
        detectedUni !== null &&
          detectedUni.sources.length === 3 &&
          detectedUni.drift === "grill-ahead" &&
          detectedUni.mission?.slug === "uni-mission",
      );
    }

    // 31. C63 Lane P: KV-cache neutrality, RFC 8785 canonical specHash determinism (paths/key-order/timestamps/NFD-vs-NFC), and no-op guard
    {
      const VOLATILE_RE =
        /\b(?:timestamp|session_id|random_nonce)\b|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}|\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b|\/tmp\/(?!\*)/u;
      const nfdCtx = parseContextMd(
        [
          "# CONTEXT — Cafe\u0301 Engine",
          "## 1. ドメイン用語集 (Domain Glossary)",
          "- **API Design Choice** [D1:type1]: Re\u0301sponse v1 — selected for Q1",
          "## 4. 既知の制約と非目標 (Constraints & Non-Goals)",
          "- Non-Goal (Out of Scope): Avoid re\u0301writes",
        ].join("\n"),
        "/tmp/host-alpha/CONTEXT.md",
      )!;
      const nfcCtx = parseContextMd(
        [
          "# CONTEXT — Caf\u00e9 Engine",
          "## 1. ドメイン用語集 (Domain Glossary)",
          "- **API Design Choice** [D1:type1]: R\u00e9sponse v1 — selected for Q1",
          "## 4. 既知の制約と非目標 (Constraints & Non-Goals)",
          "- Non-Goal (Out of Scope): Avoid r\u00e9writes",
        ].join("\n"),
        "/tmp/host-beta/nested/CONTEXT.md",
      )!;

      // Different JSON key order, different savedAt/updatedAt/compactionCount/id, NFD vs NFC
      const grillJsonA =
        '{"savedAt":"2026-01-01T00:00:00Z","compactionCount":1,"revision":3,"schemaVersion":1,' +
        '"session":{"updatedAt":"2026-01-01T00:00:00Z","id":"sess-aaa","nonGoals":["Avoid re\\u0301writes"],' +
        '"nodes":[{"selectedOption":"Re\\u0301sponse v1","category":"API","decisionType":"type1","level":1,"id":"n1"}],' +
        '"topic":"Cafe\\u0301 Engine","status":"completed"}}';
      const grillJsonB =
        '{"schemaVersion":1,"revision":3,"compactionCount":99,"savedAt":"2099-12-31T23:59:59Z",' +
        '"session":{"status":"completed","topic":"Caf\\u00e9 Engine","id":"sess-zzz-999","updatedAt":"2099-12-31T23:59:59Z",' +
        '"nodes":[{"id":"n1","level":1,"decisionType":"type1","category":"API","selectedOption":"R\\u00e9sponse v1"}],' +
        '"nonGoals":["Avoid r\\u00e9writes"]}}';
      const gA = parseGrillSessionCheckpoint(grillJsonA, "/tmp/host-alpha/.pi/grill-session.json")!;
      const gB = parseGrillSessionCheckpoint(grillJsonB, "/tmp/host-beta/.pi/grill-session.json")!;
      const mA = makeSnapshot({ path: "/tmp/host-alpha/@fix_plan.md" });
      const mB = makeSnapshot({ path: "/tmp/host-beta/@fix_plan.md" });

      const anchorA = mergeSpecAnchor(nfdCtx, gA, mA)!;
      const anchorB = mergeSpecAnchor(nfcCtx, gB, mB)!;
      const guidA = unifiedCompactionGuidance(anchorA);
      const guidB = unifiedCompactionGuidance(anchorB);
      const remA = unifiedResumeReminder(anchorA);
      const remB = unifiedResumeReminder(anchorB);
      const noopGuid = unifiedCompactionGuidance(anchorA, { previousSpecHash: anchorA.specHash });
      const changedGuid = unifiedCompactionGuidance(anchorA, { previousSpecHash: "0000000000000000" });

      check(
        "RFC 8785 specHash & unified anchors are byte-identical across paths, key-order, timestamps, compactionCount, and NFD/NFC, with working no-op guard",
        /^[0-9a-f]{16}$/.test(anchorA.specHash) &&
          nfdCtx.contentHash === nfcCtx.contentHash &&
          gA.contentHash === gB.contentHash &&
          anchorA.specHash === anchorB.specHash &&
          guidA === guidB &&
          remA === remB &&
          guidA === guidA.normalize("NFC") &&
          remA === remA.normalize("NFC") &&
          !VOLATILE_RE.test(guidA) &&
          !VOLATILE_RE.test(remA) &&
          !guidA.includes("/tmp/host-") &&
          !remA.includes("/tmp/host-") &&
          noopGuid === "" &&
          changedGuid === guidA,
        `hashA=${anchorA.specHash} hashB=${anchorB.specHash} noopLen=${noopGuid.length}`,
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
