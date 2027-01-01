/**
 * Cold-split runtime helpers for lsp-client.ts.
 *
 * Loaded lazily on demand when an LSP server is invoked, warmed on edit,
 * queried during commit-guard checks, or torn down on session shutdown.
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { writeFileAtomic } from "./fs-atomic";
import {
  LspMessageParser,
  applyNonOverlappingTextEdits,
  canonicalizeFileUri,
  computeDeltaDiagnostics,
  encodeLspMessage,
  formatDeltaDiagnosticsReport,
  formatDiagnosticsReport,
  formatHonestyNotice,
  guessLanguageId,
  isGitCommitOrPushCommand,
  loadLspConfig,
  matchLspServerForFile,
  resolveServerCommandOverride,
  uriToFilePath,
  type LspConfig,
  type LspDiagnostic,
  type LspPositionEncoding,
  type LspServerConfig,
  type LspTextEdit,
} from "./lsp-core";

export interface DiagWaiter {
  minVersion: number;
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface PullDiagCacheEntry {
  resultId?: string;
  items: LspDiagnostic[];
}

export interface OpenDocContentEntry {
  version: number;
  sha256: string;
  text: string;
}

export interface CrashStateEntry {
  failures: number;
  nextRetryAt: number;
  openedAt?: number;
}

export interface ActiveLspClient {
  key: string;
  serverName: string;
  rootDir: string;
  proc: ChildProcessWithoutNullStreams;
  nextId: number;
  pending: Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>;
  diagnostics: Map<string, LspDiagnostic[]>;
  diagWaiters: Map<string, DiagWaiter[]>;
  openedVersions: Map<string, number>;
  stderrLines: string[];
  lastUsed: number;
  supportsPullDiag: boolean;
  writeQueue?: Promise<void>;
  pullDiagCache?: Map<string, PullDiagCacheEntry>;
  openDocContent?: Map<string, OpenDocContentEntry>;
  detached?: boolean;
  syncKind?: number;
  killTimer?: ReturnType<typeof setTimeout>;
  tearingDown?: boolean;
  startedAt?: number;
  crashRecorded?: boolean;
  shuttingDown?: Promise<void>;
  lastDiagVersion?: Map<string, number>;
  lastSyncChanged?: Map<string, boolean>;
  syncLocks?: Map<string, Promise<unknown>>;
  positionEncoding?: LspPositionEncoding;
  stderrDecoder?: StringDecoder;
  stderrCarry?: string;
}

export interface LspClientState {
  config: LspConfig | undefined;
  clients: Map<string, ActiveLspClient>;
  lastDiagnosticsByFile: Map<string, LspDiagnostic[]>;
  unresolvedErrorsByFile: Map<string, number>;
  reaperTimer: ReturnType<typeof setInterval> | undefined;
  inFlightClients?: Map<string, Promise<ActiveLspClient>>;
  crashState?: Map<string, CrashStateEntry>;
  shutdownGeneration?: number;
}

export const MAX_LSP_EDIT_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_PENDING_REQUESTS = 64;
export const MAX_OPEN_DOCS = 64;
export const MAX_LSP_OUTPUT_BYTES = 16 * 1024;
export const MAX_LSP_LOCATIONS = 50;
export const MAX_LSP_SYMBOLS = 80;
export const MAX_LSP_CODE_ACTIONS = 20;
const MAX_LSP_DIAGNOSTIC_ITEMS = 50;
const MAX_LAST_DIAGNOSTICS_FILES = 256;
const MAX_CRASH_STATE_ENTRIES = 128;
const MAX_SYMBOL_DEPTH = 32;
const MAX_SYMBOL_SCAN = 10_000;
const MAX_STDERR_LINES = 30;
const MAX_STDERR_LINE_CHARS = 512;
const CIRCUIT_BREAKER_THRESHOLD = 5;
const CIRCUIT_BREAKER_COOLDOWN_MS = 60_000;
const HEALTHY_UPTIME_RESET_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 1_500;
const SIGKILL_ESCALATION_MS = 1_500;
const UNSAFE_SETTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FILE_URI_PREFIX_RE = /^file:\/\//i;

const SYMBOL_KIND_NAMES: Record<number, string> = {
  1: "File",
  2: "Module",
  3: "Namespace",
  4: "Package",
  5: "Class",
  6: "Method",
  7: "Property",
  8: "Field",
  9: "Constructor",
  10: "Enum",
  11: "Interface",
  12: "Function",
  13: "Variable",
  14: "Constant",
  15: "String",
  16: "Number",
  17: "Boolean",
  18: "Array",
  19: "Object",
  20: "Key",
  21: "Null",
  22: "EnumMember",
  23: "Struct",
  24: "Event",
  25: "Operator",
  26: "TypeParameter",
};

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else {
    while (map.size >= maxSize) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  }
  map.set(key, value);
}

export function buildWorkspaceConfigurationResult(
  items: unknown,
  settings?: Record<string, unknown>,
): unknown[] {
  if (!Array.isArray(items)) return [];
  const out: unknown[] = [];
  for (const item of items) {
    if (!settings || typeof settings !== "object") {
      out.push(null);
      continue;
    }
    const section =
      item && typeof item === "object" && typeof (item as { section?: unknown }).section === "string"
        ? (item as { section: string }).section
        : "";
    if (!section) {
      out.push(settings);
      continue;
    }
    if (Object.hasOwn(settings, section) && !UNSAFE_SETTING_KEYS.has(section)) {
      out.push(settings[section] ?? null);
      continue;
    }
    const parts = section.split(".");
    let cur: unknown = settings;
    let found = true;
    for (const part of parts) {
      if (!part || UNSAFE_SETTING_KEYS.has(part) || !cur || typeof cur !== "object" || Array.isArray(cur)) {
        found = false;
        break;
      }
      const record = cur as Record<string, unknown>;
      if (!Object.hasOwn(record, part)) {
        found = false;
        break;
      }
      cur = record[part];
    }
    out.push(found && cur !== undefined ? cur : null);
  }
  return out;
}

const activeStates = new Set<LspClientState>();
let exitHookRegistered = false;

function forceKillClientSync(client: ActiveLspClient): void {
  client.tearingDown = true;
  clearKillTimer(client);
  const proc = client.proc;
  if (!proc) return;
  if (client.detached && process.platform !== "win32" && typeof proc.pid === "number" && proc.pid > 0) {
    try {
      process.kill(-proc.pid, "SIGKILL");
      return;
    } catch {
      // Fallback to direct child kill.
    }
  }
  try {
    proc.kill?.("SIGKILL");
  } catch {
    // Ignore ESRCH.
  }
}

function registerExitCleanup(state: LspClientState): void {
  activeStates.add(state);
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const s of [...activeStates]) {
      try {
        stopReaper(s);
        s.shutdownGeneration = (s.shutdownGeneration ?? 0) + 1;
        s.inFlightClients?.clear();
        for (const c of [...s.clients.values()]) {
          forceKillClientSync(c);
        }
        s.clients.clear();
      } catch {
        // Ignore shutdown errors during process exit.
      }
    }
    activeStates.clear();
  });
}

function unregisterStateIfIdle(state: LspClientState): void {
  if (state.clients.size === 0 && (!state.inFlightClients || state.inFlightClients.size === 0)) {
    activeStates.delete(state);
  }
}

function isProcAlive(proc: ChildProcessWithoutNullStreams | undefined): boolean {
  return Boolean(
    proc &&
      !proc.killed &&
      proc.exitCode === null &&
      (proc.signalCode === null || proc.signalCode === undefined),
  );
}

function isProcRunning(proc: ChildProcessWithoutNullStreams | undefined): boolean {
  return Boolean(
    proc &&
      proc.exitCode === null &&
      (proc.signalCode === null || proc.signalCode === undefined),
  );
}

function isPgidAlive(pid: number): boolean {
  if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function killProcTarget(client: ActiveLspClient, signal: NodeJS.Signals): void {
  const proc = client.proc;
  if (!proc) return;
  if (client.detached && process.platform !== "win32" && typeof proc.pid === "number" && proc.pid > 0) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // Fallback to direct child kill if process group no longer exists or lacks permission.
    }
  }
  proc.kill?.(signal);
}

function clearKillTimer(client: ActiveLspClient): void {
  if (client.killTimer) {
    clearTimeout(client.killTimer);
    client.killTimer = undefined;
  }
}

export function teardownLspClient(client: ActiveLspClient, reason?: Error): void {
  client.tearingDown = true;
  clearKillTimer(client);

  for (const waiters of client.diagWaiters.values()) {
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.resolve();
    }
  }
  client.diagWaiters.clear();

  const err = reason ?? new Error(`LSP server ${client.serverName} closed`);
  for (const p of client.pending.values()) {
    p.reject(err);
  }
  client.pending.clear();
  client.openDocContent?.clear();
  client.pullDiagCache?.clear();
  client.lastDiagVersion?.clear();
  client.lastSyncChanged?.clear();
  client.syncLocks?.clear();

  const proc = client.proc;
  if (!proc) return;

  const noop = () => {};
  try {
    proc.removeAllListeners?.("exit");
    proc.removeAllListeners?.("close");
    proc.removeAllListeners?.("error");
    proc.on?.("error", noop);

    for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
      if (!stream) continue;
      stream.removeAllListeners?.("data");
      stream.removeAllListeners?.("drain");
      stream.removeAllListeners?.("close");
      stream.removeAllListeners?.("end");
      stream.removeAllListeners?.("error");
      stream.on?.("error", noop);
    }

    try {
      proc.stdin?.end?.();
    } catch {
      // Ignore stream end errors.
    }
    try {
      proc.stdin?.destroy?.();
    } catch {
      // Ignore stream destroy errors.
    }
    try {
      proc.stdout?.destroy?.();
    } catch {
      // Ignore stream destroy errors.
    }
    try {
      proc.stderr?.destroy?.();
    } catch {
      // Ignore stream destroy errors.
    }

    const pid = typeof proc.pid === "number" && proc.pid > 0 ? proc.pid : undefined;
    const pgidAlive = Boolean(client.detached && pid !== undefined && isPgidAlive(pid));
    if (isProcRunning(proc) || pgidAlive) {
      if (!proc.killed || pgidAlive) {
        killProcTarget(client, "SIGTERM");
      }
      if (pid !== undefined && !client.killTimer) {
        const escalateKill = () => {
          client.killTimer = undefined;
          if (!isProcRunning(proc) && !(client.detached && isPgidAlive(pid))) return;
          try {
            if (client.detached && process.platform !== "win32") process.kill(-pid, "SIGKILL");
            else proc.kill?.("SIGKILL");
          } catch {
            // Ignore ESRCH if already exited.
          }
        };
        const timer = setTimeout(escalateKill, SIGKILL_ESCALATION_MS);
        timer.unref?.();
        client.killTimer = timer;
        proc.once?.("exit", () => {
          if (!client.detached || !isPgidAlive(pid)) {
            clearKillTimer(client);
          }
        });
      }
    }
  } catch {
    // Ignore cleanup errors.
  }
}

const commandExistsCache = new Map<string, boolean>();

function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

const COMMAND_EXISTS_CACHE_MAX = 512;

export function commandExists(cmd: string): boolean {
  const cacheKey = `${process.env.PATH ?? ""}::${cmd}`;
  const cached = commandExistsCache.get(cacheKey);
  if (cached !== undefined) return cached;
  let ok = false;
  if (cmd.includes("/") || cmd.includes(path.sep)) {
    ok = isExecutableFile(cmd);
  } else {
    const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
      if (isExecutableFile(path.join(dir, cmd))) {
        ok = true;
        break;
      }
    }
  }
  if (commandExistsCache.size >= COMMAND_EXISTS_CACHE_MAX) {
    const oldest = commandExistsCache.keys().next();
    if (!oldest.done) commandExistsCache.delete(oldest.value);
  }
  commandExistsCache.set(cacheKey, ok);
  return ok;
}

export function isLspClientWritable(client: Pick<ActiveLspClient, "proc">): boolean {
  const proc = client.proc;
  const stdin = proc?.stdin;
  return Boolean(
    proc &&
      !proc.killed &&
      proc.exitCode === null &&
      (proc.signalCode === null || proc.signalCode === undefined) &&
      stdin &&
      stdin.writable &&
      !stdin.destroyed &&
      !stdin.writableEnded,
  );
}

function assertEditableSize(absPath: string, size: number): void {
  if (size > MAX_LSP_EDIT_FILE_BYTES) {
    throw new Error(`Refusing to read ${absPath}: ${size} bytes exceeds ${MAX_LSP_EDIT_FILE_BYTES}-byte LSP limit`);
  }
}

function readPinnedRegularFile(absPath: string, actionLabel = "read"): { text: string; mode: number } {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(absPath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ELOOP") throw new Error(`Refusing to ${actionLabel} symlink: ${absPath}`);
    if (code === "ENXIO" || code === "EISDIR") {
      throw new Error(`Refusing to ${actionLabel} non-regular file: ${absPath}`);
    }
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing to ${actionLabel} non-regular file: ${absPath}`);
    }
    assertEditableSize(absPath, st.size);
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, st.size)));
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      assertEditableSize(absPath, total);
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const text = total === 0 ? "" : (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total)).toString("utf-8");
    return { text, mode: st.mode & 0o7777 };
  } finally {
    fs.closeSync(fd);
  }
}

/** Reject non-regular or symlink targets for in-place formatting. Does not confine to the workspace root. */
export function assertFormatTarget(absPath: string): number {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(absPath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ELOOP") throw new Error(`Refusing to format symlink: ${absPath}`);
    if (code === "ENXIO" || code === "EISDIR") throw new Error(`Refusing to format non-regular file: ${absPath}`);
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`Refusing to format non-regular file: ${absPath}`);
    assertEditableSize(absPath, st.size);
    return st.mode & 0o7777;
  } finally {
    fs.closeSync(fd);
  }
}

