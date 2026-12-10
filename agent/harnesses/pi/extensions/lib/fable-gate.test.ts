import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  collectSpawnSpecs,
  consumeFableGrant,
  extractFableSpotMarker,
  isFableModel,
  resolveSpawnModel,
  type SpawnSpec,
} from "../guard-hub";
import type { AgentConfig } from "../subagents";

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

// 1. isFableModel: tier 名 + 具体 id + provider prefix を拾い、非 fable は落とす
check("isFableModel: 'Max' tier", isFableModel("Max"));
check("isFableModel: 'fable' tier (lowercase)", isFableModel("fable"));
check("isFableModel: 'FABLE' case-insensitive", isFableModel("FABLE"));
check("isFableModel: '@slow' role alias", isFableModel("@slow"));
check("isFableModel: '@plan' role alias", isFableModel("@plan"));
check("isFableModel: '@good' role alias → false", !isFableModel("@good"));
check("isFableModel: concrete claude-fable-5-2", isFableModel("claude-fable-5-2"));
check("isFableModel: provider-prefixed anthropic/claude-fable-5-2", isFableModel("anthropic/claude-fable-5-2"));
check("isFableModel: non-fable 'High' → false", !isFableModel("High"));
check("isFableModel: non-fable 'sonnet' → false", !isFableModel("sonnet"));
check("isFableModel: 'anthropic/claude-sonnet-5-5' → false", !isFableModel("anthropic/claude-sonnet-5-5"));
check("isFableModel: undefined → false", !isFableModel(undefined));
check("isFableModel: empty string → false", !isFableModel(""));

// 2. extractFableSpotMarker
check("marker: extracts task-id", extractFableSpotMarker("do X [fable-spot:t1.3] please") === "t1.3");
check("marker: first match wins", extractFableSpotMarker("[fable-spot:a] [fable-spot:b]") === "a");
check("marker: slash preserved (sanitize later)", extractFableSpotMarker("[fable-spot:sub/task]") === "sub/task");
check("marker: none → null", extractFableSpotMarker("no marker here") === null);
check("marker: empty → null", extractFableSpotMarker("") === null);
check("marker: undefined → null", extractFableSpotMarker(undefined) === null);

// 3. collectSpawnSpecs: 全モード横断、model は workflow のみ
const singleSpecs = collectSpawnSpecs({ agent: "go-expert", task: "impl" });
check("collect: single mode", singleSpecs.length === 1 && singleSpecs[0].agent === "go-expert" && singleSpecs[0].model === undefined);
const parallelSpecs = collectSpawnSpecs({ tasks: [{ agent: "a", task: "t1" }, { task: "t2" }] });
check("collect: tasks[] (missing agent → auto)", parallelSpecs.length === 2 && parallelSpecs[1].agent === "auto" && parallelSpecs[1].model === undefined);
const chainSpecs = collectSpawnSpecs({ chain: [{ agent: "b", task: "c1" }] });
check("collect: chain[]", chainSpecs.length === 1 && chainSpecs[0].agent === "b");
const wfSpecs = collectSpawnSpecs({ workflow: [{ id: "s1", agent: "arch", task: "diag", model: "Max" }, { id: "s2", task: "x" }] });
check("collect: workflow[] carries model override", wfSpecs.length === 2 && wfSpecs[0].model === "Max" && wfSpecs[1].model === undefined);
const mixed = collectSpawnSpecs({ task: "s", tasks: [{ task: "p" }], workflow: [{ id: "w", task: "wf", model: "fable" }] });
check("collect: mixed modes flattened", mixed.length === 3);
check("collect: empty input → []", collectSpawnSpecs({}).length === 0);
// TaskItem/ChainItem に model は無い(スキーマ準拠) — 混入しても拾わない
const noModelLeak = collectSpawnSpecs({ tasks: [{ agent: "a", task: "t", model: "Max" } as any] });
check("collect: tasks[] model is NOT read (schema has no model)", noModelLeak[0].model === undefined);

