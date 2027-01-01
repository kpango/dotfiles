import {
  budgetBranchReviewDiff,
  formatSessionSearchResults,
  parsePorcelainPaths,
  searchSessionFiles,
} from "../session-hub";
import {
  runBranchReviewCommand,
  runHandoffExportCommand,
  type SessionHubMutableState,
} from "./session-hub-runtime";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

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

// 1. Create temporary sessions directory
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sessions-test-"));
fs.writeFileSync(
  path.join(tmpDir, "session-1.json"),
  JSON.stringify({
    messages: [{ role: "user", content: "How do I optimize AVX-512 distance kernels in Go?" }],
  })
);
fs.writeFileSync(
  path.join(tmpDir, "session-2.json"),
  JSON.stringify({
    messages: [{ role: "user", content: "Implement Vald Law 5 error propagation fix" }],
  })
);

// 2. Search session files
const avxResults = searchSessionFiles(tmpDir, "AVX-512");
check("searchSessionFiles matches session-1.json", avxResults.length === 1 && avxResults[0].sessionFile === "session-1.json");
check("searchSessionFiles includes matched snippet", avxResults[0].matchedText.includes("AVX-512"));

const valdResults = searchSessionFiles(tmpDir, "vald law");
check("searchSessionFiles is case-insensitive", valdResults.length === 1 && valdResults[0].sessionFile === "session-2.json");

// 3. Format results
const formatted = formatSessionSearchResults(avxResults, "AVX-512");
check("formatSessionSearchResults contains session title", formatted.includes("session-1.json"));
check("formatSessionSearchResults handles empty results", formatSessionSearchResults([], "missing").includes("No historical sessions"));

// 4. Newest-first ordering: make both files contain a common marker and give
//    the alphabetically-LATER file (session-2.json) a NEWER mtime, so
//    truncation at maxResults=1 must prefer session-2.json — a name-ascending
//    sort (the old behavior) would return session-1.json instead.
fs.appendFileSync(
  path.join(tmpDir, "session-1.json"),
  JSON.stringify({ marker: "shared-search-token" })
);
fs.appendFileSync(
  path.join(tmpDir, "session-2.json"),
  JSON.stringify({ marker: "shared-search-token" })
);
const now = Date.now();
fs.utimesSync(path.join(tmpDir, "session-1.json"), new Date(now), new Date(now));
fs.utimesSync(path.join(tmpDir, "session-2.json"), new Date(now), new Date(now + 10_000));
const ordered = searchSessionFiles(tmpDir, "shared-search-token", 1);
check(
  "searchSessionFiles prefers newest session on truncation",
  ordered.length === 1 && ordered[0].sessionFile === "session-2.json"
);
check("searchSessionFiles includes timestamp", typeof ordered[0]?.timestamp === "string" && ordered[0].timestamp.length > 0);

// 5. Symlinks, FIFOs, and non-regular files must be skipped safely
const outsideFile = path.join(tmpDir, "outside-secret.txt");
fs.writeFileSync(outsideFile, "symlink-hidden-token");
fs.symlinkSync(outsideFile, path.join(tmpDir, "symlink-session.json"));
fs.symlinkSync(path.join(tmpDir, "missing-target.json"), path.join(tmpDir, "dangling.jsonl"));
fs.mkdirSync(path.join(tmpDir, "subdir-trap.json"));
try {
  execFileSync("mkfifo", [path.join(tmpDir, "fifo-trap.json")]);
} catch {
  // mkfifo unavailable on non-POSIX hosts
}

const safeResults = searchSessionFiles(tmpDir, "symlink-hidden-token");
check("searchSessionFiles skips symlinked and non-regular session files", safeResults.length === 0);

// 6. Bounded read (>8 MiB) does not OOM and trims incomplete UTF-8 at boundary
{
  const bigDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sessions-big-"));
  try {
    const bigFile = path.join(bigDir, "large.jsonl");
    const prefix = Buffer.from('{"msg":"bounded-search-hit"}\n', "utf-8");
    const padLen = 8 * 1024 * 1024 - prefix.length - 1;
    const filler = Buffer.alloc(padLen, 0x20);
    // Place a 4-byte UTF-8 emoji straddling the 8 MiB cap (1 byte inside, 3 outside)
    const emoji = Buffer.from("😀", "utf-8");
    const tail = Buffer.from('\n{"msg":"beyond-8mb-tail"}\n', "utf-8");
    fs.writeFileSync(bigFile, Buffer.concat([prefix, filler, emoji, tail]));

    const hit = searchSessionFiles(bigDir, "bounded-search-hit");
    check("searchSessionFiles finds match within bounded prefix", hit.length === 1 && hit[0].sessionFile === "large.jsonl");
    check("searchSessionFiles trims incomplete trailing UTF-8 at cap", !hit[0].matchedText.includes("\ufffd"));
    const beyond = searchSessionFiles(bigDir, "beyond-8mb-tail");
    check("searchSessionFiles skips content past bounded cap", beyond.length === 0);
  } finally {
    fs.rmSync(bigDir, { recursive: true, force: true });
  }
}