function realpathOfNearestAncestor(target: string, cache: Map<string, string | null>): string {
  let current = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    const cached = cache.get(current);
    if (cached !== undefined) {
      if (cached !== null) {
        return rest.length > 0 ? path.join(cached, ...rest.reverse()) : cached;
      }
    } else {
      let isSymlink = false;
      try {
        const lst = fs.lstatSync(current);
        isSymlink = lst.isSymbolicLink();
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      }
      try {
        const resolved = fs.realpathSync(current);
        cache.set(current, resolved);
        return rest.length > 0 ? path.join(resolved, ...rest.reverse()) : resolved;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (isSymlink) {
          throw new Error(`Rename rejected by workspace confinement: dangling symlink at ${current}`);
        }
        if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
        cache.set(current, null);
      }
    }
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`Cannot resolve path: ${target}`);
    rest.push(path.basename(current));
    current = parent;
  }
}

/** Validate every server-supplied rename target stays inside the workspace root before anything is written. Returns file modes keyed by path (existing files only). */
export function validateWorkspaceWriteTargets(rootDir: string, targets: string[]): Map<string, number> {
  const realRoot = fs.realpathSync(rootDir);
  const realpathCache = new Map<string, string | null>([[path.resolve(rootDir), realRoot]]);
  const modes = new Map<string, number>();
  for (const target of targets) {
    const abs = path.resolve(target);
    let lst: fs.Stats | undefined;
    try {
      lst = fs.lstatSync(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw err;
      lst = undefined;
      realpathCache.set(abs, null);
    }
    const parent = path.dirname(abs);
    const realTarget =
      lst && !lst.isSymbolicLink() && abs !== parent
        ? path.join(realpathOfNearestAncestor(parent, realpathCache), path.basename(abs))
        : realpathOfNearestAncestor(abs, realpathCache);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      throw new Error(`Rename rejected by workspace confinement: ${target} is outside workspace ${realRoot}`);
    }
    if (lst) {
      if (lst.isSymbolicLink()) throw new Error(`Rename rejected by workspace confinement: ${target} is a symlink`);
      if (!lst.isFile()) throw new Error(`Rename rejected by workspace confinement: ${target} is not a regular file`);
      assertEditableSize(abs, lst.size);
      modes.set(abs, lst.mode & 0o7777);
    }
  }
  return modes;
}

function getConfig(state: LspClientState): LspConfig {
  if (!state.config) {
    state.config = loadLspConfig();
  }
  return state.config;
}

function stopReaper(state: LspClientState): void {
  if (state.reaperTimer) {
    clearInterval(state.reaperTimer);
    state.reaperTimer = undefined;
  }
}

function recordCrashFailure(state: LspClientState, key: string): void {
  state.crashState ??= new Map();
  const prev = state.crashState.get(key);
  const failures = (prev?.failures ?? 0) + 1;
  const now = Date.now();
  if (failures >= CIRCUIT_BREAKER_THRESHOLD) {
    setBoundedMap(
      state.crashState,
      key,
      {
        failures,
        openedAt: prev?.openedAt ?? now,
        nextRetryAt: now + CIRCUIT_BREAKER_COOLDOWN_MS,
      },
      MAX_CRASH_STATE_ENTRIES,
    );
    return;
  }
  const jitter = Math.random() * Math.min(CIRCUIT_BREAKER_COOLDOWN_MS, 1000 * 2 ** failures);
  const delayMs = Math.max(250, jitter);
  setBoundedMap(
    state.crashState,
    key,
    {
      failures,
      nextRetryAt: now + delayMs,
    },
    MAX_CRASH_STATE_ENTRIES,
  );
}

