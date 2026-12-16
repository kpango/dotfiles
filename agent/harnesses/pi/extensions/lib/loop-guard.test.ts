import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  LoopGuardTracker,
  buildLocalContextSummary,
  extractEditTargetPaths,
  isVerificationBashCommand,
  normalizeErrorLine,
  normalizeTargetPath,
  parseEditPayloadPaths,
} from "./loop-guard-core";

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean, detail?: string) {
  if (cond) pass++;
  else {
    fail++;
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
  }
}

const t = new LoopGuardTracker({ editThreshold: 3, failThreshold: 3, turnBudget: 10 });
const fileA = path.join(os.tmpdir(), "demo-a.go");

// Read-Guard checks
check("Read-Guard skips new files not yet on disk", t.checkBlindEdit(fileA, false) === null);
check("Read-Guard flags blind edit on existing unread file", Boolean(t.checkBlindEdit(fileA, true)?.includes("Read-Guard")));
t.recordRead(fileA);
check("Read-Guard passes once file is read", t.checkBlindEdit(fileA, true) === null);

// Doom-Loop edit count + reset on verification
check("edit 1 no warning", t.recordEdit(fileA) === null);
check("edit 2 no warning", t.recordEdit(fileA) === null);
check("edit 3 triggers Doom-Loop notice", Boolean(t.recordEdit(fileA)?.includes("Doom-Loop")));
check("edit 4 warns once per cycle", t.recordEdit(fileA) === null);
t.recordVerificationPass();
check("verification pass clears edit count and unverified flag", !t.snapshot().hasUnverifiedEdits);
check("after verification, edit 1 starts clean", t.recordEdit(fileA) === null);

// Consecutive failure detection + 3-state circuit breaker (CLOSED -> REFLECTING -> OPEN)
check("fail 1 clean (CLOSED)", t.recordToolOutcome({ toolName: "bash", command: "go test ./..." }, true) === null && t.getCircuitState() === "CLOSED");
check("fail 2 clean (REFLECTING)", t.recordToolOutcome({ toolName: "bash", command: "go test ./..." }, true) === null && t.getCircuitState() === "REFLECTING");
check("fail 3 triggers repeated failure and OPEN state", Boolean(t.recordToolOutcome({ toolName: "bash", command: "go test ./..." }, true)?.includes("Repeated failure")) && t.getCircuitState() === "OPEN");
check("checkCircuitOpen blocks identical duplicate failing call while OPEN", Boolean(t.checkCircuitOpen({ toolName: "bash", command: "go test ./..." })?.includes("Circuit OPEN")));
check("checkCircuitOpen resets when command changes", t.checkCircuitOpen({ toolName: "bash", command: "go test ./pkg/foo" }) === null && t.getCircuitState() === "CLOSED");
t.recordToolOutcome({ toolName: "bash", command: "bun test" }, true);
t.recordToolOutcome({ toolName: "bash", command: "bun test" }, true);
t.recordToolOutcome({ toolName: "bash", command: "bun test" }, true);
t.resetCircuit();
check("resetCircuit returns OPEN breaker to CLOSED", t.getCircuitState() === "CLOSED" && t.checkCircuitOpen({ toolName: "bash", command: "bun test" }) === null);

// Passing verification via bash tool outcome resets edit state
t.recordEdit(fileA);
t.recordToolOutcome({ toolName: "bash", command: "go test ./..." }, false);
check("passing test command clears unverified edits", !t.snapshot().hasUnverifiedEdits);

// Turn budget check
t.recordEdit(fileA);
check("turn budget silent before window", t.checkTurnBudget(4) === null);
check("turn budget advises within <=5 turns remaining", Boolean(t.checkTurnBudget(6)?.includes("Turn Budget")));
check("turn budget advises only once", t.checkTurnBudget(7) === null);

// Path & verification command helpers
check("normalizeTargetPath strips hashline wrapper", normalizeTargetPath("[pkg/a.go#a1b2]", "/repo") === "/repo/pkg/a.go");
check("isVerificationBashCommand matches go test", isVerificationBashCommand("go test ./..."));
check("isVerificationBashCommand ignores cat", !isVerificationBashCommand("cat README.md"));

