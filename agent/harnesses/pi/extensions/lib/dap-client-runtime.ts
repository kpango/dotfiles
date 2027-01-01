/**
 * Cold-split runtime helpers for dap-client.ts.
 *
 * Loaded lazily on demand when the `debug` tool runs or when an active DAP
 * session needs teardown on session shutdown.
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import type * as net from "node:net";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  DapMessageParser,
  encodeDapMessage,
  formatStackFrames,
  loadDapConfig,
  matchDapAdapter,
  mergeAttachArgs,
  parseDlvListenEndpoint,
  type DapAdapterConfig,
  type DapConfig,
  type DapStackFrame,
  type DapVariable,
} from "./dap-core";

export interface DapBreakpointSpec {
  line: number;
  condition?: string;
  hitCondition?: string;
  logMessage?: string;
}

export interface DapCapabilities {
  supportsConfigurationDoneRequest?: boolean;
  supportsTerminateRequest?: boolean;
  supportsCancelRequest?: boolean;
  supportsEvaluateForHovers?: boolean;
  supportsVariablePaging?: boolean;
  supportTerminateDebuggee?: boolean;
  [key: string]: unknown;
}

export interface DapStoppedEvent {
  reason?: string;
  threadId?: number;
}

export interface ActiveDapSession {
  id: string;
  adapterName: string;
  proc: ChildProcessWithoutNullStreams | null;
  socket: net.Socket | null;
  writeFn: (buf: Buffer) => void;
  nextSeq: number;
  pending: Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>;
  outputBuffer: string[];
  breakpoints: Map<string, Map<number, DapBreakpointSpec>>;
  stoppedThreadId?: number;
  stoppedReason?: string;
  lastUsed: number;
  status: "running" | "stopped" | "terminated";
  requestMode?: "launch" | "attach";
  capabilities?: DapCapabilities;
  initialized?: boolean;
  initializedPromise?: Promise<void>;
  resolveInitialized?: () => void;
  stoppedWaiters?: Set<(ev: DapStoppedEvent | null) => void>;
  pgid?: number;
  killTimer?: ReturnType<typeof setTimeout>;
  debuggeeExited?: boolean;
  tearingDown?: boolean;
}

export interface DapClientState {
  config: DapConfig | undefined;
  sessions: Map<string, ActiveDapSession>;
  sessionCounter: number;
  reaperTimer: ReturnType<typeof setInterval> | undefined;
  inFlightProcs?: Set<{ proc: ChildProcessWithoutNullStreams; pgid?: number }>;
}

export interface DapToolParams {
  action: string;
  sessionId?: string;
  adapter?: string;
  program?: string;
  pid?: number;
  args?: string[];
  file?: string;
  line?: number;
  condition?: string;
  hitCondition?: string;
  logMessage?: string;
  threadId?: number;
  frameId?: number;
  variablesReference?: number;
  expression?: string;
  context?: "watch" | "hover" | "repl";
  allowSideEffects?: boolean;
  startFrame?: number;
  levels?: number;
  includeSubtle?: boolean;
  filter?: "indexed" | "named";
  start?: number;
  count?: number;
  maxBytes?: number;
  terminateDebuggee?: boolean;
  waitForStoppedMs?: number;
}

const DAP_COMMAND_EXISTS_CACHE_MAX = 512;
const DAP_COMMAND_EXISTS_NEGATIVE_TTL_MS = 30_000;
const MAX_PENDING_REQUESTS = 64;
const KILL_ESCALATION_MS = 2_000;
const INITIALIZED_FALLBACK_MS = 2_000;
const INITIALIZED_GRACE_AFTER_START_MS = 250;
const MAX_STARTUP_BANNER_BYTES = 8 * 1024;
const BANNER_DEBOUNCE_MS = 50;

const MAX_THREADS = 50;
const MAX_THREADS_BYTES = 4 * 1024;
const DEFAULT_STACK_LEVELS = 20;
const MAX_STACK_LEVELS = 50;
const MAX_STACK_TRACE_BYTES = 8 * 1024;
const MAX_SCOPES_BYTES = 4 * 1024;
const DEFAULT_VARIABLES_COUNT = 50;
const MAX_VARIABLES_COUNT = 100;
const MAX_VARIABLE_VALUE_CHARS = 256;
const MAX_VARIABLES_BYTES = 12 * 1024;
const MAX_BREAKPOINTS_BYTES = 4 * 1024;
const MAX_EVALUATE_EXPR_CHARS = 1024;
const MAX_EVALUATE_RESULT_BYTES = 4 * 1024;
const DEFAULT_OUTPUT_MAX_BYTES = 16 * 1024;
const MAX_OUTPUT_DRAIN_BYTES = 256 * 1024;
const MAX_WAIT_FOR_STOPPED_MS = 30_000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"]);
const CTRL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const READONLY_NEWLINE_OR_SEMI_RE = /[\r\n;`]/;
const READONLY_ASSIGN_OP_RE = /(?:[+\-*/%&|^]|<<|>>|:)=|(?<![=!<>])=(?![=>])|\+\+|--/;
const READONLY_DANGEROUS_CALL_RE =
  /\b(?:exec|eval|compile|__import__|open|input|setattr|delattr|globals|locals|breakpoint)\s*\(|\b(?:os|sys|subprocess|shutil|pathlib|importlib|ctypes)\s*\./;
const READONLY_DANGEROUS_CMD_RE =
  /^\s*(?:command|process|target|memory\s+write|register\s+write|expr(?:ession)?\s+--|script|platform\s+shell|del|delete|import|from|raise|throw|call)\b/i;

const DAP_ENV_INJECTION_RE =
  /^(?:LD_.*|DYLD_.*|BASH_FUNC_.*|NODE_OPTIONS|BUN_OPTIONS|BASH_ENV|ENV|IFS|PROMPT_COMMAND|PS4|PYTHONSTARTUP|PYTHONPATH|RUBYOPT|PERL5OPT|GIT_SSH_COMMAND|GIT_PROXY_COMMAND|SHELLOPTS|BASHOPTS|ZDOTDIR|SSLKEYLOGFILE)$/;

const dapCommandExistsCache = new Map<string, { ok: boolean; ts: number }>();
const activeDapPgids = new Set<number>();
let dapExitHookRegistered = false;

function ensureDapExitHookRegistered(): void {
  if (dapExitHookRegistered) return;
  dapExitHookRegistered = true;
  process.once("exit", () => {
    for (const pgid of Array.from(activeDapPgids)) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        try {
          process.kill(pgid, "SIGKILL");
        } catch {
          // Ignore already-exited process.
        }
      }
    }
    activeDapPgids.clear();
  });
}

function sanitizeDapAdapterEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (DAP_ENV_INJECTION_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function isPgidAlive(pgid: number | undefined): boolean {
  if (process.platform === "win32" || typeof pgid !== "number" || !Number.isInteger(pgid) || pgid <= 0) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

function destroyProcStreams(proc: ChildProcessWithoutNullStreams): void {
  try {
    proc.stdout?.removeAllListeners();
    proc.stdout?.destroy?.();
  } catch {
    // Ignore stream cleanup error.
  }
  try {
    proc.stderr?.removeAllListeners();
    proc.stderr?.destroy?.();
  } catch {
    // Ignore stream cleanup error.
  }
  try {
    proc.stdin?.removeAllListeners();
    proc.stdin?.on("error", () => {});
    if (!proc.stdin?.destroyed && !proc.stdin?.writableEnded) {
      proc.stdin?.end?.();
    }
    proc.stdin?.destroy?.();
  } catch {
    // Ignore stream cleanup error.
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

interface OutputBufferMeta {
  totalBytes: number;
  len: number;
  first?: string;
  last?: string;
  droppedChunks: number;
  droppedBytes: number;
}

const outputMetaCache = new WeakMap<string[], OutputBufferMeta>();

export function getOutputBufferStats(buf: string[]): { droppedChunks: number; droppedBytes: number } {
  const meta = outputMetaCache.get(buf);
  if (!meta) return { droppedChunks: 0, droppedBytes: 0 };
  if (buf.length === 0 && meta.len > 0) return { droppedChunks: 0, droppedBytes: 0 };
  return { droppedChunks: meta.droppedChunks, droppedBytes: meta.droppedBytes };
}

export function appendBoundedOutput(buf: string[], text: string, maxChunks = 500, maxBytes = 256 * 1024): void {
  if (maxChunks <= 0 || maxBytes <= 0) {
    buf.length = 0;
    outputMetaCache.set(buf, { totalBytes: 0, len: 0, droppedChunks: 0, droppedBytes: 0 });
    return;
  }

  const meta = outputMetaCache.get(buf);
  let totalBytes: number;
  let droppedChunks: number;
  let droppedBytes: number;
  if (
    meta &&
    meta.len === buf.length &&
    (buf.length === 0 || (buf[0] === meta.first && buf[buf.length - 1] === meta.last))
  ) {
    totalBytes = meta.totalBytes;
    droppedChunks = meta.droppedChunks;
    droppedBytes = meta.droppedBytes;
  } else {
    totalBytes = 0;
    for (let i = 0; i < buf.length; i++) totalBytes += buf[i].length;
    if (buf.length === 0) {
      droppedChunks = 0;
      droppedBytes = 0;
    } else {
      droppedChunks = meta?.droppedChunks ?? 0;
      droppedBytes = meta?.droppedBytes ?? 0;
    }
  }

  let chunk: string;
  if (text.length > maxBytes) {
    droppedBytes += text.length - maxBytes;
    chunk = text.slice(-maxBytes);
  } else {
    chunk = text;
  }
  buf.push(chunk);
  totalBytes += chunk.length;

  if (buf.length > maxChunks || totalBytes > maxBytes) {
    let dropCount = 0;
    let remainingLen = buf.length;
    while (dropCount < buf.length && (remainingLen > maxChunks || totalBytes > maxBytes)) {
      const droppedLen = buf[dropCount].length;
      totalBytes -= droppedLen;
      droppedChunks++;
      droppedBytes += droppedLen;
      dropCount++;
      remainingLen--;
    }
    if (dropCount > 0) buf.splice(0, dropCount);
  }

  outputMetaCache.set(buf, {
    totalBytes,
    len: buf.length,
    first: buf.length > 0 ? buf[0] : undefined,
    last: buf.length > 0 ? buf[buf.length - 1] : undefined,
    droppedChunks,
    droppedBytes,
  });
}

export function commandExists(cmd: string): boolean {
  const cacheKey = `${process.env.PATH ?? ""}::${cmd}`;
  const now = Date.now();
  const cached = dapCommandExistsCache.get(cacheKey);
  if (cached !== undefined && (cached.ok || now - cached.ts < DAP_COMMAND_EXISTS_NEGATIVE_TTL_MS)) {
    return cached.ok;
  }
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
  if (!dapCommandExistsCache.has(cacheKey) && dapCommandExistsCache.size >= DAP_COMMAND_EXISTS_CACHE_MAX) {
    const oldest = dapCommandExistsCache.keys().next();
    if (!oldest.done) dapCommandExistsCache.delete(oldest.value);
  }
  dapCommandExistsCache.set(cacheKey, { ok, ts: now });
  return ok;
}

export function isLoopbackHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase();
  const unbracketed = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return LOOPBACK_HOSTS.has(unbracketed);
}

function toAbortError(signal: AbortSignal, context: string): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const msg = typeof reason === "string" && reason.length > 0 ? reason : `${context} aborted`;
  const err = new Error(msg);
  err.name = "AbortError";
  return err;
}

function sliceCharsSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  let end = maxChars;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function sliceUtf8HeadSafe(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return text;
  let lo = 0;
  let hi = Math.min(text.length, maxBytes);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf-8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return sliceCharsSafe(text, lo);
}

function sliceUtf8TailSafe(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return text;
  let lo = Math.max(0, text.length - maxBytes);
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (Buffer.byteLength(text.slice(mid), "utf-8") <= maxBytes) hi = mid;
    else lo = mid + 1;
  }
  let start = lo;
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return text.slice(start);
}

function capTextBytes(text: string, maxBytes: number): string {
  const totalBytes = Buffer.byteLength(text, "utf-8");
  if (totalBytes <= maxBytes) return text;
  const suffix = `... (+${totalBytes - maxBytes} bytes truncated)`;
  const headBudget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf-8"));
  return `${sliceUtf8HeadSafe(text, headBudget)}${suffix}`;
}

function stripQuotedLiterals(expr: string): string {
  let out = "";
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      out += " ";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      out += " ";
    } else {
      out += ch;
    }
  }
  return out;
}

function validateEvaluateExpression(expr: string, allowSideEffects: boolean): void {
  if (expr.length === 0) {
    throw new Error("expression is required for evaluate");
  }
  if (expr.length > MAX_EVALUATE_EXPR_CHARS) {
    throw new Error(`evaluate expression exceeds ${MAX_EVALUATE_EXPR_CHARS} characters (got ${expr.length})`);
  }
  if (CTRL_CHAR_RE.test(expr)) {
    throw new Error("evaluate expression contains disallowed control or NUL characters");
  }
  if (!allowSideEffects) {
    if (READONLY_NEWLINE_OR_SEMI_RE.test(expr)) {
      throw new Error("evaluate expression rejected in read-only watch mode (pass allowSideEffects: true or context: 'repl' to allow)");
    }
    const stripped = stripQuotedLiterals(expr);
    if (
      READONLY_ASSIGN_OP_RE.test(stripped) ||
      READONLY_DANGEROUS_CALL_RE.test(stripped) ||
      READONLY_DANGEROUS_CMD_RE.test(stripped)
    ) {
      throw new Error("evaluate expression contains side-effect or command syntax rejected in read-only watch mode (pass allowSideEffects: true or context: 'repl' to allow)");
    }
  }
}

export function connectDapSocket(
  netMod: typeof import("node:net"),
  host: string,
  port: number,
  timeoutMs = 10_000,
  signal?: AbortSignal,
): Promise<net.Socket> {
  if (signal?.aborted) {
    return Promise.reject(toAbortError(signal, `DAP socket connection to ${host}:${port}`));
  }
  const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10_000;
  return new Promise<net.Socket>((resolve, reject) => {
    let settled = false;
    const socket = netMod.createConnection(port, host);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!socket.destroyed) socket.destroy();
      reject(err);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`DAP socket closed before connecting to ${host}:${port}`));
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const err = toAbortError(signal!, `DAP socket connection to ${host}:${port}`);
      if (!socket.destroyed) socket.destroy(err);
      reject(err);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      const err = new Error(`DAP socket connection to ${host}:${port} timed out after ${safeTimeoutMs}ms`);
      socket.destroy(err);
      reject(err);
    }, safeTimeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("connect", onConnect);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

function getConfig(state: DapClientState): DapConfig {
  if (!state.config) {
    state.config = loadDapConfig();
  }
  return state.config;
}

function stopReaper(state: DapClientState): void {
  if (state.reaperTimer) {
    clearInterval(state.reaperTimer);
    state.reaperTimer = undefined;
  }
}

