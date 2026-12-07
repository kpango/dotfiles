/**
 * Deterministic ("canonical") JSON serialization shared across Pi extensions.
 * Keys are sorted by UTF-16 code units at all depths; recursion depth is capped
 * and ancestor-only cycle detection keeps DAG-shaped shared references equal to
 * structurally identical distinct objects.
 */

export const MAX_CANONICALIZE_DEPTH = 256;

export interface CanonicalJsonOptions {
  /** Throw on RFC 8785 violations (`NaN`/`Infinity`, `BigInt`, lone surrogates, `TypedArray`). */
  strictRfc8785?: boolean;
  /** Invoke custom `.toJSON(key)` methods on non-Date objects. Defaults to `false`. */
  invokeToJson?: boolean;
  /** Optional recursion depth cap (defaults to `MAX_CANONICALIZE_DEPTH`). */
  maxDepth?: number;
}

const compareUtf16 = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function encodeJsonString(s: string, strict: boolean): string {
  if (strict) {
    if (typeof s.isWellFormed === "function" && !s.isWellFormed()) {
      throw new TypeError("canonicalizeJson(strictRfc8785): lone surrogate in string");
    }
    return JSON.stringify(s);
  }
  return JSON.stringify(typeof s.toWellFormed === "function" ? s.toWellFormed() : s);
}

function serializeObjectProp(
  raw: unknown,
  seen: WeakSet<object>,
  nextDepth: number,
  maxDepth: number,
  strict: boolean,
  invokeToJson: boolean,
  key: string,
): string | undefined {
  if (raw === undefined || typeof raw === "function" || typeof raw === "symbol") return undefined;
  if (
    invokeToJson &&
    raw !== null &&
    typeof raw === "object" &&
    !(raw instanceof Date) &&
    nextDepth < maxDepth &&
    !seen.has(raw) &&
    typeof (raw as { toJSON?: unknown }).toJSON === "function"
  ) {
    seen.add(raw);
    try {
      const rep = (raw as { toJSON: (k: string) => unknown }).toJSON(key);
      if (rep === undefined || typeof rep === "function" || typeof rep === "symbol") return undefined;
      return canonicalizeValue(rep, seen, nextDepth + 1, maxDepth, strict, invokeToJson, key);
    } finally {
      seen.delete(raw);
    }
  }
  return canonicalizeValue(raw, seen, nextDepth, maxDepth, strict, invokeToJson, key);
}

function canonicalizeValue(
  obj: unknown,
  seen: WeakSet<object>,
  depth: number,
  maxDepth: number,
  strict: boolean,
  invokeToJson: boolean,
  key = "",
): string {
  if (obj === null || obj === undefined) return "null";

  const type = typeof obj;
  if (type === "boolean") return obj ? "true" : "false";
  if (type === "number") {
    if (Object.is(obj, -0)) return "0";
    if (!Number.isFinite(obj)) {
      if (strict) throw new TypeError("canonicalizeJson(strictRfc8785): non-finite number");
      return "null";
    }
    return JSON.stringify(obj);
  }
  if (type === "string") return encodeJsonString(obj as string, strict);
  if (type === "bigint") {
    if (strict) throw new TypeError("canonicalizeJson(strictRfc8785): BigInt is not JSON-representable");
    return JSON.stringify(String(obj));
  }
  if (type !== "object") return JSON.stringify(String(obj));

  if (depth >= maxDepth) return '"[MaxDepth]"';
  const target = obj as object;
  if (seen.has(target)) return '"[Circular]"';
  if (strict && ArrayBuffer.isView(target) && !(target instanceof DataView)) {
    throw new TypeError("canonicalizeJson(strictRfc8785): TypedArray is not supported");
  }

  seen.add(target);
  try {
    if (target instanceof Date) {
      return Number.isNaN(target.getTime()) ? "null" : JSON.stringify(target.toISOString());
    }
    if (invokeToJson && typeof (target as { toJSON?: unknown }).toJSON === "function") {
      const rep = (target as { toJSON: (k: string) => unknown }).toJSON(key);
      return rep === undefined
        ? "null"
        : canonicalizeValue(rep, seen, depth + 1, maxDepth, strict, invokeToJson, key);
    }
    if (Array.isArray(target)) {
      const items = new Array<string>(target.length);
      for (let i = 0; i < target.length; i++) {
        const item = target[i];
        const it = typeof item;
        items[i] =
          item === undefined || it === "function" || it === "symbol"
            ? "null"
            : canonicalizeValue(item, seen, depth + 1, maxDepth, strict, invokeToJson, String(i));
      }
      return `[${items.join(",")}]`;
    }
    if (ArrayBuffer.isView(target) && !(target instanceof DataView)) {
      const ta = target as unknown as { length: number; [idx: number]: number | bigint };
      const items = new Array<string>(ta.length);
      for (let i = 0; i < ta.length; i++) {
        items[i] = canonicalizeValue(ta[i], seen, depth + 1, maxDepth, strict, invokeToJson, String(i));
      }
      return `[${items.join(",")}]`;
    }
    if (target instanceof Set) {
      const items: string[] = [];
      for (const item of target) {
        items.push(canonicalizeValue(item, seen, depth + 1, maxDepth, strict, invokeToJson));
      }
      items.sort(compareUtf16);
      return `[${items.join(",")}]`;
    }
    if (target instanceof Map) {
      const entries: string[] = [];
      for (const [k, v] of target) {
        const ck = canonicalizeValue(k, seen, depth + 1, maxDepth, strict, invokeToJson);
        const cv = canonicalizeValue(v, seen, depth + 1, maxDepth, strict, invokeToJson);
        entries.push(`[${ck},${cv}]`);
      }
      entries.sort(compareUtf16);
      return `[${entries.join(",")}]`;
    }

    const record = target as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareUtf16);
    const pairs: string[] = [];
    for (const k of keys) {
      if (!Object.hasOwn(record, k)) continue;
      const serialized = serializeObjectProp(
        record[k],
        seen,
        depth + 1,
        maxDepth,
        strict,
        invokeToJson,
        k,
      );
      if (serialized !== undefined) {
        pairs.push(`${encodeJsonString(k, strict)}:${serialized}`);
      }
    }
    return `{${pairs.join(",")}}`;
  } finally {
    seen.delete(target);
  }
}

/** Recursively canonicalize any JavaScript value into a deterministic JSON string. */
export function canonicalizeJson(
  obj: unknown,
  seenOrOptions?: WeakSet<object> | CanonicalJsonOptions,
  optionsOrSeen?: CanonicalJsonOptions | WeakSet<object> | number,
  maybeOptions?: CanonicalJsonOptions,
): string {
  let seen = seenOrOptions instanceof WeakSet ? seenOrOptions : new WeakSet<object>();
  let depth = 0;
  let options: CanonicalJsonOptions =
    !(seenOrOptions instanceof WeakSet) && seenOrOptions && typeof seenOrOptions === "object"
      ? seenOrOptions
      : {};

  if (typeof optionsOrSeen === "number") {
    depth = optionsOrSeen;
    if (maybeOptions) options = maybeOptions;
  } else if (optionsOrSeen instanceof WeakSet) {
    seen = optionsOrSeen;
    if (maybeOptions) options = maybeOptions;
  } else if (optionsOrSeen && typeof optionsOrSeen === "object") {
    options = optionsOrSeen;
  }

  return canonicalizeValue(
    obj,
    seen,
    depth,
    options.maxDepth ?? MAX_CANONICALIZE_DEPTH,
    options.strictRfc8785 === true,
    options.invokeToJson === true,
  );
}
