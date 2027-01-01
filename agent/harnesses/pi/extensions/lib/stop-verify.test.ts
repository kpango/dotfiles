import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { computeVerifyTargets, isSafeCommand, parseGitStatusPaths, resolveMaxAttempts, runStopVerify } from "../guard-hub";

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

// 1. parseGitStatusPaths
const root = "/repo";
const gs = parseGitStatusPaths(
  " M src/a.go\n?? new/b.json\nR  old/c.txt -> new/c.txt\nA  d.zsh\n\n",
  root,
);
check("parseGitStatus: modified file absolutized", gs.includes(path.join(root, "src/a.go")));
check("parseGitStatus: untracked file", gs.includes(path.join(root, "new/b.json")));
check("parseGitStatus: rename uses NEW path", gs.includes(path.join(root, "new/c.txt")) && !gs.includes(path.join(root, "old/c.txt")));
check("parseGitStatus: added file", gs.includes(path.join(root, "d.zsh")));
check("parseGitStatus: blank lines skipped", gs.length === 4);
check("parseGitStatus: empty input → []", parseGitStatusPaths("", root).length === 0);
// -z: NUL 区切り。リネームは "R  new\0old\0" で new を採り、quote されない非 ASCII 名も保つ。
const gz = parseGitStatusPaths("R  new/日本 語.ts\0old/日本 語.ts\0??  leading-space.json\0", root);
check("parseGitStatus -z: rename uses NEW path", gz.includes(path.join(root, "new/日本 語.ts")) && !gz.includes(path.join(root, "old/日本 語.ts")));
check("parseGitStatus -z: keeps spaces / non-ASCII verbatim", gz.includes(path.join(root, " leading-space.json")));
check("parseGitStatus -z: does not trim path", !gz.includes(path.join(root, "leading-space.json")));
check("parseGitStatus -z: record count", gz.length === 2);

// 2. computeVerifyTargets (session-edited ∩ git-changed)
const edited = [path.join(root, "a.go"), path.join(root, "b.json"), path.join(root, "unrelated.md")];
const changed = [path.join(root, "a.go"), path.join(root, "b.json"), path.join(root, "other-dirty.go")];
const targets = computeVerifyTargets(edited, changed);
check("targets: intersection only (edited ∩ changed)", targets.length === 2 && targets.includes(path.join(root, "a.go")) && targets.includes(path.join(root, "b.json")));
check("targets: unrelated edited (not dirty) excluded", !targets.includes(path.join(root, "unrelated.md")));
check("targets: unrelated dirty (not edited) excluded", !targets.includes(path.join(root, "other-dirty.go")));
check("targets: dedups repeated edited", computeVerifyTargets([path.join(root, "a.go"), path.join(root, "a.go")], [path.join(root, "a.go")]).length === 1);
check("targets: empty edited → []", computeVerifyTargets([], changed).length === 0);
check("targets: empty changed → []", computeVerifyTargets(edited, []).length === 0);

// 2.5 env 上限のクランプ
check("resolveMaxAttempts: default 5", resolveMaxAttempts(undefined) === 5);
check("resolveMaxAttempts: 3 kept", resolveMaxAttempts("3") === 3);
check("resolveMaxAttempts: huge clamped to 10", resolveMaxAttempts("999999") === 10);
check("resolveMaxAttempts: invalid/negative → default", resolveMaxAttempts("nope") === 5 && resolveMaxAttempts("-1") === 5);

