/**
 * Hashline content-hash anchored editing core (zero external dependencies).
 *
 * Assigns deterministic 4-hex-char FNV-1a tags to each line (`N#XXXX|content`)
 * and a snapshot tag `[PATH#TAG]` on read, verifying anchors and seen-lines on
 * edit while preserving fallback compatibility with standard oldText/newText edits.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomic } from "./fs-atomic";

const HASH_SUFFIX_RE = /#[0-9A-Fa-f]{4}$/;
const ANCHOR_RE = /^\s*(\d+)#([0-9a-fA-F]{4})\s*$/;
const CRLF_RE = /\r\n/g;
const FENCED_RE = /^```[^\n]*\n([\s\S]*)\n```\s*$/;
const WS_RUN_RE = /\s+/g;
const MARKDOWN_EXTS = new Set([".md", ".mdx", ".markdown", ".mdc"]);

const OPEN_READ_FLAGS =
  fs.constants.O_RDONLY |
  (fs.constants.O_NOFOLLOW ?? 0) |
  (fs.constants.O_NONBLOCK ?? 0) |
  ((fs.constants as Record<string, number>).O_CLOEXEC ?? 0);
const MAX_EDIT_FILE_BYTES = 64 * 1024 * 1024;
const READ_CHUNK_BYTES = 65_536;

function normalizeCrlf(str: string): string {
  return str.includes("\r") ? str.replace(CRLF_RE, "\n") : str;
}

function peelBom(content: string): { hasBom: boolean; body: string } {
  if (content.startsWith("\uFEFF")) {
    return { hasBom: true, body: content.slice(1) };
  }
  return { hasBom: false, body: content };
}

function isMarkdownFilePath(filePath?: string): boolean {
  if (!filePath) return false;
  const ext = path.extname(unwrapHashlinePath(filePath)).toLowerCase();
  return MARKDOWN_EXTS.has(ext);
}

interface ParsedLines {
  lines: string[];
  eols: string[];
  dominantEol: "\r\n" | "\n";
  hasTrailingNewline: boolean;
}

function parseLinesWithEols(body: string): ParsedLines {
  if (body.length === 0) {
    return { lines: [], eols: [], dominantEol: "\n", hasTrailingNewline: false };
  }
  const lines: string[] = [];
  const eols: string[] = [];
  let crlfCount = 0;
  let lfCount = 0;
  let start = 0;
  const n = body.length;
  for (let i = 0; i < n; i++) {
    if (body.charCodeAt(i) === 10) {
      if (i > start && body.charCodeAt(i - 1) === 13) {
        lines.push(body.slice(start, i - 1));
        eols.push("\r\n");
        crlfCount++;
      } else {
        lines.push(body.slice(start, i));
        eols.push("\n");
        lfCount++;
      }
      start = i + 1;
    }
  }
  const hasTrailingNewline = start === n;
  if (!hasTrailingNewline) {
    lines.push(body.slice(start));
    eols.push("");
  }
  const dominantEol: "\r\n" | "\n" = crlfCount > lfCount ? "\r\n" : "\n";
  return { lines, eols, dominantEol, hasTrailingNewline };
}

function joinLinesWithEols(lines: string[], eols: string[]): string {
  if (lines.length === 0) return "";
  const parts = new Array<string>(lines.length);
  for (let i = 0; i < lines.length; i++) {
    parts[i] = lines[i] + (eols[i] ?? "");
  }
  return parts.join("");
}

function buildNormalizedWithOffsets(body: string): { norm: string; offsets: number[] } {
  if (!body.includes("\r\n")) {
    const offsets = new Array<number>(body.length + 1);
    for (let i = 0; i <= body.length; i++) offsets[i] = i;
    return { norm: body, offsets };
  }
  const chars: string[] = [];
  const offsets: number[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) === 13 && i + 1 < body.length && body.charCodeAt(i + 1) === 10) {
      offsets.push(i);
      chars.push("\n");
      i++;
    } else {
      offsets.push(i);
      chars.push(body[i]);
    }
  }
  offsets.push(body.length);
  return { norm: chars.join(""), offsets };
}

export interface HashlineEditOp {
  anchor: string;
  end_anchor?: string;
  op?: "replace" | "insert_after" | "delete";
  content?: string;
}

export interface HashlineInput {
  path: string;
  file_tag?: string;
  edits?: HashlineEditOp[];
  oldText?: string;
  newText?: string;
  old_string?: string;
  new_string?: string;
}

export interface HashlineSessionState {
  seenLines: Map<string, Set<number>>;
  noopCounts: Map<string, number>;
  lastSuccessPayload: Map<string, { payloadKey: string; snapshot: string }>;
}

export function createHashlineState(): HashlineSessionState {
  return {
    seenLines: new Map(),
    noopCounts: new Map(),
    lastSuccessPayload: new Map(),
  };
}

/** Deterministic 16-bit FNV-1a hash formatted as 4 lowercase hex chars. */
export function lineHashTag(line: string): string {
  const len = line.length > 0 && line.charCodeAt(line.length - 1) === 13 ? line.length - 1 : line.length;
  let h = 0x811c9dc5;
  for (let i = 0; i < len; i++) {
    h ^= line.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return ((h ^ (h >>> 16)) & 0xffff).toString(16).padStart(4, "0");
}

/** Deterministic 4-hex-char snapshot tag for the full file contents. */
export function computeFileSnapshotTag(content: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < content.length; i++) {
    h ^= content.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return ((h ^ (h >>> 16)) & 0xffff).toString(16).padStart(4, "0");
}

export function unwrapHashlinePath(rawPath: string): string {
  const t = rawPath.trim();
  if (t.length >= 2 && t[0] === "[" && t[t.length - 1] === "]") {
    const inner = t.slice(1, -1);
    const m = HASH_SUFFIX_RE.exec(inner);
    return m ? inner.slice(0, m.index) : inner;
  }
  return rawPath;
}

export function parseAnchor(anchor: string): { line: number; tag: string } {
  const m = ANCHOR_RE.exec(anchor);
  if (!m) {
    throw new Error(`[E_INVALID_ANCHOR] Invalid hashline anchor "${anchor}". Expected "<line>#<4-hex>" (e.g. "12#a3f1").`);
  }
  const line = Number.parseInt(m[1], 10);
  if (line < 1) {
    throw new Error(`[E_INVALID_ANCHOR] Anchor line must be >= 1, got ${line}.`);
  }
  return { line, tag: m[2].toLowerCase() };
}

/** Normalize model dialect artifacts (CRLF, outer markdown code fences) in replacement content. */
export function normalizeEditDialect(
  raw: string,
  opts?: { filePath?: string; preserveFences?: boolean },
): string {
  let text = normalizeCrlf(raw);
  if (!opts?.preserveFences && !isMarkdownFilePath(opts?.filePath)) {
    const fenced = FENCED_RE.exec(text);
    if (fenced) {
      text = fenced[1];
    }
  }
  return text;
}

export function annotateFileWithHashlines(
  filePath: string,
  content: string,
  state?: HashlineSessionState,
  offsetLine = 1,
  opts?: { fullFileContent?: string },
): { text: string; snapshotTag: string; lineCount: number } {
  const resolved = path.resolve(unwrapHashlinePath(filePath));
  const snapshotTag = computeFileSnapshotTag(opts?.fullFileContent ?? content);
  const body = offsetLine === 1 ? peelBom(content).body : content;
  const { lines } = parseLinesWithEols(body);
  if (state) {
    let seen = state.seenLines.get(resolved);
    if (!seen) {
      seen = new Set<number>();
      state.seenLines.set(resolved, seen);
    }
    for (let i = 0; i < lines.length; i++) {
      seen.add(offsetLine + i);
    }
  }
  const out = new Array<string>(lines.length + 1);
  out[0] = `[${filePath}#${snapshotTag}]`;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out[i + 1] = `${offsetLine + i}#${lineHashTag(line)}|${line}`;
  }
  return {
    text: out.join("\n"),
    snapshotTag,
    lineCount: lines.length,
  };
}

