/**
 * Tests for RLM REPL Context Core Library
 *
 * Verifies 100KB threshold interception, handle generation,
 * line slicing, regex filtering, LRU eviction, and boundary conditions.
 */

import contextHubDefault, { processReplToolResult, shouldDeferToSolPiReducer } from "../context-hub";
import {
  ReplContextStore,
  REPL_THRESHOLD_BYTES,
  MAX_MEMORY_BUDGET_BYTES,
  MIN_PRESERVED_BUFFERS,
  sliceUtf8ToBytes,
  stripTerminalNoise as replStripTerminalNoise,
  scanBufferMetadata,
  parseRegexQuantifier,
  hasNestedQuantifier,
  getObservationPackThresholds,
  runBoundedRlmChunkQuery,
  RLM_MAX_DEPTH,
  RLM_MAX_ITERATIONS,
  globalReplStore,
} from "./repl-context-core";
import { DEFAULT_CONFIG, stripTerminalNoise as solPiStripTerminalNoise } from "./sol-pi-core";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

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

console.log("=== Running REPL Context Core Tests ===\n");

// --------------------------------------------------------------------------
// Test 1: 100KB Threshold Detection
// --------------------------------------------------------------------------
const store = new ReplContextStore();

const smallContent = "This is a small output below 100KB.\nLine 2\nLine 3\n";
const smallResult = store.store(smallContent, "bash");
check("Content <= 100KB is not intercepted", !smallResult.intercepted);

// Exactly 100 * 1024 bytes (102,400 bytes) should NOT be intercepted (threshold is strictly > 100KB)
const exact100K = "a".repeat(100 * 1024);
const exactResult = store.store(exact100K, "cat");
check("Content exactly 100KB (102,400 bytes) is not intercepted", !exactResult.intercepted);

// 100KB + 1 byte should be intercepted
const over100K = "a".repeat(100 * 1024 + 1);
const overResult = store.store(over100K, "find");
check("Content > 100KB is intercepted", overResult.intercepted === true);
check("Intercepted buffer returns handle starting with #repl_buf_", Boolean(overResult.handle?.startsWith("#repl_buf_")));
check("Intercepted buffer returns valid bufferId", Boolean(overResult.bufferId?.startsWith("repl_buf_")));
check("Summary includes handle and preview", Boolean(overResult.summary?.includes(overResult.handle!)));

// --------------------------------------------------------------------------
// Test 2: Multi-line Content Storage & Preview
// --------------------------------------------------------------------------
const lines1000: string[] = [];
for (let i = 1; i <= 1000; i++) {
  lines1000.push(`Line ${i}: log entry with payload data ${"x".repeat(120)}`);
}
const massiveLog = lines1000.join("\n");
const massiveResult = store.store(massiveLog, "test_runner");

check("Massive 1000-line log is intercepted", massiveResult.intercepted === true);
const bufId = massiveResult.bufferId!;
const entry = store.get(bufId);
check("Buffer entry exists in store", Boolean(entry));
check("Buffer entry line count is 1000", entry?.lineCount === 1000);
check("Preview has 5 lines", entry?.preview.split("\n").length === 5);

// --------------------------------------------------------------------------
// Test 3: Slicing (1-Indexed Line Ranges & Bounds)
// --------------------------------------------------------------------------
// Normal slice: lines 10 to 15
const slice1 = store.slice({ bufferId: bufId, startLine: 10, endLine: 15 });
check("Slice returns matchedLines = 6", slice1.matchedLines === 6);
check("Slice content starts with L10", slice1.content.includes("L10: Line 10:"));
check("Slice content includes L15", slice1.content.includes("L15: Line 15:"));
check("Slice totalLines equals 1000", slice1.totalLines === 1000);

// Default startLine (1) and endLine
const sliceHead = store.slice({ bufferId: bufId, startLine: 1, endLine: 5 });
check("Slice head lines 1-5 has 5 lines", sliceHead.matchedLines === 5);
check("Slice head starts with L1", sliceHead.content.startsWith("L1:"));

// Boundary Check: startLine > totalLines
const sliceOob = store.slice({ bufferId: bufId, startLine: 2000 });
check("Slice with startLine > totalLines returns error", Boolean(sliceOob.error));
check("Out-of-bounds error message mentions (1..1000)", sliceOob.error?.includes("1..1000") === true);
check("Out-of-bounds returns empty content", sliceOob.content === "");

// Boundary Check: startLine > endLine
const sliceInverted = store.slice({ bufferId: bufId, startLine: 50, endLine: 20 });
check("Slice with startLine > endLine returns error", Boolean(sliceInverted.error));

// Non-existent buffer
const sliceMissing = store.slice({ bufferId: "repl_buf_nonexistent" });
check("Slice on missing buffer returns error", Boolean(sliceMissing.error));

// --------------------------------------------------------------------------
// Test 4: Pattern Filtering (Regex & Plain Text)
// --------------------------------------------------------------------------
// Filter plain text
const filterPlain = store.filter({ bufferId: bufId, pattern: "Line 42:" });
check("Filter plain text finds Line 42", filterPlain.matchedLines === 1);
check("Filter result includes line number L42", filterPlain.content.includes("L42: Line 42:"));

// Filter regex
const filterRegex = store.filter({
  bufferId: bufId,
  pattern: "Line 10[0-2]:",
  isRegex: true,
});
check("Filter regex matches 3 lines (100, 101, 102)", filterRegex.matchedLines === 3);
check("Regex content includes L100, L101, L102", filterRegex.content.includes("L100:") && filterRegex.content.includes("L102:"));

// Filter with invalid regex (safe execution)
const filterInvalidRegex = store.filter({
  bufferId: bufId,
  pattern: "[unclosed-regex-bracket",
  isRegex: true,
});
check("Invalid regex returns safe error without crashing", Boolean(filterInvalidRegex.error));

// Filter with context lines
const filterCtx = store.filter({
  bufferId: bufId,
  pattern: "Line 50:",
  contextLines: 2,
});
// Line 50 with 2 lines before (48, 49) and 2 lines after (51, 52) = 5 lines total
check("Filter with contextLines=2 returns 5 lines", filterCtx.content.split("\n").length === 5);
check("Context includes L48 and L52", filterCtx.content.includes("L48:") && filterCtx.content.includes("L52:"));

// --------------------------------------------------------------------------
// Test 5: Head, Tail, and Summarize
// --------------------------------------------------------------------------
const headRes = store.head(bufId, 3);
check("Head returns 3 lines", headRes.matchedLines === 3);
check("Head starts at L1", headRes.content.startsWith("L1:"));

const tailRes = store.tail(bufId, 4);
check("Tail returns 4 lines", tailRes.matchedLines === 4);
check("Tail ends at L1000", tailRes.content.includes("L1000:"));

