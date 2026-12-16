/**
 * pi/extensions/ 配下の CLI ブリッジ拡張(bridge-claude.ts・bridge-antigravity.ts・bridge-codex.ts)が
 * 共有するプロセス起動・abort処理ロジック。
 *
 * 3ファイルとも「他CLIバイナリをspawnし、stdout/stderrをストリーミング蓄積し、AbortSignal経由の
 * キャンセルをSIGTERM→3秒後SIGKILLで処理する」という同一のプロセス管理コードを持っていた
 * (2026-09-03のAI関連dotfiles横断調査で発見、各ファイル約180行中約35行が一字一句同一)。
 * この部分だけを共有し、各ツール固有のもの(paramsスキーマ・buildArgs・render関数・
 * ResultDetails型の形)は各ファイルに残す — パラメータスキーマ・CLI引数構築・表示文言は
 * ツールごとに本質的に異なり、無理に1つの型へ押し込めると可読性を損なうため。
 *
 * 注意: このファイルはPi Coding Agentの拡張機能ディスカバリの対象にしてはならない
 * (agent/hooks/pi/lib/shared.ts と同じ理由 — index.ts/index.js/package.jsonを置かなければ
 * `lib/` サブディレクトリ自体がスキャン対象から外れることを実装ソース直読で確認済み)。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export interface CliBridgeRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  wasAborted: boolean;
  timedOut?: boolean;
  truncated?: boolean;
}

export interface CliBridgeStreamUpdate {
  /** その時点までに蓄積されたstdout(まだ空の可能性がある)。 */
  stdout: string;
  /** その時点までに蓄積されたstderr。 */
  stderr: string;
  /** 画面表示用テキスト(stdoutが空ならrunningPlaceholderになる)。 */
  displayText: string;
}

export interface CliBridgeRunOptions {
  binary: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Optional stdin payload piped to child; when omitted, stdin remains "ignore". */
  stdin?: string;
  signal?: AbortSignal;
  /** Timeout in milliseconds (default: 180,000ms / 3 minutes). 0 disables timeout. */
  timeoutMs?: number;
  /** Maximum bytes captured per stream (stdout/stderr independently). Default: 2 MiB. */
  maxOutputBytes?: number;
  /** Optional circuit breaker cooldown override in milliseconds (default: CIRCUIT_BREAKER_COOLDOWN_MS). */
  circuitBreakerCooldownMs?: number;
  /** stdoutが空の間、displayTextとして使うプレースホルダ文言(例: "(Claude Code running...)")。 */
  runningPlaceholder: string;
  /** stdoutのチャンク受信のたびに呼ばれる。呼び出し側でResultDetails形状のonUpdateを組み立てる。 */
  onUpdate?: (update: CliBridgeStreamUpdate) => void;
}

export interface SanitizeCliBridgeEnvOptions {
  /** Also scrub cloud/API credential variables (also enabled by CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1). */
  scrubSecrets?: boolean;
}

export interface CircuitBreakerState {
  status: "CLOSED" | "OPEN" | "HALF_OPEN";
  failureCount: number;
  lastFailureTime: number;
}

interface InternalCircuitBreakerState extends CircuitBreakerState {
  lastFailureMono: number;
  halfOpenInFlight: boolean;
}

export const CIRCUIT_BREAKER_FAILURE_THRESHOLD = 3;
export const CIRCUIT_BREAKER_COOLDOWN_MS = 30_000;
export const CIRCUIT_BREAKER_EXIT_CODE = 111;
export const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const UPDATE_THROTTLE_MS = 40;
const TRUNCATION_MARKER = "\n[OUTPUT TRUNCATED]\n";
const TRUNCATION_MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
const HEAD_TAIL_MIN_MAX_BYTES = 256;
const SHUTDOWN_SIGKILL_GRACE_MS = 250;

const CLI_BRIDGE_STRIPPED_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "BASH_ENV",
  "ENV",
  "IFS",
  "PROMPT_COMMAND",
  "PS4",
]);

