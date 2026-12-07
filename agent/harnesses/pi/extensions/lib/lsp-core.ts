/**
 * Self-hosted LSP Client Core (JSON-RPC 2.0 over stdio, zero external deps).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ENV_KEY_SEP_RE = /[^A-Z0-9]+/g;
const WHITESPACE_SPLIT_RE = /\s+/;
const FILE_URI_RE = /^file:\/\//i;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const DIGITS_ONLY_RE = /^\d+$/;
const BARE_LF_RE = /(?:^|[^\r])\n/;
const NEWLINE_RE = /\r?\n/g;
const GIT_COMMIT_OR_PUSH_RE = /(?:^|\s|&&|\|\||;)git\s+(?:commit|push)\b/;

const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const LANGUAGE_ID_BY_EXT = new Map<string, string>([
  [".go", "go"],
  [".rs", "rust"],
  [".ts", "typescript"],
  [".tsx", "typescriptreact"],
  [".js", "javascript"],
  [".jsx", "javascriptreact"],
  [".py", "python"],
  [".c", "c"],
  [".cc", "cpp"],
  [".cpp", "cpp"],
  [".h", "c"],
  [".hpp", "cpp"],
  [".sh", "shellscript"],
  [".bash", "shellscript"],
  [".zsh", "shellscript"],
  [".nix", "nix"],
]);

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

export function resolveServerCommandOverride(
  serverName: string,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[] } | null {
  const envKey = `PI_${serverName.toUpperCase().replace(ENV_KEY_SEP_RE, "_")}_LSP_COMMAND`;
  const raw = env[envKey];
  if (!raw || !raw.trim()) return null;
  const parts = raw.trim().split(WHITESPACE_SPLIT_RE);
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

export function matchLspServerForFile(
  config: LspConfig,
  filePath: string,
  cwd: string,
): { serverName: string; server: LspServerConfig; rootDir: string } | null {
  const base = path.basename(filePath);
  const ext = path.extname(filePath).toLowerCase();

  for (const [serverName, server] of Object.entries(config.servers || {})) {
    if (!server || !Array.isArray(server.fileTypes)) continue;
    const matches = server.fileTypes.some((ft) => typeof ft === "string" && (ft === base || ft.toLowerCase() === ext));
    if (!matches) continue;

    let rootDir = path.resolve(cwd);
    const rawMarkers = Array.isArray(server.rootMarkers) ? server.rootMarkers : [];
    const markers = rawMarkers.filter(isSafePathSegment);
    if (markers.length > 0) {
      let cur = path.dirname(path.resolve(cwd, filePath));
      while (true) {
        if (markers.some((m) => fs.existsSync(path.join(cur, m)))) {
          rootDir = cur;
          break;
        }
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
  const bodyLen = Buffer.byteLength(json, "utf-8");
  const header = `Content-Length: ${bodyLen}\r\n\r\n`;
  const out = Buffer.allocUnsafe(header.length + bodyLen);
  out.write(header, 0, header.length, "ascii");
  out.write(json, header.length, bodyLen, "utf-8");
  return out;
}

export const MAX_LSP_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_LSP_HEADER_BYTES = 16 * 1024;

export function uriToFilePath(uriOrPath: string): string {
  if (FILE_URI_RE.test(uriOrPath)) {
    try {
      return fileURLToPath(uriOrPath);
    } catch {
      try {
        return decodeURIComponent(new URL(uriOrPath).pathname);
      } catch {
        return uriOrPath;
      }
    }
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

  constructor(private readonly maxFrameBytes = MAX_LSP_FRAME_BYTES) {}

  reset(): void {
    this.chunks = [];
    this.headIdx = 0;
    this.headOffset = 0;
    this.bufferedBytes = 0;
    this.pendingBodyLen = null;
  }

  private maybeCompactQueue(): void {
    if (this.headIdx >= this.chunks.length) {
      this.chunks = [];
      this.headIdx = 0;
      this.headOffset = 0;
    } else if (this.headIdx >= 32 && this.headIdx * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
    }
  }

  private maybeDetachHeadSlab(): void {
    if (this.headIdx >= this.chunks.length) return;
    const head = this.chunks[this.headIdx];
    const rem = head.length - this.headOffset;
    const slab = head.buffer.byteLength;
    if (slab > 4096 && slab > rem * 4) {
      this.chunks[this.headIdx] = Buffer.from(head.subarray(this.headOffset));
      this.headOffset = 0;
    }
  }

  private findHeaderEnd(): number {
    const limit = Math.min(this.bufferedBytes, MAX_LSP_HEADER_BYTES + 4);
    if (limit < 4 || this.headIdx >= this.chunks.length) return -1;

    const head = this.chunks[this.headIdx];
    const headAvail = head.length - this.headOffset;
    const headScanEnd = this.headOffset + Math.min(headAvail, limit);
    const headSlice =
      this.headOffset === 0 && headScanEnd === head.length ? head : head.subarray(this.headOffset, headScanEnd);
    const fastIdx = headSlice.indexOf("\r\n\r\n");
    if (fastIdx !== -1) return fastIdx;
    if (headAvail >= limit || this.headIdx === this.chunks.length - 1) return -1;

    // Only the last <=3 bytes of head can begin a cross-chunk "\r\n\r\n" match.
    let matched = 0;
    let pos = Math.max(0, headAvail - 3);
    for (let i = this.headOffset + pos; i < head.length && pos < limit; i++, pos++) {
      const b = head[i];
      if (b === 13) matched = matched === 2 ? 3 : 1;
      else if (b === 10) {
        if (matched === 3) return pos - 3;
        matched = matched === 1 ? 2 : 0;
      } else {
        matched = 0;
      }
    }

    for (let c = this.headIdx + 1; c < this.chunks.length && pos < limit; c++) {
      const buf = this.chunks[c];
      for (let i = 0; i < buf.length && pos < limit; i++, pos++) {
        const b = buf[i];
        if (b === 13) matched = matched === 2 ? 3 : 1;
        else if (b === 10) {
          if (matched === 3) return pos - 3;
          matched = matched === 1 ? 2 : 0;
        } else {
          matched = 0;
        }
      }
    }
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

        let contentLength: number | null = null;
        for (const line of header.split("\r\n")) {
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
          continue;
        }
        this.pendingBodyLen = contentLength;
      }

      if (this.bufferedBytes < this.pendingBodyLen) break;

      const bodyLen = this.pendingBodyLen;
      this.pendingBodyLen = null;
      const jsonBytes = this.consumeBytes(bodyLen).toString("utf-8");
      try {
        messages.push(JSON.parse(jsonBytes));
      } catch {
        // Ignore malformed JSON-RPC frame.
      }
    }

    this.maybeDetachHeadSlab();
    return messages;
  }
}

function resolveLineColumnOffset(
  content: string,
  lineStart: number,
  lineEnd: number,
  character: number,
): number {
  const rawLen = lineEnd - lineStart;
  const lineBodyLen = rawLen > 0 && content.charCodeAt(lineEnd - 1) === 13 ? rawLen - 1 : rawLen;
  const safeChar = Number.isNaN(character) ? 0 : character;
  let col = Math.max(0, Math.min(safeChar, lineBodyLen));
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

function computeLineStarts(content: string): number[] {
  const starts: number[] = [0];
  let pos = 0;
  while (true) {
    const nl = content.indexOf("\n", pos);
    if (nl === -1) break;
    starts.push(nl + 1);
    pos = nl + 1;
  }
  return starts;
}

function positionToOffsetWithLineStarts(
  content: string,
  lineStarts: number[],
  line: number,
  character: number,
): number {
  if (Number.isNaN(line) || line < 0) return 0;
  if (!Number.isFinite(line)) return content.length;
  const targetLine = Math.floor(line);
  if (targetLine >= lineStarts.length) return content.length;
  const lineStart = lineStarts[targetLine];
  const lineEnd = targetLine + 1 < lineStarts.length ? lineStarts[targetLine + 1] - 1 : content.length;
  return resolveLineColumnOffset(content, lineStart, lineEnd, character);
}

export function positionToOffset(content: string, line: number, character: number): number {
  if (Number.isNaN(line) || line < 0) return 0;
  if (!Number.isFinite(line)) return content.length;
  const targetLine = Math.floor(line);
  let curLine = 0;
  let lineStart = 0;
  while (curLine < targetLine) {
    const nl = content.indexOf("\n", lineStart);
    if (nl === -1) return content.length;
    lineStart = nl + 1;
    curLine++;
  }
  const nl = content.indexOf("\n", lineStart);
  const lineEnd = nl === -1 ? content.length : nl;
  return resolveLineColumnOffset(content, lineStart, lineEnd, character);
}

export function applyNonOverlappingTextEdits(content: string, edits: LspTextEdit[]): string {
  if (edits.length === 0) return content;
  const isCrlf = content.includes("\r\n") && !BARE_LF_RE.test(content);
  const lineStarts = edits.length > 1 ? computeLineStarts(content) : null;
  const spans = edits.map((e, index) => {
    const start = lineStarts
      ? positionToOffsetWithLineStarts(content, lineStarts, e.range.start.line, e.range.start.character)
      : positionToOffset(content, e.range.start.line, e.range.start.character);
    const end = lineStarts
      ? positionToOffsetWithLineStarts(content, lineStarts, e.range.end.line, e.range.end.character)
      : positionToOffset(content, e.range.end.line, e.range.end.character);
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

export function isGitCommitOrPushCommand(cmd: string): boolean {
  const s = cmd.trim();
  if (!s) return false;
  return GIT_COMMIT_OR_PUSH_RE.test(s);
}

export function guessLanguageId(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return LANGUAGE_ID_BY_EXT.get(ext) ?? "plaintext";
}
