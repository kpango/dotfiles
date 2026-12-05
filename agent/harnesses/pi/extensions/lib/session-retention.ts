/**
 * Pi セッション履歴の保持ポリシー。
 *
 * `~/.pi/agent/sessions/<project>/<timestamp>_<id>.jsonl` は巨大な tool 出力を
 * そのまま含むため(実測 1 セッション 417MB)、無制限に溜まる。移行前ホスト(19.0.1)には
 * 保持設定が無かった(現行ホストでは未検証)ので、明示的に指定されたときだけ古いセッションを削除する。
 * 既定は dry-run で、`apply` を渡したときだけ実削除する。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Pi のプロジェクト別セッションディレクトリ名(`~/go/src/x` -> `-go-src-x`、`/tmp` -> `-tmp`)。 */
export function sessionProjectDirName(cwd: string, home: string = os.homedir()): string {
  const absolute = path.resolve(cwd);
  const rel = path.relative(home, absolute);
  const base = rel && !rel.startsWith("..") ? rel : absolute;
  return `-${base.split(path.sep).filter(Boolean).join("-")}`;
}

export type SessionPruneReason = "ttl" | "quota" | "orphan-lock";

export interface SessionPruneOptions {
  /** これより古いセッションを対象にする。 */
  olderThanMs: number;
  now?: number;
  /** 対象を 1 プロジェクトディレクトリに限定する。 */
  projectDir?: string;
  /** true のときだけ実際に削除する。既定は dry-run。 */
  apply?: boolean;
  /** 全体のディスク容量上限 (bytes)。high/low 未指定時の上限として扱う。 */
  maxTotalBytes?: number;
  /** 合計バイト数がこれを超えると quota eviction を発動する。 */
  highWatermarkBytes?: number;
  /** quota eviction 発動時にここまで削減する目標バイト数。 */
  lowWatermarkBytes?: number;
  /** プロジェクトあたりの保持セッション数上限。 */
  maxSessionsPerProject?: number;
  /** 保護対象のセッション名・ファイル名・パス一覧。 */
  pinnedSessions?: ReadonlyArray<string> | ReadonlySet<string>;
  /** 現在アクティブなセッションのファイルパスまたはセッション名。 */
  activeSessionFile?: string;
  /** 本体 .jsonl が無い孤立ロックファイルを掃除するか (既定 true)。 */
  reapOrphanLocks?: boolean;
}

export interface SessionPruneTarget {
  session: string;
  bytes: number;
  paths: string[];
  reason?: SessionPruneReason;
}

export interface SessionPruneResult {
  targets: SessionPruneTarget[];
  freedBytes: number;
  applied: boolean;
  reason?: SessionPruneReason;
  skippedPinned?: number;
  skippedActiveLock?: number;
}

function isValidProjectDirSegment(segment: string): boolean {
  if (typeof segment !== "string" || segment.length === 0) return false;
  if (segment === "." || segment === "..") return false;
  if (segment.includes("/") || segment.includes("\\") || segment.includes("\0")) return false;
  return true;
}

function resolveProjectDir(root: string, projectDir: string): string | null {
  if (!isValidProjectDirSegment(projectDir)) return null;
  const absRoot = path.resolve(root);
  const candidate = path.resolve(absRoot, projectDir);
  if (path.dirname(candidate) !== absRoot) return null;

  let candLstat: fs.Stats;
  try {
    candLstat = fs.lstatSync(candidate);
  } catch {
    return null;
  }
  if (candLstat.isSymbolicLink() || !candLstat.isDirectory()) return null;

  let realRoot = absRoot;
  let realCandidate = candidate;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch {
    return null;
  }
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch {
    return null;
  }

  const rel = path.relative(realRoot, realCandidate);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || rel.includes(path.sep)) {
    return null;
  }
  return candidate;
}

