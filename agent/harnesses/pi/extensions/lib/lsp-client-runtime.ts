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
}

export interface LspClientState {
  config: LspConfig | undefined;
  clients: Map<string, ActiveLspClient>;
  lastDiagnosticsByFile: Map<string, LspDiagnostic[]>;
  unresolvedErrorsByFile: Map<string, number>;
  reaperTimer: ReturnType<typeof setInterval> | undefined;
  inFlightClients?: Map<string, Promise<ActiveLspClient>>;
  crashState?: Map<string, CrashStateEntry>;
}

export const MAX_LSP_EDIT_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_PENDING_REQUESTS = 64;
export const MAX_OPEN_DOCS = 64;
export const MAX_LSP_OUTPUT_BYTES = 16 * 1024;
export const MAX_LSP_LOCATIONS = 50;
export const MAX_LSP_SYMBOLS = 80;
export const MAX_LSP_CODE_ACTIONS = 20;
const MAX_LSP_DIAGNOSTIC_ITEMS = 50;
const MAX_STDERR_LINES = 30;
const MAX_STDERR_LINE_CHARS = 512;
const CIRCUIT_BREAKER_THRESHOLD = 5;
const CIRCUIT_BREAKER_COOLDOWN_MS = 60_000;
const HEALTHY_UPTIME_RESET_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 1_500;
const SIGKILL_ESCALATION_MS = 1_500;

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

const activeStates = new Set<LspClientState>();
let exitHookRegistered = false;

function registerExitCleanup(state: LspClientState): void {
  activeStates.add(state);
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const s of [...activeStates]) {
      try {
        shutdownAll(s);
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

    if (isProcRunning(proc)) {
      if (!proc.killed) {
        killProcTarget(client, "SIGTERM");
      }
      if (typeof proc.pid === "number" && proc.pid > 0 && !client.killTimer) {
        const pid = proc.pid;
        const timer = setTimeout(() => {
          client.killTimer = undefined;
          if (isProcRunning(proc)) {
            try {
              if (client.detached && process.platform !== "win32") {
                process.kill(-pid, "SIGKILL");
              } else {
                proc.kill?.("SIGKILL");
              }
            } catch {
              // Ignore ESRCH if already exited.
            }
          }
        }, SIGKILL_ESCALATION_MS);
        timer.unref?.();
        client.killTimer = timer;
        proc.once?.("exit", () => {
          clearKillTimer(client);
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
      try {
        const resolved = fs.realpathSync(current);
        cache.set(current, resolved);
        return rest.length > 0 ? path.join(resolved, ...rest.reverse()) : resolved;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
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
    state.crashState.set(key, {
      failures,
      openedAt: prev?.openedAt ?? now,
      nextRetryAt: now + CIRCUIT_BREAKER_COOLDOWN_MS,
    });
    return;
  }
  const jitter = Math.random() * Math.min(CIRCUIT_BREAKER_COOLDOWN_MS, 1000 * 2 ** failures);
  state.crashState.set(key, {
    failures,
    nextRetryAt: now + jitter,
  });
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
        const closePromise = new Promise<void>((resolve) => {
          if (!isProcRunning(proc) || typeof proc?.once !== "function") {
            resolve();
            return;
          }
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            proc.removeListener?.("close", finish);
            proc.removeListener?.("exit", finish);
            resolve();
          };
          const timer = setTimeout(finish, SHUTDOWN_TIMEOUT_MS);
          timer.unref?.();
          proc.once("close", finish);
          proc.once("exit", finish);
        });

        try {
          await sendRequest(client, "shutdown", null, SHUTDOWN_TIMEOUT_MS);
        } catch {
          // Ignore shutdown request errors and proceed to exit/teardown.
        }
        try {
          if (isLspClientWritable(client)) {
            await sendNotification(client, "exit", null);
          }
        } catch {
          // Ignore exit notification errors.
        }
        await closePromise;
      }
    } finally {
      cleanupClient(state, client, reason);
    }
  })();

  client.shuttingDown = run;
  return run;
}