function isProcessAlive(proc: ChildProcessWithoutNullStreams): boolean {
  return proc.exitCode === null && (proc.signalCode === null || proc.signalCode === undefined);
}

function sendSignalToTarget(proc: ChildProcessWithoutNullStreams, pgid: number | undefined, sig: NodeJS.Signals): void {
  if (process.platform !== "win32" && typeof pgid === "number" && Number.isInteger(pgid) && pgid > 0) {
    try {
      process.kill(-pgid, sig);
      return;
    } catch {
      // Fall back to direct child signal if process group already exited.
    }
  }
  try {
    proc.kill(sig);
  } catch {
    // Ignore already-exited process.
  }
}

function terminateProcessWithEscalation(
  proc: ChildProcessWithoutNullStreams,
  pgid?: number,
): ReturnType<typeof setTimeout> | undefined {
  const stillRunning = () => isProcessAlive(proc) || isPgidAlive(pgid);
  if (!stillRunning()) {
    if (pgid !== undefined) activeDapPgids.delete(pgid);
    return undefined;
  }
  sendSignalToTarget(proc, pgid, "SIGTERM");
  if (!stillRunning()) {
    if (pgid !== undefined) activeDapPgids.delete(pgid);
    return undefined;
  }
  let escalationTimer: ReturnType<typeof setTimeout> | undefined;
  const onExit = () => {
    if (!isPgidAlive(pgid)) {
      if (pgid !== undefined) activeDapPgids.delete(pgid);
      if (escalationTimer) {
        clearTimeout(escalationTimer);
        escalationTimer = undefined;
      }
    }
  };
  proc.once("exit", onExit);
  escalationTimer = setTimeout(() => {
    escalationTimer = undefined;
    proc.off("exit", onExit);
    if (stillRunning()) {
      sendSignalToTarget(proc, pgid, "SIGKILL");
    }
    if (pgid !== undefined && !isPgidAlive(pgid)) {
      activeDapPgids.delete(pgid);
    }
  }, KILL_ESCALATION_MS);
  escalationTimer.unref?.();
  return escalationTimer;
}

function createStreamWriter(
  stream: NodeJS.WritableStream & { writable?: boolean; destroyed?: boolean; writableEnded?: boolean },
  label: string,
): (buf: Buffer) => void {
  return (buf: Buffer) => {
    if (stream.destroyed || stream.writableEnded || stream.writable === false) {
      throw new Error(`DAP ${label} is not writable`);
    }
    stream.write(buf);
  };
}

function wakeStoppedWaiters(session: ActiveDapSession, ev: DapStoppedEvent | null): void {
  if (!session.stoppedWaiters || session.stoppedWaiters.size === 0) return;
  for (const waiter of [...session.stoppedWaiters]) {
    session.stoppedWaiters.delete(waiter);
    waiter(ev);
  }
}

function closeSession(state: DapClientState, session: ActiveDapSession, reason?: Error): void {
  if (session.tearingDown) return;
  session.tearingDown = true;
  const err = reason ?? new Error(`DAP session ${session.id} closed`);
  for (const p of session.pending.values()) {
    p.reject(err);
  }
  session.pending.clear();
  wakeStoppedWaiters(session, null);
  if (session.killTimer) {
    clearTimeout(session.killTimer);
    session.killTimer = undefined;
  }
  try {
    session.socket?.removeAllListeners();
    session.socket?.on("error", () => {});
    if (session.socket && !session.socket.destroyed) session.socket.destroy();
  } catch {
    // Ignore cleanup error.
  }
  try {
    if (session.proc) {
      session.proc.removeAllListeners();
      session.proc.on("error", () => {});
      destroyProcStreams(session.proc);
      session.killTimer = terminateProcessWithEscalation(session.proc, session.pgid);
    }
  } catch {
    // Ignore cleanup error.
  }
  session.status = "terminated";
  state.sessions.delete(session.id);
  if (state.sessions.size === 0) stopReaper(state);
}

function pruneIdleSessions(state: DapClientState): void {
  const idleMs = state.config?.idleTimeoutMs ?? 600_000;
  if (idleMs <= 0) return;
  const cutoff = Date.now() - idleMs;
  for (const s of [...state.sessions.values()]) {
    if (s.lastUsed < cutoff) {
      closeSession(state, s);
    }
  }
}

function startReaper(state: DapClientState): void {
  if (state.reaperTimer || state.sessions.size === 0) return;
  const idleMs = state.config?.idleTimeoutMs ?? 600_000;
  if (idleMs <= 0) return;
  const intervalMs = Math.min(60_000, Math.max(5_000, Math.floor(idleMs / 2)));
  const timer = setInterval(() => {
    pruneIdleSessions(state);
  }, intervalMs);
  timer.unref?.();
  state.reaperTimer = timer;
}

export function shutdownAllDap(state: DapClientState): void {
  stopReaper(state);
  if (state.inFlightProcs) {
    for (const entry of [...state.inFlightProcs]) {
      state.inFlightProcs.delete(entry);
      try {
        entry.proc.removeAllListeners();
        entry.proc.on("error", () => {});
        destroyProcStreams(entry.proc);
        terminateProcessWithEscalation(entry.proc, entry.pgid);
      } catch {
        // Ignore cleanup error.
      }
    }
  }
  for (const s of [...state.sessions.values()]) {
    closeSession(state, s);
  }
}

function sendCancelIfSupported(session: ActiveDapSession, requestId: number): void {
  if (session.status === "terminated") return;
  if (!session.capabilities?.supportsCancelRequest) return;
  try {
    const cancelSeq = session.nextSeq++;
    session.writeFn(encodeDapMessage({ seq: cancelSeq, type: "request", command: "cancel", arguments: { requestId } }));
  } catch {
    // Best-effort cancellation.
  }
}