// 3. runStopVerify e2e (via shared stop-verify-lint.sh)
const scriptsDir = path.resolve(import.meta.dir, "../../../../skills/swarm-implement/scripts");
const helper = path.join(scriptsDir, "stop-verify-lint.sh");
if (fs.existsSync(helper)) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stop-verify-e2e-"));
  try {
    const okJson = path.join(tmp, "ok.json");
    const badJson = path.join(tmp, "bad.json");
    const okZsh = path.join(tmp, "ok.zsh");
    const badZsh = path.join(tmp, "bad.zsh");
    fs.writeFileSync(okJson, '{"a":1,"b":[2,3]}');
    fs.writeFileSync(badJson, '{"a":,}');
    fs.writeFileSync(okZsh, "echo hi\n");
    fs.writeFileSync(badZsh, "if true; then\n echo x\n"); // missing fi

    // 3a. empty targets → clean, no infra
    const empty = runStopVerify(scriptsDir, tmp, []);
    check("runStopVerify: empty targets → clean", empty.errors === "" && empty.infra === false);

    // 3b. all-clean targets → no errors
    const clean = runStopVerify(scriptsDir, tmp, [okJson, okZsh]);
    check("runStopVerify: clean files → no errors, no infra", clean.errors === "" && clean.infra === false);

    // 3c. bad json → error reported
    const badJ = runStopVerify(scriptsDir, tmp, [badJson]);
    check("runStopVerify: invalid JSON → error reported", badJ.infra === false && badJ.errors.includes("JSON invalid") && badJ.errors.includes("bad.json"));

    // 3d. bad zsh → error reported (only if zsh available; else skipped→clean)
    const zshAvail = (() => {
      try {
        const r = spawnSync("zsh", ["-c", "true"], { encoding: "utf-8" });
        return !r.error && r.status === 0;
      } catch {
        return false;
      }
    })();
    const badZ = runStopVerify(scriptsDir, tmp, [badZsh]);
    if (zshAvail) {
      check("runStopVerify: invalid zsh → error reported", badZ.infra === false && badZ.errors.includes("zsh syntax error"));
    } else {
      check("runStopVerify: zsh unavailable → skipped (clean)", badZ.infra === false && badZ.errors === "");
    }

    // 3e. mixed: bad among good → still reports the bad one
    const mixed = runStopVerify(scriptsDir, tmp, [okJson, badJson, okZsh]);
    check("runStopVerify: mixed → reports the invalid file", mixed.infra === false && mixed.errors.includes("bad.json"));

    // 3f. infra: missing scripts dir → infra=true, no errors surfaced
    const infra = runStopVerify(path.join(tmp, "nonexistent-scripts"), tmp, [badJson]);
    check("runStopVerify: missing helper dir → infra=true", infra.infra === true && infra.errors === "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
} else {
  console.log("skip: runStopVerify e2e (stop-verify-lint.sh not found)");
}

{
  // extractWrittenPaths: write/edit は path|file_path、ast_edit は実スキーマの paths[](文字列要素のみ)
  const { extractWrittenPaths } = await import("../guard-hub");
  const eq = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
  check("extractWrittenPaths: path", eq(extractWrittenPaths({ path: "a.ts" }), ["a.ts"]));
  check("extractWrittenPaths: file_path", eq(extractWrittenPaths({ file_path: "b.ts" }), ["b.ts"]));
  check("extractWrittenPaths: ast_edit paths[] keeps string entries only", eq(extractWrittenPaths({ ops: [], paths: ["a.ts", 3, "", "src/**/*.ts"] }), ["a.ts", "src/**/*.ts"]));
  check("extractWrittenPaths: undefined / empty input", eq(extractWrittenPaths(undefined), []) && eq(extractWrittenPaths({}), []));
}

{
  const { decideStopVerify } = await import("../guard-hub");
  check("decideStopVerify: clean → pass", decideStopVerify("", 0, 5).block === false);
  const d = decideStopVerify("bad.json: invalid", 0, 5);
  check("decideStopVerify: error under cap → block", d.block && d.reason.includes("attempt 1/5") && d.reason.includes("bad.json: invalid"));
  check("decideStopVerify: whitespace-only errors → pass", decideStopVerify("  \n", 0, 5).block === false);
  check("decideStopVerify: at cap → pass (escalate)", decideStopVerify("bad", 5, 5).block === false);
  const d2 = decideStopVerify("bad", 2, 5);
  check("decideStopVerify: attempt counted from current", d2.block && d2.reason.includes("attempt 3/5"));
  const big = decideStopVerify("x".repeat(10000), 0, 5);
  check("decideStopVerify: huge diagnostics truncated", big.block && big.reason.includes("truncated") && big.reason.length < 5000);
}

// Round 72: /btw error/abort/timeout cleanup
{
  const { handleBtwCommand } = await import("../guard-hub");
  const notices: Array<{ msg: string; level: string }> = [];
  const mkCtx = (extra: Record<string, unknown> = {}) => ({
    model: { id: "test-model" },
    ui: { notify: (msg: string, level: string) => void notices.push({ msg, level }) },
    sessionManager: { getBranch: () => [] },
    ...extra,
  });
  notices.length = 0;
  await handleBtwCommand("why?", mkCtx(), {
    completeSimple: async () => ({
      stopReason: "error",
      errorMessage: "upstream 503",
      content: [],
    }),
  });
  check("Round 72: /btw surfaces stopReason=error errorMessage instead of empty response", notices.some((n) => n.msg.includes("upstream 503") && n.level === "warning"));

  const ac = new AbortController();
  ac.abort();
  notices.length = 0;
  await handleBtwCommand("why?", mkCtx({ signal: ac.signal }));
  check("Round 72: /btw handles pre-aborted ctx.signal cleanly", notices.some((n) => n.msg.includes("aborted")));

  notices.length = 0;
  await handleBtwCommand("why?", mkCtx(), { timeoutMs: 15, completeSimple: () => new Promise(() => {}) });
  check("Round 72: /btw times out stalled provider call cleanly", notices.some((n) => n.msg.includes("timed out")));
}

// Round 73: /until-loop --fresh lock/ledger cleanup & prior loop replacement
{
  const { handleUntilLoopCommand, runningControllers, stopGoalLoops } = await import("../guard-hub");
  const { evidenceLedgerPathForRoot } = await import("./evidence-ledger");
  const loopTmp = fs.mkdtempSync(path.join(os.tmpdir(), "until-fresh-"));
  const ledgerPath = evidenceLedgerPathForRoot(loopTmp);
  const lockPath = `${ledgerPath}.lock`;
  const staleTmp = path.join(path.dirname(ledgerPath), `.${path.basename(ledgerPath)}.1234.tmp`);
  try {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(ledgerPath, '{"version":1,"records":[]}\n', "utf-8");
    fs.writeFileSync(lockPath, "999999:1", "utf-8");
    fs.writeFileSync(staleTmp, "partial", "utf-8");

    const fakePi: any = { sendUserMessage: () => {} };
    const fakeCtx: any = { cwd: loopTmp, ui: { notify: () => {} } };
    await handleUntilLoopCommand(fakePi, "exit:0 first run", fakeCtx);
    await handleUntilLoopCommand(fakePi, "--fresh exit:0 second run", fakeCtx);

    check("Round 73: /until-loop --fresh clears stale lock, stale tmp, and old ledger", !fs.existsSync(lockPath) && !fs.existsSync(staleTmp) && !fs.existsSync(ledgerPath));
    check("Round 73: /until-loop --fresh stops prior active goal loop so only 1 runs", runningControllers("goal").length === 1);

    fs.writeFileSync(lockPath, "999999:2", "utf-8");
    await handleUntilLoopCommand(fakePi, "abort", fakeCtx);
    check("Round 73: /until-loop abort stops active goal loops and cleans lockfile", runningControllers("goal").length === 0 && !fs.existsSync(lockPath));
  } finally {
    stopGoalLoops();
    fs.rmSync(loopTmp, { recursive: true, force: true });
    try { fs.unlinkSync(ledgerPath); } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    try { fs.unlinkSync(staleTmp); } catch { /* ignore */ }
  }
}

// Round 74: guard-hub hot-path tool_result lazy text extraction skips read payload allocation
{
  const guardHubDefault = (await import("../guard-hub")).default;
  const handlers: Record<string, Array<(...a: any[]) => Promise<any>>> = {};
  const mockPi: any = {
    on: (ev: string, fn: any) => void (handlers[ev] ??= []).push(fn),
    registerCommand: () => {},
    registerShortcut: () => {},
    registerFlag: () => {},
    registerTool: () => {},
    getFlag: () => false,
    getActiveTools: () => ["read", "bash", "edit", "write"],
    appendEntry: () => {},
  };
  guardHubDefault(mockPi);
  let contentAccessed = false;
  const lazyEvent = {
    toolName: "read",
    input: { path: "foo.ts" },
    isError: false,
    get content() {
      contentAccessed = true;
      return [{ type: "text", text: "huge file body" }];
    },
  };
  for (const fn of handlers.tool_result ?? []) {
    await fn(lazyEvent, { cwd: "/repo" });
  }
  check("Round 74: tool_result hot path skips reading content on non-error read when no goal loop runs", !contentAccessed);

  // Round 75: agent_before_settle hook registered & safe on aborted/empty-edited turns
  const settleHandlers = handlers.agent_before_settle ?? [];
  check("Round 75: agent_before_settle hook is registered", settleHandlers.length === 1);
  const abortedRes = await settleHandlers[0]({ outcome: "aborted" }, {});
  const emptyRes = await settleHandlers[0]({ outcome: "completed" }, {});
  check("Round 75: agent_before_settle returns undefined cleanly on aborted or unedited turn", abortedRes === undefined && emptyRes === undefined);
}

// Round 78: evidence-ledger atomic write, 0600 permissions, corrupt-record filtering, non-file digest
{
  const { appendEvidenceToDisk, createEvidenceRecord, hashFileSha256, loadEvidenceFromDisk } = await import("./evidence-ledger");
  const evDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-atomic-"));
  try {
    const ledger = path.join(evDir, "sub", "ledger.json");
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
    fs.writeFileSync(ledger, JSON.stringify({ version: 1, records: [null, { bad: true }, createEvidenceRecord({ command: "ok1", exitCode: 0, cwd: evDir, targetFiles: [] })] }), "utf-8");
    appendEvidenceToDisk(ledger, createEvidenceRecord({ command: "ok2", exitCode: 0, cwd: evDir, targetFiles: [] }), 10);
    const loaded = loadEvidenceFromDisk(ledger);
    check("Round 78: appendEvidenceToDisk filters malformed entries and writes atomically with 0600 mode", loaded.records.length === 2 && loaded.records[1].command === "ok2" && (fs.statSync(ledger).mode & 0o777) === 0o600);
    check("Round 78: hashFileSha256 handles directory/nonfile without throwing", hashFileSha256(evDir).startsWith("nonfile:") && hashFileSha256(path.join(evDir, "missing.txt")) === "missing");
  } finally {
    fs.rmSync(evDir, { recursive: true, force: true });
  }
}

// Round 79: loop-controller-core condition validation, maxIterations floor, unique IDs
{
  const { LoopController, parseGoalCondition } = await import("./loop-controller-core");
  const throws = (fn: () => unknown) => {
    try { fn(); return false; } catch { return true; }
  };
  check("Round 79: parseGoalCondition rejects empty/whitespace and invalid exit:/contains:/regex:/eval:/judge:",
    throws(() => parseGoalCondition("   ")) &&
    throws(() => parseGoalCondition("exit:abc")) &&
    throws(() => parseGoalCondition("exit:-1")) &&
    throws(() => parseGoalCondition("contains:   ")) &&
    throws(() => parseGoalCondition("regex:  ")) &&
    throws(() => parseGoalCondition("eval: ")) &&
    throws(() => parseGoalCondition("judge: ")));
  const c1 = new LoopController();
  const c2 = new LoopController();
  const s1 = c1.startGoalLoop({ prompt: "p", condition: "exit:0", maxIterations: 0 });
  const s2 = c2.startGoalLoop({ prompt: "p", condition: "exit:0", maxIterations: Number.NaN });
  check("Round 79: startGoalLoop clamps 0/NaN maxIterations >= 1 and generates collision-free IDs", s1.maxIterations === 1 && s2.maxIterations === 5 && s1.id !== s2.id);
}

// Stage 6 regression: parseGitStatusPaths NUL (rename/copy, short record, missing trailing NUL, whitespace) & CRLF parity
{
  const rootPath = "/repo";
  const nulCopy = parseGitStatusPaths("C  dst/copy.ts\0src/orig.ts\0MR new-y.ts\0old-y.ts\0", rootPath);
  check(
    "parseGitStatus -z: copy and Y-position rename skip old paths",
    nulCopy.length === 2 &&
      nulCopy.includes(path.join(rootPath, "dst/copy.ts")) &&
      nulCopy.includes(path.join(rootPath, "new-y.ts")) &&
      !nulCopy.includes(path.join(rootPath, "src/orig.ts")) &&
      !nulCopy.includes(path.join(rootPath, "old-y.ts")),
  );

  const nulShortBefore = parseGitStatusPaths("R  \0 M keep.ts\0", rootPath);
  check(
    "parseGitStatus -z: rec.length < 4 checked before rename/copy skip",
    nulShortBefore.length === 1 && nulShortBefore[0] === path.join(rootPath, "keep.ts"),
  );

  const nulMissingTrailing = parseGitStatusPaths("R  new/a.ts\0old/a.ts", rootPath);
  check(
    "parseGitStatus -z: rename with missing trailing NUL keeps new path and does not re-parse old path",
    nulMissingTrailing.length === 1 && nulMissingTrailing[0] === path.join(rootPath, "new/a.ts"),
  );

  const nulWhitespace = parseGitStatusPaths(" M  lead space.ts \r\0\0 M ok.ts\0", rootPath);
  check(
    "parseGitStatus -z: preserves verbatim leading/trailing whitespace and CR, skips empty records",
    nulWhitespace.length === 2 &&
      nulWhitespace[0] === path.join(rootPath, " lead space.ts \r") &&
      nulWhitespace[1] === path.join(rootPath, "ok.ts"),
  );

  const crlf = parseGitStatusPaths(" M src/a.ts\r\nR  old/b.ts -> new/b.ts\r\n\r\n?? c.ts\r\n", rootPath);
  check(
    "parseGitStatus CRLF: strips CR and keeps arrow rename new path",
    crlf.length === 3 &&
      crlf[0] === path.join(rootPath, "src/a.ts") &&
      crlf[1] === path.join(rootPath, "new/b.ts") &&
      crlf[2] === path.join(rootPath, "c.ts"),
  );
}

// Stage 6 regression: isSafeCommand edge cases (rtk quoting, rg --pretty vs --pre, find/git/branch flags)
{
  check("isSafeCommand: rtk double-quoted safe command is safe", isSafeCommand('rtk "git status"'));
  check("isSafeCommand: rtk alone or unsafe wrapped command is blocked", !isSafeCommand("rtk") && !isSafeCommand("rtk rm -rf /") && !isSafeCommand('rtk "git status && rm -rf /"'));
  check("isSafeCommand: unclosed quote is blocked", !isSafeCommand("rtk 'git status"));
  check("isSafeCommand: rg --pretty is safe while --pre/--pre-glob are blocked", isSafeCommand("rg --pretty foo .") && !isSafeCommand("rg --pre cat foo .") && !isSafeCommand("rg --pre-glob=*.sh foo ."));
  check("isSafeCommand: find -execdir/-ok/-fprint blocked", !isSafeCommand("find . -execdir rm {} +") && !isSafeCommand("find . -ok rm {} +") && !isSafeCommand("find . -fprint /tmp/x"));
  check("isSafeCommand: git --config-env/--upload-pack/--receive-pack blocked", !isSafeCommand("git --config-env=FOO=BAR status") && !isSafeCommand("git ls-remote --upload-pack=evil origin") && !isSafeCommand("git status --receive-pack=evil"));
  check("isSafeCommand: git branch -M/-C/--move/--copy/--unset-upstream blocked", !isSafeCommand("git branch -M a b") && !isSafeCommand("git branch -C a b") && !isSafeCommand("git branch --move a b") && !isSafeCommand("git branch --copy a b") && !isSafeCommand("git branch --unset-upstream"));
}

// Stage 6 regression: runBeforeSettleVerify digesting handles symlinks (O_NOFOLLOW), non-regular files, small SHA-1, and >4MB sparse files
{
  const { runBeforeSettleVerify } = await import("./guard-hub-runtime");
  const { evidenceLedgerPathForRoot } = await import("./evidence-ledger");
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "settle-digest-"));
  const ledgerPath = evidenceLedgerPathForRoot(tmpRepo);
  try {
    spawnSync("git", ["init", "-q", tmpRepo], { encoding: "utf-8" });
    const regFile = path.join(tmpRepo, "regular.txt");
    const multiChunkFile = path.join(tmpRepo, "multichunk.bin");
    const targetFile = path.join(tmpRepo, "secret-target.txt");
    const symFile = path.join(tmpRepo, "sym.txt");
    const subDir = path.join(tmpRepo, "subdir");
    const bigFile = path.join(tmpRepo, "big.bin");

    const multiChunkData = Buffer.alloc(150_000, 0x61);
    fs.writeFileSync(regFile, "hello digest\n", "utf-8");
    fs.writeFileSync(multiChunkFile, multiChunkData);
    fs.writeFileSync(targetFile, "should-not-follow-symlink", "utf-8");
    fs.symlinkSync(targetFile, symFile);
    fs.mkdirSync(subDir);
    fs.writeFileSync(bigFile, "", "utf-8");
    fs.truncateSync(bigFile, 4_000_001);

    const expectedSha1 = createHash("sha1").update("hello digest\n").digest("hex");
    const expectedMultiSha1 = createHash("sha1").update(multiChunkData).digest("hex");
    const bigStat = fs.statSync(bigFile, { bigint: true });

    const fifoPath = path.join(tmpRepo, "named.pipe");
    const mkfifoRes = spawnSync("mkfifo", [fifoPath], { encoding: "utf-8" });
    const hasFifo = !mkfifoRes.error && mkfifoRes.status === 0;

    const candidates = [regFile, multiChunkFile, symFile, subDir, bigFile, ...(hasFifo ? [fifoPath] : [])];
    const settleState = { stopAttempts: 1, waivedKey: "" };
    const res = await runBeforeSettleVerify(
      { cwd: tmpRepo, hasUI: false },
      new Set(candidates),
      settleState,
      {
        computeVerifyTargets: (ed) => [...ed],
        runStopVerify: () => ({ errors: "synthetic error", infra: false }),
        resolveMaxAttempts: () => 1,
      },
    );

    const lines = settleState.waivedKey.split("\n");
    const lineFor = (p: string) => lines.find((l) => l.startsWith(`${p}:`));
    check("digest: waived on maxAttempts cap", res === undefined && settleState.waivedKey.length > 0);
    check("digest: regular file hashed via chunked SHA-1", lineFor(regFile) === `${regFile}:${expectedSha1}`);
    check("digest: multi-chunk (>64KiB) regular file hashed accurately", lineFor(multiChunkFile) === `${multiChunkFile}:${expectedMultiSha1}`);
    check("digest: symlink rejected by O_NOFOLLOW -> :missing (never follows target)", lineFor(symFile) === `${symFile}:missing`);
    check("digest: directory skipped via !st.isFile() -> :nonfile", lineFor(subDir) === `${subDir}:nonfile`);
    check("digest: >4MB file uses mtimeNs:size metadata key", lineFor(bigFile) === `${bigFile}:${bigStat.mtimeNs}:${bigStat.size}`);
    if (hasFifo) {
      check("digest: FIFO opened non-blocking and skipped -> :nonfile", lineFor(fifoPath) === `${fifoPath}:nonfile`);
    }
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    try { fs.unlinkSync(ledgerPath); } catch { /* ignore */ }
  }
}

