/**
 * Mission / evolution / trail bridges for SoL-Pi.
 *
 * SoL-Pi is written against upstream (NVlabs/SoL-Pi), which knows nothing about
 * this repository's surrounding systems. These helpers connect its plan,
 * compaction and failure observations to them without importing runtime state:
 *
 * - Mission: a swarm mission writes `@fix_plan.md` at the mission worktree root
 *   and declares it the authoritative progress state (ConstraintRot mitigation,
 *   arXiv:2606.22528). A compact, deterministic snapshot is injected into the
 *   request system prompt, the boundary-compaction guidance and the
 *   post-compaction resume reminder, so a long mission survives summarization.
 * - Harness²: the offline pipeline (`agent/scripts/evolve/harness2-offline.py`)
 *   clusters failure traces with `{signature, task, target, message?, manifest?}`. SoL-Pi
 *   already observes deterministic validator failures; recording them in the
 *   pipeline's input shape closes the runtime -> self-evolution loop.
 * - Trail: `.trail/learnings/*.md` records what past sessions decided. Pi has
 *   no automatic SessionStart hook for it, so the compaction path carries a
 *   bounded reminder to consult it (`trail ask`) and to run `trail check`
 *   before committing.
 *
 * Everything here is pure or fs-only, bounded, and never throws to the caller:
 * a missing/unreadable file simply disables its bridge.
 */
import { createHash } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { hasUnsafeHarnessChar } from "./continual-harness-core";

// ---------------------------------------------------------------------------
// Prompt data sanitization & bounded no-follow I/O helpers
// ---------------------------------------------------------------------------

/** Linear-time ANSI CSI, OSC, DCS/SOS/PM/APC, and 2-byte ESC sequence matcher. */
const ANSI_ESCAPE_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x07\x1b]*(?:\x1b\\|\x07)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/gu;

