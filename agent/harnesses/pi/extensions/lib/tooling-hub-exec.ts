import * as dns from "node:dns";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

function lazySpawnSync() {
  return (require("node:child_process") as typeof import("node:child_process")).spawnSync;
}
function lazySpawn() {
  return (require("node:child_process") as typeof import("node:child_process")).spawn;
}

export interface CliResultDetails {
  stderr?: string;
  model?: string;
}

export function renderCliBridgeResult(
  ContainerCtor: new () => any,
  TextCtor: new (text: string, x: number, y: number) => any,
  label: string,
  result: any,
  expanded: boolean,
  theme: any,
) {
  const details = result.details as CliResultDetails | undefined;
  const container = new ContainerCtor();
  const statusIcon = result.isError ? theme.fg("error", `✗ ${label} Failed`) : theme.fg("success", `✓ ${label} Complete`);
  container.addChild(new TextCtor(`${statusIcon}${details?.model ? theme.fg("muted", ` (${details.model})`) : ""}`, 0, 0));
  const rawText = result.content[0]?.type === "text" ? result.content[0].text : "(no output)";
  if (expanded || result.isError) {
    container.addChild(new TextCtor(theme.fg("toolOutput", rawText), 0, 0));
    if (details?.stderr && details.stderr.trim()) {
      container.addChild(new TextCtor(theme.fg("error", `stderr:\n${details.stderr.trim()}`), 0, 0));
    }
  } else {
    container.addChild(new TextCtor(theme.fg("toolOutput", rawText.split("\n").slice(0, 5).join("\n")), 0, 0));
  }
  return container;
}

export function buildClaudeArgs(params: {
  prompt: string;
  model?: string;
  systemPrompt?: string;
  dangerouslySkipPermissions?: boolean;
}): string[] {
  const skipPerms = params.dangerouslySkipPermissions ?? true;
  const args: string[] = ["--print"];
  if (skipPerms) args.push("--dangerously-skip-permissions");
  if (params.model) args.push("--model", params.model);
  if (params.systemPrompt) args.push("--system-prompt", params.systemPrompt);
  args.push("--", params.prompt);
  return args;
}

export const HERMES_PROFILES = ["chief", "researcher", "swe", "perf", "sec-reviewer", "ops"] as const;
export type HermesProfile = (typeof HERMES_PROFILES)[number];

export function buildHermesArgs(params: { profile?: HermesProfile; prompt: string }): string[] {
  const profile = params.profile ?? "chief";
  return ["-p", profile, "chat", "-q", params.prompt];
}

export function isTmuxActive(): boolean {
  return Boolean(process.env.TMUX);
}

function shSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function buildHelixCommand(
  file: string,
  line?: number,
  inTmux = false,
  splitDir: "h" | "v" = "h",
): { cmd: string; args: string[] } {
  const target = line ? `${file}:${line}` : file;
  if (inTmux) {
    return {
      cmd: "tmux",
      args: ["split-window", splitDir === "v" ? "-v" : "-h", `hx ${shSingleQuote(target)}`],
    };
  }
  return { cmd: "hx", args: [target] };
}

const CTRL_CHARS_RE = /[\x00-\x1f\x7f]/;

function assertRegularFileNoFollow(
  targetPath: string,
  opts?: { allowDir?: boolean },
): { ok: true } | { ok: false; code?: string; reason: string } {
  const oNoFollow = fs.constants.O_NOFOLLOW ?? 0;
  const oNonBlock = fs.constants.O_NONBLOCK ?? 0;
  const oCloexec = (fs.constants as Record<string, number>).O_CLOEXEC ?? 0;
  let fd: number;
  try {
    fd = fs.openSync(targetPath, fs.constants.O_RDONLY | oNoFollow | oNonBlock | oCloexec);
  } catch (err: any) {
    const code = err?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, code, reason: `${targetPath} does not exist` };
    }
    if (code === "ELOOP" || code === "EMLINK") {
      return { ok: false, code, reason: `refusing symbolic link: ${targetPath}` };
    }
    if (code === "EISDIR") {
      if (opts?.allowDir) return { ok: true };
      return { ok: false, code, reason: `not a regular file (directory): ${targetPath}` };
    }
    if (code === "ENXIO") {
      return { ok: false, code, reason: `not a regular file (special device/FIFO): ${targetPath}` };
    }
    return { ok: false, code, reason: err?.message ?? String(err) };
  }
  try {
    const st = fs.fstatSync(fd);
    if (st.isFile()) return { ok: true };
    if (opts?.allowDir && st.isDirectory()) return { ok: true };
    return { ok: false, reason: `not a regular file: ${targetPath}` };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

export function openHelix(
  file: string,
  line: number | undefined,
  cwd: string,
  splitDir: "h" | "v" = "h",
): { success: boolean; message: string } {
  if (!file || CTRL_CHARS_RE.test(file) || file.startsWith("-")) {
    return { success: false, message: "Invalid file path: control characters and leading '-' are disallowed." };
  }
  if (CTRL_CHARS_RE.test(cwd)) {
    return { success: false, message: "Invalid cwd: control characters are disallowed." };
  }
  const inTmux = isTmuxActive();
  const absPath = path.isAbsolute(file) ? file : path.resolve(cwd, file);
  if (CTRL_CHARS_RE.test(absPath) || absPath.startsWith("-")) {
    return { success: false, message: "Invalid resolved file path for Helix." };
  }
  const fileCheck = assertRegularFileNoFollow(absPath);
  if (fileCheck.ok === false) {
    return { success: false, message: `Refused to open in Helix: ${fileCheck.reason}` };
  }
  const safeLine = line !== undefined && Number.isFinite(line) && line > 0 ? Math.floor(line) : undefined;
  const { cmd, args } = buildHelixCommand(absPath, safeLine, inTmux, splitDir);

  try {
    if (inTmux) {
      const res = lazySpawnSync()(cmd, args, { encoding: "utf-8", timeout: 5000 });
      if (res.error) {
        return { success: false, message: `Tmux error: ${res.error.message}` };
      }
      if (res.status === 0) {
        return { success: true, message: `Opened ${file}${safeLine ? `:${safeLine}` : ""} in adjacent Tmux pane.` };
      }
      return { success: false, message: `Tmux error: ${res.stderr || "Failed to split window"}` };
    }
    return { success: true, message: `Run 'hx ${absPath}${safeLine ? `:${safeLine}` : ""}' to open in Helix.` };
  } catch (e: any) {
    return { success: false, message: `Failed to invoke Helix: ${e.message}` };
  }
}

export interface AstGrepMatch {
  file: string;
  line: number;
  column: number;
  text: string;
}

const AST_GREP_VERSION_RE = /^ast-grep\b/i;
const AST_GREP_NEGATIVE_TTL_MS = 30_000;
const AST_GREP_TIMEOUT_MS = 30_000;

let cachedAstGrepPathKey: string | undefined;
let cachedAstGrepBin: string | null = null;
let cachedAstGrepNegativeAt = 0;

export function detectAstGrepBinary(): string | null {
  const pathKey = process.env.PATH ?? "";
  if (cachedAstGrepPathKey === pathKey) {
    if (cachedAstGrepBin !== null) return cachedAstGrepBin;
    if (Date.now() - cachedAstGrepNegativeAt < AST_GREP_NEGATIVE_TTL_MS) return null;
  }
  const pathDirs = pathKey.split(path.delimiter).filter(Boolean);
  let found: string | null = null;
  for (const bin of ["ast-grep", "sg"]) {
    for (const dir of pathDirs) {
      if (!path.isAbsolute(dir)) continue;
      const candidate = path.join(dir, bin);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (!fs.statSync(candidate).isFile()) continue;
        const res = lazySpawnSync()(candidate, ["--version"], {
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 2000,
        });
        if (res.status === 0 && !res.error && AST_GREP_VERSION_RE.test((res.stdout || "").trim())) {
          found = candidate;
          break;
        }
      } catch {
        // continue
      }
    }
    if (found) break;
  }
  cachedAstGrepPathKey = pathKey;
  cachedAstGrepBin = found;
  cachedAstGrepNegativeAt = found === null ? Date.now() : 0;
  return found;
}

export function buildSearchCommand(
  bin: string,
  pattern: string,
  language?: string,
  targetPath?: string,
): { cmd: string; args: string[] } {
  if (pattern.includes("\0")) {
    throw new Error("ast-grep pattern must not contain NUL bytes");
  }
  if (language !== undefined && language !== "" && (language.includes("\0") || language.startsWith("-"))) {
    throw new Error("ast-grep language must not start with '-' or contain NUL bytes");
  }
  if (targetPath !== undefined && targetPath !== "" && (targetPath.includes("\0") || targetPath.startsWith("-"))) {
    throw new Error("ast-grep targetPath must not start with '-' or contain NUL bytes");
  }
  const args = ["run", "--pattern", pattern, "--json"];
  if (language) args.push("--lang", language);
  if (targetPath) args.push("--", targetPath);
  return { cmd: bin, args };
}

export function parseAstGrepJson(output: string): AstGrepMatch[] {
  if (!output || !output.trim()) return [];
  try {
    const raw = JSON.parse(output);
    if (!Array.isArray(raw)) return [];
    return raw.map((item: any) => ({
      file: item.file || item.path || "",
      line: item.range?.start?.line ?? item.lines?.start ?? 1,
      column: item.range?.start?.column ?? 1,
      text: item.text || item.lines || "",
    }));
  } catch {
    return [];
  }
}

export function runAstSearch(
  pattern: string,
  cwd: string,
  language?: string,
  targetPath?: string,
): { success: boolean; matches: AstGrepMatch[]; message: string } {
  const bin = detectAstGrepBinary();
  if (!bin) {
    return {
      success: false,
      matches: [],
      message: "ast-grep (sg) is not installed. Install via `paru -S ast-grep-bin` or `cargo install ast-grep --locked`.",
    };
  }

  let cmd: string;
  let args: string[];
  try {
    ({ cmd, args } = buildSearchCommand(bin, pattern, language, targetPath));
  } catch (e: any) {
    return { success: false, matches: [], message: `Invalid search parameters: ${e.message}` };
  }
  if (targetPath !== undefined && targetPath !== "") {
    const absTarget = path.isAbsolute(targetPath) ? targetPath : path.resolve(cwd, targetPath);
    const targetCheck = assertRegularFileNoFollow(absTarget, { allowDir: true });
    if (targetCheck.ok === false) {
      return { success: false, matches: [], message: `Invalid targetPath: ${targetCheck.reason}` };
    }
  }
  try {
    const res = lazySpawnSync()(cmd, args, {
      cwd,
      encoding: "utf-8",
      timeout: AST_GREP_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
      env: scrubSandboxEnv(process.env),
    });
    if (res.error) {
      const timedOut = (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
      return {
        success: false,
        matches: [],
        message: timedOut ? `ast-grep timed out after ${AST_GREP_TIMEOUT_MS / 1000}s` : `Execution failed: ${res.error.message}`,
      };
    }
    if (res.status !== 0 && res.stderr && !res.stdout) {
      return { success: false, matches: [], message: `ast-grep error: ${res.stderr.trim()}` };
    }
    const matches = parseAstGrepJson(res.stdout || "");
    return { success: true, matches, message: `Found ${matches.length} structural matches for pattern: ${pattern}` };
  } catch (e: any) {
    return { success: false, matches: [], message: `Execution failed: ${e.message}` };
  }
}

export const BACKENDS = ["auto", "gondolin", "pa-sandbox"] as const;
export type SandboxBackend = (typeof BACKENDS)[number];

export interface SandboxRunParams {
  command: string[];
  backend?: string;
  allowHosts?: string[];
  timeoutSec?: number;
}

const DEFAULT_TIMEOUT_SEC = 120;
const MAX_TIMEOUT_SEC = 900;
const MAX_OUTPUT_CHARS = 20_000;
const HOST_RE = /^(\*\.)?([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)(?::([0-9]{1,5}))?$/;
const PRESERVED_ENV_RE = /^(?:GONDOLIN_RUN_|PA_SANDBOX_|PATH$|HOME$|USER$|LANG$|LC_ALL$|TERM$|TZ$)/;
const INJECTION_ENV_KEY_RE =
  /^(?:LD_.*|DYLD_.*|BASH_FUNC_.*|NODE_OPTIONS|BUN_OPTIONS|BASH_ENV|ENV|IFS|PROMPT_COMMAND|PS4|PYTHONSTARTUP|PYTHONPATH|RUBYOPT|PERL5OPT|GIT_SSH_COMMAND|GIT_PROXY_COMMAND|SHELLOPTS|BASHOPTS|ZDOTDIR|SSLKEYLOGFILE)$/;
const SCRUB_ENV_KEY_RE =
  /^(?:AWS_|GITHUB_|GH_|ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_API|AZURE_|GCP_|NPM_|CARGO_REGISTRY_|PYPI_|TWINE_|DOCKER_|KUBECONFIG$|SSH_AUTH_SOCK$|PGPASSWORD$|DATABASE_URL$|REDIS_URL$|.*(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_CREDENTIAL|_CREDENTIALS|_PRIVATE_KEY|SECRET|API_KEY|AUTH_KEY).*)$/i;

export function scrubSandboxEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (INJECTION_ENV_KEY_RE.test(k)) continue;
    if (SCRUB_ENV_KEY_RE.test(k)) continue;
    if (PRESERVED_ENV_RE.test(k)) {
      out[k] = v;
      continue;
    }
    out[k] = v;
  }
  return out;
}

