/**
 * Mission (@fix_plan.md), CONTEXT.md, .pi/grill-session.json, Trail, and Harness² bridges for SoL-Pi.
 * Pure or fs-only, bounded, O_NOFOLLOW|O_NONBLOCK safe, and never throws to callers.
 */
import { createHash } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { hasUnsafeHarnessChar } from "./continual-harness-core";

const ANSI_ESCAPE_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x07\x1b]*(?:\x1b\\|\x07)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/gu;
const INVISIBLE_UNICODE_RE =
  /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const CTRL_KEEP_NEWLINES_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/gu;
const LINE_BREAK_OR_TAB_RE = /[\t\r\n\u2028\u2029]+/gu;

export function sanitizePromptData(text: string, opts?: { preserveNewlines?: boolean }): string {
  if (!text) return "";
  let out = text.replace(ANSI_ESCAPE_RE, "").replace(INVISIBLE_UNICODE_RE, "").replace(CTRL_KEEP_NEWLINES_RE, "");
  if (!opts?.preserveNewlines) out = out.replace(LINE_BREAK_OR_TAB_RE, " ");
  return out;
}

function sha16(value: unknown): string {
  return createHash("sha256").update(canonicalStringify(value)).digest("hex").slice(0, 16);
}

function cleanStr(text: string): string {
  return sanitizePromptData(text).trim();
}

function cleanNfc(text: string, maxChars: number): string {
  return sanitizePromptData(text).normalize("NFC").trim().slice(0, maxChars);
}

function decodeUtf8PrefixSafe(buf: Buffer): string {
  if (buf.length === 0) return "";
  let end = buf.length;
  let cont = 0;
  while (end > 0 && cont < 4 && (buf[end - 1] & 0xc0) === 0x80) {
    end--;
    cont++;
  }
  if (end > 0 && cont < 4) {
    const l = buf[end - 1];
    const exp = (l & 0x80) === 0 ? 1 : (l & 0xe0) === 0xc0 ? 2 : (l & 0xf0) === 0xe0 ? 3 : (l & 0xf8) === 0xf0 ? 4 : 1;
    end = cont + 1 < exp ? end - 1 : end + cont;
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

const O_CLOEXEC = (fsConstants as Record<string, number>).O_CLOEXEC ?? 0;

async function openRegularFileNoFollow(
  filePath: string,
): Promise<{ status: "ok"; fh: fs.FileHandle; stat: Stats } | { status: "enoent" } | { status: "unsafe" }> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0) | O_CLOEXEC;
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(filePath, flags);
  } catch (err: any) {
    return err?.code === "ENOENT" ? { status: "enoent" } : { status: "unsafe" };
  }
  try {
    const st = await fh.stat();
    if (st.isFile()) return { status: "ok", fh, stat: st };
  } catch {
    // closed below
  }
  await fh.close().catch(() => {});
  return { status: "unsafe" };
}

async function verifySafeSubdirNoFollow(parentDir: string, subdirName: string): Promise<"ok" | "enoent" | "unsafe"> {
  const subPath = path.join(parentDir, subdirName);
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_DIRECTORY ?? 0) |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0) |
    O_CLOEXEC;
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(subPath, flags);
  } catch (err: any) {
    return err?.code === "ENOENT" ? "enoent" : "unsafe";
  }
  try {
    const st = await fh.stat();
    if (!st.isDirectory()) return "unsafe";
    const lst = await fs.lstat(subPath).catch(() => null);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory() || lst.ino !== st.ino || lst.dev !== st.dev) return "unsafe";
    const [rp, rs] = await Promise.all([fs.realpath(parentDir).catch(() => null), fs.realpath(subPath).catch(() => null)]);
    return rp && rs && rs === path.join(rp, subdirName) ? "ok" : "unsafe";
  } catch {
    return "unsafe";
  } finally {
    await fh.close().catch(() => {});
  }
}

interface StatCacheEntry<T> {
  mtimeMs: number;
  size: number;
  ino?: number;
  dev?: number;
  snapshot: T | null;
}

function putLruCache<T>(cache: Map<string, T>, key: string, entry: T, maxEntries: number): void {
  cache.delete(key);
  while (cache.size >= maxEntries) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  cache.set(key, entry);
}

async function walkUpDetectFile<T>(
  cwd: string,
  filename: string,
  subdir: string | null,
  maxBytes: number,
  cache: Map<string, StatCacheEntry<T>> | undefined,
  maxCacheEntries: number,
  parse: (buf: Buffer, file: string) => T | null,
): Promise<T | null> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return null;
  let dir = path.resolve(cwd);
  for (let level = 0; level < 4; level++) {
    const candidate = subdir ? path.join(dir, subdir, filename) : path.join(dir, filename);
    if (subdir) {
      const subStatus = await verifySafeSubdirNoFollow(dir, subdir);
      if (subStatus === "unsafe") {
        cache?.delete(candidate);
        return null;
      }
      if (subStatus === "enoent") {
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
        continue;
      }
    }
    const opened = await openRegularFileNoFollow(candidate);
    if (opened.status === "unsafe") {
      cache?.delete(candidate);
      return null;
    }
    if (opened.status === "ok") {
      const { fh, stat } = opened;
      try {
        if (stat.size > maxBytes) {
          cache?.delete(candidate);
          return null;
        }
        const cached = cache?.get(candidate);
        if (
          cached &&
          cached.mtimeMs === stat.mtimeMs &&
          cached.size === stat.size &&
          (cached.ino === undefined || cached.ino === stat.ino) &&
          (cached.dev === undefined || cached.dev === stat.dev)
        ) {
          if (cache) putLruCache(cache, candidate, cached, maxCacheEntries);
          return cached.snapshot;
        }
        const buf = await readHandleBounded(fh, maxBytes + 1).catch(() => null);
        if (!buf || buf.length > maxBytes) {
          cache?.delete(candidate);
          return null;
        }
        const snapshot = parse(buf, candidate);
        if (cache) putLruCache(cache, candidate, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, dev: stat.dev, snapshot }, maxCacheEntries);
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

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalStringify(v))).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(rec[k])}`).join(",")}}`;
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

export async function readRegularFileTextNoFollow(filePath: string, maxBytes = 262144): Promise<string | null> {
  if (!filePath || !Number.isFinite(maxBytes) || maxBytes <= 0) return null;
  const cap = Math.floor(maxBytes);
  if (cap <= 0) return null;
  const opened = await openRegularFileNoFollow(filePath);
  if (opened.status !== "ok") return null;
  try {
    const buf = await readHandleBounded(opened.fh, cap).catch(() => null);
    return buf ? decodeUtf8PrefixSafe(buf) : null;
  } finally {
    await opened.fh.close().catch(() => {});
  }
}

// @fix_plan.md (swarm mission state)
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
    next: string[];
    blockedIds: string[];
  };
  gateReady: boolean;
}

export type MissionCacheEntry = StatCacheEntry<MissionSnapshot>;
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
    else if (remaining.length < MAX_MISSION_ITEMS) remaining.push(cleanStr(m[2]).slice(0, 160));
  }
  return { total, done, remaining };
}

