/**
 * Git Worktree Isolation Helpers for Pi Subagent Orchestration
 *
 * Extracted from the retired worktree-manager extension so subagents.ts keeps
 * isolated worktree allocation/diff/cleanup without exposing a standalone tool.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface AllocatedWorktree {
  worktreePath: string;
  branchName: string;
  taskId: string;
  createdAt: string;
}

export interface WorktreeLease {
  taskId: string;
  safeId: string;
  branchName: string;
  worktreePath: string;
  pid: number;
  pidStartTime?: string;
  createdAt: string;
  updatedAt: string;
  baseSha?: string;
}

export interface RunGitOptions {
  readOnly?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
}

export interface RunGitRawResult {
  status: number | null;
  stdout: string;
  stderr: string;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export interface HydrateWorktreeIncludesOptions {
  mode?: "symlink" | "copy";
}

export interface ReapStaleWorktreesOptions {
  maxAgeMs?: number;
  nowMs?: number;
  isPidAlive?: (pid: number) => boolean;
}

export interface ReapStaleWorktreesResult {
  reaped: string[];
  rescuedRefs: string[];
  skipped: string[];
}

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_GIT_MAX_BUFFER = 16 * 1024 * 1024;
const DEFAULT_GIT_MAX_RETRIES = 3;
const SIGKILL_ESCALATION_MS = 3_000;
const TRANSIENT_GIT_LOCK_RE =
  /Unable to create .*\.lock['"]?: File exists|index\.lock|Another git process seems to be running|cannot lock ref|could not lock config file|cannot lock references|tables\.list\.lock|packed-refs\.lock/i;
// Note: never pass `-c diff.external=` (Git tries to exec "" and exits 128 on any diff);
// disable external diff/textconv per-command via `--no-ext-diff --no-textconv` instead.
const AUTOMATED_GIT_PREFIX_ARGS = [
  "-c",
  "core.fsmonitor=",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "core.sshCommand=false",
  "-c",
  "core.pager=cat",
] as const;
const STRIPPED_GIT_ENV_KEYS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_EXTERNAL_DIFF",
  "GIT_PAGER",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
  "LD_PRELOAD",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "BASH_ENV",
  "ENV",
]);
const IN_PROGRESS_GIT_STATE_FILES = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
] as const;
const O_NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
const MAX_UNTRACKED_DIFF_BYTES = 256 * 1024;
const DEFAULT_LEASE_MAX_AGE_MS = 30 * 60 * 1000;

function buildGitEnv(readOnly?: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || STRIPPED_GIT_ENV_KEYS.has(k)) continue;
    env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_ASKPASS = "";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.LC_ALL = "C";
  if (readOnly) {
    env.GIT_OPTIONAL_LOCKS = "0";
  }
  return env;
}

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback when SharedArrayBuffer is unavailable.
    }
  }
}

function sleepAsyncMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("git operation aborted"));
  }
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      reject(new Error("git operation aborted"));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isTransientGitLockError(stderr: string, err?: Error): boolean {
  const combined = `${stderr}\n${err?.message ?? ""}`;
  return TRANSIENT_GIT_LOCK_RE.test(combined);
}

function computeLockBackoffMs(attempt: number): number {
  const base = 25 * 2 ** attempt;
  const jitter = randomInt(0, 25);
  return Math.min(500, base + jitter);
}

function runGitRaw(cwd: string, args: string[], opts?: RunGitOptions): RunGitRawResult {
  const maxRetries = opts?.maxRetries ?? DEFAULT_GIT_MAX_RETRIES;
  const timeout = opts?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const env = buildGitEnv(opts?.readOnly);
  const fullArgs = [...AUTOMATED_GIT_PREFIX_ARGS, ...args];

  let lastRes: RunGitRawResult = { status: null, stdout: "", stderr: "", signal: null };
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = spawnSync("git", fullArgs, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf-8",
      maxBuffer: DEFAULT_GIT_MAX_BUFFER,
      timeout,
      killSignal: "SIGTERM",
    });
    lastRes = {
      status: res.status,
      stdout: res.stdout || "",
      stderr: res.stderr || "",
      signal: res.signal,
      error: res.error,
    };
    if (!lastRes.error && lastRes.status === 0) {
      return lastRes;
    }
    if (attempt < maxRetries && isTransientGitLockError(lastRes.stderr, lastRes.error)) {
      sleepSyncMs(computeLockBackoffMs(attempt));
      continue;
    }
    break;
  }
  return lastRes;
}

function runGit(cwd: string, args: string[], opts?: RunGitOptions): string {
  const res = runGitRaw(cwd, args, opts);
  if (res.error) throw res.error;
  if (res.signal) {
    throw new Error(`git ${args.join(" ")} terminated by signal ${res.signal}: ${res.stderr.trim()}`);
  }
  if (typeof res.status === "number" && res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${res.stderr.trim()}`);
  }
  return res.stdout;
}

function runGitAsyncOnce(cwd: string, args: string[], opts?: RunGitOptions): Promise<RunGitRawResult> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const env = buildGitEnv(opts?.readOnly);
  const fullArgs = [...AUTOMATED_GIT_PREFIX_ARGS, ...args];
  const signal = opts?.signal;

  if (signal?.aborted) {
    return Promise.resolve({
      status: null,
      stdout: "",
      stderr: "",
      signal: null,
      error: new Error("git operation aborted"),
    });
  }

  return new Promise((resolve) => {
    const child = spawn("git", fullArgs, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let overflowError: Error | undefined;
    let hasExited = false;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const signalChild = (sig: NodeJS.Signals) => {
      if (typeof child.pid === "number" && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // fall back to direct child.kill below
        }
      }
      try {
        child.kill(sig);
      } catch {
        // ignore if already gone
      }
    };

    const terminateChild = () => {
      if (hasExited) return;
      signalChild("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (!hasExited) {
            signalChild("SIGKILL");
          }
        }, SIGKILL_ESCALATION_MS);
        killTimer.unref?.();
      }
    };

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (overflowError) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > DEFAULT_GIT_MAX_BUFFER) {
        overflowError = new Error(`git stdout exceeded ${DEFAULT_GIT_MAX_BUFFER} bytes`);
        terminateChild();
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (overflowError) return;
      stderrBytes += chunk.length;
      if (stderrBytes > DEFAULT_GIT_MAX_BUFFER) {
        overflowError = new Error(`git stderr exceeded ${DEFAULT_GIT_MAX_BUFFER} bytes`);
        terminateChild();
        return;
      }
      stderrChunks.push(chunk);
    });

    const finish = (code: number | null, termSignal: NodeJS.Signals | null, err?: Error) => {
      if (settled) return;
      settled = true;
      hasExited = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
      const stderr = Buffer.concat(stderrChunks).toString("utf-8");
      const finalErr =
        err ??
        overflowError ??
        (aborted
          ? new Error("git operation aborted")
          : timedOut
            ? new Error(`git ${args.join(" ")} timed out after ${timeoutMs}ms`)
            : undefined);
      resolve({ status: code, stdout, stderr, signal: termSignal, error: finalErr });
    };

    child.on("error", (err) => finish(null, null, err));
    child.on("close", (code, termSignal) => finish(code, termSignal));
  });
}

export async function runGitAsync(cwd: string, args: string[], opts?: RunGitOptions): Promise<string> {
  const maxRetries = opts?.maxRetries ?? DEFAULT_GIT_MAX_RETRIES;
  let lastRes: RunGitRawResult = { status: null, stdout: "", stderr: "", signal: null };
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    lastRes = await runGitAsyncOnce(cwd, args, opts);
    if (!lastRes.error && lastRes.status === 0) {
      return lastRes.stdout;
    }
    if (attempt < maxRetries && isTransientGitLockError(lastRes.stderr, lastRes.error)) {
      await sleepAsyncMs(computeLockBackoffMs(attempt), opts?.signal);
      continue;
    }
    break;
  }
  if (lastRes.error) throw lastRes.error;
  if (lastRes.signal) {
    throw new Error(`git ${args.join(" ")} terminated by signal ${lastRes.signal}: ${lastRes.stderr.trim()}`);
  }
  throw new Error(`git ${args.join(" ")} failed (exit ${lastRes.status}): ${lastRes.stderr.trim()}`);
}

function resolveGitCommonDir(repoRoot: string): string {
  try {
    const out = runGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      readOnly: true,
    }).trim();
    if (out) return out;
  } catch {
    // Fallback for non-git or missing directories.
  }
  return path.join(repoRoot, ".git");
}

export function getWorktreeBaseDir(repoRoot: string): string {
  return path.join(resolveGitCommonDir(repoRoot), "pi-worktrees");
}

export function getWorktreeLeaseDir(repoRoot: string): string {
  return path.join(getWorktreeBaseDir(repoRoot), ".leases");
}

function unquotePorcelainPath(p: string): string {
  const trimmed = p.replace(/\r$/, "");
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    const bytes: number[] = [];
    const escapeMap: Record<string, number> = {
      a: 0x07,
      b: 0x08,
      t: 0x09,
      n: 0x0a,
      v: 0x0b,
      f: 0x0c,
      r: 0x0d,
      '"': 0x22,
      "\\": 0x5c,
    };
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === "\\" && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (/^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
          bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
          continue;
        }
        if (next in escapeMap) {
          bytes.push(escapeMap[next]);
          i += 1;
          continue;
        }
      }
      const utf8 = Buffer.from(ch, "utf-8");
      for (const b of utf8) bytes.push(b);
    }
    return Buffer.from(bytes).toString("utf-8");
  }
  return trimmed;
}

function splitPorcelainRenameTarget(pathPart: string): string {
  let inQuotes = false;
  for (let i = 0; i < pathPart.length; i++) {
    const ch = pathPart[i];
    if (ch === "\\" && inQuotes) {
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && pathPart.startsWith(" -> ", i)) {
      return pathPart.slice(i + 4);
    }
  }
  return pathPart;
}

export function parsePorcelainPaths(statusOut: string): string[] {
  const modified: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of statusOut.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const statusCode = rawLine.slice(0, 2);
    let pathPart = rawLine.slice(3);
    if (statusCode.includes("R") || statusCode.includes("C")) {
      pathPart = splitPorcelainRenameTarget(pathPart);
    }
    pathPart = unquotePorcelainPath(pathPart);
    if (pathPart && !seen.has(pathPart)) {
      seen.add(pathPart);
      modified.push(pathPart);
    }
  }
  return modified;
}

function parsePorcelainZEntries(statusOut: string): Array<{ status: string; path: string }> {
  const entries: Array<{ status: string; path: string }> = [];
  const tokens = statusOut.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.length < 4) continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    // In `git status --porcelain=v1 -z`, renames and copies emit `XY NEW\0OLD\0`.
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      i += 1;
    }
    if (filePath) {
      entries.push({ status, path: filePath });
    }
  }
  return entries;
}

export function parsePorcelainZPaths(statusOut: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of parsePorcelainZEntries(statusOut)) {
    if (!seen.has(entry.path)) {
      seen.add(entry.path);
      out.push(entry.path);
    }
  }
  return out;
}

export function parseMergeTreeConflictsZ(stdout: string): string[] {
  if (!stdout) return [];
  const tokens = stdout.split("\0");
  const conflicted: string[] = [];
  const seen = new Set<string>();
  // Token 0 is the merged tree OID; tokens 1..k before the first empty token (\0\0) are conflicted paths.
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "") break;
    if (!seen.has(tok)) {
      seen.add(tok);
      conflicted.push(tok);
    }
  }
  return conflicted;
}

function isRealPathWithinRoot(realTarget: string, realRoot: string): boolean {
  if (realTarget === realRoot) return true;
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  return realTarget.startsWith(rootPrefix);
}

function resolvePathViaExistingAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const parent = path.dirname(resolved);
  const tail: string[] = [path.basename(resolved)];
  let cur = parent;
  while (true) {
    try {
      const realAncestor = fs.realpathSync(cur);
      return path.join(realAncestor, ...tail);
    } catch {
      const next = path.dirname(cur);
      if (next === cur) {
        return resolved;
      }
      tail.unshift(path.basename(cur));
      cur = next;
    }
  }
}

function hasGitDirSegment(value: string): boolean {
  return value.split(/[\\/]/).some((seg) => seg.toLowerCase() === ".git");
}

function validateTaskId(taskId: string): { ok: true; safeId: string } | { ok: false; error: string } {
  if (typeof taskId !== "string" || taskId.trim().length === 0) {
    return { ok: false, error: "invalid taskId: must be non-empty" };
  }
  if (/[\x00-\x1f\x7f]/.test(taskId)) {
    return { ok: false, error: "invalid taskId: contains control characters or NUL" };
  }
  const trimmed = taskId.trim();
  if (trimmed.toLowerCase() === ".git" || hasGitDirSegment(trimmed)) {
    return { ok: false, error: "invalid taskId: '.git' is not allowed" };
  }
  if (trimmed.startsWith("-")) {
    return { ok: false, error: "invalid taskId: cannot start with '-'" };
  }
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) {
    return { ok: false, error: "invalid taskId: path traversal '..' is not allowed" };
  }
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    return { ok: false, error: "invalid taskId: path separators are not allowed" };
  }
  if (trimmed.startsWith(".") || trimmed.endsWith(".") || trimmed.toLowerCase().endsWith(".lock")) {
    return { ok: false, error: "invalid taskId: leading/trailing '.' or '.lock' suffix is not allowed" };
  }
  if (trimmed.includes("@{")) {
    return { ok: false, error: "invalid taskId: '@{' is not allowed" };
  }

  const safeId = trimmed.replace(/[^\w.-]+/g, "-");
  if (
    !safeId ||
    safeId.length > 128 ||
    safeId === "." ||
    safeId === ".." ||
    safeId.includes("..") ||
    safeId.startsWith("-") ||
    safeId.startsWith(".") ||
    safeId.endsWith(".") ||
    safeId.toLowerCase().endsWith(".lock") ||
    safeId.toLowerCase() === ".git" ||
    safeId === "patches" ||
    safeId === ".leases"
  ) {
    return { ok: false, error: `invalid taskId: '${taskId}' resolves to unsafe identifier` };
  }
  return { ok: true, safeId };
}

function validateGitRef(ref: string, label = "baseRef"): { ok: true; ref: string } | { ok: false; error: string } {
  if (typeof ref !== "string" || ref.trim().length === 0) {
    return { ok: false, error: `invalid ${label}: must be non-empty` };
  }
  if (/[\x00-\x1f\x7f\s]/.test(ref)) {
    return { ok: false, error: `invalid ${label}: contains whitespace, control characters, or NUL` };
  }
  if (ref.startsWith("-")) {
    return { ok: false, error: `invalid ${label}: cannot start with '-'` };
  }
  if (hasGitDirSegment(ref)) {
    return { ok: false, error: `invalid ${label}: '.git' path segment is not allowed` };
  }
  if (
    ref.includes("..") ||
    ref.includes("@{") ||
    ref.includes("\\") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.toLowerCase().endsWith(".lock") ||
    ref.includes("//")
  ) {
    return { ok: false, error: `invalid ${label}: unsafe git ref '${ref}'` };
  }
  return { ok: true, ref };
}

function writeWorktreeLease(baseDir: string, lease: WorktreeLease, allowRefresh: boolean): void {
  try {
    const leaseDir = path.join(baseDir, ".leases");
    fs.mkdirSync(leaseDir, { recursive: true, mode: 0o700 });
    const realBase = fs.realpathSync(baseDir);
    const realLeaseDir = fs.realpathSync(leaseDir);
    if (!isRealPathWithinRoot(realLeaseDir, realBase)) return;

    const leasePath = path.join(realLeaseDir, `${lease.safeId}.json`);
    if (path.dirname(path.resolve(leasePath)) !== realLeaseDir) return;

    const payload = JSON.stringify(lease, null, 2) + "\n";
    try {
      const fd = fs.openSync(
        leasePath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW_FLAG,
        0o600,
      );
      try {
        fs.writeFileSync(fd, payload, "utf-8");
        fs.fchmodSync(fd, 0o600);
      } finally {
        fs.closeSync(fd);
      }
      return;
    } catch (err: any) {
      if (err?.code !== "EEXIST" || !allowRefresh) return;
    }

    let refreshPayload = payload;
    try {
      const st = fs.lstatSync(leasePath);
      if (st.isSymbolicLink()) return;
      if (st.isFile()) {
        const prev = JSON.parse(fs.readFileSync(leasePath, "utf-8")) as Partial<WorktreeLease>;
        if (typeof prev?.createdAt === "string" && prev.createdAt) {
          refreshPayload = JSON.stringify({ ...lease, createdAt: prev.createdAt }, null, 2) + "\n";
        }
      }
    } catch {
      // race: disappeared or unreadable between EEXIST and lstat
    }

    const tmpPath = path.join(realLeaseDir, `.${lease.safeId}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      const fd = fs.openSync(
        tmpPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW_FLAG,
        0o600,
      );
      try {
        fs.writeFileSync(fd, refreshPayload, "utf-8");
        fs.fchmodSync(fd, 0o600);
      } finally {
        fs.closeSync(fd);
      }
      try {
        if (fs.lstatSync(leasePath).isSymbolicLink()) {
          fs.unlinkSync(tmpPath);
          return;
        }
      } catch {
        // ok if absent
      }
      fs.renameSync(tmpPath, leasePath);
    } catch {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
    }
  } catch {
    // Best-effort lease tracking; never block worktree allocation.
  }
}

function removeWorktreeLease(baseDir: string, safeId: string): void {
  try {
    const validated = validateTaskId(safeId);
    if (!validated.ok) return;
    const leaseDir = path.join(baseDir, ".leases");
    if (!fs.existsSync(leaseDir)) return;
    const realBase = fs.realpathSync(baseDir);
    const realLeaseDir = fs.realpathSync(leaseDir);
    if (!isRealPathWithinRoot(realLeaseDir, realBase)) return;
    const leasePath = path.join(realLeaseDir, `${validated.safeId}.json`);
    if (path.dirname(path.resolve(leasePath)) !== realLeaseDir) return;
    fs.unlinkSync(leasePath);
  } catch {
    // ignore missing lease
  }
}

function unlockWorktreeAdmin(repoRoot: string, worktreePath: string): void {
  try {
    runGit(repoRoot, ["worktree", "unlock", "--", worktreePath]);
  } catch {
    // ignore if unlocked or path already removed/mismatched
  }
  try {
    const commonDir = resolveGitCommonDir(repoRoot);
    const worktreesAdminDir = path.join(commonDir, "worktrees");
    if (!fs.existsSync(worktreesAdminDir)) return;
    const targetResolved = path.resolve(worktreePath);
    const targetCanonical = resolvePathViaExistingAncestor(worktreePath);

    for (const entry of fs.readdirSync(worktreesAdminDir)) {
      const adminEntryDir = path.join(worktreesAdminDir, entry);
      const gitdirFile = path.join(adminEntryDir, "gitdir");
      try {
        if (!fs.existsSync(gitdirFile)) continue;
        const rawGitdir = fs.readFileSync(gitdirFile, "utf-8").trim();
        if (!rawGitdir) continue;
        const registeredWt = path.dirname(path.resolve(adminEntryDir, rawGitdir));
        const registeredCanonical = resolvePathViaExistingAncestor(registeredWt);
        if (
          registeredWt === targetResolved ||
          registeredCanonical === targetCanonical ||
          registeredWt === targetCanonical ||
          registeredCanonical === targetResolved
        ) {
          const lockedFile = path.join(adminEntryDir, "locked");
          try {
            fs.lstatSync(lockedFile);
            fs.unlinkSync(lockedFile);
          } catch {
            // not locked
          }
        }
      } catch {
        // ignore unreadable admin entry
      }
    }
  } catch {
    // ignore admin scan errors
  }
}

function gitBranchExists(repoRoot: string, branchName: string): boolean {
  const res = runGitRaw(repoRoot, ["show-ref", "--verify", "--quiet", "--", `refs/heads/${branchName}`], {
    readOnly: true,
  });
  return !res.error && res.status === 0;
}

export function allocateWorktree(
  repoRoot: string,
  taskId: string,
  baseRef = "HEAD",
): { worktreePath: string; branchName: string; baseSha?: string; success: boolean; error?: string } {
  const idCheck = validateTaskId(taskId);
  if (!idCheck.ok) {
    return { worktreePath: "", branchName: "", success: false, error: idCheck.error };
  }
  const refCheck = validateGitRef(baseRef, "baseRef");
  if (!refCheck.ok) {
    return { worktreePath: "", branchName: "", success: false, error: refCheck.error };
  }

  const safeId = idCheck.safeId;
  const branchName = `pi-wt-${safeId}`;
  const baseDir = getWorktreeBaseDir(repoRoot);

  try {
    if (!fs.existsSync(baseDir)) {
      fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    }
  } catch (err: any) {
    return { worktreePath: "", branchName, success: false, error: err?.message ?? String(err) };
  }

  let realBaseDir: string;
  try {
    realBaseDir = fs.realpathSync(baseDir);
  } catch (err: any) {
    return { worktreePath: "", branchName, success: false, error: err?.message ?? String(err) };
  }

  const worktreePath = path.join(baseDir, safeId);
  const canonicalTarget = resolvePathViaExistingAncestor(worktreePath);
  if (canonicalTarget === realBaseDir || !isRealPathWithinRoot(canonicalTarget, realBaseDir)) {
    return {
      worktreePath: "",
      branchName,
      success: false,
      error: "worktreePath escapes worktree base directory",
    };
  }

  let baseSha: string | undefined;
  try {
    baseSha =
      runGit(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${refCheck.ref}^{commit}`], {
        readOnly: true,
      }).trim() || undefined;
  } catch {
    baseSha = undefined;
  }

  let pathExists = false;
  let isSymlink = false;
  try {
    isSymlink = fs.lstatSync(worktreePath).isSymbolicLink();
    pathExists = true;
  } catch {
    pathExists = false;
  }

  if (pathExists) {
    if (!isSymlink && fs.existsSync(path.join(worktreePath, ".git"))) {
      try {
        const realWt = fs.realpathSync(worktreePath);
        if (isRealPathWithinRoot(realWt, realBaseDir)) {
          const nowIso = new Date().toISOString();
          const pidStartTime = readLinuxPidStartTime(process.pid);
          writeWorktreeLease(
            baseDir,
            {
              taskId,
              safeId,
              branchName,
              worktreePath,
              pid: process.pid,
              ...(pidStartTime ? { pidStartTime } : {}),
              createdAt: nowIso,
              updatedAt: nowIso,
              baseSha,
            },
            true,
          );
          return { worktreePath, branchName, baseSha, success: true };
        }
      } catch {
        // fall through to orphan cleanup
      }
    }
    unlockWorktreeAdmin(repoRoot, worktreePath);
    try {
      const curStat = fs.lstatSync(worktreePath);
      if (curStat.isSymbolicLink()) {
        fs.unlinkSync(worktreePath);
      } else {
        const realTarget = fs.realpathSync(worktreePath);
        if (realTarget === realBaseDir || !isRealPathWithinRoot(realTarget, realBaseDir)) {
          return {
            worktreePath: "",
            branchName,
            success: false,
            error: "refusing to remove worktreePath outside worktree base directory",
          };
        }
        fs.rmSync(realTarget, { recursive: true, force: true });
      }
    } catch {
      // ignore removal error; git worktree add below will surface any remaining issue
    }
    try {
      runGit(repoRoot, ["worktree", "prune", "--expire", "now"]);
    } catch {
      // ignore prune errors
    }
  } else {
    // Handle case where worktree dir was deleted externally while locked.
    unlockWorktreeAdmin(repoRoot, worktreePath);
  }

  if (refCheck.ref !== "HEAD" && !baseSha) {
    return {
      worktreePath,
      branchName,
      baseSha,
      success: false,
      error: `invalid or unresolved baseRef: ${refCheck.ref}`,
    };
  }

  const lockReason = `pi-lease:${safeId}`;
  try {
    runGit(repoRoot, [
      "worktree",
      "add",
      "--lock",
      "--reason",
      lockReason,
      "-b",
      branchName,
      "--",
      worktreePath,
      baseSha ?? refCheck.ref,
    ]);
  } catch (addErr: any) {
    if (!gitBranchExists(repoRoot, branchName)) {
      return { worktreePath, branchName, baseSha, success: false, error: addErr?.message ?? String(addErr) };
    }
    unlockWorktreeAdmin(repoRoot, worktreePath);
    try {
      runGit(repoRoot, ["worktree", "prune", "--expire", "now"]);
    } catch {
      // ignore prune errors
    }
    try {
      runGit(repoRoot, ["worktree", "add", "--lock", "--reason", lockReason, "--", worktreePath, branchName]);
    } catch (err: any) {
      return { worktreePath, branchName, baseSha, success: false, error: err?.message ?? String(err) };
    }
  }

  const nowIso = new Date().toISOString();
  const pidStartTime = readLinuxPidStartTime(process.pid);
  writeWorktreeLease(
    baseDir,
    {
      taskId,
      safeId,
      branchName,
      worktreePath,
      pid: process.pid,
      ...(pidStartTime ? { pidStartTime } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
      baseSha,
    },
    true,
  );
  return { worktreePath, branchName, baseSha, success: true };
}

function getWorktreeIncludeExcludes(worktreePath: string): string[] {
  const roots = [worktreePath];
  try {
    const commonDir = runGit(worktreePath, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      readOnly: true,
    }).trim();
    if (commonDir) {
      const resolvedCommon = path.resolve(worktreePath, commonDir);
      const commonRoot = path.dirname(resolvedCommon);
      if (commonRoot && path.resolve(commonRoot) !== path.resolve(worktreePath)) {
        roots.push(commonRoot);
      }
    }
  } catch {
    // ignore if rev-parse fails
  }

  const seen = new Set<string>();
  const excludes: string[] = [];
  for (const root of roots) {
    for (const rel of readWorktreeIncludePatterns(root)) {
      if (!seen.has(rel)) {
        seen.add(rel);
        excludes.push(`:(exclude,literal)${rel}`);
      }
    }
  }
  return excludes;
}

function readRegularUntrackedFileBounded(
  worktreePath: string,
  realWorktreeRoot: string,
  rel: string,
): { kind: "skip" } | { kind: "oversized"; size: number } | { kind: "binary"; size: number } | { kind: "text"; content: string } {
  if (!rel || rel.endsWith("/") || rel.includes("\0")) return { kind: "skip" };
  if (rel.split(/[\\/]/).includes("..")) return { kind: "skip" };

  const full = path.join(worktreePath, rel);
  let realParent: string;
  try {
    realParent = fs.realpathSync(path.dirname(full));
  } catch {
    return { kind: "skip" };
  }
  if (!isRealPathWithinRoot(realParent, realWorktreeRoot)) {
    return { kind: "skip" };
  }

  const safeTarget = path.join(realParent, path.basename(full));
  let fd: number;
  try {
    fd = fs.openSync(safeTarget, fs.constants.O_RDONLY | O_NOFOLLOW_FLAG);
  } catch {
    return { kind: "skip" };
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { kind: "skip" };
    if (st.size > MAX_UNTRACKED_DIFF_BYTES) {
      return { kind: "oversized", size: st.size };
    }
    const buf = Buffer.allocUnsafe(MAX_UNTRACKED_DIFF_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > MAX_UNTRACKED_DIFF_BYTES) {
      return { kind: "oversized", size: total };
    }
    const slice = buf.subarray(0, total);
    if (slice.includes(0)) {
      return { kind: "binary", size: total };
    }
    return { kind: "text", content: slice.toString("utf-8") };
  } catch {
    return { kind: "skip" };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

export function collectWorktreeDiff(
  worktreePath: string,
  baseRef = "HEAD",
): { diff: string; files: string[]; untrackedFiles: string[] } {
  const refCheck = validateGitRef(baseRef, "baseRef");
  if (!refCheck.ok) {
    return { diff: "", files: [], untrackedFiles: [] };
  }
  try {
    const realWorktreeRoot = fs.realpathSync(worktreePath);
    const includeExcludes = getWorktreeIncludeExcludes(worktreePath);
    const pathspecArgs = includeExcludes.length > 0 ? ["--", ".", ...includeExcludes] : [];
    let diff = runGit(
      worktreePath,
      ["diff", "--no-ext-diff", "--no-textconv", "--end-of-options", refCheck.ref, ...pathspecArgs],
      { readOnly: true },
    );
    const statusZ = runGit(worktreePath, ["status", "--porcelain=v1", "-z", "-uall", ...pathspecArgs], {
      readOnly: true,
    });
    const statusEntries = parsePorcelainZEntries(statusZ);
    const statusFiles: string[] = [];
    const seenStatus = new Set<string>();
    const untrackedFiles: string[] = [];
    const seenUntracked = new Set<string>();
    for (const entry of statusEntries) {
      if (!seenStatus.has(entry.path)) {
        seenStatus.add(entry.path);
        statusFiles.push(entry.path);
      }
      if (entry.status === "??" && !seenUntracked.has(entry.path)) {
        seenUntracked.add(entry.path);
        untrackedFiles.push(entry.path);
      }
    }

    let diffFiles: string[] = [];
    try {
      diffFiles = runGit(
        worktreePath,
        ["diff", "--no-ext-diff", "--name-only", "-z", "--end-of-options", refCheck.ref, ...pathspecArgs],
        { readOnly: true },
      )
        .split("\0")
        .filter(Boolean);
    } catch {
      diffFiles = [];
    }

    const files = Array.from(new Set([...diffFiles, ...statusFiles]));

    // Include newly created untracked files as synthetic unified-diff hunks (bounded)
    // or binary summaries, while refusing symlinks, symlink-escaped parents, and non-regular files.
    for (const rel of untrackedFiles) {
      const readRes = readRegularUntrackedFileBounded(worktreePath, realWorktreeRoot, rel);
      if (readRes.kind === "skip") continue;
      if (readRes.kind === "oversized") {
        diff += `\ndiff --git a/${rel} b/${rel}\nnew file mode 100644\nBinary files /dev/null and b/${rel} differ (oversized ${readRes.size} bytes)\n`;
        continue;
      }
      if (readRes.kind === "binary") {
        diff += `\ndiff --git a/${rel} b/${rel}\nnew file mode 100644\nBinary files /dev/null and b/${rel} differ (${readRes.size} bytes)\n`;
        continue;
      }
      const lines = readRes.content.split("\n");
      const body = lines.map((l) => `+${l}`).join("\n");
      diff += `\ndiff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
    }

    return { diff, files, untrackedFiles };
  } catch {
    return { diff: "", files: [], untrackedFiles: [] };
  }
}

export function persistWorktreePatch(
  repoRoot: string,
  branchName: string,
  diffText: string,
): string | undefined {
  if (!diffText || !diffText.trim()) return undefined;
  try {
    const baseDir = getWorktreeBaseDir(repoRoot);
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    const patchDir = path.join(baseDir, "patches");
    fs.mkdirSync(patchDir, { recursive: true, mode: 0o700 });

    const realBase = fs.realpathSync(baseDir);
    const realPatchDir = fs.realpathSync(patchDir);
    if (!isRealPathWithinRoot(realPatchDir, realBase)) return undefined;

    const safeName = branchName.replace(/[^\w.-]+/g, "-");
    if (!safeName || safeName === "." || safeName === ".." || safeName.includes("..") || safeName.startsWith(".")) {
      return undefined;
    }

    const patchPath = path.join(realPatchDir, `${safeName}.patch`);
    if (path.dirname(path.resolve(patchPath)) !== realPatchDir) return undefined;

    try {
      if (fs.lstatSync(patchPath).isSymbolicLink()) return undefined;
    } catch (e: any) {
      if (e?.code !== "ENOENT") return undefined;
    }

    const tmpPath = path.join(realPatchDir, `.${safeName}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      const fd = fs.openSync(
        tmpPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW_FLAG,
        0o600,
      );
      try {
        fs.writeFileSync(fd, diffText, "utf-8");
        fs.fchmodSync(fd, 0o600);
      } finally {
        fs.closeSync(fd);
      }
      try {
        if (fs.lstatSync(patchPath).isSymbolicLink()) {
          fs.unlinkSync(tmpPath);
          return undefined;
        }
      } catch (e: any) {
        if (e?.code !== "ENOENT") {
          fs.unlinkSync(tmpPath);
          return undefined;
        }
      }
      fs.renameSync(tmpPath, patchPath);
      return patchPath;
    } catch {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore temp cleanup failure
      }
      return undefined;
    }
  } catch {
    return undefined;
  }
}

export function releaseWorktree(
  repoRoot: string,
  worktreePath: string,
  branchName?: string,
): { success: boolean; error?: string } {
  const baseDir = getWorktreeBaseDir(repoRoot);
  try {
    const realRepo = fs.realpathSync(repoRoot);
    const canonicalTarget = resolvePathViaExistingAncestor(worktreePath);
    if (canonicalTarget === realRepo) {
      return { success: false, error: "refusing to release primary repository worktree" };
    }
    if (fs.existsSync(baseDir)) {
      const realBase = fs.realpathSync(baseDir);
      if (canonicalTarget === realBase || !isRealPathWithinRoot(canonicalTarget, realBase)) {
        return { success: false, error: "refusing to release path outside worktree base directory" };
      }
    }
  } catch {
    if (path.resolve(worktreePath) === path.resolve(repoRoot)) {
      return { success: false, error: "refusing to release primary repository worktree" };
    }
  }

  let validatedBranch: string | undefined;
  if (branchName !== undefined) {
    const refCheck = validateGitRef(branchName, "branchName");
    if (!refCheck.ok || !refCheck.ref.startsWith("pi-wt-")) {
      return {
        success: false,
        error: `refusing to delete non-pi-wt branch: ${branchName}`,
      };
    }
    validatedBranch = refCheck.ref;
  }

  let removeError: string | undefined;
  let existed = false;
  try {
    fs.lstatSync(worktreePath);
    existed = true;
  } catch {
    existed = false;
  }

  // Always unlock before remove/prune so locked or externally deleted worktrees prune cleanly.
  unlockWorktreeAdmin(repoRoot, worktreePath);

  if (existed) {
    try {
      runGit(repoRoot, ["worktree", "remove", "--force", "--force", "--", worktreePath]);
    } catch (e: any) {
      removeError = e?.message ?? String(e);
    }
  }

  if (!existed || removeError !== undefined) {
    try {
      runGit(repoRoot, ["worktree", "prune", "--expire", "now"]);
    } catch {
      // ignore prune errors
    }
  }

  if (validatedBranch) {
    try {
      runGit(repoRoot, ["branch", "-D", "--", validatedBranch]);
    } catch {
      // branch might not exist or already deleted
    }
  }

  if (removeError === undefined || !existed) {
    const leafId = path.basename(worktreePath);
    removeWorktreeLease(baseDir, leafId);
    if (validatedBranch) {
      removeWorktreeLease(baseDir, validatedBranch.slice("pi-wt-".length));
    }
  }

  return removeError !== undefined ? { success: false, error: removeError } : { success: true };
}

function readLinuxPidStartTime(pid: number): string | undefined {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
    const rparen = raw.lastIndexOf(") ");
    if (rparen === -1) return undefined;
    const fields = raw.slice(rparen + 2).trim().split(/\s+/);
    const startTime = fields[19];
    return startTime && /^\d+$/.test(startTime) ? startTime : undefined;
  } catch {
    return undefined;
  }
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

export function reapStaleWorktrees(
  repoRoot: string,
  options?: ReapStaleWorktreesOptions,
): ReapStaleWorktreesResult {
  const reaped: string[] = [];
  const rescuedRefs: string[] = [];
  const skipped: string[] = [];
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_LEASE_MAX_AGE_MS;
  const nowMs = options?.nowMs ?? Date.now();
  const hasCustomIsPidAlive = typeof options?.isPidAlive === "function";
  const isPidAlive = options?.isPidAlive ?? defaultIsPidAlive;

  const baseDir = getWorktreeBaseDir(repoRoot);
  const leaseDir = path.join(baseDir, ".leases");
  if (!fs.existsSync(leaseDir)) {
    return { reaped, rescuedRefs, skipped };
  }

  let realBase: string;
  let realLeaseDir: string;
  try {
    realBase = fs.realpathSync(baseDir);
    realLeaseDir = fs.realpathSync(leaseDir);
    if (!isRealPathWithinRoot(realLeaseDir, realBase)) {
      return { reaped, rescuedRefs, skipped };
    }
  } catch {
    return { reaped, rescuedRefs, skipped };
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(realLeaseDir);
  } catch {
    return { reaped, rescuedRefs, skipped };
  }

  for (const name of entries) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const leasePath = path.join(realLeaseDir, name);
    let lease: WorktreeLease;
    try {
      const st = fs.lstatSync(leasePath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      lease = JSON.parse(fs.readFileSync(leasePath, "utf-8")) as WorktreeLease;
    } catch {
      continue;
    }

    const safeIdCheck = validateTaskId(lease?.safeId ?? name.slice(0, -".json".length));
    if (!safeIdCheck.ok) continue;
    const safeId = safeIdCheck.safeId;

    const ts = Date.parse(lease.updatedAt || lease.createdAt || "");
    const isExpired = Number.isFinite(ts) && nowMs - ts > maxAgeMs;
    let pidAlive = typeof lease.pid === "number" && isPidAlive(lease.pid);
    if (pidAlive && !hasCustomIsPidAlive && typeof lease.pidStartTime === "string" && lease.pidStartTime) {
      const currentStartTime = readLinuxPidStartTime(lease.pid);
      if (currentStartTime !== undefined && currentStartTime !== lease.pidStartTime) {
        pidAlive = false;
      }
    }
    if (pidAlive && !isExpired) {
      skipped.push(safeId);
      continue;
    }

    const wtPath = lease.worktreePath || path.join(baseDir, safeId);
    const canonicalWt = resolvePathViaExistingAncestor(wtPath);
    if (canonicalWt !== realBase && isRealPathWithinRoot(canonicalWt, realBase)) {
      // If HEAD is detached inside a live worktree directory, rescue its commit under refs/pi-rescue/<safeId>.
      try {
        if (!fs.lstatSync(wtPath).isSymbolicLink() && fs.existsSync(path.join(wtPath, ".git"))) {
          const symRes = runGitRaw(wtPath, ["symbolic-ref", "--quiet", "HEAD"], { readOnly: true });
          if (symRes.status !== 0) {
            const headSha = runGit(wtPath, ["rev-parse", "--verify", "HEAD^{commit}"], {
              readOnly: true,
            }).trim();
            if (headSha) {
              const rescueRef = `refs/pi-rescue/${safeId}`;
              runGit(repoRoot, ["update-ref", "--", rescueRef, headSha]);
              rescuedRefs.push(rescueRef);
            }
          }
        }
      } catch {
        // Best-effort detached-HEAD rescue.
      }

      const branchToDrop =
        typeof lease.branchName === "string" && lease.branchName.startsWith("pi-wt-")
          ? lease.branchName
          : `pi-wt-${safeId}`;
      releaseWorktree(repoRoot, wtPath, branchToDrop);
    }

    try {
      fs.unlinkSync(leasePath);
    } catch {
      // already removed by releaseWorktree
    }
    reaped.push(safeId);
  }

  try {
    runGit(repoRoot, ["worktree", "prune", "--expire", "now"]);
  } catch {
    // ignore prune errors
  }

  return { reaped, rescuedRefs, skipped };
}

export function listAllocatedWorktrees(repoRoot: string): string[] {
  const baseDir = getWorktreeBaseDir(repoRoot);
  if (!fs.existsSync(baseDir)) return [];
  try {
    return fs
      .readdirSync(baseDir)
      .filter((entry) => entry !== "patches" && entry !== ".leases")
      .map((entry) => path.join(baseDir, entry))
      .filter((full) => {
        try {
          if (fs.lstatSync(full).isSymbolicLink()) return false;
          fs.statSync(path.join(full, ".git"));
          return true;
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

export interface ParsedScopePattern {
  norm: string;
  hasGlob: boolean;
  isRootWildcard: boolean;
  literalPrefix: string;
  extSuffix: string | null;
  regex: RegExp;
}

const MAX_SCOPE_PATTERN_CACHE = 256;
const scopePatternCache = new Map<string, ParsedScopePattern | null>();

export function clearScopePatternCacheForTest(): void {
  scopePatternCache.clear();
}

export function getScopePatternCacheSizeForTest(): number {
  return scopePatternCache.size;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      out += ".*";
      i += 1;
    } else if (glob[i] === "*") {
      out += "[^/]*";
    } else if (glob[i] === "?") {
      out += "[^/]";
    } else {
      out += escapeRegex(glob[i]);
    }
  }
  out += "$";
  return new RegExp(out);
}

function parseScopePatternUncached(raw: string): ParsedScopePattern | null {
  const cleaned = raw.replace(/\\/g, "/").trim();
  if (!cleaned) return null;
  let norm = path.posix.normalize(cleaned).replace(/^\.\//, "").replace(/\/+$/, "");
  if (!norm || norm === ".") return null;
  const isRootWildcard = norm === "**" || norm === "*";
  const hasGlob = /[*?[]/.test(norm);
  const segs = norm.split("/");
  const litSegs: string[] = [];
  for (const seg of segs) {
    if (/[*?[]/.test(seg)) break;
    litSegs.push(seg);
  }
  const literalPrefix = litSegs.join("/");
  const lastSeg = segs[segs.length - 1] ?? "";
  const extMatch = !lastSeg.endsWith("*") ? lastSeg.match(/(\.[A-Za-z0-9_-]+)$/) : null;
  const extSuffix = extMatch ? extMatch[1] : null;
  const regex = hasGlob
    ? globToRegExp(norm)
    : new RegExp(`^${escapeRegex(norm)}(?:/.*)?$`);
  return { norm, hasGlob, isRootWildcard, literalPrefix, extSuffix, regex };
}

export function parseScopePattern(raw: string): ParsedScopePattern | null {
  if (scopePatternCache.has(raw)) {
    const cached = scopePatternCache.get(raw) ?? null;
    scopePatternCache.delete(raw);
    scopePatternCache.set(raw, cached);
    return cached;
  }
  const parsed = parseScopePatternUncached(raw);
  if (scopePatternCache.size >= MAX_SCOPE_PATTERN_CACHE) {
    const oldestKey = scopePatternCache.keys().next().value;
    if (oldestKey !== undefined) {
      scopePatternCache.delete(oldestKey);
    }
  }
  scopePatternCache.set(raw, parsed);
  return parsed;
}

function prefixesCompatible(a: string, b: string): boolean {
  if (!a || !b) return true;
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

function singlePathOverlaps(a: ParsedScopePattern, b: ParsedScopePattern): boolean {
  if (a.isRootWildcard || b.isRootWildcard) return true;
  if (!a.hasGlob && !b.hasGlob) {
    return prefixesCompatible(a.norm, b.norm);
  }
  if (!b.hasGlob) return a.regex.test(b.norm) || b.regex.test(a.literalPrefix);
  if (!a.hasGlob) return b.regex.test(a.norm) || a.regex.test(b.literalPrefix);
  if (!prefixesCompatible(a.literalPrefix, b.literalPrefix)) return false;
  if (a.extSuffix && b.extSuffix && a.extSuffix !== b.extSuffix) return false;
  return true;
}

/**
 * Check whether two explicit `ownsPaths` write-contract lists overlap
 * (identical files, directory prefix containment, or glob prefix overlap).
 */