export function aliasAnnotatedPath(
  state: HashlineSessionState,
  fromPath: string,
  toPath: string,
): void {
  const fromResolved = path.resolve(unwrapHashlinePath(fromPath));
  const toResolved = path.resolve(unwrapHashlinePath(toPath));
  if (fromResolved === toResolved) return;
  const fromSeen = state.seenLines.get(fromResolved);
  if (!fromSeen) return;
  const toSeen = state.seenLines.get(toResolved);
  if (!toSeen) {
    state.seenLines.set(toResolved, new Set<number>(fromSeen));
    return;
  }
  for (const ln of fromSeen) {
    toSeen.add(ln);
  }
}

function buildCompactDiff(
  beforeLines: string[],
  afterLines: string[],
  filePath: string,
  newTag: string,
): string {
  let prefix = 0;
  while (prefix < beforeLines.length && prefix < afterLines.length && beforeLines[prefix] === afterLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const oldChangedEnd = beforeLines.length - suffix;
  const newChangedEnd = afterLines.length - suffix;
  const ctxStart = Math.max(0, prefix - 2);
  const ctxOldEnd = Math.min(beforeLines.length, oldChangedEnd + 2);
  const ctxNewEnd = Math.min(afterLines.length, newChangedEnd + 2);

  const out: string[] = [`[${filePath}#${newTag}] @@ -${ctxStart + 1},${ctxOldEnd - ctxStart} +${ctxStart + 1},${ctxNewEnd - ctxStart} @@`];
  for (let i = ctxStart; i < prefix; i++) {
    out.push(`  ${i + 1}#${lineHashTag(afterLines[i])}|${afterLines[i]}`);
  }
  for (let i = prefix; i < oldChangedEnd; i++) {
    out.push(`- ${i + 1}#${lineHashTag(beforeLines[i])}|${beforeLines[i]}`);
  }
  for (let i = prefix; i < newChangedEnd; i++) {
    out.push(`+ ${i + 1}#${lineHashTag(afterLines[i])}|${afterLines[i]}`);
  }
  for (let i = newChangedEnd; i < ctxNewEnd; i++) {
    out.push(`  ${i + 1}#${lineHashTag(afterLines[i])}|${afterLines[i]}`);
  }
  return out.join("\n");
}

export interface HashlineApplyResult {
  nextContent: string;
  changed: boolean;
  snapshotTag: string;
  diffPreview: string;
}

export function applyEditToContent(
  filePath: string,
  currentContent: string,
  input: HashlineInput,
  state: HashlineSessionState,
  opts: { fuzzy?: FuzzyEditConfig } = {},
): HashlineApplyResult {
  const cleanPath = unwrapHashlinePath(filePath);
  const resolved = path.resolve(cleanPath);
  const currentTag = computeFileSnapshotTag(currentContent);
  const payloadKey = JSON.stringify({
    file_tag: input.file_tag,
    edits: input.edits,
    oldText: input.oldText ?? input.old_string,
    newText: input.newText ?? input.new_string,
  });

  const last = state.lastSuccessPayload.get(resolved);
  if (last && last.payloadKey === payloadKey && last.snapshot === currentTag) {
    throw new Error(`[E_DUPLICATE_EDIT] Identical edit payload already succeeded on unchanged ${cleanPath}.`);
  }

  if (input.file_tag && input.file_tag.toLowerCase() !== currentTag) {
    throw new Error(
      `[E_STALE_SNAPSHOT] Snapshot tag mismatch for ${cleanPath}: expected #${input.file_tag}, actual #${currentTag}. Re-read the file first.`,
    );
  }

  const { hasBom, body } = peelBom(currentContent);
  const { lines, eols, dominantEol } = parseLinesWithEols(body);
  const mdFile = isMarkdownFilePath(cleanPath);
  let nextLines: string[];
  let rawNextBody: string;
  const rebasedNotes: string[] = [];
  let appliedHashlineOpsAsc:
    | Array<{ startLine: number; endLine: number; op: "replace" | "insert_after" | "delete"; newCount: number }>
    | undefined;

  if (Array.isArray(input.edits) && input.edits.length > 0) {
    const seen = state.seenLines.get(resolved);
    const hunkErrors: string[] = [];
    const resolvedOps: Array<{ idx: number; startLine: number; endLine: number; op: "replace" | "insert_after" | "delete"; content: string }> = [];

    for (let idx = 0; idx < input.edits.length; idx++) {
      const op = input.edits[idx];
      try {
        const start = parseAnchor(op.anchor);
        const end = op.end_anchor ? parseAnchor(op.end_anchor) : start;
        if (end.line < start.line) {
          throw new Error(`[E_INVALID_RANGE] end_anchor line ${end.line} < anchor line ${start.line}.`);
        }
        let effectiveStart = start.line;
        let effectiveEnd = end.line;
        let didRebase = false;
        const inBounds = effectiveStart <= lines.length && effectiveEnd <= lines.length;
        const startTagNow = inBounds ? lineHashTag(lines[effectiveStart - 1]) : "";
        if (!inBounds || startTagNow !== start.tag) {
          if (!op.end_anchor) {
            const rebased = findUniqueRebasedLine(lines, start.line, start.tag);
            if (rebased !== null) {
              rebasedNotes.push(`[rebased L${start.line}->L${rebased}]`);
              effectiveStart = rebased;
              effectiveEnd = rebased;
              didRebase = true;
            } else {
              throw new Error(
                `[E_HASH_MISMATCH] Line ${start.line} tag mismatch in ${cleanPath}: expected #${start.tag}, actual #${startTagNow || "EOF"}. Re-read before editing.`,
              );
            }
          } else if (!inBounds) {
            throw new Error(`[E_LINE_OUT_OF_RANGE] Anchor line out of range (1..${lines.length}).`);
          } else {
            throw new Error(
              `[E_HASH_MISMATCH] Line ${start.line} tag mismatch in ${cleanPath}: expected #${start.tag}, actual #${startTagNow}. Re-read before editing.`,
            );
          }
        }
        if (seen) {
          if (!didRebase) {
            for (let ln = effectiveStart; ln <= effectiveEnd; ln++) {
              if (!seen.has(ln)) {
                throw new Error(`[E_UNSEEN_LINE] Line ${ln} in ${cleanPath} was not read in this session. Read it before editing.`);
              }
            }
          } else if (!seen.has(effectiveStart) && !seen.has(start.line)) {
            throw new Error(`[E_UNSEEN_LINE] Line ${start.line} in ${cleanPath} was not read in this session. Read it before editing.`);
          }
        }
        if (op.end_anchor) {
          const actualEndTag = lineHashTag(lines[effectiveEnd - 1]);
          if (actualEndTag !== end.tag) {
            throw new Error(
              `[E_HASH_MISMATCH] End line ${effectiveEnd} tag mismatch in ${cleanPath}: expected #${end.tag}, actual #${actualEndTag}. Re-read before editing.`,
            );
          }
        }
        const targetHasFence = lines.slice(effectiveStart - 1, effectiveEnd).some((l) => l.includes("```"));
        resolvedOps.push({
          idx,
          startLine: effectiveStart,
          endLine: effectiveEnd,
          op: op.op ?? "replace",
          content:
            op.content !== undefined
              ? normalizeEditDialect(op.content, { filePath: cleanPath, preserveFences: mdFile || targetHasFence })
              : "",
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        hunkErrors.push(`hunk ${idx + 1}/${input.edits.length} (${op?.anchor ?? "?"}): ${msg}`);
      }
    }

    if (hunkErrors.length === 1) {
      throw new Error(hunkErrors[0]);
    }
    if (hunkErrors.length > 1) {
      throw new Error(
        `[E_MULTI_HUNK_VALIDATION] ${hunkErrors.length}/${input.edits.length} hunks failed on ${cleanPath} (no changes applied):\n- ${hunkErrors.join("\n- ")}`,
      );
    }

    // Sort bottom-up so earlier indices stay valid and reject overlapping ranges.
    resolvedOps.sort((a, b) => b.startLine - a.startLine);
    for (let i = 1; i < resolvedOps.length; i++) {
      if (resolvedOps[i].endLine >= resolvedOps[i - 1].startLine) {
        throw new Error(
          `[E_OVERLAPPING_EDITS] Edits overlap between hunk ${resolvedOps[i].idx + 1} (L${resolvedOps[i].startLine}..L${resolvedOps[i].endLine}) and hunk ${resolvedOps[i - 1].idx + 1} (L${resolvedOps[i - 1].startLine}..L${resolvedOps[i - 1].endLine}).`,
        );
      }
    }

    nextLines = [...lines];
    const nextEols = [...eols];
    appliedHashlineOpsAsc = [];
    for (const op of resolvedOps) {
      const replacementLines = op.op === "delete" ? [] : op.content.split("\n");
      appliedHashlineOpsAsc.push({
        startLine: op.startLine,
        endLine: op.endLine,
        op: op.op,
        newCount: replacementLines.length,
      });
      if (op.op === "insert_after") {
        const anchorIdx = op.endLine - 1;
        const anchorWasLastWithoutNl = anchorIdx === nextLines.length - 1 && nextEols[anchorIdx] === "";
        if (anchorWasLastWithoutNl) {
          nextEols[anchorIdx] = dominantEol;
        }
        const insertedEols = replacementLines.map((_, i) =>
          anchorWasLastWithoutNl && i === replacementLines.length - 1 ? "" : dominantEol,
        );
        nextLines.splice(op.endLine, 0, ...replacementLines);
        nextEols.splice(op.endLine, 0, ...insertedEols);
      } else if (op.op === "delete") {
        const startIdx = op.startLine - 1;
        const count = op.endLine - op.startLine + 1;
        const removedEndEol = nextEols[op.endLine - 1];
        nextLines.splice(startIdx, count);
        nextEols.splice(startIdx, count);
        if (removedEndEol === "" && nextEols.length > 0 && startIdx === nextEols.length) {
          nextEols[nextEols.length - 1] = "";
        }
      } else {
        const startIdx = op.startLine - 1;
        const count = op.endLine - op.startLine + 1;
        const lastOrigEol = nextEols[op.endLine - 1];
        const replacementEols = replacementLines.map((_, i) =>
          i === replacementLines.length - 1 ? lastOrigEol : dominantEol,
        );
        nextLines.splice(startIdx, count, ...replacementLines);
        nextEols.splice(startIdx, count, ...replacementEols);
      }
    }
    appliedHashlineOpsAsc.reverse();
    rawNextBody = joinLinesWithEols(nextLines, nextEols);
  } else {
    const oldStr = input.oldText ?? input.old_string;
    const newStr = input.newText ?? input.new_string;
    if (typeof oldStr !== "string" || typeof newStr !== "string") {
      throw new Error("edit requires either `edits` (hashline operations) or `oldText` + `newText`.");
    }
    const preserveFences = mdFile || oldStr.includes("```");
    const normOld = normalizeEditDialect(oldStr, { filePath: cleanPath, preserveFences });
    if (normOld.length === 0) {
      throw new Error(`[E_EMPTY_OLD_TEXT] oldText must not be empty when editing ${cleanPath}.`);
    }
    const normNew = normalizeEditDialect(newStr, { filePath: cleanPath, preserveFences });
    const { norm: normCur, offsets } = buildNormalizedWithOffsets(body);
    const firstIdx = normCur.indexOf(normOld);
    if (firstIdx === -1) {
      const fuzzy = opts.fuzzy ?? resolveFuzzyEditConfig(process.env);
      if (!fuzzy.enabled) {
        throw new Error(`Could not find exact oldText in ${cleanPath}.`);
      }
      const m = findFuzzyLineWindow(lines, normOld, fuzzy.threshold);
      if (!m.ok) {
        throw new Error(`Could not find exact oldText in ${cleanPath}; fuzzy fallback rejected: ${m.reason}`);
      }
      // Splice the matched window as a character range so newText means the same as on the
      // exact path: a trailing "\n" in oldText also consumes the newline after the window
      // (oldText "x\n" + newText "\n" leaves an empty line, newText "" removes the line).
      let start = 0;
      for (let k = 0; k < m.startLine - 1; k++) start += lines[k].length + 1;
      let end = start + m.lineCount - 1;
      for (let k = m.startLine - 1; k < m.startLine - 1 + m.lineCount; k++) end += lines[k].length;
      let replacementNorm = normNew;
      if (m.trailingNewline) {
        if (end < normCur.length) end += 1;
        // Window ends at EOF: there is no newline to consume, so do not add one.
        else if (replacementNorm.endsWith("\n")) replacementNorm = replacementNorm.slice(0, -1);
      }
      const inserted = dominantEol === "\r\n" ? replacementNorm.replace(/\n/g, "\r\n") : replacementNorm;
      rawNextBody = body.slice(0, offsets[start]) + inserted + body.slice(offsets[end]);
      nextLines = parseLinesWithEols(rawNextBody).lines;
      rebasedNotes.push(`[fuzzy L${m.startLine}..L${m.startLine + m.lineCount - 1} score=${m.score.toFixed(4)}]`);
    } else {
      if (normCur.indexOf(normOld, firstIdx + 1) !== -1) {
        throw new Error(`oldText matched multiple locations in ${cleanPath}; use hashline anchors or include more context.`);
      }
      const inserted = dominantEol === "\r\n" ? normNew.replace(/\n/g, "\r\n") : normNew;
      rawNextBody = body.slice(0, offsets[firstIdx]) + inserted + body.slice(offsets[firstIdx + normOld.length]);
      nextLines = parseLinesWithEols(rawNextBody).lines;
    }
  }

  const nextContent = (hasBom ? "\uFEFF" : "") + rawNextBody;
  const changed = nextContent !== currentContent;

  if (!changed) {
    const noopKey = `${resolved}\0${payloadKey}`;
    const count = (state.noopCounts.get(noopKey) ?? 0) + 1;
    state.noopCounts.set(noopKey, count);
    if (count >= 3) {
      throw new Error(`[E_NOOP_LOOP] Aborted after ${count} identical no-op edits on ${cleanPath}.`);
    }
    return {
      nextContent,
      changed: false,
      snapshotTag: currentTag,
      diffPreview: `[${cleanPath}#${currentTag}] No changes (noop ${count}/3).`,
    };
  }

  const noopPrefix = resolved + "\0";
  for (const k of state.noopCounts.keys()) {
    if (k.startsWith(noopPrefix)) state.noopCounts.delete(k);
  }
  const nextTag = computeFileSnapshotTag(nextContent);
  state.lastSuccessPayload.set(resolved, { payloadKey, snapshot: nextTag });

  // Translate existing seen line numbers by hunk deltas and mark ONLY edited hunk ranges as seen.
  let seen = state.seenLines.get(resolved);
  if (!seen) {
    seen = new Set<number>();
    state.seenLines.set(resolved, seen);
  }
  const nextSeen = new Set<number>();
  if (appliedHashlineOpsAsc) {
    for (const ln of seen) {
      let dropped = false;
      let shift = 0;
      for (const op of appliedHashlineOpsAsc) {
        if (op.op === "insert_after") {
          if (ln > op.endLine) shift += op.newCount;
        } else if (ln >= op.startLine && ln <= op.endLine) {
          dropped = true;
          break;
        } else if (ln > op.endLine) {
          shift += op.newCount - (op.endLine - op.startLine + 1);
        }
      }
      if (!dropped) {
        const translated = ln + shift;
        if (translated >= 1 && translated <= nextLines.length) nextSeen.add(translated);
      }
    }
    let cumDelta = 0;
    for (const op of appliedHashlineOpsAsc) {
      if (op.op === "insert_after") {
        for (let i = 0; i < op.newCount; i++) {
          const pos = op.endLine + 1 + cumDelta + i;
          if (pos >= 1 && pos <= nextLines.length) nextSeen.add(pos);
        }
        cumDelta += op.newCount;
      } else if (op.op === "replace") {
        for (let i = 0; i < op.newCount; i++) {
          const pos = op.startLine + cumDelta + i;
          if (pos >= 1 && pos <= nextLines.length) nextSeen.add(pos);
        }
        cumDelta += op.newCount - (op.endLine - op.startLine + 1);
      } else {
        cumDelta -= op.endLine - op.startLine + 1;
      }
    }
  } else {
    let prefix = 0;
    while (prefix < lines.length && prefix < nextLines.length && lines[prefix] === nextLines[prefix]) {
      prefix++;
    }
    let suffix = 0;
    while (
      suffix < lines.length - prefix &&
      suffix < nextLines.length - prefix &&
      lines[lines.length - 1 - suffix] === nextLines[nextLines.length - 1 - suffix]
    ) {
      suffix++;
    }
    const oldChangedEnd = lines.length - suffix;
    const newChangedEnd = nextLines.length - suffix;
    const delta = nextLines.length - lines.length;
    for (const ln of seen) {
      if (ln <= prefix) {
        if (ln >= 1 && ln <= nextLines.length) nextSeen.add(ln);
      } else if (ln > oldChangedEnd) {
        const translated = ln + delta;
        if (translated >= 1 && translated <= nextLines.length) nextSeen.add(translated);
      }
    }
    for (let ln = prefix + 1; ln <= newChangedEnd; ln++) {
      if (ln >= 1 && ln <= nextLines.length) nextSeen.add(ln);
    }
  }
  seen.clear();
  for (const ln of nextSeen) seen.add(ln);

  const basePreview = buildCompactDiff(lines, nextLines, cleanPath, nextTag);
  return {
    nextContent,
    changed: true,
    snapshotTag: nextTag,
    diffPreview: rebasedNotes.length > 0 ? `${rebasedNotes.join(" ")} ${basePreview}` : basePreview,
  };
}

/**
 * Find a unique matching line within `+/- window` lines when a line number
 * drifted after another edit. Fails closed (returns null) if 0 or >=2 matches exist.
 */
export function findUniqueRebasedLine(
  lines: string[],
  expectedLine: number,
  expectedTag: string,
  window = 15,
): number | null {
  if (typeof expectedTag !== "string" || !Number.isFinite(expectedLine)) return null;
  const tag = expectedTag.toLowerCase();
  const safeWindow = Number.isFinite(window) ? Math.max(0, Math.floor(window)) : 15;
  const minLine = Math.max(1, expectedLine - safeWindow);
  const maxLine = Math.min(lines.length, expectedLine + safeWindow);
  const matches: number[] = [];
  for (let ln = minLine; ln <= maxLine; ln++) {
    if (lineHashTag(lines[ln - 1]) === tag) {
      matches.push(ln);
      if (matches.length > 1) return null;
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Fuzzy oldText fallback (PI_EDIT_FUZZY_MATCH / PI_EDIT_FUZZY_THRESHOLD).
 * Used only when the exact oldText match fails. Lines are compared after
 * whitespace-only normalization (trim + collapse runs) with a Levenshtein ratio
 * over every same-height line window. Qualifying windows (score >= threshold)
 * that overlap the best-scoring one are folded into it, because a multi-line
 * block shifted by a line still describes the same location. The edit is applied
 * to that best window only when its score is a unique maximum and no qualifying
 * window lies outside it; zero candidates, a tie, or a second separate location
 * fail closed (a failed edit is cheaper than a wrong one). The replacement keeps
 * exact-path semantics (see applyEditToContent). Env: PI_EDIT_FUZZY_MATCH=0
 * disables (the threshold is then not validated), PI_EDIT_FUZZY_THRESHOLD=<0.85..1>
 * overrides the threshold.
 */
export const DEFAULT_FUZZY_THRESHOLD = 0.92;
/**
 * Lowest accepted threshold. The fallback exists for whitespace/minor drift: at 0.5
 * half of the characters could differ and still be edited, and the DP band
 * (2 * (1 - threshold) * length) widens with it. 0.85 still leaves room below 0.92.
 */
export const FUZZY_MIN_THRESHOLD = 0.85;
/**
 * Upper bound on DP cells per fuzzy search, checked after every DP row; exceeding it
 * fails closed. Input bound for the O(windows * len * band) search, measured with bun on
 * synthetic input: ~4 ns/cell, so 20M cells cap one search at ~80 ms of synchronous work
 * (a 1 x 100k-char line at ~91% similarity blocked ~5.5 s before the per-row check). In a
 * 2000-line file a 20-line oldText needed ~12.5M cells and a 30-line one ~27M, so blocks
 * of tens of lines can hit the cap and fail closed; those should use hashline anchors.
 */
export const FUZZY_MAX_CELLS = 20_000_000;
const FUZZY_SCALE = 100_000;

export interface FuzzyEditConfig {
  enabled: boolean;
  threshold: number;
}

export function resolveFuzzyEditConfig(env: Record<string, string | undefined>): FuzzyEditConfig {
  const flag = (env.PI_EDIT_FUZZY_MATCH ?? "").trim().toLowerCase();
  const enabled = !["0", "false", "off", "no"].includes(flag);
  // Disabled: the threshold is never used, so an invalid value must not replace the
  // legacy exact-miss error with E_FUZZY_CONFIG.
  if (!enabled) return { enabled, threshold: DEFAULT_FUZZY_THRESHOLD };
  const raw = (env.PI_EDIT_FUZZY_THRESHOLD ?? "").trim();
  if (raw === "") return { enabled, threshold: DEFAULT_FUZZY_THRESHOLD };
  const threshold = Number(raw);
  if (!Number.isFinite(threshold) || threshold < FUZZY_MIN_THRESHOLD || threshold > 1) {
    throw new Error(
      `[E_FUZZY_CONFIG] PI_EDIT_FUZZY_THRESHOLD="${raw}" must be a number in [${FUZZY_MIN_THRESHOLD}, 1].`,
    );
  }
  return { enabled, threshold };
}

function normalizeWhitespace(line: string): string {
  return line.trim().replace(WS_RUN_RE, " ");
}

/** DP cell accounting for boundedLevenshtein; `limit` stops the DP as soon as it is exceeded. */
export interface FuzzyBudget {
  cells: number;
  limit?: number;
  exceeded?: boolean;
}

function boundedLevenshteinWithScratch(
  a: string,
  b: string,
  maxDist: number,
  prev: Int32Array,
  cur: Int32Array,
  budget?: FuzzyBudget,
): number {
  const la = a.length;
  const lb = b.length;
  const over = maxDist + 1;
  if (Math.abs(la - lb) > maxDist) return over;
  if (la === 0 || lb === 0) return Math.max(la, lb);
  for (let j = 0; j <= lb; j++) prev[j] = j <= maxDist ? j : over;
  for (let i = 1; i <= la; i++) {
    const lo = Math.max(1, i - maxDist);
    const hi = Math.min(lb, i + maxDist);
    cur[lo - 1] = lo === 1 ? Math.min(i, over) : over;
    let rowMin = cur[lo - 1];
    const ca = a.charCodeAt(i - 1);
    for (let j = lo; j <= hi; j++) {
      const sub = prev[j - 1] + (ca === b.charCodeAt(j - 1) ? 0 : 1);
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, sub, over);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (hi < lb) cur[hi + 1] = over;
    if (budget) {
      budget.cells += hi - lo + 1;
      if (budget.limit !== undefined && budget.cells > budget.limit) {
        budget.exceeded = true;
        return over;
      }
    }
    if (rowMin > maxDist) return over;
    const t = prev;
    prev = cur;
    cur = t;
  }
  return Math.min(prev[lb], over);
}

/**
 * Levenshtein distance capped at `maxDist` (returns maxDist + 1 when exceeded). Banded O(n*k).
 * With `budget.limit` set, the check runs after every DP row: once `budget.cells` exceeds it,
 * `budget.exceeded` is set and maxDist + 1 is returned immediately (one long line cannot run
 * past the cap before the caller sees it).
 */
export function boundedLevenshtein(a: string, b: string, maxDist: number, budget?: FuzzyBudget): number {
  const la = a.length;
  const lb = b.length;
  const over = maxDist + 1;
  if (Math.abs(la - lb) > maxDist) return over;
  if (la === 0 || lb === 0) return Math.max(la, lb);
  const prev = new Int32Array(lb + 1);
  const cur = new Int32Array(lb + 1);
  return boundedLevenshteinWithScratch(a, b, maxDist, prev, cur, budget);
}

export type FuzzyWindowResult =
  | { ok: true; startLine: number; lineCount: number; score: number; trailingNewline: boolean }
  | { ok: false; reason: string };

/**
 * Find the unique line window in `fileLines` whose whitespace-normalized text is
 * within `threshold` similarity of `oldText`. `startLine` is 1-based.
 */
export function findFuzzyLineWindow(fileLines: string[], oldText: string, threshold: number): FuzzyWindowResult {
  const oldLines = oldText.split("\n");
  const trailingNewline = oldLines.length > 1 && oldLines[oldLines.length - 1] === "";
  if (trailingNewline) oldLines.pop();
  const normOldLines = oldLines.map(normalizeWhitespace);
  if (normOldLines.every((l) => l.length === 0)) {
    return { ok: false, reason: "oldText is empty or whitespace-only" };
  }
  const target = normOldLines.join("\n");
  const n = oldLines.length;
  if (n > fileLines.length) return { ok: false, reason: `oldText spans ${n} lines but file has ${fileLines.length}` };
  const tol = Math.round((1 - threshold) * FUZZY_SCALE);
  // Normalize each file line once; prefix sums of the normalized lengths give every
  // window's joined length in O(1), so windows that the length gap alone rules out are
  // skipped without slice/join/DP (boundedLevenshtein would return maxDist + 1 for them).
  const normLines = fileLines.map(normalizeWhitespace);
  const prefix = new Array<number>(normLines.length + 1);
  prefix[0] = 0;
  for (let k = 0; k < normLines.length; k++) prefix[k + 1] = prefix[k] + normLines[k].length;
  const budget: FuzzyBudget = { cells: 0, limit: FUZZY_MAX_CELLS };
  const prev = new Int32Array(target.length + 1);
  const cur = new Int32Array(target.length + 1);
  const candidates: Array<{ start: number; score: number }> = [];
  for (let i = 0; i + n <= normLines.length; i++) {
    const winLen = prefix[i + n] - prefix[i] + (n - 1);
    const maxLen = Math.max(winLen, target.length);
    // Integer form of (1 - d/maxLen) >= threshold, avoiding float error at the boundary.
    const maxDist = Math.floor((maxLen * tol) / FUZZY_SCALE);
    if (Math.abs(winLen - target.length) > maxDist) continue;
    const win = normLines.slice(i, i + n).join("\n");
    const d = boundedLevenshteinWithScratch(win, target, maxDist, prev, cur, budget);
    if (budget.exceeded) {
      return { ok: false, reason: `search budget exceeded (${FUZZY_MAX_CELLS} cells); narrow oldText or use hashline anchors` };
    }
    if (d <= maxDist) candidates.push({ start: i + 1, score: 1 - d / maxLen });
  }
  if (candidates.length === 0) {
    return { ok: false, reason: `no ${n}-line window reaches similarity ${threshold}` };
  }
  // A multi-line block shifted by a line still overlaps itself and usually clears
  // the threshold too; such windows overlapping the best one describe the same
  // location. Ambiguous (fail): a tie for the best score, or any qualifying
  // window that does not overlap the best one.
  const fmt = (cs: Array<{ start: number; score: number }>) => cs.map((c) => `L${c.start}(${c.score.toFixed(4)})`).join(", ");
  const bestScore = candidates.reduce((m, c) => (c.score > m ? c.score : m), -Infinity);
  const top = candidates.filter((c) => c.score === bestScore);
  if (top.length > 1) {
    return { ok: false, reason: `ambiguous: ${top.length} windows tie at similarity ${bestScore.toFixed(4)} (${fmt(top)})` };
  }
  const best = top[0];
  const elsewhere = candidates.filter((c) => Math.abs(c.start - best.start) >= n);
  if (elsewhere.length > 0) {
    return {
      ok: false,
      reason: `ambiguous: ${elsewhere.length + 1} separate locations reach similarity ${threshold} (${fmt([best, ...elsewhere])})`,
    };
  }
  return { ok: true, startLine: best.start, lineCount: n, score: bestScore, trailingNewline };
}

export interface CasUndoEntry {
  digest: string;
  absPath: string;
  content: string;
  ts: number;
}

/** Bounded Content-Addressed Snapshot store for 0-token edit rollbacks. */
export class CasUndoStore {
  private entries: Array<{ digest: string; absPath: string; ts: number }> = [];
  private blobs = new Map<string, string>();

  public readonly maxEntries: number;

  constructor(maxEntries = 32) {
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries >= 1 ? Math.floor(maxEntries) : 32;
  }

  push(absPath: string, content: string): string {
    const resolved = path.resolve(absPath);
    const digest = createHash("sha256").update(content, "utf-8").digest("hex").slice(0, 16);
    if (Buffer.byteLength(content, "utf-8") > 1024 * 1024) return digest;
    if (!this.blobs.has(digest)) {
      this.blobs.set(digest, content);
    }
    this.entries.push({ digest, absPath: resolved, ts: Date.now() });
    while (this.entries.length > this.maxEntries) {
      const dropped = this.entries.shift();
      if (dropped && !this.entries.some((e) => e.digest === dropped.digest)) {
        this.blobs.delete(dropped.digest);
      }
    }
    return digest;
  }

  pop(absPath?: string): CasUndoEntry | null {
    if (this.entries.length === 0) return null;
    let idx = this.entries.length - 1;
    if (absPath) {
      const resolved = path.resolve(absPath);
      idx = -1;
      for (let i = this.entries.length - 1; i >= 0; i--) {
        if (this.entries[i].absPath === resolved) {
          idx = i;
          break;
        }
      }
      if (idx === -1) return null;
    }
    const [entry] = this.entries.splice(idx, 1);
    const body = this.blobs.get(entry.digest);
    if (!this.entries.some((e) => e.digest === entry.digest)) {
      this.blobs.delete(entry.digest);
    }
    if (body === undefined) return null;
    return { ...entry, content: body };
  }

  list(): Array<{ digest: string; absPath: string; ts: number }> {
    return this.entries.map(({ digest, absPath: p, ts }) => ({ digest, absPath: p, ts }));
  }
}

export interface HashlineToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: { path: string; changed: boolean; snapshotTag?: string };
  isError?: boolean;
}

interface FileCasStat {
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  size: bigint;
}

function readRegularFileNoFollow(
  absPath: string,
  cleanPath: string,
): { content: string; mode: number; stat: FileCasStat } {
  let fd: number;
  try {
    fd = fs.openSync(absPath, OPEN_READ_FLAGS);
  } catch (err: any) {
    const code = err?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(`File not found: ${cleanPath}`);
    }
    if (code === "ELOOP" || code === "EMLINK" || code === "EISDIR" || code === "ENXIO") {
      throw new Error(`Not a regular file: ${cleanPath}`);
    }
    throw err;
  }

  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      throw new Error(`Not a regular file: ${cleanPath}`);
    }
    if (st.size > BigInt(MAX_EDIT_FILE_BYTES)) {
      throw new Error(`File exceeds ${MAX_EDIT_FILE_BYTES} bytes: ${cleanPath}`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const remaining = MAX_EDIT_FILE_BYTES - total;
      const toRead = remaining > 0 ? Math.min(READ_CHUNK_BYTES, remaining + 1) : 1;
      const buf = Buffer.allocUnsafe(toRead);
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, toRead, null);
      } catch (err: any) {
        if (err?.code === "EINTR") continue;
        throw err;
      }
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_EDIT_FILE_BYTES) {
        throw new Error(`File exceeds ${MAX_EDIT_FILE_BYTES} bytes: ${cleanPath}`);
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }
    const content = (chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total)).toString("utf-8");
    return {
      content,
      mode: Number(st.mode & 0o777n),
      stat: { dev: st.dev, ino: st.ino, mtimeNs: st.mtimeNs, size: st.size },
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

function verifyFileCasUnchanged(absPath: string, cleanPath: string, expected: FileCasStat): void {
  let cur: fs.BigIntStats;
  try {
    cur = fs.lstatSync(absPath, { bigint: true });
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      throw new Error(`[E_CONCURRENT_MODIFICATION] File ${cleanPath} was removed between read and write.`);
    }
    throw err;
  }
  if (!cur.isFile()) {
    throw new Error(`Not a regular file: ${cleanPath}`);
  }
  if (
    cur.dev !== expected.dev ||
    cur.ino !== expected.ino ||
    cur.mtimeNs !== expected.mtimeNs ||
    cur.size !== expected.size
  ) {
    throw new Error(
      `[E_CONCURRENT_MODIFICATION] File ${cleanPath} changed concurrently between read and write. Re-read before editing.`,
    );
  }
}

export function executeHashlineFileEdit(
  params: HashlineInput,
  cwd: string,
  getState: () => HashlineSessionState,
  getUndoStore: () => CasUndoStore,
): HashlineToolResult {
  const cleanPath = unwrapHashlinePath(params.path);
  const absPath = path.isAbsolute(cleanPath) ? cleanPath : path.resolve(cwd, cleanPath);
  const resolved = path.resolve(absPath);
  try {
    const { content: current, mode, stat } = readRegularFileNoFollow(absPath, cleanPath);
    const state = getState();
    const res = applyEditToContent(absPath, current, params, state);
    if (res.changed) {
      try {
        verifyFileCasUnchanged(absPath, cleanPath, stat);
        writeFileAtomic(absPath, res.nextContent, { durable: true, mode, followSymlinks: false });
      } catch (writeErr) {
        state.lastSuccessPayload.delete(resolved);
        throw writeErr;
      }
      getUndoStore().push(absPath, current);
    }
    return {
      content: [{ type: "text", text: res.diffPreview }],
      details: { path: cleanPath, changed: res.changed, snapshotTag: res.snapshotTag },
    };
  } catch (err) {
    return {
      content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      details: { path: cleanPath, changed: false },
      isError: true,
    };
  }
}

export function restoreHashlineUndoEntry(entry: CasUndoEntry, state?: HashlineSessionState): void {
  let mode = 0o644;
  let fd: number | undefined;
  try {
    fd = fs.openSync(entry.absPath, OPEN_READ_FLAGS);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Not a regular file: ${entry.absPath}`);
    }
    mode = st.mode & 0o777;
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      if (err?.code === "ELOOP" || err?.code === "EMLINK" || err?.code === "EISDIR" || err?.code === "ENXIO") {
        throw new Error(`Not a regular file: ${entry.absPath}`);
      }
      throw err;
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
  writeFileAtomic(entry.absPath, entry.content, { durable: true, mode, followSymlinks: false });
  if (state) {
    const resolved = path.resolve(entry.absPath);
    state.lastSuccessPayload.delete(resolved);
    state.seenLines.delete(resolved);
    const noopPrefix = resolved + "\0";
    for (const k of state.noopCounts.keys()) {
      if (k.startsWith(noopPrefix)) state.noopCounts.delete(k);
    }
  }
}
