/**
 * Cold-split runtime helpers for session-hub.ts.
 *
 * Loaded lazily on demand for /checkpoint, /cptree, /cp-rewind, /branch-review,
 * /undo, /rollback, /handoff-export, /sessions, /journal, search_sessions, and
 * git stash checkpoint creation/restoration.
 */

import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFileAtomic } from "./fs-atomic";
import type { SessionJournal } from "./session-journal-core";

const DIFF_PRIORITY_HIGH_RE = /security|auth|guard|hook|policy|settings|sol-pi|model-routing|mcp\.json/;
const DIFF_SOURCE_EXT_RE = /\.(?:go|rs|ts|tsx|js|py|sh|nix|json|ya?ml|proto)$/;
const DIFF_TEST_SUFFIX_RE = /\.test\.|_test\.go$/;
const DIFF_TEST_FILE_RE = /\.test\.|_test\.go$|spec\./;
const DIFF_LOCKFILE_RE = /lock\.|package-lock|bun\.lock|cargo\.lock|go\.sum/;
const DIFF_GIT_HEADER_RE = /^diff --git a\/(\S+) b\/(\S+)/;
const SHELL_SAFE_TOKEN_RE = /^[\w@%+=:,./-]+$/;
const SINGLE_QUOTE_RE = /'/g;
const NEWLINE_RE = /\r?\n/g;
const WHITESPACE_SPLIT_RE = /\s+/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/;
const SAFE_GIT_SHA_RE = /^[0-9a-f]{7,64}$/i;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DIGITS_ONLY_RE = /^\d+$/;
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const MAX_SESSION_SEARCH_BYTES = 8 * 1024 * 1024;
const MAX_CHECKPOINT_STORE_BYTES = 4 * 1024 * 1024;
const MAX_CHECKPOINTS = 500;
const MAX_SEARCH_FILES = 500;
const MAX_STATE_CHECKPOINTS = 64;
const MAX_CACHED_JOURNALS = 16;
const SESSION_READ_CHUNK_BYTES = 64 * 1024;
const OPEN_CLOEXEC = (fs.constants as Record<string, number>).O_CLOEXEC ?? 0;
const SESSION_OPEN_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0) | OPEN_CLOEXEC;

export interface SessionCheckpoint {
  id: string;
  name: string;
  timestamp: string;
  gitSha: string;
  branch: string;
  notes?: string;
  parentId?: string;
}

export interface CheckpointStore {
  activeId: string | null;
  checkpoints: SessionCheckpoint[];
}

export interface HandoffData {
  objective: string;
  modifiedFiles: string[];
  currentGitBranch: string;
  currentGitSha: string;
  nextSteps: string[];
  recommendedAgent?: string;
  notes?: string;
}

export interface SessionSearchResult {
  sessionFile: string;
  matchedText: string;
  timestamp?: string;
  score?: number;
}

export interface SessionHubMutableState {
  originLeafId: string | null;
  checkpoints: Map<string, string>;
  lastStashHash: string | null;
  currentEntryId: string | undefined;
  dirtySinceCheckpoint: boolean;
  checkpointInFlight: boolean;
}

export function addCheckpoint(
  store: CheckpointStore,
  name: string,
  gitSha: string,
  branch: string,
  notes?: string,
): SessionCheckpoint {
  const id = `cp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const cp: SessionCheckpoint = {
    id,
    name,
    timestamp: new Date().toISOString(),
    gitSha,
    branch,
    notes,
    parentId: store.activeId || undefined,
  };
  store.checkpoints.push(cp);
  store.activeId = id;
  return cp;
}

export function findCheckpoint(store: CheckpointStore, identifier: string): SessionCheckpoint | null {
  const norm = identifier.toLowerCase();
  return store.checkpoints.find((c) => c.id.toLowerCase() === norm || c.name.toLowerCase() === norm) || null;
}

export function renderCheckpointTree(store: CheckpointStore): string {
  if (store.checkpoints.length === 0) {
    return "No checkpoints recorded yet. Use `/checkpoint <name>` to record one.";
  }
  let out = "🌲 **Session Checkpoint Tree**:\n\n";
  for (const cp of store.checkpoints) {
    const marker = cp.id === store.activeId ? "📍 (current)" : "  ";
    out += `${marker} **${cp.name}** (\`${cp.id}\` | \`${cp.gitSha.slice(0, 7)}\`)\n`;
    out += `     Time: ${cp.timestamp.split("T")[1]?.slice(0, 8) || cp.timestamp} | Branch: \`${cp.branch}\`\n`;
    if (cp.notes) out += `     Note: ${cp.notes}\n`;
  }
  return out.trim();
}