function recordClientCrashOnce(state: LspClientState, client: ActiveLspClient): void {
  if (client.crashRecorded) return;
  client.crashRecorded = true;
  const uptimeMs = Date.now() - (client.startedAt ?? client.lastUsed);
  if (uptimeMs >= HEALTHY_UPTIME_RESET_MS) {
    state.crashState?.delete(client.key);
  } else {
    recordCrashFailure(state, client.key);
  }
}

function resetCrashStateIfHealthy(state: LspClientState, client: ActiveLspClient): void {
  if (!state.crashState?.has(client.key)) return;
  const uptimeMs = Date.now() - (client.startedAt ?? client.lastUsed);
  if (uptimeMs >= HEALTHY_UPTIME_RESET_MS) {
    state.crashState.delete(client.key);
  }
}

function cleanupClient(state: LspClientState, client: ActiveLspClient, reason?: Error): void {
  teardownLspClient(client, reason);
  if (state.clients.get(client.key) === client) {
    state.clients.delete(client.key);
  }
  if (state.clients.size === 0) stopReaper(state);
  unregisterStateIfIdle(state);
}

export async function gracefulShutdownClient(
  state: LspClientState,
  client: ActiveLspClient,
  reason?: Error,
): Promise<void> {
  if (client.shuttingDown) return client.shuttingDown;
  client.tearingDown = true;
  if (state.clients.get(client.key) === client) {
    state.clients.delete(client.key);
  }
  if (state.clients.size === 0) stopReaper(state);

  const run = (async () => {
    try {
      const proc = client.proc;
      if (isLspClientWritable(client)) {
        let exited = !isProcRunning(proc) || typeof proc?.once !== "function";
        let closeResolve: (() => void) | undefined;
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        const onExited = () => {
          if (exited) return;
          exited = true;
          if (closeTimer) {
            clearTimeout(closeTimer);
            closeTimer = undefined;
          }
          proc?.removeListener?.("close", onExited);
          proc?.removeListener?.("exit", onExited);
          closeResolve?.();
        };
        if (!exited) {
          proc.once("close", onExited);
          proc.once("exit", onExited);
        }

        try {
          await sendRequest(client, "shutdown", null, SHUTDOWN_TIMEOUT_MS);
        } catch {
          // Ignore shutdown request errors and proceed to exit/teardown.
        }
        try {
          if (isLspClientWritable(client)) {
            await sendNotification(client, "exit");
          }
        } catch {
          // Ignore exit notification errors.
        }
        if (!exited) {
          await new Promise<void>((resolve) => {
            closeResolve = resolve;
            closeTimer = setTimeout(onExited, SHUTDOWN_TIMEOUT_MS);
            closeTimer.unref?.();
          });
        }
      }
    } finally {
      cleanupClient(state, client, reason);
    }
  })();

  client.shuttingDown = run;
  return run;
}

export function shutdownAll(state: LspClientState): void {
  state.shutdownGeneration = (state.shutdownGeneration ?? 0) + 1;
  stopReaper(state);
  state.inFlightClients?.clear();
  for (const c of [...state.clients.values()]) {
    c.tearingDown = true;
    cleanupClient(state, c);
  }
  state.clients.clear();
  state.lastDiagnosticsByFile.clear();
  state.unresolvedErrorsByFile.clear();
  unregisterStateIfIdle(state);
}

export function pruneIdleClients(state: LspClientState): void {
  const idleMs = state.config?.idleTimeoutMs ?? 300_000;
  if (idleMs <= 0) return;
  const cutoff = Date.now() - idleMs;
  for (const c of [...state.clients.values()]) {
    if (c.lastUsed < cutoff && c.pending.size === 0 && c.diagWaiters.size === 0 && !c.tearingDown) {
      void gracefulShutdownClient(state, c, new Error(`LSP server ${c.serverName} idle timeout`));
    }
  }
  if (state.clients.size === 0) stopReaper(state);
}

function startReaper(state: LspClientState): void {
  if (state.reaperTimer || state.clients.size === 0) return;
  const idleMs = state.config?.idleTimeoutMs ?? 300_000;
  if (idleMs <= 0) return;
  const intervalMs = Math.min(60_000, Math.max(5_000, Math.floor(idleMs / 2)));
  const timer = setInterval(() => {
    pruneIdleClients(state);
  }, intervalMs);
  timer.unref?.();
  state.reaperTimer = timer;
}

function writeFrameWithBackpressure(
  client: ActiveLspClient,
  frame: Buffer,
  signal?: AbortSignal,
  onDispatch?: () => void,
): { caller: Promise<void>; queue: Promise<void> } {
  if (signal?.aborted) {
    const err = Promise.reject(new Error("LSP write aborted"));
    return { caller: err, queue: Promise.resolve() };
  }
  if (!isLspClientWritable(client)) {
    const err = Promise.reject(
      new Error(`LSP stdin is not writable (stderr: ${client.stderrLines.slice(-3).join(" | ")})`),
    );
    return { caller: err, queue: Promise.resolve() };
  }
  const stdin = client.proc.stdin;
  let resolveCaller!: () => void;
  let rejectCaller!: (err: Error) => void;
  let resolveQueue!: () => void;
  const caller = new Promise<void>((res, rej) => {
    resolveCaller = res;
    rejectCaller = rej;
  });
  const queue = new Promise<void>((res) => {
    resolveQueue = res;
  });

  let callerSettled = false;
  let queueSettled = false;
  let returned = false;
  let needDrain = false;
  let writeDone = false;

  const cleanupStreams = () => {
    stdin.removeListener?.("drain", onDrain);
    stdin.removeListener?.("close", onClose);
    stdin.removeListener?.("error", onError);
  };
  const cleanupAbort = () => {
    signal?.removeEventListener?.("abort", onAbort);
  };
  const settleQueue = () => {
    if (queueSettled) return;
    queueSettled = true;
    cleanupStreams();
    resolveQueue();
  };
  const settleCaller = (err?: Error) => {
    if (callerSettled) return;
    callerSettled = true;
    cleanupAbort();
    if (err) rejectCaller(err);
    else resolveCaller();
  };
  const tryFinish = () => {
    if (returned && writeDone && !needDrain) {
      settleCaller();
      settleQueue();
    }
  };
  const onDrain = () => {
    needDrain = false;
    tryFinish();
  };
  const onClose = () => {
    settleCaller(new Error("LSP stdin closed during write"));
    settleQueue();
  };
  const onError = (e: unknown) => {
    settleCaller(e instanceof Error ? e : new Error(String(e)));
    settleQueue();
  };
  const onAbort = () => {
    settleCaller(new Error("LSP write aborted"));
    if (!needDrain) {
      settleQueue();
    }
  };

  stdin.once?.("close", onClose);
  stdin.once?.("error", onError);
  signal?.addEventListener?.("abort", onAbort, { once: true });

  try {
    onDispatch?.();
    const ok = stdin.write(frame, (err) => {
      if (err) {
        settleCaller(err instanceof Error ? err : new Error(String(err)));
        settleQueue();
      } else {
        writeDone = true;
        tryFinish();
      }
    });
    returned = true;
    if (ok === false) {
      needDrain = true;
      if (!queueSettled) {
        stdin.once?.("drain", onDrain);
      }
    } else {
      tryFinish();
    }
  } catch (err) {
    settleCaller(err instanceof Error ? err : new Error(String(err)));
    settleQueue();
  }

  return { caller, queue };
}

function enqueueClientWrite(
  client: ActiveLspClient,
  frame: Buffer,
  signal?: AbortSignal,
  onDispatch?: () => void,
): Promise<void> {
  const prev = client.writeQueue ?? Promise.resolve();
  let nextQueue: Promise<void> = Promise.resolve();
  const callerPromise = prev
    .catch(() => {})
    .then(() => {
      const res = writeFrameWithBackpressure(client, frame, signal, onDispatch);
      nextQueue = res.queue;
      return res.caller;
    });
  client.writeQueue = callerPromise
    .then(
      () => nextQueue,
      () => nextQueue,
    )
    .catch(() => {});
  return callerPromise;
}