function clampTimeoutSec(raw: number | undefined, fallbackSec: number, minSec = 1, maxSec = MAX_TIMEOUT_SEC): number {
  const n = raw !== undefined && Number.isFinite(raw) ? Math.floor(raw) : fallbackSec;
  return Math.min(Math.max(n, minSec), maxSec);
}

function isAllowedSandboxHost(h: string): boolean {
  const m = HOST_RE.exec(h);
  if (!m) return false;
  if (m[3] !== undefined) {
    const port = Number(m[3]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return !m[1] || m[2].includes(".");
}

interface SpawnAsyncResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
  timedOut: boolean;
  wasAborted: boolean;
}

const activeExecPgids = new Set<number>();
let execExitHookRegistered = false;

function ensureExecExitHookRegistered(): void {
  if (execExitHookRegistered) return;
  execExitHookRegistered = true;
  process.once("exit", () => {
    for (const pgid of Array.from(activeExecPgids)) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        try {
          process.kill(pgid, "SIGKILL");
        } catch {
          // ignore already exited
        }
      }
    }
    activeExecPgids.clear();
  });
}

export function getActiveExecPgidsCountForTest(): number {
  return activeExecPgids.size;
}

function trimTrailingIncompleteUtf8(buf: Buffer): Buffer {
  const n = buf.length;
  if (n === 0) return buf;
  let i = n - 1;
  let cont = 0;
  while (i >= 0 && cont < 3 && (buf[i] & 0xc0) === 0x80) {
    i--;
    cont++;
  }
  if (i < 0) return buf.subarray(0, 0);
  const lead = buf[i];
  const expectedLen =
    (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
  return n - i < expectedLen ? buf.subarray(0, i) : buf;
}

function trimLeadingUtf8Continuations(buf: Buffer): Buffer {
  let i = 0;
  while (i < buf.length && i < 3 && (buf[i] & 0xc0) === 0x80) i++;
  return i > 0 ? buf.subarray(i) : buf;
}

interface HeadTailCapture {
  append(chunk: Buffer | string): void;
  finalize(): string;
}

function createHeadTailCapture(maxBytes: number): HeadTailCapture {
  const { StringDecoder } = require("node:string_decoder") as typeof import("node:string_decoder");
  const safeMax = Math.max(0, Math.floor(maxBytes));
  const useHeadTail = safeMax >= 256;
  const headBudget = useHeadTail ? Math.floor(safeMax * 0.25) : safeMax;
  const tailBudget = useHeadTail ? Math.max(0, safeMax - headBudget) : 0;

  let totalBytes = 0;
  let truncated = false;
  const headChunks: Buffer[] = [];
  let headBytes = 0;
  let tailChunks: Buffer[] = [];
  let tailBytes = 0;
  const fullChunks: Buffer[] = [];
  let fullBytes = 0;

  const pushTail = (buf: Buffer) => {
    if (tailBudget <= 0 || buf.length === 0) return;
    if (buf.length >= tailBudget) {
      tailChunks = [Buffer.from(buf.subarray(buf.length - tailBudget))];
      tailBytes = tailBudget;
      return;
    }
    tailChunks.push(Buffer.from(buf));
    tailBytes += buf.length;
    while (tailBytes > tailBudget && tailChunks.length > 0) {
      const excess = tailBytes - tailBudget;
      const first = tailChunks[0];
      if (first.length <= excess) {
        tailChunks.shift();
        tailBytes -= first.length;
      } else {
        tailChunks[0] = first.subarray(excess);
        tailBytes -= excess;
      }
    }
  };

  const pushHead = (buf: Buffer) => {
    const rem = headBudget - headBytes;
    if (rem <= 0 || buf.length === 0) return;
    const take = buf.length <= rem ? Buffer.from(buf) : Buffer.from(buf.subarray(0, rem));
    headChunks.push(take);
    headBytes += take.length;
  };

  return {
    append(chunk: Buffer | string) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (buf.length === 0) return;
      totalBytes += buf.length;
      if (!truncated && fullBytes + buf.length <= safeMax) {
        fullChunks.push(Buffer.from(buf));
        fullBytes += buf.length;
        return;
      }
      if (!truncated) {
        truncated = true;
        for (const seg of fullChunks) {
          pushHead(seg);
          if (useHeadTail) pushTail(seg);
        }
        fullChunks.length = 0;
      }
      pushHead(buf);
      if (useHeadTail) pushTail(buf);
    },
    finalize(): string {
      if (!truncated) {
        if (fullChunks.length === 0) return "";
        const dec = new StringDecoder("utf8");
        const all = fullChunks.length === 1 ? fullChunks[0] : Buffer.concat(fullChunks, fullBytes);
        return dec.write(all) + dec.end();
      }
      const headRaw = headChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(headChunks, headBytes);
      const headClean = trimTrailingIncompleteUtf8(headRaw);
      const headText = headClean.toString("utf8");
      if (!useHeadTail || tailChunks.length === 0) {
        return `${headText}\n... [truncated ${Math.max(0, totalBytes - headClean.length)} bytes]`;
      }
      const tailRaw = tailChunks.length === 1 ? tailChunks[0] : Buffer.concat(tailChunks, tailBytes);
      const tailClean = trimLeadingUtf8Continuations(tailRaw);
      const tailText = tailClean.toString("utf8");
      const omitted = Math.max(0, totalBytes - headClean.length - tailClean.length);
      return `${headText}\n... [truncated ${omitted} bytes]\n${tailText}`;
    },
  };
}

async function spawnAsyncBounded(
  cmd: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number; maxBytes?: number; signal?: AbortSignal },
): Promise<SpawnAsyncResult> {
  if (opts.signal?.aborted) {
    return { status: 130, stdout: "", stderr: "", timedOut: false, wasAborted: true };
  }
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
  return new Promise((resolve) => {
    let settled = false;
    let exited = false;
    let pipeClosed = false;
    let timedOut = false;
    let wasAborted = false;
    let escalating = false;
    const outCap = createHeadTailCapture(maxBytes);
    const errCap = createHeadTailCapture(maxBytes);
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let forceTimer: ReturnType<typeof setTimeout> | null = null;
    let proc: ReturnType<ReturnType<typeof lazySpawn>> | null = null;
    let trackedPgid: number | undefined;

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (forceTimer) clearTimeout(forceTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const killTree = (sig: NodeJS.Signals) => {
      if (!proc?.pid) return;
      try {
        process.kill(-proc.pid, sig);
      } catch {
        try {
          proc.kill(sig);
        } catch {
          // ignore
        }
      }
    };

    const finish = (status: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      if (!pipeClosed) {
        killTree("SIGKILL");
      }
      try {
        proc?.stdout?.removeAllListeners("data");
        proc?.stdout?.destroy?.();
      } catch {
        // ignore stream destroy error
      }
      try {
        proc?.stderr?.removeAllListeners("data");
        proc?.stderr?.destroy?.();
      } catch {
        // ignore stream destroy error
      }
      if (trackedPgid !== undefined) {
        activeExecPgids.delete(trackedPgid);
        trackedPgid = undefined;
      }
      cleanup();
      resolve({ status, stdout: outCap.finalize(), stderr: errCap.finalize(), error, timedOut, wasAborted });
    };

    const escalate = () => {
      if (escalating || settled) return;
      escalating = true;
      killTree("SIGTERM");
      killTimer = setTimeout(() => {
        if (!settled && (!exited || !pipeClosed)) killTree("SIGKILL");
        forceTimer = setTimeout(() => finish(null), 1000);
        forceTimer.unref?.();
      }, 3000);
      killTimer.unref?.();
    };

    const onAbort = () => {
      if (settled) return;
      wasAborted = true;
      escalate();
    };

    if (opts.signal) {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      proc = lazySpawn()(cmd, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (e: any) {
      pipeClosed = true;
      finish(null, e instanceof Error ? e : new Error(String(e)));
      return;
    }

    if (typeof proc.pid === "number" && proc.pid > 0) {
      ensureExecExitHookRegistered();
      trackedPgid = proc.pid;
      activeExecPgids.add(trackedPgid);
    }

    if (opts.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        escalate();
      }, opts.timeoutMs);
      timeoutTimer.unref?.();
    }

    proc.on("exit", () => {
      exited = true;
    });
    proc.stdout?.on("data", (chunk: Buffer | string) => {
      outCap.append(chunk);
    });
    proc.stderr?.on("data", (chunk: Buffer | string) => {
      errCap.append(chunk);
    });
    proc.on("error", (err) => {
      pipeClosed = true;
      finish(null, err);
    });
    proc.on("close", (code) => {
      pipeClosed = true;
      finish(code);
    });
  });
}

export async function runAstSearchAsync(
  pattern: string,
  cwd: string,
  language?: string,
  targetPath?: string,
  signal?: AbortSignal,
): Promise<{ success: boolean; matches: AstGrepMatch[]; message: string }> {
  if (signal?.aborted) {
    return { success: false, matches: [], message: "ast-grep search aborted." };
  }
  const bin = detectAstGrepBinary();
  if (!bin) {
    return {
      success: false,
      matches: [],
      message: "ast-grep (sg) is not installed. Install via `paru -S ast-grep-bin` or `cargo install ast-grep --locked`.",
    };
  }
  let cmd: string;
  let args: string[];
  try {
    ({ cmd, args } = buildSearchCommand(bin, pattern, language, targetPath));
  } catch (e: any) {
    return { success: false, matches: [], message: `Invalid search parameters: ${e.message}` };
  }
  if (targetPath !== undefined && targetPath !== "") {
    const absTarget = path.isAbsolute(targetPath) ? targetPath : path.resolve(cwd, targetPath);
    const targetCheck = assertRegularFileNoFollow(absTarget, { allowDir: true });
    if (targetCheck.ok === false) {
      return { success: false, matches: [], message: `Invalid targetPath: ${targetCheck.reason}` };
    }
  }
  const res = await spawnAsyncBounded(cmd, args, {
    cwd,
    env: scrubSandboxEnv(process.env),
    timeoutMs: AST_GREP_TIMEOUT_MS,
    signal,
  });
  if (res.wasAborted) {
    return { success: false, matches: [], message: "ast-grep search aborted." };
  }
  if (res.timedOut) {
    return { success: false, matches: [], message: `ast-grep timed out after ${AST_GREP_TIMEOUT_MS / 1000}s` };
  }
  if (res.error) {
    return { success: false, matches: [], message: `Execution failed: ${res.error.message}` };
  }
  if (res.status !== 0 && res.stderr && !res.stdout) {
    return { success: false, matches: [], message: `ast-grep error: ${res.stderr.trim()}` };
  }
  const matches = parseAstGrepJson(res.stdout || "");
  return { success: true, matches, message: `Found ${matches.length} structural matches for pattern: ${pattern}` };
}

export function resolveScriptPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GONDOLIN_RUN_SCRIPT) return env.GONDOLIN_RUN_SCRIPT;
  const here = fs.realpathSync(fileURLToPath(import.meta.url));
  return path.resolve(path.dirname(here), "..", "..", "..", "..", "scripts", "sandbox", "gondolin-run.mjs");
}

export function buildArgs(p: SandboxRunParams): { args: string[] } | { error: string } {
  if (!Array.isArray(p.command) || p.command.length === 0 || p.command.some((a) => typeof a !== "string")) {
    return { error: "command must be a non-empty array of strings" };
  }
  if (p.command.some((a) => a.includes("\0"))) return { error: "command contains a NUL byte" };
  const backend = p.backend ?? "auto";
  if (!(BACKENDS as readonly string[]).includes(backend)) {
    return { error: `backend must be one of ${BACKENDS.join(", ")}` };
  }
  const args = ["--backend", backend];
  for (const h of p.allowHosts ?? []) {
    if (typeof h !== "string" || !isAllowedSandboxHost(h)) return { error: `invalid allowHosts entry: ${JSON.stringify(h)}` };
    args.push("--allow-host", h);
  }
  args.push("--", ...p.command);
  return { args };
}

