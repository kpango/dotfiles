/**
 * RLM REPL Context Core Library
 *
 * Implements in-memory buffer storage, 100KB threshold interception,
 * LRU eviction with recent-buffer preservation, and safe slicing/filtering.
 */

import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSolPiConfig, type SolPiConfig } from "./sol-pi-pricing-core";

// Pi's jiti rewrites only `import.meta.<prop>` for sync require() (bare `import.meta` is a SyntaxError
// there); jiti and Bun both define `__dirname`, so `import.meta.dir` is not needed.
const MODULE_DIR =
  typeof __dirname === "string" && __dirname.startsWith("/") && !__dirname.startsWith("/data:")
    ? __dirname
    : import.meta.url.startsWith("file://")
      ? path.dirname(fileURLToPath(import.meta.url))
      : path.join(os.homedir(), ".pi", "agent", "extensions", "lib");

/**
 * Decode the first `maxBytes` bytes of a UTF-8 buffer without splitting a
 * multibyte character. If `maxBytes` lands inside a character, the cut is moved
 * back to the preceding character boundary so the partial char is dropped rather
 * than decoded to a U+FFFD replacement char.
 */
export function sliceUtf8ToBytes(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (maxBytes >= buf.length) return buf.toString("utf-8");
  let cut = maxBytes;
  // UTF-8 continuation bytes are 0b10xxxxxx (0x80..0xBF). Back up while the byte
  // at the cut position is a continuation byte to land on a lead/ASCII byte.
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
  return buf.subarray(0, cut).toString("utf-8");
}

const MAX_FILTER_PATTERN_LENGTH = 512;
const MAX_REGEX_LINE_CHARS = 32_768;
const TRUNC_SUFFIX = "\n...[TRUNCATED]";
const TRUNC_SUFFIX_BYTES = Buffer.byteLength(TRUNC_SUFFIX, "utf-8");

const ANSI_OSC_RE = /\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_TWO_BYTE_RE = /\x1b[@-Z\\-_]/g;

/**
 * Strip ANSI OSC/CSI/2-byte escape sequences and collapse `\r`-overwritten spinner
 * frames on each line for human-readable previews.
 * Raw buffer bytes/content remain untouched so threshold checks and queries stay lossless.
 */
export function stripTerminalNoise(line: string): string {
  if (!line.includes("\x1b") && !line.includes("\r")) return line;
  const cleaned = line
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_TWO_BYTE_RE, "")
    .replace(/\r\n/g, "\n");
  if (!cleaned.includes("\r")) return cleaned;
  return cleaned
    .split("\n")
    .map((seg) => {
      if (!seg.includes("\r")) return seg;
      const trimmed = seg.replace(/\r+$/, "");
      const idx = trimmed.lastIndexOf("\r");
      return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
    })
    .join("\n");
}

const BRACE_QUANTIFIER_RE = /\{(\d+)(?:,(\d*))?\}/y;

export function parseRegexQuantifier(
  pattern: string,
  index: number,
): { isQuantifier: boolean; isRepeating: boolean; nextIndex: number } {
  const { isQuantifier, isRepeating, nextIndex } = parseQuantifierBounds(pattern, index);
  return { isQuantifier, isRepeating, nextIndex };
}

/** Reject nested quantifiers (e.g. `(a+)+`, `([a-z]+)*`, `(?:a?)+`) that risk catastrophic backtracking. */
export function hasNestedQuantifier(pattern: string): boolean {
  const stack: Array<{ hasQuantifier: boolean }> = [{ hasQuantifier: false }];
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      i++;
      if (i < pattern.length && pattern[i] === "^") i++;
      if (i < pattern.length && pattern[i] === "]") i++;
      while (i < pattern.length) {
        if (pattern[i] === "\\") {
          i += 2;
        } else if (pattern[i] === "]") {
          i++;
          break;
        } else {
          i++;
        }
      }
      const q = parseRegexQuantifier(pattern, i);
      if (q.isQuantifier) {
        stack[stack.length - 1].hasQuantifier = true;
        i = q.nextIndex;
      }
      continue;
    }
    if (ch === "(") {
      i++;
      if (pattern[i] === "?") {
        if (pattern.slice(i, i + 3) === "?<=" || pattern.slice(i, i + 3) === "?<!") {
          i += 3;
        } else if (pattern[i + 1] === "<") {
          const close = pattern.indexOf(">", i + 2);
          i = close !== -1 ? close + 1 : i + 2;
        } else if (pattern[i + 1] === ":" || pattern[i + 1] === "=" || pattern[i + 1] === "!") {
          i += 2;
        }
      }
      stack.push({ hasQuantifier: false });
      continue;
    }
    if (ch === ")") {
      if (stack.length > 1) {
        const closed = stack.pop()!;
        const q = parseRegexQuantifier(pattern, i + 1);
        if (q.isRepeating && closed.hasQuantifier) {
          return true;
        }
        if (q.isQuantifier || closed.hasQuantifier) {
          stack[stack.length - 1].hasQuantifier = true;
        }
        i = q.nextIndex;
      } else {
        i++;
      }
      continue;
    }
    const q = parseRegexQuantifier(pattern, i);
    if (q.isQuantifier) {
      stack[stack.length - 1].hasQuantifier = true;
      i = q.nextIndex;
      continue;
    }
    i++;
  }

  return false;
}

type CharSet = [number, number, number, number, number];
interface RegexAtom { cs: CharSet; exactChar?: number; }
interface RegexBranchState {
  atoms: RegexAtom[];
  allChars: CharSet;
  hasAtom: boolean;
  hasOverlappingAlt: boolean;
  liveUnbounded: CharSet | null;
  entryUnbounded: CharSet | null;
  entryBarrier: boolean;
}