const CLI_BRIDGE_SECRET_ENV_RE =
  /^(?:AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|SECURITY_TOKEN)|GOOGLE_APPLICATION_CREDENTIALS|AZURE_(?:CLIENT_SECRET|STORAGE_KEY|SAS_TOKEN)|GH_TOKEN|GITHUB_TOKEN|GITLAB_TOKEN|NPM_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|OPENROUTER_API_KEY)|(?:_SECRET(?:_KEY)?|_ACCESS_KEY|_PRIVATE_KEY|_API_KEY|_TOKEN|_PASSWORD)$/i;

export function sanitizeCliBridgeEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts?: SanitizeCliBridgeEnvOptions,
): NodeJS.ProcessEnv {
  const scrubSecrets =
    opts?.scrubSecrets === true ||
    (opts?.scrubSecrets !== false && baseEnv.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB === "1");
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (CLI_BRIDGE_STRIPPED_ENV_KEYS.has(k)) continue;
    if (scrubSecrets && CLI_BRIDGE_SECRET_ENV_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

const activeCliBridgePgids = new Set<number>();
let bridgeShutdownSweepRegistered = false;

function sweepActiveCliBridgePgids(sig: NodeJS.Signals): void {
  for (const pgid of Array.from(activeCliBridgePgids)) {
    try {
      process.kill(-pgid, sig);
    } catch {}
  }
}

function ensureBridgeShutdownSweepRegistered(): void {
  if (bridgeShutdownSweepRegistered) return;
  bridgeShutdownSweepRegistered = true;
  process.once("exit", () => {
    sweepActiveCliBridgePgids("SIGTERM");
    activeCliBridgePgids.clear();
  });
  const handleSignal = (sig: NodeJS.Signals) => {
    const snapshot = Array.from(activeCliBridgePgids);
    if (snapshot.length > 0) {
      sweepActiveCliBridgePgids("SIGTERM");
      const killTimer = setTimeout(() => {
        for (const pgid of snapshot) {
          try {
            process.kill(-pgid, "SIGKILL");
          } catch {}
          activeCliBridgePgids.delete(pgid);
        }
        if (process.listenerCount(sig) === 0) {
          try {
            process.kill(process.pid, sig);
          } catch {}
        }
      }, SHUTDOWN_SIGKILL_GRACE_MS);
      killTimer.unref?.();
      return;
    }
    if (process.listenerCount(sig) === 0) {
      try {
        process.kill(process.pid, sig);
      } catch {}
    }
  };
  process.once("SIGINT", () => handleSignal("SIGINT"));
  process.once("SIGTERM", () => handleSignal("SIGTERM"));
}

export function getActiveCliBridgePgidsCountForTest(): number {
  return activeCliBridgePgids.size;
}

interface BoundedStreamCapture {
  append(chunk: Buffer | string): boolean;
  getLiveText(): string;
  finalize(): string;
  isTruncated(): boolean;
}

function createBoundedStreamCapture(maxBytes: number): BoundedStreamCapture {
  const useHeadTail = maxBytes >= HEAD_TAIL_MIN_MAX_BYTES;
  const usable = useHeadTail ? Math.max(0, maxBytes - TRUNCATION_MARKER_BYTES) : maxBytes;
  const headBudget = useHeadTail ? Math.floor(usable * 0.25) : maxBytes;
  const tailBudget = useHeadTail ? Math.max(0, usable - headBudget) : 0;

  const decoder = new StringDecoder("utf8");
  let liveText = "";
  let headText = "";
  let totalBytes = 0;
  let truncated = false;
  let preTruncBufs: Buffer[] = [];
  let tailChunks: Buffer[] = [];
  let tailBytes = 0;

  const pushTail = (buf: Buffer) => {
    if (tailBudget <= 0 || buf.length === 0) return;
    if (buf.length >= tailBudget) {
      tailChunks = [Buffer.from(buf.subarray(buf.length - tailBudget))];
      tailBytes = tailBudget;
      return;
    }
    tailChunks.push(Buffer.from(buf));
    tailBytes += buf.length;
    while (tailBytes > tailBudget && tailChunks.length > 0) {
      const excess = tailBytes - tailBudget;
      const first = tailChunks[0];
      if (first.length <= excess) {
        tailChunks.shift();
        tailBytes -= first.length;
      } else {
        tailChunks[0] = first.subarray(excess);
        tailBytes -= excess;
      }
    }
  };

  return {
    append(chunk: Buffer | string): boolean {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (truncated) {
        if (useHeadTail) pushTail(buf);
        return false;
      }
      if (totalBytes + buf.length <= maxBytes) {
        totalBytes += buf.length;
        if (useHeadTail) preTruncBufs.push(Buffer.from(buf));
        const text = decoder.write(buf);
        if (text.length > 0) {
          liveText += text;
          return true;
        }
        return false;
      }

      truncated = true;
      if (!useHeadTail) {
        const remaining = maxBytes - totalBytes;
        let text = "";
        if (remaining > 0) {
          text += decoder.write(buf.subarray(0, remaining));
        }
        text += decoder.end();
        text += TRUNCATION_MARKER;
        totalBytes = maxBytes;
        liveText += text;
        return text.length > 0;
      }

      // Transition to head+tail retention: preserve leading headBudget bytes and trailing tailBudget bytes.
      const headParts: Buffer[] = [];
      let headLeft = headBudget;
      const pushSegment = (seg: Buffer) => {
        if (headLeft > 0) {
          const take = Math.min(headLeft, seg.length);
          headParts.push(seg.subarray(0, take));
          headLeft -= take;
          if (take < seg.length) {
            pushTail(seg.subarray(take));
          }
        } else {
          pushTail(seg);
        }
      };
      for (const prev of preTruncBufs) pushSegment(prev);
      preTruncBufs = [];
      pushSegment(buf);
      totalBytes = maxBytes;

      const headDec = new StringDecoder("utf8");
      headText = headParts.length > 0 ? headDec.write(Buffer.concat(headParts)) : "";
      liveText = headText + TRUNCATION_MARKER;
      return true;
    },

    getLiveText(): string {
      return liveText;
    },

    finalize(): string {
      if (!truncated) {
        const rest = decoder.end();
        if (rest.length > 0) liveText += rest;
        preTruncBufs = [];
        return liveText;
      }
      if (!useHeadTail || tailBytes === 0) {
        return liveText;
      }
      const tailRaw = Buffer.concat(tailChunks);
      tailChunks = [];
      // Skip up to 3 leading UTF-8 continuation bytes so tail starts on a clean code-point boundary.
      let start = 0;
      while (start < tailRaw.length && start < 3 && (tailRaw[start] & 0xc0) === 0x80) {
        start++;
      }
      liveText = headText + TRUNCATION_MARKER + tailRaw.subarray(start).toString("utf8");
      return liveText;
    },

    isTruncated(): boolean {
      return truncated;
    },
  };
}

const circuitBreakers = new Map<string, InternalCircuitBreakerState>();

function getOrCreateBreaker(binary: string): InternalCircuitBreakerState {
  let existing = circuitBreakers.get(binary);
  if (!existing) {
    existing = {
      status: "CLOSED",
      failureCount: 0,
      lastFailureTime: 0,
      lastFailureMono: 0,
      halfOpenInFlight: false,
    };
    circuitBreakers.set(binary, existing);
  }
  return existing;
}

export function getCircuitBreakerState(binary: string): CircuitBreakerState {
  const existing = circuitBreakers.get(binary);
  if (existing) {
    return {
      status: existing.status,
      failureCount: existing.failureCount,
      lastFailureTime: existing.lastFailureTime,
    };
  }
  return {
    status: "CLOSED",
    failureCount: 0,
    lastFailureTime: 0,
  };
}

export function resetCircuitBreakers(): void {
  circuitBreakers.clear();
}

function destroyStream(stream: NodeJS.ReadableStream | NodeJS.WritableStream | null | undefined): void {
  if (!stream) return;
  try {
    const destroyable = stream as (NodeJS.ReadableStream | NodeJS.WritableStream) & {
      destroyed?: boolean;
      destroy?: () => void;
    };
    if (!destroyable.destroyed && typeof destroyable.destroy === "function") {
      destroyable.destroy();
    }
  } catch {}
}

/**
 * Spawn an external CLI binary and wait for completion (or abort/timeout).
 * Includes circuit-breaker protection and process-group-safe reclamation.
 */
export function runCliBridge(opts: CliBridgeRunOptions): Promise<CliBridgeRunResult> {
  // Pre-abort short-circuit BEFORE touching breaker state / halfOpenInFlight or spawning.
  if (opts.signal?.aborted) {
    return Promise.resolve({
      exitCode: 130,
      stdout: "",
      stderr: "",
      wasAborted: true,
      timedOut: false,
      truncated: false,
    });
  }

  // Fail closed on NUL bytes in binary or arguments before touching breaker or spawning.
  if (opts.binary.includes("\0") || opts.args.some((arg) => arg.includes("\0"))) {
    return Promise.resolve({
      exitCode: 1,
      stdout: "",
      stderr: "Process error: NUL byte rejected in binary or arguments",
      wasAborted: false,
      timedOut: false,
      truncated: false,
    });
  }

  const breaker = getOrCreateBreaker(opts.binary);
  const nowMono = performance.now();
  const cooldownMs = opts.circuitBreakerCooldownMs ?? CIRCUIT_BREAKER_COOLDOWN_MS;
  let acquiredHalfOpenProbe = false;

  if (breaker.status === "OPEN") {
    const elapsed = nowMono - breaker.lastFailureMono;
    if (elapsed >= cooldownMs) {
      breaker.status = "HALF_OPEN";
      breaker.halfOpenInFlight = true;
      acquiredHalfOpenProbe = true;
    } else {
      const remainingSec = Math.max(1, Math.round((cooldownMs - elapsed) / 1000));
      return Promise.resolve({
        exitCode: CIRCUIT_BREAKER_EXIT_CODE,
        stdout: "",
        stderr: `Circuit breaker OPEN for binary '${opts.binary}': ${breaker.failureCount} consecutive failures. Cooldown active for ${remainingSec}s. Please use alternate fallback CLI.`,
        wasAborted: false,
        timedOut: false,
        truncated: false,
      });
    }
  } else if (breaker.status === "HALF_OPEN") {
    if (breaker.halfOpenInFlight) {
      return Promise.resolve({
        exitCode: CIRCUIT_BREAKER_EXIT_CODE,
        stdout: "",
        stderr: `Circuit breaker HALF_OPEN probe already in flight for binary '${opts.binary}'. Please retry or use alternate fallback CLI.`,
        wasAborted: false,
        timedOut: false,
        truncated: false,
      });
    }
    breaker.halfOpenInFlight = true;
    acquiredHalfOpenProbe = true;
  }

  return new Promise((resolve) => {
    let wasAborted = false;
    let timedOut = false;
    let exited = false;
    let pipeClosed = false;
    let escalating = false;
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let escalationTimers: NodeJS.Timeout[] = [];
    let updateThrottleTimer: NodeJS.Timeout | null = null;
    let lastUpdateMono = -Infinity;
    let pendingUpdate = false;
    let abortCleanup: (() => void) | null = null;
    let proc: ChildProcess | null = null;
    let trackedPgid: number | null = null;
    let stderrSuffix = "";

    const timeoutLimit = opts.timeoutMs ?? 180_000;
    const maxBytes =
      opts.maxOutputBytes !== undefined && opts.maxOutputBytes >= 0
        ? opts.maxOutputBytes
        : DEFAULT_MAX_OUTPUT_BYTES;
    const stdoutCap = createBoundedStreamCapture(maxBytes);
    const stderrCap = createBoundedStreamCapture(maxBytes);

    const disposeAbortListener = () => {
      if (abortCleanup) {
        const dispose = abortCleanup;
        abortCleanup = null;
        dispose();
      }
    };

    const emitUpdate = () => {
      pendingUpdate = false;
      if (!opts.onUpdate) return;
      lastUpdateMono = performance.now();
      const currentStdout = stdoutCap.getLiveText();
      const currentStderr = stderrCap.getLiveText() + stderrSuffix;
      opts.onUpdate({
        stdout: currentStdout,
        stderr: currentStderr,
        displayText: currentStdout || opts.runningPlaceholder,
      });
    };

    const scheduleUpdate = () => {
      if (!opts.onUpdate) return;
      const now = performance.now();
      const elapsed = now - lastUpdateMono;
      if (elapsed >= UPDATE_THROTTLE_MS) {
        if (updateThrottleTimer) {
          clearTimeout(updateThrottleTimer);
          updateThrottleTimer = null;
        }
        emitUpdate();
        return;
      }
      pendingUpdate = true;
      if (!updateThrottleTimer) {
        const delay = Math.max(1, Math.ceil(UPDATE_THROTTLE_MS - elapsed));
        updateThrottleTimer = setTimeout(() => {
          updateThrottleTimer = null;
          if (!settled && pendingUpdate) {
            emitUpdate();
          }
        }, delay);
        updateThrottleTimer.unref?.();
      }
    };

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (updateThrottleTimer) {
        clearTimeout(updateThrottleTimer);
        updateThrottleTimer = null;
      }
      for (const t of escalationTimers) {
        clearTimeout(t);
      }
      escalationTimers = [];
      disposeAbortListener();
      if (trackedPgid !== null) {
        activeCliBridgePgids.delete(trackedPgid);
        trackedPgid = null;
      }
      destroyStream(proc?.stdin);
      destroyStream(proc?.stdout);
      destroyStream(proc?.stderr);
    };

    // Resolve exactly once: Node.js emits both 'error' and 'close' for spawn
    // failures (ENOENT etc.), and timeout/abort escalation must never leave the
    // caller's promise pending forever even if pipes are retained by descendants.
    const handleOutcome = (code: number | null, customError?: string) => {
      if (settled) return;
      settled = true;

      const finalStdout = stdoutCap.finalize();
      let finalStderr = stderrCap.finalize() + stderrSuffix;

      if ((pendingUpdate || stdoutCap.isTruncated()) && opts.onUpdate) {
        emitUpdate();
      }

      cleanup();

      if (acquiredHalfOpenProbe) {
        breaker.halfOpenInFlight = false;
      }

      // Escalation status wins over a late 'close' code: a timed-out or aborted
      // invocation must be reported as such even if the pipe eventually closes
      // with a clean exit code, so callers see the true outcome and the circuit
      // breaker records the failure.
      const finalCode = timedOut ? 124 : wasAborted ? 130 : (code ?? 0);
      if (customError) {
        finalStderr += `\n${customError}`;
      }

      if (finalCode === 0) {
        breaker.status = "CLOSED";
        breaker.failureCount = 0;
        breaker.halfOpenInFlight = false;
      } else if (timedOut || !wasAborted) {
        breaker.failureCount++;
        breaker.lastFailureTime = Date.now();
        breaker.lastFailureMono = performance.now();
        if (breaker.status === "HALF_OPEN" || breaker.failureCount >= CIRCUIT_BREAKER_FAILURE_THRESHOLD) {
          breaker.status = "OPEN";
        }
      }

      resolve({
        exitCode: finalCode,
        stdout: finalStdout,
        stderr: finalStderr,
        wasAborted,
        timedOut,
        truncated: stdoutCap.isTruncated() || stderrCap.isTruncated(),
      });
    };

    const hasStdin = opts.stdin !== undefined;
    try {
      proc = spawn(opts.binary, opts.args, {
        cwd: opts.cwd,
        env: opts.env ?? sanitizeCliBridgeEnv(process.env),
        stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      handleOutcome(1, `Process error: ${msg}`);
      return;
    }

    if (typeof proc.pid === "number" && proc.pid > 0) {
      const pgid = proc.pid;
      trackedPgid = pgid;
      ensureBridgeShutdownSweepRegistered();
      activeCliBridgePgids.add(pgid);
    }

    if (hasStdin && proc.stdin) {
      proc.stdin.on("error", () => {});
      try {
        proc.stdin.end(opts.stdin);
      } catch {}
    }

    // Grace period after SIGKILL: if the child still refuses to release the
    // stdout/stderr pipes (e.g. detached grandchild), force-resolve so callers
    // never hang and the circuit breaker still records the failure. Fires even
    // when the parent already exited (`exited === true`) because 'close' can be
    // delayed indefinitely while a descendant holds the pipe open.
    const scheduleForceResolve = (graceMs: number) => {
      const t = setTimeout(() => {
        if (!settled) {
          handleOutcome(null);
        }
      }, graceMs);
      t.unref?.();
      escalationTimers.push(t);
    };

    proc.on("exit", () => {
      exited = true;
    });

    proc.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdoutCap.append(chunk)) {
        scheduleUpdate();
      }
    });

    proc.stderr?.on("data", (chunk: Buffer | string) => {
      stderrCap.append(chunk);
    });

    proc.on("close", (code) => {
      pipeClosed = true;
      handleOutcome(code);
    });

    proc.on("error", (err) => {
      handleOutcome(1, `Process error: ${err.message}`);
    });

    const killGroup = (sig: NodeJS.Signals) => {
      if (proc && typeof proc.pid === "number" && proc.pid > 0) {
        try {
          process.kill(-proc.pid, sig);
        } catch {}
      }
    };

    const escalate = () => {
      if (escalating || settled) return;
      escalating = true;
      killGroup("SIGTERM");
      const t = setTimeout(() => {
        if (!settled && (!exited || !pipeClosed)) {
          killGroup("SIGKILL");
        }
        scheduleForceResolve(1000);
      }, 3000);
      t.unref?.();
      escalationTimers.push(t);
    };

    // Timeout Protection. Mirrors the abort path: mark timedOut and escalate
    // regardless of whether the parent already exited, because 'close' can be
    // delayed indefinitely while a descendant holds the pipe open. SIGTERM/
    // SIGKILL sends are internally gated on process/pipe liveness, and the forced
    // resolution is unconditional so callers never hang.
    if (timeoutLimit > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        stderrSuffix += `\n[TIMEOUT] Process '${opts.binary}' exceeded execution deadline of ${timeoutLimit}ms. Terminated.`;
        escalate();
      }, timeoutLimit);
      timeoutTimer.unref?.();
    }

    if (opts.signal) {
      const killProc = () => {
        if (settled) return;
        wasAborted = true;
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        disposeAbortListener();
        escalate();
      };
      if (opts.signal.aborted) {
        killProc();
      } else {
        opts.signal.addEventListener("abort", killProc, { once: true });
        abortCleanup = () => {
          opts.signal?.removeEventListener("abort", killProc);
        };
      }
    }
  });
}

/**
 * exitCode/stdout/stderrから表示用テキストとisErrorを導出する共通ルール
 * (3ブリッジとも同一: stdoutがあればそれを使い、無ければexitCode!=0時はstderrかフォールバック
 * 文言、成功時は"(no output)")。
 */
export function deriveCliBridgeOutput(
  exitCode: number,
  stdout: string,
  stderr: string,
  errorFallbackText: string,
): { isError: boolean; outputText: string } {
  const isError = exitCode !== 0;
  const outputText = stdout.trim() || (isError ? stderr.trim() || errorFallbackText : "(no output)");
  return { isError, outputText };
}
