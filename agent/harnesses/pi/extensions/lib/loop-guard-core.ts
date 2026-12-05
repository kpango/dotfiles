/**
 * LangChain Middleware Guardrails Core (pi-agent-improvement.pdf #6)
 *
 * Pure state machine + local context probe for:
 * - Doom-Loop Detection (per-file edit cap & consecutive identical failures)
 * - Read-Guard (warn/block blind edits to existing unread files)
 * - Turn-Budget Steering (verify-before-finish nudge near budget limit)
 * - LocalContext Summary (/env-context on-demand probe without mutating systemPrompt)
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const TARGET_BRACKET_RE = /^\[([^#\]]+?)(?:#[0-9a-fA-F]{4})?\]$/;
const HASHLINE_SUFFIX_RE = /#[0-9a-fA-F]{4}$/;
const PILCROW_PREFIX_RE = /^¶+/;
const PATCH_FILE_HEADER_RE = /^\*\*\*\s*(?:Add|Update|Delete)\s+File:/i;
const PATCH_MOVE_HEADER_RE = /^\*\*\*\s*Move\s+to:/i;
const PATCH_EDIT_FILE_HEADER_RE = /^\*{3}[ \t]+Edit[ \t]+File(?::|[ \t]|$)[ \t]*/i;
const EDIT_FILE_ALL_SUFFIX_RE = /\s+all$/i;
const MV_LINE_RE = /^MV(?=$|[\s:])/;
const MV_PREFIX_RE = /^MV\s*:?/;

const VERIFICATION_BYPASS_RE = /(?:\|\|\s*(?:true\b|:)|;\s*(?:true\b|:))(?:\s|$|;|&|\|)/;
const VERIFICATION_CMD_RE =
  /(?:^|\s|&&|\|\||;)(?:go\s+test|go\s+vet|cargo\s+(?:test|check|clippy)|bun\s+(?:test|run)|pytest|npm\s+test|make\s+test|golangci-lint|bash\s+-n|nix-instantiate\b|ruff\s+check)/;
const VERIFICATION_TEST_SCRIPT_RE = /(?:^|\/)test-[A-Za-z0-9_.-]+\.sh\b/;
const VERIFICATION_VALIDATE_SCRIPT_RE = /(?:^|\/)validate-harness\.sh\b/;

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
  if (raws.length === 0) return [];
  const paths: string[] = [];
  for (const raw of raws) {
    const len = raw.length;
    let pos = len > 0 && raw.charCodeAt(0) === 0xfeff ? 1 : 0;
    while (pos < len) {
      const nl = raw.indexOf("\n", pos);
      const lineEnd = nl === -1 ? len : nl;
      const end = lineEnd > pos && raw.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
      const line = raw.slice(pos, end);
      pos = nl === -1 ? len : nl + 1;
      if (line.length === 0 || line.charCodeAt(0) === 43) continue;
      const t = line.trimStart();
      if (!t) continue;
      let m: RegExpExecArray | null;
      if (t.startsWith("[")) {
        const trimmed = t.trimEnd();
        if (trimmed.endsWith("]")) {
          const p = stripEditPath(trimmed.slice(1, -1));
          if (p) paths.push(p);
        }
      } else if (t.startsWith("¶")) {
        const p = stripEditPath(t.replace(PILCROW_PREFIX_RE, ""));
        if (p) paths.push(p);
      } else if ((m = PATCH_FILE_HEADER_RE.exec(t))) {
        const p = stripEditPath(t.slice(m[0].length));
        if (p) paths.push(p);
      } else if ((m = PATCH_MOVE_HEADER_RE.exec(t))) {
        const p = stripEditPath(t.slice(m[0].length));
        if (p) paths.push(p);
      } else if ((m = PATCH_EDIT_FILE_HEADER_RE.exec(t))) {
        let p = t.slice(m[0].length).trim();
        const am = EDIT_FILE_ALL_SUFFIX_RE.exec(p);
        if (am) p = p.slice(0, am.index).trimEnd();
        if (p.startsWith('"')) {
          try { p = JSON.parse(p); } catch { /* keep raw */ }
        }
        if (typeof p === "string" && p) paths.push(p);
      } else if (MV_LINE_RE.test(t)) {
        const dest = stripEditPath(t.replace(MV_PREFIX_RE, ""));
        if (dest) paths.push(dest);
      }
    }
  }
  return paths;
}

