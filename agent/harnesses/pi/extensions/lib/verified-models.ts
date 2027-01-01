/**
 * CLI 由来の検証済みモデル一覧(agent/scripts/fetch-harness-models.py のキャッシュ)を読む。
 *
 * Pi のモデル選択は、直前の実行で CLI が返した一覧に含まれるものだけに限定する。
 * キャッシュが無い・古い・status!=ok のときは何も許可しない(fail-closed)。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawn } from "node:child_process";

export const VERIFIED_CLIS = ["pi", "agy"] as const;
export const VERIFIED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_VERIFIED_BYTES = 2 * 1024 * 1024;
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
/**
 * session_start で一覧を取り直す最小間隔。これより新しいキャッシュは再利用する。
 * fetch は `pi --list-models` を子プロセスで起動するため、毎セッション実行すると
 * session_start が実測 ~5.7s ブロックする(ui.loop-blocked / execFileSync)。
 */
export const VERIFIED_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
/**
 * status!=ok(未ログイン等)のキャッシュを再試行する最小間隔。
 * 失敗を毎セッション取り直すと session_start が実測 5.7〜13.2s ブロックし続けるため、
 * 失敗は成功(6h)より短い 1h で再試行し、回復はその範囲で拾う。
 */
export const VERIFIED_FAILURE_RETRY_MS = 60 * 60 * 1000;

const MAX_VERIFIED_BYTES_BIGINT = BigInt(MAX_VERIFIED_BYTES);
const MAX_RECORD_CACHE_ENTRIES = 16;
const COARSE_TICK_GUARD_NS = 50_000_000n;
const REFRESH_LOCK_STALE_MS = 90_000;
const REFRESH_LOCK_FILE = ".refresh.lock";

const O_CLOEXEC = (fs.constants as Record<string, number>).O_CLOEXEC ?? 0;
const O_NOFOLLOW = (fs.constants as Record<string, number>).O_NOFOLLOW ?? 0;
const O_NONBLOCK = (fs.constants as Record<string, number>).O_NONBLOCK ?? 0;
const VERIFIED_READ_FLAGS = fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC;
const LOCK_CREATE_FLAGS =
  fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC;
let lockTokenSeq = 0;

const EFFORT_SUFFIX = /:(minimal|low|medium|high|xhigh|max)$/i;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function safeJsonParse(raw: string): unknown {
  return JSON.parse(raw, (key, value) => (DANGEROUS_KEYS.has(key) ? undefined : value));
}

export function verifiedModelDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  if (env.AGENT_MODEL_LIST_DIR) return env.AGENT_MODEL_LIST_DIR;
  return path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "agent-model-lists");
}

/**
 * SSoT の provider 名を Pi の selector provider へ読み替える。
 * Pi では OpenAI モデルは openai-codex provider(Codex ログイン)経由で提供される。
 * 思考レベル suffix(":high" 等)は選択判定の対象外なので除く。
 */
export function toPiSelector(ref: string): string {
  const bare = ref.replace(EFFORT_SUFFIX, "");
  return bare.startsWith("openai/") ? `openai-codex/${bare.slice("openai/".length)}` : bare;
}

function normalizeVerifiedSelector(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed) return "";
  const bare = trimmed.replace(EFFORT_SUFFIX, "").toLowerCase();
  const slash = bare.indexOf("/");
  if (slash > 0 && slash < bare.length - 1) {
    let provider = bare.slice(0, slash);
    if (provider === "openai") provider = "openai-codex";
    else if (provider === "antigravity") provider = "antigravity-cli";
    const model = bare.slice(slash + 1).replace(/\./g, "-");
    return `${provider}/${model}`;
  }
  return bare.replace(/\./g, "-");
}

interface VerifiedRecord {
  status?: string;
  fetched_at?: number;
  models?: unknown;
}

interface CachedVerifiedFile {
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  raw?: string;
  record: VerifiedRecord;
}

const verifiedRecordCache = new Map<string, CachedVerifiedFile>();

function touchRecordCache(key: string, entry: CachedVerifiedFile): void {
  if (verifiedRecordCache.has(key)) {
    verifiedRecordCache.delete(key);
  } else if (verifiedRecordCache.size >= MAX_RECORD_CACHE_ENTRIES) {
    const oldest = verifiedRecordCache.keys().next().value;
    if (oldest !== undefined) verifiedRecordCache.delete(oldest);
  }
  verifiedRecordCache.set(key, entry);
}

