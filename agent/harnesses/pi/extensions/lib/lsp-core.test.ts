import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  LspMessageParser,
  MAX_LSP_FRAME_BYTES,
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
  type LspParserOptions,
  type LspPositionEncoding,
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
  buildWorkspaceConfigurationResult,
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
import { buildAdaptiveInterviewTree, type PreResolvedFact } from "./grill-elicitation-core";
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

  let missingLenThrew = false;
  try {
    strictParser.push(Buffer.from("X-Notice: ignored\r\n\r\n", "ascii"));
  } catch {
    missingLenThrew = true;
  }
  const afterMissingRes = strictParser.push(encodeLspMessage({ jsonrpc: "2.0", id: 33, result: "after-reset" }));
  check(
    "LspMessageParser throws and resets on header block without Content-Length",
    missingLenThrew && afterMissingRes.length === 1 && (afterMissingRes[0] as any).result === "after-reset",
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

      // format confines writes to workspace root, allows in-root regular file, and rejects symlink
      const fmtOutRes = await executeLspTool(state, { action: "format", file: escFile }, { cwd: dir });
      const fmtSym = path.join(dir, "fmt-link.ts");
      fs.symlinkSync(targetFile, fmtSym);
      const fmtSymRes = await executeLspTool(state, { action: "format", file: fmtSym }, { cwd: dir });
      const fmtInRes = await executeLspTool(state, { action: "format", file: targetFile }, { cwd: dir });
      check(
        "executeLspTool format confines to workspace root, formats in-root file, and rejects symlink",
        Boolean(fmtOutRes.isError) &&
          fmtOutRes.content[0]?.text.includes("workspace confinement") &&
          fs.readFileSync(escFile, "utf-8") === "const foo = 1;\n" &&
          Boolean(fmtSymRes.isError) &&
          fmtSymRes.content[0]?.text.includes("symlink") &&
          !fmtInRes.isError &&
          fs.readFileSync(targetFile, "utf-8").startsWith("let "),
        `out=${fmtOutRes.content[0]?.text}, sym=${fmtSymRes.content[0]?.text}, in=${fmtInRes.content[0]?.text}`,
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
  // Cycle 68 Lane P: Adversarial LSP & Code-Grounded Grill Pre-Resolution Matrix (L-01..L-07)

  // L-01: UTF-16 / UTF-8 / UTF-32 position encoding + bare \r + ZWJ/flags/astral CJK
  {
    const sample = "aé日😀𠮷🇯🇵👨‍👩‍👧‍👦Z";
    const zUtf16 = sample.indexOf("Z");
    const zUtf8 = Buffer.byteLength(sample.slice(0, zUtf16), "utf-8");
    const zUtf32 = [...sample.slice(0, zUtf16)].length;
    check(
      "L-01: positionToOffset resolves UTF-16, UTF-8, and UTF-32 columns across ZWJ/flags/astral CJK",
      positionToOffset(sample, 0, zUtf16, "utf-16") === zUtf16 &&
        positionToOffset(sample, 0, zUtf8, "utf-8") === zUtf16 &&
        positionToOffset(sample, 0, zUtf32, "utf-32") === zUtf16,
      `utf16=${positionToOffset(sample, 0, zUtf16, "utf-16")}, utf8=${positionToOffset(sample, 0, zUtf8, "utf-8")}, utf32=${positionToOffset(sample, 0, zUtf32, "utf-32")}, expected=${zUtf16}`,
    );

    // Mid-surrogate-pair and mid-UTF-8-multibyte back-alignment + fractional character floor
    const pairLine = "a😀𠮷b";
    check(
      "L-01: positionToOffset back-aligns mid-surrogate/mid-UTF-8 offsets and floors fractional columns",
      positionToOffset(pairLine, 0, 2, "utf-16") === 1 &&
        positionToOffset(pairLine, 0, 4, "utf-16") === 3 &&
        positionToOffset(pairLine, 0, 2.9, "utf-16") === 1 &&
        positionToOffset(pairLine, 0, 3, "utf-8") === 1 &&
        positionToOffset(pairLine, 0, 2.7, "utf-32") === 3,
    );

    // Bare \r line breaks
    const bareCrDoc = "first😀\rsecond日\rthird";
    const bareCrEdited = applyNonOverlappingTextEdits(bareCrDoc, [
      { range: { start: { line: 1, character: 6 }, end: { line: 1, character: 7 } }, newText: "X" },
      { range: { start: { line: 2, character: 0 }, end: { line: 2, character: 5 } }, newText: "END" },
    ]);
    check(
      "L-01: bare \\r line breaks handled accurately in positionToOffset and applyNonOverlappingTextEdits",
      positionToOffset(bareCrDoc, 1, 0) === "first😀\r".length &&
        bareCrEdited === "first😀\rsecondX\rEND" &&
        bareCrEdited.isWellFormed(),
      JSON.stringify(bareCrEdited),
    );

    // applyNonOverlappingTextEdits & computeIncrementalContentChange across all 3 encodings
    const encs: LspPositionEncoding[] = ["utf-16", "utf-8", "utf-32"];
    let allEncOk = true;
    for (const enc of encs) {
      const prev = "prefix👨‍👩‍👧‍👦old🇯🇵\r\nline2𠮷tail";
      const next = "prefix👨‍👩‍👧‍👦NEW🇯🇵\r\nline2𠮷TAIL!";
      const edit = computeIncrementalContentChange(prev, next, enc);
      const applied = applyNonOverlappingTextEdits(prev, [edit], enc);
      if (applied !== next || !applied.isWellFormed()) {
        allEncOk = false;
      }
    }
    check("L-01: computeIncrementalContentChange + applyNonOverlappingTextEdits round-trip for utf-16/utf-8/utf-32", allEncOk);
  }

  // L-02: 200-step deterministic incremental vs full sync oracle
  {
    let seed = 0x68c68a1b;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const atoms = ["a", "bb", "é", "日", "😀", "𠮷", "🇯🇵", "👨‍👩‍👧‍👦", "\n", "\r\n", "\r", "  ", "foo_1"];
    const pickSafeIndex = (s: string): number => {
      if (s.length === 0) return 0;
      let idx = Math.floor(rand() * (s.length + 1));
      if (idx > 0 && idx < s.length) {
        const prev = s.charCodeAt(idx - 1);
        const curr = s.charCodeAt(idx);
        if ((prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) || (prev === 13 && curr === 10)) {
          idx--;
        }
      }
      return idx;
    };

    const applyRawRangeEdit = (
      src: string,
      edit: { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText?: string; text?: string },
      enc: LspPositionEncoding = "utf-16",
    ): string => {
      const startOff = positionToOffset(src, edit.range.start.line, edit.range.start.character, enc);
      const endOff = positionToOffset(src, edit.range.end.line, edit.range.end.character, enc);
      return src.slice(0, startOff) + (edit.newText ?? edit.text ?? "") + src.slice(endOff);
    };

    let doc = "init 😀\r\nline2 𠮷\n";
    let oracleOk = true;
    let failedStep = -1;
    for (let step = 0; step < 220; step++) {
      let next: string;
      if (step === 10) {
        next = "";
      } else if (step === 11) {
        next = "x";
      } else if (step === 25) {
        next = doc.replace(/\r\n/g, "\n");
      } else if (step === 26) {
        next = doc.replace(/\r?\n/g, "\r\n");
      } else if (step === 40) {
        next = doc.replace(/\r\n|\n/g, "\r");
      } else {
        const a = pickSafeIndex(doc);
        const b = pickSafeIndex(doc);
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        const insertCount = Math.floor(rand() * 4);
        let ins = "";
        for (let k = 0; k < insertCount; k++) {
          ins += atoms[Math.floor(rand() * atoms.length)];
        }
        next = doc.slice(0, lo) + ins + doc.slice(hi);
      }

      const enc: LspPositionEncoding = step % 3 === 0 ? "utf-16" : step % 3 === 1 ? "utf-8" : "utf-32";
      const incEdit = computeIncrementalContentChange(doc, next, enc);
      const replayed = applyRawRangeEdit(doc, incEdit, enc);
      if (replayed !== next || !replayed.isWellFormed()) {
        oracleOk = false;
        failedStep = step;
        break;
      }
      doc = next;
    }
    check("L-02: 220-step incremental vs reference buffer oracle converges across utf-16/utf-8/utf-32 and EOL/surrogate transitions", oracleOk, `failedStep=${failedStep}`);

    // Full-sync (syncKind=1) vs Incremental-sync (syncKind=2) wire replay convergence
    const syncDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lsp-l02-oracle-")));
    try {
      const f = path.join(syncDir, "oracle.ts");
      const { client: fullClient, writtenFrames: fullFrames } = makeMockRuntimeClient({ rootDir: syncDir, syncKind: 1 });
      const { client: incClient, writtenFrames: incFrames } = makeMockRuntimeClient({ rootDir: syncDir, syncKind: 2 });
      const sequence = [
        "const a = '😀';\n",
        "const a = '😀🇯🇵';\nconst b = 2;\n",
        "",
        "const c = '👨‍👩‍👧‍👦';\r\nconst d = '𠮷';\r\n",
        "const c = '👨‍👩‍👧‍👦';\nconst d = 'ok';\n",
      ];
      for (const body of sequence) {
        fs.writeFileSync(f, body);
        await syncDocument(fullClient, f);
        await syncDocument(incClient, f);
      }
      const replayFrames = (frames: any[]): string => {
        let buf = "";
        for (const m of frames) {
          if (m.method === "textDocument/didOpen") buf = m.params.textDocument.text;
          else if (m.method === "textDocument/didChange") {
            for (const ch of m.params.contentChanges) {
              buf = ch.range ? applyRawRangeEdit(buf, ch, "utf-16") : ch.text;
            }
          }
        }
        return buf;
      };
      const fullFinal = replayFrames(fullFrames);
      const incFinal = replayFrames(incFrames);
      const expectedFinal = sequence[sequence.length - 1];
      check(
        "L-02: syncKind=1 full sync and syncKind=2 incremental sync replay to exact disk content",
        fullFinal === expectedFinal && incFinal === expectedFinal,
        `full=${JSON.stringify(fullFinal)}, inc=${JSON.stringify(incFinal)}`,
      );
    } finally {
      fs.rmSync(syncDir, { recursive: true, force: true });
    }
  }

  // L-03: Concurrent syncDocument + stale publishDiagnostics guard + instant push-wait + AbortSignal + LRU diagnostics cleanup
  {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lsp-l03-")));
    const fakeScript = path.join(dir, "fake-l03.mjs");
    const targetFile = path.join(dir, "conc.ts");
    const prevOverride = process.env.PI_L03_LSP_COMMAND;
    const prevWait = process.env.PI_LSP_DIAG_WAIT_MS;
    try {
      fs.writeFileSync(targetFile, "export const v = 1;\n");
      const { client, stdin, writtenFrames } = makeMockRuntimeClient({ rootDir: dir, syncKind: 2 });
      const origWrite = stdin.write;
      stdin.write = (buf: Buffer, cb?: (err?: Error | null) => void) => {
        const ok = origWrite(buf, undefined);
        const t = setTimeout(() => cb?.(null), 15);
        t.unref?.();
        return ok;
      };

      const p1 = syncDocument(client, targetFile);
      await new Promise((r) => setTimeout(r, 3));
      fs.writeFileSync(targetFile, "export const v = 2;\n");
      const p2 = syncDocument(client, targetFile);
      await new Promise((r) => setTimeout(r, 3));
      fs.writeFileSync(targetFile, "export const v = 3;\n");
      const p3 = syncDocument(client, targetFile);
      await Promise.all([p1, p2, p3]);

      const didOpens = writtenFrames.filter((m) => m.method === "textDocument/didOpen");
      const didChangeVers = writtenFrames
        .filter((m) => m.method === "textDocument/didChange")
        .map((m) => m.params?.textDocument?.version);
      let monotonic = didOpens.length === 1 && didChangeVers.length >= 1;
      for (let i = 0; i < didChangeVers.length; i++) {
        if (didChangeVers[i] !== i + 2) monotonic = false;
      }
      check(
        "L-03: concurrent syncDocument serializes per-URI with single didOpen and monotonic versions",
        monotonic,
        `opens=${didOpens.length}, changeVers=${didChangeVers.join(",")}`,
      );

      // Instant push-wait when unchanged or lastDiagVersion >= openedVersion, and AbortSignal cancellation
      process.env.PI_LSP_DIAG_WAIT_MS = "2000";
      const uri = canonicalizeFileUri(targetFile);
      const { client: pushClient } = makeMockRuntimeClient({ rootDir: dir });
      pushClient.openedVersions.set(uri, 2);
      pushClient.lastDiagVersion = new Map([[uri, 2]]);
      pushClient.diagnostics.set(uri, [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message: "ready" }]);
      const t0 = Date.now();
      const instantByVer = await fetchDiagnostics(pushClient, uri);
      const dtVer = Date.now() - t0;

      pushClient.lastDiagVersion.clear();
      pushClient.lastSyncChanged = new Map([[uri, false]]);
      const t1 = Date.now();
      await fetchDiagnostics(pushClient, uri);
      const dtUnchanged = Date.now() - t1;

      pushClient.lastSyncChanged.set(uri, true);
      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(), 30);
      abortTimer.unref?.();
      const t2 = Date.now();
      let pushAborted = false;
      try {
        await fetchDiagnostics(pushClient, uri, ac.signal);
      } catch (e) {
        pushAborted = String((e as Error).message).includes("aborted");
      }
      const dtAbort = Date.now() - t2;
      check(
        "L-03: waitForPushDiagnostics returns immediately when satisfied/unchanged and honors AbortSignal",
        instantByVer[0]?.message === "ready" && dtVer < 200 && dtUnchanged < 200 && pushAborted && dtAbort < 500,
        `dtVer=${dtVer}ms, dtUnchanged=${dtUnchanged}ms, aborted=${pushAborted}, dtAbort=${dtAbort}ms`,
      );

      // LRU eviction clears diagnostics/lastDiagVersion/lastSyncChanged for evicted URI
      const { client: lruClient } = makeMockRuntimeClient({ rootDir: dir });
      const firstDoc = path.join(dir, "evict-0.ts");
      fs.writeFileSync(firstDoc, "export const x = 0;\n");
      const firstUri = await syncDocument(lruClient, firstDoc);
      lruClient.diagnostics.set(firstUri, [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message: "old" }]);
      lruClient.lastDiagVersion = new Map([[firstUri, 1]]);
      for (let i = 1; i <= MAX_OPEN_DOCS; i++) {
        const fp = path.join(dir, `evict-${i}.ts`);
        fs.writeFileSync(fp, `export const x = ${i};\n`);
        await syncDocument(lruClient, fp);
      }
      check(
        "L-03: LRU eviction clears diagnostics, lastDiagVersion, and lastSyncChanged for evicted URI",
        !lruClient.openedVersions.has(firstUri) &&
          !lruClient.diagnostics.has(firstUri) &&
          !lruClient.lastDiagVersion.has(firstUri) &&
          !lruClient.lastSyncChanged?.has(firstUri),
      );

      // Real fake-LSP stale publishDiagnostics guard (docVer < currentVer ignored)
      fs.writeFileSync(
        fakeScript,
        `
let buf = Buffer.alloc(0);
const send = (obj) => {
  const b = JSON.stringify(obj);
  process.stdout.write("Content-Length: " + Buffer.byteLength(b) + "\\r\\n\\r\\n" + b);
};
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
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1 } } });
    } else if (msg.method === "textDocument/didChange") {
      const u = msg.params.textDocument.uri;
      const v = msg.params.textDocument.version;
      // Emit stale v1 first, then fresh current version
      send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: u, version: 1, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message: "STALE_V1" }] } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: u, version: v, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message: "FRESH_V" + v }] } });
      }, 20);
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`,
      );
      process.env.PI_L03_LSP_COMMAND = `${process.execPath} ${fakeScript}`;
      const state = makeState();
      const serverCfg = { command: "missing", fileTypes: [".ts"] };
      const liveClient = await ensureClient(state, "l03", serverCfg, dir);
      const staleFile = path.join(dir, "stale.ts");
      fs.writeFileSync(staleFile, "export const a = 1;\n");
      const staleUri = await syncDocument(liveClient, staleFile);
      fs.writeFileSync(staleFile, "export const a = 2;\n");
      await syncDocument(liveClient, staleFile); // version 2
      const gotDiags = await fetchDiagnostics(liveClient, staleUri);
      check(
        "L-03: stale publishDiagnostics (version < openedVersion) is ignored and does not wake waiter early",
        gotDiags.length === 1 && gotDiags[0]?.message === "FRESH_V2",
        JSON.stringify(gotDiags),
      );
      shutdownAll(state);
    } finally {
      if (prevOverride === undefined) delete process.env.PI_L03_LSP_COMMAND;
      else process.env.PI_L03_LSP_COMMAND = prevOverride;
      if (prevWait === undefined) delete process.env.PI_LSP_DIAG_WAIT_MS;
      else process.env.PI_LSP_DIAG_WAIT_MS = prevWait;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // L-04: uriToFilePath remote-host / %2f / %5c / %00 rejection + dangling intermediate symlink + stale rename version + non-file URI
  {
    check("L-04: uriToFilePath accepts file://localhost/tmp/a.ts", uriToFilePath("file://localhost/tmp/a.ts") === "/tmp/a.ts");
    const badUris = [
      "file://evil.example/etc/passwd",
      "file://127.0.0.1/etc/passwd",
      "file:///ws/a%2fb.ts",
      "file:///ws/a%2Fb.ts",
      "file:///ws/a%5cb.ts",
      "file:///ws/a%5Cb.ts",
      "file:///ws/a%00b.ts",
      "file:///ws/a\0b.ts",
      "/ws/raw\0nul.ts",
    ];
    let allBadRejected = true;
    const escaped: string[] = [];
    for (const u of badUris) {
      try {
        uriToFilePath(u);
        allBadRejected = false;
        escaped.push(u);
      } catch {
        // Expected rejection
      }
    }
    check("L-04: uriToFilePath rejects remote hosts, %2f/%5c/%00, and NUL bytes", allBadRejected, escaped.join(", "));

    // Dangling intermediate symlink confinement (CVE-2026-137935) + stale rename version + non-file URI
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lsp-l04-")));
    const ws = path.join(base, "ws");
    const outside = path.join(base, "outside");
    fs.mkdirSync(ws);
    fs.mkdirSync(outside);
    try {
      const danglingDir = path.join(ws, "dangling-dir");
      fs.symlinkSync(path.join(outside, "nonexistent-target"), danglingDir);
      let danglingMsg = "";
      try {
        validateWorkspaceWriteTargets(ws, [path.join(danglingDir, "child.ts")]);
      } catch (e) {
        danglingMsg = String((e as Error).message);
      }
      check(
        "L-04: validateWorkspaceWriteTargets rejects dangling intermediate symlink escape",
        danglingMsg.includes("dangling symlink") || danglingMsg.includes("workspace confinement"),
        danglingMsg,
      );

      // Stale rename version + non-file URI in WorkspaceEdit
      const srcFile = path.join(ws, "ren.ts");
      fs.writeFileSync(srcFile, "const foo = 1;\n");
      const { client, proc } = makeMockRuntimeClient({ rootDir: ws });
      let renameMode: "staleVer" | "nonFileUri" = "staleVer";
      const origWrite = proc.stdin.write;
      proc.stdin.write = (buf: Buffer, cb?: (err?: Error | null) => void) => {
        const msgs = new LspMessageParser().push(buf) as any[];
        const ok = origWrite(buf, cb);
        for (const m of msgs) {
          if (m.method === "textDocument/rename" && client.pending.has(m.id)) {
            const p = client.pending.get(m.id)!;
            client.pending.delete(m.id);
            if (renameMode === "staleVer") {
              p.resolve({
                documentChanges: [
                  {
                    textDocument: { uri: canonicalizeFileUri(srcFile), version: 99 },
                    edits: [{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } }, newText: "bar" }],
                  },
                ],
              });
            } else {
              p.resolve({
                changes: {
                  "untitled:buffer-1": [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "x" }],
                },
              });
            }
          }
        }
        return ok;
      };
      const state = makeState({
        config: { idleTimeoutMs: 300_000, servers: { ts: { command: "sh", fileTypes: [".ts"] } } },
      });
      client.key = `ts::${ws}`;
      state.clients.set(client.key, client);

      const staleRes = await executeLspTool(state, { action: "rename", file: srcFile, line: 1, character: 7, query: "bar", apply: true }, { cwd: ws });
      renameMode = "nonFileUri";
      const nonFileRes = await executeLspTool(state, { action: "rename", file: srcFile, line: 1, character: 7, query: "bar", apply: true }, { cwd: ws });
      check(
        "L-04: executeLspTool rename rejects stale document version and non-file URIs without modifying disk",
        Boolean(staleRes.isError) &&
          staleRes.content[0]?.text.includes("stale") &&
          Boolean(nonFileRes.isError) &&
          nonFileRes.content[0]?.text.includes("non-file URI") &&
          fs.readFileSync(srcFile, "utf-8") === "const foo = 1;\n",
        `stale=${staleRes.content[0]?.text}, nonFile=${nonFileRes.content[0]?.text}`,
      );
      shutdownAll(state);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }

  // L-05: Framing hardening — LspParserOptions, proto-pollution, bare-CR/LF smuggling, primitives, encodeLspMessage caps
  {
    const malformedCallbacks: Array<{ msg: string; raw: string }> = [];
    const parserOpts: LspParserOptions = {
      onMalformedJson: (err, rawBody) => {
        malformedCallbacks.push({ msg: err.message, raw: rawBody });
      },
    };
    const p = new LspMessageParser(MAX_LSP_FRAME_BYTES, parserOpts);

    // Proto-pollution stripped by sanitizeJsonReviver
    const protoBody = '{"jsonrpc":"2.0","id":1,"__proto__":{"pwned":1},"constructor":{"bad":2},"result":{"ok":true,"prototype":{"bad":3}}}';
    const protoMsgs = p.push(Buffer.from(`Content-Length: ${Buffer.byteLength(protoBody)}\r\n\r\n${protoBody}`, "utf-8"));
    const protoObj = protoMsgs[0] as Record<string, any>;
    check(
      "L-05: LspMessageParser strips __proto__/constructor/prototype keys via reviver",
      protoMsgs.length === 1 &&
        !("pwned" in ({} as Record<string, unknown>)) &&
        !Object.hasOwn(protoObj, "__proto__") &&
        !Object.hasOwn(protoObj, "constructor") &&
        !Object.hasOwn(protoObj.result, "prototype") &&
        protoObj.result?.ok === true,
    );

    // Non-object JSON primitives dropped cleanly
    const primStream = Buffer.concat([
      encodeLspMessage(null),
      encodeLspMessage(123),
      encodeLspMessage("str"),
      encodeLspMessage([1, 2, 3]),
      encodeLspMessage(true),
      encodeLspMessage({ jsonrpc: "2.0", id: 9, result: "obj" }),
    ]);
    const primMsgs = p.push(primStream);
    check(
      "L-05: LspMessageParser drops non-object JSON primitives and emits object frames",
      primMsgs.length === 1 && (primMsgs[0] as any).id === 9,
    );

    // Malformed JSON + fatal UTF-8 bytes increment malformedFrameCount & invoke onMalformedJson
    p.push(Buffer.from("Content-Length: 5\r\n\r\n{bad}", "ascii"));
    const invalidUtf8 = Buffer.concat([Buffer.from("Content-Length: 2\r\n\r\n", "ascii"), Buffer.from([0xff, 0xfe])]);
    p.push(invalidUtf8);
    check(
      "L-05: LspMessageParser counts malformed JSON & invalid UTF-8 and invokes onMalformedJson callback",
      p.malformedFrameCount === 2 && malformedCallbacks.length === 2 && malformedCallbacks[0]?.raw === "{bad}",
      `count=${p.malformedFrameCount}, cbs=${malformedCallbacks.length}`,
    );

    // Bare-LF and bare-CR smuggling inside header lines throws & resets
    let bareLfThrew = false;
    try {
      p.push(Buffer.from("X-Foo: 1\nContent-Length: 2\r\n\r\n{}", "ascii"));
    } catch {
      bareLfThrew = true;
    }
    let bareCrThrew = false;
    try {
      p.push(Buffer.from("X-Foo: 1\rContent-Length: 2\r\n\r\n{}", "ascii"));
    } catch {
      bareCrThrew = true;
    }

    // Content-Length edge cases: +2, 9007199254740993, 1e5, multi-chunk >16 KiB header, 4-chunk split \r|\n|\r|\n
    let edgeBadAllThrew = true;
    for (const v of ["+2", "9007199254740993", "1e5"]) {
      let threw = false;
      try {
        p.push(Buffer.from(`Content-Length: ${v}\r\n\r\n{}`, "ascii"));
      } catch {
        threw = true;
      }
      if (!threw) edgeBadAllThrew = false;
    }
    let multiOverThrew = false;
    try {
      for (let i = 0; i < 17; i++) p.push(Buffer.alloc(1024, 0x61));
    } catch {
      multiOverThrew = true;
    }
    const split4 = [
      Buffer.from("Content-Length: 2", "ascii"),
      Buffer.from("\r", "ascii"),
      Buffer.from("\n", "ascii"),
      Buffer.from("\r", "ascii"),
      Buffer.from("\n", "ascii"),
      Buffer.from("{}", "ascii"),
    ];
    const split4Out: unknown[] = [];
    for (const c of split4) split4Out.push(...p.push(c));
    check(
      "L-05: LspMessageParser rejects bare CR/LF smuggling, malformed Content-Length edges, >16KiB multi-chunk header, and handles 4-chunk CRLFCRLF split",
      bareLfThrew && bareCrThrew && edgeBadAllThrew && multiOverThrew && split4Out.length === 1,
      `lf=${bareLfThrew}, cr=${bareCrThrew}, edge=${edgeBadAllThrew}, over=${multiOverThrew}, split4=${split4Out.length}`,
    );

    // encodeLspMessage guards undefined & >MAX_LSP_FRAME_BYTES
    let undefThrew = false;
    try {
      encodeLspMessage(undefined);
    } catch {
      undefThrew = true;
    }
    let overCapThrew = false;
    try {
      encodeLspMessage("a".repeat(MAX_LSP_FRAME_BYTES + 10));
    } catch {
      overCapThrew = true;
    }
    check(
      "L-05: encodeLspMessage rejects non-serializable undefined and payloads > MAX_LSP_FRAME_BYTES",
      undefThrew && overCapThrew,
    );
  }

  // L-06: Server-to-client requests, buildWorkspaceConfigurationResult, git commit guard bypasses, guessLanguageId,
  //       resolveServerCommandOverride, bounded root walk, deep symbol tree, NaN/Infinity coords, split-UTF-8 stderr
  {
    const cfgOut = buildWorkspaceConfigurationResult(
      [{ section: "gopls.analyses" }, { section: "" }, { section: "missing.key" }, { section: "__proto__" }],
      { gopls: { analyses: { shadow: true } }, top: 1 },
    );
    check(
      "L-06: buildWorkspaceConfigurationResult resolves nested sections, empty section, missing keys, and blocks __proto__",
      (cfgOut[0] as any)?.shadow === true &&
        (cfgOut[1] as any)?.top === 1 &&
        cfgOut[2] === null &&
        cfgOut[3] === null &&
        buildWorkspaceConfigurationResult("not-array" as any, {}).length === 0,
      JSON.stringify(cfgOut),
    );

    // Git commit/push guard bypass vectors
    const mustBlockGit = [
      "git -C repo commit -m 'msg'",
      "git --no-pager push origin main",
      "git -c user.name=bot commit --amend",
      "/usr/bin/git push",
      "env git commit -m ok",
      "FOO=1 env -u BAR /usr/bin/git -C /tmp push",
    ];
    const mustAllowGit = ["git -C repo status", "git --no-pager diff", "echo 'git commit'", "git log --grep=commit"];
    check(
      "L-06: isGitCommitOrPushCommand catches flag/path/env bypasses without false positives",
      mustBlockGit.every((c) => isGitCommitOrPushCommand(c)) && mustAllowGit.every((c) => !isGitCommitOrPushCommand(c)),
    );

    // guessLanguageId additions
    check(
      "L-06: guessLanguageId maps .mts/.cts/.mjs/.cjs/.cxx/.hxx/.pyi and go.mod/go.work",
      guessLanguageId("a.mts") === "typescript" &&
        guessLanguageId("b.cts") === "typescript" &&
        guessLanguageId("c.mjs") === "javascript" &&
        guessLanguageId("d.cjs") === "javascript" &&
        guessLanguageId("e.cxx") === "cpp" &&
        guessLanguageId("f.hxx") === "cpp" &&
        guessLanguageId("g.pyi") === "python" &&
        guessLanguageId("/repo/go.mod") === "go.mod" &&
        guessLanguageId("/repo/go.work") === "go.work",
    );

    // resolveServerCommandOverride quote-aware arg split & NUL rejection
    const quotedOv = resolveServerCommandOverride("custom", {
      PI_CUSTOM_LSP_COMMAND: '"/opt/my lsp/bin" --config "a b" \'c d\'',
    });
    let nulOvThrew = false;
    try {
      resolveServerCommandOverride("custom", { PI_CUSTOM_LSP_COMMAND: "lsp\0evil" });
    } catch {
      nulOvThrew = true;
    }
    check(
      "L-06: resolveServerCommandOverride performs quote-aware split and rejects NUL bytes",
      quotedOv?.command === "/opt/my lsp/bin" &&
        quotedOv.args[0] === "--config" &&
        quotedOv.args[1] === "a b" &&
        quotedOv.args[2] === "c d" &&
        nulOvThrew,
    );

    // Bounded root walk: does not climb past absCwd when file is inside absCwd, and ignores os.tmpdir()
    const rootBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lsp-l06-root-")));
    try {
      fs.writeFileSync(path.join(rootBase, "go.mod"), "module parent\n");
      const subCwd = path.join(rootBase, "sub");
      const pkgDir = path.join(subCwd, "pkg");
      fs.mkdirSync(pkgDir, { recursive: true });
      const goFile = path.join(pkgDir, "x.go");
      fs.writeFileSync(goFile, "package pkg\n");
      const boundedMatch = matchLspServerForFile(
        { servers: { gopls: { command: "gopls", fileTypes: [".go"], rootMarkers: ["go.mod"] } } },
        goFile,
        subCwd,
      );
      check(
        "L-06: matchLspServerForFile stops upward rootMarkers walk at absCwd",
        boundedMatch?.rootDir === subCwd,
        `rootDir=${boundedMatch?.rootDir}, expected=${subCwd}`,
      );
    } finally {
      fs.rmSync(rootBase, { recursive: true, force: true });
    }

    // Deep symbol tree (>32 levels) bounded cleanly
    let deepSym: any = { name: "leaf", kind: 12, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } };
    for (let d = 50; d >= 0; d--) {
      deepSym = {
        name: `lvl${d}`,
        kind: 5,
        range: { start: { line: d, character: 0 }, end: { line: d, character: 1 } },
        children: [deepSym],
      };
    }
    const deepOut = formatSymbolsOutput([deepSym]);
    check(
      "L-06: formatSymbolsOutput caps recursion depth at 32 without stack overflow",
      deepOut.includes("lvl0") && deepOut.includes("lvl32") && !deepOut.includes("lvl40") && !deepOut.includes("leaf"),
    );

    // Split-UTF-8 multibyte stderr chunks decoded cleanly
    const { client: stderrClient } = makeMockRuntimeClient();
    const emojiLine = Buffer.from("err 😀 ok\n", "utf-8");
    const splitAt = emojiLine.indexOf(0xf0) + 2;
    appendStderrChunk(stderrClient, emojiLine.subarray(0, splitAt));
    appendStderrChunk(stderrClient, emojiLine.subarray(splitAt));
    check(
      "L-06: appendStderrChunk reassembles split UTF-8 multibyte sequences across chunks",
      stderrClient.stderrLines.length === 1 && stderrClient.stderrLines[0] === "err 😀 ok" && !stderrClient.stderrLines[0].includes("\uFFFD"),
      JSON.stringify(stderrClient.stderrLines),
    );

    // NaN / Infinity / negative / fractional coordinates sanitized in executeLspTool
    const coordDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lsp-l06-coord-")));
    try {
      const f = path.join(coordDir, "c.ts");
      fs.writeFileSync(f, "export const z = 1;\n");
      const { client: cClient, proc: cProc } = makeMockRuntimeClient({ rootDir: coordDir });
      const seenPositions: Array<{ line: unknown; character: unknown }> = [];
      const origWrite = cProc.stdin.write;
      cProc.stdin.write = (buf: Buffer, cb?: (err?: Error | null) => void) => {
        const msgs = new LspMessageParser().push(buf) as any[];
        const ok = origWrite(buf, cb);
        for (const m of msgs) {
          if (m.method === "textDocument/hover" && cClient.pending.has(m.id)) {
            seenPositions.push(m.params?.position);
            const p = cClient.pending.get(m.id)!;
            cClient.pending.delete(m.id);
            p.resolve({ contents: "const z: number" });
          }
        }
        return ok;
      };
      const cState = makeState({ config: { idleTimeoutMs: 300_000, servers: { ts: { command: "sh", fileTypes: [".ts"] } } } });
      cClient.key = `ts::${coordDir}`;
      cState.clients.set(cClient.key, cClient);
      await executeLspTool(cState, { action: "hover", file: f, line: Number.NaN, character: Infinity }, { cwd: coordDir });
      await executeLspTool(cState, { action: "hover", file: f, line: -5, character: 2.7 }, { cwd: coordDir });
      check(
        "L-06: executeLspTool sanitizes NaN, Infinity, negative, and fractional coordinates",
        seenPositions.length === 2 &&
          seenPositions[0].line === 0 &&
          seenPositions[0].character === 0 &&
          seenPositions[1].line === 0 &&
          seenPositions[1].character === 1,
        JSON.stringify(seenPositions),
      );
      shutdownAll(cState);
    } finally {
      fs.rmSync(coordDir, { recursive: true, force: true });
    }

    // Fake-LSP server-to-client requests (workspace/configuration, window/workDoneProgress/create, client/registerCapability, workspace/applyEdit, unknown -32601) + positionEncoding negotiation
    const s2cDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lsp-l06-s2c-")));
    const s2cLog = path.join(s2cDir, "replies.jsonl");
    const s2cScript = path.join(s2cDir, "fake-s2c.mjs");
    const prevS2c = process.env.PI_S2CLSP_LSP_COMMAND;
    try {
      fs.writeFileSync(
        s2cScript,
        `
import * as fs from "node:fs";
const logPath = process.argv[2];
let buf = Buffer.alloc(0);
const send = (obj) => {
  const b = JSON.stringify(obj);
  process.stdout.write("Content-Length: " + Buffer.byteLength(b) + "\\r\\n\\r\\n" + b);
};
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
      fs.appendFileSync(logPath, JSON.stringify({ kind: "init", encodings: msg.params?.capabilities?.general?.positionEncodings, folders: msg.params?.workspaceFolders }) + "\\n");
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 2, positionEncoding: "utf-8" } } });
    } else if (msg.method === "initialized") {
      send({ jsonrpc: "2.0", id: "req-cfg", method: "workspace/configuration", params: { items: [{ section: "demo.flag" }] } });
      send({ jsonrpc: "2.0", id: "req-prog", method: "window/workDoneProgress/create", params: { token: "t1" } });
      send({ jsonrpc: "2.0", id: "req-reg", method: "client/registerCapability", params: { registrations: [] } });
      send({ jsonrpc: "2.0", id: "req-edit", method: "workspace/applyEdit", params: { edit: {} } });
      send({ jsonrpc: "2.0", id: "req-unk", method: "custom/unknownMethod", params: {} });
    } else if (msg.id && typeof msg.id === "string" && (msg.result !== undefined || msg.error !== undefined)) {
      fs.appendFileSync(logPath, JSON.stringify({ kind: "reply", id: msg.id, result: msg.result, error: msg.error }) + "\\n");
    } else if (msg.method === "textDocument/hover") {
      send({ jsonrpc: "2.0", id: msg.id, result: { contents: "ok" } });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`,
      );
      process.env.PI_S2CLSP_LSP_COMMAND = `${process.execPath} ${s2cScript} ${s2cLog}`;
      const state = makeState();
      const serverCfg = { command: "missing", fileTypes: [".ts"], settings: { demo: { flag: "enabled" } } };
      const liveClient = await ensureClient(state, "s2clsp", serverCfg, s2cDir);
      // Wait briefly for server-to-client replies to flush
      await sendRequest(liveClient, "textDocument/hover", { textDocument: { uri: canonicalizeFileUri(path.join(s2cDir, "a.ts")) }, position: { line: 0, character: 0 } }, 5000);
      await new Promise((r) => setTimeout(r, 80));
      const records = fs
        .readFileSync(s2cLog, "utf-8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const initRec = records.find((r) => r.kind === "init");
      const byId = new Map(records.filter((r) => r.kind === "reply").map((r) => [r.id, r]));
      check(
        "L-06: fake-LSP negotiates positionEncoding & workspaceFolders and replies to server-to-client requests",
        liveClient.positionEncoding === "utf-8" &&
          Array.isArray(initRec?.encodings) &&
          initRec.encodings.includes("utf-16") &&
          Array.isArray(initRec?.folders) &&
          initRec.folders.length === 1 &&
          byId.get("req-cfg")?.result?.[0] === "enabled" &&
          byId.get("req-prog")?.result === null &&
          byId.get("req-reg")?.result === null &&
          byId.get("req-edit")?.result?.applied === false &&
          byId.get("req-unk")?.error?.code === -32601,
        JSON.stringify({ posEnc: liveClient.positionEncoding, replies: Object.fromEntries(byId) }),
      );
      shutdownAll(state);
    } finally {
      if (prevS2c === undefined) delete process.env.PI_S2CLSP_LSP_COMMAND;
      else process.env.PI_S2CLSP_LSP_COMMAND = prevS2c;
      fs.rmSync(s2cDir, { recursive: true, force: true });
    }
  }

  // L-07: Code-grounded Grill pre-resolution (executeLspTool + read-only buildAdaptiveInterviewTree)
  {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lsp-l07-grill-")));
    try {
      const apiFile = path.join(dir, "contract.ts");
      fs.writeFileSync(apiFile, "export function handleContract(input: string): number { return input.length; }\n");
      const { client, proc } = makeMockRuntimeClient({ rootDir: dir });
      const origWrite = proc.stdin.write;
      proc.stdin.write = (buf: Buffer, cb?: (err?: Error | null) => void) => {
        const msgs = new LspMessageParser().push(buf) as any[];
        const ok = origWrite(buf, cb);
        for (const m of msgs) {
          const p = client.pending.get(m.id);
          if (!p) continue;
          if (m.method === "textDocument/hover") {
            client.pending.delete(m.id);
            p.resolve({ contents: { language: "ts", value: "function handleContract(input: string): number" } });
          } else if (m.method === "textDocument/references") {
            client.pending.delete(m.id);
            p.resolve([
              { uri: canonicalizeFileUri(apiFile), range: { start: { line: 0, character: 16 }, end: { line: 0, character: 30 } } },
              { uri: canonicalizeFileUri(path.join(dir, "caller1.ts")), range: { start: { line: 4, character: 2 }, end: { line: 4, character: 16 } } },
              { uri: canonicalizeFileUri(path.join(dir, "caller2.ts")), range: { start: { line: 8, character: 4 }, end: { line: 8, character: 18 } } },
            ]);
          }
        }
        return ok;
      };
      const state = makeState({ config: { idleTimeoutMs: 300_000, servers: { ts: { command: "sh", fileTypes: [".ts"] } } } });
      client.key = `ts::${dir}`;
      state.clients.set(client.key, client);

      const hoverRes = await executeLspTool(state, { action: "hover", file: apiFile, line: 1, character: 17 }, { cwd: dir });
      const refsRes = await executeLspTool(state, { action: "references", file: apiFile, line: 1, character: 17 }, { cwd: dir });
      const callerLines = refsRes.content[0].text.split("\n").filter(Boolean);

      const goal = "Refactor handleContract API signature and contract verification";
      const baseTree = buildAdaptiveInterviewTree(goal, []);
      const lspFacts: PreResolvedFact[] = [
        {
          slot: "api contract breaking",
          value: "Versioned Breaking Cutover",
          source: `code-lsp:hover+references(${callerLines.length})`,
          confidence: 0.95,
        },
        {
          slot: "verify contract_test",
          value: "Backward-Compat Golden Matrix + Schema Validation Tests",
          source: "code-lsp:diagnostics(clean)",
          confidence: 0.95,
        },
      ];
      const groundedTree = buildAdaptiveInterviewTree(goal, lspFacts);

      // Type-1 at 0.90 stays unpruned (< 0.95), while Type-2 at 0.90 is pruned (>= 0.85)
      const partialFacts: PreResolvedFact[] = [
        { slot: "api contract breaking", value: "Versioned Breaking Cutover", source: "code-lsp:partial", confidence: 0.9 },
        { slot: "verify contract_test", value: "Backward-Compat Golden Matrix + Schema Validation Tests", source: "code-lsp:partial", confidence: 0.9 },
      ];
      const partialTree = buildAdaptiveInterviewTree(goal, partialFacts);

      const baseHasApiRoot = baseTree.some((n) => n.category === "Compatibility & Contract Boundary");
      const baseHasApiVerify = baseTree.some((n) => n.category === "Contract Verification");
      const groundedPrunedRoot = !groundedTree.some((n) => n.category === "Compatibility & Contract Boundary");
      const groundedPrunedVerify = !groundedTree.some((n) => n.category === "Contract Verification");
      const promotedBreakingNode = groundedTree.find((n) => n.category === "Migration & Deprecation Contract");
      const partialKeptType1 = partialTree.some((n) => n.category === "Compatibility & Contract Boundary");
      const partialPrunedType2 = !partialTree.some((n) => n.category === "Contract Verification");

      check(
        "L-07: code-grounded LSP pre-resolution prunes verified Type-1/Type-2 slots at 0.95, promotes conditional follow-up with LSP provenance, and respects 0.95 Type-1 threshold",
        !hoverRes.isError &&
          hoverRes.content[0].text.includes("handleContract") &&
          callerLines.length === 3 &&
          baseHasApiRoot &&
          baseHasApiVerify &&
          groundedPrunedRoot &&
          groundedPrunedVerify &&
          Boolean(promotedBreakingNode?.evidenceRefs?.includes("code-lsp:hover+references(3)")) &&
          partialKeptType1 &&
          partialPrunedType2,
        JSON.stringify({
          baseCats: baseTree.map((n) => n.category),
          groundedCats: groundedTree.map((n) => n.category),
          promotedRefs: promotedBreakingNode?.evidenceRefs,
        }),
      );
      shutdownAll(state);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
})();

console.log(`lsp-core: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