export function shutdownAll(state: LspClientState): void {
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

function writeFrameWithBackpressure(client: ActiveLspClient, frame: Buffer, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("LSP write aborted"));
  }
  if (!isLspClientWritable(client)) {
    return Promise.reject(
      new Error(`LSP stdin is not writable (stderr: ${client.stderrLines.slice(-3).join(" | ")})`),
    );
  }
  const stdin = client.proc.stdin;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let returned = false;
    let needDrain = false;
    let writeDone = false;

    const cleanup = () => {
      stdin.removeListener?.("drain", onDrain);
      stdin.removeListener?.("close", onClose);
      stdin.removeListener?.("error", onError);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const tryResolve = () => {
      if (returned && writeDone && !needDrain) finish();
    };
    const onDrain = () => {
      needDrain = false;
      tryResolve();
    };
    const onClose = () => {
      finish(new Error("LSP stdin closed during write"));
    };
    const onError = (e: unknown) => {
      finish(e instanceof Error ? e : new Error(String(e)));
    };
    const onAbort = () => {
      finish(new Error("LSP write aborted"));
    };

    stdin.once?.("close", onClose);
    stdin.once?.("error", onError);
    signal?.addEventListener?.("abort", onAbort, { once: true });

    try {
      const ok = stdin.write(frame, (err) => {
        if (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        } else {
          writeDone = true;
          tryResolve();
        }
      });
      returned = true;
      if (ok === false) {
        needDrain = true;
        if (!settled) {
          stdin.once?.("drain", onDrain);
        }
      } else {
        tryResolve();
      }
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function enqueueClientWrite(client: ActiveLspClient, frame: Buffer, signal?: AbortSignal): Promise<void> {
  const prev = client.writeQueue ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => writeFrameWithBackpressure(client, frame, signal));
  client.writeQueue = next.catch(() => {});
  return next;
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

  const id = client.nextId++;
  const frame = encodeLspMessage({ jsonrpc: "2.0", id, method, params });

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
      if (sendCancel && writeDispatched && method !== "shutdown" && isLspClientWritable(client)) {
        void sendNotification(client, "$/cancelRequest", { id }).catch(() => {});
      }
      reject(err);
    };

    const onAbort = () => {
      fail(new Error(`LSP ${method} aborted`), true);
    };

    const timer = setTimeout(() => {
      fail(
        new Error(
          `LSP ${method} timed out after ${timeoutMs}ms (stderr: ${client.stderrLines.slice(-3).join(" | ")})`,
        ),
        true,
      );
    }, timeoutMs);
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

    writeDispatched = true;
    void enqueueClientWrite(client, frame, signal).catch((err) => {
      fail(err instanceof Error ? err : new Error(String(err)), false);
    });
  });
}

export async function sendNotification(client: ActiveLspClient, method: string, params: unknown): Promise<void> {
  client.lastUsed = Date.now();
  if (!isLspClientWritable(client)) {
    throw new Error(`LSP ${method} notification failed: server stdin is not writable`);
  }
  const frame = encodeLspMessage({ jsonrpc: "2.0", method, params });
  await enqueueClientWrite(client, frame);
}

export function appendStderrChunk(client: ActiveLspClient, chunk: Buffer): void {
  const lines = chunk.toString("utf-8").split(/\r?\n/).filter(Boolean);
  for (const raw of lines) {
    const capped = raw.length > MAX_STDERR_LINE_CHARS ? `${raw.slice(0, MAX_STDERR_LINE_CHARS - 3)}...` : raw;
    client.stderrLines.push(capped);
  }
  if (client.stderrLines.length > MAX_STDERR_LINES) {
    client.stderrLines.splice(0, client.stderrLines.length - MAX_STDERR_LINES);
  }
}