function clip(s: string): string {
  if (s.length <= MAX_OUTPUT_CHARS) return s;
  let headEnd = Math.floor(MAX_OUTPUT_CHARS * 0.4);
  if (headEnd > 0) {
    const c = s.charCodeAt(headEnd - 1);
    if (c >= 0xd800 && c <= 0xdbff) headEnd -= 1;
  }
  const tailBudget = MAX_OUTPUT_CHARS - headEnd;
  let tailStart = Math.max(headEnd, s.length - tailBudget);
  if (tailStart < s.length) {
    const c = s.charCodeAt(tailStart);
    if (c >= 0xdc00 && c <= 0xdfff) tailStart += 1;
  }
  const omitted = Math.max(0, tailStart - headEnd);
  return `${s.slice(0, headEnd)}\n... [truncated ${omitted} chars]\n${s.slice(tailStart)}`;
}

export function runSandbox(
  p: SandboxRunParams,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): { ok: boolean; text: string } {
  const built = buildArgs(p);
  if ("error" in built) return { ok: false, text: `sandbox_run: ${built.error}` };
  let script: string;
  try {
    script = resolveScriptPath(env);
  } catch (e: any) {
    return { ok: false, text: `sandbox_run: cannot locate gondolin-run.mjs: ${e.message}` };
  }
  const scriptCheck = assertRegularFileNoFollow(script);
  if (scriptCheck.ok === false) return { ok: false, text: `sandbox_run: ${scriptCheck.reason}` };
  const timeoutSec = clampTimeoutSec(p.timeoutSec, DEFAULT_TIMEOUT_SEC);
  const res = lazySpawnSync()(process.execPath, [script, ...built.args], {
    cwd,
    encoding: "utf-8",
    timeout: timeoutSec * 1000,
    maxBuffer: 10 * 1024 * 1024,
    env: scrubSandboxEnv(env),
  });
  if (res.error) {
    const timedOut = (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
    return { ok: false, text: `sandbox_run: ${timedOut ? `timed out after ${timeoutSec}s` : res.error.message}` };
  }
  const body = [`exit=${res.status}`, res.stdout ? `stdout:\n${clip(res.stdout)}` : "", res.stderr ? `stderr:\n${clip(res.stderr)}` : ""]
    .filter(Boolean)
    .join("\n");
  return { ok: res.status === 0, text: body };
}

export async function runSandboxAsync(
  p: SandboxRunParams,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
  if (signal?.aborted) return { ok: false, text: "sandbox_run: aborted" };
  const built = buildArgs(p);
  if ("error" in built) return { ok: false, text: `sandbox_run: ${built.error}` };
  let script: string;
  try {
    script = resolveScriptPath(env);
  } catch (e: any) {
    return { ok: false, text: `sandbox_run: cannot locate gondolin-run.mjs: ${e.message}` };
  }
  const scriptCheck = assertRegularFileNoFollow(script);
  if (scriptCheck.ok === false) return { ok: false, text: `sandbox_run: ${scriptCheck.reason}` };
  const timeoutSec = clampTimeoutSec(p.timeoutSec, DEFAULT_TIMEOUT_SEC);
  const res = await spawnAsyncBounded(process.execPath, [script, ...built.args], {
    cwd,
    env: scrubSandboxEnv(env),
    timeoutMs: timeoutSec * 1000,
    signal,
  });
  if (res.wasAborted) return { ok: false, text: "sandbox_run: aborted" };
  if (res.timedOut) return { ok: false, text: `sandbox_run: timed out after ${timeoutSec}s` };
  if (res.error) return { ok: false, text: `sandbox_run: ${res.error.message}` };
  const body = [`exit=${res.status}`, res.stdout ? `stdout:\n${clip(res.stdout)}` : "", res.stderr ? `stderr:\n${clip(res.stderr)}` : ""]
    .filter(Boolean)
    .join("\n");
  return { ok: res.status === 0, text: body };
}

export const CUSTOM_INPUT_SENTINEL = "Other (type custom response)";

export function buildQuestionOptions(
  userOptions: string[] | undefined,
  allowCustomInput: boolean,
): { options: string[]; customAppended: boolean } {
  const base = userOptions ? [...userOptions] : [];
  const customAppended = allowCustomInput && !base.includes(CUSTOM_INPUT_SENTINEL);
  return { options: customAppended ? [...base, CUSTOM_INPUT_SENTINEL] : base, customAppended };
}

function parseIpPart(s: string): number | null {
  if (s === "") return null;
  let val: number;
  if (/^0[xX][0-9a-fA-F]+$/.test(s)) val = parseInt(s.slice(2), 16);
  else if (/^0[0-7]+$/.test(s)) val = parseInt(s, 8);
  else if (/^(0|[1-9]\d*)$/.test(s)) val = parseInt(s, 10);
  else return null;
  return Number.isFinite(val) ? val : null;
}

function ipv4ToInt(host: string): number | null {
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    const n = parseIpPart(p);
    if (n === null) return null;
    nums.push(n);
  }
  let ip: number;
  switch (nums.length) {
    case 1:
      if (nums[0] > 0xffffffff) return null;
      ip = nums[0];
      break;
    case 2:
      if (nums[0] > 0xff || nums[1] > 0xffffff) return null;
      ip = (nums[0] << 24) + nums[1];
      break;
    case 3:
      if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
      ip = (nums[0] << 24) + (nums[1] << 16) + nums[2];
      break;
    default:
      if (nums.some((n) => n > 0xff)) return null;
      ip = (nums[0] << 24) + (nums[1] << 16) + (nums[2] << 8) + nums[3];
      break;
  }
  return ip >>> 0;
}

function cidrEntry(base: string, bits: number): readonly [number, number] {
  const b = ipv4ToInt(base)!;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return [(b & mask) >>> 0, mask >>> 0];
}

const BLOCKED_IPV4_CIDRS: ReadonlyArray<readonly [number, number]> = [
  cidrEntry("0.0.0.0", 8),
  cidrEntry("10.0.0.0", 8),
  cidrEntry("100.64.0.0", 10),
  cidrEntry("127.0.0.0", 8),
  cidrEntry("169.254.0.0", 16),
  cidrEntry("172.16.0.0", 12),
  cidrEntry("192.0.0.0", 24),
  cidrEntry("192.0.2.0", 24),
  cidrEntry("192.88.99.0", 24),
  cidrEntry("192.168.0.0", 16),
  cidrEntry("198.18.0.0", 15),
  cidrEntry("198.51.100.0", 24),
  cidrEntry("203.0.113.0", 24),
  cidrEntry("224.0.0.0", 4),
  cidrEntry("240.0.0.0", 4),
];

function isBlockedIpv4(ip: number): boolean {
  const u = ip >>> 0;
  for (let i = 0; i < BLOCKED_IPV4_CIDRS.length; i++) {
    const [network, mask] = BLOCKED_IPV4_CIDRS[i];
    if (((u & mask) >>> 0) === network) return true;
  }
  return false;
}

function parseStrictIpv4Dotted(s: string): number | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  let ip = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    ip = (ip << 8) | n;
  }
  return ip >>> 0;
}

function parseIpv6Hextets(raw: string): number[] | null {
  let addr = raw;
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const v4 = parseStrictIpv4Dotted(addr.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dbl = addr.indexOf("::");
  if (dbl !== -1) {
    if (addr.indexOf("::", dbl + 2) !== -1) return null;
    const leftRaw = addr.slice(0, dbl);
    const rightRaw = addr.slice(dbl + 2);
    const left = leftRaw ? leftRaw.split(":") : [];
    const right = rightRaw ? rightRaw.split(":") : [];
    if (left.length + right.length >= 8) return null;
    const parseGroup = (g: string): number | null => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : null);
    const out: number[] = [];
    for (const g of left) {
      const v = parseGroup(g);
      if (v === null) return null;
      out.push(v);
    }
    const zeros = 8 - (left.length + right.length);
    for (let i = 0; i < zeros; i++) out.push(0);
    for (const g of right) {
      const v = parseGroup(g);
      if (v === null) return null;
      out.push(v);
    }
    return out.length === 8 ? out : null;
  }

  const parts = addr.split(":");
  if (parts.length !== 8) return null;
  const out: number[] = [];
  for (const g of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

function isBlockedIpv6(h: number[]): boolean {
  // ::/96 (covers ::, ::1, deprecated IPv4-compatible)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return true;
  // IPv4-mapped ::ffff:0:0/96
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return isBlockedIpv4(((h[6] << 16) | h[7]) >>> 0);
  }
  // IPv4-translated ::ffff:0:0:0/96 (::ffff:0:x.x.x.x)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) return true;
  // NAT64 64:ff9b::/96 and local-use 64:ff9b:1::/48
  if (h[0] === 0x0064 && h[1] === 0xff9b) {
    if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return true;
    if (h[2] === 0x0001) return true;
  }
  // Discard-Only 100::/64
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  // Teredo 2001::/32
  if (h[0] === 0x2001 && h[1] === 0) return true;
  // Port Control Protocol Anycast 2001:1::1/128 & TURN Anycast 2001:1::2/128
  if (
    h[0] === 0x2001 &&
    h[1] === 0x0001 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0 &&
    h[6] === 0 &&
    (h[7] === 1 || h[7] === 2)
  ) {
    return true;
  }
  // Benchmarking 2001:2::/48
  if (h[0] === 0x2001 && h[1] === 0x0002 && h[2] === 0) return true;
  // AMT 2001:3::/32
  if (h[0] === 0x2001 && h[1] === 0x0003) return true;
  // AS112-v6 2001:4:112::/48
  if (h[0] === 0x2001 && h[1] === 0x0004 && h[2] === 0x0112) return true;
  // ORCHID / ORCHIDv2 2001:10::/28, 2001:20::/28, Drone Remote ID 2001:30::/28
  if (
    h[0] === 0x2001 &&
    ((h[1] & 0xfff0) === 0x0010 || (h[1] & 0xfff0) === 0x0020 || (h[1] & 0xfff0) === 0x0030)
  ) {
    return true;
  }
  // Documentation 2001:db8::/32 and 3fff::/20
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
  if (h[0] === 0x3fff && (h[1] & 0xf000) === 0) return true;
  // 6to4 2002::/16
  if (h[0] === 0x2002) return true;
  // Direct Delegation AS112 2620:4f:8000::/48
  if (h[0] === 0x2620 && h[1] === 0x004f && h[2] === 0x8000) return true;
  // ISATAP :0:5efe:x.x.x.x / :200:5efe:x.x.x.x
  if ((h[4] === 0x0000 || h[4] === 0x0200) && h[5] === 0x5efe) return true;
  // ULA fc00::/7, Link-local fe80::/10, Site-local fec0::/10, Multicast ff00::/8
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  if ((h[0] & 0xffc0) === 0xfec0) return true;
  if ((h[0] & 0xff00) === 0xff00) return true;
  // Only allow IANA Global Unicast 2000::/3
  if ((h[0] & 0xe000) !== 0x2000) return true;
  return false;
}

function isIpLiteral(host: string): boolean {
  let h = (host || "").trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  const zoneIdx = h.indexOf("%");
  if (zoneIdx !== -1) h = h.slice(0, zoneIdx);
  return h.includes(":") || ipv4ToInt(h) !== null;
}

export function isBlockedHost(rawHost: string): boolean {
  let host = (rawHost || "").trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.includes("%")) {
    if (!host.includes(":")) return true;
    host = host.slice(0, host.indexOf("%"));
  }
  host = host.replace(/\.+$/, "");
  if (!host) return true;

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal") ||
    host.endsWith(".local") ||
    host === "localdomain" ||
    host.endsWith(".localdomain") ||
    host === "metadata.google.internal" ||
    host === "home.arpa" ||
    host.endsWith(".home.arpa") ||
    host === "arpa" ||
    host.endsWith(".arpa") ||
    host.endsWith(".cluster.local") ||
    host.endsWith(".svc") ||
    host.endsWith(".lan") ||
    host.endsWith(".corp") ||
    host.endsWith(".intranet")
  ) {
    return true;
  }

  const ip = ipv4ToInt(host);
  if (ip !== null) {
    return isBlockedIpv4(ip);
  }
  if (/^[0-9.]+$/.test(host)) {
    return true;
  }

  if (host.includes(":")) {
    const hextets = parseIpv6Hextets(host);
    if (!hextets) return true;
    return isBlockedIpv6(hextets);
  }

  // Reject single-label non-IP hostnames (e.g. "redis", "metadata", "db", "kubernetes").
  if (!host.includes(".")) {
    return true;
  }

  return false;
}

const MAX_FETCH_URL_LEN = 4096;

