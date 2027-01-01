/**
 * Persistent Daemon Session Core for Pi Coding Agent.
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
  startTimeTicks?: string;
  bootId?: string;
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

export function getDefaultDaemonDir(): string {
  return path.join(os.homedir(), ".pi", "agent", "sessions", "daemon");
}

export function ensureDirectory(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

export function generateDaemonId(): string {
  return `daemon-${Date.now()}-${randomBytes(4).toString("hex")}`;
}

let cachedBootId: string | null | undefined;
function getBootId(): string | undefined {
  if (cachedBootId !== undefined) return cachedBootId ?? undefined;
  if (process.platform !== "linux") return (cachedBootId = null), undefined;
  try {
    cachedBootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim() || null;
  } catch {
    cachedBootId = null;
  }
  return cachedBootId ?? undefined;
}

function readProcStat(pid: number): { state: string; startTimeTicks: string } | null {
  if (process.platform !== "linux") return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
    const rp = raw.lastIndexOf(") ");
    if (rp === -1) return null;
    const parts = raw.slice(rp + 2).trim().split(/\s+/);
    return parts.length < 20 ? null : { state: parts[0], startTimeTicks: parts[19] };
  } catch {
    return null;
  }
}

export function checkDaemonLiveness(
  pid: number,
  expected?: { startTimeTicks?: string; bootId?: string }
): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  if (expected?.bootId) {
    const curBoot = getBootId();
    if (curBoot && curBoot !== expected.bootId) return false;
  }
  let eperm = false;
  try {
    process.kill(pid, 0);
  } catch (err: any) {
    if (err?.code === "EPERM") eperm = true;
    else return false;
  }
  const st = readProcStat(pid);
  if (st) {
    if (st.state === "Z" || st.state === "X") return false;
    if (expected?.startTimeTicks && st.startTimeTicks !== expected.startTimeTicks) return false;
    return true;
  }
  return !(eperm && expected?.startTimeTicks);
}

function reconcileDeadDaemonRecord(record: DaemonSessionRecord, statePath: string, dir: string): void {
  if (record.status !== "RUNNING" && record.status !== "STARTING") return;
  if (checkDaemonLiveness(record.pid, record)) return;
  record.status = record.exitCode === 0 ? "COMPLETED" : record.exitCode !== undefined ? "FAILED" : "COMPLETED";
  record.completedAt = record.completedAt || Date.now();
  try {
    writeFileAtomic(statePath, JSON.stringify(record, null, 2), STATE_WRITE_OPTS);
  } catch {}
  unlinkDaemonSidecars(dir, record.daemonId, record.socketPath);
}

function unlinkDaemonSidecars(dir: string, daemonId: string, socketPath?: string): number {
  if (!daemonId || !DAEMON_ID_RE.test(daemonId) || daemonId.includes("..")) return 0;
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
    } catch {}
  }
  return removed;
}

const MAX_DAEMON_STATE_BYTES = 512 * 1024;
const MAX_PID_FILE_BYTES = 64;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_EVENT_LINE_BYTES = 64 * 1024;
const OPEN_CLOEXEC = (fs.constants as Record<string, number>).O_CLOEXEC ?? 0;
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0) | OPEN_CLOEXEC;
const APPEND_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0) | OPEN_CLOEXEC;
const STATE_WRITE_OPTS = { mode: 0o600, durable: true, followSymlinks: false } as const;
const DAEMON_ID_RE = /^[A-Za-z0-9._-]+$/;
const PID_LINE_RE = /^\d+$/;

function closeQuiet(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {}
}

type ReadRegularTextResult =
  | { ok: true; text: string }
  | { ok: false; reason: "not_found" | "not_regular" | "too_large" | "error"; error?: unknown };

function readRegularTextBounded(filePath: string, maxBytes: number): ReadRegularTextResult {
  const cap = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : 0;
  let fd: number;
  try {
    fd = fs.openSync(filePath, READ_FLAGS);
  } catch (err: any) {
    const code = err?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "not_found", error: err };
    if (code === "ELOOP" || code === "EMLINK" || code === "ENXIO" || code === "EISDIR") return { ok: false, reason: "not_regular", error: err };
    return { ok: false, reason: "error", error: err };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: "not_regular" };
    if (st.size > cap) return { ok: false, reason: "too_large" };
    const chunkSize = Math.min(READ_CHUNK_BYTES, cap + 1);
    const chunk = Buffer.allocUnsafe(chunkSize);
    const parts: Buffer[] = [];
    let total = 0;
    while (total <= cap) {
      let n = 0;
      try {
        n = fs.readSync(fd, chunk, 0, Math.min(chunkSize, cap + 1 - total), total);
      } catch (err: any) {
        if (err?.code === "EINTR") continue;
        return { ok: false, reason: "error", error: err };
      }
      if (n <= 0) break;
      total += n;
      if (total > cap) return { ok: false, reason: "too_large" };
      parts.push(Buffer.from(chunk.subarray(0, n)));
    }
    const buf = parts.length === 0 ? Buffer.alloc(0) : parts.length === 1 ? parts[0] : Buffer.concat(parts, total);
    return { ok: true, text: buf.toString("utf-8") };
  } catch (err) {
    return { ok: false, reason: "error", error: err };
  } finally {
    closeQuiet(fd);
  }
}

function readDaemonRecords(dir: string): { filePath: string; record: DaemonSessionRecord }[] {
  const out: { filePath: string; record: DaemonSessionRecord }[] = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const filePath = path.join(dir, file);
    try {
      const res = readRegularTextBounded(filePath, MAX_DAEMON_STATE_BYTES);
      if (!res.ok) continue;
      const record = JSON.parse(res.text) as DaemonSessionRecord;
      if (record) out.push({ filePath, record });
    } catch {}
  }
  return out;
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
  const line = buf.length > MAX_EVENT_LINE_BYTES ? Buffer.from('{"truncated":true}\n', "utf-8") : buf;
  try {
    const pre = fs.lstatSync(filePath);
    if (!pre.isSymbolicLink() && pre.isFile() && pre.size + line.length > MAX_STREAM_BYTES) {
      const arch = `${filePath}.1`;
      let canRotate = true;
      try {
        const as = fs.lstatSync(arch);
        if (as.isSymbolicLink() || as.isDirectory()) canRotate = false;
      } catch (e: any) {
        if (e?.code !== "ENOENT") canRotate = false;
      }
      if (canRotate) fs.renameSync(filePath, arch);
    }
  } catch {}
  const fd = fs.openSync(filePath, APPEND_FLAGS | (fs.constants.O_NONBLOCK ?? 0), 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Refusing non-regular append target: ${filePath}`);
    let offset = 0;
    while (offset < line.length) {
      try {
        const written = fs.writeSync(fd, line, offset, line.length - offset);
        if (written <= 0) break;
        offset += written;
      } catch (err: any) {
        if (err?.code === "EINTR") continue;
        throw err;
      }
    }
  } finally {
    closeQuiet(fd);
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
          const rec = stateById.get(daemonId);
          const expected = rec && rec.pid === pid ? rec : undefined;
          if (!checkDaemonLiveness(pid, expected)) {
            removed += unlinkDaemonSidecars(dir, daemonId, rec?.socketPath);
          }
        } else {
          const rec = stateById.get(daemonId);
          if (rec && checkDaemonLiveness(rec.pid, rec)) {
            continue;
          }
          removed += unlinkDaemonSidecars(dir, daemonId, rec?.socketPath);
        }
      } else if (entry.endsWith(".sock") || entry.endsWith(".lock")) {
        const daemonId = entry.slice(0, -5);
        if (!DAEMON_ID_RE.test(daemonId) || daemonId.includes("..")) continue;
        const rec = stateById.get(daemonId);
        if (rec) {
          if (!checkDaemonLiveness(rec.pid, rec)) {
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

export function syncDaemonStateByPid(
  pid: number,
  status: "STOPPED" | "COMPLETED" | "FAILED",
  daemonDir?: string
): void {
  const dir = daemonDir || getDefaultDaemonDir();
  try {
    for (const { filePath, record } of readDaemonRecords(dir)) {
      if (record.pid === pid && (record.status === "RUNNING" || record.status === "STARTING")) {
        record.status = status;
        record.completedAt = Date.now();
        try {
          writeFileAtomic(filePath, JSON.stringify(record, null, 2), STATE_WRITE_OPTS);
          unlinkDaemonSidecars(dir, record.daemonId, record.socketPath);
        } catch {}
      }
    }
  } catch {}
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
    const logFd = fs.openSync(logPath, APPEND_FLAGS, 0o600);
    try {
      if (!fs.fstatSync(logFd).isFile()) throw new Error(`Refusing non-regular daemon log file: ${logPath}`);
      childInstance = spawn(cmd, cmdArgs, {
        cwd: options.cwd,
        detached: options.detached !== false,
        stdio: ["ignore", logFd, logFd],
        env: { ...process.env, PI_DAEMON_ID: daemonId, PI_DAEMON_LOG: logPath },
      });
      pid = childInstance.pid ?? 0;
      if (options.detached !== false && childInstance?.unref) childInstance.unref();
    } finally {
      closeQuiet(logFd);
    }
  }

  const now = Date.now();
  const failedToSpawn = pid <= 0;
  const procInfo = !failedToSpawn ? readProcStat(pid) : null;
  const bootId = !failedToSpawn ? getBootId() : undefined;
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
    ...(procInfo ? { startTimeTicks: procInfo.startTimeTicks } : {}),
    ...(bootId ? { bootId } : {}),
  };

  writeFileAtomic(statePath, JSON.stringify(record, null, 2), STATE_WRITE_OPTS);

  // Emit initial mesh event
  emitMeshProgress(record, "daemon", { event: "DAEMON_SPAWNED" });

  return record;
}

export function terminateDaemonProcess(
  pid: number,
  signal: NodeJS.Signals = "SIGTERM",
  daemonDir?: string
): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;

  try {
    for (const { record: rec } of readDaemonRecords(daemonDir || getDefaultDaemonDir())) {
      if (
        rec.pid === pid &&
        (rec.status === "RUNNING" || rec.status === "STARTING") &&
        (rec.startTimeTicks || rec.bootId) &&
        !checkDaemonLiveness(pid, rec)
      ) {
        syncDaemonStateByPid(pid, "STOPPED", daemonDir);
        return true;
      }
    }
  } catch {}

  if (!checkDaemonLiveness(pid)) {
    syncDaemonStateByPid(pid, "STOPPED", daemonDir);
    return true;
  }

  let killed = false;
  if (process.platform !== "win32" && pid !== process.pid) {
    try {
      process.kill(-pid, signal);
      killed = true;
    } catch (err: any) {
      if (err?.code !== "ESRCH" && err?.code !== "EPERM" && err?.code !== "EINVAL") return false;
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

export function listActiveDaemons(daemonDir?: string): DaemonSessionRecord[] {
  const dir = daemonDir || getDefaultDaemonDir();
  const records: DaemonSessionRecord[] = [];
  try {
    for (const { filePath, record } of readDaemonRecords(dir)) {
      if (!record.daemonId) continue;
      reconcileDeadDaemonRecord(record, filePath, dir);
      records.push(record);
    }
    cleanupStaleDaemonArtifacts(dir);
  } catch {
    return [];
  }
  records.sort((a, b) => b.startedAt - a.startedAt);
  return records;
}

export function readDaemonLog(logPath: string, maxLines = 50, maxTailBytes = 128 * 1024): string {
  let fd: number;
  try {
    fd = fs.openSync(logPath, READ_FLAGS);
  } catch (err: any) {
    const code = err?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return "(Log file does not exist yet)";
    if (code === "ELOOP" || code === "EMLINK" || code === "ENXIO" || code === "EISDIR") {
      return "(Refusing symlinked or non-regular log file)";
    }
    return `Error reading log file: ${err?.message ?? String(err)}`;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return "(Refusing symlinked or non-regular log file)";
    if (Number.isNaN(maxLines) || maxLines <= 0 || Number.isNaN(maxTailBytes) || maxTailBytes <= 0 || stat.size === 0) {
      return "";
    }
    const tailBytes = Number.isFinite(maxTailBytes) ? Math.floor(maxTailBytes) : Number.POSITIVE_INFINITY;
    if (tailBytes <= 0) return "";

    const start = stat.size > tailBytes ? stat.size - tailBytes : 0;
    const toReadTotal = stat.size - start;
    const buf = Buffer.allocUnsafe(toReadTotal);
    let totalRead = 0;
    while (totalRead < toReadTotal) {
      let n = 0;
      try {
        n = fs.readSync(fd, buf, totalRead, toReadTotal - totalRead, start + totalRead);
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
        let offset = 0;
        while (offset < slice.length && (slice[offset] & 0xc0) === 0x80) offset++;
        slice = slice.subarray(offset);
      }
    }
    return tailLines(slice.toString("utf-8"), maxLines);
  } catch (err: any) {
    return `Error reading log file: ${err.message}`;
  } finally {
    closeQuiet(fd);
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

    const resolvedDir = path.resolve(dir);
    const resolvedLog = typeof record.logPath === "string" && record.logPath ? path.resolve(record.logPath) : "";
    const relLog = resolvedLog ? path.relative(resolvedDir, resolvedLog) : "";
    let confined = Boolean(resolvedLog && relLog && !relLog.startsWith("..") && !path.isAbsolute(relLog));
    if (confined) {
      try {
        const realDir = fs.realpathSync(resolvedDir);
        const realLogDir = fs.realpathSync(path.dirname(resolvedLog));
        const realRel = path.relative(realDir, realLogDir);
        if (realRel.startsWith("..") || path.isAbsolute(realRel)) confined = false;
      } catch {
        // log parent dir may not exist yet; path check above still holds
      }
    }
    const logTail = confined ? readDaemonLog(resolvedLog, 30) : "(Refusing log path outside daemon directory)";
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

    let lineBuf = Buffer.from(JSON.stringify(event) + "\n", "utf-8");
    if (lineBuf.length > MAX_EVENT_LINE_BYTES) {
      const compact = {
        id: event.id,
        timestamp: event.timestamp,
        topic: event.topic,
        sender: event.sender,
        correlationId: event.correlationId,
        payload: {
          daemonId: daemonRecord.daemonId,
          status: daemonRecord.status,
          truncated: true,
          originalBytes: lineBuf.length,
        },
      };
      lineBuf = Buffer.from(JSON.stringify(compact) + "\n", "utf-8");
    }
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