function sizeOf(target: string): number {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return 0;
    if (!stat.isDirectory()) return stat.size;
    let total = 0;
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const child = path.join(target, entry.name);
      if (entry.isDirectory()) {
        total += sizeOf(child);
      } else {
        try {
          const childStat = fs.lstatSync(child);
          if (!childStat.isSymbolicLink()) total += childStat.size;
        } catch {
          // skip disappearing entry
        }
      }
    }
    return total;
  } catch {
    return 0;
  }
}

function isLockFileLive(lockPath: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockPath);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return false;

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(lockPath, openFlags);
  } catch {
    return false;
  }

  let raw = "";
  try {
    const buf = Buffer.allocUnsafe(256);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return false;
    raw = buf.subarray(0, bytesRead).toString("utf8").trim();
  } catch {
    return false;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }

  if (!raw) return false;

  let pid = NaN;
  if (/^\d+$/.test(raw)) {
    pid = Number(raw);
  } else if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed?.pid === "number") {
        pid = parsed.pid;
      }
    } catch {
      return false;
    }
  } else {
    return false;
  }

  if (!Number.isSafeInteger(pid) || pid <= 0) return false;

  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

function addProtectedIdentifier(set: Set<string>, raw: string): void {
  const trimmed = raw.trim();
  if (!trimmed) return;
  set.add(trimmed);
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    const resolved = path.resolve(trimmed);
    set.add(resolved);
    try {
      set.add(fs.realpathSync(resolved));
    } catch {
      // path may not exist on disk
    }
  }
}

function buildIdentifierSet(items: ReadonlyArray<string> | ReadonlySet<string> | undefined): Set<string> {
  const set = new Set<string>();
  if (!items) return set;
  for (const item of items) {
    if (typeof item === "string") {
      addProtectedIdentifier(set, item);
    }
  }
  return set;
}

function matchesIdentifierSet(
  set: Set<string>,
  entryName: string,
  base: string,
  sessionFile: string,
  realProject: string | null,
): boolean {
  if (set.size === 0) return false;
  if (set.has(entryName) || set.has(base) || set.has(sessionFile)) return true;
  const resolved = path.resolve(sessionFile);
  if (set.has(resolved)) return true;
  if (realProject) {
    const realFile = path.join(realProject, entryName);
    if (set.has(realFile)) return true;
  }
  return false;
}

function isSidecarPinned(project: string, entryName: string, base: string, entryNames: Set<string>): boolean {
  if (
    entryNames.has(`${entryName}.pinned`) ||
    entryNames.has(`${base}.pinned`) ||
    entryNames.has(`.${entryName}.pinned`) ||
    entryNames.has(`.${base}.pinned`)
  ) {
    return true;
  }
  if (entryNames.has(base)) {
    const markerPath = path.join(project, base, ".pinned");
    try {
      const st = fs.lstatSync(markerPath);
      if (!st.isSymbolicLink()) return true;
    } catch {
      // not pinned
    }
  }
  return false;
}

function safeRemoveDirBottomUp(dirPath: string, expectedDev: number, expectedIno: number): void {
  const preStat = fs.lstatSync(dirPath);
  if (
    preStat.isSymbolicLink() ||
    !preStat.isDirectory() ||
    preStat.dev !== expectedDev ||
    preStat.ino !== expectedIno
  ) {
    return;
  }

  const dir = fs.opendirSync(dirPath);
  try {
    let entry: fs.Dirent | null;
    while ((entry = dir.readSync()) !== null) {
      const childPath = path.join(dirPath, entry.name);
      let childStat: fs.Stats;
      try {
        childStat = fs.lstatSync(childPath);
      } catch {
        continue;
      }
      if (childStat.isSymbolicLink()) {
        continue;
      }
      if (childStat.isDirectory()) {
        safeRemoveDirBottomUp(childPath, childStat.dev, childStat.ino);
      } else {
        const recheck = fs.lstatSync(childPath);
        if (!recheck.isSymbolicLink() && recheck.dev === childStat.dev && recheck.ino === childStat.ino) {
          fs.unlinkSync(childPath);
        }
      }
    }
  } finally {
    dir.closeSync();
  }

  const postStat = fs.lstatSync(dirPath);
  if (
    !postStat.isSymbolicLink() &&
    postStat.isDirectory() &&
    postStat.dev === expectedDev &&
    postStat.ino === expectedIno
  ) {
    fs.rmdirSync(dirPath);
  }
}