export async function sendRequest(
  client: ActiveLspClient,
  method: string,
  params: unknown,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<any> {
  if (signal?.aborted) {
    throw new Error(`LSP ${method} aborted`);
  }
  client.lastUsed = Date.now();
  if (!isLspClientWritable(client)) {
    throw new Error(
      `LSP ${method} failed: server stdin is not writable (stderr: ${client.stderrLines.slice(-3).join(" | ")})`,
    );
  }
  if (method !== "shutdown" && client.pending.size >= MAX_PENDING_REQUESTS) {
    throw new Error(`LSP ${method} rejected: pending request limit (${MAX_PENDING_REQUESTS}) exceeded`);
  }

  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15_000;
  const id = client.nextId++;
  const frame = encodeLspMessage({ jsonrpc: "2.0", id, method, params });
  const reqAc = new AbortController();

  return new Promise((resolve, reject) => {
    let settled = false;
    let writeDispatched = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };

    const fail = (err: Error, sendCancel: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      client.pending.delete(id);
      if (!reqAc.signal.aborted) reqAc.abort();
      if (sendCancel && writeDispatched && method !== "shutdown" && isLspClientWritable(client)) {
        void sendNotification(client, "$/cancelRequest", { id }).catch(() => {});
      }
      reject(err);
    };

    const onAbort = () => {
      fail(new Error(`LSP ${method} aborted`), true);
    };

    const onTimeout = () => {
      fail(
        new Error(
          `LSP ${method} timed out after ${effectiveTimeoutMs}ms (stderr: ${client.stderrLines.slice(-3).join(" | ")})`,
        ),
        true,
      );
    };
    const timer = setTimeout(onTimeout, effectiveTimeoutMs);
    timer.unref?.();

    signal?.addEventListener?.("abort", onAbort, { once: true });

    client.pending.set(id, {
      resolve: (v) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(v);
      },
      reject: (e) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(e);
      },
    });

    void enqueueClientWrite(client, frame, reqAc.signal, () => {
      writeDispatched = true;
    }).catch((err) => {
      fail(err instanceof Error ? err : new Error(String(err)), false);
    });
  });
}

export async function sendNotification(client: ActiveLspClient, method: string, params?: unknown): Promise<void> {
  client.lastUsed = Date.now();
  if (!isLspClientWritable(client)) {
    throw new Error(`LSP ${method} notification failed: server stdin is not writable`);
  }
  const payload = params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
  const frame = encodeLspMessage(payload);
  await enqueueClientWrite(client, frame);
}

function pushStderrLine(client: ActiveLspClient, raw: string): void {
  if (!raw) return;
  const capped = raw.length > MAX_STDERR_LINE_CHARS ? `${raw.slice(0, MAX_STDERR_LINE_CHARS - 3)}...` : raw;
  client.stderrLines.push(capped);
  if (client.stderrLines.length > MAX_STDERR_LINES) {
    client.stderrLines.splice(0, client.stderrLines.length - MAX_STDERR_LINES);
  }
}

export function appendStderrChunk(client: ActiveLspClient, chunk: Buffer): void {
  if (chunk.length === 0) return;
  client.stderrDecoder ??= new StringDecoder("utf8");
  const decoded = (client.stderrCarry ?? "") + client.stderrDecoder.write(chunk);
  const parts = decoded.split(/\r?\n/);
  const carry = parts.pop() ?? "";
  client.stderrCarry = carry.length > MAX_STDERR_LINE_CHARS * 2 ? carry.slice(0, MAX_STDERR_LINE_CHARS * 2) : carry;
  for (const raw of parts) {
    pushStderrLine(client, raw);
  }
}

function flushStderrCarry(client: ActiveLspClient): void {
  const tail = (client.stderrCarry ?? "") + (client.stderrDecoder ? client.stderrDecoder.end() : "");
  client.stderrCarry = "";
  if (tail) {
    for (const raw of tail.split(/\r?\n/)) {
      pushStderrLine(client, raw);
    }
  }
}

function sendJsonRpcReply(
  client: ActiveLspClient,
  id: string | number,
  payload: { result: unknown } | { error: { code: number; message: string } },
): void {
  if (!isLspClientWritable(client)) return;
  const frame = encodeLspMessage({ jsonrpc: "2.0", id, ...payload });
  void enqueueClientWrite(client, frame).catch(() => {});
}

async function startLspClient(
  state: LspClientState,
  key: string,
  serverName: string,
  server: LspServerConfig,
  rootDir: string,
): Promise<ActiveLspClient> {
  const gen = state.shutdownGeneration ?? 0;
  const override = resolveServerCommandOverride(serverName);
  let command = override?.command ?? server.command;
  let args = [...(override?.args ?? server.args ?? [])];
  if (!override && !commandExists(command) && server.fallbackCommand && commandExists(server.fallbackCommand)) {
    command = server.fallbackCommand;
    args = [];
  }
  if (serverName === "clangd" && process.platform !== "linux") {
    args = args.filter((a) => a !== "--malloc-trim");
  }
  if (!commandExists(command)) {
    throw new Error(`LSP server binary not found: ${command}`);
  }

  const { spawn } = await import("node:child_process");
  if ((state.shutdownGeneration ?? 0) !== gen) {
    throw new Error(`LSP server ${serverName} startup aborted by shutdown`);
  }
  const detached = process.platform !== "win32";
  const proc = spawn(command, args, {
    cwd: rootDir,
    stdio: ["pipe", "pipe", "pipe"],
    detached,
  });

  const now = Date.now();
  const client: ActiveLspClient = {
    key,
    serverName,
    rootDir,
    proc,
    nextId: 1,
    pending: new Map(),
    diagnostics: new Map(),
    diagWaiters: new Map(),
    openedVersions: new Map(),
    stderrLines: [],
    lastUsed: now,
    supportsPullDiag: false,
    writeQueue: Promise.resolve(),
    pullDiagCache: new Map(),
    openDocContent: new Map(),
    detached,
    startedAt: now,
    lastDiagVersion: new Map(),
    lastSyncChanged: new Map(),
    syncLocks: new Map(),
    positionEncoding: "utf-16",
    stderrDecoder: new StringDecoder("utf8"),
    stderrCarry: "",
  };
  const parser = new LspMessageParser();

  proc.stdin.on("error", () => {
    // Ignore EPIPE on sudden server exit; exit/error handlers tear down pending requests.
  });

  proc.stdout.on("data", (chunk: Buffer) => {
    let messages: Array<{ id?: number | string; method?: string; params?: any; result?: any; error?: any }>;
    try {
      messages = parser.push(chunk) as Array<{
        id?: number | string;
        method?: string;
        params?: any;
        result?: any;
        error?: any;
      }>;
    } catch (err) {
      if (!client.tearingDown) {
        recordClientCrashOnce(state, client);
      }
      cleanupClient(state, client, err instanceof Error ? err : new Error(String(err)));
      return;
    }
    for (const msg of messages) {
      if ((typeof msg.id === "number" || typeof msg.id === "string") && typeof msg.method === "string") {
        if (msg.method === "workspace/configuration") {
          sendJsonRpcReply(client, msg.id, {
            result: buildWorkspaceConfigurationResult(msg.params?.items, server.settings),
          });
        } else if (
          msg.method === "window/workDoneProgress/create" ||
          msg.method === "client/registerCapability" ||
          msg.method === "client/unregisterCapability"
        ) {
          sendJsonRpcReply(client, msg.id, { result: null });
        } else if (msg.method === "workspace/workspaceFolders") {
          sendJsonRpcReply(client, msg.id, {
            result: [{ uri: canonicalizeFileUri(client.rootDir), name: path.basename(client.rootDir) || "workspace" }],
          });
        } else if (msg.method === "workspace/applyEdit") {
          sendJsonRpcReply(client, msg.id, {
            result: { applied: false, failureReason: "Client does not support server-initiated workspace/applyEdit" },
          });
        } else {
          sendJsonRpcReply(client, msg.id, {
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          });
        }
      } else if (typeof msg.id === "number" && (msg.result !== undefined || msg.error !== undefined)) {
        const p = client.pending.get(msg.id);
        if (p) {
          client.pending.delete(msg.id);
          if (msg.error) {
            const rpcErr = new Error(msg.error.message || JSON.stringify(msg.error)) as Error & {
              code?: number;
              data?: unknown;
            };
            if (typeof msg.error.code === "number") rpcErr.code = msg.error.code;
            if (msg.error.data !== undefined) rpcErr.data = msg.error.data;
            p.reject(rpcErr);
          } else {
            p.resolve(msg.result);
          }
        }
      } else if (msg.method === "textDocument/publishDiagnostics" && msg.params?.uri) {
        let uri: string;
        try {
          uri = canonicalizeFileUri(String(msg.params.uri), client.rootDir);
        } catch {
          continue;
        }
        const docVer = typeof msg.params.version === "number" ? msg.params.version : undefined;
        const currentVer = client.openedVersions.get(uri);
        if (docVer !== undefined && currentVer !== undefined && docVer < currentVer) {
          continue;
        }
        client.diagnostics.set(uri, Array.isArray(msg.params.diagnostics) ? msg.params.diagnostics : []);
        client.lastDiagVersion ??= new Map();
        if (docVer !== undefined) {
          client.lastDiagVersion.set(uri, docVer);
        } else if (currentVer !== undefined) {
          client.lastDiagVersion.set(uri, currentVer);
        }
        const waiters = client.diagWaiters.get(uri);
        if (waiters && waiters.length > 0) {
          const remaining: DiagWaiter[] = [];
          for (const w of waiters) {
            if (docVer === undefined || docVer >= w.minVersion) {
              clearTimeout(w.timer);
              w.resolve();
            } else {
              remaining.push(w);
            }
          }
          if (remaining.length > 0) client.diagWaiters.set(uri, remaining);
          else client.diagWaiters.delete(uri);
        }
      }
    }
  });

  proc.stderr.on("data", (chunk: Buffer) => {
    appendStderrChunk(client, chunk);
  });
  proc.stderr.on("end", () => {
    flushStderrCarry(client);
  });

  proc.on("error", (err) => {
    flushStderrCarry(client);
    if (!client.tearingDown) {
      recordClientCrashOnce(state, client);
    }
    cleanupClient(state, client, err instanceof Error ? err : new Error(String(err)));
  });

  proc.on("exit", (code, signal) => {
    flushStderrCarry(client);
    if (!client.tearingDown) {
      recordClientCrashOnce(state, client);
    }
    cleanupClient(state, client, new Error(`LSP server ${serverName} exited (${code ?? signal ?? "unknown"})`));
  });

  registerExitCleanup(state);
  state.clients.set(key, client);
  startReaper(state);

  try {
    const rootUri = canonicalizeFileUri(rootDir);
    const initResult = await sendRequest(client, "initialize", {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: path.basename(rootDir) || "workspace" }],
      capabilities: {
        general: {
          positionEncodings: ["utf-16"],
        },
        workspace: {
          configuration: true,
          workspaceFolders: true,
        },
        textDocument: {
          synchronization: {
            didSave: true,
            willSave: false,
            willSaveWaitUntil: false,
            dynamicRegistration: false,
          },
          publishDiagnostics: { relatedInformation: true },
          diagnostic: { dynamicRegistration: false },
          hover: { contentFormat: ["markdown", "plaintext"] },
        },
        ...(server.capabilities ?? {}),
      },
      initializationOptions: server.settings ?? {},
    });
    if ((state.shutdownGeneration ?? 0) !== gen || client.tearingDown) {
      throw new Error(`LSP server ${serverName} startup aborted by shutdown`);
    }
    client.supportsPullDiag = Boolean(initResult?.capabilities?.diagnosticProvider);
    const rawSync = initResult?.capabilities?.textDocumentSync;
    client.syncKind =
      typeof rawSync === "number"
        ? rawSync
        : rawSync && typeof rawSync.change === "number"
          ? rawSync.change
          : 1;
    const rawPosEnc = initResult?.capabilities?.positionEncoding;
    client.positionEncoding =
      rawPosEnc === "utf-8" || rawPosEnc === "utf-32" || rawPosEnc === "utf-16" ? rawPosEnc : "utf-16";
    await sendNotification(client, "initialized", {});
    if ((state.shutdownGeneration ?? 0) !== gen || client.tearingDown) {
      throw new Error(`LSP server ${serverName} startup aborted by shutdown`);
    }
    return client;
  } catch (err) {
    if (!client.tearingDown && (state.shutdownGeneration ?? 0) === gen) {
      recordClientCrashOnce(state, client);
    }
    cleanupClient(state, client, err instanceof Error ? err : new Error(String(err)));
    throw err;
  }
}