/** Invisible Unicode Tags (U+E0000..U+E007F), zero-width/formatters, and BiDi overrides/isolates. */
const INVISIBLE_UNICODE_RE =
  /[\u{E0000}-\u{E007F}\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu;

const CTRL_KEEP_NEWLINES_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/gu;
const LINE_BREAK_OR_TAB_RE = /[\t\r\n\u2028\u2029]+/gu;

/**
 * Strip invisible Unicode Tags, zero-width/formatter codepoints, BiDi overrides,
 * ANSI CSI/OSC/DCS escapes, and control characters from untrusted file data
 * before prompt injection, leaving normal ASCII/UTF-8 text untouched.
 */
export function sanitizePromptData(text: string, opts?: { preserveNewlines?: boolean }): string {
  if (!text) return "";
  let out = text
    .replace(ANSI_ESCAPE_RE, "")
    .replace(INVISIBLE_UNICODE_RE, "")
    .replace(CTRL_KEEP_NEWLINES_RE, "");
  if (!opts?.preserveNewlines) {
    out = out.replace(LINE_BREAK_OR_TAB_RE, " ");
  }
  return out;
}

function decodeUtf8PrefixSafe(buf: Buffer): string {
  if (buf.length === 0) return "";
  let end = buf.length;
  // Drop any trailing incomplete multi-byte UTF-8 sequence when sliced at a byte cap.
  let cont = 0;
  while (end > 0 && cont < 4 && (buf[end - 1] & 0xc0) === 0x80) {
    end--;
    cont++;
  }
  if (end > 0 && cont < 4) {
    const lead = buf[end - 1];
    const expected =
      (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (cont + 1 < expected) end--;
    else end += cont;
  } else {
    end = buf.length;
  }
  return buf.subarray(0, end).toString("utf8");
}

async function readHandleBounded(fh: fs.FileHandle, maxBytes: number): Promise<Buffer> {
  if (maxBytes <= 0) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < maxBytes) {
    const want = Math.min(8192, maxBytes - total);
    const buf = Buffer.allocUnsafe(want);
    const { bytesRead } = await fh.read(buf, 0, want, null);
    if (bytesRead <= 0) break;
    chunks.push(bytesRead === want ? buf : buf.subarray(0, bytesRead));
    total += bytesRead;
  }
  return total === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

async function openRegularFileNoFollow(
  filePath: string,
): Promise<{ status: "ok"; fh: fs.FileHandle; stat: Stats } | { status: "enoent" } | { status: "unsafe" }> {
  let lst: Stats;
  try {
    lst = await fs.lstat(filePath);
  } catch (err: any) {
    return err?.code === "ENOENT" ? { status: "enoent" } : { status: "unsafe" };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return { status: "unsafe" };
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(filePath, flags);
  } catch (err: any) {
    return err?.code === "ENOENT" ? { status: "enoent" } : { status: "unsafe" };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      await fh.close().catch(() => {});
      return { status: "unsafe" };
    }
    return { status: "ok", fh, stat: st };
  } catch {
    await fh.close().catch(() => {});
    return { status: "unsafe" };
  }
}

// ---------------------------------------------------------------------------
// @fix_plan.md (swarm mission state)
// ---------------------------------------------------------------------------

const MAX_FIX_PLAN_LINES = 4000;
const MAX_MISSION_ITEMS = 5;
const MAX_GOAL_CHARS = 240;
const MAX_SNAPSHOT_GOAL_CHARS = 220;
const MAX_SNAPSHOT_IDS = 8;
const MAX_SNAPSHOT_CHARS = 600;
const MAX_TRAIL_DIR_ENTRIES = 512;
const MAX_TRAIL_TITLE_BYTES = 4096;
export const MAX_MISSION_CACHE_ENTRIES = 32;

export interface MissionSnapshot {
  /** Absolute path of the @fix_plan.md that produced this snapshot. */
  path: string;
  slug: string;
  goal: string;
  scale: string;
  definitionOfDone: { total: number; done: number; remaining: string[] };
  tasks: {
    total: number;
    done: number;
    inProgress: number;
    blocked: number;
    pending: number;
    /** Task ids that are not done yet (at most MAX_MISSION_ITEMS). */
    next: string[];
    blockedIds: string[];
  };
  /** Every task done and every DoD item checked: the mission is ready for the GATE. */
  gateReady: boolean;
}

export interface MissionCacheEntry {
  mtimeMs: number;
  size: number;
  ino?: number;
  snapshot: MissionSnapshot | null;
}

export interface MissionDetectOptions {
  maxBytes?: number;
  cache?: Map<string, MissionCacheEntry>;
}

const CHECKBOX_RE = /^\s*[-*]\s*\[([ xX])\]\s+(.+?)\s*$/u;
const HEADING_RE = /^##\s+(.+?)\s*$/u;

function checklistItems(lines: readonly string[]): { total: number; done: number; remaining: string[] } {
  let total = 0;
  let done = 0;
  const remaining: string[] = [];
  for (const line of lines) {
    const m = CHECKBOX_RE.exec(line);
    if (!m) continue;
    total++;
    if (m[1] !== " ") done++;
    else if (remaining.length < MAX_MISSION_ITEMS) remaining.push(sanitizePromptData(m[2]).trim().slice(0, 160));
  }
  return { total, done, remaining };
}

type TaskStatus = "done" | "in_progress" | "blocked" | "pending";

function taskStatus(cell: string): TaskStatus {
  const s = cell.toLowerCase().replace(/[`*]/g, "").trim();
  if (/blocked|escalat/.test(s)) return "blocked";
  if (/^(done|completed|merged|closed)\b/.test(s)) return "done";
  if (/in.?progress|running|active|doing|wip/.test(s)) return "in_progress";
  return "pending";
}

function parseTaskTable(lines: readonly string[]): MissionSnapshot["tasks"] {
  const out: MissionSnapshot["tasks"] = {
    total: 0,
    done: 0,
    inProgress: 0,
    blocked: 0,
    pending: 0,
    next: [],
    blockedIds: [],
  };
  let idCol = 0;
  let statusCol = -1;
  let header: string[] | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cells = trimmed
      .replace(/^\|/u, "")
      .replace(/\|$/u, "")
      .split("|")
      .map((c) => c.trim());
    if (cells.every((c) => /^:?-{3,}:?$/u.test(c))) continue; // separator row
    if (!header) {
      header = cells.map((c) => c.toLowerCase());
      idCol = Math.max(0, header.findIndex((c) => /task.?id|id/u.test(c)));
      statusCol = header.findIndex((c) => /status|state/u.test(c));
      continue;
    }
    if (cells.length < 2 || (statusCol >= 0 && statusCol >= cells.length)) continue;
    const id = sanitizePromptData(cells[idCol] || `task-${out.total + 1}`).trim() || `task-${out.total + 1}`;
    const status = taskStatus(statusCol >= 0 ? cells[statusCol] : cells[cells.length - 1]);
    out.total++;
    if (status === "done") out.done++;
    else {
      if (status === "in_progress") out.inProgress++;
      else if (status === "blocked") out.blocked++;
      else out.pending++;
      if (out.next.length < MAX_MISSION_ITEMS) out.next.push(id.slice(0, 40));
      if (status === "blocked" && out.blockedIds.length < MAX_MISSION_ITEMS) out.blockedIds.push(id.slice(0, 40));
    }
  }
  return out;
}

export function parseFixPlan(text: string, file = ""): MissionSnapshot | null {
  if (!text) return null;
  const cleanText = sanitizePromptData(text, { preserveNewlines: true });
  const lines = cleanText.split(/\r?\n/u).slice(0, MAX_FIX_PLAN_LINES);
  const head = lines.slice(0, 40).join("\n");
  if (!/@fix_plan\.md/u.test(head) && !/^\s*-\s*goal:/mu.test(cleanText) && !/^##\s+Tasks\s*$/mu.test(cleanText)) {
    return null;
  }

  const slugMatch = /^#\s+@fix_plan\.md\s*[—–-]\s*mission:\s*(\S+)/mu.exec(head) ?? /mission:\s*(\S+)/u.exec(head);
  const goalMatch = /^\s*-\s*goal:\s*(.+?)\s*$/mu.exec(cleanText);
  const scaleMatch = /^\s*-\s*scale:\s*([A-Za-z]+)/mu.exec(cleanText);

  const dodLines: string[] = [];
  const taskLines: string[] = [];
  let section: "dod" | "tasks" | "other" = "other";
  for (const line of lines) {
    const h = HEADING_RE.exec(line);
    if (h) {
      const name = h[1].toLowerCase();
      section = name.includes("definition of done") ? "dod" : name.includes("tasks") ? "tasks" : "other";
      continue;
    }
    if (section === "dod") dodLines.push(line);
    else if (section === "tasks") taskLines.push(line);
  }

  const definitionOfDone = checklistItems(dodLines);
  const tasks = parseTaskTable(taskLines);
  const rawSlug = slugMatch?.[1] ?? (file ? path.basename(path.dirname(file)) : "");
  const slug = sanitizePromptData(rawSlug).trim().slice(0, 80);
  const goal = sanitizePromptData(goalMatch?.[1] ?? "").trim().slice(0, MAX_GOAL_CHARS);
  const gateReady =
    definitionOfDone.total > 0 &&
    definitionOfDone.done === definitionOfDone.total &&
    tasks.total > 0 &&
    tasks.done === tasks.total;

  return {
    path: file,
    slug,
    goal,
    scale: sanitizePromptData(scaleMatch?.[1] ?? "").trim().toLowerCase().slice(0, 24),
    definitionOfDone,
    tasks,
    gateReady,
  };
}

function putMissionCache(cache: Map<string, MissionCacheEntry>, key: string, entry: MissionCacheEntry): void {
  cache.delete(key);
  while (cache.size >= MAX_MISSION_CACHE_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  cache.set(key, entry);
}

/** Walk up to 4 levels from `cwd` looking for the mission's @fix_plan.md. */
export async function detectMission(cwd: string, opts: MissionDetectOptions = {}): Promise<MissionSnapshot | null> {
  const maxBytes = opts.maxBytes ?? 262144;
  let dir = path.resolve(cwd);
  for (let level = 0; level < 4; level++) {
    const candidate = path.join(dir, "@fix_plan.md");
    const opened = await openRegularFileNoFollow(candidate);
    if (opened.status === "unsafe") {
      opts.cache?.delete(candidate);
      return null;
    }
    if (opened.status === "ok") {
      const { fh, stat } = opened;
      try {
        if (stat.size > maxBytes) {
          opts.cache?.delete(candidate);
          return null;
        }
        const cached = opts.cache?.get(candidate);
        if (
          cached &&
          cached.mtimeMs === stat.mtimeMs &&
          cached.size === stat.size &&
          (cached.ino === undefined || cached.ino === stat.ino)
        ) {
          if (opts.cache) putMissionCache(opts.cache, candidate, cached);
          return cached.snapshot;
        }
        const buf = await readHandleBounded(fh, maxBytes + 1).catch(() => null);
        if (!buf || buf.length > maxBytes) {
          opts.cache?.delete(candidate);
          return null;
        }
        const snapshot = parseFixPlan(buf.toString("utf8"), candidate);
        if (opts.cache) {
          putMissionCache(opts.cache, candidate, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            ino: stat.ino,
            snapshot,
          });
        }
        return snapshot;
      } finally {
        await fh.close().catch(() => {});
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Walk up to the nearest `.git` (a directory or a worktree's file) or `@fix_plan.md`. */
export async function findRepoRoot(startDir: string): Promise<string> {
  const start = path.resolve(startDir);
  let dir = start;
  for (let level = 0; level < 8; level++) {
    if ((await fs.stat(path.join(dir, ".git")).catch(() => null)) !== null) return dir;
    if ((await fs.stat(path.join(dir, "@fix_plan.md")).catch(() => null)) !== null) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

function truncateEllipsis(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 3)}...`;
}

function formatSnapshotIdList(
  ids: readonly string[],
  label: "blocked" | "next",
  budgetChars: number,
): string {
  if (ids.length === 0) return "";
  const shown = ids.slice(0, MAX_SNAPSHOT_IDS);
  let extra = ids.length - shown.length;
  const prefix = ` (${label}: `;
  const suffixBase = () => (extra > 0 ? `...+${extra})` : ")");
  const maxBody = Math.max(0, budgetChars - prefix.length - suffixBase().length);
  const perIdBudget = Math.min(40, Math.max(8, Math.floor((maxBody - Math.max(0, shown.length - 1) * 2) / shown.length)));
  let formatted = shown.map((id) => truncateEllipsis(sanitizePromptData(id).trim(), perIdBudget));
  while (formatted.length > 1 && formatted.join(", ").length > Math.max(0, budgetChars - prefix.length - (extra > 0 ? `...+${extra})`.length : 1))) {
    formatted.pop();
    extra++;
  }
  const extraText = extra > 0 ? `...+${extra}` : "";
  const candidate = `${prefix}${formatted.join(", ")}${extraText})`;
  if (candidate.length <= budgetChars) return candidate;
  const avail = Math.max(0, budgetChars - prefix.length - extraText.length - 1);
  return `${prefix}${truncateEllipsis(formatted.join(", "), avail)}${extraText})`;
}

/** One-to-three-line mission summary, bounded to ~600 chars by construction. */
export function formatMissionSnapshot(m: MissionSnapshot): string {
  const dod = `${m.definitionOfDone.done}/${m.definitionOfDone.total}`;
  const t = m.tasks;
  const counts = `${t.done}/${t.total} done, ${t.inProgress} in progress, ${t.blocked} blocked, ${t.pending} pending`;
  const cleanSlug = sanitizePromptData(m.slug).trim();
  const cleanScale = sanitizePromptData(m.scale).trim();
  const cleanGoal = sanitizePromptData(m.goal).trim();
  const slug = truncateEllipsis(cleanSlug || "(unnamed)", 60);
  const scale = cleanScale ? ` (${truncateEllipsis(cleanScale, 20)})` : "";
  const goal = truncateEllipsis(cleanGoal || "(goal not stated)", MAX_SNAPSHOT_GOAL_CHARS);
  const line1 = `Mission "${slug}"${scale}: ${goal}`;
  const line2Base = `DoD ${dod}; tasks ${counts}`;
  const listBudget = Math.max(24, MAX_SNAPSHOT_CHARS - line1.length - 1 - line2Base.length);
  const idList =
    t.blockedIds.length > 0
      ? formatSnapshotIdList(t.blockedIds, "blocked", listBudget)
      : t.next.length > 0
        ? formatSnapshotIdList(t.next, "next", listBudget)
        : "";
  const out = `${line1}\n${line2Base}${idList}`;
  return out.length <= MAX_SNAPSHOT_CHARS ? out : truncateEllipsis(out, MAX_SNAPSHOT_CHARS);
}

/** Guidance appended to the boundary-compaction instructions. */
export function missionCompactionGuidance(m: MissionSnapshot | null): string {
  if (!m) return "";
  const lines = [
    "Mission progress (@fix_plan.md is authoritative; never rebuild it from this summary):",
    formatMissionSnapshot(m),
    "Re-read @fix_plan.md after this compaction before deciding the next step.",
  ];
  if (m.gateReady) {
    lines.push(
      "All Definition-of-Done items and tasks are complete: proceed to the adversarial review / GATE (run verify.sh) and request human approval.",
    );
  }
  return lines.join("\n");
}

/** Line appended to the post-compaction resume reminder, bounded to MAX_SNAPSHOT_CHARS. */
export function missionResumeReminder(m: MissionSnapshot | null): string {
  if (!m) return "";
  const dod = `${m.definitionOfDone.done}/${m.definitionOfDone.total}`;
  const tasks = `${m.tasks.done}/${m.tasks.total}`;
  const name = truncateEllipsis(sanitizePromptData(m.slug).trim() || "(unnamed)", 60);
  let out: string;
  if (m.gateReady) {
    out = `Mission "${name}" is gate-ready (DoD ${dod}, tasks ${tasks}): run verify.sh and \`trail check\`, then request human approval at the GATE.`;
  } else if (m.tasks.blocked > 0) {
    const cleanBlocked = m.tasks.blockedIds.map((id) => sanitizePromptData(id).trim()).filter(Boolean);
    const prefix = `Mission "${name}" has ${m.tasks.blocked} blocked task(s)`;
    const suffix = ` (DoD ${dod}, tasks ${tasks}); escalate to the human before continuing.`;
    if (cleanBlocked.length > 0) {
      const idsBudget = Math.max(0, MAX_SNAPSHOT_CHARS - prefix.length - suffix.length - 2);
      const joined = cleanBlocked.join(", ");
      const idPart =
        joined.length <= idsBudget
          ? `: ${joined}`
          : idsBudget >= 8
            ? `: ${truncateEllipsis(joined, idsBudget)}`
            : "";
      out = `${prefix}${idPart}${suffix}`;
    } else {
      out = `${prefix}${suffix}`;
    }
  } else {
    out = `Mission "${name}": DoD ${dod}, tasks ${tasks} done. Re-read @fix_plan.md for the authoritative task list before continuing.`;
  }
  return out.length <= MAX_SNAPSHOT_CHARS ? out : truncateEllipsis(out, MAX_SNAPSHOT_CHARS);
}

// ---------------------------------------------------------------------------
// Trail learnings
// ---------------------------------------------------------------------------

export interface TrailLearning {
  file: string;
  title: string;
  mtimeMs: number;
}

export interface TrailIndex {
  count: number;
  /** Up to `limit` newest learnings; entries without a title are omitted. */
  newest: TrailLearning[];
}

export function compareTrailEntries(
  a: Pick<TrailLearning, "file" | "mtimeMs">,
  b: Pick<TrailLearning, "file" | "mtimeMs">,
): number {
  return b.mtimeMs - a.mtimeMs || (a.file < b.file ? 1 : a.file > b.file ? -1 : 0);
}

export async function readTrailIndex(repoRoot: string, limit = 5): Promise<TrailIndex> {
  if (!Number.isFinite(limit) || limit <= 0) return { count: 0, newest: [] };
  const cap = Math.floor(limit);
  if (cap <= 0) return { count: 0, newest: [] };

  // Refuse symlinked .trail / .trail/learnings targets only (allow symlinked ancestors above repoRoot).
  const trailDir = path.join(repoRoot, ".trail");
  const trailLst = await fs.lstat(trailDir).catch(() => null);
  if (!trailLst || trailLst.isSymbolicLink() || !trailLst.isDirectory()) return { count: 0, newest: [] };
  const dir = path.join(trailDir, "learnings");
  const dirLst = await fs.lstat(dir).catch(() => null);
  if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) return { count: 0, newest: [] };

  const rawNames = await fs.readdir(dir).catch(() => [] as string[]);
  const mdNames = rawNames
    .filter((name) => name.endsWith(".md"))
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
    .slice(0, MAX_TRAIL_DIR_ENTRIES);

  const entries: TrailLearning[] = [];
  for (const name of mdNames) {
    const stat = await fs.lstat(path.join(dir, name)).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    entries.push({ file: name, title: "", mtimeMs: stat.mtimeMs });
  }
  entries.sort(compareTrailEntries);
  const top = entries.slice(0, cap);
  await Promise.all(
    top.map(async (entry) => {
      const opened = await openRegularFileNoFollow(path.join(dir, entry.file));
      if (opened.status !== "ok") return;
      try {
        const buf = await readHandleBounded(opened.fh, MAX_TRAIL_TITLE_BYTES).catch(() => Buffer.alloc(0));
        const text = sanitizePromptData(decodeUtf8PrefixSafe(buf), { preserveNewlines: true });
        const title = text.split(/\r?\n/u).find((line) => line.startsWith("# "));
        entry.title = sanitizePromptData((title ?? "").slice(2)).trim().slice(0, 120);
      } finally {
        await opened.fh.close().catch(() => {});
      }
    }),
  );
  return { count: entries.length, newest: top.filter((e) => e.title) };
}

/** Trail reminder for compaction guidance (empty when the repo has no learnings), bounded to MAX_SNAPSHOT_CHARS. */
export function trailCompactionHint(index: TrailIndex | undefined): string {
  if (!index || index.count === 0) return "";
  const rawTitle = index.newest[0]?.title ? sanitizePromptData(index.newest[0].title).trim() : "";
  const newestTitle = rawTitle ? truncateEllipsis(rawTitle, 120) : "";
  const newest = newestTitle ? ` (newest: ${newestTitle})` : "";
  const out =
    `Trail: ${index.count} learnings in this repo${newest}. ` +
    'After this compaction, run `trail ask "<current goal>" --source` before re-exploring, and `trail check` before committing or opening a PR.';
  return out.length <= MAX_SNAPSHOT_CHARS ? out : truncateEllipsis(out, MAX_SNAPSHOT_CHARS);
}

// ---------------------------------------------------------------------------
// Harness² traces
// ---------------------------------------------------------------------------

export interface EvolutionTrace {
  signature: string;
  task: string;
  target: string;
  message?: string;
  /**
   * AHE-style edited-file list (path-only subset of arXiv:2604.25850): the
   * repo-relative files edited through tracked Action Fusion edit/write calls
   * before the failure (bounded sample), so the offline pipeline can attribute
   * a root cause to a change set instead of one target file.
   */
  manifest?: string[];
}

export interface AppendEvolutionTraceOptions {
  rotate?: boolean;
}

export const MAX_TRACE_MANIFEST = 32;
export const MAX_TRACE_PATH_CHARS = 300;

/** harness2-offline.py check_target allowlist; anything else makes the whole traces file fail closed. */
const TRACE_TARGET_RE = /^[A-Za-z0-9._/@+-]+$/u;

export function isValidTraceTarget(target: string): boolean {
  if (!target || target.includes("\\") || target.includes("\x00")) return false;
  if (path.posix.isAbsolute(target)) return false;
  const normalized = path.posix.normalize(target);
  if (normalized !== target) return false;
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return false;
  return TRACE_TARGET_RE.test(normalized);
}

/** Drop over-long/invalid entries, deduplicate, sort, then cap, so selection never depends on encounter order. */
function normalizeManifestPaths(paths: Iterable<string>, max: number): string[] {
  if (!Number.isFinite(max) || max <= 0) return [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (typeof p === "string" && p.length <= MAX_TRACE_PATH_CHARS && isValidTraceTarget(p)) seen.add(p);
  }
  return [...seen].sort().slice(0, max);
}

/**
 * Reduce edited-file paths to a deterministic, bounded change manifest.
 * Entries that are not repo-relative valid targets are dropped (tracing is
 * advisory), duplicates collapse, and the result is sorted before capping.
 */
export function sanitizeTraceManifest(root: string, paths: Iterable<string>, max = MAX_TRACE_MANIFEST): string[] {
  const resolvedRoot = path.resolve(root);
  const rels: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== "string" || !raw) continue;
    const abs = path.isAbsolute(raw) ? raw : path.resolve(resolvedRoot, raw);
    const rel = path.relative(resolvedRoot, abs).split(path.sep).join("/");
    if (!rel || rel === ".." || rel.startsWith("../") || rel.length > MAX_TRACE_PATH_CHARS || !isValidTraceTarget(rel)) continue;
    rels.push(rel);
  }
  return normalizeManifestPaths(rels, max);
}