const summary = store.summarize(bufId);
check("Summarize returns valid summary object", summary !== null && summary.lineCount === 1000);
check("Summarize contains handle", summary?.handle === massiveResult.handle);

// --------------------------------------------------------------------------
// Test 6: Memory Budget & LRU Eviction Preserving Most Recent 10 Buffers
// --------------------------------------------------------------------------
// Create a store with a smaller budget to test LRU eviction deterministically:
// e.g. budget = 1.5MB, each item ~110KB
const smallBudgetStore = new ReplContextStore(1500 * 1024, 10);

const storedIds: string[] = [];
for (let i = 0; i < 15; i++) {
  const content = `Buffer ${i}: ` + "x".repeat(110 * 1024);
  const res = smallBudgetStore.store(content, `tool_${i}`);
  if (res.bufferId) {
    storedIds.push(res.bufferId);
  }
}

// Total buffers in store should not exceed budget, and must preserve at least 10 recent
check("Stored 15 buffers into small store", storedIds.length === 15);
check(
  "Store retains at least 10 buffers (minimum preservation invariant)",
  smallBudgetStore.getBufferCount() >= 10
);
// The most recent 10 buffers should still be present
const recent10 = storedIds.slice(5);
let allRecentRetained = true;
for (const id of recent10) {
  if (!smallBudgetStore.get(id)) {
    allRecentRetained = false;
    break;
  }
}
check("The 10 most recent buffers were preserved during eviction", allRecentRetained);

// --------------------------------------------------------------------------
// Test 7: Clear and Delete
// --------------------------------------------------------------------------
const toDelete = storedIds[storedIds.length - 1];
const deleted = smallBudgetStore.delete(toDelete);
check("Delete buffer returns true", deleted);
check("Deleted buffer cannot be retrieved", smallBudgetStore.get(toDelete) === undefined);

smallBudgetStore.clear();
check("Clear empties the store", smallBudgetStore.getBufferCount() === 0);
check("Clear resets totalBytes to 0", smallBudgetStore.getTotalBytes() === 0);

// --------------------------------------------------------------------------
// L2 regression: an in-place buffer UPDATE must not over-evict, and totalBytes
// must stay consistent (the prior size is removed BEFORE the eviction check).
// --------------------------------------------------------------------------
{
  const s = new ReplContextStore(REPL_THRESHOLD_BYTES * 5, 2);
  const big = (n: number) => "A".repeat(REPL_THRESHOLD_BYTES + 10) + n;
  for (let i = 0; i < 4; i++) s.store(big(i), `src${i}`);
  const beforeCount = s.getBufferCount();
  s.store(big(0), "src0-updated"); // in-place update of an existing buffer
  check("L2: in-place update does not over-evict other buffers", s.getBufferCount() === beforeCount);
  check("L2: totalBytes stays consistent after in-place update", s.getTotalBytes() > 0);
}


// --------------------------------------------------------------------------
// WA1: sol-pi observationPack threshold linkage
// --------------------------------------------------------------------------
{
  const t = getObservationPackThresholds(DEFAULT_CONFIG);
  check("WA1: pack threshold comes from sol-pi config (10240)", t.packMinBytes === 10240);
  check("WA1: repl intercept threshold stays 100KiB", t.replInterceptBytes === REPL_THRESHOLD_BYTES && REPL_THRESHOLD_BYTES === 102400);
  check("WA1: pack fires before repl intercept (10KiB < 100KiB)", t.packsBeforeIntercept === true);
  const custom = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  custom.observationPackConfig.minBytesThreshold = 200000;
  const t2 = getObservationPackThresholds(custom);
  check("WA1: custom pack threshold above repl threshold is reported", t2.packMinBytes === 200000 && t2.packsBeforeIntercept === false);
}