export function detectPathOverlap(pathsA?: readonly string[], pathsB?: readonly string[]): boolean {
  if (!pathsA || !pathsB || pathsA.length === 0 || pathsB.length === 0) return false;
  const parsedA: ParsedScopePattern[] = [];
  for (const raw of pathsA) {
    const parsed = parseScopePattern(raw);
    if (parsed) parsedA.push(parsed);
  }
  if (parsedA.length === 0) return false;
  const parsedB: ParsedScopePattern[] = [];
  for (const raw of pathsB) {
    const parsed = parseScopePattern(raw);
    if (parsed) parsedB.push(parsed);
  }
  if (parsedB.length === 0) return false;
  for (const a of parsedA) {
    for (const b of parsedB) {
      if (singlePathOverlaps(a, b)) return true;
    }
  }
  return false;
}

function readWorktreeIncludePatterns(repoRoot: string): string[] {
  const includeFile = path.join(repoRoot, ".worktreeinclude");
  if (!fs.existsSync(includeFile)) return [];
  try {
    const realRoot = fs.realpathSync(repoRoot);
    const realInclude = fs.realpathSync(includeFile);
    if (!isRealPathWithinRoot(realInclude, realRoot)) return [];
    const resolvedRoot = path.resolve(repoRoot);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of fs.readFileSync(realInclude, "utf-8").split(/\r?\n/)) {
      const rel = raw.trim().replace(/^\/+/, "").replace(/\/+$/, "");
      if (!rel || rel.startsWith("#") || rel.includes("\0")) continue;
      if (rel.split(/[\\/]/).includes("..") || hasGitDirSegment(rel)) continue;
      const resolvedSrc = path.resolve(resolvedRoot, rel);
      if (resolvedSrc !== resolvedRoot && !resolvedSrc.startsWith(resolvedRoot + path.sep)) continue;
      if (!seen.has(rel)) {
        seen.add(rel);
        out.push(rel);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function hasSymlinkParentInsideRoot(worktreePath: string, rel: string): boolean {
  const segs = rel.split(/[\\/]/).filter(Boolean);
  let cur = worktreePath;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      break;
    }
  }
  return false;
}

/**
 * Symlink (or optionally CoW-copy) untracked build/dependency caches listed in
 * `.worktreeinclude` from `repoRoot` into a fresh `worktreePath` so workers
 * avoid cold installs.
 */
export function hydrateWorktreeIncludes(
  repoRoot: string,
  worktreePath: string,
  options?: HydrateWorktreeIncludesOptions,
): string[] {
  const patterns = readWorktreeIncludePatterns(repoRoot);
  if (patterns.length === 0) return [];
  let realRoot: string;
  let realWorktreeRoot: string;
  try {
    realRoot = fs.realpathSync(repoRoot);
    realWorktreeRoot = fs.realpathSync(worktreePath);
  } catch {
    return [];
  }
  const mode = options?.mode ?? "symlink";
  const linked: string[] = [];
  for (const rel of patterns) {
    try {
      const src = path.join(repoRoot, rel);
      const dst = path.join(worktreePath, rel);
      if (!fs.existsSync(src)) continue;
      // Resolve host symlinks in `src` so `.worktreeinclude` cannot escape `repoRoot`.
      const realSrc = fs.realpathSync(src);
      if (!isRealPathWithinRoot(realSrc, realRoot)) continue;
      if (hasSymlinkParentInsideRoot(worktreePath, rel)) continue;

      let dstExists = false;
      try {
        fs.lstatSync(dst);
        dstExists = true;
      } catch {
        dstExists = false;
      }
      if (dstExists) continue;

      const dstParent = path.dirname(dst);
      fs.mkdirSync(dstParent, { recursive: true });
      const realDstParent = fs.realpathSync(dstParent);
      if (!isRealPathWithinRoot(realDstParent, realWorktreeRoot)) continue;

      const safeDst = path.join(realDstParent, path.basename(dst));
      if (mode === "copy") {
        const srcStat = fs.statSync(realSrc);
        if (srcStat.isFile()) {
          try {
            fs.copyFileSync(
              realSrc,
              safeDst,
              (fs.constants.COPYFILE_FICLONE ?? 0) | fs.constants.COPYFILE_EXCL,
            );
          } catch {
            fs.copyFileSync(realSrc, safeDst, fs.constants.COPYFILE_EXCL);
          }
        } else {
          fs.cpSync(realSrc, safeDst, {
            recursive: true,
            verbatimSymlinks: true,
            force: false,
            errorOnExist: true,
          });
        }
      } else {
        fs.symlinkSync(realSrc, safeDst);
      }
      linked.push(rel);
    } catch {
      // Best-effort hydration per entry; never fail remaining includes or block allocation.
    }
  }
  return linked;
}

export interface MergeQueueItem {
  taskId: string;
  worktreePath: string;
  branchName: string;
  baseSha?: string;
  ownsPaths?: string[];
}

export interface MergeQueueResultItem {
  taskId: string;
  branchName: string;
  status: "merged" | "conflict" | "verify_failed" | "skipped";
  conflictedFiles?: string[];
  error?: string;
}

export interface MergeQueueReport {
  merged: MergeQueueResultItem[];
  failed: MergeQueueResultItem[];
  integrationHead?: string;
  landed?: boolean;
  landError?: string;
}

function detectInProgressGitState(repoRoot: string): string | null {
  let gitDir: string;
  try {
    gitDir = runGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-dir"], {
      readOnly: true,
    }).trim();
  } catch {
    gitDir = path.join(repoRoot, ".git");
  }
  if (!gitDir) gitDir = path.join(repoRoot, ".git");
  for (const marker of IN_PROGRESS_GIT_STATE_FILES) {
    try {
      fs.lstatSync(path.join(gitDir, marker));
      return marker;
    } catch {
      // marker absent
    }
  }
  return null;
}

