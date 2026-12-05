import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  LspMessageParser,
  applyNonOverlappingTextEdits,
  canonicalizeFileUri,
  computeDeltaDiagnostics,
  encodeLspMessage,
  formatDeltaDiagnosticsReport,
  formatDiagnosticsReport,
  formatHonestyNotice,
  guessLanguageId,
  isGitCommitOrPushCommand,
  loadLspConfig,
  positionToOffset,
  matchLspServerForFile,
  resolveServerCommandOverride,
  uriToFilePath,
} from "./lsp-core";
import {
  MAX_LSP_CODE_ACTIONS,
  MAX_LSP_LOCATIONS,
  MAX_LSP_OUTPUT_BYTES,
  MAX_LSP_SYMBOLS,
  MAX_OPEN_DOCS,
  MAX_PENDING_REQUESTS,
  appendStderrChunk,
  boundLspOutput,
  computeIncrementalContentChange,
  ensureClient,
  executeLspTool,
  fetchDiagnostics,
  formatCodeActionsOutput,
  formatHoverOutput,
  formatLocationsOutput,
  formatRenamePreviewOutput,
  formatSymbolsOutput,
  pruneIdleClients,
  sendRequest,
  shutdownAll,
  syncDocument,
  type ActiveLspClient,
  type LspClientState,
} from "./lsp-client-runtime";
import { assertFormatTarget, commandExists, isLspClientWritable, teardownLspClient, validateWorkspaceWriteTargets } from "../lsp-client";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) pass++;
  else {
    fail++;
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
  }
}

const repoLspPath = path.resolve(import.meta.dir, "..", "..", "lsp.json");
const cfg = loadLspConfig([repoLspPath]);
check("loads repo lsp.json with gopls and rust-analyzer", Boolean(cfg.servers.gopls && cfg.servers["rust-analyzer"]));
check("gopls uses shared -remote=auto daemon mode", Boolean(cfg.servers.gopls.args?.includes("-remote=auto")));
check("clangd uses --malloc-trim and bounded -j=4", Boolean(cfg.servers.clangd?.args?.includes("--malloc-trim") && cfg.servers.clangd?.args?.includes("-j=4")));
check("lsp.json supports .mts/.cts and pyrightconfig.json", Boolean(cfg.servers.typescript?.fileTypes.includes(".mts") && cfg.servers.pyright?.rootMarkers?.includes("pyrightconfig.json")));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-core-test-"));
try {
  fs.writeFileSync(path.join(tmp, "go.mod"), "module example.com/test\n");
  fs.mkdirSync(path.join(tmp, "pkg"), { recursive: true });
  const goFile = path.join(tmp, "pkg", "main.go");
  fs.writeFileSync(goFile, "package pkg\n");

  const m = matchLspServerForFile(cfg, goFile, tmp);
  check("matches gopls and finds go.mod root", m?.serverName === "gopls" && m.rootDir === tmp);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// Env override
const ov = resolveServerCommandOverride("rust-analyzer", {
  PI_RUST_ANALYZER_LSP_COMMAND: "rust-analyzer --custom-flag",
});
check("parses PI_<NAME>_LSP_COMMAND override", ov?.command === "rust-analyzer" && ov.args[0] === "--custom-flag");

// Framing encode/decode across split chunks
const msg1 = encodeLspMessage({ jsonrpc: "2.0", id: 1, result: { ok: true } });
const msg2 = encodeLspMessage({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: "file:///a.go" } });
const combined = Buffer.concat([msg1, msg2]);
const parser = new LspMessageParser();
const partA = parser.push(combined.subarray(0, 15));
const partB = parser.push(combined.subarray(15));
check("LspMessageParser handles split chunks", partA.length === 0 && partB.length === 2);

// Non-overlapping TextEdits
const edited = applyNonOverlappingTextEdits("hello world", [
  { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "hi" },
  { range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } }, newText: "pi" },
]);
check("applyNonOverlappingTextEdits applies multiple edits cleanly", edited === "hi pi");

// UTF-16 code-unit edits (surrogate pair 😀 = 2 UTF-16 units) + CRLF preservation + EOF line clamping
const utf16Line = "a😀b"; // 'a' at 0, '😀' at 1..2, 'b' at 3
const utf16Edited = applyNonOverlappingTextEdits(utf16Line, [
  { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 4 } }, newText: "Z" },
]);
check("applyNonOverlappingTextEdits indexes UTF-16 surrogate pairs accurately", utf16Edited === "a😀Z", utf16Edited);

const crlfDoc = "line1\r\nline2\r\n";
const crlfEdited = applyNonOverlappingTextEdits(crlfDoc, [
  { range: { start: { line: 0, character: 99 }, end: { line: 0, character: 99 } }, newText: "!\n" },
  { range: { start: { line: 99, character: 0 }, end: { line: 99, character: 0 } }, newText: "eof" },
]);
check("applyNonOverlappingTextEdits preserves CRLF and clamps line>=len to EOF", crlfEdited === "line1!\r\n\r\nline2\r\neof", JSON.stringify(crlfEdited));

let overlapThrew = false;
try {
  applyNonOverlappingTextEdits("hello world", [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } }, newText: "x" },
    { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 9 } }, newText: "y" },
  ]);
} catch {
  overlapThrew = true;
}
check("applyNonOverlappingTextEdits rejects overlapping edits", overlapThrew);

const diagText = formatDiagnosticsReport(
  "a.go",
  [
    { range: { start: { line: 3, character: 4 }, end: { line: 3, character: 8 } }, severity: 1, message: "undefined: x", source: "gopls" },
    { range: { start: { line: 5, character: 0 }, end: { line: 5, character: 1 } }, severity: 2, message: "unused var" },
  ],
  true,
);
check("formatDiagnosticsReport filters ERRORs when errorsOnly=true", diagText.includes("ERROR [gopls] undefined: x") && !diagText.includes("WARN"));

// Delta diagnostics + Honesty Contract + Commit Guard
const dOld = { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } }, severity: 1, message: "old err", source: "gopls" };
const dNew = { range: { start: { line: 9, character: 2 }, end: { line: 9, character: 5 } }, severity: 1, message: "new err", source: "gopls" };
const delta1 = computeDeltaDiagnostics([dOld], [dOld, dNew], true);
check("computeDeltaDiagnostics isolates newly introduced error", delta1.added.length === 1 && delta1.added[0].message === "new err" && delta1.persistedCount === 1);
const deltaReport = formatDeltaDiagnosticsReport("a.go", delta1, true);
check("formatDeltaDiagnosticsReport shows added + suppresses pre-existing noise", deltaReport.includes("new err") && !deltaReport.includes("old err") && deltaReport.includes("pre-existing"));
const deltaResolved = computeDeltaDiagnostics([dOld], [], true);
check("formatDeltaDiagnosticsReport notes resolved diagnostics", deltaResolved.resolvedCount === 1 && formatDeltaDiagnosticsReport("a.go", deltaResolved, true).includes("resolved 1"));
check("formatHonestyNotice emits unconfirmed tag", formatHonestyNotice("gopls", "cold").includes("unconfirmed (gopls: cold)"));
check("isGitCommitOrPushCommand matches git commit && push", isGitCommitOrPushCommand("git status && git commit -m 'x'") && isGitCommitOrPushCommand("git push origin main"));
check("isGitCommitOrPushCommand ignores git status", !isGitCommitOrPushCommand("git status"));
check("commandExists finds sh in PATH without spawning which", commandExists("sh"));
check("commandExists returns false for nonexistent binary", !commandExists("__definitely_missing_binary_xyz__"));
check("commandExists handles explicit /bin/sh path", commandExists("/bin/sh"));