function taskStatus(cell: string): "done" | "in_progress" | "blocked" | "pending" {
  const s = cell.toLowerCase().replace(/[`*]/g, "").trim();
  if (/blocked|escalat/.test(s)) return "blocked";
  if (/^(done|completed|merged|closed)\b/.test(s)) return "done";
  return /in.?progress|running|active|doing|wip/.test(s) ? "in_progress" : "pending";
}

function parseTaskTable(lines: readonly string[]): MissionSnapshot["tasks"] {
  const out: MissionSnapshot["tasks"] = { total: 0, done: 0, inProgress: 0, blocked: 0, pending: 0, next: [], blockedIds: [] };
  let idCol = 0;
  let statusCol = -1;
  let header: string[] | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cells = trimmed.replace(/^\|/u, "").replace(/\|$/u, "").split("|").map((c) => c.trim());
    if (cells.every((c) => /^:?-{3,}:?$/u.test(c))) continue;
    if (!header) {
      header = cells.map((c) => c.toLowerCase());
      idCol = Math.max(0, header.findIndex((c) => /task.?id|id/u.test(c)));
      statusCol = header.findIndex((c) => /status|state/u.test(c));
      continue;
    }
    if (cells.length < 2 || (statusCol >= 0 && statusCol >= cells.length)) continue;
    const id = cleanStr(cells[idCol] || `task-${out.total + 1}`) || `task-${out.total + 1}`;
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
  if (!/@fix_plan\.md/u.test(head) && !/^\s*-\s*goal:/mu.test(cleanText) && !/^##\s+Tasks\s*$/mu.test(cleanText)) return null;
  const slugMatch = /^#\s+@fix_plan\.md\s*[—–-]\s*mission:\s*(\S+)/mu.exec(head) ?? /mission:\s*(\S+)/u.exec(head);
  const goalMatch = /^\s*-\s*goal:\s*(.+?)\s*$/mu.exec(cleanText);
  const scaleMatch = /^\s*-\s*scale:\s*([A-Za-z]+)/mu.exec(cleanText);
  const dodLines: string[] = [];
  const taskLines: string[] = [];
  let section: "dod" | "tasks" | "other" = "other";
  for (const line of lines) {
    const h = HEADING_RE.exec(line);
    if (h) {
      const n = h[1].toLowerCase();
      section = n.includes("definition of done") ? "dod" : n.includes("tasks") ? "tasks" : "other";
      continue;
    }
    if (section === "dod") dodLines.push(line);
    else if (section === "tasks") taskLines.push(line);
  }
  const definitionOfDone = checklistItems(dodLines);
  const tasks = parseTaskTable(taskLines);
  const rawSlug = slugMatch?.[1] ?? (file ? path.basename(path.dirname(file)) : "");
  return {
    path: file,
    slug: cleanStr(rawSlug).slice(0, 80),
    goal: cleanStr(goalMatch?.[1] ?? "").slice(0, MAX_GOAL_CHARS),
    scale: cleanStr(scaleMatch?.[1] ?? "").toLowerCase().slice(0, 24),
    definitionOfDone,
    tasks,
    gateReady: definitionOfDone.total > 0 && definitionOfDone.done === definitionOfDone.total && tasks.total > 0 && tasks.done === tasks.total,
  };
}

export async function detectMission(cwd: string, opts: MissionDetectOptions = {}): Promise<MissionSnapshot | null> {
  return walkUpDetectFile(cwd, "@fix_plan.md", null, opts.maxBytes ?? 262144, opts.cache, MAX_MISSION_CACHE_ENTRIES, (b, f) =>
    parseFixPlan(b.toString("utf8"), f),
  );
}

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
  return text.length <= maxChars ? text : maxChars <= 3 ? text.slice(0, Math.max(0, maxChars)) : `${text.slice(0, maxChars - 3)}...`;
}

function formatSnapshotIdList(ids: readonly string[], label: "blocked" | "next", budgetChars: number): string {
  if (ids.length === 0) return "";
  const shown = ids.slice(0, MAX_SNAPSHOT_IDS);
  let extra = ids.length - shown.length;
  const prefix = ` (${label}: `;
  const maxBody = Math.max(0, budgetChars - prefix.length - (extra > 0 ? `...+${extra})`.length : 1));
  const perId = Math.min(40, Math.max(8, Math.floor((maxBody - Math.max(0, shown.length - 1) * 2) / shown.length)));
  const formatted = shown.map((id) => truncateEllipsis(cleanStr(id), perId));
  while (formatted.length > 1 && formatted.join(", ").length > Math.max(0, budgetChars - prefix.length - (extra > 0 ? `...+${extra})`.length : 1))) {
    formatted.pop();
    extra++;
  }
  const ex = extra > 0 ? `...+${extra}` : "";
  const cand = `${prefix}${formatted.join(", ")}${ex})`;
  return cand.length <= budgetChars ? cand : `${prefix}${truncateEllipsis(formatted.join(", "), Math.max(0, budgetChars - prefix.length - ex.length - 1))}${ex})`;
}

export function formatMissionSnapshot(m: MissionSnapshot): string {
  const t = m.tasks;
  const slug = truncateEllipsis(cleanStr(m.slug) || "(unnamed)", 60);
  const cleanScale = cleanStr(m.scale);
  const line1 = `Mission "${slug}"${cleanScale ? ` (${truncateEllipsis(cleanScale, 20)})` : ""}: ${truncateEllipsis(cleanStr(m.goal) || "(goal not stated)", MAX_SNAPSHOT_GOAL_CHARS)}`;
  const line2Base = `DoD ${m.definitionOfDone.done}/${m.definitionOfDone.total}; tasks ${t.done}/${t.total} done, ${t.inProgress} in progress, ${t.blocked} blocked, ${t.pending} pending`;
  const listBudget = Math.max(24, MAX_SNAPSHOT_CHARS - line1.length - 1 - line2Base.length);
  const idList = t.blockedIds.length > 0 ? formatSnapshotIdList(t.blockedIds, "blocked", listBudget) : t.next.length > 0 ? formatSnapshotIdList(t.next, "next", listBudget) : "";
  return truncateEllipsis(`${line1}\n${line2Base}${idList}`, MAX_SNAPSHOT_CHARS);
}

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

export function missionResumeReminder(m: MissionSnapshot | null): string {
  if (!m) return "";
  const dod = `${m.definitionOfDone.done}/${m.definitionOfDone.total}`;
  const tasks = `${m.tasks.done}/${m.tasks.total}`;
  const name = truncateEllipsis(cleanStr(m.slug) || "(unnamed)", 60);
  if (m.gateReady) {
    return truncateEllipsis(`Mission "${name}" is gate-ready (DoD ${dod}, tasks ${tasks}): run verify.sh and \`trail check\`, then request human approval at the GATE.`, MAX_SNAPSHOT_CHARS);
  }
  if (m.tasks.blocked > 0) {
    const cleanBlocked = m.tasks.blockedIds.map(cleanStr).filter(Boolean);
    const prefix = `Mission "${name}" has ${m.tasks.blocked} blocked task(s)`;
    const suffix = ` (DoD ${dod}, tasks ${tasks}); escalate to the human before continuing.`;
    const idsBudget = Math.max(0, MAX_SNAPSHOT_CHARS - prefix.length - suffix.length - 2);
    const joined = cleanBlocked.join(", ");
    const idPart = !joined ? "" : joined.length <= idsBudget ? `: ${joined}` : idsBudget >= 8 ? `: ${truncateEllipsis(joined, idsBudget)}` : "";
    return truncateEllipsis(`${prefix}${idPart}${suffix}`, MAX_SNAPSHOT_CHARS);
  }
  return truncateEllipsis(`Mission "${name}": DoD ${dod}, tasks ${tasks} done. Re-read @fix_plan.md for the authoritative task list before continuing.`, MAX_SNAPSHOT_CHARS);
}