/** Strict-mode safe: replace every code point harness2's has_unsafe rejects in signature/task/target. */
export function sanitizeTraceText(value: string, max: number): string {
  let out = "";
  for (const ch of value) out += hasUnsafeHarnessChar(ch) ? " " : ch;
  return out
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, max)
    .trim();
}

function firstNonEmptyLine(text: string): string {
  const stripped = text.replace(ANSI_ESCAPE_RE, "");
  for (const raw of stripped.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line) return line;
  }
  return "";
}

/**
 * Stable root-cause signature for Harness² clustering: the first error line with
 * UUIDs, digests, Windows/POSIX paths, and numbers normalized, so the same failure
 * clusters across runs and machines while unrelated failures stay apart.
 */
export function normalizeFailureSignature(kind: string, output: string, fallback = "failed"): string {
  const line = firstNonEmptyLine(output).toLowerCase();
  const normalized = line
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gu, "<uuid>")
    .replace(/\b[0-9a-f]{8,}\b/gu, "<hash>")
    .replace(/(?:(?<![a-z0-9_])[a-z]:[\\/]|\\\\[\w.-]+\\)(?:[^\s\\/:*?"<>|]+[\\/])*[^\s\\/:*?"<>|]+/gu, "<path>")
    .replace(/(?:\/[\w.@+-]+){2,}/gu, "<path>")
    .replace(/\d+/gu, "#")
    .replace(/\s+/gu, " ")
    .trim();
  const composed = `${kind}:${normalized || fallback}`.replace(/\d+/gu, "#");
  return sanitizeTraceText(composed, 200) || sanitizeTraceText(`${kind}:${fallback}`, 200);
}

