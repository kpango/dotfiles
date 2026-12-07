/**
 * 大きな JSON ペイロードを保存・転送できるサイズに丸める共通ポリシー。
 *
 * journal / mesh / observation など層ごとに「メッセージ全体の型」は意図的に異なる
 * (追記専用 JSONL、protobuf 風 payload、行プロトコル)。共通化できるのは型ではなく
 * 「上限バイト数を超えたら preview + truncated フラグへ置き換え、復元不能であることを
 * 呼び出し側へ明示する」という丸め方なので、そこだけをここに集約する。
 */

import { canonicalizeJson } from "./canonical-json";

export interface BoundedJsonOptions {
  /** これ以下のバイト数ならそのまま返す。 */
  maxBytes: number;
  /** 上限超過時に残す最大文字数(UTF-16 コード単位、サロゲート分割なし)。 */
  previewChars: number;
  /** 上限超過時の preview 最大 UTF-8 バイト数。 */
  maxPreviewBytes?: number;
  /** `true` のとき先頭と末尾の両方を残し、中央を `separator` で省略する。 */
  headTail?: boolean;
  /** `headTail` 時の省略区切り文字列(既定: `"..."`)。 */
  separator?: string;
  /** `true` のとき `JSON.stringify` 失敗時に `canonicalizeJson` へフォールバックする。 */
  fallbackCanonical?: boolean;
}

export interface BoundedJsonPayload {
  /** 元の値、または `{truncated, bytes, preview}`。 */
  value: unknown;
  truncated: boolean;
  /** JSON 表現のバイト数(直列化できない場合は 0)。 */
  bytes: number;
}

const utf8Encoder = new TextEncoder();

function toWellFormedString(input: string): string {
  return typeof input.toWellFormed === "function" ? input.toWellFormed() : input;
}

function sliceHeadCharsSafe(safe: string, maxChars: number): string {
  if (maxChars <= 0 || safe.length === 0) return "";
  if (!Number.isFinite(maxChars) || safe.length <= maxChars) return safe;
  let end = Math.floor(maxChars);
  const last = safe.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return safe.slice(0, end);
}

function sliceTailCharsSafe(safe: string, maxChars: number): string {
  if (maxChars <= 0 || safe.length === 0) return "";
  if (!Number.isFinite(maxChars) || safe.length <= maxChars) return safe;
  let start = safe.length - Math.floor(maxChars);
  const first = safe.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start++;
  return safe.slice(start);
}

function truncateCharsHeadTail(safe: string, maxChars: number, separator = "..."): string {
  if (maxChars <= 0 || safe.length === 0) return "";
  if (!Number.isFinite(maxChars) || safe.length <= maxChars) return safe;
  const cap = Math.floor(maxChars);
  const sep = toWellFormedString(separator);
  if (cap <= sep.length) return sliceHeadCharsSafe(safe, cap);
  const avail = cap - sep.length;
  const headLen = Math.ceil(avail / 2);
  const tailLen = avail - headLen;
  return sliceHeadCharsSafe(safe, headLen) + sep + sliceTailCharsSafe(safe, tailLen);
}

/**
 * 文字列の先頭を `maxBytes` UTF-8 バイト以内にサロゲートペア・マルチバイト文字を
 * 分断せず切り詰める。孤立サロゲートは `toWellFormed()` で U+FFFD へ正規化する。
 */
export function truncateUtf8Head(input: string, maxBytes: number): string {
  const safe = toWellFormedString(input);
  if (maxBytes <= 0 || Number.isNaN(maxBytes) || safe.length === 0) return "";
  if (!Number.isFinite(maxBytes)) return safe;
  const cap = Math.floor(maxBytes);
  if (safe.length * 3 <= cap || Buffer.byteLength(safe, "utf8") <= cap) return safe;
  const buf = new Uint8Array(cap);
  const { read } = utf8Encoder.encodeInto(safe, buf);
  let cut = read;
  if (cut > 0 && cut < safe.length) {
    const prev = safe.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) cut--;
  }
  return safe.slice(0, cut);
}

