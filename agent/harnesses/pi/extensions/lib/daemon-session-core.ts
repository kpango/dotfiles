/**
 * GrokBot-Style Persistent Daemon Session Core for Pi Coding Agent
 *
 * Provides headless detached daemon execution surviving TTY disconnects,
 * process liveness checking, atomic state persistence, graceful termination,
 * and P2P Blackboard/Mesh event publication.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFileAtomic } from "./fs-atomic";

export interface DaemonSessionRecord {
  daemonId: string;
  pid: number;
  objective: string;
  cwd: string;
  model?: string;
  status: "STARTING" | "RUNNING" | "COMPLETED" | "FAILED" | "STOPPED";
  startedAt: number;
  completedAt?: number;
  exitCode?: number;
  logPath: string;
  statePath: string;
  socketPath?: string;
}

export interface SpawnDaemonOptions {
  objective: string;
  cwd: string;
  model?: string;
  daemonDir?: string;
  detached?: boolean;
  spawnFn?: (
    command: string,
    args: string[],
    options: any
  ) => { pid?: number; unref?: () => void };
  command?: string;
  args?: string[];
}

/**
 * Return default directory for daemon state and log files:
 * ~/.pi/agent/sessions/daemon
 */
export function getDefaultDaemonDir(): string {
  return path.join(os.homedir(), ".pi", "agent", "sessions", "daemon");
}

/**
 * Recursively ensure a directory exists.
 */
export function ensureDirectory(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Generate a unique daemon ID prefixed with "daemon-".
 */
export function generateDaemonId(): string {
  const ts = Date.now();
  const rand = randomBytes(4).toString("hex");
  return `daemon-${ts}-${rand}`;
}

/**
 * Safely check if a process is alive using process.kill(pid, 0).
 * Handles ESRCH (process not found) vs active / EPERM (process exists).
 */
export function checkDaemonLiveness(pid: number): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err.code === "ESRCH") {
      return false;
    }
    if (err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

function reconcileDeadDaemonRecord(
  record: DaemonSessionRecord,
  statePath: string,
  dir: string
): void {
  if (record.status !== "RUNNING" && record.status !== "STARTING") return;
  if (checkDaemonLiveness(record.pid)) return;
  record.status =
    record.exitCode === 0
      ? "COMPLETED"
      : record.exitCode !== undefined
      ? "FAILED"
      : "COMPLETED";
  record.completedAt = record.completedAt || Date.now();
  try {
    writeFileAtomic(statePath, JSON.stringify(record, null, 2));
  } catch {
    // Ignore write error
  }
  unlinkDaemonSidecars(dir, record.daemonId, record.socketPath);
}

function unlinkDaemonSidecars(dir: string, daemonId: string, socketPath?: string): number {
  if (!daemonId || !DAEMON_ID_RE.test(daemonId) || daemonId.includes("..")) {
    return 0;
  }
  let removed = 0;
  const candidates = [
    path.join(dir, `${daemonId}.pid`),
    path.join(dir, `${daemonId}.sock`),
    path.join(dir, `${daemonId}.lock`),
    ...(socketPath && path.dirname(path.resolve(socketPath)) === path.resolve(dir) ? [socketPath] : []),
  ];
  for (const target of new Set(candidates)) {
    try {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink() || st.isDirectory()) continue;
      fs.unlinkSync(target);
      removed++;
    } catch {
      // ignore missing targets or unlink races
    }
  }
  return removed;
}

/** Maximum daemon state JSON size read from disk (512 KiB). */
const MAX_DAEMON_STATE_BYTES = 512 * 1024;
const MAX_PID_FILE_BYTES = 64;
const READ_CHUNK_BYTES = 64 * 1024;
const DAEMON_ID_RE = /^[A-Za-z0-9._-]+$/;
const PID_LINE_RE = /^\d+$/;

type ReadRegularTextResult =
  | { ok: true; text: string }
  | { ok: false; reason: "not_found" | "not_regular" | "too_large" | "error"; error?: unknown };

