/**
 * Idempotent Tool Journal Core for Pi Coding Agent
 *
 * Provides DeepSeekHarness-style idempotent tool journals, deterministic SHA-256
 * key computation with canonical JSON serialization, and replay checking to
 * prevent unintended duplicate executions and side-effects.
 */

import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { boundJsonPayload } from "./bounded-payload";

export type JournalEntryStatus = "PENDING" | "COMPLETED" | "FAILED";

/**
 * 1 エントリに保存する結果の上限。大きな bash 出力をそのまま書くと
 * journal が 1 セッションで数百 MB に膨れ、初回の索引構築が秒単位になる。
 */
export const MAX_JOURNAL_RESULT_BYTES = 16 * 1024;
/** 上限を超えた結果は先頭だけ残し、replay 対象から外す。 */
export const RESULT_PREVIEW_CHARS = 2048;
/**
 * journal ファイルの上限。超えたら 1 世代だけ退避 (`<file>.1`) して作り直す。
 * 追記専用のままではファイルサイズが単調増加し、1 セッション 200MB 規模に達する。
 */
export const MAX_JOURNAL_FILE_BYTES = 64 * 1024 * 1024;

const LOCK_SLEEP_SAB = new Int32Array(new SharedArrayBuffer(4));
const JOURNAL_ARCHIVE_RE = /\.jsonl(\.\d+)?$/;
const JOURNAL_READ_CHUNK_BYTES = 64 * 1024;
const MAX_JOURNAL_LINE_BYTES = 2 * 1024 * 1024;
const MAX_JOURNAL_ERROR_CHARS = 4096;
const STALE_LOCK_MS = 5000;
const OPEN_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const OPEN_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const OPEN_CLOEXEC = (fs.constants as Record<string, number>).O_CLOEXEC ?? 0;

interface JournalLockMetadata {
  pid?: number;
  startTimeTicks?: string;
  nonce?: string;
  createdAt?: number;
}

function readLinuxProcStat(pid: number): { state: string; startTimeTicks: string } | null {
  if (process.platform !== "linux") return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const rp = raw.lastIndexOf(") ");
    if (rp === -1) return null;
    const fields = raw.slice(rp + 2).trim().split(/\s+/);
    if (fields.length < 20) return null;
    return { state: fields[0], startTimeTicks: fields[19] };
  } catch {
    return null;
  }
}

function isLockHolderAlive(pid: number, expectedStartTimeTicks?: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  let eperm = false;
  try {
    process.kill(pid, 0);
  } catch (err: any) {
    if (err?.code === "EPERM") {
      eperm = true;
    } else {
      return false;
    }
  }
  const ps = readLinuxProcStat(pid);
  if (ps) {
    if (ps.state === "Z" || ps.state === "X") return false;
    if (expectedStartTimeTicks && ps.startTimeTicks !== expectedStartTimeTicks) return false;
    return true;
  }
  if (eperm && expectedStartTimeTicks) return false;
  return true;
}

function readLockMetadata(
  lockPath: string,
): { dev: number; ino: number; mtimeMs: number; raw: string; meta: JournalLockMetadata | null } | null {
  let fd: number;
  try {
    fd = fs.openSync(lockPath, fs.constants.O_RDONLY | OPEN_NOFOLLOW | OPEN_NONBLOCK | OPEN_CLOEXEC);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const buf = Buffer.allocUnsafe(512);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const raw = n > 0 ? buf.subarray(0, n).toString("utf8").trim() : "";
    let meta: JournalLockMetadata | null = null;
    if (raw.startsWith("{")) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          meta = parsed as JournalLockMetadata;
        }
      } catch {
        meta = null;
      }
    }
    return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, raw, meta };
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors
    }
  }
}

function isJournalLockLive(lockPath: string, now = Date.now()): boolean {
  const info = readLockMetadata(lockPath);
  if (!info) return false;
  if (info.meta && typeof info.meta.pid === "number") {
    const ticks = typeof info.meta.startTimeTicks === "string" ? info.meta.startTimeTicks : undefined;
    return isLockHolderAlive(info.meta.pid, ticks);
  }
  return now >= info.mtimeMs && now - info.mtimeMs <= STALE_LOCK_MS;
}

