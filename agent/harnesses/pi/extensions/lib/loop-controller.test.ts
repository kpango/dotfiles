import {
  parseInterval,
  parseIntervalMs,
  parseGoalCondition,
  evaluateGoalPredicate,
  evaluateGoalCondition,
  LoopController,
  LoopControllerRegistry,
  MAX_ITERATIONS_HARD_CAP,
  CONSECUTIVE_FAILURES_ABORT_THRESHOLD,
  GoalCondition,
} from "./loop-controller-core";

let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, msg?: string) {
  if (ok) {
    console.log("ok: " + name);
    pass++;
  } else {
    console.error("FAIL: " + name + ": " + (msg || ""));
    fail++;
  }
}

function eq<T>(name: string, actual: T, expected: T) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  check(name, ok, "expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual));
}

console.log("=== Loop Controller Unit Tests ===");

// 1. parseInterval & parseIntervalMs
eq("interval: 10s", parseInterval("10s"), 10000);
eq("interval: 30sec", parseInterval("30sec"), 30000);
eq("interval: 10seconds", parseInterval("10seconds"), 10000);
eq("interval: 1m", parseInterval("1m"), 60000);
eq("interval: 5m", parseInterval("5m"), 300000);
eq("interval: 5minutes", parseInterval("5minutes"), 300000);
eq("interval: 1h", parseInterval("1h"), 3600000);
eq("interval: 2hours", parseInterval("2hours"), 7200000);
eq("interval: 500ms", parseInterval("500ms"), 500);
eq("interval: bare number", parseInterval("2500"), 2500);
eq("interval: invalid string abc", parseInterval("abc"), null);
eq("interval: invalid negative", parseInterval("-10s"), null);
eq("interval: empty string", parseInterval(""), null);
eq("interval: null input", parseInterval(null as any), null);
eq("interval: alias parseIntervalMs", parseIntervalMs("10s"), 10000);

// 2. parseGoalCondition
const exitCond = parseGoalCondition("exit:0");
eq("parseGoalCondition: exit:0 type", exitCond.type, "exit");
eq("parseGoalCondition: exit:0 targetCode", exitCond.targetCode, 0);

const exitCond2 = parseGoalCondition("exit: 2");
eq("parseGoalCondition: exit:2 targetCode", exitCond2.targetCode, 2);

const containsCond = parseGoalCondition("contains:ALL_TESTS_PASS");
eq("parseGoalCondition: contains type", containsCond.type, "contains");
eq("parseGoalCondition: contains pattern", containsCond.pattern, "ALL_TESTS_PASS");

const regexCond = parseGoalCondition("regex:pass \d+/\d+");
eq("parseGoalCondition: regex type", regexCond.type, "regex");
check("parseGoalCondition: regex pattern is RegExp", regexCond.pattern instanceof RegExp);

const evalCond = parseGoalCondition("eval:exitCode === 0 && output.includes('OK')");
eq("parseGoalCondition: eval type", evalCond.type, "eval");
eq("parseGoalCondition: eval expr", evalCond.expr, "exitCode === 0 && output.includes('OK')");

const judgeCond = parseGoalCondition("judge:check code correctness");
eq("parseGoalCondition: judge type", judgeCond.type, "judge");

const bareCond = parseGoalCondition("PASS");
eq("parseGoalCondition: bare string fallback to contains", bareCond.type, "contains");
eq("parseGoalCondition: bare string pattern", bareCond.pattern, "PASS");

let regexErrorThrown = false;
try {
  parseGoalCondition("regex:[a-");
} catch {
  regexErrorThrown = true;
}
check("parseGoalCondition: invalid regex throws error", regexErrorThrown);

