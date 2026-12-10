/**
 * Continual Harness Refinement Core Library
 *
 * Scans session logs for failure patterns (hook rejections, rate limits, tool errors,
 * token exhaustion), formulates concrete configuration refinement proposals for
 * model-routing.json and sol-pi.json, validates syntax, and applies patches with backups.
 */

import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { canonicalizeJson } from "./canonical-json";
import { getLowFallbackEntry } from "./model-catalog";
import {
  evaluateOnlineCompaction,
  isBuildOrTestCommand,
  isEditTool,
  loadSolPiConfig,
  pricingCliffFor,
  verifyQuotesInRawLog,
  type SolPiConfig,
} from "./sol-pi-pricing-core";

export type FailureCategory =
  | "hook_rejection"
  | "tool_error"
  | "rate_limit"
  | "token_exhaustion"
  | "invalid_effort"
  | "cache_inefficiency"
  | "action_fusion_miss"
  | "pricing_cliff_crossed"
  | "evidence_quote_mismatch";

export interface FailureSignature {
  signatureId: string;
  category: FailureCategory;
  toolName?: string;
  model?: string;
  occurrences: number;
  firstSeen: number;
  lastSeen: number;
  sampleErrorMessage: string;
  distinctSessions?: number;
}

export type DiffType =
  | "routing_fallback"
  | "thinking_budget"
  | "retry_tuning"
  | "prompt_guardrail"
  | "cache_tuning";

export interface AheManifest {
  rootCause: string;
  predictedFixes: string[];
  regressionRisks: string[];
}

export interface ParetoMetadata {
  expectedCostDeltaUsd?: number;
  expectedHitRateDeltaPct?: number;
  latencyImpact?: "lower" | "neutral" | "higher";
}

export interface RefinementProposal {
  id: string;
  targetFile: "model-routing.json" | "sol-pi.json" | string;
  rationale: string;
  diffType: DiffType;
  proposedPatch: any;
  confidence: number; // 0.0 - 1.0
  aheManifest?: AheManifest;
  paretoMetadata?: ParetoMetadata;
}

export interface SessionScanWindowResult {
  signatures: FailureSignature[];
  sessionCount: number;
  turnCount: number;
}

const MAX_JSONL_LINE_CHARS = 262_144;
const UNSAFE_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function containsUnsafeProtoKey(value: unknown, depth = 0): boolean {
  if (depth > 64 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsUnsafeProtoKey(item, depth + 1)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (UNSAFE_PROTO_KEYS.has(key)) return true;
    if (containsUnsafeProtoKey((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

function stripUnsafeProtoKeys<T>(value: T, depth = 0): T {
  if (depth > 64 || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripUnsafeProtoKeys(item, depth + 1)) as unknown as T;
  }
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (UNSAFE_PROTO_KEYS.has(key)) continue;
    clean[key] = stripUnsafeProtoKeys((value as Record<string, unknown>)[key], depth + 1);
  }
  return clean as T;
}

function writeFileAtomicDurable(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const c = fs.constants as Record<string, number>;
  const nofollow = c.O_NOFOLLOW ?? 0;
  const dirFlag = c.O_DIRECTORY ?? 0;
  const openFlags = c.O_WRONLY | c.O_CREAT | c.O_EXCL | nofollow;
  const buf = Buffer.from(content, "utf-8");

  const assertRegularOrMissing = (): void => {
    try {
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`refusing atomic write to unsafe target: ${filePath}`);
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
  };
  assertRegularOrMissing();

  let tmpPath = "";
  let fd: number | undefined;
  for (let attempt = 0; ; attempt++) {
    const suffix = randomBytes(8).toString("hex");
    tmpPath = path.join(dir, `.${base}.${process.pid}.${suffix}.tmp`);
    try {
      fd = fs.openSync(tmpPath, openFlags, mode);
      break;
    } catch (err: any) {
      if (err?.code !== "EEXIST" || attempt >= 16) throw err;
    }
  }

  let renamed = false;
  try {
    let offset = 0;
    while (offset < buf.length) {
      const written = fs.writeSync(fd, buf, offset, buf.length - offset);
      if (written <= 0) throw new Error(`short write to ${tmpPath}`);
      offset += written;
    }
    try {
      fs.fchmodSync(fd, mode);
    } catch {
      // ignore on filesystems without POSIX modes
    }
    try {
      fs.fsyncSync(fd);
    } catch {
      // best-effort fsync
    }
    fs.closeSync(fd);
    fd = undefined;
    assertRegularOrMissing();
    fs.renameSync(tmpPath, filePath);
    renamed = true;
    let dirFd: number | undefined;
    try {
      try {
        dirFd = fs.openSync(dir, c.O_RDONLY | dirFlag | nofollow);
      } catch (openErr: any) {
        if (openErr?.code === "EINVAL" && dirFlag !== 0) {
          dirFd = fs.openSync(dir, c.O_RDONLY | nofollow);
        } else {
          throw openErr;
        }
      }
      fs.fsyncSync(dirFd);
    } catch {
      // best-effort directory fsync
    } finally {
      if (dirFd !== undefined) {
        try {
          fs.closeSync(dirFd);
        } catch {
          // ignore close failure
        }
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    if (!renamed && tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
    }
  }
}

function isUnknownDirent(d: fs.Dirent): boolean {
  return (
    !d.isFile() &&
    !d.isDirectory() &&
    !d.isSymbolicLink() &&
    !d.isFIFO() &&
    !d.isSocket() &&
    !d.isCharacterDevice() &&
    !d.isBlockDevice()
  );
}

type DetailedReadResult =
  | { status: "ok"; text: string; mtimeMs: number; size: number }
  | { status: "enoent" }
  | { status: "symlink" }
  | { status: "not_regular" }
  | { status: "too_large" }
  | { status: "too_old" }
  | { status: "error"; code?: string; message: string };

function readRegularTextFileDetailed(
  filePath: string,
  maxBytes: number,
  minMtimeMs?: number,
): DetailedReadResult {
  if (!filePath || typeof filePath !== "string" || filePath.includes("\0")) {
    return { status: "error", message: "invalid file path" };
  }
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes < 0) {
    return { status: "error", message: "invalid maxBytes" };
  }
  const c = fs.constants;
  const flags = c.O_RDONLY | (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err: any) {
    if (err?.code === "ENOENT") return { status: "enoent" };
    if (err?.code === "ELOOP") return { status: "symlink" };
    if (err?.code === "EISDIR" || err?.code === "ENXIO") return { status: "not_regular" };
    return { status: "error", code: err?.code, message: err?.message ?? String(err) };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { status: "not_regular" };
    if (st.size > maxBytes) return { status: "too_large" };
    if (!Number.isFinite(st.mtimeMs)) return { status: "error", message: "invalid mtime" };
    if (minMtimeMs !== undefined && Number.isFinite(minMtimeMs) && st.mtimeMs < minMtimeMs) {
      return { status: "too_old" };
    }
    const bytes = readFdBounded(fd, maxBytes);
    return { status: "ok", text: bytes.toString("utf-8"), mtimeMs: st.mtimeMs, size: bytes.length };
  } catch (err: any) {
    if (typeof err?.message === "string" && err.message.includes("exceeds")) {
      return { status: "too_large" };
    }
    return { status: "error", code: err?.code, message: err?.message ?? String(err) };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close failure
    }
  }
}

/**
 * Opens `filePath` with `O_RDONLY | O_NOFOLLOW` (plus `O_NONBLOCK` when available so FIFOs never block),
 * verifies `fstatSync(fd)` is a regular file within `maxBytes` (and optionally `mtimeMs >= minMtimeMs`),
 * reads bounded UTF-8 text from `fd`, and closes `fd` in `finally`.
 */
export function readRegularTextFileBounded(
  filePath: string,
  maxBytes: number,
  minMtimeMs?: number,
): { text: string; mtimeMs: number } | null {
  const res = readRegularTextFileDetailed(filePath, maxBytes, minMtimeMs);
  return res.status === "ok" ? { text: res.text, mtimeMs: res.mtimeMs } : null;
}

interface ScanTextFileLinesOptions {
  tailWindowOnOversize?: boolean;
  maxBytes?: number;
}

/**
 * Streams physical lines from a regular file using a per-call 64 KiB buffer and O_NOFOLLOW | O_NONBLOCK.
 * Enforces `maxBytes` and exact physical-line cap `maxLines` (matching LF and CRLF boundaries).
 * When `opts.tailWindowOnOversize` is true and `st.size > maxBytes`, `pread`s the tail window
 * `[st.size - maxBytes, st.size)` aligned to the next `\n` instead of dropping the file.
 */
function scanRegularTextFileLines(
  filePath: string,
  maxBytes: number,
  maxLines: number,
  onLine: (line: string, mtimeMs: number) => void,
  minMtimeMs?: number,
  opts?: ScanTextFileLinesOptions,
): { mtimeMs: number; truncatedTail?: boolean } | null {
  if (!filePath || typeof filePath !== "string" || filePath.includes("\0")) return null;
  const effMaxBytes =
    opts?.maxBytes !== undefined && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 0
      ? Math.floor(opts.maxBytes)
      : maxBytes;
  if (typeof effMaxBytes !== "number" || !Number.isFinite(effMaxBytes) || effMaxBytes < 0) return null;
  const c = fs.constants as Record<string, number>;
  const flags = c.O_RDONLY | (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !Number.isFinite(st.mtimeMs)) return null;
    if (minMtimeMs !== undefined && Number.isFinite(minMtimeMs) && st.mtimeMs < minMtimeMs) return null;
    let truncatedTail = false;
    let readPos: number | null = null;
    let dropFirstPartialLine = false;
    if (st.size > effMaxBytes) {
      if (opts?.tailWindowOnOversize !== true || effMaxBytes <= 0) return null;
      truncatedTail = true;
      readPos = st.size - effMaxBytes;
      dropFirstPartialLine = readPos > 0;
    }
    const mtimeMs = st.mtimeMs;
    const chunkBuf = Buffer.alloc(Math.min(65536, Math.max(1, effMaxBytes + 1)));
    const decoder = new TextDecoder("utf-8");
    const maxPendingChars = MAX_JSONL_LINE_CHARS + 1024;
    let totalBytes = 0;
    let lineCount = 0;
    let pending = "";
    let oversizedLine = false;

    const emitLine = (rawLine: string, wasOversized: boolean): void => {
      lineCount++;
      if (wasOversized || rawLine.length === 0) return;
      const clean = rawLine.charCodeAt(rawLine.length - 1) === 13 ? rawLine.slice(0, -1) : rawLine;
      if (clean.length > 0) onLine(clean, mtimeMs);
    };

    const consumeText = (text: string): void => {
      let start = 0;
      while (lineCount < maxLines) {
        const nlIdx = text.indexOf("\n", start);
        if (nlIdx === -1) break;
        if (oversizedLine) {
          emitLine("", true);
          oversizedLine = false;
          pending = "";
        } else {
          const seg = text.slice(start, nlIdx);
          if (pending.length === 0) {
            emitLine(seg, seg.length > maxPendingChars);
          } else if (pending.length + seg.length > maxPendingChars) {
            emitLine("", true);
          } else {
            emitLine(pending + seg, false);
          }
          pending = "";
        }
        start = nlIdx + 1;
      }
      if (lineCount < maxLines && start < text.length && !oversizedLine) {
        const rem = text.slice(start);
        if (pending.length + rem.length > maxPendingChars) {
          oversizedLine = true;
          pending = "";
        } else {
          pending += rem;
        }
      }
    };

    while (lineCount < maxLines) {
      const budget = truncatedTail ? effMaxBytes - totalBytes : effMaxBytes + 1 - totalBytes;
      const toRead = Math.min(chunkBuf.length, budget);
      if (toRead <= 0) break;
      const n = fs.readSync(fd, chunkBuf, 0, toRead, readPos);
      if (n === 0) break;
      totalBytes += n;
      if (readPos !== null) {
        readPos += n;
      } else if (totalBytes > effMaxBytes) {
        return null;
      }
      let sliceStart = 0;
      if (dropFirstPartialLine) {
        const nlByte = chunkBuf.subarray(0, n).indexOf(0x0a);
        if (nlByte === -1) continue;
        dropFirstPartialLine = false;
        sliceStart = nlByte + 1;
      }
      if (sliceStart < n) {
        consumeText(decoder.decode(chunkBuf.subarray(sliceStart, n), { stream: true }));
      }
    }

    if (lineCount < maxLines) {
      const tail = decoder.decode();
      if (tail.length > 0) consumeText(tail);
      if (lineCount < maxLines && (pending.length > 0 || oversizedLine)) {
        emitLine(pending, oversizedLine);
      }
    }
    return truncatedTail ? { mtimeMs, truncatedTail: true } : { mtimeMs };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

export function parseJsonObjectLine(trimmed: string): Record<string, any> | null | "corrupt_json" {
  if (trimmed.length > MAX_JSONL_LINE_CHARS) return "corrupt_json";
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "corrupt_json";
    return stripUnsafeProtoKeys(parsed as Record<string, any>);
  } catch {
    return "corrupt_json";
  }
}

function parseRecordTimestampMs(rec: any): number | null {
  const raw = rec?.timestamp ?? rec?.ts ?? rec?.message?.timestamp;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string" && raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[^-]{0,4096}-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g, "[REDACTED:private_key]"],
  [/-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/g, "[REDACTED:private_key]"],
  [/\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:anthropic_key]"],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, "[REDACTED:api_key]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED:github_token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED:github_token]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED:aws_key]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g, "[REDACTED:slack_token]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED:jwt]"],
  [/\bBearer[ \t]+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [REDACTED:bearer_token]"],
  [/\b([a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/)([^/\s:@]{1,64}):([^/\s@]{1,128})@/g, "$1$2:[REDACTED:uri_pass]@"],
];
const HIGH_ENTROPY_TOKEN_RE = /(^|[\s"'`=:,(])([A-Za-z0-9+/=_-]{32,})(?=$|[\s"'`,;)}\]])/g;

function shannonEntropy(sample: string): number {
  const len = sample.length;
  if (len === 0) return 0;
  const freq = new Map<number, number>();
  for (let i = 0; i < len; i++) {
    const c = sample.charCodeAt(i);
    freq.set(c, (freq.get(c) ?? 0) + 1);
  }
  let h = 0;
  for (const count of freq.values()) {
    const p = count / len;
    h -= p * Math.log2(p);
  }
  return h;
}

function isHighEntropySecretToken(token: string): boolean {
  if (token.length < 32) return false;
  const probe = token.length > 256 ? token.slice(0, 256) : token;
  let hasUpper = false;
  let hasLower = false;
  let hasDigit = false;
  for (let i = 0; i < probe.length; i++) {
    const c = probe.charCodeAt(i);
    if (c >= 65 && c <= 90) hasUpper = true;
    else if (c >= 97 && c <= 122) hasLower = true;
    else if (c >= 48 && c <= 57) hasDigit = true;
    if (hasUpper && hasLower && hasDigit) break;
  }
  if (!(hasUpper && hasLower && hasDigit)) return false;
  return shannonEntropy(probe) >= 4.5;
}

/**
 * ReDoS-safe linear-time redaction for trace/error snippets: strips ANSI/OSC escapes,
 * scrubs structured credentials and isolated high-entropy tokens (>= 32 chars, mixed
 * upper+lower+digit classes, Shannon entropy >= 4.5), and removes unsafe harness chars.
 */
export function redactTraceSecrets(text: string): string {
  if (!text || typeof text !== "string") return "";
  let out = text.replace(ANSI_OSC_RE, "").replace(ANSI_CSI_RE, "");
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  out = out.replace(HIGH_ENTROPY_TOKEN_RE, (full, prefix: string, token: string) =>
    isHighEntropySecretToken(token) ? `${prefix}[REDACTED:high_entropy]` : full,
  );
  let needsStrip = false;
  for (let i = 0; i < out.length; i++) {
    const code = out.charCodeAt(i);
    if (code < 0x20 || code >= 0x7f) {
      needsStrip = true;
      break;
    }
  }
  if (needsStrip) {
    let cleaned = "";
    for (const ch of out) {
      const code = ch.codePointAt(0)!;
      if (code === 0x09 || code === 0x0a || code === 0x0d) {
        cleaned += " ";
      } else if (!hasUnsafeHarnessChar(ch)) {
        cleaned += ch;
      }
    }
    out = cleaned;
  }
  return out;
}

interface StreamingPatternSession {
  feed(record: any): void;
  finish(mtime: number, map: Map<string, FailureSignature>, seenInSession?: Set<string>): void;
}

function createStreamingPatternSession(config: SolPiConfig): StreamingPatternSession {
  let afFailed = false;
  let afPatterns: string[][] = [];
  const afSeenIds = new Set<string>();
  let afPrevKey: string | undefined;
  let afPrevType: unknown;
  let afEdits = 0;
  let afMisses = 0;

  let pcFailed = false;
  let pcEnabled = false;
  const pcLast = new Map<string, number>();
  const pcCrossings: PricingCliffCrossing[] = [];

  let eqFailed = false;
  let eqMismatches = 0;

  let initialized = false;
  const reportSkip = (name: string, err: any) => {
    console.error(`[continual-harness] ${name} detection skipped: ${err?.message ?? err}`);
  };

  const init = () => {
    initialized = true;
    try {
      afPatterns = validatorPatterns(config);
    } catch (err: any) {
      afFailed = true;
      reportSkip("action_fusion_miss", err);
    }
    try {
      pcEnabled = Boolean(config.pricingCliffAdvisoryConfig.enabled);
    } catch (err: any) {
      pcFailed = true;
      reportSkip("pricing_cliff_crossed", err);
    }
  };

  const closeAfRun = () => {
    if (afEdits >= 2) afMisses++;
    afEdits = 0;
  };

  const feedNormalized = (e: any) => {
    if (!afFailed) {
      try {
        if (e?.validator) afEdits = 0;
        if (e?.type === "turn" || e?.type === "turn_end") {
          closeAfRun();
        } else if (e?.type === "tool_use" || e?.type === "tool_call") {
          const tool = eventTool(e);
          const id = eventCallId(e);
          let dup = false;
          if (id !== undefined) {
            if (afSeenIds.has(id)) dup = true;
            else {
              afSeenIds.add(id);
              afPrevKey = undefined;
            }
          } else {
            const key = `${tool}|${JSON.stringify(e.params ?? e.input ?? e.command ?? null)}`;
            dup = afPrevKey === key && afPrevType !== e.type;
            afPrevKey = key;
            afPrevType = e.type;
          }
          if (!dup) {
            if (tool !== undefined && isEditTool(tool)) {
              afEdits = e.validator ? 0 : afEdits + 1;
            } else if (tool === "bash" && isValidatorCommand(eventCommand(e) ?? "", afPatterns)) {
              afEdits = 0;
            }
          }
        }
      } catch (err: any) {
        afFailed = true;
        reportSkip("action_fusion_miss", err);
      }
    }

    if (!pcFailed && pcEnabled) {
      try {
        if (e?.type !== "model_usage" && e?.message?.stopReason !== "error") {
          const model = e?.model ?? e?.modelId ?? e?.message?.model;
          const tokens = eventContextTokens(e);
          if (typeof model === "string" && tokens !== undefined) {
            const from = pcLast.get(model);
            pcLast.set(model, tokens);
            if (from !== undefined) {
              const cliff = pricingCliffFor(model, config);
              if (from < cliff && evaluateOnlineCompaction(tokens, model, undefined, config).level === "exceeded") {
                pcCrossings.push({ model, from, to: tokens, cliff });
              }
            }
          }
        }
      } catch (err: any) {
        pcFailed = true;
        reportSkip("pricing_cliff_crossed", err);
      }
    }

    if (!eqFailed) {
      try {
        if (Array.isArray(e?.quotes) && typeof e?.rawLog === "string") {
          if (!e.quotes.every((q: unknown) => typeof q === "string") || !verifyQuotesInRawLog(e.quotes, e.rawLog)) {
            eqMismatches++;
          }
        }
      } catch (err: any) {
        eqFailed = true;
        reportSkip("evidence_quote_mismatch", err);
      }
    }
  };

  return {
    feed(record: any) {
      if (!initialized) init();
      const m = record?.type === "message" ? record.message : undefined;
      if (m?.role === "user") feedNormalized({ type: "turn" });
      feedNormalized(record);
      if (m?.role === "assistant" && Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b?.type === "toolCall" && typeof b.name === "string") {
            feedNormalized({ type: "tool_call", id: b.id, tool: b.name, params: b.arguments ?? {} });
          }
        }
      }
    },
    finish(mtime: number, map: Map<string, FailureSignature>, seenInSession?: Set<string>) {
      if (!initialized) return;
      if (!afFailed) {
        try {
          closeAfRun();
          for (let i = 0; i < afMisses; i++) {
            addOrUpdateSignature(
              map,
              "action_fusion_miss:edit_without_validation",
              "action_fusion_miss",
              "two or more edit/write calls without a validator run",
              mtime,
              undefined,
              undefined,
              seenInSession,
            );
          }
        } catch (err: any) {
          reportSkip("action_fusion_miss", err);
        }
      }
      if (!pcFailed && pcEnabled) {
        for (const c of pcCrossings) {
          addOrUpdateSignature(
            map,
            `pricing_cliff_crossed:${c.model}`,
            "pricing_cliff_crossed",
            `context ${c.from} -> ${c.to} crossed Pricing Cliff ${c.cliff}`,
            mtime,
            undefined,
            c.model,
            seenInSession,
          );
        }
      }
      if (!eqFailed) {
        for (let i = 0; i < eqMismatches; i++) {
          addOrUpdateSignature(
            map,
            "evidence_quote_mismatch:reducer",
            "evidence_quote_mismatch",
            "reducer quote is not a substring of the raw log",
            mtime,
            undefined,
            undefined,
            seenInSession,
          );
        }
      }
    },
  };
}

/**
 * Scan session directory for JSON / JSONL files and extract grouped failure signatures
 * along with session and turn volume counts, optionally partitioned by `sinceMs`.
 */
export function scanSessionErrorWindow(
  sessionsDir: string,
  daysWindow = 7,
  config?: SolPiConfig,
  sinceMs = 0,
  maxFiles = 5000,
): SessionScanWindowResult {
  if (!fs.existsSync(sessionsDir)) {
    return { signatures: [], sessionCount: 0, turnCount: 0 };
  }

  // Loaded once per scan (not per event) for the Harness² pattern detectors.
  let patternConfig: SolPiConfig | undefined = config;
  if (!patternConfig) {
    try {
      patternConfig = loadSolPiConfig();
    } catch (err: any) {
      console.error(`[continual-harness] Harness² pattern detection disabled: ${err?.message ?? err}`);
    }
  }

  const now = Date.now();
  const safeDaysWindow = Number.isFinite(daysWindow) && daysWindow >= 0 ? daysWindow : 7;
  const safeSinceMs = Number.isFinite(sinceMs) && sinceMs > 0 ? sinceMs : 0;
  const cutoffTime = Math.max(now - safeDaysWindow * 24 * 60 * 60 * 1000, safeSinceMs);
  const signatureMap = new Map<string, FailureSignature>();
  let sessionCount = 0;
  let turnCount = 0;

  // Walk down depths 0..3 (never through nested symlinks; top-level symlinked sessionsDir allowed).
  // Prioritize newest mtimeMs files when eligible files exceed safeMaxFiles so recent sessions are never starved.
  const safeMaxFiles = Number.isFinite(maxFiles) && maxFiles > 0 ? Math.floor(maxFiles) : 5000;
  const MAX_WALK_ENTRIES = 100_000;
  const MAX_SESSION_BYTES = 64 * 1024 * 1024;
  const MAX_SESSION_LINES = 200_000;
  let walked = 0;
  let eligibleFiles: Array<{ filePath: string; mtime: number }> = [];
  const considerFile = (filePath: string): void => {
    let mtime = 0;
    try {
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SESSION_BYTES) return;
      mtime = st.mtimeMs;
    } catch {
      return;
    }
    if (!Number.isFinite(mtime) || mtime < cutoffTime || (safeSinceMs > 0 && mtime < safeSinceMs)) {
      return;
    }
    eligibleFiles.push({ filePath, mtime });
  };
  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      if (walked >= MAX_WALK_ENTRIES) return;
      walked++;
      if (d.isSymbolicLink()) continue;
      const p = path.join(dir, d.name);
      if (d.isFile()) {
        if (d.name.endsWith(".json") || d.name.endsWith(".jsonl")) considerFile(p);
      } else if (d.isDirectory()) {
        if (depth < 3) walk(p, depth + 1);
      } else if (isUnknownDirent(d)) {
        try {
          const dst = fs.lstatSync(p);
          if (dst.isSymbolicLink()) continue;
          if (dst.isFile() && (d.name.endsWith(".json") || d.name.endsWith(".jsonl"))) {
            considerFile(p);
          } else if (dst.isDirectory() && depth < 3) {
            walk(p, depth + 1);
          }
        } catch {
          // ignore unreadable entry
        }
      }
    }
  };
  walk(sessionsDir, 0);
  if (eligibleFiles.length > safeMaxFiles) {
    const totalEligible = eligibleFiles.length;
    eligibleFiles.sort((a, b) => b.mtime - a.mtime || (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0));
    eligibleFiles = eligibleFiles.slice(0, safeMaxFiles);
    console.error(`[continual-harness] session scan capped at ${safeMaxFiles} newest files (of ${totalEligible} eligible); older sessions were not read`);
  }
  eligibleFiles.sort((a, b) => a.mtime - b.mtime || (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0));

  for (const { filePath } of eligibleFiles) {
    let fileHasInWindowEvents = false;
    let lastObservedTs: number | null = null;
    const seenInSession = new Set<string>();
    const patternSession = patternConfig ? createStreamingPatternSession(patternConfig) : null;

    const scanned = scanRegularTextFileLines(
      filePath,
      MAX_SESSION_BYTES,
      MAX_SESSION_LINES,
      (line, mtime) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        const parsedLine = parseJsonObjectLine(trimmed);
        if (parsedLine === "corrupt_json") return;
        const record = parsedLine;

        const evTs = record ? parseRecordTimestampMs(record) : null;
        if (evTs !== null) {
          lastObservedTs = evTs;
        }
        if (safeSinceMs > 0) {
          if (evTs !== null && evTs < safeSinceMs) return;
          if (evTs === null && lastObservedTs !== null && lastObservedTs < safeSinceMs) return;
        }

        fileHasInWindowEvents = true;
        if (record) {
          if (patternSession) patternSession.feed(record);
          if (record.type === "turn" || record.message?.role === "user" || record.role === "user") {
            turnCount++;
          }
        }
        extractSignaturesFromRecord(record, trimmed, evTs ?? mtime, signatureMap, seenInSession);
      },
      cutoffTime,
    );
    if (!scanned) continue;
    if (fileHasInWindowEvents) sessionCount++;
    if (patternSession) patternSession.finish(scanned.mtimeMs, signatureMap, seenInSession);
  }

  // Sort descending by occurrences
  return {
    signatures: Array.from(signatureMap.values()).sort((a, b) => b.occurrences - a.occurrences),
    sessionCount,
    turnCount,
  };
}

