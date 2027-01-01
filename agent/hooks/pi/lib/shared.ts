/**
 * pi向けdecide.py委譲shim(agent/hooks/pi/配下)が共有するヘルパー関数。
 *
 * 注意: このファイルはPiの拡張機能ディスカバリの対象にしてはならない。
 * `pi/extensions/lib/` サブディレクトリ(本ファイルの旧配置場所。現在は
 * `~/.pi/agent/extensions/lib` へper-file symlinkされるagent/hooks/pi/lib/が実体)に
 * `index.ts`/`index.js`/`package.json`(`pi.extensions`宣言付き)を置くと、そのサブディレクトリ
 * 自体が独立した拡張機能エントリとして扱われてしまう(`@earendil-works/pi-coding-agent` の
 * `discoverExtensionsInDir`/`resolveExtensionEntries` 実装を直読して確認済み、2026-09-03)。
 * このファイルは他の拡張機能ファイルから相対importされる通常のモジュールとしてのみ機能し、
 * default exportを持たない(意図的)。
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT_CACHE = new Map<string, string>();
const MAX_REPO_ROOT_CACHE_SIZE = 64;

/**
 * 呼び出し元の拡張機能ファイルから見たdotfilesリポジトリのrootを解決する。
 *
 * 呼び出し元(security-gate.ts・graphify-hint.ts・auto-memory.ts)は `~/.pi/agent/extensions/*.ts`
 * (通常インストール経路、agent/hooks/pi/*.tsへのper-file symlink、2026-09-03以降は
 * claude/agy側と同型のmerged directory — ディレクトリ自体は実体でファイル単位のsymlinkのみ)
 * として実行されるため、realpath でsymlinkを物理解決してから遡る必要がある(2026-09-03以前は
 * 3ファイルに一字一句同一のこの関数が独立にコピーされていたものを統合、
 * agent-hooks-and-pi-agents-unificationミッションで`pi/extensions/*.ts`から
 * `agent/hooks/pi/*.ts`へ実体移動したため階層が1段深くなった: 旧配置
 * `pi/extensions/<file>.ts`(repo rootまで2階層)→ 新配置`agent/hooks/pi/<file>.ts`
 * (repo rootまで3階層)。
 *
 * **realpathSyncを`dirname`より先に、ファイルパス自身へ適用する**(bash側のCRITICAL修正
 * 〈`readlink -f`をfile自身へ先に適用してから`dirname`する〉と同じ理由・同じ順序)。
 * `import.meta.url`(=callerUrl)がbun/nodeの実装により既にsymlink解決済みのパスを返す場合は
 * このrealpathSyncは冪等な no-op だが、将来のbun/nodeバージョンでこの挙動が変わり
 * callerUrlが未解決のmerged directory側パスを返すようになった場合でも、ここで
 * ファイル自身のsymlinkを解決してから`dirname`するため正しいrepo rootへ到達できる
 * (2026-09-03 Phase 4.5 Round 2レビューで指摘: 現行bun/node実装での実機確認のみに依拠せず、
 * bashと同じ「dirnameより先にファイル自身のsymlinkを解決する」順序へ揃えることでバージョン
 * 依存の前提を除去する)。
 *
 * `callerUrl` には呼び出し元で `import.meta.url` を渡すこと — このファイル自身の
 * `import.meta.url` を使うと `lib/` という1階層分ずれた場所を起点に解決してしまう。
 */
export function repoRoot(callerUrl: string): string | null {
  const cached = REPO_ROOT_CACHE.get(callerUrl);
  if (cached !== undefined) {
    REPO_ROOT_CACHE.delete(callerUrl);
    REPO_ROOT_CACHE.set(callerUrl, cached);
    return cached;
  }
  try {
    const filePath = fs.realpathSync(fileURLToPath(callerUrl));
    const here = path.dirname(filePath);
    const resolved = path.resolve(here, "..", "..", "..");
    if (REPO_ROOT_CACHE.size >= MAX_REPO_ROOT_CACHE_SIZE) {
      const oldestKey = REPO_ROOT_CACHE.keys().next().value;
      if (oldestKey !== undefined) REPO_ROOT_CACHE.delete(oldestKey);
    }
    REPO_ROOT_CACHE.set(callerUrl, resolved);
    return resolved;
  } catch {
    return null;
  }
}

