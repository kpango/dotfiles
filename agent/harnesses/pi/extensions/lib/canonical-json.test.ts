import { canonicalizeJson, MAX_CANONICALIZE_DEPTH } from "./canonical-json";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
    fail++;
  }
}

// --- primitives / null / undefined -----------------------------------------
check("null -> null", canonicalizeJson(null) === "null");
check("undefined -> null", canonicalizeJson(undefined) === "null");
check("number", canonicalizeJson(5) === "5");
check("-0 -> 0", canonicalizeJson(-0) === "0");
check("NaN/Infinity -> null by default", canonicalizeJson(NaN) === "null" && canonicalizeJson(Infinity) === "null");
check("boolean", canonicalizeJson(true) === "true");
check("string quoted", canonicalizeJson("x") === '"x"');
check("non-JSON primitive stringified", canonicalizeJson(BigInt(7)) === '"7"');

// --- deterministic key ordering at all depths ------------------------------
check(
  "keys sorted at all depths",
  canonicalizeJson({ b: 1, a: { d: 2, c: 3 } }) === '{"a":{"c":3,"d":2},"b":1}',
);
check("array order preserved", canonicalizeJson([3, 1, 2]) === "[3,1,2]");
check("empty object/array", canonicalizeJson({}) === "{}" && canonicalizeJson([]) === "[]");

// --- semantic-equality: distinct-but-equal vs order differ -----------------
check(
  "key order independent",
  canonicalizeJson({ x: 1, y: 2 }) === canonicalizeJson({ y: 2, x: 1 }),
);

// --- DAG-shared (non-circular) reference must NOT be flagged circular -------
const shared = { k: 1 };
const dag = { a: shared, b: shared };
check(
  "shared non-circular ref serializes like structural equal",
  canonicalizeJson(dag) === canonicalizeJson({ a: { k: 1 }, b: { k: 1 } }),
);
check("shared ref not flagged [Circular]", !canonicalizeJson(dag).includes("[Circular]"));

// --- true cycle is contained -----------------------------------------------
const cyc: any = { a: 1 };
cyc.self = cyc;
check("true cycle -> [Circular] sentinel (no crash)", canonicalizeJson(cyc).includes("[Circular]"));

// --- depth cap: pathological nesting is bounded, not a stack overflow -------
let deep: any = 1;
for (let i = 0; i < 5000; i++) deep = { n: deep };
let deepOut = "";
let threw = false;
try {
  deepOut = canonicalizeJson(deep);
} catch {
  threw = true;
}
check("over-deep value does not throw", !threw);
check("over-deep value hits [MaxDepth] sentinel", deepOut.includes("[MaxDepth]"));
check("depth cap constant is exported", MAX_CANONICALIZE_DEPTH === 256);

// --- equivalence with the former skill-state stableStringify form ----------
function legacyStable(v: any): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return "[" + v.map(legacyStable).join(",") + "]";
  const keys = Object.keys(v).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + legacyStable(v[k])).join(",") + "}";
}
for (const v of [
  null,
  1,
  "s",
  true,
  [1, 2, 3],
  { b: 1, a: 2 },
  { list: ["x", "y"], nested: { z: 9, a: 0 } },
  [],
  {},
]) {
  check(
    `equivalence with legacy stableStringify: ${JSON.stringify(v)}`,
    canonicalizeJson(v) === legacyStable(v),
  );
}

// --- Object.create(null), __proto__, undefined/fn/symbol omission ----------
const nullProto = Object.assign(Object.create(null), { z: 2, a: 1 });
check("Object.create(null) sorted safely", canonicalizeJson(nullProto) === '{"a":1,"z":2}');

const withProtoProp = JSON.parse('{"z":1,"__proto__":{"admin":true},"a":2}');
check(
  "__proto__ own property preserved without prototype pollution",
  canonicalizeJson(withProtoProp) === '{"__proto__":{"admin":true},"a":2,"z":1}',
);

check(
  "object omits undefined/function/symbol props while arrays keep null",
  canonicalizeJson({
    a: undefined,
    b: () => 1,
    c: Symbol("s"),
    d: 42,
    arr: [1, undefined, () => 2, Symbol("x")],
  }) === '{"arr":[1,null,null,null],"d":42}',
);

// --- Date / toJSON / Map / Set / TypedArray --------------------------------
check(
  "Date serializes via ISO string and Invalid Date -> null",
  canonicalizeJson({ d: new Date("2026-01-01T00:00:00.000Z"), bad: new Date(NaN) }) ===
    '{"bad":null,"d":"2026-01-01T00:00:00.000Z"}',
);

const selfToJson: any = {
  toJSON() {
    return this;
  },
};
check(
  "self-returning toJSON hits [Circular] with invokeToJson",
  canonicalizeJson({ x: selfToJson }, { invokeToJson: true }) === '{"x":"[Circular]"}',
);
check(
  "toJSON returning undefined omits object property with invokeToJson",
  canonicalizeJson({ skip: { toJSON() { return undefined; } }, keep: 1 }, { invokeToJson: true }) === '{"keep":1}',
);
let defaultToJsonCalls = 0;
canonicalizeJson({ id: "x", toJSON() { defaultToJsonCalls++; return {}; } });
check("default mode does not invoke custom plain-object toJSON", defaultToJsonCalls === 0);

check(
  "Map is order-independent",
  canonicalizeJson(new Map<unknown, unknown>([["b", 2], ["a", 1]])) ===
    canonicalizeJson(new Map<unknown, unknown>([["a", 1], ["b", 2]])),
);
const cycMap = new Map<string, unknown>();
cycMap.set("self", cycMap);
check("circular Map caught", canonicalizeJson(cycMap).includes("[Circular]"));

check(
  "Set is order-independent",
  canonicalizeJson(new Set([3, 1, 2])) === canonicalizeJson(new Set([1, 2, 3])),
);
const cycSet = new Set<unknown>();
cycSet.add(cycSet);
check("circular Set caught", canonicalizeJson(cycSet).includes("[Circular]"));

check(
  "TypedArray preserves numeric index order",
  canonicalizeJson(new Uint8Array([1, 2, 10])) === "[1,2,10]",
);

// --- lone surrogate normalization vs strictRfc8785 throws ------------------
const loneSurrogate = "a\ud800b";
const normalized = canonicalizeJson(loneSurrogate);
check("default mode normalizes lone surrogate", normalized === '"a\ufffdb"' && normalized.isWellFormed());

function throwsStrict(val: unknown, useThirdArg = false): boolean {
  try {
    if (useThirdArg) {
      canonicalizeJson(val, undefined, { strictRfc8785: true });
    } else {
      canonicalizeJson(val, { strictRfc8785: true });
    }
    return false;
  } catch {
    return true;
  }
}

check("strictRfc8785 throws on NaN", throwsStrict(NaN));
check("strictRfc8785 throws on Infinity", throwsStrict(Infinity, true));
check("strictRfc8785 throws on BigInt", throwsStrict(BigInt(7)));
check("strictRfc8785 throws on lone surrogate", throwsStrict({ k: loneSurrogate }));
check("strictRfc8785 throws on TypedArray", throwsStrict(new Uint8Array([1, 2])));
check(
  "strictRfc8785 accepts valid JSON",
  canonicalizeJson({ b: 1, a: [true, "ok", -0] }, undefined, { strictRfc8785: true }) ===
    '{"a":[true,"ok",0],"b":1}',
);

console.log(`\ncanonical-json: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