const gitDirCache = new Map<string, string | null>();

export function clearGitDirCache(): void {
  gitDirCache.clear();
}

export function resolveGitDir(cwd: string): string | null {
  if (gitDirCache.has(cwd)) return gitDirCache.get(cwd) ?? null;
  try {
    const out = execFileSync("git", ["rev-parse", "--git-dir"], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const resolved = path.isAbsolute(out) ? out : path.resolve(cwd, out);
    gitDirCache.set(cwd, resolved);
    return resolved;
  } catch {
    gitDirCache.set(cwd, null);
    return null;
  }
}

export function getWorktreeStorePath(cwd: string): string {
  const gitDir = resolveGitDir(cwd);
  return gitDir ? path.join(gitDir, "pi-checkpoints.json") : path.join(cwd, ".git", "pi-checkpoints.json");
}

export function loadStore(cwd: string): CheckpointStore {
  const p = getWorktreeStorePath(cwd);
  let fd: number | undefined;
  try {
    fd = fs.openSync(p, SESSION_OPEN_FLAGS);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_CHECKPOINT_STORE_BYTES) {
      return { activeId: null, checkpoints: [] };
    }
    const chunk = Buffer.allocUnsafe(Math.min(SESSION_READ_CHUNK_BYTES, MAX_CHECKPOINT_STORE_BYTES + 1));
    const parts: Buffer[] = [];
    let total = 0;
    while (total <= MAX_CHECKPOINT_STORE_BYTES) {
      const toRead = Math.min(chunk.length, MAX_CHECKPOINT_STORE_BYTES + 1 - total);
      const n = fs.readSync(fd, chunk, 0, toRead, total);
      if (n <= 0) break;
      total += n;
      if (total > MAX_CHECKPOINT_STORE_BYTES) {
        return { activeId: null, checkpoints: [] };
      }
      parts.push(Buffer.from(chunk.subarray(0, n)));
    }
    const raw =
      parts.length === 0 ? "" : (parts.length === 1 ? parts[0] : Buffer.concat(parts, total)).toString("utf-8");
    const parsed = JSON.parse(raw, (key, value) => (FORBIDDEN_JSON_KEYS.has(key) ? undefined : value));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { activeId: null, checkpoints: [] };
    }
    const activeId = typeof parsed.activeId === "string" ? parsed.activeId : null;
    const rawCps = Array.isArray(parsed.checkpoints) ? parsed.checkpoints : [];
    const checkpoints: SessionCheckpoint[] = [];
    for (const item of rawCps) {
      if (
        item &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        typeof item.timestamp === "string" &&
        typeof item.gitSha === "string" &&
        typeof item.branch === "string"
      ) {
        const cp: SessionCheckpoint = {
          id: item.id,
          name: item.name,
          timestamp: item.timestamp,
          gitSha: item.gitSha,
          branch: item.branch,
        };
        if (typeof item.notes === "string") cp.notes = item.notes;
        if (typeof item.parentId === "string") cp.parentId = item.parentId;
        checkpoints.push(cp);
      }
    }
    return { activeId, checkpoints };
  } catch {
    return { activeId: null, checkpoints: [] };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function saveStore(cwd: string, store: CheckpointStore): void {
  const p = getWorktreeStorePath(cwd);
  const dir = path.dirname(p);
  if (!fs.existsSync(dir)) return;
  const cappedStore: CheckpointStore =
    store.checkpoints.length > MAX_CHECKPOINTS
      ? { activeId: store.activeId, checkpoints: store.checkpoints.slice(-MAX_CHECKPOINTS) }
      : store;
  writeFileAtomic(p, JSON.stringify(cappedStore, null, 2), {
    mode: 0o600,
    durable: true,
    followSymlinks: false,
  });
}

function utf8Clip(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return "";
  const buf = Buffer.from(text, "utf-8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf-8");
}

function diffFilePriority(filePath: string): number {
  const low = filePath.toLowerCase();
  if (DIFF_PRIORITY_HIGH_RE.test(low)) return 0;
  if (DIFF_SOURCE_EXT_RE.test(low) && !DIFF_TEST_SUFFIX_RE.test(low)) return 1;
  if (DIFF_TEST_FILE_RE.test(low)) return 2;
  if (DIFF_LOCKFILE_RE.test(low)) return 4;
  return 3;
}

export function budgetBranchReviewDiff(diffExcerpt: string, maxBytes = 32_768): string {
  if (Buffer.byteLength(diffExcerpt, "utf-8") <= maxBytes) return diffExcerpt;
  const sections: string[] = [];
  let pos = 0;
  while (pos < diffExcerpt.length) {
    const next = diffExcerpt.indexOf("\ndiff --git ", pos);
    if (next === -1) {
      sections.push(diffExcerpt.slice(pos));
      break;
    }
    const splitAt = next + 1;
    if (splitAt > pos) {
      sections.push(diffExcerpt.slice(pos, splitAt));
    }
    pos = splitAt;
  }
  if (sections.length <= 1) {
    return utf8Clip(diffExcerpt, maxBytes) + "\n... [diff truncated at 32KB]";
  }
  const parsed = sections.map((sec, idx) => {
    const m = DIFF_GIT_HEADER_RE.exec(sec);
    const file = m ? m[2] : `section-${idx}`;
    return { idx, file, sec, priority: diffFilePriority(file), bytes: Buffer.byteLength(sec, "utf-8") };
  });
  parsed.sort((a, b) => a.priority - b.priority || a.idx - b.idx);

  const reserveForFooter = 512;
  let budget = Math.max(1024, maxBytes - reserveForFooter);
  const included: string[] = [];
  const omitted: string[] = [];

  for (const item of parsed) {
    if (item.bytes <= budget) {
      included.push(item.sec.trimEnd());
      budget -= item.bytes + 1;
    } else if (included.length === 0 && budget > 256) {
      included.push(utf8Clip(item.sec, budget).trimEnd() + `\n... [hunk truncated for ${item.file}]`);
      budget = 0;
    } else {
      omitted.push(`${item.file} (${(item.bytes / 1024).toFixed(1)}KB)`);
    }
  }
  if (omitted.length > 0) {
    included.push(`... [omitted ${omitted.length} file diff(s) beyond 32KB budget: ${omitted.slice(0, 15).join(", ")}${omitted.length > 15 ? ", ..." : ""}]`);
  }
  return included.join("\n");
}

export function buildBranchReviewPrompt(targetLabel: string, diffStat: string, diffExcerpt: string): string {
  const MAX_DIFF_BYTES = 32_768;
  const trimmedDiff = budgetBranchReviewDiff(diffExcerpt, MAX_DIFF_BYTES);

  return `[Branch-Isolated Code Review: ${targetLabel}]
Inspect the diff using clean-code, fail-fast, and security invariants.
Separate objective P0/P1/P2 findings from "Human Reviewer Callouts" (irreversible decisions, API/UX choices).
When done reviewing, tell the user they can run \`/branch-review return\` to summarize & hand off back to the pre-review node.

Diff Stat:
\`\`\`
${diffStat.trim() || "(empty)"}
\`\`\`

Diff Excerpt:
\`\`\`diff
${trimmedDiff.trim() || "(no diff content)"}
\`\`\``;
}

function unquotePorcelainPath(p: string): string {
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
    try {
      return JSON.parse(p);
    } catch {
      return p.slice(1, -1);
    }
  }
  return p;
}

