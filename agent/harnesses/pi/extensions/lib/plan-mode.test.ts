import { registerPlanMode as planMode, isSafeCommand } from "../guard-hub";

let pass = 0;
let fail = 0;
function check(desc: string, ok: boolean) {
  if (ok) {
    console.log(`ok: ${desc}`);
    pass++;
  } else {
    console.log(`FAIL: ${desc}`);
    fail++;
  }
}

// Genuinely safe read-only commands are allowed.
check("git status is safe", isSafeCommand("git status"));
check("git diff HEAD is safe", isSafeCommand("git diff HEAD~1"));
check("grep pattern is safe", isSafeCommand("grep -rn foo ."));
check("go vet is safe", isSafeCommand("go vet ./..."));
check("empty command is safe", isSafeCommand("   "));
check("safe chained (git status && git diff) is safe", isSafeCommand("git status && git diff"));
check("rtk-wrapped safe command is safe", isSafeCommand("rtk git log --oneline"));
check("rtk with pipe is safe (rtk exception)", isSafeCommand("rtk 'git log | head'"));
check("rtk chained with unsafe command is BLOCKED", !isSafeCommand("rtk git status && rm -rf /"));
check("rtk quoted pipe into unsafe command is BLOCKED", !isSafeCommand("rtk 'git log | sh'"));
check("git -c config execution bypass is BLOCKED", !isSafeCommand("git -c core.fsmonitor=evil status"));
check("git --ext-diff bypass is BLOCKED", !isSafeCommand("git diff --ext-diff"));
check("Round 71: find -fls file write bypass is BLOCKED", !isSafeCommand("find . -fls /tmp/out"));
check("Round 71: git diff --output= write bypass is BLOCKED", !isSafeCommand("git diff --output=/tmp/patch"));
check("Round 71: git log --output write bypass is BLOCKED", !isSafeCommand("git log --output /tmp/log.txt"));
check("Round 71: rg --pre preprocessor exec bypass is BLOCKED", !isSafeCommand("rg --pre=sh foo ."));
check("Round 71: plain rg search remains safe", isSafeCommand("rg foo src/"));

// L2 regression: shell-level bypasses must be rejected.
check("command substitution $() is blocked", !isSafeCommand("git status $(rm -rf x)"));
check("backtick substitution is blocked", !isSafeCommand("git status `rm -rf x`"));
check("output redirection is blocked", !isSafeCommand("cat foo > bar"));
check("input redirection is blocked", !isSafeCommand("cat < /etc/passwd"));
check("embedded newline is blocked", !isSafeCommand("git status\nrm -rf x"));
check("carriage return is blocked", !isSafeCommand("git status\rrm -rf x"));

// `env` as an arbitrary command runner is no longer allowlisted.
check("env <cmd> is blocked (removed from allowlist)", !isSafeCommand("env rm -rf x"));

// find mutation/exec flags are blocked; plain find traversal is allowed.
check("find -delete is blocked", !isSafeCommand("find . -name '*.tmp' -delete"));
check("find -exec is blocked", !isSafeCommand("find . -type f -exec rm {} +"));
check("plain find traversal is safe", isSafeCommand("find . -name '*.go'"));

// Word-boundary: loose prefix matches must not slip through.
check("'category' does NOT match 'cat' prefix", !isSafeCommand("category-delete --all"));
check("'lsof' does NOT match 'ls' prefix", !isSafeCommand("lsof -i"));
check("chained bypass (git status; env rm) blocked", !isSafeCommand("git status; env rm -rf x"));

// L1 regression: `git branch` is read-only for listing but its mutating flags
// delete/rename/copy/force-move branches and must not be allowed in plan mode.
check("git branch (list) is safe", isSafeCommand("git branch"));
check("git branch -a is safe", isSafeCommand("git branch -a"));
check("git branch -v is safe", isSafeCommand("git branch -v"));
check("git branch --contains <sha> is safe", isSafeCommand("git branch --contains abc123"));
check("git branch -D is NOT safe (deletes)", !isSafeCommand("git branch -D foo"));
check("git branch -d is NOT safe (deletes)", !isSafeCommand("git branch -d foo"));
check("git branch -m is NOT safe (renames)", !isSafeCommand("git branch -m old new"));
check("git branch -f is NOT safe (force-moves)", !isSafeCommand("git branch -f main x"));
check("git branch --delete is NOT safe", !isSafeCommand("git branch --delete foo"));
check("git branch --force is NOT safe", !isSafeCommand("git branch --force main x"));