// 4. resolveSpawnModel: override > modelTier > model
const agents: AgentConfig[] = [
  { name: "fable-arch", description: "", modelTier: "Max", model: "anthropic/claude-fable-5-2", systemPrompt: "", source: "user", filePath: "" },
  { name: "go-expert", description: "", modelTier: "High", model: "anthropic/claude-sonnet-5-5", systemPrompt: "", source: "user", filePath: "" },
  { name: "concrete-only", description: "", model: "anthropic/claude-fable-5-2", systemPrompt: "", source: "user", filePath: "" },
];
check("resolve: workflow override wins over frontmatter", resolveSpawnModel({ agent: "go-expert", model: "Max", task: "" }, agents) === "Max");
check("resolve: falls back to modelTier", resolveSpawnModel({ agent: "fable-arch", task: "" }, agents) === "Max");
check("resolve: falls back to concrete model when no tier", resolveSpawnModel({ agent: "concrete-only", task: "" }, agents) === "anthropic/claude-fable-5-2");
check("resolve: unknown agent → undefined", resolveSpawnModel({ agent: "nope", task: "" }, agents) === undefined);
// 統合: fable-arch は frontmatter だけで fable 判定される(全モードカバーの肝)
check("integration: fable-arch detected via frontmatter tier",
  isFableModel(resolveSpawnModel({ agent: "fable-arch", task: "[fable-spot:x]" }, agents)));
check("integration: go-expert NOT detected (High tier)",
  !isFableModel(resolveSpawnModel({ agent: "go-expert", task: "" }, agents)));