export function parsePorcelainPaths(statusOut: string): string[] {
  const modified: string[] = [];
  const len = statusOut.length;
  let start = 0;
  while (start < len) {
    const nl = statusOut.indexOf("\n", start);
    const lineEnd = nl === -1 ? len : nl;
    const end = lineEnd > start && statusOut.charCodeAt(lineEnd - 1) === 0x0d ? lineEnd - 1 : lineEnd;
    if (end - start >= 4) {
      let pathPart = statusOut.slice(start + 3, end);
      const arrow = pathPart.indexOf(" -> ");
      if (arrow !== -1) pathPart = pathPart.slice(arrow + 4);
      pathPart = unquotePorcelainPath(pathPart);
      if (pathPart) modified.push(pathPart);
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return modified;
}

export function extractGitContext(cwd: string): { branch: string; sha: string; modified: string[] } {
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf-8" }).trim();
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd, encoding: "utf-8" }).trim();
    const statusOut = execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf-8" });
    return { branch, sha, modified: parsePorcelainPaths(statusOut) };
  } catch {
    return { branch: "unknown", sha: "unknown", modified: [] };
  }
}

export function buildHandoffExecutionCommand(
  targetHarness: "claude" | "agy" | "hermes",
  objective: string,
  modifiedFiles: string[] = [],
): { bin: string; args: string[] } {
  const prompt = `Resume task: ${objective}. Modified files: ${modifiedFiles.join(", ") || "none"}`;
  if (targetHarness === "claude") return { bin: "claude", args: ["-p", prompt] };
  if (targetHarness === "agy") return { bin: "agy", args: ["-p", prompt] };
  return { bin: "hermes", args: ["-p", "chief", "chat", "-q", prompt] };
}