{
  // plan mode must disable every tool that writes files: the same set the security gate treats as write tools (write/edit/ast_edit)
  const { PLAN_MODE_DISABLED_TOOLS } = await import("../guard-hub");
  const { WRITE_TOOLS } = await import("../../../../hooks/pi/security-gate");
  check("plan mode disables ast_edit", PLAN_MODE_DISABLED_TOOLS.has("ast_edit"));
  check("plan mode's disabled tools == security-gate WRITE_TOOLS", JSON.stringify([...PLAN_MODE_DISABLED_TOOLS].sort()) === JSON.stringify([...WRITE_TOOLS].sort()));
}

// before_agent_start deduplication + session_start reset + KV-cache activeTools invariance
{
  const handlers: Record<string, ((...a: any[]) => Promise<any>)[]> = {};
  const commands: Record<string, any> = {};
  let setActiveToolsCalls = 0;
  const piMock: any = {
    on: (ev: string, fn: any) => void (handlers[ev] ??= []).push(fn),
    registerCommand: (n: string, d: any) => void (commands[n] = d),
    registerShortcut: () => void 0,
    registerFlag: () => void 0,
    getFlag: () => false,
    getActiveTools: () => ["read", "bash", "edit", "write", "ast_edit"],
    setActiveTools: () => {
      setActiveToolsCalls++;
    },
    appendEntry: () => void 0,
  };
  const ctxMock: any = {
    ui: {
      notify: () => void 0,
      setStatus: () => void 0,
      setWidget: () => void 0,
      theme: { fg: (_c: string, t: string) => t, strikethrough: (t: string) => t },
    },
    sessionManager: { getEntries: () => [] },
  };
  planMode(piMock);
  const runBefore = async () => {
    let out: any;
    for (const fn of handlers["before_agent_start"] ?? []) out = await fn({}, ctxMock);
    return out;
  };
  const runTool = async (toolName: string, input: Record<string, unknown> = {}) => {
    let out: any;
    for (const fn of handlers["tool_call"] ?? []) {
      out = await fn({ toolName, input }, ctxMock);
      if (out?.block) return out;
    }
    return out;
  };

  check("before_agent_start returns undefined when plan mode inactive", (await runBefore()) === undefined);
  await commands["plan-mode"].handler("", ctxMock);
  check("Plan Mode toggle does NOT call pi.setActiveTools (KV-cache prefix invariant)", setActiveToolsCalls === 0);
  check("Plan Mode blocks write tool in tool_call", Boolean((await runTool("write", { path: "x.ts" }))?.block));
  check("Plan Mode blocks edit tool in tool_call", Boolean((await runTool("edit", { path: "x.ts" }))?.block));
  check("Plan Mode blocks ast_edit tool in tool_call", Boolean((await runTool("ast_edit", { path: "x.ts" }))?.block));
  check("Plan Mode allows safe read-only bash", !(await runTool("bash", { command: "git status" }))?.block);
  check("Plan Mode blocks mutating bash", Boolean((await runTool("bash", { command: "rm -rf /tmp/x" }))?.block));
  const p1 = await runBefore();
  check("plan mode injects plan-mode-context once", p1?.message?.customType === "plan-mode-context" && p1?.message?.display === false);
  const p2 = await runBefore();
  check("plan mode suppresses duplicate plan-mode-context on unchanged turns", p2 === undefined);
  for (const fn of handlers["session_start"] ?? []) await fn({}, ctxMock);
  const p3 = await runBefore();
  check("session_start resets dedup guard", p3?.message?.customType === "plan-mode-context");
  await commands["plan-mode"].handler("", ctxMock);
  check("Plan Mode exit also leaves pi.setActiveTools untouched", setActiveToolsCalls === 0);
  check("Plan Mode exit restores write tool in tool_call", !(await runTool("write", { path: "x.ts" }))?.block);
}

console.log(`\nplan-mode: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
