/**
 * Unit Tests for Idempotent Session Journal Core
 *
 * Tests deterministic SHA-256 key computation (canonical JSON key order invariance),
 * atomic JSONL journal appending, replay bypass for COMPLETED calls, and re-execution
 * on FAILED/PENDING calls.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  computeIdempotencyKey,
  canonicalizeJson,
  computeParamsHash,
  SessionJournal,
  MAX_CANONICALIZE_DEPTH,
  RESULT_PREVIEW_CHARS,
  pruneJournalDir,
} from "./session-journal-core";
import { isReadOnlyToolCall } from "../session-hub";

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

function eq<T>(name: string, actual: T, expected: T, msg?: string) {
  const ok = actual === expected;
  check(name, ok, msg || `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// 1. Canonical JSON sorting: key order invariance
const objA = { b: 2, a: 1, c: { y: "test", x: 10 } };
const objB = { a: 1, c: { x: 10, y: "test" }, b: 2 };
eq(
  "canonicalizeJson sorts keys at root and nested levels",
  canonicalizeJson(objA),
  canonicalizeJson(objB)
);

// 2. Deterministic SHA-256 idempotency key: key order invariance
const key1 = computeIdempotencyKey("bash", { cmd: "git status", timeout: 1000 }, "/home/repo");
const key2 = computeIdempotencyKey("bash", { timeout: 1000, cmd: "git status" }, "/home/repo");
eq("computeIdempotencyKey is invariant to object key order", key1, key2);

// 3. Sensitivity to toolName, params, and cwd
const keyDiffTool = computeIdempotencyKey("read_file", { timeout: 1000, cmd: "git status" }, "/home/repo");
check("Different tool yields different key", key1 !== keyDiffTool);

const keyDiffParams = computeIdempotencyKey("bash", { cmd: "git diff" }, "/home/repo");
check("Different params yield different key", key1 !== keyDiffParams);

const keyDiffCwd = computeIdempotencyKey("bash", { cmd: "git status", timeout: 1000 }, "/other/repo");
check("Different cwd yields different key", key1 !== keyDiffCwd);

// 4. Circular reference handling in canonicalizeJson
const circularObj: any = { name: "loop" };
circularObj.self = circularObj;
let circularJson = "";
try {
  circularJson = canonicalizeJson(circularObj);
  check("Circular references handled safely without throwing", circularJson.includes("[Circular]"));
} catch (err: any) {
  check("Circular references handled safely without throwing", false, err.message);
}

// 4b. Shared (non-circular, DAG-shaped) references must NOT be flagged as circular,
// and must canonicalize identically to a structurally-equal distinct object so that
// semantically-identical params always produce the same idempotency key.
const sharedLeaf = { x: 1 };
const withSharedRef = { a: sharedLeaf, b: sharedLeaf };
const withDistinctEqual = { a: { x: 1 }, b: { x: 1 } };
check(
  "Shared non-circular reference is NOT flagged as [Circular]",
  !canonicalizeJson(withSharedRef).includes("[Circular]")
);
check(
  "Shared ref and distinct-equal objects canonicalize identically",
  canonicalizeJson(withSharedRef) === canonicalizeJson(withDistinctEqual)
);
check(
  "Shared-ref and distinct-equal params yield the SAME idempotency key",
  computeIdempotencyKey("Read", withSharedRef, "/tmp") ===
    computeIdempotencyKey("Read", withDistinctEqual, "/tmp")
);
// Reused array (realistic: an options list referenced twice)
const opts = ["--flag"];
check(
  "Reused array reference is NOT flagged as [Circular]",
  !canonicalizeJson({ cmd: "x", extra: opts, fallback: opts }).includes("[Circular]")
);
// True ancestor cycle through an array must still be caught
const cyclicArr: any[] = [1];
cyclicArr.push(cyclicArr);
check(
  "True array self-cycle still detected as [Circular]",
  canonicalizeJson(cyclicArr).includes("[Circular]")
);

// 5. Journal lifecycle with temporary file
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-journal-test-"));
const testJournalPath = path.join(tempDir, "test-session.jsonl");

try {
  const journal = new SessionJournal(testJournalPath);

  // Initial state is empty
  const initialHistory = journal.getHistory();
  eq("New journal has 0 entries", initialHistory.length, 0);
  const initialStatus = journal.getStatus();
  eq("New journal totalEntries is 0", initialStatus.totalEntries, 0);

  // Record tool start (PENDING)
  const toolCall1 = {
    toolName: "bash",
    params: { command: "make test" },
    cwd: "/workspace",
    sessionId: "sess-1",
  };
  const startEntry = journal.recordStart(toolCall1);
  const call1Key = startEntry.idempotencyKey;

  check("recordStart returns PENDING entry", startEntry.status === "PENDING");
  check("idempotencyKey is populated", Boolean(call1Key) && call1Key.length === 64);

  // Replay check during PENDING: must NOT replay (replayed = false)
  const pendingReplay = journal.checkReplay(call1Key);
  check("PENDING tool execution does not trigger replay", pendingReplay.replayed === false);

  // Record tool completion (COMPLETED)
  const executionOutput = { stdout: "10 tests passed", exitCode: 0 };
  journal.recordCompletion(call1Key, executionOutput, 0);

  // Replay check after COMPLETED: MUST replay (replayed = true)
  const completedReplay = journal.checkReplay(call1Key);
  check("COMPLETED tool execution triggers replay bypass", completedReplay.replayed === true);
  eq("Replayed result matches cached execution output", completedReplay.result?.stdout, "10 tests passed");

  // TTL guard: a fresh completion replays, but an old completion must NOT
  // replay when maxAgeMs is set (protects read-only tools from stale
  // snapshots after filesystem edits).
  const freshTtlReplay = journal.checkReplay(call1Key, 30_000);
  check("Recent COMPLETED execution replays within TTL", freshTtlReplay.replayed === true);

  // Force a stale completion by rewriting the COMPLETED entry of call1Key
  // with an old completedAt (the latest entry may be a FAILED tool instead).
  const history = journal.getHistory();
  const targetIdx = history.findIndex(
    (e) => e.idempotencyKey === call1Key && e.status === "COMPLETED"
  );
  check("Found COMPLETED entry to age", targetIdx !== -1);
  const staleEntry = { ...history[targetIdx], completedAt: Date.now() - 120_000 };
  fs.writeFileSync(
    journal.getFilePath(),
    history
      .map((e, i) => JSON.stringify(i === targetIdx ? staleEntry : e))
      .join("\n") + "\n",
    "utf-8"
  );
  const staleTtlReplay = journal.checkReplay(call1Key, 30_000);
  check("Stale COMPLETED execution does not replay beyond TTL", staleTtlReplay.replayed === false);

  // Without TTL (side-effecting tools) the same stale entry still replays.
  const noTtlReplay = journal.checkReplay(call1Key);
  check("Non-read tools keep replaying regardless of age", noTtlReplay.replayed === true);


  // Record a failed tool execution
  const failedCall = {
    toolName: "edit",
    params: { file: "missing.go" },
    cwd: "/workspace",
    sessionId: "sess-1",
  };
  const failStart = journal.recordStart(failedCall);
  const failKey = failStart.idempotencyKey;
  journal.recordFailure(failKey, "File not found: missing.go", 1);

  // Replay check after FAILED: must NOT replay (replayed = false, allowing re-execution)
  const failedReplay = journal.checkReplay(failKey);
  check("FAILED tool execution does not trigger replay bypass", failedReplay.replayed === false);

  // Status checks
  const status = journal.getStatus();
  eq("Status reports totalEntries = 4 (2 starts + 1 complete + 1 fail)", status.totalEntries, 4);
  eq("Status reports completed = 1", status.completed, 1);
  eq("Status reports failed = 1", status.failed, 1);
  eq("Status reports uniqueKeys = 2", status.uniqueKeys, 2);

  // 追記差分のみ読む経路: 外部プロセスからの追記も lookup に反映される
  const externalKey = computeIdempotencyKey("grep", { pattern: "x" }, "/workspace");
  fs.appendFileSync(
    journal.getFilePath(),
    JSON.stringify({
      idempotencyKey: externalKey,
      sessionId: "sess-1",
      toolName: "grep",
      canonicalParamsHash: computeParamsHash({ pattern: "x" }),
      params: { pattern: "x" },
      cwd: "/workspace",
      status: "COMPLETED",
      startedAt: Date.now(),
      completedAt: Date.now(),
      exitCode: 0,
      result: "hit",
    }) + "\n",
    "utf-8"
  );
  check("External append is picked up by lookup", journal.checkReplay(externalKey).replayed === true);
  eq("External append is counted in history", journal.getHistory().length, 5);

  // Test clear()
  journal.clear();
  eq("After clear, totalEntries is 0", journal.getStatus().totalEntries, 0);
  eq("After clear, checkReplay returns false", journal.checkReplay(call1Key).replayed, false);
} finally {
  // Clean up temporary directory
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
}

// L1 regression: canonicalizeJson must not overflow the stack on a deeply-nested
// (non-cyclic) value, and the depth cap must stay deterministic.
{
  const deep = (n: number) => { let o: any = { v: 1 }; for (let i = 0; i < n; i++) o = { next: o }; return o; };
  let threw = false;
  let out = "";
  try { out = canonicalizeJson(deep(50000)); } catch { threw = true; }
  check("L1: deeply-nested value does not overflow the stack", !threw && out.includes("[MaxDepth]"));
  check("L1: deep canonicalization is deterministic", canonicalizeJson(deep(1000)) === canonicalizeJson(deep(1000)));
  check("L1: computeIdempotencyKey survives a deep param",
    (() => { try { computeIdempotencyKey("t", deep(50000), "/tmp"); return true; } catch { return false; } })());
  check("L1: MAX_CANONICALIZE_DEPTH is a sane bound", MAX_CANONICALIZE_DEPTH > 0 && MAX_CANONICALIZE_DEPTH <= 1024);
}

// LSP compatibility: Pi exposes a single `lsp` tool with an `action` param.
// Query actions are read-only (TTL replay); mutating actions are not.
{
  check("lsp diagnostics is read-only", isReadOnlyToolCall("lsp", { action: "diagnostics" }));
  check("lsp symbols is read-only", isReadOnlyToolCall("lsp", { action: "symbols" }));
  check("lsp status is read-only", isReadOnlyToolCall("lsp", { action: "status" }));
  check("lsp capabilities is read-only", isReadOnlyToolCall("lsp", { action: "capabilities" }));
  check("lsp reload is NOT read-only", !isReadOnlyToolCall("lsp", { action: "reload" }));
  check("lsp code_actions is NOT read-only", !isReadOnlyToolCall("lsp", { action: "code_actions" }));
  check("lsp rename is NOT read-only", !isReadOnlyToolCall("lsp", { action: "rename" }));
  check("lsp rename_file is NOT read-only", !isReadOnlyToolCall("lsp", { action: "rename_file" }));
  check("lsp without action is NOT read-only", !isReadOnlyToolCall("lsp", {}));
  check("lsp with unknown action is NOT read-only", !isReadOnlyToolCall("lsp", { action: "bogus" }));
  check("legacy lsp_diagnostics is not a tool name any more", !isReadOnlyToolCall("lsp_diagnostics", {}));
  check("read is still read-only", isReadOnlyToolCall("read", { path: "x" }));
  check("bash is not read-only", !isReadOnlyToolCall("bash", { cmd: "ls" }));
}

// Journal size guards: oversized results are stored as a preview and never
// replayed, and the file rotates once it exceeds the configured cap.
{
  const guardDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-journal-guard-"));
  try {
    const guardPath = path.join(guardDir, "guard.jsonl");
    const small = new SessionJournal(guardPath, { maxResultBytes: 64, maxFileBytes: 512 });
    const bigKey = small.recordStart({ toolName: "bash", params: { cmd: "cat big" }, cwd: "/w", sessionId: "s" }).idempotencyKey;
    small.recordCompletion(bigKey, { stdout: "x".repeat(500) }, 0);
    const bigEntry = small
      .getHistory()
      .filter((e) => e.idempotencyKey === bigKey && e.status === "COMPLETED")
      .pop()!;
    check("oversized result is marked truncated", bigEntry.resultTruncated === true);
    check(
      "oversized result keeps only a bounded preview",
      typeof bigEntry.result?.preview === "string" &&
        bigEntry.result.preview.length > 0 &&
        bigEntry.result.preview.length <= RESULT_PREVIEW_CHARS
    );
    eq("truncated result reports the original byte count", typeof bigEntry.result?.bytes, "number");
    check("truncated result is never replayed", small.checkReplay(bigKey).replayed === false);

    const smallKey = small.recordStart({ toolName: "read", params: { path: "a" }, cwd: "/w", sessionId: "s" }).idempotencyKey;
    small.recordCompletion(smallKey, { content: "ok" }, 0);
    check("small result still replays", small.checkReplay(smallKey).replayed === true);

    // Fill past the 512-byte cap to force exactly one rotation.
    for (let i = 0; i < 20; i++) {
      const k = small.recordStart({ toolName: "bash", params: { cmd: `run ${i}` }, cwd: "/w", sessionId: "s" }).idempotencyKey;
      small.recordCompletion(k, { stdout: "y".repeat(80) }, 0);
    }
    check("oversized journal is archived to .1", fs.existsSync(`${guardPath}.1`));
    check("journal keeps accepting appends after rotation", fs.statSync(guardPath).size <= 512 + 4096);
    check("post-rotation entries are readable", small.getHistory().length > 0);
  } finally {
    try { fs.rmSync(guardDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// --- journal ディレクトリ剪定 ---------------------------------------------------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-prune-"));
  try {
    const write = (name: string, size: number, ageSec: number) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, "x".repeat(size));
      const t = new Date(Date.now() - ageSec * 1000);
      fs.utimesSync(file, t, t);
    };
    write("old.jsonl", 400, 300);
    write("old.jsonl.1", 400, 200);
    write("mid.jsonl", 400, 100);
    write("current.jsonl", 400, 0);
    write("notes.txt", 100_000, 400);
    check("prune: dry run reports without deleting", pruneJournalDir(dir, { maxBytes: 800, dryRun: true, minAgeMs: 0 }).removed.length === 2);
    check("prune: dry run keeps all files", fs.readdirSync(dir).length === 5);
    const result = pruneJournalDir(dir, { maxBytes: 800, keep: ["current.jsonl"], minAgeMs: 0 });
    check("prune: oldest files removed first", JSON.stringify(result.removed.sort()) === JSON.stringify(["old.jsonl", "old.jsonl.1"]));
    check("prune: freed bytes match", result.freedBytes === 800);
    check("prune: current journal is protected", fs.existsSync(path.join(dir, "current.jsonl")));
    check("prune: unrelated files are untouched", fs.existsSync(path.join(dir, "notes.txt")));
    check("prune: under cap is a no-op", pruneJournalDir(dir, { maxBytes: 1_000_000, minAgeMs: 0 }).removed.length === 0);
    check("prune: missing dir is harmless", pruneJournalDir(path.join(dir, "nope"), { maxBytes: 0 }).removed.length === 0);
    write("fresh.jsonl", 400, 0);
    check(
      "prune: recently touched files are protected",
      pruneJournalDir(dir, { maxBytes: 0, minAgeMs: 60_000 }).removed.includes("fresh.jsonl") === false,
    );
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// --- Buffer.lastIndexOf(0x0a) corrupt UTF-8 & incomplete trailing line safety ---
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-journal-utf8-"));
  try {
    const jPath = path.join(dir, "corrupt-tail.jsonl");
    const journal = new SessionJournal(jPath);
    const k1 = computeIdempotencyKey("read", { path: "one.ts" }, "/w");
    const k2 = computeIdempotencyKey("read", { path: "two.ts" }, "/w");
    const k3 = computeIdempotencyKey("read", { path: "three.ts" }, "/w");
    const makeEntry = (key: string, result: string) =>
      JSON.stringify({
        idempotencyKey: key,
        sessionId: "s-utf8",
        toolName: "read",
        canonicalParamsHash: computeParamsHash({ path: result }),
        params: { path: result },
        cwd: "/w",
        status: "COMPLETED",
        startedAt: 1,
        completedAt: Date.now(),
        exitCode: 0,
        result,
      });

    // Write 1 valid line + 1 corrupt-UTF-8 invalid JSON line ending in 0x0a + an incomplete trailing line with partial multi-byte UTF-8
    const line1 = Buffer.from(makeEntry(k1, "ok1") + "\n", "utf8");
    const corruptLine = Buffer.concat([Buffer.from('{"broken":'), Buffer.from([0xff, 0xfe, 0x80, 0x81, 0x0a])]);
    const entry2Full = Buffer.from(makeEntry(k2, "あいう") + "\n", "utf8");
    const partialEntry2 = entry2Full.subarray(0, entry2Full.length - 4); // cuts mid-line before \n (and/or multi-byte)
    fs.writeFileSync(jPath, Buffer.concat([line1, corruptLine, partialEntry2]));

    check("corrupt-tail: valid line before corrupt line is preserved", journal.checkReplay(k1).replayed === true);
    check("corrupt-tail: incomplete trailing line is not ingested yet", journal.checkReplay(k2).replayed === false);

    // Complete entry 2 and append entry 3; previously loadedBytes could overshoot stat.size due to U+FFFD expansion
    const restEntry2 = entry2Full.subarray(partialEntry2.length);
    const line3 = Buffer.from(makeEntry(k3, "ok3") + "\n", "utf8");
    fs.appendFileSync(jPath, Buffer.concat([restEntry2, line3]));

    check("corrupt-tail: completed line 2 is recovered after tail completion", journal.checkReplay(k2).replayed === true);
    check("corrupt-tail: subsequent line 3 is not skipped by loadedBytes overshoot", journal.checkReplay(k3).replayed === true);
    eq("corrupt-tail: history contains all 3 valid entries", journal.getHistory().length, 3);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// --- (dev, ino) rotation detection with identical size & mtimeMs ---------------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-journal-ino-"));
  try {
    const jPath = path.join(dir, "ino.jsonl");
    const tmpPath = path.join(dir, "ino.jsonl.replacement");
    const journal = new SessionJournal(jPath);
    const kOld = computeIdempotencyKey("read", { path: "old.ts" }, "/w");
    const kNew = computeIdempotencyKey("read", { path: "new.ts" }, "/w");
    const fixedTs = 1700000000000;
    const fixedMtime = new Date(fixedTs);
    const makeSameLenLine = (key: string, result: string) =>
      JSON.stringify({
        idempotencyKey: key,
        sessionId: "s-ino",
        toolName: "read",
        canonicalParamsHash: "0".repeat(64),
        params: { path: "p" },
        cwd: "/w",
        status: "COMPLETED",
        startedAt: fixedTs,
        completedAt: fixedTs,
        exitCode: 0,
        result,
      }) + "\n";

    const lineOld = makeSameLenLine(kOld, "aaaa");
    const lineNew = makeSameLenLine(kNew, "bbbb");
    eq("ino-rot: test fixtures have identical byte length", Buffer.byteLength(lineOld, "utf8"), Buffer.byteLength(lineNew, "utf8"));

    fs.writeFileSync(jPath, lineOld, "utf8");
    fs.utimesSync(jPath, fixedMtime, fixedMtime);
    const statOld = fs.statSync(jPath);
    check("ino-rot: initial key replays", journal.checkReplay(kOld).replayed === true);

    // Atomically replace with a different inode that has the exact same size and mtimeMs
    fs.writeFileSync(tmpPath, lineNew, "utf8");
    fs.utimesSync(tmpPath, fixedMtime, fixedMtime);
    fs.renameSync(tmpPath, jPath);
    const statNew = fs.statSync(jPath);
    check(
      "ino-rot: replacement changed inode while keeping size & mtime",
      statNew.ino !== statOld.ino && statNew.size === statOld.size && statNew.mtimeMs === statOld.mtimeMs,
      `old=(ino=${statOld.ino},size=${statOld.size},mtimeMs=${statOld.mtimeMs}) new=(ino=${statNew.ino},size=${statNew.size},mtimeMs=${statNew.mtimeMs})`,
    );

    check("ino-rot: replaced old key no longer replays", journal.checkReplay(kOld).replayed === false);
    const newReplay = journal.checkReplay(kNew);
    check("ino-rot: replacement key is loaded via (dev, ino) change", newReplay.replayed === true && newReplay.result === "bbbb");

    // Verify appendEntry fast-path updates (loadedDev, loadedIno) and detects inode swap before next append
    const jPath2 = path.join(dir, "ino-append.jsonl");
    const j2 = new SessionJournal(jPath2);
    const kStart = j2.recordStart({ toolName: "bash", params: { cmd: "echo " + "x".repeat(120) }, cwd: "/w", sessionId: "s-ino" }).idempotencyKey;
    const statBeforeSwap = fs.statSync(jPath2);
    check("ino-rot: append fast-path entry is visible on lookup", j2.lookup(kStart)?.status === "PENDING");

    // Replace jPath2 with a same-size file on a new inode containing kNew
    const baseLen = Buffer.byteLength(makeSameLenLine(kNew, ""), "utf8");
    const padLen = statBeforeSwap.size - baseLen;
    check("ino-rot: swapped pad length is non-negative", padLen >= 0);
    const swappedLine = makeSameLenLine(kNew, "z".repeat(Math.max(0, padLen)));
    eq("ino-rot: swapped append file matches original byte size", Buffer.byteLength(swappedLine, "utf8"), statBeforeSwap.size);
    const swapTmp = path.join(dir, "ino-append.swap");
    fs.writeFileSync(swapTmp, swappedLine, "utf8");
    fs.utimesSync(swapTmp, statBeforeSwap.atime, statBeforeSwap.mtime);
    fs.renameSync(swapTmp, jPath2);

    // Next appendEntry must detect inode mismatch on postAppendStat and reload the swapped file
    const kAfter = j2.recordStart({ toolName: "bash", params: { cmd: "echo 2" }, cwd: "/w", sessionId: "s-ino" }).idempotencyKey;
    check("ino-rot: appendEntry detects inode replacement and preserves swapped entry", j2.checkReplay(kNew).replayed === true);
    check("ino-rot: appendEntry retains newly appended entry after reload", j2.lookup(kAfter)?.status === "PENDING");
    check("ino-rot: stale pre-swap entry is dropped after reload", j2.lookup(kStart) === null);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// --- Symlink lock fail-fast (no 1500ms spin) -----------------------------------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-journal-symlock-"));
  try {
    const jPath = path.join(dir, "symlock.jsonl");
    const lockPath = `${jPath}.lock`;
    const targetPath = path.join(dir, "target.txt");
    fs.writeFileSync(targetPath, "keep-me", "utf8");
    fs.symlinkSync(targetPath, lockPath);

    const journal = new SessionJournal(jPath);
    const t0 = performance.now();
    journal.recordStart({ toolName: "bash", params: { cmd: "ls" }, cwd: "/w", sessionId: "s-lock" });
    const elapsedMs = performance.now() - t0;

    check(`symlock: valid symlink lock fails fast without 1500ms spin (${elapsedMs.toFixed(1)}ms)`, elapsedMs < 500);
    check("symlock: valid symlink lock is not unlinked", fs.lstatSync(lockPath).isSymbolicLink());
    eq("symlock: symlink target content untouched", fs.readFileSync(targetPath, "utf8"), "keep-me");

    // Dangling symlink lock must also fail fast
    fs.unlinkSync(lockPath);
    fs.symlinkSync(path.join(dir, "does-not-exist"), lockPath);
    const t1 = performance.now();
    journal.recordStart({ toolName: "bash", params: { cmd: "pwd" }, cwd: "/w", sessionId: "s-lock" });
    const elapsedDanglingMs = performance.now() - t1;
    check(`symlock: dangling symlink lock fails fast (${elapsedDanglingMs.toFixed(1)}ms)`, elapsedDanglingMs < 500);
    check("symlock: dangling symlink lock is not unlinked", fs.lstatSync(lockPath).isSymbolicLink());
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// --- Symlinked journal skipped cleanly on read/clear and refused on write ------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-journal-symfile-"));
  try {
    const realTarget = path.join(dir, "real-target.jsonl");
    const symJournal = path.join(dir, "sym-journal.jsonl");
    const secretKey = computeIdempotencyKey("read", { path: "secret.txt" }, "/w");
    const secretLine =
      JSON.stringify({
        idempotencyKey: secretKey,
        sessionId: "s-sym",
        toolName: "read",
        canonicalParamsHash: computeParamsHash({ path: "secret.txt" }),
        params: { path: "secret.txt" },
        cwd: "/w",
        status: "COMPLETED",
        startedAt: 1,
        completedAt: Date.now(),
        exitCode: 0,
        result: "do-not-read-through-symlink",
      }) + "\n";
    fs.writeFileSync(realTarget, secretLine, "utf8");
    fs.symlinkSync(realTarget, symJournal);

    const journal = new SessionJournal(symJournal);
    eq("symfile: getHistory skips symlinked journal", journal.getHistory().length, 0);
    check("symfile: lookup returns null for symlinked journal", journal.lookup(secretKey) === null);
    check("symfile: checkReplay returns false for symlinked journal", journal.checkReplay(secretKey).replayed === false);

    journal.clear();
    eq("symfile: clear does not truncate symlink target", fs.readFileSync(realTarget, "utf8"), secretLine);

    let appendThrew = false;
    try {
      journal.recordStart({ toolName: "bash", params: { cmd: "echo no" }, cwd: "/w", sessionId: "s-sym" });
    } catch {
      appendThrew = true;
    }
    check("symfile: appendEntry refuses symlinked journal", appendThrew);
    eq("symfile: symlink target untouched after refused append", fs.readFileSync(realTarget, "utf8"), secretLine);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// --- Streaming multi-chunk (>64 KiB) + boundary UTF-8 + corrupt UTF-8 + tail ---
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-journal-stream64k-"));
  try {
    const jPath = path.join(dir, "multi-chunk.jsonl");
    const makeEntry = (key: string, val: string) =>
      JSON.stringify({
        idempotencyKey: key,
        sessionId: "s-stream",
        toolName: "read",
        canonicalParamsHash: computeParamsHash({ key }),
        params: { key },
        cwd: "/w",
        status: "COMPLETED",
        startedAt: 1,
        completedAt: Date.now(),
        exitCode: 0,
        result: val,
      }) + "\n";

    const buffers: Buffer[] = [];
    const expectedKeys: { key: string; val: string }[] = [];
    let totalBytes = 0;

    // Emit valid lines until we cross 64 KiB and force a multi-byte UTF-8 line across the 65536 boundary
    for (let i = 0; i < 140; i++) {
      const key = computeIdempotencyKey("read", { idx: i }, "/w");
      const val = `chunk-${i}-${"あいうえお日本語🚀".repeat(25)}`;
      const lineBuf = Buffer.from(makeEntry(key, val), "utf8");
      buffers.push(lineBuf);
      expectedKeys.push({ key, val });
      totalBytes += lineBuf.length;

      if (i === 70) {
        // Inject corrupt UTF-8 line and invalid-schema JSON lines mid-stream (>64 KiB total file)
        const corrupt = Buffer.concat([Buffer.from('{"bad":'), Buffer.from([0xff, 0xfe, 0x80, 0x81, 0x0a])]);
        const invalidSchema = Buffer.from('{"idempotencyKey":""}\nnull\n123\n[]\n', "utf8");
        buffers.push(corrupt, invalidSchema);
        totalBytes += corrupt.length + invalidSchema.length;
      }
    }

    check(`stream64k: fixture exceeds 64 KiB (${totalBytes} bytes)`, totalBytes > 128 * 1024);

    // Append an incomplete trailing line cut mid-UTF-8 before \n
    const tailKey = computeIdempotencyKey("read", { idx: "tail" }, "/w");
    const tailVal = "末尾マルチバイト確認テスト🎉";
    const tailFull = Buffer.from(makeEntry(tailKey, tailVal), "utf8");
    const tailPart = tailFull.subarray(0, tailFull.length - 6);
    buffers.push(tailPart);

    fs.writeFileSync(jPath, Buffer.concat(buffers));

    const journal = new SessionJournal(jPath);
    eq("stream64k: initial streaming load recovers all valid entries across >64 KiB chunks", journal.getHistory().length, expectedKeys.length);
    const firstCheck = journal.checkReplay(expectedKeys[0].key);
    const midCheck = journal.checkReplay(expectedKeys[71].key);
    const lastCheck = journal.checkReplay(expectedKeys[expectedKeys.length - 1].key);
    check("stream64k: first entry replays with exact UTF-8 value", firstCheck.replayed && firstCheck.result === expectedKeys[0].val);
    check("stream64k: post-corrupt cross-chunk entry replays with exact UTF-8 value", midCheck.replayed && midCheck.result === expectedKeys[71].val);
    check("stream64k: last complete entry replays with exact UTF-8 value", lastCheck.replayed && lastCheck.result === expectedKeys[expectedKeys.length - 1].val);
    check("stream64k: incomplete trailing line is not ingested yet", journal.checkReplay(tailKey).replayed === false);

    // Complete trailing line + append an extra >64 KiB burst incrementally
    const afterKey = computeIdempotencyKey("read", { idx: "after-burst" }, "/w");
    const afterVal = `after-${"漢字テスト".repeat(20)}`;
    const afterBurst: Buffer[] = [tailFull.subarray(tailPart.length)];
    for (let i = 0; i < 80; i++) {
      const k = computeIdempotencyKey("read", { burst: i }, "/w");
      afterBurst.push(Buffer.from(makeEntry(k, `burst-${i}-${"あ".repeat(300)}`), "utf8"));
    }
    afterBurst.push(Buffer.from(makeEntry(afterKey, afterVal), "utf8"));
    fs.appendFileSync(jPath, Buffer.concat(afterBurst));

    const tailReplay = journal.checkReplay(tailKey);
    const afterReplay = journal.checkReplay(afterKey);
    check("stream64k: completed trailing line recovered cleanly", tailReplay.replayed && tailReplay.result === tailVal);
    check("stream64k: incremental >64 KiB burst recovered cleanly", afterReplay.replayed && afterReplay.result === afterVal);
    eq("stream64k: total history count exact after incremental burst", journal.getHistory().length, expectedKeys.length + 1 + 80 + 1);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// --- pruneJournalDir symlink skip (entries & root dir) -------------------------
{
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-prune-sym-"));
  try {
    const pruneDir = path.join(baseDir, "journals");
    const outsideFile = path.join(baseDir, "outside.jsonl");
    const symRootDir = path.join(baseDir, "journals-link");
    fs.mkdirSync(pruneDir);
    fs.writeFileSync(outsideFile, "o".repeat(2000));
    const oldTime = new Date(Date.now() - 300_000);
    fs.utimesSync(outsideFile, oldTime, oldTime);

    const regularOld = path.join(pruneDir, "regular-old.jsonl");
    fs.writeFileSync(regularOld, "r".repeat(500));
    fs.utimesSync(regularOld, oldTime, oldTime);

    const symEntry = path.join(pruneDir, "sym-old.jsonl");
    const danglingEntry = path.join(pruneDir, "dangling.jsonl");
    fs.symlinkSync(outsideFile, symEntry);
    fs.symlinkSync(path.join(baseDir, "missing.jsonl"), danglingEntry);
    fs.symlinkSync(pruneDir, symRootDir);

    // Symlinked root dir must be refused completely
    const symDirRes = pruneJournalDir(symRootDir, { maxBytes: 0, minAgeMs: 0 });
    eq("prune-sym: symlinked dir is skipped", symDirRes.removed.length, 0);
    check("prune-sym: regular file untouched when called on symlinked dir", fs.existsSync(regularOld));

    // Real dir prunes regular file but skips valid and dangling symlinks
    const res = pruneJournalDir(pruneDir, { maxBytes: 0, minAgeMs: 0 });
    eq("prune-sym: only regular file is removed", JSON.stringify(res.removed), JSON.stringify(["regular-old.jsonl"]));
    eq("prune-sym: freed bytes excludes symlinked targets", res.freedBytes, 500);
    check("prune-sym: regular old file removed", !fs.existsSync(regularOld));
    check("prune-sym: valid symlink entry preserved", fs.lstatSync(symEntry).isSymbolicLink());
    check("prune-sym: symlink target preserved", fs.existsSync(outsideFile));
    check("prune-sym: dangling symlink entry preserved", fs.lstatSync(danglingEntry).isSymbolicLink());
  } finally {
    try { fs.rmSync(baseDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

console.log(`\nsession-journal.test: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