export function shDisplayQuote(a: string): string {
  if (a !== "" && SHELL_SAFE_TOKEN_RE.test(a)) return a;
  return `'${a.replace(SINGLE_QUOTE_RE, "'\\''")}'`;
}

export function formatHandoffMarkdown(data: HandoffData, targetHarness?: "claude" | "agy" | "hermes" | "file"): string {
  let out = `# 🤝 Agent Handoff Document\n\n`;
  out += `**Objective**: ${data.objective}\n`;
  out += `**Branch**: \`${data.currentGitBranch}\` (\`${data.currentGitSha}\`)\n\n`;
  out += `### 📁 Modified Files (${data.modifiedFiles.length})\n`;
  if (data.modifiedFiles.length > 0) {
    for (const f of data.modifiedFiles) out += `- \`${f}\`\n`;
  } else {
    out += `*(clean working tree)*\n`;
  }
  out += "\n### 📋 Next Immediate Steps\n";
  if (data.nextSteps.length > 0) {
    for (const step of data.nextSteps) out += `- [ ] ${step}\n`;
  } else {
    out += `- [ ] Continue task verification and execute test suite\n`;
  }
  out += "\n";
  if (data.notes) out += `### 💡 Context & Invariant Notes\n${data.notes}\n\n`;
  if (targetHarness && targetHarness !== "file") {
    const execInfo = buildHandoffExecutionCommand(targetHarness, data.objective, data.modifiedFiles);
    out += `### 🚀 Handoff CLI Command\n\`\`\`bash\n`;
    out += `${execInfo.bin} ${execInfo.args.map(shDisplayQuote).join(" ")}\n\`\`\`\n`;
  }
  return out.trim();
}

export function getSessionsDir(): string {
  return path.join(os.homedir(), ".pi", "agent", "sessions");
}

function trimIncompleteUtf8Tail(buf: Buffer, len: number): number {
  let i = len - 1;
  while (i >= 0 && len - i <= 4 && (buf[i] & 0xc0) === 0x80) i--;
  if (i < 0 || len - i > 4) return len;
  const lead = buf[i];
  if ((lead & 0x80) === 0) return len;
  let expectedLen = 0;
  if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  return expectedLen > 0 && len - i < expectedLen ? i : len;
}

