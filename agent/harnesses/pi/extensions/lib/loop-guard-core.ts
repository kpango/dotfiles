/** Guardrails core: doom-loop breaker, oscillation detector, read-guard, turn budget & local context. */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const TARGET_BRACKET_RE = /^\[([^#\]]+?)(?:#[0-9a-fA-F]{4})?\]$/;
const HASHLINE_SUFFIX_RE = /#[0-9a-fA-F]{4}$/;
const PILCROW_PREFIX_RE = /^¶+/;
const PATCH_HEADER_RE = /^\*\*\*\s*(?:(?:Add|Update|Delete)\s+File|Move\s+to):/i;
const PATCH_EDIT_FILE_HEADER_RE = /^\*{3}[ \t]+Edit[ \t]+File(?::|[ \t]|$)[ \t]*/i;
const EDIT_FILE_ALL_SUFFIX_RE = /\s+all$/i;
const MV_LINE_RE = /^MV(?=$|[\s:])/;
const MV_PREFIX_RE = /^MV\s*:?/;

const VERIFICATION_BYPASS_RE =
  /(?:\|\|\s*(?:true\b|:|echo\b|exit\s+0\b)|;\s*(?:true\b|:|exit\s+0\b)|(?:^|\s)--no-verify)(?:\s|$|;|&|\|)/;
const VERIFICATION_MASKING_PIPE_RE = /(?<!\|)\|(?!\|)\s*(?:tail|head|true|cat)(?:\s|$|;|&|\|)/;
const PIPEFAIL_RE = /(?:^|[\s;&(])set\s+(?:-[a-zA-Z]*o|-o)\s+pipefail\b/;
const VERIFICATION_CMD_RE =
  /(?:^|\s|&&|\|\||;)(?:go\s+test|go\s+vet|cargo\s+(?:test|check|clippy)|bun\s+(?:test|run)|pytest|npm\s+test|make\s+test|golangci-lint|bash\s+-n|nix-instantiate\b|ruff\s+check)/;
const VERIFICATION_TEST_SCRIPT_RE = /(?:^|\/)test-[A-Za-z0-9_.-]+\.sh\b/;
const VERIFICATION_VALIDATE_SCRIPT_RE = /(?:^|\/)validate-harness\.sh\b/;

const BASH_REDIRECT_RE =
  /'[^']*'|"(?:\\.|[^"\\])*"|(?:^|[\s;|&(])(?:\d|&)?>>?\s*(?!&)(?:"([^"]+)"|'([^']+)'|([^\s;|&<>()'"`]+))/g;
const BASH_CMD_WRITE_RE =
  /'[^']*'|"(?:\\.|[^"\\])*"|(?:^|[\s;|&(])(tee|sed|perl)\s+((?:"(?:\\.|[^"\\])*"|'[^']*'|[^|;&<>\n)'"]+)+)/g;
const BASH_TOKEN_RE = /"([^"]*)"|'([^']*)'|(\S+)/g;
const DEV_IGNORE_RE = /^\/dev\/(?:null|stdout|stderr|fd\/\d+)$/;
const MAX_FAIL_HISTORY = 12;

// Hoisted /g regexes below are used ONLY with String.prototype.replace() (never .test()/.exec()).
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const DIVIDER_LINE_RE = /^[=\-*_~]{3,}$/;
const ISO_TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const CLOCK_TIME_RE = /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g;
const PID_KV_RE = /\bpid[=:\s]+\d+\b/gi;
const PID_BRACKET_RE = /\[pid[:=\s]*\d+\]/gi;
const HEX_ADDR_RE = /0x[0-9a-fA-F]{4,}/g;
const TMP_PATH_RE = /\/tmp\/[A-Za-z0-9._-]+/g;
const DURATION_RE = /\b\d+(?:\.\d+)?(?:ms|s)\b/g;
const WHITESPACE_RUN_RE = /\s+/g;

const TOOLCHAIN_PROBES = ["go", "rustc", "bun", "python3", "make", "nix", "docker", "rtk", "trail"] as const;

export type CircuitBreakerState = "CLOSED" | "REFLECTING" | "OPEN";

export interface LoopGuardOptions {
  editThreshold?: number;
  failThreshold?: number;
  turnBudget?: number;
  openCooldownMs?: number;
  openCooldownBlocks?: number;
}

export interface FailureKeyInput {
  toolName: string;
  path?: string;
  command?: string;
  errorMessage?: string;
}

export function normalizeTargetPath(rawPath: string, cwd: string): string {
  const cleaned = rawPath.replace(TARGET_BRACKET_RE, "$1").trim();
  if (!cleaned) return "";
  return path.isAbsolute(cleaned) ? path.normalize(cleaned) : path.resolve(cwd, cleaned);
}

function stripEditPath(s: string): string {
  let p = s.trim().replace(HASHLINE_SUFFIX_RE, "");
  if (p.length >= 2 && (p[0] === '"' || p[0] === "'") && p[0] === p[p.length - 1]) p = p.slice(1, -1);
  return p;
}

export function parseEditPayloadPaths(inp: Record<string, any> | undefined): string[] {
  if (!inp || typeof inp !== "object") return [];
  const raws: string[] = [];
  if (typeof inp.input === "string") raws.push(inp.input);
  if (typeof inp._input === "string") raws.push(inp._input);
  if (!raws.length) return [];
  const paths: string[] = [];
  for (const raw of raws) {
    for (let pos = raw.charCodeAt(0) === 0xfeff ? 1 : 0, len = raw.length; pos < len; ) {
      const nl = raw.indexOf("\n", pos);
      const le = nl === -1 ? len : nl;
      const line = raw.slice(pos, le > pos && raw.charCodeAt(le - 1) === 13 ? le - 1 : le);
      pos = nl === -1 ? len : nl + 1;
      if (!line.length || line.charCodeAt(0) === 43) continue;
      const t = line.trimStart();
      if (!t) continue;
      let m: RegExpExecArray | null;
      let p = "";
      if (t[0] === "[") {
        const tr = t.trimEnd();
        if (tr.endsWith("]")) p = stripEditPath(tr.slice(1, -1));
      } else if (t[0] === "¶") {
        p = stripEditPath(t.replace(PILCROW_PREFIX_RE, ""));
      } else if ((m = PATCH_HEADER_RE.exec(t))) {
        p = stripEditPath(t.slice(m[0].length));
      } else if ((m = PATCH_EDIT_FILE_HEADER_RE.exec(t))) {
        p = t.slice(m[0].length).trim();
        const am = EDIT_FILE_ALL_SUFFIX_RE.exec(p);
        if (am) p = p.slice(0, am.index).trimEnd();
        if (p[0] === '"') { try { p = JSON.parse(p); } catch { /* keep raw */ } }
      } else if (MV_LINE_RE.test(t)) {
        p = stripEditPath(t.replace(MV_PREFIX_RE, ""));
      }
      if (typeof p === "string" && p) paths.push(p);
    }
  }
  return paths;
}

const isWritablePath = (t: string): boolean => Boolean(t) && t[0] !== "-" && t !== "=" && !DEV_IGNORE_RE.test(t);

function parseBashWritePaths(command: string): string[] {
  const out: string[] = [];
  BASH_REDIRECT_RE.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = BASH_REDIRECT_RE.exec(command)) !== null; ) {
    const p = m[1] ?? m[2] ?? m[3] ?? "";
    if (isWritablePath(p)) out.push(p);
  }
  BASH_CMD_WRITE_RE.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = BASH_CMD_WRITE_RE.exec(command)) !== null; ) {
    const cmd = m[1];
    if (!cmd) continue;
    const toks: Array<[string, boolean]> = [];
    BASH_TOKEN_RE.lastIndex = 0;
    for (let tm: RegExpExecArray | null; (tm = BASH_TOKEN_RE.exec(m[2])) !== null; ) {
      toks.push(tm[1] !== undefined ? [tm[1], true] : tm[2] !== undefined ? [tm[2], true] : [tm[3], false]);
    }
    let inPlace = cmd === "tee";
    let hasScript = cmd !== "sed";
    let dd = false;
    const files: string[] = [];
    for (let i = 0; i < toks.length; i++) {
      const [val, q] = toks[i];
      if (!dd && !q && val === "--") { dd = true; continue; }
      if (!dd && !q && val[0] === "-") {
        if (cmd !== "tee") {
          if (/^-(?:[a-zA-Z]*i|-in-place(?:=|$))/.test(val)) {
            inPlace = true;
            if (val === "-i" && i + 1 < toks.length && toks[i + 1][1] && toks[i + 1][0] === "") i++;
          }
          if (cmd === "sed") {
            if (/^-(?:[ef]|-(?:expression|file))$/.test(val)) { hasScript = true; i++; }
            else if (/^-(?:[ef]|-(?:expression|file)=)/.test(val)) hasScript = true;
          } else if (/^-[a-zA-Z]*[eE]$/.test(val)) i++;
        }
        continue;
      }
      if (!hasScript) { hasScript = true; continue; }
      if (isWritablePath(val)) files.push(val);
    }
    if (inPlace) out.push(...files);
  }
  return out;
}

export function extractEditTargetPaths(toolName: string, input: Record<string, any> | undefined, cwd: string): string[] {
  if (!input || typeof input !== "object") return [];
  const raw: string[] = [];
  const pushStr = (v: unknown) => { if (typeof v === "string" && v) raw.push(v); };
  pushStr(input.path);
  pushStr(input.file_path);
  if (Array.isArray(input.paths)) input.paths.forEach(pushStr);
  if (toolName === "ast_edit" && Array.isArray(input.files)) input.files.forEach(pushStr);
  if (toolName === "edit" || toolName === "apply_patch") raw.push(...parseEditPayloadPaths(input));
  if (toolName === "bash" && typeof input.command === "string" && input.command) raw.push(...parseBashWritePaths(input.command));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of raw) {
    const abs = normalizeTargetPath(r, cwd);
    if (abs && !seen.has(abs)) { seen.add(abs); out.push(abs); }
  }
  return out;
}