/**
 * Scan session directory for JSON / JSONL files and extract grouped failure signatures.
 */
export function scanSessionErrors(
  sessionsDir: string,
  daysWindow = 7,
  config?: SolPiConfig,
  sinceMs = 0,
): FailureSignature[] {
  return scanSessionErrorWindow(sessionsDir, daysWindow, config, sinceMs).signatures;
}

// セッションエントリ type(移行前ホスト(19.0.1)の src/session/session-entries.ts)。
const SESSION_ENTRY_TYPES = new Set([
  "session", "message", "model_usage", "thinking_level_change", "model_change", "service_tier_change", "compaction",
  "branch_summary", "reset_boundary", "custom", "label", "ttsr_injection", "credential_pin", "session_init", "mode_change",
  "custom_message",
]);

function extractSignaturesFromRecord(
  record: any,
  rawText: string,
  timestamp: number,
  map: Map<string, FailureSignature>,
  seenInSession?: Set<string>,
): void {
  // 実セッションのエントリは会話本文・usage の数値・ツール引数を含むため、全文の部分一致は誤検出になる
  // (例: usage.input=14290 が "429" に一致し rate_limit、本文中の語 "security-gate" が hook_rejection になる)。
  // 失敗を表す場所だけを見る: toolResult(isError)の本文と、assistant の stopReason:"error" の errorMessage。
  if (record && typeof record.type === "string" && SESSION_ENTRY_TYPES.has(record.type)) {
    const m = record.type === "message" ? record.message : undefined;
    const asText = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v ?? ""));
    if (m?.role === "toolResult" && m.isError === true) {
      const body = asText(m.content);
      extractSignaturesFromRecord({ isError: true, toolName: m.toolName, error: body }, body, timestamp, map, seenInSession);
    } else if (m?.role === "assistant" && m.stopReason === "error") {
      const body = asText(m.errorMessage);
      extractSignaturesFromRecord({ model: m.model, error: body }, body, timestamp, map, seenInSession);
    }
    return;
  }
  const text = record ? JSON.stringify(record) : rawText;
  const lower = text.toLowerCase();

  // 1. Hook Rejection
  if (
    lower.includes("security-gate") ||
    lower.includes("vald-guard") ||
    lower.includes("hook rejected") ||
    lower.includes("security gate blocked") ||
    lower.includes("pretooluse rejected") ||
    (record?.error && String(record.error).toLowerCase().includes("rejected"))
  ) {
    const hookName = lower.includes("security-gate")
      ? "security-gate"
      : lower.includes("vald-guard")
      ? "vald-guard"
      : "pretooluse_hook";
    const sigId = `hook_rejection:${hookName}`;
    addOrUpdateSignature(map, sigId, "hook_rejection", rawText, timestamp, hookName, undefined, seenInSession);
  }

  // 2. Rate Limit (429 / quota)
  if (
    // HTTP 429 as its own token: not part of a longer number (14290 / 42429) and not a file:line suffix (foo.go:429, a/b.ts:429).
    /(?<![\w.\/-]:?)429(?!\w)/.test(lower) ||
    lower.includes("rate_limit") ||
    lower.includes("rate limit") ||
    lower.includes("quota exceeded") ||
    lower.includes("too many requests")
  ) {
    const model = record?.model || record?.modelId || extractModelFromText(text) || "unknown";
    const sigId = `rate_limit:${model}`;
    addOrUpdateSignature(map, sigId, "rate_limit", rawText, timestamp, undefined, model, seenInSession);
  }

  // 3. Token Exhaustion (context window / max tokens)
  if (
    lower.includes("token_exhaustion") ||
    lower.includes("context_length_exceeded") ||
    lower.includes("max_tokens") ||
    lower.includes("maximum context length") ||
    lower.includes("prompt too long")
  ) {
    const model = record?.model || record?.modelId || extractModelFromText(text) || "unknown";
    const sigId = `token_exhaustion:${model}`;
    addOrUpdateSignature(map, sigId, "token_exhaustion", rawText, timestamp, undefined, model, seenInSession);
  }

  // 4. Invalid Effort Level / Unsupported Thinking Budget (e.g. 400 Invalid effort level)
  if (
    lower.includes("invalid effort level") ||
    lower.includes("invalid_effort") ||
    lower.includes("unsupported thinking level")
  ) {
    const model = record?.model || record?.modelId || extractModelFromText(text) || "unknown";
    const sigId = `invalid_effort:${model}`;
    addOrUpdateSignature(map, sigId, "invalid_effort", rawText, timestamp, undefined, model, seenInSession);
  }

  // 5. Tool Error
  if (
    (record?.isError || record?.exitCode !== undefined && record?.exitCode !== 0) ||
    lower.includes("command failed") ||
    lower.includes("tool execution error") ||
    lower.includes("tool_error")
  ) {
    const tool = record?.tool || record?.toolName || extractToolFromText(text) || "tool";
    const sigId = `tool_error:${tool}`;
    addOrUpdateSignature(map, sigId, "tool_error", rawText, timestamp, tool, undefined, seenInSession);
  }
}