// 3. evaluateGoalPredicate & evaluateGoalCondition
check("evaluateGoalPredicate: exit:0 passes on exitCode 0", evaluateGoalPredicate("exit:0", { output: "failed", exitCode: 0 }));
check("evaluateGoalPredicate: exit:0 fails on exitCode 1", !evaluateGoalPredicate("exit:0", { output: "done", exitCode: 1 }));
check("evaluateGoalPredicate: contains passes when present", evaluateGoalPredicate("contains:SUCCESS", { output: "BUILD SUCCESS in 12s", exitCode: 0 }));
check("evaluateGoalPredicate: contains fails when missing", !evaluateGoalPredicate("contains:SUCCESS", { output: "BUILD FAILED", exitCode: 1 }));
check("evaluateGoalPredicate: regex matches pattern", evaluateGoalPredicate("regex:pass \\d+/\\d+", { output: "all test results: pass 15/15", exitCode: 0 }));
check("evaluateGoalPredicate: regex fails non-matching", !evaluateGoalPredicate("regex:pass \\d+/\\d+", { output: "failed 0/15", exitCode: 1 }));
check("evaluateGoalPredicate: eval expression passes", evaluateGoalPredicate("eval:exitCode === 0 && output.length > 5", { output: "123456", exitCode: 0 }));
check("evaluateGoalPredicate: eval expression fails", !evaluateGoalPredicate("eval:exitCode === 0 && output.length > 5", { output: "123", exitCode: 0 }));
check("evaluateGoalPredicate: judge condition matches success", evaluateGoalPredicate("judge:did it work", { output: "All tests completed with status OK" }));
// L2 regression: judge must NOT falsely fire on the substring "ok" inside failure words.
check("judge: does NOT match 'broken' (substring ok)", !evaluateGoalPredicate("judge:x", { output: "the build is broken" }));
check("judge: does NOT match 'token limit exceeded' (substring ok)", !evaluateGoalPredicate("judge:x", { output: "token limit exceeded" }));
check("judge: does NOT match 'lookup failed' (substring ok)", !evaluateGoalPredicate("judge:x", { output: "lookup failed" }));
check("judge: still matches standalone 'OK'", evaluateGoalPredicate("judge:x", { output: "result is OK" }));
check("judge: still matches 'passed'", evaluateGoalPredicate("judge:x", { output: "all tests passed" }));
check("judge: still matches 'successful'", evaluateGoalPredicate("judge:x", { output: "deploy successful" }));
check("judge: still matches 'complete'/'completed'", evaluateGoalPredicate("judge:x", { output: "migration complete" }));
check("evaluateGoalCondition: alias works identically", evaluateGoalCondition("contains:OK", "OK"));

// 4. LoopController - Goal Iteration Satisfaction
const ctrl1 = new LoopController();
const state1 = ctrl1.startGoalLoop({
  prompt: "Fix failing tests",
  condition: "exit:0",
  maxIterations: 5,
});
eq("LoopController: initial status is RUNNING", state1.status, "RUNNING");
eq("LoopController: initial iteration is 0", state1.iteration, 0);

const att1 = ctrl1.recordGoalAttempt({ output: "tests failed", exitCode: 1 });
check("LoopController: att1 not satisfied", !att1.satisfied);
check("LoopController: att1 continueLoop", att1.continueLoop);
eq("LoopController: att1 iteration is 1", att1.state.iteration, 1);
eq("LoopController: att1 consecutiveFailures is 1", att1.state.consecutiveFailures, 1);

const att2 = ctrl1.recordGoalAttempt({ output: "all tests passed", exitCode: 0 });
check("LoopController: att2 satisfied", att2.satisfied);
check("LoopController: att2 continueLoop is false", !att2.continueLoop);
eq("LoopController: att2 status is SATISFIED", att2.state.status, "SATISFIED");
eq("LoopController: att2 consecutiveFailures reset to 0", att2.state.consecutiveFailures, 0);

// 5. LoopController - Max Iteration Cap Enforcement
const ctrl2 = new LoopController();
const state2 = ctrl2.startGoalLoop({
  prompt: "Endless task",
  condition: "contains:NEVER_MATCH",
  maxIterations: 15,
});
eq("LoopController: maxIterations clamped to 10", state2.maxIterations, MAX_ITERATIONS_HARD_CAP);

for (let i = 1; i <= 9; i++) {
  ctrl2.recordSuccess();
  const res = ctrl2.recordGoalAttempt({ output: "attempt " + i, exitCode: 1 });
  check("LoopController: iteration " + i + " continues", res.continueLoop);
}

ctrl2.recordSuccess();
const att10 = ctrl2.recordGoalAttempt({ output: "attempt 10", exitCode: 1 });
check("LoopController: 10th attempt does not continue", !att10.continueLoop);
eq("LoopController: 10th attempt status is EXHAUSTED", att10.state.status, "EXHAUSTED");
check("LoopController: failureReason populated", Boolean(att10.state.failureReason && att10.state.failureReason.includes("Max iterations")));

// 6. LoopController - 5 Consecutive Failures Auto-Abort
const ctrl3 = new LoopController();
ctrl3.startGoalLoop({
  prompt: "Failing task",
  condition: "exit:0",
  maxIterations: 10,
});

for (let i = 1; i <= 4; i++) {
  const res = ctrl3.recordGoalAttempt({ output: "error", exitCode: 1 });
  check("LoopController: fail attempt " + i + " continues", res.continueLoop);
  eq("LoopController: consecutiveFailures is " + i, res.state.consecutiveFailures, i);
}