export function assertSafeFetchUrl(url: string): { ok: true } | { ok: false; reason: string } {
  if (typeof url !== "string" || url.trim() === "" || /[\u0000-\u001f\u007f]/.test(url)) {
    return { ok: false, reason: `Invalid URL: ${url}` };
  }
  if (url.length > MAX_FETCH_URL_LEN) {
    return { ok: false, reason: `URL exceeds maximum length (${MAX_FETCH_URL_LEN})` };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*@/.test(url)) {
    return { ok: false, reason: "Blocked URL with embedded userinfo (@)" };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: `Invalid URL: ${url}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Blocked non-HTTP(S) scheme: ${parsed.protocol}` };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "Blocked URL with embedded credentials" };
  }
  if (parsed.port !== "" && parsed.port !== "80" && parsed.port !== "443") {
    return { ok: false, reason: `Blocked non-standard port: ${parsed.port}` };
  }
  if (isBlockedHost(parsed.hostname)) {
    return { ok: false, reason: `Blocked internal/reserved host: ${parsed.hostname}` };
  }
  return { ok: true };
}

const INVISIBLE_UNICODE_RE = /[\u{E0000}-\u{E007F}\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u061C\uFEFF\u00AD]/gu;
const HTML_ENTITY_DECODE_RE = /&(#x[0-9a-fA-F]+|#\d+|nbsp|lt|gt|amp|quot|apos);/gi;
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

export function stripInvisibleUnicode(text: string): string {
  return text.replace(INVISIBLE_UNICODE_RE, "");
}

function decodeHtmlEntitiesOnce(text: string): string {
  return text.replace(HTML_ENTITY_DECODE_RE, (full, body: string) => {
    const lower = body.toLowerCase();
    if (lower in NAMED_ENTITIES) return NAMED_ENTITIES[lower];
    let cp = -1;
    if (lower.startsWith("#x")) cp = parseInt(lower.slice(2), 16);
    else if (lower.startsWith("#")) cp = parseInt(lower.slice(1), 10);
    if (Number.isInteger(cp) && cp >= 1 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
      return String.fromCodePoint(cp);
    }
    return full;
  });
}

const ZERO_SIZE_RE = /^0+(?:\.0+)?(?:px|em|rem|pt|%|ex|ch|vw|vh)?$/;
const TINY_BOX_RE = /^(?:0+(?:\.0+)?|1(?:\.0+)?)(?:px)?$/;

function isOffscreenNegativeOffset(val: string): boolean {
  const m = /^-(\d+(?:\.\d+)?)(px|em|rem|vw|vh|%)?$/.exec(val);
  if (!m) return false;
  const num = Number(m[1]);
  const unit = m[2] || "px";
  return unit === "px" ? num >= 100 : num >= 50;
}

function isHiddenStyle(style: string): boolean {
  let hasTinyWidth = false;
  let hasTinyHeight = false;
  let hasZeroMaxDim = false;
  let hasOverflowHidden = false;
  for (const decl of style.split(";")) {
    const colon = decl.indexOf(":");
    if (colon === -1) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).replace(/!important\b/gi, "").trim().toLowerCase();
    if (prop === "display" && val === "none") return true;
    if (prop === "visibility" && (val === "hidden" || val === "collapse")) return true;
    if (prop === "opacity" && /^0+(?:\.0+)?$/.test(val)) return true;
    if (prop === "font-size" && ZERO_SIZE_RE.test(val)) return true;
    if (
      prop === "color" &&
      (val === "transparent" ||
        /^(?:rgba|hsla)\([^)]*,\s*0+(?:\.0+)?\s*\)$/.test(val) ||
        /^#[0-9a-f]{3}0$/i.test(val) ||
        /^#[0-9a-f]{6}00$/i.test(val))
    ) {
      return true;
    }
    if (
      prop === "clip-path" &&
      /\b(?:inset\s*\(\s*(?:50|100)%|circle\s*\(\s*0+(?:\.0+)?(?:\D|$)|ellipse\s*\(\s*0+(?:\.0+)?(?:\D|$)|polygon\s*\(\s*0[\s,]+0\s*\)|rect\s*\(\s*0)/i.test(
        val,
      )
    ) {
      return true;
    }
    if (
      prop === "clip" &&
      /^rect\(\s*(?:0|1)(?:px)?[\s,]+(?:0|1)(?:px)?[\s,]+(?:0|1)(?:px)?[\s,]+(?:0|1)(?:px)?\s*\)$/i.test(val)
    ) {
      return true;
    }
    if (
      prop === "transform" &&
      /\bscale(?:[xy]|3d)?\s*\(\s*0+(?:\.0+)?(?:\s*,\s*0+(?:\.0+)?)*\s*\)/i.test(val)
    ) {
      return true;
    }
    if (
      (prop === "left" ||
        prop === "top" ||
        prop === "right" ||
        prop === "bottom" ||
        prop === "text-indent" ||
        prop === "margin-left" ||
        prop === "margin-top") &&
      isOffscreenNegativeOffset(val)
    ) {
      return true;
    }
    if (prop === "width" && TINY_BOX_RE.test(val)) hasTinyWidth = true;
    if (prop === "height" && TINY_BOX_RE.test(val)) hasTinyHeight = true;
    if ((prop === "max-width" || prop === "max-height") && ZERO_SIZE_RE.test(val)) hasZeroMaxDim = true;
    if (
      (prop === "overflow" || prop === "overflow-x" || prop === "overflow-y") &&
      (val === "hidden" || val === "clip")
    ) {
      hasOverflowHidden = true;
    }
  }
  if (hasOverflowHidden && ((hasTinyWidth && hasTinyHeight) || hasZeroMaxDim)) return true;
  return false;
}

function collectHiddenClassesFromCss(css: string, out: Set<string>): void {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const n = clean.length;
  let segStart = 0;
  for (let i = 0; i < n; i++) {
    const ch = clean[i];
    if (ch === "{") {
      const selRaw = clean.slice(segStart, i).trim();
      const close = clean.indexOf("}", i + 1);
      if (close === -1) break;
      const nextOpen = clean.indexOf("{", i + 1);
      if (nextOpen !== -1 && nextOpen < close) {
        // Nested at-rule block (e.g. @media { ... }): advance inside it.
        segStart = i + 1;
        continue;
      }
      const decls = clean.slice(i + 1, close);
      if (selRaw && !selRaw.startsWith("@") && isHiddenStyle(decls)) {
        for (const rawSel of selRaw.split(",")) {
          const sel = rawSel.trim();
          if (!sel || sel.includes(":")) continue;
          const m = /^(?:[a-zA-Z0-9_-]+)?\.([a-zA-Z_-][\w-]*)$/.exec(sel);
          if (m) out.add(m[1].toLowerCase());
        }
      }
      i = close;
      segStart = close + 1;
    } else if (ch === "}") {
      segStart = i + 1;
    }
  }
}

function collectHiddenClassesFromHtml(html: string): Set<string> {
  const hidden = new Set<string>();
  const lower = html.toLowerCase();
  let pos = 0;
  while (pos < html.length) {
    const start = lower.indexOf("<style", pos);
    if (start === -1) break;
    const afterName = start + 6;
    if (afterName < html.length && !/[\s/>]/.test(html[afterName])) {
      pos = afterName;
      continue;
    }
    const gt = html.indexOf(">", afterName);
    if (gt === -1) break;
    if (html.slice(afterName, gt).trimEnd().endsWith("/")) {
      pos = gt + 1;
      continue;
    }
    const end = findRawTagEnd(html, gt + 1, "style");
    const closeIdx = lower.lastIndexOf("</style", end);
    const cssText = closeIdx > gt ? html.slice(gt + 1, closeIdx) : html.slice(gt + 1, end);
    collectHiddenClassesFromCss(cssText, hidden);
    pos = end;
  }
  return hidden;
}

function escapeMdLinkUrl(url: string): string {
  return url
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/\[/g, "%5B")
    .replace(/\]/g, "%5D")
    .replace(/\s+/g, "%20");
}

function escapeMdLinkText(text: string): string {
  return text.replace(/([[\]()])/g, "\\$1");
}

function parseTagAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null);
  const n = rawAttrs.length;
  let i = 0;
  while (i < n) {
    while (i < n && /\s/.test(rawAttrs[i])) i++;
    if (i >= n) break;
    if (rawAttrs[i] === "/") {
      i++;
      continue;
    }
    const nameStart = i;
    while (i < n && !/[\s=/>]/.test(rawAttrs[i])) i++;
    const name = rawAttrs.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }
    while (i < n && /\s/.test(rawAttrs[i])) i++;
    if (i < n && rawAttrs[i] === "=") {
      i++;
      while (i < n && /\s/.test(rawAttrs[i])) i++;
      let val = "";
      if (i < n && (rawAttrs[i] === '"' || rawAttrs[i] === "'")) {
        const quote = rawAttrs[i++];
        const valStart = i;
        while (i < n && rawAttrs[i] !== quote) i++;
        val = rawAttrs.slice(valStart, i);
        if (i < n && rawAttrs[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < n && !/[\s>]/.test(rawAttrs[i])) i++;
        val = rawAttrs.slice(valStart, i);
      }
      attrs[name] = stripInvisibleUnicode(decodeHtmlEntitiesOnce(val));
    } else {
      attrs[name] = "";
    }
  }
  return attrs;
}

function sanitizeLinkTarget(raw: string): string {
  const cleaned = stripInvisibleUnicode(decodeHtmlEntitiesOnce(raw)).trim();
  if (!cleaned) return "";
  const schemeProbe = cleaned.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  if (
    schemeProbe.startsWith("javascript:") ||
    schemeProbe.startsWith("data:") ||
    schemeProbe.startsWith("vbscript:")
  ) {
    return "";
  }
  return cleaned;
}

const STRIP_CONTAINER_TAGS = new Set([
  "script",
  "style",
  "nav",
  "footer",
  "template",
  "iframe",
  "svg",
  "noscript",
  "xmp",
  "textarea",
  "option",
  "select",
  "math",
]);
const RAW_TEXT_TAGS = new Set(["script", "style", "xmp", "textarea"]);
const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function finalizeMarkdown(raw: string): string {
  return raw.replace(/\n{3,}/g, "\n\n").trim();
}

function findRawTagEnd(html: string, fromIdx: number, tag: string): number {
  const lower = html.toLowerCase();
  const needle = `</${tag}`;
  let pos = fromIdx;
  while (pos < html.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) return html.length;
    const after = idx + needle.length;
    if (after < html.length && (html[after] === ">" || /\s/.test(html[after]))) {
      const gt = html.indexOf(">", after);
      return gt === -1 ? html.length : gt + 1;
    }
    pos = after;
  }
  return html.length;
}

