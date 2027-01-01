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
  /** `true` のとき直列化不能な値でも fail-closed の truncated エンベロープを返す(既定: `false`)。 */
  failClosed?: boolean;
  /** `true` のとき `{truncated, bytes, preview}` エンベロープ全体が `maxBytes` 以内に収まるよう preview を調整する(既定: `false`)。 */
  strictEnvelopeBudget?: boolean;
  /** `true` のとき UAX #29 書記素クラスタ境界を分割しない(既定: `false`)。 */
  graphemeSafe?: boolean;
}

export interface BoundedJsonPayload {
  /** 元の値、または `{truncated, bytes, preview}`。 */
  value: unknown;
  truncated: boolean;
  /** JSON 表現のバイト数(直列化できない場合は 0)。 */
  bytes: number;
}

export interface TruncateUtf8Options {
  /** `true` のとき UAX #29 書記素クラスタ境界を分割しない(既定: `false`)。 */
  graphemeSafe?: boolean;
}

let cachedSegmenter: Intl.Segmenter | null | undefined;

function getGraphemeSegmenter(): Intl.Segmenter | null {
  if (cachedSegmenter === undefined) {
    try {
      cachedSegmenter =
        typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
          ? new Intl.Segmenter("en", { granularity: "grapheme" })
          : null;
    } catch {
      cachedSegmenter = null;
    }
  }
  return cachedSegmenter;
}

function toWellFormedString(input: string): string {
  return typeof input.toWellFormed === "function" ? input.toWellFormed() : input;
}

function truncateJointHead(
  safe: string,
  maxChars: number,
  maxBytes: number,
  graphemeSafe = false,
): string {
  if (
    safe.length === 0 ||
    maxChars <= 0 ||
    Number.isNaN(maxChars) ||
    maxBytes <= 0 ||
    Number.isNaN(maxBytes)
  ) {
    return "";
  }
  const charCap = Number.isFinite(maxChars) ? Math.floor(maxChars) : Infinity;
  const byteCap = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : Infinity;
  if (
    safe.length <= charCap &&
    (byteCap === Infinity || safe.length * 3 <= byteCap || Buffer.byteLength(safe, "utf8") <= byteCap)
  ) {
    return safe;
  }

  const seg = graphemeSafe ? getGraphemeSegmenter() : null;
  if (seg) {
    let chars = 0;
    let bytes = 0;
    let end = 0;
    for (const { segment } of seg.segment(safe)) {
      const sl = segment.length;
      const sb = byteCap === Infinity ? 0 : Buffer.byteLength(segment, "utf8");
      if (chars + sl > charCap || bytes + sb > byteCap) break;
      chars += sl;
      bytes += sb;
      end += sl;
    }
    return safe.slice(0, end);
  }

  if (byteCap === Infinity) {
    let end = charCap;
    const last = safe.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    return safe.slice(0, end);
  }

  let bytes = 0;
  let idx = 0;
  const maxIdx = Math.min(safe.length, charCap);
  while (idx < maxIdx) {
    const cu = safe.charCodeAt(idx);
    let step = 1;
    let charBytes: number;
    if (cu <= 0x7f) {
      charBytes = 1;
    } else if (cu <= 0x7ff) {
      charBytes = 2;
    } else if (cu >= 0xd800 && cu <= 0xdbff && idx + 1 < safe.length) {
      const lo = safe.charCodeAt(idx + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        if (idx + 2 > maxIdx) break;
        step = 2;
        charBytes = 4;
      } else {
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > byteCap) break;
    bytes += charBytes;
    idx += step;
  }
  return safe.slice(0, idx);
}

function truncateJointTail(
  safe: string,
  maxChars: number,
  maxBytes: number,
  graphemeSafe = false,
): string {
  if (
    safe.length === 0 ||
    maxChars <= 0 ||
    Number.isNaN(maxChars) ||
    maxBytes <= 0 ||
    Number.isNaN(maxBytes)
  ) {
    return "";
  }
  const charCap = Number.isFinite(maxChars) ? Math.floor(maxChars) : Infinity;
  const byteCap = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : Infinity;
  if (
    safe.length <= charCap &&
    (byteCap === Infinity || safe.length * 3 <= byteCap || Buffer.byteLength(safe, "utf8") <= byteCap)
  ) {
    return safe;
  }

  const seg = graphemeSafe ? getGraphemeSegmenter() : null;
  if (seg) {
    const limitUnits = Math.min(charCap, byteCap);
    let winStart = 0;
    if (safe.length > 16_384 && Number.isFinite(limitUnits)) {
      winStart = Math.max(0, safe.length - Math.max(4096, limitUnits * 4 + 256));
      if (winStart > 0 && winStart < safe.length) {
        const first = safe.charCodeAt(winStart);
        if (first >= 0xdc00 && first <= 0xdfff) winStart++;
      }
    }
    const windowStr = winStart > 0 ? safe.slice(winStart) : safe;
    const segments: string[] = [];
    for (const { segment } of seg.segment(windowStr)) {
      segments.push(segment);
    }
    const minIdx = winStart > 0 && segments.length > 1 ? 1 : 0;
    let chars = 0;
    let bytes = 0;
    let startIdx = segments.length;
    for (let i = segments.length - 1; i >= minIdx; i--) {
      const s = segments[i];
      const sl = s.length;
      const sb = byteCap === Infinity ? 0 : Buffer.byteLength(s, "utf8");
      if (chars + sl > charCap || bytes + sb > byteCap) break;
      chars += sl;
      bytes += sb;
      startIdx = i;
    }
    return segments.slice(startIdx).join("");
  }

  if (byteCap === Infinity) {
    let start = safe.length - charCap;
    const first = safe.charCodeAt(start);
    if (first >= 0xdc00 && first <= 0xdfff) start++;
    return safe.slice(start);
  }

  let bytes = 0;
  let idx = safe.length;
  const minIdx = charCap === Infinity ? 0 : Math.max(0, safe.length - charCap);
  while (idx > minIdx) {
    let step = 1;
    let cp = safe.charCodeAt(idx - 1);
    if (cp >= 0xdc00 && cp <= 0xdfff && idx >= 2) {
      const hi = safe.charCodeAt(idx - 2);
      if (hi >= 0xd800 && hi <= 0xdbff) {
        if (idx - 2 < minIdx) break;
        step = 2;
        cp = ((hi - 0xd800) << 10) + (cp - 0xdc00) + 0x10000;
      }
    }
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + charBytes > byteCap) break;
    bytes += charBytes;
    idx -= step;
  }
  return safe.slice(idx);
}