function safeRemovePath(targetPath: string): void {
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    safeRemoveDirBottomUp(targetPath, stat.dev, stat.ino);
    return;
  }
  fs.unlinkSync(targetPath);
}

interface SessionCandidate {
  project: string;
  session: string;
  bytes: number;
  paths: string[];
  mtimeMs: number;
  pinned: boolean;
  activeOrLocked: boolean;
}

function collectSessionArtifacts(
  project: string,
  entryName: string,
  sessionFile: string,
  stat: fs.Stats,
  entryNames: Set<string>,
): { bytes: number; paths: string[]; lockPath: string | null } {
  const base = entryName.slice(0, -".jsonl".length);
  const lockName = `.${entryName}.lock.os`;
  const paths = [sessionFile];
  let bytes = stat.size;

  if (entryNames.has(base)) {
    const sidecar = path.join(project, base);
    try {
      const sidecarStat = fs.lstatSync(sidecar);
      if (!sidecarStat.isSymbolicLink() && (sidecarStat.isDirectory() || sidecarStat.isFile())) {
        paths.push(sidecar);
        bytes += sizeOf(sidecar);
      }
    } catch {
      // skip disappearing entry
    }
  }

  let lockPath: string | null = null;
  if (entryNames.has(lockName)) {
    const candidateLock = path.join(project, lockName);
    try {
      const lockStat = fs.lstatSync(candidateLock);
      if (!lockStat.isSymbolicLink() && (lockStat.isFile() || lockStat.isDirectory())) {
        paths.push(candidateLock);
        bytes += sizeOf(candidateLock);
        lockPath = candidateLock;
      }
    } catch {
      // skip disappearing entry
    }
  }

  return { bytes, paths, lockPath };
}

/**
 * 古いセッションを列挙し、`apply` 指定時のみ削除する。
 * 現在進行中のセッションは mtime が新しいため対象にならない。
 * `maxTotalBytes` / `highWatermarkBytes` / `lowWatermarkBytes` / `maxSessionsPerProject`
 * 指定時はハイブリッドで容量ベースの削除も行い、`.pinned` / `pinnedSessions` / `activeSessionFile` /
 * 有効 PID ロックを持つセッションは保護する。
 */