function findUntrackedCollisions(untrackedPaths: readonly string[], incomingPaths: readonly string[]): string[] {
  if (untrackedPaths.length === 0 || incomingPaths.length === 0) return [];
  const incomingSet = new Set(incomingPaths);
  const collisions: string[] = [];
  for (const untracked of untrackedPaths) {
    if (incomingSet.has(untracked)) {
      collisions.push(untracked);
      continue;
    }
    for (const incoming of incomingPaths) {
      if (incoming.startsWith(untracked + "/") || untracked.startsWith(incoming + "/")) {
        collisions.push(untracked);
        break;
      }
    }
  }
  return collisions;
}

/**
 * Transactional local merge train for parallel coding worktrees: replays
 * completed `pi-wt-*` branches serially onto an advancing integration worktree,
 * runs combined verification, and preserves failing branches/patches on conflict.
 */
export class WorktreeMergeQueue {
  private readonly repoRoot: string;
  private readonly items: MergeQueueItem[] = [];

  constructor(repoRoot: string) {
    this.repoRoot = repoRoot;
  }

  enqueue(item: MergeQueueItem): void {
    this.items.push(item);
  }

  size(): number {
    return this.items.length;
  }

  async process(options?: {
    baseRef?: string;
    verifyFn?: (integrationPath: string, item: MergeQueueItem) => Promise<{ ok: boolean; error?: string }>;
    landToRepo?: boolean;
  }): Promise<MergeQueueReport> {
    const merged: MergeQueueResultItem[] = [];
    const failed: MergeQueueResultItem[] = [];
    const batch = this.items.splice(0, this.items.length);
    if (batch.length === 0) return { merged, failed };

    const intId = "integration-" + Date.now().toString(36) + "-" + randomBytes(3).toString("hex");
    const intAlloc = allocateWorktree(this.repoRoot, intId, options?.baseRef ?? "HEAD");
    if (!intAlloc.success) {
      for (const item of batch) {
        failed.push({
          taskId: item.taskId,
          branchName: item.branchName,
          status: "skipped",
          error: intAlloc.error ?? "failed to allocate integration worktree",
        });
      }
      return { merged, failed };
    }

    let integrationHead = intAlloc.baseSha;
    const includeExcludes = readWorktreeIncludePatterns(this.repoRoot).map((rel) => `:(exclude,literal)${rel}`);
    try {
      for (const item of batch) {
        // Commit any uncommitted tracked/untracked changes inside the worker worktree first,
        // excluding `.worktreeinclude` symlinked caches so caches are never committed into git history.
        let mergeTarget = item.branchName;
        try {
          const stArgs =
            includeExcludes.length > 0
              ? ["status", "--porcelain=v1", "-z", "-uall", "--", ".", ...includeExcludes]
              : ["status", "--porcelain=v1", "-z", "-uall"];
          const st = runGit(item.worktreePath, stArgs, { readOnly: true });
          if (parsePorcelainZEntries(st).length > 0) {
            const addArgs =
              includeExcludes.length > 0 ? ["add", "-A", "--", ".", ...includeExcludes] : ["add", "-A"];
            runGit(item.worktreePath, addArgs);
            runGit(item.worktreePath, [
              "-c",
              "user.email=pi-agent@local",
              "-c",
              "user.name=pi-agent",
              "-c",
              "commit.gpgsign=false",
              "commit",
              "-m",
              `pi-wt: ${item.taskId}`,
            ]);
          }
          // Resolve HEAD SHA so detached-HEAD worker worktrees still merge their committed work.
          const headSha = runGit(item.worktreePath, ["rev-parse", "--verify", "HEAD^{commit}"], {
            readOnly: true,
          }).trim();
          if (headSha) mergeTarget = headSha;
        } catch (err: any) {
          failed.push({
            taskId: item.taskId,
            branchName: item.branchName,
            status: "conflict",
            error: err?.message ?? String(err),
          });
          continue;
        }

        const beforeHead = runGit(intAlloc.worktreePath, ["rev-parse", "--verify", "HEAD^{commit}"], {
          readOnly: true,
        }).trim();

        // Preflight conflict detection via `git merge-tree --write-tree --name-only -z` (without `--quiet`).
        const mtRes = runGitRaw(
          intAlloc.worktreePath,
          ["merge-tree", "--write-tree", "--name-only", "-z", "--end-of-options", beforeHead, mergeTarget],
          { readOnly: true },
        );
        if (!mtRes.error && mtRes.status === 1) {
          const conflictedFiles = parseMergeTreeConflictsZ(mtRes.stdout);
          failed.push({
            taskId: item.taskId,
            branchName: item.branchName,
            status: "conflict",
            conflictedFiles,
            error:
              conflictedFiles.length > 0
                ? `merge conflict in ${conflictedFiles.join(", ")}`
                : "merge conflict detected",
          });
          continue;
        }

        let mergeOk = false;
        try {
          runGit(intAlloc.worktreePath, [
            "-c",
            "user.email=pi-agent@local",
            "-c",
            "user.name=pi-agent",
            "-c",
            "commit.gpgsign=false",
            "merge",
            "--no-edit",
            "--end-of-options",
            mergeTarget,
          ]);
          mergeOk = true;
        } catch (err: any) {
          let conflictedFiles: string[] = [];
          try {
            conflictedFiles = runGit(
              intAlloc.worktreePath,
              ["diff", "--no-ext-diff", "--name-only", "-z", "--diff-filter=U"],
              { readOnly: true },
            )
              .split("\0")
              .filter(Boolean);
          } catch {}
          try {
            runGit(intAlloc.worktreePath, ["merge", "--abort"]);
          } catch {}
          try {
            runGit(intAlloc.worktreePath, ["reset", "--hard", "--end-of-options", beforeHead]);
          } catch {}
          failed.push({
            taskId: item.taskId,
            branchName: item.branchName,
            status: "conflict",
            conflictedFiles,
            error: err?.message ?? String(err),
          });
          continue;
        }

        if (mergeOk && options?.verifyFn) {
          let verifyRes: { ok: boolean; error?: string };
          try {
            verifyRes = await options.verifyFn(intAlloc.worktreePath, item);
          } catch (verifyErr: any) {
            verifyRes = { ok: false, error: verifyErr?.message ?? String(verifyErr) };
          }
          if (!verifyRes.ok) {
            try {
              runGit(intAlloc.worktreePath, ["reset", "--hard", "--end-of-options", beforeHead]);
            } catch {}
            failed.push({
              taskId: item.taskId,
              branchName: item.branchName,
              status: "verify_failed",
              error: verifyRes.error ?? "combined verification failed",
            });
            continue;
          }
        }

        integrationHead = runGit(intAlloc.worktreePath, ["rev-parse", "--verify", "HEAD^{commit}"], {
          readOnly: true,
        }).trim();
        merged.push({
          taskId: item.taskId,
          branchName: item.branchName,
          status: "merged",
        });
      }

      let landed: boolean | undefined;
      let landError: string | undefined;
      if (options?.landToRepo && merged.length > 0 && integrationHead) {
        landed = false;
        try {
          const inProgress = detectInProgressGitState(this.repoRoot);
          if (inProgress) {
            landError = `repository has in-progress git state (${inProgress}); refusing fast-forward land`;
          } else {
            // Only fast-forward a named branch; skip detached HEAD to avoid orphaned commits.
            const symRes = runGitRaw(this.repoRoot, ["symbolic-ref", "--quiet", "HEAD"], { readOnly: true });
            if (symRes.error || symRes.status !== 0) {
              landError = "repository HEAD is detached; skipping fast-forward land";
            } else {
              const currentHead = runGit(this.repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"], {
                readOnly: true,
              }).trim();
              if (intAlloc.baseSha && currentHead !== intAlloc.baseSha) {
                landError = "repository HEAD advanced since integration base; refusing fast-forward land";
              } else {
                const trackedStatus = runGit(
                  this.repoRoot,
                  ["status", "--porcelain=v1", "-z", "--untracked-files=no"],
                  { readOnly: true },
                );
                if (parsePorcelainZEntries(trackedStatus).length > 0) {
                  landError = "repository has uncommitted tracked changes; refusing fast-forward land";
                } else {
                  const incomingPaths = runGit(
                    this.repoRoot,
                    ["diff", "--no-ext-diff", "--name-only", "-z", "--end-of-options", "HEAD", integrationHead],
                    { readOnly: true },
                  )
                    .split("\0")
                    .filter(Boolean);
                  const repoStatusZ = runGit(this.repoRoot, ["status", "--porcelain=v1", "-z", "-uall"], {
                    readOnly: true,
                  });
                  const untrackedPaths = parsePorcelainZEntries(repoStatusZ)
                    .filter((e) => e.status === "??")
                    .map((e) => e.path);
                  const collisions = findUntrackedCollisions(untrackedPaths, incomingPaths);
                  if (collisions.length > 0) {
                    landError = `untracked file collision with incoming paths: ${collisions.join(", ")}`;
                  } else {
                    runGit(this.repoRoot, ["merge", "--ff-only", "--end-of-options", integrationHead]);
                    landed = true;
                  }
                }
              }
            }
          }
        } catch (err: any) {
          landed = false;
          landError = err?.message ?? String(err);
        }
      }
      return {
        merged,
        failed,
        integrationHead,
        ...(landed !== undefined ? { landed } : {}),
        ...(landError !== undefined ? { landError } : {}),
      };
    } finally {
      releaseWorktree(this.repoRoot, intAlloc.worktreePath, intAlloc.branchName);
    }
  }
}
