/**
 * Unit Tests for GrokBot Persistent Daemon Session Core
 *
 * Verifies ID generation uniqueness, state persistence and reconciliation,
 * PID liveness detection, process spawning, termination state transitions,
 * active daemon scanning, log tailing, Blackboard IPC event emission,
 * and error resilience.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  DaemonSessionRecord,
  SpawnDaemonOptions,
  generateDaemonId,
  getDefaultDaemonDir,
  ensureDirectory,
  checkDaemonLiveness,
  syncDaemonStateByPid,
  spawnDaemonProcess,
  terminateDaemonProcess,
  listActiveDaemons,
  readDaemonLog,
  getDaemonDetails,
  emitMeshProgress,
  cleanupStaleDaemonArtifacts,
} from "./daemon-session-core";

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

function eq<T>(name: string, actual: T, expected: T, msg?: string) {
  const ok = actual === expected;
  check(name, ok, msg || `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// ----------------------------------------------------------------------------
// 1. generateDaemonId Tests
// ----------------------------------------------------------------------------
const id1 = generateDaemonId();
check("generateDaemonId returns non-empty string", Boolean(id1) && typeof id1 === "string");
check("generateDaemonId starts with daemon- prefix", id1.startsWith("daemon-"));

const ids = new Set<string>();
for (let i = 0; i < 100; i++) {
  ids.add(generateDaemonId());
}
eq("generateDaemonId generates 100 unique IDs across fast iterations", ids.size, 100);

// ----------------------------------------------------------------------------
// 2. Directory and Liveness Tests
// ----------------------------------------------------------------------------
const defaultDir = getDefaultDaemonDir();
check("getDefaultDaemonDir ends in sessions/daemon", defaultDir.endsWith(path.join("sessions", "daemon")));

check("checkDaemonLiveness returns true for current process (process.pid)", checkDaemonLiveness(process.pid));
check("checkDaemonLiveness returns false for non-existent PID (99999999)", checkDaemonLiveness(99999999) === false);
check("checkDaemonLiveness returns false for PID 0", checkDaemonLiveness(0) === false);
check("checkDaemonLiveness returns false for negative PID", checkDaemonLiveness(-42) === false);
check("checkDaemonLiveness returns false for NaN", checkDaemonLiveness(NaN) === false);

// ----------------------------------------------------------------------------
// 3. Isolated Lifecycle Tests in Temporary Directory
// ----------------------------------------------------------------------------
const testTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-daemon-test-"));

try {
  ensureDirectory(testTempDir);
  check("ensureDirectory succeeds on existing/new directory", fs.existsSync(testTempDir));

  // Test 3.1: spawnDaemonProcess with mock spawnFn
  let unrefCalled = false;
  const mockSpawnFn = (cmd: string, args: string[], opts: any) => {
    fs.writeFileSync(opts.logPath, "Mock daemon started\nRunning task iteration 1\n", "utf-8");
    return {
      pid: process.pid,
      unref: () => {
        unrefCalled = true;
      },
    };
  };

  const spawnOptions: SpawnDaemonOptions = {
    objective: "Run autonomous audit loop",
    cwd: "/workspace/project",
    model: "gemini-4-hydrogen",
    daemonDir: testTempDir,
    spawnFn: mockSpawnFn,
  };

  const record = spawnDaemonProcess(spawnOptions);

  eq("spawnDaemonProcess returns record with objective", record.objective, "Run autonomous audit loop");
  eq("spawnDaemonProcess returns record with cwd", record.cwd, "/workspace/project");
  eq("spawnDaemonProcess returns record with model", record.model, "gemini-4-hydrogen");
  eq("spawnDaemonProcess status is RUNNING", record.status, "RUNNING");
  eq("spawnDaemonProcess pid is process.pid", record.pid, process.pid);
  check("spawnDaemonProcess calls child.unref()", unrefCalled);

  check("State file exists on disk", fs.existsSync(record.statePath));
  check("Log file exists on disk", fs.existsSync(record.logPath));

  const loadedState = JSON.parse(fs.readFileSync(record.statePath, "utf-8")) as DaemonSessionRecord;
  eq("Persisted state daemonId matches returned record", loadedState.daemonId, record.daemonId);
  eq("Persisted state status matches returned record", loadedState.status, "RUNNING");

  // L2 regression: a spawnFn that returns NO pid must fall back to 0 (invalid),
  // NOT process.pid — otherwise the record aliases the parent and
  // checkDaemonLiveness would falsely report the daemon alive.
  const pidlessSpawnFn = (_cmd: string, _args: string[], opts: any) => {
    fs.writeFileSync(opts.logPath, "pidless\n", "utf-8");
    return { unref: () => {} };
  };
  const pidlessRecord = spawnDaemonProcess({
    objective: "pidless daemon",
    cwd: "/workspace/project",
    daemonDir: testTempDir,
    spawnFn: pidlessSpawnFn,
  });
  eq("pidless spawnFn falls back to pid 0 (not process.pid)", pidlessRecord.pid, 0);
  eq("pidless spawnFn sets status to FAILED", pidlessRecord.status, "FAILED");
  check("pidless spawnFn sets completedAt", typeof pidlessRecord.completedAt === "number" && pidlessRecord.completedAt > 0);
  const pidlessLoaded = JSON.parse(fs.readFileSync(pidlessRecord.statePath, "utf-8")) as DaemonSessionRecord;
  eq("pidless persisted state status is FAILED", pidlessLoaded.status, "FAILED");
  check("pidless daemon is NOT reported alive (would alias parent if process.pid)",
    checkDaemonLiveness(pidlessRecord.pid) === false);

  const negPidRecord = spawnDaemonProcess({
    objective: "negative pid daemon",
    cwd: "/workspace/project",
    daemonDir: testTempDir,
    spawnFn: () => ({ pid: -7, unref: () => {} }),
  });
  eq("negative pid spawnFn sets status to FAILED", negPidRecord.status, "FAILED");
  check("negative pid spawnFn sets completedAt", typeof negPidRecord.completedAt === "number");

  // Test 3.2: readDaemonLog
  const initialLog = readDaemonLog(record.logPath, 10);
  check("readDaemonLog reads content from log file", initialLog.includes("Mock daemon started"));

  const missingLog = readDaemonLog(path.join(testTempDir, "non-existent.log"));
  check("readDaemonLog handles non-existent log gracefully", missingLog.includes("does not exist"));

  // Test 3.3: getDaemonDetails
  const details = getDaemonDetails(record.daemonId, testTempDir);
  check("getDaemonDetails returns non-null record for valid daemonId", details.record !== null);
  eq("getDaemonDetails returns matching record ID", details.record?.daemonId, record.daemonId);
  check("getDaemonDetails includes logTail", details.logTail.includes("Mock daemon started"));

  const missingDetails = getDaemonDetails("daemon-non-existent", testTempDir);
  check("getDaemonDetails returns null record for non-existent daemonId", missingDetails.record === null);

  // Test 3.4: syncDaemonStateByPid
  const mockDeadPid = 888888;
  const deadRecord: DaemonSessionRecord = {
    daemonId: "daemon-mock-dead",
    pid: mockDeadPid,
    objective: "Dead background task",
    cwd: "/workspace",
    status: "RUNNING",
    startedAt: Date.now() - 10000,
    logPath: path.join(testTempDir, "daemon-mock-dead.log"),
    statePath: path.join(testTempDir, "daemon-mock-dead.json"),
  };
  fs.writeFileSync(deadRecord.statePath, JSON.stringify(deadRecord, null, 2), "utf-8");

  syncDaemonStateByPid(mockDeadPid, "STOPPED", testTempDir);
  const reloadedDead = JSON.parse(fs.readFileSync(deadRecord.statePath, "utf-8")) as DaemonSessionRecord;
  eq("syncDaemonStateByPid updates status to STOPPED", reloadedDead.status, "STOPPED");
  check("syncDaemonStateByPid sets completedAt", Boolean(reloadedDead.completedAt));

  // Test 3.5: terminateDaemonProcess
  const termResult = terminateDaemonProcess(mockDeadPid, "SIGTERM", testTempDir);
  check("terminateDaemonProcess succeeds for mock PID", termResult === true);
  check("terminateDaemonProcess returns false for invalid PID 0", terminateDaemonProcess(0) === false);

  // Test 3.6: listActiveDaemons
  // Add a completed record and an active dead record that needs reconciliation
  const reconcilePid = 999999;
  const unverifiedDeadRecord: DaemonSessionRecord = {
    daemonId: "daemon-needs-reconcile",
    pid: reconcilePid,
    objective: "Unreconciled task",
    cwd: "/workspace",
    status: "RUNNING",
    startedAt: Date.now() - 5000,
    logPath: path.join(testTempDir, "daemon-needs-reconcile.log"),
    statePath: path.join(testTempDir, "daemon-needs-reconcile.json"),
  };
  fs.writeFileSync(unverifiedDeadRecord.statePath, JSON.stringify(unverifiedDeadRecord, null, 2), "utf-8");

  // Inject a malformed file to test resilience
  fs.writeFileSync(path.join(testTempDir, "corrupt.json"), "{ not-valid-json ]", "utf-8");

  const listedDaemons = listActiveDaemons(testTempDir);
  check("listActiveDaemons returns an array", Array.isArray(listedDaemons));
  check("listActiveDaemons ignores corrupted JSON without crashing", listedDaemons.length >= 3);

  const reconciled = listedDaemons.find((d) => d.daemonId === "daemon-needs-reconcile");
  check("listActiveDaemons finds dead RUNNING session", Boolean(reconciled));
  eq("listActiveDaemons reconciles dead RUNNING session to COMPLETED", reconciled?.status, "COMPLETED");

  // Test 3.7: emitMeshProgress
  emitMeshProgress(record, "verification", { result: "PASS", tests: 42 });
  const blackboardPath = path.join(os.homedir(), ".pi", "agent", "blackboard", "blackboard.jsonl");
  check("emitMeshProgress appends to blackboard.jsonl", fs.existsSync(blackboardPath));

  if (fs.existsSync(blackboardPath)) {
    const bbContent = fs.readFileSync(blackboardPath, "utf-8");
    check("Blackboard contains daemon record ID", bbContent.includes(record.daemonId));
    check("Blackboard contains verification topic", bbContent.includes("verification"));
  }

  // Test 3.8: Non-existent directory handling in listActiveDaemons
  const emptyList = listActiveDaemons(path.join(testTempDir, "does-not-exist"));
  eq("listActiveDaemons returns [] for missing directory", emptyList.length, 0);

  // Test 3.9: readDaemonLog edge cases (maxLines <= 0, empty file, maxTailBytes with UTF-8 boundary)
  const emptyLogPath = path.join(testTempDir, "empty.log");
  fs.writeFileSync(emptyLogPath, "", "utf-8");
  eq("readDaemonLog returns empty string for 0-byte log", readDaemonLog(emptyLogPath, 50), "");
  eq("readDaemonLog returns empty string for maxLines=0", readDaemonLog(record.logPath, 0), "");
  eq("readDaemonLog returns empty string for negative maxLines", readDaemonLog(record.logPath, -3), "");

  const bigLogPath = path.join(testTempDir, "big-utf8.log");
  const prefixUtf8 = "日本語プレフィックス行-".repeat(20) + "\n";
  const tailContent = "tail-line-1\ntail-line-2\ntail-line-3\n";
  fs.writeFileSync(bigLogPath, prefixUtf8 + tailContent, "utf-8");
  // Pick a tail byte budget larger than tailContent so start lands inside prefixUtf8 multi-byte chars
  const tailRead = readDaemonLog(bigLogPath, 10, Buffer.byteLength(tailContent, "utf-8") + 17);
  check("readDaemonLog tail window drops partial leading line without U+FFFD",
    !tailRead.includes("\uFFFD") &&
    !tailRead.includes("日本語") &&
    tailRead.includes("tail-line-1") &&
    tailRead.includes("tail-line-3"));
  const tailLinesLimited = readDaemonLog(bigLogPath, 2, Buffer.byteLength(tailContent, "utf-8") + 17);
  eq("readDaemonLog applies maxLines after byte-bounded tail", tailLinesLimited, "tail-line-3\n");

  // Test 3.10: getDaemonDetails dead-daemon exitCode reconciliation + sidecar unlink
  const failedDeadId = "daemon-dead-exit1";
  const failedDeadState = path.join(testTempDir, `${failedDeadId}.json`);
  const failedDeadPidFile = path.join(testTempDir, `${failedDeadId}.pid`);
  const failedDeadSockFile = path.join(testTempDir, `${failedDeadId}.sock`);
  const failedDeadLockFile = path.join(testTempDir, `${failedDeadId}.lock`);
  fs.writeFileSync(failedDeadPidFile, "9999998\n", "utf-8");
  fs.writeFileSync(failedDeadSockFile, "", "utf-8");
  fs.writeFileSync(failedDeadLockFile, "", "utf-8");
  fs.writeFileSync(failedDeadState, JSON.stringify({
    daemonId: failedDeadId,
    pid: 9999998,
    objective: "Dead task with exitCode 1",
    cwd: "/workspace",
    status: "RUNNING",
    exitCode: 1,
    startedAt: Date.now() - 2000,
    logPath: path.join(testTempDir, `${failedDeadId}.log`),
    statePath: failedDeadState,
    socketPath: failedDeadSockFile,
  }, null, 2), "utf-8");

  const failedDetails = getDaemonDetails(failedDeadId, testTempDir);
  eq("getDaemonDetails transitions dead daemon with exitCode=1 to FAILED", failedDetails.record?.status, "FAILED");
  check("getDaemonDetails sets completedAt for dead daemon", Boolean(failedDetails.record?.completedAt));
  check("getDaemonDetails unlinks .pid/.sock/.lock sidecars for dead daemon",
    !fs.existsSync(failedDeadPidFile) &&
    !fs.existsSync(failedDeadSockFile) &&
    !fs.existsSync(failedDeadLockFile));

  const zeroExitId = "daemon-dead-exit0";
  const zeroExitState = path.join(testTempDir, `${zeroExitId}.json`);
  fs.writeFileSync(zeroExitState, JSON.stringify({
    daemonId: zeroExitId,
    pid: 9999997,
    objective: "Dead task with exitCode 0",
    cwd: "/workspace",
    status: "STARTING",
    exitCode: 0,
    startedAt: Date.now() - 2000,
    logPath: path.join(testTempDir, `${zeroExitId}.log`),
    statePath: zeroExitState,
  }, null, 2), "utf-8");
  const zeroDetails = getDaemonDetails(zeroExitId, testTempDir);
  eq("getDaemonDetails transitions dead STARTING daemon with exitCode=0 to COMPLETED", zeroDetails.record?.status, "COMPLETED");

  // Test 3.11: terminateDaemonProcess input validation & real process group / fallback kill
  check("terminateDaemonProcess rejects non-integer PID", terminateDaemonProcess(1.5) === false);
  check("terminateDaemonProcess rejects negative PID", terminateDaemonProcess(-10) === false);
  check("terminateDaemonProcess rejects NaN PID", terminateDaemonProcess(NaN) === false);

  const detachedChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    detached: true,
    stdio: "ignore",
  });
  const detachedPid = detachedChild.pid ?? 0;
  check("spawned detached child for terminateDaemonProcess test", detachedPid > 0);
  if (detachedPid > 0) {
    const detachedRec: DaemonSessionRecord = {
      daemonId: "daemon-real-detached",
      pid: detachedPid,
      objective: "Detached sleep",
      cwd: "/workspace",
      status: "RUNNING",
      startedAt: Date.now(),
      logPath: path.join(testTempDir, "daemon-real-detached.log"),
      statePath: path.join(testTempDir, "daemon-real-detached.json"),
    };
    fs.writeFileSync(detachedRec.statePath, JSON.stringify(detachedRec, null, 2), "utf-8");
    const termDetached = terminateDaemonProcess(detachedPid, "SIGTERM", testTempDir);
    await new Promise<void>((resolve) => {
      detachedChild.once("exit", () => resolve());
      setTimeout(resolve, 1500);
    });
    const reloadedDetached = JSON.parse(fs.readFileSync(detachedRec.statePath, "utf-8")) as DaemonSessionRecord;
    check("terminateDaemonProcess kills detached process group and updates state to STOPPED",
      termDetached === true &&
      reloadedDetached.status === "STOPPED" &&
      checkDaemonLiveness(detachedPid) === false);
  }

  // Non-detached child shares parent PGID, so kill(-pid) throws ESRCH/EPERM and falls back to kill(pid)
  const sameGroupChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    detached: false,
    stdio: "ignore",
  });
  const sameGroupPid = sameGroupChild.pid ?? 0;
  check("spawned non-detached child for fallback kill test", sameGroupPid > 0);
  if (sameGroupPid > 0) {
    const termFallback = terminateDaemonProcess(sameGroupPid, "SIGTERM", testTempDir);
    await new Promise<void>((resolve) => {
      sameGroupChild.once("exit", () => resolve());
      setTimeout(resolve, 1500);
    });
    check("terminateDaemonProcess falls back to process.kill(pid) when -pid fails",
      termFallback === true && checkDaemonLiveness(sameGroupPid) === false);
  }

  // Hardening: symlinked state/log files and invalid orphan age
  {
    const hDir = fs.mkdtempSync(path.join(testTempDir, "harden-"));
    const realState = path.join(hDir, "real-state.txt");
    fs.writeFileSync(realState, JSON.stringify({ daemonId: "daemon-linked", pid: 999999, socketPath: "" }));
    fs.symlinkSync(realState, path.join(hDir, "daemon-linked.json"));
    const orphanSock = path.join(hDir, "daemon-linked.lock");
    fs.writeFileSync(orphanSock, "");
    const oldDate = new Date(Date.now() - 48 * 3_600_000);
    fs.utimesSync(orphanSock, oldDate, oldDate);
    // Symlinked state is ignored, so the .lock is an orphan (no record) and is
    // pruned by age; with an invalid age it falls back to the 1h default.
    let threw = false;
    let removedInvalid = -1;
    try {
      removedInvalid = cleanupStaleDaemonArtifacts(hDir, Number.NaN);
    } catch {
      threw = true;
    }
    check("cleanupStaleDaemonArtifacts tolerates NaN orphanMaxAgeMs (default fallback)", !threw && removedInvalid === 1);
    check("cleanupStaleDaemonArtifacts leaves symlinked .json state untouched", fs.existsSync(path.join(hDir, "daemon-linked.json")) && fs.existsSync(realState));

    const negDir = fs.mkdtempSync(path.join(testTempDir, "harden-neg-"));
    const freshLock = path.join(negDir, "daemon-x.lock");
    fs.writeFileSync(freshLock, "");
    eq("cleanupStaleDaemonArtifacts negative orphanMaxAgeMs falls back to default (fresh orphan kept)",
      cleanupStaleDaemonArtifacts(negDir, -1), 0);
    check("fresh orphan lock survives negative age", fs.existsSync(freshLock));

    const bigDir = fs.mkdtempSync(path.join(testTempDir, "harden-big-"));
    fs.writeFileSync(path.join(bigDir, "daemon-big.json"), JSON.stringify({ daemonId: "daemon-big", pid: 999999, pad: "x".repeat(600 * 1024) }));
    const bigLock = path.join(bigDir, "daemon-big.lock");
    fs.writeFileSync(bigLock, "");
    fs.utimesSync(bigLock, oldDate, oldDate);
    eq("cleanupStaleDaemonArtifacts skips oversized .json state (lock treated as orphan)",
      cleanupStaleDaemonArtifacts(bigDir, 1000), 1);

    const details = getDaemonDetails("daemon-linked", hDir);
    check("getDaemonDetails refuses symlinked state file", details.record === null && /symlink/i.test(details.logTail));

    const realLog = path.join(hDir, "real.log");
    fs.writeFileSync(realLog, "secret\n");
    const linkLog = path.join(hDir, "link.log");
    fs.symlinkSync(realLog, linkLog);
    const linkOut = readDaemonLog(linkLog);
    check("readDaemonLog refuses symlinked logPath", /Refusing/.test(linkOut) && !linkOut.includes("secret"));

    const rune = "\u3042"; // 3-byte UTF-8 rune, no newline in log
    const runeLog = path.join(hDir, "rune.log");
    fs.writeFileSync(runeLog, rune.repeat(20));
    const tail = readDaemonLog(runeLog, 10, 10); // 10-byte window starts mid-rune
    check("readDaemonLog tail starting mid-rune emits no U+FFFD", !tail.includes("\uFFFD") && tail.length > 0 && /^\u3042+$/.test(tail), JSON.stringify(tail));
  }

  // Test 3.12: readDaemonLog backward cursor newline parity & non-regular refusal
  {
    const logDir = fs.mkdtempSync(path.join(testTempDir, "log-parity-"));
    const trailingNl = path.join(logDir, "trailing.log");
    fs.writeFileSync(trailingNl, "a\nb\nc\n", "utf-8");
    eq("readDaemonLog trailing newline parity (a\\nb\\nc\\n, maxLines=2)", readDaemonLog(trailingNl, 2), "c\n");

    const leadingNl = path.join(logDir, "leading.log");
    fs.writeFileSync(leadingNl, "\na", "utf-8");
    eq("readDaemonLog leading newline parity (\\na, maxLines=2)", readDaemonLog(leadingNl, 2), "\na");

    const singleNl = path.join(logDir, "single-nl.log");
    fs.writeFileSync(singleNl, "\n", "utf-8");
    eq("readDaemonLog single newline parity (\\n, maxLines=1)", readDaemonLog(singleNl, 1), "");

    const doubleNl = path.join(logDir, "double-nl.log");
    fs.writeFileSync(doubleNl, "\n\n", "utf-8");
    eq("readDaemonLog double newline parity (\\n\\n, maxLines=2)", readDaemonLog(doubleNl, 2), "\n");

    const noTrailing = path.join(logDir, "no-trailing.log");
    fs.writeFileSync(noTrailing, "a\nb\nc", "utf-8");
    eq("readDaemonLog no trailing newline (a\\nb\\nc, maxLines=2)", readDaemonLog(noTrailing, 2), "b\nc");
    eq("readDaemonLog no trailing newline (a\\nb\\nc, maxLines=3)", readDaemonLog(noTrailing, 3), "a\nb\nc");

    const subDir = path.join(logDir, "dir-as-log");
    fs.mkdirSync(subDir);
    check("readDaemonLog refuses directory as non-regular log", /Refusing/.test(readDaemonLog(subDir, 10)));

    const realTarget = path.join(logDir, "target.log");
    fs.writeFileSync(realTarget, "secret\n", "utf-8");
    const symLog = path.join(logDir, "sym.log");
    fs.symlinkSync(realTarget, symLog);
    check("readDaemonLog refuses symlink even when maxLines=0", /Refusing/.test(readDaemonLog(symLog, 0)));
    check("readDaemonLog reports missing even when maxLines=0", /does not exist/.test(readDaemonLog(path.join(logDir, "nope.log"), 0)));
  }

  // Test 3.13: cleanupStaleDaemonArtifacts symlink .pid, invalid/empty .pid, real .sock, NTP jump
  {
    const cDir = fs.mkdtempSync(path.join(testTempDir, "cleanup-hard-"));
    const pidTarget = path.join(cDir, "real.pid.target");
    fs.writeFileSync(pidTarget, "999999\n", "utf-8");
    const symPid = path.join(cDir, "daemon-sympid.pid");
    fs.symlinkSync(pidTarget, symPid);
    const danglingPid = path.join(cDir, "daemon-dangling.pid");
    fs.symlinkSync(path.join(cDir, "missing-target"), danglingPid);

    // Invalid/empty .pid with live state in .json -> must NOT unlink sidecars
    const liveInvalidId = "daemon-live-badpid";
    fs.writeFileSync(path.join(cDir, `${liveInvalidId}.pid`), "not-a-pid\n", "utf-8");
    fs.writeFileSync(path.join(cDir, `${liveInvalidId}.lock`), "", "utf-8");
    fs.writeFileSync(path.join(cDir, `${liveInvalidId}.json`), JSON.stringify({
      daemonId: liveInvalidId,
      pid: process.pid,
      objective: "live",
      cwd: "/tmp",
      status: "RUNNING",
      startedAt: Date.now(),
      logPath: path.join(cDir, `${liveInvalidId}.log`),
      statePath: path.join(cDir, `${liveInvalidId}.json`),
    }), "utf-8");

    // Empty .pid with dead state in .json -> must unlink sidecars
    const deadEmptyId = "daemon-dead-emptypid";
    fs.writeFileSync(path.join(cDir, `${deadEmptyId}.pid`), "   \n", "utf-8");
    fs.writeFileSync(path.join(cDir, `${deadEmptyId}.lock`), "", "utf-8");
    fs.writeFileSync(path.join(cDir, `${deadEmptyId}.json`), JSON.stringify({
      daemonId: deadEmptyId,
      pid: 9999991,
      objective: "dead",
      cwd: "/tmp",
      status: "RUNNING",
      startedAt: Date.now() - 5000,
      logPath: path.join(cDir, `${deadEmptyId}.log`),
      statePath: path.join(cDir, `${deadEmptyId}.json`),
    }), "utf-8");

    // Partial numeric .pid ("123abc") with live state -> treated as invalid .pid, falls back to live state
    const partialPidId = "daemon-live-partialpid";
    fs.writeFileSync(path.join(cDir, `${partialPidId}.pid`), `${process.pid}abc\n`, "utf-8");
    fs.writeFileSync(path.join(cDir, `${partialPidId}.lock`), "", "utf-8");
    fs.writeFileSync(path.join(cDir, `${partialPidId}.json`), JSON.stringify({
      daemonId: partialPidId,
      pid: process.pid,
      objective: "live partial",
      cwd: "/tmp",
      status: "RUNNING",
      startedAt: Date.now(),
      logPath: path.join(cDir, `${partialPidId}.log`),
      statePath: path.join(cDir, `${partialPidId}.json`),
    }), "utf-8");

    // Future mtimeMs (NTP backward jump) orphan must NOT be pruned even with orphanMaxAgeMs = 0
    const futureLock = path.join(cDir, "daemon-future.lock");
    fs.writeFileSync(futureLock, "", "utf-8");
    const futureDate = new Date(Date.now() + 60_000);
    fs.utimesSync(futureLock, futureDate, futureDate);

    // Real Unix domain socket (.sock) for dead daemon -> must be unlinked
    const sockDaemonId = "daemon-real-sock";
    const realSockPath = path.join(cDir, `${sockDaemonId}.sock`);
    let createdRealSocket = false;
    let server: net.Server | null = null;
    try {
      server = net.createServer();
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(realSockPath, () => resolve());
      });
      createdRealSocket = fs.lstatSync(realSockPath).isSocket();
      // Keep socket file on disk after closing server or unlink test
      fs.writeFileSync(path.join(cDir, `${sockDaemonId}.pid`), "9999992\n", "utf-8");
      fs.writeFileSync(path.join(cDir, `${sockDaemonId}.json`), JSON.stringify({
        daemonId: sockDaemonId,
        pid: 9999992,
        objective: "dead sock",
        cwd: "/tmp",
        status: "RUNNING",
        startedAt: Date.now() - 5000,
        logPath: path.join(cDir, `${sockDaemonId}.log`),
        statePath: path.join(cDir, `${sockDaemonId}.json`),
        socketPath: realSockPath,
      }), "utf-8");
    } catch {
      createdRealSocket = false;
    } finally {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
    }

    // Re-create socket if server.close() removed it (Node/Bun unlinks bound socket on close)
    if (createdRealSocket && !fs.existsSync(realSockPath)) {
      const server2 = net.createServer();
      await new Promise<void>((resolve) => server2.listen(realSockPath, () => resolve()));
      // Unref and let cleanupStaleDaemonArtifacts unlink it while socket exists
      const cleanedHard = cleanupStaleDaemonArtifacts(cDir, 0);
      await new Promise<void>((resolve) => server2.close(() => resolve()));
      check("cleanupStaleDaemonArtifacts unlinks real Unix domain .sock", !fs.existsSync(realSockPath) && cleanedHard >= 4);
    } else {
      const cleanedHard = cleanupStaleDaemonArtifacts(cDir, 0);
      check("cleanupStaleDaemonArtifacts removes dead sidecars", cleanedHard >= 2);
    }

    check("cleanupStaleDaemonArtifacts skips and preserves symlinked .pid", fs.lstatSync(symPid).isSymbolicLink() && fs.existsSync(pidTarget));
    check("cleanupStaleDaemonArtifacts skips and preserves dangling symlink .pid", fs.lstatSync(danglingPid).isSymbolicLink());
    check("cleanupStaleDaemonArtifacts preserves live daemon sidecars on invalid .pid",
      fs.existsSync(path.join(cDir, `${liveInvalidId}.pid`)) && fs.existsSync(path.join(cDir, `${liveInvalidId}.lock`)));
    check("cleanupStaleDaemonArtifacts preserves live daemon sidecars on partial numeric .pid",
      fs.existsSync(path.join(cDir, `${partialPidId}.pid`)) && fs.existsSync(path.join(cDir, `${partialPidId}.lock`)));
    check("cleanupStaleDaemonArtifacts unlinks dead daemon sidecars on empty .pid",
      !fs.existsSync(path.join(cDir, `${deadEmptyId}.pid`)) && !fs.existsSync(path.join(cDir, `${deadEmptyId}.lock`)));
    check("cleanupStaleDaemonArtifacts preserves future-mtime orphan on NTP backward jump",
      fs.existsSync(futureLock));
  }

  // Test 3.14: syncDaemonStateByPid, listActiveDaemons, getDaemonDetails oversized & symlink .json
  {
    const sDir = fs.mkdtempSync(path.join(testTempDir, "state-bound-"));
    const targetPid = 777777;
    const realJson = path.join(sDir, "real.txt");
    const symStatePayload = JSON.stringify({
      daemonId: "daemon-sym-state",
      pid: targetPid,
      objective: "symlinked",
      cwd: "/tmp",
      status: "RUNNING",
      startedAt: Date.now(),
      logPath: path.join(sDir, "daemon-sym-state.log"),
      statePath: path.join(sDir, "daemon-sym-state.json"),
    });
    fs.writeFileSync(realJson, symStatePayload, "utf-8");
    fs.symlinkSync(realJson, path.join(sDir, "daemon-sym-state.json"));

    const bigJsonPath = path.join(sDir, "daemon-oversize.json");
    fs.writeFileSync(bigJsonPath, JSON.stringify({
      daemonId: "daemon-oversize",
      pid: targetPid,
      objective: "oversized",
      cwd: "/tmp",
      status: "RUNNING",
      startedAt: Date.now(),
      logPath: path.join(sDir, "daemon-oversize.log"),
      statePath: bigJsonPath,
      pad: "x".repeat(600 * 1024),
    }), "utf-8");
    const bigBefore = fs.readFileSync(bigJsonPath, "utf-8");

    syncDaemonStateByPid(targetPid, "STOPPED", sDir);
    eq("syncDaemonStateByPid skips symlinked .json without mutating target", fs.readFileSync(realJson, "utf-8"), symStatePayload);
    eq("syncDaemonStateByPid skips oversized .json without mutating it", fs.readFileSync(bigJsonPath, "utf-8"), bigBefore);

    const listed = listActiveDaemons(sDir);
    eq("listActiveDaemons skips symlinked and oversized .json", listed.length, 0);

    const bigDetails = getDaemonDetails("daemon-oversize", sDir);
    check("getDaemonDetails rejects oversized .json with exact message",
      bigDetails.record === null && bigDetails.logTail === "Daemon state file too large: daemon-oversize");
  }

  // Test 3.15: emitMeshProgress dynamic HOME & symlink refusal
  {
    const fakeHome = fs.mkdtempSync(path.join(testTempDir, "mesh-home-"));
    const prevHome = process.env.HOME;
    try {
      process.env.HOME = fakeHome;
      const bbDir = path.join(fakeHome, ".pi", "agent", "blackboard");
      const relayDir = path.join(fakeHome, ".pi", "agent", "relay", "blackboard");
      fs.mkdirSync(bbDir, { recursive: true });
      fs.mkdirSync(relayDir, { recursive: true });

      const dummyRec: DaemonSessionRecord = {
        daemonId: "daemon-mesh-dyn",
        pid: process.pid,
        objective: "mesh test",
        cwd: "/tmp",
        status: "RUNNING",
        startedAt: Date.now(),
        logPath: path.join(fakeHome, "d.log"),
        statePath: path.join(fakeHome, "d.json"),
      };
      emitMeshProgress(dummyRec, "progress", { pct: 50 });

      const dynBb = path.join(bbDir, "blackboard.jsonl");
      const dynRelay = path.join(relayDir, `${dummyRec.daemonId}.jsonl`);
      check("emitMeshProgress honors dynamic HOME for blackboard.jsonl",
        fs.existsSync(dynBb) && fs.readFileSync(dynBb, "utf-8").includes(dummyRec.daemonId));
      check("emitMeshProgress honors dynamic HOME for relay jsonl",
        fs.existsSync(dynRelay) && fs.readFileSync(dynRelay, "utf-8").includes(dummyRec.daemonId));

      // Symlink refusal on both blackboard.jsonl and relay stream
      const sentinelBb = path.join(fakeHome, "sentinel-bb.txt");
      const sentinelRelay = path.join(fakeHome, "sentinel-relay.txt");
      fs.writeFileSync(sentinelBb, "KEEP_BB\n", "utf-8");
      fs.writeFileSync(sentinelRelay, "KEEP_RELAY\n", "utf-8");
      fs.unlinkSync(dynBb);
      fs.unlinkSync(dynRelay);
      fs.symlinkSync(sentinelBb, dynBb);
      fs.symlinkSync(sentinelRelay, dynRelay);

      let threwOnSym = false;
      try {
        emitMeshProgress(dummyRec, "progress", { pct: 99 });
      } catch {
        threwOnSym = true;
      }
      check("emitMeshProgress fails open without throwing on symlinked targets", !threwOnSym);
      eq("emitMeshProgress refuses symlinked blackboard.jsonl", fs.readFileSync(sentinelBb, "utf-8"), "KEEP_BB\n");
      eq("emitMeshProgress refuses symlinked relay jsonl", fs.readFileSync(sentinelRelay, "utf-8"), "KEEP_RELAY\n");

      const traversalTarget = path.join(fakeHome, ".pi", "agent", "relay", "evil.jsonl");
      emitMeshProgress({ ...dummyRec, daemonId: "../evil" }, "progress", { pct: 1 });
      check("emitMeshProgress blocks traversal daemonId from writing outside relayDir", !fs.existsSync(traversalTarget));
    } finally {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
    }
  }

} finally {
  try {
    fs.rmSync(testTempDir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup error
  }
}

console.log(`\ndaemon-session.test: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