// URI canonicalization + uriToFilePath + LspMessageParser frame cap
check("uriToFilePath decodes percent-encoded file URI spaces", uriToFilePath("file:///tmp/my%20file.ts") === "/tmp/my file.ts");
check(
  "canonicalizeFileUri normalizes unencoded vs percent-encoded URIs",
  canonicalizeFileUri("file:///tmp/dir%20one/a.ts") === canonicalizeFileUri("/tmp/dir one/a.ts"),
);
const cappedParser = new LspMessageParser(64);
let capThrew = false;
try {
  cappedParser.push(Buffer.from("Content-Length: 1024\r\n\r\n{}", "ascii"));
} catch {
  capThrew = true;
}
check("LspMessageParser rejects oversized Content-Length frames and resets", capThrew && cappedParser.push(encodeLspMessage({ jsonrpc: "2.0", id: 2, result: true })).length === 1);

// diagWaiters + pending request cleanup on client crash/teardown
let waiterResolved = false;
let pendingRejected = false;
const waiterTimer = setTimeout(() => {}, 60_000);
const fakeClient: any = {
  key: "gopls::/tmp",
  serverName: "gopls",
  rootDir: "/tmp",
  proc: { killed: true, exitCode: 1, kill: () => {}, removeAllListeners: () => {} },
  nextId: 2,
  pending: new Map([[1, { resolve: () => {}, reject: () => { pendingRejected = true; } }]]),
  diagnostics: new Map(),
  diagWaiters: new Map([["file:///tmp/a.go", [{ minVersion: 1, resolve: () => { waiterResolved = true; }, timer: waiterTimer }]]]),
  openedVersions: new Map(),
  stderrLines: [],
  lastUsed: Date.now(),
  supportsPullDiag: false,
};
teardownLspClient(fakeClient, new Error("crash"));
check("teardownLspClient resolves diagWaiters, rejects pending requests, and clears maps", waiterResolved && pendingRejected && fakeClient.diagWaiters.size === 0 && fakeClient.pending.size === 0);