// --------------------------------------------------------------------------
// WA4: rlm_map_reduce -> runBoundedRlmChunkQuery
// --------------------------------------------------------------------------
{
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "rlmtest-"));
  fs.chmodSync(work, 0o700);
  const ctxFile = path.join(work, "ctx.log");
  fs.writeFileSync(ctxFile, "alpha line\nERROR boom\nbeta line\nerror again\n");
  const ledger = path.join(work, "ledger");
  const base = { query: "error", contextFile: ctxFile, ledgerDir: ledger };
  const throws = (o: any): boolean => {
    try {
      runBoundedRlmChunkQuery(o);
      return false;
    } catch {
      return true;
    }
  };
  // Validation must reject BEFORE the script is spawned (TS guard, not just the script's own checks).
  const rejects = (o: any): boolean => {
    let spawned = 0;
    const spy = () => {
      spawned++;
      return { status: 0, stdout: "{}", stderr: "" } as any;
    };
    try {
      runBoundedRlmChunkQuery(o, spy as any);
      return false;
    } catch {
      return spawned === 0;
    }
  };

  check("RLM: constants are depth 1 / iterations 12", RLM_MAX_DEPTH === 1 && RLM_MAX_ITERATIONS === 12);

  // happy path (dry-run needs no backend)
  const ok = runBoundedRlmChunkQuery({ ...base, dryRun: true });
  check("RLM: dry-run succeeds with depth 1", ok.ok === true && ok.result?.depth === 1 && ok.result?.dry_run === true);
  check("RLM: ledger written", fs.existsSync(path.join(ledger, "rlm-trace.jsonl")));

  // depth boundary
  const d1 = runBoundedRlmChunkQuery({ ...base, dryRun: true, maxDepth: 1 });
  check("RLM: maxDepth=1 accepted", d1.ok === true);
  check("RLM: maxDepth=2 rejected (fail-closed)", rejects({ ...base, dryRun: true, maxDepth: 2 }));
  check("RLM: maxDepth=0 rejected", rejects({ ...base, dryRun: true, maxDepth: 0 }));
  check("RLM: maxDepth=1.5 rejected", rejects({ ...base, dryRun: true, maxDepth: 1.5 }));
  check("RLM: maxDepth='1' (string) rejected", rejects({ ...base, dryRun: true, maxDepth: "1" }));

  // iteration boundary
  const i12 = runBoundedRlmChunkQuery({ ...base, dryRun: true, maxIterations: 12 });
  check("RLM: maxIterations=12 accepted", i12.ok === true);
  check("RLM: maxIterations=13 rejected (fail-closed)", rejects({ ...base, dryRun: true, maxIterations: 13 }));
  check("RLM: maxIterations=0 rejected", rejects({ ...base, dryRun: true, maxIterations: 0 }));
  check("RLM: maxIterations=NaN rejected", rejects({ ...base, dryRun: true, maxIterations: NaN }));
  check("RLM: maxIterations=Infinity rejected", rejects({ ...base, dryRun: true, maxIterations: Infinity }));

  // input validation
  check("RLM: empty query rejected", rejects({ ...base, query: "" }));
  check("RLM: multi-line query rejected", rejects({ ...base, query: "a\nb" }));
  check("RLM: NUL in query rejected", rejects({ ...base, query: "a\0b" }));
  check("RLM: relative contextFile rejected", rejects({ ...base, contextFile: "ctx.log" }));
  check("RLM: contextFile with NUL rejected", rejects({ ...base, contextFile: ctxFile + "\0x" }));
  check("RLM: missing contextFile rejected", rejects({ ...base, contextFile: path.join(work, "nope") }));
  check("RLM: directory contextFile rejected", rejects({ ...base, contextFile: work }));
  const link = path.join(work, "link.log");
  fs.symlinkSync(ctxFile, link);
  check("RLM: symlink contextFile rejected", rejects({ ...base, contextFile: link }));
  check("RLM: model starting with '-' rejected", rejects({ ...base, model: "--evil" }));
  check("RLM: model with shell metachar rejected", rejects({ ...base, model: "m;ls" }));
  check("RLM: relative ledgerDir rejected", rejects({ ...base, ledgerDir: "ledger" }));
  check("RLM: chunkBytes=0 rejected", rejects({ ...base, chunkBytes: 0 }));
  check("RLM: chunkBytes too large rejected", rejects({ ...base, chunkBytes: 64 * 1024 * 1024 + 1 }));
  check("RLM: unknown mode rejected", rejects({ ...base, mode: "rlm_recursive" }));
  check("RLM: nonexistent script rejected", rejects({ ...base, scriptPath: path.join(work, "no.py") }));

  // argv, no shell
  {
    let seen: any;
    const fake = (cmd: string, args: string[], opts: any) => {
      seen = { cmd, args, opts };
      return { status: 0, stdout: JSON.stringify({ depth: 1 }) + "\n", stderr: "", error: undefined } as any;
    };
    const evil = "$(touch PWNED); `id` * | -x";
    runBoundedRlmChunkQuery({ ...base, query: evil, dryRun: true }, fake as any);
    check("RLM: spawn uses argv array without shell", Array.isArray(seen.args) && !seen.opts.shell);
    check("RLM: python isolated flags -I -B first", seen.args[0] === "-I" && seen.args[1] === "-B");
    check("RLM: query passed as single literal --query=<value> arg", seen.args.includes("--query=" + evil));
    check("RLM: --max-depth=1 passed", seen.args.includes("--max-depth=1"));
    check("RLM: --json passed", seen.args.includes("--json"));
    process.env.ANTHROPIC_API_KEY_T2PROBE = "secret";
    runBoundedRlmChunkQuery({ ...base, dryRun: true }, fake as any);
    check("RLM: env is allowlisted (no secrets leak)", !("ANTHROPIC_API_KEY_T2PROBE" in seen.opts.env));
    delete process.env.ANTHROPIC_API_KEY_T2PROBE;
  }
  // exit status of the script is honoured even when stdout looks valid
  {
    const bad = () => ({ status: 3, stdout: JSON.stringify({ depth: 1 }), stderr: "boom" }) as any;
    let threw = false;
    try {
      runBoundedRlmChunkQuery({ ...base, dryRun: true }, bad as any);
    } catch {
      threw = true;
    }
    check("RLM: non-zero script exit is an error even with valid JSON stdout", threw);
  }
  // real run: the shell metacharacters must stay literal (ledger hash == sha256 of literal query)
  {
    const evil = "$(touch " + path.join(work, "PWNED") + "); `id` *";
    const r = runBoundedRlmChunkQuery({ ...base, query: evil, dryRun: true });
    const expect = createHash("sha256").update(evil).digest("hex");
    check("RLM: real run keeps query literal (sha256 matches)", r.ok === true && r.result?.query_sha256 === expect);
    check("RLM: no shell expansion side effect", !fs.existsSync(path.join(work, "PWNED")));
  }
  // non-zero exit from the script -> error (fail-closed), e.g. non-dry-run without backend
  check("RLM: script failure (no backend) surfaces as error", throws({ ...base, env: { RLM_BACKEND: "" } }));
  // stub backend produces a real map-reduce result
  {
    const r = runBoundedRlmChunkQuery({ ...base, env: { RLM_BACKEND: "stub" } });
    check("RLM: stub backend map-reduce counts hits", r.ok === true && r.result?.total_hits === 2);
  }
  fs.rmSync(work, { recursive: true, force: true });
}

// --------------------------------------------------------------------------
// Summary
// --------------------------------------------------------------------------
// L1 regression: byte truncation never splits a multibyte UTF-8 character.
{
  const buf = Buffer.from("L1: " + "あ".repeat(20), "utf-8"); // each あ = 3 bytes
  const cut9 = sliceUtf8ToBytes(buf, 9);
  check("L1: UTF-8 byte truncation drops partial char (no U+FFFD)", !cut9.includes("�") && cut9 === "L1: あ");
  check("L1: UTF-8 truncation at an exact boundary keeps the whole char", sliceUtf8ToBytes(buf, 10) === "L1: ああ");
  check("L1: ASCII truncation is exact", sliceUtf8ToBytes(Buffer.from("hello"), 3) === "hel");
  check("L1: maxBytes >= length returns whole string", sliceUtf8ToBytes(Buffer.from("hi"), 100) === "hi");
}

// --------------------------------------------------------------------------
// Pi 1.7.0 tool_result return contract + SoL-Pi Reducer boundary
// --------------------------------------------------------------------------
{
  const s = new ReplContextStore();
  const cfg = DEFAULT_CONFIG;
  const payload150k = "line\n".repeat(30_000); // ~150KB (>100KB, <=600KB)
  const payload700k = "line\n".repeat(140_000); // ~700KB (>600KB)

  check("shouldDeferToSolPiReducer defers <=600KB diagnostic bash output", shouldDeferToSolPiReducer("bash", "go test ./...", 150_000, cfg) === true);
  check("shouldDeferToSolPiReducer does not defer >600KB diagnostic bash output", shouldDeferToSolPiReducer("bash", "go test ./...", 700_000, cfg) === false);
  check("shouldDeferToSolPiReducer does not defer non-diagnostic bash output", shouldDeferToSolPiReducer("bash", "cat big.log", 150_000, cfg) === false);

  const diagSmallEv = { toolName: "bash", input: { command: "go test ./..." }, content: [{ type: "text", text: payload150k }] };
  check("processReplToolResult defers <=600KB diagnostic log to SoL-Pi Reducer", processReplToolResult(diagSmallEv, cfg, s) === undefined);

  const diagHugeEv = { toolName: "bash", input: { command: "go test ./..." }, content: [{ type: "text", text: payload700k }] };
  const hugeRes = processReplToolResult(diagHugeEv, cfg, s);
  check("processReplToolResult intercepts >600KB diagnostic fallback via returned { content }", Boolean(hugeRes?.content?.[0]?.text?.includes("#repl_buf_")));
  check("processReplToolResult does not mutate original event.content", diagHugeEv.content[0].text === payload700k);

  const nonDiagEv = { toolName: "bash", input: { command: "cat huge.txt" }, content: [{ type: "text", text: payload150k }] };
  const nonDiagRes = processReplToolResult(nonDiagEv, cfg, s);
  check("processReplToolResult intercepts >100KB non-diagnostic output via { content }", Boolean(nonDiagRes?.content?.[0]?.text?.includes("#repl_buf_")));
}

