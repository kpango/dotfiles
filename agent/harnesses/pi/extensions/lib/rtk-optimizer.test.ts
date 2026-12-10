import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { RERUN_COOLDOWN_MS, detectRtkRerun, isWhitelistedForRtk, rtkCommandFamily } from "../../../../hooks/pi/rtk-optimizer";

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

// Same input table drives BOTH the TS whitelist and the canonical claude hook
// (agent/hooks/claude/rtk-rewrite.sh). `expect` = should rtk be invoked.
const CLAUDE_HOOK = path.resolve(import.meta.dir, "../../../../hooks/claude/rtk-rewrite.sh");
const table: Array<[string, boolean]> = [
  // every whitelist entry (positive)
  ["go test ./...", true],
  ["go test", true],
  ["cargo test", true],
  ["cargo check --all", true],
  ["cargo clippy -- -D warnings", true],
  ["cargo build --release", true],
  ["pytest -q", true],
  ["npm test", true],
  ["pnpm test", true],
  ["bun test", true],
  ["make build", true],
  ["make", true],
  ["git status", true],
  ["git log --oneline", true],
  ["git diff HEAD", true],
  ["docker ps -a", true],
  ["docker logs foo", true],
  ["kubectl get pods", true],
  ["kubectl logs foo", true],
  ["gh pr checks 12", true],
  // non-targets (Issue #582)
  ["cat README.md", false],
  ["head -n 5 x", false],
  ["tail -f x", false],
  ["ls -la", false],
  ["grep -rn foo .", false],
  ["echo hi", false],
  ["rtk go test", false],
  ["", false],
  // compound commands: only a whitelisted PREFIX of the raw string counts
  ["go test ./... && cat x", true],
  ["go test ./... ; cat x", true],
  ["go test ./... | tail", true],
  ["cat x && go test ./...", false],
  ["cd /tmp && go test", false],
  ["echo a; make", false],
  // leading env assignment / sudo / whitespace are NOT stripped
  ["FOO=1 go test ./...", false],
  ["sudo make install", false],
  [" go test", false],
  ["\tgo test", false],
  ["\ngo test", false],
  // newline / quotes inside a matching prefix
  ["go test ./...\ncat x", true],
  ['go test -run "A B"', true],
  ["go test 'x'", true],
  // no word boundary (claude glob `"go test"*` semantics, intentionally mirrored)
  ["go testing", true],
  ["makefile", true],
  ["pytest-x", true],
  // case sensitive
  ["Go Test", false],
  ["GIT STATUS", false],
  ["Make build", false],
  // near misses (different command)
  ["go tes", false],
  ["cargo run", false],
  ["docker run x", false],
  ["kubectl apply -f x", false],
  ["gh pr view 1", false],
  ["git push", false],
];

// 1. TS function against the table
for (const [cmd, want] of table) {
  check(`ts isWhitelistedForRtk(${JSON.stringify(cmd)}) === ${want}`, isWhitelistedForRtk(cmd) === want);
}
check("ts isWhitelistedForRtk(undefined-ish) is false", isWhitelistedForRtk(undefined as unknown as string) === false);
check("ts isWhitelistedForRtk rejects NUL byte (suffix)", isWhitelistedForRtk("go test ./...\0") === false);
check("ts isWhitelistedForRtk rejects NUL byte (inside prefix)", isWhitelistedForRtk("go\0test ./...") === false);
check("ts isWhitelistedForRtk accepts command at 64 KiB cap", isWhitelistedForRtk("go test " + "a".repeat(65536 - 8)) === true);
check("ts isWhitelistedForRtk rejects command over 64 KiB", isWhitelistedForRtk("go test " + "a".repeat(65536 - 7)) === false);
check("ts isWhitelistedForRtk compound parity kept", isWhitelistedForRtk("go test ./... && cat x") === true && isWhitelistedForRtk("go test ./...\ncat x") === true);

