/**
 * Self-hosted LSP Client Core (JSON-RPC 2.0 over stdio, zero external deps).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ENV_KEY_SEP_RE = /[^A-Z0-9]+/g;
const FILE_URI_RE = /^file:\/\//i;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const FORBIDDEN_URI_ENCODINGS_RE = /%(?:2f|5c|00)/i;
const DIGITS_ONLY_RE = /^\d+$/;
const BARE_LF_RE = /(?:^|[^\r])\n/;
const NEWLINE_RE = /\r?\n/g;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

const GIT_OPT_WITH_ARG = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--list-cmds",
]);

const ENV_OPT_WITH_ARG = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);
const SUDO_OPT_WITH_ARG = new Set(["-u", "--user", "-g", "--group", "-C", "-p", "-h", "-r", "-t", "-U"]);

const LANGUAGE_ID_BY_EXT = new Map<string, string>([
  [".go", "go"],
  [".rs", "rust"],
  [".ts", "typescript"],
  [".tsx", "typescriptreact"],
  [".mts", "typescript"],
  [".cts", "typescript"],
  [".js", "javascript"],
  [".jsx", "javascriptreact"],
  [".mjs", "javascript"],
  [".cjs", "javascript"],
  [".py", "python"],
  [".pyi", "python"],
  [".c", "c"],
  [".cc", "cpp"],
  [".cpp", "cpp"],
  [".cxx", "cpp"],
  [".h", "c"],
  [".hpp", "cpp"],
  [".hxx", "cpp"],
  [".sh", "shellscript"],
  [".bash", "shellscript"],
  [".zsh", "shellscript"],
  [".nix", "nix"],
]);

const LANGUAGE_ID_BY_BASENAME = new Map<string, string>([
  ["go.mod", "go.mod"],
  ["go.work", "go.work"],
]);

export type LspPositionEncoding = "utf-16" | "utf-8" | "utf-32";

export interface LspParserOptions {
  onMalformedJson?: (err: Error, rawBody: string) => void;
}

// Pi's jiti rewrites only `import.meta.<prop>` for sync require() (bare `import.meta` is a SyntaxError
// there); jiti and Bun both define `__dirname`, so `import.meta.dir` is not needed.
const MODULE_DIR =
  typeof __dirname === "string" && __dirname.startsWith("/") && !__dirname.startsWith("/data:")
    ? __dirname
    : import.meta.url.startsWith("file://")
      ? path.dirname(fileURLToPath(import.meta.url))
      : path.join(os.homedir(), ".pi", "agent", "extensions", "lib");

export interface LspServerConfig {
  command: string;
  fallbackCommand?: string;
  args?: string[];
  fileTypes: string[];
  rootMarkers?: string[];
  settings?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
}

export interface LspConfig {
  idleTimeoutMs?: number;
  servers: Record<string, LspServerConfig>;
}

export interface LspDiagnostic {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  severity?: number;
  message: string;
  source?: string;
  code?: string | number;
}

export interface LspTextEdit {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  newText: string;
}

const MAX_LSP_CONFIG_BYTES = 1024 * 1024;

function sanitizeJsonReviver(key: string, value: unknown): unknown {
  return UNSAFE_JSON_KEYS.has(key) ? undefined : value;
}

function readBoundedRegularFileSync(filePath: string, maxBytes: number): string | null {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const toRead = Math.min(buf.length, maxBytes + 1 - total);
      const n = fs.readSync(fd, buf, 0, toRead, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    if (total === 0) return "";
    return (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total)).toString("utf-8");
  } finally {
    fs.closeSync(fd);
  }
}

export function loadLspConfig(candidatePaths?: string[]): LspConfig {
  const paths = candidatePaths ?? [
    path.join(os.homedir(), ".pi", "agent", "lsp.json"),
    path.resolve(MODULE_DIR, "..", "..", "lsp.json"),
  ];
  for (const p of paths) {
    try {
      const raw = readBoundedRegularFileSync(p, MAX_LSP_CONFIG_BYTES);
      if (raw === null) continue;
      const parsed = JSON.parse(raw, sanitizeJsonReviver) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        "servers" in parsed &&
        parsed.servers &&
        typeof parsed.servers === "object" &&
        !Array.isArray(parsed.servers)
      ) {
        return parsed as LspConfig;
      }
    } catch {
      // Fall through to next candidate.
    }
  }
  return { idleTimeoutMs: 300_000, servers: {} };
}

function splitCommandArgs(raw: string): string[] {
  const args: string[] = [];
  let cur = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        const next = raw[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          cur += next;
          i++;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\") {
      inToken = true;
      if (i + 1 < raw.length) {
        cur += raw[++i];
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (quote !== null) {
    throw new Error("Unterminated quote in LSP command override");
  }
  if (inToken) {
    args.push(cur);
  }
  return args;
}

export function resolveServerCommandOverride(
  serverName: string,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[] } | null {
  const envKey = `PI_${serverName.toUpperCase().replace(ENV_KEY_SEP_RE, "_")}_LSP_COMMAND`;
  const raw = env[envKey];
  if (!raw || !raw.trim()) return null;
  if (raw.includes("\0")) {
    throw new Error(`Invalid ${envKey}: command override contains NUL byte`);
  }
  const parts = splitCommandArgs(raw.trim());
  if (parts.length === 0 || !parts[0]) return null;
  return { command: parts[0], args: parts.slice(1) };
}

function isSafePathSegment(m: unknown): m is string {
  return (
    typeof m === "string" &&
    m.length > 0 &&
    m !== "." &&
    m !== ".." &&
    !m.includes("/") &&
    !m.includes("\\") &&
    !m.includes("\0")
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

export function matchLspServerForFile(
  config: LspConfig,
  filePath: string,
  cwd: string,
): { serverName: string; server: LspServerConfig; rootDir: string } | null {
  const base = path.basename(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const absCwd = path.resolve(cwd);
  const absFile = path.resolve(absCwd, filePath);
  const fileInsideCwd = absFile === absCwd || absFile.startsWith(absCwd + path.sep);

  for (const [serverName, server] of Object.entries(config.servers || {})) {
    if (!server || !Array.isArray(server.fileTypes)) continue;
    const matches = server.fileTypes.some((ft) => typeof ft === "string" && (ft === base || ft.toLowerCase() === ext));
    if (!matches) continue;

    let rootDir = absCwd;
    const rawMarkers = Array.isArray(server.rootMarkers) ? server.rootMarkers : [];
    const markers = rawMarkers.filter(isSafePathSegment);
    if (markers.length > 0) {
      let cur = path.dirname(absFile);
      while (true) {
        if (!isDisallowedAutoRoot(cur, absCwd) && markers.some((m) => fs.existsSync(path.join(cur, m)))) {
          rootDir = cur;
          break;
        }
        if (fileInsideCwd && cur === absCwd) break;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
    return { serverName, server, rootDir };
  }
  return null;
}

export function encodeLspMessage(payload: unknown): Buffer {
  const json = JSON.stringify(payload);
  if (json === undefined) {
    throw new Error("LSP payload is not JSON-serializable");
  }
  const bodyLen = Buffer.byteLength(json, "utf-8");
  if (bodyLen > MAX_LSP_FRAME_BYTES) {
    throw new Error(`LSP frame body ${bodyLen} exceeds cap (${MAX_LSP_FRAME_BYTES} bytes)`);
  }
  const header = `Content-Length: ${bodyLen}\r\n\r\n`;
  const out = Buffer.allocUnsafe(header.length + bodyLen);
  out.write(header, 0, header.length, "ascii");
  out.write(json, header.length, bodyLen, "utf-8");
  return out;
}

export const MAX_LSP_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_LSP_HEADER_BYTES = 16 * 1024;

export function uriToFilePath(uriOrPath: string): string {
  if (uriOrPath.includes("\0")) {
    throw new Error("Refusing file path containing NUL byte");
  }
  if (FILE_URI_RE.test(uriOrPath)) {
    if (FORBIDDEN_URI_ENCODINGS_RE.test(uriOrPath)) {
      throw new Error(`Refusing file URI with forbidden percent-encoding: ${uriOrPath}`);
    }
    const parsed = new URL(uriOrPath);
    const host = parsed.hostname.toLowerCase();
    if (host !== "" && host !== "localhost") {
      throw new Error(`Refusing non-local file URI host: ${parsed.hostname}`);
    }
    if (FORBIDDEN_URI_ENCODINGS_RE.test(parsed.pathname)) {
      throw new Error(`Refusing file URI with forbidden percent-encoding: ${uriOrPath}`);
    }
    const resolved = fileURLToPath(parsed);
    if (resolved.includes("\0")) {
      throw new Error("Refusing file URI decoding to NUL byte");
    }
    return resolved;
  }
  return uriOrPath;
}

function realpathNearestAncestor(absPath: string): string {
  try {
    return fs.realpathSync(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return absPath;
    }
  }

  const tail: string[] = [];
  let cur = absPath;
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) {
      return absPath;
    }
    tail.push(path.basename(cur));
    cur = parent;
    try {
      const resolvedAncestor = fs.realpathSync(cur);
      tail.reverse();
      return path.join(resolvedAncestor, ...tail);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return absPath;
      }
    }
  }
}

export function canonicalizeFileUri(uriOrPath: string, cwd?: string): string {
  if (!uriOrPath) return uriOrPath;
  if (URI_SCHEME_RE.test(uriOrPath) && !FILE_URI_RE.test(uriOrPath)) {
    return uriOrPath;
  }
  const rawPath = uriToFilePath(uriOrPath);
  const abs = cwd && !path.isAbsolute(rawPath) ? path.resolve(cwd, rawPath) : path.resolve(rawPath);
  return pathToFileURL(realpathNearestAncestor(abs)).href;
}

export class LspMessageParser {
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
  private readonly onMalformedJson?: (err: Error, rawBody: string) => void;
  public malformedFrameCount = 0;

  constructor(
    maxFrameBytesOrOptions: number | LspParserOptions = MAX_LSP_FRAME_BYTES,
    options?: LspParserOptions,
  ) {
    if (typeof maxFrameBytesOrOptions === "number") {
      this.maxFrameBytes = maxFrameBytesOrOptions;
      this.onMalformedJson = options?.onMalformedJson;
    } else {
      this.maxFrameBytes = MAX_LSP_FRAME_BYTES;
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

  private maybeDetachHeadSlab(): void {
    if (this.headIdx >= this.chunks.length) return;
    const head = this.chunks[this.headIdx];
    const rem = head.length - this.headOffset;
    const slab = head.buffer.byteLength;
    if (slab > 4096 && slab > rem * 4) {
      const oldOffset = this.headOffset;
      this.chunks[this.headIdx] = Buffer.from(head.subarray(oldOffset));
      this.headOffset = 0;
      if (this.headerScanChunkIdx === this.headIdx) {
        this.headerScanOffset = Math.max(0, this.headerScanOffset - oldOffset);
      }
    }
  }

  private findHeaderEnd(): number {
    const limit = Math.min(this.bufferedBytes, MAX_LSP_HEADER_BYTES + 4);
    if (limit < 4 || this.headIdx >= this.chunks.length) return -1;

    if (this.headerScanPos === 0) {
      const head = this.chunks[this.headIdx];
      const headAvail = head.length - this.headOffset;
      const headScanned = Math.min(headAvail, limit);
      const headScanEnd = this.headOffset + headScanned;
      const headSlice =
        this.headOffset === 0 && headScanEnd === head.length ? head : head.subarray(this.headOffset, headScanEnd);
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
      if (headScanEnd === head.length) {
        this.headerScanChunkIdx = this.headIdx + 1;
        this.headerScanOffset = 0;
      } else {
        this.headerScanChunkIdx = this.headIdx;
        this.headerScanOffset = headScanEnd;
      }
    }

    let pos = this.headerScanPos;
    let state = this.headerMatchState;
    let c = this.headerScanChunkIdx;
    let i = this.headerScanOffset;

    while (c < this.chunks.length && pos < limit) {
      const buf = this.chunks[c];
      while (i < buf.length && pos < limit) {
        const b = buf[i++];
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
      if (i >= buf.length) {
        c++;
        i = 0;
      }
    }

    this.headerScanChunkIdx = c;
    this.headerScanOffset = i;
    this.headerScanPos = pos;
    this.headerMatchState = state;
    return -1;
  }

  private consumeBytes(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    const head = this.chunks[this.headIdx];
    const headAvail = head.length - this.headOffset;
    if (n <= headAvail) {
      const out = head.subarray(this.headOffset, this.headOffset + n);
      this.headOffset += n;
      this.bufferedBytes -= n;
      if (this.headOffset === head.length) {
        this.headIdx++;
        this.headOffset = 0;
      }
      this.maybeCompactQueue();
      return out;
    }

    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n) {
      const cur = this.chunks[this.headIdx];
      const avail = cur.length - this.headOffset;
      const take = Math.min(avail, n - written);
      cur.copy(out, written, this.headOffset, this.headOffset + take);
      written += take;
      this.headOffset += take;
      this.bufferedBytes -= take;
      if (this.headOffset === cur.length) {
        this.headIdx++;
        this.headOffset = 0;
      }
    }
    this.maybeCompactQueue();
    return out;
  }

  private skipBytes(n: number): void {
    let rem = n;
    while (rem > 0) {
      const cur = this.chunks[this.headIdx];
      const avail = cur.length - this.headOffset;
      if (rem < avail) {
        this.headOffset += rem;
        this.bufferedBytes -= rem;
        rem = 0;
      } else {
        rem -= avail;
        this.bufferedBytes -= avail;
        this.headIdx++;
        this.headOffset = 0;
      }
    }
    this.maybeCompactQueue();
  }

  push(chunk: Buffer): unknown[] {
    if (chunk.length === 0) return [];
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.length;
    const messages: unknown[] = [];

    while (true) {
      if (this.pendingBodyLen === null) {
        const headerEnd = this.findHeaderEnd();
        if (headerEnd === -1) {
          if (this.bufferedBytes > MAX_LSP_HEADER_BYTES) {
            this.reset();
            throw new Error(`LSP header exceeds ${MAX_LSP_HEADER_BYTES} bytes`);
          }
          break;
        }
        if (headerEnd > MAX_LSP_HEADER_BYTES) {
          this.reset();
          throw new Error(`LSP header exceeds ${MAX_LSP_HEADER_BYTES} bytes`);
        }

        const header = this.consumeBytes(headerEnd).toString("ascii");
        this.skipBytes(4);
        this.resetHeaderScan();

        let contentLength: number | null = null;
        for (const line of header.split("\r\n")) {
          if (line.includes("\r") || line.includes("\n")) {
            this.reset();
            throw new Error("Malformed LSP header line containing bare CR or LF");
          }
          if (!line) continue;
          const colonIdx = line.indexOf(":");
          if (colonIdx === -1) continue;
          const name = line.slice(0, colonIdx).trim().toLowerCase();
          if (name !== "content-length") continue;
          if (contentLength !== null) {
            this.reset();
            throw new Error("Duplicate LSP Content-Length header");
          }
          const rawVal = line.slice(colonIdx + 1).trim();
          if (!DIGITS_ONLY_RE.test(rawVal)) {
            this.reset();
            throw new Error(`Malformed LSP Content-Length header: ${rawVal}`);
          }
          const len = Number.parseInt(rawVal, 10);
          if (!Number.isSafeInteger(len) || len < 0 || len > this.maxFrameBytes) {
            this.reset();
            throw new Error(`LSP frame Content-Length ${len} exceeds cap (${this.maxFrameBytes} bytes)`);
          }
          contentLength = len;
        }
        if (contentLength === null) {
          this.reset();
          throw new Error("Missing LSP Content-Length header");
        }
        this.pendingBodyLen = contentLength;
      }

      if (this.bufferedBytes < this.pendingBodyLen) break;

      const bodyLen = this.pendingBodyLen;
      this.pendingBodyLen = null;
      const bodyBuf = this.consumeBytes(bodyLen);
      this.resetHeaderScan();
      let jsonText = "";
      try {
        jsonText = UTF8_FATAL_DECODER.decode(bodyBuf);
        const parsed: unknown = JSON.parse(jsonText, sanitizeJsonReviver);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          messages.push(parsed);
        }
      } catch (err) {
        this.malformedFrameCount++;
        const error = err instanceof Error ? err : new Error(String(err));
        const rawBody = jsonText || bodyBuf.toString("utf-8");
        this.onMalformedJson?.(error, rawBody);
      }
    }

    this.maybeDetachHeadSlab();
    return messages;
  }
}

function resolveLineColumnOffset(
  content: string,
  lineStart: number,
  lineBodyEnd: number,
  character: number,
  encoding: LspPositionEncoding = "utf-16",
): number {
  const safeChar = Number.isNaN(character) ? 0 : character;
  if (safeChar <= 0) return lineStart;
  if (!Number.isFinite(safeChar)) return lineBodyEnd;
  const targetCol = Math.floor(safeChar);

  if (encoding === "utf-16") {
    const lineBodyLen = lineBodyEnd - lineStart;
    let col = Math.min(targetCol, lineBodyLen);
    // Avoid splitting a UTF-16 surrogate pair if an out-of-alignment offset lands mid-pair.
    if (col > 0 && col < lineBodyLen) {
      const prev = content.charCodeAt(lineStart + col - 1);
      const curr = content.charCodeAt(lineStart + col);
      if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
        col -= 1;
      }
    }
    return lineStart + col;
  }

  if (encoding === "utf-8") {
    let idx = lineStart;
    let bytes = 0;
    while (idx < lineBodyEnd && bytes < targetCol) {
      const cu = content.charCodeAt(idx);
      let step = 1;
      let byteLen: number;
      if (cu < 0x80) {
        byteLen = 1;
      } else if (cu < 0x800) {
        byteLen = 2;
      } else if (
        cu >= 0xd800 &&
        cu <= 0xdbff &&
        idx + 1 < lineBodyEnd &&
        content.charCodeAt(idx + 1) >= 0xdc00 &&
        content.charCodeAt(idx + 1) <= 0xdfff
      ) {
        step = 2;
        byteLen = 4;
      } else {
        byteLen = 3;
      }
      if (bytes + byteLen > targetCol) break;
      bytes += byteLen;
      idx += step;
    }
    return idx;
  }

  // utf-32: count Unicode code points
  let idx = lineStart;
  let cp = 0;
  while (idx < lineBodyEnd && cp < targetCol) {
    const cu = content.charCodeAt(idx);
    if (
      cu >= 0xd800 &&
      cu <= 0xdbff &&
      idx + 1 < lineBodyEnd &&
      content.charCodeAt(idx + 1) >= 0xdc00 &&
      content.charCodeAt(idx + 1) <= 0xdfff
    ) {
      idx += 2;
    } else {
      idx += 1;
    }
    cp++;
  }
  return idx;
}

function computeLineStarts(content: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < content.length; i++) {
    const ch = content.charCodeAt(i);
    if (ch === 10) {
      starts.push(i + 1);
    } else if (ch === 13) {
      if (i + 1 < content.length && content.charCodeAt(i + 1) === 10) {
        i++;
      }
      starts.push(i + 1);
    }
  }
  return starts;
}

function positionToOffsetWithLineStarts(
  content: string,
  lineStarts: number[],
  line: number,
  character: number,
  encoding: LspPositionEncoding = "utf-16",
): number {
  if (Number.isNaN(line) || line < 0) return 0;
  if (!Number.isFinite(line)) return content.length;
  const targetLine = Math.floor(line);
  if (targetLine >= lineStarts.length) return content.length;
  const lineStart = lineStarts[targetLine];
  let lineBodyEnd = targetLine + 1 < lineStarts.length ? lineStarts[targetLine + 1] : content.length;
  if (targetLine + 1 < lineStarts.length) {
    if (lineBodyEnd > lineStart && content.charCodeAt(lineBodyEnd - 1) === 10) lineBodyEnd--;
    if (lineBodyEnd > lineStart && content.charCodeAt(lineBodyEnd - 1) === 13) lineBodyEnd--;
  }
  return resolveLineColumnOffset(content, lineStart, lineBodyEnd, character, encoding);
}

export function positionToOffset(
  content: string,
  line: number,
  character: number,
  encoding: LspPositionEncoding = "utf-16",
): number {
  if (Number.isNaN(line) || line < 0) return 0;
  if (!Number.isFinite(line)) return content.length;
  const targetLine = Math.floor(line);
  let curLine = 0;
  let i = 0;
  const len = content.length;
  while (curLine < targetLine && i < len) {
    const ch = content.charCodeAt(i);
    if (ch === 10) {
      curLine++;
      i++;
    } else if (ch === 13) {
      if (i + 1 < len && content.charCodeAt(i + 1) === 10) i += 2;
      else i++;
      curLine++;
    } else {
      i++;
    }
  }
  if (curLine < targetLine) return len;
  const lineStart = i;
  let lineBodyEnd = i;
  while (lineBodyEnd < len) {
    const ch = content.charCodeAt(lineBodyEnd);
    if (ch === 10 || ch === 13) break;
    lineBodyEnd++;
  }
  return resolveLineColumnOffset(content, lineStart, lineBodyEnd, character, encoding);
}

export function applyNonOverlappingTextEdits(
  content: string,
  edits: LspTextEdit[],
  encoding: LspPositionEncoding = "utf-16",
): string {
  if (edits.length === 0) return content;
  const isCrlf = content.includes("\r\n") && !BARE_LF_RE.test(content);
  const lineStarts = edits.length > 1 ? computeLineStarts(content) : null;
  const spans = edits.map((e, index) => {
    const start = lineStarts
      ? positionToOffsetWithLineStarts(content, lineStarts, e.range.start.line, e.range.start.character, encoding)
      : positionToOffset(content, e.range.start.line, e.range.start.character, encoding);
    const end = lineStarts
      ? positionToOffsetWithLineStarts(content, lineStarts, e.range.end.line, e.range.end.character, encoding)
      : positionToOffset(content, e.range.end.line, e.range.end.character, encoding);
    if (end < start) {
      throw new Error("Refusing to apply inverted LSP TextEdit range.");
    }
    return {
      start,
      end,
      index,
      newText: isCrlf ? e.newText.replace(NEWLINE_RE, "\r\n") : e.newText,
    };
  });
  spans.sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].start < spans[i - 1].end) {
      throw new Error("Refusing to apply overlapping LSP TextEdits.");
    }
  }
  const parts: string[] = [];
  let cursor = 0;
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    if (span.start > cursor) {
      parts.push(content.slice(cursor, span.start));
    }
    parts.push(span.newText);
    cursor = span.end;
  }
  if (cursor < content.length) {
    parts.push(content.slice(cursor));
  }
  return parts.join("");
}

export function formatDiagnosticsReport(
  filePath: string,
  diagnostics: LspDiagnostic[],
  errorsOnly = false,
  maxItems?: number,
): string {
  const filtered = errorsOnly ? diagnostics.filter((d) => (d.severity ?? 1) === 1) : diagnostics;
  if (filtered.length === 0) return "";
  const label = (sev?: number) => (sev === 1 ? "ERROR" : sev === 2 ? "WARN" : sev === 3 ? "INFO" : "HINT");
  const limit = maxItems !== undefined && Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : 0;
  const shown = limit > 0 && filtered.length > limit ? filtered.slice(0, limit) : filtered;
  const body = shown
    .map((d) => {
      const ln = d.range.start.line + 1;
      const col = d.range.start.character + 1;
      const src = d.source ? `[${d.source}] ` : "";
      return `${filePath}:${ln}:${col}: ${label(d.severity)} ${src}${d.message}`;
    })
    .join("\n");
  return shown.length < filtered.length ? `${body}\n(+ ${filtered.length - shown.length} more diagnostic(s) omitted)` : body;
}

export interface DeltaDiagnosticsResult {
  added: LspDiagnostic[];
  persistedCount: number;
  resolvedCount: number;
}

export function diagnosticFingerprint(d: LspDiagnostic): string {
  const line = d.range?.start?.line ?? -1;
  const ch = d.range?.start?.character ?? -1;
  return `${d.severity ?? 1}:${line}:${ch}:${d.source ?? ""}:${d.code ?? ""}:${d.message}`;
}

export function computeDeltaDiagnostics(
  prev: LspDiagnostic[],
  next: LspDiagnostic[],
  errorsOnly = true,
): DeltaDiagnosticsResult {
  const prevCounts = new Map<string, number>();
  let prevTotal = 0;
  for (let i = 0; i < prev.length; i++) {
    const d = prev[i];
    if (errorsOnly && (d.severity ?? 1) !== 1) continue;
    const fp = diagnosticFingerprint(d);
    prevCounts.set(fp, (prevCounts.get(fp) ?? 0) + 1);
    prevTotal++;
  }

  const added: LspDiagnostic[] = [];
  let persistedCount = 0;
  for (let i = 0; i < next.length; i++) {
    const d = next[i];
    if (errorsOnly && (d.severity ?? 1) !== 1) continue;
    const fp = diagnosticFingerprint(d);
    const remaining = prevCounts.get(fp) ?? 0;
    if (remaining > 0) {
      prevCounts.set(fp, remaining - 1);
      persistedCount++;
    } else {
      added.push(d);
    }
  }

  const resolvedCount = prevTotal - persistedCount;
  return { added, persistedCount, resolvedCount };
}

export function formatDeltaDiagnosticsReport(
  filePath: string,
  delta: DeltaDiagnosticsResult,
  errorsOnly = true,
  maxItems?: number,
): string {
  if (delta.added.length === 0) {
    return delta.resolvedCount > 0
      ? `[LSP delta] ${filePath}: resolved ${delta.resolvedCount} diagnostic(s); ${delta.persistedCount} pre-existing.`
      : "";
  }
  const body = formatDiagnosticsReport(filePath, delta.added, errorsOnly, maxItems);
  const tail =
    delta.persistedCount > 0 ? `\n(+ ${delta.persistedCount} pre-existing unchanged diagnostic(s) suppressed)` : "";
  return `${body}${tail}`;
}

export function formatHonestyNotice(
  serverName: string,
  reason: "cold" | "timeout" | "unavailable",
  detail?: string,
): string {
  const suffix = detail ? `: ${detail}` : "";
  return `[LSP diagnostics: unconfirmed (${serverName}: ${reason}${suffix})]`;
}

function tokenizeShellSegments(cmd: string): string[][] {
  const segments: string[][] = [];
  let currentSeg: string[] = [];
  let tok = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  const flushToken = () => {
    if (inToken) {
      currentSeg.push(tok);
      tok = "";
      inToken = false;
    }
  };
  const flushSegment = () => {
    flushToken();
    if (currentSeg.length > 0) {
      segments.push(currentSeg);
      currentSeg = [];
    }
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else tok += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < cmd.length) {
        const next = cmd[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          tok += next;
          i++;
        } else {
          tok += ch;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        tok += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      inToken = true;
      tok += cmd[++i];
      continue;
    }
    if (ch === "\n" || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      flushSegment();
      if ((ch === "&" && cmd[i + 1] === "&") || (ch === "|" && cmd[i + 1] === "|")) {
        i++;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }
    tok += ch;
    inToken = true;
  }
  flushSegment();
  return segments;
}

function segmentInvokesGitCommitOrPush(tokens: string[]): boolean {
  let idx = 0;
  while (idx < tokens.length) {
    const cur = tokens[idx];
    if (ENV_ASSIGN_RE.test(cur)) {
      idx++;
      continue;
    }
    const base = path.posix.basename(cur);
    if (base === "env") {
      idx++;
      while (idx < tokens.length) {
        const arg = tokens[idx];
        if (arg === "--") {
          idx++;
          break;
        }
        if (ENV_OPT_WITH_ARG.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith("-") || ENV_ASSIGN_RE.test(arg)) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "command" || base === "exec" || base === "nohup" || base === "time") {
      idx++;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        if (tokens[idx] === "--") {
          idx++;
          break;
        }
        idx++;
      }
      continue;
    }
    if (base === "nice") {
      idx++;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        if (tokens[idx] === "-n" || tokens[idx] === "--adjustment") idx += 2;
        else idx++;
      }
      continue;
    }
    if (base === "sudo") {
      idx++;
      while (idx < tokens.length) {
        const arg = tokens[idx];
        if (arg === "--") {
          idx++;
          break;
        }
        if (SUDO_OPT_WITH_ARG.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith("-") || ENV_ASSIGN_RE.test(arg)) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }

  if (idx >= tokens.length) return false;
  const cmdBase = path.posix.basename(tokens[idx]);
  if (cmdBase !== "git") return false;
  idx++;

  while (idx < tokens.length) {
    const arg = tokens[idx];
    if (arg === "--") return false;
    if (arg.startsWith("-")) {
      if (GIT_OPT_WITH_ARG.has(arg)) {
        idx += 2;
      } else {
        idx++;
      }
      continue;
    }
    return arg === "commit" || arg === "push";
  }
  return false;
}

export function isGitCommitOrPushCommand(cmd: string): boolean {
  const s = cmd.trim();
  if (!s) return false;
  for (const seg of tokenizeShellSegments(s)) {
    if (segmentInvokesGitCommitOrPush(seg)) return true;
  }
  return false;
}

export function guessLanguageId(filePath: string): string {
  const base = path.basename(filePath);
  const byBase = LANGUAGE_ID_BY_BASENAME.get(base);
  if (byBase !== undefined) return byBase;
  const ext = path.extname(filePath).toLowerCase();
  return LANGUAGE_ID_BY_EXT.get(ext) ?? "plaintext";
}
