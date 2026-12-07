/**
 * Self-hosted DAP (Debug Adapter Protocol) Client Core (zero external deps).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const CONTENT_LENGTH_DIGIT_RE = /^\d+$/;
const HEADER_LINE_SPLIT_RE = /\r?\n/;
const DLV_LISTEN_ENDPOINT_RE = /listening at:\s*(?:\[([0-9a-fA-F:]+)\]|([^\s:\[\]]+)):(\d+)(?=\s|$)/i;

const MAX_DAP_CONFIG_BYTES = 1024 * 1024;
const MAX_DAP_CONFIG_BYTES_BIGINT = 1024n * 1024n;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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

let cachedDefaultDapConfig: { path: string; mtimeNs: bigint; size: bigint; config: DapConfig } | undefined;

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
        out[key] = defaults[key];
      }
    }
  }
  if (params.pid !== undefined) {
    out.processId = params.pid;
  }
  if (params.program !== undefined) {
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

function resolveRootDir(hintOrFile: string | undefined, markers: string[], cwd: string): string {
  const absCwd = path.resolve(cwd);
  const safeMarkers = markers.filter(isSafeRootMarker);
  if (!hintOrFile || safeMarkers.length === 0) return absCwd;
  const absHint = path.resolve(absCwd, hintOrFile);
  const isDir = fs.statSync(absHint, { throwIfNoEntry: false })?.isDirectory() ?? false;
  let cur = isDir ? absHint : path.dirname(absHint);
  while (true) {
    if (safeMarkers.some((m) => fs.existsSync(path.join(cur, m)))) {
      return cur;
    }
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
  private headOffset = 0;
  private bufferedBytes = 0;
  private pendingBodyLen: number | null = null;

  constructor(private readonly maxFrameBytes = MAX_DAP_FRAME_BYTES) {}

  reset(): void {
    this.chunks = [];
    this.headOffset = 0;
    this.bufferedBytes = 0;
    this.pendingBodyLen = null;
  }

  private findHeaderSeparator(): number {
    if (this.chunks.length === 0) return -1;
    const head = this.chunks[0];
    const headAvail = head.length - this.headOffset;
    const scanCap = MAX_DAP_HEADER_BYTES + 4;
    const firstLimit = Math.min(head.length, this.headOffset + scanCap);
    const fastIdx = head.subarray(this.headOffset, firstLimit).indexOf("\r\n\r\n");
    if (fastIdx !== -1) return fastIdx;
    if (this.chunks.length === 1 || headAvail >= scanCap) return -1;

    // Cross-chunk fallback: start up to 3 bytes before end of head chunk so split \r\n\r\n is found.
    const startSkip = Math.max(0, headAvail - 3);
    let pos = startSkip;
    let state = 0;
    let chunkIdx = 0;
    let offset = this.headOffset + startSkip;

    while (chunkIdx < this.chunks.length && pos < scanCap) {
      const buf = this.chunks[chunkIdx];
      while (offset < buf.length && pos < scanCap) {
        const b = buf[offset++];
        if (state === 0) {
          if (b === 13) state = 1;
        } else if (state === 1) {
          if (b === 10) state = 2;
          else if (b !== 13) state = 0;
        } else if (state === 2) {
          if (b === 13) state = 3;
          else state = 0;
        } else {
          if (b === 10) return pos - 3;
          state = b === 13 ? 1 : 0;
        }
        pos++;
      }
      chunkIdx++;
      offset = 0;
    }
    return -1;
  }

  private consume(n: number): void {
    this.bufferedBytes -= n;
    let remaining = n;
    while (remaining > 0) {
      const head = this.chunks[0];
      const avail = head.length - this.headOffset;
      if (remaining < avail) {
        this.headOffset += remaining;
        remaining = 0;
      } else {
        remaining -= avail;
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
  }

  private readContiguous(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    const head = this.chunks[0];
    const avail = head.length - this.headOffset;
    if (avail >= n) {
      const slice = head.subarray(this.headOffset, this.headOffset + n);
      this.consume(n);
      return slice;
    }
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n) {
      const cur = this.chunks[0];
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
    for (const line of headerStr.split(HEADER_LINE_SPLIT_RE)) {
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
        const len = this.parseContentLength(headerStr);
        if (len === null) {
          continue;
        }
        this.pendingBodyLen = len;
      }

      if (this.bufferedBytes < this.pendingBodyLen) break;

      const bodyLen = this.pendingBodyLen;
      this.pendingBodyLen = null;
      const body = this.readContiguous(bodyLen).toString("utf-8");
      try {
        const parsed: unknown = JSON.parse(body);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          messages.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Skip malformed DAP payload.
      }
    }

    if (this.chunks.length > 0 && this.headOffset > 0) {
      const head = this.chunks[0];
      const rem = head.length - this.headOffset;
      if (head.buffer.byteLength > SLAB_DETACH_MIN_BYTES && head.buffer.byteLength > rem * 4) {
        this.chunks[0] = Buffer.from(head.subarray(this.headOffset));
        this.headOffset = 0;
      }
    }

    return messages;
  }
}

export function parseDlvListenEndpoint(output: string): { host: string; port: number } | null {
  const match = DLV_LISTEN_ENDPOINT_RE.exec(output);
  if (!match) return null;
  const host = match[1] ?? match[2];
  const port = Number.parseInt(match[3], 10);
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

export function formatStackFrames(frames: DapStackFrame[]): string {
  if (frames.length === 0) return "(no stack frames)";
  return frames
    .map((f) => {
      const loc = f.source?.path ?? f.source?.name ?? "<unknown>";
      const line = Number.isFinite(f.line) ? f.line : 0;
      const column = Number.isFinite(f.column) ? f.column : 0;
      return `#${f.id} ${f.name} at ${loc}:${line}:${column}`;
    })
    .join("\n");
}

export function formatVariables(vars: DapVariable[]): string {
  if (vars.length === 0) return "(no variables)";
  return vars
    .map((v) => {
      const typePart = v.type ? `: ${v.type}` : "";
      const refPart = v.variablesReference > 0 ? ` [ref=${v.variablesReference}]` : "";
      return `${v.name}${typePart} = ${v.value}${refPart}`;
    })
    .join("\n");
}