function extractModelFromText(text: string): string | undefined {
  const match = text.match(/\b((?:anthropic|openai|opencode-go|antigravity-cli|antigravity|ollama)\/[\w.:-]+)\b/i);
  return match ? match[0] : undefined;
}

function extractToolFromText(text: string): string | undefined {
  const match = text.match(/(?:bash|read|write|edit|grep|find|ls)/i);
  return match ? match[0].toLowerCase() : undefined;
}

function addOrUpdateSignature(
  map: Map<string, FailureSignature>,
  sigId: string,
  category: FailureCategory,
  sampleText: string,
  timestamp: number,
  toolName?: string,
  model?: string,
  seenInSession?: Set<string>,
): void {
  const existing = map.get(sigId);
  const firstInSession = seenInSession ? !seenInSession.has(sigId) : false;
  if (seenInSession && firstInSession) seenInSession.add(sigId);

  if (existing) {
    existing.occurrences++;
    existing.lastSeen = Math.max(existing.lastSeen, timestamp);
    existing.firstSeen = Math.min(existing.firstSeen, timestamp);
    if (firstInSession) {
      existing.distinctSessions = (existing.distinctSessions ?? 0) + 1;
    }
  } else {
    const bounded = sampleText.length > 4096 ? sampleText.slice(0, 4096) : sampleText;
    const redacted = redactTraceSecrets(bounded);
    const sample = redacted.length > 200 ? redacted.slice(0, 197) + "..." : redacted;
    map.set(sigId, {
      signatureId: sigId,
      category,
      toolName,
      model,
      occurrences: 1,
      firstSeen: timestamp,
      lastSeen: timestamp,
      sampleErrorMessage: sample,
      ...(seenInSession ? { distinctSessions: 1 } : {}),
    });
  }
}

const EVOLVE_TEST_PREFIX_RE = /^(?:fx|trw|test)[a-z0-9_-]*-/i;
const EPHEMERAL_WORKTREE_PREFIX = ".claude/worktrees/";

export function isEvolutionNoiseRecord(fileName: string, rec: { task?: unknown; target?: unknown }): boolean {
  if (EVOLVE_TEST_PREFIX_RE.test(fileName)) return true;
  if (typeof rec.task === "string" && EVOLVE_TEST_PREFIX_RE.test(rec.task.trim())) return true;
  if (typeof rec.target === "string" && rec.target.startsWith(EPHEMERAL_WORKTREE_PREFIX)) return true;
  return false;
}

/**
 * Scan SoL-Pi Harness² evolution traces (`~/.claude/session-data/swarm/evolve-traces/*.jsonl`)
 * and group recurring validator / then-run failure signatures.
 * Filters out test fixture logs (`fx-*`/`trw-*`) and deleted `.claude/worktrees/` paths.
 */
function resolveHomeDir(): string {
  return process.env.HOME || os.homedir();
}

export function scanEvolutionTraces(
  tracesDir: string = path.join(resolveHomeDir(), ".claude", "session-data", "swarm", "evolve-traces"),
  daysWindow = 7,
  sinceMs = 0,
): FailureSignature[] {
  if (!fs.existsSync(tracesDir)) return [];
  const safeDaysWindow = Number.isFinite(daysWindow) && daysWindow >= 0 ? daysWindow : 7;
  const safeSinceMs = Number.isFinite(sinceMs) && sinceMs > 0 ? sinceMs : 0;
  const cutoff = Math.max(Date.now() - safeDaysWindow * 24 * 60 * 60 * 1000, safeSinceMs);
  const map = new Map<string, FailureSignature>();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(tracesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const MAX_TRACE_FILES = 100;
  const MAX_TRACE_BYTES = 2 * 1024 * 1024;
  const MAX_TRACE_LINES = 200_000;
  const eligible: Array<{ name: string; fp: string; mtimeMs: number }> = [];
  for (const d of entries) {
    if (d.isSymbolicLink() || (!d.isFile() && !isUnknownDirent(d)) || !d.name.endsWith(".jsonl")) continue;
    if (EVOLVE_TEST_PREFIX_RE.test(d.name)) continue;
    const fp = path.join(tracesDir, d.name);
    try {
      const st = fs.lstatSync(fp);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_TRACE_BYTES) continue;
      if (!Number.isFinite(st.mtimeMs) || st.mtimeMs < cutoff) continue;
      eligible.push({ name: d.name, fp, mtimeMs: st.mtimeMs });
    } catch {
      continue;
    }
  }
  eligible.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  let scanned = 0;
  for (const { name, fp } of eligible) {
    if (scanned >= MAX_TRACE_FILES) break;
    const seenInFile = new Set<string>();
    const res = scanRegularTextFileLines(
      fp,
      MAX_TRACE_BYTES,
      MAX_TRACE_LINES,
      (line, mtime) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.length > MAX_JSONL_LINE_CHARS) return;
        try {
          const parsed = JSON.parse(trimmed);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
          const rec = stripUnsafeProtoKeys(parsed) as {
            signature?: unknown;
            task?: unknown;
            target?: unknown;
            message?: unknown;
            timestamp?: unknown;
            ts?: unknown;
          };
          if (safeSinceMs > 0) {
            const evTs = parseRecordTimestampMs(rec);
            if (evTs !== null && evTs < safeSinceMs) return;
          }
          if (typeof rec?.signature !== "string" || !rec.signature.trim()) return;
          if (isEvolutionNoiseRecord(name, rec)) return;
          const sig = rec.signature.trim();
          const category: FailureCategory =
            sig.startsWith("af:") || sig.startsWith("then-run:") ? "action_fusion_miss" : "tool_error";
          const rawSample =
            typeof rec.message === "string" && rec.message ? rec.message : `${sig} (${String(rec.target ?? "")})`;
          const sample = redactTraceSecrets(rawSample);
          addOrUpdateSignature(
            map,
            `evolve:${sig}`,
            category,
            sample,
            mtime,
            typeof rec.target === "string" ? rec.target : undefined,
            undefined,
            seenInFile,
          );
        } catch {
          // Ignore malformed trace line.
        }
      },
      cutoff,
    );
    if (!res) continue;
    scanned++;
  }
  return Array.from(map.values()).sort((a, b) => b.occurrences - a.occurrences);
}

export interface SessionTelemetrySummary {
  sessions: number;
  totalTurns: number;
  zeroInputSessions: number;
  multiTurnSessions: number;
  multiTurnMeanCacheHitRatePct: number | null;
  meanCacheHitRatePct: number;
  meanCostUsd: number;
  truncatedTail?: boolean;
}

export interface SummarizeTelemetryOptions {
  tailWindowOnOversize?: boolean;
  maxBytes?: number;
}

/**
 * Summarize `context-economy.ts` session telemetry (`~/.pi/agent/telemetry/sessions.jsonl`).
 */
export function summarizeSessionTelemetry(
  telemetryFile: string = path.join(resolveHomeDir(), ".pi", "agent", "telemetry", "sessions.jsonl"),
  sinceMs = 0,
  opts?: SummarizeTelemetryOptions,
): SessionTelemetrySummary {
  const empty: SessionTelemetrySummary = {
    sessions: 0,
    totalTurns: 0,
    zeroInputSessions: 0,
    multiTurnSessions: 0,
    multiTurnMeanCacheHitRatePct: null,
    meanCacheHitRatePct: 0,
    meanCostUsd: 0,
  };
  if (!Number.isFinite(sinceMs) || sinceMs < 0) sinceMs = 0;
  const maxBytes =
    opts?.maxBytes !== undefined && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 0
      ? Math.floor(opts.maxBytes)
      : 4 * 1024 * 1024;
  let sessions = 0;
  let totalTurns = 0;
  let zeroInputSessions = 0;
  let multiTurnSessions = 0;
  let multiTurnHitSum = 0;
  let hitSum = 0;
  let costSum = 0;
  const scanned = scanRegularTextFileLines(
    telemetryFile,
    maxBytes,
    200_000,
    (line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.length > MAX_JSONL_LINE_CHARS) return;
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        const r = stripUnsafeProtoKeys(parsed) as Record<string, unknown>;
        if (sinceMs > 0) {
          const ts = parseRecordTimestampMs(r);
          if (ts !== null && ts < sinceMs) return;
        }
        sessions++;
        const rawTurns = r.turns;
        const turns = typeof rawTurns === "number" && Number.isFinite(rawTurns) && rawTurns >= 0 ? rawTurns : 0;
        totalTurns += turns;
        const finitePos = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
        const hasTokens =
          finitePos(r.inputTokens) > 0 ||
          finitePos(r.cacheReadTokens) > 0 ||
          finitePos(r.cacheWriteTokens) > 0;
        if (!hasTokens) {
          zeroInputSessions++;
        }
        const rawHit = r.cacheHitRatePct;
        const hit = typeof rawHit === "number" && Number.isFinite(rawHit) ? Math.max(0, Math.min(100, rawHit)) : 0;
        hitSum += hit;
        if (turns >= 2 && hasTokens) {
          multiTurnSessions++;
          multiTurnHitSum += hit;
        }
        const rawCost = r.estimatedCostUsd;
        if (typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0) costSum += rawCost;
      } catch {
        // Ignore malformed line.
      }
    },
    undefined,
    opts,
  );
  if (!scanned) return empty;
  if (sessions === 0) return scanned.truncatedTail ? { ...empty, truncatedTail: true } : empty;
  return {
    sessions,
    totalTurns,
    zeroInputSessions,
    multiTurnSessions,
    multiTurnMeanCacheHitRatePct:
      multiTurnSessions > 0 ? Number((multiTurnHitSum / multiTurnSessions).toFixed(2)) : null,
    meanCacheHitRatePct: Number((hitSum / sessions).toFixed(2)),
    meanCostUsd: Number((costSum / sessions).toFixed(6)),
    ...(scanned.truncatedTail ? { truncatedTail: true } : {}),
  };
}

/** Merge multiple FailureSignature lists by signatureId. */
export function mergeFailureSignatures(...lists: FailureSignature[][]): FailureSignature[] {
  const map = new Map<string, FailureSignature>();
  for (const list of lists) {
    for (const sig of list) {
      const existing = map.get(sig.signatureId);
      if (existing) {
        existing.occurrences += sig.occurrences;
        existing.firstSeen = Math.min(existing.firstSeen, sig.firstSeen);
        existing.lastSeen = Math.max(existing.lastSeen, sig.lastSeen);
        if (existing.distinctSessions !== undefined || sig.distinctSessions !== undefined) {
          existing.distinctSessions = (existing.distinctSessions ?? 0) + (sig.distinctSessions ?? 0);
        }
      } else {
        map.set(sig.signatureId, { ...sig });
      }
    }
  }
  return Array.from(map.values()).sort((a, b) => b.occurrences - a.occurrences);
}

export const DEFAULT_TABU_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Exponential backoff cooldown for repeated rollbacks of the same patch/signature
 * (7d -> 14d -> 28d -> 56d by default).
 */
export function computeTabuCooldownMs(
  priorRollbacks: number,
  baseCooldownMs = DEFAULT_TABU_COOLDOWN_MS,
  maxCooldownMs = DEFAULT_TABU_COOLDOWN_MS * 8,
): number {
  const safeBase = Number.isFinite(baseCooldownMs) && baseCooldownMs > 0 ? baseCooldownMs : DEFAULT_TABU_COOLDOWN_MS;
  const safeMax = Number.isFinite(maxCooldownMs) && maxCooldownMs >= safeBase ? maxCooldownMs : safeBase * 8;
  const safePrior = Number.isFinite(priorRollbacks) && priorRollbacks > 0 ? Math.min(20, Math.floor(priorRollbacks)) : 0;
  return Math.min(safeMax, Math.round(safeBase * Math.pow(2, safePrior)));
}

/** Wilson score interval lower bound clamped to [0, 1]. Returns 0 for non-positive/non-finite totals. */
export function wilsonLowerBound(successes: number, total: number, z = 1.96): number {
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(successes)) return 0;
  const safeZ = Number.isFinite(z) && z > 0 ? z : 1.96;
  const p = Math.max(0, Math.min(1, successes / total));
  const z2 = safeZ * safeZ;
  const denom = 1 + z2 / total;
  const center = p + z2 / (2 * total);
  const margin = safeZ * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
  return Math.max(0, Math.min(1, (center - margin) / denom));
}

/** Exponential half-life recency weight in (0, 1] (`2^(-age / halfLife)`). */
export function computeRecencyWeight(timestampMs: number, nowMs = Date.now(), halfLifeHours = 48): number {
  if (!Number.isFinite(timestampMs) || !Number.isFinite(nowMs)) return 1;
  const safeHalfLife = Number.isFinite(halfLifeHours) && halfLifeHours > 0 ? halfLifeHours : 48;
  const ageMs = Math.max(0, nowMs - timestampMs);
  return Math.pow(2, -ageMs / (safeHalfLife * 60 * 60 * 1000));
}