export function htmlToMarkdown(html: string): string {
  const n = html.length;
  const hiddenClasses = collectHiddenClassesFromHtml(html);
  const fullChunks: string[] = [];
  const mainChunks: string[] = [];
  const articleChunks: string[] = [];

  interface StackFrame {
    tag: string;
    strip: boolean;
    hidden: boolean;
    isMain: boolean;
    isArticle: boolean;
    linkHref?: string;
    isPre?: boolean;
    isInlineCode?: boolean;
  }

  const stack: StackFrame[] = [];
  let stripDepth = 0;
  let hiddenDepth = 0;
  let mainDepth = 0;
  let articleDepth = 0;
  let preDepth = 0;
  let linkDepth = 0;

  const emitRaw = (s: string) => {
    if (!s || stripDepth > 0 || hiddenDepth > 0) return;
    fullChunks.push(s);
    if (mainDepth > 0) mainChunks.push(s);
    if (articleDepth > 0) articleChunks.push(s);
  };

  const emitText = (rawText: string) => {
    if (!rawText || stripDepth > 0 || hiddenDepth > 0) return;
    let decoded = stripInvisibleUnicode(decodeHtmlEntitiesOnce(rawText));
    if (preDepth === 0) decoded = decoded.replace(/[ \t]+/g, " ");
    if (linkDepth > 0) decoded = escapeMdLinkText(decoded);
    emitRaw(decoded);
  };

  const popFrame = (frame: StackFrame) => {
    if (frame.strip) stripDepth--;
    if (frame.hidden) hiddenDepth--;
    if (frame.isMain) mainDepth--;
    if (frame.isArticle) articleDepth--;
    if (frame.isPre) {
      if (preDepth > 0) preDepth--;
      emitRaw("\n```\n");
    } else if (frame.isInlineCode) {
      emitRaw("`");
    }
    if (frame.linkHref) {
      if (linkDepth > 0) linkDepth--;
      emitRaw(`](${frame.linkHref})`);
    }
    if (frame.tag === "h1" || frame.tag === "h2" || frame.tag === "h3" || frame.tag === "h4" || frame.tag === "h5" || frame.tag === "h6" || frame.tag === "blockquote" || frame.tag === "div") {
      emitRaw("\n");
    } else if (frame.tag === "p") {
      emitRaw("\n\n");
    }
  };

  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      emitText(html.slice(i));
      break;
    }
    if (lt > i) {
      emitText(html.slice(i, lt));
    }

    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      if (endComment === -1) break;
      i = endComment + 3;
      continue;
    }
    if (html.startsWith("<![CDATA[", lt)) {
      const endCdata = html.indexOf("]]>", lt + 9);
      if (endCdata === -1) {
        emitText(html.slice(lt + 9));
        break;
      }
      emitText(html.slice(lt + 9, endCdata));
      i = endCdata + 3;
      continue;
    }
    if (html.startsWith("<!", lt)) {
      const endDecl = html.indexOf(">", lt + 2);
      if (endDecl === -1) break;
      i = endDecl + 1;
      continue;
    }
    if (html.startsWith("<?", lt)) {
      const endPi = html.indexOf("?>", lt + 2);
      if (endPi === -1) break;
      i = endPi + 2;
      continue;
    }

    let pos = lt + 1;
    const isClose = pos < n && html[pos] === "/";
    if (isClose) pos++;

    const tagStart = pos;
    while (pos < n && /[A-Za-z0-9:-]/.test(html[pos])) pos++;
    const tag = html.slice(tagStart, pos).toLowerCase();
    if (!tag) {
      emitText("<");
      i = lt + 1;
      continue;
    }

    let quote: '"' | "'" | null = null;
    while (pos < n) {
      const ch = html[pos];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      pos++;
    }
    if (pos >= n) break;
    const gt = pos;
    const rawAttrSlice = html.slice(tagStart + tag.length, gt);
    const selfClosing = !isClose && rawAttrSlice.trimEnd().endsWith("/");
    i = gt + 1;

    if (isClose) {
      for (let idx = stack.length - 1; idx >= 0; idx--) {
        if (stack[idx].tag === tag) {
          while (stack.length > idx) {
            popFrame(stack.pop()!);
          }
          break;
        }
      }
      continue;
    }

    if (RAW_TEXT_TAGS.has(tag)) {
      if (!selfClosing) i = findRawTagEnd(html, i, tag);
      continue;
    }

    const attrs = rawAttrSlice.trim() ? parseTagAttributes(rawAttrSlice) : {};
    const hasHiddenClass =
      hiddenClasses.size > 0 &&
      typeof attrs.class === "string" &&
      attrs.class
        .trim()
        .split(/\s+/)
        .some((c) => hiddenClasses.has(c.toLowerCase()));
    const hidden =
      Object.hasOwn(attrs, "hidden") ||
      (attrs["aria-hidden"] ?? "").trim().toLowerCase() === "true" ||
      (attrs.style ? isHiddenStyle(attrs.style) : false) ||
      hasHiddenClass;
    const strip = STRIP_CONTAINER_TAGS.has(tag);

    if (VOID_TAGS.has(tag) || selfClosing) {
      if (stripDepth === 0 && hiddenDepth === 0 && !hidden && !strip) {
        if (tag === "br") {
          emitRaw("\n");
        } else if (tag === "img") {
          const safeSrc = attrs.src ? sanitizeLinkTarget(attrs.src) : "";
          const alt = (attrs.alt ?? "").trim();
          const escapedAlt = escapeMdLinkText(alt);
          const isRemoteImg = /^(?:https?:)?\/\//i.test(safeSrc);
          if (safeSrc && !isRemoteImg) emitRaw(`![${escapedAlt}](${escapeMdLinkUrl(safeSrc)})`);
          else if (escapedAlt) emitRaw(escapedAlt);
        }
      }
      continue;
    }

    const isMain = tag === "main" && stripDepth === 0 && hiddenDepth === 0 && !hidden && !strip;
    const isArticle = tag === "article" && stripDepth === 0 && hiddenDepth === 0 && !hidden && !strip;
    let linkHref: string | undefined;
    let isPre = false;
    let isInlineCode = false;

    if (stripDepth === 0 && hiddenDepth === 0 && !hidden && !strip) {
      if (tag === "h1") emitRaw("\n# ");
      else if (tag === "h2") emitRaw("\n## ");
      else if (tag === "h3") emitRaw("\n### ");
      else if (tag === "h4" || tag === "h5" || tag === "h6") emitRaw("\n#### ");
      else if (tag === "pre") {
        emitRaw("\n```\n");
        preDepth++;
        isPre = true;
      } else if (tag === "code") {
        if (preDepth === 0) {
          emitRaw("`");
          isInlineCode = true;
        }
      } else if (tag === "a") {
        const safeHref = attrs.href ? sanitizeLinkTarget(attrs.href) : "";
        if (safeHref) {
          emitRaw("[");
          linkHref = escapeMdLinkUrl(safeHref);
          linkDepth++;
        }
      } else if (tag === "li") emitRaw("\n- ");
      else if (tag === "blockquote") emitRaw("\n> ");
      else if (tag === "p") emitRaw("\n\n");
      else if (tag === "div") emitRaw("\n");
    }

    if (strip) stripDepth++;
    if (hidden) hiddenDepth++;
    if (isMain) mainDepth++;
    if (isArticle) articleDepth++;

    stack.push({ tag, strip, hidden, isMain, isArticle, linkHref, isPre, isInlineCode });
  }

  while (stack.length > 0) {
    popFrame(stack.pop()!);
  }

  const mainMd = finalizeMarkdown(mainChunks.join(""));
  if (mainMd.length > 0) return mainMd;
  const articleMd = finalizeMarkdown(articleChunks.join(""));
  if (articleMd.length > 0) return articleMd;
  return finalizeMarkdown(fullChunks.join(""));
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

async function execFileUtf8(cmd: string, args: string[], cwd?: string, signal?: AbortSignal): Promise<string> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, encoding: "utf-8", maxBuffer: 4 * 1024 * 1024, timeout: 10_000, signal }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

export interface DelegatedBridgeRequest {
  binary: string;
  label: string;
  abortMessage: string;
  errorFallback: string;
  runningPlaceholder: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }) => void;
  extraDetails?: Record<string, unknown>;
  includeCwd?: boolean;
  includeTimedOut?: boolean;
}

export async function runDelegatedBridge(req: DelegatedBridgeRequest) {
  const { deriveCliBridgeOutput, runCliBridge, sanitizeCliBridgeEnv } = await import("./cli-bridge");
  const baseDetails = {
    ...(req.includeCwd ? { cwd: req.cwd } : {}),
    ...(req.extraDetails ?? {}),
  };

  const bridgeBaseEnv = sanitizeCliBridgeEnv(req.env ?? process.env);
  const sanitizedEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(bridgeBaseEnv)) {
    if (v === undefined) continue;
    if (INJECTION_ENV_KEY_RE.test(k)) continue;
    sanitizedEnv[k] = v;
  }

  const { exitCode, stdout, stderr, wasAborted, timedOut } = await runCliBridge({
    binary: req.binary,
    args: req.args,
    cwd: req.cwd,
    env: sanitizedEnv,
    signal: req.signal,
    timeoutMs: req.timeoutMs,
    runningPlaceholder: req.runningPlaceholder,
    onUpdate: req.onUpdate
      ? (u) =>
          req.onUpdate!({
            content: [{ type: "text", text: u.displayText }],
            details: {
              exitCode: -1,
              stdout: u.stdout,
              stderr: u.stderr,
              ...baseDetails,
            },
          })
      : undefined,
  });

  if (wasAborted) {
    return {
      content: [{ type: "text" as const, text: req.abortMessage }],
      isError: true,
      details: { exitCode: 130, stdout, stderr, ...baseDetails },
    };
  }

  const { isError, outputText } = deriveCliBridgeOutput(exitCode, stdout, stderr, req.errorFallback);
  return {
    content: [{ type: "text" as const, text: outputText }],
    isError,
    details: {
      exitCode,
      stdout,
      stderr,
      ...baseDetails,
      ...(req.includeTimedOut ? { timedOut } : {}),
    },
  };
}

function sessionTranscripts(root: string): { file: string; bytes: number }[] {
  const out: { file: string; bytes: number }[] = [];
  let projects: fs.Dirent[];
  try {
    projects = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const dir = path.join(root, project.name);
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
      try {
        out.push({ file: file.name, bytes: fs.statSync(path.join(dir, file.name)).size });
      } catch {
        // ignore unreadable transcript
      }
    }
  }
  return out;
}

