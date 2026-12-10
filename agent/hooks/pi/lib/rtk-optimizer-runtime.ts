/**
 * Cold-split runtime helpers for RTK Optimizer Extension (`agent/hooks/pi/rtk-optimizer.ts`).
 *
 * Loaded lazily on demand when a whitelisted command is rewritten, when rerun/cooldown
 * history is active, or when an `rtk` command fails in `tool_result`.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_CACHE = 256;
const MAX_REWRITE_CACHE_BYTES = 512 * 1024;
const MAX_ENTRY_BYTES = 16 * 1024;
const MAX_RECENT = 32;
const RERUN_WINDOW_MS = 60_000;
export const RERUN_COOLDOWN_MS = 120_000;
const MAX_TELEMETRY_BYTES = 2 * 1024 * 1024;

const WS_RE = /\s/;
const RTK_PREFIX_RE = /^rtk\s+/;
const CTL_RE = /[\r\n\0]/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ANSI_ESC_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const AUTH_HEADER_RE = /\b(Authorization\s*:\s*)(?:(Bearer\s+)|(?:Basic|Token|Digest|ApiKey)\s+)?[^\s'"`\\;,]+/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const URL_CRED_RE = /:\/\/([^:\s/@]+):[^@\s/]+@/g;
const ENV_SECRET_RE = /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY))=(?:"[^"]*"|'[^']*'|\S+)/gi;
const CLI_SECRET_FLAG_RE = /(--?(?:token|api[-_]?key|password|secret))(\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi;
const AWS_KEY_RE = /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g;
const JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9_-])/g;
const TOKEN_PREFIX_RE = /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{6,}|xox[baprs]-[A-Za-z0-9-]+)\b/g;

const RTK_WHITELIST_PREFIXES: readonly string[] = [
  "go test",
  "cargo test",
  "cargo check",
  "cargo clippy",
  "cargo build",
  "pytest",
  "npm test",
  "pnpm test",
  "bun test",
  "make",
  "git status",
  "git log",
  "git diff",
  "docker ps",
  "docker logs",
  "kubectl get",
  "kubectl logs",
  "gh pr checks",
];

const STRUCTURED_OUTPUT_FLAGS: ReadonlySet<string> = new Set([
  "--json",
  "-json",
  "-o=json",
  "-ojson",
  "--output=json",
  "--porcelain",
  "--name-only",
  "--format=json",
]);

export function isSafeForRtkRewrite(cmd: string): boolean {
  if (typeof cmd !== "string" || cmd.length === 0 || cmd.length > 65536) return false;
  let matchedPrefix = false;
  for (let i = 0; i < RTK_WHITELIST_PREFIXES.length; i++) {
    const p = RTK_WHITELIST_PREFIXES[i];
    if (cmd.startsWith(p)) {
      if (cmd.length === p.length || cmd[p.length] === " " || cmd[p.length] === "\t") {
        matchedPrefix = true;
        break;
      }
    }
  }
  if (!matchedPrefix) return false;

  const tokens: string[] = [];
  let cur = "";
  let hasTok = false;
  let q: "'" | '"' | "$'" | null = null;
  let esc = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (esc) {
      cur += ch;
      hasTok = true;
      esc = false;
      continue;
    }
    if (q !== null) {
      if (ch === "\\" && q !== "'") {
        esc = true;
        continue;
      }
      if (ch === (q === "$'" ? "'" : q)) {
        q = null;
        continue;
      }
      if (ch === "\0") return false;
      cur += ch;
      hasTok = true;
      continue;
    }
    if (ch === "\\") {
      esc = true;
      hasTok = true;
      continue;
    }
    if (ch === "$" && cmd[i + 1] === "'") {
      q = "$'";
      hasTok = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      hasTok = true;
      continue;
    }
    if (ch === "|" || ch === ">" || ch === ";" || ch === "&" || ch === "\n" || ch === "\r" || ch === "\0") {
      return false;
    }
    if (ch === " " || ch === "\t") {
      if (hasTok) {
        tokens.push(cur);
        cur = "";
        hasTok = false;
      }
      continue;
    }
    cur += ch;
    hasTok = true;
  }
  if (q !== null) return false;
  if (hasTok) tokens.push(cur);

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (STRUCTURED_OUTPUT_FLAGS.has(tok) || tok.startsWith("--porcelain=")) return false;
    if ((tok === "-o" || tok === "--output" || tok === "--format") && tokens[i + 1] === "json") {
      return false;
    }
  }
  return true;
}

export interface RtkRewriteRecord {
  family: string;
  rawCommand: string;
  rewrittenCommand: string;
  ts: number;
}

export interface RtkRuntimeState {
  cachedPath: string | undefined;
  avail: boolean;
  cacheBytes: number;
  cache: Map<string, { v: string; b: number }>;
  inflightRewrites: Map<string, Promise<string>>;
  recent: RtkRewriteRecord[];
  bypass: Map<string, number>;
}

export function createRtkRuntimeState(): RtkRuntimeState {
  return {
    cachedPath: undefined,
    avail: false,
    cacheBytes: 0,
    cache: new Map<string, { v: string; b: number }>(),
    inflightRewrites: new Map<string, Promise<string>>(),
    recent: [],
    bypass: new Map<string, number>(),
  };
}

const S = (s: string) => new Set(s.split(" "));
const TWO_TOKEN = S("git gh cargo docker kubectl go npm pnpm bun");
const SKIP_ARG: Record<string, Set<string>> = {
  git: S("-C -c --git-dir --work-tree --namespace"),
  kubectl: S("-n --namespace --context --kubeconfig"),
  docker: S("-H --host --context -c"),
  gh: S("-R --repo"),
  cargo: S("--manifest-path --target-dir"),
};

const baseName = (s: string) => {
  const i = s.lastIndexOf("/");
  return i >= 0 ? s.slice(i + 1) : s;
};

function tokenizeCommandHead(cmd: string, max = 16): string[] {
  const out: string[] = [];
  let cur = "", q: "'" | '"' | "$'" | null = null, esc = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === "\\" && q !== "'") { esc = true; continue; }
    if (q) { if (ch === (q === "$'" ? "'" : q)) q = null; else cur += ch; continue; }
    if (ch === "$" && cmd[i + 1] === "'") { q = "$'"; i++; continue; }
    if (ch === "'" || ch === '"') { q = ch; continue; }
    if (WS_RE.test(ch)) {
      if (cur) { out.push(cur); if (out.length >= max) break; cur = ""; }
      continue;
    }
    if (";&|<>(){}".includes(ch) || (!cur && ch === "#")) break;
    cur += ch;
  }
  if (cur && out.length < max) out.push(cur);
  return out;
}

function parseHead(cmd: string) {
  const tokens = tokenizeCommandHead(cmd);
  let idx = 0;
  while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx])) idx++;
  const isRtk = idx < tokens.length && baseName(tokens[idx]) === "rtk";
  return { tokens, idx: isRtk ? idx + 1 : idx, isRtk };
}

export function rtkCommandFamily(cmd: string): string {
  const { tokens, idx } = parseHead(cmd);
  if (idx >= tokens.length) return "";
  const primary = baseName(tokens[idx]);
  if (!primary) return "";
  if (!TWO_TOKEN.has(primary)) return primary;
  const skip = SKIP_ARG[primary];
  for (let i = idx + 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (skip?.has(tok)) { i++; continue; }
    if (tok.startsWith("-")) continue;
    if (primary === "cargo" && tok.startsWith("+")) continue;
    return `${primary} ${tok}`;
  }
  return primary;
}

export function detectRtkRerun(
  recent: readonly RtkRewriteRecord[],
  nextCommand: string,
  now = Date.now(),
  precomputedFamily?: string,
): RtkRewriteRecord | null {
  if (recent.length === 0 || !nextCommand.trim() || parseHead(nextCommand).isRtk) return null;
  const fam = precomputedFamily ?? rtkCommandFamily(nextCommand);
  if (!fam) return null;
  for (let i = recent.length - 1; i >= 0; i--) {
    const rec = recent[i];
    if (now - rec.ts <= RERUN_WINDOW_MS && rec.family === fam) return rec;
  }
  return null;
}

function lstatOrNull(p: string): fs.Stats | null {
  try { return fs.lstatSync(p); } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw e;
  }
}

const redact = (s: string) =>
  s.replace(ANSI_ESC_RE, "")
    .replace(AUTH_HEADER_RE, (_m, hdr: string, bearer?: string) => `${hdr}${bearer ?? ""}[REDACTED]`)
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(URL_CRED_RE, "://$1:[REDACTED]@")
    .replace(ENV_SECRET_RE, "$1=[REDACTED]")
    .replace(CLI_SECRET_FLAG_RE, "$1$2[REDACTED]")
    .replace(AWS_KEY_RE, "[REDACTED]")
    .replace(JWT_RE, "[REDACTED]")
    .replace(TOKEN_PREFIX_RE, "[REDACTED]");

export function appendRtkRerunTelemetry(record: {
  ts: string;
  family: string;
  previousRewritten: string;
  rerunCommand: string;
}): void {
  if (process.env.PI_TELEMETRY === "0") return;
  try {
    const dir = path.join(os.homedir(), ".pi", "agent", "telemetry");
    let ds = lstatOrNull(dir);
    if (!ds) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); ds = lstatOrNull(dir); }
    if (!ds || ds.isSymbolicLink() || !ds.isDirectory()) return;
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, "rtk-reruns.jsonl"), f0 = lstatOrNull(file);
    if (f0 && (f0.isSymbolicLink() || !f0.isFile() || f0.size >= MAX_TELEMETRY_BYTES)) return;
    const c = fs.constants;
    const cloexec = (c as Record<string, number>).O_CLOEXEC ?? 0;
    const fd = fs.openSync(file, c.O_APPEND | c.O_CREAT | c.O_WRONLY | (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0) | cloexec, 0o600);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size >= MAX_TELEMETRY_BYTES) return;
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) return;
      fs.writeSync(fd, JSON.stringify({
        ts: record.ts,
        family: redact(record.family),
        previousRewritten: redact(record.previousRewritten),
        rerunCommand: redact(record.rerunCommand),
      }) + "\n");
    } finally { fs.closeSync(fd); }
  } catch { /* best-effort */ }
}