export async function ensureClient(
  state: LspClientState,
  serverName: string,
  server: LspServerConfig,
  rootDir: string,
): Promise<ActiveLspClient> {
  const key = `${serverName}::${rootDir}`;
  const existing = state.clients.get(key);
  if (existing && !existing.tearingDown && isProcAlive(existing.proc)) {
    existing.lastUsed = Date.now();
    resetCrashStateIfHealthy(state, existing);
    return existing;
  }
  if (existing && !existing.tearingDown) {
    cleanupClient(state, existing);
  }

  state.inFlightClients ??= new Map();
  const inFlight = state.inFlightClients.get(key);
  if (inFlight) {
    return inFlight;
  }

  const crash = state.crashState?.get(key);
  if (crash) {
    const now = Date.now();
    if (crash.failures >= CIRCUIT_BREAKER_THRESHOLD) {
      if (now < crash.nextRetryAt) {
        throw new Error(`LSP server ${serverName} unavailable (circuit breaker open after ${crash.failures} failures)`);
      }
      // Allow a single half-open probe after cooldown expires.
      crash.nextRetryAt = now + CIRCUIT_BREAKER_COOLDOWN_MS;
    } else if (now < crash.nextRetryAt) {
      throw new Error(
        `LSP server ${serverName} in crash backoff (retry in ${Math.max(1, Math.ceil(crash.nextRetryAt - now))}ms)`,
      );
    }
  }

  const promise = startLspClient(state, key, serverName, server, rootDir).finally(() => {
    if (state.inFlightClients?.get(key) === promise) {
      state.inFlightClients.delete(key);
    }
    unregisterStateIfIdle(state);
  });
  state.inFlightClients.set(key, promise);
  return promise;
}

function offsetToPosition(
  text: string,
  offset: number,
  encoding: LspPositionEncoding = "utf-16",
): { line: number; character: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      line++;
      lineStart = i + 1;
    } else if (ch === 13) {
      if (i + 1 < clamped && text.charCodeAt(i + 1) === 10) {
        i++;
      }
      line++;
      lineStart = i + 1;
    }
  }
  if (encoding === "utf-16") {
    return { line, character: clamped - lineStart };
  }
  if (encoding === "utf-8") {
    return { line, character: Buffer.byteLength(text.slice(lineStart, clamped), "utf-8") };
  }
  let cp = 0;
  for (let i = lineStart; i < clamped; i++) {
    const ch = text.charCodeAt(i);
    if (isHighSurrogate(ch) && i + 1 < clamped && isLowSurrogate(text.charCodeAt(i + 1))) {
      i++;
    }
    cp++;
  }
  return { line, character: cp };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function computeIncrementalContentChange(
  prevText: string,
  nextText: string,
  encoding: LspPositionEncoding = "utf-16",
): LspTextEdit {
  const minLen = Math.min(prevText.length, nextText.length);
  let prefixLen = 0;
  while (prefixLen < minLen && prevText.charCodeAt(prefixLen) === nextText.charCodeAt(prefixLen)) {
    prefixLen++;
  }
  if (prefixLen > 0) {
    const prevBefore = prevText.charCodeAt(prefixLen - 1);
    const nextAt = nextText.charCodeAt(prefixLen);
    const prevAt = prevText.charCodeAt(prefixLen);
    if (
      (isHighSurrogate(prevBefore) && (isLowSurrogate(prevAt) || isLowSurrogate(nextAt))) ||
      (prevBefore === 13 && (prevAt === 10 || nextAt === 10))
    ) {
      prefixLen--;
    }
  }

  let prevEnd = prevText.length;
  let nextEnd = nextText.length;
  while (
    prevEnd > prefixLen &&
    nextEnd > prefixLen &&
    prevText.charCodeAt(prevEnd - 1) === nextText.charCodeAt(nextEnd - 1)
  ) {
    prevEnd--;
    nextEnd--;
  }
  if (prevEnd < prevText.length && nextEnd < nextText.length) {
    const prevBefore = prevText.charCodeAt(prevEnd - 1);
    const prevAt = prevText.charCodeAt(prevEnd);
    const nextBefore = nextText.charCodeAt(nextEnd - 1);
    const nextAt = nextText.charCodeAt(nextEnd);
    if (
      (isHighSurrogate(prevBefore) && isLowSurrogate(prevAt)) ||
      (isHighSurrogate(nextBefore) && isLowSurrogate(nextAt)) ||
      (prevBefore === 13 && prevAt === 10) ||
      (nextBefore === 13 && nextAt === 10)
    ) {
      prevEnd++;
      nextEnd++;
    }
  }

  return {
    range: {
      start: offsetToPosition(prevText, prefixLen, encoding),
      end: offsetToPosition(prevText, prevEnd, encoding),
    },
    newText: nextText.slice(prefixLen, nextEnd),
  };
}

