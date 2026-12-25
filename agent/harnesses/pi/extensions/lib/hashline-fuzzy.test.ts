/**
 * hashline-core の fuzzy oldText フォールバック (既定閾値 0.92) のテスト。
 * `bun run agent/harnesses/pi/extensions/lib/hashline-fuzzy.test.ts` で実行 (PASS/FAIL カウンタ + 非ゼロ exit 方式)。
 */

import {
  DEFAULT_FUZZY_THRESHOLD,
  applyEditToContent,
  boundedLevenshtein,
  createHashlineState,
  FUZZY_MAX_CELLS,
  FUZZY_MIN_THRESHOLD,
  findFuzzyLineWindow,
  resolveFuzzyEditConfig,
  type FuzzyBudget,
  type FuzzyEditConfig,
} from "./hashline-core";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) {
    pass++;
  } else {
    fail++;
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
  }
}

const ON: FuzzyEditConfig = { enabled: true, threshold: 0.92 };
const P = "/tmp/fuzzy-sample.ts";

function apply(content: string, oldText: string, newText: string, fuzzy: FuzzyEditConfig = ON) {
  return applyEditToContent(P, content, { path: P, oldText, newText }, createHashlineState(), { fuzzy });
}

function applyErr(content: string, oldText: string, newText: string, fuzzy: FuzzyEditConfig = ON): string {
  try {
    apply(content, oldText, newText, fuzzy);
    return "";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// --- config ---
{
  const d = resolveFuzzyEditConfig({});
  check("config: default enabled with 0.92", d.enabled === true && d.threshold === 0.92 && DEFAULT_FUZZY_THRESHOLD === 0.92);
  check("config: PI_EDIT_FUZZY_MATCH=0 disables", resolveFuzzyEditConfig({ PI_EDIT_FUZZY_MATCH: "0" }).enabled === false);
  check("config: PI_EDIT_FUZZY_MATCH=false disables", resolveFuzzyEditConfig({ PI_EDIT_FUZZY_MATCH: "False" }).enabled === false);
  check("config: PI_EDIT_FUZZY_THRESHOLD overrides", resolveFuzzyEditConfig({ PI_EDIT_FUZZY_THRESHOLD: "0.95" }).threshold === 0.95);
  for (const bad of ["abc", "0.3", "1.5", "NaN"]) {
    let msg = "";
    try {
      resolveFuzzyEditConfig({ PI_EDIT_FUZZY_THRESHOLD: bad });
    } catch (err) {
      msg = err instanceof Error ? err.message : String(err);
    }
    check(`config: invalid threshold "${bad}" throws E_FUZZY_CONFIG`, msg.includes("[E_FUZZY_CONFIG]"), msg);
  }
}

// --- boundedLevenshtein ---
check("levenshtein: kitten/sitting = 3", boundedLevenshtein("kitten", "sitting", 5) === 3);
check("levenshtein: capped returns maxDist+1", boundedLevenshtein("kitten", "sitting", 2) === 3);
check("levenshtein: identical = 0", boundedLevenshtein("abc", "abc", 0) === 0);
check("levenshtein: length gap beyond cap short-circuits", boundedLevenshtein("a", "abcdef", 2) === 3);
check("levenshtein: empty vs non-empty", boundedLevenshtein("", "ab", 2) === 2);

// --- whitespace drift succeeds ---
{
  const file = "function f() {\n    return 1;\n}\n";
  const res = apply(file, "function f() {\n  return 1;\n}", "function f() {\n    return 2;\n}");
  check("whitespace drift: applied", res.changed && res.nextContent === "function f() {\n    return 2;\n}\n", JSON.stringify(res.nextContent));
  check("whitespace drift: preview notes fuzzy window", res.diffPreview.includes("[fuzzy L1..L3 score=1.0000]"), res.diffPreview);
}

// --- trailing whitespace / tabs ---
{
  const file = "a\n\tif (x)  {\t\nz";
  const res = apply(file, "if (x) {", "if (y) {");
  check("tabs/trailing ws: single line replaced", res.nextContent === "a\nif (y) {\nz", JSON.stringify(res.nextContent));
}

// --- oldText with trailing newline keeps following line ---
{
  const file = "one\n  two\nthree";
  // "two  \n" is not an exact substring (trailing spaces), so this exercises the fuzzy path.
  const res = apply(file, "two  \n", "TWO\n");
  check("trailing newline: only matched line replaced", res.nextContent === "one\nTWO\nthree", JSON.stringify(res.nextContent));
  check("trailing newline: went through fuzzy path", res.diffPreview.includes("[fuzzy L2..L2"), res.diffPreview);
}

// --- CRLF preserved ---
{
  const file = "a\r\n  b\r\nc";
  const res = apply(file, "a\nb", "A\nB");
  check("CRLF: line endings preserved", res.nextContent === "A\r\nB\r\nc", JSON.stringify(res.nextContent));
}

// --- exact match takes priority over fuzzy ---
{
  const file = "foo(1);\n  foo(1);\nbar";
  const res = apply(file, "  foo(1);", "  foo(2);");
  check("exact first: exact location edited", res.nextContent === "foo(1);\n  foo(2);\nbar", JSON.stringify(res.nextContent));
  check("exact first: no fuzzy note", !res.diffPreview.includes("[fuzzy"), res.diffPreview);
}

// --- threshold boundary: exactly 0.92 accepted, below rejected ---
{
  const target = "a".repeat(100);
  const at = "x".repeat(8) + "a".repeat(92); // d=8, len=100 -> 0.92
  const below = "x".repeat(9) + "a".repeat(91); // d=9 -> 0.91
  const filler = "zzzz\nqqqq";
  const ok = apply(`${filler}\n${at}`, target, "REPLACED");
  check("boundary: score exactly 0.92 accepted", ok.nextContent === `${filler}\nREPLACED`, JSON.stringify(ok.nextContent));
  check("boundary: score 0.9200 reported", ok.diffPreview.includes("score=0.9200"), ok.diffPreview);
  const err = applyErr(`${filler}\n${below}`, target, "REPLACED");
  check("boundary: score 0.91 rejected", err.includes("fuzzy fallback rejected") && err.includes("no 1-line window"), err);
  // Same input passes once the threshold is lowered, proving the boundary is the threshold.
  const low = apply(`${filler}\n${below}`, target, "REPLACED", { enabled: true, threshold: 0.91 });
  check("boundary: 0.91 accepted at threshold 0.91", low.changed);
}

// --- ambiguity fails closed ---
{
  const file = "  return x;\nmid\n    return x;";
  const err = applyErr(file, "return  x;", "return y;");
  check("ambiguous: equal-score candidates rejected", err.includes("ambiguous: 2 windows tie at similarity 1.0000"), err);
  // Different scores but both above threshold: still ambiguous (only a unique candidate is allowed).
  const t = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN"; // 50 chars
  const near1 = `${t.slice(0, 49)}X`; // d=1 -> 0.98
  const near2 = `${t.slice(0, 48)}XY`; // d=2 -> 0.96
  const err2 = applyErr(`${near1}\nfoo\n${near2}`, t, "Z");
  check("ambiguous: two distinct above-threshold candidates rejected", err2.includes("ambiguous: 2 separate locations"), err2);
}

// --- multi-line block: shifted overlapping windows collapse to the best one ---
{
  const block = [
    "const alpha = computeAlpha(input, options);",
    "const beta = computeBeta(alpha, options);",
    "const gamma = computeGamma(beta, options);",
    "const delta = computeDelta(gamma, options);",
    "const epsilon = computeEpsilon(delta, options);",
    "const zeta = computeZeta(epsilon, options);",
  ];
  const file = ["function run() {", ...block.map((l) => `    ${l}`), "    return zeta;", "}"].join("\n");
  const oldText = block.map((l) => `  ${l}`).join("\n");
  const r = findFuzzyLineWindow(file.split("\n"), oldText, 0.92);
  check("overlap: best of overlapping shifted windows chosen", r.ok && r.startLine === 2 && r.score === 1, JSON.stringify(r));
  const res = apply(file, oldText, "    const all = 1;");
  check("overlap: block replaced in place", res.nextContent === "function run() {\n    const all = 1;\n    return zeta;\n}", JSON.stringify(res.nextContent));
  // Same block appearing twice (non-overlapping) is ambiguous even with different scores.
  const twice = [...block, "// sep", "// sep2", ...block.map((l, i) => (i === 0 ? `${l} // x` : l))].join("\n");
  const err = applyErr(twice, oldText, "X");
  check("overlap: two non-overlapping locations rejected", err.includes("separate locations"), err);
}

// --- disabled -> legacy exact error ---
{
  const err = applyErr("    hello", "hello  ", "bye", { enabled: false, threshold: 0.92 });
  check("disabled: legacy exact-miss error", err === `Could not find exact oldText in ${P}.`, err);
}

// --- whitespace-only oldText never fuzzy-matches ---
{
  const err = applyErr("a\nb", "   \n ", "x");
  check("whitespace-only oldText rejected", err.includes("whitespace-only"), err);
}

// --- findFuzzyLineWindow multi-line height ---
{
  const r = findFuzzyLineWindow(["x", "  a", "  b", "y"], "a\nb", 0.92);
  check("window: 2-line block located at L2", r.ok && r.startLine === 2 && r.lineCount === 2, JSON.stringify(r));
  const r2 = findFuzzyLineWindow(["a"], "a\nb\nc", 0.92);
  check("window: oldText taller than file rejected", !r2.ok);
}

// --- threshold lower bound is 0.85 ---
{
  check("config: lower bound is 0.85", FUZZY_MIN_THRESHOLD === 0.85);
  check("config: 0.85 accepted", resolveFuzzyEditConfig({ PI_EDIT_FUZZY_THRESHOLD: "0.85" }).threshold === 0.85);
  let msg = "";
  try {
    resolveFuzzyEditConfig({ PI_EDIT_FUZZY_THRESHOLD: "0.84" });
  } catch (err) {
    msg = err instanceof Error ? err.message : String(err);
  }
  check("config: 0.84 throws E_FUZZY_CONFIG", msg.includes("[E_FUZZY_CONFIG]"), msg);
}

// --- disabled: an invalid threshold is not validated (legacy exact-miss error stays) ---
{
  const cfg = resolveFuzzyEditConfig({ PI_EDIT_FUZZY_MATCH: "0", PI_EDIT_FUZZY_THRESHOLD: "abc" });
  check("config: disabled ignores an invalid threshold", cfg.enabled === false && cfg.threshold === DEFAULT_FUZZY_THRESHOLD, JSON.stringify(cfg));
  const saved = { m: process.env.PI_EDIT_FUZZY_MATCH, t: process.env.PI_EDIT_FUZZY_THRESHOLD };
  process.env.PI_EDIT_FUZZY_MATCH = "0";
  process.env.PI_EDIT_FUZZY_THRESHOLD = "abc";
  let msg = "";
  try {
    applyEditToContent(P, "    hello", { path: P, oldText: "hello  ", newText: "bye" }, createHashlineState());
  } catch (err) {
    msg = err instanceof Error ? err.message : String(err);
  } finally {
    if (saved.m === undefined) delete process.env.PI_EDIT_FUZZY_MATCH;
    else process.env.PI_EDIT_FUZZY_MATCH = saved.m;
    if (saved.t === undefined) delete process.env.PI_EDIT_FUZZY_THRESHOLD;
    else process.env.PI_EDIT_FUZZY_THRESHOLD = saved.t;
  }
  check("env: disabled + invalid threshold -> legacy exact-miss error", msg === `Could not find exact oldText in ${P}.`, msg);
}

// --- fuzzy replacement means the same as the exact path ---
{
  const file = "a\nfoo bar\nc";
  for (const oldExact of ["foo bar\n", "foo bar"]) {
    // Double space: not an exact substring, so the fuzzy path runs on the same line.
    const oldFuzzy = oldExact.replace("foo bar", "foo  bar");
    for (const newText of ["\n", "", "X", "X\n", "X\nY\n"]) {
      const label = `${JSON.stringify(oldExact)} -> ${JSON.stringify(newText)}`;
      const exact = apply(file, oldExact, newText);
      const fuzzy = apply(file, oldFuzzy, newText);
      check(`parity: ${label} fuzzy == exact`, fuzzy.nextContent === exact.nextContent, `${JSON.stringify(fuzzy.nextContent)} vs ${JSON.stringify(exact.nextContent)}`);
      check(`parity: ${label} went through fuzzy`, fuzzy.diffPreview.includes("[fuzzy L2..L2"), fuzzy.diffPreview);
    }
  }
  check("parity: trailing-newline oldText + newText \"\\n\" keeps an empty line", apply(file, "foo  bar\n", "\n").nextContent === "a\n\nc");
  // Window at EOF without a following newline: nothing to consume, no newline added.
  const eof = apply("a\nfoo bar", "foo  bar\n", "X\n");
  check("parity: window at EOF does not gain a newline", eof.nextContent === "a\nX", JSON.stringify(eof.nextContent));
}

// --- search budget: checked per DP row, fails closed ---
{
  // 1600 leading mismatches keep every row's minimum <= maxDist for 1600 rows (~5M cells),
  // so only the budget limit can stop it early.
  const base = "a".repeat(20_000);
  const near = "b".repeat(1_800) + "a".repeat(18_200);
  const b: FuzzyBudget = { cells: 0, limit: 100_000 };
  const d = boundedLevenshtein(near, base, 1_600, b);
  check("budget: limit stops the DP mid-string", d === 1_601 && b.exceeded === true && b.cells <= 100_000 + 2 * 1_600 + 1, JSON.stringify(b));
  const free: FuzzyBudget = { cells: 0 };
  boundedLevenshtein("kitten", "sitting", 5, free);
  check("budget: no limit never sets exceeded", free.exceeded === undefined && free.cells > 0, JSON.stringify(free));
  // A single 100k-char line at ~91% similarity: stops at FUZZY_MAX_CELLS instead of running the full DP.
  const big = "a".repeat(100_000);
  // Every 11th char differs (~90.9% similar, just under 0.92): mismatches are spread out, so the
  // banded DP keeps going for ~88k rows (over a billion cells) unless the budget stops it.
  const bigNear = Array.from({ length: 100_000 }, (_, i) => (i % 11 === 0 ? "b" : "a")).join("");
  const t0 = performance.now();
  const r = findFuzzyLineWindow(["x", bigNear, "y"], big, 0.92);
  const ms = performance.now() - t0;
  check("budget: 100k-char line fails closed with the budget reason", !r.ok && r.reason.includes(`search budget exceeded (${FUZZY_MAX_CELLS} cells)`), JSON.stringify(r));
  // Generous bound (cap is ~0.1 s on the dev host); without the per-row check this input ran for seconds.
  check("budget: 100k-char line stops well under 2 s", ms < 2_000, `${ms.toFixed(0)}ms`);
}

console.log(`hashline-fuzzy: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
