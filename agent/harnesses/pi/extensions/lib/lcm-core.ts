/**
 * Lossless Context Management (LCM) + Subtask Stack Machine Core
 *
 * - LCM (`arXiv:2605.04050`): append-only `0700`/`0600` store, `lcm-<hex>` IDs,
 *   incremental byte-offset index, byte-bounded LRU body cache, 3-level compaction.
 * - Subtask Stack Machine (`arXiv:2611.12122`): collapses popped frames only.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type LcmRecordKind = "raw" | "summary" | "condensed" | "checkpoint";

export interface LcmAppendMeta {
  kind?: LcmRecordKind;
  depth?: number;
  parentIds?: string[];
  tokenEstimate?: number;
}

export interface LcmRecord extends LcmAppendMeta {
  id: string;
  ts: string;
  label: string;
  bytes: number;
  content: string;
}

export interface LcmSearchHit {
  id: string;
  ts: string;
  label: string;
  bytes: number;
  snippet: string;
}

export interface LcmIndexEntry extends LcmAppendMeta {
  id: string;
  ts: string;
  label: string;
  bytes: number;
}

export interface LcmExpandPage {
  id: string;
  label: string;
  totalBytes: number;
  offsetBytes: number;
  nextOffsetBytes: number;
  hasMore: boolean;
  text: string;
}

export interface LcmStoreOptions {
  maxBodyCacheBytes?: number;
}

export interface EscalateCompactOptions {
  level2Mode?: "leading" | "head-tail";
}

interface LcmOffsetMeta extends LcmIndexEntry {
  offset: number;
  length: number;
}

const DEFAULT_BODY_CACHE_BYTES = 4 * 1024 * 1024;
const INDEX_CHUNK_BYTES = 64 * 1024;
const MAX_TRIGRAMS_PER_RECORD = 4096;
const MAX_TRIGRAM_INDEX_CHARS = 65_536;
const O_CLOEXEC = (fs.constants as Record<string, number>).O_CLOEXEC ?? 0;
const VALID_KINDS = new Set(["raw", "summary", "condensed", "checkpoint"]);

function pickDagMeta(src?: LcmAppendMeta): LcmAppendMeta {
  if (!src) return {};
  const out: LcmAppendMeta = {};
  if (typeof src.kind === "string" && VALID_KINDS.has(src.kind)) out.kind = src.kind as LcmRecordKind;
  if (typeof src.depth === "number" && Number.isFinite(src.depth) && src.depth >= 0) out.depth = Math.floor(src.depth);
  if (Array.isArray(src.parentIds)) {
    const ids = src.parentIds.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
    if (ids.length > 0) out.parentIds = ids;
  }
  if (typeof src.tokenEstimate === "number" && Number.isFinite(src.tokenEstimate) && src.tokenEstimate >= 0) {
    out.tokenEstimate = Math.floor(src.tokenEstimate);
  }
  return out;
}

function cloneRecord(rec: LcmRecord): LcmRecord {
  return rec.parentIds ? { ...rec, parentIds: [...rec.parentIds] } : { ...rec };
}

export function utf8SafeTruncate(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || !input) return "";
  const buf = Buffer.from(input, "utf-8");
  if (buf.length <= maxBytes) return input;
  let end = maxBytes;
  // Back off from UTF-8 continuation bytes (10xxxxxx = 0x80..0xbf) to stay on a codepoint boundary.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf-8");
}

export class ImmutableLcmStore {
  readonly rootDir: string;
  readonly storeDir: string;
  readonly storeFile: string;
  private indexEntries: LcmOffsetMeta[] = [];
  private indexById = new Map<string, LcmOffsetMeta>();
  private childrenByParent = new Map<string, LcmOffsetMeta[]>();
  private trigramPostings = new Map<string, number[]>();
  private unindexedIndices = new Set<number>();
  private bodyCache = new Map<string, { record: LcmRecord; bytes: number }>();
  private bodyCacheBytes = 0;
  private readonly maxBodyCacheBytes: number;
  private cachedIno = -1;
  private cachedMtimeMs = -1;
  private cachedSize = -1;
  private indexedOffset = 0;
  private trailingUnterminated = false;

  constructor(
    sessionId = "default",
    rootDir: string = path.join(os.homedir(), ".pi", "agent", "lcm"),
    opts?: LcmStoreOptions,
  ) {
    const safeSession = sessionId.replace(/[^A-Za-z0-9._-]+/g, "_") || "default";
    this.rootDir = path.resolve(rootDir);
    this.storeDir = path.join(this.rootDir, safeSession);
    this.storeFile = path.join(this.storeDir, "store.jsonl");
    const cap = opts?.maxBodyCacheBytes;
    this.maxBodyCacheBytes =
      typeof cap === "number" && Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : DEFAULT_BODY_CACHE_BYTES;
  }

  getBodyCacheStats(): { entries: number; bytes: number; maxBytes: number } {
    return { entries: this.bodyCache.size, bytes: this.bodyCacheBytes, maxBytes: this.maxBodyCacheBytes };
  }

  private assertSafePath(target: string, kind: "dir" | "file"): fs.Stats | null {
    let st: fs.Stats;
    try { st = fs.lstatSync(target); } catch (err: any) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
    if (st.isSymbolicLink() || !(kind === "dir" ? st.isDirectory() : st.isFile())) {
      throw new Error(`ImmutableLcmStore: unsafe ${kind} path: ${target}`);
    }
    return st;
  }

  private openReadOnly(): { fd: number; st: fs.Stats } | null {
    let fd: number;
    const flags =
      fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0) |
      O_CLOEXEC;
    try { fd = fs.openSync(this.storeFile, flags); } catch (err: any) {
      if (err?.code === "ENOENT") { this.clearCache(); return null; }
      throw err;
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new Error(`ImmutableLcmStore: unsafe store file: ${this.storeFile}`);
      return { fd, st };
    } catch (err) {
      fs.closeSync(fd);
      throw err;
    }
  }

  private clearCache(): void {
    this.indexEntries = [];
    this.indexById.clear();
    this.childrenByParent.clear();
    this.trigramPostings.clear();
    this.unindexedIndices.clear();
    this.bodyCache.clear();
    this.bodyCacheBytes = 0;
    this.cachedIno = -1;
    this.cachedMtimeMs = -1;
    this.cachedSize = -1;
    this.indexedOffset = 0;
    this.trailingUnterminated = false;
  }

  private toIndexEntry(meta: LcmOffsetMeta): LcmIndexEntry {
    const { offset: _o, length: _l, ...e } = meta;
    return e.parentIds ? { ...e, parentIds: [...e.parentIds] } : e;
  }

  private linkChildren(meta: LcmOffsetMeta): void {
    if (!meta.parentIds || meta.parentIds.length === 0) return;
    const seen = new Set<string>();
    for (const pid of meta.parentIds) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      let list = this.childrenByParent.get(pid);
      if (!list) {
        list = [];
        this.childrenByParent.set(pid, list);
      }
      list.push(meta);
    }
  }

  private indexRecordTrigrams(entryIdx: number, label: string, content: string): void {
    const hay = `${label}\n${content}`.toLowerCase();
    if (hay.length < 3) return;
    if (hay.length > MAX_TRIGRAM_INDEX_CHARS) {
      this.unindexedIndices.add(entryIdx);
      return;
    }
    const seen = new Set<string>();
    for (let i = 0; i <= hay.length - 3; i++) {
      const gram = hay.slice(i, i + 3);
      if (seen.has(gram)) continue;
      if (seen.size >= MAX_TRIGRAMS_PER_RECORD) {
        this.unindexedIndices.add(entryIdx);
        return;
      }
      seen.add(gram);
      let list = this.trigramPostings.get(gram);
      if (!list) {
        list = [];
        this.trigramPostings.set(gram, list);
      }
      list.push(entryIdx);
    }
  }

  private getCachedBody(id: string): LcmRecord | null {
    const entry = this.bodyCache.get(id);
    if (!entry) return null;
    this.bodyCache.delete(id);
    this.bodyCache.set(id, entry);
    return entry.record;
  }

  private putCachedBody(record: LcmRecord): void {
    const prev = this.bodyCache.get(record.id);
    if (prev) {
      this.bodyCache.delete(record.id);
      this.bodyCacheBytes -= prev.bytes;
    }
    if (this.maxBodyCacheBytes <= 0) return;
    const bytes = Buffer.byteLength(record.content, "utf-8") + Buffer.byteLength(record.label, "utf-8") + 64;
    if (bytes > this.maxBodyCacheBytes) return;
    while (this.bodyCacheBytes + bytes > this.maxBodyCacheBytes) {
      const oldest = this.bodyCache.keys().next();
      if (oldest.done) break;
      const evicted = this.bodyCache.get(oldest.value);
      this.bodyCache.delete(oldest.value);
      if (evicted) this.bodyCacheBytes -= evicted.bytes;
    }
    this.bodyCache.set(record.id, { record, bytes });
    this.bodyCacheBytes += bytes;
  }

  private ensureStore(): void {
    this.assertSafePath(this.rootDir, "dir");
    this.assertSafePath(this.storeDir, "dir");
    fs.mkdirSync(this.storeDir, { recursive: true, mode: 0o700 });
    this.assertSafePath(this.storeDir, "dir");
    fs.chmodSync(this.storeDir, 0o700);
    this.assertSafePath(this.storeFile, "file");
  }

  private fsyncDirBestEffort(dirPath: string): void {
    try {
      const fd = fs.openSync(dirPath, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch {}
  }

  private indexParsedLine(lineBuf: Buffer, offset: number, length: number): boolean {
    if (length <= 0) return false;
    const lineStr = lineBuf.toString("utf-8").trim();
    if (!lineStr) return false;
    let parsed: LcmRecord;
    try { parsed = JSON.parse(lineStr) as LcmRecord; } catch { return false; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.id !== "string" || !parsed.id) {
      return false;
    }
    const meta: LcmOffsetMeta = {
      id: parsed.id,
      ts: typeof parsed.ts === "string" ? parsed.ts : "",
      label: typeof parsed.label === "string" ? parsed.label : "",
      bytes: typeof parsed.bytes === "number" ? parsed.bytes : 0,
      offset, length, ...pickDagMeta(parsed),
    };
    const entryIdx = this.indexEntries.length;
    this.indexEntries.push(meta);
    if (!this.indexById.has(meta.id)) this.indexById.set(meta.id, meta);
    this.linkChildren(meta);
    this.indexRecordTrigrams(entryIdx, meta.label, typeof parsed.content === "string" ? parsed.content : "");
    return true;
  }

  private syncIndex(): void {
    this.assertSafePath(this.rootDir, "dir");
    this.assertSafePath(this.storeDir, "dir");
    if (!this.assertSafePath(this.storeFile, "file")) {
      this.clearCache();
      return;
    }
    const opened = this.openReadOnly();
    if (!opened) return;
    const { fd, st } = opened;
    try {
      if (this.cachedIno !== -1) {
        const replaced =
          st.ino !== this.cachedIno ||
          st.size < this.indexedOffset ||
          st.size < this.cachedSize ||
          (st.size === this.cachedSize && st.mtimeMs !== this.cachedMtimeMs);
        if (replaced) this.clearCache();
        else if (st.ino === this.cachedIno && st.mtimeMs === this.cachedMtimeMs && st.size === this.cachedSize) return;
      }

      let readPos = this.indexedOffset;
      let carry: Buffer = Buffer.alloc(0);
      let carryOffset = readPos;
      let nextOffset = readPos;
      const chunk = Buffer.allocUnsafe(INDEX_CHUNK_BYTES);

      while (readPos < st.size) {
        const n = fs.readSync(fd, chunk, 0, Math.min(INDEX_CHUNK_BYTES, st.size - readPos), readPos);
        if (n <= 0) break;
        const slice = chunk.subarray(0, n);
        const buf = carry.length > 0 ? Buffer.concat([carry, slice]) : slice;
        let lineStart = 0;
        let nlIdx = buf.indexOf(0x0a, lineStart);
        while (nlIdx !== -1) {
          const lineLen = nlIdx - lineStart;
          const fileOff = carryOffset + lineStart;
          this.indexParsedLine(buf.subarray(lineStart, nlIdx), fileOff, lineLen);
          lineStart = nlIdx + 1;
          nextOffset = fileOff + lineLen + 1;
          nlIdx = buf.indexOf(0x0a, lineStart);
        }
        carryOffset += lineStart;
        carry = lineStart < buf.length ? Buffer.from(buf.subarray(lineStart)) : Buffer.alloc(0);
        readPos += n;
      }

      if (carry.length > 0 && this.indexParsedLine(carry, carryOffset, carry.length)) {
        nextOffset = carryOffset + carry.length;
      }

      this.trailingUnterminated = carry.length > 0;
      this.indexedOffset = nextOffset;
      this.cachedIno = st.ino;
      this.cachedMtimeMs = st.mtimeMs;
      this.cachedSize = st.size;
    } finally {
      fs.closeSync(fd);
    }
  }

  private readRawRecordAt(fd: number, offset: number, length: number): LcmRecord | null {
    if (length <= 0) return null;
    const buf = Buffer.allocUnsafe(length);
    let pos = 0;
    while (pos < length) {
      const n = fs.readSync(fd, buf, pos, length - pos, offset + pos);
      if (n <= 0) return null;
      pos += n;
    }
    try {
      const parsed = JSON.parse(buf.toString("utf-8")) as LcmRecord;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.id === "string" ? parsed : null;
    } catch {
      return null;
    }
  }

  private readRecordByMeta(meta: LcmOffsetMeta, sharedFd?: number): LcmRecord | null {
    const isCanonical = this.indexById.get(meta.id) === meta;
    if (isCanonical) {
      const hit = this.getCachedBody(meta.id);
      if (hit) return hit;
    }
    if (sharedFd !== undefined) {
      const rec = this.readRawRecordAt(sharedFd, meta.offset, meta.length);
      if (rec && isCanonical) this.putCachedBody(rec);
      return rec;
    }
    const opened = this.openReadOnly();
    if (!opened) return null;
    let closed = false;
    try {
      if (opened.st.ino !== this.cachedIno || opened.st.size < meta.offset + meta.length) {
        fs.closeSync(opened.fd);
        closed = true;
        this.clearCache();
        this.syncIndex();
        const fresh = this.indexById.get(meta.id);
        return fresh ? this.readRecordByMeta(fresh) : null;
      }
      const rec = this.readRawRecordAt(opened.fd, meta.offset, meta.length);
      if (rec && isCanonical) this.putCachedBody(rec);
      return rec;
    } finally {
      if (!closed) fs.closeSync(opened.fd);
    }
  }

  private forEachRecord(visit: (rec: LcmRecord) => boolean | void): void {
    this.syncIndex();
    if (this.indexEntries.length === 0) return;
    let fd: number | undefined;
    try {
      for (const meta of this.indexEntries) {
        let rec = this.indexById.get(meta.id) === meta ? this.getCachedBody(meta.id) : null;
        if (!rec) {
          if (fd === undefined) {
            const opened = this.openReadOnly();
            if (!opened) break;
            fd = opened.fd;
          }
          rec = this.readRecordByMeta(meta, fd);
        }
        if (rec && visit(rec) === false) break;
      }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  append(label: string, content: string, meta?: LcmAppendMeta): LcmRecord {
    this.ensureStore();
    this.syncIndex();
    const cleanLabel = String(label || "record").slice(0, 120);
    const body = String(content ?? "");
    const bodyBuf = Buffer.from(body, "utf-8");
    const baseId = `lcm-${createHash("sha256").update(`${cleanLabel}\n${body}`).digest("hex").slice(0, 10)}`;

    let resolvedId = baseId;
    for (let probe = 0; ; probe++) {
      resolvedId = probe === 0 ? baseId : `${baseId}-${probe}`;
      const existingMeta = this.indexById.get(resolvedId);
      if (!existingMeta) break;
      const existing = this.readRecordByMeta(existingMeta);
      if (
        existing &&
        existing.label === cleanLabel &&
        Buffer.compare(Buffer.from(existing.content, "utf-8"), bodyBuf) === 0
      ) {
        return cloneRecord(existing);
      }
    }

    const dag = pickDagMeta(meta);
    const record: LcmRecord = {
      id: resolvedId,
      ts: new Date().toISOString(),
      label: cleanLabel,
      bytes: bodyBuf.length,
      content: body,
      ...dag,
    };

    const lineBuf = Buffer.from(JSON.stringify(record) + "\n", "utf-8");
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      (fs.constants.O_NOFOLLOW ?? 0) |
      O_CLOEXEC;
    const fd = fs.openSync(this.storeFile, flags, 0o600);
    let wasNew = false;
    try {
      const before = fs.fstatSync(fd);
      if (!before.isFile()) throw new Error(`ImmutableLcmStore: unsafe store file: ${this.storeFile}`);
      fs.fchmodSync(fd, 0o600);
      wasNew = before.size === 0 && this.cachedIno === -1;
      const needsLeadingNl = before.size > 0 && this.trailingUnterminated;
      const writeBuf = needsLeadingNl ? Buffer.concat([Buffer.from("\n"), lineBuf]) : lineBuf;
      for (let w = 0; w < writeBuf.length; ) w += fs.writeSync(fd, writeBuf, w, writeBuf.length - w);
      try { fs.fsyncSync(fd); } catch {}
      const after = fs.fstatSync(fd);
      if (this.cachedIno === -1 || (before.ino === this.cachedIno && before.size === this.indexedOffset)) {
        const entryMeta: LcmOffsetMeta = {
          id: record.id, ts: record.ts, label: record.label, bytes: record.bytes,
          offset: before.size + (needsLeadingNl ? 1 : 0), length: lineBuf.length - 1, ...dag,
        };
        const entryIdx = this.indexEntries.length;
        this.indexEntries.push(entryMeta);
        if (!this.indexById.has(record.id)) this.indexById.set(record.id, entryMeta);
        this.linkChildren(entryMeta);
        this.indexRecordTrigrams(entryIdx, record.label, record.content);
        this.indexedOffset = after.size;
        this.cachedIno = after.ino;
        this.cachedMtimeMs = after.mtimeMs;
        this.cachedSize = after.size;
        this.trailingUnterminated = false;
        this.putCachedBody(record);
      } else if (before.ino !== this.cachedIno || before.size < this.indexedOffset) {
        this.clearCache();
      } else {
        this.cachedMtimeMs = -1;
        this.trailingUnterminated = false;
      }
    } finally {
      fs.closeSync(fd);
    }

    if (wasNew) this.fsyncDirBestEffort(this.storeDir);
    return cloneRecord(record);
  }

  readAll(): LcmRecord[] {
    const out: LcmRecord[] = [];
    this.forEachRecord((rec) => void out.push(cloneRecord(rec)));
    return out;
  }

  getById(id: string): LcmRecord | null {
    const target = id.trim();
    if (!target) return null;
    this.syncIndex();
    const meta = this.indexById.get(target);
    if (!meta) return null;
    const rec = this.readRecordByMeta(meta);
    return rec ? cloneRecord(rec) : null;
  }

  index(limit = 50): LcmIndexEntry[] {
    this.syncIndex();
    return this.indexEntries.slice(-Math.max(1, limit)).map((m) => this.toIndexEntry(m));
  }

  getChildren(id: string): LcmIndexEntry[] {
    const target = id.trim();
    if (!target) return [];
    this.syncIndex();
    const list = this.childrenByParent.get(target);
    return list ? list.map((m) => this.toIndexEntry(m)) : [];
  }

  getAncestors(id: string, maxDepth = 64): LcmIndexEntry[] {
    const target = id.trim();
    if (!target) return [];
    this.syncIndex();
    const root = this.indexById.get(target);
    if (!root) return [];
    const limit = typeof maxDepth === "number" && Number.isFinite(maxDepth) && maxDepth >= 0 ? Math.floor(maxDepth) : 64;
    if (limit === 0 || !root.parentIds || root.parentIds.length === 0) return [];

    const out: LcmIndexEntry[] = [];
    const visited = new Set<string>([root.id]);
    const queue: Array<{ id: string; depth: number }> = [];
    for (const pid of root.parentIds) queue.push({ id: pid, depth: 1 });

    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++];
      if (visited.has(cur.id)) continue;
      visited.add(cur.id);
      const meta = this.indexById.get(cur.id);
      if (!meta) continue;
      out.push(this.toIndexEntry(meta));
      if (cur.depth < limit && meta.parentIds) {
        for (const gp of meta.parentIds) {
          if (!visited.has(gp)) queue.push({ id: gp, depth: cur.depth + 1 });
        }
      }
    }
    return out;
  }

  private hasAncestorCycle(startId: string, reachable: Set<string>): boolean {
    const state = new Map<string, 1 | 2>(); // 1=visiting, 2=done
    const stack: Array<{ id: string; idx: number }> = [{ id: startId, idx: 0 }];
    state.set(startId, 1);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const meta = this.indexById.get(top.id);
      const parents = meta?.parentIds;
      if (!parents || top.idx >= parents.length) {
        state.set(top.id, 2);
        stack.pop();
        continue;
      }
      const nextId = parents[top.idx++];
      reachable.add(nextId);
      const st = state.get(nextId);
      if (st === 1) return true;
      if (st === 2) continue;
      state.set(nextId, 1);
      stack.push({ id: nextId, idx: 0 });
    }
    return false;
  }

  condense(parentIds: readonly string[], summary: string, label?: string): LcmRecord {
    if (!Array.isArray(parentIds) || parentIds.length === 0) {
      throw new Error("ImmutableLcmStore.condense: parentIds must be a non-empty array");
    }
    const uniqueParents: string[] = [];
    const parentSet = new Set<string>();
    for (const rawId of parentIds) {
      if (typeof rawId !== "string") {
        throw new Error("ImmutableLcmStore.condense: parentId must be a string");
      }
      const pid = rawId.trim();
      if (!pid) {
        throw new Error("ImmutableLcmStore.condense: parentId must be non-empty");
      }
      if (!parentSet.has(pid)) {
        parentSet.add(pid);
        uniqueParents.push(pid);
      }
    }
    this.syncIndex();
    let maxParentDepth = -1;
    const ancestorIds = new Set<string>(uniqueParents);
    for (const pid of uniqueParents) {
      const meta = this.indexById.get(pid);
      if (!meta) {
        throw new Error(`ImmutableLcmStore.condense: unknown parentId '${pid}'`);
      }
      const d = typeof meta.depth === "number" ? meta.depth : 0;
      if (d > maxParentDepth) maxParentDepth = d;
      if (this.hasAncestorCycle(pid, ancestorIds)) {
        throw new Error(`ImmutableLcmStore.condense: cyclic parent lineage at '${pid}'`);
      }
    }

    const depth = maxParentDepth + 1;
    const body = String(summary ?? "");
    const cleanLabel = String(label?.trim() || `condensed:d${depth}:${uniqueParents.length}`).slice(0, 120);
    const prospectiveId = `lcm-${createHash("sha256").update(`${cleanLabel}\n${body}`).digest("hex").slice(0, 10)}`;
    if (ancestorIds.has(prospectiveId)) {
      throw new Error(`ImmutableLcmStore.condense: cyclic self/ancestor reference '${prospectiveId}'`);
    }
    const tokenEstimate = Math.ceil(Buffer.byteLength(body, "utf-8") / 4);
    return this.append(cleanLabel, body, {
      kind: "condensed",
      depth,
      parentIds: uniqueParents,
      tokenEstimate,
    });
  }

  expand(id: string, offsetBytes = 0, maxBytes = 8192): LcmExpandPage | null {
    const rec = this.getById(id);
    if (!rec) return null;
    const buf = Buffer.from(rec.content, "utf-8");
    const totalBytes = buf.length;
    let start = Math.max(0, Math.min(totalBytes, Math.floor(offsetBytes)));
    while (start < totalBytes && (buf[start] & 0xc0) === 0x80) start++;
    let end = Math.min(totalBytes, start + Math.max(1, Math.floor(maxBytes)));
    while (end > start && end < totalBytes && (buf[end] & 0xc0) === 0x80) end--;
    return {
      id: rec.id,
      label: rec.label,
      totalBytes,
      offsetBytes: start,
      nextOffsetBytes: end,
      hasMore: end < totalBytes,
      text: buf.subarray(start, end).toString("utf-8"),
    };
  }

  private matchRecord(rec: LcmRecord, needle: string, hasNewline: boolean): LcmSearchHit | null {
    const labelLower = rec.label.toLowerCase();
    let idx = labelLower.indexOf(needle);
    if (idx === -1) {
      const contentLower = rec.content.toLowerCase();
      if (hasNewline) {
        const overlap = needle.length - 1;
        const windowStart = Math.max(0, labelLower.length - overlap);
        const boundaryIdx = `${labelLower.slice(windowStart)}\n${contentLower.slice(0, overlap)}`.indexOf(needle);
        if (boundaryIdx !== -1) idx = windowStart + boundaryIdx;
      }
      if (idx === -1) {
        const contentIdx = contentLower.indexOf(needle);
        if (contentIdx !== -1) idx = labelLower.length + 1 + contentIdx;
      }
    }
    if (idx === -1) return null;
    const hay = `${rec.label}\n${rec.content}`;
    const start = Math.max(0, idx - 60);
    return {
      id: rec.id,
      ts: rec.ts,
      label: rec.label,
      bytes: rec.bytes,
      snippet: hay.slice(start, start + 220).replace(/\s+/g, " ").trim(),
    };
  }

  private intersectSorted(a: readonly number[], b: readonly number[]): number[] {
    const out: number[] = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        out.push(a[i]);
        i++;
        j++;
      } else if (a[i] < b[j]) {
        i++;
      } else {
        j++;
      }
    }
    return out;
  }

  search(query: string, limit = 10): LcmSearchHit[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const maxHits = Math.max(1, limit);
    const hasNewline = needle.includes("\n");
    const hits: LcmSearchHit[] = [];

    if (needle.length < 3) {
      this.forEachRecord((rec) => {
        const hit = this.matchRecord(rec, needle, hasNewline);
        if (!hit) return;
        hits.push(hit);
        if (hits.length >= maxHits) return false;
      });
      return hits;
    }

    this.syncIndex();
    if (this.indexEntries.length === 0) return [];

    const grams = new Set<string>();
    for (let i = 0; i <= needle.length - 3; i++) grams.add(needle.slice(i, i + 3));

    const lists: number[][] = [];
    let missing = false;
    for (const g of grams) {
      const list = this.trigramPostings.get(g);
      if (!list || list.length === 0) {
        missing = true;
        break;
      }
      lists.push(list);
    }

    let matched: number[] = [];
    if (!missing && lists.length > 0) {
      lists.sort((a, b) => a.length - b.length);
      matched = lists[0];
      for (let i = 1; i < lists.length && matched.length > 0; i++) {
        matched = this.intersectSorted(matched, lists[i]);
      }
    }

    let candidates: number[];
    if (this.unindexedIndices.size === 0) {
      candidates = matched;
    } else {
      const merged = new Set<number>(matched);
      for (const idx of this.unindexedIndices) merged.add(idx);
      candidates = Array.from(merged).sort((a, b) => a - b);
    }
    if (candidates.length === 0) return [];

    let fd: number | undefined;
    try {
      for (const entryIdx of candidates) {
        const meta = this.indexEntries[entryIdx];
        if (!meta) continue;
        let rec = this.indexById.get(meta.id) === meta ? this.getCachedBody(meta.id) : null;
        if (!rec) {
          if (fd === undefined) {
            const opened = this.openReadOnly();
            if (!opened) break;
            fd = opened.fd;
          }
          rec = this.readRecordByMeta(meta, fd);
        }
        if (!rec) continue;
        const hit = this.matchRecord(rec, needle, hasNewline);
        if (!hit) continue;
        hits.push(hit);
        if (hits.length >= maxHits) break;
      }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return hits;
  }
}

const STRUCTURAL_LINE_RE =
  /^\s*(?:#{1,6}\s|[-*]\s|@@\s|\+\s|-\s)|(?:FAIL|PASS|ERROR|WARN|BLOCKED|DECIDED|[A-Za-z0-9_./-]+\.[A-Za-z0-9]+:\d+)/i;

function selectHeadTailStructural(structural: readonly string[], maxBytes: number): string[] {
  if (Buffer.byteLength(structural.join("\n"), "utf-8") <= maxBytes) return [...structural];
  const head: string[] = [];
  const tail: string[] = [];
  let lo = 0;
  let hi = structural.length - 1;
  let headDone = false;
  let tailDone = false;
  let takeHead = true;
  const fits = (h: readonly string[], t: readonly string[], gap: boolean) =>
    Buffer.byteLength((gap ? [...h, "...", ...[...t].reverse()] : [...h, ...[...t].reverse()]).join("\n"), "utf-8") <=
    maxBytes;

  while (lo <= hi && (!headDone || !tailDone)) {
    if ((takeHead && !headDone) || tailDone) {
      if (fits([...head, structural[lo]], tail, lo + 1 <= hi && tail.length > 0)) head.push(structural[lo++]);
      else headDone = true;
    } else {
      if (fits(head, [...tail, structural[hi]], lo <= hi - 1 && head.length > 0)) tail.push(structural[hi--]);
      else tailDone = true;
    }
    takeHead = !takeHead;
  }
  if (head.length === 0 && tail.length === 0) return [];
  const omitted = lo <= hi && head.length > 0 && tail.length > 0;
  return omitted ? [...head, "...", ...tail.reverse()] : [...head, ...tail.reverse()];
}

export function escalateCompact(
  text: string,
  targetBytes: number,
  pointerId?: string,
  opts?: EscalateCompactOptions,
): { level: 1 | 2 | 3; text: string } {
  const budget = Math.max(64, Math.floor(targetBytes));
  const raw = String(text ?? "");
  if (Buffer.byteLength(raw, "utf-8") <= budget) return { level: 1, text: raw };

  const structural = raw.split("\n").filter((l) => STRUCTURAL_LINE_RE.test(l));
  const suffix = pointerId ? `\n[lcm: archived verbatim at ${pointerId}]` : "\n[lcm: truncated]";
  const suffixBytes = Buffer.byteLength(suffix, "utf-8");

  if (structural.length > 0 && budget > suffixBytes) {
    const maxBytes = budget - suffixBytes;
    const kept =
      opts?.level2Mode === "head-tail"
        ? selectHeadTailStructural(structural, maxBytes)
        : (() => {
            const out: string[] = [];
            let used = 0;
            for (const line of structural) {
              const add = (out.length > 0 ? 1 : 0) + Buffer.byteLength(line, "utf-8");
              if (used + add > maxBytes) break;
              out.push(line);
              used += add;
            }
            return out;
          })();
    if (kept.length > 0) return { level: 2, text: kept.join("\n") + suffix };
  }

  return { level: 3, text: utf8SafeTruncate(raw, Math.max(0, budget - suffixBytes)).trimEnd() + suffix };
}

export interface SubtaskFrame {
  id: string;
  name: string;
  startIndex: number;
  pushedAt: string;
}

export interface CollapsedSpan {
  frameId: string;
  name: string;
  startIndex: number;
  endIndex: number;
  pointerId: string;
  pushedAt: string;
  collapsedText: string;
}

export interface ApplyCollapsedSpansOptions {
  preserveFreshTail?: number;
  enforceNoShrink?: boolean;
}

function isToolCallMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== "object") return false;
  const m = msg as Record<string, unknown>;
  if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) return true;
  if (Array.isArray(m.content)) {
    return m.content.some(
      (b: any) => b && typeof b === "object" && (b.type === "tool_use" || b.type === "toolCall" || b.type === "tool_call"),
    );
  }
  return false;
}

function isToolResultMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== "object") return false;
  const m = msg as Record<string, unknown>;
  if (m.role === "tool" || m.role === "toolResult") return true;
  if (Array.isArray(m.content)) {
    return m.content.some(
      (b: any) => b && typeof b === "object" && (b.type === "tool_result" || b.type === "toolResult"),
    );
  }
  return false;
}

function estimateMessageBytes(msg: unknown): number {
  if (typeof msg === "string") return Buffer.byteLength(msg, "utf-8");
  try {
    return Buffer.byteLength(JSON.stringify(msg) ?? "", "utf-8");
  } catch {
    return 0;
  }
}

export class SubtaskStackMachine {
  private frames: SubtaskFrame[] = [];
  private collapsedSpans: CollapsedSpan[] = [];
  private seq = 0;

  constructor(private readonly store: ImmutableLcmStore) {}

  reset(): void {
    this.frames = [];
    this.collapsedSpans = [];
    this.seq = 0;
  }

  push(name: string, startIndex: number): SubtaskFrame {
    const frame: SubtaskFrame = {
      id: `frame-${++this.seq}`,
      name: String(name || `subtask-${this.seq}`).trim(),
      startIndex: Math.max(0, Math.floor(startIndex)),
      pushedAt: new Date().toISOString(),
    };
    this.frames.push(frame);
    return frame;
  }

  pop(endIndex: number, summary: string, rawTranscript?: string, maxSummaryBytes = 2048): CollapsedSpan | null {
    const frame = this.frames.pop();
    if (!frame) return null;
    const cleanEnd = Math.max(frame.startIndex, Math.floor(endIndex));
    const archive = this.store.append(`subtask:${frame.name}`, rawTranscript || summary);
    const compacted = escalateCompact(summary, maxSummaryBytes, archive.id);
    const span: CollapsedSpan = {
      frameId: frame.id,
      name: frame.name,
      startIndex: frame.startIndex,
      endIndex: cleanEnd,
      pointerId: archive.id,
      pushedAt: frame.pushedAt,
      collapsedText: `[Subtask Popped: ${frame.name} | lcm=${archive.id} (${archive.bytes}B archived)]\n${compacted.text}`,
    };
    this.collapsedSpans = this.collapsedSpans.filter(
      (s) => s.endIndex <= span.startIndex || s.startIndex >= span.endIndex,
    );
    this.collapsedSpans.push(span);
    return span;
  }

  checkpoint(label = "subtask:checkpoint"): LcmRecord {
    const payload = JSON.stringify({ seq: this.seq, frames: this.frames, collapsedSpans: this.collapsedSpans });
    return this.store.append(label, payload, { kind: "checkpoint", depth: this.frames.length });
  }

  restoreCheckpoint(pointerId: string): boolean {
    const rec = this.store.getById(pointerId);
    if (!rec) return false;
    try {
      const p = JSON.parse(rec.content);
      if (typeof p?.seq !== "number" || !Number.isFinite(p.seq) || p.seq < 0) return false;
      if (!Array.isArray(p.frames) || !Array.isArray(p.collapsedSpans)) return false;
      const okF = p.frames.every((f: any) => f && typeof f.id === "string" && typeof f.name === "string");
      const okS = p.collapsedSpans.every((s: any) => s && typeof s.frameId === "string" && typeof s.pointerId === "string");
      if (!okF || !okS) return false;
      const nonNeg = (v: unknown) => Math.max(0, Math.floor(Number(v) || 0));
      this.seq = Math.floor(p.seq);
      this.frames = p.frames.map((f: any) => ({
        id: f.id, name: f.name, startIndex: nonNeg(f.startIndex), pushedAt: String(f.pushedAt ?? ""),
      }));
      this.collapsedSpans = p.collapsedSpans.map((s: any) => ({
        frameId: s.frameId, name: String(s.name ?? ""), startIndex: nonNeg(s.startIndex),
        endIndex: nonNeg(s.endIndex), pointerId: s.pointerId,
        pushedAt: String(s.pushedAt ?? ""), collapsedText: String(s.collapsedText ?? ""),
      }));
      return true;
    } catch {
      return false;
    }
  }

  getActiveFrames(): SubtaskFrame[] {
    return [...this.frames];
  }

  getCollapsedSpans(): CollapsedSpan[] {
    return [...this.collapsedSpans];
  }

  applyCollapsedSpans<TMessage>(
    messages: TMessage[],
    makeSummaryMessage: (span: CollapsedSpan) => TMessage,
    opts?: ApplyCollapsedSpansOptions,
  ): TMessage[] {
    if (this.collapsedSpans.length === 0 || messages.length === 0) return messages;
    const freshTail =
      typeof opts?.preserveFreshTail === "number" && Number.isFinite(opts.preserveFreshTail) && opts.preserveFreshTail > 0
        ? Math.floor(opts.preserveFreshTail)
        : 0;
    const enforceNoShrink = Boolean(opts?.enforceNoShrink);
    const collapseLimit = Math.max(0, messages.length - freshTail);
    if (collapseLimit === 0) return messages;

    const sorted = [...this.collapsedSpans].sort((a, b) => a.startIndex - b.startIndex);
    const out: TMessage[] = [];
    let cursor = 0;

    for (const span of sorted) {
      if (span.startIndex >= collapseLimit || span.endIndex <= span.startIndex) continue;
      let start = Math.max(cursor, span.startIndex);
      let end = Math.min(collapseLimit, span.endIndex);
      if (end <= start) continue;

      // Tool-pair boundary alignment: never orphan a preceding tool_use or following tool_result.
      while (start < end && isToolResultMessage(messages[start])) start++;
      if (end < messages.length && isToolResultMessage(messages[end])) {
        while (end > start && isToolResultMessage(messages[end - 1])) end--;
        if (end > start && isToolCallMessage(messages[end - 1])) end--;
      }
      if (end <= start) continue;

      const summaryMsg = makeSummaryMessage(span);
      if (enforceNoShrink) {
        let origBytes = 0;
        for (let i = start; i < end; i++) origBytes += estimateMessageBytes(messages[i]);
        if (estimateMessageBytes(summaryMsg) >= origBytes) continue;
      }

      while (cursor < start) out.push(messages[cursor++]);
      out.push(summaryMsg);
      cursor = end;
    }

    while (cursor < messages.length) out.push(messages[cursor++]);
    return out;
  }
}