// Local context summary does not throw
const summary = buildLocalContextSummary(process.cwd());
check("buildLocalContextSummary includes Toolchains", summary.includes("Toolchains:"));

// Wave 3: unified edit payload path extraction (ast_edit, file_path, paths[], hashline) + Context-Rot warning
const extracted = extractEditTargetPaths(
  "edit",
  { file_path: "src/a.ts", paths: ["src/b.ts"], input: "[src/c.ts#abcd]\n+foo\n*** Update File: src/d.ts\n" },
  "/repo",
);
check("extractEditTargetPaths extracts file_path, paths[], hashline, and apply_patch", extracted.length === 4 && extracted.includes("/repo/src/c.ts") && extracted.includes("/repo/src/d.ts"));
const astTargets = extractEditTargetPaths("ast_edit", { paths: ["pkg/x.go", "pkg/y.go"] }, "/repo");
check("extractEditTargetPaths extracts ast_edit paths[]", astTargets.length === 2 && astTargets[0] === "/repo/pkg/x.go");

check("checkContextRot silent below 75%", t.checkContextRot(100_000, 180_000) === null);
check("checkContextRot warns at >=75% with unverified edits", Boolean(t.checkContextRot(140_000, 180_000)?.includes("Context-Rot")));
check("checkContextRot advises once per cycle", t.checkContextRot(150_000, 180_000) === null);

// Round 76: error normalization stripping ANSI/divider/PID/timestamp/hex/duration + || true bypass guard
const errA = normalizeErrorLine("\n===\n\x1b[31m2026-11-29T01:22:00Z pid=4123 addr=0x7fff1234abcd failed in 142ms at /tmp/run-xyz/a.txt\x1b[0m");
const errB = normalizeErrorLine("\n---\n\x1b[31m2026-11-29T01:25:11Z pid=9987 addr=0x7fffdeadbeef failed in 9.5s at /tmp/run-999/a.txt\x1b[0m");
check("Round 76: normalizeErrorLine strips ANSI, dividers, timestamps, PIDs, hex, /tmp, durations identically", errA === errB && errA.includes("<ts>") && errA.includes("<pid>") && errA.includes("<hex>") && errA.includes("<dur>"));
check("Round 76: isVerificationBashCommand rejects || true and || : bypasses", !isVerificationBashCommand("go test ./... || true") && !isVerificationBashCommand("pytest || :"));

// Round 77: half-open REFLECTING probe re-trip escalates cooldown & quoted apply_patch headers stripped
const probeTracker = new LoopGuardTracker({ failThreshold: 2, openCooldownMs: 1000, openCooldownBlocks: 3 });
probeTracker.recordToolOutcome({ toolName: "bash", command: "make check" }, true, 1000);
probeTracker.recordToolOutcome({ toolName: "bash", command: "make check" }, true, 1000);
check("Round 77: 2 failures open circuit at t=1000", probeTracker.getCircuitState() === "OPEN");
check("Round 77: after cooldown elapses (t=2000), checkCircuitOpen transitions OPEN -> REFLECTING", probeTracker.checkCircuitOpen({ toolName: "bash", command: "make check" }, 2000) === null && probeTracker.getCircuitState() === "REFLECTING");
probeTracker.recordToolOutcome({ toolName: "bash", command: "make check" }, true, 2000);
check("Round 77: failed half-open probe re-trips OPEN with escalated 2x cooldown (still blocked at t=3500)", Boolean(probeTracker.checkCircuitOpen({ toolName: "bash", command: "make check" }, 3500)?.includes("Circuit OPEN")));
const quotedPatch = extractEditTargetPaths("apply_patch", { input: '*** Update File: "src/quoted path.ts"\n' }, "/repo");
check("Round 77: parseEditPayloadPaths strips quotes on *** Update File headers", quotedPatch.length === 1 && quotedPatch[0] === "/repo/src/quoted path.ts");