const att5 = ctrl3.recordGoalAttempt({ output: "error 5", exitCode: 1 });
check("LoopController: 5th failure aborts loop", !att5.continueLoop);
eq("LoopController: 5th failure status is FAILED", att5.state.status, "FAILED");
check("LoopController: 5th failure reason mentions 5 consecutive failures", Boolean(att5.state.failureReason && att5.state.failureReason.includes("5 consecutive failures")));

// 7. LoopController - Cancellation via stop()
const ctrl4 = new LoopController();
ctrl4.startIntervalLoop({
  prompt: "Periodic monitor",
  intervalMs: 5000,
});
eq("LoopController: interval loop starts RUNNING", ctrl4.getState()?.status, "RUNNING");
const stoppedState = ctrl4.stop();
eq("LoopController: stoppedState status is STOPPED", stoppedState?.status, "STOPPED");
eq("LoopController: getState() is STOPPED", ctrl4.getState()?.status, "STOPPED");

// 8. LoopControllerRegistry
const registry = new LoopControllerRegistry();
const registered = registry.registerLoop(ctrl4);
check("registry: registers controller", registered === ctrl4);
check("registry: gets registered state", registry.getLoop(ctrl4.getState()!.id)?.id === ctrl4.getState()!.id);
check("registry: lists active loops", registry.listLoops().length >= 1);

const runningCtrl = new LoopController();
runningCtrl.startIntervalLoop({ prompt: "tick", intervalMs: 10000 });
registry.registerLoop(runningCtrl);
eq("registry: stopAll stops active running loops", registry.stopAll(), 1);
eq("registry: runningCtrl now STOPPED", runningCtrl.getState()?.status, "STOPPED");

// L1 regression: a directly-constructed regex condition with an invalid pattern
// string must not crash evaluateGoalPredicate (parse-time validation is bypassed).
{
  let threw = false;
  let result = true;
  try {
    result = evaluateGoalPredicate({ type: "regex", raw: "regex:[", pattern: "[" } as any, { output: "x", exitCode: 0 });
  } catch {
    threw = true;
  }
  check("L1: invalid regex pattern string does not crash evaluateGoalPredicate", !threw && result === false);
  check("L1: valid regex string pattern still matches",
    evaluateGoalPredicate({ type: "regex", raw: "regex:ok", pattern: "ok" } as any, { output: "ok", exitCode: 0 }) === true);
  check("L1: pre-compiled RegExp pattern still matches",
    evaluateGoalPredicate({ type: "regex", raw: "regex:\\d+", pattern: /\d+/ } as any, { output: "n42", exitCode: 0 }) === true);
}

// Registry: stopped entries stay bounded so a long-lived session cannot grow it forever.
{
  const registry = new LoopControllerRegistry();
  for (let i = 0; i < 20; i++) {
    const ctrl = new LoopController();
    ctrl.startIntervalLoop({ id: `reg-${i}`, prompt: "p", intervalMs: 60_000, maxIterations: 1 });
    registry.registerLoop(ctrl);
    registry.stopLoop(`reg-${i}`);
  }
  const listed = registry.listLoops();
  check("registry: stopped entries are bounded", listed.length <= 9, `listed ${listed.length}`);
  check("registry: newest stopped loop is kept", listed.some((l) => l.id === "reg-19"));
  check("registry: oldest stopped loop is dropped", !listed.some((l) => l.id === "reg-0"));
}

// 9. LoopControllerRegistry.registerLoop(LoopState) preserves fresh: true + lightweight getters
{
  const freshReg = new LoopControllerRegistry();
  const emptyCtrl = new LoopController();
  eq("LoopController: getStatus() is null before start", emptyCtrl.getStatus(), null);
  eq("LoopController: getId() is null before start", emptyCtrl.getId(), null);

  const freshCtrl = freshReg.registerLoop({
    id: "goal-fresh-1",
    mode: "goal",
    prompt: "Run fresh checks",
    condition: parseGoalCondition("exit:0"),
    fresh: true,
    iteration: 0,
    maxIterations: 3,
    consecutiveFailures: 0,
    status: "RUNNING",
    startedAt: Date.now(),
  });
  eq("registry: registerLoop(LoopState) preserves fresh: true", freshCtrl.getState()?.fresh, true);
  eq("registry: getLoop preserves fresh: true", freshReg.getLoop("goal-fresh-1")?.fresh, true);
  eq("LoopController: getStatus() returns RUNNING", freshCtrl.getStatus(), "RUNNING");
  eq("LoopController: getId() returns id", freshCtrl.getId(), "goal-fresh-1");

  const nonFreshCtrl = freshReg.registerLoop({
    id: "goal-nonfresh-1",
    mode: "goal",
    prompt: "Run normal checks",
    condition: parseGoalCondition("exit:0"),
    iteration: 0,
    maxIterations: 3,
    consecutiveFailures: 0,
    status: "RUNNING",
    startedAt: Date.now(),
  });
  eq("registry: registerLoop(LoopState) omits fresh when unset", nonFreshCtrl.getState()?.fresh, undefined);
  freshCtrl.stop();
  eq("LoopController: getStatus() returns STOPPED after stop", freshCtrl.getStatus(), "STOPPED");
}