export async function runDoctorCommand(ctx: any): Promise<void> {
  const checks: string[] = [];
  const home = os.homedir();
  const bins = ["pi", "claude", "agy", "hermes", "rtk", "git", "hx", "bun", "node", "jq", "flock"];
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const hasBin = (bin: string) =>
    pathDirs.some((d) => {
      try {
        fs.accessSync(path.join(d, bin), fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  const missingBins = bins.filter((b) => !hasBin(b));
  checks.push(
    missingBins.length === 0
      ? "✓ All essential CLI binaries installed (pi, claude, agy, hermes, rtk, hx, bun, node)"
      : `✗ Missing binaries: ${missingBins.join(", ")}`,
  );

  const piDir = path.join(home, ".pi", "agent");
  const subdirs = ["agents", "skills", "prompts", "extensions", "themes", "rules"];
  const missingDirs = subdirs.filter((d) => !fs.existsSync(path.join(piDir, d)));
  checks.push(
    missingDirs.length === 0
      ? "✓ All Pi configuration symlinks present in ~/.pi/agent/"
      : `✗ Missing ~/.pi/agent subdirectories: ${missingDirs.join(", ")}`,
  );

  const configPath = path.join(piDir, "settings.json");
  if (fs.existsSync(configPath)) {
    checks.push(
      fs.lstatSync(configPath).isSymbolicLink()
        ? "✗ ~/.pi/agent/settings.json is a symlink (Pi updates it at runtime and dirties the repo; run make pi/install)"
        : "✓ ~/.pi/agent/settings.json is a managed copy (runtime updates stay out of the repo)",
    );
  }

  const sessionRoot = path.join(piDir, "sessions");
  if (fs.existsSync(sessionRoot)) {
    const transcripts = sessionTranscripts(sessionRoot);
    const totalMB = transcripts.reduce((sum, t) => sum + t.bytes, 0) / 1048576;
    const largest = transcripts
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 3)
      .map((t) => `${(t.bytes / 1048576).toFixed(1)} MB`)
      .join(", ");
    const { resolveRetentionDays } = await import("./session-retention");
    const days = resolveRetentionDays(process.env.PI_SESSION_RETENTION_DAYS);
    const policy = days < 1 ? "retention disabled" : `auto-prune > ${days}d at start`;
    checks.push(
      `${totalMB >= 2048 ? "!" : "✓"} Session storage ${totalMB.toFixed(0)} MB across ${transcripts.length} transcript(s) (${policy})` +
        (largest ? `; largest: ${largest}` : ""),
    );
  }

  try {
    const branch = (await execFileUtf8("git", ["rev-parse", "--abbrev-ref", "HEAD"], ctx.cwd)).trim();
    checks.push(`✓ Git repository active on branch [${branch}]`);
  } catch {
    checks.push("○ Current workspace is not a Git repository");
  }

  ctx.ui.notify(`=== Pi System Doctor ===\n\n${checks.join("\n")}\n\nStatus: Harness is OPERATIONAL 🚀`, "info");
}

export async function runDiffCommand(ctx: any): Promise<void> {
  try {
    const diff = (await execFileUtf8("git", ["diff", "HEAD"], ctx.cwd)).trim();
    if (!diff) {
      ctx.ui.notify("No uncommitted changes in working tree.", "info");
      return;
    }
    const allLines = diff.split("\n");
    const lines = allLines.slice(0, 30).join("\n");
    ctx.ui.notify(`Git Diff (${allLines.length} lines):\n\n${lines}${allLines.length > 30 ? "\n..." : ""}`, "info");
  } catch (e: any) {
    ctx.ui.notify(`Git diff failed: ${e.message}`, "error");
  }
}

export async function runCleanCommand(ctx: any): Promise<void> {
  const tmpDir = path.join(os.homedir(), ".cache", "pi");
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  ctx.ui.notify("✓ Transient cache cleaned.", "info");
}

export async function handleHxCommand(args: string | undefined, ctx: any): Promise<void> {
  const parts = (args || "").trim().split(/\s+/);
  if (!parts[0]) {
    ctx.ui.notify("Usage: /hx <filename> [line]", "warning");
    return;
  }
  const line = parts[1] ? parseInt(parts[1], 10) : undefined;
  const res = openHelix(parts[0], line, ctx.cwd);
  ctx.ui.notify(res.message, res.success ? "info" : "error");
}

export async function executeAstGrepSearch(
  p: { pattern: string; language?: string; path?: string },
  cwd: string,
  signal?: AbortSignal,
) {
  const result = await runAstSearchAsync(p.pattern, cwd, p.language, p.path, signal);
  if (!result.success) {
    return { content: [{ type: "text" as const, text: result.message }], details: { success: false, count: 0 } };
  }

  let text = `${result.message}\n\n`;
  for (const m of result.matches.slice(0, 25)) {
    text += `${m.file}:${m.line}:${m.column}\n\`\`\`\n${m.text.trim()}\n\`\`\`\n\n`;
  }
  if (result.matches.length > 25) text += `\n... ${result.matches.length - 25} more matches truncated.`;
  return { content: [{ type: "text" as const, text: text.trim() }], details: { success: true, count: result.matches.length } };
}

export async function executeQuestionnaire(
  params: { title: string; options?: string[]; allowCustomInput?: boolean },
  ctx: any,
) {
  if (!ctx.hasUI) {
    return {
      content: [{ type: "text" as const, text: `(Non-interactive mode) Assumed default option for: "${params.title}"` }],
      details: { chosen: params.options?.[0] || "default" },
    };
  }
  const { options, customAppended } = buildQuestionOptions(params.options, params.allowCustomInput ?? true);
  const choice = await ctx.ui.select(params.title, options);
  if (customAppended && choice === CUSTOM_INPUT_SENTINEL) {
    const custom = await ctx.ui.editor(`Custom response for: ${params.title}`, "");
    return { content: [{ type: "text" as const, text: `User responded: "${custom || "(empty)"}"` }], details: { chosen: custom || "" } };
  }
  return { content: [{ type: "text" as const, text: `User selected: "${choice || "(cancelled)"}"` }], details: { chosen: choice || "" } };
}

const NATIVE_FETCH = globalThis.fetch;
const MAX_CONTENT_LENGTH_BYTES = 10 * 1024 * 1024;
const WEB_CACHE_MAX_ENTRIES = 128;
const WEB_CACHE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const WEB_CACHE_TTL_MS = 300_000;

export type DnsLookupRecord = { address: string; family?: number };
export type DnsLookupFn = (hostname: string) => Promise<DnsLookupRecord[]>;
export type PinnedDialOverrideFn = (info: {
  hostname: string;
  port: number;
  resolvedIp: string;
  family: 4 | 6;
  protocol: "http:" | "https:";
}) => { address: string; port: number; protocol?: "http:" | "https:" } | null;

let testDnsLookup: DnsLookupFn | null = null;
let testPinnedDialOverride: PinnedDialOverrideFn | null = null;

export function setDnsLookupForTest(fn: DnsLookupFn | null): void {
  testDnsLookup = fn;
  clearWebCacheForTest();
}

export function setPinnedDialOverrideForTest(fn: PinnedDialOverrideFn | null): void {
  testPinnedDialOverride = fn;
  clearWebCacheForTest();
}

interface CachedFetchData {
  kind: "fetch";
  title: string;
  fullMarkdown: string;
  status: number;
}

interface CachedSearchData {
  kind: "search";
  results: SearchResult[];
}

type WebCachePayload = CachedFetchData | CachedSearchData;

interface WebCacheEntry {
  payload: WebCachePayload;
  bytes: number;
  expiresAt: number;
}

class WebLruCache {
  private readonly map = new Map<string, WebCacheEntry>();
  private totalBytes = 0;

  get(key: string): WebCachePayload | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.map.delete(key);
      this.totalBytes -= entry.bytes;
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.payload;
  }

  set(key: string, payload: WebCachePayload, bytes: number): void {
    if (bytes <= 0 || bytes > WEB_CACHE_MAX_TOTAL_BYTES) return;
    const prev = this.map.get(key);
    if (prev) {
      this.map.delete(key);
      this.totalBytes -= prev.bytes;
    }
    while ((this.map.size >= WEB_CACHE_MAX_ENTRIES || this.totalBytes + bytes > WEB_CACHE_MAX_TOTAL_BYTES) && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey)!;
      this.map.delete(oldestKey);
      this.totalBytes -= oldest.bytes;
    }
    this.map.set(key, { payload, bytes, expiresAt: Date.now() + WEB_CACHE_TTL_MS });
    this.totalBytes += bytes;
  }
}

let webCacheByFetch = new WeakMap<typeof fetch, WebLruCache>();

export function clearWebCacheForTest(): void {
  webCacheByFetch = new WeakMap<typeof fetch, WebLruCache>();
}

function getActiveWebCache(): WebLruCache {
  const fn = globalThis.fetch;
  let cache = webCacheByFetch.get(fn);
  if (!cache) {
    cache = new WebLruCache();
    webCacheByFetch.set(fn, cache);
  }
  return cache;
}

const DISALLOWED_MIME_EXACT = new Set([
  "application/pdf",
  "application/octet-stream",
  "application/zip",
  "application/gzip",
  "application/x-gzip",
  "application/x-tar",
  "application/x-bzip2",
  "application/x-7z-compressed",
  "application/x-rar-compressed",
  "application/wasm",
  "application/x-executable",
  "application/x-sharedlib",
  "text/event-stream",
  "application/javascript",
  "text/javascript",
  "image/svg+xml",
]);
const DISALLOWED_MIME_PREFIXES = ["image/", "audio/", "video/", "font/", "application/vnd."];
const CROSS_ORIGIN_STRIPPED_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-api-key",
  "x-auth-token",
  "private-token",
  "x-csrf-token",
  "x-xsrf-token",
]);
const HEADER_CRLF_RE = /[\r\n\0]/;
const SUPPORTED_CONTENT_ENCODINGS = new Set(["gzip", "deflate", "br"]);
const MAX_CONTENT_ENCODING_LAYERS = 2;
const MAX_HTTP_HEADER_BYTES = 16_384;

function isDisallowedMime(mime: string): boolean {
  if (!mime) return false;
  if (DISALLOWED_MIME_EXACT.has(mime)) return true;
  return DISALLOWED_MIME_PREFIXES.some((p) => mime.startsWith(p));
}

function stripCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (CROSS_ORIGIN_STRIPPED_HEADERS.has(lk)) continue;
    out[k] = v;
  }
  return out;
}

function validateRequestHeaders(headers: Record<string, string>): { ok: true; headers: Record<string, string> } | { ok: false; error: string } {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (HEADER_CRLF_RE.test(k) || HEADER_CRLF_RE.test(String(v))) {
      return { ok: false, error: `Invalid request header containing CR/LF/NUL: ${k}` };
    }
    out[k] = v;
  }
  return { ok: true, headers: out };
}

function parseAndValidateContentEncoding(
  raw: string | null | undefined,
): { ok: true; encodings: string[] } | { ok: false; error: string } {
  if (!raw || !raw.trim()) return { ok: true, encodings: [] };
  const parts = raw
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const encodings: string[] = [];
  const seen = new Set<string>();
  for (const rawEnc of parts) {
    if (rawEnc === "identity") continue;
    const normalized = rawEnc === "x-gzip" ? "gzip" : rawEnc;
    if (!SUPPORTED_CONTENT_ENCODINGS.has(normalized)) {
      return { ok: false, error: `Unsupported Content-Encoding: ${rawEnc}` };
    }
    if (seen.has(normalized)) {
      return { ok: false, error: `Duplicate Content-Encoding: ${normalized}` };
    }
    seen.add(normalized);
    encodings.push(normalized);
    if (encodings.length > MAX_CONTENT_ENCODING_LAYERS) {
      return { ok: false, error: `Content-Encoding chain exceeds maximum depth (${MAX_CONTENT_ENCODING_LAYERS})` };
    }
  }
  return { ok: true, encodings };
}

async function resolveAndValidateDns(
  url: string,
): Promise<{ ok: true; records?: DnsLookupRecord[] } | { ok: false; blocked: boolean; error: string }> {
  const shouldLookup = testDnsLookup !== null || globalThis.fetch === NATIVE_FETCH;
  if (!shouldLookup) return { ok: true };
  let hostname = new URL(url).hostname;
  if (hostname.startsWith("[") && hostname.endsWith("]")) hostname = hostname.slice(1, -1);
  if (!hostname) {
    return { ok: false, blocked: true, error: "Blocked empty hostname" };
  }
  if (isIpLiteral(hostname)) {
    return { ok: true, records: [{ address: hostname, family: hostname.includes(":") ? 6 : 4 }] };
  }
  try {
    const records = testDnsLookup
      ? await testDnsLookup(hostname)
      : await dns.promises.lookup(hostname, { all: true });
    if (!Array.isArray(records) || records.length === 0) {
      return { ok: false, blocked: false, error: `DNS lookup returned no addresses for ${hostname}` };
    }
    for (const rec of records) {
      if (!rec || typeof rec.address !== "string" || isBlockedHost(rec.address)) {
        return { ok: false, blocked: true, error: `Blocked DNS resolution for ${hostname} -> ${rec?.address ?? "invalid"}` };
      }
    }
    return { ok: true, records };
  } catch (err: any) {
    return { ok: false, blocked: false, error: `DNS lookup failed for ${hostname}: ${err?.message ?? String(err)}` };
  }
}

type SafeFetchResult =
  | { ok: true; status: number; statusText: string; httpOk: boolean; contentType: string; text: string }
  | { ok: false; blocked: boolean; error: string };

export async function readBodyBounded(res: Response, maxBodyBytes: number): Promise<string> {
  if (!(maxBodyBytes > 0)) {
    await res.body?.cancel?.().catch(() => {});
    return "";
  }
  if (res.body === null || res.body === undefined) {
    return "";
  }
  const reader = res.body.getReader?.();
  if (!reader) {
    const asyncIter = (res.body as unknown as Record<symbol, unknown>)[Symbol.asyncIterator];
    if (typeof asyncIter !== "function") {
      throw new Error("Response body does not support bounded streaming");
    }
    const decoder = new TextDecoder("utf-8");
    const chunks: string[] = [];
    let total = 0;
    let truncated = false;
    for await (const raw of res.body as unknown as AsyncIterable<Uint8Array | string>) {
      const value = typeof raw === "string" ? new TextEncoder().encode(raw) : raw;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBodyBytes - total;
      if (value.byteLength >= remaining) {
        chunks.push(decoder.decode(value.subarray(0, remaining), { stream: true }));
        truncated = true;
        break;
      }
      total += value.byteLength;
      chunks.push(decoder.decode(value, { stream: true }));
    }
    if (!truncated) {
      chunks.push(decoder.decode());
    }
    return chunks.join("");
  }
  const decoder = new TextDecoder("utf-8");
  const chunks: string[] = [];
  let total = 0;
  let truncated = false;
  let finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBodyBytes - total;
      if (value.byteLength >= remaining) {
        chunks.push(decoder.decode(value.subarray(0, remaining), { stream: true }));
        truncated = true;
        break;
      }
      total += value.byteLength;
      chunks.push(decoder.decode(value, { stream: true }));
    }
    if (!truncated) {
      chunks.push(decoder.decode());
    }
    return chunks.join("");
  } finally {
    if (!finished) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel error
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore releaseLock error
    }
  }
}

type PinnedHopResult =
  | { kind: "redirect"; status: number; location: string | null }
  | { kind: "result"; result: SafeFetchResult };

function headerValueToString(val: string | string[] | undefined): string | null {
  if (val === undefined) return null;
  return Array.isArray(val) ? val.join(", ") : val;
}