const csEmpty = (): CharSet => [0, 0, 0, 0, 0];
const csAll = (): CharSet => [~0, ~0, ~0, ~0, 1];
const csAdd = (d: CharSet, s: CharSet): void => { for (let k = 0; k < 5; k++) d[k] |= s[k]; };
const csUnion = (a: CharSet, b: CharSet): CharSet => [a[0] | b[0], a[1] | b[1], a[2] | b[2], a[3] | b[3], a[4] | b[4]];
const csNegate = (a: CharSet): CharSet => [~a[0], ~a[1], ~a[2], ~a[3], 1];
const csOverlaps = (a: CharSet, b: CharSet): boolean => ((a[0] & b[0]) | (a[1] & b[1]) | (a[2] & b[2]) | (a[3] & b[3]) | (a[4] & b[4])) !== 0;

function csSetBit(cs: CharSet, code: number): void {
  if (code >= 0 && code < 128) cs[code >>> 5] |= 1 << (code & 31);
  else if (code >= 128) cs[4] = 1;
}

function csChar(code: number): CharSet {
  const cs = csEmpty();
  csSetBit(cs, code);
  return cs;
}

function csRange(from: number, to: number): CharSet {
  const cs = csEmpty();
  const lo = Math.max(0, Math.min(from, to));
  const hi = Math.max(from, to);
  for (let c = lo; c <= Math.min(127, hi); c++) csSetBit(cs, c);
  if (hi >= 128) cs[4] = 1;
  return cs;
}

const CS_DIGIT = csRange(48, 57);
const CS_WORD = (() => {
  const cs = csRange(48, 57);
  csAdd(cs, csRange(65, 90));
  csAdd(cs, csRange(97, 122));
  csSetBit(cs, 95);
  return cs;
})();
const CS_SPACE = (() => {
  const cs = csEmpty();
  for (const c of [9, 10, 11, 12, 13, 32]) csSetBit(cs, c);
  return cs;
})();
const CS_ANY_NON_NL = (() => {
  const cs = csAll();
  cs[0] &= ~((1 << 10) | (1 << 13));
  return cs;
})();
const ESC_CLASS: Record<string, CharSet> = {
  d: CS_DIGIT, D: csNegate(CS_DIGIT), w: CS_WORD, W: csNegate(CS_WORD), s: CS_SPACE, S: csNegate(CS_SPACE),
};
const ESC_CTRL: Record<string, number> = { n: 10, r: 13, t: 9, v: 11, f: 12, "0": 0 };

function parseQuantifierBounds(pattern: string, index: number) {
  const ch = pattern[index];
  if (ch === "*" || ch === "+" || ch === "?") {
    const nextIndex = pattern[index + 1] === "?" ? index + 2 : index + 1;
    return {
      isQuantifier: true,
      min: ch === "+" ? 1 : 0,
      isRepeating: ch !== "?",
      isUnbounded: ch !== "?",
      nextIndex,
    };
  }
  if (ch === "{") {
    BRACE_QUANTIFIER_RE.lastIndex = index;
    const m = BRACE_QUANTIFIER_RE.exec(pattern);
    if (m) {
      const min = Number.parseInt(m[1], 10);
      const hasComma = m[2] !== undefined;
      const isUnbounded = hasComma && m[2] === "";
      const max = isUnbounded ? Infinity : hasComma ? Number.parseInt(m[2], 10) : min;
      let nextIndex = index + m[0].length;
      if (pattern[nextIndex] === "?") nextIndex++;
      return { isQuantifier: true, min, isRepeating: max > 1, isUnbounded, nextIndex };
    }
  }
  return { isQuantifier: false, min: 1, isRepeating: false, isUnbounded: false, nextIndex: index };
}

function parseEscapeAtom(pattern: string, index: number, inClass: boolean): { atom?: RegexAtom; nextIndex: number; isAnchor?: boolean; isBackref?: boolean } {
  const ch = pattern[index + 1];
  if (ch === undefined) return { atom: { cs: csChar(92), exactChar: 92 }, nextIndex: index + 1 };
  if (!inClass) {
    if (ch >= "1" && ch <= "9") return { isBackref: true, nextIndex: index + 2 };
    if (ch === "k" && pattern[index + 2] === "<") return { isBackref: true, nextIndex: index + 3 };
    if (ch === "b" || ch === "B") return { isAnchor: true, nextIndex: index + 2 };
  }
  if (ESC_CLASS[ch]) return { atom: { cs: ESC_CLASS[ch] }, nextIndex: index + 2 };
  if (ESC_CTRL[ch] !== undefined) {
    const c = ESC_CTRL[ch];
    return { atom: { cs: csChar(c), exactChar: c }, nextIndex: index + 2 };
  }
  if (ch === "x" && /^[0-9a-fA-F]{2}/.test(pattern.slice(index + 2, index + 4))) {
    const c = Number.parseInt(pattern.slice(index + 2, index + 4), 16);
    return { atom: { cs: csChar(c), exactChar: c }, nextIndex: index + 4 };
  }
  if (ch === "u") {
    if (pattern[index + 2] === "{") {
      const close = pattern.indexOf("}", index + 3);
      if (close !== -1) {
        const c = Number.parseInt(pattern.slice(index + 3, close), 16);
        if (Number.isFinite(c)) return { atom: { cs: csChar(c), exactChar: c }, nextIndex: close + 1 };
      }
    } else if (/^[0-9a-fA-F]{4}/.test(pattern.slice(index + 2, index + 6))) {
      const c = Number.parseInt(pattern.slice(index + 2, index + 6), 16);
      return { atom: { cs: csChar(c), exactChar: c }, nextIndex: index + 6 };
    }
  }
  if ((ch === "p" || ch === "P") && pattern[index + 2] === "{") {
    const close = pattern.indexOf("}", index + 3);
    return { atom: { cs: csAll() }, nextIndex: close !== -1 ? close + 1 : index + 2 };
  }
  const c = ch.charCodeAt(0);
  return { atom: { cs: csChar(c), exactChar: c }, nextIndex: index + 2 };
}

