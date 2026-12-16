import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CasUndoStore,
  aliasAnnotatedPath,
  annotateFileWithHashlines,
  applyEditToContent,
  computeFileSnapshotTag,
  createHashlineState,
  executeHashlineFileEdit,
  findUniqueRebasedLine,
  lineHashTag,
  restoreHashlineUndoEntry,
  unwrapHashlinePath,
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

const state = createHashlineState();
const sample = "alpha\nbeta\ngamma";
const ann = annotateFileWithHashlines("/tmp/sample.txt", sample, state, 1);

check("annotateFileWithHashlines prepends [path#TAG]", ann.text.startsWith(`[${"/tmp/sample.txt"}#${ann.snapshotTag}]\n`));
check("annotateFileWithHashlines numbers lines with 4-hex tags", ann.text.includes(`2#${lineHashTag("beta")}|beta`));
check("unwrapHashlinePath removes [path#TAG]", unwrapHashlinePath("/tmp/sample.txt#a1b2") === "/tmp/sample.txt#a1b2");
check("unwrapHashlinePath unwraps bracketed header", unwrapHashlinePath("[/tmp/sample.txt#a1b2]") === "/tmp/sample.txt");

// Hashline replace edit
const betaTag = lineHashTag("beta");
const res = applyEditToContent(
  "/tmp/sample.txt",
  sample,
  {
    path: "/tmp/sample.txt",
    file_tag: ann.snapshotTag,
    edits: [{ anchor: `2#${betaTag}`, op: "replace", content: "BETA_UPDATED" }],
  },
  state,
);
check("hashline replace updates target line", res.changed && res.nextContent === "alpha\nBETA_UPDATED\ngamma");
check("hashline diff preview includes + line", res.diffPreview.includes("+ 2#"));

// Duplicate edit guard on unchanged file
let dupThrew = false;
try {
  applyEditToContent(
    "/tmp/sample.txt",
    res.nextContent,
    {
      path: "/tmp/sample.txt",
      file_tag: ann.snapshotTag,
      edits: [{ anchor: `2#${betaTag}`, op: "replace", content: "BETA_UPDATED" }],
    },
    state,
  );
} catch (e) {
  dupThrew = String(e).includes("E_DUPLICATE_EDIT");
}
check("E_DUPLICATE_EDIT fires on identical repeat payload", dupThrew);

// Stale snapshot guard
let staleThrew = false;
try {
  applyEditToContent(
    "/tmp/sample.txt",
    res.nextContent,
    {
      path: "/tmp/sample.txt",
      file_tag: "0000",
      edits: [{ anchor: `1#${lineHashTag("alpha")}`, op: "replace", content: "x" }],
    },
    state,
  );
} catch (e) {
  staleThrew = String(e).includes("E_STALE_SNAPSHOT");
}
check("E_STALE_SNAPSHOT fires on snapshot mismatch", staleThrew);

// Unseen line guard
const state2 = createHashlineState();
annotateFileWithHashlines("/tmp/unseen.txt", "l1\nl2\nl3", state2, 1);
state2.seenLines.get(path.resolve("/tmp/unseen.txt"))!.delete(3);
let unseenThrew = false;
try {
  applyEditToContent(
    "/tmp/unseen.txt",
    "l1\nl2\nl3",
    {
      path: "/tmp/unseen.txt",
      edits: [{ anchor: `3#${lineHashTag("l3")}`, op: "delete" }],
    },
    state2,
  );
} catch (e) {
  unseenThrew = String(e).includes("E_UNSEEN_LINE");
}
check("E_UNSEEN_LINE rejects editing unread line", unseenThrew);

