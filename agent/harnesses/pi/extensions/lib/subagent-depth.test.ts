/**
 * subagent 再帰深さ上限 (最大 2) のテスト。
 * `bun run agent/harnesses/pi/extensions/lib/subagent-depth.test.ts` で実行 (PASS/FAIL カウンタ + 非ゼロ exit 方式)。
 * 深さ: 対話セッション=0、spawn ごとに子へ PI_SUBAGENT_DEPTH=<親+1> を渡し、子の深さが上限 2 を超える spawn を拒否する。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MAX_SUBAGENT_RECURSION_DEPTH as EXT_MAX,
  checkSubagentSpawnDepth as extCheck,
} from "../subagents";
import {
  MAX_SUBAGENT_RECURSION_DEPTH,
  checkSubagentSpawnDepth,
  executeSubagentTool,
  runSingleAgent,
} from "./subagents-runner";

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

// --- pure depth check ---
check("cap is 2", MAX_SUBAGENT_RECURSION_DEPTH === 2);
check("subagents.ts constant mirrors runner", EXT_MAX === MAX_SUBAGENT_RECURSION_DEPTH);

const d0 = checkSubagentSpawnDepth({});
check("depth 0 (interactive) -> spawn depth 1 allowed", d0.ok && d0.currentDepth === 0 && d0.childDepth === 1, JSON.stringify(d0));
const d1 = checkSubagentSpawnDepth({ PI_SUBAGENT: "1", PI_SUBAGENT_DEPTH: "1" });
check("depth 1 -> spawn depth 2 allowed", d1.ok && d1.childDepth === 2, JSON.stringify(d1));
const d2 = checkSubagentSpawnDepth({ PI_SUBAGENT: "1", PI_SUBAGENT_DEPTH: "2" });
check(
  "depth 2 -> spawn depth 3 refused",
  !d2.ok && d2.error.includes("[E_SUBAGENT_DEPTH]") && d2.error.includes("depth 3 > max 2"),
  JSON.stringify(d2),
);
const legacy = checkSubagentSpawnDepth({ PI_SUBAGENT: "1" });
check("legacy child (PI_SUBAGENT=1, no depth) counts as depth 1", legacy.ok && legacy.currentDepth === 1 && legacy.childDepth === 2, JSON.stringify(legacy));
for (const bad of ["-1", "abc", "1.5", "2x"]) {
  const r = checkSubagentSpawnDepth({ PI_SUBAGENT_DEPTH: bad });
  check(`invalid PI_SUBAGENT_DEPTH="${bad}" refused`, !r.ok && r.error.includes("Invalid PI_SUBAGENT_DEPTH"), JSON.stringify(r));
}
check("custom maxDepth honored", !checkSubagentSpawnDepth({ PI_SUBAGENT_DEPTH: "1" }, 1).ok);
check("subagents.ts wrapper delegates", extCheck({ PI_SUBAGENT_DEPTH: "2" }).ok === false && extCheck({}).ok === true);

// --- spawn integration with a fake `pi` that reports the depth it received ---
async function main() {
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-pi-depth-bin-"));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "fake-pi-depth-proj-"));
  const marker = path.join(fakeBinDir, "spawned");
  const saved = {
    PATH: process.env.PATH,
    PI_SUBAGENT: process.env.PI_SUBAGENT,
    PI_SUBAGENT_DEPTH: process.env.PI_SUBAGENT_DEPTH,
    FAKE_PI_MARKER: process.env.FAKE_PI_MARKER,
  };
  const restore = (k: keyof typeof saved) => {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  };
  try {
    fs.writeFileSync(
      path.join(fakeBinDir, "pi"),
      `#!/bin/sh\ntouch "$FAKE_PI_MARKER"\nprintf 'depth=%s\\n' "$PI_SUBAGENT_DEPTH"\n`,
      { mode: 0o755 },
    );
    fs.mkdirSync(path.join(proj, ".pi", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(proj, ".pi", "agents", "dummy-worker.md"),
      "---\nname: dummy-worker\ndescription: Dummy\ntools: Read\n---\n",
    );
    process.env.PATH = `${fakeBinDir}:${saved.PATH ?? ""}`;
    process.env.FAKE_PI_MARKER = marker;

    // Every case sets the depth env itself; none relies on what the previous case left behind.
    const setDepth = (depth: string | undefined) => {
      if (depth === undefined) {
        delete process.env.PI_SUBAGENT;
        delete process.env.PI_SUBAGENT_DEPTH;
      } else {
        process.env.PI_SUBAGENT = "1";
        process.env.PI_SUBAGENT_DEPTH = depth;
      }
    };
    const run = (depth: string | undefined) => {
      setDepth(depth);
      return executeSubagentTool({ agent: "dummy-worker", task: "t" }, undefined, undefined, { cwd: proj });
    };

    const r0 = await run(undefined);
    check("tool at depth 0: child receives PI_SUBAGENT_DEPTH=1", !r0.isError && r0.content[0]?.text.trim() === "depth=1", JSON.stringify(r0.content));
    const r1 = await run("1");
    check("tool at depth 1: child receives PI_SUBAGENT_DEPTH=2", !r1.isError && r1.content[0]?.text.trim() === "depth=2", JSON.stringify(r1.content));

    fs.rmSync(marker, { force: true });
    const r2 = await run("2");
    check(
      "tool at depth 2: refused with isError and E_SUBAGENT_DEPTH",
      r2.isError === true && (r2.content[0]?.text ?? "").includes("[E_SUBAGENT_DEPTH]"),
      JSON.stringify(r2.content),
    );
    check("tool at depth 2: no child process spawned", !fs.existsSync(marker));

    setDepth("2");
    const chain = await executeSubagentTool(
      { chain: [{ agent: "dummy-worker", task: "a" }, { agent: "dummy-worker", task: "{previous}" }] },
      undefined,
      undefined,
      { cwd: proj },
    );
    check("chain at depth 2: refused before dispatch", chain.isError === true && !fs.existsSync(marker), JSON.stringify(chain.content));

    // runSingleAgent is also reachable directly (DAG/parallel paths): it must refuse on its own.
    setDepth("2");
    const agents = [{ name: "dummy-worker", description: "Dummy", source: "project", systemPrompt: "", tools: ["read"] }] as any;
    const single = await runSingleAgent(proj, agents, "dummy-worker", "t", { retries: 1 });
    check(
      "runSingleAgent at depth 2: exitCode 1 with E_SUBAGENT_DEPTH, no spawn",
      single.exitCode === 1 && single.stderr.includes("[E_SUBAGENT_DEPTH]") && !fs.existsSync(marker),
      JSON.stringify(single),
    );
  } finally {
    for (const k of Object.keys(saved) as Array<keyof typeof saved>) restore(k);
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }

  console.log(`subagent-depth: ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