async function syncDocumentSerialized(client: ActiveLspClient, absPath: string, uri: string): Promise<string> {
  const { text } = readPinnedRegularFile(absPath, "sync");
  const sha256 = createHash("sha256").update(text).digest("hex");

  client.openDocContent ??= new Map();
  client.lastSyncChanged ??= new Map();
  const prevVer = client.openedVersions.get(uri);
  const cached = client.openDocContent.get(uri);

  if (prevVer === undefined) {
    while (client.openedVersions.size >= MAX_OPEN_DOCS) {
      const oldest = client.openedVersions.keys().next();
      if (oldest.done) break;
      const evictUri = oldest.value;
      client.openedVersions.delete(evictUri);
      client.openDocContent.delete(evictUri);
      client.pullDiagCache?.delete(evictUri);
      client.diagnostics.delete(evictUri);
      client.lastDiagVersion?.delete(evictUri);
      client.lastSyncChanged.delete(evictUri);
      await sendNotification(client, "textDocument/didClose", { textDocument: { uri: evictUri } }).catch(() => {});
    }
    client.openedVersions.set(uri, 1);
    client.openDocContent.set(uri, { version: 1, sha256, text });
    client.lastSyncChanged.set(uri, true);
    await sendNotification(client, "textDocument/didOpen", {
      textDocument: { uri, languageId: guessLanguageId(absPath), version: 1, text },
    });
    return uri;
  }

  // Touch LRU order.
  client.openedVersions.delete(uri);
  client.openedVersions.set(uri, prevVer);
  if (cached) {
    client.openDocContent.delete(uri);
    client.openDocContent.set(uri, cached);
  }

  if (cached && cached.sha256 === sha256) {
    client.lastSyncChanged.set(uri, false);
    return uri;
  }

  const nextVer = prevVer + 1;
  client.openedVersions.set(uri, nextVer);
  client.lastSyncChanged.set(uri, true);
  const syncKind = client.syncKind ?? 1;
  if (syncKind === 0) {
    client.openDocContent.set(uri, { version: nextVer, sha256, text });
    return uri;
  }

  const encoding = client.positionEncoding ?? "utf-16";
  const contentChanges =
    syncKind === 2 && cached !== undefined
      ? [computeIncrementalContentChange(cached.text, text, encoding)]
      : [{ text }];

  client.openDocContent.set(uri, { version: nextVer, sha256, text });
  await sendNotification(client, "textDocument/didChange", {
    textDocument: { uri, version: nextVer },
    contentChanges,
  });
  return uri;
}

export async function syncDocument(client: ActiveLspClient, absPath: string): Promise<string> {
  const uri = canonicalizeFileUri(absPath);
  client.syncLocks ??= new Map();
  const prev = client.syncLocks.get(uri) ?? Promise.resolve();
  const run = prev
    .catch(() => {})
    .then(() => syncDocumentSerialized(client, absPath, uri));
  const tracked = run
    .then(
      () => {},
      () => {},
    )
    .finally(() => {
      if (client.syncLocks?.get(uri) === tracked) {
        client.syncLocks.delete(uri);
      }
    });
  client.syncLocks.set(uri, tracked);
  return run;
}

function resolveDiagWaitMs(): number {
  const raw = process.env.PI_LSP_DIAG_WAIT_MS;
  if (!raw) return 250;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 250;
  return Math.min(10_000, Math.floor(n));
}

function waitForPushDiagnostics(
  client: ActiveLspClient,
  uri: string,
  minVersion: number,
  maxWaitMs = resolveDiagWaitMs(),
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("LSP diagnostics wait aborted"));
  }
  if (!isProcAlive(client.proc)) return Promise.resolve();
  if (client.lastSyncChanged?.get(uri) === false) {
    return Promise.resolve();
  }
  const lastVer = client.lastDiagVersion?.get(uri);
  if (minVersion > 0 && lastVer !== undefined && lastVer >= minVersion) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let waiter!: DiagWaiter;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      const list = client.diagWaiters.get(uri);
      if (list) {
        const idx = list.indexOf(waiter);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) client.diagWaiters.delete(uri);
      }
    };
    const done = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("LSP diagnostics wait aborted"));
    };
    const timer = setTimeout(done, maxWaitMs);
    timer.unref?.();
    waiter = { minVersion, resolve: done, timer };
    const list = client.diagWaiters.get(uri) ?? [];
    list.push(waiter);
    client.diagWaiters.set(uri, list);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export async function fetchDiagnostics(
  client: ActiveLspClient,
  uri: string,
  signal?: AbortSignal,
): Promise<LspDiagnostic[]> {
  client.pullDiagCache ??= new Map();
  if (client.supportsPullDiag) {
    const cached = client.pullDiagCache.get(uri);
    const reqParams: { textDocument: { uri: string }; previousResultId?: string } = { textDocument: { uri } };
    if (cached?.resultId) {
      reqParams.previousResultId = cached.resultId;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) {
        throw new Error("LSP textDocument/diagnostic aborted");
      }
      try {
        const res = await sendRequest(client, "textDocument/diagnostic", reqParams, 8000, signal);
        if (res?.kind === "unchanged") {
          const items = cached?.items ?? [];
          client.pullDiagCache.set(uri, {
            resultId: typeof res.resultId === "string" ? res.resultId : cached?.resultId,
            items,
          });
          return items;
        }
        if (Array.isArray(res?.items)) {
          const items = res.items as LspDiagnostic[];
          client.pullDiagCache.set(uri, {
            resultId: typeof res.resultId === "string" ? res.resultId : cached?.resultId,
            items,
          });
          return items;
        }
        break;
      } catch (err) {
        if (signal?.aborted) throw err;
        const rpcErr = err as { code?: unknown; data?: { retriggerRequest?: unknown } } | undefined;
        if (attempt === 0 && rpcErr?.code === -32802 && rpcErr?.data?.retriggerRequest !== false) {
          delete reqParams.previousResultId;
          continue;
        }
        break;
      }
    }
  }
  await waitForPushDiagnostics(client, uri, client.openedVersions.get(uri) ?? 0, resolveDiagWaitMs(), signal);
  return client.diagnostics.get(uri) ?? [];
}

export function boundLspOutput(text: string, maxBytes = MAX_LSP_OUTPUT_BYTES): string {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return text;
  const suffix = "\n(+ output truncated)";
  const suffixBytes = Buffer.byteLength(suffix, "utf-8");
  const useSuffix = maxBytes > suffixBytes;
  const budget = useSuffix ? maxBytes - suffixBytes : Math.max(0, maxBytes);
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf-8") <= budget) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 && isHighSurrogate(text.charCodeAt(lo - 1))) {
    lo--;
  }
  const head = text.slice(0, lo);
  return useSuffix ? `${head}${suffix}` : head;
}

function formatDisplayPath(uriOrPath: string, rootDir?: string): string {
  let filePath = uriOrPath;
  try {
    filePath = uriToFilePath(uriOrPath);
  } catch {
    return uriOrPath;
  }
  if (!rootDir) return filePath;
  const rel = path.relative(rootDir, filePath);
  if (rel === "") return ".";
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) return rel;
  return filePath;
}

export function formatHoverOutput(res: any): string {
  const contents = res?.contents;
  if (!contents) return "No hover info.";
  const renderPart = (part: unknown): string => {
    if (typeof part === "string") return part;
    if (part && typeof part === "object" && "value" in part) {
      const obj = part as { language?: unknown; value?: unknown };
      const val = String(obj.value ?? "");
      if (typeof obj.language === "string" && obj.language) {
        return `\`\`\`${obj.language}\n${val}\n\`\`\``;
      }
      return val;
    }
    return JSON.stringify(part);
  };
  const body = Array.isArray(contents)
    ? contents.map(renderPart).filter(Boolean).join("\n---\n")
    : renderPart(contents);
  return boundLspOutput(body || "No hover info.");
}

export function formatLocationsOutput(res: any, rootDir?: string, emptyMsg = "No locations."): string {
  const items: any[] = Array.isArray(res) ? res : res ? [res] : [];
  if (items.length === 0) return emptyMsg;
  const shown = items.slice(0, MAX_LSP_LOCATIONS);
  const lines = shown.map((loc) => {
    const uri = String(loc?.uri ?? loc?.targetUri ?? "");
    const range = loc?.range ?? loc?.targetSelectionRange ?? loc?.targetRange;
    const line = (range?.start?.line ?? 0) + 1;
    const col = (range?.start?.character ?? 0) + 1;
    return `${formatDisplayPath(uri, rootDir)}:${line}:${col}`;
  });
  if (items.length > MAX_LSP_LOCATIONS) {
    lines.push(`(+ ${items.length - MAX_LSP_LOCATIONS} more omitted)`);
  }
  return boundLspOutput(lines.join("\n"));
}

interface FlatSymbolItem {
  path: string;
  line: number;
  col: number;
  kind: string;
  name: string;
  detail?: string;
}

interface SymbolCollectState {
  shown: FlatSymbolItem[];
  total: number;
  truncated: boolean;
}