// commandExists cache is keyed by PATH so a PATH change is not served a stale result
{
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-path-test-"));
  const bin = path.join(binDir, "lsp-fake-cmd-xyz");
  fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
  const oldPath = process.env.PATH;
  try {
    process.env.PATH = "/nonexistent-dir-for-test";
    const before = commandExists("lsp-fake-cmd-xyz");
    process.env.PATH = binDir;
    const after = commandExists("lsp-fake-cmd-xyz");
    check("commandExists cache is keyed by PATH", before === false && after === true);
    for (let i = 0; i < 600; i++) commandExists(`lsp-missing-cmd-${i}`);
    process.env.PATH = binDir;
    check("commandExists stays correct after bounded cache eviction", commandExists("lsp-fake-cmd-xyz") === true);
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

// isLspClientWritable
{
  const live = (over: any = {}) => ({
    proc: { killed: false, exitCode: null, stdin: { writable: true, destroyed: false, writableEnded: false, ...over.stdin }, ...over.proc },
  });
  check("isLspClientWritable accepts live stdin", isLspClientWritable(live() as any));
  check("isLspClientWritable rejects killed proc", !isLspClientWritable(live({ proc: { killed: true } }) as any));
  check("isLspClientWritable rejects exited proc", !isLspClientWritable(live({ proc: { exitCode: 1 } }) as any));
  check("isLspClientWritable rejects ended stdin", !isLspClientWritable(live({ stdin: { writableEnded: true } }) as any));
  check("isLspClientWritable rejects destroyed stdin", !isLspClientWritable(live({ stdin: { destroyed: true } }) as any));
  check("isLspClientWritable rejects missing stdin", !isLspClientWritable({ proc: { killed: false, exitCode: null, stdin: null } } as any));
}

// format target + rename workspace confinement
{
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lsp-write-test-")));
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  try {
    const inFile = path.join(root, "a.go");
    const outFile = path.join(outside, "b.go");
    const link = path.join(root, "link.go");
    fs.writeFileSync(inFile, "package a\n", { mode: 0o640 });
    fs.writeFileSync(outFile, "package b\n");
    fs.symlinkSync(outFile, link);
    fs.chmodSync(inFile, 0o640);

    check("assertFormatTarget returns existing mode for regular file", assertFormatTarget(inFile) === 0o640);
    check("assertFormatTarget allows file outside any root", assertFormatTarget(outFile) >= 0);
    let symMsg = "";
    try { assertFormatTarget(link); } catch (e) { symMsg = String((e as Error).message); }
    check("assertFormatTarget rejects symlink (ELOOP)", symMsg.includes("Refusing to format symlink"), symMsg);
    let dirMsg = "";
    try { assertFormatTarget(root); } catch (e) { dirMsg = String((e as Error).message); }
    check("assertFormatTarget rejects directory as non-regular", dirMsg.includes("Refusing to format non-regular file"), dirMsg);
    const fifoPath = path.join(root, "pipe.fifo");
    const mkfifo = spawnSync("mkfifo", [fifoPath]);
    if (mkfifo.status === 0) {
      let fifoMsg = "";
      try { assertFormatTarget(fifoPath); } catch (e) { fifoMsg = String((e as Error).message); }
      check("assertFormatTarget rejects FIFO as non-regular without blocking", fifoMsg.includes("Refusing to format non-regular file"), fifoMsg);
    }
    let enoentCode = "";
    try { assertFormatTarget(path.join(root, "does-not-exist.go")); } catch (e) { enoentCode = String((e as NodeJS.ErrnoException).code ?? ""); }
    check("assertFormatTarget preserves ENOENT for missing file", enoentCode === "ENOENT", enoentCode);

    const sameDir = path.join(root, "pkg");
    fs.mkdirSync(sameDir);
    const sib1 = path.join(sameDir, "one.go");
    const sib2 = path.join(sameDir, "two.go");
    const sib3 = path.join(sameDir, "three.go");
    fs.writeFileSync(sib1, "package pkg\n");
    fs.writeFileSync(sib2, "package pkg\n");
    fs.writeFileSync(sib3, "package pkg\n");
    fs.chmodSync(sib1, 0o640);
    fs.chmodSync(sib2, 0o600);
    fs.chmodSync(sib3, 0o644);
    const sibModes = validateWorkspaceWriteTargets(root, [sib1, sib2, sib3]);
    check(
      "validateWorkspaceWriteTargets handles multi-file same-dir cache hit and preserves modes",
      sibModes.size === 3 && sibModes.get(sib1) === 0o640 && sibModes.get(sib2) === 0o600 && sibModes.get(sib3) === 0o644,
    );

    const inLink = path.join(root, "in-link.go");
    fs.symlinkSync(inFile, inLink);
    let inLinkMsg = "";
    try { validateWorkspaceWriteTargets(root, [inLink]); } catch (e) { inLinkMsg = String((e as Error).message); }
    check("validateWorkspaceWriteTargets rejects in-root symlink", inLinkMsg.includes("symlink"), inLinkMsg);

    check("validateWorkspaceWriteTargets accepts in-root file", validateWorkspaceWriteTargets(root, [inFile]).get(inFile) === 0o640);
    let escMsg = "";
    try { validateWorkspaceWriteTargets(root, [inFile, outFile]); } catch (e) { escMsg = String((e as Error).message); }
    check("validateWorkspaceWriteTargets rejects workspace escape naming confinement", escMsg.includes("workspace confinement"), escMsg);
    let linkMsg = "";
    try { validateWorkspaceWriteTargets(root, [link]); } catch (e) { linkMsg = String((e as Error).message); }
    check("validateWorkspaceWriteTargets rejects symlink that escapes root", linkMsg.includes("workspace confinement"), linkMsg);
    let dotdotMsg = "";
    try { validateWorkspaceWriteTargets(root, [path.join(root, "..", "outside", "new.go")]); } catch (e) { dotdotMsg = String((e as Error).message); }
    check("validateWorkspaceWriteTargets rejects ../ escape to nonexistent file", dotdotMsg.includes("workspace confinement"), dotdotMsg);
    check("validateWorkspaceWriteTargets accepts nonexistent file under root", validateWorkspaceWriteTargets(root, [path.join(root, "sub", "new.go")]).size === 0);
    check(
      "validateWorkspaceWriteTargets accepts nonexistent sibling files under missing ancestor",
      validateWorkspaceWriteTargets(root, [
        path.join(root, "missing-dir", "nested", "a.go"),
        path.join(root, "missing-dir", "nested", "b.go"),
      ]).size === 0,
    );
    let escSibMsg = "";
    try {
      validateWorkspaceWriteTargets(root, [
        path.join(root, "missing-dir", "ok.go"),
        path.join(root, "..", "outside", "missing-sub", "esc.go"),
      ]);
    } catch (e) {
      escSibMsg = String((e as Error).message);
    }
    check("validateWorkspaceWriteTargets rejects escape mixed with nonexistent in-root sibling", escSibMsg.includes("workspace confinement"), escSibMsg);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-core-bounds-"));
  try {
    const good = path.join(dir, "good.json");
    const big = path.join(dir, "big.json");
    const link = path.join(dir, "link.json");
    const missing = path.join(dir, "missing.json");
    fs.writeFileSync(good, JSON.stringify({ idleTimeoutMs: 1, servers: { x: { command: "x", fileTypes: [".x"] } } }));
    fs.writeFileSync(big, JSON.stringify({ servers: { huge: { command: "x", fileTypes: [".x"] } }, pad: "a".repeat(1024 * 1024 + 1) }));
    fs.symlinkSync(good, link);
    check("loadLspConfig skips >1 MiB lsp.json", loadLspConfig([big]).servers.huge === undefined);
    check("loadLspConfig falls back past oversized lsp.json", loadLspConfig([big, good]).servers.x?.command === "x");
    check("loadLspConfig accepts symlinked lsp.json", loadLspConfig([link]).servers.x?.command === "x");
    check("loadLspConfig skips directory candidate", Object.keys(loadLspConfig([dir, missing]).servers).length === 0);

    const text = "ab\ncd\n";
    check("positionToOffset NaN line is finite", Number.isFinite(positionToOffset(text, Number.NaN, 0)));
    check("positionToOffset NaN character is finite", Number.isFinite(positionToOffset(text, 1, Number.NaN)));
    check("positionToOffset Infinity line clamps to end", positionToOffset(text, Infinity, 0) === text.length);
    check("positionToOffset Infinity character clamps to line end", positionToOffset(text, 0, Infinity) === 2);
    check("positionToOffset -Infinity clamps to start", positionToOffset(text, 1, -Infinity) === 3 && positionToOffset(text, -Infinity, 0) === 0);

    const mk = (n: number) => Array.from({ length: n }, (_, i) => ({
      range: { start: { line: i, character: 0 }, end: { line: i, character: 1 } },
      severity: 1,
      message: `e${i}`,
    }));
    const delta = computeDeltaDiagnostics([], mk(5), true);
    const unlimited = formatDeltaDiagnosticsReport("f.go", delta, true);
    check("formatDeltaDiagnosticsReport default is unlimited", unlimited.split("\n").length === 5 && !unlimited.includes("omitted"));
    check("formatDeltaDiagnosticsReport ignores non-positive/non-finite maxItems", [0, -1, Number.NaN, Infinity].every((m) => formatDeltaDiagnosticsReport("f.go", delta, true, m) === unlimited));
    const capped = formatDeltaDiagnosticsReport("f.go", delta, true, 2).split("\n");
    check("formatDeltaDiagnosticsReport caps at maxItems with remaining tail", capped.length === 3 && capped[2] === "(+ 3 more diagnostic(s) omitted)", capped.join("|"));
    check("formatDiagnosticsReport maxItems at exact size is untouched", formatDiagnosticsReport("f.go", mk(2), false, 2) === formatDiagnosticsReport("f.go", mk(2)));

    const huge = path.join(dir, "huge.go");
    fs.writeFileSync(huge, "");
    fs.truncateSync(huge, 8 * 1024 * 1024 + 1);
    const ok8 = path.join(dir, "ok8.go");
    fs.writeFileSync(ok8, "");
    fs.truncateSync(ok8, 8 * 1024 * 1024);
    let fmtMsg = "";
    try { assertFormatTarget(huge); } catch (e) { fmtMsg = String((e as Error).message); }
    check("assertFormatTarget rejects >8 MiB file", fmtMsg.includes("exceeds"), fmtMsg);
    check("assertFormatTarget accepts exactly 8 MiB file", assertFormatTarget(ok8) >= 0);
    let wsMsg = "";
    try { validateWorkspaceWriteTargets(dir, [huge]); } catch (e) { wsMsg = String((e as Error).message); }
    check("validateWorkspaceWriteTargets rejects >8 MiB existing file", wsMsg.includes("exceeds"), wsMsg);
    check("validateWorkspaceWriteTargets accepts exactly 8 MiB file", validateWorkspaceWriteTargets(dir, [ok8]).has(ok8));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Regression tests: framing, edits, config/path hardening, canonicalization, multiset delta
{
  // 1. 1-byte chunked + multibyte UTF-8 + empty chunk skip + slab detachment
  const p = new LspMessageParser();
  const utf8Msg = { jsonrpc: "2.0", id: 10, result: { text: "日本語😀🚀", ok: true } };
  const secondMsg = { jsonrpc: "2.0", id: 11, result: { done: 1 } };
  const stream = Buffer.concat([encodeLspMessage(utf8Msg), encodeLspMessage(secondMsg)]);
  const parsedOneByte: unknown[] = [];
  let emptyChunksOk = true;
  for (let i = 0; i < stream.length; i++) {
    if (i % 7 === 0 && p.push(Buffer.alloc(0)).length !== 0) {
      emptyChunksOk = false;
    }
    parsedOneByte.push(...p.push(stream.subarray(i, i + 1)));
  }
  check("LspMessageParser skips empty chunks cleanly", emptyChunksOk);
  check(
    "LspMessageParser reassembles 1-byte chunks with multibyte UTF-8",
    parsedOneByte.length === 2 &&
      (parsedOneByte[0] as any).result?.text === "日本語😀🚀" &&
      (parsedOneByte[1] as any).id === 11,
  );

  // Slab detachment: large chunk (>4096 bytes) leaving small tail (<1/4 slab) detaches from big slab
  const slabParser = new LspMessageParser();
  const bigFrame = encodeLspMessage({ jsonrpc: "2.0", id: 20, result: "x".repeat(12_000) });
  const tailFrame = encodeLspMessage({ jsonrpc: "2.0", id: 21, result: "tail" });
  const tailSplit = 10;
  const slabChunk = Buffer.concat([bigFrame, tailFrame.subarray(0, tailSplit)]);
  const slabRes1 = slabParser.push(slabChunk);
  const retainedChunks = (slabParser as unknown as { chunks: Buffer[]; headIdx: number }).chunks;
  const retainedHeadIdx = (slabParser as unknown as { headIdx: number }).headIdx;
  const retainedBuf = retainedChunks[retainedHeadIdx];
  const slabRes2 = slabParser.push(tailFrame.subarray(tailSplit));
  check(
    "LspMessageParser detaches small tail from >4096-byte slab and completes frame",
    slabRes1.length === 1 &&
      retainedBuf !== undefined &&
      retainedBuf.buffer.byteLength <= 4096 &&
      slabRes2.length === 1 &&
      (slabRes2[0] as any).id === 21,
    `slab=${retainedBuf?.buffer.byteLength}`,
  );

  // 2. Single-chunk header cap enforcement + exact cap boundary + recovery
  const hdrParser = new LspMessageParser();
  const exactPrefix = "Content-Length: 2\r\nX-Pad: ";
  const exactHeader = exactPrefix + "a".repeat(16 * 1024 - exactPrefix.length) + "\r\n\r\n{}";
  check("LspMessageParser accepts exact 16 KiB single-chunk header", hdrParser.push(Buffer.from(exactHeader, "ascii")).length === 1);

  const oversizeHeader = exactPrefix + "a".repeat(16 * 1024 - exactPrefix.length + 1) + "\r\n\r\n{}";
  let oversizeHdrMsg = "";
  try {
    hdrParser.push(Buffer.from(oversizeHeader, "ascii"));
  } catch (e) {
    oversizeHdrMsg = String((e as Error).message);
  }
  check(
    "LspMessageParser rejects >16 KiB single-chunk header and resets",
    oversizeHdrMsg === "LSP header exceeds 16384 bytes" &&
      hdrParser.push(encodeLspMessage({ jsonrpc: "2.0", id: 30, result: true })).length === 1,
    oversizeHdrMsg,
  );

  // 3. Strict Content-Length parsing: duplicate, malformed, and missing-header skip
  const strictParser = new LspMessageParser();
  let dupThrew = false;
  try {
    strictParser.push(Buffer.from("Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}", "ascii"));
  } catch {
    dupThrew = true;
  }
  check(
    "LspMessageParser rejects duplicate Content-Length and resets",
    dupThrew && strictParser.push(encodeLspMessage({ jsonrpc: "2.0", id: 31, result: 1 })).length === 1,
  );

  for (const badVal of ["12abc", "-1", ""]) {
    let badThrew = false;
    try {
      strictParser.push(Buffer.from(`Content-Length: ${badVal}\r\n\r\n{}`, "ascii"));
    } catch {
      badThrew = true;
    }
    check(
      `LspMessageParser rejects malformed Content-Length (${JSON.stringify(badVal)}) and resets`,
      badThrew && strictParser.push(encodeLspMessage({ jsonrpc: "2.0", id: 32, result: 2 })).length === 1,
    );
  }

  const missingLenStream = Buffer.concat([
    Buffer.from("X-Notice: ignored\r\n\r\n", "ascii"),
    encodeLspMessage({ jsonrpc: "2.0", id: 33, result: "after-skip" }),
  ]);
  const skippedRes = strictParser.push(missingLenStream);
  check(
    "LspMessageParser skips header block without Content-Length",
    skippedRes.length === 1 && (skippedRes[0] as any).result === "after-skip",
  );

  // 4. applyNonOverlappingTextEdits ordering, multi-line lineStarts, and inverted range rejection
  const zeroInsertOrder = applyNonOverlappingTextEdits("ab", [
    { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, newText: "FIRST" },
    { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, newText: "SECOND" },
  ]);
  check("applyNonOverlappingTextEdits preserves zero-length insertion order at identical offset", zeroInsertOrder === "aFIRSTSECONDb", zeroInsertOrder);

  const insertAndReplace = applyNonOverlappingTextEdits("hello", [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "A" },
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "B" },
  ]);
  check("applyNonOverlappingTextEdits handles zero-length insert before replacement at same offset", insertAndReplace === "AB", insertAndReplace);

  const multiLineOut = applyNonOverlappingTextEdits("one\ntwo\nthree\nfour", [
    { range: { start: { line: 3, character: 0 }, end: { line: 3, character: 4 } }, newText: "FOUR" },
    { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } }, newText: "TWO" },
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: "ONE" },
  ]);
  check("applyNonOverlappingTextEdits applies unsorted multi-line edits accurately", multiLineOut === "ONE\nTWO\nthree\nFOUR", multiLineOut);

  let invertedSingleThrew = false;
  try {
    applyNonOverlappingTextEdits("hello", [
      { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 1 } }, newText: "x" },
    ]);
  } catch {
    invertedSingleThrew = true;
  }
  check("applyNonOverlappingTextEdits rejects inverted single range", invertedSingleThrew);

  let invertedMultiThrew = false;
  try {
    applyNonOverlappingTextEdits("hello\nworld", [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "H" },
      { range: { start: { line: 1, character: 3 }, end: { line: 1, character: 1 } }, newText: "x" },
    ]);
  } catch {
    invertedMultiThrew = true;
  }
  check("applyNonOverlappingTextEdits rejects inverted range in multi-edit batch", invertedMultiThrew);
  check("positionToOffset back-aligns mid-surrogate-pair offset", positionToOffset("a😀b", 0, 2) === 1);

  // 5. loadLspConfig FIFO/oversize/proto-pollution/array-servers + matchLspServerForFile + canonicalizeFileUri
  const hardDir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-core-harden-"));
  try {
    const goodCfg = path.join(hardDir, "good.json");
    fs.writeFileSync(goodCfg, JSON.stringify({ servers: { ok: { command: "ok", fileTypes: [".ok"] } } }));

    const fifoCfg = path.join(hardDir, "cfg.fifo");
    const mkfifo = spawnSync("mkfifo", [fifoCfg]);
    if (mkfifo.status === 0) {
      check("loadLspConfig skips FIFO non-blockingly and falls through", loadLspConfig([fifoCfg, goodCfg]).servers.ok?.command === "ok");
    }

    const arrServersCfg = path.join(hardDir, "arr.json");
    fs.writeFileSync(arrServersCfg, JSON.stringify({ servers: [] }));
    check("loadLspConfig rejects array servers field", loadLspConfig([arrServersCfg, goodCfg]).servers.ok?.command === "ok");

    const protoCfg = path.join(hardDir, "proto.json");
    fs.writeFileSync(
      protoCfg,
      '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"servers":{"__proto__":{"evil":1},"constructor":{"evil":2},"gopls":{"command":"gopls","fileTypes":[".go"]}}}',
    );
    const sanitized = loadLspConfig([protoCfg]);
    check(
      "loadLspConfig strips __proto__/constructor/prototype via reviver",
      !("polluted" in ({} as Record<string, unknown>)) &&
        !Object.prototype.hasOwnProperty.call(sanitized, "__proto__") &&
        !Object.prototype.hasOwnProperty.call(sanitized, "constructor") &&
        !Object.prototype.hasOwnProperty.call(sanitized, "prototype") &&
        !Object.prototype.hasOwnProperty.call(sanitized.servers, "__proto__") &&
        !Object.prototype.hasOwnProperty.call(sanitized.servers, "constructor") &&
        sanitized.servers.gopls?.command === "gopls",
    );

    const realWorkspace = path.join(hardDir, "real-ws");
    const linkWorkspace = path.join(hardDir, "link-ws");
    const subDir = path.join(realWorkspace, "pkg");
    fs.mkdirSync(subDir, { recursive: true });
    fs.symlinkSync(realWorkspace, linkWorkspace);
    fs.writeFileSync(path.join(hardDir, "marker.txt"), "outside");

    const badServerMatch = matchLspServerForFile(
      {
        servers: {
          broken: { command: "x", fileTypes: null as unknown as string[] },
          safe: {
            command: "y",
            fileTypes: [".go"],
            rootMarkers: ["", ".", "..", "../marker.txt", "a/b", "a\\b", "a\0b"],
          },
        },
      },
      path.join(subDir, "main.go"),
      realWorkspace,
    );
    check(
      "matchLspServerForFile guards non-array fileTypes and ignores unsafe rootMarkers",
      badServerMatch?.serverName === "safe" && badServerMatch.rootDir === realWorkspace,
    );

    const unsavedViaLink = path.join(linkWorkspace, "unsaved-sub", "new.ts");
    const unsavedViaReal = path.join(realWorkspace, "unsaved-sub", "new.ts");
    check(
      "canonicalizeFileUri resolves nearest existing ancestor for unsaved files under symlinked dirs",
      canonicalizeFileUri(unsavedViaLink) === canonicalizeFileUri(unsavedViaReal),
      `${canonicalizeFileUri(unsavedViaLink)} vs ${canonicalizeFileUri(unsavedViaReal)}`,
    );
  } finally {
    fs.rmSync(hardDir, { recursive: true, force: true });
  }

  // 6. Multiset computeDeltaDiagnostics for duplicate fingerprints + guessLanguageId
  const dupErr = { range: { start: { line: 2, character: 0 }, end: { line: 2, character: 3 } }, severity: 1, message: "dup err", source: "gopls" };
  const warnDiag = { range: { start: { line: 4, character: 0 }, end: { line: 4, character: 1 } }, severity: 2, message: "warn" };
  const dupAdded = computeDeltaDiagnostics([dupErr, warnDiag], [dupErr, dupErr, warnDiag], true);
  check(
    "computeDeltaDiagnostics multiset counts duplicate added diagnostic accurately",
    dupAdded.persistedCount === 1 && dupAdded.added.length === 1 && dupAdded.resolvedCount === 0,
    JSON.stringify(dupAdded),
  );
  const dupResolved = computeDeltaDiagnostics([dupErr, dupErr], [dupErr], true);
  check(
    "computeDeltaDiagnostics multiset counts duplicate partial resolution accurately",
    dupResolved.persistedCount === 1 && dupResolved.added.length === 0 && dupResolved.resolvedCount === 1,
    JSON.stringify(dupResolved),
  );
  check(
    "guessLanguageId uses hoisted Map and ignores Object.prototype keys",
    guessLanguageId("a.go") === "go" && guessLanguageId("a.toString") === "plaintext",
  );
}