function readSessionFileBounded(fullPath: string, maxBytes = MAX_SESSION_SEARCH_BYTES): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(fullPath, SESSION_OPEN_FLAGS);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const targetCap = Math.min(st.size, maxBytes);
    if (targetCap <= 0) return "";
    const buf = Buffer.allocUnsafe(targetCap);
    let totalRead = 0;
    while (totalRead < targetCap) {
      const toRead = Math.min(SESSION_READ_CHUNK_BYTES, targetCap - totalRead);
      const bytesRead = fs.readSync(fd, buf, totalRead, toRead, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    const validEnd =
      st.size > maxBytes && totalRead === targetCap ? trimIncompleteUtf8Tail(buf, totalRead) : totalRead;
    return buf.subarray(0, validEnd).toString("utf-8");
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function searchSessionFiles(sessionsDir: string, query: string, maxResults = 10): SessionSearchResult[] {
  if (!fs.existsSync(sessionsDir)) return [];
  const results: SessionSearchResult[] = [];
  const q = query.toLowerCase();
  try {
    const entries: { relName: string; fullPath: string; mtimeMs: number }[] = [];
    for (const e of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const fullPath = path.join(sessionsDir, e.name);
      if (e.name.endsWith(".json") || e.name.endsWith(".jsonl")) {
        try {
          const st = fs.lstatSync(fullPath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          entries.push({ relName: e.name, fullPath, mtimeMs: st.mtimeMs });
        } catch {
          // skip disappearing files
        }
      } else if (!e.name.startsWith(".")) {
        try {
          const dirSt = fs.lstatSync(fullPath);
          if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) continue;
          for (const child of fs.readdirSync(fullPath, { withFileTypes: true })) {
            if (child.isSymbolicLink()) continue;
            if (!child.name.endsWith(".json") && !child.name.endsWith(".jsonl")) continue;
            const childFull = path.join(fullPath, child.name);
            try {
              const cst = fs.lstatSync(childFull);
              if (cst.isSymbolicLink() || !cst.isFile()) continue;
              entries.push({
                relName: path.join(e.name, child.name),
                fullPath: childFull,
                mtimeMs: cst.mtimeMs,
              });
            } catch {
              // skip disappearing files
            }
          }
        } catch {
          // skip unreadable subdirectories
        }
      }
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const toScan = entries.length > MAX_SEARCH_FILES ? entries.slice(0, MAX_SEARCH_FILES) : entries;
    for (const e of toScan) {
      try {
        const content = readSessionFileBounded(e.fullPath);
        if (content === null) continue;
        const lower = content.toLowerCase();
        const matchIdx = lower.indexOf(q);
        if (matchIdx !== -1) {
          const source = lower.length === content.length ? content : lower;
          const start = Math.max(0, matchIdx - 80);
          const end = Math.min(source.length, matchIdx + q.length + 120);
          const snippet = source.slice(start, end).replace(NEWLINE_RE, " ").trim();
          results.push({
            sessionFile: e.relName,
            matchedText: `...${snippet}...`,
            timestamp: new Date(e.mtimeMs).toISOString(),
          });
          if (results.length >= maxResults) break;
        }
      } catch {
        // skip unreadable
      }
    }
  } catch {
    // return partial
  }
  return results;
}

export function formatSessionSearchResults(results: SessionSearchResult[], query: string): string {
  if (results.length === 0) return `No historical sessions matched query: '${query}'.`;
  let out = `🔍 **Found ${results.length} historical session match(es) for '${query}'**:\n\n`;
  for (const r of results) {
    out += `- **Session**: \`${r.sessionFile}\`\n  \`${r.matchedText}\`\n\n`;
  }
  return out.trim();
}

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const READ_ONLY_LSP_ACTIONS = new Set([
  "diagnostics",
  "definition",
  "type_definition",
  "implementation",
  "references",
  "hover",
  "symbols",
  "status",
  "capabilities",
]);

export function isReadOnlyToolCall(toolName: string, params: unknown): boolean {
  if (READ_ONLY_TOOLS.has(toolName)) return true;
  if (toolName !== "lsp") return false;
  const action = (params as { action?: unknown } | null | undefined)?.action;
  return typeof action === "string" && READ_ONLY_LSP_ACTIONS.has(action);
}

function execFileAsync(cmd: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, encoding: "utf-8", timeout: 5000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

export function triggerTurnStartCheckpoint(cwd: string, state: SessionHubMutableState): void {
  state.checkpointInFlight = true;
  state.dirtySinceCheckpoint = false;
  const entryIdAtStart = state.currentEntryId;
  void execFileAsync("git", ["stash", "create"], cwd)
    .then((out) => {
      const hash = out.trim();
      if (hash) {
        state.lastStashHash = hash;
        if (entryIdAtStart) {
          if (state.checkpoints.has(entryIdAtStart)) {
            state.checkpoints.delete(entryIdAtStart);
          } else if (state.checkpoints.size >= MAX_STATE_CHECKPOINTS) {
            const oldest = state.checkpoints.keys().next().value;
            if (oldest !== undefined) state.checkpoints.delete(oldest);
          }
          state.checkpoints.set(entryIdAtStart, hash);
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      state.checkpointInFlight = false;
    });
}

export async function applyForkCheckpoint(ref: string, ctx: any): Promise<void> {
  if (!SAFE_GIT_SHA_RE.test(ref)) {
    ctx.ui.notify("Could not restore checkpoint: invalid checkpoint ref", "warning");
    return;
  }
  try {
    execFileSync("git", ["stash", "apply", ref], { cwd: ctx.cwd, stdio: "ignore" });
    ctx.ui.notify("Code restored to fork checkpoint", "info");
  } catch (e: any) {
    ctx.ui.notify(`Could not restore checkpoint: ${e.message}`, "warning");
  }
}

export async function runAutoRetentionPrune(ctx: any): Promise<void> {
  const { pruneSessions, resolveRetentionDays } = await import("./session-retention");
  const days = resolveRetentionDays(process.env.PI_SESSION_RETENTION_DAYS);
  if (days < 1) return;
  const result = pruneSessions(getSessionsDir(), {
    olderThanMs: days * 24 * 60 * 60 * 1000,
    apply: true,
    activeSessionFile: ctx?.sessionManager?.getSessionFile?.() || undefined,
    highWatermarkBytes: 2 * 1024 ** 3,
    lowWatermarkBytes: Math.floor(1.5 * 1024 ** 3),
    maxSessionsPerProject: 200,
  });
  if (result.targets.length > 0 && ctx?.hasUI) {
    ctx.ui.notify(
      `[sessions] auto-pruned ${result.targets.length} session(s) older than ${days}d (${(result.freedBytes / 1048576).toFixed(1)} MB). Set PI_SESSION_RETENTION_DAYS=0 to disable.`,
      "info",
    );
  }
}

export function runCheckpointCommand(args: string | undefined, ctx: any): void {
  const parts = (args || "").trim().split(WHITESPACE_SPLIT_RE);
  const name = parts[0] || `checkpoint-${Date.now()}`;
  const notes = parts.slice(1).join(" ") || undefined;
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ctx.cwd, encoding: "utf-8" }).trim();
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: ctx.cwd, encoding: "utf-8" }).trim();
    const store = loadStore(ctx.cwd);
    const cp = addCheckpoint(store, name, sha, branch, notes);
    saveStore(ctx.cwd, store);
    ctx.ui.notify(`Saved checkpoint '${cp.name}' (${cp.gitSha.slice(0, 7)})`, "info");
  } catch (e: any) {
    ctx.ui.notify(`Failed to create checkpoint: ${e.message}`, "error");
  }
}

export function runCptreeCommand(ctx: any): void {
  ctx.ui.notify(renderCheckpointTree(loadStore(ctx.cwd)), "info");
}

export function runCpRewindCommand(args: string | undefined, ctx: any): void {
  const target = (args || "").trim();
  if (!target) {
    ctx.ui.notify("Usage: /cp-rewind <checkpoint-name-or-id>", "warning");
    return;
  }
  const store = loadStore(ctx.cwd);
  const cp = findCheckpoint(store, target);
  if (!cp) {
    ctx.ui.notify(`Checkpoint '${target}' not found. Run /cptree to view available checkpoints.`, "error");
    return;
  }
  try {
    store.activeId = cp.id;
    saveStore(ctx.cwd, store);
  } catch (e: any) {
    ctx.ui.notify(`Failed to persist rewind state: ${e.message}`, "error");
    return;
  }
  ctx.ui.notify(
    `Rewound active checkpoint pointer to '${cp.name}' (${cp.gitSha.slice(0, 7)}). To restore git state: \`git reset --soft ${cp.gitSha}\``,
    "info",
  );
}

export async function runBranchReviewCommand(
  pi: any,
  args: string | undefined,
  ctx: any,
  state: SessionHubMutableState,
  branchReviewHandoffInstructions: string,
): Promise<void> {
  const arg = (args || "").trim() || "uncommitted";
  const uiCtx = ctx as unknown as {
    cwd: string;
    ui: { notify: (msg: string, level?: string) => void };
    sessionManager?: { getLeafId?: () => string | null };
    navigateTree?: (targetId: string, opts?: { summarize?: boolean; customInstructions?: string; label?: string }) => Promise<{ cancelled: boolean }>;
  };
  if (arg === "return") {
    if (!state.originLeafId) {
      ctx.ui.notify("No pre-review branch point saved. Run `/branch-review` first.", "warning");
      return;
    }
    if (typeof uiCtx.navigateTree !== "function") {
      ctx.ui.notify(`Tree navigation unavailable in this runtime (saved origin leaf: ${state.originLeafId}).`, "warning");
      return;
    }
    const target = state.originLeafId;
    const res = await uiCtx.navigateTree(target, {
      summarize: true,
      customInstructions: branchReviewHandoffInstructions,
      label: "review-handoff",
    });
    if (!res?.cancelled && state.originLeafId === target) {
      state.originLeafId = null;
    }
    ctx.ui.notify(res?.cancelled ? "Branch review return cancelled." : "Returned & handed off review summary to pre-review node.", "info");
    return;
  }
  state.originLeafId = uiCtx.sessionManager?.getLeafId?.() ?? state.originLeafId;
  let diffArgs = ["diff", "HEAD", "--"];
  let statArgs = ["diff", "--stat", "HEAD", "--"];
  if (arg.startsWith("branch:")) {
    const base = arg.slice("branch:".length).trim() || "main";
    if (
      base.startsWith("-") ||
      CONTROL_CHAR_RE.test(base) ||
      base.includes("..") ||
      base.includes("@{") ||
      !SAFE_GIT_REF_RE.test(base)
    ) {
      ctx.ui.notify(`Invalid base ref: ${base}`, "error");
      return;
    }
    diffArgs = ["diff", `${base}...HEAD`, "--"];
    statArgs = ["diff", "--stat", `${base}...HEAD`, "--"];
  }
  try {
    const diffStat = execFileSync("git", statArgs, { cwd: ctx.cwd, encoding: "utf-8" });
    const diffExcerpt = execFileSync("git", diffArgs, { cwd: ctx.cwd, encoding: "utf-8", maxBuffer: 2 * 1024 * 1024 });
    if (!diffExcerpt.trim()) {
      ctx.ui.notify(`No changes for /branch-review (${arg}).`, "info");
      return;
    }
    const prompt = buildBranchReviewPrompt(arg, diffStat, diffExcerpt);
    const sender = pi as unknown as {
      sendMessage?: (msg: { customType: string; content: string; display: boolean }, opts?: { triggerTurn?: boolean }) => void;
    };
    if (typeof sender.sendMessage === "function") {
      sender.sendMessage({ customType: "branch-review-request", content: prompt, display: true }, { triggerTurn: true });
    } else {
      ctx.ui.notify(prompt, "info");
    }
  } catch (e: any) {
    ctx.ui.notify(`Branch review failed: ${e.message}`, "error");
  }
}

export async function runUndoCommand(ctx: any, state: SessionHubMutableState): Promise<void> {
  if (!resolveGitDir(ctx.cwd)) {
    ctx.ui.notify("Not in a git repository", "warning");
    return;
  }
  if (!state.lastStashHash || !SAFE_GIT_SHA_RE.test(state.lastStashHash)) {
    ctx.ui.notify("No turn checkpoint available to restore", "warning");
    return;
  }
  if (ctx.hasUI) {
    const ok = await ctx.ui.confirm("Undo File Changes", "Restore modified files to before the last turn?");
    if (!ok) return;
  }
  try {
    try {
      execFileSync("git", ["stash", "apply", "--index", state.lastStashHash], { cwd: ctx.cwd, stdio: "ignore" });
    } catch {
      execFileSync("git", ["stash", "apply", state.lastStashHash], { cwd: ctx.cwd, stdio: "ignore" });
    }
    ctx.ui.notify("✓ Successfully restored files to previous turn checkpoint.", "info");
  } catch (e: any) {
    ctx.ui.notify(`Failed to apply checkpoint: ${e.message}`, "error");
  }
}

export function runRollbackCommand(pi: any): void {
  pi.sendUserMessage("/undo");
}

export function runHandoffExportCommand(args: string | undefined, ctx: any): void {
  const target = (args || "file").trim().toLowerCase() as any;
  const git = extractGitContext(ctx.cwd);
  const md = formatHandoffMarkdown(
    {
      objective: "Multi-agent task continuation",
      modifiedFiles: git.modified,
      currentGitBranch: git.branch,
      currentGitSha: git.sha,
      nextSteps: ["Run test suite and verify changes", "Commit validated progress"],
    },
    target,
  );
  if (target === "file") {
    const outPath = path.join(ctx.cwd, "handoff.md");
    writeFileAtomic(outPath, md);
    ctx.ui.notify(`Saved handoff report to ${outPath}`, "info");
  } else {
    ctx.ui.notify(md, "info");
  }
}

export function execSearchSessions(params: { query: string; limit?: number }) {
  const results = searchSessionFiles(getSessionsDir(), params.query, params.limit || 5);
  return {
    content: [{ type: "text" as const, text: formatSessionSearchResults(results, params.query) }],
    details: { count: results.length },
  };
}

export async function runSessionsCommand(args: string | undefined, ctx: any): Promise<void> {
  const q = (args || "").trim();
  if (!q) {
    ctx.ui.notify(
      "Usage: /sessions <search query> | /sessions prune <days> [--apply] [--all] (startup auto-prune follows PI_SESSION_RETENTION_DAYS, default 30, 0=off)",
      "warning",
    );
    return;
  }
  const qParts = q.split(WHITESPACE_SPLIT_RE);
  if (qParts[0] === "prune") {
    const parts = qParts.slice(1);
    const days = Number(parts.find((p) => DIGITS_ONLY_RE.test(p)));
    if (!Number.isFinite(days) || days < 1) {
      ctx.ui.notify("Usage: /sessions prune <days> [--apply] [--all] (default is dry-run)", "warning");
      return;
    }
    const { pruneSessions, sessionProjectDirName } = await import("./session-retention");
    const result = pruneSessions(getSessionsDir(), {
      olderThanMs: days * 24 * 60 * 60 * 1000,
      projectDir: parts.includes("--all") ? undefined : sessionProjectDirName(ctx.cwd ?? process.cwd()),
      apply: parts.includes("--apply"),
    });
    ctx.ui.notify(
      `[sessions] ${result.applied ? "removed" : "would remove"} ${result.targets.length} session(s) older than ${days}d (${(result.freedBytes / 1048576).toFixed(1)} MB). ${result.applied ? "" : "Re-run with --apply to delete."}`,
      "info",
    );
    return;
  }
  ctx.ui.notify(formatSessionSearchResults(searchSessionFiles(getSessionsDir(), q, 5), q), "info");
}

export async function runJournalCommand(args: string | undefined, ctx: any): Promise<void> {
  const action = (args || "").trim().toLowerCase();
  const journal = await ensureSessionJournal(ctx);
  if (action === "clear") {
    journal.clear();
    ctx.ui?.notify("Session tool journal cleared.", "info");
    return;
  }
  const status = journal.getStatus();
  ctx.ui?.notify(
    [
      `Idempotent Tool Journal Status (recording=${process.env.PI_SESSION_JOURNAL === "1" ? "ON" : "OFF (opt-in via PI_SESSION_JOURNAL=1)"}):`,
      `• Journal File: ${journal.getFilePath()}`,
      `• Total Entries: ${status.totalEntries}`,
      `• Unique Tool Invocations: ${status.uniqueKeys}`,
      `• Completed: ${status.completed}`,
      `• Pending / In-Flight: ${status.pending}`,
      `• Failed: ${status.failed}`,
    ].join("\n"),
    "info",
  );
}

const journals = new Map<string, SessionJournal>();
const prunedDirs = new Set<string>();
let journalCorePromise: Promise<typeof import("./session-journal-core")> | undefined;
const loadJournalCore = () => (journalCorePromise ??= import("./session-journal-core"));

function sanitizeSessionId(raw: unknown): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed && SAFE_SESSION_ID_RE.test(trimmed) && !trimmed.includes("..") && trimmed !== ".") {
    return trimmed;
  }
  if (!trimmed) return "default";
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/\.{2,}/g, "_")
    .slice(0, 128);
  return cleaned && cleaned !== "." && SAFE_SESSION_ID_RE.test(cleaned) ? cleaned : "default";
}