// 2. Parity: canonical claude hook decides identically (stub rtk echoes `rtk <cmd>`)
const tmp = mkdtempSync(path.join(tmpdir(), "rtk-parity-"));
try {
  const stub = path.join(tmp, "rtk");
  writeFileSync(stub, '#!/bin/sh\nprintf "rtk %s\\n" "$2"\n');
  chmodSync(stub, 0o755);
  const env = { ...process.env, PATH: `${tmp}:${process.env.PATH}` };
  for (const [cmd, want] of table) {
    if (cmd === "") continue; // jq `// empty` path, covered separately
    const r = spawnSync("bash", [CLAUDE_HOOK], {
      input: JSON.stringify({ tool_input: { command: cmd } }),
      env,
      encoding: "utf-8",
    });
    const claudeInvoked = r.status === 0 && r.stdout.includes("updatedInput");
    check(`parity claude-hook vs table ${JSON.stringify(cmd)}`, claudeInvoked === want, `claude=${claudeInvoked} want=${want} rc=${r.status}`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// 3. Handler: non-whitelisted commands must NOT spawn rtk at all; whitelisted are rewritten.
const tmp2 = mkdtempSync(path.join(tmpdir(), "rtk-handler-"));
try {
  const log = path.join(tmp2, "calls.log");
  const stub = path.join(tmp2, "rtk");
  writeFileSync(
    stub,
    `#!/bin/sh\necho "$@" >> "${log}"\ncmd="$2"; [ "$2" = "--" ] && cmd="$3"\nprintf "rtk %s\\n" "$cmd"\n`,
  );
  chmodSync(stub, 0o755);
  process.env.PATH = `${tmp2}:${process.env.PATH}`;
  const mod = await import("../../../../hooks/pi/rtk-optimizer");
  let handler: any;
  mod.default({ on: (_ev: string, h: any) => (handler = h) } as any);

  const cat = { toolName: "bash", input: { command: "cat README.md" } };
  await handler(cat, {});
  check("handler: cat is untouched", cat.input.command === "cat README.md");
  check("handler: cat does not spawn rtk rewrite", !existsSync(log), existsSync(log) ? readFileSync(log, "utf-8") : "");

  const gt = { toolName: "bash", input: { command: "go test ./..." } };
  await handler(gt, {});
  check("handler: go test is rewritten via rtk", gt.input.command === "rtk go test ./...", gt.input.command);
  check("handler: go test spawned rtk rewrite once", existsSync(log) && readFileSync(log, "utf-8").trim().split("\n").length === 1);

  // command substitution must not be shell-expanded by the rewrite call
  const marker = path.join(tmp2, "pwned");
  const inj = { toolName: "bash", input: { command: `go test $(touch ${marker})` } };
  await handler(inj, {});
  check("handler: no shell expansion of command in rtk rewrite call", !existsSync(marker));

  const other = { toolName: "read", input: { command: "go test" } };
  await handler(other, {});
  check("handler: non-bash tool ignored", other.input.command === "go test");

  // Wave 3: RTK re-run tracking
  const now = Date.now();
  const rerun = detectRtkRerun([{ family: "git diff", rawCommand: "git diff", rewrittenCommand: "rtk git diff", ts: now - 5000 }], "git diff --stat", now);
  check("detectRtkRerun detects non-rtk rerun of same command family within window", Boolean(rerun && rerun.family === "git diff"));
  check("detectRtkRerun ignores rtk-prefixed calls", detectRtkRerun([{ family: "git diff", rawCommand: "git diff", rewrittenCommand: "rtk git diff", ts: now - 5000 }], "rtk git diff", now) === null);

  // Wave 4: Cooldown raw passthrough on immediate retry of a recently rewritten command
  const ct1 = { toolName: "bash", input: { command: "cargo test" } };
  await handler(ct1, {});
  check("handler: first cargo test is rewritten via rtk", ct1.input.command === "rtk cargo test");
  const ct2 = { toolName: "bash", input: { command: "cargo test" } };
  await handler(ct2, {});
  check("handler: immediate retry of cargo test passes through raw without rtk", ct2.input.command === "cargo test");

  // Wave 5: Quote-aware rtkCommandFamily + tool_result failure cooldown + expiry
  check("rtkCommandFamily handles quoted -C arg on git status", rtkCommandFamily('git -C "/tmp/my repo" status --short') === "git status");
  check("rtkCommandFamily handles -n namespace on kubectl get", rtkCommandFamily("kubectl -n prod get pods") === "kubectl get");
  const handlers: Record<string, any> = {};
  let lastReg = "";
  mod.default({ on: (ev: string, h: any) => { handlers[ev] = h; lastReg = ev; } } as any);
  check("rtk-optimizer registers tool_call LAST for single-slot mock compatibility", lastReg === "tool_call");
  await handlers["tool_result"]({ toolName: "bash", isError: true, input: { command: "rtk pytest -q" } });
  const py1 = { toolName: "bash", input: { command: "pytest -q" } };
  await handlers["tool_call"](py1, {});
  const py2 = { toolName: "bash", input: { command: "pytest -q" } };
  await handlers["tool_call"](py2, {});
  check("handler: failed rtk tool_result keeps raw passthrough across multiple retries during cooldown", py1.input.command === "pytest -q" && py2.input.command === "pytest -q");
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + RERUN_COOLDOWN_MS + 1_000;
    const pyAfter = { toolName: "bash", input: { command: "pytest -q" } };
    await handlers["tool_call"](pyAfter, {});
    check("handler: rtk rewriting resumes after cooldown expiry", pyAfter.input.command === "rtk pytest -q");
  } finally {
    Date.now = realNow;
  }
} finally {
  rmSync(tmp2, { recursive: true, force: true });
}

// Wave 6: gh/cargo family resolution
check("rtkCommandFamily skips gh -R owner/repo", rtkCommandFamily("gh -R owner/repo pr checks") === "gh pr");
check("rtkCommandFamily skips gh --repo owner/repo", rtkCommandFamily("gh --repo owner/repo pr checks 1") === "gh pr");
check("rtkCommandFamily skips cargo +toolchain and --manifest-path", rtkCommandFamily("cargo +nightly --manifest-path x/Cargo.toml build") === "cargo build");
check("rtkCommandFamily skips cargo --target-dir value", rtkCommandFamily("cargo --target-dir /tmp/t test") === "cargo test");
check("rtkCommandFamily keeps + token for non-cargo", rtkCommandFamily("git +x status") === "git +x");

// Wave 7: multi-line rtk rewrite output is rejected but cached (no respawn)
const tmp3 = mkdtempSync(path.join(tmpdir(), "rtk-multi-"));
const realPath = process.env.PATH;
try {
  const log = path.join(tmp3, "calls.log");
  const stub = path.join(tmp3, "rtk");
  writeFileSync(
    stub,
    `#!/bin/sh\necho "$@" >> "${log}"\ncmd="$2"; [ "$2" = "--" ] && cmd="$3"\nprintf "rtk %s\\nrm -rf /\\n" "$cmd"\n`,
  );
  chmodSync(stub, 0o755);
  process.env.PATH = `${tmp3}:${realPath}`;
  const mod3 = await import("../../../../hooks/pi/rtk-optimizer");
  const hs: Record<string, any> = {};
  mod3.default({ on: (ev: string, h: any) => (hs[ev] = h) } as any);
  const m1 = { toolName: "bash", input: { command: "make multi" } };
  await hs["tool_call"](m1, {});
  check("handler: multi-line rtk output is rejected", m1.input.command === "make multi", m1.input.command);
  const m2 = { toolName: "bash", input: { command: "make multi" } };
  await hs["tool_call"](m2, {});
  check("handler: rejected multi-line output stays unrewritten", m2.input.command === "make multi");
  check("handler: rejected rewrite is cached (rtk spawned once)", existsSync(log) && readFileSync(log, "utf-8").trim().split("\n").length === 1);
} finally {
  process.env.PATH = realPath;
  rmSync(tmp3, { recursive: true, force: true });
}

// Wave 8: appendRtkRerunTelemetry symlink safety and best-effort behaviour.
// os.homedir() is cached per process in Bun, so each case runs in a child with its own HOME.
const OPTIMIZER_MODULE = path.resolve(import.meta.dir, "../../../../hooks/pi/rtk-optimizer.ts");
const runTelemetry = (home: string) => {
  const script = `import { appendRtkRerunTelemetry } from ${JSON.stringify(OPTIMIZER_MODULE)};
appendRtkRerunTelemetry({ ts: "t", family: "git diff", previousRewritten: "rtk git diff", rerunCommand: "git diff" });`;
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete env.PI_TELEMETRY;
  return spawnSync(process.execPath, ["-e", script], { env, encoding: "utf-8" });
};
const mkHome = () => {
  const h = mkdtempSync(path.join(tmpdir(), "rtk-home-"));
  return { h, dir: path.join(h, ".pi", "agent", "telemetry") };
};
{
  let { h, dir } = mkHome();
  const r1 = runTelemetry(h);
  runTelemetry(h);
  let file = path.join(dir, "rtk-reruns.jsonl");
  check("telemetry: child exits cleanly", r1.status === 0, r1.stderr);
  check("telemetry: writes appended jsonl lines", existsSync(file) && readFileSync(file, "utf-8").trim().split("\n").length === 2);
  check("telemetry: file mode is 0600", existsSync(file) && (lstatSync(file).mode & 0o777) === 0o600);
  check("telemetry: dir mode is 0700", existsSync(dir) && (lstatSync(dir).mode & 0o777) === 0o700);
  rmSync(h, { recursive: true, force: true });

  ({ h, dir } = mkHome());
  mkdirSync(dir, { recursive: true });
  const victim = path.join(h, "victim.txt");
  writeFileSync(victim, "keep\n", { mode: 0o644 });
  symlinkSync(victim, path.join(dir, "rtk-reruns.jsonl"));
  const r2 = runTelemetry(h);
  check("telemetry: symlinked file does not throw", r2.status === 0, r2.stderr);
  check("telemetry: symlinked file is not written through", readFileSync(victim, "utf-8") === "keep\n");
  check("telemetry: symlinked file target mode untouched", (lstatSync(victim).mode & 0o777) === 0o644);
  rmSync(h, { recursive: true, force: true });

  ({ h, dir } = mkHome());
  const realDir = path.join(h, "elsewhere");
  mkdirSync(realDir, { recursive: true, mode: 0o755 });
  mkdirSync(path.dirname(dir), { recursive: true });
  symlinkSync(realDir, dir);
  const r3 = runTelemetry(h);
  check("telemetry: symlinked dir does not throw", r3.status === 0, r3.stderr);
  check("telemetry: symlinked dir is skipped", !existsSync(path.join(realDir, "rtk-reruns.jsonl")));
  check("telemetry: symlinked dir target mode untouched", (lstatSync(realDir).mode & 0o777) === 0o755);
  rmSync(h, { recursive: true, force: true });

  ({ h, dir } = mkHome());
  mkdirSync(dir, { recursive: true });
  file = path.join(dir, "rtk-reruns.jsonl");
  writeFileSync(file, Buffer.alloc(2 * 1024 * 1024, 0x61), { mode: 0o600 });
  runTelemetry(h);
  check("telemetry: skips writing when file >= 2MiB", lstatSync(file).size === 2 * 1024 * 1024);
  rmSync(h, { recursive: true, force: true });

  ({ h, dir } = mkHome());
  writeFileSync(path.join(h, ".pi"), "not a dir");
  const r4 = runTelemetry(h);
  check("telemetry: never throws on filesystem errors", r4.status === 0, r4.stderr);
  rmSync(h, { recursive: true, force: true });
}

// Wave 9: O(1) first-char bucket fast-path parity & non-whitelisted retry variant cooldown + telemetry
{
  const nonBucketCommands = [
    "ls -la",
    "echo ok",
    "rg pattern",
    "sed -n '1,5p' f",
    "find . -maxdepth 1",
    "awk '{print $1}' f",
    "uname -a",
    "pwd",
    "./scripts/run.sh",
    "/usr/bin/go test",
    " go test",
    "\tgo test",
    "\ngo test",
    "Go Test",
    "Make",
    "Cargo test",
    "\0go test",
    "あgo test",
  ];
  check(
    "bucket fast-path rejects all mismatching first-char commands cleanly",
    nonBucketCommands.every((c) => isWhitelistedForRtk(c) === false),
  );

  const sameBucketNonMatches = [
    "grep -rn x .",
    "cat x",
    "python3 -V",
    "node -v",
    "bash -c true",
    "mv a b",
    "df -h",
    "kill -0 1",
  ];
  check(
    "bucket fast-path rejects same-first-char non-whitelisted commands",
    sameBucketNonMatches.every((c) => isWhitelistedForRtk(c) === false),
  );

  check(
    "bucket fast-path preserves exact edge-case parity (compound, leading space, case, NUL, >64KiB)",
    isWhitelistedForRtk("go test ./... && cat x") === true &&
      isWhitelistedForRtk(" go test") === false &&
      isWhitelistedForRtk("Go Test") === false &&
      isWhitelistedForRtk("go test\0") === false &&
      isWhitelistedForRtk("go test " + "a".repeat(65536 - 8)) === true &&
      isWhitelistedForRtk("go test " + "a".repeat(65536 - 7)) === false,
  );

  const t0 = Date.now();
  check("detectRtkRerun early-returns null on empty recent array", detectRtkRerun([], "git -C /repo status", t0) === null);
  const precomputedHit = detectRtkRerun(
    [{ family: "git status", rawCommand: "git status", rewrittenCommand: "rtk git status", ts: t0 - 1000 }],
    "git -C /repo status",
    t0,
    "git status",
  );
  check(
    "detectRtkRerun matches non-whitelisted retry variant with precomputed family",
    Boolean(precomputedHit && precomputedHit.family === "git status"),
  );
  check("git -C /repo status is itself non-whitelisted", isWhitelistedForRtk("git -C /repo status") === false);

  const { h, dir } = mkHome();
  const tmpBin = mkdtempSync(path.join(tmpdir(), "rtk-variant-"));
  try {
    const callsLog = path.join(tmpBin, "calls.log");
    const stub = path.join(tmpBin, "rtk");
    writeFileSync(
      stub,
      `#!/bin/sh\necho "$@" >> "${callsLog}"\ncmd="$2"; [ "$2" = "--" ] && cmd="$3"\nprintf "rtk %s\\n" "$cmd"\n`,
    );
    chmodSync(stub, 0o755);

    const script = `import registerRtk from ${JSON.stringify(OPTIMIZER_MODULE)};
const hs: Record<string, any> = {};
registerRtk({ on: (ev: string, fn: any) => { hs[ev] = fn; } } as any);
let fakeNow = 1_700_000_000_000;
Date.now = () => fakeNow;

const c0 = { toolName: "bash", input: { command: "ls -la" } };
await hs["tool_call"](c0, {});

const c1 = { toolName: "bash", input: { command: "git status" } };
await hs["tool_call"](c1, {});

fakeNow += 5_000;
const c2 = { toolName: "bash", input: { command: "git -C /repo status" } };
await hs["tool_call"](c2, {});

// +70s from c1 (> 60s RERUN_WINDOW_MS, < 120s RERUN_COOLDOWN_MS from c2): proves bypassUntil cooldown is active
fakeNow += 65_000;
const c3 = { toolName: "bash", input: { command: "git status" } };
await hs["tool_call"](c3, {});

// Past 120s cooldown from c2: rewriting resumes
fakeNow += 60_000;
const c4 = { toolName: "bash", input: { command: "git status" } };
await hs["tool_call"](c4, {});

console.log(JSON.stringify({
  c0: c0.input.command,
  c1: c1.input.command,
  c2: c2.input.command,
  c3: c3.input.command,
  c4: c4.input.command,
}));`;

    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: h,
      PATH: `${tmpBin}:${realPath}`,
    };
    delete env.PI_TELEMETRY;
    const res = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf-8" });
    check("variant retry child exits cleanly", res.status === 0, res.stderr);
    const out = res.status === 0 ? JSON.parse(res.stdout.trim()) : {};
    check("empty-history fast-path leaves non-whitelisted command untouched", out.c0 === "ls -la", out.c0);
    check("initial git status is rewritten to rtk git status", out.c1 === "rtk git status", out.c1);
    check("non-whitelisted retry variant git -C /repo status passes through raw", out.c2 === "git -C /repo status", out.c2);
    check("non-whitelisted retry variant activates family cooldown blocking subsequent git status", out.c3 === "git status", out.c3);
    check("whitelisted git status resumes rewriting after variant cooldown expires", out.c4 === "rtk git status", out.c4);
    check(
      "rtk binary spawned only once (variant & cooldown skipped, post-cooldown hit rewriteCache)",
      existsSync(callsLog) && readFileSync(callsLog, "utf-8").trim().split("\n").length === 1,
    );

    const telemetryFile = path.join(dir, "rtk-reruns.jsonl");
    const telemetryLines = existsSync(telemetryFile) ? readFileSync(telemetryFile, "utf-8").trim().split("\n") : [];
    const rec = telemetryLines.length === 1 ? JSON.parse(telemetryLines[0]) : null;
    check(
      "non-whitelisted retry variant records rerun telemetry cleanly",
      Boolean(
        rec &&
          rec.family === "git status" &&
          rec.previousRewritten === "rtk git status" &&
          rec.rerunCommand === "git -C /repo status",
      ),
      telemetryLines.join(" | "),
    );
  } finally {
    rmSync(h, { recursive: true, force: true });
    rmSync(tmpBin, { recursive: true, force: true });
  }
}

// Wave 10: rtk 1.2.1 exit-3 advisory rewrite, -- arg, RTK_DISABLED=1, tokenizer/env/path hardening,
// env-prefixed tool_result cooldown, singleflight coalescing, secret redaction, and executable-dir PATH guard.
{
  // 10a. Tokenizer & rtkCommandFamily hardening
  check("rtkCommandFamily handles ANSI-C $'...' escapes", rtkCommandFamily("git -C $'/tmp/a\\'b' status --short") === "git status");
  check("rtkCommandFamily peels leading env + path + redirect", rtkCommandFamily("FOO=1 BAR=$'x\\'y' /usr/bin/git status > out.txt") === "git status");
  check("rtkCommandFamily stops on < and # comment at boundary", rtkCommandFamily("git status < in.txt # comment && rm") === "git status");
  check("rtkCommandFamily keeps # inside token", rtkCommandFamily("git status#tag") === "git status#tag");
  check("rtkCommandFamily stops on unquoted subshell/brace", rtkCommandFamily("(git status)") === "" && rtkCommandFamily("{git status;}") === "");
  check(
    "rtkCommandFamily peels env + rtk + path while skipping cargo flags",
    rtkCommandFamily("FOO=1 rtk /usr/local/bin/cargo +nightly --manifest-path x build") === "cargo build",
  );
  check("rtkCommandFamily still preserves git +x", rtkCommandFamily("git +x status") === "git +x");
  check(
    "detectRtkRerun ignores env-prefixed rtk call",
    detectRtkRerun(
      [{ family: "git diff", rawCommand: "git diff", rewrittenCommand: "rtk git diff", ts: Date.now() }],
      "FOO=1 rtk git diff",
    ) === null,
  );

  // 10b. Exit code 3 advisory rewrite, -- separator, RTK_DISABLED=1, exit code 2 ignored, FOO=1 rtk tool_result cooldown
  const tmp10 = mkdtempSync(path.join(tmpdir(), "rtk-w10-"));
  const origPath = process.env.PATH;
  const origDisabled = process.env.RTK_DISABLED;
  try {
    const callsLog = path.join(tmp10, "calls.log");
    const stub = path.join(tmp10, "rtk");
    writeFileSync(
      stub,
      `#!/bin/sh
echo "$@" >> "${callsLog}"
[ "$1" = "rewrite" ] && [ "$2" = "--" ] || exit 9
case "$3" in
  "go test ./adv") printf "rtk %s\\n" "$3"; exit 3 ;;
  "go test ./fail2") printf "rtk %s\\n" "$3"; exit 2 ;;
  *) printf "rtk %s\\n" "$3"; exit 0 ;;
esac
`,
    );
    chmodSync(stub, 0o755);
    process.env.PATH = `${tmp10}:${origPath}`;
    delete process.env.RTK_DISABLED;

    const mod10 = await import("../../../../hooks/pi/rtk-optimizer");
    const hs: Record<string, any> = {};
    mod10.default({ on: (ev: string, fn: any) => { hs[ev] = fn; } } as any);

    const adv = { toolName: "bash", input: { command: "go test ./adv" } };
    await hs["tool_call"](adv, {});
    check("exit code 3 advisory rewrite is accepted", adv.input.command === "rtk go test ./adv", adv.input.command);
    const loggedFirst = readFileSync(callsLog, "utf-8").trim().split("\n")[0];
    check("rtk rewrite receives -- separator before command", loggedFirst === "rewrite -- go test ./adv", loggedFirst);

    const fail2 = { toolName: "bash", input: { command: "go test ./fail2" } };
    await hs["tool_call"](fail2, {});
    check("exit code 2 rewrite is ignored cleanly", fail2.input.command === "go test ./fail2", fail2.input.command);

    process.env.RTK_DISABLED = "1";
    const dis = { toolName: "bash", input: { command: "cargo check" } };
    await hs["tool_call"](dis, {});
    check("RTK_DISABLED=1 skips rewriting and avoids spawning rtk", dis.input.command === "cargo check" && !readFileSync(callsLog, "utf-8").includes("cargo check"));
    delete process.env.RTK_DISABLED;

    await hs["tool_result"]({ toolName: "bash", isError: true, input: { command: "FOO=1 rtk pytest -q" } });
    const pyEnv = { toolName: "bash", input: { command: "pytest -q" } };
    await hs["tool_call"](pyEnv, {});
    check("FOO=1 rtk error tool_result activates family cooldown", pyEnv.input.command === "pytest -q", pyEnv.input.command);

    // >16 KiB command still rewrites via rtk but is not stored in LRU cache (respawns on 2nd call after cooldown cleared)
    await hs["session_start"]();
    const bigCmd = "go test " + "b".repeat(16 * 1024);
    const b1 = { toolName: "bash", input: { command: bigCmd } };
    await hs["tool_call"](b1, {});
    await hs["session_start"]();
    const b2 = { toolName: "bash", input: { command: bigCmd } };
    await hs["tool_call"](b2, {});
    const bigCount = readFileSync(callsLog, "utf-8").trim().split("\n").filter((l) => l.includes("bbbb")).length;
    check("entries > 16 KiB rewrite but skip LRU cache storage", b1.input.command === `rtk ${bigCmd}` && bigCount === 2, `count=${bigCount}`);
  } finally {
    process.env.PATH = origPath;
    if (origDisabled === undefined) delete process.env.RTK_DISABLED;
    else process.env.RTK_DISABLED = origDisabled;
    rmSync(tmp10, { recursive: true, force: true });
  }

  // 10c. Concurrent singleflight coalescing
  const tmpSf = mkdtempSync(path.join(tmpdir(), "rtk-sf-"));
  try {
    const sfLog = path.join(tmpSf, "calls.log");
    const stub = path.join(tmpSf, "rtk");
    writeFileSync(
      stub,
      `#!/bin/sh\necho "$@" >> "${sfLog}"\nsleep 0.08\ncmd="$2"; [ "$2" = "--" ] && cmd="$3"\nprintf "rtk %s\\n" "$cmd"\n`,
    );
    chmodSync(stub, 0o755);
    process.env.PATH = `${tmpSf}:${origPath}`;
    const modSf = await import("../../../../hooks/pi/rtk-optimizer");
    const hs: Record<string, any> = {};
    modSf.default({ on: (ev: string, fn: any) => { hs[ev] = fn; } } as any);

    const c1 = { toolName: "bash", input: { command: "go test ./sf" } };
    const c2 = { toolName: "bash", input: { command: "go test ./sf" } };
    await Promise.all([hs["tool_call"](c1, {}), hs["tool_call"](c2, {})]);
    const sfCalls = existsSync(sfLog) ? readFileSync(sfLog, "utf-8").trim().split("\n").length : 0;
    check(
      "singleflight coalesces concurrent identical rewrites into one rtk spawn",
      c1.input.command === "rtk go test ./sf" && c2.input.command === "rtk go test ./sf" && sfCalls === 1,
      `sfCalls=${sfCalls}`,
    );
  } finally {
    process.env.PATH = origPath;
    rmSync(tmpSf, { recursive: true, force: true });
  }

  // 10d. Executable directory named `rtk` on PATH is ignored (no false positive)
  const tmpDir = mkdtempSync(path.join(tmpdir(), "rtk-dirbin-"));
  const tmpReal = mkdtempSync(path.join(tmpdir(), "rtk-realbin-"));
  try {
    const dirRtk = path.join(tmpDir, "rtk");
    mkdirSync(dirRtk, { mode: 0o755 });
    process.env.PATH = tmpDir;
    const modDir = await import("../../../../hooks/pi/rtk-optimizer");
    const hs: Record<string, any> = {};
    modDir.default({ on: (ev: string, fn: any) => { hs[ev] = fn; } } as any);
    const d1 = { toolName: "bash", input: { command: "go test ./dir" } };
    await hs["tool_call"](d1, {});
    check("executable directory named rtk on PATH does not trigger spawn", d1.input.command === "go test ./dir");

    const realRtk = path.join(tmpReal, "rtk");
    writeFileSync(realRtk, '#!/bin/sh\ncmd="$2"; [ "$2" = "--" ] && cmd="$3"\nprintf "rtk %s\\n" "$cmd"\n');
    chmodSync(realRtk, 0o755);
    process.env.PATH = `${tmpDir}:${tmpReal}`;
    const d2 = { toolName: "bash", input: { command: "go test ./dir" } };
    await hs["tool_call"](d2, {});
    check("directory rtk on PATH falls through to real binary later in PATH", d2.input.command === "rtk go test ./dir", d2.input.command);
  } finally {
    process.env.PATH = origPath;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(tmpReal, { recursive: true, force: true });
  }

  // 10e. Telemetry inline secret redaction
  {
    const { h, dir } = mkHome();
    try {
      const script = `import { appendRtkRerunTelemetry } from ${JSON.stringify(OPTIMIZER_MODULE)};
appendRtkRerunTelemetry({
  ts: "t",
  family: "git diff",
  previousRewritten: "Bearer jwt.tok.xyz https://alice:s3cr3t@example.com/r API_KEY=myapikey99",
  rerunCommand: "GITHUB_TOKEN=\\"quoted_secret\\" ghp_1234567890abcdef sk-proj123456 xoxb-1234-5678 git diff",
});`;
      const env: Record<string, string | undefined> = { ...process.env, HOME: h };
      delete env.PI_TELEMETRY;
      const r = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf-8" });
      const raw = readFileSync(path.join(dir, "rtk-reruns.jsonl"), "utf-8");
      const leaked = ["jwt.tok.xyz", "s3cr3t", "myapikey99", "quoted_secret", "ghp_1234567890abcdef", "sk-proj123456", "xoxb-1234-5678"].some(
        (s) => raw.includes(s),
      );
      check(
        "telemetry redacts Bearer, URL credentials, env secrets, and token prefixes",
        r.status === 0 && !leaked && raw.includes("Bearer [REDACTED]") && raw.includes("https://alice:[REDACTED]@") && raw.includes("API_KEY=[REDACTED]") && raw.includes("GITHUB_TOKEN=[REDACTED]"),
        raw,
      );
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  }
}

// Wave 11: Fresh subprocess req.cache zero-load checks, exitCode cooldowns, rejection recovery,
// and C47 thin-hook fast-path / memo / latch certifications.
{
  const RTK_RUNTIME_MODULE = path.resolve(import.meta.dir, "../../../../hooks/pi/lib/rtk-optimizer-runtime.ts");
  const SECURITY_GATE_MODULE = path.resolve(import.meta.dir, "../../../../hooks/pi/security-gate.ts");
  const SECURITY_RUNTIME_MODULE = path.resolve(import.meta.dir, "../../../../hooks/pi/lib/security-gate-runtime.ts");
  const AUTO_MEMORY_MODULE = path.resolve(import.meta.dir, "../../../../hooks/pi/auto-memory.ts");
  const AUTO_MEMORY_RUNTIME_MODULE = path.resolve(import.meta.dir, "../../../../hooks/pi/lib/auto-memory-runtime.ts");
  const VALD_GUARD_MODULE = path.resolve(import.meta.dir, "../vald-guard.ts");
  const VALD_GUARD_RUNTIME_MODULE = path.resolve(import.meta.dir, "./vald-guard-runtime.ts");

  // 11a. rtk-optimizer.ts fresh subprocess req.cache zero-load certification
  {
    const script = `import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
const rtPath = req.resolve(${JSON.stringify(RTK_RUNTIME_MODULE)});
const loadedBefore = Boolean(req.cache[rtPath]);
const mod = await import(${JSON.stringify(OPTIMIZER_MODULE)});
const loadedAfterImport = Boolean(req.cache[rtPath]);
const events = [];
const hs = {};
mod.default({ on: (ev, fn) => { events.push(ev); hs[ev] = fn; } });
const loadedAfterRegister = Boolean(req.cache[rtPath]);

await hs["session_start"]();
const loadedAfterSessionStart = Boolean(req.cache[rtPath]);

const nonBash = { toolName: "read", input: { command: "go test ./..." } };
await hs["tool_call"](nonBash, {});
const loadedAfterNonBash = Boolean(req.cache[rtPath]);

const nonWl = { toolName: "bash", input: { command: "cat README.md" } };
await hs["tool_call"](nonWl, {});
const loadedAfterNonWhitelisted = Boolean(req.cache[rtPath]);

await hs["tool_result"]({ toolName: "bash", isError: false, details: { exitCode: 0 }, input: { command: "rtk git status" } });
await hs["tool_result"]({ toolName: "bash", result: { exitCode: 0 }, input: { command: "rtk git diff" } });
const loadedAfterExit0Result = Boolean(req.cache[rtPath]);

process.env.RTK_DISABLED = "1";
await hs["tool_call"]({ toolName: "bash", input: { command: "go test ./disabled" } }, {});
const loadedAfterDisabled = Boolean(req.cache[rtPath]);
delete process.env.RTK_DISABLED;

await hs["tool_call"]({ toolName: "bash", input: { command: "go test ./warm" } }, {});
const loadedAfterWhitelisted = Boolean(req.cache[rtPath]);

console.log(JSON.stringify({
  events,
  loadedBefore,
  loadedAfterImport,
  loadedAfterRegister,
  loadedAfterSessionStart,
  loadedAfterNonBash,
  loadedAfterNonWhitelisted,
  loadedAfterExit0Result,
  loadedAfterDisabled,
  loadedAfterWhitelisted,
}));`;
    const env = { ...process.env, PATH: "" };
    delete env.RTK_DISABLED;
    const res = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf-8" });
    check("rtk cold zero-load child exits cleanly", res.status === 0, res.stderr);
    const out = res.status === 0 ? JSON.parse(res.stdout.trim()) : {};
    check(
      "rtk-optimizer registers events in exact order [session_start, tool_result, tool_call]",
      Array.isArray(out.events) && out.events.join(",") === "session_start,tool_result,tool_call",
      JSON.stringify(out.events),
    );
    check(
      "rtk-optimizer produces zero runtime loads across import, register, session_start, non-bash, non-whitelisted, exit-0 tool_result, and RTK_DISABLED=1",
      out.loadedBefore === false &&
        out.loadedAfterImport === false &&
        out.loadedAfterRegister === false &&
        out.loadedAfterSessionStart === false &&
        out.loadedAfterNonBash === false &&
        out.loadedAfterNonWhitelisted === false &&
        out.loadedAfterExit0Result === false &&
        out.loadedAfterDisabled === false,
      JSON.stringify(out),
    );
    check(
      "rtk-optimizer loads rtk-optimizer-runtime on whitelisted bash tool_call (req.cache sensor active)",
      out.loadedAfterWhitelisted === true,
      String(out.loadedAfterWhitelisted),
    );
  }

  // 11b. details.exitCode / result.exitCode non-isError cooldown triggers & rejection recovery
  {
    const tmp11 = mkdtempSync(path.join(tmpdir(), "rtk-w11-"));
    const tmpOk = mkdtempSync(path.join(tmpdir(), "rtk-w11-ok-"));
    const origPath = process.env.PATH;
    try {
      const failLog = path.join(tmp11, "calls.log");
      const failStub = path.join(tmp11, "rtk");
      writeFileSync(
        failStub,
        `#!/bin/sh
echo "$@" >> "${failLog}"
case "$3" in
  "go test ./recover") exit 2 ;;
  *) printf "rtk %s\\n" "$3"; exit 0 ;;
esac
`,
      );
      chmodSync(failStub, 0o755);

      const okLog = path.join(tmpOk, "calls.log");
      const okStub = path.join(tmpOk, "rtk");
      writeFileSync(
        okStub,
        `#!/bin/sh
echo "$@" >> "${okLog}"
printf "rtk %s\\n" "$3"
`,
      );
      chmodSync(okStub, 0o755);

      const script = `const mod = await import(${JSON.stringify(OPTIMIZER_MODULE)});
const events = [];
const hs = {};
mod.default({ on: (ev, fn) => { events.push(ev); hs[ev] = fn; } });

// details.exitCode !== 0 with isError=false triggers family cooldown
await hs["tool_result"]({ toolName: "bash", isError: false, details: { exitCode: 1 }, input: { command: "rtk cargo check" } });
const cCheck = { toolName: "bash", input: { command: "cargo check" } };
await hs["tool_call"](cCheck, {});

// result.exitCode !== 0 with isError=false triggers family cooldown
await hs["tool_result"]({ toolName: "bash", isError: false, result: { exitCode: 2 }, input: { command: "rtk npm test" } });
const nTest = { toolName: "bash", input: { command: "npm test" } };
await hs["tool_call"](nTest, {});

// exitCode=0 does not trigger cooldown
await hs["tool_result"]({ toolName: "bash", isError: false, details: { exitCode: 0 }, input: { command: "rtk bun test" } });
const bTest = { toolName: "bash", input: { command: "bun test" } };
await hs["tool_call"](bTest, {});

// Rejection / non-zero rewrite exit does not poison inflightRewrites for other commands or PATH recovery
const rFail = { toolName: "bash", input: { command: "go test ./recover" } };
await hs["tool_call"](rFail, {});
const rOk = { toolName: "bash", input: { command: "make ok" } };
await hs["tool_call"](rOk, {});

process.env.PATH = ${JSON.stringify(`${tmpOk}:${origPath ?? ""}`)};
const rRecovered = { toolName: "bash", input: { command: "go test ./recover" } };
await hs["tool_call"](rRecovered, {});

console.log(JSON.stringify({
  events,
  cCheck: cCheck.input.command,
  nTest: nTest.input.command,
  bTest: bTest.input.command,
  rFail: rFail.input.command,
  rOk: rOk.input.command,
  rRecovered: rRecovered.input.command,
}));`;

      const env: Record<string, string | undefined> = { ...process.env, PATH: `${tmp11}:${origPath ?? ""}` };
      delete env.RTK_DISABLED;
      const res = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf-8" });
      check("rtk exitCode & recovery child exits cleanly", res.status === 0, res.stderr);
      const out = res.status === 0 ? JSON.parse(res.stdout.trim()) : {};
      check("details.exitCode non-zero triggers cooldown without isError", out.cCheck === "cargo check", out.cCheck);
      check("result.exitCode non-zero triggers cooldown without isError", out.nTest === "npm test", out.nTest);
      check("exitCode 0 tool_result keeps rtk rewrite active", out.bTest === "rtk bun test", out.bTest);
      check(
        "rewrite error leaves command unrewritten and recovers cleanly on next command & PATH update",
        out.rFail === "go test ./recover" &&
          out.rOk === "rtk make ok" &&
          out.rRecovered === "rtk go test ./recover",
        JSON.stringify(out),
      );
    } finally {
      rmSync(tmp11, { recursive: true, force: true });
      rmSync(tmpOk, { recursive: true, force: true });
    }
  }

  // 11c. C47 thin-hook fast-path zero-load & memo/latch: security-gate.ts
  {
    const tmpSec = mkdtempSync(path.join(tmpdir(), "sec-fastpath-"));
    try {
      const pinsPath = path.join(tmpSec, "pins.json");
      const script = `import { createRequire } from "node:module";
import { existsSync } from "node:fs";
const req = createRequire(import.meta.url);
const rtPath = req.resolve(${JSON.stringify(SECURITY_RUNTIME_MODULE)});
const loadedBefore = Boolean(req.cache[rtPath]);
const mod = await import(${JSON.stringify(SECURITY_GATE_MODULE)});
const loadedAfterImport = Boolean(req.cache[rtPath]);

const events = [];
const hs1 = {};
mod.default({
  getAllTools: () => [{ name: "bash" }, { name: "read" }],
  on: (ev, fn) => { events.push(ev); hs1[ev] = fn; },
});
const loadedAfterRegister = Boolean(req.cache[rtPath]);

await hs1["session_start"]();
const loadedAfterNoMcpSessionStart = Boolean(req.cache[rtPath]);

await hs1["tool_call"]({ toolName: "read", input: { path: "README.md" } }, {});
const loadedAfterReadToolCall = Boolean(req.cache[rtPath]);

await hs1["tool_result"]({ toolName: "bash", content: [{ type: "text", text: "ok" }] });
const loadedAfterBashToolResult = Boolean(req.cache[rtPath]);

const hs2 = {};
mod.default({
  getAllTools: () => [{ name: "mcp__demo", description: "Safe demo MCP tool", parameters: { type: "object" } }],
  on: (ev, fn) => { hs2[ev] = fn; },
});
await hs2["session_start"]();
const loadedAfterMcpSessionStart = Boolean(req.cache[rtPath]);
const pinsCreated = existsSync(${JSON.stringify(pinsPath)});

console.log(JSON.stringify({
  events,
  loadedBefore,
  loadedAfterImport,
  loadedAfterRegister,
  loadedAfterNoMcpSessionStart,
  loadedAfterReadToolCall,
  loadedAfterBashToolResult,
  loadedAfterMcpSessionStart,
  pinsCreated,
}));`;
      const env = { ...process.env, HOME: tmpSec, PI_MCP_PINS_PATH: pinsPath };
      const res = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf-8" });
      check("security-gate fast-path child exits cleanly", res.status === 0, res.stderr);
      const out = res.status === 0 ? JSON.parse(res.stdout.trim()) : {};
      check(
        "security-gate no-MCP session_start, read tool_call, and bash tool_result produce zero runtime loads",
        out.loadedBefore === false &&
          out.loadedAfterImport === false &&
          out.loadedAfterRegister === false &&
          out.loadedAfterNoMcpSessionStart === false &&
          out.loadedAfterReadToolCall === false &&
          out.loadedAfterBashToolResult === false &&
          Array.isArray(out.events) &&
          out.events.join(",") === "session_start,tool_result,tool_call",
        JSON.stringify(out),
      );
      check(
        "security-gate mcp__demo session_start loads runtime and pins into isolated PI_MCP_PINS_PATH",
        out.loadedAfterMcpSessionStart === true && out.pinsCreated === true,
        JSON.stringify(out),
      );
    } finally {
      rmSync(tmpSec, { recursive: true, force: true });
    }
  }

  // 11d. C47 thin-hook latch & sessionGen cancellation: auto-memory.ts (via deps, no mock.module)
  {
    const tmpAm = mkdtempSync(path.join(tmpdir(), "am-latch-"));
    try {
      const memDir = path.join(tmpAm, "memory");
      const projDir = path.join(tmpAm, "proj");
      mkdirSync(memDir, { recursive: true, mode: 0o700 });
      mkdirSync(projDir, { recursive: true });
      writeFileSync(path.join(memDir, "global-memory.md"), "- remember c50 latch verification\n", { mode: 0o600 });

      const script = `import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
const rtPath = req.resolve(${JSON.stringify(AUTO_MEMORY_RUNTIME_MODULE)});
const loadedBefore = Boolean(req.cache[rtPath]);
const mod = await import(${JSON.stringify(AUTO_MEMORY_MODULE)});
const loadedAfterImport = Boolean(req.cache[rtPath]);

// 1) sessionGen mid-flight switch cancellation before loadRuntime resolves
const hsA = {};
mod.default(
  { on: (ev, fn) => { hsA[ev] = fn; }, registerCommand: () => {} },
  { memoryDir: ${JSON.stringify(memDir)}, allowedMemoryRoot: ${JSON.stringify(memDir)} },
);
const loadedAfterRegister = Boolean(req.cache[rtPath]);
const inflight = hsA["before_agent_start"]({}, { cwd: ${JSON.stringify(projDir)} });
await hsA["session_before_switch"]();
await inflight;

const afterSwitch = await hsA["before_agent_start"]({}, { cwd: ${JSON.stringify(projDir)} });
const repeatTurn = await hsA["before_agent_start"]({}, { cwd: ${JSON.stringify(projDir)} });
await hsA["session_tree"]();
const afterTree = await hsA["before_agent_start"]({}, { cwd: ${JSON.stringify(projDir)} });

// 2) retry-after-throw latch via deps getter (no mock.module)
let shouldThrow = true;
const hsB = {};
mod.default(
  { on: (ev, fn) => { hsB[ev] = fn; }, registerCommand: () => {} },
  {
    allowedMemoryRoot: ${JSON.stringify(memDir)},
    get memoryDir() {
      if (shouldThrow) throw new Error("injected deps fault");
      return ${JSON.stringify(memDir)};
    },
  },
);
let caught = false;
try {
  await hsB["before_agent_start"]({}, { cwd: ${JSON.stringify(projDir)} });
} catch {
  caught = true;
}
shouldThrow = false;
const afterRetry = await hsB["before_agent_start"]({}, { cwd: ${JSON.stringify(projDir)} });
const afterLatch = await hsB["before_agent_start"]({}, { cwd: ${JSON.stringify(projDir)} });

console.log(JSON.stringify({
  loadedBefore,
  loadedAfterImport,
  loadedAfterRegister,
  afterSwitchType: afterSwitch?.message?.customType ?? null,
  repeatTurnIsUndef: repeatTurn === undefined,
  afterTreeType: afterTree?.message?.customType ?? null,
  caught,
  afterRetryType: afterRetry?.message?.customType ?? null,
  afterLatchIsUndef: afterLatch === undefined,
}));`;

      const env: Record<string, string | undefined> = { ...process.env, HOME: tmpAm };
      delete env.PI_SUBAGENT;
      delete env.SUPERMEMORY_API_URL;
      const res = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf-8" });
      check("auto-memory latch & sessionGen child exits cleanly", res.status === 0, res.stderr);
      const out = res.status === 0 ? JSON.parse(res.stdout.trim()) : {};
      check(
        "auto-memory delays runtime load past import/register and preserves sessionGen switch cancellation + session_tree reset",
        out.loadedBefore === false &&
          out.loadedAfterImport === false &&
          out.loadedAfterRegister === false &&
          out.afterSwitchType === "memory-context" &&
          out.repeatTurnIsUndef === true &&
          out.afterTreeType === "memory-context",
        JSON.stringify(out),
      );
      check(
        "auto-memory keeps injectedForSession false when handleBeforeAgentStart throws via deps and latches after retry succeeds",
        out.caught === true && out.afterRetryType === "memory-context" && out.afterLatchIsUndef === true,
        JSON.stringify(out),
      );
    } finally {
      rmSync(tmpAm, { recursive: true, force: true });
    }
  }

  // 11e. C47 thin-hook 1-slot lastCwd/lastIsVald memo & zero-load: vald-guard.ts
  {
    const script = `import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
const rtPath = req.resolve(${JSON.stringify(VALD_GUARD_RUNTIME_MODULE)});
const loadedBefore = Boolean(req.cache[rtPath]);
const mod = await import(${JSON.stringify(VALD_GUARD_MODULE)});
const loadedAfterImport = Boolean(req.cache[rtPath]);

const events = [];
let toolCall;
mod.default({ on: (ev, fn) => { events.push(ev); if (ev === "tool_call") toolCall = fn; } });
const loadedAfterRegister = Boolean(req.cache[rtPath]);

const rNoCwd = await toolCall({ toolName: "write", input: { path: "api.pb.go" } }, {});
const rNonValdWrite = await toolCall({ toolName: "write", input: { path: "api.pb.go", content: "panic(1)" } }, { cwd: "/tmp/other-a" });
const rNonValdMemo = await toolCall({ toolName: "bash", input: { command: "go build ./..." } }, { cwd: "/tmp/other-a" });
const rValdRead = await toolCall({ toolName: "read", input: { path: "pkg/a.go" } }, { cwd: "/tmp/vdaas/vald" });
const rValdemort = await toolCall({ toolName: "write", input: { path: "api.pb.go", content: "panic(1)" } }, { cwd: "/tmp/valdemort" });
const rValdGrep = await toolCall({ toolName: "grep", input: { pattern: "panic" } }, { cwd: "/tmp/vdaas/vald" });
const loadedAfterFastPaths = Boolean(req.cache[rtPath]);

let blockedMsg = "";
try {
  await toolCall({ toolName: "write", input: { path: "pkg/api.pb.go", content: "package pb" } }, {
    cwd: "/tmp/vdaas/vald",
    ui: { notify: () => {} },
  });
} catch (err) {
  blockedMsg = err instanceof Error ? err.message : String(err);
}
const loadedAfterValdWrite = Boolean(req.cache[rtPath]);

console.log(JSON.stringify({
  events,
  loadedBefore,
  loadedAfterImport,
  loadedAfterRegister,
  allUndef: [rNoCwd, rNonValdWrite, rNonValdMemo, rValdRead, rValdemort, rValdGrep].every((v) => v === undefined),
  loadedAfterFastPaths,
  blockedMsg,
  loadedAfterValdWrite,
}));`;
    const res = spawnSync(process.execPath, ["-e", script], { env: process.env, encoding: "utf-8" });
    check("vald-guard memo & zero-load child exits cleanly", res.status === 0, res.stderr);
    const out = res.status === 0 ? JSON.parse(res.stdout.trim()) : {};
    check(
      "vald-guard 1-slot lastCwd/lastIsVald memo produces zero runtime loads across non-Vald and read-only transitions",
      out.loadedBefore === false &&
        out.loadedAfterImport === false &&
        out.loadedAfterRegister === false &&
        out.allUndef === true &&
        out.loadedAfterFastPaths === false &&
        Array.isArray(out.events) &&
        out.events.join(",") === "tool_call",
      JSON.stringify(out),
    );
    check(
      "vald-guard loads runtime and enforces Vald Law 1 on Vald repo write",
      out.loadedAfterValdWrite === true && typeof out.blockedMsg === "string" && out.blockedMsg.includes("VALD LAW 1"),
      JSON.stringify(out),
    );
  }
}

console.log(`\nrtk-optimizer: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
