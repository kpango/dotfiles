import { spawnSync } from "node:child_process";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import ttsrGuard from "../ttsr-guard";
import {
  clearTtsrGlobCache,
  createTtsrState,
  evaluateTtsrText,
  evaluateTtsrToolCall,
  getTtsrGlobCacheSize,
  hasToolRulesFor,
  loadTtsrRules,
  matchesGlobList,
  parseTtsrRuleMarkdown,
  summarizeTtsrRuleCapabilities,
} from "./ttsr-core";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) pass++;
  else {
    fail++;
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
  }
}

const repoRoot = path.resolve(import.meta.dir, "../../../../..");
const rules = loadTtsrRules([path.join(repoRoot, "agent", "rules")]);
check("loads vald-law-ttsr.md from agent/rules", rules.some((r) => r.name === "vald-law-ttsr"));

const valdRule = rules.find((r) => r.name === "vald-law-ttsr")!;
check("parses 4 condition regexes", valdRule.conditions.length === 4);
check("parses 4 scopes", valdRule.scopes.length === 4);
check("matchesGlobList matches **/*.go", matchesGlobList("/repo/pkg/foo.go", ["**/*.go"]));
check("matchesGlobList rejects .py against **/*.go", !matchesGlobList("/repo/pkg/foo.py", ["**/*.go"]));

const state = createTtsrState();
const hit1 = evaluateTtsrToolCall(
  rules,
  "edit",
  "/home/kpango/go/src/github.com/vdaas/vald/pkg/x.go",
  'return errors.New("boom")',
  state,
  1,
);
check("triggers on errors.New in .go edit", hit1?.matched.name === "vald-law-ttsr");

// after-gap suppresses immediate consecutive turn (turn 2), fires again at turn 3
const hit2 = evaluateTtsrToolCall(
  rules,
  "edit",
  "/home/kpango/go/src/github.com/vdaas/vald/pkg/x.go",
  'return errors.New("boom")',
  state,
  2,
);
check("repeatMode after-gap suppresses immediate next turn", hit2 === null);

const hit3 = evaluateTtsrToolCall(
  rules,
  "edit",
  "/home/kpango/go/src/github.com/vdaas/vald/pkg/x.go",
  'return errors.New("boom")',
  state,
  3,
);
check("repeatMode after-gap fires again after gap", hit3?.matched.name === "vald-law-ttsr");

// Scope filtering: read tool or .ts file should not trigger
const nonMatch = evaluateTtsrToolCall(rules, "edit", "/repo/foo.ts", 'errors.New("x")', state, 10);
check("scope excludes non-matching extension .ts", nonMatch === null);

// Stream-and-tool rule check
const streamRule = parseTtsrRuleMarkdown(`---
name: stream-check
globs:
  - "**/*.ts"
condition:
  - "FORBIDDEN_TOKEN"
interruptMode: "stream-and-tool"
repeatMode: "once"
---
Do not emit FORBIDDEN_TOKEN.
`);
check("stream rule parses", streamRule !== null);
if (streamRule) {
  const s2 = createTtsrState();
  const sh1 = evaluateTtsrText([streamRule], "hello FORBIDDEN_TOKEN world", s2, 1);
  const sh2 = evaluateTtsrText([streamRule], "hello FORBIDDEN_TOKEN world", s2, 5);
  check("stream rule fires once and respects repeatMode=once", sh1 !== null && sh2 === null);
}

// Glob regex cache + inline array/scalar frontmatter + ReDoS-safe **/ matching
clearTtsrGlobCache();
check("glob cache starts empty", getTtsrGlobCacheSize() === 0);
check("matchesGlobList caches compiled glob regexes", matchesGlobList("/repo/a/b/c.go", ["**/*.go"]) && getTtsrGlobCacheSize() === 1);
const t0 = Date.now();
check("matchesGlobList handles deep non-matching path in linear time", !matchesGlobList("/a".repeat(200) + "/file.ts", ["**/*.go"]) && Date.now() - t0 < 50);
const inlineRule = parseTtsrRuleMarkdown(`---
name: inline-rule
globs: ["**/*.ts", "**/*.tsx"]
condition: ["eval\\\\("]
---
Avoid eval().
`);
check("parses inline array globs and condition", Boolean(inlineRule && inlineRule.globs.length === 2 && inlineRule.conditions.length === 1));