export function pruneSessions(root: string, options: SessionPruneOptions): SessionPruneResult {
  const now = options.now ?? Date.now();
  const cutoff = Number.isFinite(options.olderThanMs) ? now - options.olderThanMs : -Infinity;
  const apply = options.apply === true;
  const hasByteQuota =
    options.highWatermarkBytes !== undefined || options.maxTotalBytes !== undefined;
  const hasCountQuota =
    typeof options.maxSessionsPerProject === "number" && Number.isFinite(options.maxSessionsPerProject);
  const hasQuotaOptions = hasByteQuota || hasCountQuota;

  const pinnedSet = buildIdentifierSet(options.pinnedSessions);
  const activeSet = new Set<string>();
  if (typeof options.activeSessionFile === "string") {
    addProtectedIdentifier(activeSet, options.activeSessionFile);
  }

  let projects: string[] = [];
  if (options.projectDir !== undefined) {
    const resolved = resolveProjectDir(root, options.projectDir);
    if (!resolved) {
      return { targets: [], freedBytes: 0, applied: apply, skippedPinned: 0, skippedActiveLock: 0 };
    }
    projects = [resolved];
  } else {
    try {
      projects = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((e) => !e.isSymbolicLink() && e.isDirectory() && !e.name.startsWith("."))
        .map((e) => path.join(root, e.name));
    } catch {
      projects = [];
    }
  }

  const targets: SessionPruneTarget[] = [];
  let freedBytes = 0;
  let skippedPinned = 0;
  let skippedActiveLock = 0;
  let totalSurvivingBytes = 0;
  const projectCandidates = new Map<string, SessionCandidate[]>();
  const projectTotalCounts = new Map<string, number>();

  for (const project of projects) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(project, { withFileTypes: true });
    } catch {
      continue;
    }
    let realProject: string | null = null;
    if (pinnedSet.size > 0 || activeSet.size > 0) {
      try {
        realProject = fs.realpathSync(project);
      } catch {
        realProject = null;
      }
    }

    const entryNames = new Set(entries.map((e) => e.name));
    const survivors: SessionCandidate[] = [];
    let projectSurvivorCount = 0;

    for (const entry of entries) {
      if (entry.name.endsWith(".jsonl")) {
        const sessionFile = path.join(project, entry.name);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(sessionFile);
        } catch {
          continue;
        }
        if (stat.isSymbolicLink() || !stat.isFile()) continue;

        const base = entry.name.slice(0, -".jsonl".length);
        const lockName = `.${entry.name}.lock.os`;
        const isOld = stat.mtimeMs < cutoff;

        if (!isOld && !hasQuotaOptions) {
          continue;
        }

        const pinned =
          isSidecarPinned(project, entry.name, base, entryNames) ||
          matchesIdentifierSet(pinnedSet, entry.name, base, sessionFile, realProject);
        const lockCandidate = entryNames.has(lockName) ? path.join(project, lockName) : null;
        const activeOrLocked =
          matchesIdentifierSet(activeSet, entry.name, base, sessionFile, realProject) ||
          (lockCandidate !== null && isLockFileLive(lockCandidate));

        if (isOld) {
          if (pinned) {
            skippedPinned++;
            if (hasQuotaOptions) {
              const { bytes } = collectSessionArtifacts(project, entry.name, sessionFile, stat, entryNames);
              totalSurvivingBytes += bytes;
              projectSurvivorCount++;
            }
            continue;
          }
          if (activeOrLocked) {
            skippedActiveLock++;
            if (hasQuotaOptions) {
              const { bytes } = collectSessionArtifacts(project, entry.name, sessionFile, stat, entryNames);
              totalSurvivingBytes += bytes;
              projectSurvivorCount++;
            }
            continue;
          }

          const { bytes, paths } = collectSessionArtifacts(project, entry.name, sessionFile, stat, entryNames);
          targets.push({ session: entry.name, bytes, paths, reason: "ttl" });
          freedBytes += bytes;
          continue;
        }

        // Surviving TTL when hasQuotaOptions is true
        const { bytes, paths } = collectSessionArtifacts(project, entry.name, sessionFile, stat, entryNames);
        totalSurvivingBytes += bytes;
        projectSurvivorCount++;
        survivors.push({
          project,
          session: entry.name,
          bytes,
          paths,
          mtimeMs: stat.mtimeMs,
          pinned,
          activeOrLocked,
        });
      }
    }

    if (options.reapOrphanLocks !== false) {
      for (const entry of entries) {
        if (!entry.name.startsWith(".") || !entry.name.endsWith(".jsonl.lock.os")) continue;
        const pairedName = entry.name.slice(1, -".lock.os".length);
        if (entryNames.has(pairedName)) continue;
        const lockPath = path.join(project, entry.name);
        let lockStat: fs.Stats;
        try {
          lockStat = fs.lstatSync(lockPath);
        } catch {
          continue;
        }
        if (lockStat.isSymbolicLink() || !lockStat.isFile()) continue;
        if (isLockFileLive(lockPath)) {
          skippedActiveLock++;
          continue;
        }
        targets.push({ session: entry.name, bytes: lockStat.size, paths: [lockPath], reason: "orphan-lock" });
        freedBytes += lockStat.size;
      }
    }

    if (hasQuotaOptions) {
      projectCandidates.set(project, survivors);
      projectTotalCounts.set(project, projectSurvivorCount);
    }
  }

  if (hasQuotaOptions) {
    const evictedSessions = new Set<SessionCandidate>();
    const countedProtected = new Set<SessionCandidate>();

    const recordProtectedSkip = (cand: SessionCandidate): void => {
      if (countedProtected.has(cand)) return;
      countedProtected.add(cand);
      if (cand.pinned) {
        skippedPinned++;
      } else if (cand.activeOrLocked) {
        skippedActiveLock++;
      }
    };

    if (hasCountQuota) {
      const maxPerProject = Math.max(0, Math.floor(options.maxSessionsPerProject!));
      for (const [project, survivors] of projectCandidates) {
        let count = projectTotalCounts.get(project) ?? 0;
        if (count <= maxPerProject) continue;
        const sorted = [...survivors].sort((a, b) => a.mtimeMs - b.mtimeMs || a.session.localeCompare(b.session));
        for (const cand of sorted) {
          if (count <= maxPerProject) break;
          if (cand.pinned || cand.activeOrLocked) {
            recordProtectedSkip(cand);
            continue;
          }
          evictedSessions.add(cand);
          targets.push({ session: cand.session, bytes: cand.bytes, paths: cand.paths, reason: "quota" });
          freedBytes += cand.bytes;
          totalSurvivingBytes -= cand.bytes;
          count--;
        }
      }
    }

    if (hasByteQuota) {
      const highWatermark = options.highWatermarkBytes ?? options.maxTotalBytes!;
      const lowWatermark =
        options.lowWatermarkBytes !== undefined
          ? Math.min(options.lowWatermarkBytes, highWatermark)
          : options.highWatermarkBytes !== undefined && options.maxTotalBytes !== undefined
            ? Math.min(options.maxTotalBytes, highWatermark)
            : highWatermark;

      if (totalSurvivingBytes > highWatermark) {
        const allRemaining: SessionCandidate[] = [];
        for (const survivors of projectCandidates.values()) {
          for (const cand of survivors) {
            if (!evictedSessions.has(cand)) {
              allRemaining.push(cand);
            }
          }
        }
        allRemaining.sort((a, b) => a.mtimeMs - b.mtimeMs || a.session.localeCompare(b.session));
        for (const cand of allRemaining) {
          if (totalSurvivingBytes <= lowWatermark) break;
          if (cand.pinned || cand.activeOrLocked) {
            recordProtectedSkip(cand);
            continue;
          }
          evictedSessions.add(cand);
          targets.push({ session: cand.session, bytes: cand.bytes, paths: cand.paths, reason: "quota" });
          freedBytes += cand.bytes;
          totalSurvivingBytes -= cand.bytes;
        }
      }
    }
  }

  if (apply) {
    for (const target of targets) {
      for (const p of target.paths) {
        try {
          safeRemovePath(p);
        } catch {
          // 削除できなかったものは次回に回す
        }
      }
    }
  }

  const primaryReason: SessionPruneReason | undefined =
    targets.length > 0 ? targets[0]?.reason : undefined;

  return {
    targets,
    freedBytes,
    applied: apply,
    ...(primaryReason !== undefined ? { reason: primaryReason } : {}),
    skippedPinned,
    skippedActiveLock,
  };
}

/** 既定の保持日数。移行前ホスト(19.0.1)に保持設定が無かった(現行ホストでは未検証)ため、この拡張が起動時に適用する。 */
export const DEFAULT_SESSION_RETENTION_DAYS = 30;

/**
 * `PI_SESSION_RETENTION_DAYS` を解釈する。未設定は既定 30 日、`0`/`off` は無効、
 * 不正値は既定へフォールバックする(空文字も既定)。
 */
export function resolveRetentionDays(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_SESSION_RETENTION_DAYS;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "off" || normalized === "0") return 0;
  const days = Number(normalized);
  if (!Number.isFinite(days) || days < 1) return DEFAULT_SESSION_RETENTION_DAYS;
  return Math.floor(days);
}