// Noop loop guard (3 consecutive noops)
const state3 = createHashlineState();
const noopContent = "one\ntwo";
annotateFileWithHashlines("/tmp/noop.txt", noopContent, state3, 1);
const noopInput = {
  path: "/tmp/noop.txt",
  edits: [{ anchor: `1#${lineHashTag("one")}`, op: "replace" as const, content: "one" }],
};
const r1 = applyEditToContent("/tmp/noop.txt", noopContent, noopInput, state3);
const r2 = applyEditToContent("/tmp/noop.txt", noopContent, noopInput, state3);
check("noop 1 and 2 warn without throwing", !r1.changed && !r2.changed && r2.diffPreview.includes("2/3"));
let noopThrew = false;
try {
  applyEditToContent("/tmp/noop.txt", noopContent, noopInput, state3);
} catch (e) {
  noopThrew = String(e).includes("E_NOOP_LOOP");
}
check("E_NOOP_LOOP fires on 3rd consecutive noop", noopThrew);

// Fallback exact-text edit + dialect normalization
const fb = applyEditToContent(
  "/tmp/fb.txt",
  "hello\nworld",
  { path: "/tmp/fb.txt", oldText: "world", newText: "```ts\r\npi\r\n```" },
  createHashlineState(),
);
check("exact fallback normalizes fenced CRLF dialect", fb.changed && fb.nextContent === "hello\npi");
check("snapshot tag changes on edit", computeFileSnapshotTag("hello\nworld") !== fb.snapshotTag);

// Unique hash auto-rebase + ambiguous fail-closed rejection
{
  const rbState = createHashlineState();
  annotateFileWithHashlines("/tmp/rebase.txt", "top\ntarget_unique\nbottom", rbState, 1);
  const shifted = "inserted_1\ninserted_2\ntop\ntarget_unique\nbottom";
  const rbRes = applyEditToContent(
    "/tmp/rebase.txt",
    shifted,
    { path: "/tmp/rebase.txt", edits: [{ anchor: `2#${lineHashTag("target_unique")}`, op: "replace", content: "target_done" }] },
    rbState,
  );
  check("unique hash auto-rebases drifted line L2->L4", rbRes.changed && rbRes.nextContent.includes("target_done") && rbRes.diffPreview.includes("[rebased L2->L4]"));

  const dupLines = ["dup", "x", "dup", "y"];
  check("findUniqueRebasedLine fails closed when >=2 matches in window", findUniqueRebasedLine(dupLines, 1, lineHashTag("dup"), 10) === null);
}

// CAS undo stack
{
  const cas = new CasUndoStore(2);
  cas.push("/tmp/u.txt", "v1");
  cas.push("/tmp/u.txt", "v2");
  cas.push("/tmp/u.txt", "v3");
  check("CasUndoStore enforces maxEntries cap", cas.list().length === 2);
  check("CasUndoStore pops latest snapshot v3 then v2", cas.pop("/tmp/u.txt")?.content === "v3" && cas.pop("/tmp/u.txt")?.content === "v2");
}

// Trailing newline + CRLF preservation + empty-line replace
{
  const crlfState = createHashlineState();
  const crlfOrig = "alpha\r\nbeta\r\n";
  const crlfAnn = annotateFileWithHashlines("/tmp/crlf.txt", crlfOrig, crlfState, 1);
  check("annotateFileWithHashlines strips trailing \\r cleanly on CRLF files", !crlfAnn.text.includes("\r"));
  const crlfRes = applyEditToContent(
    "/tmp/crlf.txt",
    crlfOrig,
    { path: "/tmp/crlf.txt", edits: [{ anchor: `2#${lineHashTag("beta")}`, op: "replace", content: "BETA" }] },
    crlfState,
  );
  check("applyEditToContent preserves CRLF and trailing newline", crlfRes.nextContent === "alpha\r\nBETA\r\n");

  const emptyLineState = createHashlineState();
  const lfOrig = "a\nb\nc\n";
  annotateFileWithHashlines("/tmp/empty.txt", lfOrig, emptyLineState, 1);
  const emptyRes = applyEditToContent(
    "/tmp/empty.txt",
    lfOrig,
    { path: "/tmp/empty.txt", edits: [{ anchor: `2#${lineHashTag("b")}`, op: "replace", content: "" }] },
    emptyLineState,
  );
  check("replace with empty string preserves blank line and trailing newline", emptyRes.nextContent === "a\n\nc\n");

  // Multi-hunk atomic error reporting (reports all failing hunks without partial mutation)
  let multiErr = "";
  try {
    applyEditToContent(
      "/tmp/empty.txt",
      lfOrig,
      {
        path: "/tmp/empty.txt",
        edits: [
          { anchor: `1#${lineHashTag("a")}`, op: "replace", content: "A" },
          { anchor: "2#0000", op: "replace", content: "B" },
          { anchor: "bad-anchor", op: "replace", content: "C" },
        ],
      },
      emptyLineState,
    );
  } catch (e) {
    multiErr = String(e);
  }
  check(
    "multi-hunk atomic validation reports all failing hunks and indices",
    multiErr.includes("E_MULTI_HUNK_VALIDATION") &&
      multiErr.includes("hunk 2/3") &&
      multiErr.includes("hunk 3/3") &&
      multiErr.includes("E_HASH_MISMATCH") &&
      multiErr.includes("E_INVALID_ANCHOR"),
    multiErr,
  );
}