function parseCharClass(pattern: string, start: number): { cs: CharSet; nextIndex: number } {
  let i = start + 1;
  const negated = i < pattern.length && pattern[i] === "^";
  if (negated) i++;
  const cs = csEmpty();
  let prevChar: number | null = null;
  let first = true;
  const readUnit = (): { ch: number | null; cs: CharSet } => {
    if (pattern[i] === "\\") {
      const esc = parseEscapeAtom(pattern, i, true);
      i = esc.nextIndex;
      return { ch: esc.atom?.exactChar ?? null, cs: esc.atom ? esc.atom.cs : csAll() };
    }
    const code = pattern.charCodeAt(i++);
    return { ch: code, cs: csChar(code) };
  };
  while (i < pattern.length) {
    if (pattern[i] === "]" && !first) { i++; break; }
    first = false;
    const isDash = pattern[i] === "-";
    const unit = readUnit();
    if (prevChar !== null && isDash && i < pattern.length && pattern[i] !== "]") {
      const end = readUnit();
      if (end.ch !== null) csAdd(cs, csRange(prevChar, end.ch));
      else { csAdd(cs, csChar(45)); csAdd(cs, end.cs); }
      prevChar = null;
    } else {
      csAdd(cs, unit.cs);
      prevChar = unit.ch;
    }
  }
  return { cs: negated ? csNegate(cs) : cs, nextIndex: i };
}

const newBranchState = (): RegexBranchState => ({
  atoms: [], allChars: csEmpty(), hasAtom: false, hasOverlappingAlt: false,
  liveUnbounded: null, entryUnbounded: null, entryBarrier: false,
});

function branchesOverlap(a: RegexBranchState, b: RegexBranchState): boolean {
  if (!a.hasAtom || !b.hasAtom) return true;
  const len = Math.min(a.atoms.length, b.atoms.length);
  for (let k = 0; k < len; k++) {
    const x = a.atoms[k];
    const y = b.atoms[k];
    if (x.exactChar !== undefined && y.exactChar !== undefined) {
      if (x.exactChar !== y.exactChar) return false;
      continue;
    }
    return csOverlaps(x.cs, y.cs);
  }
  return true;
}

function applyAtomToBranch(branch: RegexBranchState, atom: RegexAtom, q: { min: number; isUnbounded: boolean }): string | null {
  branch.hasAtom = true;
  csAdd(branch.allChars, atom.cs);
  if (branch.atoms.length < 32) branch.atoms.push(atom);
  if (q.isUnbounded) {
    if (branch.liveUnbounded !== null && csOverlaps(branch.liveUnbounded, atom.cs)) {
      return "polynomial chained unbounded quantifiers are not allowed";
    }
    if (!branch.entryBarrier && branch.entryUnbounded === null) branch.entryUnbounded = atom.cs;
    branch.liveUnbounded =
      q.min >= 1 && branch.liveUnbounded !== null && !csOverlaps(branch.liveUnbounded, atom.cs)
        ? atom.cs
        : branch.liveUnbounded
          ? csUnion(branch.liveUnbounded, atom.cs)
          : atom.cs;
  } else if (q.min >= 1 && branch.liveUnbounded !== null && !csOverlaps(branch.liveUnbounded, atom.cs)) {
    branch.liveUnbounded = null;
    branch.entryBarrier = true;
  }
  return null;
}