function truncateUtf8Tail(safe: string, maxBytes: number): string {
  if (maxBytes <= 0 || Number.isNaN(maxBytes) || safe.length === 0) return "";
  const cap = Math.floor(maxBytes);
  let bytes = 0;
  let idx = safe.length;
  while (idx > 0) {
    let step = 1;
    let cp = safe.charCodeAt(idx - 1);
    if (cp >= 0xdc00 && cp <= 0xdfff && idx >= 2) {
      const hi = safe.charCodeAt(idx - 2);
      if (hi >= 0xd800 && hi <= 0xdbff) {
        step = 2;
        cp = ((hi - 0xd800) << 10) + (cp - 0xdc00) + 0x10000;
      }
    }
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + charBytes > cap) break;
    bytes += charBytes;
    idx -= step;
  }
  return safe.slice(idx);
}

/**
 * 文字列の先頭と末尾を残して `maxBytes` UTF-8 バイト以内に切り詰める。
 * `maxBytes <= sepBytes` の場合も常に `<= maxBytes` を厳守する。
 */
export function truncateUtf8HeadTail(
  input: string,
  maxBytes: number,
  separator = "...",
): string {
  const safe = toWellFormedString(input);
  if (maxBytes <= 0 || Number.isNaN(maxBytes) || safe.length === 0) return "";
  if (!Number.isFinite(maxBytes)) return safe;
  const cap = Math.floor(maxBytes);
  if (safe.length * 3 <= cap || Buffer.byteLength(safe, "utf8") <= cap) return safe;
  const sep = toWellFormedString(separator);
  const sepBytes = Buffer.byteLength(sep, "utf8");
  if (cap <= sepBytes) {
    return truncateUtf8Head(safe, cap);
  }
  const avail = cap - sepBytes;
  const headBudget = Math.ceil(avail / 2);
  const tailBudget = avail - headBudget;
  return truncateUtf8Head(safe, headBudget) + sep + truncateUtf8Tail(safe, tailBudget);
}

function serializeWithFallback(value: unknown, fallbackCanonical?: boolean): string | undefined | null {
  try {
    return JSON.stringify(value);
  } catch {
    if (!fallbackCanonical) return null;
    try {
      return canonicalizeJson(value);
    } catch {
      return null;
    }
  }
}

/** JSON 表現の UTF-8 バイト数。循環参照などで直列化できなければ undefined。 */
export function jsonByteLength(
  value: unknown,
  options?: { fallbackCanonical?: boolean },
): number | undefined {
  const text = serializeWithFallback(value, options?.fallbackCanonical);
  if (text === null) return undefined;
  return text === undefined ? 0 : Buffer.byteLength(text, "utf8");
}

/** 上限超過なら `{truncated:true, bytes, preview}` に置き換える。 */
export function boundJsonPayload(
  value: unknown,
  options: BoundedJsonOptions,
): BoundedJsonPayload {
  if (value === undefined) return { value, truncated: false, bytes: 0 };
  const text = serializeWithFallback(value, options.fallbackCanonical);
  if (text === null) {
    // 直列化不能な値は既定では呼び出し側の判断に委ねる(丸めない)
    return { value, truncated: false, bytes: 0 };
  }
  const bytes = text === undefined ? 0 : Buffer.byteLength(text, "utf8");
  if (bytes <= options.maxBytes) return { value, truncated: false, bytes };

  const safeText = toWellFormedString(text ?? "");
  let preview: string;
  if (options.headTail) {
    if (options.maxPreviewBytes !== undefined) {
      preview = truncateUtf8HeadTail(safeText, options.maxPreviewBytes, options.separator);
      if (preview.length > options.previewChars) {
        preview = truncateCharsHeadTail(safeText, options.previewChars, options.separator);
        if (Buffer.byteLength(preview, "utf8") > options.maxPreviewBytes) {
          preview = truncateUtf8HeadTail(preview, options.maxPreviewBytes, options.separator);
        }
      }
    } else {
      preview = truncateCharsHeadTail(safeText, options.previewChars, options.separator);
    }
  } else {
    preview = sliceHeadCharsSafe(safeText, options.previewChars);
    if (options.maxPreviewBytes !== undefined) {
      preview = truncateUtf8Head(preview, options.maxPreviewBytes);
    }
  }

  return {
    value: {
      truncated: true,
      bytes,
      preview,
    },
    truncated: true,
    bytes,
  };
}
