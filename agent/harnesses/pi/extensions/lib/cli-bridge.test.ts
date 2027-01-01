/**
 * pi/extensions/lib/cli-bridge.ts の実機テスト。
 *
 * bridge-claude.ts・bridge-antigravity.ts・bridge-codex.tsの統合(2026-09-03)、および
 * security-audit指摘(SIGKILLフォールバック不発、プロセスグループkillへの修正)の
 * 再発防止テスト。fakeバイナリ(bashスクリプト)でspawn/abort/エラー系を検証する。
 * `bun run pi/extensions/lib/cli-bridge.test.ts` で実行(bun:testフレームワークは使わず、
 * このリポジトリの他テストスクリプトと同じ「PASS/FAILカウンタ + 非ゼロexit」スタイルに揃える)。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { deriveCliBridgeOutput, runCliBridge, getCircuitBreakerState, resetCircuitBreakers, CIRCUIT_BREAKER_EXIT_CODE } from "./cli-bridge";

let pass = 0;
let fail = 0;
function check(desc: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`ok: ${desc}`);
    pass++;
  } else {
    console.log(`FAIL: ${desc}${detail ? ` (${detail})` : ""}`);
    fail++;
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-bridge-test-"));

function writeFixture(name: string, content: string): string {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, content, { mode: 0o755 });
  return p;
}

async function main() {
  // 1. 正常終了・ストリーミング更新
  const okBin = writeFixture("ok.sh", "#!/usr/bin/env bash\necho line1\nsleep 0.1\necho line2\nexit 0\n");
  const updates: string[] = [];
  const r1 = await runCliBridge({
    binary: okBin,
    args: [],
    cwd: tmpDir,
    runningPlaceholder: "(running...)",
    onUpdate: (u) => updates.push(u.displayText),
  });
  check("normal completion: exitCode=0", r1.exitCode === 0, `got ${r1.exitCode}`);
  check("normal completion: stdout captured", r1.stdout === "line1\nline2\n", JSON.stringify(r1.stdout));
  check("normal completion: not aborted", r1.wasAborted === false);
  check("normal completion: streaming updates fired incrementally", updates.length >= 2, `got ${updates.length}`);

  // 2. 非ゼロ終了
  const failBin = writeFixture("fail.sh", "#!/usr/bin/env bash\necho oops >&2\nexit 3\n");
  const r2 = await runCliBridge({ binary: failBin, args: [], cwd: tmpDir, runningPlaceholder: "(running...)" });
  check("non-zero exit: exitCode=3", r2.exitCode === 3, `got ${r2.exitCode}`);
  const derived = deriveCliBridgeOutput(r2.exitCode, r2.stdout, r2.stderr, "fallback error text");
  check("non-zero exit: isError=true", derived.isError === true);

  // 3. missing binary
  const r3 = await runCliBridge({
    binary: path.join(tmpDir, "does-not-exist.sh"),
    args: [],
    cwd: tmpDir,
    runningPlaceholder: "(running...)",
  });
  check("missing binary: exitCode=1", r3.exitCode === 1, `got ${r3.exitCode}`);
  check("missing binary: stderr mentions Process error", r3.stderr.includes("Process error"), r3.stderr);

  // 4. abort — 協調的プロセス(SIGTERMに素直に応答)は3秒以内に終了する
  const cooperativeBin = writeFixture("cooperative.sh", "#!/usr/bin/env bash\ntrap 'exit 0' TERM\nsleep 30\n");
  const ac4 = new AbortController();
  setTimeout(() => ac4.abort(), 300);
  const start4 = Date.now();
  const r4 = await runCliBridge({
    binary: cooperativeBin,
    args: [],
    cwd: tmpDir,
    runningPlaceholder: "(running...)",
    signal: ac4.signal,
  });
  const elapsed4 = Date.now() - start4;
  check("abort (cooperative): wasAborted=true", r4.wasAborted === true);
  check("abort (cooperative): resolves quickly via SIGTERM (<2.5s)", elapsed4 < 2500, `elapsed=${elapsed4}ms`);

  // 5. abort — 非協調的プロセス(SIGTERMを無視)はSIGKILLフォールバック(プロセスグループkill)で
  // 約3.5秒以内に終了する(security-audit指摘の再発防止 — 旧実装は`proc.killed`を終了判定に
  // 使っており常にfalse判定でSIGKILLが不発、さらに単一PID killでは孫プロセス(このテストでは
  // 無いが一般のbashスクリプトが起動する子プロセス)がstdoutパイプを保持し続けてcloseイベントが
  // 自然終了まで遅延する実害があった)。
  const uncooperativeBin = writeFixture("uncooperative.sh", "#!/usr/bin/env bash\ntrap '' TERM\nsleep 30\n");
  const ac5 = new AbortController();
  setTimeout(() => ac5.abort(), 300);
  const start5 = Date.now();
  const r5 = await runCliBridge({
    binary: uncooperativeBin,
    args: [],
    cwd: tmpDir,
    runningPlaceholder: "(running...)",
    signal: ac5.signal,
  });
  const elapsed5 = Date.now() - start5;
  check("abort (uncooperative, SIGTERM ignored): wasAborted=true", r5.wasAborted === true);
  check(
    "abort (uncooperative): SIGKILL fallback fires within ~4s, not left to run 30s",
    elapsed5 < 5000,
    `elapsed=${elapsed5}ms`,
  );

  // 6. timeout — 協調的プロセス(timeoutMs 500)は exitCode 124 / timedOut=true を返し、
  //    直後に close がクリーンなコードで発火してもタイムアウト結果を優先する。
  resetCircuitBreakers();
  const slowBin = writeFixture("slow.sh", "#!/usr/bin/env bash\nsleep 30\n");
  const start6 = Date.now();
  const r6 = await runCliBridge({
    binary: slowBin,
    args: [],
    cwd: tmpDir,
    timeoutMs: 500,
    runningPlaceholder: "(running...)",
  });
  const elapsed6 = Date.now() - start6;
  check("timeout: exitCode=124", r6.exitCode === 124, `exitCode=${r6.exitCode}`);
  check("timeout: timedOut=true", r6.timedOut === true);
  check("timeout: resolves within ~5s", elapsed6 < 5000, `elapsed=${elapsed6}ms`);
  check("timeout: breaker counts a failure", getCircuitBreakerState(slowBin).failureCount === 1);

  // 7. circuit breaker — 3連続失敗で OPEN になり、後続呼び出しは即時 111 を返す。
  resetCircuitBreakers();
  const missing = path.join(tmpDir, "definitely-missing-bin");
  const r7a = await runCliBridge({ binary: missing, args: [], cwd: tmpDir, runningPlaceholder: "(running...)" });
  const r7b = await runCliBridge({ binary: missing, args: [], cwd: tmpDir, runningPlaceholder: "(running...)" });
  const r7c = await runCliBridge({ binary: missing, args: [], cwd: tmpDir, runningPlaceholder: "(running...)" });
  check("breaker: 3rd consecutive failure trips OPEN", getCircuitBreakerState(missing).status === "OPEN");
  const r7d = await runCliBridge({ binary: missing, args: [], cwd: tmpDir, runningPlaceholder: "(running...)" });
  check(
    "breaker: OPEN short-circuits with exitCode 111",
    r7d.exitCode === CIRCUIT_BREAKER_EXIT_CODE && r7a.exitCode === 1 && r7b.exitCode === 1 && r7c.exitCode === 1,
    `codes=${r7a.exitCode}/${r7b.exitCode}/${r7c.exitCode}/${r7d.exitCode}`
  );

  // 8. circuit breaker — 成功で CLOSED にリセットされる。
  resetCircuitBreakers();
  await runCliBridge({ binary: "definitely-missing-x", args: [], cwd: tmpDir, runningPlaceholder: "(running...)" });
  await runCliBridge({ binary: "definitely-missing-x", args: [], cwd: tmpDir, runningPlaceholder: "(running...)" });
  const okBin8 = writeFixture("ok8.sh", "#!/usr/bin/env bash\nexit 0\n");
  const r8ok = await runCliBridge({
    binary: okBin8,
    args: [],
    cwd: tmpDir,
    runningPlaceholder: "(running...)",
  });
  check("breaker: success resets state to CLOSED", r8ok.exitCode === 0 && getCircuitBreakerState(okBin8).failureCount === 0);

  // 9. pre-abort short-circuit — spawnせず breaker も一切更新しない
  resetCircuitBreakers();
  const preAbortMarker = path.join(tmpDir, "pre-abort-ran.marker");
  const preAbortBin = writeFixture(
    "pre-abort.sh",
    `#!/usr/bin/env bash\ntouch ${JSON.stringify(preAbortMarker)}\nexit 1\n`,
  );
  const ac9 = new AbortController();
  ac9.abort();
  const r9 = await runCliBridge({
    binary: preAbortBin,
    args: [],
    cwd: tmpDir,
    runningPlaceholder: "(running...)",
    signal: ac9.signal,
  });
  check("pre-abort: returns exitCode=130 and wasAborted=true", r9.exitCode === 130 && r9.wasAborted === true && r9.timedOut === false);
  check("pre-abort: zero spawn (marker absent)", !fs.existsSync(preAbortMarker));
  check(
    "pre-abort: breaker untouched",
    getCircuitBreakerState(preAbortBin).status === "CLOSED" && getCircuitBreakerState(preAbortBin).failureCount === 0,
  );

  // 10. split multi-byte UTF-8 across chunks — StringDecoder により文字化けしない
  const utf8Bin = writeFixture(
    "utf8-split.sh",
    `#!/usr/bin/env bash
python3 -I -B -u -c '
import sys, time
sys.stdout.buffer.write(b"\\xe3\\x81")
sys.stdout.buffer.flush()
time.sleep(0.03)
sys.stdout.buffer.write(b"\\x82\\xf0\\x9f")
sys.stdout.buffer.flush()
time.sleep(0.03)
sys.stdout.buffer.write(b"\\x9a\\x80\\n")
sys.stdout.buffer.flush()
'
`,
  );
  const r10 = await runCliBridge({
    binary: utf8Bin,
    args: [],
    cwd: tmpDir,
    runningPlaceholder: "(running...)",
  });
  check("utf8 split: decoded intact without replacement chars", r10.exitCode === 0 && r10.stdout === "あ🚀\n", JSON.stringify(r10.stdout));

  // 11. bounded maxOutputBytes truncation — stdout/stderr 独立上限 + 明示マーカー
  const bigOutBin = writeFixture(
    "big-out.sh",
    `#!/usr/bin/env bash
python3 -I -B -c 'import sys; sys.stdout.write("A" * 2048); sys.stderr.write("B" * 2048)'
`,
  );
  const r11 = await runCliBridge({
    binary: bigOutBin,
    args: [],
    cwd: tmpDir,
    maxOutputBytes: 64,
    runningPlaceholder: "(running...)",
  });
  check("maxOutputBytes: truncated flag is true", r11.truncated === true);
  check(
    "maxOutputBytes: stdout capped with truncation marker",
    r11.stdout.includes("[OUTPUT TRUNCATED]") && Buffer.byteLength(r11.stdout, "utf8") < 200,
    `len=${Buffer.byteLength(r11.stdout, "utf8")}`,
  );
  check(
    "maxOutputBytes: stderr capped with truncation marker",
    r11.stderr.includes("[OUTPUT TRUNCATED]") && Buffer.byteLength(r11.stderr, "utf8") < 200,
    `len=${Buffer.byteLength(r11.stderr, "utf8")}`,
  );
  check("small output: truncated flag is false", r10.truncated === false);

  // 12. single-probe half-open gate — 並行呼び出しは 111 で即拒否、失敗は即 OPEN、abort は gate 解放、成功は CLOSED
  resetCircuitBreakers();
  const modeFile = path.join(tmpDir, "probe-mode.txt");
  const probeBin = writeFixture(
    "probe.sh",
    `#!/usr/bin/env bash
mode="$(cat ${JSON.stringify(modeFile)} 2>/dev/null || echo fail)"
if [[ "$mode" == "slow-ok" ]]; then
  sleep 0.25
  echo probe-ok
  exit 0
elif [[ "$mode" == "slow-abort" ]]; then
  trap 'exit 0' TERM
  sleep 10
else
  echo probe-err >&2
  exit 2
fi
`,
  );
  fs.writeFileSync(modeFile, "fail");
  await runCliBridge({ binary: probeBin, args: [], cwd: tmpDir, circuitBreakerCooldownMs: 60, runningPlaceholder: "(running...)" });
  await runCliBridge({ binary: probeBin, args: [], cwd: tmpDir, circuitBreakerCooldownMs: 60, runningPlaceholder: "(running...)" });
  await runCliBridge({ binary: probeBin, args: [], cwd: tmpDir, circuitBreakerCooldownMs: 60, runningPlaceholder: "(running...)" });
  check("half-open setup: breaker is OPEN", getCircuitBreakerState(probeBin).status === "OPEN");

  // Wait past cooldown so next call transitions OPEN -> HALF_OPEN
  await new Promise((r) => setTimeout(r, 80));

  // First test: HALF_OPEN probe failure immediately trips back to OPEN
  const r12FailProbe = await runCliBridge({
    binary: probeBin,
    args: [],
    cwd: tmpDir,
    circuitBreakerCooldownMs: 60,
    runningPlaceholder: "(running...)",
  });
  check(
    "half-open: probe error immediately trips back to OPEN",
    r12FailProbe.exitCode === 2 && getCircuitBreakerState(probeBin).status === "OPEN",
    `code=${r12FailProbe.exitCode} status=${getCircuitBreakerState(probeBin).status}`,
  );

  // Wait past cooldown again; launch slow-abort probe and verify concurrent caller gets 111, then abort releases gate
  await new Promise((r) => setTimeout(r, 80));
  fs.writeFileSync(modeFile, "slow-abort");
  const ac12 = new AbortController();
  const p12Abort = runCliBridge({
    binary: probeBin,
    args: [],
    cwd: tmpDir,
    circuitBreakerCooldownMs: 60,
    signal: ac12.signal,
    runningPlaceholder: "(running...)",
  });
  const r12Concurrent = await runCliBridge({
    binary: probeBin,
    args: [],
    cwd: tmpDir,
    circuitBreakerCooldownMs: 60,
    runningPlaceholder: "(running...)",
  });
  check(
    "half-open: concurrent caller fast-rejected with 111 while probe in flight",
    r12Concurrent.exitCode === CIRCUIT_BREAKER_EXIT_CODE,
    `got ${r12Concurrent.exitCode}`,
  );
  ac12.abort();
  const r12Aborted = await p12Abort;
  check("half-open: aborted probe returns wasAborted=true", r12Aborted.wasAborted === true);

  // After aborted probe released halfOpenInFlight, a new probe can run and close the breaker
  fs.writeFileSync(modeFile, "slow-ok");
  const p12Ok = runCliBridge({
    binary: probeBin,
    args: [],
    cwd: tmpDir,
    circuitBreakerCooldownMs: 60,
    runningPlaceholder: "(running...)",
  });
  const r12Concurrent2 = await runCliBridge({
    binary: probeBin,
    args: [],
    cwd: tmpDir,
    circuitBreakerCooldownMs: 60,
    runningPlaceholder: "(running...)",
  });
  const r12Ok = await p12Ok;
  check(
    "half-open: second probe runs after abort release and blocks concurrent caller",
    r12Concurrent2.exitCode === CIRCUIT_BREAKER_EXIT_CODE && r12Ok.exitCode === 0,
    `concurrent=${r12Concurrent2.exitCode} probe=${r12Ok.exitCode}`,
  );
  check(
    "half-open: successful probe resets breaker to CLOSED",
    getCircuitBreakerState(probeBin).status === "CLOSED" && getCircuitBreakerState(probeBin).failureCount === 0,
  );

  // 13. abort listener cleanup — 正常終了・タイムアウト後も AbortSignal リスナが必ず解除される
  const ac13 = new AbortController();
  let added13 = 0;
  let removed13 = 0;
  const origAdd13 = ac13.signal.addEventListener.bind(ac13.signal);
  const origRemove13 = ac13.signal.removeEventListener.bind(ac13.signal);
  ac13.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
    added13++;
    return origAdd13(...args);
  }) as AbortSignal["addEventListener"];
  ac13.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
    removed13++;
    return origRemove13(...args);
  }) as AbortSignal["removeEventListener"];
  const r13 = await runCliBridge({
    binary: okBin8,
    args: [],
    cwd: tmpDir,
    signal: ac13.signal,
    runningPlaceholder: "(running...)",
  });
  check(
    "abort listener cleanup: listener removed on normal exit",
    r13.exitCode === 0 && added13 === 1 && removed13 === 1,
    `added=${added13} removed=${removed13}`,
  );

  // 14. getCircuitBreakerState() shallow snapshot immutability
  resetCircuitBreakers();
  const snapInit = getCircuitBreakerState(failBin);
  snapInit.status = "OPEN";
  snapInit.failureCount = 99;
  snapInit.lastFailureTime = 12345;
  const snapInitAfter = getCircuitBreakerState(failBin);
  check(
    "breaker snapshot: mutating uninitialized snapshot does not alter state",
    snapInitAfter.status === "CLOSED" && snapInitAfter.failureCount === 0 && snapInitAfter.lastFailureTime === 0,
  );
  await runCliBridge({ binary: failBin, args: [], cwd: tmpDir, runningPlaceholder: "(running...)" });
  const snapTracked = getCircuitBreakerState(failBin);
  snapTracked.status = "OPEN";
  snapTracked.failureCount = 777;
  snapTracked.lastFailureTime = 99999;
  const snapTrackedAfter = getCircuitBreakerState(failBin);
  check(
    "breaker snapshot: mutating tracked snapshot does not alter internal state",
    snapTrackedAfter.status === "CLOSED" && snapTrackedAfter.failureCount === 1 && snapTrackedAfter.lastFailureTime !== 99999,
    JSON.stringify(snapTrackedAfter),
  );

  fs.rmSync(tmpDir, { recursive: true, force: true });

  console.log("----");
  console.log(`pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