// noopCounts isolation across files, oversize CAS skip, seenLines pruning on shrink
{
  const iso = createHashlineState();
  const fileA = "/tmp/iso-a.txt";
  const fileB = "/tmp/iso-b.txt";
  const prefixA = path.resolve(fileA) + "\0";
  annotateFileWithHashlines(fileA, "x\ny", iso, 1);
  annotateFileWithHashlines(fileB, "p\nq", iso, 1);
  const noopA = { path: fileA, edits: [{ anchor: `1#${lineHashTag("x")}`, op: "replace" as const, content: "x" }] };
  applyEditToContent(fileA, "x\ny", noopA, iso);
  applyEditToContent(fileA, "x\ny", noopA, iso);
  const aKeys = [...iso.noopCounts.keys()].filter((k) => k.startsWith(prefixA));
  check("noopCounts keys use NUL separator", aKeys.length === 1 && iso.noopCounts.get(aKeys[0]) === 2);
  applyEditToContent(fileB, "p\nq", { path: fileB, edits: [{ anchor: `1#${lineHashTag("p")}`, op: "replace", content: "P" }] }, iso);
  check("real change on file B keeps file A noop counts", iso.noopCounts.get(aKeys[0]) === 2);
  applyEditToContent(fileA, "x\ny", { path: fileA, edits: [{ anchor: `2#${lineHashTag("y")}`, op: "replace", content: "Y" }] }, iso);
  check("real change on file A clears only A noop counts", ![...iso.noopCounts.keys()].some((k) => k.startsWith(prefixA)));

  const shrink = createHashlineState();
  const shrinkContent = "l1\nl2\nl3\nl4\nl5";
  annotateFileWithHashlines("/tmp/shrink.txt", shrinkContent, shrink, 1);
  applyEditToContent(
    "/tmp/shrink.txt",
    shrinkContent,
    { path: "/tmp/shrink.txt", edits: [{ anchor: `2#${lineHashTag("l2")}`, end_anchor: `5#${lineHashTag("l5")}`, op: "delete" }] },
    shrink,
  );
  const seenAfter = [...shrink.seenLines.get(path.resolve("/tmp/shrink.txt"))!].sort((a, b) => a - b);
  check("seenLines pruned beyond EOF after shrink", JSON.stringify(seenAfter) === "[1]", JSON.stringify(seenAfter));

  const cas = new CasUndoStore(4);
  const huge = "z".repeat(1024 * 1024 + 1);
  const digest = cas.push("/tmp/huge.txt", huge);
  check("oversize push returns digest but is skipped", typeof digest === "string" && digest.length === 16 && cas.list().length === 0);
  check("pop on skipped oversize snapshot returns null", cas.pop("/tmp/huge.txt") === null && cas.pop() === null);
  const edge = "y".repeat(1024 * 1024);
  cas.push("/tmp/edge.txt", edge);
  check("exactly 1 MiB snapshot is retained", cas.pop("/tmp/edge.txt")?.content === edge);

  const broken = new CasUndoStore(4);
  broken.push("/tmp/b.txt", "data");
  (broken as any).blobs.clear();
  check("pop with missing blob returns null instead of empty content", broken.pop("/tmp/b.txt") === null);

  for (const [label, n] of [["0", 0], ["-3", -3], ["NaN", Number.NaN]] as const) {
    const st = new CasUndoStore(n);
    st.push("/tmp/cas-a.txt", "alpha");
    st.push("/tmp/cas-b.txt", "beta");
    check(`CasUndoStore(${label}) normalizes maxEntries to a positive integer`, Number.isInteger(st.maxEntries) && st.maxEntries >= 1, String(st.maxEntries));
    check(`CasUndoStore(${label}) retains valid entries`, st.list().length === 2 && st.pop("/tmp/cas-b.txt")?.content === "beta");
  }
  check("CasUndoStore(2.9) floors maxEntries", new CasUndoStore(2.9).maxEntries === 2);

  const rebaseLines = ["a", "b", "target", "c"];
  check("findUniqueRebasedLine NaN window falls back and finds unique match", findUniqueRebasedLine(rebaseLines, 1, lineHashTag("target"), Number.NaN) === 3);
  check("findUniqueRebasedLine negative window clamps to exact-line only", findUniqueRebasedLine(rebaseLines, 1, lineHashTag("target"), -5) === null && findUniqueRebasedLine(rebaseLines, 3, lineHashTag("target"), -5) === 3);
  check("findUniqueRebasedLine NaN expectedLine fails closed", findUniqueRebasedLine(rebaseLines, Number.NaN, lineHashTag("target")) === null);
}