function capErrorString(error: string): string {
  const safe = typeof error.toWellFormed === "function" ? error.toWellFormed() : error;
  if (safe.length <= MAX_JOURNAL_ERROR_CHARS) return safe;
  let end = MAX_JOURNAL_ERROR_CHARS;
  const last = safe.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return safe.slice(0, end);
}

function fsyncDirBestEffort(dir: string): void {
  let dirFd: number | undefined;
  try {
    const oDir = fs.constants.O_DIRECTORY ?? 0;
    dirFd = fs.openSync(dir, fs.constants.O_RDONLY | oDir | OPEN_CLOEXEC);
    fs.fsyncSync(dirFd);
  } catch {
    // Best-effort directory fsync
  } finally {
    if (dirFd !== undefined) {
      try {
        fs.closeSync(dirFd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

export interface SessionJournalOptions {
  maxFileBytes?: number;
  maxResultBytes?: number;
}

export interface ToolJournalEntry {
  idempotencyKey: string;
  sessionId: string;
  toolName: string;
  canonicalParamsHash: string;
  params: any;
  cwd: string;
  status: JournalEntryStatus;
  startedAt: number;
  completedAt?: number;
  exitCode?: number;
  result?: any;
  /** true のとき result は preview のみ。replay には使わない。 */
  resultTruncated?: boolean;
  error?: string;
}

export interface ReplayCheckResult {
  replayed: boolean;
  result?: any;
  entry?: ToolJournalEntry;
}

// Canonical JSON serialization is consolidated in ./canonical-json (shared with
// skill-state-core's stable value comparison). Imported for local use here and
// re-exported so existing importers of session-journal-core keep working.
import { canonicalizeJson, MAX_CANONICALIZE_DEPTH } from "./canonical-json";
export { canonicalizeJson, MAX_CANONICALIZE_DEPTH };

/**
 * Compute a deterministic SHA-256 idempotency key for a tool execution.
 * Key order in `params` is canonically sorted so semantic duplicates always match.
 */
export function computeIdempotencyKey(toolName: string, params: unknown, cwd: string): string {
  const canonicalParams = canonicalizeJson(params);
  const normalizedCwd = cwd ? path.normalize(cwd) : "";
  const payload = `${toolName}:${canonicalParams}:${normalizedCwd}`;
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/**
 * Compute SHA-256 hash of canonical params alone.
 */
export function computeParamsHash(params: unknown): string {
  return createHash("sha256").update(canonicalizeJson(params), "utf8").digest("hex");
}

/**
 * Append-only JSONL Tool Journal with replay prevention and atomic append.
 */
export class SessionJournal {
  private readonly journalFilePath: string;
  private readonly lockFilePath: string;
  private readonly maxFileBytes: number;
  private readonly maxResultBytes: number;
  // 増分インデックス: lookup のたびに JSONL 全体を読み直さないためのキャッシュ。
  private entries: ToolJournalEntry[] = [];
  private latestByKey = new Map<string, ToolJournalEntry>();
  private loadedBytes = 0;
  private loadedMtimeMs = -1;
  private loadedDev = -1;
  private loadedIno = -1;
  private lockOwner: { dev: number; ino: number; nonce: string } | null = null;

  constructor(journalFilePath: string, options: SessionJournalOptions = {}) {
    this.journalFilePath = path.resolve(journalFilePath);
    this.lockFilePath = `${this.journalFilePath}.lock`;
    this.maxFileBytes = options.maxFileBytes ?? MAX_JOURNAL_FILE_BYTES;
    this.maxResultBytes = options.maxResultBytes ?? MAX_JOURNAL_RESULT_BYTES;
    this.ensureDirectoryExists();
  }

  /**
   * 結果が上限を超える場合は preview に置き換える。
   * 切り詰めた結果は replay すると内容が欠けるため、`resultTruncated` を立てて
   * `checkReplay` 側で replay 対象から外す。
   */
  private capResult(result: any): { result: any; truncated: boolean } {
    const bounded = boundJsonPayload(result, {
      maxBytes: this.maxResultBytes,
      previewChars: RESULT_PREVIEW_CHARS,
      maxPreviewBytes: RESULT_PREVIEW_CHARS * 4,
      headTail: true,
      fallbackCanonical: true,
    });
    return { result: bounded.value, truncated: bounded.truncated };
  }

  private capParams(params: any): any {
    if (params === null || params === undefined) return params;
    return boundJsonPayload(params, {
      maxBytes: this.maxResultBytes,
      previewChars: RESULT_PREVIEW_CHARS,
      maxPreviewBytes: RESULT_PREVIEW_CHARS * 4,
      headTail: true,
      fallbackCanonical: true,
    }).value;
  }

  private ensureDirectoryExists(): void {
    const dir = path.dirname(this.journalFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  /**
   * Acquire a cooperative file lock for atomic journal operations.
   */
  private acquireLock(maxWaitMs = 1500, pollIntervalMs = 25): boolean {
    const deadline = performance.now() + maxWaitMs;
    const lockFlags =
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_WRONLY |
      OPEN_NOFOLLOW |
      OPEN_NONBLOCK |
      OPEN_CLOEXEC;
    while (performance.now() < deadline) {
      let fd: number | undefined;
      try {
        fd = fs.openSync(this.lockFilePath, lockFlags, 0o600);
        const nonce = randomBytes(12).toString("hex");
        const selfStat = readLinuxProcStat(process.pid);
        const payload = JSON.stringify({
          pid: process.pid,
          ...(selfStat ? { startTimeTicks: selfStat.startTimeTicks } : {}),
          nonce,
          createdAt: Date.now(),
        });
        const buf = Buffer.from(payload, "utf8");
        let off = 0;
        while (off < buf.length) {
          const w = fs.writeSync(fd, buf, off, buf.length - off);
          if (w <= 0) break;
          off += w;
        }
        const st = fs.fstatSync(fd);
        this.lockOwner = { dev: st.dev, ino: st.ino, nonce };
        return true;
      } catch (err: any) {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {
            // Ignore close errors
          }
          fd = undefined;
          try {
            fs.unlinkSync(this.lockFilePath);
          } catch {
            // Ignore cleanup errors
          }
          this.lockOwner = null;
          return false;
        }
        if (err?.code === "EEXIST") {
          // Refuse symlink/non-file locks immediately; reap stale regular locks safely.
          let stat: fs.Stats;
          try {
            stat = fs.lstatSync(this.lockFilePath);
          } catch {
            // Lock was removed concurrently
            continue;
          }
          if (stat.isSymbolicLink() || !stat.isFile()) {
            return false;
          }
          const info = readLockMetadata(this.lockFilePath);
          if (info && info.dev === stat.dev && info.ino === stat.ino) {
            const now = Date.now();
            const isOld = now >= info.mtimeMs && now - info.mtimeMs > STALE_LOCK_MS;
            const hasPid = info.meta !== null && typeof info.meta.pid === "number";
            let isStale = false;
            if (hasPid) {
              const ticks =
                typeof info.meta!.startTimeTicks === "string"
                  ? info.meta!.startTimeTicks
                  : undefined;
              isStale = !isLockHolderAlive(info.meta!.pid!, ticks);
            } else if (isOld) {
              isStale = true;
            }
            if (isStale) {
              try {
                const recheck = fs.lstatSync(this.lockFilePath);
                if (
                  !recheck.isSymbolicLink() &&
                  recheck.isFile() &&
                  recheck.dev === info.dev &&
                  recheck.ino === info.ino
                ) {
                  fs.unlinkSync(this.lockFilePath);
                }
              } catch {
                // Lock was removed concurrently
              }
              continue;
            }
          }
          const remainingMs = deadline - performance.now();
          if (remainingMs <= 0) break;
          Atomics.wait(LOCK_SLEEP_SAB, 0, 0, Math.min(pollIntervalMs, Math.ceil(remainingMs)));
        } else {
          return false;
        }
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {
            // Ignore close errors
          }
        }
      }
    }
    return false;
  }

  /**
   * Release the file lock after verifying ownership via (dev, ino) and nonce.
   */
  private releaseLock(): void {
    const owner = this.lockOwner;
    this.lockOwner = null;
    if (!owner) return;
    try {
      const info = readLockMetadata(this.lockFilePath);
      if (
        !info ||
        info.dev !== owner.dev ||
        info.ino !== owner.ino ||
        info.meta?.nonce !== owner.nonce
      ) {
        return;
      }
      const recheck = fs.lstatSync(this.lockFilePath);
      if (
        !recheck.isSymbolicLink() &&
        recheck.isFile() &&
        recheck.dev === owner.dev &&
        recheck.ino === owner.ino
      ) {
        fs.unlinkSync(this.lockFilePath);
      }
    } catch {
      // Ignore errors releasing lock
    }
  }

  /**
   * ファイルが上限を超えていれば 1 世代だけ退避して作り直す。
   * 既存の `.1` は上書きする(世代は常に 1 つ)。
   */
  private rotateIfOversized(): void {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(this.journalFilePath);
    } catch {
      return;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) return;
    if (stat.size <= this.maxFileBytes) return;
    try {
      const archived = `${this.journalFilePath}.1`;
      try {
        const archStat = fs.lstatSync(archived);
        if (archStat.isSymbolicLink() || archStat.isDirectory()) {
          return;
        }
      } catch (err: any) {
        if (err?.code !== "ENOENT") return;
      }
      fs.renameSync(this.journalFilePath, archived);
      fsyncDirBestEffort(path.dirname(this.journalFilePath));
      this.resetIndex();
    } catch {
      // 退避に失敗しても追記は続行する(次回の append で再試行)
    }
  }

  /**
   * Append an entry to the JSONL file with locking.
   */
  private appendEntry(entry: ToolJournalEntry): void {
    this.ensureDirectoryExists();
    const lineBuf = Buffer.from(JSON.stringify(entry) + "\n", "utf8");
    const locked = this.acquireLock();
    if (!locked) {
      return;
    }
    let postAppendStat: fs.Stats | null = null;
    let expectedAfterBytes = 0;
    try {
      this.rotateIfOversized();
      const fd = fs.openSync(
        this.journalFilePath,
        fs.constants.O_RDWR |
          fs.constants.O_CREAT |
          fs.constants.O_APPEND |
          OPEN_NOFOLLOW |
          OPEN_NONBLOCK |
          OPEN_CLOEXEC,
        0o600,
      );
      try {
        const preStat = fs.fstatSync(fd);
        if (!preStat.isFile()) {
          throw new Error(`Refusing to append to non-regular journal file: ${this.journalFilePath}`);
        }
        let writeBuf = lineBuf;
        if (preStat.size > 0) {
          const lastByte = Buffer.allocUnsafe(1);
          const n = fs.readSync(fd, lastByte, 0, 1, preStat.size - 1);
          if (n === 1 && lastByte[0] !== 0x0a) {
            writeBuf = Buffer.concat([Buffer.from([0x0a]), lineBuf]);
          }
        }
        expectedAfterBytes = this.loadedBytes + writeBuf.length;
        let offset = 0;
        while (offset < writeBuf.length) {
          let written: number;
          try {
            written = fs.writeSync(fd, writeBuf, offset, writeBuf.length - offset);
          } catch (err: any) {
            if (err?.code === "EINTR") continue;
            throw err;
          }
          if (written <= 0) {
            throw new Error(`Short write to journal file: ${this.journalFilePath}`);
          }
          offset += written;
        }
        try {
          postAppendStat = fs.fstatSync(fd);
        } catch {
          postAppendStat = null;
        }
      } finally {
        fs.closeSync(fd);
      }
    } finally {
      this.releaseLock();
    }
    // Fast-path: if no external writer modified or replaced the file between our last sync and append,
    // update the in-memory index directly instead of re-opening and JSON.parsing our own line.
    if (
      postAppendStat &&
      postAppendStat.size === expectedAfterBytes &&
      (this.loadedIno === -1
        ? this.loadedBytes === 0
        : postAppendStat.dev === this.loadedDev && postAppendStat.ino === this.loadedIno)
    ) {
      this.entries.push(entry);
      this.latestByKey.set(entry.idempotencyKey, entry);
      this.loadedBytes = postAppendStat.size;
      this.loadedMtimeMs = postAppendStat.mtimeMs;
      this.loadedDev = postAppendStat.dev;
      this.loadedIno = postAppendStat.ino;
      return;
    }
    this.syncFromDisk();
  }

  /**
   * 64 KiB チャンク単位で fd から読み込み、最後の `0x0a` までの完全行だけを取り込む。
   * 返却する `completeBytes` は UTF-8 デコード後ではなく生 Buffer のバイト数。
   */
  private streamFromFd(fd: number, startOffset: number): { completeBytes: number; allValid: boolean } {
    const chunkBuf = Buffer.allocUnsafe(JOURNAL_READ_CHUNK_BYTES);
    let pos = startOffset;
    let completeBytes = 0;
    let carryover: Buffer = Buffer.alloc(0);
    let skippingOversized = false;
    let skippedBytes = 0;
    let allValid = true;

    while (true) {
      const bytesRead = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;

      let slice = chunkBuf.subarray(0, bytesRead);

      if (skippingOversized) {
        const nl = slice.indexOf(0x0a);
        if (nl === -1) {
          skippedBytes += slice.length;
          continue;
        }
        completeBytes += skippedBytes + nl + 1;
        skippedBytes = 0;
        skippingOversized = false;
        allValid = false;
        slice = slice.subarray(nl + 1);
        if (slice.length === 0) continue;
      }

      if (carryover.length > 0) {
        const firstNl = slice.indexOf(0x0a);
        if (firstNl === -1) {
          if (carryover.length + slice.length > MAX_JOURNAL_LINE_BYTES) {
            skippingOversized = true;
            skippedBytes = carryover.length + slice.length;
            carryover = Buffer.alloc(0);
            allValid = false;
          } else {
            carryover = Buffer.concat([carryover, slice]);
          }
          continue;
        }
        if (carryover.length + firstNl + 1 > MAX_JOURNAL_LINE_BYTES) {
          completeBytes += carryover.length + firstNl + 1;
          carryover = Buffer.alloc(0);
          allValid = false;
          slice = slice.subarray(firstNl + 1);
          if (slice.length === 0) continue;
        }
      }

      const lastNewline = slice.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        if (carryover.length + slice.length > MAX_JOURNAL_LINE_BYTES) {
          skippingOversized = true;
          skippedBytes = carryover.length + slice.length;
          carryover = Buffer.alloc(0);
          allValid = false;
        } else {
          carryover =
            carryover.length === 0 ? Buffer.from(slice) : Buffer.concat([carryover, slice]);
        }
        continue;
      }

      const head = slice.subarray(0, lastNewline + 1);
      const combined = carryover.length === 0 ? head : Buffer.concat([carryover, head]);
      if (!this.ingest(combined.toString("utf8"))) {
        allValid = false;
      }
      completeBytes += combined.length;

      const trailingStart = lastNewline + 1;
      carryover =
        trailingStart < slice.length
          ? Buffer.from(slice.subarray(trailingStart))
          : Buffer.alloc(0);
    }

    return { completeBytes, allValid };
  }

  /**
   * 追記された分だけを読み、メモリ上の索引を更新する。
   * 呼び出しごとに全履歴を JSON.parse し直すと、大きな result を含む journal で
   * ツール呼び出しのたびに秒単位のブロックが発生する(実測: 1 セッションで ~100s)。
   */
  private syncFromDisk(): void {
    let fd: number;
    try {
      fd = fs.openSync(
        this.journalFilePath,
        fs.constants.O_RDONLY | OPEN_NOFOLLOW | OPEN_NONBLOCK | OPEN_CLOEXEC,
      );
    } catch {
      this.resetIndex();
      return;
    }

    let needsReload = false;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        this.resetIndex();
        return;
      }

      const sameFile = stat.dev === this.loadedDev && stat.ino === this.loadedIno;

      if (sameFile && stat.size === this.loadedBytes && stat.mtimeMs === this.loadedMtimeMs) {
        return;
      }

      if (!sameFile || stat.size <= this.loadedBytes) {
        // dev/ino 変化・切り詰め・ローテーション・同一サイズ mtime 変化は同一 fd の先頭から再読込
        this.resetIndex();
        const { completeBytes } = this.streamFromFd(fd, 0);
        this.loadedBytes = completeBytes;
        this.loadedMtimeMs = stat.mtimeMs;
        this.loadedDev = stat.dev;
        this.loadedIno = stat.ino;
        return;
      }

      // 追記分のみ読む
      const startOffset = this.loadedBytes;
      const { completeBytes, allValid } = this.streamFromFd(fd, startOffset);
      // 書き込み途中の行は次回の sync に回す(バイト位置を進めない)
      if (completeBytes === 0) return;

      if (!allValid && startOffset > 0) {
        // 追記位置が既存内容と噛み合わない = 外部で書き換えられた。fd を閉じてから作り直す。
        needsReload = true;
        return;
      }

      this.loadedBytes = startOffset + completeBytes;
      this.loadedMtimeMs = stat.mtimeMs;
      this.loadedDev = stat.dev;
      this.loadedIno = stat.ino;
    } catch {
      this.resetIndex();
      return;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }

    if (needsReload) {
      this.reloadFromDisk();
    }
  }

  /** JSONL 断片を取り込む。完全な行だけを対象にし、解析できない行があれば false。 */
  private ingest(text: string): boolean {
    let ok = true;
    let start = 0;
    const len = text.length;
    while (start < len) {
      const nl = text.indexOf("\n", start);
      const end = nl === -1 ? len : nl;
      const trimmed = text.slice(start, end).trim();
      start = nl === -1 ? len : nl + 1;
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as ToolJournalEntry;
        if (
          parsed &&
          typeof parsed === "object" &&
          typeof parsed.idempotencyKey === "string" &&
          parsed.idempotencyKey.length > 0
        ) {
          this.entries.push(parsed);
          this.latestByKey.set(parsed.idempotencyKey, parsed);
        }
      } catch {
        // 破損行はスキップする(全文再読込では許容、追記差分では書き換え検出に使う)
        ok = false;
      }
    }
    return ok;
  }

  private resetIndex(): void {
    this.entries = [];
    this.latestByKey.clear();
    this.loadedBytes = 0;
    this.loadedMtimeMs = -1;
    this.loadedDev = -1;
    this.loadedIno = -1;
  }

  /** 索引を作り直す(切り詰め・外部書き換え時のフォールバック)。 */
  private reloadFromDisk(): void {
    this.resetIndex();
    let fd: number;
    try {
      fd = fs.openSync(
        this.journalFilePath,
        fs.constants.O_RDONLY | OPEN_NOFOLLOW | OPEN_NONBLOCK | OPEN_CLOEXEC,
      );
    } catch {
      return;
    }

    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        return;
      }
      const { completeBytes } = this.streamFromFd(fd, 0);
      this.loadedBytes = completeBytes;
      this.loadedMtimeMs = stat.mtimeMs;
      this.loadedDev = stat.dev;
      this.loadedIno = stat.ino;
    } catch {
      this.resetIndex();
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }

  /**
   * Read all valid entries from the JSONL journal.
   */
  public getHistory(): ToolJournalEntry[] {
    this.syncFromDisk();
    return [...this.entries];
  }

  /**
   * Lookup the most recent entry for a given idempotency key.
   */
  public lookup(idempotencyKey: string): ToolJournalEntry | null {
    this.syncFromDisk();
    return this.latestByKey.get(idempotencyKey) ?? null;
  }

  /**
   * Check if a tool execution can be replayed from cache.
   * If prior execution succeeded (COMPLETED), returns cached result.
   * If prior execution failed or is pending, returns replayed = false.
   *
   * `maxAgeMs` bounds replay to recent completions. Read-only tools whose
   * results depend on mutable filesystem state should pass a short TTL so a
   * repeated read after an edit does not silently replay a stale snapshot.
   */
  public checkReplay(idempotencyKey: string, maxAgeMs?: number): ReplayCheckResult {
    const entry = this.lookup(idempotencyKey);
    if (!entry) {
      return { replayed: false };
    }

    if (entry.status === "COMPLETED") {
      if (entry.resultTruncated) {
        // 保存時に上限で切り詰めた結果は内容が欠けているため replay しない
        return { replayed: false, entry };
      }
      if (typeof maxAgeMs === "number" && maxAgeMs > 0) {
        // Unknown freshness (missing/invalid completedAt) is treated as
        // stale for read-only tools so a corrupted journal entry cannot
        // silently replay old content.
        if (
          typeof entry.completedAt !== "number" ||
          Date.now() - entry.completedAt > maxAgeMs
        ) {
          return { replayed: false, entry };
        }
      }
      return {
        replayed: true,
        result: entry.result,
        entry,
      };
    }

    return { replayed: false, entry };
  }

  /**
   * Record the start of a tool execution (status: PENDING).
   */
  public recordStart(
    entry: Omit<ToolJournalEntry, "status" | "startedAt"> | {
      toolName: string;
      params: any;
      cwd: string;
      sessionId?: string;
      idempotencyKey?: string;
    }
  ): ToolJournalEntry {
    const idempotencyKey =
      entry.idempotencyKey || computeIdempotencyKey(entry.toolName, entry.params, entry.cwd);
    const canonicalParamsHash =
      (entry as any).canonicalParamsHash || computeParamsHash(entry.params);
    const sessionId = entry.sessionId || "default-session";

    const fullEntry: ToolJournalEntry = {
      idempotencyKey,
      sessionId,
      toolName: entry.toolName,
      canonicalParamsHash,
      params: this.capParams(entry.params),
      cwd: entry.cwd,
      status: "PENDING",
      startedAt: Date.now(),
    };

    this.appendEntry(fullEntry);
    return fullEntry;
  }

  /**
   * Record completion of a tool execution (status: COMPLETED).
   */
  public recordCompletion(
    idempotencyKey: string,
    result: any,
    exitCode = 0,
    meta?: { toolName?: string; params?: any; cwd?: string; sessionId?: string }
  ): void {
    const prior = this.lookup(idempotencyKey);
    const capped = this.capResult(result);
    const rawParams = prior?.params ?? meta?.params ?? null;
    const params = prior ? prior.params : this.capParams(rawParams);
    const fullEntry: ToolJournalEntry = {
      idempotencyKey,
      sessionId: prior?.sessionId || meta?.sessionId || "default-session",
      toolName: prior?.toolName || meta?.toolName || "unknown",
      canonicalParamsHash: prior?.canonicalParamsHash || (rawParams !== null ? computeParamsHash(rawParams) : ""),
      params,
      cwd: prior?.cwd || meta?.cwd || "",
      status: "COMPLETED",
      startedAt: prior?.startedAt || Date.now(),
      completedAt: Date.now(),
      exitCode,
      result: capped.result,
      ...(capped.truncated ? { resultTruncated: true } : {}),
    };

    this.appendEntry(fullEntry);
  }

  /**
   * Record failure of a tool execution (status: FAILED).
   */
  public recordFailure(
    idempotencyKey: string,
    error: string,
    exitCode = 1,
    meta?: { toolName?: string; params?: any; cwd?: string; sessionId?: string }
  ): void {
    const prior = this.lookup(idempotencyKey);
    const rawParams = prior?.params ?? meta?.params ?? null;
    const params = prior ? prior.params : this.capParams(rawParams);
    const fullEntry: ToolJournalEntry = {
      idempotencyKey,
      sessionId: prior?.sessionId || meta?.sessionId || "default-session",
      toolName: prior?.toolName || meta?.toolName || "unknown",
      canonicalParamsHash: prior?.canonicalParamsHash || (rawParams !== null ? computeParamsHash(rawParams) : ""),
      params,
      cwd: prior?.cwd || meta?.cwd || "",
      status: "FAILED",
      startedAt: prior?.startedAt || Date.now(),
      completedAt: Date.now(),
      exitCode,
      error: capErrorString(error),
    };

    this.appendEntry(fullEntry);
  }

  /**
   * Get summary statistics of the journal.
   */
  public getStatus(): {
    totalEntries: number;
    pending: number;
    completed: number;
    failed: number;
    uniqueKeys: number;
  } {
    const history = this.getHistory();
    const keyMap = new Map<string, JournalEntryStatus>();

    for (const entry of history) {
      keyMap.set(entry.idempotencyKey, entry.status);
    }

    let pending = 0;
    let completed = 0;
    let failed = 0;

    for (const status of keyMap.values()) {
      if (status === "PENDING") pending++;
      else if (status === "COMPLETED") completed++;
      else if (status === "FAILED") failed++;
    }

    return {
      totalEntries: history.length,
      pending,
      completed,
      failed,
      uniqueKeys: keyMap.size,
    };
  }

  /**
   * Clear the journal file.
   */
  public clear(): void {
    const locked = this.acquireLock();
    if (!locked) {
      return;
    }
    try {
      let fd: number | undefined;
      try {
        fd = fs.openSync(
          this.journalFilePath,
          fs.constants.O_WRONLY | OPEN_NOFOLLOW | OPEN_NONBLOCK | OPEN_CLOEXEC,
        );
        if (fs.fstatSync(fd).isFile()) {
          fs.ftruncateSync(fd, 0);
        }
      } catch {
        // Ignore missing, symlinked, or non-regular journal file on clear
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {
            // Ignore close errors
          }
        }
      }
      this.resetIndex();
    } finally {
      this.releaseLock();
    }
  }

  public getFilePath(): string {
    return this.journalFilePath;
  }
}