/** Per-repo trace file shared by every session of this checkout. */
export function evolutionTracePath(repoRoot: string, home: string = os.homedir()): string {
  const base = path.basename(repoRoot).replace(/[^A-Za-z0-9._-]/gu, "-") || "repo";
  const digest = createHash("sha256").update(path.resolve(repoRoot)).digest("hex").slice(0, 12);
  return path.join(home, ".claude", "session-data", "swarm", "evolve-traces", `${base}-${digest}.jsonl`);
}

async function writeFullHandle(fh: fs.FileHandle, buf: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await fh.write(buf, offset, buf.length - offset);
    if (bytesWritten <= 0) throw new Error("short write");
    offset += bytesWritten;
  }
}

/**
 * Append one JSONL record with `0o700`/`0o600` + `O_NOFOLLOW` single-fd `fstat`
 * verification; returns `false` when the cap is reached (unless opt-in
 * `opts.rotate` is true) or when the write fails (never throws).
 */
export async function appendEvolutionTrace(
  file: string,
  trace: EvolutionTrace,
  maxBytes: number,
  opts: AppendEvolutionTraceOptions = {},
): Promise<boolean> {
  try {
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) return false;
    const manifest = Array.isArray(trace.manifest) ? normalizeManifestPaths(trace.manifest, MAX_TRACE_MANIFEST) : [];
    const record: EvolutionTrace = {
      signature: trace.signature,
      task: trace.task,
      target: trace.target,
      ...(trace.message ? { message: trace.message } : {}),
      ...(manifest.length > 0 ? { manifest } : {}),
    };
    const payloadBuf = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    const bytes = payloadBuf.length;
    if (bytes > maxBytes) return false;

    const dir = path.dirname(file);
    const dirBefore = await fs.lstat(dir).catch(() => null);
    if (dirBefore && (dirBefore.isSymbolicLink() || !dirBefore.isDirectory())) return false;
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const dirAfter = await fs.lstat(dir).catch(() => null);
    if (!dirAfter || dirAfter.isSymbolicLink() || !dirAfter.isDirectory()) return false;
    await fs.chmod(dir, 0o700).catch(() => {});

    const openFlags =
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0);

    const tryAppend = async (allowRotate: boolean): Promise<boolean> => {
      const lst = await fs.lstat(file).catch(() => null);
      if (lst && (lst.isSymbolicLink() || !lst.isFile())) return false;
      const fh = await fs.open(file, openFlags, 0o600);
      let needRotate = false;
      try {
        const st = await fh.stat();
        if (!st.isFile()) return false;
        await fh.chmod(0o600).catch(() => {});
        if (st.size + bytes > maxBytes) {
          if (!allowRotate) return false;
          needRotate = true;
        } else {
          await writeFullHandle(fh, payloadBuf);
          return true;
        }
      } finally {
        await fh.close().catch(() => {});
      }
      if (!needRotate) return false;
      const backup = `${file}.1`;
      const backupLst = await fs.lstat(backup).catch(() => null);
      if (backupLst && (backupLst.isSymbolicLink() || !backupLst.isFile())) return false;
      await fs.rename(file, backup);
      return tryAppend(false);
    };

    return await tryAppend(Boolean(opts.rotate));
  } catch {
    return false;
  }
}