async function fetchPinnedHttpHop(
  parsed: URL,
  resolvedIp: string,
  family: 4 | 6,
  headers: Record<string, string>,
  maxBodyBytes: number,
  signal: AbortSignal,
): Promise<PinnedHopResult> {
  if (signal.aborted) {
    return { kind: "result", result: { ok: false, blocked: false, error: "Aborted" } };
  }
  const rawHostname = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  const defaultPort = parsed.protocol === "https:" ? 443 : 80;
  const targetPort = parsed.port ? Number(parsed.port) : defaultPort;
  let dialAddress = resolvedIp;
  let dialPort = targetPort;
  let dialProtocol: "http:" | "https:" = parsed.protocol === "https:" ? "https:" : "http:";
  if (testPinnedDialOverride) {
    const override = testPinnedDialOverride({
      hostname: rawHostname,
      port: targetPort,
      resolvedIp,
      family,
      protocol: dialProtocol,
    });
    if (override) {
      dialAddress = override.address;
      dialPort = override.port;
      if (override.protocol) dialProtocol = override.protocol;
    }
  }

  const transportMod = dialProtocol === "https:" ? await import("node:https") : await import("node:http");
  const zlibMod = await import("node:zlib");

  const reqHeaders: Record<string, string> = {};
  let hasAcceptEncoding = false;
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk === "host") continue;
    if (lk === "accept-encoding") hasAcceptEncoding = true;
    reqHeaders[k] = v;
  }
  reqHeaders.Host = parsed.host;
  if (!hasAcceptEncoding) {
    reqHeaders["Accept-Encoding"] = "gzip, deflate, br";
  }

  return new Promise<PinnedHopResult>((resolve) => {
    let settled = false;
    let activeRes: import("node:http").IncomingMessage | null = null;
    const activeDecoders: Array<import("node:stream").Transform> = [];

    const destroyAll = (err?: Error) => {
      for (const dec of activeDecoders) {
        try {
          dec.destroy(err);
        } catch {
          // ignore
        }
      }
      if (activeRes && !activeRes.destroyed) {
        try {
          activeRes.destroy(err);
        } catch {
          // ignore
        }
      }
      if (!req.destroyed) {
        try {
          req.destroy(err);
        } catch {
          // ignore
        }
      }
    };

    const finish = (outcome: PinnedHopResult) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    const onAbort = () => {
      destroyAll(new Error("Aborted"));
      finish({ kind: "result", result: { ok: false, blocked: false, error: "Aborted" } });
    };

    const reqOpts: Record<string, unknown> = {
      host: dialAddress,
      port: dialPort,
      family: dialAddress.includes(":") ? 6 : 4,
      path: `${parsed.pathname}${parsed.search}` || "/",
      method: "GET",
      headers: reqHeaders,
      agent: false,
      maxHeaderSize: MAX_HTTP_HEADER_BYTES,
    };
    if (dialProtocol === "https:" && !isIpLiteral(rawHostname)) {
      reqOpts.servername = rawHostname;
    }

    const req = transportMod.request(reqOpts, (res) => {
      activeRes = res;
      res.on("error", (err) => {
        destroyAll();
        finish({ kind: "result", result: { ok: false, blocked: false, error: err?.message ?? String(err) } });
      });

      if (signal.aborted) {
        destroyAll(new Error("Aborted"));
        finish({ kind: "result", result: { ok: false, blocked: false, error: "Aborted" } });
        return;
      }

      const rawHeaderBytes = res.rawHeaders.reduce((acc, s) => acc + Buffer.byteLength(s, "utf8") + 2, 0);
      if (rawHeaderBytes > MAX_HTTP_HEADER_BYTES) {
        destroyAll();
        finish({ kind: "result", result: { ok: false, blocked: false, error: `Response headers exceed ${MAX_HTTP_HEADER_BYTES} bytes` } });
        return;
      }

      const status = res.statusCode ?? 0;
      const statusText = res.statusMessage ?? "";
      if (status >= 300 && status <= 399) {
        const location = headerValueToString(res.headers.location);
        res.destroy();
        finish({ kind: "redirect", status, location });
        return;
      }
      if (status < 200 || status >= 300) {
        res.destroy();
        finish({
          kind: "result",
          result: { ok: true, status, statusText, httpOk: false, contentType: "", text: "" },
        });
        return;
      }

      const contentType = (headerValueToString(res.headers["content-type"]) ?? "").split(";")[0].trim().toLowerCase();
      if (isDisallowedMime(contentType)) {
        res.destroy();
        finish({ kind: "result", result: { ok: false, blocked: false, error: `Unsupported content type: ${contentType}` } });
        return;
      }

      const encCheck = parseAndValidateContentEncoding(headerValueToString(res.headers["content-encoding"]));
      if (encCheck.ok === false) {
        res.destroy();
        finish({ kind: "result", result: { ok: false, blocked: false, error: encCheck.error } });
        return;
      }

      const rawLen = headerValueToString(res.headers["content-length"]);
      if (rawLen !== null) {
        const parsedLen = Number(rawLen.trim());
        const isCompressed = encCheck.encodings.length > 0;
        const maxAllowedLen = isCompressed ? maxBodyBytes : MAX_CONTENT_LENGTH_BYTES;
        if (Number.isFinite(parsedLen) && parsedLen > maxAllowedLen) {
          res.destroy();
          finish({
            kind: "result",
            result: { ok: false, blocked: false, error: `Content-Length (${parsedLen}) exceeds limit (${maxAllowedLen})` },
          });
          return;
        }
      }

      if (!(maxBodyBytes > 0)) {
        res.destroy();
        finish({ kind: "result", result: { ok: true, status, statusText, httpOk: true, contentType, text: "" } });
        return;
      }

      const decoder = new TextDecoder("utf-8");
      const chunks: string[] = [];

      if (encCheck.encodings.length === 0) {
        let total = 0;
        let truncated = false;
        res.on("data", (rawChunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, "utf8");
          if (buf.byteLength === 0) return;
          const remaining = maxBodyBytes - total;
          if (buf.byteLength >= remaining) {
            chunks.push(decoder.decode(buf.subarray(0, remaining), { stream: true }));
            truncated = true;
            res.destroy();
            finish({
              kind: "result",
              result: { ok: true, status, statusText, httpOk: true, contentType, text: chunks.join("") },
            });
            return;
          }
          total += buf.byteLength;
          chunks.push(decoder.decode(buf, { stream: true }));
        });
        res.on("end", () => {
          if (!truncated) chunks.push(decoder.decode());
          finish({
            kind: "result",
            result: { ok: true, status, statusText, httpOk: true, contentType, text: chunks.join("") },
          });
        });
        res.on("close", () => {
          if (!settled) {
            if (!truncated) chunks.push(decoder.decode());
            finish({
              kind: "result",
              result: { ok: true, status, statusText, httpOk: true, contentType, text: chunks.join("") },
            });
          }
        });
        return;
      }

      // Compressed response: stream-decompress in reverse Content-Encoding order with strict output byte cap.
      let wireBytes = 0;
      res.on("data", (rawChunk: Buffer | string) => {
        if (settled) return;
        const len = Buffer.isBuffer(rawChunk) ? rawChunk.byteLength : Buffer.byteLength(rawChunk, "utf8");
        wireBytes += len;
        if (wireBytes > MAX_CONTENT_LENGTH_BYTES) {
          destroyAll();
          finish({
            kind: "result",
            result: { ok: false, blocked: false, error: `Compressed response exceeds limit (${MAX_CONTENT_LENGTH_BYTES} bytes)` },
          });
        }
      });

      const zOpts = { maxOutputLength: maxBodyBytes + 1 };
      let currentStream: NodeJS.ReadableStream = res;
      for (const enc of [...encCheck.encodings].reverse()) {
        const dec =
          enc === "gzip"
            ? zlibMod.createGunzip(zOpts)
            : enc === "deflate"
              ? zlibMod.createInflate(zOpts)
              : zlibMod.createBrotliDecompress(zOpts);
        activeDecoders.push(dec);
        dec.on("error", (err) => {
          destroyAll();
          finish({
            kind: "result",
            result: { ok: false, blocked: false, error: `Decompression failed: ${err?.message ?? String(err)}` },
          });
        });
        currentStream = currentStream.pipe(dec);
      }

      let decompressedBytes = 0;
      currentStream.on("data", (rawChunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, "utf8");
        decompressedBytes += buf.byteLength;
        if (decompressedBytes > maxBodyBytes) {
          destroyAll();
          finish({
            kind: "result",
            result: { ok: false, blocked: false, error: `Decompressed response exceeds body size limit (${maxBodyBytes} bytes)` },
          });
          return;
        }
        chunks.push(decoder.decode(buf, { stream: true }));
      });
      currentStream.on("end", () => {
        chunks.push(decoder.decode());
        finish({
          kind: "result",
          result: { ok: true, status, statusText, httpOk: true, contentType, text: chunks.join("") },
        });
      });
    });

    req.on("error", (err) => {
      destroyAll();
      finish({ kind: "result", result: { ok: false, blocked: false, error: err?.message ?? String(err) } });
    });

    signal.addEventListener("abort", onAbort, { once: true });
    req.end();
  });
}

/** Fetch text following redirects manually, re-validating every hop against the SSRF guard and DNS. */
export async function fetchSafeTextWithRedirects(
  initialUrl: string,
  headers: Record<string, string>,
  timeoutMs: number = 15000,
  maxRedirects: number = 5,
  maxBodyBytes: number = 2 * 1024 * 1024,
  signal?: AbortSignal,
): Promise<SafeFetchResult> {
  if (signal?.aborted) {
    return { ok: false, blocked: false, error: "Aborted" };
  }
  const first = assertSafeFetchUrl(initialUrl);
  if (first.ok === false) return { ok: false, blocked: true, error: first.reason };
  const hdrCheck = validateRequestHeaders(headers);
  if (hdrCheck.ok === false) return { ok: false, blocked: false, error: hdrCheck.error };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(new Error("Request timed out")), timeoutMs);
  timeoutId.unref?.();
  const onAbort = () => controller.abort(signal?.reason ?? new Error("Aborted"));
  signal?.addEventListener("abort", onAbort, { once: true });
  const usePinnedTransport = globalThis.fetch === NATIVE_FETCH;
  try {
    let curUrl = initialUrl;
    let curHeaders = { ...hdrCheck.headers };
    for (let hop = 0; ; hop++) {
      const dnsCheck = await resolveAndValidateDns(curUrl);
      if (dnsCheck.ok === false) return dnsCheck;
      if (controller.signal.aborted) {
        return { ok: false, blocked: false, error: "Aborted" };
      }

      let redirectLocation: string | null | undefined;
      if (usePinnedTransport) {
        const firstRec = dnsCheck.records?.[0];
        if (!firstRec) {
          return { ok: false, blocked: false, error: `DNS lookup returned no addresses for ${curUrl}` };
        }
        const family: 4 | 6 = firstRec.family === 6 || firstRec.address.includes(":") ? 6 : 4;
        const hopOut = await fetchPinnedHttpHop(
          new URL(curUrl),
          firstRec.address,
          family,
          curHeaders,
          maxBodyBytes,
          controller.signal,
        );
        if (hopOut.kind === "result") {
          return hopOut.result;
        }
        redirectLocation = hopOut.location;
      } else {
        const res = await fetch(curUrl, { signal: controller.signal, headers: curHeaders, redirect: "manual" });
        if (res.status >= 300 && res.status <= 399) {
          await res.body?.cancel?.().catch(() => {});
          redirectLocation = res.headers.get("location");
        } else {
          if (!res.ok) {
            await res.body?.cancel?.().catch(() => {});
            return { ok: true, status: res.status, statusText: res.statusText, httpOk: false, contentType: "", text: "" };
          }
          const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
          if (isDisallowedMime(contentType)) {
            await res.body?.cancel?.().catch(() => {});
            return { ok: false, blocked: false, error: `Unsupported content type: ${contentType}` };
          }
          const encCheck = parseAndValidateContentEncoding(res.headers.get("content-encoding"));
          if (encCheck.ok === false) {
            await res.body?.cancel?.().catch(() => {});
            return { ok: false, blocked: false, error: encCheck.error };
          }
          const rawLen = res.headers.get("content-length");
          if (rawLen !== null) {
            const parsedLen = Number(rawLen.trim());
            const isCompressed = encCheck.encodings.length > 0;
            const maxAllowedLen = isCompressed ? maxBodyBytes : MAX_CONTENT_LENGTH_BYTES;
            if (Number.isFinite(parsedLen) && parsedLen > maxAllowedLen) {
              await res.body?.cancel?.().catch(() => {});
              return { ok: false, blocked: false, error: `Content-Length (${parsedLen}) exceeds limit (${maxAllowedLen})` };
            }
          }
          const text = await readBodyBounded(res, maxBodyBytes);
          return { ok: true, status: res.status, statusText: res.statusText, httpOk: true, contentType, text };
        }
      }

      if (hop >= maxRedirects) return { ok: false, blocked: false, error: "too many redirects" };
      if (!redirectLocation) return { ok: false, blocked: false, error: "redirect without Location header" };
      if (HEADER_CRLF_RE.test(redirectLocation)) {
        return { ok: false, blocked: false, error: "Invalid redirect Location containing CR/LF/NUL" };
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(redirectLocation, curUrl).toString();
      } catch {
        return { ok: false, blocked: false, error: `Invalid redirect Location: ${redirectLocation}` };
      }
      const safe = assertSafeFetchUrl(nextUrl);
      if (safe.ok === false) return { ok: false, blocked: true, error: safe.reason };
      const curParsed = new URL(curUrl);
      const nextParsed = new URL(nextUrl);
      if (curParsed.protocol === "https:" && nextParsed.protocol === "http:") {
        return { ok: false, blocked: true, error: "Blocked HTTPS-to-HTTP redirect downgrade" };
      }
      if (curParsed.origin !== nextParsed.origin) {
        curHeaders = stripCrossOriginHeaders(curHeaders);
      }
      curUrl = nextUrl;
    }
  } catch (err: any) {
    return { ok: false, blocked: false, error: err?.message ?? String(err) };
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", onAbort);
  }
}

function looksLikeHtml(s: string): boolean {
  return /^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b|<title\b|<main\b|<article\b|<section\b|<div\b|<p\b|<h[1-6]\b|<ul\b|<ol\b|<table\b|<blockquote\b)/i.test(
    s.slice(0, 2048),
  );
}