function collectSymbolItems(
  items: any[],
  rootDir: string | undefined,
  parentName: string | undefined,
  acc: SymbolCollectState,
  depth = 0,
): void {
  if (depth > MAX_SYMBOL_DEPTH || acc.truncated) return;
  for (const item of items) {
    if (acc.total >= MAX_SYMBOL_SCAN) {
      acc.truncated = true;
      return;
    }
    if (!item || typeof item !== "object") continue;
    acc.total++;
    const name = String(item.name ?? "<unnamed>");
    if (acc.shown.length < MAX_LSP_SYMBOLS) {
      const kindNum = typeof item.kind === "number" ? item.kind : 0;
      const kind = SYMBOL_KIND_NAMES[kindNum] ?? `Kind(${kindNum})`;
      if (item.location?.uri) {
        const range = item.location.range;
        acc.shown.push({
          path: formatDisplayPath(String(item.location.uri), rootDir),
          line: (range?.start?.line ?? 0) + 1,
          col: (range?.start?.character ?? 0) + 1,
          kind,
          name,
          detail: typeof item.containerName === "string" && item.containerName ? item.containerName : undefined,
        });
      } else {
        const range = item.selectionRange ?? item.range;
        const detail =
          typeof item.detail === "string" && item.detail
            ? item.detail
            : parentName
              ? `in ${parentName}`
              : undefined;
        acc.shown.push({
          path: "",
          line: (range?.start?.line ?? 0) + 1,
          col: (range?.start?.character ?? 0) + 1,
          kind,
          name,
          detail,
        });
      }
    }
    if (!item.location?.uri && Array.isArray(item.children) && item.children.length > 0 && depth < MAX_SYMBOL_DEPTH) {
      collectSymbolItems(item.children, rootDir, name, acc, depth + 1);
    }
  }
}

export function formatSymbolsOutput(res: any, rootDir?: string): string {
  const raw = Array.isArray(res) ? res : [];
  if (raw.length === 0) return "No symbols.";
  const acc: SymbolCollectState = { shown: [], total: 0, truncated: false };
  collectSymbolItems(raw, rootDir, undefined, acc, 0);
  if (acc.shown.length === 0) return "No symbols.";
  const lines = acc.shown.map((s) => {
    const loc = s.path ? `${s.path}:${s.line}:${s.col}` : `${s.line}:${s.col}`;
    const tail = s.detail ? ` (${s.detail})` : "";
    return `${loc} [${s.kind}] ${s.name}${tail}`;
  });
  if (acc.truncated) {
    lines.push(`(+ ${acc.total - MAX_LSP_SYMBOLS}+ more omitted)`);
  } else if (acc.total > MAX_LSP_SYMBOLS) {
    lines.push(`(+ ${acc.total - MAX_LSP_SYMBOLS} more omitted)`);
  }
  return boundLspOutput(lines.join("\n"));
}

export function formatCodeActionsOutput(res: any): string {
  const items = Array.isArray(res) ? res : [];
  if (items.length === 0) return "No code actions.";
  const shown = items.slice(0, MAX_LSP_CODE_ACTIONS);
  const lines = shown.map((a) => {
    const title = String(a?.title ?? "<untitled>");
    const kind = typeof a?.kind === "string" && a.kind ? a.kind : typeof a?.command === "string" ? "command" : "action";
    const pref = a?.isPreferred ? " (preferred)" : "";
    return `[${kind}] ${title}${pref}`;
  });
  if (items.length > MAX_LSP_CODE_ACTIONS) {
    lines.push(`(+ ${items.length - MAX_LSP_CODE_ACTIONS} more omitted)`);
  }
  return boundLspOutput(lines.join("\n"));
}

export function formatRenamePreviewOutput(edit: any, rootDir?: string): string {
  if (!edit || typeof edit !== "object") return "No rename changes.";
  const lines: string[] = [];
  if (Array.isArray(edit.documentChanges)) {
    const countsByFile = new Map<string, number>();
    for (const ch of edit.documentChanges) {
      if (ch && typeof ch === "object" && typeof ch.kind === "string") {
        const target = ch.uri ?? (ch.oldUri && ch.newUri ? `${ch.oldUri} -> ${ch.newUri}` : "");
        lines.push(`[${ch.kind}] ${formatDisplayPath(String(target), rootDir)}`);
        continue;
      }
      const uri = ch?.textDocument?.uri;
      if (typeof uri === "string" && Array.isArray(ch?.edits)) {
        const display = formatDisplayPath(uri, rootDir);
        countsByFile.set(display, (countsByFile.get(display) ?? 0) + ch.edits.length);
      }
    }
    for (const [file, count] of countsByFile) {
      lines.push(`${file}: ${count} edit(s)`);
    }
  } else if (edit.changes && typeof edit.changes === "object") {
    for (const [uri, edits] of Object.entries(edit.changes as Record<string, unknown>)) {
      const count = Array.isArray(edits) ? edits.length : 0;
      lines.push(`${formatDisplayPath(uri, rootDir)}: ${count} edit(s)`);
    }
  }
  if (lines.length === 0) return "No rename changes.";
  if (lines.length > MAX_LSP_LOCATIONS) {
    const extra = lines.length - MAX_LSP_LOCATIONS;
    lines.splice(MAX_LSP_LOCATIONS);
    lines.push(`(+ ${extra} more omitted)`);
  }
  return boundLspOutput(lines.join("\n"));
}

export function handleLspToolCall(
  state: LspClientState,
  cmd: string,
): { block: true; reason: string } | undefined {
  if (!isGitCommitOrPushCommand(cmd)) return;

  const blocking = [...state.unresolvedErrorsByFile.entries()].filter(([, n]) => n > 0);
  if (blocking.length === 0) return;

  const summary = blocking.map(([f, n]) => `${path.basename(uriToFilePath(f))}(${n})`).join(", ");
  return {
    block: true,
    reason: `Commit Guard (pi-lens): unresolved LSP errors in ${summary}. Fix diagnostics or run lsp diagnostics before commit/push.`,
  };
}