export function extractEditTargetPaths(toolName: string, input: Record<string, any> | undefined, cwd: string): string[] {
  if (!input || typeof input !== "object") return [];
  const rawTargets: string[] = [];
  if (typeof input.path === "string" && input.path) rawTargets.push(input.path);
  if (typeof input.file_path === "string" && input.file_path) rawTargets.push(input.file_path);
  if (Array.isArray(input.paths)) {
    for (const p of input.paths) if (typeof p === "string" && p) rawTargets.push(p);
  }
  if (toolName === "ast_edit" && Array.isArray(input.files)) {
    for (const p of input.files) if (typeof p === "string" && p) rawTargets.push(p);
  }
  if (toolName === "edit" || toolName === "apply_patch") {
    rawTargets.push(...parseEditPayloadPaths(input));
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of rawTargets) {
    const abs = normalizeTargetPath(r, cwd);
    if (abs && !seen.has(abs)) {
      seen.add(abs);
      out.push(abs);
    }
  }
  return out;
}

export function isVerificationBashCommand(command: string): boolean {
  const normalized = command.trim();
  if (!normalized) return false;
  if (VERIFICATION_BYPASS_RE.test(normalized)) return false;
  return (
    VERIFICATION_CMD_RE.test(normalized) ||
    VERIFICATION_TEST_SCRIPT_RE.test(normalized) ||
    VERIFICATION_VALIDATE_SCRIPT_RE.test(normalized)
  );
}

export function normalizeErrorLine(errorMessage?: string): string {
  if (!errorMessage || typeof errorMessage !== "string") return "";
  let meaningfulLine = "";
  const len = errorMessage.length;
  let pos = 0;
  while (pos < len) {
    const nl = errorMessage.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    const end = lineEnd > pos && errorMessage.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const rawLine = errorMessage.slice(pos, end);
    pos = nl === -1 ? len : nl + 1;
    const stripped = rawLine.includes("\x1b") ? rawLine.replace(ANSI_ESCAPE_RE, "") : rawLine;
    const trimmed = stripped.trim();
    if (trimmed.length > 0 && !DIVIDER_LINE_RE.test(trimmed)) {
      meaningfulLine = trimmed;
      break;
    }
  }
  if (!meaningfulLine) return "";
  return meaningfulLine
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
  if (input.command) {
    const head = input.command.trim().replace(WHITESPACE_RUN_RE, " ").slice(0, 120);
    return `${tool}:cmd:${head}`;
  }
  return `${tool}:generic`;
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
    this.readFiles.clear();
    this.createdFiles.clear();
    this.editCounts.clear();
    this.advisedEditFiles.clear();
    this.resetCircuit();
    this.hasUnverifiedEdits = false;
    this.turnBudgetAdvised = false;
    this.contextRotAdvised = false;
  }

  resetCircuit(): void {
    this.lastFailKey = "";
    this.lastErrorLine = "";
    this.consecutiveFails = 0;
    this.circuitState = "CLOSED";
    this.openKey = "";
    this.openUntilMs = 0;
    this.openRemainingBlocks = 0;
  }

  getCircuitState(): CircuitBreakerState {
    return this.circuitState;
  }

  checkCircuitOpen(input: FailureKeyInput, now = Date.now()): string | null {
    if (this.circuitState !== "OPEN" || !this.openKey) return null;
    const key = failureSignatureKey(input);
    if (key !== this.openKey) {
      // Arguments/target changed -> reset breaker to allow the new attempt.
      this.resetCircuit();
      return null;
    }
    if (now >= this.openUntilMs || this.openRemainingBlocks <= 0) {
      // Cooldown elapsed -> allow one half-open probe in REFLECTING state.
      this.circuitState = "REFLECTING";
      this.openKey = "";
      this.openUntilMs = 0;
      this.openRemainingBlocks = 0;
      return null;
    }
    this.openRemainingBlocks--;
    const errSuffix = this.lastErrorLine ? ` (last error: ${this.lastErrorLine})` : "";
    return `[loop-guard] Circuit OPEN for ${key}${errSuffix}: blocked duplicate failing tool call (${this.consecutiveFails}x consecutive failures). Change arguments/strategy or run /loop-guard reset.`;
  }

  recordRead(absPath: string): void {
    if (absPath) this.readFiles.add(absPath);
  }

  recordCreated(absPath: string): void {
    if (absPath) {
      this.createdFiles.add(absPath);
      this.readFiles.add(absPath);
    }
  }

  hasSeenFile(absPath: string): boolean {
    return this.readFiles.has(absPath) || this.createdFiles.has(absPath);
  }

  checkBlindEdit(absPath: string, existsOnDisk: boolean): string | null {
    if (!absPath || !existsOnDisk) return null;
    if (this.hasSeenFile(absPath)) return null;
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
    this.editCounts.clear();
    this.advisedEditFiles.clear();
    this.hasUnverifiedEdits = false;
  }

  recordToolOutcome(input: FailureKeyInput, isError: boolean, now = Date.now()): string | null {
    const sig = failureSignatureKey(input);
    if (!isError) {
      if (sig === this.lastFailKey || this.circuitState !== "CLOSED") {
        this.resetCircuit();
      }
      if (input.toolName === "bash" && input.command && isVerificationBashCommand(input.command)) {
        this.recordVerificationPass();
      }
      return null;
    }

    const errLine = normalizeErrorLine(input.errorMessage);
    if (sig === this.lastFailKey) {
      this.consecutiveFails++;
      if (errLine) this.lastErrorLine = errLine;
    } else {
      this.lastFailKey = sig;
      this.lastErrorLine = errLine;
      this.consecutiveFails = 1;
      this.circuitState = "CLOSED";
      this.openKey = "";
    }

    if (this.consecutiveFails >= this.failThreshold) {
      const count = this.consecutiveFails;
      const reTrippedFromProbe = this.circuitState === "REFLECTING" && count > this.failThreshold;
      const cooldownMs = reTrippedFromProbe ? Math.min(this.openCooldownMs * 2, 600_000) : this.openCooldownMs;
      this.circuitState = "OPEN";
      this.openKey = sig;
      this.openUntilMs = now + cooldownMs;
      this.openRemainingBlocks = this.openCooldownBlocks;
      return `[loop-guard] Repeated failure (${count}x consecutive) on ${sig}. Circuit OPEN — stop repeating the identical command/edit and inspect root cause or ask the user.`;
    }
    if (this.failThreshold >= 2 && this.consecutiveFails === this.failThreshold - 1) {
      this.circuitState = "REFLECTING";
    }
    return null;
  }

  checkTurnBudget(turnCount: number, hasUnverified = this.hasUnverifiedEdits): string | null {
    if (this.turnBudget <= 0 || this.turnBudgetAdvised || !hasUnverified) return null;
    const remaining = this.turnBudget - turnCount;
    if (remaining <= 5) {
      this.turnBudgetAdvised = true;
      return `[loop-guard] Time/Turn Budget notice: ${Math.max(0, remaining)} turns remaining before budget (${this.turnBudget}) with unverified edits pending. Switch to running deterministic tests/lints now.`;
    }
    return null;
  }

  checkContextRot(contextTokens: number, cliffTokens = 180_000, hasUnverified = this.hasUnverifiedEdits): string | null {
    if (this.contextRotAdvised || !hasUnverified || cliffTokens <= 0 || contextTokens <= 0) return null;
    const ratio = contextTokens / cliffTokens;
    if (ratio >= 0.75) {
      this.contextRotAdvised = true;
      const pct = Math.round(ratio * 100);
      return `[loop-guard] Context-Rot warning: context at ${pct}% (${contextTokens}/${cliffTokens} tokens) with unverified edits pending. Verify tests and compact/checkpoint before accuracy degrades.`;
    }
    return null;
  }

  snapshot() {
    return {
      readCount: this.readFiles.size,
      editedFiles: Object.fromEntries(this.editCounts.entries()),
      hasUnverifiedEdits: this.hasUnverifiedEdits,
      lastFailKey: this.lastFailKey,
      consecutiveFails: this.consecutiveFails,
      circuitState: this.circuitState,
      openKey: this.openKey,
    };
  }
}

