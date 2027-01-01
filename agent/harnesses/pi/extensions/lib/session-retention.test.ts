/**
 * lib/session-retention.ts のテスト。`bun test` の単一ファイル実行で動く PASS/FAIL カウンタ形式。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_SESSION_RETENTION_DAYS, pruneSessions, resolveRetentionDays, sessionProjectDirName } from "./session-retention";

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

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 23);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "session-retention-"));
const project = path.join(root, "-tmp-project");
fs.mkdirSync(project, { recursive: true });

function addSession(name: string, ageDays: number, bodyBytes = 100) {
  const file = path.join(project, `${name}.jsonl`);
  fs.writeFileSync(file, "x".repeat(bodyBytes));
  const sidecar = path.join(project, name);
  fs.mkdirSync(sidecar, { recursive: true });
  fs.writeFileSync(path.join(sidecar, "RedTests.jsonl"), "y".repeat(50));
  const lock = path.join(project, `.${name}.jsonl.lock.os`);
  fs.writeFileSync(lock, "");
  const t = new Date(NOW - ageDays * DAY);
  for (const p of [file, sidecar, path.join(sidecar, "RedTests.jsonl"), lock]) fs.utimesSync(p, t, t);
}

check("project dir: home-relative path", sessionProjectDirName("/home/u/go/src/x", "/home/u") === "-go-src-x");
check("project dir: outside home uses the absolute path", sessionProjectDirName("/tmp", "/home/u") === "-tmp");

try {
  addSession("2026-10-01_old", 40);
  addSession("2026-11-20_recent", 3);

  const dry = pruneSessions(root, { olderThanMs: 30 * DAY, now: NOW });
  check("dry run finds the old session", dry.targets.length === 1);
  check("dry run names the session", dry.targets[0]?.session === "2026-10-01_old.jsonl");
  check("dry run reports both jsonl and sidecar bytes", dry.freedBytes === 100 + 50);
  check("dry run keeps the file", fs.existsSync(path.join(project, "2026-10-01_old.jsonl")));
  check("dry run does not claim to be applied", dry.applied === false);

  const scoped = pruneSessions(root, { olderThanMs: 30 * DAY, now: NOW, projectDir: "-missing" });
  check("unknown project scope targets nothing", scoped.targets.length === 0);

  const applied = pruneSessions(root, { olderThanMs: 30 * DAY, now: NOW, apply: true });
  check("apply reports the target", applied.applied === true && applied.targets.length === 1);
  check("apply removes the jsonl", !fs.existsSync(path.join(project, "2026-10-01_old.jsonl")));
  check("apply removes the sidecar dir", !fs.existsSync(path.join(project, "2026-10-01_old")));
  check("apply removes the stale lock", !fs.existsSync(path.join(project, ".2026-10-01_old.jsonl.lock.os")));
  check("apply keeps the recent session", fs.existsSync(path.join(project, "2026-11-20_recent.jsonl")));

  // Traversal & invalid projectDir validation
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), "session-retention-outside-"));
  try {
    addSession("2026-09-10_keep", 50);
    const outsideDir = path.join(outsideRoot, "escape-proj");
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideJsonl = path.join(outsideDir, "2026-09-01_outside.jsonl");
    fs.writeFileSync(outsideJsonl, "z".repeat(80));
    const oldTime = new Date(NOW - 50 * DAY);
    fs.utimesSync(outsideJsonl, oldTime, oldTime);

    const relEscape = path.relative(root, outsideDir);
    for (const bad of ["", ".", "..", relEscape, "a/b", "a\\b", "/tmp", "-tmp-project\0evil"]) {
      const r = pruneSessions(root, { olderThanMs: 30 * DAY, now: NOW, projectDir: bad, apply: true });
      check(`rejects invalid projectDir ${JSON.stringify(bad)}`, r.targets.length === 0 && r.freedBytes === 0 && r.applied === true);
    }
    check("invalid projectDir did not delete outside session", fs.existsSync(outsideJsonl));
    check("empty projectDir did not scan and delete valid project session", fs.existsSync(path.join(project, "2026-09-10_keep.jsonl")));

    // Non-directory projectDir (regular file)
    const fileAsProj = path.join(root, "-not-a-dir");
    fs.writeFileSync(fileAsProj, "plain");
    const nonDirRes = pruneSessions(root, { olderThanMs: 30 * DAY, now: NOW, projectDir: "-not-a-dir", apply: true });
    check("rejects regular file as projectDir", nonDirRes.targets.length === 0 && nonDirRes.freedBytes === 0);

    // Symlinked projectDir (both scoped and unscoped must skip)
    const symProj = path.join(root, "-symlink-proj");
    fs.symlinkSync(outsideDir, symProj);
    const symScoped = pruneSessions(root, { olderThanMs: 30 * DAY, now: NOW, projectDir: "-symlink-proj", apply: true });
    check("scoped symlinked projectDir returns empty", symScoped.targets.length === 0 && symScoped.freedBytes === 0);
    check("scoped symlinked projectDir preserves outside target", fs.existsSync(outsideJsonl));

    // Symlinked jsonl, sidecar dir, and lock file inside real project
    const symJsonl = path.join(project, "2026-09-05_sym.jsonl");
    fs.symlinkSync(outsideJsonl, symJsonl);

    const extSidecar = path.join(outsideRoot, "sidecar-target");
    fs.mkdirSync(extSidecar, { recursive: true });
    const extSidecarFile = path.join(extSidecar, "keep.txt");
    fs.writeFileSync(extSidecarFile, "s".repeat(40));
    const extLock = path.join(outsideRoot, "lock-target");
    fs.writeFileSync(extLock, "lock");

    const realWithSymExtras = path.join(project, "2026-09-06_real.jsonl");
    fs.writeFileSync(realWithSymExtras, "r".repeat(120));
    fs.utimesSync(realWithSymExtras, oldTime, oldTime);
    fs.symlinkSync(extSidecar, path.join(project, "2026-09-06_real"));
    fs.symlinkSync(extLock, path.join(project, ".2026-09-06_real.jsonl.lock.os"));

    const symEntryDry = pruneSessions(root, { olderThanMs: 30 * DAY, now: NOW, projectDir: "-tmp-project" });
    const realTarget = symEntryDry.targets.find((t) => t.session === "2026-09-06_real.jsonl");
    check("symlinked jsonl is skipped", !symEntryDry.targets.some((t) => t.session === "2026-09-05_sym.jsonl"));
    check("symlinked sidecar and lock are excluded from bytes and paths", realTarget !== undefined && realTarget.bytes === 120 && realTarget.paths.length === 1);

    const symApply = pruneSessions(root, { olderThanMs: 30 * DAY, now: NOW, apply: true });
    check("unscoped apply removes only real old sessions", symApply.targets.every((t) => !t.session.includes("_sym")) && !fs.existsSync(realWithSymExtras));
    check("symlinked outside jsonl survives unscoped apply", fs.existsSync(outsideJsonl));
    check("symlinked sidecar target survives apply", fs.existsSync(extSidecarFile));
    check("symlinked lock target survives apply", fs.existsSync(extLock));

    // Symlinked root (like /tmp -> /private/tmp): realpathSync on both root and candidate allows valid child
    const realRoot = path.join(outsideRoot, "real-root");
    const realProj = path.join(realRoot, "-valid-proj");
    fs.mkdirSync(realProj, { recursive: true });
    const realJsonl = path.join(realProj, "2026-09-01_valid.jsonl");
    fs.writeFileSync(realJsonl, "v".repeat(60));
    fs.utimesSync(realJsonl, oldTime, oldTime);
    const linkRoot = path.join(outsideRoot, "link-root");
    fs.symlinkSync(realRoot, linkRoot);
    const linkRootRes = pruneSessions(linkRoot, { olderThanMs: 30 * DAY, now: NOW, projectDir: "-valid-proj" });
    check("symlinked root ancestor still resolves valid child projectDir", linkRootRes.targets.length === 1 && linkRootRes.freedBytes === 60);
  } finally {
    try { fs.rmSync(outsideRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}

// PI_SESSION_RETENTION_DAYS parsing: unset/invalid fall back to the default, 0/off disable.
{
  const d = DEFAULT_SESSION_RETENTION_DAYS;
  check("retention days: default is 30", d === 30);
  check("retention days: unset -> default", resolveRetentionDays(undefined) === d);
  check("retention days: blank -> default", resolveRetentionDays("   ") === d);
  check("retention days: 0 disables", resolveRetentionDays("0") === 0);
  check("retention days: off disables", resolveRetentionDays("OFF") === 0);
  check("retention days: numeric", resolveRetentionDays("14") === 14);
  check("retention days: floors fractions", resolveRetentionDays("7.9") === 7);
  check("retention days: invalid -> default", resolveRetentionDays("abc") === d);
  check("retention days: negative -> default", resolveRetentionDays("-3") === d);
}

// Cycle 42 Lane C: hybrid quota (high/low watermark + maxSessionsPerProject), pins, live PID locks, orphan locks, bottom-up unlink
{
  const qRoot = fs.mkdtempSync(path.join(os.tmpdir(), "session-retention-quota-"));
  const qProj = path.join(qRoot, "-tmp-quota");
  const qOutside = fs.mkdtempSync(path.join(os.tmpdir(), "session-retention-qoutside-"));
  fs.mkdirSync(qProj, { recursive: true });

  const makeSession = (
    name: string,
    ageDays: number,
    bytes: number,
    opts?: { lockContent?: string; sidecarNested?: boolean; pinExt?: boolean; pinInside?: boolean },
  ) => {
    const file = path.join(qProj, `${name}.jsonl`);
    fs.writeFileSync(file, "q".repeat(bytes));
    const t = new Date(NOW - ageDays * DAY);
    fs.utimesSync(file, t, t);

    if (opts?.sidecarNested) {
      const sidecar = path.join(qProj, name);
      const nested = path.join(sidecar, "sub", "deep");
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(nested, "trace.log"), "d".repeat(20));
      fs.utimesSync(path.join(nested, "trace.log"), t, t);
      fs.utimesSync(sidecar, t, t);
    }
    if (opts?.lockContent !== undefined) {
      const lock = path.join(qProj, `.${name}.jsonl.lock.os`);
      fs.writeFileSync(lock, opts.lockContent);
      fs.utimesSync(lock, t, t);
    }
    if (opts?.pinExt) {
      fs.writeFileSync(path.join(qProj, `${name}.jsonl.pinned`), "1");
    }
    if (opts?.pinInside) {
      const sidecar = path.join(qProj, name);
      fs.mkdirSync(sidecar, { recursive: true });
      fs.writeFileSync(path.join(sidecar, ".pinned"), "1");
    }
    return file;
  };

  try {
    // 1. High/low watermark hysteresis + pin/active/live-PID lock protection
    makeSession("s1_pinned_sidecar", 45, 300, { pinExt: true });
    makeSession("s2_pinned_opt", 20, 300);
    makeSession("s3_active_file", 18, 300);
    makeSession("s4_live_lock", 16, 300, { lockContent: `${process.pid}\n` });
    makeSession("s5_dead_lock", 14, 300, { lockContent: "999999999" });
    makeSession("s6_malformed_lock", 12, 300, { lockContent: "not-a-pid" });
    makeSession("s7_newest", 2, 300);

    // Total = 7 * 300 + lock bytes (9 + 9 = 18 -> wait s4 lock is ~6 bytes, s5 lock is 9, s6 lock is 9 => 2100 + 24 = 2124 bytes)
    // Hysteresis: highWatermarkBytes = 3000 (> 2124) should evict 0 sessions even if lowWatermarkBytes = 500
    const underHigh = pruneSessions(qRoot, {
      olderThanMs: 30 * DAY,
      now: NOW,
      highWatermarkBytes: 3000,
      lowWatermarkBytes: 500,
      pinnedSessions: ["s2_pinned_opt"],
      activeSessionFile: path.join(qProj, "s3_active_file.jsonl"),
      apply: false,
    });
    check("quota hysteresis skips eviction when total <= highWatermarkBytes", underHigh.targets.length === 0);
    check("TTL skippedPinned counts s1_pinned_sidecar", underHigh.skippedPinned === 1);

    // Trigger quota eviction: highWatermarkBytes = 1900, lowWatermarkBytes = 1550
    // Oldest unprotected are s5_dead_lock (309 bytes) -> 2124 - 309 = 1815 (> 1550), then s6_malformed_lock (309 bytes) -> 1506 (<= 1550)
    const quotaApplied = pruneSessions(qRoot, {
      olderThanMs: 30 * DAY,
      now: NOW,
      highWatermarkBytes: 1900,
      lowWatermarkBytes: 1550,
      pinnedSessions: ["s2_pinned_opt"],
      activeSessionFile: path.join(qProj, "s3_active_file.jsonl"),
      apply: true,
    });
    check("quota evicts oldest unprotected sessions down to lowWatermarkBytes", quotaApplied.targets.length === 2);
    check(
      "quota targets carry reason 'quota'",
      quotaApplied.targets.every((t) => t.reason === "quota"),
    );
    check(
      "quota deletes dead-PID and malformed lock sessions cleanly",
      !fs.existsSync(path.join(qProj, "s5_dead_lock.jsonl")) &&
        !fs.existsSync(path.join(qProj, ".s5_dead_lock.jsonl.lock.os")) &&
        !fs.existsSync(path.join(qProj, "s6_malformed_lock.jsonl")) &&
        !fs.existsSync(path.join(qProj, ".s6_malformed_lock.jsonl.lock.os")),
    );
    check(
      "pinned, active, live-PID locked, and newest sessions all survive quota eviction",
      fs.existsSync(path.join(qProj, "s1_pinned_sidecar.jsonl")) &&
        fs.existsSync(path.join(qProj, "s2_pinned_opt.jsonl")) &&
        fs.existsSync(path.join(qProj, "s3_active_file.jsonl")) &&
        fs.existsSync(path.join(qProj, "s4_live_lock.jsonl")) &&
        fs.existsSync(path.join(qProj, ".s4_live_lock.jsonl.lock.os")) &&
        fs.existsSync(path.join(qProj, "s7_newest.jsonl")),
    );
    check(
      "quota reports skippedPinned and skippedActiveLock counts",
      (quotaApplied.skippedPinned ?? 0) >= 2 && (quotaApplied.skippedActiveLock ?? 0) >= 2,
    );

    // 2. Orphan lockfile reaping (dead/empty reaped, live-PID protected) + inside-sidecar .pinned
    const orphanDead = path.join(qProj, ".orphan_dead.jsonl.lock.os");
    const orphanEmpty = path.join(qProj, ".orphan_empty.jsonl.lock.os");
    const orphanLive = path.join(qProj, ".orphan_live.jsonl.lock.os");
    fs.writeFileSync(orphanDead, "999999999");
    fs.writeFileSync(orphanEmpty, "");
    fs.writeFileSync(orphanLive, String(process.pid));

    makeSession("s8_inside_pin", 50, 100, { pinInside: true });

    const orphanRes = pruneSessions(qRoot, { olderThanMs: 30 * DAY, now: NOW, apply: true });
    check(
      "orphan dead and empty locks are reaped with reason 'orphan-lock'",
      !fs.existsSync(orphanDead) &&
        !fs.existsSync(orphanEmpty) &&
        orphanRes.targets.some((t) => t.session === ".orphan_dead.jsonl.lock.os" && t.reason === "orphan-lock") &&
        orphanRes.targets.some((t) => t.session === ".orphan_empty.jsonl.lock.os" && t.reason === "orphan-lock"),
    );
    check("orphan live-PID lock survives reaping", fs.existsSync(orphanLive) && (orphanRes.skippedActiveLock ?? 0) >= 1);
    check("inside-sidecar .pinned protects old session from TTL", fs.existsSync(path.join(qProj, "s8_inside_pin.jsonl")));

    // 3. Symlink-safe bottom-up nested directory unlink (with planted symlink inside sidecar)
    const extTargetDir = path.join(qOutside, "external-dir");
    fs.mkdirSync(extTargetDir, { recursive: true });
    const extFile = path.join(extTargetDir, "do-not-delete.txt");
    fs.writeFileSync(extFile, "precious");

    makeSession("s9_nested_clean", 50, 120, { sidecarNested: true });
    makeSession("s10_nested_sym", 50, 120, { sidecarNested: true });
    fs.symlinkSync(extTargetDir, path.join(qProj, "s10_nested_sym", "planted-link"));

    const cleanNestedRes = pruneSessions(qRoot, { olderThanMs: 30 * DAY, now: NOW, apply: true });
    check(
      "bottom-up unlink removes clean nested sidecar directory completely",
      cleanNestedRes.targets.some((t) => t.session === "s9_nested_clean.jsonl") &&
        !fs.existsSync(path.join(qProj, "s9_nested_clean.jsonl")) &&
        !fs.existsSync(path.join(qProj, "s9_nested_clean")),
    );
    check(
      "bottom-up unlink removes real nested files while leaving symlinked external target intact",
      !fs.existsSync(path.join(qProj, "s10_nested_sym", "sub", "deep", "trace.log")) && fs.existsSync(extFile),
    );

    // 4. maxSessionsPerProject cap
    const countCapRes = pruneSessions(qRoot, {
      olderThanMs: 30 * DAY,
      now: NOW,
      maxSessionsPerProject: 5,
      pinnedSessions: ["s2_pinned_opt"],
      activeSessionFile: path.join(qProj, "s3_active_file.jsonl"),
      apply: true,
    });
    check(
      "maxSessionsPerProject evicts oldest unprotected survivor while keeping pinned/active sessions",
      countCapRes.targets.some((t) => t.session === "s7_newest.jsonl" && t.reason === "quota") &&
        !fs.existsSync(path.join(qProj, "s7_newest.jsonl")),
    );
  } finally {
    try { fs.rmSync(qOutside, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(qRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

console.log(`\nsession-retention: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