// LRU promotion on get(): accessing oldest buffer promotes it so newer unaccessed buffer evicts first
{
  const lruStore = new ReplContextStore(350 * 1024, 2);
  const mk = (tag: string) => `${tag}: ` + "z".repeat(110 * 1024);
  const b0 = lruStore.store(mk("b0"), "t0").bufferId!;
  const b1 = lruStore.store(mk("b1"), "t1").bufferId!;
  const b2 = lruStore.store(mk("b2"), "t2").bufferId!;
  check("LRU promotion: b0 touched before b3 insert", Boolean(lruStore.get(b0)));
  const b3 = lruStore.store(mk("b3"), "t3").bufferId!;
  check("LRU promotion: touched b0 survives while untouched b1 evicts", Boolean(lruStore.get(b0)) && !lruStore.get(b1) && Boolean(lruStore.get(b2)) && Boolean(lruStore.get(b3)));
}

// --------------------------------------------------------------------------
// Cycle 3 regressions: raw-byte threshold, preview noise stripping, ReDoS/len guard, maxBytes, session reset
// --------------------------------------------------------------------------
{
  const s = new ReplContextStore();
  // >100KB raw output bloated by ANSI color escapes + CR spinner overwrites,
  // while visible text after stripping is < 500 bytes. Must still intercept!
  const spinnerChunks = Array.from({ length: 6500 }, (_, i) => `\x1b[32mStep ${i}\x1b[0m\r`).join("");
  const noisyOutput = `${spinnerChunks}\x1b[1mDone step 1\x1b[0m\nline 2\nline 3\nline 4\nline 5`;
  const noisyRes = s.store(noisyOutput, "bash");
  check(
    "Cycle 3: REPL_THRESHOLD_BYTES evaluates raw bytes before ANSI/CR preview stripping",
    noisyRes.intercepted === true &&
      noisyRes.entry!.byteLength > REPL_THRESHOLD_BYTES &&
      noisyRes.entry!.content === noisyOutput,
  );
  check(
    "Cycle 3: store() strips ANSI and CR spinner noise in preview only",
    !noisyRes.entry!.preview.includes("\x1b") &&
      !noisyRes.entry!.preview.includes("\r") &&
      noisyRes.entry!.preview.split("\n")[0] === "Done step 1",
    noisyRes.entry!.preview,
  );
}

{
  const s = new ReplContextStore();
  const payload = [
    ...Array.from({ length: 1800 }, (_, i) => `L-${i}: あいうえお error payload ${"x".repeat(60)}`),
  ].join("\n");
  const { bufferId } = s.store(payload, "bash");
  const id = bufferId!;

  // pattern.length <= 512 enforcement
  const pat513 = "a".repeat(513);
  const pat512 = "x".repeat(60);
  const overLen = s.filter({ bufferId: id, pattern: pat513 });
  check("Cycle 3: filter() rejects pattern > 512 chars", Boolean(overLen.error) && overLen.matchedLines === 0);
  const okLen = s.filter({ bufferId: id, pattern: pat512, maxMatches: 2 });
  check("Cycle 3: filter() accepts pattern <= 512 chars", !okLen.error && okLen.matchedLines === 2);

  // Nested-quantifier ReDoS guard (regex mode only)
  for (const evil of ["(a+)+", "([a-z]+)*", "(?:a?)+", "((a+)b){2,}"]) {
    const t0 = performance.now();
    const res = s.filter({ bufferId: id, pattern: evil, isRegex: true });
    const dt = performance.now() - t0;
    check(`Cycle 3: filter() rejects ReDoS pattern '${evil}' immediately`, Boolean(res.error) && dt < 50);
  }
  const literalEvil = s.filter({ bufferId: id, pattern: "(a+)+", isRegex: false });
  check("Cycle 3: filter() allows literal '(a+)+' when isRegex is false", !literalEvil.error);
  const safeGroup = s.filter({ bufferId: id, pattern: "(error|warn)+", isRegex: true, maxMatches: 3 });
  check("Cycle 3: filter() allows safe grouped regex '(error|warn)+'", !safeGroup.error && safeGroup.matchedLines === 3);

  // UTF-8 safe maxBytes truncation on filter()
  const capped = s.filter({ bufferId: id, pattern: "あいうえお", maxBytes: 42 });
  check(
    "Cycle 3: filter() maxBytes truncates UTF-8 safely within budget",
    capped.truncated === true &&
      Buffer.byteLength(capped.content, "utf-8") <= 42 &&
      !capped.content.includes("\uFFFD"),
    `bytes=${Buffer.byteLength(capped.content, "utf-8")}`,
  );
}

// context-hub resetOnSession clears globalReplStore on session_start and session_before_switch
{
  const handlers: Record<string, ((...a: any[]) => Promise<any>)[]> = {};
  const piMock: any = {
    on: (ev: string, fn: any) => void (handlers[ev] ??= []).push(fn),
    registerTool: () => void 0,
    registerCommand: () => void 0,
    getActiveTools: () => [],
  };
  contextHubDefault(piMock);
  globalReplStore.clear();
  const bigOut = "x".repeat(REPL_THRESHOLD_BYTES + 128);
  globalReplStore.store(bigOut, "bash");
  check("Cycle 3: globalReplStore populated before session_before_switch", globalReplStore.getBufferCount() === 1);
  for (const fn of handlers["session_before_switch"] ?? []) await fn({}, {});
  check(
    "Cycle 3: session_before_switch clears globalReplStore",
    globalReplStore.getBufferCount() === 0 && globalReplStore.getTotalBytes() === 0,
  );
  globalReplStore.store(bigOut, "bash");
  for (const fn of handlers["session_start"] ?? []) await fn({}, {});
  check(
    "Cycle 3: session_start clears globalReplStore",
    globalReplStore.getBufferCount() === 0 && globalReplStore.getTotalBytes() === 0,
  );
}