// Stage 6 regression: handleToolResult preserves lazy getters, \n joining, advisory ordering/dedup, edited paths, and 16KiB/32-item bounds
{
  const { handleToolResult } = await import("./guard-hub-runtime");
  const { LoopGuardTracker } = await import("./loop-guard-core");
  const { LoopController } = await import("./loop-controller-core");

  const tracker1 = new LoopGuardTracker();
  const edited1 = new Set<string>();
  const pending1: string[] = [];
  const outputs1: string[] = [];
  let contentRead = false;
  let resultRead = false;
  const lazyBash = {
    toolName: "bash",
    input: { command: "git status" },
    isError: false,
    get content() {
      contentRead = true;
      return "should not read";
    },
    get result() {
      resultRead = true;
      return { exitCode: 0 };
    },
  };
  const r1 = handleToolResult(lazyBash, { cwd: "/repo" }, {
    tracker: tracker1,
    edited: edited1,
    pendingTurnAdvisories: pending1,
    runningControllers: () => [],
    turnToolOutputs: outputs1,
    setExitCode: () => {},
  });
  check("handleToolResult: lazy-getter invariant skips both event.content and event.result when !isError and no goal loop", r1 === undefined && !contentRead && !resultRead);

  // Error array content \n-joining with missing/empty .text + pending advisory dedup
  const tracker2 = new LoopGuardTracker({ failThreshold: 1 });
  const pending2 = ["note-A", "note-A"];
  const recordedErrors: string[] = [];
  const origRecord = tracker2.recordToolOutcome.bind(tracker2);
  tracker2.recordToolOutcome = (info, isErr) => {
    if (info.errorMessage !== undefined) recordedErrors.push(info.errorMessage);
    return origRecord(info, isErr);
  };
  const errRes = handleToolResult(
    {
      toolName: "bash",
      input: { command: "false" },
      isError: true,
      content: [{ text: "line1" }, {}, { text: "" }, { text: "line2" }],
    },
    { cwd: "/repo" },
    {
      tracker: tracker2,
      edited: new Set<string>(),
      pendingTurnAdvisories: pending2,
      runningControllers: () => [],
      turnToolOutputs: [],
      setExitCode: () => {},
    },
  );
  check(
    "handleToolResult: preserves array content \\n-joining with empty/missing text and advisory ordering/dedup",
    recordedErrors[0] === "line1\n\n\nline2" &&
      Array.isArray(errRes?.content) &&
      errRes.content[errRes.content.length - 1]?.text.includes("note-A") &&
      errRes.content[errRes.content.length - 1]?.text.indexOf("note-A") === errRes.content[errRes.content.length - 1]?.text.lastIndexOf("note-A"),
  );

  // Goal loop bounds (16 KiB tail slice and 32-item cap) + extractWrittenPaths edited set
  const ctrl = new LoopController();
  const tracker3 = new LoopGuardTracker();
  const edited3 = new Set<string>();
  const outputs3: string[] = Array.from({ length: 32 }, (_, i) => `old-${i}`);
  let lastExit: number | undefined;
  const longText = `${"A".repeat(20_000)}TAIL`;
  handleToolResult(
    {
      toolName: "write",
      input: { path: "rel/file.ts", paths: ["extra/one.ts"] },
      isError: false,
      result: { exitCode: 7, content: [{ text: longText }] },
    },
    { cwd: "/repo" },
    {
      tracker: tracker3,
      edited: edited3,
      pendingTurnAdvisories: [],
      runningControllers: () => [ctrl],
      turnToolOutputs: outputs3,
      setExitCode: (c) => { lastExit = c; },
    },
  );
  check(
    "handleToolResult: goal loop enforces 16KiB/32-item bounds, exitCode, and extractWrittenPaths edited tracking",
    lastExit === 7 &&
      outputs3.length === 32 &&
      outputs3[0] === "old-1" &&
      outputs3[31].length === 16_384 &&
      outputs3[31].endsWith("TAIL") &&
      edited3.has("/repo/rel/file.ts") &&
      edited3.has("/repo/extra/one.ts"),
  );
}

console.log(`\nstop-verify: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