export function isVerificationBashCommand(command: string): boolean {
  const s = command.trim();
  if (!s || VERIFICATION_BYPASS_RE.test(s)) return false;
  if (VERIFICATION_MASKING_PIPE_RE.test(s) && !PIPEFAIL_RE.test(s)) return false;
  return VERIFICATION_CMD_RE.test(s) || VERIFICATION_TEST_SCRIPT_RE.test(s) || VERIFICATION_VALIDATE_SCRIPT_RE.test(s);
}

export function normalizeErrorLine(errorMessage?: string): string {
  if (!errorMessage || typeof errorMessage !== "string") return "";
  let line = "";
  for (let pos = 0, len = errorMessage.length; pos < len; ) {
    const nl = errorMessage.indexOf("\n", pos);
    const le = nl === -1 ? len : nl;
    const raw = errorMessage.slice(pos, le > pos && errorMessage.charCodeAt(le - 1) === 13 ? le - 1 : le);
    pos = nl === -1 ? len : nl + 1;
    const t = (raw.includes("\x1b") ? raw.replace(ANSI_ESCAPE_RE, "") : raw).trim();
    if (t && !DIVIDER_LINE_RE.test(t)) { line = t; break; }
  }
  if (!line) return "";
  return line
    .replace(ISO_TIMESTAMP_RE, "<ts>")
    .replace(CLOCK_TIME_RE, "<time>")
    .replace(PID_KV_RE, "pid=<pid>")
    .replace(PID_BRACKET_RE, "[pid=<pid>]")
    .replace(HEX_ADDR_RE, "<hex>")
    .replace(TMP_PATH_RE, "/tmp/<tmp>")
    .replace(DURATION_RE, "<dur>")
    .replace(WHITESPACE_RUN_RE, " ")
    .slice(0, 100);
}