/**
 * ジャーナルディレクトリの合計サイズ上限。セッションをまたいで古いファイルが
 * 溜まり続ける(実測 2 日で 765MB / 74 ファイル)ため、mtime の古い順に削除する。
 */
export const JOURNAL_DIR_MAX_BYTES = 256 * 1024 * 1024;

export interface PruneJournalDirOptions {
  maxBytes?: number;
  /** これより新しいファイルは削除しない(並行セッション保護)。既定 1h。 */
  minAgeMs?: number;
  /** 削除しないファイル名(現在のセッションの journal)。 */
  keep?: string[];
  /** テスト用: 削除せず対象だけ返す。 */
  dryRun?: boolean;
}

/**
 * journal ディレクトリを `maxBytes` 以下に縮小する。journal は replay 用キャッシュで
 * 正本ではないため、終了済みセッションのファイル削除は安全。壊れた/無関係な
 * エントリには触れない(名前が `.jsonl` / `.jsonl.N` の通常ファイルのみ)。
 */
export function pruneJournalDir(
  dir: string,
  options: PruneJournalDirOptions = {},
): { removed: string[]; freedBytes: number } {
  const maxBytes = options.maxBytes ?? JOURNAL_DIR_MAX_BYTES;
  const minAgeMs = options.minAgeMs ?? 60 * 60 * 1000;
  const cutoff = Date.now() - minAgeMs;
  const keep = new Set(options.keep ?? []);
  try {
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { removed: [], freedBytes: 0 };
    }
  } catch {
    return { removed: [], freedBytes: 0 };
  }
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { removed: [], freedBytes: 0 };
  }
  const files: { name: string; size: number; mtimeMs: number; dev: number; ino: number }[] = [];
  let total = 0;
  const now = Date.now();
  for (const name of names) {
    if (!JOURNAL_ARCHIVE_RE.test(name)) continue;
    try {
      const stat = fs.lstatSync(path.join(dir, name));
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      total += stat.size;
      // keep 対象と直近に更新されたファイルは合計には数えるが、削除候補から外す。
      if (!keep.has(name) && stat.mtimeMs < cutoff) {
        if (name.endsWith(".jsonl") && isJournalLockLive(path.join(dir, `${name}.lock`), now)) {
          continue;
        }
        files.push({ name, size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino });
      }
    } catch {
      // 消えた/読めないファイルは対象外
    }
  }
  if (total <= maxBytes) return { removed: [], freedBytes: 0 };
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const removed: string[] = [];
  let freedBytes = 0;
  for (const file of files) {
    if (total - freedBytes <= maxBytes) break;
    const filePath = path.join(dir, file.name);
    const lockPath = file.name.endsWith(".jsonl") ? path.join(dir, `${file.name}.lock`) : null;
    if (!options.dryRun) {
      if (lockPath && isJournalLockLive(lockPath)) {
        continue;
      }
      try {
        const cur = fs.lstatSync(filePath);
        if (
          cur.isSymbolicLink() ||
          !cur.isFile() ||
          cur.dev !== file.dev ||
          cur.ino !== file.ino ||
          cur.mtimeMs !== file.mtimeMs
        ) {
          continue;
        }
        fs.unlinkSync(filePath);
      } catch {
        continue;
      }
      if (lockPath) {
        try {
          const lstat = fs.lstatSync(lockPath);
          if (!lstat.isSymbolicLink() && lstat.isFile() && !isJournalLockLive(lockPath)) {
            const recheck = fs.lstatSync(lockPath);
            if (
              !recheck.isSymbolicLink() &&
              recheck.isFile() &&
              recheck.dev === lstat.dev &&
              recheck.ino === lstat.ino
            ) {
              fs.unlinkSync(lockPath);
            }
          }
        } catch {
          // Ignore missing or concurrently modified stale lockfile
        }
      }
    }
    removed.push(file.name);
    freedBytes += file.size;
  }
  return { removed, freedBytes };
}