function extractAndSanitizeTitle(html: string, fallback: string): string {
  const lower = html.toLowerCase();
  const open = lower.indexOf("<title");
  if (open === -1) return fallback;
  const gt = html.indexOf(">", open + 6);
  if (gt === -1) return fallback;
  const close = lower.indexOf("</title>", gt + 1);
  if (close === -1) return fallback;
  const inner = html.slice(gt + 1, close);
  const cleaned = stripInvisibleUnicode(decodeHtmlEntitiesOnce(inner))
    .replace(/<[^>]*>/g, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || fallback;
}

function sliceFetchResult(title: string, fullMarkdown: string, status: number, safeMaxChars: number) {
  const markdown =
    fullMarkdown.length > safeMaxChars
      ? fullMarkdown.slice(0, safeMaxChars) + `\n\n... [Content truncated at ${safeMaxChars} characters]`
      : fullMarkdown;
  return { title, markdown, status };
}

export async function fetchUrl(
  url: string,
  maxChars: number = 32000,
  signal?: AbortSignal,
): Promise<{ title: string; markdown: string; status: number }> {
  const safeMaxChars = Number.isFinite(maxChars) ? Math.max(0, Math.min(Math.floor(maxChars), 2 * 1024 * 1024)) : 32000;
  if (signal?.aborted) {
    return { title: "", markdown: "Fetch Error: Aborted", status: 0 };
  }
  const cache = getActiveWebCache();
  const cacheKey = `fetch:${url}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.kind === "fetch") {
    return sliceFetchResult(cached.title, cached.fullMarkdown, cached.status, safeMaxChars);
  }

  const r = await fetchSafeTextWithRedirects(
    url,
    {
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0",
      Accept: "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8, text/plain;q=0.7, */*;q=0.5",
    },
    15000,
    5,
    2 * 1024 * 1024,
    signal,
  );
  if (r.ok === false) {
    return { title: "", markdown: r.blocked ? `Blocked (SSRF guard): ${r.error}` : `Fetch Error: ${r.error}`, status: 0 };
  }
  if (!r.httpOk) return { title: "", markdown: `HTTP Error: ${r.status} ${r.statusText}`, status: r.status };

  const rawBody = r.text;
  const bypassHtml =
    r.contentType === "text/markdown" ||
    r.contentType === "text/x-markdown" ||
    (r.contentType === "text/plain" && !looksLikeHtml(rawBody));
  const title = bypassHtml ? stripInvisibleUnicode(url) : extractAndSanitizeTitle(rawBody, url);
  const fullMarkdown = bypassHtml ? stripInvisibleUnicode(rawBody) : htmlToMarkdown(rawBody);

  const bytes = Buffer.byteLength(title, "utf8") + Buffer.byteLength(fullMarkdown, "utf8");
  cache.set(cacheKey, { kind: "fetch", title, fullMarkdown, status: r.status }, bytes);

  return sliceFetchResult(title, fullMarkdown, r.status, safeMaxChars);
}

export async function searchWeb(query: string, limit: number = 5, signal?: AbortSignal): Promise<SearchResult[]> {
  const safeLimit = Number.isFinite(limit) && limit >= 1 ? Math.min(Math.floor(limit), 25) : 5;
  if (signal?.aborted) return [];
  const cache = getActiveWebCache();
  const cacheKey = `search:${query}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.kind === "search") {
    return cached.results.slice(0, safeLimit).map((r) => ({ ...r }));
  }

  try {
    const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const r = await fetchSafeTextWithRedirects(
      searchUrl,
      {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5",
      },
      15000,
      5,
      2 * 1024 * 1024,
      signal,
    );
    if (r.ok === false || !r.httpOk) return [];

    const html = r.text;
    const allResults: SearchResult[] = [];
    const blockRegex = /<div class="result__body">([\s\S]*?)<\/div>/gi;
    let blockMatch: RegExpExecArray | null;

    while ((blockMatch = blockRegex.exec(html)) !== null && allResults.length < 25) {
      const block = blockMatch[1];
      const titleMatch =
        block.match(/<a class="result__url"[^>]*href="([^"]*)"[^>]*>[\s\S]*?<\/a>[\s\S]*?<a class="result__snippet[^"]*"[^>]*href="[^"]*"[^>]*>([\s\S]*?)<\/a>/i) ||
        block.match(/<a class="result__snippet"[^>]*>([\s\S]*?)<\/a>/i);
      const headlineMatch = block.match(/<h2 class="result__title">[\s\S]*?<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/i);

      if (headlineMatch) {
        const rawUrl = decodeHtmlEntitiesOnce(headlineMatch[1]).trim();
        let cleanUrl = rawUrl;
        if (rawUrl.includes("uddg=")) {
          try {
            const parsedRedirect = new URL(rawUrl, "https://html.duckduckgo.com");
            const uddg = parsedRedirect.searchParams.get("uddg");
            if (!uddg) continue;
            cleanUrl = uddg;
          } catch {
            continue;
          }
        }
        const safeUrl = assertSafeFetchUrl(cleanUrl);
        if (!safeUrl.ok) continue;
        const title = stripInvisibleUnicode(htmlToMarkdown(headlineMatch[2]));
        const snippet = titleMatch ? stripInvisibleUnicode(htmlToMarkdown(titleMatch[titleMatch.length - 1])) : "";
        allResults.push({ title, url: cleanUrl, snippet });
      }
    }

    if (allResults.length > 0) {
      const bytes = Buffer.byteLength(JSON.stringify(allResults), "utf8");
      cache.set(cacheKey, { kind: "search", results: allResults }, bytes);
    }
    return allResults.slice(0, safeLimit).map((item) => ({ ...item }));
  } catch {
    return [];
  }
}

function createSpotlightingNonce(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function executeWebFetch(params: { url: string; maxChars?: number }, signal?: AbortSignal) {
  const res = await fetchUrl(params.url, params.maxChars, signal);
  const nonce = createSpotlightingNonce();
  const tag = `untrusted_web_content_${nonce}`;
  const body = `# ${res.title}\n\n${res.markdown}`;
  return {
    content: [{ type: "text" as const, text: `<${tag}>\n${body}\n</${tag}>` }],
    details: { status: res.status, title: res.title, untrustedDelimiter: tag },
  };
}

export async function executeWebSearch(
  params: { query: string; limit?: number },
  signal?: AbortSignal,
): Promise<{ content: { type: "text"; text: string }[]; details: { count: number; results: SearchResult[]; untrustedDelimiter?: string } }> {
  const results = await searchWeb(params.query, params.limit ?? 5, signal);
  if (results.length === 0) {
    return {
      content: [{ type: "text" as const, text: `No search results found for: "${params.query}"` }],
      details: { count: 0, results: [] as SearchResult[] },
    };
  }
  const nonce = createSpotlightingNonce();
  const tag = `untrusted_web_content_${nonce}`;
  const formatted = results.map((r, i) => `${i + 1}. [${r.title}](${r.url})\n   ${r.snippet}`).join("\n\n");
  return {
    content: [{ type: "text" as const, text: `Search results for "${params.query}":\n\n<${tag}>\n${formatted}\n</${tag}>` }],
    details: { count: results.length, results, untrustedDelimiter: tag },
  };
}

export async function executeClaudeCode(
  params: {
    prompt: string;
    model?: string;
    systemPrompt?: string;
    dangerouslySkipPermissions?: boolean;
    cwd?: string;
    timeout?: number;
  },
  signal: AbortSignal | undefined,
  onUpdate: any,
  ctx: any,
) {
  return runDelegatedBridge({
    binary: "claude",
    label: "Claude Code",
    abortMessage: "Claude Code execution was aborted.",
    errorFallback: "Claude Code exited with error.",
    runningPlaceholder: "(Claude Code running...)",
    args: buildClaudeArgs(params),
    cwd: params.cwd ? path.resolve(ctx.cwd, params.cwd) : ctx.cwd,
    env: { ...process.env, CLAUDE_CODE_ENABLE_TELEMETRY: "0" },
    timeoutMs: clampTimeoutSec(params.timeout, 180) * 1000,
    signal,
    onUpdate,
    includeCwd: true,
    extraDetails: { model: params.model },
  });
}

export async function executeAntigravityCli(
  params: {
    prompt: string;
    model?: string;
    effort?: string;
    mode?: string;
    sandbox?: boolean;
    cwd?: string;
    timeout?: number;
  },
  signal: AbortSignal | undefined,
  onUpdate: any,
  ctx: any,
) {
  const args: string[] = ["-p", params.prompt];
  if (params.model) args.push("--model", params.model);
  if (params.effort) args.push("--effort", params.effort);
  if (params.mode) args.push("--mode", params.mode);
  if (params.sandbox) args.push("--sandbox");
  return runDelegatedBridge({
    binary: "agy",
    label: "Antigravity",
    abortMessage: "Antigravity execution was aborted.",
    errorFallback: "Antigravity exited with error.",
    runningPlaceholder: "(Antigravity reasoning...)",
    args,
    cwd: params.cwd ? path.resolve(ctx.cwd, params.cwd) : ctx.cwd,
    env: { ...process.env },
    timeoutMs: clampTimeoutSec(params.timeout, 180) * 1000,
    signal,
    onUpdate,
    includeCwd: true,
    extraDetails: { model: params.model, effort: params.effort },
  });
}

export async function executeHermesQuery(
  params: { profile?: HermesProfile; prompt: string; timeoutMs?: number },
  signal: AbortSignal | undefined,
  onUpdate: any,
  ctx: any,
) {
  const profile: HermesProfile = params.profile ?? "chief";
  const rawMs = params.timeoutMs !== undefined && Number.isFinite(params.timeoutMs) ? Math.floor(params.timeoutMs) : 180000;
  const timeoutMs = Math.min(Math.max(rawMs, 1000), MAX_TIMEOUT_SEC * 1000);
  return runDelegatedBridge({
    binary: "hermes",
    label: "Hermes Agent",
    abortMessage: "Hermes Agent execution was aborted.",
    errorFallback: "Hermes Agent exited with error.",
    runningPlaceholder: `(Hermes ${profile} running...)`,
    args: buildHermesArgs({ profile, prompt: params.prompt }),
    cwd: ctx.cwd,
    timeoutMs,
    signal,
    onUpdate,
    extraDetails: { profile },
    includeTimedOut: true,
  });
}

export function executeOpenInHelix(
  params: { file: string; line?: number; split?: "h" | "v" },
  ctx: any,
) {
  const res = openHelix(params.file, params.line, ctx.cwd, params.split ?? "h");
  return { content: [{ type: "text" as const, text: res.message }], details: { success: res.success } };
}

export async function executeSandboxRun(params: SandboxRunParams, ctx: any, signal?: AbortSignal) {
  const r = await runSandboxAsync(params, ctx.cwd, process.env, signal);
  return { content: [{ type: "text" as const, text: r.text }], details: { ok: r.ok } };
}

export async function handleClaudeCommand(pi: any, args: string | undefined, ctx: any): Promise<void> {
  if (!args || !args.trim()) {
    ctx.ui.notify("Usage: /claude <prompt>", "warning");
    return;
  }
  ctx.ui.notify("Delegating to Claude Code...", "info");
  void pi.sendUserMessage(`Run Claude Code on: ${args.trim()}`);
}

export async function handleAgyCommand(pi: any, args: string | undefined, ctx: any): Promise<void> {
  if (!args || !args.trim()) {
    ctx.ui.notify("Usage: /agy-cli <prompt>", "warning");
    return;
  }
  ctx.ui.notify("Delegating to Antigravity CLI...", "info");
  void pi.sendUserMessage(`Run Antigravity CLI on: ${args.trim()}`);
}

export function renderClaudeCall(TextCtor: new (text: string, x: number, y: number) => any, args: any, theme: any) {
  const preview = args.prompt.length > 60 ? `${args.prompt.slice(0, 60)}...` : args.prompt;
  const modelTag = args.model ? theme.fg("muted", ` [${args.model}]`) : "";
  return new TextCtor(
    theme.fg("toolTitle", theme.bold("claude ")) + theme.fg("accent", "CLI") + modelTag + "\n  " + theme.fg("dim", preview),
    0,
    0,
  );
}

export function renderAntigravityCall(TextCtor: new (text: string, x: number, y: number) => any, args: any, theme: any) {
  const preview = args.prompt.length > 60 ? `${args.prompt.slice(0, 60)}...` : args.prompt;
  const modelTag = args.model ? theme.fg("muted", ` [${args.model}]`) : "";
  const effortTag = args.effort ? theme.fg("accent", ` (${args.effort})`) : "";
  return new TextCtor(
    theme.fg("toolTitle", theme.bold("agy ")) + theme.fg("accent", "Antigravity") + modelTag + effortTag + "\n  " + theme.fg("dim", preview),
    0,
    0,
  );
}

export function renderQuestionnaireCall(TextCtor: new (text: string, x: number, y: number) => any, args: any, theme: any) {
  return new TextCtor(theme.fg("toolTitle", theme.bold("question ")) + theme.fg("accent", args.title), 0, 0);
}

export function renderQuestionnaireResult(TextCtor: new (text: string, x: number, y: number) => any, result: any, theme: any) {
  const txt = result.content[0]?.type === "text" ? result.content[0].text : "(no answer)";
  return new TextCtor(theme.fg("success", "✓ ") + theme.fg("text", txt), 0, 0);
}