function readRegularTextBounded(filePath: string, maxBytes: number): ReadRegularTextResult {
  const cap = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : 0;
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err: any) {
    const code = err?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, reason: "not_found", error: err };
    }
    if (code === "ELOOP" || code === "EMLINK" || code === "ENXIO" || code === "EISDIR") {
      return { ok: false, reason: "not_regular", error: err };
    }
    return { ok: false, reason: "error", error: err };
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, reason: "not_regular" };
    }
    if (st.size > cap) {
      return { ok: false, reason: "too_large" };
    }

    const chunkSize = Math.min(READ_CHUNK_BYTES, cap + 1);
    const chunk = Buffer.allocUnsafe(chunkSize);
    const parts: Buffer[] = [];
    let total = 0;

    while (total <= cap) {
      const remainingBudget = cap + 1 - total;
      const toRead = Math.min(chunkSize, remainingBudget);
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, chunk, 0, toRead, total);
      } catch (err: any) {
        if (err?.code === "EINTR") continue;
        return { ok: false, reason: "error", error: err };
      }
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > cap) {
        return { ok: false, reason: "too_large" };
      }
      parts.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }

    const buf =
      parts.length === 0
        ? Buffer.alloc(0)
        : parts.length === 1
        ? parts[0]
        : Buffer.concat(parts, total);
    return { ok: true, text: buf.toString("utf-8") };
  } catch (err) {
    return { ok: false, reason: "error", error: err };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

function tailLines(content: string, maxLines: number): string {
  if (!Number.isFinite(maxLines)) return content;
  const limit = Math.floor(maxLines);
  if (limit <= 0) return "";
  let searchFrom = content.length - 1;
  let idx = -1;
  for (let i = 0; i < limit; i++) {
    if (searchFrom < 0) return content;
    idx = content.lastIndexOf("\n", searchFrom);
    if (idx === -1) return content;
    searchFrom = idx - 1;
  }
  return content.slice(idx + 1);
}

function appendRegularLineSafe(filePath: string, buf: Buffer): void {
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filePath, flags, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) {
      throw new Error(`Refusing non-regular append target: ${filePath}`);
    }
    let offset = 0;
    while (offset < buf.length) {
      try {
        const written = fs.writeSync(fd, buf, offset, buf.length - offset);
        if (written <= 0) break;
        offset += written;
      } catch (err: any) {
        if (err?.code === "EINTR") continue;
        throw err;
      }
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

/**
 * Clean up stale `.pid`, `.sock`, and `.lock` artifacts left behind by crashed
 * or exited daemons in `daemonDir` while leaving live daemon artifacts intact.
 */
export function cleanupStaleDaemonArtifacts(daemonDir?: string, orphanMaxAgeMs = 3_600_000): number {
  if (!Number.isFinite(orphanMaxAgeMs) || orphanMaxAgeMs < 0) orphanMaxAgeMs = 3_600_000;
  const dir = daemonDir || getDefaultDaemonDir();

  let removed = 0;
  const now = Date.now();
  const stateById = new Map<string, DaemonSessionRecord>();
  try {
    const entries = fs.readdirSync(dir);
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      try {
        const full = path.join(dir, entry);
        const res = readRegularTextBounded(full, MAX_DAEMON_STATE_BYTES);
        if (!res.ok) continue;
        const rec = JSON.parse(res.text) as DaemonSessionRecord;
        if (rec?.daemonId && DAEMON_ID_RE.test(rec.daemonId) && !rec.daemonId.includes("..")) {
          stateById.set(rec.daemonId, rec);
        }
      } catch {
        // ignore malformed state files
      }
    }

    for (const entry of entries) {
      if (entry.endsWith(".pid")) {
        const daemonId = entry.slice(0, -4);
        if (!DAEMON_ID_RE.test(daemonId) || daemonId.includes("..")) continue;
        const pidPath = path.join(dir, entry);
        const pidRes = readRegularTextBounded(pidPath, MAX_PID_FILE_BYTES);
        if (!pidRes.ok) {
          if (pidRes.reason === "not_regular" || pidRes.reason === "not_found" || pidRes.reason === "error") {
            continue;
          }
        }
        const trimmed = pidRes.ok ? pidRes.text.trim() : "";
        if (PID_LINE_RE.test(trimmed)) {
          const pid = Number(trimmed);
          if (!checkDaemonLiveness(pid)) {
            removed += unlinkDaemonSidecars(dir, daemonId, stateById.get(daemonId)?.socketPath);
          }
        } else {
          const rec = stateById.get(daemonId);
          if (rec && checkDaemonLiveness(rec.pid)) {
            continue;
          }
          removed += unlinkDaemonSidecars(dir, daemonId, rec?.socketPath);
        }
      } else if (entry.endsWith(".sock") || entry.endsWith(".lock")) {
        const daemonId = entry.slice(0, -5);
        if (!DAEMON_ID_RE.test(daemonId) || daemonId.includes("..")) continue;
        const rec = stateById.get(daemonId);
        if (rec) {
          if (!checkDaemonLiveness(rec.pid)) {
            removed += unlinkDaemonSidecars(dir, daemonId, rec.socketPath);
          }
        } else {
          try {
            const st = fs.lstatSync(path.join(dir, entry));
            if (st.isSymbolicLink() || st.isDirectory()) continue;
            if (now >= st.mtimeMs && now - st.mtimeMs > orphanMaxAgeMs) {
              fs.unlinkSync(path.join(dir, entry));
              removed++;
            }
          } catch {}
        }
      }
    }
  } catch {
    return removed;
  }
  return removed;
}

/**
 * Update the state file of a daemon matching PID to a new status.
 */
export function syncDaemonStateByPid(
  pid: number,
  status: "STOPPED" | "COMPLETED" | "FAILED",
  daemonDir?: string
): void {
  const dir = daemonDir || getDefaultDaemonDir();

  try {
    const files = fs.readdirSync(dir);
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const filePath = path.join(dir, file);
      try {
        const res = readRegularTextBounded(filePath, MAX_DAEMON_STATE_BYTES);
        if (!res.ok) continue;
        const record = JSON.parse(res.text) as DaemonSessionRecord;
        if (
          record &&
          record.pid === pid &&
          (record.status === "RUNNING" || record.status === "STARTING")
        ) {
          record.status = status;
          record.completedAt = Date.now();
          writeFileAtomic(filePath, JSON.stringify(record, null, 2));
          unlinkDaemonSidecars(dir, record.daemonId, record.socketPath);
        }
      } catch {
        // Skip malformed records
      }
    }
  } catch {
    // Ignore directory read errors
  }
}