function analyzeRegex(pattern: string): { safe: boolean; reason?: string; requiredLiteral: string } {
  const fail = (reason: string) => ({ safe: false, reason, requiredLiteral: "" });
  if (hasNestedQuantifier(pattern)) return fail("nested quantifiers are not allowed");
  const stack: Array<{ branches: RegexBranchState[] }> = [{ branches: [newBranchState()] }];
  let bestLit = "";
  let curLit = "";
  let hasTopAlt = false;
  const flushLit = () => { if (curLit.length > bestLit.length) bestLit = curLit; curLit = ""; };
  const recordLit = (atom: RegexAtom, q: { isQuantifier: boolean; min: number }) => {
    if (stack.length !== 1) return;
    if (atom.exactChar !== undefined && atom.exactChar <= 0x10ffff) {
      const s = String.fromCodePoint(atom.exactChar);
      if (!q.isQuantifier) curLit += s;
      else if (q.min >= 1) { curLit += s; flushLit(); }
      else flushLit();
    } else flushLit();
  };

  let i = 0;
  while (i < pattern.length) {
    const frame = stack[stack.length - 1];
    const branch = frame.branches[frame.branches.length - 1];
    const ch = pattern[i];

    if (ch === "\\" || ch === "[" || ch === ".") {
      let atom: RegexAtom;
      if (ch === "\\") {
        const esc = parseEscapeAtom(pattern, i, false);
        if (esc.isBackref) return fail("backreferences are not allowed");
        i = esc.nextIndex;
        if (esc.isAnchor) { if (stack.length === 1) flushLit(); continue; }
        atom = esc.atom!;
      } else if (ch === "[") {
        const cls = parseCharClass(pattern, i);
        i = cls.nextIndex;
        atom = { cs: cls.cs };
      } else {
        i++;
        atom = { cs: CS_ANY_NON_NL };
      }
      const q = parseQuantifierBounds(pattern, i);
      i = q.nextIndex;
      recordLit(atom, q);
      const err = applyAtomToBranch(branch, atom, q);
      if (err) return fail(err);
      continue;
    }
    if (ch === "(") {
      if (stack.length === 1) flushLit();
      i++;
      if (pattern[i] === "?") {
        const p2 = pattern.slice(i, i + 3);
        if (p2 === "?<=" || p2 === "?<!" || pattern[i + 1] === "=" || pattern[i + 1] === "!") {
          return fail("lookaround assertions are not allowed");
        }
        if (pattern[i + 1] === "<") {
          const close = pattern.indexOf(">", i + 2);
          i = close !== -1 ? close + 1 : i + 2;
        } else if (pattern[i + 1] === ":") i += 2;
      }
      stack.push({ branches: [newBranchState()] });
      continue;
    }
    if (ch === "|") {
      if (stack.length === 1) hasTopAlt = true;
      frame.branches.push(newBranchState());
      i++;
      continue;
    }
    if (ch === ")") {
      if (stack.length === 1) { i++; continue; }
      const closed = stack.pop()!;
      const q = parseQuantifierBounds(pattern, i + 1);
      i = q.nextIndex;
      if (stack.length === 1) flushLit();

      let overlap = closed.branches.some((b) => b.hasOverlappingAlt);
      for (let a = 0; !overlap && a < closed.branches.length; a++) {
        for (let b = a + 1; b < closed.branches.length; b++) {
          if (branchesOverlap(closed.branches[a], closed.branches[b])) { overlap = true; break; }
        }
      }
      if (q.isRepeating && overlap) return fail("overlapping alternations in repeating groups are not allowed");

      const parent = stack[stack.length - 1].branches[stack[stack.length - 1].branches.length - 1];
      if (overlap) parent.hasOverlappingAlt = true;
      const groupAll = csEmpty();
      let groupTrailing: CharSet | null = null;
      let groupEntry: CharSet | null = null;
      let allHaveAtom = true;
      for (const b of closed.branches) {
        csAdd(groupAll, b.allChars);
        if (!b.hasAtom) allHaveAtom = false;
        if (b.liveUnbounded) groupTrailing = groupTrailing ? csUnion(groupTrailing, b.liveUnbounded) : b.liveUnbounded;
        if (b.entryUnbounded) groupEntry = groupEntry ? csUnion(groupEntry, b.entryUnbounded) : b.entryUnbounded;
      }
      if (q.isUnbounded) {
        const err = applyAtomToBranch(parent, { cs: allHaveAtom ? groupAll : csAll() }, q);
        if (err) return fail(err);
      } else {
        if (parent.liveUnbounded !== null && groupEntry !== null && csOverlaps(parent.liveUnbounded, groupEntry)) {
          return fail("polynomial chained unbounded quantifiers are not allowed");
        }
        if (allHaveAtom) {
          parent.hasAtom = true;
          csAdd(parent.allChars, groupAll);
          if (parent.atoms.length < 32) {
            if (closed.branches.length === 1 && closed.branches[0].atoms.length > 0) {
              for (const a of closed.branches[0].atoms) if (parent.atoms.length < 32) parent.atoms.push(a);
            } else parent.atoms.push({ cs: groupAll });
          }
        }
        if (q.min >= 1 && allHaveAtom && parent.liveUnbounded !== null && !csOverlaps(parent.liveUnbounded, groupAll)) {
          parent.liveUnbounded = null;
          parent.entryBarrier = true;
        }
        if (groupTrailing) parent.liveUnbounded = parent.liveUnbounded ? csUnion(parent.liveUnbounded, groupTrailing) : groupTrailing;
      }
      continue;
    }
    if (ch === "^" || ch === "$") { if (stack.length === 1) flushLit(); i++; continue; }
    const code = pattern.charCodeAt(i++);
    const q = parseQuantifierBounds(pattern, i);
    i = q.nextIndex;
    const atom: RegexAtom = { cs: csChar(code), exactChar: code };
    recordLit(atom, q);
    const err = applyAtomToBranch(branch, atom, q);
    if (err) return fail(err);
  }

  flushLit();
  return { safe: true, requiredLiteral: hasTopAlt ? "" : bestLit };
}

/**
 * Pure-TS linear-time ReDoS validator (RE2-safe subset).
 * Rejects nested quantifiers, backreferences, lookarounds, overlapping alternations in
 * repeating groups, and polynomial chained unbounded quantifiers.
 */
export function validateSafeRegex(pattern: string): { safe: boolean; reason?: string } {
  const res = analyzeRegex(pattern);
  return res.safe ? { safe: true } : { safe: false, reason: res.reason };
}

export const REPL_THRESHOLD_BYTES = 100 * 1024; // 100KB = 102,400 bytes
export const MAX_MEMORY_BUDGET_BYTES = 50 * 1024 * 1024; // 50MB
export const MIN_PRESERVED_BUFFERS = 10;

/**
 * Relationship between sol-pi ObservationPack (observationPackConfig.minBytesThreshold,
 * default 10 KiB: archive + compact replay) and this store (REPL_THRESHOLD_BYTES, 100 KiB:
 * in-memory interception). Informational only; neither threshold is changed here.
 */
export interface ObservationPackThresholds {
  packMinBytes: number;
  replInterceptBytes: number;
  /** true when ObservationPack packs outputs earlier (at a smaller size) than REPL interception. */
  packsBeforeIntercept: boolean;
}

