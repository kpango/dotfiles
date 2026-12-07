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

function destroyStream(stream: NodeJS.ReadableStream | null | undefined): void {
  if (!stream) return;
  try {
    const destroyable = stream as NodeJS.ReadableStream & {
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
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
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

    const timeoutLimit = opts.timeoutMs ?? 180_000;
    const maxBytes =
      opts.maxOutputBytes !== undefined && opts.maxOutputBytes >= 0
        ? opts.maxOutputBytes
        : DEFAULT_MAX_OUTPUT_BYTES;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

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
      opts.onUpdate({
        stdout,
        stderr,
        displayText: stdout || opts.runningPlaceholder,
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

    const appendChunk = (
      chunk: Buffer | string,
      decoder: StringDecoder,
      currentBytes: number,
      isTruncated: boolean,
    ): { text: string; bytes: number; truncated: boolean } => {
      if (isTruncated) {
        return { text: "", bytes: currentBytes, truncated: true };
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      const remaining = maxBytes - currentBytes;
      if (buf.length <= remaining) {
        return {
          text: decoder.write(buf),
          bytes: currentBytes + buf.length,
          truncated: false,
        };
      }
      let text = "";
      if (remaining > 0) {
        text += decoder.write(buf.subarray(0, remaining));
      }
      text += decoder.end();
      text += TRUNCATION_MARKER;
      return {
        text,
        bytes: maxBytes,
        truncated: true,
      };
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
      destroyStream(proc?.stdout);
      destroyStream(proc?.stderr);
    };

    // Resolve exactly once: Node.js emits both 'error' and 'close' for spawn
    // failures (ENOENT etc.), and timeout/abort escalation must never leave the
    // caller's promise pending forever even if pipes are retained by descendants.
    const handleOutcome = (code: number | null, customError?: string) => {
      if (settled) return;
      settled = true;

      if (!stdoutTruncated) {
        const tail = stdoutDecoder.end();
        if (tail.length > 0) {
          stdout += tail;
          pendingUpdate = true;
        }
      }
      if (!stderrTruncated) {
        const tail = stderrDecoder.end();
        if (tail.length > 0) {
          stderr += tail;
        }
      }

      if (pendingUpdate && opts.onUpdate) {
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
        stderr += `\n${customError}`;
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
        stdout,
        stderr,
        wasAborted,
        timedOut,
        truncated: stdoutTruncated || stderrTruncated,
      });
    };

    try {
      proc = spawn(opts.binary, opts.args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      handleOutcome(1, `Process error: ${msg}`);
      return;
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
      const res = appendChunk(chunk, stdoutDecoder, stdoutBytes, stdoutTruncated);
      stdoutBytes = res.bytes;
      stdoutTruncated = res.truncated;
      if (res.text.length > 0) {
        stdout += res.text;
        scheduleUpdate();
      }
    });

    proc.stderr?.on("data", (chunk: Buffer | string) => {
      const res = appendChunk(chunk, stderrDecoder, stderrBytes, stderrTruncated);
      stderrBytes = res.bytes;
      stderrTruncated = res.truncated;
      if (res.text.length > 0) {
        stderr += res.text;
      }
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
        stderr += `\n[TIMEOUT] Process '${opts.binary}' exceeded execution deadline of ${timeoutLimit}ms. Terminated.`;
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