/**
 * Spawn a persistent detached background daemon process.
 * Writes initial state to statePath and redirects stdout/stderr to logPath.
 */
export function spawnDaemonProcess(
  options: SpawnDaemonOptions
): DaemonSessionRecord {
  const daemonDir = options.daemonDir || getDefaultDaemonDir();
  ensureDirectory(daemonDir);

  const daemonId = generateDaemonId();
  const logPath = path.join(daemonDir, `${daemonId}.log`);
  const statePath = path.join(daemonDir, `${daemonId}.json`);

  const cmd = options.command || "pi";
  const cmdArgs = options.args || [
    "--prompt",
    options.objective,
    ...(options.model ? ["--model", options.model] : []),
  ];

  let pid = 0;
  let childInstance: any = null;

  if (options.spawnFn) {
    // Injectable spawnFn for deterministic testing
    childInstance = options.spawnFn(cmd, cmdArgs, {
      cwd: options.cwd,
      detached: options.detached ?? true,
      logPath,
      statePath,
    });
    // Fall back to 0 (an invalid pid) when the child reports none, matching the
    // real-spawn path below. Falling back to process.pid would alias the PARENT
    // Pi process: checkDaemonLiveness would then falsely report the daemon as
    // RUNNING (the parent is always alive), reuse-dedup would match a
    // never-started daemon, and a kill on record.pid would target the parent.
    pid = childInstance?.pid ?? 0;
    if (childInstance?.unref) {
      childInstance.unref();
    }
  } else {
    // Real background process spawn
    const logFlags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      (fs.constants.O_NOFOLLOW ?? 0);
    const logFd = fs.openSync(logPath, logFlags, 0o600);
    try {
      if (!fs.fstatSync(logFd).isFile()) {
        throw new Error(`Refusing non-regular daemon log file: ${logPath}`);
      }
      childInstance = spawn(cmd, cmdArgs, {
        cwd: options.cwd,
        detached: options.detached !== false,
        stdio: ["ignore", logFd, logFd],
        env: {
          ...process.env,
          PI_DAEMON_ID: daemonId,
          PI_DAEMON_LOG: logPath,
        },
      });
      pid = childInstance.pid ?? 0;
      if (options.detached !== false && childInstance?.unref) {
        childInstance.unref();
      }
    } finally {
      try {
        fs.closeSync(logFd);
      } catch {
        // Ignore file close error
      }
    }
  }

  const now = Date.now();
  const failedToSpawn = pid <= 0;
  const record: DaemonSessionRecord = {
    daemonId,
    pid,
    objective: options.objective,
    cwd: options.cwd,
    model: options.model,
    status: failedToSpawn ? "FAILED" : "RUNNING",
    startedAt: now,
    ...(failedToSpawn ? { completedAt: now } : {}),
    logPath,
    statePath,
  };

  writeFileAtomic(statePath, JSON.stringify(record, null, 2));

  // Emit initial mesh event
  emitMeshProgress(record, "daemon", { event: "DAEMON_SPAWNED" });

  return record;
}