// Cycle 45: Runtime resilience, backpressure, cancellation, pull diagnostics, sync/LRU, safety, and bounded outputs
await (async () => {
  function makeMockRuntimeClient(overrides: Partial<ActiveLspClient> = {}) {
    const parser = new LspMessageParser();
    const writtenFrames: any[] = [];
    const stdin = new EventEmitter() as any;
    stdin.writable = true;
    stdin.destroyed = false;
    stdin.writableEnded = false;
    stdin.end = () => { stdin.writableEnded = true; };
    stdin.destroy = () => { stdin.destroyed = true; };
    stdin.write = (buf: Buffer, cb?: (err?: Error | null) => void) => {
      writtenFrames.push(...parser.push(buf));
      cb?.(null);
      return true;
    };
    const stdout = new EventEmitter() as any;
    stdout.destroy = () => {};
    const stderr = new EventEmitter() as any;
    stderr.destroy = () => {};
    const proc = new EventEmitter() as any;
    proc.pid = 424242;
    proc.killed = false;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.kill = (sig?: string) => {
      proc.killed = true;
      proc._kills = proc._kills ?? [];
      proc._kills.push(sig ?? "SIGTERM");
      return true;
    };

    const client: ActiveLspClient = {
      key: "mock::/tmp",
      serverName: "mock",
      rootDir: "/tmp",
      proc,
      nextId: 1,
      pending: new Map(),
      diagnostics: new Map(),
      diagWaiters: new Map(),
      openedVersions: new Map(),
      stderrLines: [],
      lastUsed: Date.now(),
      supportsPullDiag: false,
      ...overrides,
    };
    return { client, proc, stdin, writtenFrames };
  }

  function makeState(over: Partial<LspClientState> = {}): LspClientState {
    return {
      config: { idleTimeoutMs: 300_000, servers: {} },
      clients: new Map(),
      lastDiagnosticsByFile: new Map(),
      unresolvedErrorsByFile: new Map(),
      reaperTimer: undefined,
      ...over,
    };
  }

  // 1. stdin write queue / backpressure (drain) + MAX_PENDING_REQUESTS
  {
    const { client, stdin, writtenFrames } = makeMockRuntimeClient();
    const rawOrder: number[] = [];
    const origParser = new LspMessageParser();
    let allowFirstDrain = false;
    let firstWrite = true;
    stdin.write = (buf: Buffer, cb?: (err?: Error | null) => void) => {
      const msgs = origParser.push(buf) as any[];
      for (const m of msgs) rawOrder.push(m.id);
      writtenFrames.push(...msgs);
      cb?.(null);
      if (firstWrite) {
        firstWrite = false;
        return allowFirstDrain;
      }
      return true;
    };

    const p1 = sendRequest(client, "textDocument/hover", { n: 1 }, 5000);
    const p2 = sendRequest(client, "textDocument/hover", { n: 2 }, 5000);
    await new Promise((r) => setTimeout(r, 10));
    const queuedBeforeDrain = rawOrder.length;
    stdin.emit("drain");
    await new Promise((r) => setTimeout(r, 10));
    const queuedAfterDrain = rawOrder.length;
    client.pending.get(1)?.resolve({ contents: "one" });
    client.pending.get(2)?.resolve({ contents: "two" });
    const [r1, r2] = await Promise.all([p1, p2]);
    check(
      "stdin writeQueue waits for drain under backpressure and preserves write order",
      queuedBeforeDrain === 1 && queuedAfterDrain === 2 && rawOrder[0] === 1 && rawOrder[1] === 2 && r1.contents === "one" && r2.contents === "two",
      `before=${queuedBeforeDrain}, after=${queuedAfterDrain}, order=${rawOrder.join(",")}`,
    );

    const { client: capClient } = makeMockRuntimeClient();
    const pendingPromises: Promise<unknown>[] = [];
    for (let i = 0; i < MAX_PENDING_REQUESTS; i++) {
      pendingPromises.push(sendRequest(capClient, "textDocument/hover", { i }, 5000).catch(() => "rejected"));
    }
    let capMsg = "";
    try {
      await sendRequest(capClient, "textDocument/hover", { overflow: true }, 5000);
    } catch (err) {
      capMsg = String((err as Error).message);
    }
    teardownLspClient(capClient, new Error("cleanup"));
    await Promise.all(pendingPromises);
    check("sendRequest enforces MAX_PENDING_REQUESTS=64", capMsg.includes("pending request limit (64) exceeded"), capMsg);
  }

  // 2. $/cancelRequest on abort and timeout
  {
    const { client, writtenFrames } = makeMockRuntimeClient();
    const ac = new AbortController();
    const reqAbort = sendRequest(client, "textDocument/references", {}, 5000, ac.signal);
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    let abortErr = "";
    try {
      await reqAbort;
    } catch (e) {
      abortErr = String((e as Error).message);
    }
    await new Promise((r) => setTimeout(r, 10));
    const cancelOnAbort = writtenFrames.some((m) => m.method === "$/cancelRequest" && m.params?.id === 1);

    let timeoutErr = "";
    try {
      await sendRequest(client, "textDocument/definition", {}, 25);
    } catch (e) {
      timeoutErr = String((e as Error).message);
    }
    await new Promise((r) => setTimeout(r, 10));
    const cancelOnTimeout = writtenFrames.some((m) => m.method === "$/cancelRequest" && m.params?.id === 2);
    check(
      "sendRequest sends $/cancelRequest on both AbortSignal abort and timeout",
      abortErr.includes("aborted") && cancelOnAbort && timeoutErr.includes("timed out") && cancelOnTimeout,
      `cancelAbort=${cancelOnAbort}, cancelTimeout=${cancelOnTimeout}`,
    );
  }

  // 3. teardownLspClient SIGKILL escalation (.killed bug fix), exit clear, and stdio error listeners
  {
    const { client, proc } = makeMockRuntimeClient();
    proc.killed = true;
    proc.exitCode = null;
    proc.signalCode = null;
    const kills: string[] = [];
    proc.kill = (sig: string) => {
      kills.push(sig);
      return true;
    };
    teardownLspClient(client, new Error("stubborn"));
    const threwOnStdioErr = (() => {
      try {
        proc.stdin.emit("error", new Error("EPIPE"));
        proc.stdout.emit("error", new Error("EPIPE"));
        proc.stderr.emit("error", new Error("EPIPE"));
        return false;
      } catch {
        return true;
      }
    })();
    await new Promise((r) => setTimeout(r, 1600));
    check(
      "teardownLspClient escalates to SIGKILL when killed===true but exitCode===null and keeps stdio error listeners",
      !threwOnStdioErr && !kills.includes("SIGTERM") && kills.includes("SIGKILL"),
      `kills=${kills.join(",")}, threw=${threwOnStdioErr}`,
    );

    const { client: exitClient, proc: exitProc } = makeMockRuntimeClient();
    teardownLspClient(exitClient, new Error("clean"));
    const timerWasSet = Boolean(exitClient.killTimer);
    exitProc.emit("exit", 0, null);
    check(
      "teardownLspClient clears SIGKILL escalation timer on proc exit",
      timerWasSet && exitClient.killTimer === undefined,
    );
  }

  // 4. pruneIdleClients pending/diagWaiter guard + async graceful shutdown -> exit
  {
    const state = makeState({ config: { idleTimeoutMs: 100, servers: {} } });
    const oldTime = Date.now() - 10_000;
    const { client: busyPending } = makeMockRuntimeClient({ key: "busyP::/tmp", lastUsed: oldTime });
    busyPending.pending.set(1, { resolve: () => {}, reject: () => {} });
    const { client: busyWaiter } = makeMockRuntimeClient({ key: "busyW::/tmp", lastUsed: oldTime });
    const wt = setTimeout(() => {}, 5000);
    wt.unref?.();
    busyWaiter.diagWaiters.set("file:///tmp/a.go", [{ minVersion: 1, resolve: () => {}, timer: wt }]);

    const { client: idleClient, proc: idleProc, writtenFrames: idleWrites } = makeMockRuntimeClient({
      key: "idle::/tmp",
      lastUsed: oldTime,
    });
    const origWrite = idleProc.stdin.write;
    idleProc.stdin.write = (buf: Buffer, cb?: (err?: Error | null) => void) => {
      const ok = origWrite(buf, cb);
      for (const m of idleWrites) {
        if (m.method === "shutdown" && idleClient.pending.has(m.id)) {
          idleClient.pending.get(m.id)?.resolve(null);
          idleClient.pending.delete(m.id);
        }
        if (m.method === "exit") {
          idleProc.exitCode = 0;
          idleProc.emit("exit", 0, null);
          idleProc.emit("close", 0, null);
        }
      }
      return ok;
    };

    state.clients.set(busyPending.key, busyPending);
    state.clients.set(busyWaiter.key, busyWaiter);
    state.clients.set(idleClient.key, idleClient);
    pruneIdleClients(state);
    await idleClient.shuttingDown;

    const sentShutdown = idleWrites.some((m) => m.method === "shutdown");
    const sentExit = idleWrites.some((m) => m.method === "exit");
    check(
      "pruneIdleClients skips clients with pending/diagWaiters and gracefully shuts down idle client",
      state.clients.has(busyPending.key) &&
        state.clients.has(busyWaiter.key) &&
        !state.clients.has(idleClient.key) &&
        sentShutdown &&
        sentExit,
      `hasP=${state.clients.has(busyPending.key)}, hasW=${state.clients.has(busyWaiter.key)}, shutdown=${sentShutdown}, exit=${sentExit}`,
    );
    clearTimeout(wt);
    busyPending.pending.clear();
    busyWaiter.diagWaiters.clear();
    shutdownAll(state);
  }

  // 5. pullDiagCache (previousResultId, kind==="unchanged", -32802 retry preserving code/data)
  {
    const { client, proc, writtenFrames } = makeMockRuntimeClient({ supportsPullDiag: true });
    let reqCount = 0;
    const origWrite = proc.stdin.write;
    proc.stdin.write = (buf: Buffer, cb?: (err?: Error | null) => void) => {
      const prevLen = writtenFrames.length;
      const ok = origWrite(buf, cb);
      for (const m of writtenFrames.slice(prevLen)) {
        if (m.method === "textDocument/diagnostic") {
          reqCount++;
          const p = client.pending.get(m.id);
          if (!p) continue;
          client.pending.delete(m.id);
          if (reqCount === 1) {
            p.resolve({
              kind: "full",
              resultId: "rev-1",
              items: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message: "e1" }],
            });
          } else if (reqCount === 2) {
            p.resolve({ kind: "unchanged", resultId: "rev-2" });
          } else if (reqCount === 3) {
            const err = Object.assign(new Error("server cancelled"), { code: -32802, data: { retriggerRequest: true } });
            p.reject(err);
          } else {
            p.resolve({
              kind: "full",
              resultId: "rev-3",
              items: [{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } }, severity: 1, message: "e2" }],
            });
          }
        }
      }
      return ok;
    };

    const uri = "file:///tmp/pull.ts";
    const d1 = await fetchDiagnostics(client, uri);
    const d2 = await fetchDiagnostics(client, uri);
    const secondPrevId = writtenFrames.filter((m) => m.method === "textDocument/diagnostic")[1]?.params?.previousResultId;
    const d3 = await fetchDiagnostics(client, uri);

    // -32802 with retriggerRequest: false must NOT retry
    const noRetryClient = makeMockRuntimeClient({ supportsPullDiag: true });
    let noRetryCalls = 0;
    const origNRWrite = noRetryClient.proc.stdin.write;
    noRetryClient.proc.stdin.write = (buf: Buffer, cb?: (err?: Error | null) => void) => {
      const prevLen = noRetryClient.writtenFrames.length;
      const ok = origNRWrite(buf, cb);
      for (const m of noRetryClient.writtenFrames.slice(prevLen)) {
        if (m.method === "textDocument/diagnostic") {
          noRetryCalls++;
          const p = noRetryClient.client.pending.get(m.id);
          if (p) {
            noRetryClient.client.pending.delete(m.id);
            noRetryClient.proc.killed = true; // skip 250ms push wait after rejection
            p.reject(Object.assign(new Error("cancelled"), { code: -32802, data: { retriggerRequest: false } }));
          }
        }
      }
      return ok;
    };
    await fetchDiagnostics(noRetryClient.client, uri);

    check(
      "pullDiagCache sends previousResultId, returns cached items on unchanged, and retries -32802 per retriggerRequest",
      d1[0]?.message === "e1" &&
        secondPrevId === "rev-1" &&
        d2[0]?.message === "e1" &&
        reqCount === 4 &&
        d3[0]?.message === "e2" &&
        noRetryCalls === 1,
      `reqCount=${reqCount}, prevId=${secondPrevId}, d2=${d2[0]?.message}, d3=${d3[0]?.message}, noRetry=${noRetryCalls}`,
    );
  }

  // 6. syncDocument hash-skip, Incremental diff (UTF-16), MAX_OPEN_DOCS LRU didClose, and FIFO/symlink O_NONBLOCK/O_NOFOLLOW
  {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lsp-sync-test-")));
    try {
      const { client, writtenFrames } = makeMockRuntimeClient({ rootDir: dir, syncKind: 2 });
      const f1 = path.join(dir, "main.ts");
      fs.writeFileSync(f1, "const a = '😀';\nconst b = 1;\n");

      await syncDocument(client, f1);
      await syncDocument(client, f1); // unchanged -> hash-skip
      const didOpenCount = writtenFrames.filter((m) => m.method === "textDocument/didOpen").length;
      const didChangeBeforeEdit = writtenFrames.filter((m) => m.method === "textDocument/didChange").length;

      fs.writeFileSync(f1, "const a = '😀';\nconst b = 2;\n");
      await syncDocument(client, f1);
      const changes = writtenFrames.filter((m) => m.method === "textDocument/didChange");
      const lastChange = changes[changes.length - 1]?.params?.contentChanges?.[0];
      const appliedInc = applyNonOverlappingTextEdits("const a = '😀';\nconst b = 1;\n", [lastChange]);
      check(
        "syncDocument skips unchanged hash and emits valid incremental range diff",
        didOpenCount === 1 &&
          didChangeBeforeEdit === 0 &&
          changes.length === 1 &&
          lastChange?.range !== undefined &&
          appliedInc === "const a = '😀';\nconst b = 2;\n",
      );

      // UTF-16 surrogate boundary incremental diff invariant
      const prevUtf16 = "let s = '😀old';\n";
      const nextUtf16 = "let s = '😀new';\n";
      const incEdit = computeIncrementalContentChange(prevUtf16, nextUtf16);
      check(
        "computeIncrementalContentChange preserves UTF-16 surrogate pairs",
        applyNonOverlappingTextEdits(prevUtf16, [incEdit]) === nextUtf16,
      );

      // MAX_OPEN_DOCS = 64 LRU didClose eviction
      for (let i = 0; i < MAX_OPEN_DOCS + 2; i++) {
        const fp = path.join(dir, `doc-${i}.ts`);
        fs.writeFileSync(fp, `export const v${i} = ${i};\n`);
        await syncDocument(client, fp);
      }
      const didCloseCalls = writtenFrames.filter((m) => m.method === "textDocument/didClose");
      check(
        "syncDocument enforces MAX_OPEN_DOCS=64 LRU eviction with textDocument/didClose",
        client.openedVersions.size === MAX_OPEN_DOCS && didCloseCalls.length === 3,
        `open=${client.openedVersions.size}, closed=${didCloseCalls.length}`,
      );

      // Symlink & FIFO O_NOFOLLOW / O_NONBLOCK rejection in syncDocument
      const linkPath = path.join(dir, "sym.ts");
      fs.symlinkSync(f1, linkPath);
      let symErr = "";
      try {
        await syncDocument(client, linkPath);
      } catch (e) {
        symErr = String((e as Error).message);
      }
      check("syncDocument rejects symlink via O_NOFOLLOW", symErr.includes("symlink"), symErr);

      const fifoPath = path.join(dir, "pipe.ts");
      const mkfifo = spawnSync("mkfifo", [fifoPath]);
      if (mkfifo.status === 0) {
        let fifoErr = "";
        try {
          await syncDocument(client, fifoPath);
        } catch (e) {
          fifoErr = String((e as Error).message);
        }
        check("syncDocument rejects FIFO non-blockingly via O_NONBLOCK", fifoErr.includes("non-regular"), fifoErr);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 7. Singleflight ensureClient dedup, crash-loop circuit breaker + healthy reset, stderrLines 512-char cap
  {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lsp-proc-test-")));
    const startsLog = path.join(dir, "starts.log");
    const serverScript = path.join(dir, "fake-lsp.mjs");
    fs.writeFileSync(
      serverScript,
      `
import * as fs from "node:fs";
const [mode, logPath] = process.argv.slice(2);
fs.appendFileSync(logPath, "start\\n");
if (mode === "crash") {
  process.stderr.write("A".repeat(700) + "\\n");
  process.exit(1);
}
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx === -1) break;
    const hdr = buf.slice(0, idx).toString("ascii");
    const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);
    if (!m) { buf = buf.slice(idx + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.slice(idx + 4, idx + 4 + len).toString("utf-8"));
    buf = buf.slice(idx + 4 + len);
    if (msg.method === "initialize") {
      const body = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 2 } } });
      process.stdout.write(\`Content-Length: \${Buffer.byteLength(body)}\\r\\n\\r\\n\${body}\`);
    } else if (msg.method === "shutdown") {
      const body = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: null });
      process.stdout.write(\`Content-Length: \${Buffer.byteLength(body)}\\r\\n\\r\\n\${body}\`);
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`,
    );

    const prevOverride = process.env.PI_TESTLSP_LSP_COMMAND;
    try {
      process.env.PI_TESTLSP_LSP_COMMAND = `${process.execPath} ${serverScript} ok ${startsLog}`;
      const state = makeState();
      const serverCfg = { command: "nonexistent-lsp", fileTypes: [".ts"] };

      const [c1, c2] = await Promise.all([
        ensureClient(state, "testlsp", serverCfg, dir),
        ensureClient(state, "testlsp", serverCfg, dir),
      ]);
      const spawnCount = fs.readFileSync(startsLog, "utf-8").trim().split("\n").filter(Boolean).length;
      check(
        "ensureClient deduplicates concurrent spawns via singleflight inFlightClients",
        c1 === c2 && spawnCount === 1 && (state.inFlightClients?.size ?? 0) === 0 && c1.syncKind === 2,
        `spawns=${spawnCount}, inFlight=${state.inFlightClients?.size}, syncKind=${c1.syncKind}`,
      );

      // Healthy uptime >= 30s resets crashState
      state.crashState ??= new Map();
      state.crashState.set(c1.key, { failures: 3, nextRetryAt: 0 });
      c1.startedAt = Date.now() - 35_000;
      await ensureClient(state, "testlsp", serverCfg, dir);
      check("ensureClient resets crashState after >=30s healthy uptime", !state.crashState.has(c1.key));
      shutdownAll(state);

      // Crash loop -> 5 failures -> circuit breaker trips with "unavailable"
      fs.writeFileSync(startsLog, "");
      process.env.PI_TESTLSP_LSP_COMMAND = `${process.execPath} ${serverScript} crash ${startsLog}`;
      const crashState = makeState();
      const crashKey = `testlsp::${dir}`;
      for (let i = 0; i < 5; i++) {
        const entry = crashState.crashState?.get(crashKey);
        if (entry) entry.nextRetryAt = 0;
        try {
          await ensureClient(crashState, "testlsp", serverCfg, dir);
        } catch {
          // Expected crash failure
        }
      }
      let breakerMsg = "";
      try {
        await ensureClient(crashState, "testlsp", serverCfg, dir);
      } catch (e) {
        breakerMsg = String((e as Error).message);
      }
      const crashSpawns = fs.readFileSync(startsLog, "utf-8").trim().split("\n").filter(Boolean).length;
      check(
        "ensureClient trips circuit breaker to unavailable after 5 consecutive failures",
        breakerMsg.includes("unavailable") && crashSpawns === 5,
        `msg=${breakerMsg}, spawns=${crashSpawns}`,
      );
      shutdownAll(crashState);
    } finally {
      if (prevOverride === undefined) delete process.env.PI_TESTLSP_LSP_COMMAND;
      else process.env.PI_TESTLSP_LSP_COMMAND = prevOverride;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 8. executeLspTool WorkspaceEdit.documentChanges + confinement + bounded LSP formatting + stderr line cap
  {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lsp-exec-test-")));
    const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lsp-outside-")));
    try {
      const targetFile = path.join(dir, "app.ts");
      const escFile = path.join(outsideDir, "escape.ts");
      fs.writeFileSync(targetFile, "const foo = 1;\nconst bar = foo + 1;\n");
      fs.writeFileSync(escFile, "const foo = 1;\n");

      const { client, proc } = makeMockRuntimeClient({ rootDir: dir });
      appendStderrChunk(client, Buffer.from(`${"X".repeat(700)}\nshort\n`));
      check(
        "stderrLines caps individual lines at <=512 chars",
        client.stderrLines.length === 2 && client.stderrLines[0].length <= 512 && client.stderrLines[1] === "short",
      );

      let mode: "docChanges" | "resourceOp" | "escape" = "docChanges";
      const origWrite = proc.stdin.write;
      proc.stdin.write = (buf: Buffer, cb?: (err?: Error | null) => void) => {
        const msgs = new LspMessageParser().push(buf) as any[];
        const ok = origWrite(buf, cb);
        for (const m of msgs) {
          if (m.method === "textDocument/formatting" && client.pending.has(m.id)) {
            const p = client.pending.get(m.id)!;
            client.pending.delete(m.id);
            p.resolve([{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "let" }]);
          }
          if (m.method === "textDocument/rename" && client.pending.has(m.id)) {
            const p = client.pending.get(m.id)!;
            client.pending.delete(m.id);
            const fileUri = canonicalizeFileUri(targetFile);
            if (mode === "docChanges") {
              p.resolve({
                documentChanges: [
                  {
                    textDocument: { uri: fileUri, version: 1 },
                    edits: [{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } }, newText: "baz" }],
                  },
                  {
                    textDocument: { uri: fileUri, version: 1 },
                    edits: [{ range: { start: { line: 1, character: 12 }, end: { line: 1, character: 15 } }, newText: "baz" }],
                  },
                ],
              });
            } else if (mode === "resourceOp") {
              p.resolve({
                documentChanges: [
                  {
                    textDocument: { uri: fileUri, version: 1 },
                    edits: [{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } }, newText: "NOPE" }],
                  },
                  { kind: "create", uri: canonicalizeFileUri(path.join(dir, "new.ts")) },
                ],
              });
            } else {
              p.resolve({
                documentChanges: [
                  {
                    textDocument: { uri: canonicalizeFileUri(escFile), version: 1 },
                    edits: [{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } }, newText: "pwn" }],
                  },
                ],
              });
            }
          }
        }
        return ok;
      };

      const state = makeState({
        config: { idleTimeoutMs: 300_000, servers: { ts: { command: "sh", fileTypes: [".ts"] } } },
      });
      const key = `ts::${dir}`;
      client.key = key;
      state.clients.set(key, client);

      const resDoc = await executeLspTool(state, { action: "rename", file: targetFile, line: 1, character: 7, query: "baz", apply: true }, { cwd: dir });
      const renamedContent = fs.readFileSync(targetFile, "utf-8");
      check(
        "executeLspTool rename applies WorkspaceEdit.documentChanges sequentially",
        !resDoc.isError && renamedContent === "const baz = 1;\nconst bar = baz + 1;\n",
        renamedContent,
      );

      mode = "resourceOp";
      const resOp = await executeLspTool(state, { action: "rename", file: targetFile, line: 1, character: 7, query: "x", apply: true }, { cwd: dir });
      check(
        "executeLspTool rename rejects unsupported WorkspaceEdit resource ops without partial writes",
        Boolean(resOp.isError) && fs.readFileSync(targetFile, "utf-8") === renamedContent,
        resOp.content[0]?.text,
      );

      mode = "escape";
      const resEsc = await executeLspTool(state, { action: "rename", file: targetFile, line: 1, character: 7, query: "x", apply: true }, { cwd: dir });
      check(
        "executeLspTool rename confines WorkspaceEdit.documentChanges to workspace root",
        Boolean(resEsc.isError) && resEsc.content[0]?.text.includes("workspace confinement"),
        resEsc.content[0]?.text,
      );

      // format allows outside-root regular file via fd-pinned read and rejects symlink
      const fmtOutRes = await executeLspTool(state, { action: "format", file: escFile }, { cwd: dir });
      const fmtSym = path.join(dir, "fmt-link.ts");
      fs.symlinkSync(targetFile, fmtSym);
      const fmtSymRes = await executeLspTool(state, { action: "format", file: fmtSym }, { cwd: dir });
      check(
        "executeLspTool format formats outside-root regular file and rejects symlink via O_NOFOLLOW",
        !fmtOutRes.isError &&
          fs.readFileSync(escFile, "utf-8") === "let foo = 1;\n" &&
          Boolean(fmtSymRes.isError) &&
          fmtSymRes.content[0]?.text.includes("symlink"),
        `out=${fmtOutRes.content[0]?.text}, sym=${fmtSymRes.content[0]?.text}`,
      );
      shutdownAll(state);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }

    // Bounded LSP result formatting
    const locs = Array.from({ length: MAX_LSP_LOCATIONS + 10 }, (_, i) => ({
      uri: `file:///ws/src/f${i}.ts`,
      range: { start: { line: i, character: 0 }, end: { line: i, character: 1 } },
    }));
    const locOut = formatLocationsOutput(locs, "/ws");
    const syms = Array.from({ length: MAX_LSP_SYMBOLS + 5 }, (_, i) => ({
      name: `sym${i}`,
      kind: 12,
      range: { start: { line: i, character: 0 }, end: { line: i, character: 1 } },
    }));
    const symOut = formatSymbolsOutput(syms, "/ws");
    const actions = Array.from({ length: MAX_LSP_CODE_ACTIONS + 4 }, (_, i) => ({
      title: `Fix ${i}`,
      kind: "quickfix",
    }));
    const actOut = formatCodeActionsOutput(actions);
    const bigHover = formatHoverOutput({ contents: { kind: "markdown", value: "😀".repeat(20_000) } });
    const renamePreview = formatRenamePreviewOutput(
      {
        changes: {
          "file:///ws/a.ts": [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "x" }],
        },
      },
      "/ws",
    );
    const boundedSmall = boundLspOutput("😀".repeat(100), 100);
    check(
      "bounded LSP formatters enforce item caps, omitted footers, and <=16 KiB UTF-8 limit without surrogate tearing",
      locOut.includes("src/f0.ts:1:1") &&
        locOut.includes("(+ 10 more omitted)") &&
        symOut.includes("(+ 5 more omitted)") &&
        actOut.includes("(+ 4 more omitted)") &&
        Buffer.byteLength(bigHover, "utf-8") <= MAX_LSP_OUTPUT_BYTES &&
        bigHover.isWellFormed() &&
        renamePreview === "a.ts: 1 edit(s)" &&
        Buffer.byteLength(boundedSmall, "utf-8") <= 100 &&
        boundedSmall.isWellFormed(),
    );
  }
})();

console.log(`lsp-core: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