/**
 * `agent/scripts/hooks/decide.py` を呼び出し、標準入力にJSONで渡した `request` の判定結果を
 * 標準出力からJSON.parseして返す共有ヘルパー。
 *
 * 2026-09-03以前、security-gate.ts・auto-memory.ts・graphify-hint.ts に execFileSync + JSON.parse +
 * try/catch fail-open という同型のパターン(decide.pyのパスもpath.join(root, "agent", "scripts",
 * "hooks", "decide.py")で同一)が戻り値の型だけを変えてそれぞれ独立に実装されていたものを統合した。
 *
 * decide.py 自体が見つからない/起動できない/クラッシュした場合は fail-open し、呼び出し元が
 * 渡した `fallback` をそのまま返す(致命的にしない、claude/agyシムと同じ方針)。
 */
interface CacheEntry<T> {
  value: T;
  timestamp: number;
}

interface StatCacheEntry {
  sig: string;
  timestamp: number;
}

export interface CallDecideOptions {
  maxCacheSize?: number;
  cacheTtlMs?: number;
  statCacheTtlMs?: number;
}

const DECIDE_CACHE = new Map<string, CacheEntry<unknown>>();
const STAT_EPOCH_CACHE = new Map<string, StatCacheEntry>();
const CACHE_TTL_MS = 60_000; // 60s TTL
const STAT_CACHE_TTL_MS = 1_000; // ~1s stat epoch cache TTL
const MAX_CACHE_SIZE = 500;
const MAX_STAT_CACHE_SIZE = 128;
const MAX_CACHE_PAYLOAD_BYTES = 64 * 1024; // 64 KiB

export function clearDecideCache(): void {
  DECIDE_CACHE.clear();
  REPO_ROOT_CACHE.clear();
  STAT_EPOCH_CACHE.clear();
}

export function getDecideCacheSize(): number {
  return DECIDE_CACHE.size;
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalize(item)));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) {
      sorted[key] = canonicalize(v);
    }
  }
  return sorted;
}