// 10. regex: length cap (512), nested-quantifier guard, and /g /y lastIndex reset
{
  const expectThrows = (name: string, fn: () => unknown) => {
    let threw = false;
    try {
      fn();
    } catch {
      threw = true;
    }
    check(name, threw);
  };

  expectThrows("parseGoalCondition: regex > 512 chars throws", () =>
    parseGoalCondition("regex:" + "a".repeat(513))
  );
  expectThrows("parseGoalCondition: nested quantifier (a+)+ throws", () =>
    parseGoalCondition("regex:(a+)+")
  );
  expectThrows("parseGoalCondition: nested quantifier (a*)* throws", () =>
    parseGoalCondition("regex:(a*)*")
  );
  expectThrows("parseGoalCondition: nested quantifier (a+){2,} throws", () =>
    parseGoalCondition("regex:(a+){2,}")
  );

  check(
    "parseGoalCondition: regex of exact length 512 allowed",
    parseGoalCondition("regex:" + "a".repeat(512)).pattern instanceof RegExp
  );
  check(
    "parseGoalCondition: (foo|bar)+ allowed",
    evaluateGoalPredicate("regex:(foo|bar)+", { output: "foobar" }) === true
  );
  check(
    "parseGoalCondition: pass \\d+/\\d+ allowed",
    evaluateGoalPredicate("regex:pass \\d+/\\d+", { output: "pass 3/3" }) === true
  );

  const unsafePatterns = ["a".repeat(513), "(a+)+", "(a*)*", "(a+){2,}"];
  for (const pat of unsafePatterns) {
    let threw = false;
    let res = true;
    try {
      res = evaluateGoalPredicate({ type: "regex", raw: "regex:" + pat, pattern: pat }, { output: "aaaaa" });
    } catch {
      threw = true;
    }
    check(
      "evaluateGoalPredicate: direct unsafe regex returns false without throwing (" + pat.slice(0, 12) + ")",
      !threw && res === false
    );
  }

  const globalCond: GoalCondition = { type: "regex", raw: "regex:ok", pattern: /ok/g };
  check("regex /g: call 1 matches", evaluateGoalPredicate(globalCond, { output: "ok" }) === true);
  check("regex /g: call 2 resets lastIndex and matches", evaluateGoalPredicate(globalCond, { output: "ok" }) === true);
  check("regex /g: call 3 resets lastIndex and matches", evaluateGoalPredicate(globalCond, { output: "ok" }) === true);

  const stickyCond: GoalCondition = { type: "regex", raw: "regex:ok", pattern: /ok/y };
  check("regex /y: call 1 matches", evaluateGoalPredicate(stickyCond, { output: "ok" }) === true);
  check("regex /y: call 2 resets lastIndex and matches", evaluateGoalPredicate(stickyCond, { output: "ok" }) === true);
}