function countNonEmptyLines(text: string): number {
  let count = 0;
  const len = text.length;
  let pos = 0;
  while (pos < len) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    if (text.slice(pos, lineEnd).trim().length > 0) count++;
    pos = nl === -1 ? len : nl + 1;
  }
  return count;
}

function getUniquePathDirs(pathEnv: string | undefined): string[] {
  if (!pathEnv) return [];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const seg of pathEnv.split(path.delimiter)) {
    if (!seg || seen.has(seg)) continue;
    seen.add(seg);
    dirs.push(seg);
  }
  return dirs;
}

function isExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function findInPathDirs(bin: string, pathDirs: readonly string[]): boolean {
  for (const dir of pathDirs) {
    if (isExecutableFile(path.join(dir, bin))) return true;
  }
  return false;
}

export function buildLocalContextSummary(cwd: string): string {
  const lines: string[] = [];
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const statusOut = execFileSync("git", ["status", "--short"], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const dirty = countNonEmptyLines(statusOut);
    lines.push(`Workspace: ${cwd} (git: ${branch || "detached"}, ${dirty} dirty)`);
  } catch {
    lines.push(`Workspace: ${cwd} (non-git)`);
  }

  const pathDirs = getUniquePathDirs(process.env.PATH);
  const available = TOOLCHAIN_PROBES.filter((bin) => findInPathDirs(bin, pathDirs));
  lines.push(`Toolchains: ${available.length > 0 ? available.join(", ") : "(none detected)"}`);
  return lines.join("\n");
}