export function getObservationPackThresholds(
  config: Pick<SolPiConfig, "observationPackConfig"> = loadSolPiConfig()
): ObservationPackThresholds {
  const packMinBytes = config.observationPackConfig.minBytesThreshold;
  return {
    packMinBytes,
    replInterceptBytes: REPL_THRESHOLD_BYTES,
    packsBeforeIntercept: packMinBytes < REPL_THRESHOLD_BYTES,
  };
}

// --------------------------------------------------------------------------
// rlm_map_reduce: bounded chunk Map-Reduce via agent/scripts/rlm/rlm-bounded.py
// --------------------------------------------------------------------------
export const RLM_MAX_DEPTH = 1;
export const RLM_MAX_ITERATIONS = 12;
const RLM_MAX_CHUNK_BYTES = 64 * 1024 * 1024; // mirrors rlm-bounded.py MAX_CHUNK_BYTES
const RLM_MAX_QUERY_BYTES = 4096;
const RLM_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
// Any line separator Python's str.splitlines() honours (the script rejects those too).
const RLM_LINE_SEP_RE = new RegExp("[\\n\\r\\v\\f\\x1c-\\x1e\\x85\\u2028\\u2029]");
/** Only these env keys may be forwarded from the caller to the script. */
const RLM_ENV_PASSTHROUGH = ["RLM_BACKEND", "RLM_CHUNK_TIMEOUT"] as const;

export interface BoundedRlmOptions {
  mode?: string;
  query: string;
  contextFile: string;
  model?: string;
  /** Must be exactly 1 (omitted = 1). */
  maxDepth?: number;
  /** 1..12 (omitted = 12). Each map iteration is one chunk, so it is passed as --max-chunks. */
  maxIterations?: number;
  chunkBytes?: number;
  ledgerDir?: string;
  dryRun?: boolean;
  scriptPath?: string;
  env?: Partial<Record<(typeof RLM_ENV_PASSTHROUGH)[number], string>>;
}

export interface BoundedRlmResult {
  ok: boolean;
  result: Record<string, any>;
  stderr: string;
}

type SpawnFn = (cmd: string, args: string[], opts: Record<string, any>) => SpawnSyncReturns<string>;

function defaultRlmScriptPath(): string {
  // lib/ -> extensions/ -> pi/ -> harnesses/ -> agent/
  return path.resolve(MODULE_DIR, "../../../../scripts/rlm/rlm-bounded.py");
}

function rlmInt(name: string, v: unknown, min: number, max: number, dflt: number): number {
  if (v === undefined) return dflt;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new Error(`rlm_map_reduce: ${name} must be an integer in ${min}..${max}, got ${String(v)}`);
  }
  return v;
}

function rlmAbsPath(name: string, v: unknown): string {
  if (typeof v !== "string" || v.length === 0 || v.includes("\0") || !path.isAbsolute(v)) {
    throw new Error(`rlm_map_reduce: ${name} must be an absolute path without NUL`);
  }
  return v;
}

/** Fail-closed: any invalid input or non-zero script exit throws. Never uses a shell. */
export function runBoundedRlmChunkQuery(
  opts: BoundedRlmOptions,
  spawn: SpawnFn = spawnSync as unknown as SpawnFn
): BoundedRlmResult {
  if (opts.mode !== undefined && opts.mode !== "rlm_map_reduce") {
    throw new Error(`rlm_map_reduce: unsupported mode '${String(opts.mode)}'`);
  }
  const maxDepth = rlmInt("maxDepth", opts.maxDepth, 1, RLM_MAX_DEPTH, RLM_MAX_DEPTH);
  const maxIterations = rlmInt("maxIterations", opts.maxIterations, 1, RLM_MAX_ITERATIONS, RLM_MAX_ITERATIONS);
  const chunkBytes = rlmInt("chunkBytes", opts.chunkBytes, 1, RLM_MAX_CHUNK_BYTES, 65536);

  const q = opts.query;
  if (typeof q !== "string" || q.length === 0 || q.includes("\0") || RLM_LINE_SEP_RE.test(q)) {
    throw new Error("rlm_map_reduce: query must be a non-empty single-line string without NUL");
  }
  if (Buffer.byteLength(q, "utf-8") > RLM_MAX_QUERY_BYTES) {
    throw new Error(`rlm_map_reduce: query exceeds ${RLM_MAX_QUERY_BYTES} bytes`);
  }
  const model = opts.model;
  if (model !== undefined && (typeof model !== "string" || !RLM_MODEL_RE.test(model))) {
    throw new Error("rlm_map_reduce: model has invalid characters");
  }
  const contextFile = rlmAbsPath("contextFile", opts.contextFile);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(contextFile);
  } catch (e: any) {
    throw new Error(`rlm_map_reduce: cannot stat contextFile: ${e.message}`);
  }
  if (!st.isFile()) throw new Error("rlm_map_reduce: contextFile must be a regular file (no symlink/dir/device)");
  const ledgerDir = opts.ledgerDir === undefined ? undefined : rlmAbsPath("ledgerDir", opts.ledgerDir);
  const script = opts.scriptPath === undefined ? defaultRlmScriptPath() : rlmAbsPath("scriptPath", opts.scriptPath);
  if (!fs.existsSync(script)) throw new Error(`rlm_map_reduce: script not found: ${script}`);

  // `--opt=value` form: a value starting with "-" can never be parsed as a separate option.
  const args = [
    "-I",
    "-B",
    script,
    `--query=${q}`,
    `--context-file=${contextFile}`,
    `--max-depth=${maxDepth}`,
    `--max-chunks=${maxIterations}`,
    `--chunk-bytes=${chunkBytes}`,
    "--json",
  ];
  if (model !== undefined) args.push(`--model=${model}`);
  if (ledgerDir !== undefined) args.push(`--ledger-dir=${ledgerDir}`);
  if (opts.dryRun) args.push("--dry-run");

  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" };
  for (const k of RLM_ENV_PASSTHROUGH) {
    const v = opts.env?.[k] ?? process.env[k];
    if (v !== undefined) env[k] = v;
  }
  const r = spawn("python3", args, {
    shell: false,
    encoding: "utf-8",
    env,
    timeout: 300_000,
    maxBuffer: 1024 * 1024,
  });
  if (r.error) throw new Error(`rlm_map_reduce: failed to run script: ${r.error.message}`);
  if (r.status !== 0) {
    throw new Error(`rlm_map_reduce: script exited ${r.status}: ${(r.stderr || "").trim()}`);
  }
  let result: Record<string, any>;
  try {
    result = JSON.parse(r.stdout || "");
  } catch {
    throw new Error("rlm_map_reduce: script output is not valid JSON");
  }
  return { ok: true, result, stderr: r.stderr || "" };
}