export function failureSignatureKey(input: FailureKeyInput): string {
  const tool = String(input.toolName || "unknown").toLowerCase();
  if (input.path) return `${tool}:path:${input.path}`;
  if (input.command) return `${tool}:cmd:${input.command.trim().replace(WHITESPACE_RUN_RE, " ").slice(0, 120)}`;
  return `${tool}:generic`;
}

function detectOscillationPeriod(h: readonly string[]): number {
  const n = h.length;
  for (let p = 2; p <= 4; p++) {
    if (n < p * 2) continue;
    let ok = true, diff = false;
    for (let i = 0; i < p; i++) {
      if (h[n - p + i] !== h[n - 2 * p + i]) { ok = false; break; }
      if (h[n - p + i] !== h[n - p]) diff = true;
    }
    if (ok && diff) return p;
  }
  return 0;
}

export class LoopGuardTracker {
  readonly editThreshold: number;
  readonly failThreshold: number;
  readonly turnBudget: number;
  readonly openCooldownMs: number;
  readonly openCooldownBlocks: number;

  private readFiles = new Set<string>();
  private createdFiles = new Set<string>();
  private editCounts = new Map<string, number>();
  private advisedEditFiles = new Set<string>();
  private lastFailKey = "";
  private lastErrorLine = "";
  private consecutiveFails = 0;
  private circuitState: CircuitBreakerState = "CLOSED";
  private openKey = "";
  private openUntilMs = 0;
  private openRemainingBlocks = 0;
  private failHistory: string[] = [];
  private openOscKeys = new Set<string>();
  private hasUnverifiedEdits = false;
  private turnBudgetAdvised = false;
  private contextRotAdvised = false;