export async function sendDapRequest(
  session: ActiveDapSession,
  command: string,
  args?: Record<string, unknown>,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<any> {
  if (signal?.aborted) {
    throw toAbortError(signal, `DAP ${command}`);
  }
  if (session.status === "terminated") {
    throw new Error(`DAP ${command} failed: session ${session.id} is terminated`);
  }
  if (session.pending.size >= MAX_PENDING_REQUESTS) {
    throw new Error(`DAP ${command} rejected: too many in-flight requests (${MAX_PENDING_REQUESTS})`);
  }
  session.lastUsed = Date.now();
  const seq = session.nextSeq++;
  const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15_000;
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      session.pending.delete(seq);
      if (command !== "cancel") sendCancelIfSupported(session, seq);
      reject(toAbortError(signal!, `DAP ${command}`));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      session.pending.delete(seq);
      if (command !== "cancel") sendCancelIfSupported(session, seq);
      reject(new Error(`DAP ${command} timed out after ${safeTimeoutMs}ms`));
    }, safeTimeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    session.pending.set(seq, {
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
    try {
      session.writeFn(encodeDapMessage({ seq, type: "request", command, arguments: args }));
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        session.pending.delete(seq);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });
}

function handleMessages(session: ActiveDapSession, parser: DapMessageParser, chunk: Buffer): void {
  session.lastUsed = Date.now();
  for (const msg of parser.push(chunk)) {
    if (msg.type === "response") {
      const reqSeq = msg.request_seq as number;
      const p = session.pending.get(reqSeq);
      if (!p) continue;
      session.pending.delete(reqSeq);
      if (msg.success) {
        p.resolve(msg.body ?? {});
      } else {
        p.reject(new Error(String(msg.message ?? "DAP request failed")));
      }
    } else if (msg.type === "request") {
      const reqSeq = typeof msg.seq === "number" ? msg.seq : 0;
      const command = typeof msg.command === "string" ? msg.command : "unknown";
      try {
        const respSeq = session.nextSeq++;
        session.writeFn(
          encodeDapMessage({
            seq: respSeq,
            type: "response",
            request_seq: reqSeq,
            success: false,
            command,
            message: `Reverse request '${command}' is not supported in headless mode`,
          }),
        );
      } catch {
        // Ignore write error on closing transport.
      }
    } else if (msg.type === "event") {
      const ev = String(msg.event ?? "");
      const body = (msg.body ?? {}) as Record<string, unknown>;
      if (ev === "initialized") {
        session.initialized = true;
        session.resolveInitialized?.();
        session.resolveInitialized = undefined;
      } else if (ev === "output" && typeof body.output === "string") {
        if (body.category === "telemetry") continue;
        appendBoundedOutput(session.outputBuffer, body.output);
      } else if (ev === "stopped") {
        session.status = "stopped";
        if (typeof body.threadId === "number") session.stoppedThreadId = body.threadId;
        if (typeof body.reason === "string") session.stoppedReason = body.reason;
        wakeStoppedWaiters(session, {
          reason: typeof body.reason === "string" ? body.reason : undefined,
          threadId: typeof body.threadId === "number" ? body.threadId : session.stoppedThreadId,
        });
      } else if (ev === "continued") {
        session.status = "running";
      } else if (ev === "exited") {
        session.debuggeeExited = true;
        wakeStoppedWaiters(session, null);
      } else if (ev === "terminated") {
        session.status = "terminated";
        wakeStoppedWaiters(session, null);
      }
    }
  }
}

function initSessionFields(session: ActiveDapSession): void {
  let resolveInitialized!: () => void;
  const initializedPromise = new Promise<void>((resolve) => {
    resolveInitialized = resolve;
  });
  session.initialized = false;
  session.initializedPromise = initializedPromise;
  session.resolveInitialized = resolveInitialized;
  session.stoppedWaiters = new Set();
}

function isRemoteAllowed(adapter: DapAdapterConfig): boolean {
  const endpointAllow = (adapter.endpoint as { allowRemote?: unknown } | undefined)?.allowRemote === true;
  const adapterAllow = (adapter as DapAdapterConfig & { allowRemote?: unknown }).allowRemote === true;
  return endpointAllow || adapterAllow;
}

async function connectAdapter(
  state: DapClientState,
  adapterName: string,
  adapter: DapAdapterConfig,
  cwd: string,
  signal?: AbortSignal,
): Promise<ActiveDapSession> {
  if (signal?.aborted) {
    throw toAbortError(signal, `DAP connect (${adapterName})`);
  }
  const mode = adapter.connectMode ?? adapter.transport ?? "stdio";
  const initArgs = {
    adapterID: adapterName,
    clientID: "pi",
    clientName: "Pi Coding Agent",
    linesStartAt1: true,
    columnsStartAt1: true,
    pathFormat: "path",
    supportsVariablePaging: true,
  };

  const attachSocketListeners = (session: ActiveDapSession, socket: net.Socket, parser: DapMessageParser) => {
    socket.on("data", (chunk: Buffer) => {
      try {
        handleMessages(session, parser, chunk);
      } catch (err) {
        closeSession(state, session, err instanceof Error ? err : new Error(String(err)));
      }
    });
    socket.on("error", (err) => closeSession(state, session, err instanceof Error ? err : new Error(String(err))));
    socket.on("close", () => closeSession(state, session));
  };

  const attachProcListeners = (session: ActiveDapSession, proc: ChildProcessWithoutNullStreams, parser?: DapMessageParser) => {
    const stderrDec = new StringDecoder("utf8");
    proc.stdin.on("error", () => {});
    proc.stderr.on("data", (chunk: Buffer) => {
      const text = stderrDec.write(chunk);
      if (text) appendBoundedOutput(session.outputBuffer, text);
    });
    proc.stderr.on("end", () => {
      const tail = stderrDec.end();
      if (tail) appendBoundedOutput(session.outputBuffer, tail);
    });
    if (parser) {
      proc.stdout.on("data", (chunk: Buffer) => {
        try {
          handleMessages(session, parser, chunk);
        } catch (err) {
          closeSession(state, session, err instanceof Error ? err : new Error(String(err)));
        }
      });
    } else {
      const stdoutDec = new StringDecoder("utf8");
      proc.stdout.on("data", (chunk: Buffer) => {
        const text = stdoutDec.write(chunk);
        if (text) appendBoundedOutput(session.outputBuffer, text);
      });
      proc.stdout.on("end", () => {
        const tail = stdoutDec.end();
        if (tail) appendBoundedOutput(session.outputBuffer, tail);
      });
      try {
        if (!proc.stdin.destroyed && !proc.stdin.writableEnded) {
          proc.stdin.end();
        }
      } catch {
        // Ignore stdin end error on socket-mode adapter.
      }
    }
    proc.on("error", (err) => closeSession(state, session, err instanceof Error ? err : new Error(String(err))));
    proc.on("exit", (code, sig) => {
      if (session.pgid !== undefined && !isPgidAlive(session.pgid)) {
        activeDapPgids.delete(session.pgid);
      }
      closeSession(state, session, new Error(`DAP adapter ${adapterName} exited (${code ?? sig ?? "unknown"})`));
    });
  };

  if (mode === "server" && adapter.endpoint?.port) {
    const host = adapter.endpoint.host || "127.0.0.1";
    if (!isRemoteAllowed(adapter) && !isLoopbackHost(host)) {
      throw new Error(`Refusing non-loopback DAP server host '${host}' (set allowRemote: true to override)`);
    }
    const netMod = await import("node:net");
    const id = `dap-${++state.sessionCounter}`;
    const outputBuffer: string[] = [];
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    const parser = new DapMessageParser();
    const socket = await connectDapSocket(netMod, host, adapter.endpoint.port, 10_000, signal);
    const session: ActiveDapSession = {
      id,
      adapterName,
      proc: null,
      socket,
      writeFn: createStreamWriter(socket, "socket"),
      nextSeq: 1,
      pending,
      outputBuffer,
      breakpoints: new Map(),
      lastUsed: Date.now(),
      status: "running",
    };
    initSessionFields(session);
    attachSocketListeners(session, socket, parser);
    try {
      const caps = (await sendDapRequest(session, "initialize", initArgs, 15_000, signal)) as DapCapabilities;
      session.capabilities = caps && typeof caps === "object" ? caps : {};
    } catch (err) {
      closeSession(state, session, err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
    state.sessions.set(id, session);
    startReaper(state);
    return session;
  }

  if (!commandExists(adapter.command)) {
    throw new Error(`DAP adapter command '${adapter.command}' not found on PATH.`);
  }

  const { spawn } = await import("node:child_process");
  const id = `dap-${++state.sessionCounter}`;
  const outputBuffer: string[] = [];
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const parser = new DapMessageParser();
  const spawnOpts = {
    cwd,
    env: sanitizeDapAdapterEnv(process.env),
    stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  };
  const trackInFlight = (proc: ChildProcessWithoutNullStreams, pgid: number | undefined) => {
    if (pgid !== undefined) {
      ensureDapExitHookRegistered();
      activeDapPgids.add(pgid);
    }
    const entry = { proc, pgid };
    (state.inFlightProcs ??= new Set()).add(entry);
    return entry;
  };
  const releaseInFlight = (entry: { proc: ChildProcessWithoutNullStreams; pgid?: number }) => {
    state.inFlightProcs?.delete(entry);
  };

  if (mode === "socket") {
    const netMod = await import("node:net");
    const baseArgs = [...(adapter.args ?? ["dap"])];
    if (!baseArgs.some((a) => a.startsWith("--listen"))) {
      baseArgs.push("--listen=127.0.0.1:0");
    }
    const proc = spawn(adapter.command, baseArgs, spawnOpts);
    const pgid = process.platform !== "win32" && typeof proc.pid === "number" && proc.pid > 0 ? proc.pid : undefined;
    const inFlight = trackInFlight(proc, pgid);
    const cleanupFailedStartupProc = () => {
      releaseInFlight(inFlight);
      destroyProcStreams(proc);
      terminateProcessWithEscalation(proc, pgid);
    };
    let endpoint: { host: string; port: number };
    try {
      endpoint = await new Promise<{ host: string; port: number }>((resolve, reject) => {
        let settled = false;
        let startupBuf = "";
        let bannerTimer: ReturnType<typeof setTimeout> | undefined;
        const stdoutDec = new StringDecoder("utf8");
        const stderrDec = new StringDecoder("utf8");
        const cleanupStartup = () => {
          clearTimeout(timer);
          if (bannerTimer) {
            clearTimeout(bannerTimer);
            bannerTimer = undefined;
          }
          signal?.removeEventListener("abort", onAbort);
          proc.stdout.off("data", onStdoutChunk);
          proc.stderr.off("data", onStderrChunk);
          proc.off("exit", onExit);
          proc.off("error", onError);
        };
        const finishResolve = (ep: { host: string; port: number }) => {
          if (settled) return;
          settled = true;
          cleanupStartup();
          resolve(ep);
        };
        const finishReject = (err: Error, killChild: boolean) => {
          if (settled) return;
          settled = true;
          cleanupStartup();
          if (killChild) cleanupFailedStartupProc();
          else {
            releaseInFlight(inFlight);
            destroyProcStreams(proc);
            if (pgid !== undefined && !isPgidAlive(pgid)) activeDapPgids.delete(pgid);
          }
          reject(err);
        };
        const onAbort = () => {
          finishReject(toAbortError(signal!, `${adapter.command} DAP startup`), true);
        };
        const timer = setTimeout(() => {
          finishReject(new Error(`${adapter.command} did not announce DAP socket port within 10s`), true);
        }, 10_000);
        timer.unref?.();
        const processDecoded = (text: string) => {
          if (settled || !text) return;
          appendBoundedOutput(outputBuffer, text);
          startupBuf += text;
          if (startupBuf.length > MAX_STARTUP_BANNER_BYTES) {
            startupBuf = startupBuf.slice(-MAX_STARTUP_BANNER_BYTES);
          }
          const lastNl = Math.max(startupBuf.lastIndexOf("\n"), startupBuf.lastIndexOf("\r"));
          if (lastNl >= 0) {
            const ep = parseDlvListenEndpoint(startupBuf.slice(0, lastNl + 1));
            if (ep) {
              finishResolve(ep);
              return;
            }
          }
          if (bannerTimer) {
            clearTimeout(bannerTimer);
            bannerTimer = undefined;
          }
          const partialEp = parseDlvListenEndpoint(startupBuf);
          if (partialEp) {
            bannerTimer = setTimeout(() => {
              bannerTimer = undefined;
              const latestEp = parseDlvListenEndpoint(startupBuf);
              if (latestEp) finishResolve(latestEp);
            }, BANNER_DEBOUNCE_MS);
            bannerTimer.unref?.();
          }
        };
        const onStdoutChunk = (buf: Buffer) => processDecoded(stdoutDec.write(buf));
        const onStderrChunk = (buf: Buffer) => processDecoded(stderrDec.write(buf));
        const onExit = (code: number | null) => {
          finishReject(new Error(`${adapter.command} exited early (${code ?? "unknown"})`), false);
        };
        const onError = (err: Error) => {
          finishReject(err, false);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        proc.stdout.on("data", onStdoutChunk);
        proc.stderr.on("data", onStderrChunk);
        proc.once("exit", onExit);
        proc.once("error", onError);
      });
    } catch (err) {
      releaseInFlight(inFlight);
      throw err;
    }

    if (!isRemoteAllowed(adapter) && !isLoopbackHost(endpoint.host)) {
      cleanupFailedStartupProc();
      throw new Error(`Refusing non-loopback DAP socket endpoint '${endpoint.host}' (set allowRemote: true to override)`);
    }

    let socket: net.Socket;
    try {
      socket = await connectDapSocket(netMod, endpoint.host, endpoint.port, 10_000, signal);
    } catch (err) {
      cleanupFailedStartupProc();
      throw err;
    }

    const session: ActiveDapSession = {
      id,
      adapterName,
      proc,
      socket,
      pgid,
      writeFn: createStreamWriter(socket, "socket"),
      nextSeq: 1,
      pending,
      outputBuffer,
      breakpoints: new Map(),
      lastUsed: Date.now(),
      status: "running",
    };
    initSessionFields(session);
    attachSocketListeners(session, socket, parser);
    attachProcListeners(session, proc);
    try {
      const caps = (await sendDapRequest(session, "initialize", initArgs, 15_000, signal)) as DapCapabilities;
      session.capabilities = caps && typeof caps === "object" ? caps : {};
    } catch (err) {
      releaseInFlight(inFlight);
      closeSession(state, session, err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
    releaseInFlight(inFlight);
    state.sessions.set(id, session);
    startReaper(state);
    return session;
  }

  const proc = spawn(adapter.command, adapter.args ?? [], spawnOpts);
  const pgid = process.platform !== "win32" && typeof proc.pid === "number" && proc.pid > 0 ? proc.pid : undefined;
  const inFlight = trackInFlight(proc, pgid);
  const session: ActiveDapSession = {
    id,
    adapterName,
    proc,
    socket: null,
    pgid,
    writeFn: createStreamWriter(proc.stdin, "stdin"),
    nextSeq: 1,
    pending,
    outputBuffer,
    breakpoints: new Map(),
    lastUsed: Date.now(),
    status: "running",
  };
  initSessionFields(session);
  attachProcListeners(session, proc, parser);
  try {
    const caps = (await sendDapRequest(session, "initialize", initArgs, 15_000, signal)) as DapCapabilities;
    session.capabilities = caps && typeof caps === "object" ? caps : {};
  } catch (err) {
    releaseInFlight(inFlight);
    closeSession(state, session, err instanceof Error ? err : new Error(String(err)));
    throw err;
  }
  releaseInFlight(inFlight);
  state.sessions.set(id, session);
  startReaper(state);
  return session;
}

async function waitForInitializedOrStart(
  session: ActiveDapSession,
  startSettled: Promise<"ok" | "err">,
  signal?: AbortSignal,
): Promise<void> {
  if (session.initialized) return;
  if (signal?.aborted) throw toAbortError(signal, "DAP initialization");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const fallbackPromise = new Promise<"timeout">((resolve, reject) => {
    onAbort = () => {
      reject(toAbortError(signal!, "DAP initialization"));
    };
    timer = setTimeout(() => {
      timer = undefined;
      resolve("timeout");
    }, INITIALIZED_FALLBACK_MS);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  let winner: unknown;
  try {
    const candidates: Array<Promise<unknown>> = [startSettled, fallbackPromise];
    if (session.initializedPromise) candidates.unshift(session.initializedPromise.then(() => "initialized" as const));
    winner = await Promise.race(candidates);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
  if (
    winner === "ok" &&
    !session.initialized &&
    session.initializedPromise &&
    session.capabilities?.supportsConfigurationDoneRequest === true
  ) {
    if (signal?.aborted) throw toAbortError(signal, "DAP initialization");
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let onGraceAbort: (() => void) | undefined;
    const gracePromise = new Promise<"grace-timeout">((resolve, reject) => {
      onGraceAbort = () => {
        reject(toAbortError(signal!, "DAP initialization"));
      };
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        resolve("grace-timeout");
      }, INITIALIZED_GRACE_AFTER_START_MS);
      graceTimer.unref?.();
      signal?.addEventListener("abort", onGraceAbort, { once: true });
    });
    try {
      await Promise.race([session.initializedPromise, gracePromise]);
    } finally {
      if (graceTimer) clearTimeout(graceTimer);
      if (onGraceAbort) signal?.removeEventListener("abort", onGraceAbort);
    }
  }
}

function createStoppedWaiter(
  session: ActiveDapSession,
  waitMs: number,
  signal?: AbortSignal,
): { promise: Promise<DapStoppedEvent | null>; cancel: () => void } {
  const waiters = (session.stoppedWaiters ??= new Set());
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let listener: ((ev: DapStoppedEvent | null) => void) | undefined;
  let resolveFn!: (ev: DapStoppedEvent | null) => void;

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (onAbort) {
      signal?.removeEventListener("abort", onAbort);
      onAbort = undefined;
    }
    if (listener) {
      waiters.delete(listener);
      listener = undefined;
    }
  };

  const promise = new Promise<DapStoppedEvent | null>((resolve) => {
    resolveFn = resolve;
    listener = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ev);
    };
    waiters.add(listener);
    onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    };
    timer = setTimeout(() => {
      timer = undefined;
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    }, waitMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });

  return {
    promise,
    cancel: () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveFn(null);
    },
  };
}

function formatBreakpoints(bps: Array<Record<string, unknown>>, sourcePath: string): string {
  if (bps.length === 0) return `(no breakpoints in ${sourcePath})`;
  const lines = bps.map((bp, idx) => {
    const verified = bp.verified === true ? "verified" : "unverified";
    const line = typeof bp.line === "number" && Number.isFinite(bp.line) ? `line=${bp.line}` : `idx=${idx}`;
    const idPart = typeof bp.id === "number" ? ` id=${bp.id}` : "";
    const msgPart = typeof bp.message === "string" && bp.message.length > 0 ? `: ${bp.message}` : "";
    return `${verified} ${line}${idPart}${msgPart}`;
  });
  return capTextBytes(lines.join("\n"), MAX_BREAKPOINTS_BYTES);
}

function formatBoundedThreads(
  rawThreads: Array<{ id?: unknown; name?: unknown }>,
  pinnedThreadId?: number,
): { text: string; totalThreads: number; shownThreads: number } {
  const totalThreads = rawThreads.length;
  if (totalThreads === 0) {
    return { text: "(no threads)", totalThreads: 0, shownThreads: 0 };
  }
  const ordered = [...rawThreads];
  if (typeof pinnedThreadId === "number") {
    const idx = ordered.findIndex((t) => t.id === pinnedThreadId);
    if (idx > 0) {
      const [pinned] = ordered.splice(idx, 1);
      ordered.unshift(pinned);
    }
  }
  const shown = ordered.slice(0, MAX_THREADS);
  const lines = shown.map((t) => {
    const id = typeof t.id === "number" ? t.id : "?";
    const name = typeof t.name === "string" && t.name.length > 0 ? t.name : "(unnamed)";
    const pin = typeof pinnedThreadId === "number" && t.id === pinnedThreadId ? " [stopped]" : "";
    return `#${id} ${name}${pin}`;
  });
  if (totalThreads > shown.length) {
    lines.push(`(+${totalThreads - shown.length} more threads omitted)`);
  }
  return {
    text: capTextBytes(lines.join("\n"), MAX_THREADS_BYTES),
    totalThreads,
    shownThreads: shown.length,
  };
}

function formatBoundedScopes(rawScopes: Array<Record<string, unknown>>): string {
  if (rawScopes.length === 0) return "(no scopes)";
  const lines = rawScopes.map((s) => {
    const name = typeof s.name === "string" ? s.name : "(unnamed)";
    const ref = typeof s.variablesReference === "number" ? s.variablesReference : 0;
    const parts: string[] = [`ref=${ref}`];
    if (typeof s.namedVariables === "number") parts.push(`named=${s.namedVariables}`);
    if (typeof s.indexedVariables === "number") parts.push(`indexed=${s.indexedVariables}`);
    if (s.expensive === true) parts.push("expensive=true");
    return `${name} [${parts.join(", ")}]`;
  });
  return capTextBytes(lines.join("\n"), MAX_SCOPES_BYTES);
}

function formatBoundedVariables(
  rawVars: Array<DapVariable & { namedVariables?: number; indexedVariables?: number }>,
  start: number,
  count: number,
): { text: string; shown: number; totalReturned: number } {
  const totalReturned = rawVars.length;
  if (totalReturned === 0) {
    return { text: "(no variables)", shown: 0, totalReturned: 0 };
  }
  const slice = rawVars.slice(0, count);
  const lines: string[] = [];
  let usedBytes = 0;
  let shown = 0;
  let budgetExceeded = false;

  for (const v of slice) {
    const typePart = v.type ? `: ${v.type}` : "";
    const rawVal = typeof v.value === "string" ? v.value : String(v.value ?? "");
    const valuePart =
      rawVal.length > MAX_VARIABLE_VALUE_CHARS
        ? `${sliceCharsSafe(rawVal, MAX_VARIABLE_VALUE_CHARS)}... (+${rawVal.length - MAX_VARIABLE_VALUE_CHARS} chars)`
        : rawVal;
    const refParts: string[] = [];
    if (typeof v.variablesReference === "number" && v.variablesReference > 0) {
      refParts.push(`ref=${v.variablesReference}`);
    }
    if (typeof v.namedVariables === "number" && v.namedVariables > 0) {
      refParts.push(`named=${v.namedVariables}`);
    }
    if (typeof v.indexedVariables === "number" && v.indexedVariables > 0) {
      refParts.push(`indexed=${v.indexedVariables}`);
    }
    const refPart = refParts.length > 0 ? ` [${refParts.join(", ")}]` : "";
    const line = `${v.name}${typePart} = ${valuePart}${refPart}`;
    const lineBytes = Buffer.byteLength(line, "utf-8") + (lines.length > 0 ? 1 : 0);
    if (lines.length > 0 && usedBytes + lineBytes > MAX_VARIABLES_BYTES - 96) {
      budgetExceeded = true;
      break;
    }
    lines.push(line);
    usedBytes += lineBytes;
    shown++;
  }

  const omitted = totalReturned - shown;
  if (omitted > 0) {
    const reason = budgetExceeded ? " (12 KiB budget)" : "";
    lines.push(`(+${omitted} more variables omitted${reason}; pass start=${start + shown}&count=${count})`);
  }
  return {
    text: capTextBytes(lines.join("\n"), MAX_VARIABLES_BYTES),
    shown,
    totalReturned,
  };
}

export function requireSession(state: DapClientState, sessionId?: string): ActiveDapSession {
  if (sessionId) {
    const s = state.sessions.get(sessionId);
    if (!s) throw new Error(`Unknown DAP session: ${sessionId}`);
    return s;
  }
  let last: ActiveDapSession | undefined;
  for (const s of state.sessions.values()) {
    last = s;
  }
  if (!last) throw new Error("No active DAP session. Run action 'launch' or 'attach' first.");
  return last;
}

export async function executeDapTool(
  state: DapClientState,
  params: DapToolParams,
  ctx: { cwd: string },
  signal?: AbortSignal,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }> {
  if (signal?.aborted) {
    throw toAbortError(signal, `DAP ${params.action}`);
  }
  const cfg = getConfig(state);
  pruneIdleSessions(state);
  const action = params.action;

  if (action === "sessions") {
    if (state.sessions.size === 0) {
      return {
        content: [{ type: "text", text: `No active DAP sessions. Configured adapters: ${Object.keys(cfg.adapters).join(", ") || "(none)"}` }],
        details: { sessionCount: 0 },
      };
    }
    const rows = [...state.sessions.values()].map(
      (s) => `${s.id} [${s.adapterName}] mode=${s.requestMode ?? "-"} status=${s.status} thread=${s.stoppedThreadId ?? "-"}`,
    );
    return { content: [{ type: "text", text: rows.join("\n") }], details: { sessionCount: rows.length } };
  }

  if (action === "launch" || action === "attach") {
    const matched = matchDapAdapter(cfg, params.program ?? params.file, params.adapter, ctx.cwd);
    if (!matched) {
      throw new Error(`No matching DAP adapter for '${params.program ?? params.adapter ?? "unknown"}' in dap.json`);
    }
    const session = await connectAdapter(state, matched.adapterName, matched.adapter, matched.rootDir, signal);
    session.requestMode = action;
    try {
      const startArgs =
        action === "launch"
          ? {
              ...(matched.adapter.launchDefaults ?? {}),
              program: params.program,
              args: params.args ?? [],
              cwd: matched.rootDir,
            }
          : mergeAttachArgs(matched.adapter, matched.rootDir, {
              pid: params.pid,
              program: params.program,
            });
      const startPromise = sendDapRequest(session, action, startArgs, 15_000, signal);
      let startRejected = false;
      const startSettled = startPromise.then(
        () => "ok" as const,
        () => {
          startRejected = true;
          return "err" as const;
        },
      );

      await waitForInitializedOrStart(session, startSettled, signal);

      if (startRejected) {
        await startPromise;
      }

      if (session.capabilities?.supportsConfigurationDoneRequest === true) {
        await sendDapRequest(session, "configurationDone", {}, 15_000, signal);
      }

      await startPromise;
    } catch (err) {
      closeSession(state, session, err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
    return {
      content: [{ type: "text", text: `Started DAP session ${session.id} (${matched.adapterName}) in ${matched.rootDir}` }],
      details: { sessionId: session.id, adapter: matched.adapterName, requestMode: action },
    };
  }

  const session = requireSession(state, params.sessionId);

  if (action === "terminate") {
    const terminateDebuggee =
      typeof params.terminateDebuggee === "boolean"
        ? params.terminateDebuggee
        : session.requestMode !== "attach";
    if (session.requestMode === "launch" && terminateDebuggee && session.capabilities?.supportsTerminateRequest) {
      try {
        await sendDapRequest(session, "terminate", { restart: false }, 2_000, signal);
      } catch {
        // Proceed with disconnect.
      }
    }
    try {
      await sendDapRequest(session, "disconnect", { terminateDebuggee }, 3_000, signal);
    } catch {
      // Proceed with process kill.
    }
    closeSession(state, session);
    return {
      content: [{ type: "text", text: `Terminated DAP session ${session.id}` }],
      details: { sessionId: session.id, terminateDebuggee },
    };
  }

  if (action === "output") {
    const stats = getOutputBufferStats(session.outputBuffer);
    const raw = session.outputBuffer.splice(0).join("");
    outputMetaCache.set(session.outputBuffer, { totalBytes: 0, len: 0, droppedChunks: 0, droppedBytes: 0 });

    const limitBytes =
      typeof params.maxBytes === "number" && Number.isFinite(params.maxBytes) && params.maxBytes > 0
        ? Math.min(MAX_OUTPUT_DRAIN_BYTES, Math.floor(params.maxBytes))
        : DEFAULT_OUTPUT_MAX_BYTES;

    let body = raw;
    let totalDroppedBytes = stats.droppedBytes;
    const rawBytes = Buffer.byteLength(raw, "utf-8");
    if (rawBytes > limitBytes) {
      body = sliceUtf8TailSafe(raw, limitBytes);
      totalDroppedBytes += rawBytes - Buffer.byteLength(body, "utf-8");
    }

    let text: string;
    if (stats.droppedChunks > 0 || totalDroppedBytes > 0) {
      const notice = `[truncated: dropped ${stats.droppedChunks} chunks / ${totalDroppedBytes} bytes]`;
      text = body.length > 0 ? `${notice}\n${body}` : notice;
    } else {
      text = body || "(no buffered output)";
    }

    return {
      content: [{ type: "text", text }],
      details: {
        sessionId: session.id,
        droppedChunks: stats.droppedChunks,
        droppedBytes: totalDroppedBytes,
      },
    };
  }

  if (action === "set_breakpoint") {
    if (!params.file || typeof params.line !== "number" || !Number.isInteger(params.line) || params.line < 1) {
      throw new Error("file and positive integer line are required for set_breakpoint");
    }
    const sourcePath = path.resolve(ctx.cwd, params.file);
    const nextMap = new Map<number, DapBreakpointSpec>(session.breakpoints.get(sourcePath) ?? []);
    const spec: DapBreakpointSpec = { line: params.line };
    if (params.condition !== undefined && params.condition !== "") spec.condition = params.condition;
    if (params.hitCondition !== undefined && params.hitCondition !== "") spec.hitCondition = params.hitCondition;
    if (params.logMessage !== undefined && params.logMessage !== "") spec.logMessage = params.logMessage;
    nextMap.set(params.line, spec);
    const orderedSpecs = [...nextMap.values()].sort((a, b) => a.line - b.line);
    const body = await sendDapRequest(
      session,
      "setBreakpoints",
      {
        source: { path: sourcePath },
        breakpoints: orderedSpecs,
      },
      15_000,
      signal,
    );
    session.breakpoints.set(sourcePath, nextMap);
    const bps = Array.isArray(body.breakpoints) ? (body.breakpoints as Array<Record<string, unknown>>) : [];
    return {
      content: [{ type: "text", text: formatBreakpoints(bps, sourcePath) }],
      details: { sessionId: session.id, sourcePath, count: orderedSpecs.length },
    };
  }

  if (action === "remove_breakpoint") {
    if (!params.file || typeof params.line !== "number" || !Number.isInteger(params.line) || params.line < 1) {
      throw new Error("file and positive integer line are required for remove_breakpoint");
    }
    const sourcePath = path.resolve(ctx.cwd, params.file);
    const nextMap = new Map<number, DapBreakpointSpec>(session.breakpoints.get(sourcePath) ?? []);
    nextMap.delete(params.line);
    const orderedSpecs = [...nextMap.values()].sort((a, b) => a.line - b.line);
    const body = await sendDapRequest(
      session,
      "setBreakpoints",
      {
        source: { path: sourcePath },
        breakpoints: orderedSpecs,
      },
      15_000,
      signal,
    );
    if (nextMap.size === 0) {
      session.breakpoints.delete(sourcePath);
    } else {
      session.breakpoints.set(sourcePath, nextMap);
    }
    const bps = Array.isArray(body.breakpoints) ? (body.breakpoints as Array<Record<string, unknown>>) : [];
    return {
      content: [{ type: "text", text: formatBreakpoints(bps, sourcePath) }],
      details: { sessionId: session.id, sourcePath, count: orderedSpecs.length },
    };
  }

  const threadId = params.threadId ?? session.stoppedThreadId ?? 1;
  const waitMs =
    typeof params.waitForStoppedMs === "number" && Number.isFinite(params.waitForStoppedMs) && params.waitForStoppedMs > 0
      ? Math.min(MAX_WAIT_FOR_STOPPED_MS, Math.floor(params.waitForStoppedMs))
      : 0;

  if (
    action === "continue" ||
    action === "step_over" ||
    action === "step_in" ||
    action === "step_out" ||
    action === "pause"
  ) {
    const commandMap: Record<string, { cmd: string; label: string }> = {
      continue: { cmd: "continue", label: `Continued thread ${threadId}` },
      step_over: { cmd: "next", label: `Stepped over thread ${threadId}` },
      step_in: { cmd: "stepIn", label: `Stepped into thread ${threadId}` },
      step_out: { cmd: "stepOut", label: `Stepped out thread ${threadId}` },
      pause: { cmd: "pause", label: `Paused thread ${threadId}` },
    };
    const { cmd, label } = commandMap[action];
    const waiter = waitMs > 0 ? createStoppedWaiter(session, waitMs, signal) : null;
    try {
      await sendDapRequest(session, cmd, { threadId }, 15_000, signal);
      if (action === "continue") session.status = "running";
    } catch (err) {
      waiter?.cancel();
      throw err;
    }
    if (waiter) {
      const stopped = await waiter.promise;
      if (stopped) {
        return {
          content: [{ type: "text", text: `${label} -> stopped (reason=${stopped.reason ?? "unknown"}, thread=${stopped.threadId ?? threadId})` }],
          details: { sessionId: session.id, threadId, stopped },
        };
      }
    }
    return { content: [{ type: "text", text: label }], details: { sessionId: session.id, threadId } };
  }

  if (action === "threads") {
    const body = await sendDapRequest(session, "threads", {}, 15_000, signal);
    const rawThreads = Array.isArray(body.threads) ? (body.threads as Array<{ id?: unknown; name?: unknown }>) : [];
    const formatted = formatBoundedThreads(rawThreads, session.stoppedThreadId);
    return {
      content: [{ type: "text", text: formatted.text }],
      details: {
        sessionId: session.id,
        totalThreads: formatted.totalThreads,
        shownThreads: formatted.shownThreads,
      },
    };
  }

  if (action === "stack_trace") {
    const startFrame =
      typeof params.startFrame === "number" && Number.isInteger(params.startFrame) && params.startFrame >= 0
        ? params.startFrame
        : 0;
    const levels =
      typeof params.levels === "number" && Number.isFinite(params.levels)
        ? Math.max(1, Math.min(MAX_STACK_LEVELS, Math.floor(params.levels)))
        : DEFAULT_STACK_LEVELS;
    const body = await sendDapRequest(session, "stackTrace", { threadId, startFrame, levels }, 15_000, signal);
    const rawFrames = Array.isArray(body.stackFrames)
      ? (body.stackFrames as Array<DapStackFrame & { presentationHint?: string }>)
      : [];
    const includeSubtle = params.includeSubtle === true;
    const nonSubtle = includeSubtle ? rawFrames : rawFrames.filter((f) => f.presentationHint !== "subtle");
    const visibleFrames = nonSubtle.length > 0 ? nonSubtle : rawFrames;
    const subtleOmitted = rawFrames.length - visibleFrames.length;
    const parts: string[] = [formatStackFrames(visibleFrames)];
    if (subtleOmitted > 0) {
      parts.push(`(+${subtleOmitted} subtle frames omitted; pass includeSubtle=true to show)`);
    }
    const totalFrames = typeof body.totalFrames === "number" && Number.isFinite(body.totalFrames) ? body.totalFrames : undefined;
    if (totalFrames !== undefined && totalFrames > startFrame + rawFrames.length) {
      parts.push(
        `(showing ${startFrame + 1}-${startFrame + rawFrames.length} of ${totalFrames} frames; pass startFrame=${startFrame + rawFrames.length} for more)`,
      );
    }
    return {
      content: [{ type: "text", text: capTextBytes(parts.join("\n"), MAX_STACK_TRACE_BYTES) }],
      details: {
        sessionId: session.id,
        threadId,
        startFrame,
        levels,
        totalFrames: totalFrames ?? rawFrames.length,
        subtleOmitted,
      },
    };
  }

  if (action === "scopes") {
    if (params.frameId === undefined) throw new Error("frameId is required for scopes");
    const body = await sendDapRequest(session, "scopes", { frameId: params.frameId }, 15_000, signal);
    const rawScopes = Array.isArray(body.scopes) ? (body.scopes as Array<Record<string, unknown>>) : [];
    return {
      content: [{ type: "text", text: formatBoundedScopes(rawScopes) }],
      details: { sessionId: session.id, scopeCount: rawScopes.length },
    };
  }

  if (action === "variables") {
    if (params.variablesReference === undefined) throw new Error("variablesReference is required for variables");
    const start =
      typeof params.start === "number" && Number.isInteger(params.start) && params.start >= 0
        ? params.start
        : undefined;
    const count =
      typeof params.count === "number" && Number.isFinite(params.count)
        ? Math.max(1, Math.min(MAX_VARIABLES_COUNT, Math.floor(params.count)))
        : DEFAULT_VARIABLES_COUNT;
    const reqArgs: Record<string, unknown> = {
      variablesReference: params.variablesReference,
      count,
    };
    if (params.filter === "indexed" || params.filter === "named") reqArgs.filter = params.filter;
    if (start !== undefined) reqArgs.start = start;
    const body = await sendDapRequest(session, "variables", reqArgs, 15_000, signal);
    const rawVars = Array.isArray(body.variables)
      ? (body.variables as Array<DapVariable & { namedVariables?: number; indexedVariables?: number }>)
      : [];
    const formatted = formatBoundedVariables(rawVars, start ?? 0, count);
    return {
      content: [{ type: "text", text: formatted.text }],
      details: {
        sessionId: session.id,
        shown: formatted.shown,
        totalReturned: formatted.totalReturned,
      },
    };
  }

  if (action === "evaluate") {
    if (typeof params.expression !== "string" || params.expression.length === 0) {
      throw new Error("expression is required for evaluate");
    }
    const allowSideEffects =
      params.allowSideEffects === false ? false : params.allowSideEffects === true || params.context === "repl";
    validateEvaluateExpression(params.expression, allowSideEffects);
    const evalContext = params.context ?? (allowSideEffects ? "repl" : "watch");
    const body = await sendDapRequest(
      session,
      "evaluate",
      {
        expression: params.expression,
        frameId: params.frameId,
        context: evalContext,
      },
      15_000,
      signal,
    );
    const rawResult = body.result !== undefined && body.result !== null ? String(body.result) : "(undefined)";
    const boundedResult = capTextBytes(rawResult, MAX_EVALUATE_RESULT_BYTES);
    const typePart = body.type ? ` (${body.type})` : "";
    const refPart =
      typeof body.variablesReference === "number" && body.variablesReference > 0
        ? ` [ref=${body.variablesReference}]`
        : "";
    return {
      content: [{ type: "text", text: `${boundedResult}${typePart}${refPart}` }],
      details: {
        sessionId: session.id,
        context: evalContext,
        variablesReference: typeof body.variablesReference === "number" ? body.variablesReference : 0,
      },
    };
  }

  throw new Error(`Unsupported DAP action: ${action}`);
}