// Single-pass annotation + aliasAnnotatedPath parity
{
  const aliasState = createHashlineState();
  const relPath = "nested/aliased-sample.txt";
  const aliasedAbs = "/tmp/isolated-worktree/nested/aliased-sample.txt";
  const fullContent = "line_one\nline_two\nline_three";

  // Partial read of lines 1..2 via rawPath, aliased to aliasedAbs without re-hashing
  const partialAnn = annotateFileWithHashlines(relPath, "line_one\nline_two", aliasState, 1);
  aliasAnnotatedPath(aliasState, relPath, aliasedAbs);

  const fromSeen = aliasState.seenLines.get(path.resolve(relPath));
  const toSeen = aliasState.seenLines.get(aliasedAbs);
  check(
    "aliasAnnotatedPath copies seen line numbers to distinct Set on target path",
    Boolean(fromSeen && toSeen && fromSeen !== toSeen && toSeen.has(1) && toSeen.has(2) && !toSeen.has(3)),
  );

  // Equal resolved paths and missing source paths are safe no-ops
  const sameRef = aliasState.seenLines.get(aliasedAbs);
  aliasAnnotatedPath(aliasState, aliasedAbs, `[${aliasedAbs}#abcd]`);
  check("aliasAnnotatedPath is no-op when resolved paths match", aliasState.seenLines.get(aliasedAbs) === sameRef);
  aliasAnnotatedPath(aliasState, "/tmp/never-read-source.txt", "/tmp/never-read-dest.txt");
  check("aliasAnnotatedPath does not allocate Set when source path is unseen", !aliasState.seenLines.has("/tmp/never-read-dest.txt"));

  // Unread line 3 on aliased path still fails closed with E_UNSEEN_LINE
  let unseenAliased = false;
  try {
    applyEditToContent(
      aliasedAbs,
      fullContent,
      { path: aliasedAbs, edits: [{ anchor: `3#${lineHashTag("line_three")}`, op: "replace", content: "THREE" }] },
      aliasState,
    );
  } catch (e) {
    unseenAliased = String(e).includes("E_UNSEEN_LINE");
  }
  check("aliased path enforces E_UNSEEN_LINE on unread lines", unseenAliased);

  // Subsequent paginated read at offset=3 merges into existing aliased Set (including bracketed header unwrap)
  annotateFileWithHashlines(`[${relPath}#${partialAnn.snapshotTag}]`, "line_three", aliasState, 3);
  aliasAnnotatedPath(aliasState, `[${relPath}#${partialAnn.snapshotTag}]`, aliasedAbs);
  check(
    "aliasAnnotatedPath merges newly read offset lines into existing target Set",
    Boolean(toSeen && toSeen.has(1) && toSeen.has(2) && toSeen.has(3)),
  );

  // Anchor edit against aliased path now succeeds across full file
  const fullTag = computeFileSnapshotTag(fullContent);
  const aliasedEdit = applyEditToContent(
    aliasedAbs,
    fullContent,
    {
      path: aliasedAbs,
      file_tag: fullTag,
      edits: [{ anchor: `2#${lineHashTag("line_two")}`, op: "replace", content: "LINE_TWO_EDITED" }],
    },
    aliasState,
  );
  check(
    "single-pass annotation + aliasAnnotatedPath enables anchor edit on aliased path",
    aliasedEdit.changed && aliasedEdit.nextContent === "line_one\nLINE_TWO_EDITED\nline_three",
  );
}