// CONTEXT.md (Grill architectural spec & Clarity contract)
export const MAX_CONTEXT_BYTES = 131_072;
export const MAX_CONTEXT_LINES = 4000;
export const MAX_CONTEXT_LINE_CHARS = 2048;
export const MAX_CONTEXT_DECISIONS = 8;
export const MAX_CONTEXT_NON_GOALS = 6;
export const MAX_CONTEXT_SNAPSHOT_CHARS = 600;
export const MAX_CONTEXT_CACHE_ENTRIES = 32;

export interface ContextDecision {
  id: string;
  door: "type1" | "type2";
  category: string;
  choice: string;
}

export interface ContextSnapshot {
  path: string;
  topic: string;
  decisions: ContextDecision[];
  type1Count: number;
  type2Count: number;
  nonGoals: string[];
  invariantsCount: number;
  boundariesCount: number;
  preMortemCount: number;
  gwtCount: number;
  clarityScore?: number;
  clarityReady?: boolean;
  unresolvedType1?: number;
  contentHash: string;
}

export type ContextCacheEntry = StatCacheEntry<ContextSnapshot>;
export interface ContextDetectOptions {
  maxBytes?: number;
  cache?: Map<string, ContextCacheEntry>;
}

const CONTEXT_H1_RE = /^#\s+CONTEXT(?:\s*[—–:\-]\s*|\s+|$)(.*)$/iu;
const CONTEXT_H2_RE = /^##\s+(.+)$/u;
const CONTEXT_BULLET_RE = /^[-*]\s+(.+)$/u;
const CONTEXT_DECISION_TAG_RE = /\[(D\d{1,4}):(type1|type2)\]/iu;
const CONTEXT_MATRIX_ID_RE = /^D\d{1,4}$/iu;
const CONTEXT_MATRIX_DOOR_RE = /^(type1|type2)$/iu;
const CONTEXT_NON_GOAL_PREFIX_RE = /^Non-Goals?(?:\s*\([^)]{0,40}\))?:\s*(.+)$/iu;
const CONTEXT_EXCLUDED_CONSTRAINT_RE = /^(?:Constraints|Test constraint|Assumption|Clarity)\b/iu;
const CONTEXT_PRE_MORTEM_RE = /^(?:\*\*)?(?:Pre-Mortem\b|\[(?:low|medium|high)\/(?:low|medium|high)\])/iu;
const CONTEXT_GWT_RE = /^(?:\*\*)?GWT(?:\*\*)?:/iu;
const CONTEXT_CLARITY_SCORE_RE = /\b(\d{1,3})\/100\b/u;
const CONTEXT_CLARITY_READY_RE = /\bready\s*[=:]\s*`?(true|false)`?/iu;
const CONTEXT_UNRESOLVED_T1_RE = /\b(?:unresolved_type1|type-1\s+unresolved)\s*[=:]\s*(\d{1,4})\b/iu;