function getFileStatSignature(filePath: string, now: number, statTtlMs: number): string {
  const cached = STAT_EPOCH_CACHE.get(filePath);
  if (cached !== undefined && now - cached.timestamp < statTtlMs) {
    return cached.sig;
  }
  let sig: string;
  try {
    const st = fs.statSync(filePath);
    sig = `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch {
    sig = "missing";
  }
  if (STAT_EPOCH_CACHE.size >= MAX_STAT_CACHE_SIZE) {
    for (const [k, entry] of STAT_EPOCH_CACHE) {
      if (now - entry.timestamp >= statTtlMs) {
        STAT_EPOCH_CACHE.delete(k);
      }
    }
    while (STAT_EPOCH_CACHE.size >= MAX_STAT_CACHE_SIZE) {
      const oldestKey = STAT_EPOCH_CACHE.keys().next().value;
      if (oldestKey === undefined) break;
      STAT_EPOCH_CACHE.delete(oldestKey);
    }
  }
  STAT_EPOCH_CACHE.delete(filePath);
  STAT_EPOCH_CACHE.set(filePath, { sig, timestamp: now });
  return sig;
}

function computeCacheEpoch(
  decidePy: string,
  request: Record<string, unknown>,
  now: number,
  statTtlMs: number,
): string {
  const envSig = [
    process.env.AGENT_DECIDE_DAEMON ?? "",
    process.env.AGENT_DECIDE_NO_DAEMON ?? "",
    process.env.AGENT_DECIDE_SOCK ?? "",
  ].join("\x1f");
  const parts = [envSig, getFileStatSignature(decidePy, now, statTtlMs)];
  if (typeof request.rules_file === "string" && request.rules_file.length > 0) {
    parts.push(`rules:${getFileStatSignature(request.rules_file, now, statTtlMs)}`);
  }
  if (typeof request.vald_rules_file === "string" && request.vald_rules_file.length > 0) {
    parts.push(`vald:${getFileStatSignature(request.vald_rules_file, now, statTtlMs)}`);
  }
  return parts.join("\x1e");
}

/**
 * `agent/scripts/hooks/decide.py` を呼び出し、標準入力にJSONで渡した `request` の判定結果を
 * 標準出力からJSON.parseして返す共有ヘルパー。
 *
 * 高頻度な tool_call での Python 起動コストを排除するため、LRU / TTL 付きインメモリキャッシュを
 * 備え、同一判定リクエストはサブミリ秒（<0.1ms）で高速返却する。
 *
 * デーモン(decide_daemon.py)の fast path は decide.py 側が試行する(接続先の身元[exe が python・argv に -I を含む・環境変数に PYTHON 系・LD_ 系が無い・systemd cgroup]と
 * コード署名の検証、判定が同一になる要求だけを送る適格性判定、不可なら in-process 評価へのフォールバックを全て
 * Python 側の1箇所で行う)。TS から直接ソケットを使うと同じ検証を二重実装することになるため
 * 意図的に使わない。fast path は opt-in(AGENT_DECIDE_DAEMON=1 を明示したときだけ。既定 off)で、
 * AGENT_DECIDE_NO_DAEMON=1 はそれより優先する kill switch。どちらも子プロセスへそのまま継承される。
 */
export function callDecide<T>(
  root: string,
  request: Record<string, unknown>,
  fallback: T,
  opts?: CallDecideOptions,
): T {
  try {
    const payload = JSON.stringify(request);
    if (typeof payload !== "string") {
      return fallback;
    }

    const decidePy = path.join(root, "agent", "scripts", "hooks", "decide.py");
    const ttlMs = opts?.cacheTtlMs ?? CACHE_TTL_MS;
    const maxCacheSize = opts?.maxCacheSize ?? MAX_CACHE_SIZE;
    const statTtlMs = opts?.statCacheTtlMs ?? STAT_CACHE_TTL_MS;
    const cacheable = maxCacheSize > 0 && Buffer.byteLength(payload, "utf8") <= MAX_CACHE_PAYLOAD_BYTES;

    let cacheKey: string | null = null;
    if (cacheable) {
      const now = performance.now();
      const epoch = computeCacheEpoch(decidePy, request, now, statTtlMs);
      const canonicalRequest = JSON.stringify(canonicalize(request));
      cacheKey = createHash("sha256")
        .update(root)
        .update("\0")
        .update(epoch)
        .update("\0")
        .update(canonicalRequest)
        .digest("hex");

      const cached = DECIDE_CACHE.get(cacheKey);
      if (cached !== undefined) {
        if (now - cached.timestamp < ttlMs) {
          DECIDE_CACHE.delete(cacheKey);
          DECIDE_CACHE.set(cacheKey, cached);
          return structuredClone(cached.value) as T;
        }
        DECIDE_CACHE.delete(cacheKey);
      }
    }

    const out = execFileSync("python3", ["-I", "-B", decidePy], {
      input: payload,
      encoding: "utf-8",
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    });
    const parsed = JSON.parse(out) as T;

    if (cacheable && cacheKey !== null) {
      const storeTime = performance.now();
      if (DECIDE_CACHE.size >= maxCacheSize) {
        for (const [k, entry] of DECIDE_CACHE) {
          if (storeTime - entry.timestamp >= ttlMs) {
            DECIDE_CACHE.delete(k);
          }
        }
        while (DECIDE_CACHE.size >= maxCacheSize) {
          const oldestKey = DECIDE_CACHE.keys().next().value;
          if (oldestKey === undefined) break;
          DECIDE_CACHE.delete(oldestKey);
        }
      }
      DECIDE_CACHE.delete(cacheKey);
      DECIDE_CACHE.set(cacheKey, { value: structuredClone(parsed), timestamp: storeTime });
    }

    return parsed;
  } catch {
    return fallback;
  }
}