function truncateJointHeadTail(
  safe: string,
  maxChars: number,
  maxBytes: number,
  separator = "...",
  graphemeSafe = false,
): string {
  if (
    safe.length === 0 ||
    maxChars <= 0 ||
    Number.isNaN(maxChars) ||
    maxBytes <= 0 ||
    Number.isNaN(maxBytes)
  ) {
    return "";
  }
  const charCap = Number.isFinite(maxChars) ? Math.floor(maxChars) : Infinity;
  const byteCap = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : Infinity;
  if (
    safe.length <= charCap &&
    (byteCap === Infinity || safe.length * 3 <= byteCap || Buffer.byteLength(safe, "utf8") <= byteCap)
  ) {
    return safe;
  }

  const sep = toWellFormedString(separator);
  const sepChars = sep.length;
  const sepBytes = Buffer.byteLength(sep, "utf8");
  if (charCap <= sepChars || byteCap <= sepBytes) {
    return truncateJointHead(safe, charCap, byteCap, graphemeSafe);
  }

  const availChars = Number.isFinite(charCap) ? charCap - sepChars : Infinity;
  const availBytes = Number.isFinite(byteCap) ? byteCap - sepBytes : Infinity;
  const headChars = Number.isFinite(availChars) ? Math.ceil(availChars / 2) : Infinity;
  const tailChars = Number.isFinite(availChars) ? availChars - headChars : Infinity;
  const headBytes = Number.isFinite(availBytes) ? Math.ceil(availBytes / 2) : Infinity;
  const tailBytes = Number.isFinite(availBytes) ? availBytes - headBytes : Infinity;

  return (
    truncateJointHead(safe, headChars, headBytes, graphemeSafe) +
    sep +
    truncateJointTail(safe, tailChars, tailBytes, graphemeSafe)
  );
}