function isDefaultProductionDir(dir: string): boolean {
  if (process.env.AGENT_MODEL_LIST_DIR) return false;
  return path.resolve(dir) === path.resolve(verifiedModelDir());
}

function readVerifiedRecord(dir: string, cli: string): VerifiedRecord | undefined {
  const filePath = path.join(dir, `${cli}.json`);
  let fd: number;
  try {
    fd = fs.openSync(filePath, VERIFIED_READ_FLAGS);
  } catch {
    verifiedRecordCache.delete(filePath);
    return undefined;
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.size > MAX_VERIFIED_BYTES_BIGINT) {
      verifiedRecordCache.delete(filePath);
      return undefined;
    }

    const cached = verifiedRecordCache.get(filePath);
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const canTrustStatOnly =
      isDefaultProductionDir(dir) &&
      nowNs >= st.mtimeNs &&
      nowNs - st.mtimeNs > COARSE_TICK_GUARD_NS;

    if (
      cached &&
      canTrustStatOnly &&
      cached.ino === st.ino &&
      cached.mtimeNs === st.mtimeNs &&
      cached.ctimeNs === st.ctimeNs &&
      cached.size === st.size
    ) {
      touchRecordCache(filePath, cached);
      return cached.record;
    }

    const limit = MAX_VERIFIED_BYTES + 1;
    let buf = Buffer.allocUnsafe(Math.min(Math.max(Number(st.size) + 1, 1), limit));
    let totalBytes = 0;
    while (totalBytes < limit) {
      if (totalBytes === buf.length) {
        const grown = Buffer.allocUnsafe(Math.min(Math.max(buf.length * 2, 4096), limit));
        buf.copy(grown, 0, 0, totalBytes);
        buf = grown;
      }
      const n = fs.readSync(fd, buf, totalBytes, buf.length - totalBytes, null);
      if (n === 0) break;
      totalBytes += n;
      if (totalBytes > MAX_VERIFIED_BYTES) {
        verifiedRecordCache.delete(filePath);
        return undefined;
      }
    }

    const raw = buf.toString("utf-8", 0, totalBytes);
    if (cached && cached.raw === raw) {
      cached.ino = st.ino;
      cached.mtimeNs = st.mtimeNs;
      cached.ctimeNs = st.ctimeNs;
      cached.size = st.size;
      touchRecordCache(filePath, cached);
      return cached.record;
    }
    const parsed = safeJsonParse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      verifiedRecordCache.delete(filePath);
      return undefined;
    }
    const record = parsed as VerifiedRecord;
    touchRecordCache(filePath, {
      ino: st.ino,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      size: st.size,
      raw: canTrustStatOnly ? undefined : raw,
      record,
    });
    return record;
  } catch {
    verifiedRecordCache.delete(filePath);
    return undefined; // 欠落・破損は寄与なし(fail-closed)
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

function isValidFetchedAt(fetchedAt: unknown): fetchedAt is number {
  return typeof fetchedAt === "number" && Number.isFinite(fetchedAt) && fetchedAt > 0;
}

function isFutureClockSkew(fetchedAtSec: number, safeNowMs: number): boolean {
  return fetchedAtSec * 1000 > safeNowMs + MAX_CLOCK_SKEW_MS;
}

const verifiedNormalizedIndexCache = new WeakMap<
  Set<string>,
  { size: number; normalized: Map<string, string> }
>();

function buildNormalizedIndex(verified: Set<string>): Map<string, string> {
  const normalized = new Map<string, string>();
  for (const m of verified) {
    const key = normalizeVerifiedSelector(m);
    if (key && !normalized.has(key)) {
      normalized.set(key, m);
    }
  }
  verifiedNormalizedIndexCache.set(verified, { size: verified.size, normalized });
  return normalized;
}

function getNormalizedVerifiedIndex(verified: Set<string>): Map<string, string> {
  const cached = verifiedNormalizedIndexCache.get(verified);
  if (cached && cached.size === verified.size) {
    return cached.normalized;
  }
  return buildNormalizedIndex(verified);
}

/** 有効(status=ok かつ期限内)なキャッシュに載っているモデル selector の集合。読めなければ空集合。 */
export function loadVerifiedModels(
  now: number = Date.now(),
  dir: string = verifiedModelDir(),
): Set<string> {
  const verified = new Set<string>();
  const safeNow = Number.isFinite(now) ? now : Date.now();
  for (const cli of VERIFIED_CLIS) {
    const record = readVerifiedRecord(dir, cli);
    if (!record || record.status !== "ok" || !isValidFetchedAt(record.fetched_at)) {
      continue;
    }
    if (isFutureClockSkew(record.fetched_at, safeNow)) continue;
    if (safeNow - record.fetched_at * 1000 > VERIFIED_MAX_AGE_MS) continue;
    if (!Array.isArray(record.models)) continue;
    for (const m of record.models) {
      if (typeof m === "string") {
        const trimmed = m.trim();
        if (trimmed) verified.add(trimmed);
      }
    }
  }
  buildNormalizedIndex(verified);
  return verified;
}

/** ref を Pi selector へ正規化し、検証済み一覧に含まれる場合だけ返す。含まれなければ undefined。 */
export function pickVerified(ref: string | undefined, verified: Set<string>): string | undefined {
  if (typeof ref !== "string") return undefined;
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  const selector = toPiSelector(trimmed);
  if (verified.has(selector)) return selector;
  const normKey = normalizeVerifiedSelector(selector);
  if (normKey && getNormalizedVerifiedIndex(verified).has(normKey)) {
    return selector;
  }
  return undefined;
}

/** 全 CLI のキャッシュが `intervalMs` 以内に status=ok で取得済みか。 */
export function isVerifiedCacheFresh(
  now: number = Date.now(),
  dir: string = verifiedModelDir(),
  intervalMs: number = VERIFIED_REFRESH_INTERVAL_MS,
): boolean {
  const safeNow = Number.isFinite(now) ? now : Date.now();
  for (const cli of VERIFIED_CLIS) {
    const record = readVerifiedRecord(dir, cli);
    if (!record || record.status !== "ok" || !isValidFetchedAt(record.fetched_at)) {
      return false;
    }
    if (isFutureClockSkew(record.fetched_at, safeNow)) return false;
    if (safeNow - record.fetched_at * 1000 > intervalMs) return false;
  }
  return true;
}

/**
 * 再取得が必要な CLI 一覧。成功済みは `okIntervalMs`、未取得・失敗は
 * `failureRetryMs` を超えたら対象になる。失敗した CLI だけを fetch するため、
 * 片方が未ログインでも他方の再取得コストは増えない。
 */
export function verifiedRefetchTargets(
  now: number = Date.now(),
  dir: string = verifiedModelDir(),
  okIntervalMs: number = VERIFIED_REFRESH_INTERVAL_MS,
  failureRetryMs: number = VERIFIED_FAILURE_RETRY_MS,
): string[] {
  const due: string[] = [];
  const safeNow = Number.isFinite(now) ? now : Date.now();
  for (const cli of VERIFIED_CLIS) {
    const record = readVerifiedRecord(dir, cli);
    if (!record || !isValidFetchedAt(record.fetched_at) || isFutureClockSkew(record.fetched_at, safeNow)) {
      due.push(cli);
      continue;
    }
    const ageMs = safeNow - record.fetched_at * 1000;
    const limit = record.status === "ok" ? okIntervalMs : failureRetryMs;
    if (ageMs > limit) due.push(cli);
  }
  return due;
}

export interface VerifiedCliDiagnostic {
  cli: (typeof VERIFIED_CLIS)[number];
  status: string;
  ageSec: number | null;
  count: number;
  fresh: boolean;
  usable: boolean;
  reason?: string;
}

export function getVerifiedCacheDiagnostics(
  now: number = Date.now(),
  dir: string = verifiedModelDir(),
  intervalMs: number = VERIFIED_REFRESH_INTERVAL_MS,
): VerifiedCliDiagnostic[] {
  const safeNow = Number.isFinite(now) ? now : Date.now();
  return VERIFIED_CLIS.map((cli) => {
    const record = readVerifiedRecord(dir, cli);
    if (!record || !isValidFetchedAt(record.fetched_at)) {
      return {
        cli,
        status: typeof record?.status === "string" && record.status.trim() ? record.status.trim() : "missing",
        ageSec: null,
        count: 0,
        fresh: false,
        usable: false,
        reason: "missing_or_invalid",
      };
    }
    const ageMs = safeNow - record.fetched_at * 1000;
    if (isFutureClockSkew(record.fetched_at, safeNow)) {
      return {
        cli,
        status: typeof record.status === "string" ? record.status : "unknown",
        ageSec: Math.round(ageMs / 1000),
        count: 0,
        fresh: false,
        usable: false,
        reason: "clock_skew_future",
      };
    }
    const count = Array.isArray(record.models)
      ? record.models.filter((m): m is string => typeof m === "string" && m.trim() !== "").length
      : 0;
    const status = typeof record.status === "string" && record.status.trim() ? record.status.trim() : "unknown";
    const usable = status === "ok" && ageMs <= VERIFIED_MAX_AGE_MS;
    const fresh = status === "ok" && ageMs <= intervalMs;
    const reason = !usable
      ? status !== "ok"
        ? status
        : "expired"
      : !fresh
        ? "stale"
        : undefined;
    return {
      cli,
      status,
      ageSec: Math.max(0, Math.round(ageMs / 1000)),
      count,
      fresh,
      usable,
      ...(reason ? { reason } : {}),
    };
  });
}

const inFlightRefreshByDir = new Map<string, number>();

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err: any) {
    if (err?.code === "ESRCH") return false;
    if (err?.code === "EPERM") return true;
    return false;
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
      const rparen = stat.lastIndexOf(")");
      if (rparen !== -1) {
        const state = stat.slice(rparen + 2, rparen + 3);
        if (state === "Z" || state === "X") return false;
      }
    } catch {
      // ignore /proc read failure
    }
  }
  return true;
}