export interface ReplBufferEntry {
  id: string; // e.g. "repl_buf_7f8a9b1c2d3e"
  handle: string; // e.g. "#repl_buf_7f8a9b1c2d3e"
  hash: string; // e.g. "7f8a9b1c2d3e"
  sourceTool: string;
  byteLength: number;
  lineCount: number;
  preview: string;
  createdAt: number;
  lastAccessedAt: number;
  content: string;
}

export interface ReplSliceQuery {
  bufferId: string;
  startLine?: number;
  endLine?: number;
  maxBytes?: number;
}

export interface ReplFilterQuery {
  bufferId: string;
  pattern: string;
  isRegex?: boolean;
  contextLines?: number;
  maxMatches?: number;
  maxBytes?: number;
}

export interface ReplQueryResult {
  bufferId: string;
  matchedLines: number;
  totalLines: number;
  content: string;
  truncated: boolean;
  error?: string;
}

export interface ReplBufferSummary {
  bufferId: string;
  handle: string;
  sourceTool: string;
  byteLength: number;
  lineCount: number;
  preview: string;
  createdAt: number;
  lastAccessedAt: number;
}

function detachString(s: string): string {
  return s.length === 0 ? "" : Buffer.from(s, "utf-8").toString("utf-8");
}

/** Opt-in zero-allocation packed line-start offset index (exact parity with `split(/\r?\n/)`). */
export function buildLineOffsetIndex(content: string): Uint32Array {
  let cap = 64;
  let buf = new Uint32Array(cap);
  buf[0] = 0;
  let count = 1;
  let pos = 0;
  while (true) {
    const nl = content.indexOf("\n", pos);
    if (nl === -1) break;
    if (count === cap) {
      cap *= 2;
      const next = new Uint32Array(cap);
      next.set(buf);
      buf = next;
    }
    pos = nl + 1;
    buf[count++] = pos;
  }
  return count === cap ? buf : buf.slice(0, count);
}

function truncateStringToUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  let charCap = Math.min(text.length, maxBytes);
  if (charCap < text.length) {
    const last = text.charCodeAt(charCap - 1);
    if (last >= 0xd800 && last <= 0xdbff) charCap--;
  }
  return sliceUtf8ToBytes(Buffer.from(text.slice(0, charCap), "utf-8"), maxBytes);
}

function formatLinesBounded(
  count: number,
  getFormattedLine: (idx: number) => string,
  maxBytes?: number,
): { content: string; truncated: boolean } {
  const cap = maxBytes !== undefined && maxBytes > 0 ? Math.floor(maxBytes) : 0;
  if (cap === 0) {
    const parts: string[] = new Array(count);
    for (let i = 0; i < count; i++) parts[i] = getFormattedLine(i);
    return { content: parts.join("\n"), truncated: false };
  }

  const prefixCap = cap > TRUNC_SUFFIX_BYTES ? cap - TRUNC_SUFFIX_BYTES : cap;
  const parts: string[] = [];
  let usedBytes = 0;

  for (let i = 0; i < count; i++) {
    const item = getFormattedLine(i);
    const sep = parts.length > 0 ? 1 : 0;
    const itemBytes = Buffer.byteLength(item, "utf-8");
    if (usedBytes + sep + itemBytes <= cap) {
      parts.push(item);
      usedBytes += sep + itemBytes;
      continue;
    }

    let head: string;
    if (usedBytes >= prefixCap) {
      head = sliceUtf8ToBytes(Buffer.from(parts.join("\n"), "utf-8"), prefixCap);
    } else {
      const rem = prefixCap - usedBytes;
      const chunk = (sep ? "\n" : "") + item;
      head = parts.join("\n") + truncateStringToUtf8Bytes(chunk, rem);
    }
    return {
      content: cap > TRUNC_SUFFIX_BYTES ? head + TRUNC_SUFFIX : head,
      truncated: true,
    };
  }

  return { content: parts.join("\n"), truncated: false };
}

export function scanBufferMetadata(content: string): { lineCount: number; preview: string } {
  if (content === "") {
    return { lineCount: 1, preview: "" };
  }

  const previewLines: string[] = [];
  let lineCount = 0;
  let pos = 0;

  while (previewLines.length < 5) {
    const nl = content.indexOf("\n", pos);
    if (nl === -1) {
      previewLines.push(stripTerminalNoise(content.slice(pos)));
      lineCount++;
      return { lineCount, preview: detachString(previewLines.join("\n")) };
    }
    const end = nl > pos && content.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    previewLines.push(stripTerminalNoise(content.slice(pos, end)));
    lineCount++;
    pos = nl + 1;
  }

  // Account for line 6 (which may be trailing empty line if content ended at the 5th '\n')
  // and every subsequent '\n' without allocating a full split array.
  lineCount++;
  while (true) {
    const nl = content.indexOf("\n", pos);
    if (nl === -1) break;
    lineCount++;
    pos = nl + 1;
  }

  return { lineCount, preview: detachString(previewLines.join("\n")) };
}