async function startLspClient(
  state: LspClientState,
  key: string,
  serverName: string,
  server: LspServerConfig,
  rootDir: string,
): Promise<ActiveLspClient> {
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
  };
  const parser = new LspMessageParser();

  proc.stdin.on("error", () => {
    // Ignore EPIPE on sudden server exit; exit/error handlers tear down pending requests.
  });

  proc.stdout.on("data", (chunk: Buffer) => {
    let messages: Array<{ id?: number; method?: string; params?: any; result?: any; error?: any }>;
    try {
      messages = parser.push(chunk) as Array<{ id?: number; method?: string; params?: any; result?: any; error?: any }>;
    } catch (err) {
      if (!client.tearingDown) {
        recordClientCrashOnce(state, client);
      }
      cleanupClient(state, client, err instanceof Error ? err : new Error(String(err)));
      return;
    }
    for (const msg of messages) {
      if (typeof msg.id === "number" && (msg.result !== undefined || msg.error !== undefined)) {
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
        const uri = canonicalizeFileUri(String(msg.params.uri), client.rootDir);
        client.diagnostics.set(uri, Array.isArray(msg.params.diagnostics) ? msg.params.diagnostics : []);
        const waiters = client.diagWaiters.get(uri);
        if (waiters && waiters.length > 0) {
          const docVer = typeof msg.params.version === "number" ? msg.params.version : undefined;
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

  proc.on("error", (err) => {
    if (!client.tearingDown) {
      recordClientCrashOnce(state, client);
    }
    cleanupClient(state, client, err instanceof Error ? err : new Error(String(err)));
  });

  proc.on("exit", (code, signal) => {
    if (!client.tearingDown) {
      recordClientCrashOnce(state, client);
    }
    cleanupClient(state, client, new Error(`LSP server ${serverName} exited (${code ?? signal ?? "unknown"})`));
  });

  registerExitCleanup(state);
  state.clients.set(key, client);
  startReaper(state);

  try {
    const initResult = await sendRequest(client, "initialize", {
      processId: process.pid,
      rootUri: canonicalizeFileUri(rootDir),
      capabilities: {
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
    client.supportsPullDiag = Boolean(initResult?.capabilities?.diagnosticProvider);
    const rawSync = initResult?.capabilities?.textDocumentSync;
    client.syncKind =
      typeof rawSync === "number"
        ? rawSync
        : rawSync && typeof rawSync.change === "number"
          ? rawSync.change
          : 1;
    await sendNotification(client, "initialized", {});
    return client;
  } catch (err) {
    if (!client.tearingDown) {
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

function offsetToPosition(text: string, offset: number): { line: number; character: number } {
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: offset - lineStart };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function computeIncrementalContentChange(prevText: string, nextText: string): LspTextEdit {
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
      start: offsetToPosition(prevText, prefixLen),
      end: offsetToPosition(prevText, prevEnd),
    },
    newText: nextText.slice(prefixLen, nextEnd),
  };
}

export async function syncDocument(client: ActiveLspClient, absPath: string): Promise<string> {
  const { text } = readPinnedRegularFile(absPath, "sync");
  const uri = canonicalizeFileUri(absPath);
  const sha256 = createHash("sha256").update(text).digest("hex");

  client.openDocContent ??= new Map();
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
      await sendNotification(client, "textDocument/didClose", { textDocument: { uri: evictUri } }).catch(() => {});
    }
    client.openedVersions.set(uri, 1);
    client.openDocContent.set(uri, { version: 1, sha256, text });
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
    return uri;
  }

  const nextVer = prevVer + 1;
  client.openedVersions.set(uri, nextVer);
  const syncKind = client.syncKind ?? 1;
  if (syncKind === 0) {
    client.openDocContent.set(uri, { version: nextVer, sha256, text });
    return uri;
  }

  const contentChanges =
    syncKind === 2 && cached !== undefined ? [computeIncrementalContentChange(cached.text, text)] : [{ text }];

  client.openDocContent.set(uri, { version: nextVer, sha256, text });
  await sendNotification(client, "textDocument/didChange", {
    textDocument: { uri, version: nextVer },
    contentChanges,
  });
  return uri;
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
): Promise<void> {
  if (!isProcAlive(client.proc)) return Promise.resolve();
  return new Promise((resolve) => {
    let waiter!: DiagWaiter;
    const done = () => {
      const list = client.diagWaiters.get(uri);
      if (list) {
        const idx = list.indexOf(waiter);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) client.diagWaiters.delete(uri);
      }
      resolve();
    };
    const timer = setTimeout(done, maxWaitMs);
    timer.unref?.();
    waiter = { minVersion, resolve: done, timer };
    const list = client.diagWaiters.get(uri) ?? [];
    list.push(waiter);
    client.diagWaiters.set(uri, list);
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
          continue;
        }
        break;
      }
    }
  }
  await waitForPushDiagnostics(client, uri, client.openedVersions.get(uri) ?? 0);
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
  const filePath = uriToFilePath(uriOrPath);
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

function collectSymbolItems(
  items: any[],
  rootDir: string | undefined,
  parentName: string | undefined,
  out: FlatSymbolItem[],
): void {
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const kindNum = typeof item.kind === "number" ? item.kind : 0;
    const kind = SYMBOL_KIND_NAMES[kindNum] ?? `Kind(${kindNum})`;
    const name = String(item.name ?? "<unnamed>");
    if (item.location?.uri) {
      const range = item.location.range;
      out.push({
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
      out.push({
        path: "",
        line: (range?.start?.line ?? 0) + 1,
        col: (range?.start?.character ?? 0) + 1,
        kind,
        name,
        detail,
      });
      if (Array.isArray(item.children) && item.children.length > 0) {
        collectSymbolItems(item.children, rootDir, name, out);
      }
    }
  }
}

export function formatSymbolsOutput(res: any, rootDir?: string): string {
  const raw = Array.isArray(res) ? res : [];
  if (raw.length === 0) return "No symbols.";
  const flat: FlatSymbolItem[] = [];
  collectSymbolItems(raw, rootDir, undefined, flat);
  if (flat.length === 0) return "No symbols.";
  const shown = flat.slice(0, MAX_LSP_SYMBOLS);
  const lines = shown.map((s) => {
    const loc = s.path ? `${s.path}:${s.line}:${s.col}` : `${s.line}:${s.col}`;
    const tail = s.detail ? ` (${s.detail})` : "";
    return `${loc} [${s.kind}] ${s.name}${tail}`;
  });
  if (flat.length > MAX_LSP_SYMBOLS) {
    lines.push(`(+ ${flat.length - MAX_LSP_SYMBOLS} more omitted)`);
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
    state.lastDiagnosticsByFile.set(uri, diags);
    const errCount = diags.filter((d) => (d.severity ?? 1) === 1).length;
    if (errCount > 0) state.unresolvedErrorsByFile.set(uri, errCount);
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
    const pos = { line: Math.max(0, (params.line ?? 1) - 1), character: Math.max(0, (params.character ?? 1) - 1) };

    if (params.action === "diagnostics") {
      const diags = await fetchDiagnostics(client, uri, signal);
      state.lastDiagnosticsByFile.set(uri, diags);
      const errCount = diags.filter((d) => (d.severity ?? 1) === 1).length;
      if (errCount > 0) state.unresolvedErrorsByFile.set(uri, errCount);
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
      const updated = applyNonOverlappingTextEdits(text, edits);
      writeFileAtomic(absPath, updated);
      try {
        fs.chmodSync(absPath, mode);
      } catch {
        // best-effort mode preservation
      }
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

      const batches: Array<{ p: string; edits: LspTextEdit[] }> = [];
      const allTargets: string[] = [];
      const unsupportedOps: string[] = [];

      if (hasDocChanges) {
        for (const change of edit.documentChanges as Array<Record<string, unknown>>) {
          if (change && typeof change === "object" && typeof change.kind === "string") {
            unsupportedOps.push(change.kind);
            if (typeof change.uri === "string") allTargets.push(uriToFilePath(change.uri));
            if (typeof change.oldUri === "string") allTargets.push(uriToFilePath(change.oldUri));
            if (typeof change.newUri === "string") allTargets.push(uriToFilePath(change.newUri));
            continue;
          }
          const td = change?.textDocument as { uri?: string } | undefined;
          if (td && typeof td.uri === "string" && Array.isArray(change.edits)) {
            const p = uriToFilePath(td.uri);
            allTargets.push(p);
            batches.push({ p, edits: change.edits as LspTextEdit[] });
          }
        }
      } else if (hasChanges) {
        for (const [docUri, docEdits] of Object.entries(edit.changes as Record<string, LspTextEdit[]>)) {
          const p = uriToFilePath(docUri);
          allTargets.push(p);
          batches.push({ p, edits: docEdits });
        }
      }

      const modes = validateWorkspaceWriteTargets(client.rootDir, allTargets);
      if (unsupportedOps.length > 0) {
        throw new Error(`Refusing unsupported WorkspaceEdit resource operation(s): ${unsupportedOps.join(", ")}`);
      }

      const contentByPath = new Map<string, { text: string; mode: number | undefined }>();
      for (const { p, edits } of batches) {
        const resolved = path.resolve(p);
        let entry = contentByPath.get(resolved);
        if (!entry) {
          const pinned = readPinnedRegularFile(p, "rename");
          entry = { text: pinned.text, mode: modes.get(resolved) ?? pinned.mode };
        }
        entry.text = applyNonOverlappingTextEdits(entry.text, edits);
        contentByPath.set(resolved, entry);
      }

      let count = 0;
      for (const [resolvedPath, { text: updated, mode }] of contentByPath) {
        writeFileAtomic(resolvedPath, updated);
        if (mode !== undefined) {
          try {
            fs.chmodSync(resolvedPath, mode);
          } catch {
            // best-effort mode preservation
          }
        }
        count++;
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