export function computePatchHash(proposal: { targetFile: string; proposedPatch: unknown }): string {
  const payload = canonicalizeJson({ targetFile: proposal.targetFile, proposedPatch: proposal.proposedPatch });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function loadTabuCooldowns(records: AppliedRefinementRecord[], now = Date.now()): Set<string> {
  const tabu = new Set<string>();
  for (const r of records) {
    if (!r.rolledBackAt || !Number.isFinite(r.rolledBackAt) || !r.patchHash) continue;
    const until = r.cooldownUntil ?? r.rolledBackAt + DEFAULT_TABU_COOLDOWN_MS;
    if (Number.isFinite(until) && until > now) tabu.add(r.patchHash);
  }
  return tabu;
}

export function pruneExpiredTabuRecords(
  records: AppliedRefinementRecord[],
  now = Date.now(),
  maxEntries = 50,
): AppliedRefinementRecord[] {
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const safeMaxEntries = Number.isFinite(maxEntries) ? Math.max(1, Math.floor(maxEntries)) : 50;
  const kept = records.filter((r) => {
    if (!r.rolledBackAt) return true;
    if (!Number.isFinite(r.rolledBackAt)) return false;
    const until = r.cooldownUntil ?? r.rolledBackAt + DEFAULT_TABU_COOLDOWN_MS;
    return Number.isFinite(until) && until > safeNow;
  });
  return kept.slice(-safeMaxEntries);
}

export interface GenerateRefinementsOptions {
  tabuHashes?: Set<string>;
  /** Opt-in Harness² INV scope gate: require >= 2 distinct sessions per signature (default: false). */
  requireInvariantScope?: boolean;
  /** Opt-in exponential half-life in hours for ordering signatures by recency-weighted score. */
  recencyHalfLifeHours?: number;
  /** Reference timestamp in ms for recency weighting (defaults to Date.now()). */
  nowMs?: number;
  /** Opt-in empirical outcome history keyed by diffType for Wilson confidence blending. */
  historyByDiffType?: Record<string, { successes: number; total: number }>;
}

/**
 * Formulate concrete configuration refinement proposals based on observed failure signatures.
 */
export function generateRefinements(
  signatures: FailureSignature[],
  currentRouting: any,
  currentSettings: any,
  telemetry?: SessionTelemetrySummary,
  opts?: GenerateRefinementsOptions,
): RefinementProposal[] {
  const proposals: RefinementProposal[] = [];
  const emittedIds = new Set<string>();
  const tabuHashes = opts?.tabuHashes;
  const requireInvariantScope = opts?.requireInvariantScope === true;
  const historyByDiffType = opts?.historyByDiffType;
  const orderedSignatures =
    opts?.recencyHalfLifeHours !== undefined && Number.isFinite(opts.recencyHalfLifeHours) && opts.recencyHalfLifeHours > 0
      ? [...signatures].sort((a, b) => {
          const refNow = opts.nowMs ?? Date.now();
          const scoreA = a.occurrences * computeRecencyWeight(a.lastSeen, refNow, opts.recencyHalfLifeHours);
          const scoreB = b.occurrences * computeRecencyWeight(b.lastSeen, refNow, opts.recencyHalfLifeHours);
          return scoreB - scoreA;
        })
      : signatures;

  const pushUnique = (prop: RefinementProposal) => {
    if (emittedIds.has(prop.id)) return;
    if (tabuHashes && tabuHashes.has(computePatchHash(prop))) return;
    emittedIds.add(prop.id);
    if (historyByDiffType && Object.prototype.hasOwnProperty.call(historyByDiffType, prop.diffType)) {
      const h = historyByDiffType[prop.diffType];
      if (h && Number.isFinite(h.total) && h.total > 0) {
        const w = wilsonLowerBound(h.successes, h.total);
        prop.confidence = Number((prop.confidence * 0.5 + w * 0.5).toFixed(4));
      }
    }
    if (telemetry && telemetry.sessions > 0 && telemetry.meanCostUsd > 0) {
      const estCostSave = Number((-Math.min(telemetry.meanCostUsd * 0.15, 0.25)).toFixed(4));
      prop.paretoMetadata = {
        ...prop.paretoMetadata,
        expectedCostDeltaUsd: prop.paretoMetadata?.expectedCostDeltaUsd ?? estCostSave,
      };
    }
    proposals.push(prop);
  };

  for (const sig of orderedSignatures) {
    if (requireInvariantScope && (sig.distinctSessions ?? 1) < 2) {
      continue;
    }
    // A. Rate limits -> Refine model-routing fallbacks
    if (sig.category === "rate_limit" && sig.occurrences >= 2) {
      const affectedModel = sig.model || "";
      const routingClone = JSON.parse(JSON.stringify(currentRouting || {}));

      // Search which tier hosts this model
      let targetTier: string | null = null;
      if (routingClone.tiers) {
        for (const [tierName, tierConf] of Object.entries(routingClone.tiers as Record<string, any>)) {
          if (tierConf.model === affectedModel) {
            targetTier = tierName;
            break;
          }
        }
      }

      if (targetTier && routingClone.tiers[targetTier]) {
        const fallbacks = routingClone.tiers[targetTier].fallbacks || [];
        const hasRateLimitFallback = fallbacks.some(
          (f: any) => f.trigger === "rate_limit" && f.model !== affectedModel
        );

        if (!hasRateLimitFallback) {
          const lowFallback = getLowFallbackEntry();
          fallbacks.unshift({
            provider: lowFallback.provider,
            model: lowFallback.model,
            effort: lowFallback.effort,
            trigger: "rate_limit",
            description: `Auto-refined rate_limit fallback triggered by ${sig.occurrences} observed limits`,
          });
          routingClone.tiers[targetTier].fallbacks = fallbacks;

          pushUnique({
            id: `refine_routing_${targetTier.toLowerCase()}_ratelimit`,
            targetFile: "model-routing.json",
            rationale: `Detected ${sig.occurrences} rate-limit events for model '${affectedModel}' in tier '${targetTier}'. Added immediate load-balancing fallback.`,
            diffType: "routing_fallback",
            proposedPatch: routingClone,
            confidence: 0.95,
            aheManifest: {
              rootCause: `Repeated provider 429 rate limits on ${affectedModel} in tier ${targetTier}`,
              predictedFixes: [sig.signatureId],
              regressionRisks: ["Fallback model has lower reasoning capacity during rate-limit windows"],
            },
            paretoMetadata: { expectedCostDeltaUsd: -0.02, latencyImpact: "lower" },
          });
        }
      }
    }

    // B. Token exhaustion -> Refine sol-pi.json / settings.json thinking & compaction reserves
    if (sig.category === "token_exhaustion" && sig.occurrences >= 1) {
      const { settingsJson: liveSettings, settingsJsonPath: _omitPath, ...solPiBase } = currentSettings || {};
      const solPiClone = JSON.parse(JSON.stringify(solPiBase));
      let modifiedSolPi = false;

      // Legacy flat test shape support + current sol-pi.json (`pi.onlineContextCompact`)
      if (sig.model && solPiClone.modelThinkingLevels?.[sig.model] === "high") {
        solPiClone.modelThinkingLevels[sig.model] = "medium";
        modifiedSolPi = true;
      }
      if (solPiClone.compaction) {
        const prev = solPiClone.compaction.reserveTokens || 16384;
        if (prev < 24576) {
          solPiClone.compaction.reserveTokens = 24576;
          modifiedSolPi = true;
        }
      }
      if (solPiClone.onlineContextCompact === false) {
        solPiClone.onlineContextCompact = true;
        modifiedSolPi = true;
      }
      if (solPiClone.pi?.onlineContextCompact) {
        const prevThresh = solPiClone.pi.onlineContextCompact.tokenPressureThreshold;
        if (typeof prevThresh === "number" && prevThresh > 160000) {
          solPiClone.pi.onlineContextCompact.tokenPressureThreshold = 160000;
          modifiedSolPi = true;
        }
      }

      if (modifiedSolPi) {
        pushUnique({
          id: `refine_sol_pi_token_exhaustion_${(sig.model || "general").replace(/[^a-zA-Z0-9]/g, "_")}`,
          targetFile: "sol-pi.json",
          rationale: `Detected token exhaustion (${sig.occurrences}x). Tuned compaction / thinking budget to protect session lifespan.`,
          diffType: "thinking_budget",
          proposedPatch: solPiClone,
          confidence: 0.9,
          aheManifest: {
            rootCause: `Context window overflow / token exhaustion (${sig.occurrences}x)`,
            predictedFixes: [sig.signatureId],
            regressionRisks: ["Earlier compaction may trim distant raw context"],
          },
          paretoMetadata: { expectedCostDeltaUsd: -0.05, latencyImpact: "neutral" },
        });
      }

      if (liveSettings?.compaction && (liveSettings.compaction.reserveTokens || 16384) < 24576) {
        const piSettingsClone = JSON.parse(JSON.stringify(liveSettings));
        piSettingsClone.compaction.reserveTokens = 24576;
        pushUnique({
          id: `refine_settings_compaction_reserve`,
          targetFile: "settings.json",
          rationale: `Detected token exhaustion (${sig.occurrences}x). Raised settings.json compaction.reserveTokens to 24576.`,
          diffType: "thinking_budget",
          proposedPatch: piSettingsClone,
          confidence: 0.9,
          aheManifest: {
            rootCause: `Insufficient compaction headroom (${liveSettings.compaction.reserveTokens || 16384} tokens)`,
            predictedFixes: [sig.signatureId],
            regressionRisks: ["Slightly earlier native compaction trigger"],
          },
          paretoMetadata: { expectedCostDeltaUsd: -0.03, latencyImpact: "neutral" },
        });
      }
    }

    // C. Tool errors -> Refine retry settings (settings.json or legacy flat sol-pi.json)
    if (sig.category === "tool_error" && sig.occurrences >= 3) {
      const { settingsJson: liveSettings, settingsJsonPath: _omitPath, ...solPiBase } = currentSettings || {};
      const retryHost = liveSettings?.retry ? liveSettings : solPiBase?.retry ? solPiBase : null;
      const retryTargetFile = liveSettings?.retry ? "settings.json" : "sol-pi.json";
      if (retryHost?.retry) {
        const currentMax = retryHost.retry.maxRetries || 3;
        if (currentMax < 5) {
          const patched = JSON.parse(JSON.stringify(retryHost));
          patched.retry.maxRetries = 5;
          patched.retry.baseDelayMs = 3000;

          pushUnique({
            id: `refine_${retryTargetFile === "settings.json" ? "settings" : "sol_pi"}_retry_tuning`,
            targetFile: retryTargetFile,
            rationale: `Observed ${sig.occurrences} recurring tool execution errors (${sig.toolName || "tool"}). Tuned maxRetries to 5 and baseDelay to 3000ms for transient resilience.`,
            diffType: "retry_tuning",
            proposedPatch: patched,
            confidence: 0.85,
            aheManifest: {
              rootCause: `Transient tool/provider failure bursts (${sig.occurrences}x on ${sig.toolName || "tool"})`,
              predictedFixes: [sig.signatureId],
              regressionRisks: ["Longer total backoff latency during hard outages"],
            },
            paretoMetadata: { latencyImpact: "higher" },
          });
        }
      }
    }

    // D. Invalid effort level (400 error) -> Clamp defaultThinkingLevel / model-routing effort
    if (sig.category === "invalid_effort" && sig.occurrences >= 1) {
      const affectedModel = (sig.model || "").trim();
      const { settingsJson: liveSettings } = currentSettings || {};
      if (
        liveSettings &&
        (liveSettings.defaultThinkingLevel === "xhigh" || liveSettings.defaultThinkingLevel === "max") &&
        (!affectedModel || affectedModel === "unknown" || liveSettings.defaultModel === affectedModel || `${liveSettings.defaultProvider}/${liveSettings.defaultModel}` === affectedModel)
      ) {
        const patched = JSON.parse(JSON.stringify(liveSettings));
        patched.defaultThinkingLevel = "high";
        pushUnique({
          id: `refine_settings_invalid_effort`,
          targetFile: "settings.json",
          rationale: `Observed 400 Invalid effort level for '${affectedModel || liveSettings.defaultModel}'. Capped settings.json defaultThinkingLevel to 'high'.`,
          diffType: "thinking_budget",
          proposedPatch: patched,
          confidence: 0.92,
          aheManifest: {
            rootCause: `Provider rejected unsupported effort level on ${affectedModel || liveSettings.defaultModel}`,
            predictedFixes: [sig.signatureId],
            regressionRisks: ["Lower max thinking depth on default model"],
          },
          paretoMetadata: { expectedCostDeltaUsd: -0.04, latencyImpact: "lower" },
        });
      }

      if (currentRouting?.tiers && affectedModel && affectedModel !== "unknown") {
        const routingClone = JSON.parse(JSON.stringify(currentRouting));
        let changed = false;
        const matchesModel = (m: unknown) =>
          typeof m === "string" && (m === affectedModel || m.endsWith(`/${affectedModel}`));
        for (const tierConf of Object.values(routingClone.tiers as Record<string, any>)) {
          if (matchesModel(tierConf?.model) && (tierConf.effort === "xhigh" || tierConf.effort === "max")) {
            tierConf.effort = "high";
            changed = true;
          }
          if (Array.isArray(tierConf?.fallbacks)) {
            for (const fb of tierConf.fallbacks) {
              if (matchesModel(fb?.model) && (fb.effort === "xhigh" || fb.effort === "max")) {
                fb.effort = "high";
                changed = true;
              }
            }
          }
        }
        if (changed) {
          pushUnique({
            id: `refine_routing_invalid_effort_${affectedModel.replace(/[^a-zA-Z0-9]/g, "_")}`,
            targetFile: "model-routing.json",
            rationale: `Observed 400 Invalid effort level for '${affectedModel}'. Lowered xhigh/max effort entries in model-routing.json to 'high'.`,
            diffType: "thinking_budget",
            proposedPatch: routingClone,
            confidence: 0.92,
            aheManifest: {
              rootCause: `Unsupported effort tier in model-routing.json for ${affectedModel}`,
              predictedFixes: [sig.signatureId],
              regressionRisks: ["Slightly reduced reasoning budget on affected tier"],
            },
            paretoMetadata: { expectedCostDeltaUsd: -0.02, latencyImpact: "lower" },
          });
        }
      }
    }

    // E. Pricing cliff crossed -> Tighten cliff advisory threshold
    if (sig.category === "pricing_cliff_crossed" && sig.occurrences >= 2) {
      const { settingsJson: _s, settingsJsonPath: _p, ...solPiBase } = currentSettings || {};
      const oc = solPiBase?.pi?.onlineContextCompact;
      if (oc && typeof oc.tokenPressureThreshold === "number" && oc.tokenPressureThreshold > 160000) {
        const solPiClone = JSON.parse(JSON.stringify(solPiBase));
        solPiClone.pi.onlineContextCompact.tokenPressureThreshold = 160000;
        solPiClone.pi.onlineContextCompact.warnRatio = Math.min(oc.warnRatio ?? 0.85, 0.8);
        pushUnique({
          id: `refine_sol_pi_pricing_cliff_${(sig.model || "general").replace(/[^a-zA-Z0-9]/g, "_")}`,
          targetFile: "sol-pi.json",
          rationale: `Observed ${sig.occurrences}x pricing cliff crossings on '${sig.model || "session"}'. Lowered tokenPressureThreshold to 160000 and warnRatio to 0.8.`,
          diffType: "cache_tuning",
          proposedPatch: solPiClone,
          confidence: 0.86,
          aheManifest: {
            rootCause: `Context grew past model pricing cliff (${sig.occurrences}x) before compaction advisory triggered`,
            predictedFixes: [sig.signatureId],
            regressionRisks: ["Earlier cliff warning notifications in long sessions"],
          },
          paretoMetadata: { expectedCostDeltaUsd: -0.1, latencyImpact: "neutral" },
        });
      }
    }

    // F. Explicit cache_inefficiency signature -> Tune ObservationPack/settings cache notices
    if (sig.category === "cache_inefficiency" && sig.occurrences >= 1) {
      const { settingsJson: liveSettings } = currentSettings || {};
      if (liveSettings?.notices && liveSettings.notices.cacheMisses !== true) {
        const patched = JSON.parse(JSON.stringify(liveSettings));
        patched.notices.cacheMisses = true;
        pushUnique({
          id: "refine_settings_cache_misses_notice",
          targetFile: "settings.json",
          rationale: `Detected cache_inefficiency (${sig.occurrences}x). Enabled settings.json notices.cacheMisses to surface prefix invalidations.`,
          diffType: "cache_tuning",
          proposedPatch: patched,
          confidence: 0.84,
          aheManifest: {
            rootCause: "Frequent prompt cache misses eroding 0.1x read discount",
            predictedFixes: [sig.signatureId],
            regressionRisks: ["Additional UI cache-miss notices during prefix resets"],
          },
          paretoMetadata: { expectedHitRateDeltaPct: 15, latencyImpact: "neutral" },
        });
      }
    }
  }

  // G. Telemetry-driven multi-turn KV-cache inefficiency (< 50% cache hit rate)
  if (
    telemetry &&
    telemetry.multiTurnSessions >= 2 &&
    telemetry.multiTurnMeanCacheHitRatePct !== null &&
    telemetry.multiTurnMeanCacheHitRatePct < 50
  ) {
    const { settingsJson: liveSettings, settingsJsonPath: _omitPath, ...solPiBase } = currentSettings || {};
    if (liveSettings && (!liveSettings.notices?.cacheMisses || !liveSettings.notices?.compactionCosts)) {
      const patched = JSON.parse(JSON.stringify(liveSettings));
      patched.notices = { ...(patched.notices || {}), cacheMisses: true, compactionCosts: true };
      pushUnique({
        id: "refine_settings_telemetry_cache_hit_low",
        targetFile: "settings.json",
        rationale: `Multi-turn mean cache hit rate is ${telemetry.multiTurnMeanCacheHitRatePct}% (< 50% across ${telemetry.multiTurnSessions} sessions). Enabled cacheMisses & compactionCosts notices for prefix diagnostics.`,
        diffType: "cache_tuning",
        proposedPatch: patched,
        confidence: 0.88,
        aheManifest: {
          rootCause: `Low multi-turn KV-cache hit rate (${telemetry.multiTurnMeanCacheHitRatePct}%) driving avoidable 1.25x cache writes`,
          predictedFixes: ["telemetry:low_cache_hit_rate"],
          regressionRisks: ["Increased notice verbosity when cache misses occur"],
        },
        paretoMetadata: { expectedHitRateDeltaPct: 20, expectedCostDeltaUsd: -0.08, latencyImpact: "lower" },
      });
    } else if (solPiBase?.pi?.observationPack && (solPiBase.pi.observationPack.fullReplayTurns ?? 2) < 4) {
      const solPiClone = JSON.parse(JSON.stringify(solPiBase));
      solPiClone.pi.observationPack.fullReplayTurns = 4;
      pushUnique({
        id: "refine_sol_pi_telemetry_cache_hit_low",
        targetFile: "sol-pi.json",
        rationale: `Multi-turn mean cache hit rate is ${telemetry.multiTurnMeanCacheHitRatePct}% (< 50%). Raised observationPack.fullReplayTurns to 4 to reduce mid-history prefix invalidations.`,
        diffType: "cache_tuning",
        proposedPatch: solPiClone,
        confidence: 0.82,
        aheManifest: {
          rootCause: `Mid-history ObservationPack rewrites at fullReplayTurns=${solPiBase.pi.observationPack.fullReplayTurns} coincide with <50% cache hit rate`,
          predictedFixes: ["telemetry:low_cache_hit_rate"],
          regressionRisks: ["Large tool outputs stay unarchived for 2 extra turns before packing"],
        },
        paretoMetadata: { expectedHitRateDeltaPct: 12, expectedCostDeltaUsd: -0.04, latencyImpact: "lower" },
      });
    }
  }

  return proposals;
}

/**
 * Strictly validate that the proposed refinement produces valid JSON and satisfies schema invariants.
 */
export function validateProposalSyntax(
  proposal: RefinementProposal,
  baseContent: string
): { valid: boolean; error?: string } {
  if (!proposal || !proposal.proposedPatch) {
    return { valid: false, error: "Proposal does not contain a proposedPatch" };
  }

  try {
    JSON.parse(baseContent);
  } catch (err: any) {
    return { valid: false, error: `Base content is not valid JSON: ${err.message}` };
  }

  // Verify proposedPatch is serializable and contains no forbidden prototype keys
  let serialized = "";
  let parsedPatch: unknown;
  try {
    serialized = JSON.stringify(proposal.proposedPatch, null, 2);
    parsedPatch = JSON.parse(serialized);
  } catch (err: any) {
    return { valid: false, error: `Proposed patch cannot be serialized/parsed as JSON: ${err.message}` };
  }
  if (containsUnsafeProtoKey(proposal.proposedPatch) || containsUnsafeProtoKey(parsedPatch)) {
    return { valid: false, error: "Proposed patch contains disallowed prototype key (__proto__/constructor/prototype)" };
  }

  // Invariant checks per target file
  if (proposal.targetFile === "model-routing.json") {
    const patch = proposal.proposedPatch;
    if (!patch.tiers || typeof patch.tiers !== "object") {
      return { valid: false, error: "model-routing.json proposal missing required 'tiers' object" };
    }
    if (!patch.default_tier || typeof patch.default_tier !== "string") {
      return { valid: false, error: "model-routing.json proposal missing required 'default_tier'" };
    }
  }

  if (proposal.targetFile === "sol-pi.json") {
    const patch = proposal.proposedPatch;
    if (patch.version === undefined && !patch.defaultModel && !patch.defaultProvider) {
      return { valid: false, error: "sol-pi.json proposal missing 'version' / 'defaultModel' / 'defaultProvider'" };
    }
  }

  if (proposal.targetFile === "settings.json") {
    const patch = proposal.proposedPatch;
    if (!patch.defaultProvider || !patch.defaultModel) {
      return { valid: false, error: "settings.json proposal missing 'defaultProvider' or 'defaultModel'" };
    }
  }

  return { valid: true };
}

const RRSI_LEAKAGE_PATTERNS: readonly RegExp[] = [
  /\/tmp\/[A-Za-z0-9_./-]+/,
  /\b(?:probe_|eval_answer|expected_score|pytest_fixture)\w*\b/,
  /\b(?:holdout_answer|ground_truth_label|benchmark_oracle|golden_output|test_secret_token)\w*\b/i,
  /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/,
  /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/,
];

export function annealedMaxLines(roundIdx = 0, base = 80): number {
  const round = Number.isFinite(roundIdx) && roundIdx > 0 ? roundIdx : 0;
  const b = Number.isFinite(base) && base > 0 ? base : 80;
  return Math.max(10, Math.round(b * Math.pow(0.85, round)));
}

/**
 * RRSI + AHE preflight check mirroring `harness2-offline.py` (--rrsi --noise-floor).
 * Rejects benchmark leakage, unsafe invisible characters, and annealed line-budget overruns.
 */
export function validateProposalRrsiPreflight(
  proposal: RefinementProposal,
  baseContent: string,
  opts: { round?: number; maxLines?: number; requireManifest?: boolean } = {},
): { valid: boolean; reason?: string; changedLines: number; budgetLines: number } {
  const budgetLines = opts.maxLines ?? annealedMaxLines(opts.round ?? 0);
  if (!proposal || !proposal.proposedPatch) {
    return { valid: false, reason: "rrsi_empty_proposal", changedLines: 0, budgetLines };
  }
  const serialized = JSON.stringify(proposal.proposedPatch, null, 2) + "\n";
  const afterLines = serialized.split(/\r?\n/);
  if (afterLines.some((l) => hasUnsafeHarnessChar(l))) {
    return { valid: false, reason: "rrsi_unsafe_char", changedLines: 0, budgetLines };
  }
  for (const pat of RRSI_LEAKAGE_PATTERNS) {
    if (pat.test(serialized)) {
      return { valid: false, reason: "rrsi_leakage", changedLines: 0, budgetLines };
    }
  }
  if (opts.requireManifest) {
    const m = proposal.aheManifest;
    if (!m || !m.rootCause?.trim() || !Array.isArray(m.predictedFixes) || m.predictedFixes.length === 0) {
      return { valid: false, reason: "ahe_missing_manifest", changedLines: 0, budgetLines };
    }
  }
  const beforeLines = baseContent.split(/\r?\n/);
  const lineDelta = new Map<string, number>();
  for (const l of beforeLines) lineDelta.set(l, (lineDelta.get(l) ?? 0) - 1);
  for (const l of afterLines) lineDelta.set(l, (lineDelta.get(l) ?? 0) + 1);
  let changedLines = 0;
  for (const delta of lineDelta.values()) {
    changedLines += Math.abs(delta);
  }
  if (changedLines === 0) {
    return { valid: false, reason: "below_noise_floor", changedLines: 0, budgetLines };
  }
  if (changedLines > budgetLines) {
    return { valid: false, reason: "rrsi_edit_budget", changedLines, budgetLines };
  }
  return { valid: true, changedLines, budgetLines };
}

/**
 * Safely apply an approved proposal with an automated timestamped backup.
 */
export function applyProposal(
  repoRoot: string,
  proposal: RefinementProposal
): {
  success: boolean;
  modifiedPath: string;
  backupPath?: string;
  appliedFileHash?: string;
  error?: string;
} {
  const root = path.resolve(repoRoot);
  const withinRoot = (base: string, p: string) => p === base || p.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
  const piPath = path.resolve(root, "agent", "harnesses", "pi", String(proposal.targetFile));
  const directPath = path.resolve(root, String(proposal.targetFile));
  if (!withinRoot(root, piPath) || !withinRoot(root, directPath)) {
    return {
      success: false,
      modifiedPath: withinRoot(root, piPath) ? directPath : piPath,
      error: `Proposal targetFile escapes repoRoot: ${proposal.targetFile}`,
    };
  }

  const MAX_TARGET_BYTES = 1024 * 1024;
  let targetPath = piPath;
  let targetRead = readRegularTextFileDetailed(piPath, MAX_TARGET_BYTES);
  if (targetRead.status === "enoent") {
    const directRead = readRegularTextFileDetailed(directPath, MAX_TARGET_BYTES);
    if (directRead.status !== "enoent") {
      targetPath = directPath;
      targetRead = directRead;
    }
  }

  if (targetRead.status === "enoent") {
    return {
      success: false,
      modifiedPath: targetPath,
      error: `Target configuration file does not exist: ${targetPath}`,
    };
  }
  if (targetRead.status === "symlink" || targetRead.status === "not_regular") {
    return {
      success: false,
      modifiedPath: targetPath,
      error: `Target configuration is a symlink or not a regular file: ${targetPath}`,
    };
  }
  if (targetRead.status === "too_large") {
    return {
      success: false,
      modifiedPath: targetPath,
      error: `Target configuration file too large: ${targetPath}`,
    };
  }
  if (targetRead.status !== "ok") {
    return {
      success: false,
      modifiedPath: targetPath,
      error: `Failed to apply proposal: ${targetRead.status === "error" ? targetRead.message : targetRead.status}`,
    };
  }

  try {
    // Verify canonical parent directory stays contained within canonical repoRoot
    const realRoot = fs.realpathSync(root);
    const realParent = fs.realpathSync(path.dirname(targetPath));
    if (!withinRoot(realRoot, realParent)) {
      return {
        success: false,
        modifiedPath: targetPath,
        error: `Proposal targetFile escapes repoRoot: ${proposal.targetFile}`,
      };
    }

    const originalContent = targetRead.text;

    // Pre-apply validation
    const validation = validateProposalSyntax(proposal, originalContent);
    if (!validation.valid) {
      return {
        success: false,
        modifiedPath: targetPath,
        error: `Proposal validation failed: ${validation.error}`,
      };
    }

    // Create durable 0o600 backup file via O_CREAT | O_EXCL | O_NOFOLLOW
    const backupBase = `${targetPath}.bak.${Date.now()}`;
    let backupPath = backupBase;
    for (let attempt = 0; ; attempt++) {
      try {
        const fd = fs.openSync(
          backupPath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
          0o600,
        );
        try {
          fs.writeFileSync(fd, originalContent, "utf-8");
          try {
            fs.fsyncSync(fd);
          } catch {
            // best-effort fsync
          }
        } finally {
          fs.closeSync(fd);
        }
        break;
      } catch (err: any) {
        if (err?.code !== "EEXIST" || attempt >= 100) throw err;
        backupPath = `${backupBase}-${attempt + 1}`;
      }
    }

    // Write updated configuration atomically & durably (0o600 temp + fsync + rename)
    const formatted = JSON.stringify(proposal.proposedPatch, null, 2) + "\n";
    writeFileAtomicDurable(targetPath, formatted, 0o600);
    const appliedFileHash = createHash("sha256").update(formatted, "utf-8").digest("hex");

    return {
      success: true,
      modifiedPath: targetPath,
      backupPath,
      appliedFileHash,
    };
  } catch (err: any) {
    return {
      success: false,
      modifiedPath: targetPath,
      error: `Failed to apply proposal: ${err.message}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Harness² (arXiv:2610.14224) — C1-C8 mapping, INV/DOM tags, Net Token Budget.
// The classification and estimation rules mirror agent/scripts/evolve/harness2-offline.py
// (classify / cluster_traces / est_tokens / check_target / has_unsafe); the parity test in
// continual-harness.test.ts feeds one input table through both and compares. A divergence is a bug.
// ---------------------------------------------------------------------------

export type HarnessComponent = "C1" | "C2" | "C3" | "C4" | "C5" | "C6" | "C7" | "C8";
export type HarnessScope = "INV" | "DOM";

/** Always-loaded layers: only these must satisfy Net Token Budget <= 0. */
export const ALWAYS_LOADED_COMPONENTS: ReadonlySet<HarnessComponent> = new Set<HarnessComponent>(["C1", "C2", "C4", "C6"]);

/** Same cap as harness2-offline.py MAX_INPUT_BYTES. */
export const HARNESS_MAX_INPUT_BYTES = 1 << 20;
const HARNESS_MAX_TRACES = 10_000;
const HARNESS_TARGET_RE = /^[A-Za-z0-9._/@+-]+$/;

// Same rule as harness2-offline.py unsafe_char: control/format/surrogate/private-use/unassigned/line+paragraph
// separators, non-ASCII spaces, variation selectors and the explicit invisible letters.
const UNSAFE_CATEGORY = new RegExp("[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Cn}\\p{Zl}\\p{Zp}]|(?! )\\p{Zs}", "u");
const EXTRA_INVISIBLE = new Set([0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x2800, 0x3164, 0xffa0, 0x1d159]);

/** True when the string contains a character harness2-offline.py rejects in signature/task/target (has_unsafe, strict mode). */
export function hasUnsafeHarnessChar(s: string): boolean {
  for (const ch of s) {
    const o = ch.codePointAt(0)!;
    if (UNSAFE_CATEGORY.test(ch) || EXTRA_INVISIBLE.has(o)) return true;
    if ((o >= 0xfe00 && o <= 0xfe0f) || (o >= 0xe0100 && o <= 0xe01ef) || (o >= 0x180b && o <= 0x180d)) return true;
  }
  return false;
}

/** Repo-relative target check (harness2-offline.py check_target); returns the normalized posix path, throws otherwise. */
export function validateHarnessTarget(target: unknown): string {
  if (typeof target !== "string" || target.length === 0 || target.length > 300) throw new Error("invalid target: must be a non-empty string of at most 300 chars");
  if (!HARNESS_TARGET_RE.test(target)) throw new Error("invalid target: allowed characters are A-Z a-z 0-9 . _ / @ + -");
  if (target.startsWith("/") || target.split("/").includes("..")) throw new Error("invalid target: must be a repo-relative path without '..'");
  const parts = target.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.length === 0) throw new Error("invalid target: empty path");
  return parts.join("/");
}

/** Map a repo-relative path to a Harness² component (C1-C8), or null. */
export function classifyHarnessComponent(target: string): HarnessComponent | null {
  if (typeof target !== "string") return null;
  const parts = target.split("/").filter((p) => p !== "" && p !== ".");
  const name = parts[parts.length - 1] ?? "";
  const dot = name.lastIndexOf(".");
  const suffix = dot > 0 && dot < name.length - 1 ? name.slice(dot) : "";
  const dirs = parts.slice(0, -1);
  if (name === "SYSTEM.md") return "C1";
  if (name === "EXPERIENCE.md") return "C3";
  if (name === "AGENTS.md" || name === "CLAUDE.md") return "C4";
  if (name === "SKILL.md" && parts.length >= 3 && parts[parts.length - 3] === "skills") return "C6";
  if (suffix === ".md" && dirs.includes("rules")) return "C2";
  if (suffix === ".md" && parts.length >= 2 && parts[parts.length - 2] === "agents") return "C5";
  if (suffix === ".py" && dirs.includes("scripts")) return "C7";
  // hooks/pi/*.ts are deployed into ~/.pi/agent/extensions (merged directory)
  if (suffix === ".ts" && (dirs.includes("extensions") || (parts.length >= 3 && parts[parts.length - 3] === "hooks" && parts[parts.length - 2] === "pi"))) {
    return "C8";
  }
  return null;
}

/** INV = the failure spans >= 2 distinct tasks, DOM = a single task. */
export function classifyHarnessScope(tasks: Iterable<string>): HarnessScope {
  return new Set(tasks).size >= 2 ? "INV" : "DOM";
}

export interface HarnessTrace {
  signature: string;
  task: string;
  target: string;
  /** AHE change manifest: repo-relative paths, at most 32 entries of at most 300 chars. */
  manifest?: string[];
}

export interface HarnessCluster {
  signature: string;
  count: number;
  tasks: number;
  scope: HarnessScope;
  target: string;
  component: HarnessComponent | null;
  status: "accepted" | "rejected";
  reason: "below_min_occurrences" | "unclassified_target" | null;
  manifests: string[];
}

/** Code point order (Python str comparison); the default JS sort compares UTF-16 code units and disagrees above U+D7FF. */
function cmpCodePoints(a: string, b: string): number {
  const A = Array.from(a);
  const B = Array.from(b);
  for (let i = 0; i < Math.min(A.length, B.length); i++) {
    const d = A[i].codePointAt(0)! - B[i].codePointAt(0)!;
    if (d !== 0) return d;
  }
  return A.length - B.length;
}

function reqTraceString(v: unknown, key: string, maxLen: number): string {
  if (typeof v !== "string" || hasUnsafeHarnessChar(v) || !v.trim()) throw new Error(`trace '${key}' must be a non-empty string without control/invisible characters`);
  if (Array.from(v).length > maxLen) throw new Error(`trace '${key}' exceeds ${maxLen} chars`);
  return v;
}

function normalizeTraceManifest(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error("trace 'manifest' must be an array");
  if (v.length > 32) throw new Error("trace 'manifest' has more than 32 entries");
  const seen = new Set<string>();
  for (const p of v) {
    if (typeof p !== "string") throw new Error("trace 'manifest' entries must be strings");
    if (Array.from(p).length > 300) throw new Error("trace manifest entry exceeds 300 chars");
    seen.add(validateHarnessTarget(p));
  }
  return [...seen].sort().slice(0, 32);
}

/** Cluster traces by normalized signature (lower-case, spaces collapsed); mirrors load_traces + cluster_traces. Throws on malformed input. */
export function clusterHarnessTraces(traces: HarnessTrace[], minOccurrences = 3): HarnessCluster[] {
  if (!Array.isArray(traces) || traces.length > HARNESS_MAX_TRACES) throw new Error("traces must be an array of at most 10000 records");
  if (!Number.isInteger(minOccurrences) || minOccurrences < 1) throw new Error("minOccurrences must be an integer >= 1");
  const groups = new Map<string, HarnessTrace[]>();
  for (const t of traces) {
    if (!t || typeof t !== "object") throw new Error("trace record must be an object");
    const sig = reqTraceString(t.signature, "signature", 200).toLowerCase().split(" ").filter(Boolean).join(" ");
    const task = reqTraceString(t.task, "task", 200);
    const target = validateHarnessTarget(reqTraceString(t.target, "target", 300));
    const manifest = normalizeTraceManifest(t.manifest);
    const g = groups.get(sig);
    if (g) g.push({ signature: sig, task, target, manifest });
    else groups.set(sig, [{ signature: sig, task, target, manifest }]);
  }
  const clusters: HarnessCluster[] = [];
  for (const sig of [...groups.keys()].sort(cmpCodePoints)) {
    const items = groups.get(sig)!;
    const counts = new Map<string, number>();
    for (const t of items) counts.set(t.target, (counts.get(t.target) ?? 0) + 1);
    const target = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)! || (a < b ? -1 : a > b ? 1 : 0))[0]; // targets are ASCII-only (validateHarnessTarget), so code unit order == code point order
    const component = classifyHarnessComponent(target);
    const tasks = new Set(items.map((t) => t.task));
    let status: HarnessCluster["status"] = "accepted";
    let reason: HarnessCluster["reason"] = null;
    if (items.length < minOccurrences) [status, reason] = ["rejected", "below_min_occurrences"];
    else if (component === null) [status, reason] = ["rejected", "unclassified_target"];
    const manifests = [...new Set(items.flatMap((t) => t.manifest ?? []))].sort();
    clusters.push({ signature: sig, count: items.length, tasks: tasks.size, scope: classifyHarnessScope(tasks), target, component, status, reason, manifests });
  }
  return clusters;
}

/** ceil(UTF-8 bytes / 4); byte based so CJK cannot hide growth (same as est_tokens). */
export function estimateHarnessTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

export interface NetTokenBudgetResult {
  ok: boolean;
  /** NaN when the input is invalid, so a caller that only tests `delta <= 0` cannot mistake bad input for a pass. */
  delta: number;
  before: number;
  after: number;
  error?: string;
}

function hasWellFormedUnicode(text: string): boolean {
  const fn = (text as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof fn === "function") return fn.call(text);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function invalidBudgetInput(text: unknown): string | undefined {
  if (typeof text !== "string") return "input must be a string";
  if (text.length > HARNESS_MAX_INPUT_BYTES || Buffer.byteLength(text, "utf8") > HARNESS_MAX_INPUT_BYTES) return `input exceeds ${HARNESS_MAX_INPUT_BYTES} bytes`;
  if (!hasWellFormedUnicode(text)) return "input contains lone surrogates";
  return undefined;
}

/** Net Token Budget: delta = tokens(after) - tokens(before) must be <= 0. Invalid input fails closed (ok=false, delta=NaN, error set). */
export function validateNetTokenBudget(beforeText: string, afterText: string): NetTokenBudgetResult {
  const error = invalidBudgetInput(beforeText) ?? invalidBudgetInput(afterText);
  if (error) return { ok: false, delta: Number.NaN, before: Number.NaN, after: Number.NaN, error };
  const before = estimateHarnessTokens(beforeText);
  const after = estimateHarnessTokens(afterText);
  return { ok: after - before <= 0, delta: after - before, before, after };
}

export interface TargetBudgetVerdict extends NetTokenBudgetResult {
  component: HarnessComponent | null;
  enforced: boolean;
  /** Budget-stage verdict: false for invalid input, an unclassified target, or an always-loaded component that grows. */
  accepted: boolean;
  reason?: "invalid_input" | "unclassified_target" | "net_token_budget";
}

/** Net Token Budget applied per target: only always-loaded components (C1, C2, C4, C6) are enforced; an unclassified target is rejected like harness2-offline.py does. */
export function evaluateTargetBudget(target: string, beforeText: string, afterText: string): TargetBudgetVerdict {
  const budget = validateNetTokenBudget(beforeText, afterText);
  const component = classifyHarnessComponent(target);
  const enforced = component !== null && ALWAYS_LOADED_COMPONENTS.has(component);
  const reason = budget.error ? "invalid_input" : component === null ? "unclassified_target" : enforced && !budget.ok ? "net_token_budget" : undefined;
  return { ...budget, component, enforced, accepted: reason === undefined, ...(reason ? { reason } : {}) };
}

// ---------------------------------------------------------------------------
// Bounded file reads for the net-budget tool: never follows a path out of the repo, never blocks on
// FIFOs/devices, never reads more than the cap, rejects invalid UTF-8 (harness2-offline.py read_text).
// ---------------------------------------------------------------------------

/** Reads at most `max` bytes from `fd` (position-less reads); throws when more is available. Independent of any size reported by fstat. */
export function readFdBounded(fd: number, max: number = HARNESS_MAX_INPUT_BYTES): Buffer {
  const scratch = Buffer.alloc(Math.min(65536, Math.max(1, max + 1)));
  const parts: Buffer[] = [];
  let total = 0;
  for (;;) {
    const n = fs.readSync(fd, scratch, 0, Math.min(scratch.length, max + 1 - total), null);
    if (n === 0) break;
    total += n;
    if (total > max) throw new Error(`file exceeds ${max} bytes`);
    parts.push(Buffer.from(scratch.subarray(0, n)));
  }
  if (parts.length === 0) return Buffer.alloc(0);
  if (parts.length === 1) return parts[0];
  return Buffer.concat(parts, total);
}

/** Reads a UTF-8 text file located inside `repoRoot` (symlinks resolved first; anything resolving outside is rejected). */
export function readHarnessTextFile(repoRoot: string, p: string): string {
  if (typeof p !== "string" || p === "" || p.includes("\0")) throw new Error("invalid file path");
  const root = fs.realpathSync(repoRoot);
  const real = fs.realpathSync(path.resolve(repoRoot, p));
  const rel = path.relative(root, real);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) throw new Error(`${p} resolves outside the repository`);
  const c = fs.constants as Record<string, number>;
  // O_NONBLOCK: opening a FIFO must not wait for a writer. The checks below run on the opened descriptor (no TOCTOU).
  const fd = fs.openSync(real, c.O_RDONLY | (c.O_NONBLOCK ?? 0) | (c.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${p} is not a regular file`);
    if (st.size > HARNESS_MAX_INPUT_BYTES) throw new Error(`${p} exceeds ${HARNESS_MAX_INPUT_BYTES} bytes`);
    const bytes = readFdBounded(fd);
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new Error(`${p} is not valid UTF-8`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// Harness² failure patterns over ordered session events. Reuses sol-pi-core (config, cliffs, quote verifier);
// no values are duplicated here. Two shapes are read: the flat events below (tool_use/tool_call + tool/params, turn,
// usage with input_tokens...) and real session entries, which normalizeSessionEvents maps onto them (checked against
// the pre-migration host's (19.0.1) sources, not against a live session log from this host). Events that match
// neither shape are ignored, so a mismatch yields 0 detections (safe).
// ---------------------------------------------------------------------------
const SEGMENT_SPLIT = /&&|\|\||[;|\n]/;
const SEGMENT_WRAPPERS = new Set(["sudo", "time", "env", "command", "nice", "nohup", "exec"]);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ISOLATION_FLAGS = new Set(["-I", "-B", "-E", "-s", "-S"]); // python isolation flags: do not change what a validator checks

function commandSegments(command: string): string[][] {
  const out: string[][] = [];
  for (const seg of command.split(SEGMENT_SPLIT)) {
    const toks = seg.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < toks.length && (ENV_ASSIGN.test(toks[i]) || SEGMENT_WRAPPERS.has(toks[i]))) i++;
    if (i < toks.length) out.push(toks.slice(i));
  }
  return out;
}

/** Validator command patterns derived from actionFusionConfig.defaultValidators (leading tokens; trailing path-like args and python isolation flags dropped). */
function validatorPatterns(config: SolPiConfig): string[][] {
  const patterns: string[][] = [];
  for (const v of Object.values(config.actionFusionConfig?.defaultValidators ?? {})) {
    if (typeof v !== "string") continue;
    const toks = v.trim().split(/\s+/).filter((t) => t && !ISOLATION_FLAGS.has(t));
    while (toks.length > 0 && /^(\.|\/)|\*/.test(toks[toks.length - 1])) toks.pop();
    if (toks.length > 0) patterns.push(toks);
  }
  return patterns;
}

const baseName = (t: string) => t.slice(t.lastIndexOf("/") + 1);

function isValidatorCommand(command: string, patterns: string[][]): boolean {
  if (isBuildOrTestCommand(command)) return true;
  return commandSegments(command).some((seg) => patterns.some((p) => baseName(seg[0]) === baseName(p[0]) && p.slice(1).every((t) => seg.includes(t))));
}

function eventTool(e: any): string | undefined {
  const t = e?.tool ?? e?.toolName;
  return typeof t === "string" ? t : undefined;
}

function eventCommand(e: any): string | undefined {
  const c = e?.command ?? e?.params?.command ?? e?.input?.command;
  return typeof c === "string" ? c : undefined;
}

function eventCallId(e: any): string | undefined {
  const id = e?.id ?? e?.toolCallId ?? e?.callId ?? e?.tool_use_id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * Session JSONL entries -> the flat events the detectors read. Real shape (src/session/session-entries.ts and
 * agent-session.ts of the pre-migration host 19.0.1): {type:"message", message:{role, model, usage:{input, cacheRead,
 * cacheWrite}, content:[{type:"toolCall", id, name, arguments}]}}. An assistant toolCall block becomes
 * {type:"tool_call", id, tool, params}; a user message becomes a {type:"turn"} boundary; the original entry is kept so
 * message.usage / message.model still reach the Pricing Cliff detector. Already-flat events pass through unchanged.
 */
export function normalizeSessionEvents(events: any[]): any[] {
  const out: any[] = [];
  for (const e of events) {
    const m = e?.type === "message" ? e.message : undefined;
    if (m?.role === "user") out.push({ type: "turn" });
    out.push(e);
    if (m?.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === "toolCall" && typeof b.name === "string") out.push({ type: "tool_call", id: b.id, tool: b.name, params: b.arguments ?? {} });
      }
    }
  }
  return out;
}

/**
 * action_fusion_miss: a batch of two or more edit/write/ast_edit calls that is never validated. An edit run is
 * cleared by a validator (validator output on an event, a build/test command, or a command matching an
 * actionFusionConfig.defaultValidators entry) at any point after it, so editing several files and then running
 * the build once is NOT a miss. A run is closed unvalidated at a turn/turn_end event or at the end of the log
 * and counts once when it holds >= 2 edits. A call logged twice (tool_use + tool_call, same id or same
 * tool+arguments back to back) counts once. Returns the number of misses.
 */
export function detectActionFusionMisses(events: any[], config: SolPiConfig = loadSolPiConfig()): number {
  const patterns = validatorPatterns(config);
  const seenIds = new Set<string>();
  let prevKey: string | undefined;
  let prevType: unknown;
  let edits = 0;
  let misses = 0;
  const closeRun = () => {
    if (edits >= 2) misses++;
    edits = 0;
  };
  for (const e of events) {
    if (e?.validator) edits = 0;
    if (e?.type === "turn" || e?.type === "turn_end") {
      closeRun();
      continue;
    }
    if (e?.type !== "tool_use" && e?.type !== "tool_call") continue;
    const tool = eventTool(e);
    const id = eventCallId(e);
    if (id !== undefined) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      prevKey = undefined;
    } else {
      const key = `${tool}|${JSON.stringify(e.params ?? e.input ?? e.command ?? null)}`;
      const duplicate = prevKey === key && prevType !== e.type;
      prevKey = key;
      prevType = e.type;
      if (duplicate) continue;
    }
    if (tool !== undefined && isEditTool(tool)) {
      edits = e.validator ? 0 : edits + 1;
    } else if (tool === "bash" && isValidatorCommand(eventCommand(e) ?? "", patterns)) {
      edits = 0;
    }
  }
  closeRun();
  return misses;
}

export interface PricingCliffCrossing {
  model: string;
  from: number;
  to: number;
  cliff: number;
}

// Context size = input + cache read + cache write, the same sum sol-pi.ts uses for its online compaction advice.
const USAGE_GROUPS = [
  ["inputTokens", "input_tokens", "promptTokens", "prompt_tokens", "input"],
  ["cacheReadInputTokens", "cache_read_input_tokens", "cacheReadTokens", "cache_read_tokens", "cacheRead"],
  ["cacheCreationInputTokens", "cache_creation_input_tokens", "cacheWriteTokens", "cache_write_tokens", "cacheWrite"],
];

/** Sum of the usage fields found on `u`; undefined when none is present or any present value is not a finite number >= 0. */
function usageTokens(u: any): number | undefined {
  if (!u || typeof u !== "object") return undefined;
  let total = 0;
  let found = false;
  for (const group of USAGE_GROUPS) {
    const key = group.find((k) => u[k] !== undefined && u[k] !== null);
    if (key === undefined) continue;
    const n = u[key];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return undefined;
    total += n;
    found = true;
  }
  return found ? total : undefined;
}

function eventContextTokens(e: any): number | undefined {
  if (typeof e?.contextTokens === "number") return Number.isFinite(e.contextTokens) && e.contextTokens >= 0 ? e.contextTokens : undefined;
  return usageTokens(e?.usage) ?? usageTokens(e?.message?.usage) ?? usageTokens(e);
}

/**
 * pricing_cliff_crossed: per model, the context size moved from below the Pricing Cliff to at/above it between two
 * consecutive observations. The first observation of a model has nothing to compare with and never counts.
 * Disabled when pricingCliffAdvisoryConfig.enabled is false (sol-pi.json `pricingCliffAdvisory`); independent of the onlineContextCompact kill switch.
 */
export function detectPricingCliffCrossings(events: any[], config: SolPiConfig = loadSolPiConfig()): PricingCliffCrossing[] {
  if (!config.pricingCliffAdvisoryConfig.enabled) return [];
  const last = new Map<string, number>();
  const out: PricingCliffCrossing[] = [];
  for (const e of events) {
    // 移行前ホスト(19.0.1)の model_usage エントリは別呼び出し(補助的な呼び出し)の集計で、会話本体の文脈サイズではない。
    // stopReason:"error" の assistant メッセージは usage が 0 のことがあり、観測にすると次の実メッセージが偽の crossing になる。
    if (e?.type === "model_usage" || e?.message?.stopReason === "error") continue;
    const model = e?.model ?? e?.modelId ?? e?.message?.model;
    const tokens = eventContextTokens(e);
    if (typeof model !== "string" || tokens === undefined) continue;
    const from = last.get(model);
    last.set(model, tokens);
    if (from === undefined) continue;
    const cliff = pricingCliffFor(model, config);
    if (from < cliff && evaluateOnlineCompaction(tokens, model, undefined, config).level === "exceeded") {
      out.push({ model, from, to: tokens, cliff });
    }
  }
  return out;
}

/** evidence_quote_mismatch: events carrying reducer `quotes` plus the `rawLog` they must be substrings of; counts the violations. */
export function countEvidenceQuoteMismatches(events: any[]): number {
  let n = 0;
  for (const e of events) {
    if (!Array.isArray(e?.quotes) || typeof e?.rawLog !== "string") continue;
    if (!e.quotes.every((q: unknown) => typeof q === "string") || !verifyQuotesInRawLog(e.quotes, e.rawLog)) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Harness² Lightweight Regression Auto-Rollback (pi-agent-improvement.pdf #21)
// ---------------------------------------------------------------------------

export interface RealizedParetoDelta {
  costDeltaUsd: number;
  hitRateDeltaPct: number;
  frictionRateDelta: number;
  evaluatedAt: number;
  successRateDeltaPct?: number;
  sampleSessions?: number;
}

export interface ParetoFrontierEntry {
  id: string;
  targetFile: string;
  patchHash?: string;
  appliedAt: number;
  costDeltaUsd: number;
  hitRateDeltaPct: number;
  frictionRateDelta: number;
  dominated?: boolean;
  successRateDeltaPct?: number;
  sampleSessions?: number;
}

export interface ParetoFrontierOptions {
  epsilon?: number;
  minHoldoutSessions?: number;
}

export interface AppliedRefinementRecord {
  id: string;
  appliedAt: number;
  modifiedPath: string;
  backupPath: string;
  baselineFriction: number;
  consecutiveRegressions: number;
  rolledBackAt?: number;
  patchHash?: string;
  appliedFileHash?: string;
  cooldownUntil?: number;
  baselineSessionCount?: number;
  baselineFrictionRate?: number;
  baselineTelemetry?: SessionTelemetrySummary;
  realizedPareto?: RealizedParetoDelta;
  aheManifest?: AheManifest;
  baselineSignatureFrictions?: Record<string, number>;
}

export function evaluateRealizedParetoDelta(
  baselineTelemetry: SessionTelemetrySummary | undefined,
  postTelemetry: SessionTelemetrySummary | undefined,
  baselineFrictionRate: number,
  postFrictionRate: number,
  now = Date.now(),
  opts?: {
    sampleSessions?: number;
    successRateDeltaPct?: number;
    baselineSuccessRatePct?: number;
    postSuccessRatePct?: number;
  },
): RealizedParetoDelta {
  const finiteOr = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) ? v : fallback;
  const baseCost = finiteOr(baselineTelemetry?.meanCostUsd, 0);
  const postCost = finiteOr(postTelemetry?.meanCostUsd, baseCost);
  const baseHit = finiteOr(
    baselineTelemetry?.multiTurnMeanCacheHitRatePct,
    finiteOr(baselineTelemetry?.meanCacheHitRatePct, 0),
  );
  const postHit = finiteOr(
    postTelemetry?.multiTurnMeanCacheHitRatePct,
    finiteOr(postTelemetry?.meanCacheHitRatePct, baseHit),
  );
  const safeBaseFriction = finiteOr(baselineFrictionRate, 0);
  const safePostFriction = finiteOr(postFrictionRate, 0);
  const safeNow = finiteOr(now, Date.now());
  const rawSampleSessions = opts?.sampleSessions !== undefined ? opts.sampleSessions : postTelemetry?.sessions;
  const sampleSessions =
    typeof rawSampleSessions === "number" && Number.isFinite(rawSampleSessions) && rawSampleSessions >= 0
      ? Math.floor(rawSampleSessions)
      : undefined;
  let successRateDeltaPct: number | undefined;
  if (typeof opts?.successRateDeltaPct === "number" && Number.isFinite(opts.successRateDeltaPct)) {
    successRateDeltaPct = Number(opts.successRateDeltaPct.toFixed(2));
  } else if (
    typeof opts?.baselineSuccessRatePct === "number" &&
    Number.isFinite(opts.baselineSuccessRatePct) &&
    typeof opts?.postSuccessRatePct === "number" &&
    Number.isFinite(opts.postSuccessRatePct)
  ) {
    successRateDeltaPct = Number((opts.postSuccessRatePct - opts.baselineSuccessRatePct).toFixed(2));
  }
  return {
    costDeltaUsd: finiteOr(Number((postCost - baseCost).toFixed(6)), 0),
    hitRateDeltaPct: finiteOr(Number((postHit - baseHit).toFixed(2)), 0),
    frictionRateDelta: finiteOr(Number((safePostFriction - safeBaseFriction).toFixed(4)), 0),
    evaluatedAt: safeNow,
    ...(sampleSessions !== undefined ? { sampleSessions } : {}),
    ...(successRateDeltaPct !== undefined ? { successRateDeltaPct } : {}),
  };
}

function isFiniteParetoEntry(e: ParetoFrontierEntry): boolean {
  if (
    !Number.isFinite(e.costDeltaUsd) ||
    !Number.isFinite(e.hitRateDeltaPct) ||
    !Number.isFinite(e.frictionRateDelta)
  ) {
    return false;
  }
  if (e.successRateDeltaPct !== undefined && !Number.isFinite(e.successRateDeltaPct)) {
    return false;
  }
  return true;
}

export function computeParetoFrontier(
  entries: ParetoFrontierEntry[],
  opts?: ParetoFrontierOptions,
): ParetoFrontierEntry[] {
  const epsilon =
    opts?.epsilon !== undefined && Number.isFinite(opts.epsilon) && opts.epsilon > 0 ? opts.epsilon : 0;
  const minHoldoutSessions =
    opts?.minHoldoutSessions !== undefined && Number.isFinite(opts.minHoldoutSessions) && opts.minHoldoutSessions > 0
      ? Math.floor(opts.minHoldoutSessions)
      : 0;
  const meetsHoldout = (e: ParetoFrontierEntry): boolean =>
    minHoldoutSessions === 0 ||
    (typeof e.sampleSessions === "number" && Number.isFinite(e.sampleSessions) && e.sampleSessions >= minHoldoutSessions);

  return entries.map((a, idxA) => {
    if (!isFiniteParetoEntry(a) || !meetsHoldout(a)) {
      return { ...a, dominated: true };
    }
    const dominated = entries.some((b, idxB) => {
      if (idxA === idxB || !isFiniteParetoEntry(b) || !meetsHoldout(b)) return false;
      const bothSuccess = a.successRateDeltaPct !== undefined && b.successRateDeltaPct !== undefined;
      const noWorse =
        b.costDeltaUsd <= a.costDeltaUsd &&
        b.frictionRateDelta <= a.frictionRateDelta &&
        b.hitRateDeltaPct >= a.hitRateDeltaPct &&
        (!bothSuccess || b.successRateDeltaPct! >= a.successRateDeltaPct!);
      const strictlyBetter =
        b.costDeltaUsd < a.costDeltaUsd - epsilon ||
        b.frictionRateDelta < a.frictionRateDelta - epsilon ||
        b.hitRateDeltaPct > a.hitRateDeltaPct + epsilon ||
        (bothSuccess && b.successRateDeltaPct! > a.successRateDeltaPct! + epsilon);
      return noWorse && strictlyBetter;
    });
    return { ...a, dominated };
  });
}

export function rankParetoFrontier(
  entries: ParetoFrontierEntry[],
  opts?: ParetoFrontierOptions,
): ParetoFrontierEntry[] {
  return computeParetoFrontier(entries, opts).sort((a, b) => {
    if (Boolean(a.dominated) !== Boolean(b.dominated)) return a.dominated ? 1 : -1;
    if (!isFiniteParetoEntry(a) || !isFiniteParetoEntry(b)) {
      return isFiniteParetoEntry(a) ? -1 : isFiniteParetoEntry(b) ? 1 : 0;
    }
    return (
      a.frictionRateDelta - b.frictionRateDelta ||
      a.costDeltaUsd - b.costDeltaUsd ||
      b.hitRateDeltaPct - a.hitRateDeltaPct ||
      a.appliedAt - b.appliedAt ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
  });
}

export function defaultRefinementLedgerPath(
  telemetryDir: string = path.join(resolveHomeDir(), ".pi", "agent", "telemetry"),
): string {
  return path.join(telemetryDir, "refinement-ledger.json");
}

export function computeSessionFriction(signatures: FailureSignature[]): number {
  let total = 0;
  for (const s of signatures) {
    if (s && typeof s.occurrences === "number" && Number.isFinite(s.occurrences) && s.occurrences > 0) {
      total += s.occurrences;
    }
  }
  return total;
}

export function signatureFrictionMap(signatures: FailureSignature[]): Record<string, number> {
  const out: Record<string, number> = Object.create(null);
  for (const s of signatures) {
    if (
      s?.signatureId &&
      !UNSAFE_PROTO_KEYS.has(s.signatureId) &&
      typeof s.occurrences === "number" &&
      Number.isFinite(s.occurrences) &&
      s.occurrences > 0
    ) {
      out[s.signatureId] = s.occurrences;
    }
  }
  return out;
}

const POISSON_E_MIXTURE: ReadonlyArray<readonly [number, number]> = [
  [1.5, 0.4],
  [2.0, 0.35],
  [3.0, 0.25],
];
const MAX_E_VALUE = 1e9;
const MAX_LOG_E_VALUE = Math.log(MAX_E_VALUE);

/**
 * Anytime-valid Poisson mixture likelihood-ratio e-process for testing
 * H0: lambda <= baselineRate vs H1: lambda = r * baselineRate (r in {1.5, 2.0, 3.0}).
 * Satisfies E_H0[E_n] <= 1 (nonnegative supermartingale) and caps finite outputs at 1e9.
 */
export function computePoissonMixtureEValue(
  observedCount: number,
  postSessions: number,
  baselineRate: number,
  baselineSessions = 1,
): number {
  if (!Number.isFinite(observedCount) || observedCount < 0 || !Number.isFinite(postSessions) || postSessions <= 0) {
    return 1;
  }
  const safeBaseRate = Number.isFinite(baselineRate) && baselineRate >= 0 ? baselineRate : 0;
  if (observedCount === 0 && safeBaseRate === 0) return 1;
  const safeBaseSessions = Number.isFinite(baselineSessions) && baselineSessions > 0 ? Math.floor(baselineSessions) : 1;
  const effectiveRate = safeBaseRate > 0 ? safeBaseRate : 0.5 / safeBaseSessions;
  const mu0 = effectiveRate * postSessions;
  let sum = 0;
  for (const [r, w] of POISSON_E_MIXTURE) {
    const logLr = observedCount * Math.log(r) - (r - 1) * mu0;
    sum += w * Math.exp(Math.min(MAX_LOG_E_VALUE, logLr));
  }
  return Number.isFinite(sum) ? Math.min(MAX_E_VALUE, Math.max(0, sum)) : MAX_E_VALUE;
}

/**
 * Overdispersed Negative-Binomial mixture likelihood-ratio e-process for bursty per-session counts
 * (Var = mu + dispersion * mu^2 per session, size K = postSessions / dispersion).
 * Reduces smoothly to `computePoissonMixtureEValue` as dispersion -> 0 and caps finite outputs at 1e9.
 */
export function computeOverdispersedEValue(
  observedCount: number,
  postSessions: number,
  baselineRate: number,
  baselineSessions = 1,
  dispersion = 0,
): number {
  if (!Number.isFinite(dispersion) || dispersion <= 0) {
    return computePoissonMixtureEValue(observedCount, postSessions, baselineRate, baselineSessions);
  }
  if (!Number.isFinite(observedCount) || observedCount < 0 || !Number.isFinite(postSessions) || postSessions <= 0) {
    return 1;
  }
  const safeBaseRate = Number.isFinite(baselineRate) && baselineRate >= 0 ? baselineRate : 0;
  if (observedCount === 0 && safeBaseRate === 0) return 1;
  const safeBaseSessions = Number.isFinite(baselineSessions) && baselineSessions > 0 ? Math.floor(baselineSessions) : 1;
  const effectiveRate = safeBaseRate > 0 ? safeBaseRate : 0.5 / safeBaseSessions;
  const mu0 = effectiveRate * postSessions;
  const kTotal = postSessions / dispersion;
  if (!Number.isFinite(kTotal) || kTotal > 1e12) {
    return computePoissonMixtureEValue(observedCount, postSessions, baselineRate, baselineSessions);
  }
  let sum = 0;
  for (const [r, w] of POISSON_E_MIXTURE) {
    const logRatio = Math.log((kTotal + mu0) / (kTotal + r * mu0));
    const logLr = observedCount * Math.log(r) + (observedCount + kTotal) * logRatio;
    sum += w * Math.exp(Math.min(MAX_LOG_E_VALUE, logLr));
  }
  return Number.isFinite(sum) ? Math.min(MAX_E_VALUE, Math.max(0, sum)) : MAX_E_VALUE;
}

/**
 * Anytime-valid stopped e-BH multiple-testing procedure at FDR level `alpha` (default 0.05).
 * Rejects the largest prefix k* with e_(k*) >= K / (alpha * k*).
 */
export function applyStoppedEBH(
  hypotheses: ReadonlyArray<{ id: string; eValue: number }>,
  alpha = 0.05,
): { rejectedIds: string[]; effectiveThreshold: number } {
  const safeAlpha = Number.isFinite(alpha) && alpha > 0 && alpha <= 1 ? alpha : 0.05;
  const kTotal = hypotheses.length;
  if (kTotal === 0) {
    return { rejectedIds: [], effectiveThreshold: 1 / safeAlpha };
  }
  const ranked = hypotheses
    .map((h, idx) => ({
      id: h.id,
      e: Number.isFinite(h.eValue) && h.eValue > 0 ? Math.min(MAX_E_VALUE, h.eValue) : 0,
      idx,
    }))
    .sort((a, b) => b.e - a.e || a.idx - b.idx);
  let kStar = 0;
  for (let k = kTotal; k >= 1; k--) {
    if (ranked[k - 1].e >= kTotal / (safeAlpha * k)) {
      kStar = k;
      break;
    }
  }
  const effectiveThreshold = kStar > 0 ? kTotal / (safeAlpha * kStar) : kTotal / safeAlpha;
  return {
    rejectedIds: ranked.slice(0, kStar).map((h) => h.id),
    effectiveThreshold,
  };
}

function getOwnFiniteNonNeg(map: Record<string, number>, key: string): number {
  if (UNSAFE_PROTO_KEYS.has(key) || !Object.prototype.hasOwnProperty.call(map, key)) return 0;
  const raw = map[key];
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

export interface RegressionStepOptions {
  postApplySessions?: number;
  minSessions?: number;
  baselineSessions?: number;
  eValueThreshold?: number;
  /** Opt-in significance level alpha in (0, 1] -> threshold 1 / alpha when eValueThreshold is omitted. */
  alpha?: number;
  /** Opt-in cross-signature catastrophic forgetting detector (default: false). */
  checkCrossSignatureForgetting?: boolean;
  /** Opt-in Negative-Binomial overdispersion phi >= 0 (0 = Poisson default). */
  dispersion?: number;
  /** Opt-in count of active hypotheses K >= 1 for multiplicity threshold scaling (default: 1). */
  activeHypotheses?: number;
}

export function evaluateRegressionStep(
  record: AppliedRefinementRecord,
  currentFriction: number,
  maxConsecutive = 2,
  currentSignatureFrictions?: Record<string, number>,
  opts?: RegressionStepOptions,
): {
  next: AppliedRefinementRecord;
  shouldRollback: boolean;
  regressed: boolean;
  eValue?: number;
  forgettingSignatures?: string[];
} {
  if (record.rolledBackAt) {
    return { next: record, shouldRollback: false, regressed: false };
  }

  const baseConsecutive =
    Number.isFinite(record.consecutiveRegressions) && record.consecutiveRegressions >= 0
      ? Math.floor(record.consecutiveRegressions)
      : 0;
  const safeMaxConsecutive = Number.isFinite(maxConsecutive) ? Math.max(1, Math.floor(maxConsecutive)) : 2;

  // Always-Valid sequential falsification mode when post-apply sample metadata is provided.
  if (opts !== undefined) {
    if (!Number.isFinite(currentFriction)) {
      return { next: record, shouldRollback: false, regressed: false, eValue: 1 };
    }
    const safeFriction = currentFriction >= 0 ? currentFriction : 0;
    const minSessions = Number.isFinite(opts.minSessions) ? Math.max(1, Math.floor(opts.minSessions!)) : 3;
    const postSessions =
      Number.isFinite(opts.postApplySessions) && opts.postApplySessions! >= 0
        ? Math.floor(opts.postApplySessions!)
        : 0;
    if (postSessions < minSessions) {
      return { next: record, shouldRollback: false, regressed: false, eValue: 1 };
    }
    const rawBaseSessions = opts.baselineSessions ?? record.baselineSessionCount ?? 1;
    const baseSessions = Number.isFinite(rawBaseSessions) ? Math.max(1, Math.floor(rawBaseSessions)) : 1;
    const rawBaseRate = record.baselineFrictionRate ?? record.baselineFriction / baseSessions;
    const baseRate = Number.isFinite(rawBaseRate) && rawBaseRate >= 0 ? rawBaseRate : 0;
    const curRate = safeFriction / Math.max(1, postSessions);
    const dispersion =
      opts.dispersion !== undefined && Number.isFinite(opts.dispersion) && opts.dispersion > 0 ? opts.dispersion : 0;
    const activeHypotheses =
      opts.activeHypotheses !== undefined && Number.isFinite(opts.activeHypotheses) && opts.activeHypotheses > 1
        ? Math.floor(opts.activeHypotheses)
        : 1;
    const baseThreshold = Number.isFinite(opts.eValueThreshold)
      ? Math.max(1, opts.eValueThreshold!)
      : opts.alpha !== undefined && Number.isFinite(opts.alpha) && opts.alpha > 0 && opts.alpha <= 1
        ? Math.max(1, 1 / opts.alpha)
        : 2.0;
    const eValueThreshold = baseThreshold * activeHypotheses;
    const computeE = (obs: number, rate: number): number =>
      dispersion > 0
        ? computeOverdispersedEValue(obs, postSessions, rate, baseSessions, dispersion)
        : computePoissonMixtureEValue(obs, postSessions, rate, baseSessions);

    let targetRegressed = false;
    const predicted = record.aheManifest?.predictedFixes ?? [];
    if (currentSignatureFrictions && record.baselineSignatureFrictions) {
      for (const sigId of predicted) {
        const baseSigRate = getOwnFiniteNonNeg(record.baselineSignatureFrictions, sigId) / baseSessions;
        const curSigCount = getOwnFiniteNonNeg(currentSignatureFrictions, sigId);
        const curSigRate = curSigCount / Math.max(1, postSessions);
        if (curSigCount >= 2 && curSigRate > baseSigRate * 1.1) {
          targetRegressed = true;
          break;
        }
      }
    }

    // Opt-in cross-signature forgetting check (disabled by default to preserve unrelated-signature tolerance).
    const forgettingSignatures: string[] = [];
    if (opts.checkCrossSignatureForgetting === true && currentSignatureFrictions && record.baselineSignatureFrictions) {
      const predictedSet = new Set(predicted);
      for (const sigId of Object.keys(currentSignatureFrictions)) {
        if (UNSAFE_PROTO_KEYS.has(sigId) || predictedSet.has(sigId)) continue;
        const baseSigRate = getOwnFiniteNonNeg(record.baselineSignatureFrictions, sigId) / baseSessions;
        const curSigCount = getOwnFiniteNonNeg(currentSignatureFrictions, sigId);
        const curSigRate = curSigCount / Math.max(1, postSessions);
        if (curSigCount >= 2 && curSigRate > baseSigRate * 1.1) {
          const sigE = computeE(curSigCount, baseSigRate);
          if (sigE >= eValueThreshold) {
            forgettingSignatures.push(sigId);
          }
        }
      }
    }

    const eValue = computeE(safeFriction, baseRate);
    const forgettingRegressed = forgettingSignatures.length > 0;
    const regressed = targetRegressed || forgettingRegressed || (curRate > baseRate * 1.1 && eValue >= eValueThreshold);
    const consecutiveRegressions = regressed ? baseConsecutive + 1 : 0;
    const shouldRollback = targetRegressed || forgettingRegressed || consecutiveRegressions >= safeMaxConsecutive;
    return {
      next: { ...record, consecutiveRegressions },
      shouldRollback,
      regressed,
      eValue,
      ...(forgettingSignatures.length > 0 ? { forgettingSignatures } : {}),
    };
  }

  // Legacy synchronous count comparison preserved when sample options are omitted.
  const safeFriction = Number.isFinite(currentFriction) && currentFriction >= 0 ? currentFriction : 0;
  let targetRegressed = false;
  if (currentSignatureFrictions && record.baselineSignatureFrictions) {
    const predicted = record.aheManifest?.predictedFixes ?? [];
    for (const sigId of predicted) {
      const baseCount = getOwnFiniteNonNeg(record.baselineSignatureFrictions, sigId);
      const curCount = getOwnFiniteNonNeg(currentSignatureFrictions, sigId);
      if (curCount > baseCount) {
        targetRegressed = true;
        break;
      }
    }
  }
  const baseFriction = Number.isFinite(record.baselineFriction) && record.baselineFriction >= 0 ? record.baselineFriction : 0;
  const regressed = targetRegressed || safeFriction > baseFriction;
  const consecutiveRegressions = regressed ? baseConsecutive + 1 : 0;
  const shouldRollback = targetRegressed || consecutiveRegressions >= safeMaxConsecutive;
  return {
    next: { ...record, consecutiveRegressions },
    shouldRollback,
    regressed,
  };
}

export function rollbackRefinementFromBackup(record: AppliedRefinementRecord): {
  success: boolean;
  error?: string;
} {
  try {
    if (!record.backupPath || !record.modifiedPath) {
      return { success: false, error: "missing backupPath or modifiedPath" };
    }
    const MAX_ROLLBACK_BYTES = 4 * 1024 * 1024;
    const backupRead = readRegularTextFileDetailed(record.backupPath, MAX_ROLLBACK_BYTES);
    if (backupRead.status !== "ok") {
      return { success: false, error: `unsafe backupPath: ${record.backupPath}` };
    }
    const targetRead = readRegularTextFileDetailed(record.modifiedPath, MAX_ROLLBACK_BYTES);
    if (targetRead.status !== "ok") {
      return { success: false, error: `unsafe modifiedPath: ${record.modifiedPath}` };
    }
    if (record.appliedFileHash) {
      const currentHash = createHash("sha256").update(targetRead.text, "utf-8").digest("hex");
      if (currentHash !== record.appliedFileHash) {
        return {
          success: false,
          error: "target file was modified after refinement apply; refusing to overwrite newer edits",
        };
      }
    }
    writeFileAtomicDurable(record.modifiedPath, backupRead.text, 0o600);
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message ?? String(err) };
  }
}

export function isValidRefinementRecord(r: unknown): r is AppliedRefinementRecord {
  if (!r || typeof r !== "object" || Array.isArray(r)) return false;
  const rec = r as Record<string, unknown>;
  return (
    typeof rec.id === "string" &&
    typeof rec.modifiedPath === "string" &&
    typeof rec.backupPath === "string" &&
    typeof rec.appliedAt === "number" &&
    Number.isFinite(rec.appliedAt)
  );
}

const MAX_LEDGER_BYTES = 8 * 1024 * 1024;

function readValidatedLedgerFile(
  filePath: string,
): { status: "ok"; records: AppliedRefinementRecord[] } | { status: "symlink" } | { status: "unavailable" } {
  const res = readRegularTextFileDetailed(filePath, MAX_LEDGER_BYTES);
  if (res.status === "symlink") return { status: "symlink" };
  if (res.status !== "ok") return { status: "unavailable" };
  try {
    const parsed = JSON.parse(res.text);
    if (!Array.isArray(parsed)) return { status: "unavailable" };
    return { status: "ok", records: stripUnsafeProtoKeys(parsed).filter(isValidRefinementRecord) };
  } catch {
    return { status: "unavailable" };
  }
}

function chmodBestEffort(filePath: string, mode: number): void {
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // ignore chmod failures on filesystems without POSIX modes
  }
}

export function loadRefinementLedger(
  ledgerPath: string = defaultRefinementLedgerPath(),
): AppliedRefinementRecord[] {
  const primary = readValidatedLedgerFile(ledgerPath);
  if (primary.status === "symlink") return [];
  if (primary.status === "ok") return primary.records;
  const bak = readValidatedLedgerFile(`${ledgerPath}.bak`);
  return bak.status === "ok" ? bak.records : [];
}

export function saveRefinementLedger(
  records: AppliedRefinementRecord[],
  ledgerPath: string = defaultRefinementLedgerPath(),
): void {
  const existing = readRegularTextFileDetailed(ledgerPath, MAX_LEDGER_BYTES);
  if (existing.status === "symlink" || existing.status === "not_regular") {
    throw new Error(`refusing to write unsafe refinement ledger path: ${ledgerPath}`);
  }
  if (existing.status === "error") {
    throw new Error(`refusing to write unsafe refinement ledger path: ${ledgerPath} (${existing.message})`);
  }

  const dir = path.dirname(ledgerPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodBestEffort(dir, 0o700);

  if (existing.status === "ok") {
    try {
      const existingParsed = JSON.parse(existing.text);
      if (Array.isArray(existingParsed)) {
        const bakPath = `${ledgerPath}.bak`;
        const bakExisting = readRegularTextFileDetailed(bakPath, MAX_LEDGER_BYTES);
        if (bakExisting.status === "symlink" || bakExisting.status === "not_regular") {
          throw new Error(`refusing to write unsafe refinement ledger backup path: ${bakPath}`);
        }
        if (bakExisting.status === "error") {
          throw new Error(`refusing to write unsafe refinement ledger backup path: ${bakPath} (${bakExisting.message})`);
        }
        writeFileAtomicDurable(bakPath, existing.text, 0o600);
      }
    } catch (err: any) {
      if (err?.message?.startsWith("refusing to write unsafe refinement ledger backup path:")) {
        throw err;
      }
      // Existing primary file is corrupt or non-JSON; do not overwrite .bak with corrupt content.
    }
  }

  writeFileAtomicDurable(ledgerPath, JSON.stringify(records, null, 2) + "\n", 0o600);
}