export class ReplContextStore {
  private static readonly entryLinesCache = new WeakMap<
    ReplBufferEntry,
    { content: string; lines: string[] }
  >();

  private buffers: Map<string, ReplBufferEntry> = new Map();
  private totalBytes = 0;
  private maxMemoryBytes: number;
  private minPreservedBuffers: number;

  constructor(
    maxMemoryBytes: number = MAX_MEMORY_BUDGET_BYTES,
    minPreservedBuffers: number = MIN_PRESERVED_BUFFERS
  ) {
    this.maxMemoryBytes = maxMemoryBytes;
    this.minPreservedBuffers = minPreservedBuffers;
  }

  private getEntryLines(entry: ReplBufferEntry): string[] {
    const cached = ReplContextStore.entryLinesCache.get(entry);
    if (cached && cached.content === entry.content) {
      return cached.lines;
    }
    const lines = entry.content.split(/\r?\n/);
    ReplContextStore.entryLinesCache.set(entry, { content: entry.content, lines });
    return lines;
  }

  public normalizeBufferId(id: string): string {
    const trimmed = (id || "").trim();
    return trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  }

  private formatSummary(entry: ReplBufferEntry): string {
    return [
      `[RLM Context Intercepted: Output (${entry.byteLength.toLocaleString()} bytes, ${entry.lineCount} lines) from '${entry.sourceTool}' exceeded 100KB threshold.]`,
      `Stored in memory buffer handle: ${entry.handle}`,
      `Preview (first 5 lines):`,
      entry.preview,
      `---`,
      `To query this output without blowing token context, use tool 'repl_filter':`,
      `  - Slicing: { bufferId: "${entry.id}", queryType: "slice", startLine: 1, endLine: 50 }`,
      `  - Searching: { bufferId: "${entry.id}", queryType: "filter", pattern: "ERROR|FAIL", isRegex: true }`,
      `  - Head/Tail: { bufferId: "${entry.id}", queryType: "head"|"tail" }`,
    ].join("\n");
  }

  public store(
    content: string,
    sourceTool = "unknown"
  ): {
    intercepted: boolean;
    bufferId?: string;
    handle?: string;
    summary?: string;
    entry?: ReplBufferEntry;
  } {
    const byteLength = Buffer.byteLength(content, "utf-8");
    if (byteLength <= REPL_THRESHOLD_BYTES) {
      return { intercepted: false };
    }

    const hash = crypto.createHash("sha256").update(content).digest("hex").slice(0, 12);
    const id = `repl_buf_${hash}`;
    const handle = `#${id}`;

    const existing = this.buffers.get(id);
    if (existing && existing.content === content) {
      existing.lastAccessedAt = Date.now();
      this.buffers.delete(id);
      this.buffers.set(id, existing);
      return {
        intercepted: true,
        bufferId: existing.id,
        handle: existing.handle,
        summary: this.formatSummary(existing),
        entry: existing,
      };
    }

    // Remove any prior version of this buffer BEFORE eviction so the budget
    // check is accurate. Previously evictIfNeeded ran while totalBytes still
    // included this buffer's old size, double-counting it and needlessly
    // over-evicting OTHER buffers when a buffer is updated in place.
    if (existing) {
      this.totalBytes -= existing.byteLength;
      this.buffers.delete(id);
    }

    // Evict if necessary before adding
    this.evictIfNeeded(byteLength);

    const { lineCount, preview } = scanBufferMetadata(content);
    const now = Date.now();

    const entry: ReplBufferEntry = {
      id,
      handle,
      hash,
      sourceTool,
      byteLength,
      lineCount,
      preview,
      createdAt: now,
      lastAccessedAt: now,
      content,
    };

    this.buffers.set(id, entry);
    this.totalBytes += byteLength;

    return {
      intercepted: true,
      bufferId: id,
      handle,
      summary: this.formatSummary(entry),
      entry,
    };
  }

  public get(bufferId: string): ReplBufferEntry | undefined {
    const id = this.normalizeBufferId(bufferId);
    const entry = this.buffers.get(id);
    if (entry) {
      entry.lastAccessedAt = Date.now();
      // Promote to Map tail so insertion order tracks LRU order in O(1).
      this.buffers.delete(id);
      this.buffers.set(id, entry);
    }
    return entry;
  }

  private errResult(bufferId: string, totalLines: number, error: string): ReplQueryResult {
    return { bufferId, matchedLines: 0, totalLines, content: "", truncated: false, error };
  }

  public slice(query: ReplSliceQuery): ReplQueryResult {
    const id = this.normalizeBufferId(query.bufferId);
    const entry = this.get(id);
    if (!entry) return this.errResult(query.bufferId, 0, `Buffer '${query.bufferId}' not found or expired`);

    const totalLines = entry.lineCount;
    const startLine = query.startLine !== undefined ? query.startLine : 1;
    if (startLine > totalLines) {
      return this.errResult(entry.id, totalLines, `Requested line range out of bounds (1..${totalLines})`);
    }
    const safeStart = Math.max(1, startLine);
    const safeEnd = query.endLine !== undefined ? Math.min(query.endLine, totalLines) : totalLines;
    if (safeStart > safeEnd) {
      return this.errResult(entry.id, totalLines, `Start line (${safeStart}) cannot be greater than end line (${safeEnd})`);
    }

    const lines = this.getEntryLines(entry);
    const matchedCount = safeEnd - safeStart + 1;
    const formatted = formatLinesBounded(
      matchedCount,
      (idx) => `L${safeStart + idx}: ${lines[safeStart - 1 + idx]}`,
      query.maxBytes,
    );
    return { bufferId: entry.id, matchedLines: matchedCount, totalLines, content: formatted.content, truncated: formatted.truncated };
  }