function stripMarkdownEmphasis(text: string): string {
  return text.replace(/\*\*/gu, "").replace(/`/gu, "").trim();
}

function classifyContextSection(heading: string) {
  const l = heading.toLowerCase();
  if (l.includes("domain glossary") || l.includes("ドメイン用語集")) return "glossary" as const;
  if (l.includes("system invariants") || l.includes("システム不変条件")) return "invariants" as const;
  if (l.includes("boundary") || l.includes("contracts") || l.includes("責務境界")) return "boundaries" as const;
  if (l.includes("non-goal") || l.includes("constraints") || l.includes("既知の制約") || l.includes("非目標"))
    return "constraints" as const;
  if (l.includes("pre-mortem") || l.includes("verification") || l.includes("事前検死") || l.includes("検証契約"))
    return "premortem" as const;
  if (l.includes("decision matrix")) return "decisions" as const;
  return "other" as const;
}

function splitFirstSeparator(text: string): string {
  const emIdx = text.indexOf(" — ");
  const dashIdx = text.indexOf(" -- ");
  const cut = emIdx >= 0 && dashIdx >= 0 ? Math.min(emIdx, dashIdx) : emIdx >= 0 ? emIdx : dashIdx;
  return (cut >= 0 ? text.slice(0, cut) : text).trim();
}

function parseDecisionFromBullet(bulletBody: string): ContextDecision | null {
  const m = CONTEXT_DECISION_TAG_RE.exec(bulletBody);
  if (!m) return null;
  const before = stripMarkdownEmphasis(bulletBody.slice(0, m.index)).replace(/\s*Design Choice\s*$/iu, "").trim();
  const afterRaw = bulletBody.slice(m.index + m[0].length).replace(/^\s*:\s*/u, "");
  return {
    id: m[1].toUpperCase(),
    door: m[2].toLowerCase() as "type1" | "type2",
    category: cleanNfc(before || "Decision", 40) || "Decision",
    choice: cleanNfc(stripMarkdownEmphasis(splitFirstSeparator(afterRaw)), 120) || "(unspecified)",
  };
}

function parseDecisionFromMatrixRow(trimmedLine: string): ContextDecision | null {
  if (!trimmedLine.startsWith("|")) return null;
  const inner = trimmedLine.slice(1, trimmedLine.endsWith("|") ? trimmedLine.length - 1 : trimmedLine.length);
  const cells = inner.split("|").map((c) => c.trim());
  if (cells.length < 4 || !CONTEXT_MATRIX_ID_RE.test(cells[0]) || !CONTEXT_MATRIX_DOOR_RE.test(cells[1])) return null;
  return {
    id: cells[0].toUpperCase(),
    door: cells[1].toLowerCase() as "type1" | "type2",
    category: cleanNfc(stripMarkdownEmphasis(cells[2]), 40) || "Decision",
    choice: cleanNfc(stripMarkdownEmphasis(cells[3]), 120) || "(unspecified)",
  };
}

export function parseContextMd(text: string, file = ""): ContextSnapshot | null {
  if (!text) return null;
  const rawLines = sanitizePromptData(text, { preserveNewlines: true }).split(/\r?\n/u).slice(0, MAX_CONTEXT_LINES);
  let hasHeader = false;
  let sections = 0;
  let topic = "";
  let sec: ReturnType<typeof classifyContextSection> = "other";
  const seenIds = new Set<string>();
  const allDecs: ContextDecision[] = [];
  let type1Count = 0;
  let type2Count = 0;
  const seenNg = new Set<string>();
  const nonGoals: string[] = [];
  let invariantsCount = 0;
  let boundariesCount = 0;
  let preMortemCount = 0;
  let gwtCount = 0;
  const clarity: Pick<ContextSnapshot, "clarityScore" | "clarityReady" | "unresolvedType1"> = {};

  const addDec = (d: ContextDecision) => {
    if (seenIds.has(d.id)) return;
    seenIds.add(d.id);
    if (d.door === "type1") type1Count++;
    else type2Count++;
    allDecs.push(d);
  };
  const addNg = (raw: string) => {
    const clean = cleanNfc(stripMarkdownEmphasis(raw), 160);
    if (clean && !seenNg.has(clean)) {
      seenNg.add(clean);
      if (nonGoals.length < MAX_CONTEXT_NON_GOALS) nonGoals.push(clean);
    }
  };

  for (const rawLine of rawLines) {
    const trimmed = (rawLine.length > MAX_CONTEXT_LINE_CHARS ? rawLine.slice(0, MAX_CONTEXT_LINE_CHARS) : rawLine).trim();
    if (!trimmed) continue;
    if (!hasHeader && trimmed.startsWith("# ")) {
      const h1 = CONTEXT_H1_RE.exec(trimmed);
      if (h1) {
        hasHeader = true;
        topic = cleanNfc(stripMarkdownEmphasis(h1[1] ?? ""), 160) || topic;
        continue;
      }
      const exp = !topic ? /^#\s+Expanded Mission Spec\s*[—–:\-]\s*(.+)$/iu.exec(trimmed) : null;
      if (exp) {
        hasHeader = true;
        topic = cleanNfc(stripMarkdownEmphasis(exp[1]), 160);
        continue;
      }
    }
    if (trimmed.startsWith("## ")) {
      const h2 = CONTEXT_H2_RE.exec(trimmed);
      if (h2) {
        sec = classifyContextSection(h2[1]);
        if (sec !== "other") sections++;
      }
      continue;
    }
    if (trimmed.startsWith("|")) {
      const md = parseDecisionFromMatrixRow(trimmed);
      if (md) addDec(md);
      continue;
    }
    const bm = CONTEXT_BULLET_RE.exec(trimmed);
    const body = bm?.[1].trim();
    if (!body) continue;

    if (/clarity/iu.test(body)) {
      const sc = CONTEXT_CLARITY_SCORE_RE.exec(body);
      if (sc) {
        const n = Number.parseInt(sc[1], 10);
        if (Number.isFinite(n)) clarity.clarityScore = Math.max(0, Math.min(100, n));
      }
      const rd = CONTEXT_CLARITY_READY_RE.exec(body);
      if (rd) clarity.clarityReady = rd[1].toLowerCase() === "true";
      const u1 = CONTEXT_UNRESOLVED_T1_RE.exec(body);
      if (u1) {
        const n = Number.parseInt(u1[1], 10);
        if (Number.isFinite(n)) clarity.unresolvedType1 = Math.max(0, n);
      }
    }
    const dec = parseDecisionFromBullet(body);
    if (dec) {
      addDec(dec);
      continue;
    }
    const ng = CONTEXT_NON_GOAL_PREFIX_RE.exec(body);
    if (ng) {
      addNg(ng[1]);
      continue;
    }
    if (CONTEXT_PRE_MORTEM_RE.test(body)) preMortemCount++;
    else if (CONTEXT_GWT_RE.test(body)) gwtCount++;
    else if (sec === "invariants" || /^Invariant-\d+/iu.test(body)) invariantsCount++;
    else if (sec === "boundaries" || /^Allowed dependency direction:/iu.test(body)) boundariesCount++;
    else if (sec === "constraints" && !CONTEXT_EXCLUDED_CONSTRAINT_RE.test(body)) addNg(body);
  }

  if (!hasHeader && sections < 2) return null;
  allDecs.sort((a, b) => (a.door === b.door ? 0 : a.door === "type1" ? -1 : 1));
  const payload = {
    topic: cleanNfc(topic || (file ? path.basename(path.dirname(file)) : "") || "CONTEXT", 160),
    decisions: allDecs.slice(0, MAX_CONTEXT_DECISIONS),
    type1Count,
    type2Count,
    nonGoals,
    invariantsCount,
    boundariesCount,
    preMortemCount,
    gwtCount,
    ...clarity,
  };
  return { path: file, ...payload, contentHash: sha16(payload) };
}

export async function detectContext(cwd: string, opts: ContextDetectOptions = {}): Promise<ContextSnapshot | null> {
  if (!cwd) return null;
  return walkUpDetectFile(cwd, "CONTEXT.md", null, opts.maxBytes ?? MAX_CONTEXT_BYTES, opts.cache, MAX_CONTEXT_CACHE_ENTRIES, (b, f) =>
    parseContextMd(decodeUtf8PrefixSafe(b), f),
  );
}

function prioritizeDecisions(decisions: readonly ContextDecision[]): ContextDecision[] {
  return [...decisions].sort((a, b) => (a.door === b.door ? 0 : a.door === "type1" ? -1 : 1));
}

function formatClarityTag(c: Pick<ContextSnapshot, "clarityScore" | "clarityReady" | "unresolvedType1">): string {
  const parts: string[] = [];
  if (c.clarityScore !== undefined) {
    parts.push(`Clarity ${c.clarityScore}/100${c.clarityReady === true ? " READY" : c.clarityReady === false ? " NOT-READY" : ""}`);
  } else if (c.clarityReady !== undefined) {
    parts.push(c.clarityReady ? "Clarity READY" : "Clarity NOT-READY");
  }
  if (c.unresolvedType1 !== undefined && c.unresolvedType1 > 0) parts.push(`T1-open=${c.unresolvedType1}`);
  return parts.length > 0 ? parts.join(", ") : "unscored";
}

function formatBoundedContextList(
  items: readonly string[],
  totalCount: number,
  prefix: string,
  sep: string,
  budgetChars: number,
  maxItems: number,
): string {
  if (items.length === 0 || budgetChars < prefix.length + 6) return "";
  const shown = items.slice(0, maxItems);
  let extra = Math.max(0, Math.max(totalCount, items.length) - shown.length);
  const avail = Math.max(12, budgetChars - prefix.length - (extra > 0 ? `...+${extra}`.length : 0));
  const perItem = Math.max(14, Math.min(72, Math.floor((avail - Math.max(0, shown.length - 1) * sep.length) / shown.length)));
  const formatted = shown.map((item) => truncateEllipsis(item, perItem));
  while (formatted.length > 1 && prefix.length + formatted.join(sep).length + (extra > 0 ? `...+${extra}`.length : 0) > budgetChars) {
    formatted.pop();
    extra++;
  }
  const ex = extra > 0 ? `...+${extra}` : "";
  const cand = `${prefix}${formatted.join(sep)}${ex}`;
  return cand.length <= budgetChars ? cand : `${prefix}${truncateEllipsis(formatted.join(sep), Math.max(0, budgetChars - prefix.length - ex.length))}${ex}`;
}

function appendDecNg(
  lines: string[],
  rem: number,
  decTokens: readonly string[],
  totalDec: number,
  nonGoals: readonly string[],
  decPrefix: string,
  decSep: string,
  ngReserve: number,
): number {
  if (decTokens.length > 0 && rem > 24) {
    const line = formatBoundedContextList(decTokens, totalDec, decPrefix, decSep, Math.max(24, rem - 1 - ngReserve), MAX_CONTEXT_DECISIONS);
    if (line) {
      lines.push(line);
      rem -= line.length + 1;
    }
  }
  if (nonGoals.length > 0 && rem > 20) {
    const line = formatBoundedContextList(nonGoals, nonGoals.length, "Non-Goals: ", "; ", rem - 1, MAX_CONTEXT_NON_GOALS);
    if (line) {
      lines.push(line);
      rem -= line.length + 1;
    }
  }
  return rem;
}

function formatContextBodyWithBudget(c: ContextSnapshot, budgetChars: number): string {
  const topic = truncateEllipsis(cleanStr(c.topic) || "(untitled)", 72);
  const hash = cleanStr(c.contentHash || "").slice(0, 16);
  const counts = `T1=${c.type1Count}, T2=${c.type2Count}, inv=${c.invariantsCount}, pm=${c.preMortemCount}, gwt=${c.gwtCount}`;
  const line1 = truncateEllipsis(`Context "${topic}" [${hash ? `hash=${hash}; ` : ""}${formatClarityTag(c)}; ${counts}]`, budgetChars);
  const lines = [line1];
  const rem = budgetChars - line1.length;
  const decTokens = prioritizeDecisions(c.decisions).map(
    (d) => `${cleanStr(d.id).slice(0, 8) || "D?"}[${d.door === "type1" ? "T1" : "T2"}]: ${cleanStr(d.choice)}`,
  );
  const cleanNg = c.nonGoals.map(cleanStr).filter(Boolean);
  appendDecNg(lines, rem, decTokens, Math.max(c.type1Count + c.type2Count, decTokens.length), cleanNg, "Decisions: ", "; ", cleanNg.length > 0 ? Math.min(Math.floor(rem * 0.48), 210) : 0);
  return truncateEllipsis(lines.join("\n").normalize("NFC"), budgetChars);
}

export function formatContextSnapshot(c: ContextSnapshot): string {
  return formatContextBodyWithBudget(c, MAX_CONTEXT_SNAPSHOT_CHARS);
}

export function contextCompactionGuidance(c: ContextSnapshot | null): string {
  if (!c) return "";
  const header = "Spec contract (CONTEXT.md is authoritative; preserve Type-1 decisions and Non-Goals):";
  const footer = "Re-read CONTEXT.md after compaction before editing.";
  const body = formatContextBodyWithBudget(c, Math.max(60, MAX_CONTEXT_SNAPSHOT_CHARS - header.length - footer.length - 2));
  return truncateEllipsis(`${header}\n${body}\n${footer}`.normalize("NFC"), MAX_CONTEXT_SNAPSHOT_CHARS);
}

export function contextResumeReminder(c: ContextSnapshot | null): string {
  if (!c) return "";
  const topic = truncateEllipsis(cleanStr(c.topic) || "(untitled)", 60);
  const hash = cleanStr(c.contentHash || "").slice(0, 16);
  const warn =
    c.clarityReady === false || (c.unresolvedType1 ?? 0) > 0 || (c.clarityScore !== undefined && c.clarityScore < 85)
      ? " Clarity gate open; run /grill before risky changes."
      : "";
  const header = `Context "${topic}"${hash ? ` [${hash}]` : ""} (${formatClarityTag(c)}, T1=${c.type1Count}, T2=${c.type2Count}).${warn}`;
  const footer = "Re-read CONTEXT.md before continuing.";
  const decTokens = prioritizeDecisions(c.decisions).map((d) => `${cleanStr(d.id).slice(0, 8)}[${d.door === "type1" ? "T1" : "T2"}]`);
  const cleanNg = c.nonGoals.map(cleanStr).filter(Boolean);
  const lines = [header];
  const rem = MAX_CONTEXT_SNAPSHOT_CHARS - header.length - footer.length - 2;
  appendDecNg(lines, rem, decTokens, Math.max(c.type1Count + c.type2Count, decTokens.length), cleanNg, "T1/T2: ", ", ", cleanNg.length > 0 ? Math.min(Math.floor(rem * 0.5), 180) : 0);
  lines.push(footer);
  return truncateEllipsis(lines.join("\n").normalize("NFC"), MAX_CONTEXT_SNAPSHOT_CHARS);
}

export function formatMastAlignmentBlock(c: ContextSnapshot | null, m: MissionSnapshot | null): string {
  if (!c && !m) return "";
  if (m && !c) return truncateEllipsis(formatMissionSnapshot(m).normalize("NFC"), MAX_CONTEXT_SNAPSHOT_CHARS);
  const parts: string[] = [];
  let budget = MAX_CONTEXT_SNAPSHOT_CHARS;
  let missionLine = "";
  if (m) {
    missionLine = `Mission "${truncateEllipsis(cleanStr(m.slug) || "(unnamed)", 48)}": DoD ${m.definitionOfDone.done}/${m.definitionOfDone.total}, tasks ${m.tasks.done}/${m.tasks.total}${m.tasks.blocked > 0 ? `, blocked=${m.tasks.blocked}` : ""}`;
    budget -= missionLine.length + 1;
  }
  if (c) parts.push(formatContextBodyWithBudget(c, Math.max(80, budget)));
  if (missionLine) parts.push(missionLine);
  return truncateEllipsis(parts.join("\n").normalize("NFC"), MAX_CONTEXT_SNAPSHOT_CHARS);
}

// .pi/grill-session.json & Unified 3-Source Spec Anchor
export const MAX_GRILL_SESSION_BYTES = 131_072;
export const MAX_GRILL_NODES = 256;
export const MAX_GRILL_CACHE_ENTRIES = 32;
export const MAX_UNIFIED_ANCHOR_CHARS = 900;

export interface GrillSessionSnapshot {
  path: string;
  id: string;
  topic: string;
  status: "in_progress" | "completed" | "cancelled";
  revision: number;
  decisions: ContextDecision[];
  type1Count: number;
  type2Count: number;
  nonGoals: string[];
  clarityScore?: number;
  clarityReady?: boolean;
  unresolvedType1?: number;
  contentHash: string;
}

export type GrillCacheEntry = StatCacheEntry<GrillSessionSnapshot>;
export interface GrillDetectOptions {
  maxBytes?: number;
  cache?: Map<string, GrillCacheEntry>;
}
export type UnifiedAnchorSource = "CONTEXT.md" | ".pi/grill-session.json" | "@fix_plan.md";
export type UnifiedAnchorDrift = "none" | "grill-ahead" | "grill-in-progress" | "context-only" | "mission-only";

export interface UnifiedSpecAnchor {
  topic: string;
  specHash: string;
  sources: UnifiedAnchorSource[];
  drift: UnifiedAnchorDrift;
  unsyncedType1Count: number;
  grillRevision?: number;
  grillStatus?: GrillSessionSnapshot["status"];
  clarityScore?: number;
  clarityReady?: boolean;
  unresolvedType1?: number;
  decisions: ContextDecision[];
  type1Count: number;
  type2Count: number;
  nonGoals: string[];
  mission: MissionSnapshot | null;
}

export interface UnifiedAnchorDetectOptions {
  context?: ContextDetectOptions;
  grill?: GrillDetectOptions;
  mission?: MissionDetectOptions;
}

function sortDecisionsCanonical(decisions: readonly ContextDecision[]): ContextDecision[] {
  const num = (id: string) => (/^D(\d{1,6})$/iu.exec(id) ? Number.parseInt(id.slice(1), 10) : Number.MAX_SAFE_INTEGER);
  return [...decisions].sort(
    (a, b) => (a.door === b.door ? 0 : a.door === "type1" ? -1 : 1) || num(a.id) - num(b.id) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

export function parseGrillSessionCheckpoint(text: string, file = ""): GrillSessionSnapshot | null {
  if (!text || Buffer.byteLength(text, "utf8") > MAX_GRILL_SESSION_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObj(parsed) || ownProp(parsed, "schemaVersion") !== 1) return null;
  const session = ownProp(parsed, "session");
  if (!isPlainObj(session)) return null;
  const rawStatus = ownProp(session, "status");
  if (rawStatus !== "in_progress" && rawStatus !== "completed" && rawStatus !== "cancelled") return null;
  const status: GrillSessionSnapshot["status"] = rawStatus;
  const rawTopic = ownProp(session, "topic");
  if (typeof rawTopic !== "string") return null;
  const rawRev = ownProp(parsed, "revision") ?? ownProp(session, "revision");
  if (rawRev !== undefined && (typeof rawRev !== "number" || !Number.isInteger(rawRev) || rawRev < 0)) return null;
  const rawNodes = ownProp(session, "nodes");
  if (rawNodes !== undefined && !Array.isArray(rawNodes)) return null;

  const rawId = ownProp(session, "id");
  const id = typeof rawId === "string" ? cleanNfc(rawId, 80) : "";
  const topic = cleanNfc(rawTopic, 160) || "Grill";
  const revision = typeof rawRev === "number" ? rawRev : 0;
  const seenIds = new Set<string>();
  const rawDecs: ContextDecision[] = [];
  let activeIdx = 0;
  let type1Count = 0;
  let type2Count = 0;
  let unansweredT1 = 0;

  for (const n of (rawNodes ?? []).slice(0, MAX_GRILL_NODES)) {
    if (!isPlainObj(n) || ownProp(n, "pruned") === true) continue;
    activeIdx++;
    const dt = ownProp(n, "decisionType");
    const door: "type1" | "type2" = dt === "type1" ? "type1" : dt === "type2" ? "type2" : ownProp(n, "level") === 1 ? "type1" : "type2";
    const sel = ownProp(n, "selectedOption");
    const choice = typeof sel === "string" ? cleanNfc(sel, 120) : "";
    if (!choice) {
      if (door === "type1") unansweredT1++;
      continue;
    }
    const nid = ownProp(n, "id");
    let decId = typeof nid === "string" && CONTEXT_MATRIX_ID_RE.test(nid.trim()) ? nid.trim().toUpperCase() : `D${activeIdx}`;
    if (seenIds.has(decId)) decId = `D${activeIdx}`;
    if (seenIds.has(decId)) continue;
    seenIds.add(decId);
    const cat = ownProp(n, "category");
    rawDecs.push({ id: decId, door, category: (typeof cat === "string" ? cleanNfc(cat, 40) : "") || "Decision", choice });
    if (door === "type1") type1Count++;
    else type2Count++;
  }

  const decisions = sortDecisionsCanonical(rawDecs);
  const seenNg = new Set<string>();
  const nonGoals: string[] = [];
  const rawNg = ownProp(session, "nonGoals");
  if (Array.isArray(rawNg)) {
    for (const item of rawNg.slice(0, MAX_GRILL_NODES)) {
      if (typeof item !== "string") continue;
      const c = cleanNfc(item, 160);
      if (c && !seenNg.has(c) && nonGoals.length < MAX_CONTEXT_NON_GOALS * 2) {
        seenNg.add(c);
        nonGoals.push(c);
      }
    }
  }

  const extra: Pick<GrillSessionSnapshot, "clarityScore" | "clarityReady" | "unresolvedType1"> = {};
  const cl = ownProp(session, "clarity");
  if (isPlainObj(cl)) {
    const sc = ownProp(cl, "score");
    if (typeof sc === "number" && Number.isFinite(sc)) extra.clarityScore = Math.max(0, Math.min(100, Math.round(sc)));
    const rd = ownProp(cl, "readyForExecution");
    if (typeof rd === "boolean") extra.clarityReady = rd;
    const u1 = ownProp(cl, "unresolvedType1Count");
    if (typeof u1 === "number" && Number.isInteger(u1) && u1 >= 0) extra.unresolvedType1 = u1;
  } else if (unansweredT1 > 0) {
    extra.unresolvedType1 = unansweredT1;
  }

  const payload = { topic, status, revision, decisions, type1Count, type2Count, nonGoals, ...extra };
  return { path: file, id, ...payload, contentHash: sha16(payload) };
}

export async function detectGrillSession(cwd: string, opts: GrillDetectOptions = {}): Promise<GrillSessionSnapshot | null> {
  if (!cwd) return null;
  return walkUpDetectFile(cwd, "grill-session.json", ".pi", opts.maxBytes ?? MAX_GRILL_SESSION_BYTES, opts.cache, MAX_GRILL_CACHE_ENTRIES, (b, f) =>
    parseGrillSessionCheckpoint(b.toString("utf8"), f),
  );
}

export function mergeSpecAnchor(
  context: ContextSnapshot | null,
  grill: GrillSessionSnapshot | null,
  mission: MissionSnapshot | null,
): UnifiedSpecAnchor | null {
  const activeGrill = grill && grill.status !== "cancelled" ? grill : null;
  if (!context && !activeGrill && !mission) return null;

  const sources: UnifiedAnchorSource[] = [];
  if (context) sources.push("CONTEXT.md");
  if (activeGrill) sources.push(".pi/grill-session.json");
  if (mission) sources.push("@fix_plan.md");

  const byId = new Map<string, ContextDecision>();
  const ctxT1 = new Map<string, string>();
  let ctxDecT1 = 0;
  let ctxDecT2 = 0;
  const normDec = (d: ContextDecision): ContextDecision => ({
    id: cleanNfc(d.id, 16).toUpperCase(),
    door: d.door,
    category: cleanNfc(d.category, 40) || "Decision",
    choice: cleanNfc(d.choice, 120) || "(unspecified)",
  });

  for (const d of context?.decisions ?? []) {
    const c = normDec(d);
    if (!c.id) continue;
    byId.set(c.id, c);
    if (c.door === "type1") {
      ctxT1.set(c.id, c.choice);
      ctxDecT1++;
    } else ctxDecT2++;
  }
  let unsyncedType1Count = 0;
  for (const d of activeGrill?.decisions ?? []) {
    const c = normDec(d);
    if (!c.id) continue;
    if (c.door === "type1" && (!context || ctxT1.get(c.id) !== c.choice)) unsyncedType1Count++;
    byId.set(c.id, c);
  }

  const decisions = sortDecisionsCanonical([...byId.values()]);
  const mergedT1 = decisions.filter((d) => d.door === "type1").length;
  const type1Count = mergedT1 + (context ? Math.max(0, context.type1Count - ctxDecT1) : 0);
  const type2Count = decisions.length - mergedT1 + (context ? Math.max(0, context.type2Count - ctxDecT2) : 0);

  const ctxNg = new Set<string>();
  const seenNg = new Set<string>();
  const nonGoals: string[] = [];
  for (const ng of context?.nonGoals ?? []) {
    const c = cleanNfc(ng, 160);
    if (c && !seenNg.has(c)) {
      seenNg.add(c);
      ctxNg.add(c);
      nonGoals.push(c);
    }
  }
  let unsyncedNg = false;
  for (const ng of activeGrill?.nonGoals ?? []) {
    const c = cleanNfc(ng, 160);
    if (!c) continue;
    if (context && !ctxNg.has(c)) unsyncedNg = true;
    if (!seenNg.has(c)) {
      seenNg.add(c);
      nonGoals.push(c);
    }
  }

  const drift: UnifiedAnchorDrift = !context && !activeGrill
    ? "mission-only"
    : context && !activeGrill
      ? "context-only"
      : unsyncedType1Count > 0 || unsyncedNg || (!context && activeGrill!.status === "completed")
        ? "grill-ahead"
        : activeGrill!.status === "in_progress"
          ? "grill-in-progress"
          : "none";

  const clarity: Pick<UnifiedSpecAnchor, "clarityScore" | "clarityReady" | "unresolvedType1"> = {};
  const sc = activeGrill?.clarityScore ?? context?.clarityScore;
  const rd = activeGrill?.clarityReady ?? context?.clarityReady;
  const u1 = activeGrill?.unresolvedType1 ?? context?.unresolvedType1;
  if (sc !== undefined) clarity.clarityScore = sc;
  if (rd !== undefined) clarity.clarityReady = rd;
  if (u1 !== undefined) clarity.unresolvedType1 = u1;

  const semantic = {
    topic: cleanNfc(activeGrill?.topic || context?.topic || mission?.slug || "Spec", 160) || "Spec",
    sources,
    drift,
    unsyncedType1Count,
    ...(activeGrill ? { grillRevision: activeGrill.revision, grillStatus: activeGrill.status } : {}),
    ...clarity,
    decisions,
    type1Count,
    type2Count,
    nonGoals,
  };
  const mHash = mission
    ? {
        slug: cleanNfc(mission.slug, 80),
        goal: cleanNfc(mission.goal, MAX_GOAL_CHARS),
        scale: cleanNfc(mission.scale, 24),
        dod: [mission.definitionOfDone.done, mission.definitionOfDone.total],
        tasks: [mission.tasks.done, mission.tasks.total, mission.tasks.inProgress, mission.tasks.blocked, mission.tasks.pending],
        blockedIds: mission.tasks.blockedIds.map((x) => cleanNfc(x, 40)),
        next: mission.tasks.next.map((x) => cleanNfc(x, 40)),
        gateReady: mission.gateReady,
      }
    : undefined;
  return { ...semantic, specHash: sha16(mHash ? { ...semantic, mission: mHash } : semantic), mission };
}

export async function detectUnifiedSpecAnchor(cwd: string, opts: UnifiedAnchorDetectOptions = {}): Promise<UnifiedSpecAnchor | null> {
  if (!cwd) return null;
  const [context, grill, mission] = await Promise.all([
    detectContext(cwd, opts.context),
    detectGrillSession(cwd, opts.grill),
    detectMission(cwd, opts.mission),
  ]);
  return mergeSpecAnchor(context, grill, mission);
}

function clampAnchorCap(maxChars: number | undefined, fallback: number): number {
  return maxChars === undefined ? fallback : !Number.isFinite(maxChars) || maxChars <= 0 ? 0 : Math.max(80, Math.floor(maxChars));
}

function formatDriftBadge(a: UnifiedSpecAnchor): string {
  const unsynced = a.drift === "grill-ahead" || a.unsyncedType1Count > 0;
  if (a.grillRevision === undefined) return unsynced ? "[UNSYNCED-CONTEXT]" : "";
  return unsynced
    ? `[grill-rev=${a.grillRevision}; UNSYNCED-CONTEXT]`
    : a.drift === "grill-in-progress"
      ? `[grill-rev=${a.grillRevision}; in-progress]`
      : `[grill-rev=${a.grillRevision}]`;
}

export function unifiedCompactionGuidance(
  anchor: UnifiedSpecAnchor | null,
  opts?: { maxChars?: number; previousSpecHash?: string },
): string {
  if (!anchor || (opts?.previousSpecHash && opts.previousSpecHash === anchor.specHash)) return "";
  const cap = clampAnchorCap(opts?.maxChars, MAX_UNIFIED_ANCHOR_CHARS);
  if (cap === 0) return "";

  const src = anchor.sources.join("+");
  const badge = formatDriftBadge(anchor);
  const header = `Spec anchor "${truncateEllipsis(cleanStr(anchor.topic) || "Spec", 56)}" [spec=${anchor.specHash}; sources=${src}; drift=${anchor.drift}; ${formatClarityTag(anchor)}; T1=${anchor.type1Count}, T2=${anchor.type2Count}]${badge ? ` ${badge}` : ""}`;
  const footer = `Disk (${src}) is authoritative; never rebuild from summary.`;
  const lines = [truncateEllipsis(header, cap)];
  let rem = cap - lines[0].length - footer.length - 2;
  let missionLine = "";
  if (anchor.mission && rem > 36) {
    const m = anchor.mission;
    const mb = Math.max(36, anchor.decisions.length > 0 || anchor.nonGoals.length > 0 ? Math.min(180, Math.floor(rem * 0.28)) : rem - 1);
    const base = `Mission "${truncateEllipsis(cleanStr(m.slug) || "(unnamed)", 44)}": DoD ${m.definitionOfDone.done}/${m.definitionOfDone.total}, tasks ${m.tasks.done}/${m.tasks.total}`;
    const idb = mb - base.length;
    const ids =
      idb >= 20
        ? m.tasks.blockedIds.length > 0
          ? formatSnapshotIdList(m.tasks.blockedIds, "blocked", idb)
          : m.tasks.next.length > 0
            ? formatSnapshotIdList(m.tasks.next, "next", idb)
            : ""
        : "";
    missionLine = truncateEllipsis(`${base}${ids}`, mb);
    rem -= missionLine.length + 1;
  }
  const decTokens = sortDecisionsCanonical(anchor.decisions).map(
    (d) => `${cleanStr(d.id).slice(0, 8) || "D?"}[${d.door === "type1" ? "T1" : "T2"}]: ${cleanStr(d.choice)}`,
  );
  const cleanNg = anchor.nonGoals.map(cleanStr).filter(Boolean);
  appendDecNg(lines, rem, decTokens, Math.max(anchor.type1Count + anchor.type2Count, decTokens.length), cleanNg, "Decisions: ", "; ", cleanNg.length > 0 ? Math.max(Math.ceil(rem * 0.38), Math.min(rem - 24, 90)) : 0);
  if (missionLine) lines.push(missionLine);
  if (lines.join("\n").length + 1 + footer.length <= cap) lines.push(footer);
  return truncateEllipsis(lines.join("\n").normalize("NFC"), cap);
}

export function unifiedResumeReminder(anchor: UnifiedSpecAnchor | null, opts?: { maxChars?: number }): string {
  if (!anchor) return "";
  const cap = clampAnchorCap(opts?.maxChars, MAX_CONTEXT_SNAPSHOT_CHARS);
  if (cap === 0) return "";

  const src = anchor.sources.join("+");
  const badge = formatDriftBadge(anchor);
  const header = `Resume "${truncateEllipsis(cleanStr(anchor.topic) || "Spec", 48)}" [spec=${anchor.specHash}; sources=${src}]${badge ? ` ${badge}` : ""}`;
  const m = anchor.mission;
  const mName = m ? truncateEllipsis(cleanStr(m.slug) || "(unnamed)", 36) : "";
  const action = m
    ? m.gateReady
      ? `Mission "${mName}" gate-ready: run verify.sh + trail check.`
      : m.tasks.blocked > 0
        ? `Mission "${mName}" blocked (${m.tasks.blockedIds.slice(0, 3).map(cleanStr).join(", ") || m.tasks.blocked}): escalate.`
        : `Re-read ${src} before editing.`
    : `Re-read ${src} before editing.`;

  const lines = [truncateEllipsis(header, cap)];
  const rem = cap - lines[0].length - action.length - 2;
  const decTokens = sortDecisionsCanonical(anchor.decisions).map((d) => `${cleanStr(d.id).slice(0, 8)}[${d.door === "type1" ? "T1" : "T2"}]`);
  const cleanNg = anchor.nonGoals.map(cleanStr).filter(Boolean);
  appendDecNg(lines, rem, decTokens, Math.max(anchor.type1Count + anchor.type2Count, decTokens.length), cleanNg, "T1/T2: ", ", ", cleanNg.length > 0 ? Math.max(Math.ceil(rem * 0.4), Math.min(rem - 24, 90)) : 0);
  if (lines.join("\n").length + 1 + action.length <= cap) lines.push(action);
  return truncateEllipsis(lines.join("\n").normalize("NFC"), cap);
}

// Trail learnings
export interface TrailLearning {
  file: string;
  title: string;
  mtimeMs: number;
}

export interface TrailIndex {
  count: number;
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
  const trailDir = path.join(repoRoot, ".trail");
  const trailLst = await fs.lstat(trailDir).catch(() => null);
  if (!trailLst || trailLst.isSymbolicLink() || !trailLst.isDirectory()) return { count: 0, newest: [] };
  const dir = path.join(trailDir, "learnings");
  const dirLst = await fs.lstat(dir).catch(() => null);
  if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) return { count: 0, newest: [] };

  const mdNames = (await fs.readdir(dir).catch(() => [] as string[]))
    .filter((n) => n.endsWith(".md"))
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
    .slice(0, MAX_TRAIL_DIR_ENTRIES);
  const entries: TrailLearning[] = [];
  for (const name of mdNames) {
    const st = await fs.lstat(path.join(dir, name)).catch(() => null);
    if (st && !st.isSymbolicLink() && st.isFile()) entries.push({ file: name, title: "", mtimeMs: st.mtimeMs });
  }
  entries.sort(compareTrailEntries);
  const top = entries.slice(0, cap);
  await Promise.all(
    top.map(async (entry) => {
      const opened = await openRegularFileNoFollow(path.join(dir, entry.file));
      if (opened.status !== "ok") return;
      try {
        const buf = await readHandleBounded(opened.fh, MAX_TRAIL_TITLE_BYTES).catch(() => Buffer.alloc(0));
        const title = sanitizePromptData(decodeUtf8PrefixSafe(buf), { preserveNewlines: true }).split(/\r?\n/u).find((l) => l.startsWith("# "));
        entry.title = cleanStr((title ?? "").slice(2)).slice(0, 120);
      } finally {
        await opened.fh.close().catch(() => {});
      }
    }),
  );
  return { count: entries.length, newest: top.filter((e) => e.title) };
}

export function trailCompactionHint(index: TrailIndex | undefined): string {
  if (!index || index.count === 0) return "";
  const rawTitle = index.newest[0]?.title ? cleanStr(index.newest[0].title) : "";
  const newest = rawTitle ? ` (newest: ${truncateEllipsis(rawTitle, 120)})` : "";
  return truncateEllipsis(
    `Trail: ${index.count} learnings in this repo${newest}. After this compaction, run \`trail ask "<current goal>" --source\` before re-exploring, and \`trail check\` before committing or opening a PR.`,
    MAX_SNAPSHOT_CHARS,
  );
}

