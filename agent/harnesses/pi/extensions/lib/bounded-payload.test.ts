/**
 * lib/bounded-payload.ts のテスト。`bun test` の単一ファイル実行で動く PASS/FAIL カウンタ形式。
 */

import {
  boundJsonPayload,
  jsonByteLength,
  truncateUtf8Head,
  truncateUtf8HeadTail,
} from "./bounded-payload";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, msg?: string) {
  if (ok) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}: ${msg || ""}`);
    fail++;
  }
}
function eq<T>(name: string, actual: T, expected: T) {
  check(name, actual === expected, `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const opts = { maxBytes: 64, previewChars: 8 };

const small = { a: 1 };
eq("byte length of small object", jsonByteLength(small), Buffer.byteLength(JSON.stringify(small), "utf8"));
eq("serialization failure is undefined", jsonByteLength({ get x() { throw new Error("boom"); } }), undefined);

const kept = boundJsonPayload(small, opts);
eq("under the cap passes through", kept.truncated, false);
eq("under the cap keeps the value", kept.value, small);
eq("under the cap reports bytes", kept.bytes, jsonByteLength(small) as number);

const big = { a: "x".repeat(200) };
const capped = boundJsonPayload(big, opts);
eq("over the cap is truncated", capped.truncated, true);
const cappedValue = capped.value as { truncated: boolean; bytes: number; preview: string };
eq("preview flag is set", cappedValue.truncated, true);
eq("preview length is bounded", cappedValue.preview.length, opts.previewChars);
eq("preview matches the serialized head", cappedValue.preview, JSON.stringify(big).slice(0, opts.previewChars));
eq("reported bytes exceed the cap", cappedValue.bytes > opts.maxBytes, true);

eq("undefined stays undefined", boundJsonPayload(undefined, opts).truncated, false);

const circular: any = {};
circular.self = circular;
const uncapped = boundJsonPayload(circular, opts);
eq("unserializable values are left alone", uncapped.truncated, false);
check("unserializable values keep identity", uncapped.value === circular);
eq("unserializable bytes are zero", uncapped.bytes, 0);

// Opt-in canonical fallback on circular/BigInt values
const canonicalFallback = boundJsonPayload(
  { big: "y".repeat(200), self: circular },
  { maxBytes: 32, previewChars: 16, fallbackCanonical: true },
);
eq("fallbackCanonical truncates circular payload", canonicalFallback.truncated, true);
check("fallbackCanonical reports positive bytes", canonicalFallback.bytes > 32);

// Surrogate-safe previewChars truncation
const emojiPayload = { e: "🚀".repeat(30) };
const emojiCapped = boundJsonPayload(emojiPayload, { maxBytes: 32, previewChars: 7 }); // mid-emoji at index 7
const emojiPreview = (emojiCapped.value as { preview: string }).preview;
check("previewChars never splits surrogate pairs", emojiPreview.isWellFormed() && emojiPreview === '{"e":"');

// truncateUtf8Head: multi-byte, emoji, lone surrogate, zero/negative budget
const mixed = "a日本語🚀b";
for (let maxB = 0; maxB <= 20; maxB++) {
  const out = truncateUtf8Head(mixed, maxB);
  check(
    `truncateUtf8Head(${maxB}) <= maxBytes & well-formed`,
    Buffer.byteLength(out, "utf8") <= maxB && out.isWellFormed(),
    `len=${Buffer.byteLength(out, "utf8")}, out=${JSON.stringify(out)}`,
  );
}
eq("truncateUtf8Head fits a(1)+日(3)=4B before 本", truncateUtf8Head(mixed, 5), "a日");
eq("truncateUtf8Head repairs lone surrogate", truncateUtf8Head("x\ud800y", 10), "x\ufffdy");

// truncateUtf8HeadTail: normal + maxBytes < sepBytes edge
const longStr = "HEAD-" + "🚀".repeat(20) + "-TAIL";
const ht = truncateUtf8HeadTail(longStr, 20, "...");
check(
  "truncateUtf8HeadTail keeps head, separator, tail within 20B",
  Buffer.byteLength(ht, "utf8") <= 20 && ht.isWellFormed() && ht.startsWith("HEAD") && ht.includes("...") && ht.endsWith("TAIL"),
  `ht=${JSON.stringify(ht)}`,
);

for (const maxB of [0, 1, 2, 3, 4]) {
  const tight = truncateUtf8HeadTail("abcdef", maxB, "......");
  check(
    `truncateUtf8HeadTail maxBytes=${maxB} < sepBytes strictly <= maxBytes`,
    Buffer.byteLength(tight, "utf8") <= maxB && tight.isWellFormed(),
    `tight=${JSON.stringify(tight)}`,
  );
}

// boundJsonPayload with maxPreviewBytes + headTail + separator
const htPayload = boundJsonPayload(
  { msg: "START_" + "あ".repeat(50) + "_END" },
  { maxBytes: 32, previewChars: 200, maxPreviewBytes: 24, headTail: true, separator: ".." },
);
const htPreview = (htPayload.value as { preview: string }).preview;
check(
  "boundJsonPayload headTail + maxPreviewBytes respects byte limit & separator",
  Buffer.byteLength(htPreview, "utf8") <= 24 &&
    htPreview.isWellFormed() &&
    htPreview.startsWith('{"msg":"') &&
    htPreview.includes("..") &&
    htPreview.endsWith('END"}'),
  `htPreview=${JSON.stringify(htPreview)}`,
);

console.log(`\nbounded-payload: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