// 7. parsePorcelainPaths streaming cursor: CRLF and final line without trailing newline
check(
  "parsePorcelainPaths handles CRLF lines",
  JSON.stringify(parsePorcelainPaths('M  "a b.txt"\r\nR  old.txt -> new.txt\r\n')) === JSON.stringify(["a b.txt", "new.txt"]),
);
check(
  "parsePorcelainPaths handles final line without trailing newline",
  JSON.stringify(parsePorcelainPaths("M  first.ts\n?? last-no-nl.ts")) === JSON.stringify(["first.ts", "last-no-nl.ts"]),
);
check(
  "parsePorcelainPaths handles CRLF final line without trailing newline",
  JSON.stringify(parsePorcelainPaths(" M only.go\r")) === JSON.stringify(["only.go"]),
);

// 8. budgetBranchReviewDiff streaming cursor parity: leading preamble, leading \n, CRLF
{
  const preambleAndNewline = `\nPreamble note\r\ndiff --git a/package-lock.json b/package-lock.json\r\n+${"L".repeat(35_000)}\r\ndiff --git a/agent/hooks/pi/security-gate.ts b/agent/hooks/pi/security-gate.ts\r\n+const safe = true;\r\n`;
  const budgeted = budgetBranchReviewDiff(preambleAndNewline, 32_768);
  check(
    "budgetBranchReviewDiff cursor handles leading \\n, preamble, and CRLF",
    budgeted.includes("security-gate.ts") && budgeted.includes("omitted 1 file diff(s)"),
  );
  const singleSection = `preamble without diff marker\n${"x".repeat(40_000)}`;
  check(
    "budgetBranchReviewDiff single-section fallback truncates cleanly",
    budgetBranchReviewDiff(singleSection, 32_768).includes("... [diff truncated at 32KB]"),
  );
}

// 9. runBranchReviewCommand return race & git option injection guard
{
  const makeState = (originLeafId: string | null): SessionHubMutableState => ({
    originLeafId,
    checkpoints: new Map(),
    lastStashHash: null,
    currentEntryId: undefined,
    dirtySinceCheckpoint: false,
    checkpointInFlight: false,
  });
  const notifications: string[] = [];
  const makeCtx = (navigateTree: any) => ({
    cwd: tmpDir,
    ui: {
      notify: (msg: string) => {
        notifications.push(msg);
      },
    },
    navigateTree,
  });

  // Cancel preserves originLeafId
  const cancelState = makeState("leaf-cancel");
  await runBranchReviewCommand({}, "return", makeCtx(async () => ({ cancelled: true })), cancelState, "inst");
  check("runBranchReviewCommand return preserves originLeafId on cancel", cancelState.originLeafId === "leaf-cancel");

  // Throw preserves originLeafId
  const throwState = makeState("leaf-throw");
  let threw = false;
  try {
    await runBranchReviewCommand(
      {},
      "return",
      makeCtx(async () => {
        throw new Error("boom");
      }),
      throwState,
      "inst",
    );
  } catch {
    threw = true;
  }
  check("runBranchReviewCommand return preserves originLeafId on throw", threw && throwState.originLeafId === "leaf-throw");

  // Concurrent overwrite preserves the newer originLeafId
  const raceState = makeState("leaf-old");
  await runBranchReviewCommand(
    {},
    "return",
    makeCtx(async () => {
      raceState.originLeafId = "leaf-newer";
      return { cancelled: false };
    }),
    raceState,
    "inst",
  );
  check("runBranchReviewCommand return does not clobber concurrent originLeafId", raceState.originLeafId === "leaf-newer");

  // Normal completion clears originLeafId
  const okState = makeState("leaf-ok");
  await runBranchReviewCommand({}, "return", makeCtx(async () => ({ cancelled: false })), okState, "inst");
  check("runBranchReviewCommand return clears originLeafId on success", okState.originLeafId === null);

  // Leading '-' base ref is rejected before invoking git
  notifications.length = 0;
  await runBranchReviewCommand({}, "branch:-evil", makeCtx(async () => ({ cancelled: false })), makeState(null), "inst");
  check(
    "runBranchReviewCommand rejects leading '-' git ref",
    notifications.some((m) => m.includes("Invalid base ref: -evil")),
  );
}

// 10. runHandoffExportCommand writes atomically (replaces pre-planted symlink without mutating target)
{
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-handoff-export-"));
  try {
    const targetSecret = path.join(exportDir, "secret-target.txt");
    fs.writeFileSync(targetSecret, "UNTOUCHED", "utf-8");
    const handoffPath = path.join(exportDir, "handoff.md");
    fs.symlinkSync(targetSecret, handoffPath);

    const exportNotices: string[] = [];
    runHandoffExportCommand("file", {
      cwd: exportDir,
      ui: {
        notify: (msg: string) => {
          exportNotices.push(msg);
        },
      },
    });

    check(
      "runHandoffExportCommand replaces symlink atomically without overwriting target",
      fs.readFileSync(targetSecret, "utf-8") === "UNTOUCHED" &&
        !fs.lstatSync(handoffPath).isSymbolicLink() &&
        fs.readFileSync(handoffPath, "utf-8").includes("Agent Handoff Document"),
    );
    check(
      "runHandoffExportCommand leaves no stray temp files",
      fs.readdirSync(exportDir).every((f) => !(f.includes("handoff.md") && f.endsWith(".tmp"))),
    );
  } finally {
    fs.rmSync(exportDir, { recursive: true, force: true });
  }
}

// Cleanup
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\nsession-search: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