// End-to-end hashline-edit.ts lazy registration (zero eager core/state/undo load) + read/edit/undo flow
await (async () => {
  const entryPath = path.resolve(import.meta.dir, "../hashline-edit.ts");
  const corePath = path.resolve(import.meta.dir, "./hashline-core.ts");
  const preloadPath = path.resolve(import.meta.dir, "./test-preload.ts");

  const probeScript = [
    `import ${JSON.stringify(preloadPath)};`,
    'import { createRequire } from "node:module";',
    "const req = createRequire(import.meta.url);",
    `const coreKey = req.resolve(${JSON.stringify(corePath)});`,
    `const { default: registerHashlineEdit } = await import(${JSON.stringify(entryPath)});`,
    "const afterImport = Boolean(req.cache[coreKey]);",
    "let toolResultFn: any;",
    "let editTool: any;",
    "let undoCmd: any;",
    "const notices: string[] = [];",
    "registerHashlineEdit({",
    "  on(ev: string, fn: any) { if (ev === 'tool_result') toolResultFn = fn; },",
    "  registerTool(t: any) { editTool = t; },",
    "  registerCommand(name: string, cmd: any) { if (name === 'edit-undo') undoCmd = cmd; },",
    "} as any);",
    "const afterRegister = Boolean(req.cache[coreKey]);",
    "const prep = editTool.prepareArguments({ file_path: 'a.txt', old_string: 'x', new_string: 'y' });",
    "await toolResultFn({ toolName: 'bash', isError: false, content: [{ type: 'text', text: 'ok' }] }, { cwd: '/tmp' });",
    "await toolResultFn({ toolName: 'read', isError: true, input: { path: 'a.txt' }, content: [{ type: 'text', text: 'err' }] }, { cwd: '/tmp' });",
    "await toolResultFn({ toolName: 'read', isError: false, input: { path: 'a.txt' }, content: [{ type: 'text', text: '[a.txt#1234]\\n1#abcd|hi' }] }, { cwd: '/tmp' });",
    "await undoCmd.handler('', { cwd: '/tmp', ui: { notify(m: string) { notices.push(m); } } });",
    "const afterIdleFastPaths = Boolean(req.cache[coreKey]);",
    "const readOut = await toolResultFn({ toolName: 'read', isError: false, input: { path: 'rel.txt' }, content: [{ type: 'text', text: 'hello' }] }, { cwd: '/tmp' });",
    "const afterFirstRead = Boolean(req.cache[coreKey]);",
    "console.log(JSON.stringify({ afterImport, afterRegister, afterIdleFastPaths, afterFirstRead, prepPath: prep.path, emptyNotice: notices[0], annotated: readOut?.content?.[0]?.text?.startsWith('[rel.txt#') }));",
  ].join("\n");

  const probe = Bun.spawnSync(["bun", "-e", probeScript], {
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const parsed = probe.exitCode === 0 ? JSON.parse(probe.stdout.toString("utf-8").trim()) : null;
  check(
    "hashline-edit.ts performs zero eager core/state/undo loads at import, registration, or idle fast-paths",
    probe.exitCode === 0 &&
      parsed?.afterImport === false &&
      parsed?.afterRegister === false &&
      parsed?.afterIdleFastPaths === false &&
      parsed?.afterFirstRead === true &&
      parsed?.prepPath === "a.txt" &&
      parsed?.emptyNotice === "CAS undo stack is empty." &&
      parsed?.annotated === true,
    probe.exitCode === 0 ? JSON.stringify(parsed) : probe.stderr.toString("utf-8"),
  );

  await import("./test-preload");
  const mod = await import("../hashline-edit");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hashline-e2e-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "sub"), { recursive: true });
    const absTarget = path.join(tmpDir, "sub", "target.txt");
    fs.writeFileSync(absTarget, "first\nsecond\nthird\n", "utf-8");

    let onToolResult: ((event: any, ctx: any) => Promise<any>) | undefined;
    let registeredEdit: any;
    let registeredUndo: any;
    const notifications: Array<{ msg: string; level: string }> = [];

    mod.default({
      on(ev: string, fn: any) {
        if (ev === "tool_result") onToolResult = fn;
      },
      registerTool(t: any) {
        registeredEdit = t;
      },
      registerCommand(name: string, cmd: any) {
        if (name === "edit-undo") registeredUndo = cmd;
      },
    });

    const ctx = {
      cwd: tmpDir,
      ui: {
        notify(msg: string, level: string) {
          notifications.push({ msg, level });
        },
      },
    };

    // Read via relative path in ctx.cwd !== process.cwd() (exercises single-pass annotate + aliasAnnotatedPath)
    const relRead = await onToolResult!(
      {
        toolName: "read",
        isError: false,
        input: { path: "sub/target.txt" },
        content: [{ type: "text", text: "first\nsecond\nthird\n" }],
      },
      ctx,
    );
    const annotatedText: string = relRead?.content?.[0]?.text ?? "";
    const tagMatch = /^\[sub\/target\.txt#([0-9a-f]{4})\]\n/i.exec(annotatedText);
    check("hashline-edit read hook annotates relative path in single pass", Boolean(tagMatch));

    // Read via absolute path (abs === rawPath, skips aliasAnnotatedPath cleanly)
    const absRead = await onToolResult!(
      {
        toolName: "read",
        isError: false,
        input: { path: absTarget },
        content: [{ type: "text", text: "first\nsecond\nthird\n" }],
      },
      ctx,
    );
    check("hashline-edit read hook annotates absolute path when abs === rawPath", Boolean(absRead?.content?.[0]?.text?.startsWith(`[${absTarget}#`)));

    // Edit via relative path using anchor from read hook
    const prepared = registeredEdit.prepareArguments({
      file_path: "sub/target.txt",
      file_tag: tagMatch?.[1],
      edits: [{ anchor: `2#${lineHashTag("second")}`, op: "replace", content: "SECOND_UPDATED" }],
    });
    const editRes = await registeredEdit.execute("call-1", prepared, undefined, undefined, ctx);
    check(
      "hashline-edit execute applies anchored edit against aliased path on disk",
      !editRes.isError &&
        editRes.details?.changed === true &&
        fs.readFileSync(absTarget, "utf-8") === "first\nSECOND_UPDATED\nthird\n",
      JSON.stringify(editRes),
    );

    // Undo restores original file content via CAS snapshot store
    await registeredUndo.handler("sub/target.txt", ctx);
    check(
      "hashline-edit /edit-undo restores prior snapshot content on disk",
      fs.readFileSync(absTarget, "utf-8") === "first\nsecond\nthird\n" &&
        notifications.some((n) => n.msg.includes("Restored") && n.msg.includes("(0 remaining)")),
      JSON.stringify(notifications),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})();

// CR-trailing lineHashTag parity & format
{
  check("lineHashTag strips single trailing CR identically", lineHashTag("abc\r") === lineHashTag("abc"));
  check("lineHashTag handles lone CR as empty line", lineHashTag("\r") === lineHashTag(""));
  check("lineHashTag handles empty string", /^[0-9a-f]{4}$/.test(lineHashTag("")));
  check("lineHashTag strips only one trailing CR", lineHashTag("a\r\r") !== lineHashTag("a\r") && lineHashTag("a\r") === lineHashTag("a"));
  check("lineHashTag preserves internal CR", lineHashTag("a\rb") !== lineHashTag("ab"));
}

// I/O hardening: symlink/FIFO/dir/ENOENT rejection, mode preservation, atomic write, and undo restore
{
  const ioDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hashline-io-"));
  const prevUmask = process.umask(0o027);
  try {
    const ioState = createHashlineState();
    const ioUndo = new CasUndoStore(8);
    const getSt = () => ioState;
    const getUndo = () => ioUndo;

    // 1. Regular file with custom mode 0o640 preserves mode and leaves no temp file
    const modeFile = path.join(ioDir, "secret.txt");
    fs.writeFileSync(modeFile, "line1\nline2\n", { encoding: "utf-8", mode: 0o640 });
    fs.chmodSync(modeFile, 0o640);
    annotateFileWithHashlines(modeFile, "line1\nline2\n", ioState, 1);
    const editOk = executeHashlineFileEdit(
      { path: modeFile, edits: [{ anchor: `2#${lineHashTag("line2")}`, op: "replace", content: "LINE2" }] },
      ioDir,
      getSt,
      getUndo,
    );
    const statAfter = fs.statSync(modeFile);
    const leftoverTemps = fs.readdirSync(ioDir).filter((f) => f.includes(".tmp."));
    check(
      "executeHashlineFileEdit preserves 0o640 mode via fchmodSync and leaves no temp files",
      !editOk.isError &&
        editOk.details.changed === true &&
        (statAfter.mode & 0o777) === 0o640 &&
        fs.readFileSync(modeFile, "utf-8") === "line1\nLINE2\n" &&
        leftoverTemps.length === 0,
      `mode=${(statAfter.mode & 0o777).toString(8)} temps=${leftoverTemps.join(",")}`,
    );

    // 2. Missing file returns ENOENT cleanly (no throw)
    const missingRes = executeHashlineFileEdit(
      { path: "does-not-exist.txt", oldText: "a", newText: "b" },
      ioDir,
      getSt,
      getUndo,
    );
    check(
      "executeHashlineFileEdit returns isError for missing file",
      missingRes.isError === true &&
        missingRes.details.changed === false &&
        missingRes.content[0].text.includes("File not found:"),
      JSON.stringify(missingRes),
    );

    // 3. Symlink (live and dangling) rejected via O_NOFOLLOW (ELOOP)
    const liveSym = path.join(ioDir, "live-link.txt");
    fs.symlinkSync(modeFile, liveSym);
    const liveSymRes = executeHashlineFileEdit(
      { path: liveSym, oldText: "line1", newText: "LINE1" },
      ioDir,
      getSt,
      getUndo,
    );
    check(
      "executeHashlineFileEdit rejects live symlink via O_NOFOLLOW without modifying target",
      liveSymRes.isError === true &&
        liveSymRes.details.changed === false &&
        liveSymRes.content[0].text.includes("Not a regular file:") &&
        fs.readFileSync(modeFile, "utf-8") === "line1\nLINE2\n",
      JSON.stringify(liveSymRes),
    );

    const danglingSym = path.join(ioDir, "dangling-link.txt");
    fs.symlinkSync(path.join(ioDir, "missing-target.txt"), danglingSym);
    const danglingSymRes = executeHashlineFileEdit(
      { path: danglingSym, oldText: "a", newText: "b" },
      ioDir,
      getSt,
      getUndo,
    );
    check(
      "executeHashlineFileEdit rejects dangling symlink via O_NOFOLLOW",
      danglingSymRes.isError === true &&
        danglingSymRes.details.changed === false &&
        danglingSymRes.content[0].text.includes("Not a regular file:"),
      JSON.stringify(danglingSymRes),
    );

    // 4. Directory rejected cleanly
    const subDir = path.join(ioDir, "subdir");
    fs.mkdirSync(subDir);
    const dirRes = executeHashlineFileEdit(
      { path: subDir, oldText: "a", newText: "b" },
      ioDir,
      getSt,
      getUndo,
    );
    check(
      "executeHashlineFileEdit rejects directory cleanly",
      dirRes.isError === true &&
        dirRes.details.changed === false &&
        dirRes.content[0].text.includes("Not a regular file:"),
      JSON.stringify(dirRes),
    );

    // 5. FIFO rejected without blocking (O_NONBLOCK + !isFile)
    const fifoPath = path.join(ioDir, "named.pipe");
    const mkfifo = Bun.spawnSync(["mkfifo", fifoPath]);
    let fifoRes: ReturnType<typeof executeHashlineFileEdit> | undefined;
    if (mkfifo.exitCode === 0) {
      fifoRes = executeHashlineFileEdit(
        { path: fifoPath, oldText: "a", newText: "b" },
        ioDir,
        getSt,
        getUndo,
      );
    }
    check(
      "executeHashlineFileEdit rejects FIFO without blocking",
      mkfifo.exitCode === 0 &&
        fifoRes?.isError === true &&
        fifoRes.details.changed === false &&
        fifoRes.content[0].text.includes("Not a regular file:"),
      `mkfifo=${mkfifo.exitCode} res=${JSON.stringify(fifoRes)}`,
    );

    // 6. restoreHashlineUndoEntry rejects symlinks (O_NOFOLLOW) and leaves target untouched
    let undoSymErr = "";
    try {
      restoreHashlineUndoEntry({ digest: "abcd1234abcd1234", absPath: liveSym, content: "OVERWRITTEN", ts: Date.now() });
    } catch (err) {
      undoSymErr = err instanceof Error ? err.message : String(err);
    }
    check(
      "restoreHashlineUndoEntry rejects symlink via O_NOFOLLOW",
      undoSymErr.includes("Not a regular file:") && fs.readFileSync(modeFile, "utf-8") === "line1\nLINE2\n",
      undoSymErr,
    );

    // 7. restoreHashlineUndoEntry preserves existing 0o640 mode
    restoreHashlineUndoEntry({ digest: "abcd1234abcd1234", absPath: modeFile, content: "restored-640\n", ts: Date.now() });
    check(
      "restoreHashlineUndoEntry preserves existing file mode 0o640",
      (fs.statSync(modeFile).mode & 0o777) === 0o640 && fs.readFileSync(modeFile, "utf-8") === "restored-640\n",
      `mode=${(fs.statSync(modeFile).mode & 0o777).toString(8)}`,
    );

    // 8. restoreHashlineUndoEntry recreates deleted file with fallback 0o644 mode
    const deletedPath = path.join(ioDir, "recreated.txt");
    process.umask(0o000);
    restoreHashlineUndoEntry({ digest: "abcd1234abcd1234", absPath: deletedPath, content: "reborn\n", ts: Date.now() });
    check(
      "restoreHashlineUndoEntry recreates deleted file with 0o644 mode",
      (fs.statSync(deletedPath).mode & 0o777) === 0o644 && fs.readFileSync(deletedPath, "utf-8") === "reborn\n",
      `mode=${(fs.statSync(deletedPath).mode & 0o777).toString(8)}`,
    );
  } finally {
    process.umask(prevUmask);
    fs.rmSync(ioDir, { recursive: true, force: true });
  }
}

console.log(`hashline-core: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