  constructor(opts: LoopGuardOptions = {}) {
    this.editThreshold = opts.editThreshold ?? 5;
    this.failThreshold = opts.failThreshold ?? 3;
    this.turnBudget = opts.turnBudget ?? 40;
    this.openCooldownMs = opts.openCooldownMs ?? 120_000;
    this.openCooldownBlocks = opts.openCooldownBlocks ?? 3;
  }

  reset(): void {
    this.readFiles.clear(); this.createdFiles.clear(); this.editCounts.clear(); this.advisedEditFiles.clear();
    this.resetCircuit();
    this.hasUnverifiedEdits = this.turnBudgetAdvised = this.contextRotAdvised = false;
  }

  resetCircuit(): void {
    this.lastFailKey = this.lastErrorLine = this.openKey = "";
    this.consecutiveFails = this.openUntilMs = this.openRemainingBlocks = 0;
    this.circuitState = "CLOSED";
    this.failHistory.length = 0;
    this.openOscKeys.clear();
  }

  getCircuitState(): CircuitBreakerState { return this.circuitState; }

  private openCircuit(sig: string, now: number, escalate: boolean, oscKeys?: string[]): void {
    const ms = escalate ? Math.min(this.openCooldownMs * 2, 600_000) : this.openCooldownMs;
    this.circuitState = "OPEN";
    this.openKey = sig;
    this.openOscKeys = oscKeys ? new Set(oscKeys) : new Set();
    this.openUntilMs = now + ms;
    this.openRemainingBlocks = this.openCooldownBlocks;
  }

  checkCircuitOpen(input: FailureKeyInput, now = Date.now()): string | null {
    if (this.circuitState !== "OPEN" || !this.openKey) return null;
    const key = failureSignatureKey(input);
    if (key !== this.openKey && !this.openOscKeys.has(key)) { this.resetCircuit(); return null; }
    if (now >= this.openUntilMs || this.openRemainingBlocks <= 0) {
      this.circuitState = "REFLECTING";
      this.openKey = "";
      this.openUntilMs = this.openRemainingBlocks = 0;
      this.openOscKeys.clear();
      return null;
    }
    this.openRemainingBlocks--;
    const err = this.lastErrorLine ? ` (last error: ${this.lastErrorLine})` : "";
    return `[loop-guard] Circuit OPEN for ${key}${err}: blocked duplicate failing tool call (${this.consecutiveFails}x consecutive failures). Change arguments/strategy or run /loop-guard reset.`;
  }

  recordRead(absPath: string): void { if (absPath) this.readFiles.add(absPath); }
  recordCreated(absPath: string): void { if (absPath) { this.createdFiles.add(absPath); this.readFiles.add(absPath); } }
  hasSeenFile(absPath: string): boolean { return this.readFiles.has(absPath) || this.createdFiles.has(absPath); }

  checkBlindEdit(absPath: string, existsOnDisk: boolean): string | null {
    if (!absPath || !existsOnDisk || this.hasSeenFile(absPath)) return null;
    return `[loop-guard] Read-Guard: '${path.basename(absPath)}' was edited before reading it in this session. Read the target lines first to avoid stale edits or assumptions.`;
  }

  recordEdit(absPath: string): string | null {
    if (!absPath) return null;
    this.hasUnverifiedEdits = true;
    const count = (this.editCounts.get(absPath) ?? 0) + 1;
    this.editCounts.set(absPath, count);
    if (count >= this.editThreshold && !this.advisedEditFiles.has(absPath)) {
      this.advisedEditFiles.add(absPath);
      return `[loop-guard] Doom-Loop notice: '${path.basename(absPath)}' has been edited ${count} times without a passing verification run. Pause, re-read failing output, and question the current hypothesis before editing again.`;
    }
    return null;
  }

  recordVerificationPass(): void {
    this.editCounts.clear(); this.advisedEditFiles.clear(); this.failHistory.length = 0; this.hasUnverifiedEdits = false;
  }