function findRtkInPath(pathEnv: string): boolean {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, "rtk");
    try {
      fs.accessSync(cand, fs.constants.X_OK);
      if (fs.statSync(cand).isFile()) return true;
    } catch { /* next */ }
  }
  return false;
}

function cacheGet(state: RtkRuntimeState, k: string): string | undefined {
  const h = state.cache.get(k);
  if (h === undefined) return undefined;
  state.cache.delete(k);
  state.cache.set(k, h);
  return h.v;
}

function cacheSet(state: RtkRuntimeState, k: string, v: string): void {
  const kb = Buffer.byteLength(k), vb = Buffer.byteLength(v);
  if (kb > MAX_ENTRY_BYTES || vb > MAX_ENTRY_BYTES) return;
  const bytes = kb + vb, prev = state.cache.get(k);
  if (prev) { state.cache.delete(k); state.cacheBytes -= prev.b; }
  while ((state.cache.size >= MAX_CACHE || state.cacheBytes + bytes > MAX_REWRITE_CACHE_BYTES) && state.cache.size > 0) {
    const old = state.cache.keys().next().value;
    if (old === undefined) break;
    state.cacheBytes -= state.cache.get(old)!.b;
    state.cache.delete(old);
  }
  state.cache.set(k, { v, b: bytes });
  state.cacheBytes += bytes;
}