// --------------------------------------------------------------------------
// Cycle 14: identical buffer dedup preserves totalBytes, refreshes LRU, keeps intercepted: true
// --------------------------------------------------------------------------
{
  const dedupStore = new ReplContextStore(350 * 1024, 2);
  const mk = (tag: string) => `${tag}: ` + "q".repeat(110 * 1024);
  const c0 = mk("d0");
  const c1 = mk("d1");
  const c2 = mk("d2");
  const c3 = mk("d3");

  const r0 = dedupStore.store(c0, "bash");
  const r1 = dedupStore.store(c1, "bash");
  const r2 = dedupStore.store(c2, "bash");
  const bytesBeforeDup = dedupStore.getTotalBytes();
  const countBeforeDup = dedupStore.getBufferCount();
  const prevAccess = r0.entry!.lastAccessedAt;

  // Duplicate store of c0 must keep totalBytes/count invariant, refresh LRU order, and return intercepted: true
  const r0Dup = dedupStore.store(c0, "read");
  check(
    "Cycle 14: identical store returns intercepted: true with matching handle and summary",
    r0Dup.intercepted === true &&
      r0Dup.bufferId === r0.bufferId &&
      r0Dup.handle === r0.handle &&
      Boolean(r0Dup.summary?.includes(r0.handle!)) &&
      r0Dup.entry === r0.entry,
  );
  check(
    "Cycle 14: identical store keeps totalBytes and bufferCount invariant",
    dedupStore.getTotalBytes() === bytesBeforeDup && dedupStore.getBufferCount() === countBeforeDup,
  );
  check(
    "Cycle 14: identical store updates lastAccessedAt",
    r0Dup.entry!.lastAccessedAt >= prevAccess,
  );

  // Inserting c3 should now evict d1 (oldest untouched), preserving promoted d0
  const r3 = dedupStore.store(c3, "bash");
  const expectedTotal = r0.entry!.byteLength + r2.entry!.byteLength + r3.entry!.byteLength;
  check(
    "Cycle 14: duplicate store promoted d0 in LRU so d1 evicts before d0",
    Boolean(dedupStore.get(r0.bufferId!)) &&
      !dedupStore.get(r1.bufferId!) &&
      Boolean(dedupStore.get(r2.bufferId!)) &&
      Boolean(dedupStore.get(r3.bufferId!)),
  );
  check(
    "Cycle 14: totalBytes matches surviving buffers after eviction",
    dedupStore.getTotalBytes() === expectedTotal,
  );

  // processReplToolResult still replaces repeated >100KB output without inflating store
  const cfg = DEFAULT_CONFIG;
  const evDup = { toolName: "bash", input: { command: "cat repeat.log" }, content: [{ type: "text", text: c0 }] };
  const resDup1 = processReplToolResult(evDup, cfg, dedupStore);
  const resDup2 = processReplToolResult(evDup, cfg, dedupStore);
  check(
    "Cycle 14: processReplToolResult intercepts repeated identical >100KB outputs cleanly",
    Boolean(resDup1?.content?.[0]?.text?.includes(r0.handle!)) &&
      Boolean(resDup2?.content?.[0]?.text?.includes(r0.handle!)) &&
      dedupStore.getTotalBytes() === expectedTotal,
  );

  dedupStore.delete(r0.bufferId!);
  dedupStore.clear();
  check(
    "Cycle 14: delete() and clear() leave store leak-free",
    dedupStore.getBufferCount() === 0 && dedupStore.getTotalBytes() === 0 && dedupStore.list().length === 0,
  );
}

// --------------------------------------------------------------------------
// Cycle 23: stripTerminalNoise parity (sol-pi-core vs repl-context-core)
// --------------------------------------------------------------------------
{
  const cases: Array<{ name: string; input: string; expected: string }> = [
    { name: "empty string fast-path", input: "", expected: "" },
    { name: "clean ASCII fast-path", input: "plain log output line", expected: "plain log output line" },
    { name: "clean multi-line UTF-8 fast-path", input: "日本語ログ\nline 2\n", expected: "日本語ログ\nline 2\n" },
    { name: "CSI SGR colors and bold", input: "\x1b[32mPASS\x1b[0m \x1b[1;31mFAIL\x1b[0m", expected: "PASS FAIL" },
    { name: "CSI private-mode cursor hide/show (ESC [?25l / ?25h)", input: "\x1b[?25lcompiling\x1b[?25h", expected: "compiling" },
    { name: "CSI erase line and cursor column with intermediate byte", input: "\x1b[2K\x1b[1Gready\x1b[0 q", expected: "ready" },
    { name: "OSC title with BEL terminator", input: "\x1b]0;build-title\x07hello", expected: "hello" },
    { name: "OSC 8 hyperlink with BEL terminator", input: "\x1b]8;;https://example.com\x07link\x1b]8;;\x07", expected: "link" },
    { name: "OSC title with ST (ESC \\) terminator", input: "\x1b]0;st-title\x1b\\world", expected: "world" },
    { name: "OSC 8 hyperlink with ST (ESC \\) terminator", input: "\x1b]8;;https://example.com\x1b\\docs\x1b]8;;\x1b\\", expected: "docs" },
    { name: "unterminated OSC stops at newline", input: "\x1b]0;unterminated\nkeep me\x07", expected: "0;unterminated\nkeep me\x07" },
    { name: "2-byte ESC M (reverse index)", input: "before\x1bMafter", expected: "beforeafter" },
    { name: "2-byte Fe escape range (@..Z, \\, ^, _)", input: "\x1b@a\x1bDb\x1bEc\x1bHd\x1bMe\x1bZf\x1b\\g\x1b^h\x1b_i", expected: "abcdefghi" },
    { name: "combined OSC + CSI private + 2-byte ESC M", input: "\x1b]0;title\x07\x1b[?25l\x1bM\x1b[36mrunning\x1b[0m\x1b[?25h", expected: "running" },
    { name: "CRLF normalization preserves trailing newline", input: "line1\r\nline2\r\n", expected: "line1\nline2\n" },
    { name: "CRLF normalization preserves blank lines", input: "line1\r\n\r\nline3\r\n", expected: "line1\n\nline3\n" },
    { name: "CR spinner overwrite keeps final frame", input: "10%\r50%\r100%", expected: "100%" },
    { name: "CR spinner with single trailing CR", input: "loading 10%\rloading 100%\r", expected: "loading 100%" },
    { name: "CR spinner with multiple trailing CR+", input: "step 1\rstep 2\r\r\r", expected: "step 2" },
    { name: "CR-only line collapses to empty string", input: "\r\r\r", expected: "" },
    { name: "leading CR before text", input: "\rfinal", expected: "final" },
    { name: "double internal CR keeps last segment", input: "old\r\rnew", expected: "new" },
    { name: "CR overwrite with spaces preserves whitespace line", input: "old text\r   \r", expected: "   " },
    {
      name: "multi-line mixed OSC/CSI/2-byte/CRLF/CR spinners and blank line",
      input:
        "\x1b]0;build\x07\x1b[?25l\x1b[32mPASS\x1b[0m \x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\\r\n" +
        "compiling 10%\rcompiling 50%\r\x1b[33mcompiling 100%\x1b[0m\r\r\n" +
        "\r\n" +
        "\x1bMstep A\rstep B\r" +
        "\nplain\r\n",
      expected: "PASS link\ncompiling 100%\n\nstep B\nplain\n",
    },
  ];

  for (const tc of cases) {
    const solOut = solPiStripTerminalNoise(tc.input);
    const replOut = replStripTerminalNoise(tc.input);
    check(
      `Cycle 23 stripTerminalNoise parity: ${tc.name}`,
      solOut === tc.expected && replOut === tc.expected && solOut === replOut,
      `expected=${JSON.stringify(tc.expected)} sol=${JSON.stringify(solOut)} repl=${JSON.stringify(replOut)}`,
    );
  }

  // Clean-string fast-path preserves exact string without modification
  const cleanRef = "no escapes or carriage returns here\nsecond line";
  check(
    "Cycle 23 stripTerminalNoise fast-path returns clean string unchanged",
    solPiStripTerminalNoise(cleanRef) === cleanRef && replStripTerminalNoise(cleanRef) === cleanRef,
  );
}