// Streaming parseEditPayloadPaths: BOM, CRLF, unified diff, patch headers, input -> _input order
const bomCrlfPaths = parseEditPayloadPaths({
  input: [
    "\uFEFF+[ignored-bom-plus.ts]",
    "[src/a.ts#1a2b]",
    "+[ignored-added.ts]",
    "+*** Add File: src/ignored-diff-add.ts",
    "¶¶ src/pilcrow.ts#c0de",
    "*** Add File: src/added.ts",
    "*** Delete File: 'src/deleted.ts'",
    "*** Move to: src/moved.ts",
    '*** Edit File: "src/edited space.ts" all',
    "MV: src/mv-colon.ts",
    "MV src/mv-space.ts",
  ].join("\r\n"),
  _input: "\uFEFF[src/from-underscore.ts#beef]",
});
check(
  "parseEditPayloadPaths streams BOM, CRLF, unified diff skips, all patch headers, and input -> _input order",
  JSON.stringify(bomCrlfPaths) ===
    JSON.stringify([
      "src/a.ts",
      "src/pilcrow.ts",
      "src/added.ts",
      "src/deleted.ts",
      "src/moved.ts",
      "src/edited space.ts",
      "src/mv-colon.ts",
      "src/mv-space.ts",
      "src/from-underscore.ts",
    ]),
  JSON.stringify(bomCrlfPaths),
);
const bomOnlyAtIndex0 = parseEditPayloadPaths({ input: "\uFEFF[src/first.ts]\r\n\uFEFF[src/second.ts]\r\n" });
check(
  "parseEditPayloadPaths strips leading BOM at index 0 and handles trailing CRLF",
  JSON.stringify(bomOnlyAtIndex0) === JSON.stringify(["src/first.ts", "src/second.ts"]),
  JSON.stringify(bomOnlyAtIndex0),
);

// Streaming normalizeErrorLine: ANSI-wrapped dividers, CRLF, standalone CR, repeated /g calls
const ansiDividerErr = normalizeErrorLine(
  "\x1b[33m=====\x1b[0m\r\n\x1b[90m---\x1b[0m\r\n\x1b[36m   \x1b[0m\r\n\x1b[31mFAIL   12:34:56  [pid=42]  0xdeadbeef  in  12ms\x1b[0m\r\nsecond line ignored",
);
check(
  "normalizeErrorLine skips ANSI-wrapped dividers/blanks with CRLF and early-exits on first meaningful line",
  ansiDividerErr === "FAIL <time> [pid=<pid>] <hex> in <dur>",
  ansiDividerErr,
);
const ansiDividerErrRepeat = normalizeErrorLine(
  "\x1b[33m=====\x1b[0m\r\n\x1b[31mFAIL   23:59:59  [pid=99]  0x1234abcd  in  3.2s\x1b[0m\r\nother",
);
check(
  "normalizeErrorLine hoisted /g regexes produce consistent results across repeated calls",
  ansiDividerErrRepeat === ansiDividerErr,
  ansiDividerErrRepeat,
);
check(
  "normalizeErrorLine does not split on standalone CR inside a line",
  normalizeErrorLine("foo\rbar\nbaz") === "foo bar",
  normalizeErrorLine("foo\rbar\nbaz"),
);
check(
  "normalizeErrorLine returns empty string for ANSI dividers and whitespace only",
  normalizeErrorLine("\x1b[33m===\x1b[0m\r\n___\r\n\x1b[0m   ") === "",
);

// isVerificationBashCommand hoisted regex coverage
check(
  "isVerificationBashCommand matches verification commands and scripts",
  isVerificationBashCommand("go vet ./...") &&
    isVerificationBashCommand("cargo clippy") &&
    isVerificationBashCommand("bun run test") &&
    isVerificationBashCommand("cd pkg && pytest") &&
    isVerificationBashCommand("golangci-lint run") &&
    isVerificationBashCommand("bash -n script.sh") &&
    isVerificationBashCommand("nix-instantiate --eval") &&
    isVerificationBashCommand("ruff check .") &&
    isVerificationBashCommand("./agent/scripts/test-catalog-health.sh") &&
    isVerificationBashCommand("bash agent/scripts/validate-harness.sh"),
);
check(
  "isVerificationBashCommand rejects empty strings and semicolon/or bypasses",
  !isVerificationBashCommand("") &&
    !isVerificationBashCommand("   ") &&
    !isVerificationBashCommand("go test ./...; true") &&
    !isVerificationBashCommand("make test; :") &&
    !isVerificationBashCommand("cargo test || true"),
);