// Harness² traces
export interface EvolutionTrace {
  signature: string;
  task: string;
  target: string;
  message?: string;
  manifest?: string[];
}
export interface AppendEvolutionTraceOptions {
  rotate?: boolean;
}
export const MAX_TRACE_MANIFEST = 32;
export const MAX_TRACE_PATH_CHARS = 300;
const TRACE_TARGET_RE = /^[A-Za-z0-9._/@+-]+$/u;

export function isValidTraceTarget(target: string): boolean {
  if (!target || target.includes("\\") || target.includes("\x00") || path.posix.isAbsolute(target)) return false;
  const n = path.posix.normalize(target);
  return n === target && n !== "." && n !== ".." && !n.startsWith("../") && TRACE_TARGET_RE.test(n);
}

function normalizeManifestPaths(paths: Iterable<string>, max: number): string[] {
  if (!Number.isFinite(max) || max <= 0) return [];
  const seen = new Set<string>();
  for (const p of paths) if (typeof p === "string" && p.length <= MAX_TRACE_PATH_CHARS && isValidTraceTarget(p)) seen.add(p);
  return [...seen].sort().slice(0, max);
}

export function sanitizeTraceManifest(root: string, paths: Iterable<string>, max = MAX_TRACE_MANIFEST): string[] {
  const rRoot = path.resolve(root);
  const rels: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== "string" || !raw) continue;
    const rel = path.relative(rRoot, path.isAbsolute(raw) ? raw : path.resolve(rRoot, raw)).split(path.sep).join("/");
    if (rel && rel !== ".." && !rel.startsWith("../") && rel.length <= MAX_TRACE_PATH_CHARS && isValidTraceTarget(rel)) rels.push(rel);
  }
  return normalizeManifestPaths(rels, max);
}