// 5. consumeFableGrant e2e: 実 grant_consume を bash ブリッジで叩く(env 注入で SWARM_STATE_DIR
//    を隔離、グローバル process.env は変異させない)
const scriptsDir = path.resolve(import.meta.dir, "../../../../skills/swarm-implement/scripts");
const budgetGuard = path.join(scriptsDir, "budget-guard.sh");
if (fs.existsSync(budgetGuard)) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fable-gate-e2e-"));
  const envIso = { SWARM_STATE_DIR: path.join(tmp, "st") };
  try {
    // 5a. インフラ障害(スクリプト dir 不在)→ fail-open(infra:true, ブロックしない)
    const infra = consumeFableGrant(path.join(tmp, "nonexistent-scripts"), "t-e2e", envIso);
    check("consume: missing scripts dir → infra=true (fail-open)", infra.infra === true && infra.consumed === null);

    // 5b. grant 未発行 → grant 無し(infra=false, consumed=null → block 対象)
    const noGrant = consumeFableGrant(scriptsDir, "t-e2e", envIso);
    check("consume: no grant issued → infra=false, consumed=null (block)", noGrant.infra === false && noGrant.consumed === null);

    // 5c. budget-guard.sh --fable で grant 発行
    const issue = spawnSync("bash", [budgetGuard, "--fable", "t-e2e", "--mission=e2e"], {
      encoding: "utf-8",
      env: { ...process.env, ...envIso },
    });
    check("consume: budget-guard --fable issued grant (exit 0)", issue.status === 0, issue.stderr || "");

    // 5d. 消費成功 → consumed に grant 名
    const ok = consumeFableGrant(scriptsDir, "t-e2e", envIso);
    check("consume: valid grant consumed", ok.infra === false && !!ok.consumed && ok.consumed!.endsWith("-t-e2e"));

    // 5e. 2 度目の消費は失敗(1 grant = 1 スポーン)
    const again = consumeFableGrant(scriptsDir, "t-e2e", envIso);
    check("consume: grant is single-use (second consume → null block)", again.infra === false && again.consumed === null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
} else {
  console.log("skip: e2e consume (budget-guard.sh not found at expected path)");
}

// 6. extractFableSpotMarker adversarial edge cases
{
  check("marker edge: empty [fable-spot:] → null", extractFableSpotMarker("[fable-spot:]") === null);
  check("marker edge: unclosed [fable-spot:abc → null", extractFableSpotMarker("[fable-spot:abc") === null);
  const t0 = performance.now();
  const huge = `${"a".repeat(128 * 1024)} [fable-spot:t-big] tail`;
  const bigRes = extractFableSpotMarker(huge);
  check("marker edge: oversized text extracts linearly", bigRes === "t-big" && performance.now() - t0 < 200, `got=${bigRes}`);
  check("marker edge: control chars preserved raw (rejected downstream)", extractFableSpotMarker("[fable-spot:t\nbad]") === "t\nbad");
  check("marker edge: NUL byte preserved raw (rejected downstream)", extractFableSpotMarker("[fable-spot:t\x00bad]") === "t\x00bad");
  check("marker edge: nested brackets stop at first ']'", extractFableSpotMarker("[fable-spot:outer[inner]]") === "outer[inner");
}

// 7. Adversarial e2e: TOCTOU race, TTL/skew, symlink/hardlink, cross-task/injection, budget-guard bounds
if (fs.existsSync(budgetGuard)) {
  const advTmp = fs.mkdtempSync(path.join(os.tmpdir(), "fable-gate-adv-"));
  const runBudget = (args: string[], env: Record<string, string>) =>
    spawnSync("bash", [budgetGuard, ...args], { encoding: "utf-8", env: { ...process.env, ...env } });

  const spawnConcurrentConsume = (
    sDir: string,
    tid: string,
    env: Record<string, string>,
  ): Promise<{ consumed: string | null; infra: boolean }> =>
    new Promise((resolve) => {
      const bridge =
        'set -uo pipefail; scripts="$1"; tid="$2"; ' +
        '[ -f "$scripts/swarm-common-lib.sh" ] || exit 3; ' +
        '[ -f "$scripts/swarm-lint-lib.sh" ] || exit 3; ' +
        '. "$scripts/swarm-common-lib.sh"; swarm_load_budget_conf; : "${FABLE_GRANT_TTL_SECONDS:=600}"; ' +
        '. "$scripts/swarm-lint-lib.sh"; ' +
        'gd="$(swarm_state_dir)/budget/.fable-grants"; ' +
        'if out=$(grant_consume "$gd" "$FABLE_GRANT_TTL_SECONDS" "$tid"); then printf "%s" "$out"; exit 0; else exit 1; fi';
      const child = spawn("bash", ["-c", bridge, "_", sDir, tid], {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "ignore"],
      });
      let stdout = "";
      child.stdout.setEncoding("utf-8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.on("error", () => resolve({ consumed: null, infra: true }));
      child.on("close", (code) => {
        if (code === 0) resolve({ consumed: stdout.trim() || null, infra: false });
        else if (code === 1) resolve({ consumed: null, infra: false });
        else resolve({ consumed: null, infra: true });
      });
    });

  try {
    // 7a. Parallel TOCTOU double-consume race (16 concurrent consumers racing 1 issued grant)
    {
      const stDir = path.join(advTmp, "race-st");
      const env = { SWARM_STATE_DIR: stDir };
      const issued = runBudget(["--fable", "t-race", "--mission=m-race"], env);
      check("adv TOCTOU: issued single grant for race", issued.status === 0, issued.stderr || "");
      const results = await Promise.all(
        Array.from({ length: 16 }, () => spawnConcurrentConsume(scriptsDir, "t-race", env)),
      );
      const winners = results.filter((r) => !r.infra && r.consumed !== null);
      const losers = results.filter((r) => !r.infra && r.consumed === null);
      const infraErrs = results.filter((r) => r.infra);
      check(
        "adv TOCTOU: 16 concurrent consumers → exactly 1 winner, 15 blocked, 0 infra",
        winners.length === 1 &&
          Boolean(winners[0]?.consumed?.endsWith("-t-race")) &&
          losers.length === 15 &&
          infraErrs.length === 0,
        `winners=${winners.length}, losers=${losers.length}, infra=${infraErrs.length}`,
      );
      const after = consumeFableGrant(scriptsDir, "t-race", env);
      check("adv TOCTOU: post-race consume blocked", after.infra === false && after.consumed === null);
    }

    // 7b. TTL expiry & clock-skew boundaries
    {
      const stDir = path.join(advTmp, "ttl-st");
      const env = { SWARM_STATE_DIR: stDir };
      const grantsDir = path.join(stDir, "budget", ".fable-grants");
      const nowSec = Math.floor(Date.now() / 1000);

      // Expired mtime (> 600s TTL)
      const r1 = runBudget(["--fable", "t-ttl-old"], env);
      check("adv TTL: issued grant for expired-mtime test", r1.status === 0, r1.stderr || "");
      const oldFile = fs.readdirSync(grantsDir).find((f) => f.endsWith("-t-ttl-old"))!;
      const oldPath = path.join(grantsDir, oldFile);
      fs.utimesSync(oldPath, nowSec - 610, nowSec - 610);
      const oldRes = consumeFableGrant(scriptsDir, "t-ttl-old", env);
      check(
        "adv TTL: expired mtime (>TTL) rejected & cleaned up",
        oldRes.infra === false && oldRes.consumed === null && !fs.existsSync(oldPath),
        `res=${JSON.stringify(oldRes)}, exists=${fs.existsSync(oldPath)}`,
      );

      // Future mtime (now + 60s exceeding +5s skew)
      const r2 = runBudget(["--fable", "t-ttl-future"], env);
      check("adv TTL: issued grant for future-mtime test", r2.status === 0, r2.stderr || "");
      const futFile = fs.readdirSync(grantsDir).find((f) => f.endsWith("-t-ttl-future"))!;
      const futPath = path.join(grantsDir, futFile);
      fs.utimesSync(futPath, nowSec + 60, nowSec + 60);
      const futRes = consumeFableGrant(scriptsDir, "t-ttl-future", env);
      check(
        "adv TTL: future mtime (+60s > +5s skew) rejected & cleaned up",
        futRes.infra === false && futRes.consumed === null && !fs.existsSync(futPath),
        `res=${JSON.stringify(futRes)}, exists=${fs.existsSync(futPath)}`,
      );

      // Expired filename epoch prefix (with fresh mtime)
      const fnOldPath = path.join(grantsDir, `${nowSec - 610}000000000-t-fn-old`);
      fs.writeFileSync(fnOldPath, "task=t-fn-old\n");
      const fnOldRes = consumeFableGrant(scriptsDir, "t-fn-old", env);
      check(
        "adv TTL: expired filename epoch prefix rejected & cleaned up",
        fnOldRes.infra === false && fnOldRes.consumed === null && !fs.existsSync(fnOldPath),
      );

      // Future filename epoch prefix (with fresh mtime)
      const fnFutPath = path.join(grantsDir, `${nowSec + 60}000000000-t-fn-future`);
      fs.writeFileSync(fnFutPath, "task=t-fn-future\n");
      const fnFutRes = consumeFableGrant(scriptsDir, "t-fn-future", env);
      check(
        "adv TTL: future filename epoch prefix rejected & cleaned up",
        fnFutRes.infra === false && fnFutRes.consumed === null && !fs.existsSync(fnFutPath),
      );

      // Valid within-TTL boundary (age = 590s < 600s)
      const okPath = path.join(grantsDir, `${nowSec - 590}000000000-t-ttl-ok`);
      fs.writeFileSync(okPath, "task=t-ttl-ok\n");
      fs.utimesSync(okPath, nowSec - 590, nowSec - 590);
      const okRes = consumeFableGrant(scriptsDir, "t-ttl-ok", env);
      check(
        "adv TTL: within-TTL boundary (590s < 600s) consumed",
        okRes.infra === false && Boolean(okRes.consumed?.endsWith("-t-ttl-ok")),
      );
    }

    // 7c. Symlink & hardlink defenses
    {
      const nowSec = Math.floor(Date.now() / 1000);

      // Symlinked .fable-grants dir
      const symDirSt = path.join(advTmp, "symdir-st");
      const realGrantsTarget = path.join(advTmp, "real-grants-outside");
      fs.mkdirSync(path.join(symDirSt, "budget"), { recursive: true });
      fs.mkdirSync(realGrantsTarget, { recursive: true });
      fs.writeFileSync(path.join(realGrantsTarget, `${nowSec}000000000-t-symdir`), "task=t-symdir\n");
      fs.symlinkSync(realGrantsTarget, path.join(symDirSt, "budget", ".fable-grants"));
      const symDirRes = consumeFableGrant(scriptsDir, "t-symdir", { SWARM_STATE_DIR: symDirSt });
      check(
        "adv link: symlinked .fable-grants dir rejected",
        symDirRes.infra === false && symDirRes.consumed === null,
      );

      // Symlinked grant file inside real .fable-grants
      const symFileSt = path.join(advTmp, "symfile-st");
      const symGrantsDir = path.join(symFileSt, "budget", ".fable-grants");
      fs.mkdirSync(symGrantsDir, { recursive: true });
      const outsideGrant = path.join(advTmp, "outside-grant");
      fs.writeFileSync(outsideGrant, "task=t-symfile\n");
      fs.symlinkSync(outsideGrant, path.join(symGrantsDir, `${nowSec}000000000-t-symfile`));
      const symFileRes = consumeFableGrant(scriptsDir, "t-symfile", { SWARM_STATE_DIR: symFileSt });
      check(
        "adv link: symlinked grant file rejected",
        symFileRes.infra === false && symFileRes.consumed === null,
      );

      // Hardlinked grant file (nlink === 2)
      const hlSt = path.join(advTmp, "hardlink-st");
      const hlEnv = { SWARM_STATE_DIR: hlSt };
      const hlIssued = runBudget(["--fable", "t-hardlink"], hlEnv);
      check("adv link: issued grant for hardlink test", hlIssued.status === 0, hlIssued.stderr || "");
      const hlGrantsDir = path.join(hlSt, "budget", ".fable-grants");
      const hlFile = fs.readdirSync(hlGrantsDir).find((f) => f.endsWith("-t-hardlink"))!;
      const hlPath = path.join(hlGrantsDir, hlFile);
      const hlAlias = path.join(advTmp, "hardlink-alias");
      fs.linkSync(hlPath, hlAlias);
      const hlRes = consumeFableGrant(scriptsDir, "t-hardlink", hlEnv);
      check(
        "adv link: hardlinked grant file (nlink===2) rejected",
        hlRes.infra === false && hlRes.consumed === null,
      );
    }

    // 7d. Cross-task & injection isolation
    {
      const stDir = path.join(advTmp, "iso-st");
      const env = { SWARM_STATE_DIR: stDir };
      const issued = runBudget(["--fable", "t-alpha"], env);
      check("adv iso: issued grant for t-alpha", issued.status === 0, issued.stderr || "");
      for (const badTid of ["t-beta", "../t-alpha", "t-alpha*", "", "$(id)", "t-alpha\nbad", "outer[inner"]) {
        const res = consumeFableGrant(scriptsDir, badTid, env);
        check(
          `adv iso: rejects tid ${JSON.stringify(badTid)}`,
          res.infra === false && res.consumed === null,
          JSON.stringify(res),
        );
      }
      const legit = consumeFableGrant(scriptsDir, "t-alpha", env);
      check(
        "adv iso: t-alpha grant remains intact and consumable after adversarial attempts",
        legit.infra === false && Boolean(legit.consumed?.endsWith("-t-alpha")),
      );
    }

    // 7e. budget-guard.sh bounds & validation
    {
      const stDir = path.join(advTmp, "bounds-st");
      const env = { SWARM_STATE_DIR: stDir };

      // 1/task cap
      const cap1a = runBudget(["--fable", "t-cap1", "--mission=m-cap"], env);
      const cap1b = runBudget(["--fable", "t-cap1", "--mission=m-cap"], env);
      check(
        "adv bounds: 1/task cap blocks 2nd --fable on same task",
        cap1a.status === 0 && cap1b.status !== 0 && (cap1b.stderr || "").includes("FABLE_BUDGET_EXCEEDED"),
      );

      // 2/mission cap
      const cap2 = runBudget(["--fable", "t-cap2", "--mission=m-cap"], env);
      const cap3 = runBudget(["--fable", "t-cap3", "--mission=m-cap"], env);
      check(
        "adv bounds: 2/mission cap allows 2nd task and blocks 3rd",
        cap2.status === 0 && cap3.status !== 0 && (cap3.stderr || "").includes("FABLE_BUDGET_EXCEEDED"),
      );

      // --fable-maker without base --fable rejected
      const noBase = runBudget(["--fable-maker", "t-nobase"], env);
      check(
        "adv bounds: --fable-maker without base rejected (FABLE_MAKER_NO_BASE)",
        noBase.status !== 0 && (noBase.stderr || "").includes("FABLE_MAKER_NO_BASE"),
      );

      // --fable-maker after base --fable succeeds and issues consumable <base>-maker grant
      const baseOk = runBudget(["--fable", "t-base1"], env);
      const makerOk = runBudget(["--fable-maker", "t-base1"], env);
      const makerConsumed = consumeFableGrant(scriptsDir, "t-base1-maker", env);
      const makerChain = runBudget(["--fable-maker", "t-base1-maker"], env);
      check(
        "adv bounds: --fable-maker after base succeeds, consumable once, rejects chaining",
        baseOk.status === 0 &&
          makerOk.status === 0 &&
          makerConsumed.infra === false &&
          Boolean(makerConsumed.consumed?.endsWith("-t-base1-maker")) &&
          makerChain.status !== 0 &&
          (makerChain.stderr || "").includes("RESERVED_SUFFIX"),
      );

      // Reserved prefixes & traversal rejected
      for (const bad of ["_fable-x", "_mission-total-x", "mission-total-x"]) {
        const res = runBudget(["--fable", bad], env);
        check(
          `adv bounds: reserved prefix '${bad}' rejected`,
          res.status !== 0 && (res.stderr || "").includes("RESERVED_PREFIX_COLLISION"),
        );
      }
      for (const bad of ["../escape", "a..b", "-leading", "t-direct-maker"]) {
        const res = runBudget(["--fable", bad], env);
        check(`adv bounds: invalid/traversal task-id '${bad}' rejected`, res.status !== 0);
      }
    }
  } finally {
    fs.rmSync(advTmp, { recursive: true, force: true });
  }
}

console.log(`\nfable-gate: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