// buildLocalContextSummary pure-JS PATH resolution + streaming dirty counter
const origPath = process.env.PATH;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "loop-guard-path-"));
try {
  const dirA = path.join(tmpRoot, "bin-a");
  const dirB = path.join(tmpRoot, "bin-b");
  const targetDir = path.join(tmpRoot, "targets");
  const nonGitDir = path.join(tmpRoot, "non-git");
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
  fs.mkdirSync(targetDir);
  fs.mkdirSync(nonGitDir);

  // Executable file in dirA
  const goBin = path.join(dirA, "go");
  fs.writeFileSync(goBin, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(goBin, 0o755);

  // Executable directory named "rustc" in dirA (must NOT match), real executable in dirB (fallback must match)
  const rustcDir = path.join(dirA, "rustc");
  fs.mkdirSync(rustcDir, { mode: 0o755 });
  const rustcBin = path.join(dirB, "rustc");
  fs.writeFileSync(rustcBin, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(rustcBin, 0o755);

  // Non-executable file in dirA (must NOT match)
  const bunNonExec = path.join(dirA, "bun");
  fs.writeFileSync(bunNonExec, "not executable\n");
  fs.chmodSync(bunNonExec, 0o644);

  // Symlink to executable file outside PATH (must match via statSync following symlinks)
  const realPython = path.join(targetDir, "real-python3");
  fs.writeFileSync(realPython, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(realPython, 0o755);
  fs.symlinkSync(realPython, path.join(dirB, "python3"));

  // Broken symlink, symlink to dir, symlink to non-executable file (all must NOT match)
  fs.symlinkSync(path.join(targetDir, "does-not-exist"), path.join(dirA, "make"));
  fs.symlinkSync(rustcDir, path.join(dirA, "nix"));
  fs.symlinkSync(bunNonExec, path.join(dirA, "docker"));

  process.env.PATH = `${path.delimiter}${dirA}${path.delimiter}${path.delimiter}${dirA}${path.delimiter}${dirB}${path.delimiter}`;
  const customPathSummary = buildLocalContextSummary(nonGitDir);
  check(
    "buildLocalContextSummary resolves executable files & symlinks, skips dirs/non-exec/broken symlinks/empty PATH segments",
    customPathSummary.includes("Toolchains: go, rustc, python3") && customPathSummary.includes("(non-git)"),
    customPathSummary,
  );

  process.env.PATH = `${path.delimiter}${path.delimiter}`;
  const emptyPathSummary = buildLocalContextSummary(nonGitDir);
  check(
    "buildLocalContextSummary reports (none detected) for empty PATH segments without probing '.'",
    emptyPathSummary.includes("Toolchains: (none detected)"),
    emptyPathSummary,
  );

  // Verify streaming git status --short line counter (0 dirty vs 2 dirty)
  process.env.PATH = origPath;
  const gitRepoDir = path.join(tmpRoot, "git-repo");
  fs.mkdirSync(gitRepoDir);
  execFileSync("git", ["init", "-q"], { cwd: gitRepoDir, stdio: "ignore" });
  execFileSync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-q", "-m", "init"],
    { cwd: gitRepoDir, stdio: "ignore" },
  );
  const cleanGitSummary = buildLocalContextSummary(gitRepoDir);
  check(
    "buildLocalContextSummary counts 0 dirty lines on clean git repo",
    cleanGitSummary.includes(", 0 dirty)"),
    cleanGitSummary,
  );
  fs.writeFileSync(path.join(gitRepoDir, "a.txt"), "one\n");
  fs.writeFileSync(path.join(gitRepoDir, "b.txt"), "two\n");
  const dirtyGitSummary = buildLocalContextSummary(gitRepoDir);
  check(
    "buildLocalContextSummary counts 2 dirty lines on dirty git repo",
    dirtyGitSummary.includes(", 2 dirty)"),
    dirtyGitSummary,
  );
} finally {
  process.env.PATH = origPath;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nloop-guard: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
