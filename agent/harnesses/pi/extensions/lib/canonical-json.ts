/**
 * Deterministic ("canonical") JSON serialization shared across Pi extensions.
 * UTF-16 key sort; capped depth/nodes/output bytes; ancestor-only cycle check.
 */

export const MAX_CANONICALIZE_DEPTH = 256;
const DEFAULT_MAX_NODES = 100_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

export interface CanonicalJsonOptions {
  /** Throw on RFC 8785 violations (non-finite, BigInt, lone surrogates, cycles, non-JSON builtins, caps). */
  strictRfc8785?: boolean;
  /** Invoke custom `.toJSON(key)` methods on non-Date objects. Defaults to `false`. */
  invokeToJson?: boolean;
  /** Recursion depth cap (default `MAX_CANONICALIZE_DEPTH`). */
  maxDepth?: number;
  /** Total visited-node cap (default `100_000`). */
  maxNodes?: number;
  /** Total UTF-8 output byte cap (default `16 MiB`). */
  maxOutputBytes?: number;
}

interface Ctx {
  seen: WeakSet<object>;
  maxDepth: number;
  strict: boolean;
  toJson: boolean;
  nodes: number;
  maxNodes: number;
  bytes: number;
  maxBytes: number;
  hit?: "nodes" | "bytes";
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const wellFormed = (s: string): string => (typeof s.toWellFormed === "function" ? s.toWellFormed() : s);
const omitted = (v: unknown): boolean => v === undefined || typeof v === "function" || typeof v === "symbol";
const sent = (c: Ctx): string => (c.hit === "nodes" ? '"[MaxNodes]"' : '"[MaxBytes]"');
const fail = (msg: string, range = false): never => {
  throw new (range ? RangeError : TypeError)(`canonicalizeJson(strictRfc8785): ${msg}`);
};

function utf8Len(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch < 0x80) n++;
    else if (ch < 0x800) n += 2;
    else if (ch >= 0xd800 && ch <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

function hitCap(c: Ctx, kind: "nodes" | "bytes"): string {
  if (c.strict) fail(`${kind === "nodes" ? "maxNodes" : "maxOutputBytes"} exceeded`, true);
  c.hit = kind;
  return sent(c);
}

function charge(c: Ctx, delta: number): boolean {
  if ((c.bytes += delta) <= c.maxBytes) return false;
  hitCap(c, "bytes");
  return true;
}

function emit(c: Ctx, s: string, ascii = true): string {
  return charge(c, ascii ? s.length : utf8Len(s)) ? sent(c) : s;
}

function encStr(s: string, strict: boolean): string {
  if (strict) {
    if (typeof s.isWellFormed === "function" && !s.isWellFormed()) fail("lone surrogate");
    return JSON.stringify(s);
  }
  return JSON.stringify(wellFormed(s));
}

function serProp(raw: unknown, c: Ctx, nextDepth: number, key: string): string | undefined {
  if (omitted(raw)) return undefined;
  if (
    c.toJson &&
    raw !== null &&
    typeof raw === "object" &&
    !(raw instanceof Date) &&
    nextDepth < c.maxDepth &&
    !c.seen.has(raw) &&
    typeof (raw as { toJSON?: unknown }).toJSON === "function"
  ) {
    c.seen.add(raw);
    try {
      const rep = (raw as { toJSON: (k: string) => unknown }).toJSON(key);
      return omitted(rep) ? undefined : serVal(rep, c, nextDepth + 1, key);
    } finally {
      c.seen.delete(raw);
    }
  }
  return serVal(raw, c, nextDepth, key);
}

function serVal(obj: unknown, c: Ctx, depth: number, key = ""): string {
  if (c.hit) return sent(c);
  if (c.nodes >= c.maxNodes) return hitCap(c, "nodes");
  c.nodes++;

  if (obj === null) return emit(c, "null");
  if (obj === undefined) return c.strict ? fail("undefined") : emit(c, "null");

  const t = typeof obj;
  if (t === "boolean") return emit(c, obj ? "true" : "false");
  if (t === "number") {
    if (Object.is(obj, -0)) return emit(c, "0");
    if (!Number.isFinite(obj)) return c.strict ? fail("non-finite number") : emit(c, "null");
    return emit(c, JSON.stringify(obj));
  }
  if (t === "string") return emit(c, encStr(obj as string, c.strict), false);
  if (t === "bigint") return c.strict ? fail("BigInt") : emit(c, JSON.stringify(String(obj)));
  if (t !== "object") return c.strict ? fail(t) : emit(c, JSON.stringify(String(obj)), false);

  if (depth >= c.maxDepth) return c.strict ? fail("maxDepth", true) : emit(c, '"[MaxDepth]"');
  const target = obj as object;
  if (c.seen.has(target)) return c.strict ? fail("circular reference") : emit(c, '"[Circular]"');
  if (c.strict && ArrayBuffer.isView(target)) fail("ArrayBufferView");

  c.seen.add(target);
  try {
    if (target instanceof Date) {
      if (Number.isNaN(target.getTime())) return c.strict ? fail("invalid Date") : emit(c, "null");
      return emit(c, JSON.stringify(target.toISOString()));
    }
    if (c.toJson && typeof (target as { toJSON?: unknown }).toJSON === "function") {
      const rep = (target as { toJSON: (k: string) => unknown }).toJSON(key);
      if (omitted(rep)) return c.strict ? fail("non-JSON toJSON") : emit(c, "null");
      return serVal(rep, c, depth + 1, key);
    }
    if (target instanceof Number || target instanceof String || target instanceof Boolean) {
      c.nodes--;
      return serVal(target.valueOf(), c, depth, key);
    }
    if (Array.isArray(target) || (ArrayBuffer.isView(target) && !(target instanceof DataView))) {
      if (charge(c, 2)) return sent(c);
      const seq = target as unknown as { length: number; [idx: number]: unknown };
      const items: string[] = [];
      for (let i = 0; i < seq.length; i++) {
        if (i > 0 && charge(c, 1)) return sent(c);
        const item = seq[i];
        const out = omitted(item)
          ? c.nodes >= c.maxNodes
            ? hitCap(c, "nodes")
            : (c.nodes++, emit(c, "null"))
          : serVal(item, c, depth + 1, String(i));
        if (c.hit) return sent(c);
        items.push(out);
      }
      return `[${items.join(",")}]`;
    }
    if (target instanceof Set) {
      if (c.strict) fail("Set");
      if (charge(c, 2)) return sent(c);
      const items: string[] = [];
      for (const item of target) {
        if ((items.length > 0 && charge(c, 1)) || c.hit) return sent(c);
        const out = serVal(item, c, depth + 1);
        if (c.hit) return sent(c);
        items.push(out);
      }
      return `[${items.sort(cmp).join(",")}]`;
    }
    if (target instanceof Map) {
      if (c.strict) fail("Map");
      if (charge(c, 2)) return sent(c);
      const entries: string[] = [];
      for (const [k, v] of target) {
        if (charge(c, entries.length > 0 ? 4 : 3)) return sent(c);
        const ck = serVal(k, c, depth + 1);
        if (c.hit) return sent(c);
        const cv = serVal(v, c, depth + 1);
        if (c.hit) return sent(c);
        entries.push(`[${ck},${cv}]`);
      }
      return `[${entries.sort(cmp).join(",")}]`;
    }

    if (charge(c, 2)) return sent(c);
    const rec = target as Record<string, unknown>;
    const keyed = Object.keys(rec)
      .map((raw) => [c.strict ? raw : wellFormed(raw), raw] as const)
      .sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
    const pairs: string[] = [];
    let prev: string | undefined;
    for (const [norm, raw] of keyed) {
      if ((!c.strict && norm === prev) || !Object.hasOwn(rec, raw)) continue;
      const val = serProp(rec[raw], c, depth + 1, raw);
      if (c.hit) return sent(c);
      if (val !== undefined) {
        prev = norm;
        const ek = encStr(norm, c.strict);
        if (charge(c, utf8Len(ek) + (pairs.length > 0 ? 2 : 1))) return sent(c);
        pairs.push(`${ek}:${val}`);
      }
    }
    return `{${pairs.join(",")}}`;
  } finally {
    c.seen.delete(target);
  }
}

/** Recursively canonicalize any JavaScript value into a deterministic JSON string. */
export function canonicalizeJson(
  obj: unknown,
  seenOrOptions?: WeakSet<object> | CanonicalJsonOptions,
  optionsOrSeen?: CanonicalJsonOptions | WeakSet<object> | number,
  maybeOptions?: CanonicalJsonOptions,
): string {
  const isWs1 = seenOrOptions instanceof WeakSet;
  const isWs2 = optionsOrSeen instanceof WeakSet;
  const seen = isWs1 ? seenOrOptions : isWs2 ? optionsOrSeen : new WeakSet<object>();
  const depth = typeof optionsOrSeen === "number" ? optionsOrSeen : 0;
  const opts: CanonicalJsonOptions =
    maybeOptions ??
    (!isWs2 && optionsOrSeen && typeof optionsOrSeen === "object"
      ? optionsOrSeen
      : !isWs1 && seenOrOptions && typeof seenOrOptions === "object"
        ? seenOrOptions
        : {});
  const cap = (v: number | undefined, d: number): number => (v === undefined || Number.isNaN(v) ? d : Math.max(0, v));
  return serVal(
    obj,
    {
      seen,
      maxDepth: opts.maxDepth ?? MAX_CANONICALIZE_DEPTH,
      strict: opts.strictRfc8785 === true,
      toJson: opts.invokeToJson === true,
      nodes: 0,
      maxNodes: cap(opts.maxNodes, DEFAULT_MAX_NODES),
      bytes: 0,
      maxBytes: cap(opts.maxOutputBytes, DEFAULT_MAX_BYTES),
    },
    depth,
  );
}