// --------------------------------------------------------------------------
// Cycle 23: TypeBox Type.Unsafe string enum Value.Check validation
// --------------------------------------------------------------------------
async function loadRealTypebox(): Promise<{ Type: any; Value: any }> {
  try {
    const [typeMod, valueMod] = await Promise.all([import("typebox/type"), import("typebox/value")]);
    if (typeof typeMod?.Unsafe === "function" && typeof valueMod?.Value?.Check === "function") {
      return { Type: typeMod, Value: valueMod.Value };
    }
  } catch {
    // Under `bun test`, auto-install is off and test-preload stubs bare "typebox"; fall back to Bun cache.
  }
  const bunInstall = process.env.BUN_INSTALL || path.join(os.homedir(), ".bun");
  const cacheDir = path.join(bunInstall, "install", "cache");
  if (fs.existsSync(cacheDir)) {
    const dirs = fs
      .readdirSync(cacheDir)
      .filter((d) => d.startsWith("typebox@"))
      .sort()
      .reverse();
    for (const d of dirs) {
      const typeEntry = path.join(cacheDir, d, "build", "type", "index.mjs");
      const valueEntry = path.join(cacheDir, d, "build", "value", "index.mjs");
      if (fs.existsSync(typeEntry) && fs.existsSync(valueEntry)) {
        const [typeMod, valueMod] = await Promise.all([
          import(pathToFileURL(typeEntry).href),
          import(pathToFileURL(valueEntry).href),
        ]);
        if (typeof typeMod?.Unsafe === "function" && typeof valueMod?.Value?.Check === "function") {
          return { Type: typeMod, Value: valueMod.Value };
        }
      }
    }
  }
  throw new Error("Real typebox package (typebox/type + typebox/value) not found");
}

{
  const { Type, Value } = await loadRealTypebox();
  const stringEnum = <const T extends readonly string[]>(values: T, opts?: Record<string, unknown>) =>
    Type.Unsafe({ ...opts, type: "string", enum: [...values] });

  const actionSchema = stringEnum(["push", "pop", "status"]);
  check(
    "Cycle 23 TypeBox stringEnum emits native JSON Schema string enum",
    actionSchema.type === "string" &&
      Array.isArray(actionSchema.enum) &&
      actionSchema.enum.length === 3 &&
      actionSchema.enum[0] === "push" &&
      actionSchema.enum[1] === "pop" &&
      actionSchema.enum[2] === "status",
  );
  for (const valid of ["push", "pop", "status"]) {
    check(`Cycle 23 TypeBox Value.Check accepts valid enum '${valid}'`, Value.Check(actionSchema, valid) === true);
  }
  for (const invalid of ["reset", "", "PUSH", "push ", 0, 1, null, undefined, true, {}, []]) {
    check(
      `Cycle 23 TypeBox Value.Check rejects invalid value ${JSON.stringify(invalid)}`,
      Value.Check(actionSchema, invalid) === false,
    );
  }

  const splitSchema = stringEnum(["none", "hsplit", "vsplit"], { description: "Split mode", default: "none" });
  check(
    "Cycle 23 TypeBox stringEnum preserves description and default metadata",
    splitSchema.description === "Split mode" && splitSchema.default === "none" && splitSchema.type === "string",
  );
  check("Cycle 23 TypeBox Value.Check accepts splitSchema valid value", Value.Check(splitSchema, "vsplit") === true);
  check("Cycle 23 TypeBox Value.Check rejects splitSchema invalid value", Value.Check(splitSchema, "grid") === false);

  const toolParamsSchema = Type.Object({
    action: actionSchema,
    split: Type.Optional(splitSchema),
  });
  check(
    "Cycle 23 TypeBox Object accepts valid required enum with omitted optional enum",
    Value.Check(toolParamsSchema, { action: "push" }) === true,
  );
  check(
    "Cycle 23 TypeBox Object accepts valid required + optional enum",
    Value.Check(toolParamsSchema, { action: "pop", split: "hsplit" }) === true,
  );
  check(
    "Cycle 23 TypeBox Object rejects missing required enum",
    Value.Check(toolParamsSchema, {}) === false,
  );
  check(
    "Cycle 23 TypeBox Object rejects invalid required enum",
    Value.Check(toolParamsSchema, { action: "unknown" }) === false,
  );
  check(
    "Cycle 23 TypeBox Object rejects invalid optional enum",
    Value.Check(toolParamsSchema, { action: "status", split: "diagonal" }) === false,
  );
  check(
    "Cycle 23 TypeBox Object rejects non-string optional enum",
    Value.Check(toolParamsSchema, { action: "status", split: 42 }) === false,
  );
}