  recordToolOutcome(input: FailureKeyInput, isError: boolean, now = Date.now()): string | null {
    const sig = failureSignatureKey(input);
    if (!isError) {
      if (sig === this.lastFailKey || this.circuitState !== "CLOSED" || this.openOscKeys.has(sig)) this.resetCircuit();
      if (input.toolName === "bash" && input.command && isVerificationBashCommand(input.command)) this.recordVerificationPass();
      return null;
    }
    const prev = this.circuitState;
    const errLine = normalizeErrorLine(input.errorMessage);
    if (sig === this.lastFailKey) {
      this.consecutiveFails++;
      if (errLine) this.lastErrorLine = errLine;
    } else {
      this.lastFailKey = sig; this.lastErrorLine = errLine; this.consecutiveFails = 1;
      if (this.circuitState !== "REFLECTING") { this.circuitState = "CLOSED"; this.openKey = ""; this.openOscKeys.clear(); }
    }
    if (this.failHistory.length >= MAX_FAIL_HISTORY) this.failHistory.shift();
    this.failHistory.push(sig);
    if (this.consecutiveFails >= this.failThreshold) {
      const c = this.consecutiveFails;
      this.openCircuit(sig, now, prev === "REFLECTING" && c > this.failThreshold);
      return `[loop-guard] Repeated failure (${c}x consecutive) on ${sig}. Circuit OPEN — stop repeating the identical command/edit and inspect root cause or ask the user.`;
    }
    const period = detectOscillationPeriod(this.failHistory);
    if (period > 0) {
      this.openCircuit(sig, now, prev === "REFLECTING", this.failHistory.slice(-period));
      return `[loop-guard] Oscillation cycle detected (period ${period}, ${sig}). Circuit OPEN — break the repeating multi-step failure loop and inspect root cause or ask the user.`;
    }
    if (this.failThreshold >= 2 && this.consecutiveFails === this.failThreshold - 1) this.circuitState = "REFLECTING";
    else if (this.circuitState === "REFLECTING" && this.consecutiveFails === 1) this.circuitState = "CLOSED";
    return null;
  }

  checkTurnBudget(turnCount: number, hasUnverified = this.hasUnverifiedEdits): string | null {
    if (this.turnBudget <= 0 || this.turnBudgetAdvised || !hasUnverified) return null;
    const rem = this.turnBudget - turnCount;
    if (rem > 5) return null;
    this.turnBudgetAdvised = true;
    return `[loop-guard] Time/Turn Budget notice: ${Math.max(0, rem)} turns remaining before budget (${this.turnBudget}) with unverified edits pending. Switch to running deterministic tests/lints now.`;
  }

  checkContextRot(contextTokens: number, cliffTokens = 180_000, hasUnverified = this.hasUnverifiedEdits): string | null {
    if (this.contextRotAdvised || !hasUnverified || cliffTokens <= 0 || contextTokens <= 0) return null;
    const ratio = contextTokens / cliffTokens;
    if (ratio < 0.75) return null;
    this.contextRotAdvised = true;
    return `[loop-guard] Context-Rot warning: context at ${Math.round(ratio * 100)}% (${contextTokens}/${cliffTokens} tokens) with unverified edits pending. Verify tests and compact/checkpoint before accuracy degrades.`;
  }

  snapshot() {
    return {
      readCount: this.readFiles.size, editedFiles: Object.fromEntries(this.editCounts.entries()),
      hasUnverifiedEdits: this.hasUnverifiedEdits, lastFailKey: this.lastFailKey,
      consecutiveFails: this.consecutiveFails, circuitState: this.circuitState, openKey: this.openKey,
    };
  }
}

function countNonEmptyLines(text: string): number {
  let count = 0;
  for (let pos = 0, len = text.length; pos < len; ) {
    const nl = text.indexOf("\n", pos);
    const le = nl === -1 ? len : nl;
    if (text.slice(pos, le).trim()) count++;
    pos = nl === -1 ? len : nl + 1;
  }
  return count;
}

function isExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function buildLocalContextSummary(cwd: string): string {
  const lines: string[] = [];
  const gitOpts = { cwd, encoding: "utf-8" as const, stdio: ["ignore", "pipe", "ignore"] as ("ignore" | "pipe")[] };
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], gitOpts).trim();
    const dirty = countNonEmptyLines(execFileSync("git", ["status", "--short"], gitOpts));
    lines.push(`Workspace: ${cwd} (git: ${branch || "detached"}, ${dirty} dirty)`);
  } catch {
    lines.push(`Workspace: ${cwd} (non-git)`);
  }
  const pathDirs = [...new Set((process.env.PATH || "").split(path.delimiter).filter(Boolean))];
  const available = TOOLCHAIN_PROBES.filter((bin) => pathDirs.some((dir) => isExecutableFile(path.join(dir, bin))));
  lines.push(`Toolchains: ${available.length ? available.join(", ") : "(none detected)"}`);
  return lines.join("\n");
}