export async function handleLspToolResult(
  state: LspClientState,
  event: { content: any[] },
  ctx: { cwd: string },
  rawPath: string,
): Promise<{ content: any[] } | undefined> {
  const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath);
  if (!fs.existsSync(absPath)) return;

  const match = matchLspServerForFile(getConfig(state), absPath, ctx.cwd);
  if (!match) return;
  pruneIdleClients(state);
  const key = `${match.serverName}::${match.rootDir}`;
  const existing = state.clients.get(key);
  const active = existing && !existing.tearingDown && isProcAlive(existing.proc);
  if (!active && process.env.PI_LSP_DIAGNOSTICS_ON_EDIT !== "1") return;
  try {
    const client = await ensureClient(state, match.serverName, match.server, match.rootDir);
    const uri = await syncDocument(client, absPath);
    const diags = await fetchDiagnostics(client, uri);
    const prev = state.lastDiagnosticsByFile.get(uri) ?? [];
    setBoundedMap(state.lastDiagnosticsByFile, uri, diags, MAX_LAST_DIAGNOSTICS_FILES);
    const errCount = diags.filter((d) => (d.severity ?? 1) === 1).length;
    if (errCount > 0) setBoundedMap(state.unresolvedErrorsByFile, uri, errCount, MAX_LAST_DIAGNOSTICS_FILES);
    else state.unresolvedErrorsByFile.delete(uri);

    const delta = computeDeltaDiagnostics(prev, diags, true);
    const report = formatDeltaDiagnosticsReport(rawPath, delta, true, MAX_LSP_DIAGNOSTIC_ITEMS);
    if (!report) return;
    return {
      content: [...event.content, { type: "text" as const, text: `\n[LSP diagnostics]\n${boundLspOutput(report)}` }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const reason = msg.includes("timed out")
      ? "timeout"
      : msg.includes("not found") || msg.includes("unavailable")
        ? "unavailable"
        : "cold";
    return {
      content: [...event.content, { type: "text" as const, text: `\n${formatHonestyNotice(match.serverName, reason)}` }],
    };
  }
}

export async function executeLspTool(
  state: LspClientState,
  params: {
    action: string;
    file?: string;
    line?: number;
    character?: number;
    query?: string;
    apply?: boolean;
  },
  ctx: { cwd: string },
  signal?: AbortSignal,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError?: boolean }> {
  if (signal?.aborted) {
    return { content: [{ type: "text", text: "LSP operation aborted." }], details: {}, isError: true };
  }
  pruneIdleClients(state);
  if (params.action === "status") {
    const list = [...state.clients.values()].map((c) => `${c.serverName} (${c.rootDir}) pid=${c.proc.pid}`);
    return {
      content: [{ type: "text", text: list.length ? list.join("\n") : "No active LSP servers." }],
      details: { activeCount: list.length },
    };
  }
  if (params.action === "reload") {
    shutdownAll(state);
    state.crashState?.clear();
    state.config = loadLspConfig();
    return {
      content: [{ type: "text", text: `Reloaded LSP config (${Object.keys(state.config.servers).length} servers).` }],
      details: { serverCount: Object.keys(state.config.servers).length },
    };
  }

  if (!params.file) {
    return { content: [{ type: "text", text: `LSP action '${params.action}' requires 'file'.` }], details: {}, isError: true };
  }
  const absPath = path.isAbsolute(params.file) ? params.file : path.resolve(ctx.cwd, params.file);
  const match = matchLspServerForFile(getConfig(state), absPath, ctx.cwd);
  if (!match) {
    return { content: [{ type: "text", text: `No LSP server configured for ${params.file}.` }], details: {}, isError: true };
  }

  try {
    const client = await ensureClient(state, match.serverName, match.server, match.rootDir);
    if (signal?.aborted) {
      return { content: [{ type: "text", text: "LSP operation aborted." }], details: {}, isError: true };
    }
    const uri = await syncDocument(client, absPath);
    const safeLine = typeof params.line === "number" && Number.isFinite(params.line) ? Math.floor(params.line) : 1;
    const safeChar =
      typeof params.character === "number" && Number.isFinite(params.character) ? Math.floor(params.character) : 1;
    const pos = { line: Math.max(0, safeLine - 1), character: Math.max(0, safeChar - 1) };

    if (params.action === "diagnostics") {
      const diags = await fetchDiagnostics(client, uri, signal);
      setBoundedMap(state.lastDiagnosticsByFile, uri, diags, MAX_LAST_DIAGNOSTICS_FILES);
      const errCount = diags.filter((d) => (d.severity ?? 1) === 1).length;
      if (errCount > 0) setBoundedMap(state.unresolvedErrorsByFile, uri, errCount, MAX_LAST_DIAGNOSTICS_FILES);
      else state.unresolvedErrorsByFile.delete(uri);
      const report = formatDiagnosticsReport(params.file, diags, false, MAX_LSP_DIAGNOSTIC_ITEMS);
      return {
        content: [{ type: "text", text: report ? boundLspOutput(report) : "No diagnostics." }],
        details: { count: diags.length },
      };
    }
    if (params.action === "hover") {
      const res = await sendRequest(client, "textDocument/hover", { textDocument: { uri }, position: pos }, 15_000, signal);
      return { content: [{ type: "text", text: formatHoverOutput(res) }], details: {} };
    }
    if (params.action === "definition" || params.action === "type_definition" || params.action === "implementation") {
      const methodMap = {
        definition: "textDocument/definition",
        type_definition: "textDocument/typeDefinition",
        implementation: "textDocument/implementation",
      } as const;
      const res = await sendRequest(client, methodMap[params.action], { textDocument: { uri }, position: pos }, 15_000, signal);
      return { content: [{ type: "text", text: formatLocationsOutput(res, client.rootDir) }], details: {} };
    }
    if (params.action === "references") {
      const res = await sendRequest(
        client,
        "textDocument/references",
        { textDocument: { uri }, position: pos, context: { includeDeclaration: true } },
        15_000,
        signal,
      );
      return { content: [{ type: "text", text: formatLocationsOutput(res, client.rootDir, "No references.") }], details: {} };
    }
    if (params.action === "symbols") {
      const res = await sendRequest(client, "textDocument/documentSymbol", { textDocument: { uri } }, 15_000, signal);
      return { content: [{ type: "text", text: formatSymbolsOutput(res, client.rootDir) }], details: {} };
    }
    if (params.action === "workspace_symbols") {
      const res = await sendRequest(client, "workspace/symbol", { query: params.query ?? "" }, 15_000, signal);
      return { content: [{ type: "text", text: formatSymbolsOutput(res, client.rootDir) }], details: {} };
    }
    if (params.action === "format") {
      validateWorkspaceWriteTargets(client.rootDir, [absPath]);
      const edits = (await sendRequest(
        client,
        "textDocument/formatting",
        { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } },
        15_000,
        signal,
      )) as LspTextEdit[] | null;
      if (!Array.isArray(edits) || edits.length === 0) {
        return { content: [{ type: "text", text: "No formatting changes." }], details: { editCount: 0 } };
      }
      const { text, mode } = readPinnedRegularFile(absPath, "format");
      const updated = applyNonOverlappingTextEdits(text, edits, client.positionEncoding ?? "utf-16");
      writeFileAtomic(absPath, updated, { mode, followSymlinks: false, durable: true });
      await syncDocument(client, absPath).catch(() => {});
      return {
        content: [{ type: "text", text: `Formatted ${params.file} (${edits.length} edits).` }],
        details: { editCount: edits.length },
      };
    }
    if (params.action === "rename") {
      const edit = await sendRequest(
        client,
        "textDocument/rename",
        { textDocument: { uri }, position: pos, newName: params.query ?? "" },
        15_000,
        signal,
      );
      const hasDocChanges = Array.isArray(edit?.documentChanges) && edit.documentChanges.length > 0;
      const hasChanges = Boolean(edit?.changes && Object.keys(edit.changes).length > 0);
      if (!params.apply || (!hasDocChanges && !hasChanges)) {
        return {
          content: [{ type: "text", text: formatRenamePreviewOutput(edit, client.rootDir) }],
          details: { applied: false },
        };
      }

      const assertFileUri = (rawUri: string): string => {
        if (!FILE_URI_PREFIX_RE.test(rawUri)) {
          throw new Error(`Refusing non-file URI in WorkspaceEdit: ${rawUri}`);
        }
        return uriToFilePath(rawUri);
      };

      const batches: Array<{ p: string; version?: number | null; edits: LspTextEdit[] }> = [];
      const allTargets: string[] = [];
      const unsupportedOps: string[] = [];

      if (hasDocChanges) {
        for (const change of edit.documentChanges as Array<Record<string, unknown>>) {
          if (change && typeof change === "object" && typeof change.kind === "string") {
            unsupportedOps.push(change.kind);
            if (typeof change.uri === "string") allTargets.push(assertFileUri(change.uri));
            if (typeof change.oldUri === "string") allTargets.push(assertFileUri(change.oldUri));
            if (typeof change.newUri === "string") allTargets.push(assertFileUri(change.newUri));
            continue;
          }
          const td = change?.textDocument as { uri?: string; version?: number | null } | undefined;
          if (td && typeof td.uri === "string" && Array.isArray(change.edits)) {
            const p = assertFileUri(td.uri);
            allTargets.push(p);
            batches.push({ p, version: td.version, edits: change.edits as LspTextEdit[] });
          }
        }
      } else if (hasChanges) {
        for (const [docUri, docEdits] of Object.entries(edit.changes as Record<string, LspTextEdit[]>)) {
          const p = assertFileUri(docUri);
          allTargets.push(p);
          batches.push({ p, edits: docEdits });
        }
      }

      const modes = validateWorkspaceWriteTargets(client.rootDir, allTargets);
      if (unsupportedOps.length > 0) {
        throw new Error(`Refusing unsupported WorkspaceEdit resource operation(s): ${unsupportedOps.join(", ")}`);
      }
      for (const batch of batches) {
        if (typeof batch.version === "number") {
          const canonicalUri = canonicalizeFileUri(batch.p);
          const currentVer = client.openedVersions.get(canonicalUri);
          if (currentVer !== undefined && batch.version !== currentVer) {
            throw new Error(
              `Refusing stale LSP rename edit for ${batch.p}: expected document version ${currentVer}, got ${batch.version}`,
            );
          }
        }
      }

      const encoding = client.positionEncoding ?? "utf-16";
      const contentByPath = new Map<string, { text: string; mode: number | undefined }>();
      for (const { p, edits } of batches) {
        const abs = path.resolve(p);
        let canonicalPath = abs;
        try {
          canonicalPath = fs.realpathSync(abs);
        } catch {
          // readPinnedRegularFile will surface ENOENT or access errors.
        }
        let entry = contentByPath.get(canonicalPath);
        if (!entry) {
          const pinned = readPinnedRegularFile(canonicalPath, "rename");
          entry = { text: pinned.text, mode: modes.get(abs) ?? modes.get(canonicalPath) ?? pinned.mode };
        }
        entry.text = applyNonOverlappingTextEdits(entry.text, edits, encoding);
        contentByPath.set(canonicalPath, entry);
      }

      let count = 0;
      for (const [resolvedPath, { text: updated, mode }] of contentByPath) {
        writeFileAtomic(resolvedPath, updated, { mode, followSymlinks: false, durable: true });
        count++;
      }
      for (const resolvedPath of contentByPath.keys()) {
        const docUri = canonicalizeFileUri(resolvedPath);
        if (client.openedVersions.has(docUri)) {
          await syncDocument(client, resolvedPath).catch(() => {});
        }
      }
      return {
        content: [{ type: "text", text: `Applied rename across ${count} file(s).` }],
        details: { applied: true, fileCount: count },
      };
    }
    const actions = await sendRequest(
      client,
      "textDocument/codeAction",
      {
        textDocument: { uri },
        range: { start: pos, end: pos },
        context: { diagnostics: client.diagnostics.get(uri) ?? [] },
      },
      15_000,
      signal,
    );
    return { content: [{ type: "text", text: formatCodeActionsOutput(actions) }], details: {} };
  } catch (err) {
    return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], details: {}, isError: true };
  }
}