// --------------------------------------------------------------------------
// Cycle 31: scanBufferMetadata, sticky BRACE_QUANTIFIER_RE, WeakMap line cache,
//           and ascending interval merge in filter()
// --------------------------------------------------------------------------
{
  // (a) scanBufferMetadata & store() exact parity vs split(/\r?\n/)
  const refMeta = (s: string) => {
    const lines = s.split(/\r?\n/);
    return {
      lineCount: lines.length,
      preview: lines.slice(0, 5).map(replStripTerminalNoise).join("\n"),
    };
  };

  const directCases: Array<{ name: string; input: string }> = [
    { name: "empty string", input: "" },
    { name: "1 line", input: "only one line" },
    { name: "1 line + trailing LF", input: "only one line\n" },
    { name: "5 lines exact", input: "l1\nl2\nl3\nl4\nl5" },
    { name: "5 lines + trailing LF", input: "l1\nl2\nl3\nl4\nl5\n" },
    { name: "6 lines exact", input: "l1\nl2\nl3\nl4\nl5\nl6" },
    { name: "6 lines + trailing LF", input: "l1\nl2\nl3\nl4\nl5\nl6\n" },
    { name: "CRLF 5 lines + trailing CRLF", input: "l1\r\nl2\r\nl3\r\nl4\r\nl5\r\n" },
    { name: "double CR before LF (\\r\\r\\n)", input: "a\r\r\nb\r\r\nc\r\nd\r\ne\r\nf" },
    { name: "bare EOF CR", input: "l1\nl2\nl3\nl4\nl5\r" },
    { name: "single line bare EOF CR", input: "tail-cr\r" },
    { name: "5 bare LFs", input: "\n\n\n\n\n" },
    { name: "ANSI + spinner CR + \\r\\r\\n + EOF \\r", input: "\x1b[32mok\x1b[0m\r\nspin1\rspin2\r\r\n3\n4\n5\r\n6\r" },
  ];

  for (const tc of directCases) {
    const got = scanBufferMetadata(tc.input);
    const exp = refMeta(tc.input);
    check(
      `Cycle 31 scanBufferMetadata parity (${tc.name})`,
      got.lineCount === exp.lineCount && got.preview === exp.preview,
      `got=${JSON.stringify(got)} exp=${JSON.stringify(exp)}`,
    );
  }

  // >100KB store() parity across required boundary shapes
  const pad = "x".repeat(25 * 1024);
  const storeParityCases: Array<{ name: string; payload: string }> = [
    { name: "5-line >100KB", payload: `${pad}1\n${pad}2\n${pad}3\n${pad}4\n${pad}5` },
    { name: "5-line + trailing LF >100KB", payload: `${pad}1\n${pad}2\n${pad}3\n${pad}4\n${pad}5\n` },
    { name: "6-line >100KB", payload: `${pad}1\n${pad}2\n${pad}3\n${pad}4\n${pad}5\n6` },
    { name: "\\r\\r\\n >100KB", payload: `${pad}1\r\r\n${pad}2\r\r\n${pad}3\r\r\n${pad}4\r\r\n${pad}5\r\r\n6` },
    { name: "EOF-\\r >100KB", payload: `${pad}1\n${pad}2\n${pad}3\n${pad}4\n${pad}5\n${pad}6\r` },
  ];

  const metaStore = new ReplContextStore();
  for (const tc of storeParityCases) {
    const res = metaStore.store(tc.payload, "scan_parity");
    const exp = refMeta(tc.payload);
    check(
      `Cycle 31 store() metadata parity (${tc.name})`,
      res.intercepted === true &&
        res.entry?.lineCount === exp.lineCount &&
        res.entry?.preview === exp.preview,
      `gotLine=${res.entry?.lineCount} expLine=${exp.lineCount}`,
    );
  }
}

{
  // (b) BRACE_QUANTIFIER_RE sticky lastIndex parity across sequential valid/invalid quantifiers
  const q24 = parseRegexQuantifier("a{2,4}", 1);
  check(
    "Cycle 31 parseRegexQuantifier {2,4}",
    q24.isQuantifier === true && q24.isRepeating === true && q24.nextIndex === 6,
  );
  const q3 = parseRegexQuantifier("a{3}", 1);
  check(
    "Cycle 31 parseRegexQuantifier {3}",
    q3.isQuantifier === true && q3.isRepeating === true && q3.nextIndex === 4,
  );
  const q1 = parseRegexQuantifier("a{1}", 1);
  check(
    "Cycle 31 parseRegexQuantifier {1} is non-repeating",
    q1.isQuantifier === true && q1.isRepeating === false && q1.nextIndex === 4,
  );
  const qBad = parseRegexQuantifier("a{bad}", 1);
  check(
    "Cycle 31 parseRegexQuantifier {bad} returns non-quantifier without breaking next match",
    qBad.isQuantifier === false && qBad.isRepeating === false && qBad.nextIndex === 1,
  );
  const qLazy = parseRegexQuantifier("xx{2,}?yy", 2);
  check(
    "Cycle 31 parseRegexQuantifier {2,}? at non-zero index",
    qLazy.isQuantifier === true && qLazy.isRepeating === true && qLazy.nextIndex === 7,
  );

  check("Cycle 31 sequential quantifiers safe: a{2,4}b{3}c{bad}d{2,}?", !hasNestedQuantifier("a{2,4}b{3}c{bad}d{2,}?"));
  check("Cycle 31 nested quantifier detected: (a{1,2})+", hasNestedQuantifier("(a{1,2})+"));
  check("Cycle 31 nested quantifier after {bad} detected: (a{bad}b{2,4})+", hasNestedQuantifier("(a{bad}b{2,4})+"));
  check("Cycle 31 literal {bad} inside repeated group allowed: (a{bad}b)+", !hasNestedQuantifier("(a{bad}b)+"));
  check("Cycle 31 {1} quantifier inside non-repeating group allowed: (a{bad}b{1})?", !hasNestedQuantifier("(a{bad}b{1})?"));
  check("Cycle 31 {1} quantifier inside repeating group rejected: (a{bad}b{1})+", hasNestedQuantifier("(a{bad}b{1})+"));
  check("Cycle 31 nested lazy brace quantifier detected: (a{2,}?)+", hasNestedQuantifier("(a{2,}?)+"));

  const reStore = new ReplContextStore();
  const rePayload = Array.from({ length: 1200 }, (_, i) => `row-${i}: aaa bbb ccc ddd ${"z".repeat(80)}`).join("\n");
  const reId = reStore.store(rePayload, "regex_test").bufferId!;
  const safeBrace = reStore.filter({ bufferId: reId, pattern: "a{2,4} b{3} c{bad}|d{2,}?", isRegex: true, maxMatches: 2 });
  check("Cycle 31 filter accepts sequential brace quantifiers", !safeBrace.error && safeBrace.matchedLines === 2);
  const unsafeBrace = reStore.filter({ bufferId: reId, pattern: "(a{1,2})+", isRegex: true });
  check("Cycle 31 filter rejects nested (a{1,2})+", Boolean(unsafeBrace.error));
}

