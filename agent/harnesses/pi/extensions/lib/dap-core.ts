/**
 * Self-hosted DAP (Debug Adapter Protocol) Client Core (zero external deps).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const CONTENT_LENGTH_DIGIT_RE = /^\d+$/;
const DLV_LISTEN_ENDPOINT_RE =
  /(?:^|[\r\n])(?:DAP|API) server listening at:\s*(?:\[([0-9a-fA-F:]+)\]|([^\s:\[\]]+)):(\d+)(?=\s|$)/i;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const LINE_BREAK_RE = /[\r\n]+/g;

const MAX_DAP_CONFIG_BYTES = 1024 * 1024;
const MAX_DAP_CONFIG_BYTES_BIGINT = 1024n * 1024n;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const DEFAULT_DAP_FORMAT_MAX_ITEMS = 100;
const DEFAULT_DAP_FORMAT_MAX_FIELD_CHARS = 512;
const DEFAULT_DAP_FORMAT_MAX_TOTAL_BYTES = 16 * 1024;

export interface DapParserOptions {
  strictContentLength?: boolean;
  onMalformedJson?: (err: Error, rawBody: string) => void;
}

export interface DapFormatOptions {
  maxItems?: number;
  maxFieldChars?: number;
  maxTotalBytes?: number;
}

function safeJsonReviver(key: string, value: unknown): unknown {
  return DANGEROUS_KEYS.has(key) ? undefined : value;
}

// Pi's jiti rewrites only `import.meta.<prop>` for sync require() (bare `import.meta` is a SyntaxError
// there); jiti and Bun both define `__dirname`, so `import.meta.dir` is not needed.
const MODULE_DIR =
  typeof __dirname === "string" && __dirname.startsWith("/") && !__dirname.startsWith("/data:")
    ? __dirname
    : import.meta.url.startsWith("file://")
      ? path.dirname(fileURLToPath(import.meta.url))
      : path.join(os.homedir(), ".pi", "agent", "extensions", "lib");

export interface DapAdapterConfig {
  command: string;
  connectMode?: "stdio" | "socket" | "server";
  transport?: "stdio" | "socket" | "server";
  endpoint?: { host?: string; port: number };
  args?: string[];
  languages?: string[];
  fileTypes: string[];
  rootMarkers?: string[];
  launchDefaults?: Record<string, unknown>;
  attachDefaults?: Record<string, unknown>;
  acceptsDirectoryProgram?: boolean;
  allowRemote?: boolean;
}

export interface DapConfig {
  idleTimeoutMs?: number;
  adapters: Record<string, DapAdapterConfig>;
}

export interface DapStackFrame {
  id: number;
  name: string;
  line: number;
  column: number;
  source?: { name?: string; path?: string };
}

export interface DapVariable {
  name: string;
  value: string;
  type?: string;
  variablesReference: number;
}

let cachedDefaultDapConfig:
  | { path: string; dev: bigint; ino: bigint; mtimeNs: bigint; size: bigint; config: DapConfig }
  | undefined;

export function clearDapConfigCache(): void {
  cachedDefaultDapConfig = undefined;
}

function readBoundedFd(fd: number, sizeHint: number, maxBytes: number): string | null {
  const cap = maxBytes + 1;
  const firstAlloc = Math.min(cap, Math.max(4096, sizeHint + 1));
  const chunks: Buffer[] = [];
  let total = 0;
  let current = Buffer.allocUnsafe(firstAlloc);
  let offset = 0;
  while (total < cap) {
    if (offset === current.length) {
      chunks.push(current);
      const remaining = cap - total;
      current = Buffer.allocUnsafe(Math.min(65536, remaining));
      offset = 0;
    }
    const n = fs.readSync(fd, current, offset, current.length - offset, null);
    if (n === 0) break;
    offset += n;
    total += n;
  }
  if (total > maxBytes) return null;
  if (chunks.length === 0) {
    return current.subarray(0, offset).toString("utf-8");
  }
  chunks.push(current.subarray(0, offset));
  return Buffer.concat(chunks, total).toString("utf-8");
}

export function loadDapConfig(candidatePaths?: string[]): DapConfig {
  const paths = candidatePaths ?? [
    path.join(os.homedir(), ".pi", "agent", "dap.json"),
    path.resolve(MODULE_DIR, "..", "..", "dap.json"),
  ];
  const canUseCache = candidatePaths === undefined;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  for (const p of paths) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(p, openFlags);
      const st = fs.fstatSync(fd, { bigint: true });
      if (!st.isFile() || st.size > MAX_DAP_CONFIG_BYTES_BIGINT) continue;
      if (
        canUseCache &&
        cachedDefaultDapConfig &&
        cachedDefaultDapConfig.path === p &&
        cachedDefaultDapConfig.dev === st.dev &&
        cachedDefaultDapConfig.ino === st.ino &&
        cachedDefaultDapConfig.mtimeNs === st.mtimeNs &&
        cachedDefaultDapConfig.size === st.size
      ) {
        return structuredClone(cachedDefaultDapConfig.config);
      }
      const raw = readBoundedFd(fd, Number(st.size), MAX_DAP_CONFIG_BYTES);
      if (raw === null) continue;
      const parsed = JSON.parse(raw, safeJsonReviver) as DapConfig;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        parsed.adapters &&
        typeof parsed.adapters === "object" &&
        !Array.isArray(parsed.adapters)
      ) {
        if (canUseCache) {
          cachedDefaultDapConfig = {
            path: p,
            dev: st.dev,
            ino: st.ino,
            mtimeNs: st.mtimeNs,
            size: st.size,
            config: structuredClone(parsed),
          };
        }
        return parsed;
      }
    } catch {
      // Fall through to next candidate.
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    }
  }
  return { adapters: {} };
}

function cloneSafeValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object") return value;
  if (depth > 32) return undefined;
  if (Array.isArray(value)) {
    return value.map((item) => cloneSafeValue(item, depth + 1));
  }
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    cloned[key] = cloneSafeValue((value as Record<string, unknown>)[key], depth + 1);
  }
  return cloned;
}

export function mergeAttachArgs(
  adapter: DapAdapterConfig,
  rootDir: string,
  params: { pid?: number; program?: string },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const defaults = adapter.attachDefaults;
  if (defaults && typeof defaults === "object") {
    for (const key of Object.keys(defaults)) {
      if (!DANGEROUS_KEYS.has(key)) {
        out[key] = cloneSafeValue(defaults[key]);
      }
    }
  }
  if (params.pid !== undefined) {
    if (!Number.isSafeInteger(params.pid) || params.pid <= 0) {
      throw new Error(`Invalid DAP attach pid: ${String(params.pid)}`);
    }
    out.processId = params.pid;
  }
  if (params.program !== undefined) {
    if (typeof params.program !== "string" || params.program.includes("\0")) {
      throw new Error("Invalid DAP attach program: contains NUL byte");
    }
    out.program = params.program;
  }
  out.cwd = rootDir;
  return out;
}

export function matchDapAdapter(
  config: DapConfig,
  hintOrFile?: string,
  adapterName?: string,
  cwd: string = process.cwd(),
): { adapterName: string; adapter: DapAdapterConfig; rootDir: string } | null {
  const adapters = config.adapters || {};
  if (adapterName && Object.hasOwn(adapters, adapterName)) {
    const adapter = adapters[adapterName];
    if (adapter && typeof adapter === "object") {
      return {
        adapterName,
        adapter,
        rootDir: resolveRootDir(hintOrFile, Array.isArray(adapter.rootMarkers) ? adapter.rootMarkers : [], cwd),
      };
    }
  }
  if (!hintOrFile) return null;
  const base = path.basename(hintOrFile);
  const ext = path.extname(hintOrFile).toLowerCase();
  for (const [name, adapter] of Object.entries(adapters)) {
    if (!Array.isArray(adapter?.fileTypes)) continue;
    if (adapter.fileTypes.some((ft) => typeof ft === "string" && (ft === base || ft.toLowerCase() === ext))) {
      return {
        adapterName: name,
        adapter,
        rootDir: resolveRootDir(hintOrFile, Array.isArray(adapter.rootMarkers) ? adapter.rootMarkers : [], cwd),
      };
    }
  }
  return null;
}

function isSafeRootMarker(marker: unknown): marker is string {
  return (
    typeof marker === "string" &&
    marker.length > 0 &&
    marker !== "." &&
    marker !== ".." &&
    !marker.includes("/") &&
    !marker.includes("\\") &&
    !marker.includes("\0")
  );
}

function isDisallowedAutoRoot(dir: string, absCwd: string): boolean {
  const resolved = path.resolve(dir);
  if (resolved === absCwd) return false;
  if (resolved === path.parse(resolved).root) return true;
  const home = path.resolve(os.homedir());
  if (resolved === home) return true;
  const tmp = path.resolve(os.tmpdir());
  if (resolved === tmp) return true;
  try {
    const realDir = fs.realpathSync(resolved);
    const realCwd = fs.existsSync(absCwd) ? fs.realpathSync(absCwd) : absCwd;
    if (realDir === realCwd) return false;
    const realHome = fs.existsSync(home) ? fs.realpathSync(home) : home;
    const realTmp = fs.existsSync(tmp) ? fs.realpathSync(tmp) : tmp;
    if (realDir === realHome || realDir === realTmp || realDir === path.parse(realDir).root) {
      return true;
    }
  } catch {
    // Ignore realpath errors for non-existent directories.
  }
  return false;
}

function resolveRootDir(hintOrFile: string | undefined, markers: string[], cwd: string): string {
  const absCwd = path.resolve(cwd);
  const safeMarkers = markers.filter(isSafeRootMarker);
  if (!hintOrFile || safeMarkers.length === 0) return absCwd;
  const absHint = path.resolve(absCwd, hintOrFile);
  const hintInsideCwd = absHint === absCwd || absHint.startsWith(absCwd + path.sep);
  const isDir = fs.statSync(absHint, { throwIfNoEntry: false })?.isDirectory() ?? false;
  let cur = isDir ? absHint : path.dirname(absHint);
  while (true) {
    if (!isDisallowedAutoRoot(cur, absCwd) && safeMarkers.some((m) => fs.existsSync(path.join(cur, m)))) {
      return cur;
    }
    if (hintInsideCwd && cur === absCwd) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return absCwd;
}

export function encodeDapMessage(payload: unknown): Buffer {
  const json = JSON.stringify(payload);
  if (json === undefined) {
    throw new Error("DAP payload is not JSON-serializable");
  }
  const bodyLen = Buffer.byteLength(json, "utf-8");
  if (bodyLen > MAX_DAP_FRAME_BYTES) {
    throw new Error(`DAP frame body ${bodyLen} exceeds cap (${MAX_DAP_FRAME_BYTES} bytes)`);
  }
  const header = `Content-Length: ${bodyLen}\r\n\r\n`;
  const headerLen = Buffer.byteLength(header, "ascii");
  const out = Buffer.allocUnsafe(headerLen + bodyLen);
  out.write(header, 0, headerLen, "ascii");
  out.write(json, headerLen, bodyLen, "utf-8");
  return out;
}

export const MAX_DAP_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_DAP_HEADER_BYTES = 16 * 1024;
const SLAB_DETACH_MIN_BYTES = 4096;

export class DapMessageParser {
  private chunks: Buffer[] = [];
  private headIdx = 0;
  private headOffset = 0;
  private bufferedBytes = 0;
  private pendingBodyLen: number | null = null;
  private headerScanChunkIdx = 0;
  private headerScanOffset = 0;
  private headerScanPos = 0;
  private headerMatchState = 0;
  private readonly maxFrameBytes: number;
  private readonly strictContentLength: boolean;
  private readonly onMalformedJson?: (err: Error, rawBody: string) => void;
  public malformedFrameCount = 0;

  constructor(
    maxFrameBytesOrOptions: number | DapParserOptions = MAX_DAP_FRAME_BYTES,
    options?: DapParserOptions,
  ) {
    if (typeof maxFrameBytesOrOptions === "number") {
      this.maxFrameBytes = maxFrameBytesOrOptions;
      this.strictContentLength = options?.strictContentLength === true;
      this.onMalformedJson = options?.onMalformedJson;
    } else {
      this.maxFrameBytes = MAX_DAP_FRAME_BYTES;
      this.strictContentLength = maxFrameBytesOrOptions?.strictContentLength === true;
      this.onMalformedJson = maxFrameBytesOrOptions?.onMalformedJson;
    }
  }

  private resetHeaderScan(): void {
    this.headerScanChunkIdx = this.headIdx;
    this.headerScanOffset = this.headOffset;
    this.headerScanPos = 0;
    this.headerMatchState = 0;
  }

  reset(): void {
    this.chunks = [];
    this.headIdx = 0;
    this.headOffset = 0;
    this.bufferedBytes = 0;
    this.pendingBodyLen = null;
    this.resetHeaderScan();
  }

  private maybeCompactQueue(): void {
    if (this.headIdx >= this.chunks.length) {
      this.chunks = [];
      this.headIdx = 0;
      this.headOffset = 0;
      this.headerScanChunkIdx = 0;
      this.headerScanOffset = 0;
    } else if (this.headIdx >= 32 && this.headIdx * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headerScanChunkIdx = Math.max(0, this.headerScanChunkIdx - this.headIdx);
      this.headIdx = 0;
    }
  }

  private findHeaderSeparator(): number {
    const scanCap = Math.min(this.bufferedBytes, MAX_DAP_HEADER_BYTES + 4);
    if (scanCap < 4 || this.headIdx >= this.chunks.length) return -1;

    if (this.headerScanPos === 0) {
      const head = this.chunks[this.headIdx];
      const headAvail = head.length - this.headOffset;
      const headScanned = Math.min(headAvail, scanCap);
      const firstLimit = this.headOffset + headScanned;
      const headSlice =
        this.headOffset === 0 && firstLimit === head.length ? head : head.subarray(this.headOffset, firstLimit);
      const fastIdx = headSlice.indexOf("\r\n\r\n");
      if (fastIdx !== -1) return fastIdx;

      let state = 0;
      const tailStart = Math.max(0, headScanned - 3);
      for (let i = tailStart; i < headScanned; i++) {
        const b = headSlice[i];
        if (b === 13) state = state === 2 ? 3 : 1;
        else if (b === 10) state = state === 1 ? 2 : 0;
        else state = 0;
      }
      this.headerScanPos = headScanned;
      this.headerMatchState = state;
      if (firstLimit === head.length) {
        this.headerScanChunkIdx = this.headIdx + 1;
        this.headerScanOffset = 0;
      } else {
        this.headerScanChunkIdx = this.headIdx;
        this.headerScanOffset = firstLimit;
      }
    }

    let pos = this.headerScanPos;
    let state = this.headerMatchState;
    let chunkIdx = this.headerScanChunkIdx;
    let offset = this.headerScanOffset;

    while (chunkIdx < this.chunks.length && pos < scanCap) {
      const buf = this.chunks[chunkIdx];
      while (offset < buf.length && pos < scanCap) {
        const b = buf[offset++];
        if (b === 13) {
          state = state === 2 ? 3 : 1;
        } else if (b === 10) {
          if (state === 3) {
            return pos - 3;
          }
          state = state === 1 ? 2 : 0;
        } else {
          state = 0;
        }
        pos++;
      }
      if (offset >= buf.length) {
        chunkIdx++;
        offset = 0;
      }
    }

    this.headerScanChunkIdx = chunkIdx;
    this.headerScanOffset = offset;
    this.headerScanPos = pos;
    this.headerMatchState = state;
    return -1;
  }

  private consume(n: number): void {
    this.bufferedBytes -= n;
    let remaining = n;
    while (remaining > 0) {
      const head = this.chunks[this.headIdx];
      const avail = head.length - this.headOffset;
      if (remaining < avail) {
        this.headOffset += remaining;
        remaining = 0;
      } else {
        remaining -= avail;
        this.headIdx++;
        this.headOffset = 0;
      }
    }
    this.maybeCompactQueue();
  }

  private readContiguous(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    const head = this.chunks[this.headIdx];
    const avail = head.length - this.headOffset;
    if (avail >= n) {
      const slice = head.subarray(this.headOffset, this.headOffset + n);
      this.consume(n);
      return slice;
    }
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n) {
      const cur = this.chunks[this.headIdx];
      const curAvail = cur.length - this.headOffset;
      const take = Math.min(n - written, curAvail);
      cur.copy(out, written, this.headOffset, this.headOffset + take);
      written += take;
      this.consume(take);
    }
    return out;
  }

  private parseContentLength(headerStr: string): number | null {
    let contentLength: number | null = null;
    for (const line of headerStr.split("\r\n")) {
      if (line.includes("\r") || line.includes("\n")) {
        this.reset();
        throw new Error("Malformed DAP header line containing bare CR or LF");
      }
      const colonIdx = line.indexOf(":");
      if (colonIdx === -1) continue;
      if (line.slice(0, colonIdx).trim().toLowerCase() !== "content-length") continue;
      if (contentLength !== null) {
        this.reset();
        throw new Error("Duplicate DAP Content-Length header");
      }
      const rawValue = line.slice(colonIdx + 1).trim();
      if (!CONTENT_LENGTH_DIGIT_RE.test(rawValue)) {
        this.reset();
        throw new Error(`Malformed DAP Content-Length header: ${rawValue}`);
      }
      const len = Number.parseInt(rawValue, 10);
      if (!Number.isSafeInteger(len) || len < 0 || len > this.maxFrameBytes) {
        this.reset();
        throw new Error(`DAP frame Content-Length ${len} exceeds cap (${this.maxFrameBytes} bytes)`);
      }
      contentLength = len;
    }
    return contentLength;
  }

  push(chunk: Buffer): Array<Record<string, unknown>> {
    if (chunk.length === 0) return [];
    const safeChunk =
      chunk.buffer.byteLength > SLAB_DETACH_MIN_BYTES && chunk.buffer.byteLength > chunk.length * 4
        ? Buffer.from(chunk)
        : chunk;
    this.chunks.push(safeChunk);
    this.bufferedBytes += safeChunk.length;

    const messages: Array<Record<string, unknown>> = [];

    while (true) {
      if (this.pendingBodyLen === null) {
        const sepIdx = this.findHeaderSeparator();
        if (sepIdx === -1) {
          if (this.bufferedBytes > MAX_DAP_HEADER_BYTES) {
            this.reset();
            throw new Error(`DAP header exceeds ${MAX_DAP_HEADER_BYTES} bytes`);
          }
          break;
        }
        if (sepIdx > MAX_DAP_HEADER_BYTES) {
          this.reset();
          throw new Error(`DAP header exceeds ${MAX_DAP_HEADER_BYTES} bytes`);
        }
        const headerStr = this.readContiguous(sepIdx).toString("ascii");
        this.consume(4);
        this.resetHeaderScan();
        const len = this.parseContentLength(headerStr);
        if (len === null) {
          if (this.strictContentLength) {
            this.reset();
            throw new Error("Missing DAP Content-Length header");
          }
          continue;
        }
        this.pendingBodyLen = len;
      }

      if (this.bufferedBytes < this.pendingBodyLen) break;

      const bodyLen = this.pendingBodyLen;
      this.pendingBodyLen = null;
      const bodyBuf = this.readContiguous(bodyLen);
      this.resetHeaderScan();
      let body = "";
      try {
        body = UTF8_FATAL_DECODER.decode(bodyBuf);
        const parsed: unknown = JSON.parse(body, safeJsonReviver);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          messages.push(parsed as Record<string, unknown>);
        }
      } catch (err) {
        this.malformedFrameCount++;
        const error = err instanceof Error ? err : new Error(String(err));
        const rawBody = body || bodyBuf.toString("utf-8");
        this.onMalformedJson?.(error, rawBody);
      }
    }

    if (this.headIdx < this.chunks.length && this.headOffset > 0) {
      const head = this.chunks[this.headIdx];
      const rem = head.length - this.headOffset;
      if (head.buffer.byteLength > SLAB_DETACH_MIN_BYTES && head.buffer.byteLength > rem * 4) {
        const oldOffset = this.headOffset;
        this.chunks[this.headIdx] = Buffer.from(head.subarray(oldOffset));
        this.headOffset = 0;
        if (this.headerScanChunkIdx === this.headIdx) {
          this.headerScanOffset = Math.max(0, this.headerScanOffset - oldOffset);
        }
      }
    }

    return messages;
  }
}

function isLoopbackHostAddress(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1") return true;
  if (h.startsWith("127.")) {
    const parts = h.split(".");
    return parts.length === 4 && parts.every((p) => CONTENT_LENGTH_DIGIT_RE.test(p) && Number(p) >= 0 && Number(p) <= 255);
  }
  if (h.startsWith("::ffff:127.")) {
    const parts = h.slice("::ffff:".length).split(".");
    return parts.length === 4 && parts.every((p) => CONTENT_LENGTH_DIGIT_RE.test(p) && Number(p) >= 0 && Number(p) <= 255);
  }
  return false;
}

export function parseDlvListenEndpoint(
  output: string,
  opts?: { loopbackOnly?: boolean },
): { host: string; port: number } | null {
  const match = DLV_LISTEN_ENDPOINT_RE.exec(output);
  if (!match) return null;
  const host = match[1] ?? match[2];
  const port = Number.parseInt(match[3], 10);
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
  if (opts?.loopbackOnly && !isLoopbackHostAddress(host)) return null;
  return { host, port };
}

function isHighSurrogateCode(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function sanitizeDapField(raw: string, maxChars: number): string {
  const cleaned = raw
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC_RE, "")
    .replace(LINE_BREAK_RE, " ")
    .replace(CONTROL_CHARS_RE, "");
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 3) {
    let cut = Math.max(0, maxChars);
    if (cut > 0 && isHighSurrogateCode(cleaned.charCodeAt(cut - 1))) cut--;
    return cleaned.slice(0, cut);
  }
  let cut = maxChars - 3;
  if (cut > 0 && isHighSurrogateCode(cleaned.charCodeAt(cut - 1))) cut--;
  return `${cleaned.slice(0, cut)}...`;
}

function boundDapOutputBytes(text: string, maxBytes: number): string {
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
  if (lo > 0 && isHighSurrogateCode(text.charCodeAt(lo - 1))) {
    lo--;
  }
  const head = text.slice(0, lo);
  return useSuffix ? `${head}${suffix}` : head;
}

function resolveDapFormatLimits(opts?: DapFormatOptions): {
  maxItems: number;
  maxFieldChars: number;
  maxTotalBytes: number;
} {
  const maxItems =
    opts?.maxItems !== undefined && Number.isFinite(opts.maxItems) && opts.maxItems > 0
      ? Math.floor(opts.maxItems)
      : DEFAULT_DAP_FORMAT_MAX_ITEMS;
  const maxFieldChars =
    opts?.maxFieldChars !== undefined && Number.isFinite(opts.maxFieldChars) && opts.maxFieldChars > 0
      ? Math.floor(opts.maxFieldChars)
      : DEFAULT_DAP_FORMAT_MAX_FIELD_CHARS;
  const maxTotalBytes =
    opts?.maxTotalBytes !== undefined && Number.isFinite(opts.maxTotalBytes) && opts.maxTotalBytes > 0
      ? Math.floor(opts.maxTotalBytes)
      : DEFAULT_DAP_FORMAT_MAX_TOTAL_BYTES;
  return { maxItems, maxFieldChars, maxTotalBytes };
}

export function formatStackFrames(frames: DapStackFrame[], opts?: DapFormatOptions): string {
  if (frames.length === 0) return "(no stack frames)";
  const { maxItems, maxFieldChars, maxTotalBytes } = resolveDapFormatLimits(opts);
  const shown = frames.length > maxItems ? frames.slice(0, maxItems) : frames;
  const lines = shown.map((f) => {
    const rawLoc = f.source?.path ?? f.source?.name ?? "<unknown>";
    const loc = sanitizeDapField(String(rawLoc), maxFieldChars);
    const name = sanitizeDapField(String(f.name ?? "<unnamed>"), maxFieldChars);
    const line = Number.isFinite(f.line) ? f.line : 0;
    const column = Number.isFinite(f.column) ? f.column : 0;
    return `#${f.id} ${name} at ${loc}:${line}:${column}`;
  });
  if (frames.length > maxItems) {
    lines.push(`(+ ${frames.length - maxItems} more omitted)`);
  }
  return boundDapOutputBytes(lines.join("\n"), maxTotalBytes);
}

export function formatVariables(vars: DapVariable[], opts?: DapFormatOptions): string {
  if (vars.length === 0) return "(no variables)";
  const { maxItems, maxFieldChars, maxTotalBytes } = resolveDapFormatLimits(opts);
  const shown = vars.length > maxItems ? vars.slice(0, maxItems) : vars;
  const lines = shown.map((v) => {
    const name = sanitizeDapField(String(v.name ?? "<unnamed>"), maxFieldChars);
    const typePart = v.type ? `: ${sanitizeDapField(String(v.type), maxFieldChars)}` : "";
    const value = sanitizeDapField(String(v.value ?? ""), maxFieldChars);
    const refPart = v.variablesReference > 0 ? ` [ref=${v.variablesReference}]` : "";
    return `${name}${typePart} = ${value}${refPart}`;
  });
  if (vars.length > maxItems) {
    lines.push(`(+ ${vars.length - maxItems} more omitted)`);
  }
  return boundDapOutputBytes(lines.join("\n"), maxTotalBytes);
}