/**
 * Terminate a background daemon process by PID and update its state record.
 */
export function terminateDaemonProcess(
  pid: number,
  signal: NodeJS.Signals = "SIGTERM",
  daemonDir?: string
): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  const isAlive = checkDaemonLiveness(pid);
  if (!isAlive) {
    syncDaemonStateByPid(pid, "STOPPED", daemonDir);
    return true;
  }

  let killed = false;
  if (process.platform !== "win32" && pid !== process.pid) {
    try {
      process.kill(-pid, signal);
      killed = true;
    } catch (err: any) {
      if (err?.code !== "ESRCH" && err?.code !== "EPERM" && err?.code !== "EINVAL") {
        return false;
      }
    }
  }

  if (!killed) {
    try {
      process.kill(pid, signal);
    } catch (err: any) {
      if (err?.code === "ESRCH") {
        syncDaemonStateByPid(pid, "STOPPED", daemonDir);
        return true;
      }
      return false;
    }
  }

  syncDaemonStateByPid(pid, "STOPPED", daemonDir);
  return true;
}

/**
 * List all daemon records in daemonDir.
 * Checks liveness of RUNNING/STARTING processes and updates state if exited.
 */
export function listActiveDaemons(daemonDir?: string): DaemonSessionRecord[] {
  const dir = daemonDir || getDefaultDaemonDir();

  const records: DaemonSessionRecord[] = [];
  try {
    const files = fs.readdirSync(dir);
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const filePath = path.join(dir, file);
      try {
        const res = readRegularTextBounded(filePath, MAX_DAEMON_STATE_BYTES);
        if (!res.ok) continue;
        const record = JSON.parse(res.text) as DaemonSessionRecord;
        if (!record || !record.daemonId) continue;

        reconcileDeadDaemonRecord(record, filePath, dir);
        records.push(record);
      } catch {
        // Skip malformed records
      }
    }
    cleanupStaleDaemonArtifacts(dir);
  } catch {
    return [];
  }

  records.sort((a, b) => b.startedAt - a.startedAt);
  return records;
}

/**
 * Read the last N lines of a daemon log file (bounded to maxTailBytes).
 */