// ttsr-guard extension: symlink target resolution + edits[].newText extraction
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ttsr-guard-"));
  try {
    const realGo = path.join(tmp, "target.go");
    const linkTxt = path.join(tmp, "alias.txt");
    fs.writeFileSync(realGo, "package main\n");
    fs.symlinkSync(realGo, linkTxt);
    let toolCallHandler: any;
    ttsrGuard({ on: (ev: string, fn: any) => { if (ev === "tool_call") toolCallHandler = fn; }, sendMessage: () => {} } as any);
    const blocked = await toolCallHandler(
      { toolName: "edit", input: { path: linkTxt, edits: [{ newText: 'return errors.New("boom")' }] } },
      { cwd: repoRoot },
    );
    check("ttsr-guard resolves symlink target (.txt -> .go) and inspects edits[].newText", Boolean(blocked && blocked.block === true && String(blocked.reason).includes("vald-law-ttsr")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Rule capability flags: empty, tool-only (scoped & unscoped), and stream-only
{
  const emptyCaps = summarizeTtsrRuleCapabilities([]);
  check(
    "summarizeTtsrRuleCapabilities reports all false for empty rules",
    !emptyCaps.hasStreamRules &&
      !emptyCaps.hasEditRules &&
      !emptyCaps.hasWriteRules &&
      !emptyCaps.hasEditOrWriteRules &&
      !hasToolRulesFor(emptyCaps, "edit") &&
      !hasToolRulesFor(emptyCaps, "write"),
  );

  const editOnlyRule = parseTtsrRuleMarkdown(`---
name: edit-only
scope: "tool:edit(*.go)"
condition:
  - "FORBIDDEN"
interruptMode: "tool-only"
---
No forbidden token in edit.
`)!;
  const editCaps = summarizeTtsrRuleCapabilities([editOnlyRule]);
  check(
    "summarizeTtsrRuleCapabilities distinguishes edit-only tool rule from write/stream",
    !editCaps.hasStreamRules &&
      editCaps.hasEditRules &&
      !editCaps.hasWriteRules &&
      editCaps.hasEditOrWriteRules &&
      hasToolRulesFor(editCaps, "edit") &&
      !hasToolRulesFor(editCaps, "write"),
  );

  const unscopedRule = parseTtsrRuleMarkdown(`---
name: unscoped-tool
condition:
  - "FORBIDDEN"
interruptMode: "tool-only"
---
Applies to all tools.
`)!;
  const unscopedCaps = summarizeTtsrRuleCapabilities([unscopedRule]);
  check(
    "summarizeTtsrRuleCapabilities treats empty scopes as matching edit and write",
    !unscopedCaps.hasStreamRules &&
      unscopedCaps.hasEditRules &&
      unscopedCaps.hasWriteRules &&
      unscopedCaps.hasEditOrWriteRules,
  );

  const streamBashRule = parseTtsrRuleMarkdown(`---
name: stream-bash-only
scope: "tool:bash"
condition:
  - "FORBIDDEN_STREAM"
interruptMode: "stream-and-tool"
---
No forbidden stream token.
`)!;
  const streamCaps = summarizeTtsrRuleCapabilities([streamBashRule]);
  check(
    "summarizeTtsrRuleCapabilities flags stream-and-tool bash rule without edit/write",
    streamCaps.hasStreamRules &&
      !streamCaps.hasEditRules &&
      !streamCaps.hasWriteRules &&
      !streamCaps.hasEditOrWriteRules &&
      !hasToolRulesFor(streamCaps, "edit") &&
      !hasToolRulesFor(streamCaps, "write"),
  );
}

// ttsr-guard fast-path: empty rules and non-matching tool scopes skip extractWriteContent & fs resolution
{
  const tmpEmptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "ttsr-home-"));
  const tmpEmptyCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ttsr-empty-cwd-"));
  const tmpWriteOnlyCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ttsr-write-cwd-"));
  const tmpStreamCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ttsr-stream-cwd-"));
  const prevHome = process.env.HOME;
  const origRealpath = fs.realpathSync;
  const origLstat = fs.lstatSync;
  let fsResolutionCalls = 0;

  try {
    process.env.HOME = tmpEmptyHome;
    fs.mkdirSync(path.join(tmpWriteOnlyCwd, ".pi", "rules"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpWriteOnlyCwd, ".pi", "rules", "write-only-ttsr.md"),
      `---
name: write-only-rule
scope: "tool:write(*.go)"
condition:
  - "FORBIDDEN_WRITE"
interruptMode: "tool-only"
---
Avoid FORBIDDEN_WRITE.
`,
    );
    fs.mkdirSync(path.join(tmpStreamCwd, ".pi", "rules"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpStreamCwd, ".pi", "rules", "stream-only-ttsr.md"),
      `---
name: stream-only-rule
scope: "tool:bash"
condition:
  - "FORBIDDEN_STREAM"
interruptMode: "stream-and-tool"
---
Avoid FORBIDDEN_STREAM.
`,
    );

    const handlers: Record<string, any> = {};
    const sent: any[] = [];
    ttsrGuard({
      on: (ev: string, fn: any) => {
        handlers[ev] = fn;
      },
      sendMessage: (msg: any) => {
        sent.push(msg);
      },
    } as any);

    fs.realpathSync = ((...args: any[]) => {
      fsResolutionCalls++;
      return (origRealpath as any)(...args);
    }) as typeof fs.realpathSync;
    fs.lstatSync = ((...args: any[]) => {
      fsResolutionCalls++;
      return (origLstat as any)(...args);
    }) as typeof fs.lstatSync;

    // 1. Empty rules directory skips extractWriteContent and fs resolution entirely
    let emptyContentReads = 0;
    const emptyInput: Record<string, unknown> = { path: path.join(tmpEmptyCwd, "a.go") };
    Object.defineProperty(emptyInput, "content", {
      enumerable: true,
      get() {
        emptyContentReads++;
        return "FORBIDDEN_WRITE";
      },
    });
    const emptyRes = await handlers.tool_call({ toolName: "edit", input: emptyInput }, { cwd: tmpEmptyCwd });
    check(
      "ttsr-guard empty-rules fast-path skips extractWriteContent and fs resolution",
      emptyRes === undefined && emptyContentReads === 0 && fsResolutionCalls === 0,
      `contentReads=${emptyContentReads}, fsCalls=${fsResolutionCalls}`,
    );

    // 2. Write-only rule skips edit tool_call (0 content reads, 0 fs calls), skips message_end stream scan, blocks write
    let skippedEditReads = 0;
    const editInput: Record<string, unknown> = { path: path.join(tmpWriteOnlyCwd, "x.go") };
    Object.defineProperty(editInput, "content", {
      enumerable: true,
      get() {
        skippedEditReads++;
        return "FORBIDDEN_WRITE";
      },
    });
    const editRes = await handlers.tool_call({ toolName: "edit", input: editInput }, { cwd: tmpWriteOnlyCwd });
    check(
      "ttsr-guard write-only rule skips edit fast-path without content extraction or fs resolution",
      editRes === undefined && skippedEditReads === 0 && fsResolutionCalls === 0,
      `contentReads=${skippedEditReads}, fsCalls=${fsResolutionCalls}`,
    );

    let msgContentItemReads = 0;
    const msgContent: Array<{ type: string; text: string }> = [];
    Object.defineProperty(msgContent, 0, {
      enumerable: true,
      get() {
        msgContentItemReads++;
        return { type: "text", text: "FORBIDDEN_WRITE" };
      },
    });
    msgContent.length = 1;
    await handlers.message_end({ message: { role: "assistant", content: msgContent } }, { cwd: tmpWriteOnlyCwd });
    check(
      "ttsr-guard tool-only cache skips message_end stream scanning",
      sent.length === 0 && msgContentItemReads === 0,
      `sent=${sent.length}, itemReads=${msgContentItemReads}`,
    );

    const writeBlocked = await handlers.tool_call(
      { toolName: "write", input: { path: path.join(tmpWriteOnlyCwd, "x.go"), content: "FORBIDDEN_WRITE" } },
      { cwd: tmpWriteOnlyCwd },
    );
    check(
      "ttsr-guard write-only rule still blocks matching write tool_call",
      Boolean(writeBlocked && writeBlocked.block === true && String(writeBlocked.reason).includes("write-only-rule")),
    );

    // 3. Stream-and-tool bash rule emits reminder on message_end and skips edit/write tool_call fs resolution
    fsResolutionCalls = 0;
    let streamToolReads = 0;
    const streamWriteInput: Record<string, unknown> = { path: path.join(tmpStreamCwd, "y.go") };
    Object.defineProperty(streamWriteInput, "content", {
      enumerable: true,
      get() {
        streamToolReads++;
        return "FORBIDDEN_STREAM";
      },
    });
    const streamWriteRes = await handlers.tool_call({ toolName: "write", input: streamWriteInput }, { cwd: tmpStreamCwd });
    await handlers.message_end(
      { message: { role: "assistant", content: [{ type: "text", text: "saw FORBIDDEN_STREAM here" }] } },
      { cwd: tmpStreamCwd },
    );
    check(
      "ttsr-guard stream rule fires on message_end while skipping non-matching edit/write tool_call",
      streamWriteRes === undefined &&
        streamToolReads === 0 &&
        fsResolutionCalls === 0 &&
        sent.length === 1 &&
        String(sent[0]?.content).includes("stream-only-rule"),
      `toolReads=${streamToolReads}, fsCalls=${fsResolutionCalls}, sent=${sent.length}`,
    );
  } finally {
    fs.realpathSync = origRealpath;
    fs.lstatSync = origLstat;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(tmpEmptyHome, { recursive: true, force: true });
    fs.rmSync(tmpEmptyCwd, { recursive: true, force: true });
    fs.rmSync(tmpWriteOnlyCwd, { recursive: true, force: true });
    fs.rmSync(tmpStreamCwd, { recursive: true, force: true });
  }
}

// loadTtsrRules hardening: symlinked parent dir loaded, symlinked rule file / FIFO / dir / >512KiB skipped without fs.lstatSync/realpathSync
{
  const tmpLoad = fs.mkdtempSync(path.join(os.tmpdir(), "ttsr-load-hardening-"));
  const realDir = path.join(tmpLoad, "real-rules");
  const linkedDir = path.join(tmpLoad, "linked-rules");
  const outsideTarget = path.join(tmpLoad, "outside-rule.md");
  const origRealpath = fs.realpathSync;
  const origLstat = fs.lstatSync;
  let loadFsResolutionCalls = 0;

  try {
    fs.mkdirSync(realDir, { recursive: true });
    fs.symlinkSync(realDir, linkedDir);

    fs.writeFileSync(
      path.join(realDir, "regular-ttsr.md"),
      `---
name: regular-rule
condition:
  - "REGULAR_FORBIDDEN"
---
Regular rule body.
`,
    );

    fs.writeFileSync(
      outsideTarget,
      `---
name: symlinked-rule
condition:
  - "SYMLINK_FORBIDDEN"
---
Should not load via symlinked rule file.
`,
    );
    fs.symlinkSync(outsideTarget, path.join(realDir, "symlink-ttsr.md"));
    fs.symlinkSync(path.join(tmpLoad, "missing-target.md"), path.join(realDir, "dangling-ttsr.md"));
    fs.mkdirSync(path.join(realDir, "subdir-ttsr.md"));

    const exactHeader = '---\nname: exact-512k-rule\ncondition:\n  - "EXACT_512K"\n---\n';
    const exactPad = "a".repeat(512 * 1024 - Buffer.byteLength(exactHeader, "utf-8"));
    fs.writeFileSync(path.join(realDir, "exact-512k-ttsr.md"), exactHeader + exactPad);

    const overHeader = '---\nname: over-512k-rule\ncondition:\n  - "OVER_512K"\n---\n';
    const overPad = "a".repeat(512 * 1024 + 1 - Buffer.byteLength(overHeader, "utf-8"));
    fs.writeFileSync(path.join(realDir, "over-512k-ttsr.md"), overHeader + overPad);

    let fifoCreated = false;
    if (process.platform !== "win32") {
      const fifoPath = path.join(realDir, "fifo-ttsr.md");
      const fifoRes = spawnSync("mkfifo", [fifoPath]);
      fifoCreated = fifoRes.status === 0;
    }

    fs.realpathSync = ((...args: any[]) => {
      loadFsResolutionCalls++;
      return (origRealpath as any)(...args);
    }) as typeof fs.realpathSync;
    fs.lstatSync = ((...args: any[]) => {
      loadFsResolutionCalls++;
      return (origLstat as any)(...args);
    }) as typeof fs.lstatSync;

    const tStart = Date.now();
    const loaded = loadTtsrRules([linkedDir, path.join(tmpLoad, "nonexistent-dir")]);
    const elapsedMs = Date.now() - tStart;
    const loadedNames = loaded.map((r) => r.name);

    check(
      "loadTtsrRules never calls fs.realpathSync or fs.lstatSync",
      loadFsResolutionCalls === 0,
      `fsCalls=${loadFsResolutionCalls}`,
    );
    check(
      "loadTtsrRules loads regular rule through symlinked parent rules dir",
      loadedNames.includes("regular-rule"),
    );
    check(
      "loadTtsrRules skips symlinked rule file while allowing 512 KiB exact boundary",
      !loadedNames.includes("symlinked-rule") && loadedNames.includes("exact-512k-rule"),
      `loaded=${loadedNames.join(",")}`,
    );
    check(
      "loadTtsrRules skips oversized (>512 KiB) and non-regular rule files without blocking",
      !loadedNames.includes("over-512k-rule") && loaded.length === 2 && elapsedMs < 500,
      `count=${loaded.length}, fifoCreated=${fifoCreated}, elapsedMs=${elapsedMs}`,
    );
  } finally {
    fs.realpathSync = origRealpath;
    fs.lstatSync = origLstat;
    fs.rmSync(tmpLoad, { recursive: true, force: true });
  }
}

// Single-glob scope matching parity & empty rule/globs fast paths
{
  const s = createTtsrState();
  check(
    "evaluateTtsrToolCall returns null for empty rules list",
    evaluateTtsrToolCall([], "edit", "/repo/a.go", "ANY", s, 1) === null,
  );

  const scopedNoGlobs = parseTtsrRuleMarkdown(`---
name: scoped-no-globs
scope: "tool:edit(pkg/**/*.go), tool:write(**/config.json), tool:bash"
condition:
  - "BAD_TOKEN"
repeatMode: "always"
---
Blocked BAD_TOKEN.
`)!;
  check(
    "evaluateTtsrToolCall matches scope fileGlob with empty rule.globs (match-all)",
    evaluateTtsrToolCall([scopedNoGlobs], "edit", "pkg/sub/a.go", "BAD_TOKEN", s, 1)?.matched.name ===
      "scoped-no-globs",
  );
  check(
    "evaluateTtsrToolCall normalizes backslashes once for scope fileGlob parity",
    evaluateTtsrToolCall([scopedNoGlobs], "edit", "pkg\\sub\\a.go", "BAD_TOKEN", s, 2)?.matched.name ===
      "scoped-no-globs",
  );
  check(
    "evaluateTtsrToolCall rejects non-matching scope fileGlob",
    evaluateTtsrToolCall([scopedNoGlobs], "edit", "/repo/other/a.go", "BAD_TOKEN", s, 3) === null,
  );
  check(
    "evaluateTtsrToolCall matches leading-slash path against **/ scope fileGlob",
    evaluateTtsrToolCall([scopedNoGlobs], "write", "/config.json", "BAD_TOKEN", s, 4)?.matched.name ===
      "scoped-no-globs",
  );
  check(
    "evaluateTtsrToolCall matches scope without fileGlob when rule.globs is empty",
    evaluateTtsrToolCall([scopedNoGlobs], "bash", "/any/path.txt", "BAD_TOKEN", s, 5)?.matched.name ===
      "scoped-no-globs",
  );

  const scopeAndGlobs = parseTtsrRuleMarkdown(`---
name: scope-and-globs
globs:
  - "**/internal/**"
scope: "tool:edit(*.go)"
condition:
  - "BAD_INTERNAL"
repeatMode: "always"
---
Blocked BAD_INTERNAL.
`)!;
  check(
    "evaluateTtsrToolCall requires both scope.fileGlob and rule.globs to match",
    evaluateTtsrToolCall([scopeAndGlobs], "edit", "/repo/internal/x.go", "BAD_INTERNAL", s, 6)?.matched.name ===
      "scope-and-globs" &&
      evaluateTtsrToolCall([scopeAndGlobs], "edit", "/repo/pkg/x.go", "BAD_INTERNAL", s, 7) === null &&
      evaluateTtsrToolCall([scopeAndGlobs], "edit", "/repo/internal/x.ts", "BAD_INTERNAL", s, 8) === null,
  );
}

// Frontmatter & scope parsing edge cases
{
  check("parseTtsrRuleMarkdown returns null without frontmatter", parseTtsrRuleMarkdown("just plain markdown") === null);

  const crlfAndEscapes = parseTtsrRuleMarkdown(
    [
      "---",
      'name: "crlf-rule"',
      "description: 'handles escapes and CRLF'",
      "globs: ['**/*.ts', \"*.tsx\"]",
      "condition:",
      '  - "\\\\\\"quoted\\\\\\""',
      '  - "[unclosed-regex"',
      'scope: "invalid-token, tool:edit(*.ts), tool:write"',
      "---",
      "Body line.",
    ].join("\r\n"),
  );
  check(
    "parseTtsrRuleMarkdown handles CRLF, inline fallback list, invalid regex skip, and \\\\ before \\\" order",
    Boolean(
      crlfAndEscapes &&
        crlfAndEscapes.name === "crlf-rule" &&
        crlfAndEscapes.description === "handles escapes and CRLF" &&
        crlfAndEscapes.globs.length === 2 &&
        crlfAndEscapes.globs[0] === "**/*.ts" &&
        crlfAndEscapes.globs[1] === "*.tsx" &&
        crlfAndEscapes.conditions.length === 1 &&
        crlfAndEscapes.conditions[0].source === '\\"quoted\\"' &&
        crlfAndEscapes.scopes.length === 2 &&
        crlfAndEscapes.scopes[0].tool === "edit" &&
        crlfAndEscapes.scopes[0].fileGlob === "*.ts" &&
        crlfAndEscapes.scopes[1].tool === "write" &&
        crlfAndEscapes.scopes[1].fileGlob === undefined,
    ),
    crlfAndEscapes ? `cond=${crlfAndEscapes.conditions[0]?.source}` : "null",
  );

  const onlyInvalidRegex = parseTtsrRuleMarkdown(`---
name: bad-regex-only
condition:
  - "[unclosed"
---
Body.
`);
  check("parseTtsrRuleMarkdown returns null when all condition regexes are invalid", onlyInvalidRegex === null);
}

console.log(`ttsr-core: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