  public filter(query: ReplFilterQuery): ReplQueryResult {
    const id = this.normalizeBufferId(query.bufferId);
    const entry = this.get(id);
    if (!entry) return this.errResult(query.bufferId, 0, `Buffer '${query.bufferId}' not found or expired`);

    const totalLines = entry.lineCount;
    if (typeof query.pattern !== "string" || query.pattern.length > MAX_FILTER_PATTERN_LENGTH) {
      return this.errResult(entry.id, totalLines, `Filter pattern exceeds maximum length of ${MAX_FILTER_PATTERN_LENGTH} characters`);
    }

    const contextLines = Math.max(0, Math.floor(query.contextLines || 0));
    const maxMatches = query.maxMatches || 200;
    let matcher: (line: string) => boolean;

    if (query.isRegex) {
      const analysis = analyzeRegex(query.pattern);
      if (!analysis.safe) {
        return this.errResult(entry.id, totalLines, `Unsafe regular expression pattern: ${analysis.reason ?? "pattern rejected"}`);
      }
      try {
        const re = new RegExp(query.pattern);
        const requiredLiteral = analysis.requiredLiteral;
        matcher = (line: string) => {
          const candidate = line.length > MAX_REGEX_LINE_CHARS ? line.slice(0, MAX_REGEX_LINE_CHARS) : line;
          if (requiredLiteral && candidate.indexOf(requiredLiteral) === -1) return false;
          return re.test(candidate);
        };
      } catch (err: any) {
        return this.errResult(entry.id, totalLines, `Invalid regular expression pattern: ${err.message}`);
      }
    } else {
      const lower = query.pattern.toLowerCase();
      matcher = (line: string) => line.toLowerCase().includes(lower);
    }

    const lines = this.getEntryLines(entry);
    const matchedIndices: number[] = [];
    let rawMatchCount = 0;
    let nextLine = 0;

    for (let i = 0; i < lines.length; i++) {
      if (matcher(lines[i])) {
        rawMatchCount++;
        const from = Math.max(nextLine, i - contextLines);
        const to = Math.min(lines.length - 1, i + contextLines);
        for (let c = from; c <= to; c++) matchedIndices.push(c);
        if (to >= nextLine) nextLine = to + 1;
        if (rawMatchCount >= maxMatches) break;
      }
    }

    const formatted = formatLinesBounded(
      matchedIndices.length,
      (idx) => { const lineIdx = matchedIndices[idx]; return `L${lineIdx + 1}: ${lines[lineIdx]}`; },
      query.maxBytes,
    );
    return {
      bufferId: entry.id,
      matchedLines: rawMatchCount,
      totalLines,
      content: formatted.content,
      truncated: rawMatchCount >= maxMatches || formatted.truncated,
    };
  }

  public head(bufferId: string, n = 10): ReplQueryResult {
    return this.slice({ bufferId, startLine: 1, endLine: n });
  }

  public tail(bufferId: string, n = 10): ReplQueryResult {
    const id = this.normalizeBufferId(bufferId);
    const entry = this.get(id);
    if (!entry) return this.errResult(bufferId, 0, `Buffer '${bufferId}' not found or expired`);
    const start = Math.max(1, entry.lineCount - n + 1);
    return this.slice({ bufferId: id, startLine: start, endLine: entry.lineCount });
  }

  public summarize(bufferId: string): ReplBufferSummary | null {
    const id = this.normalizeBufferId(bufferId);
    const entry = this.get(id);
    if (!entry) return null;

    return {
      bufferId: entry.id,
      handle: entry.handle,
      sourceTool: entry.sourceTool,
      byteLength: entry.byteLength,
      lineCount: entry.lineCount,
      preview: entry.preview,
      createdAt: entry.createdAt,
      lastAccessedAt: entry.lastAccessedAt,
    };
  }

  public list(): ReplBufferSummary[] {
    return Array.from(this.buffers.values()).map((e) => ({
      bufferId: e.id,
      handle: e.handle,
      sourceTool: e.sourceTool,
      byteLength: e.byteLength,
      lineCount: e.lineCount,
      preview: e.preview,
      createdAt: e.createdAt,
      lastAccessedAt: e.lastAccessedAt,
    }));
  }

  public clear(): void {
    this.buffers.clear();
    this.totalBytes = 0;
  }

  public delete(bufferId: string): boolean {
    const id = this.normalizeBufferId(bufferId);
    const entry = this.buffers.get(id);
    if (entry) {
      this.totalBytes -= entry.byteLength;
      return this.buffers.delete(id);
    }
    return false;
  }

  public getTotalBytes(): number {
    return this.totalBytes;
  }

  public getBufferCount(): number {
    return this.buffers.size;
  }

  private evictIfNeeded(neededBytes: number): void {
    if (this.totalBytes + neededBytes <= this.maxMemoryBytes) {
      return;
    }

    // Map insertion/promotion order keeps oldest entries at the front: evict in O(k) without sorting.
    for (const [id, oldest] of this.buffers) {
      if (this.totalBytes + neededBytes <= this.maxMemoryBytes) break;
      if (this.buffers.size <= this.minPreservedBuffers) break;
      this.buffers.delete(id);
      this.totalBytes -= oldest.byteLength;
    }
  }
}

// Global default singleton store for extension lifecycle
export const globalReplStore = new ReplContextStore();