export function readDaemonLog(
  logPath: string,
  maxLines = 50,
  maxTailBytes = 128 * 1024
): string {
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(logPath, flags);
  } catch (err: any) {
    const code = err?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return "(Log file does not exist yet)";
    }
    if (code === "ELOOP" || code === "EMLINK" || code === "ENXIO" || code === "EISDIR") {
      return "(Refusing symlinked or non-regular log file)";
    }
    return `Error reading log file: ${err?.message ?? String(err)}`;
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return "(Refusing symlinked or non-regular log file)";
    }
    if (
      Number.isNaN(maxLines) ||
      maxLines <= 0 ||
      Number.isNaN(maxTailBytes) ||
      maxTailBytes <= 0 ||
      stat.size === 0
    ) {
      return "";
    }
    const tailBytes = Number.isFinite(maxTailBytes)
      ? Math.floor(maxTailBytes)
      : Number.POSITIVE_INFINITY;
    if (tailBytes <= 0) {
      return "";
    }

    let content: string;
    if (stat.size > tailBytes) {
      const start = stat.size - tailBytes;
      const buf = Buffer.allocUnsafe(tailBytes);
      let totalRead = 0;
      while (totalRead < tailBytes) {
        let n = 0;
        try {
          n = fs.readSync(fd, buf, totalRead, tailBytes - totalRead, start + totalRead);
        } catch (err: any) {
          if (err?.code === "EINTR") continue;
          throw err;
        }
        if (n <= 0) break;
        totalRead += n;
      }
      let slice = buf.subarray(0, totalRead);
      if (start > 0) {
        const nlIdx = slice.indexOf(0x0a);
        if (nlIdx !== -1) {
          slice = slice.subarray(nlIdx + 1);
        } else {
          // No line boundary in the window: skip a partial leading UTF-8 rune
          // so decoding never emits U+FFFD.
          let offset = 0;
          while (offset < slice.length && (slice[offset] & 0xc0) === 0x80) offset++;
          slice = slice.subarray(offset);
        }
      }
      content = slice.toString("utf-8");
    } else {
      const buf = Buffer.allocUnsafe(stat.size);
      let totalRead = 0;
      while (totalRead < stat.size) {
        let n = 0;
        try {
          n = fs.readSync(fd, buf, totalRead, stat.size - totalRead, totalRead);
        } catch (err: any) {
          if (err?.code === "EINTR") continue;
          throw err;
        }
        if (n <= 0) break;
        totalRead += n;
      }
      content = buf.subarray(0, totalRead).toString("utf-8");
    }

    return tailLines(content, maxLines);
  } catch (err: any) {
    return `Error reading log file: ${err.message}`;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

/**
 * Get detailed status of a specific daemon by ID.
 */
export function getDaemonDetails(
  daemonId: string,
  daemonDir?: string
): { record: DaemonSessionRecord | null; logTail: string } {
  if (!daemonId || !DAEMON_ID_RE.test(daemonId) || daemonId.includes("..")) {
    return { record: null, logTail: `Invalid daemon ID: ${daemonId}` };
  }
  const dir = daemonDir || getDefaultDaemonDir();
  const statePath = path.join(dir, `${daemonId}.json`);

  const res = readRegularTextBounded(statePath, MAX_DAEMON_STATE_BYTES);
  if (!res.ok) {
    switch (res.reason) {
      case "not_found":
        return { record: null, logTail: `Daemon session not found: ${daemonId}` };
      case "not_regular":
        return { record: null, logTail: `Refusing symlinked or non-regular daemon state: ${daemonId}` };
      case "too_large":
        return { record: null, logTail: `Daemon state file too large: ${daemonId}` };
      default: {
        const msg = (res.error as any)?.message ?? "unknown error";
        return { record: null, logTail: `Error reading daemon state: ${msg}` };
      }
    }
  }

  try {
    const record = JSON.parse(res.text) as DaemonSessionRecord;

    reconcileDeadDaemonRecord(record, statePath, dir);

    const logTail = readDaemonLog(record.logPath, 30);
    return { record, logTail };
  } catch (err: any) {
    return { record: null, logTail: `Error reading daemon state: ${err.message}` };
  }
}

/**
 * Emit a progress event from the daemon onto the Blackboard / P2P Mesh.
 * Writes JSONL to blackboard stream and fails open gracefully.
 */
export function emitMeshProgress(
  daemonRecord: DaemonSessionRecord,
  topic: string,
  payload: any
): void {
  try {
    const event = {
      id: `mesh-${Date.now()}-${randomBytes(3).toString("hex")}`,
      timestamp: Date.now(),
      topic,
      sender: {
        id: daemonRecord.daemonId,
        role: "daemon",
        pid: daemonRecord.pid,
      },
      correlationId: daemonRecord.daemonId,
      payload: {
        daemonId: daemonRecord.daemonId,
        objective: daemonRecord.objective,
        status: daemonRecord.status,
        logPath: daemonRecord.logPath,
        ...(typeof payload === "object" && payload !== null
          ? payload
          : { data: payload }),
      },
    };

    const lineBuf = Buffer.from(JSON.stringify(event) + "\n", "utf-8");
    const homeDir = process.env.HOME || os.homedir();

    // Primary blackboard path
    try {
      const blackboardDir = path.join(homeDir, ".pi", "agent", "blackboard");
      ensureDirectory(blackboardDir);
      const blackboardPath = path.join(blackboardDir, "blackboard.jsonl");
      appendRegularLineSafe(blackboardPath, lineBuf);
    } catch {
      // Fail open gracefully
    }

    // Optional relay stream path
    try {
      if (
        daemonRecord.daemonId &&
        DAEMON_ID_RE.test(daemonRecord.daemonId) &&
        !daemonRecord.daemonId.includes("..")
      ) {
        const relayDir = path.join(homeDir, ".pi", "agent", "relay", "blackboard");
        if (fs.existsSync(relayDir) && fs.lstatSync(relayDir).isDirectory()) {
          const streamPath = path.join(relayDir, `${daemonRecord.daemonId}.jsonl`);
          appendRegularLineSafe(streamPath, lineBuf);
        }
      }
    } catch {
      // Fail open gracefully
    }
  } catch {
    // Fail open gracefully
  }
}