export function sanitizeTraceText(value: string, max: number): string {
  let out = "";
  for (const ch of value) out += hasUnsafeHarnessChar(ch) ? " " : ch;
  return out.replace(/\s+/gu, " ").trim().slice(0, max).trim();
}

export function normalizeFailureSignature(kind: string, output: string, fallback = "failed"): string {
  const first = output.replace(ANSI_ESCAPE_RE, "").split(/\r?\n/u).map((l) => l.trim()).find(Boolean) ?? "";
  const normalized = first
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gu, "<uuid>")
    .replace(/\b[0-9a-f]{8,}\b/gu, "<hash>")
    .replace(/(?:(?<![a-z0-9_])[a-z]:[\\/]|\\\\[\w.-]+\\)(?:[^\s\\/:*?"<>|]+[\\/])*[^\s\\/:*?"<>|]+/gu, "<path>")
    .replace(/(?:\/[\w.@+-]+){2,}/gu, "<path>")
    .replace(/\d+/gu, "#")
    .replace(/\s+/gu, " ")
    .trim();
  return sanitizeTraceText(`${kind}:${normalized || fallback}`.replace(/\d+/gu, "#"), 200) || sanitizeTraceText(`${kind}:${fallback}`, 200);
}

export function evolutionTracePath(repoRoot: string, home: string = os.homedir()): string {
  const base = path.basename(repoRoot).replace(/[^A-Za-z0-9._-]/gu, "-") || "repo";
  const digest = createHash("sha256").update(path.resolve(repoRoot)).digest("hex").slice(0, 12);
  return path.join(home, ".claude", "session-data", "swarm", "evolve-traces", `${base}-${digest}.jsonl`);
}

async function writeFullHandle(fh: fs.FileHandle, buf: Buffer): Promise<void> {
  for (let off = 0; off < buf.length; ) {
    const { bytesWritten } = await fh.write(buf, off, buf.length - off);
    if (bytesWritten <= 0) throw new Error("short write");
    off += bytesWritten;
  }
}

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

    const openFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0);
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