function inspectStaleLock(
  lockPath: string,
  nowMs: number,
  staleMs: number,
): { stale: boolean; dev: bigint; ino: bigint } | null {
  let fd: number;
  try {
    fd = fs.openSync(lockPath, VERIFIED_READ_FLAGS);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) return null;
    const buf = Buffer.allocUnsafe(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const lines = buf.toString("utf-8", 0, n).trim().split(/\r?\n/);
    const pid = Number(lines[0]);
    const ts = Number(lines[1]);
    const mtimeMs = Number(st.mtimeNs / 1_000_000n);
    const deadOwner = Number.isInteger(pid) && pid > 0 && !isPidAlive(pid);
    const expiredMtime = nowMs >= mtimeMs && nowMs - mtimeMs > staleMs;
    const expiredTs = Number.isFinite(ts) && ts > 0 && nowMs >= ts && nowMs - ts > staleMs;
    return {
      stale: deadOwner || expiredMtime || expiredTs,
      dev: st.dev,
      ino: st.ino,
    };
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

export function acquireRefreshLock(
  dir: string,
  now: number = Date.now(),
  staleMs: number = REFRESH_LOCK_STALE_MS,
): (() => void) | null {
  const resolvedDir = path.resolve(dir);
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const inFlightStarted = inFlightRefreshByDir.get(resolvedDir);
  if (inFlightStarted !== undefined && safeNow - inFlightStarted < staleMs) {
    return null;
  }

  try {
    fs.mkdirSync(resolvedDir, { recursive: true });
  } catch {
    return null;
  }

  const lockPath = path.join(resolvedDir, REFRESH_LOCK_FILE);
  const tryOpenExclusive = (): number | null => {
    try {
      return fs.openSync(lockPath, LOCK_CREATE_FLAGS, 0o600);
    } catch (err: any) {
      if (err?.code === "EEXIST") return null;
      throw err;
    }
  };

  const token = `${process.pid}-${Date.now().toString(36)}-${(++lockTokenSeq).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let fd: number | null = null;
  let ownedDev = 0n;
  let ownedIno = 0n;
  try {
    fd = tryOpenExclusive();
    if (fd === null) {
      const staleInfo = inspectStaleLock(lockPath, safeNow, staleMs);
      if (!staleInfo || !staleInfo.stale) {
        return null;
      }
      try {
        const cur = fs.lstatSync(lockPath, { bigint: true });
        if (cur.isFile() && cur.dev === staleInfo.dev && cur.ino === staleInfo.ino) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // another process may have already unlinked it
      }
      fd = tryOpenExclusive();
      if (fd === null) return null;
    }
    fs.writeFileSync(fd, `${process.pid}\n${safeNow}\n${token}\n`, "utf-8");
    const ownedStat = fs.fstatSync(fd, { bigint: true });
    ownedDev = ownedStat.dev;
    ownedIno = ownedStat.ino;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }

  if (inFlightRefreshByDir.size >= MAX_RECORD_CACHE_ENTRIES) {
    const oldest = inFlightRefreshByDir.keys().next().value;
    if (oldest !== undefined) inFlightRefreshByDir.delete(oldest);
  }
  inFlightRefreshByDir.set(resolvedDir, safeNow);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (inFlightRefreshByDir.get(resolvedDir) === safeNow) {
      inFlightRefreshByDir.delete(resolvedDir);
    }
    try {
      const verifyFd = fs.openSync(lockPath, VERIFIED_READ_FLAGS);
      let matches = false;
      try {
        const cur = fs.fstatSync(verifyFd, { bigint: true });
        if (cur.isFile() && cur.dev === ownedDev && cur.ino === ownedIno) {
          const vbuf = Buffer.allocUnsafe(512);
          const vn = fs.readSync(verifyFd, vbuf, 0, vbuf.length, 0);
          const vlines = vbuf.toString("utf-8", 0, vn).trim().split(/\r?\n/);
          matches = vlines[2] === token;
        }
      } finally {
        fs.closeSync(verifyFd);
      }
      if (matches) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // ignore ENOENT / ELOOP / race
    }
  };
}

export interface RefreshVerifiedModelsOptions {
  now?: number;
  dir?: string;
  intervalMs?: number;
  failureRetryMs?: number;
  /** テスト用フック。既定は python3 -I -B fetch-harness-models.py の同期実行。 */
  run?: (scriptPath: string, clis: string[]) => void;
}

/**
 * セッション開始時に CLI 一覧を取り直す。失敗しても例外は投げない(キャッシュは unavailable になる)。
 * 再取得対象が無ければ何もしない: fetch 自体が `pi --list-models` を起動するため、
 * 毎セッションの同期実行は起動を数秒ブロックする。
 */
export function refreshVerifiedModels(
  scriptPath: string,
  options: RefreshVerifiedModelsOptions = {},
): void {
  const dir = options.dir ?? verifiedModelDir();
  const targets = verifiedRefetchTargets(options.now, dir, options.intervalMs, options.failureRetryMs);
  if (targets.length === 0) return;
  let releaseLock: (() => void) | null = null;
  if (!options.run) {
    releaseLock = acquireRefreshLock(dir, options.now);
    if (!releaseLock) return;
  }
  const childEnv = options.dir ? { ...process.env, AGENT_MODEL_LIST_DIR: dir } : undefined;
  const run =
    options.run ??
    ((p: string, clis: string[]) => {
      execFileSync("python3", ["-I", "-B", p, ...clis], {
        stdio: ["ignore", "ignore", "ignore"],
        timeout: 60_000,
        ...(childEnv ? { env: childEnv } : {}),
      });
    });
  try {
    run(scriptPath, targets);
  } catch {
    // fetch 失敗時は fetch-harness-models.py が unavailable を書くため、古い一覧は使われない
  } finally {
    if (releaseLock) releaseLock();
  }
}

/**
 * Non-blocking background refresh for `session_start` so stale caches never stall
 * interactive/RPC/print startup by several seconds.
 */
export function refreshVerifiedModelsAsync(
  scriptPath: string,
  options: Omit<RefreshVerifiedModelsOptions, "run"> & {
    spawnBg?: (scriptPath: string, clis: string[]) => void;
    useLock?: boolean;
  } = {},
): void {
  const dir = options.dir ?? verifiedModelDir();
  const targets = verifiedRefetchTargets(options.now, dir, options.intervalMs, options.failureRetryMs);
  if (targets.length === 0) return;

  // Custom spawnBg callers (unit tests) bypass lockfile by default so mocks never leak .refresh.lock.
  const useLock = options.useLock ?? !options.spawnBg;
  let releaseLock: (() => void) | null = null;
  if (useLock) {
    releaseLock = acquireRefreshLock(dir, options.now);
    if (!releaseLock) return;
  }

  const childEnv = options.dir ? { ...process.env, AGENT_MODEL_LIST_DIR: dir } : undefined;
  const spawnBg =
    options.spawnBg ??
    ((p: string, clis: string[]) => {
      const child = spawn("python3", ["-I", "-B", p, ...clis], {
        stdio: "ignore",
        detached: true,
        ...(childEnv ? { env: childEnv } : {}),
      });
      const release = releaseLock;
      if (release) {
        child.once("exit", release);
        child.once("error", release);
      } else {
        child.on("error", () => {});
      }
      child.unref();
    });
  try {
    spawnBg(scriptPath, targets);
    if (options.spawnBg && releaseLock) {
      releaseLock();
    }
  } catch {
    if (releaseLock) releaseLock();
    // best effort: stale cache remains ignored by loadVerifiedModels
  }
}