/**
 * 文字列の先頭を `maxBytes` UTF-8 バイト以内にサロゲートペア・マルチバイト文字を
 * 分断せず切り詰める。孤立サロゲートは `toWellFormed()` で U+FFFD へ正規化する。
 */
export function truncateUtf8Head(
  input: string,
  maxBytes: number,
  options?: TruncateUtf8Options,
): string {
  return truncateJointHead(toWellFormedString(input), Infinity, maxBytes, options?.graphemeSafe === true);
}

/**
 * 文字列の先頭と末尾を残して `maxBytes` UTF-8 バイト以内に切り詰める。
 * `maxBytes <= sepBytes` の場合も常に `<= maxBytes` を厳守する。
 */
export function truncateUtf8HeadTail(
  input: string,
  maxBytes: number,
  separator = "...",
  options?: TruncateUtf8Options,
): string {
  return truncateJointHeadTail(
    toWellFormedString(input),
    Infinity,
    maxBytes,
    separator,
    options?.graphemeSafe === true,
  );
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

function buildPreview(
  safeText: string,
  previewChars: number,
  maxPreviewBytes: number | undefined,
  headTail: boolean,
  separator: string | undefined,
  graphemeSafe: boolean,
): string {
  const byteCap = maxPreviewBytes === undefined ? Infinity : maxPreviewBytes;
  if (headTail) {
    return truncateJointHeadTail(safeText, previewChars, byteCap, separator, graphemeSafe);
  }
  return truncateJointHead(safeText, previewChars, byteCap, graphemeSafe);
}

function fitStrictEnvelope(
  safeText: string,
  bytes: number,
  initialPreview: string,
  maxBytes: number,
  previewChars: number,
  maxPreviewBytes: number | undefined,
  headTail: boolean,
  separator: string | undefined,
  graphemeSafe: boolean,
): string {
  const fits = (preview: string): boolean =>
    Buffer.byteLength(JSON.stringify({ truncated: true, bytes, preview }), "utf8") <= maxBytes;
  if (fits(initialPreview)) return initialPreview;
  const emptyBytes = Buffer.byteLength(JSON.stringify({ truncated: true, bytes, preview: "" }), "utf8");
  const remaining = Math.floor(maxBytes) - emptyBytes;
  if (remaining <= 0) return "";

  let lo = 0;
  let hi =
    maxPreviewBytes !== undefined && Number.isFinite(maxPreviewBytes)
      ? Math.min(remaining, Math.max(0, Math.floor(maxPreviewBytes)))
      : remaining;
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cand = buildPreview(safeText, previewChars, mid, headTail, separator, graphemeSafe);
    if (fits(cand)) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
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
  const maxBytes = Number.isNaN(options.maxBytes) ? Infinity : options.maxBytes;
  const graphemeSafe = options.graphemeSafe === true;
  const headTail = options.headTail === true;

  const text = serializeWithFallback(value, options.fallbackCanonical);
  if (text === null) {
    if (options.failClosed === true || options.fallbackCanonical === true) {
      let preview = "[Unserializable]";
      if (options.strictEnvelopeBudget === true && Number.isFinite(maxBytes)) {
        preview = fitStrictEnvelope(
          preview,
          0,
          preview,
          maxBytes,
          options.previewChars,
          options.maxPreviewBytes,
          headTail,
          options.separator,
          graphemeSafe,
        );
      }
      return {
        value: {
          truncated: true,
          bytes: 0,
          preview,
        },
        truncated: true,
        bytes: 0,
      };
    }
    // 直列化不能な値は既定では呼び出し側の判断に委ねる(丸めない)
    return { value, truncated: false, bytes: 0 };
  }

  const bytes = text === undefined ? 0 : Buffer.byteLength(text, "utf8");
  if (bytes <= maxBytes) return { value, truncated: false, bytes };

  const safeText = toWellFormedString(text ?? "");
  let preview = buildPreview(
    safeText,
    options.previewChars,
    options.maxPreviewBytes,
    headTail,
    options.separator,
    graphemeSafe,
  );
  if (options.strictEnvelopeBudget === true && Number.isFinite(maxBytes)) {
    preview = fitStrictEnvelope(
      safeText,
      bytes,
      preview,
      maxBytes,
      options.previewChars,
      options.maxPreviewBytes,
      headTail,
      options.separator,
      graphemeSafe,
    );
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