function setBypass(state: RtkRuntimeState, fam: string, until: number, now: number): void {
  for (const [f, ts] of state.bypass) if (ts <= now) state.bypass.delete(f);
  if (!state.bypass.has(fam) && state.bypass.size >= MAX_CACHE) {
    const old = state.bypass.keys().next().value;
    if (old !== undefined) state.bypass.delete(old);
  }
  state.bypass.set(fam, until);
}

function recordRewrite(state: RtkRuntimeState, raw: string, rew: string, fam?: string): void {
  state.recent.push({ family: fam ?? rtkCommandFamily(raw), rawCommand: raw, rewrittenCommand: rew, ts: Date.now() });
  if (state.recent.length > MAX_RECENT) state.recent.shift();
}

export function handleRtkToolResult(state: RtkRuntimeState, cmd: string): boolean {
  if (!parseHead(cmd).isRtk) return false;
  const fam = rtkCommandFamily(cmd);
  if (!fam) return false;
  const ts = Date.now();
  setBypass(state, fam, ts + RERUN_COOLDOWN_MS, ts);
  return true;
}

export async function handleRtkToolCall(
  state: RtkRuntimeState,
  ev: { input: { command: string } },
  cmd: string,
  whitelisted: boolean,
): Promise<void> {
  let fam: string | undefined;
  if (state.recent.length > 0 || state.bypass.size > 0) {
    const now = Date.now();
    fam = rtkCommandFamily(cmd);
    const hit = detectRtkRerun(state.recent, cmd, now, fam);
    if (hit) {
      appendRtkRerunTelemetry({
        ts: new Date().toISOString(),
        family: hit.family,
        previousRewritten: redact(hit.rewrittenCommand).slice(0, 200),
        rerunCommand: redact(cmd).slice(0, 200),
      });
      if (fam) setBypass(state, fam, now + RERUN_COOLDOWN_MS, now);
      return;
    }
    const until = fam ? state.bypass.get(fam) : undefined;
    if (until !== undefined) {
      if (now < until) return;
      if (fam) state.bypass.delete(fam);
    }
  }
  if (!whitelisted || !isSafeForRtkRewrite(cmd)) return;

  const pathEnv = process.env.PATH || "";
  if (state.cachedPath !== pathEnv) {
    state.cachedPath = pathEnv;
    state.avail = findRtkInPath(pathEnv);
    state.cache.clear();
    state.cacheBytes = 0;
    state.inflightRewrites.clear();
  }
  if (!state.avail) return;

  const cached = cacheGet(state, cmd);
  if (cached !== undefined) {
    if (cached && cached !== cmd) {
      ev.input.command = cached;
      recordRewrite(state, cmd, cached, fam);
    }
    return;
  }

  let p = state.inflightRewrites.get(cmd);
  if (!p) {
    const path0 = pathEnv;
    p = (async () => {
      let out = "";
      try {
        out = (await execFileAsync("rtk", ["rewrite", "--", cmd], {
          encoding: "utf-8",
          timeout: 2000,
          maxBuffer: 64 * 1024,
        })).stdout;
      } catch (err: any) {
        if (err?.code === 3 && typeof err.stdout === "string") out = err.stdout;
        else return "";
      }
      const rew = out.trim();
      const eff = rew && RTK_PREFIX_RE.test(rew) && !CTL_RE.test(rew) ? rew : "";
      if (state.cachedPath === path0) cacheSet(state, cmd, eff);
      return eff;
    })().finally(() => {
      if (state.inflightRewrites.get(cmd) === p) state.inflightRewrites.delete(cmd);
    });
    state.inflightRewrites.set(cmd, p);
  }

  const eff = await p;
  if (eff && eff !== cmd) {
    ev.input.command = eff;
    recordRewrite(state, cmd, eff, fam);
  }
}