const getSessionId = (ctx: any): string =>
  sanitizeSessionId(ctx?.sessionManager?.getSessionId?.() || ctx?.sessionId || "default");

export async function ensureSessionJournal(ctx: any): Promise<SessionJournal> {
  const sessionId = getSessionId(ctx);
  let journal = journals.get(sessionId);
  if (journal) {
    journals.delete(sessionId);
    journals.set(sessionId, journal);
    return journal;
  }
  const { pruneJournalDir, SessionJournal: JournalCtor } = await loadJournalCore();
  const journalDir = path.resolve(os.homedir(), ".pi", "agent", "journals");
  const journalFile = path.resolve(journalDir, `${sessionId}.jsonl`);
  if (path.dirname(journalFile) !== journalDir) {
    throw new Error(`Invalid journal path for sessionId: ${sessionId}`);
  }
  if (!prunedDirs.has(journalDir)) {
    prunedDirs.add(journalDir);
    pruneJournalDir(journalDir, { keep: [path.basename(journalFile)] });
  }
  journal = new JournalCtor(journalFile);
  while (journals.size >= MAX_CACHED_JOURNALS) {
    const oldest = journals.keys().next().value;
    if (oldest === undefined) break;
    journals.delete(oldest);
  }
  journals.set(sessionId, journal);
  return journal;
}

export async function recordToolJournalResult(event: any, ctx: any): Promise<void> {
  const toolName = event.toolName;
  const params = event.input || event.params;
  const cwd = ctx?.cwd || process.cwd();
  const [{ computeIdempotencyKey }, journal] = await Promise.all([loadJournalCore(), ensureSessionJournal(ctx)]);
  const key = computeIdempotencyKey(toolName, params, cwd);
  const isError = Boolean(event.isError || event.error);
  const exitCode = event.details?.exitCode ?? event.exitCode ?? (isError ? 1 : 0);
  if (isError) {
    const errorMsg = String(event.error || event.content?.[0]?.text || event.result || "Tool execution failed");
    journal.recordFailure(key, errorMsg, exitCode, { toolName, params, cwd, sessionId: getSessionId(ctx) });
  } else {
    const result = event.result ?? event.content ?? event.output ?? event;
    journal.recordCompletion(key, result, exitCode, { toolName, params, cwd, sessionId: getSessionId(ctx) });
  }
}