{
  // (c) WeakMap lazy line cache reuse & pre-split validation using entry.lineCount
  const cacheStore = new ReplContextStore();
  const cacheLines = Array.from({ length: 1500 }, (_, i) => `cache-line-${i + 1}: ${"k".repeat(80)}`);
  const cachePayload = cacheLines.join("\n");

  let payloadSplitCalls = 0;
  const origSplit = String.prototype.split;
  String.prototype.split = function (this: string, separator: any, limit?: number): any {
    if (String(this) === cachePayload) {
      payloadSplitCalls++;
    }
    return origSplit.call(this, separator, limit);
  };

  try {
    const stored = cacheStore.store(cachePayload, "cache_test");
    const cid = stored.bufferId!;
    check("Cycle 31 store() does not split payload", payloadSplitCalls === 0);

    // Invalid queries must fail using entry.lineCount / pattern guards BEFORE splitting
    const oob = cacheStore.slice({ bufferId: cid, startLine: 9999 });
    const inv = cacheStore.slice({ bufferId: cid, startLine: 50, endLine: 10 });
    const tooLong = cacheStore.filter({ bufferId: cid, pattern: "x".repeat(513) });
    const unsafeRe = cacheStore.filter({ bufferId: cid, pattern: "(a{1,2})+", isRegex: true });
    const badRe = cacheStore.filter({ bufferId: cid, pattern: "[unclosed", isRegex: true });

    check(
      "Cycle 31 invalid slice/filter queries reject before lazy split",
      Boolean(oob.error) &&
        oob.totalLines === 1500 &&
        Boolean(inv.error) &&
        inv.totalLines === 1500 &&
        Boolean(tooLong.error) &&
        tooLong.totalLines === 1500 &&
        Boolean(unsafeRe.error) &&
        unsafeRe.totalLines === 1500 &&
        Boolean(badRe.error) &&
        badRe.totalLines === 1500 &&
        payloadSplitCalls === 0,
      `payloadSplitCalls=${payloadSplitCalls}`,
    );

    // First valid query splits once; subsequent slice/head/tail/filter reuse WeakMap cache
    const s1 = cacheStore.slice({ bufferId: cid, startLine: 10, endLine: 12 });
    const h1 = cacheStore.head(cid, 3);
    const t1 = cacheStore.tail(cid, 3);
    const s2 = cacheStore.slice({ bufferId: cid, startLine: 100, endLine: 102 });
    const f1 = cacheStore.filter({ bufferId: cid, pattern: "cache-line-42:" });
    const f2 = cacheStore.filter({ bufferId: cid, pattern: "^cache-line-99:", isRegex: true });

    check(
      "Cycle 31 repeated slice/head/tail/filter reuse split array (splitCalls === 1)",
      !s1.error &&
        s1.matchedLines === 3 &&
        !h1.error &&
        h1.content.startsWith("L1:") &&
        !t1.error &&
        t1.content.includes("L1500:") &&
        !s2.error &&
        s2.content.includes("L100:") &&
        !f1.error &&
        f1.matchedLines === 1 &&
        !f2.error &&
        f2.matchedLines === 1 &&
        payloadSplitCalls === 1,
      `payloadSplitCalls=${payloadSplitCalls}`,
    );

    // Mutating entry.content invalidates cached.content === entry.content check
    const rawEntry = cacheStore.get(cid)!;
    const mutatedPayload = `${cachePayload}\nextra-line`;
    rawEntry.content = mutatedPayload;
    rawEntry.lineCount = 1501;
    const afterMut = cacheStore.tail(cid, 2);
    check(
      "Cycle 31 WeakMap entry cache detects entry.content change",
      !afterMut.error && afterMut.content.includes("L1501: extra-line"),
    );
  } finally {
    String.prototype.split = origSplit;
  }
}

{
  // (d) filter() ascending interval merge, overlapping contextLines, fractional contextLines, EOF clamping
  const mergeStore = new ReplContextStore();
  const total = 1200;
  const rows: string[] = [];
  const matchSet = new Set([1, 2, 4, 100, 102, 1199, 1200]); // 1-indexed lines
  for (let i = 1; i <= total; i++) {
    rows.push(matchSet.has(i) ? `HIT-${i}: ${"m".repeat(90)}` : `pad-${i}: ${"p".repeat(90)}`);
  }
  const mid = mergeStore.store(rows.join("\n"), "merge_test").bufferId!;

  const extractLineNums = (content: string): number[] =>
    content.split("\n").map((l) => Number.parseInt(l.slice(1, l.indexOf(":")), 10));

  const isStrictlyAscending = (nums: number[]): boolean =>
    nums.every((n, idx) => idx === 0 || n > nums[idx - 1]);

  // Overlapping intervals at start (1,2,4 with ctx=2 -> 1..6), middle (100,102 with ctx=2 -> 98..104), EOF (1199,1200 with ctx=2 -> 1197..1200)
  const overlapRes = mergeStore.filter({ bufferId: mid, pattern: "HIT-", contextLines: 2 });
  const overlapNums = extractLineNums(overlapRes.content);
  const expectedOverlap = [1, 2, 3, 4, 5, 6, 98, 99, 100, 101, 102, 103, 104, 1197, 1198, 1199, 1200];
  check(
    "Cycle 31 filter() overlapping contextLines=2 merges strictly ascending without duplicates and clamps start/EOF",
    !overlapRes.error &&
      overlapRes.matchedLines === 7 &&
      isStrictlyAscending(overlapNums) &&
      JSON.stringify(overlapNums) === JSON.stringify(expectedOverlap),
    `nums=${JSON.stringify(overlapNums)}`,
  );

  // Fractional contextLines (1.9 -> floor 1; 0.7 -> floor 0; negative -> 0)
  const fracRes = mergeStore.filter({ bufferId: mid, pattern: "HIT-100:", contextLines: 1.9 });
  const fracNums = extractLineNums(fracRes.content);
  check(
    "Cycle 31 filter() fractional contextLines=1.9 floors to 1",
    !fracRes.error &&
      !fracRes.content.includes("undefined") &&
      JSON.stringify(fracNums) === JSON.stringify([99, 100, 101]),
    `nums=${JSON.stringify(fracNums)}`,
  );

  const fracZero = mergeStore.filter({ bufferId: mid, pattern: "HIT-100:", contextLines: 0.7 });
  check(
    "Cycle 31 filter() fractional contextLines=0.7 floors to 0",
    !fracZero.error && JSON.stringify(extractLineNums(fracZero.content)) === JSON.stringify([100]),
  );

  const negCtx = mergeStore.filter({ bufferId: mid, pattern: "HIT-100:", contextLines: -2 });
  check(
    "Cycle 31 filter() negative contextLines clamps to 0",
    !negCtx.error && JSON.stringify(extractLineNums(negCtx.content)) === JSON.stringify([100]),
  );

  // maxMatches break condition with overlapping contextLines
  const cappedHits = mergeStore.filter({ bufferId: mid, pattern: "HIT-", contextLines: 2, maxMatches: 3 });
  const cappedNums = extractLineNums(cappedHits.content);
  check(
    "Cycle 31 filter() maxMatches=3 preserves rawMatchCount and truncated flag with ascending context",
    !cappedHits.error &&
      cappedHits.matchedLines === 3 &&
      cappedHits.truncated === true &&
      isStrictlyAscending(cappedNums) &&
      JSON.stringify(cappedNums) === JSON.stringify([1, 2, 3, 4, 5, 6]),
    `nums=${JSON.stringify(cappedNums)}`,
  );
}

console.log(`\nrepl-context: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
