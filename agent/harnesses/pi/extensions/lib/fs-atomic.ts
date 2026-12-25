import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface WriteFileAtomicOptions {
  /** Flush file and parent directory metadata to disk (`fsyncSync`). Defaults to `false`. Note: on macOS APFS, POSIX `fsync` flushes to drive volatile cache rather than `F_FULLFSYNC`. */
  durable?: boolean;
  /** Explicit POSIX mode (e.g. `0o600`) applied to the temp file before rename. */
  mode?: number;
  /** Preserve an existing target file's mode when `mode` is omitted. Defaults to `true`. */
  preserveMode?: boolean;
  /** Set `false` to refuse overwriting a leaf symlink (`ELOOP`). By default `rename` replaces the symlink entry atomically. */
  followSymlinks?: boolean;
  /** Max retries on transient `EPERM`/`EBUSY`/`EACCES` rename errors on `win32`. */
  retriesOnBusy?: number;
}

const MAX_EEXIST_RETRIES = 16;
const MAX_TMP_BASE_BYTES = 80;
const O_CLOEXEC = (fs.constants as Record<string, number>).O_CLOEXEC ?? 0;
const IGNORABLE_DIR_FSYNC_CODES = new Set([
  "EINVAL",
  "EISDIR",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EACCES",
  "EPERM",
]);
const WIN32_BUSY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const SLEEP_SAB =
  typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;

function truncateUtf8Bytes(str: string, maxBytes: number): string {
  const safe = typeof str.toWellFormed === "function" ? str.toWellFormed() : str;
  if (Buffer.byteLength(safe, "utf8") <= maxBytes) return safe;
  let bytes = 0;
  let end = 0;
  for (const ch of safe) {
    const b = Buffer.byteLength(ch, "utf8");
    if (bytes + b > maxBytes) break;
    bytes += b;
    end += ch.length;
  }
  return safe.slice(0, end);
}

function fsyncDirBestEffort(dir: string): void {
  let dirFd: number | undefined;
  try {
    const oDir = fs.constants.O_DIRECTORY ?? 0;
    try {
      dirFd = fs.openSync(dir, fs.constants.O_RDONLY | oDir | O_CLOEXEC);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EINVAL" && oDir !== 0) {
        dirFd = fs.openSync(dir, fs.constants.O_RDONLY | O_CLOEXEC);
      } else {
        throw err;
      }
    }
    fs.fsyncSync(dirFd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (!code || !IGNORABLE_DIR_FSYNC_CODES.has(code)) {
      throw err;
    }
  } finally {
    if (dirFd !== undefined) {
      try {
        fs.closeSync(dirFd);
      } catch {
        // ignore close error on best-effort directory fd
      }
    }
  }
}

function syncSleepMs(ms: number): void {
  if (ms <= 0) return;
  if (SLEEP_SAB) {
    try {
      Atomics.wait(SLEEP_SAB, 0, 0, ms);
      return;
    } catch {
      // fall through if Atomics.wait is disallowed on this thread
    }
  }
  const end = Date.now() + Math.min(ms, 250);
  while (Date.now() < end) {
    // bounded fallback wait
  }
}

function renameWithRetry(src: string, dst: string, retriesOnBusy?: number): void {
  const maxRetries = process.platform === "win32" ? Math.max(0, retriesOnBusy ?? 4) : 0;
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (attempt < maxRetries && code && WIN32_BUSY_CODES.has(code)) {
        const baseMs = Math.min(250, 15 * (1 << attempt));
        const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(baseMs * 0.3)));
        syncSleepMs(baseMs + jitter);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Write a file atomically: write to an exclusive sibling temp file, close it,
 * then rename it over the target. A crash or concurrent read mid-write can never
 * observe a torn/partial file — readers see either the previous complete content
 * or the new complete content. Temp creation uses `O_CREAT | O_EXCL` with a
 * UTF-8-capped leading-dot name (`<= 120 B`, eCryptfs `NAME_MAX`-safe). By
 * default `rename` replaces a leaf symlink atomically; pass
 * `{ followSymlinks: false }` to refuse leaf symlinks with `ELOOP`.
 */
export function writeFileAtomic(
  filePath: string,
  content: string | Uint8Array,
  options?: WriteFileAtomicOptions,
): void {
  const durable = options?.durable === true;
  const refuseSymlinks = options?.followSymlinks === false;
  const preserveMode = options?.preserveMode !== false;

  let existingMode: number | undefined;
  try {
    const lst = fs.lstatSync(filePath);
    if (refuseSymlinks && lst.isSymbolicLink()) {
      const err = new Error(
        `writeFileAtomic: refusing to overwrite symlink target: ${filePath}`,
      ) as NodeJS.ErrnoException;
      err.code = "ELOOP";
      throw err;
    }
    if (lst.isDirectory()) {
      const err = new Error(
        `writeFileAtomic: refusing to overwrite directory: ${filePath}`,
      ) as NodeJS.ErrnoException;
      err.code = "EISDIR";
      throw err;
    }
    if (!lst.isSymbolicLink()) {
      existingMode = lst.mode & 0o777;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }

  const explicitMode = options?.mode;
  const targetMode =
    explicitMode !== undefined ? explicitMode : preserveMode ? existingMode : undefined;
  const openMode = targetMode ?? 0o666;

  const dir = path.dirname(filePath);
  const shortBase = truncateUtf8Bytes(path.basename(filePath), MAX_TMP_BASE_BYTES) || "file";
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0) |
    O_CLOEXEC;

  let fd: number | undefined;
  let createdTmp: string | undefined;
  let renamed = false;

  try {
    for (let attempt = 0; attempt <= MAX_EEXIST_RETRIES; attempt++) {
      const rand24 = crypto.randomBytes(12).toString("hex");
      const candidate = path.join(dir, `.${shortBase}.${process.pid}.${rand24}.tmp`);
      try {
        fd = fs.openSync(candidate, openFlags, openMode);
        createdTmp = candidate;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EEXIST" && attempt < MAX_EEXIST_RETRIES) {
          continue;
        }
        throw err;
      }
    }

    if (fd === undefined || createdTmp === undefined) {
      throw new Error(`writeFileAtomic: failed to create temp file for ${filePath}`);
    }

    if (targetMode !== undefined) {
      try {
        fs.fchmodSync(fd, targetMode);
      } catch {
        // best-effort when filesystem does not support chmod
      }
    }

    const buf =
      typeof content === "string"
        ? Buffer.from(content, "utf-8")
        : Buffer.isBuffer(content)
          ? content
          : Buffer.from(content.buffer, content.byteOffset, content.byteLength);

    let offset = 0;
    while (offset < buf.length) {
      const written = fs.writeSync(fd, buf, offset, buf.length - offset);
      if (written <= 0) {
        throw new Error(
          `writeFileAtomic: short write (0 bytes written at ${offset}/${buf.length})`,
        );
      }
      offset += written;
    }

    if (durable) {
      fs.fsyncSync(fd);
    }

    fs.closeSync(fd);
    fd = undefined;

    renameWithRetry(createdTmp, filePath, options?.retriesOnBusy);
    renamed = true;

    if (durable) {
      fsyncDirBestEffort(dir);
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure during cleanup
      }
    }
    if (!renamed && createdTmp !== undefined) {
      try {
        fs.unlinkSync(createdTmp);
      } catch {
        // temp file may already be gone; ignore
      }
    }
  }
}