// 11. eval: bounded LRU (MAX = 64) hit/eviction + syntax/runtime error returns false
{
  const OrigFunction = globalThis.Function;
  let compileCount = 0;
  const CountingFunction = function (this: unknown, ...args: string[]) {
    compileCount++;
    return OrigFunction(...args);
  } as unknown as FunctionConstructor;

  try {
    globalThis.Function = CountingFunction;

    const hitExpr = "eval:exitCode === 0 && output === 'hit'";
    check("eval LRU: first call passes", evaluateGoalPredicate(hitExpr, { output: "hit", exitCode: 0 }) === true);
    const afterFirst = compileCount;
    check("eval LRU: second call reuses cache with new args", evaluateGoalPredicate(hitExpr, { output: "miss", exitCode: 0 }) === false);
    eq("eval LRU: cache hit does not recompile", compileCount, afterFirst);

    // Fill all 64 slots with unique expressions e0..e63 (e0 is oldest).
    for (let i = 0; i < 64; i++) {
      const ok = evaluateGoalPredicate(`eval:output === 'lru_item_${i}'`, { output: `lru_item_${i}`, exitCode: 0 });
      if (!ok) check(`eval LRU: fill item ${i}`, false);
    }
    const afterFill = compileCount;

    // Touch e0 so e1 becomes the least-recently-used entry.
    check("eval LRU: touch e0 succeeds", evaluateGoalPredicate("eval:output === 'lru_item_0'", { output: "lru_item_0", exitCode: 0 }) === true);
    eq("eval LRU: touching e0 is a cache hit", compileCount, afterFill);

    // Insert 65th expression, evicting e1 (not e0).
    check("eval LRU: insert e64 succeeds", evaluateGoalPredicate("eval:output === 'lru_item_64'", { output: "lru_item_64", exitCode: 0 }) === true);
    eq("eval LRU: e64 compiled once", compileCount, afterFill + 1);

    // e0 should still be cached; e1 should have been evicted and recompile.
    const beforeCheckE0 = compileCount;
    check("eval LRU: e0 remains cached after eviction", evaluateGoalPredicate("eval:output === 'lru_item_0'", { output: "lru_item_0", exitCode: 0 }) === true);
    eq("eval LRU: e0 did not recompile", compileCount, beforeCheckE0);

    const beforeCheckE1 = compileCount;
    check("eval LRU: evicted e1 still evaluates accurately", evaluateGoalPredicate("eval:output === 'lru_item_1'", { output: "lru_item_1", exitCode: 0 }) === true);
    eq("eval LRU: evicted e1 recompiled once", compileCount, beforeCheckE1 + 1);
  } finally {
    globalThis.Function = OrigFunction;
  }

  let syntaxThrew = false;
  let syntaxResult = true;
  try {
    syntaxResult = evaluateGoalPredicate("eval:(((", { output: "ok", exitCode: 0 });
  } catch {
    syntaxThrew = true;
  }
  check("eval: syntax error returns false without throwing", !syntaxThrew && syntaxResult === false);

  let runtimeThrew = false;
  let runtimeResult = true;
  try {
    runtimeResult = evaluateGoalPredicate("eval:nonExistentLoopVar.prop", { output: "ok", exitCode: 0 });
  } catch {
    runtimeThrew = true;
  }
  check("eval: runtime error returns false without throwing", !runtimeThrew && runtimeResult === false);
}

// 12. judge: negation-aware (preserving "0 failed" trap)
{
  check("judge: '15 passed, 0 failed' passes", evaluateGoalPredicate("judge:x", { output: "15 passed, 0 failed" }) === true);
  check("judge: '10 passed, no failed' passes", evaluateGoalPredicate("judge:x", { output: "10 passed, no failed" }) === true);
  check("judge: '10 passed, zero failed' passes", evaluateGoalPredicate("judge:x", { output: "10 passed, zero failed" }) === true);
  check("judge: 'tests failed, step 1 complete' rejected", evaluateGoalPredicate("judge:x", { output: "tests failed, step 1 complete" }) === false);
  check("judge: nonzero failures alongside passes rejected", evaluateGoalPredicate("judge:x", { output: "10 passed, 10 failed" }) === false);
  check("judge: 'not passed' rejected", evaluateGoalPredicate("judge:x", { output: "not passed" }) === false);
  check("judge: 'did not succeed' rejected", evaluateGoalPredicate("judge:x", { output: "did not succeed" }) === false);
  check("judge: 'didn't pass' rejected", evaluateGoalPredicate("judge:x", { output: "didn't pass" }) === false);
  check("judge: 'failed to complete' rejected", evaluateGoalPredicate("judge:x", { output: "failed to complete" }) === false);
  check("judge: '0 passed' rejected", evaluateGoalPredicate("judge:x", { output: "0 passed" }) === false);
  check("judge: '0 passed, 0 failed' rejected", evaluateGoalPredicate("judge:x", { output: "0 passed, 0 failed" }) === false);
  check("judge: 'incomplete' rejected", evaluateGoalPredicate("judge:x", { output: "incomplete" }) === false);
  check("judge: 'task incomplete, status ok' rejected", evaluateGoalPredicate("judge:x", { output: "task incomplete, status ok" }) === false);
  check("judge: 'build unsuccessful' rejected", evaluateGoalPredicate("judge:x", { output: "build unsuccessful" }) === false);
}

console.log("\nloop-controller.test: " + pass + " passed, " + fail + " failed");
if (fail > 0) process.exit(1);
