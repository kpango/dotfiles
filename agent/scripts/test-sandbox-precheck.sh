#!/usr/bin/env bash
# Regression tests for agent/scripts/sandbox/gondolin-run.mjs, agent/scripts/bot/precheck-cron.sh
# and the zshenv telemetry/free-model opt-outs (Work Area 6).
# 様式: test-gen-tool-md.sh 準拠 (mktemp -d 隔離 / section() / [OK]・[FAIL] / total_fail 集計)。
# 実 ~/.hermes・実 ~/.local/bin・gh・ネットワークには触れない (PATH 先頭の stub / --dry-run のみ)。
#
# usage: agent/scripts/test-sandbox-precheck.sh
# exit: 0 = 全テストPASS, 1 = 1件以上FAIL
set -uo pipefail

ROOT="$(CDPATH='' cd -P -- "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GR="$ROOT/agent/scripts/sandbox/gondolin-run.mjs"
PC="$ROOT/agent/scripts/bot/precheck-cron.sh"
TG="$ROOT/agent/scripts/trail-guard.sh"
total_fail=0
section() { echo; echo "=== $1 ==="; }
check() { # check <desc> <cond: 0=pass>
  local desc="$1" cond="$2"
  if [ "$cond" -eq 0 ]; then
    echo "[OK] $desc"
  else
    echo "[FAIL] $desc"
    total_fail=$((total_fail + 1))
  fi
}
contains() { case "$1" in *"$2"*) return 0 ;; *) return 1 ;; esac; }

WORK="$(mktemp -d)"
cleanup() {
  [ -n "${WORK:-}" ] && [ -d "$WORK" ] || return 0
  chmod -R u+rwx -- "$WORK" 2>/dev/null || true
  command rm -rf -- "$WORK"
}
trap cleanup EXIT INT TERM

# Pin gondolin resolution so results do not depend on what the host has installed:
# a nonexistent module = "gondolin not installed". Tests that need gondolin override it (gr()).
NOMOD="$WORK/no-such-gondolin-module.mjs"
export GONDOLIN_RUN_MODULE="$NOMOD"

JS=node
command -v node >/dev/null 2>&1 || JS=bun

section "gondolin-run.mjs (fallback path)"
out="$("$JS" "$GR" --check 2>&1)"; rc=$?
check "--check exits 0" "$rc"
if contains "$out" "pa-sandbox"; then c=0; else c=1; fi
check "--check reports pa-sandbox backend" "$c"

out="$("$JS" "$GR" --dry-run -- echo hi 2>&1)"; rc=$?
check "--dry-run exits 0" "$rc"
if contains "$out" "backend: pa-sandbox"; then c=0; else c=1; fi
check "--dry-run names backend" "$c"
if contains "$out" "echo"; then c=0; else c=1; fi
check "--dry-run shows command" "$c"

# stub pa-sandbox: records argv, one per line
STUB="$WORK/pa-stub"
cat >"$STUB" <<'STUBEOF'
#!/usr/bin/env bash
printf '%s\n' "$@" >"$PA_STUB_OUT"
env >"$PA_STUB_OUT.env"
STUBEOF
chmod +x "$STUB"
export PA_STUB_OUT="$WORK/argv"
SECRET_TOKEN_T12=leak PA_STUB_OUT="$PA_STUB_OUT" GONDOLIN_RUN_ENV_ALLOW=PA_STUB_OUT \
  GONDOLIN_RUN_PA_SANDBOX="$STUB" "$JS" "$GR" -- echo 'a b;$(touch '"$WORK"'/pwned)' >/dev/null 2>&1
rc=$?
check "run via stub exits 0" "$rc"
if [ "$(sed -n 1p "$PA_STUB_OUT")" = "--" ]; then c=0; else c=1; fi
check "fallback passes -- first" "$c"
if [ "$(sed -n 3p "$PA_STUB_OUT")" = 'a b;$(touch '"$WORK"'/pwned)' ]; then c=0; else c=1; fi
check "args kept as one array element (no shell join)" "$c"
if [ ! -e "$WORK/pwned" ]; then c=0; else c=1; fi
check "no shell injection" "$c"
if ! grep -q SECRET_TOKEN_T12 "$PA_STUB_OUT.env"; then c=0; else c=1; fi
check "non-allowlisted env var not forwarded" "$c"
if grep -q '^PATH=' "$PA_STUB_OUT.env"; then c=0; else c=1; fi
check "PATH forwarded (allowlist)" "$c"

"$JS" "$GR" --dry-run >/dev/null 2>&1; rc=$?
if [ "$rc" -ne 0 ]; then c=0; else c=1; fi
check "no command -> non-zero" "$c"
GONDOLIN_RUN_PA_SANDBOX="$WORK/missing" PATH="/nonexistent" "$(command -v "$JS")" "$GR" --check >/dev/null 2>&1; rc=$?
if [ "$rc" -ne 0 ]; then c=0; else c=1; fi
check "no backend at all -> --check non-zero" "$c"

section "gondolin-run.mjs (gondolin path; STUB-ONLY: no real QEMU/gondolin on this host)"
# Fake @earendil-works/gondolin module: records every call as one JSON line in $GR_FAKE_LOG.
FAKE="$WORK/fake-gondolin.mjs"
cat >"$FAKE" <<'FAKEEOF'
import { appendFileSync } from "node:fs";
const log = (kind, data) => appendFileSync(process.env.GR_FAKE_LOG, `${kind} ${JSON.stringify(data)}\n`);
export function createHttpHooks(opts) {
  log("hooks", opts);
  if (process.env.GR_FAKE_HOOKS_LEAK) throw new Error(`bad hooks ${Object.values(opts.secrets)[0].value}`);
  const env = {};
  for (const k of Object.keys(opts.secrets ?? {})) env[k] = `PLACEHOLDER_${k}`;
  return { httpHooks: { fake: true }, env, secretManager: {} };
}
export class VM {
  static async create(opts) {
    log("create", opts);
    if (process.env.GR_FAKE_CREATE_HANG) await new Promise(() => {});
    if (process.env.GR_FAKE_CREATE_FAIL) throw new Error(`boom-create ${process.env.TOK ?? ""}`);
    return new VM();
  }
  async exec(argv) {
    log("exec", argv);
    if (process.env.GR_FAKE_EXEC_HANG) await new Promise((r) => setTimeout(r, 10000));
    if (process.env.GR_FAKE_EXEC_THROW) throw new Error(`boom-exec ${process.env.TOK ?? ""}`);
    const leak = process.env.GR_FAKE_ECHO_SECRET ? ` ${process.env.TOK}` : "";
    return {
      exitCode: process.env.GR_FAKE_NOEXIT ? undefined : Number(process.env.GR_FAKE_EXIT ?? 0),
      signal: null, ok: true, stdout: `guest-out${leak}\n`, stderr: leak ? `guest-err${leak}\n` : "",
    };
  }
  async close() {
    log("close", {});
    if (process.env.GR_FAKE_CLOSE_FAIL) throw new Error(`boom-close ${process.env.TOK ?? ""}`);
  }
}
FAKEEOF
QBIN="$WORK/qbin"; mkdir -p "$QBIN"
printf '#!/bin/sh\nexit 0\n' >"$QBIN/qemu-system-x86_64"; chmod +x "$QBIN/qemu-system-x86_64"
export GR_FAKE_LOG="$WORK/fake.log"
gr() { PATH="$QBIN:$PATH" GONDOLIN_RUN_ENV_ALLOW=PA_STUB_OUT GONDOLIN_RUN_MODULE="$FAKE" GONDOLIN_RUN_PA_SANDBOX="$STUB" "$JS" "$GR" "$@"; }
reset_log() { : >"$GR_FAKE_LOG"; command rm -f "$PA_STUB_OUT"; }

reset_log
out="$(gr --check 2>&1)"; rc=$?
check "gondolin+qemu: --check exits 0" "$rc"
if contains "$out" "backend: gondolin"; then c=0; else c=1; fi
check "gondolin+qemu: --check selects gondolin" "$c"

# deterministic "module present, qemu absent": PATH has no qemu-system-* (empty dir)
NOQ="$WORK/noq"; mkdir -p "$NOQ"
out="$(PATH="$NOQ" GONDOLIN_RUN_MODULE="$FAKE" GONDOLIN_RUN_PA_SANDBOX="$STUB" "$(command -v "$JS")" "$GR" --check 2>&1)"
if contains "$out" "detected"; then c=0; else c=1; fi
check "module without qemu: reported as detected/unavailable" "$c"
if contains "$out" "backend: pa-sandbox"; then c=0; else c=1; fi
check "module without qemu: --check selects pa-sandbox" "$c"
if ! contains "$out" "backend: gondolin"; then c=0; else c=1; fi
check "module without qemu: gondolin not selected" "$c"
out="$(gr --check --backend pa-sandbox 2>&1)"
if contains "$out" "backend: pa-sandbox"; then c=0; else c=1; fi
check "--backend pa-sandbox: --check follows the explicit choice" "$c"

reset_log
ARGS=(echo 'a b' 'x"y' $'l1\nl2')
out="$(SECRET_TOKEN_T12=leak gr -- "${ARGS[@]}" 2>&1)"; rc=$?
check "gondolin run exits 0" "$rc"
if contains "$out" "guest-out"; then c=0; else c=1; fi
check "guest stdout forwarded" "$c"
if grep -qxF 'exec ["/bin/sh","-c","exec -- \"$@\"","sh","echo","a b","x\"y","l1\nl2"]' "$GR_FAKE_LOG"; then c=0; else c=1; fi
check "argv passed as array (spaces/quotes/newline intact)" "$c"
if grep -q '^hooks {"allowedHosts":\[\]' "$GR_FAKE_LOG"; then c=0; else c=1; fi
check "allowedHosts defaults to [] (deny all)" "$c"
if ! grep '^create ' "$GR_FAKE_LOG" | grep -q SECRET_TOKEN_T12; then c=0; else c=1; fi
check "host env not forwarded to guest" "$c"
if grep -q '^close ' "$GR_FAKE_LOG"; then c=0; else c=1; fi
check "vm.close called" "$c"
if [ ! -e "$PA_STUB_OUT" ]; then c=0; else c=1; fi
check "pa-sandbox not used when gondolin selected" "$c"

reset_log
GR_FAKE_EXIT=7 gr -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 7 ]; then c=0; else c=1; fi
check "guest exit code propagated" "$c"
if grep -q '^close ' "$GR_FAKE_LOG"; then c=0; else c=1; fi
check "close called after non-zero exit" "$c"

reset_log
GR_FAKE_EXEC_THROW=1 gr -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -ne 0 ]; then c=0; else c=1; fi
check "exec throw -> non-zero" "$c"
if grep -q '^close ' "$GR_FAKE_LOG"; then c=0; else c=1; fi
check "close called after exec throw" "$c"

reset_log
gr --allow-host api.example.com --allow-host b.example.com -- true >/dev/null 2>&1
if grep -q '^hooks {"allowedHosts":\["api.example.com","b.example.com"\]' "$GR_FAKE_LOG"; then c=0; else c=1; fi
check "--allow-host sets explicit allowedHosts" "$c"

reset_log
out="$(TOK=sekrit-value gr --secret TOK@h1.example,h2.example -- true 2>&1)"; rc=$?
check "secret run exits 0" "$rc"
if grep '^hooks ' "$GR_FAKE_LOG" | grep -q '"TOK":{"hosts":\["h1.example","h2.example"\],"value":"sekrit-value"}'; then c=0; else c=1; fi
check "secret read from host env and given to createHttpHooks" "$c"
if ! grep '^create ' "$GR_FAKE_LOG" | grep -q sekrit-value; then c=0; else c=1; fi
check "secret value absent from VM.create (guest sees placeholder only)" "$c"
if grep '^create ' "$GR_FAKE_LOG" | grep -q PLACEHOLDER_TOK; then c=0; else c=1; fi
check "guest env carries placeholder" "$c"
if ! contains "$out" "sekrit-value"; then c=0; else c=1; fi
check "secret value never printed" "$c"

reset_log
(unset TOK; gr --secret TOK@h1.example -- true) >/dev/null 2>&1; rc=$?
if [ "$rc" -ne 0 ]; then c=0; else c=1; fi
check "missing secret env -> non-zero" "$c"
if [ ! -s "$GR_FAKE_LOG" ]; then c=0; else c=1; fi
check "missing secret: no VM created" "$c"

reset_log
out="$(TOK=sekrit-value gr --dry-run --secret TOK@h1.example -- echo hi 2>&1)"; rc=$?
check "gondolin --dry-run exits 0" "$rc"
if contains "$out" "backend: gondolin"; then c=0; else c=1; fi
check "gondolin --dry-run names backend" "$c"
if ! contains "$out" "sekrit-value"; then c=0; else c=1; fi
check "dry-run hides secret value" "$c"
if [ ! -s "$GR_FAKE_LOG" ]; then c=0; else c=1; fi
check "dry-run creates no VM" "$c"

reset_log
GR_FAKE_CREATE_FAIL=1 gr -- true >"$WORK/cf.out" 2>"$WORK/cf.err"; rc=$?
if [ "$rc" -ne 0 ]; then c=0; else c=1; fi
check "VM.create failure -> non-zero" "$c"
if grep -q "pa-sandbox" "$WORK/cf.err"; then c=0; else c=1; fi
check "VM.create failure message points to --backend pa-sandbox" "$c"
if [ ! -e "$PA_STUB_OUT" ]; then c=0; else c=1; fi
check "VM.create failure does NOT fall back silently" "$c"

reset_log
gr --backend pa-sandbox -- echo hi >/dev/null 2>&1
if [ "$(sed -n 1p "$PA_STUB_OUT")" = "--" ]; then c=0; else c=1; fi
check "--backend pa-sandbox forces fallback even if gondolin usable" "$c"
if [ ! -s "$GR_FAKE_LOG" ]; then c=0; else c=1; fi
check "--backend pa-sandbox does not touch gondolin" "$c"

GONDOLIN_RUN_PA_SANDBOX="$STUB" "$JS" "$GR" --backend gondolin --check >/dev/null 2>&1; rc=$?
if [ "$rc" -ne 0 ]; then c=0; else c=1; fi
check "--backend gondolin without gondolin -> non-zero (no silent fallback)" "$c"

# --- fail-closed: pa-sandbox gives no egress/secret isolation, so those options must hard-fail ---
reset_log
out="$(TOK=valid-secret-1 gr --backend pa-sandbox --secret TOK@h1.example -- touch "$WORK/ran1" 2>&1)"; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "pa-sandbox + --secret -> exit 2" "$c"
if [ ! -e "$WORK/ran1" ] && [ ! -e "$PA_STUB_OUT" ]; then c=0; else c=1; fi
check "pa-sandbox + --secret: command not run" "$c"
if contains "$out" "egress"; then c=0; else c=1; fi
check "pa-sandbox + --secret: message explains missing egress/secret isolation" "$c"
out="$(gr --backend pa-sandbox --allow-host h1.example -- touch "$WORK/ran2" 2>&1)"; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "pa-sandbox + --allow-host -> exit 2" "$c"
if [ ! -e "$WORK/ran2" ] && [ ! -e "$PA_STUB_OUT" ]; then c=0; else c=1; fi
check "pa-sandbox + --allow-host: command not run" "$c"
out="$(TOK=valid-secret-1 gr --backend pa-sandbox --dry-run --secret TOK@h1.example -- true 2>&1)"; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "pa-sandbox + --secret + --dry-run -> exit 2" "$c"
# auto fallback (no qemu / no module) must fail the same way
out="$(TOK=valid-secret-1 GONDOLIN_RUN_PA_SANDBOX="$STUB" GONDOLIN_RUN_ENV_ALLOW=PA_STUB_OUT "$JS" "$GR" --secret TOK@h1.example -- touch "$WORK/ran3" 2>&1)"; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "auto fallback to pa-sandbox + --secret -> exit 2" "$c"
if [ ! -e "$WORK/ran3" ] && [ ! -e "$PA_STUB_OUT" ]; then c=0; else c=1; fi
check "auto fallback + --secret: command not run" "$c"
out="$(GONDOLIN_RUN_PA_SANDBOX="$STUB" GONDOLIN_RUN_ENV_ALLOW=PA_STUB_OUT "$JS" "$GR" --allow-host h1.example -- touch "$WORK/ran4" 2>&1)"; rc=$?
if [ "$rc" -eq 2 ] && [ ! -e "$WORK/ran4" ] && [ ! -e "$PA_STUB_OUT" ]; then c=0; else c=1; fi
check "auto fallback + --allow-host -> exit 2, not run" "$c"

# leading-dash command must not be parsed as an exec option
reset_log
gr -- -foo >/dev/null 2>&1
if grep -qxF 'exec ["/bin/sh","-c","exec -- \"$@\"","sh","-foo"]' "$GR_FAKE_LOG"; then c=0; else c=1; fi
check "leading-dash command passed after exec --" "$c"

# empty / blank --allow-host rejected
reset_log
gr --allow-host "" -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "empty --allow-host -> exit 2" "$c"
gr --allow-host "   " -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "blank --allow-host -> exit 2" "$c"
if [ ! -s "$GR_FAKE_LOG" ]; then c=0; else c=1; fi
check "bad --allow-host: no VM created" "$c"

# gondolin --dry-run applies the same secret env check as a real run
reset_log
(unset TOK; gr --dry-run --secret TOK@h1.example -- true) >/dev/null 2>&1; rc=$?
if [ "$rc" -ne 0 ]; then c=0; else c=1; fi
check "gondolin --dry-run with unset secret env -> non-zero" "$c"

# --- attempt 4: secret scrubbing, close failure, --check parity, secret name/host validation ---
reset_log
out="$(TOK=sekrit-value GR_FAKE_CREATE_FAIL=1 gr --secret TOK@h1.example -- true 2>&1)"; rc=$?
if [ "$rc" -ne 0 ]; then c=0; else c=1; fi
check "VM.create failure with secret in error -> non-zero" "$c"
if ! contains "$out" "sekrit-value"; then c=0; else c=1; fi
check "VM.create error text: secret value scrubbed" "$c"
if contains "$out" "***"; then c=0; else c=1; fi
check "VM.create error text: placeholder *** shown" "$c"
out="$(TOK=sekrit-value GR_FAKE_HOOKS_LEAK=1 gr --secret TOK@h1.example -- true 2>&1)"; rc=$?
if [ "$rc" -ne 0 ] && ! contains "$out" "sekrit-value"; then c=0; else c=1; fi
check "createHttpHooks error text: secret value scrubbed" "$c"
out="$(TOK=sekrit-value GR_FAKE_EXEC_THROW=1 gr --secret TOK@h1.example -- true 2>&1)"; rc=$?
if [ "$rc" -ne 0 ] && ! contains "$out" "sekrit-value"; then c=0; else c=1; fi
check "exec error text: secret value scrubbed" "$c"

reset_log
out="$(TOK=sekrit-value GR_FAKE_CLOSE_FAIL=1 GR_FAKE_EXIT=7 gr --secret TOK@h1.example -- true 2>&1)"; rc=$?
if [ "$rc" -eq 7 ]; then c=0; else c=1; fi
check "close failure keeps the exec exit code (7)" "$c"
if ! contains "$out" "sekrit-value"; then c=0; else c=1; fi
check "close warning: secret scrubbed" "$c"
if ! contains "$out" "    at "; then c=0; else c=1; fi
check "close failure: no stack trace" "$c"
if [ "$(printf '%s\n' "$out" | grep -c 'close')" -eq 1 ]; then c=0; else c=1; fi
check "close failure: exactly one warning line" "$c"

out="$(gr --backend pa-sandbox --check --secret SECV@a 2>&1)"; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "--check: pa-sandbox + --secret -> exit 2 (same as run)" "$c"
out="$(gr --backend pa-sandbox --check --allow-host a.example 2>&1)"; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "--check: pa-sandbox + --allow-host -> exit 2" "$c"
GONDOLIN_RUN_PA_SANDBOX="$STUB" "$JS" "$GR" --check --secret SECV@a >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "--check: auto falls back to pa-sandbox + --secret -> exit 2" "$c"
(export SECV=valid-secret-1; gr --check --secret SECV@a) >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 0 ]; then c=0; else c=1; fi
check "--check: gondolin selected + --secret with env set -> exit 0" "$c"

out="$(env -u GONDOLIN_RUN_MODULE -u GONDOLIN_RUN_PA_SANDBOX "$JS" "$GR" --check 2>&1)"
if ! contains "$out" "overridden (test hook)"; then c=0; else c=1; fi
check "--check: no override note without test hooks" "$c"
out="$(gr --check 2>&1)"
if contains "$out" "overridden (test hook)"; then c=0; else c=1; fi
check "--check: override note when test hooks are set" "$c"

reset_log
for bad in __proto__ constructor prototype; do
  (export "$bad=valid-secret-1"; gr --secret "$bad@evil.example" -- true) >/dev/null 2>&1; rc=$?
  if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
  check "reserved secret name $bad rejected (exit 2)" "$c"
done
TOK=valid-secret-1 gr --secret TOK@a.example --secret TOK@b.example -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "duplicate secret name rejected" "$c"
if [ ! -s "$GR_FAKE_LOG" ]; then c=0; else c=1; fi
check "invalid secret options: no VM created" "$c"
for bad in '*' 'a.example*' 'a.*.com' '*.' '*.*'; do
  TOK=valid-secret-1 gr --secret "TOK@$bad" -- true >/dev/null 2>&1; rc=$?
  if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
  check "secret host '$bad' rejected (exit 2)" "$c"
done
TOK=valid-secret-1 gr --secret 'TOK@*.example.com' -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 0 ]; then c=0; else c=1; fi
check "secret host '*.example.com' accepted" "$c"

# --- attempt 5 ---
(unset SECV; gr --check --secret SECV@a) >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "--check: gondolin + unset secret env -> exit 2 (same as run)" "$c"
(export SECV=; gr --check --secret SECV@a) >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "--check: gondolin + empty secret env -> exit 2" "$c"
out="$(unset SECV; gr --check --secret SECV@a 2>&1)"
if ! contains "$out" "backend: gondolin"; then c=0; else c=1; fi
check "--check: no 'backend:' success line when the secret check fails" "$c"

no_echo() { # no_echo <desc> <args...>: must exit 2 and never print the mistaken secret text
  local desc="$1" o r cond
  shift
  o="$(gr "$@" -- true 2>&1)"; r=$?
  if [ "$r" -eq 2 ] && ! contains "$o" SECRETVAL123; then cond=0; else cond=1; fi
  check "$desc" "$cond"
}
no_echo "bad --secret NAME=value: value not echoed" --secret TOKEN=SECRETVAL123@h
no_echo "--secret=VALUE (unknown option): not echoed" --secret=SECRETVAL123
no_echo "unknown option: not echoed" --SECRETVAL123
no_echo "unknown backend: not echoed" --backend SECRETVAL123
no_echo "bad secret host: not echoed" --secret 'SECRETVAL123@a*'
no_echo "unset secret env: name not echoed" --secret SECRETVAL123@h
no_echo "duplicate secret: name not echoed" --secret SECRETVAL123@h --secret SECRETVAL123@h
no_echo "reserved secret name: not echoed" --secret '__proto__@SECRETVAL123*'

# scrub: longest value first; guest output scrubbed too
reset_log
out="$(SHORTV=abcd TOK=abcdXYZ-long-tail GR_FAKE_CREATE_FAIL=1 gr --secret SHORTV@h1.example --secret TOK@h1.example -- true 2>&1)"
if ! contains "$out" "XYZ-long-tail"; then c=0; else c=1; fi
check "scrub replaces longer secret first (no suffix of the longer value leaks)" "$c"
reset_log
out="$(TOK=valid-secret-1 GR_FAKE_ECHO_SECRET=1 gr --secret TOK@h1.example -- true 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && ! contains "$out" "valid-secret-1" && contains "$out" "guest-out ***" && contains "$out" "guest-err ***"; then c=0; else c=1; fi
check "guest stdout/stderr scrubbed" "$c"
# short values are refused (not credible secrets; scrubbing them would over-replace)
reset_log
(export TOK=abc; gr --secret TOK@h1.example -- true) >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "secret value shorter than 4 chars -> exit 2" "$c"
if [ ! -s "$GR_FAKE_LOG" ]; then c=0; else c=1; fi
check "short secret: no VM created" "$c"
(export TOK=abcd; gr --secret TOK@h1.example -- true) >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 0 ]; then c=0; else c=1; fi
check "secret value of 4 chars accepted" "$c"

# guest exit code normalisation
for v in 256 -1 1.5 abc 1000; do
  out="$(GR_FAKE_EXIT=$v gr -- true 2>&1)"; rc=$?
  if [ "$rc" -eq 1 ] && contains "$out" "unexpected exit code from guest" && ! contains "$out" "$v"; then c=0; else c=1; fi
  check "guest exit '$v' -> exit 1 + notice, value not printed" "$c"
done
GR_FAKE_EXIT=255 gr -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 255 ]; then c=0; else c=1; fi
check "guest exit 255 passed through" "$c"
GR_FAKE_NOEXIT=1 gr -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 128 ]; then c=0; else c=1; fi
check "guest exit code missing -> 128 (unchanged)" "$c"

# option values must not swallow the next option; TLD-wide wildcard; Object.prototype names
reset_log
gr --allow-host --check -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "--allow-host followed by an option -> exit 2" "$c"
gr --secret --check -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "--secret followed by an option -> exit 2" "$c"
if [ ! -s "$GR_FAKE_LOG" ]; then c=0; else c=1; fi
check "option-as-value: no VM created" "$c"
TOK=valid-secret-1 gr --secret 'TOK@*.com' -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "secret host '*.com' (TLD-wide) rejected" "$c"
TOK=valid-secret-1 gr --secret 'TOK@*.io' -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "secret host '*.io' (TLD-wide) rejected" "$c"
# --- attempt 6 ---
# gondolin --dry-run: every printed line is scrubbed (argv and --allow-host both hold the secret value)
reset_log
out="$(TOK=supersecret123 gr --dry-run --secret TOK@api.example.com --allow-host supersecret123 -- curl -H 'Auth: supersecret123' 2>&1)"; rc=$?
if [ "$rc" -eq 0 ]; then c=0; else c=1; fi
check "gondolin --dry-run with secret in argv/allow-host exits 0" "$c"
if ! contains "$out" "supersecret123"; then c=0; else c=1; fi
check "gondolin --dry-run output never contains the secret value" "$c"
if contains "$out" 'Auth: ***'; then c=0; else c=1; fi
check "gondolin --dry-run: command line shows *** in place of the value" "$c"
if contains "$out" 'allowed hosts: ["***"]'; then c=0; else c=1; fi
check "gondolin --dry-run: allowed hosts line scrubbed" "$c"
if contains "$out" "backend: gondolin"; then c=0; else c=1; fi
check "gondolin --dry-run still names the backend" "$c"
if [ ! -s "$GR_FAKE_LOG" ]; then c=0; else c=1; fi
check "gondolin --dry-run (scrub case) creates no VM" "$c"

# --allow-host wildcards: same rule as --secret hosts
for bad in '*' '*.com' '*.io' 'a.*.com' 'SECRETVAL123*'; do
  out="$(gr --allow-host "$bad" -- true 2>&1)"; rc=$?
  if [ "$rc" -eq 2 ] && contains "$out" "--allow-host #1" && ! contains "$out" SECRETVAL123 && ! contains "$out" "$bad"; then c=0; else c=1; fi
  check "--allow-host '$bad' rejected (exit 2, position only in message)" "$c"
done
out="$(gr --allow-host ok.example --allow-host '*' -- true 2>&1)"; rc=$?
if [ "$rc" -eq 2 ] && contains "$out" "--allow-host #2"; then c=0; else c=1; fi
check "--allow-host '*' as 2nd value reports position #2" "$c"
if [ ! -s "$GR_FAKE_LOG" ]; then c=0; else c=1; fi
check "rejected --allow-host: no VM created" "$c"
reset_log
gr --allow-host '*.example.com' -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 0 ]; then c=0; else c=1; fi
check "--allow-host '*.example.com' accepted" "$c"
if grep -q '^hooks {"allowedHosts":\["\*.example.com"\]' "$GR_FAKE_LOG"; then c=0; else c=1; fi
check "--allow-host '*.example.com' reaches createHttpHooks" "$c"

# --- attempt 7 ---
# dry-run scrub must also hold for values that JSON.stringify would escape (quote, backslash, newline, tab)
vals=('pa"ss1234' 'pa\ss1234' $'pa\nss1234' $'pa\tss1234')
escs=('pa\"ss1234' 'pa\\ss1234' 'pa\nss1234' 'pa\tss1234')
names=(quote backslash newline tab)
for i in 0 1 2 3; do
  v="${vals[$i]}"; e="${escs[$i]}"
  reset_log
  out="$(TOK="$v" gr --dry-run --secret TOK@api.example.com -- curl -H "X: $v" "$v" 2>&1)"; rc=$?
  if [ "$rc" -eq 0 ]; then c=0; else c=1; fi
  check "dry-run with ${names[$i]}-bearing secret exits 0" "$c"
  if ! contains "$out" "$v" && ! contains "$out" "$e"; then c=0; else c=1; fi
  check "dry-run: ${names[$i]}-bearing secret absent in raw and JSON-escaped form" "$c"
  if contains "$out" '***'; then c=0; else c=1; fi
  check "dry-run: ${names[$i]}-bearing secret shown as ***" "$c"
  out="$(TOK="$v" gr --dry-run --secret TOK@api.example.com --allow-host "$v" -- true 2>&1)"; rc=$?
  if [ "$rc" -eq 2 ] && ! contains "$out" "$v" && ! contains "$out" "$e"; then c=0; else c=1; fi
  check "--allow-host holding a ${names[$i]}-bearing value: rejected, value not echoed" "$c"
done

# host grammar (both --allow-host and --secret hosts): ASCII host, optional leading wildcard label, optional :port
bads=('＊.com' '*.a. .com' '*.%2a.com' '*.рф' 'bare com' 'a/b.com' 'a.com/path' '*.a.com:abc' 'a.com:99999' ':443' 'a..com' '*.com:443' 'ex%61mple.com' 'ex.com.')
for bad in "${bads[@]}"; do
  out="$(gr --allow-host "$bad" -- true 2>&1)"; rc=$?
  if [ "$rc" -eq 2 ] && contains "$out" "--allow-host #1" && ! contains "$out" "$bad"; then c=0; else c=1; fi
  check "--allow-host '$bad' rejected (position only)" "$c"
  out="$(TOK=valid-secret-1 gr --secret "TOK@$bad" -- true 2>&1)"; rc=$?
  if [ "$rc" -eq 2 ] && contains "$out" "--secret #1" && ! contains "$out" "$bad"; then c=0; else c=1; fi
  check "--secret host '$bad' rejected (position only)" "$c"
done
for ok in example.com '*.example.com' api.example.com:443 '*.a.com:443'; do
  reset_log
  gr --allow-host "$ok" -- true >/dev/null 2>&1; rc=$?
  if [ "$rc" -eq 0 ]; then c=0; else c=1; fi
  check "--allow-host '$ok' accepted" "$c"
  TOK=valid-secret-1 gr --secret "TOK@$ok" -- true >/dev/null 2>&1; rc=$?
  if [ "$rc" -eq 0 ]; then c=0; else c=1; fi
  check "--secret host '$ok' accepted" "$c"
done

# SSRF/Egress negative GWT suite: reject localhost, IMDS, RFC1918, loopback, CGNAT, IPv6, alt IP encodings, :0, leading-zero ports, malformed RFC1123 labels, wildcard-over-IP
ssrf_bads=(
  localhost foo.localhost
  169.254.169.254 169.254.170.2 metadata.google.internal metadata.goog metadata
  foo.internal foo.local localdomain foo.localdomain home.arpa foo.home.arpa
  10.0.0.1 172.16.0.1 192.168.1.1
  127.0.0.1 0.0.0.0 100.64.0.1
  '[::1]' '[::ffff:169.254.169.254]'
  2130706433 0x7f000001 0177.0.0.1 127.1
  example.com:0 example.com:00443
  -bad.com bad-.com '*.169.254' '*.1.2'
)
reset_log
for bad in "${ssrf_bads[@]}"; do
  out="$(gr --allow-host "$bad" -- true 2>&1)"; rc=$?
  if [ "$rc" -eq 2 ] && contains "$out" "--allow-host #1"; then c=0; else c=1; fi
  check "SSRF --allow-host '$bad' rejected (exit 2)" "$c"
  out="$(TOK=valid-secret-1 gr --secret "TOK@$bad" -- true 2>&1)"; rc=$?
  if [ "$rc" -eq 2 ] && contains "$out" "--secret #1"; then c=0; else c=1; fi
  check "SSRF --secret host '$bad' rejected (exit 2)" "$c"
done
if [ ! -s "$GR_FAKE_LOG" ]; then c=0; else c=1; fi
check "SSRF rejected hosts: zero VMs created" "$c"
no_echo "SSRF rejected host with secret-like label: not echoed" --allow-host SECRETVAL123.localhost

# --check: every line scrubbed (path and qemu name carry the secret), after the fail-closed checks
mkdir -p "$WORK/sekr1234" "$WORK/qs"
cp "$STUB" "$WORK/sekr1234/pa"
printf '#!/bin/sh\nexit 0\n' >"$WORK/qs/qemu-system-sekr1234"; chmod +x "$WORK/qs/qemu-system-sekr1234"
out="$(TOK=sekr1234 PATH="$WORK/qs:$PATH" GONDOLIN_RUN_MODULE="$FAKE" GONDOLIN_RUN_PA_SANDBOX="$WORK/sekr1234/pa" "$JS" "$GR" --check --secret TOK@h.example 2>&1)"; rc=$?
if [ "$rc" -eq 0 ]; then c=0; else c=1; fi
check "--check with secret-bearing path/qemu name exits 0" "$c"
if ! contains "$out" "sekr1234"; then c=0; else c=1; fi
check "--check output never contains the secret value" "$c"
if contains "$out" "/***/pa" && contains "$out" "qemu-system-***"; then c=0; else c=1; fi
check "--check: path and qemu name lines show ***" "$c"
if contains "$out" "backend: gondolin"; then c=0; else c=1; fi
check "--check still names the backend" "$c"
out="$(unset TOK; PATH="$WORK/qs:$PATH" GONDOLIN_RUN_MODULE="$FAKE" GONDOLIN_RUN_PA_SANDBOX="$WORK/sekr1234/pa" "$JS" "$GR" --check --secret TOK@h.example 2>&1)"; rc=$?
if [ "$rc" -eq 2 ] && ! contains "$out" "available (" && ! contains "$out" "backend:"; then c=0; else c=1; fi
check "--check: secret check runs before any output (nothing printed on failure)" "$c"

for bad in PA_SANDBOX_PASS_ENV PA_SANDBOX_ALLOW_NO_GUARD PA_SANDBOX_ALLOW_HOST_PROC GONDOLIN_RUN_PA_SANDBOX GONDOLIN_RUN_MODULE; do
  reset_log
  PA_STUB_OUT="$PA_STUB_OUT" GONDOLIN_RUN_ENV_ALLOW="PA_STUB_OUT,$bad" GONDOLIN_RUN_PA_SANDBOX="$STUB" "$JS" "$GR" -- touch "$WORK/ran5" >/dev/null 2>&1; rc=$?
  if [ "$rc" -eq 2 ] && [ ! -e "$WORK/ran5" ] && [ ! -e "$PA_STUB_OUT" ]; then c=0; else c=1; fi
  check "GONDOLIN_RUN_ENV_ALLOW naming $bad -> exit 2, command not run" "$c"
done
PA_STUB_OUT="$PA_STUB_OUT" GONDOLIN_RUN_ENV_ALLOW="PA_STUB_OUT" GONDOLIN_RUN_PA_SANDBOX="$STUB" "$JS" "$GR" -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 0 ]; then c=0; else c=1; fi
check "GONDOLIN_RUN_ENV_ALLOW with an ordinary name still works" "$c"
for bad in toString hasOwnProperty valueOf isPrototypeOf; do
  (export "$bad=valid-secret-1"; gr --secret "$bad@a.example" -- true) >/dev/null 2>&1; rc=$?
  if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
  check "secret name $bad (Object.prototype) rejected" "$c"
done

section "gondolin-run.mjs (libkrun, resource opts, abort/PGID, extended env denylist)"
JS_BIN="$(command -v "$JS")"
KBIN="$WORK/kbin"; mkdir -p "$KBIN"
printf '#!/bin/sh\nexit 0\n' >"$KBIN/krun"; chmod +x "$KBIN/krun"
FKVM="$WORK/fake-kvm"; : >"$FKVM"; chmod 666 "$FKVM"
out="$(PATH="$KBIN:$NOQ" GONDOLIN_RUN_KVM_PATH="$FKVM" GONDOLIN_RUN_MODULE="$FAKE" GONDOLIN_RUN_PA_SANDBOX="$STUB" "$JS_BIN" "$GR" --check 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && contains "$out" "backend: gondolin" && contains "$out" "libkrun (krun)"; then c=0; else c=1; fi
check "libkrun (/dev/kvm rw + krun): --check selects gondolin" "$c"
out="$(PATH="$KBIN:$NOQ" GONDOLIN_RUN_KVM_PATH="$WORK/no-kvm" GONDOLIN_RUN_MODULE="$FAKE" GONDOLIN_RUN_PA_SANDBOX="$STUB" "$JS_BIN" "$GR" --check 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && contains "$out" "detected" && contains "$out" "backend: pa-sandbox"; then c=0; else c=1; fi
check "krun without rw /dev/kvm: falls back to pa-sandbox" "$c"

reset_log
gr --memory 512M --cpus 2 --start-timeout-ms 5000 -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 0 ] && grep -q '^create .*"memory":"512M".*"cpus":2' "$GR_FAKE_LOG"; then c=0; else c=1; fi
check "--memory/--cpus passed to VM.create" "$c"

reset_log
GONDOLIN_RUN_MEMORY=1G GONDOLIN_RUN_CPUS=4 GONDOLIN_RUN_START_TIMEOUT_MS=2000 gr -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 0 ] && grep -q '^create .*"memory":"1G".*"cpus":4' "$GR_FAKE_LOG"; then c=0; else c=1; fi
check "GONDOLIN_RUN_MEMORY/_CPUS/_START_TIMEOUT_MS passed to VM.create" "$c"

reset_log
GONDOLIN_RUN_MEMORY=1G GONDOLIN_RUN_CPUS=4 gr --memory 256M --cpus 1 -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 0 ] && grep -q '^create .*"memory":"256M".*"cpus":1' "$GR_FAKE_LOG"; then c=0; else c=1; fi
check "CLI --memory/--cpus overrides env" "$c"

reset_log
for bad_mem in 0 64M 128G abc ""; do
  gr --memory "$bad_mem" -- true >/dev/null 2>&1; rc=$?
  [ "$rc" -eq 2 ] && c=0 || c=1
  check "--memory '$bad_mem' rejected (exit 2)" "$c"
done
for bad_cpu in 0 -1 1.5 65 abc; do
  gr --cpus "$bad_cpu" -- true >/dev/null 2>&1; rc=$?
  [ "$rc" -eq 2 ] && c=0 || c=1
  check "--cpus '$bad_cpu' rejected (exit 2)" "$c"
done
for bad_to in 0 10 600001 abc; do
  gr --start-timeout-ms "$bad_to" -- true >/dev/null 2>&1; rc=$?
  [ "$rc" -eq 2 ] && c=0 || c=1
  check "--start-timeout-ms '$bad_to' rejected (exit 2)" "$c"
done
[ ! -s "$GR_FAKE_LOG" ] && c=0 || c=1
check "invalid resource/timeout options: no VM created" "$c"

reset_log
t0=$SECONDS
GR_FAKE_CREATE_HANG=1 gr --start-timeout-ms 80 -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -ne 0 ] && [ $((SECONDS - t0)) -lt 3 ]; then c=0; else c=1; fi
check "--start-timeout-ms aborts hung VM.create promptly" "$c"

reset_log
PATH="$QBIN:$PATH" GR_FAKE_EXEC_HANG=1 GONDOLIN_RUN_MODULE="$FAKE" GONDOLIN_RUN_PA_SANDBOX="$STUB" "$JS_BIN" "$GR" -- true >/dev/null 2>&1 &
gpid=$!
for _ in $(seq 1 40); do
  grep -q '^exec ' "$GR_FAKE_LOG" 2>/dev/null && break
  sleep 0.05
done
kill -TERM "$gpid" 2>/dev/null || true
wait "$gpid" 2>/dev/null; rc=$?
if [ "$rc" -eq 143 ] && grep -q '^close ' "$GR_FAKE_LOG"; then c=0; else c=1; fi
check "SIGTERM during gondolin vm.exec exits 143 and calls vm.close" "$c"

PGSTUB="$WORK/pa-pg-stub"
cat >"$PGSTUB" <<'PGSTUBEOF'
#!/usr/bin/env bash
sleep 30 &
echo $! >"$PA_PG_PIDFILE"
wait
PGSTUBEOF
chmod +x "$PGSTUB"
export PA_PG_PIDFILE="$WORK/grandchild.pid"
rm -f "$PA_PG_PIDFILE"
GONDOLIN_RUN_PA_SANDBOX="$PGSTUB" GONDOLIN_RUN_ENV_ALLOW=PA_PG_PIDFILE "$JS" "$GR" --backend pa-sandbox -- true >/dev/null 2>&1 &
grpid=$!
for _ in $(seq 1 40); do
  [ -s "$PA_PG_PIDFILE" ] && break
  sleep 0.05
done
gcpid="$(cat "$PA_PG_PIDFILE" 2>/dev/null || true)"
kill -TERM "$grpid" 2>/dev/null || true
wait "$grpid" 2>/dev/null; rc=$?
sleep 0.1
if [ "$rc" -eq 143 ] && [ -n "$gcpid" ] && ! kill -0 "$gcpid" 2>/dev/null; then c=0; else c=1; fi
check "SIGTERM on pa-sandbox path kills process group (-pid) and preserves 143" "$c"
[ -n "$gcpid" ] && kill -9 "$gcpid" 2>/dev/null || true

# SIGHUP (129) on gondolin and pa-sandbox paths
reset_log
PATH="$QBIN:$PATH" GR_FAKE_EXEC_HANG=1 GONDOLIN_RUN_MODULE="$FAKE" GONDOLIN_RUN_PA_SANDBOX="$STUB" "$JS_BIN" "$GR" -- true >/dev/null 2>&1 &
gpid=$!
for _ in $(seq 1 40); do
  grep -q '^exec ' "$GR_FAKE_LOG" 2>/dev/null && break
  sleep 0.05
done
kill -HUP "$gpid" 2>/dev/null || true
wait "$gpid" 2>/dev/null; rc=$?
if [ "$rc" -eq 129 ] && grep -q '^close ' "$GR_FAKE_LOG"; then c=0; else c=1; fi
check "SIGHUP during gondolin vm.exec exits 129 and calls vm.close" "$c"

rm -f "$PA_PG_PIDFILE"
GONDOLIN_RUN_PA_SANDBOX="$PGSTUB" GONDOLIN_RUN_ENV_ALLOW=PA_PG_PIDFILE "$JS" "$GR" --backend pa-sandbox -- true >/dev/null 2>&1 &
grpid=$!
for _ in $(seq 1 40); do
  [ -s "$PA_PG_PIDFILE" ] && break
  sleep 0.05
done
gcpid="$(cat "$PA_PG_PIDFILE" 2>/dev/null || true)"
kill -HUP "$grpid" 2>/dev/null || true
wait "$grpid" 2>/dev/null; rc=$?
sleep 0.1
if [ "$rc" -eq 129 ] && [ -n "$gcpid" ] && ! kill -0 "$gcpid" 2>/dev/null; then c=0; else c=1; fi
check "SIGHUP on pa-sandbox path kills process group (-pid) and preserves 129" "$c"
[ -n "$gcpid" ] && kill -9 "$gcpid" 2>/dev/null || true

# --memory / --cpus on pa-sandbox backend emits loud stderr warning without failing
reset_log
out="$(PA_STUB_OUT="$PA_STUB_OUT" GONDOLIN_RUN_ENV_ALLOW=PA_STUB_OUT GONDOLIN_RUN_PA_SANDBOX="$STUB" "$JS" "$GR" --backend pa-sandbox --memory 512M --cpus 2 -- true 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && printf '%s\n' "$out" | grep -qiE 'warn|ignored|not enforced|pa-sandbox' && printf '%s\n' "$out" | grep -qiE 'memory|cpus'; then c=0; else c=1; fi
check "--memory/--cpus with pa-sandbox emits stderr warning and exits 0" "$c"

EXSTUB="$WORK/pa-exit-stub"
printf '#!/usr/bin/env bash\nexit "${PA_STUB_EXIT:-0}"\n' >"$EXSTUB"; chmod +x "$EXSTUB"
PA_STUB_EXIT=7 GONDOLIN_RUN_ENV_ALLOW=PA_STUB_EXIT GONDOLIN_RUN_PA_SANDBOX="$EXSTUB" "$JS" "$GR" --backend pa-sandbox -- true >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 7 ]; then c=0; else c=1; fi
check "pa-sandbox async path preserves guest exit code (7)" "$c"

for bad_env in LD_PRELOAD LD_LIBRARY_PATH PYTHONPATH PYTHONSTARTUP NODE_OPTIONS BUN_OPTIONS BASH_ENV ENV GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT \
  AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN GITHUB_TOKEN GH_TOKEN NPM_TOKEN KUBECONFIG GOOGLE_APPLICATION_CREDENTIALS SSH_AUTH_SOCK DOCKER_AUTH_CONFIG \
  GCONV_PATH GLIBC_TUNABLES HOSTALIASES LOCPATH NLSPATH \
  SSL_CERT_FILE SSL_CERT_DIR REQUESTS_CA_BUNDLE CURL_CA_BUNDLE DENO_CERT \
  HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy \
  JAVA_TOOL_OPTIONS _JAVA_OPTIONS GOFLAGS RUSTC_WRAPPER MAKEFLAGS \
  DISPLAY WAYLAND_DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR GNUPGHOME \
  ANTHROPIC_API_KEY OPENAI_API_KEY GEMINI_API_KEY GOOGLE_API_KEY HF_TOKEN VAULT_TOKEN PGPASSWORD DATABASE_URL; do
  reset_log
  PA_STUB_OUT="$PA_STUB_OUT" GONDOLIN_RUN_ENV_ALLOW="PA_STUB_OUT,$bad_env" GONDOLIN_RUN_PA_SANDBOX="$STUB" "$JS" "$GR" -- touch "$WORK/ran_denylist" >/dev/null 2>&1; rc=$?
  if [ "$rc" -eq 2 ] && [ ! -e "$WORK/ran_denylist" ] && [ ! -e "$PA_STUB_OUT" ]; then c=0; else c=1; fi
  check "GONDOLIN_RUN_ENV_ALLOW rejects $bad_env (exit 2)" "$c"
done

section "precheck-cron.sh"
bash -n "$PC"; rc=$?
check "bash -n" "$rc"
BIN="$WORK/bin"; mkdir -p "$BIN"
mk_gh() { # mk_gh <stdout> <rc>; `gh repo view` answers "main", everything else prints <stdout>
  printf '#!/usr/bin/env bash\nif [ "${1:-}" = auth ]; then exit 0; fi\nif [ "${1:-}" = repo ]; then [ "${GH_STUB_REPO_FAIL:-0}" = 1 ] && exit 1; [ "${GH_STUB_REPO_EMPTY:-0}" = 1 ] && { echo; exit 0; }; echo main; exit 0; fi\nprintf "%%s\\n" "%s"\nexit %s\n' "$1" "$2" >"$BIN/gh"
  chmod +x "$BIN/gh"
}
mk_catalog() { # mk_catalog <rc> [stderr text]
  {
    printf 'import sys\n'
    [ -n "${2:-}" ] && printf 'sys.stderr.write(%s)\n' "$(python3 -c 'import json,sys; print(json.dumps(sys.argv[1] + "\n"))' "$2")"
    printf 'sys.exit(%s)\n' "$1"
  } >"$WORK/cat.py"
}
mk_catalog 0
export PRECHECK_CATALOG_SCRIPT="$WORK/cat.py"
run_pc() { PATH="$BIN:$PATH" bash "$PC" "$@"; }

mk_gh 0 0
out="$(run_pc --task pr-review --json)"; rc=$?
if [ "$rc" -eq 0 ] && [ "$out" = '{"action_required": false}' ]; then c=0; else c=1; fi
check "no events -> {\"action_required\": false}, exit 0" "$c"

mk_gh 2 0
out="$(run_pc --task pr-review --json)"; rc=$?
if [ "$rc" -eq 0 ]; then c=0; else c=1; fi
check "events -> exit 0" "$c"
if contains "$out" '"action_required": true'; then c=0; else c=1; fi
check "events -> action_required true" "$c"

mk_gh "boom" 1
out="$(run_pc --task ci-failure --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ]; then c=0; else c=1; fi
check "gh failure -> exit 3" "$c"
if contains "$out" '"action_required": null'; then c=0; else c=1; fi
check "gh failure -> null, not false" "$c"
if ! contains "$out" '"action_required": false'; then c=0; else c=1; fi
check "gh failure never reports false" "$c"

# gh missing: PATH has only the tools the script needs, without gh
NOGH="$WORK/nogh"; mkdir -p "$NOGH"
for t in bash env python3 sed cat date timeout; do p="$(command -v "$t")" && ln -sf "$p" "$NOGH/$t"; done
out="$(PATH="$NOGH" bash "$PC" --task pr-review --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null' && contains "$out" "gh not installed"; then c=0; else c=1; fi
check "gh absent -> exit 3 + null + reason" "$c"

# gh auth status exit 1 -> exit 3 + null + "gh not authenticated"
printf '#!/usr/bin/env bash\nif [ "${1:-}" = auth ]; then exit 1; fi\necho 0\n' >"$BIN/gh"; chmod +x "$BIN/gh"
out="$(run_pc --task pr-review --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null' && contains "$out" "gh not authenticated"; then c=0; else c=1; fi
check "gh auth status exit 1 -> exit 3 + null + gh not authenticated" "$c"

# Negative / malformed gh count -> exit 3 + null
for bad_cnt in "-1" " 2 " "abc" ""; do
  mk_gh "$bad_cnt" 0
  out="$(run_pc --task pr-review --json 2>/dev/null)"; rc=$?
  if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null' && contains "$out" "unexpected gh output"; then c=0; else c=1; fi
  check "malformed gh count '$bad_cnt' -> exit 3 + null" "$c"
done

# PRECHECK_CATALOG_SCRIPT non-regular-file rejection (symlink, dangling symlink, FIFO, directory)
printf 'import pathlib, sys\npathlib.Path(%s).write_text("ran")\nsys.exit(0)\n' \
  "$(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$WORK/cat-symlink-ran")" >"$WORK/cat-real.py"
ln -s "$WORK/cat-real.py" "$WORK/cat-link.py"
out="$(PRECHECK_CATALOG_SCRIPT="$WORK/cat-link.py" run_pc --task catalog-drift --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null' && [ ! -e "$WORK/cat-symlink-ran" ]; then c=0; else c=1; fi
check "PRECHECK_CATALOG_SCRIPT symlink rejected without execution (exit 3 + null)" "$c"

ln -s "$WORK/nonexistent-cat.py" "$WORK/cat-dangling.py"
out="$(PRECHECK_CATALOG_SCRIPT="$WORK/cat-dangling.py" run_pc --task catalog-drift --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null'; then c=0; else c=1; fi
check "PRECHECK_CATALOG_SCRIPT dangling symlink rejected (exit 3 + null)" "$c"

mkfifo "$WORK/cat.fifo"
out="$(PRECHECK_TIMEOUT=2 PRECHECK_CATALOG_SCRIPT="$WORK/cat.fifo" run_pc --task catalog-drift --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null'; then c=0; else c=1; fi
check "PRECHECK_CATALOG_SCRIPT FIFO rejected without hanging (exit 3 + null)" "$c"

mkdir -p "$WORK/cat-dir"
out="$(PRECHECK_CATALOG_SCRIPT="$WORK/cat-dir" run_pc --task catalog-drift --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null'; then c=0; else c=1; fi
check "PRECHECK_CATALOG_SCRIPT directory rejected (exit 3 + null)" "$c"

mk_gh failure 0
out="$(run_pc --task ci-failure --json)"; rc=$?
if [ "$rc" -eq 0 ] && contains "$out" '"action_required": true'; then c=0; else c=1; fi
check "latest default-branch run failed -> true" "$c"
mk_gh success 0
out="$(run_pc --task ci-failure --json)"
if [ "$out" = '{"action_required": false}' ]; then c=0; else c=1; fi
check "latest default-branch run succeeded -> false" "$c"
mk_gh "" 0
out="$(run_pc --task ci-failure --json)"
if [ "$out" = '{"action_required": false}' ]; then c=0; else c=1; fi
check "no completed run -> false" "$c"
# a gh stub that records its args: ci-failure must query only the default branch, 1 completed run
printf '#!/usr/bin/env bash\nif [ "${1:-}" = auth ]; then exit 0; fi\nif [ "${1:-}" = repo ]; then echo main; exit 0; fi\nprintf "%%s\\n" "$*" >>"%s/gh-args"\necho success\n' "$WORK" >"$BIN/gh"; chmod +x "$BIN/gh"
run_pc --task ci-failure --json >/dev/null
if grep -q -- '--branch main' "$WORK/gh-args" && grep -q -- '--status completed' "$WORK/gh-args" && grep -q -- '--limit 1' "$WORK/gh-args"; then c=0; else c=1; fi
check "ci-failure queries latest completed run on default branch" "$c"
mk_gh failure 0
out="$(GH_STUB_REPO_FAIL=1 run_pc --task ci-failure --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null'; then c=0; else c=1; fi
check "default-branch lookup failure -> exit 3 + null, not false" "$c"

mk_gh failure 0
out="$(GH_STUB_REPO_EMPTY=1 run_pc --task ci-failure --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null' && ! contains "$out" '"action_required": true'; then c=0; else c=1; fi
check "empty default branch name -> exit 3 + null (never true from another branch)" "$c"

for concl in timed_out startup_failure; do
  mk_gh "$concl" 0
  out="$(run_pc --task ci-failure --json)"
  if contains "$out" '"action_required": true'; then c=0; else c=1; fi
  check "latest run $concl -> true" "$c"
done
mk_gh cancelled 0
out="$(run_pc --task ci-failure --json)"
if [ "$out" = '{"action_required": false}' ]; then c=0; else c=1; fi
check "latest run cancelled -> false" "$c"

# (1) target repo is the dotfiles repo regardless of caller cwd
printf '#!/usr/bin/env bash\nif [ "${1:-}" = auth ]; then exit 0; fi\npwd -P >>"%s/gh-cwd"\nif [ "${1:-}" = repo ]; then echo main; else echo 0; fi\n' "$WORK" >"$BIN/gh"; chmod +x "$BIN/gh"
mkdir -p "$WORK/elsewhere"
(cd "$WORK/elsewhere" && run_pc --task all --json >/dev/null 2>&1)
if [ -s "$WORK/gh-cwd" ] && [ "$(sort -u "$WORK/gh-cwd")" = "$ROOT" ]; then c=0; else c=1; fi
check "gh runs with cwd = dotfiles repo root, not the caller's cwd" "$c"

# script outside a dotfiles checkout: ROOT cannot be established -> error, never a silent false
mkdir -p "$WORK/stray/a/b"; cp "$PC" "$WORK/stray/a/b/precheck-cron.sh"
out="$(PATH="$BIN:$PATH" bash "$WORK/stray/a/b/precheck-cron.sh" --task pr-review --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null'; then c=0; else c=1; fi
check "ROOT not a dotfiles checkout -> exit 3 + null" "$c"

# (2) timeout: a hung gh is "could not check", not a hang
printf '#!/usr/bin/env bash\nif [ "${1:-}" = auth ]; then exec sleep 5; fi\necho 0\n' >"$BIN/gh"; chmod +x "$BIN/gh"
start=$SECONDS
out="$(PRECHECK_TIMEOUT=1 run_pc --task pr-review --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null' && contains "$out" "timed out"; then c=0; else c=1; fi
check "hung gh -> timed out, exit 3 + null" "$c"
if [ $((SECONDS - start)) -lt 4 ]; then c=0; else c=1; fi
check "hung gh does not block beyond the timeout" "$c"
printf '#!/usr/bin/env python3\nimport time\ntime.sleep(5)\n' >"$WORK/slow.py"
out="$(PRECHECK_TIMEOUT=1 PRECHECK_CATALOG_SCRIPT="$WORK/slow.py" run_pc --task catalog-drift --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null' && contains "$out" "timed out"; then c=0; else c=1; fi
check "hung catalog script -> timed out, exit 3 + null" "$c"

# (4) confirmed hits survive a partial failure
mk_gh boom 1
mk_catalog 1 "FAIL: drift: /x/models.yml"
out="$(run_pc --task all --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null' && contains "$out" '"tasks": ["catalog-drift"]' && contains "$out" '"error"'; then c=0; else c=1; fi
check "partial failure: null + exit 3 but confirmed hit kept in tasks" "$c"

# (5) dry-run JSON is valid even with quotes in the catalog path
out="$(PRECHECK_CATALOG_SCRIPT='/tmp/a"b\c.py' run_pc --task all --dry-run --json)"
if printf '%s' "$out" | python3 -c 'import json,sys; json.load(sys.stdin)'; then c=0; else c=1; fi
check "--dry-run JSON parses with special chars in path" "$c"

mk_catalog 1 "FAIL: drift: /x/models.yml"
out="$(run_pc --task catalog-drift --json)"; rc=$?
if [ "$rc" -eq 0 ] && contains "$out" '"action_required": true'; then c=0; else c=1; fi
check "catalog drift -> true" "$c"
mk_catalog 0
out="$(run_pc --task catalog-drift --json)"
if [ "$out" = '{"action_required": false}' ]; then c=0; else c=1; fi
check "catalog in sync -> false" "$c"

mk_gh 0 0
out="$(run_pc --task all --json)"; rc=$?
if [ "$rc" -eq 0 ] && [ "$out" = '{"action_required": false}' ]; then c=0; else c=1; fi
check "all, no events -> false" "$c"

# dry-run must not call gh
printf '#!/usr/bin/env bash\ntouch "%s/gh-called"\nexit 0\n' "$WORK" >"$BIN/gh"; chmod +x "$BIN/gh"
out="$(run_pc --task all --dry-run --json)"; rc=$?
if [ "$rc" -eq 0 ]; then c=0; else c=1; fi
check "--dry-run exits 0" "$c"
if [ ! -e "$WORK/gh-called" ]; then c=0; else c=1; fi
check "--dry-run does not invoke gh" "$c"
if contains "$out" '"dry_run": true'; then c=0; else c=1; fi
check "--dry-run flagged in JSON" "$c"

run_pc --task bogus >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
check "unknown task -> exit 2" "$c"

# --- attempt 4 ---
# GH_REPO / GH_HOST from the caller must not redirect gh
printf '#!/usr/bin/env bash\nif [ "${1:-}" = auth ]; then exit 0; fi\nprintf "%%s|%%s|%%s|%%s\\n" "${GH_REPO-unset}" "${GH_HOST-unset}" "${GIT_DIR-unset}" "${GIT_WORK_TREE-unset}" >>"%s/gh-env"\nif [ "${1:-}" = repo ]; then echo main; else echo 0; fi\n' "$WORK" >"$BIN/gh"; chmod +x "$BIN/gh"
GH_REPO=evil/x GH_HOST=evil.example GIT_DIR=/evil/.git GIT_WORK_TREE=/evil run_pc --task all --json >/dev/null 2>&1
if [ -s "$WORK/gh-env" ] && [ "$(sort -u "$WORK/gh-env")" = "unset|unset|unset|unset" ]; then c=0; else c=1; fi
check "GH_REPO/GH_HOST/GIT_DIR/GIT_WORK_TREE from the caller are unset before calling gh" "$c"

# JSON stays valid with control characters
out="$(PRECHECK_CATALOG_SCRIPT=$'/a\nb\tc\001d\\e"f' run_pc --task all --dry-run --json)"
if printf '%s' "$out" | python3 -c 'import json,sys; json.load(sys.stdin)'; then c=0; else c=1; fi
check "--dry-run JSON valid with control chars in value" "$c"
mkdir -p "$WORK/stray2/a/b"; cp "$PC" "$WORK/stray2/a/b/pre"$'\n'$'\001'"cron.sh"
out="$(PATH="$BIN:$PATH" bash "$WORK/stray2/a/b/pre"$'\n'$'\001'"cron.sh" --task pr-review --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && printf '%s' "$out" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["action_required"] is None'; then c=0; else c=1; fi
check "fail_null JSON valid with control chars in script path" "$c"

# PRECHECK_TIMEOUT validation
for bad in 0 abc -5 1.5 007x; do
  PRECHECK_TIMEOUT="$bad" run_pc --task pr-review --json >/dev/null 2>&1; rc=$?
  if [ "$rc" -eq 2 ]; then c=0; else c=1; fi
  check "PRECHECK_TIMEOUT='$bad' rejected (exit 2)" "$c"
done

# oversized gh count must be an error, not a silent false
mk_gh 99999999999999999999999 0
out="$(run_pc --task pr-review --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null'; then c=0; else c=1; fi
check "oversized gh count -> exit 3 + null" "$c"

# CDPATH must not influence ROOT resolution
mk_gh 0 0
mkdir -p "$WORK/cdp/bot"
out="$(cd "$ROOT/agent/scripts" && PATH="$BIN:$PATH" CDPATH="$WORK/cdp" bash bot/precheck-cron.sh --task pr-review --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 0 ] && [ "$out" = '{"action_required": false}' ]; then c=0; else c=1; fi
check "exported CDPATH does not break ROOT resolution" "$c"

# catalog exit 1: only a drift marker means drift
mk_catalog 1 "FAIL: drift: /x/models.yml"
out="$(run_pc --task catalog-drift --json)"; rc=$?
if [ "$rc" -eq 0 ] && contains "$out" '"tasks": ["catalog-drift"]'; then c=0; else c=1; fi
check "catalog exit 1 + drift marker -> true" "$c"
mk_catalog 1 "FAIL: missing: /x/derived.json"
out="$(run_pc --task catalog-drift --json)"
if contains "$out" '"action_required": true'; then c=0; else c=1; fi
check "catalog exit 1 + missing-derived marker -> true" "$c"
mk_catalog 1 "FAIL: validation error:
bad schema"
out="$(run_pc --task catalog-drift --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null' && ! contains "$out" '"action_required": true'; then c=0; else c=1; fi
check "catalog exit 1 + validation error only -> exit 3 + null" "$c"
mk_catalog 1 "Traceback (most recent call last):
RuntimeError: boom"
out="$(run_pc --task catalog-drift --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ] && contains "$out" '"action_required": null'; then c=0; else c=1; fi
check "catalog exit 1 + uncaught exception -> exit 3 + null" "$c"
mk_catalog 1 "FAIL: catalog not found: /x"
out="$(run_pc --task catalog-drift --json 2>/dev/null)"; rc=$?
if [ "$rc" -eq 3 ]; then c=0; else c=1; fi
check "catalog exit 1 + not found -> exit 3" "$c"
mk_catalog 0

if grep -q 'timeout -k 5' "$PC"; then c=0; else c=1; fi
check "gh/python3 calls use timeout -k 5" "$c"

section "zshenv"
if [ "$(grep -c '^export DO_NOT_TRACK=1$' "$ROOT/zshenv")" -eq 1 ]; then c=0; else c=1; fi
check "DO_NOT_TRACK=1 exported exactly once" "$c"
if [ "$(grep -c '^export OPENCODE_DISABLE_FREE_MODELS=1$' "$ROOT/zshenv")" -eq 1 ]; then c=0; else c=1; fi
check "OPENCODE_DISABLE_FREE_MODELS=1 exported exactly once" "$c"
if ! grep -n '[[:space:]]$' "$ROOT/zshenv" >/dev/null; then c=0; else c=1; fi
check "zshenv has no trailing whitespace" "$c"

section "pa-sandbox (offline pa_sandbox_build_argv & fail-closed checks)"
PA="$ROOT/agent/scripts/sandbox/pa-sandbox"
bash -n "$PA"; rc=$?
check "pa-sandbox bash -n" "$rc"

# Minimal PATH containing system utilities without host $HOME bins or real bwrap
SYSBIN="$WORK/sysbin"; mkdir -p "$SYSBIN"
for tool in bash sh env python3 git find stat readlink realpath sed grep cat head tr chmod mkdir rm mktemp mkfifo wc sleep getent id cut basename dirname sort uniq; do
  tp="$(command -v "$tool" 2>/dev/null || true)"
  [ -n "$tp" ] && ln -sf "$tp" "$SYSBIN/$tool"
done

BW_OK="$WORK/bw_ok"; mkdir -p "$BW_OK"
cat >"$BW_OK/bwrap" <<'BWEOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then
  echo "bubblewrap 0.12.0"
  exit 0
fi
exit 0
BWEOF
chmod +x "$BW_OK/bwrap"

PA_HOME="$WORK/pa_home"
mkdir -p "$PA_HOME/.ssh" "$PA_HOME/.aws" "$PA_HOME/.gnupg" "$PA_HOME/.kube" \
  "$PA_HOME/.pi/agent/sessions" "$PA_HOME/.pi/agent/logs" \
  "$PA_HOME/.pi/agent/daemon-workers" "$PA_HOME/.pi/agent/rlm-ledger"
: >"$PA_HOME/.ssh/id_ed25519"
: >"$PA_HOME/.aws/credentials"
: >"$PA_HOME/.gnupg/secring.gpg"
: >"$PA_HOME/.kube/config"
printf '{"theme":"dark"}\n' >"$PA_HOME/.pi/agent/settings.json"
printf '{"token":"x"}\n' >"$PA_HOME/.pi/agent/auth.json"
printf '[]\n' >"$PA_HOME/.pi/agent/cron-jobs.json"

PA_REPO="$WORK/pa_repo"
mkdir -p "$PA_REPO"
git -C "$PA_REPO" init -q

# Helper: run pa_sandbox_build_argv in a clean subshell and print PA_BWRAP_ARGV one element per line
run_pa_build() {
  local ws="$1"
  shift || true
  (
    export HOME="$PA_HOME"
    export PATH="$BW_OK:$SYSBIN"
    unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR PA_SANDBOX_PASS_ENV PA_SANDBOX_RO_EXTRA \
      PA_SANDBOX_UNSHARE_NET PA_SANDBOX_ALLOW_NO_GIT PA_SANDBOX_ALLOW_OLD_BWRAP \
      PA_SANDBOX_ALLOW_HOST_PROC PA_SANDBOX_ALLOW_GIT_SYMLINKS PA_SANDBOX_GUARD_SCRIPT
    # shellcheck source=/dev/null
    source "$PA"
    pa_sandbox_build_argv "$ws" "$@" || exit $?
    pa_sandbox_tmp_hidden /tmp/pa-sandbox.test123 || exit $?
    printf '%s\n' "${PA_BWRAP_ARGV[@]}"
  )
}

argv_out="$(SECRET_XYZ=leak run_pa_build "$PA_REPO" </dev/null 2>"$WORK/pa_build.err")"; rc=$?
check "pa_sandbox_build_argv succeeds offline with stub bwrap" "$rc"

has_flag_pair() {
  local text="$1" flag="$2" p1="$3" p2="${4:-}"
  python3 -c '
import sys
flag, p1, p2 = sys.argv[1], sys.argv[2], sys.argv[3]
lines = sys.stdin.read().splitlines()
for i, tok in enumerate(lines):
    if tok == flag:
        if p2:
            if i + 2 < len(lines) and lines[i + 1] == p1 and lines[i + 2] == p2:
                sys.exit(0)
        else:
            if i + 1 < len(lines) and lines[i + 1] == p1:
                sys.exit(0)
sys.exit(1)
' "$flag" "$p1" "$p2" <<<"$text"
}

has_flag_pair "$argv_out" "--tmpfs" "$PA_HOME"; rc=$?
check "\$HOME is mounted as tmpfs" "$rc"

# Full containment-flag assertions on PA_BWRAP_ARGV
for req_flag in --unshare-user --disable-userns --assert-userns-disabled --unshare-ipc --unshare-uts --unshare-cgroup-try --unshare-pid --die-with-parent --new-session; do
  if printf '%s\n' "$argv_out" | grep -qxF -- "$req_flag"; then c=0; else c=1; fi
  check "PA_BWRAP_ARGV includes $req_flag" "$c"
done
has_flag_pair "$argv_out" "--hostname" "sandbox"; rc=$?
check "PA_BWRAP_ARGV includes --hostname sandbox" "$rc"
has_flag_pair "$argv_out" "--cap-drop" "ALL"; rc=$?
check "PA_BWRAP_ARGV includes --cap-drop ALL" "$rc"
has_flag_pair "$argv_out" "--proc" "/proc"; rc=$?
check "PA_BWRAP_ARGV includes --proc /proc" "$rc"
has_flag_pair "$argv_out" "--dev" "/dev"; rc=$?
check "PA_BWRAP_ARGV includes --dev /dev" "$rc"
has_flag_pair "$argv_out" "--tmpfs" "/tmp"; rc=$?
check "PA_BWRAP_ARGV includes --tmpfs /tmp" "$rc"

if printf '%s\n' "$argv_out" | grep -qE '(\.ssh|\.aws|\.gnupg|\.kube)'; then c=1; else c=0; fi
check "\$HOME/.ssh, .aws, .gnupg, .kube excluded from PA_BWRAP_ARGV" "$c"

for ro_file in settings.json auth.json cron-jobs.json; do
  has_flag_pair "$argv_out" "--ro-bind-try" "$PA_HOME/.pi/agent/$ro_file" "$PA_HOME/.pi/agent/$ro_file"; rc=$?
  check ".pi/agent/$ro_file mounted --ro-bind-try" "$rc"
done
for rw_dir in sessions logs; do
  has_flag_pair "$argv_out" "--bind" "$PA_HOME/.pi/agent/$rw_dir" "$PA_HOME/.pi/agent/$rw_dir"; rc=$?
  check ".pi/agent/$rw_dir mounted --bind" "$rc"
done
for tmp_dir in daemon-workers rlm-ledger; do
  has_flag_pair "$argv_out" "--tmpfs" "$PA_HOME/.pi/agent/$tmp_dir"; rc=$?
  check ".pi/agent/$tmp_dir mounted --tmpfs" "$rc"
done

python3 -c '
import sys
lines = sys.stdin.read().splitlines()
repo, gitdir = sys.argv[1], sys.argv[2]
bind_idx = ro_idx = -1
for i in range(len(lines) - 2):
    if lines[i] == "--bind" and lines[i + 1] == repo and lines[i + 2] == repo:
        bind_idx = i
    if lines[i] == "--ro-bind" and lines[i + 1] == gitdir and lines[i + 2] == gitdir:
        ro_idx = i
sys.exit(0 if 0 <= bind_idx < ro_idx else 1)
' "$PA_REPO" "$PA_REPO/.git" <<<"$argv_out"; rc=$?
check "--ro-bind .git appears after --bind repo" "$rc"

if printf '%s\n' "$argv_out" | grep -qxF -- "--clearenv" && ! printf '%s\n' "$argv_out" | grep -qxF "SECRET_XYZ" && printf '%s\n' "$argv_out" | grep -qxF "PATH"; then c=0; else c=1; fi
check "env scrubbed (--clearenv, non-allowlisted SECRET_XYZ omitted, PATH kept)" "$c"

# PA_SANDBOX_PASS_ENV allows PA_STUB_OUT, rejects loader/interpreter/git/secret/glibc/TLS/proxy vars
argv_pass="$(
  export HOME="$PA_HOME" PATH="$BW_OK:$SYSBIN" PA_STUB_OUT="$WORK/stub.out" PA_SANDBOX_PASS_ENV="PA_STUB_OUT"
  unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR
  # shellcheck source=/dev/null
  source "$PA"
  pa_sandbox_build_argv "$PA_REPO" || exit $?
  printf '%s\n' "${PA_BWRAP_ARGV[@]}"
)"; rc=$?
if [ "$rc" -eq 0 ] && has_flag_pair "$argv_pass" "--setenv" "PA_STUB_OUT" "$WORK/stub.out"; then c=0; else c=1; fi
check "PA_SANDBOX_PASS_ENV preserves legitimate PA_STUB_OUT" "$c"

for bad_pass in LD_PRELOAD LD_LIBRARY_PATH PYTHONPATH PYTHONSTARTUP NODE_OPTIONS BUN_OPTIONS BASH_ENV ENV ZDOTDIR CDPATH IFS \
  GIT_CONFIG_PARAMETERS GIT_SSH_COMMAND GIT_EXEC_PATH AWS_SECRET_ACCESS_KEY SSH_AUTH_SOCK \
  GCONV_PATH GLIBC_TUNABLES SSL_CERT_FILE CURL_CA_BUNDLE HTTP_PROXY https_proxy JAVA_TOOL_OPTIONS GOFLAGS \
  DISPLAY DBUS_SESSION_BUS_ADDRESS ANTHROPIC_API_KEY OPENAI_API_KEY DATABASE_URL; do
  (
    export HOME="$PA_HOME" PATH="$BW_OK:$SYSBIN" PA_SANDBOX_PASS_ENV="$bad_pass"
    unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR
    # shellcheck source=/dev/null
    source "$PA"
    pa_sandbox_build_argv "$PA_REPO"
  ) >/dev/null 2>&1; rc=$?
  [ "$rc" -ne 0 ] && c=0 || c=1
  check "PA_SANDBOX_PASS_ENV rejects $bad_pass" "$c"
done

# Sensitive credential paths rejected in PA_SANDBOX_RO_EXTRA and PA_SANDBOX_AGENT_RW_*
tilde='~'
for bad_ro in "$PA_HOME/.ssh" "$PA_HOME/.aws" "$PA_HOME/.gnupg" "$PA_HOME/.kube" "$tilde/.ssh" "$PA_HOME/app/.env" "$PA_HOME/app/.env.local"; do
  (
    export HOME="$PA_HOME" PATH="$BW_OK:$SYSBIN" PA_SANDBOX_RO_EXTRA="$bad_ro"
    unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR
    # shellcheck source=/dev/null
    source "$PA"
    pa_sandbox_build_argv "$PA_REPO"
  ) >/dev/null 2>&1; rc=$?
  [ "$rc" -ne 0 ] && c=0 || c=1
  check "PA_SANDBOX_RO_EXTRA rejects '$bad_ro'" "$c"
done
for bad_rw in "../.ssh" ".env" "auth.json"; do
  (
    export HOME="$PA_HOME" PATH="$BW_OK:$SYSBIN"
    unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR
    # shellcheck disable=SC2034
    PA_SANDBOX_AGENT_RW_FILES=("$bad_rw")
    # shellcheck source=/dev/null
    source "$PA"
    pa_sandbox_build_argv "$PA_REPO"
  ) >/dev/null 2>&1; rc=$?
  [ "$rc" -ne 0 ] && c=0 || c=1
  check "PA_SANDBOX_AGENT_RW_FILES rejects '$bad_rw'" "$c"
done

# Intermediate-symlink RW dir rejected fail-closed
mkdir -p "$WORK/rw_outside"
ln -s "$WORK/rw_outside" "$PA_HOME/.pi/agent/rw_escape"
(
  export HOME="$PA_HOME" PATH="$BW_OK:$SYSBIN"
  unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR
  # shellcheck source=/dev/null
  source "$PA"
  # shellcheck disable=SC2034
  PA_SANDBOX_AGENT_RW_DIRS=("rw_escape/sub")
  pa_sandbox_build_argv "$PA_REPO"
) >/dev/null 2>&1; rc=$?
if [ "$rc" -ne 0 ] && [ ! -e "$WORK/rw_outside/sub" ]; then c=0; else c=1; fi
check "intermediate-symlink PA_SANDBOX_AGENT_RW_DIRS rejected without creating target" "$c"
rm -f "$PA_HOME/.pi/agent/rw_escape"

# PA_SANDBOX_UNSHARE_NET=1 adds --unshare-net and passes pa_sandbox_tmp_hidden
argv_net="$(
  export HOME="$PA_HOME" PATH="$BW_OK:$SYSBIN" PA_SANDBOX_UNSHARE_NET=1
  unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR
  # shellcheck source=/dev/null
  source "$PA"
  pa_sandbox_build_argv "$PA_REPO" || exit $?
  pa_sandbox_tmp_hidden /tmp/pa-sandbox.test123 || exit $?
  printf '%s\n' "${PA_BWRAP_ARGV[@]}"
)" ; rc=$?
if [ "$rc" -eq 0 ] && printf '%s\n' "$argv_net" | grep -qxF -- "--unshare-net"; then c=0; else c=1; fi
check "PA_SANDBOX_UNSHARE_NET=1 emits --unshare-net and passes pa_sandbox_tmp_hidden" "$c"

(
  # shellcheck source=/dev/null
  source "$PA"
  PA_BWRAP_ARGV=(bwrap --ro-bind / / --tmpfs /tmp --unknown-flag --)
  pa_sandbox_tmp_hidden /tmp/pa-sandbox.test123
) >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && c=0 || c=1
check "pa_sandbox_tmp_hidden fails closed on unknown flag" "$c"

(
  # shellcheck source=/dev/null
  source "$PA"
  PA_BWRAP_ARGV=(bwrap --ro-bind / / --tmpfs /tmp --args 6 --)
  pa_sandbox_tmp_hidden /tmp/pa-sandbox.test123
) >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && c=0 || c=1
check "pa_sandbox_tmp_hidden fails closed on --args" "$c"

# --args 6 -- cmdline secret-absence test via stub bwrap in pa_sandbox_verify_guard & pa_sandbox_main
BW_ARGS="$WORK/bw_args"; mkdir -p "$BW_ARGS"
cat >"$BW_ARGS/bwrap" <<BWAE
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then
  echo "bubblewrap 0.12.0"
  exit 0
fi
if [ "\${1:-}" = "--args" ]; then
  fd6_tmp="$WORK/bw_args_last.fd6"
  cat <&6 >"\$fd6_tmp" 2>/dev/null || true
  if tr '\0' '\n' <"\$fd6_tmp" | grep -qx -- '--info-fd'; then
    printf '%s\n' "\$@" >"$WORK/bw_args_main.cli"
    cp "\$fd6_tmp" "$WORK/bw_args_main.fd6"
    printf x >&4 2>/dev/null || true
  else
    printf '%s\n' "\$@" >"$WORK/bw_args_vg.cli"
    cp "\$fd6_tmp" "$WORK/bw_args_vg.fd6"
    echo "PA-PROBE-ALLOWED"
  fi
  exit 0
fi
exit 0
BWAE
chmod +x "$BW_ARGS/bwrap"

rm -f "$WORK/bw_args_vg.cli" "$WORK/bw_args_vg.fd6" "$WORK/bw_args_main.cli" "$WORK/bw_args_main.fd6"
(
  export HOME="$PA_HOME" PATH="$BW_ARGS:$SYSBIN" OPENCODE_API_KEY="secret-fd6-vg-98765"
  unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR PA_SANDBOX_ALLOW_NO_GUARD PA_SANDBOX_GUARD_SCRIPT PA_SANDBOX_GUARD_PREFIX
  # shellcheck source=/dev/null
  source "$PA"
  pa_sandbox_build_argv "$PA_REPO" || exit $?
  pa_sandbox_verify_guard
) >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 0 ] \
  && grep -qxF -- "--args" "$WORK/bw_args_vg.cli" \
  && grep -qxF "6" "$WORK/bw_args_vg.cli" \
  && grep -qxF -- "--" "$WORK/bw_args_vg.cli" \
  && ! grep -q "secret-fd6-vg-98765" "$WORK/bw_args_vg.cli" \
  && ! grep -qxF -- "--setenv" "$WORK/bw_args_vg.cli" \
  && tr '\0' '\n' <"$WORK/bw_args_vg.fd6" | grep -qxF "secret-fd6-vg-98765"; then c=0; else c=1; fi
check "pa_sandbox_verify_guard passes --args 6 -- and keeps secrets off CLI argv" "$c"

rm -f "$WORK/bw_args_vg.cli" "$WORK/bw_args_vg.fd6" "$WORK/bw_args_main.cli" "$WORK/bw_args_main.fd6"
(
  cd "$PA_REPO" || exit 1
  export HOME="$PA_HOME" PATH="$BW_ARGS:$SYSBIN" OPENCODE_API_KEY="secret-fd6-main-54321"
  unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR PA_SANDBOX_ALLOW_NO_GUARD PA_SANDBOX_GUARD_SCRIPT PA_SANDBOX_GUARD_PREFIX
  # shellcheck source=/dev/null
  source "$PA"
  pa_sandbox_watch() { :; }
  pa_sandbox_sweep_recorded() { PA_SANDBOX_SWEPT=1; return 0; }
  pa_sandbox_main -- true
) >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 0 ] \
  && grep -qxF -- "--args" "$WORK/bw_args_main.cli" \
  && grep -qxF "6" "$WORK/bw_args_main.cli" \
  && grep -qxF -- "--" "$WORK/bw_args_main.cli" \
  && ! grep -q "secret-fd6-main-54321" "$WORK/bw_args_main.cli" \
  && ! grep -qxF -- "--setenv" "$WORK/bw_args_main.cli" \
  && tr '\0' '\n' <"$WORK/bw_args_main.fd6" | grep -qxF "secret-fd6-main-54321"; then c=0; else c=1; fi
check "pa_sandbox_main passes --args 6 -- and keeps secrets off CLI argv" "$c"

# GIT_DIR / GIT_WORK_TREE redirect immunity in pa_sandbox_repo_root
DECOY_GIT="$WORK/decoy_git"; mkdir -p "$DECOY_GIT"; git -C "$DECOY_GIT" init -q
PLAIN_DIR="$WORK/plain_non_git"; mkdir -p "$PLAIN_DIR"
mkdir -p "$PA_REPO/subdir"
rr_plain="$(
  export PATH="$SYSBIN" GIT_DIR="$DECOY_GIT/.git" GIT_WORK_TREE="$DECOY_GIT"
  # shellcheck source=/dev/null
  source "$PA"
  pa_sandbox_repo_root "$PLAIN_DIR"
)"
rr_sub="$(
  export PATH="$SYSBIN" GIT_DIR="$DECOY_GIT/.git" GIT_WORK_TREE="$DECOY_GIT"
  # shellcheck source=/dev/null
  source "$PA"
  pa_sandbox_repo_root "$PA_REPO/subdir"
)"
if [ "$rr_plain" = "$PLAIN_DIR" ] && [ "$rr_sub" = "$PA_REPO" ]; then c=0; else c=1; fi
check "pa_sandbox_repo_root ignores caller GIT_DIR/GIT_WORK_TREE redirect" "$c"

# pa_sandbox_cleanup rc=70 EXIT-trap propagation
CL_TMP="$(mktemp -d "$WORK/cltmp.XXXXXX")"
mkdir -p "$CL_TMP/run"
(
  # shellcheck source=/dev/null
  source "$PA"
  # shellcheck disable=SC2034
  PA_SANDBOX_TMP="$CL_TMP"
  # shellcheck disable=SC2034
  PA_SANDBOX_RUNDIR="$CL_TMP/run"
  # shellcheck disable=SC2034
  PA_SANDBOX_SWEPT=0
  # shellcheck disable=SC2034
  PA_SANDBOX_WATCHER=""
  # shellcheck disable=SC2034
  PA_SANDBOX_SCRUB_DIR=""
  trc=0
  trap 'trc=$?; pa_sandbox_cleanup "$trc"; exit $?' EXIT
  exit 0
) >/dev/null 2>&1; rc=$?
if [ "$rc" -eq 70 ] && [ ! -e "$CL_TMP" ]; then c=0; else c=1; fi
check "pa_sandbox_cleanup propagates rc=70 via EXIT trap and removes PA_SANDBOX_TMP" "$c"

# TIOCSTI non-0 --new-session enforcement under a real PTY ([[ -t 0 ]]) via pa_sandbox_legacy_tiocsti override
run_pa_pty() { # run_pa_pty <tiocsti_val> <allow_tiocsti> <stdout_file> <stderr_file>
  python3 - "$PA" "$PA_HOME" "$BW_OK:$SYSBIN" "$PA_REPO" "$1" "$2" "$3" "$4" <<'PYEOF'
import os, pty, subprocess, sys
pa, home, path, repo, tiocsti, allow, out_f, err_f = sys.argv[1:]
m, s = pty.openpty()
script = f"""
export HOME={home!r} PATH={path!r}
unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR PA_SANDBOX_ALLOW_TIOCSTI
if [ {allow!r} = "1" ]; then export PA_SANDBOX_ALLOW_TIOCSTI=1; fi
source {pa!r}
pa_sandbox_legacy_tiocsti() {{ echo {tiocsti!r}; }}
pa_sandbox_build_argv {repo!r} || exit $?
printf '%s\\n' "${{PA_BWRAP_ARGV[@]}}"
"""
try:
    with open(out_f, "wb") as fo, open(err_f, "wb") as fe:
        p = subprocess.run(["bash", "-c", script], stdin=s, stdout=fo, stderr=fe, check=False)
finally:
    os.close(s)
    os.close(m)
sys.exit(p.returncode)
PYEOF
}

run_pa_pty "1" "0" "$WORK/tiocsti_1.out" "$WORK/tiocsti_1.err"; rc=$?
if [ "$rc" -eq 0 ] && grep -qxF -- "--new-session" "$WORK/tiocsti_1.out" && grep -qi 'warning' "$WORK/tiocsti_1.err"; then c=0; else c=1; fi
check "TIOCSTI legacy_tiocsti=1 on PTY forces --new-session and emits warning" "$c"

run_pa_pty "0" "0" "$WORK/tiocsti_0.out" "$WORK/tiocsti_0.err"; rc=$?
if [ "$rc" -eq 0 ] && ! grep -qxF -- "--new-session" "$WORK/tiocsti_0.out"; then c=0; else c=1; fi
check "TIOCSTI legacy_tiocsti=0 on PTY omits --new-session" "$c"

run_pa_pty "1" "1" "$WORK/tiocsti_allow.out" "$WORK/tiocsti_allow.err"; rc=$?
if [ "$rc" -eq 0 ] && ! grep -qxF -- "--new-session" "$WORK/tiocsti_allow.out" && grep -qi 'warning' "$WORK/tiocsti_allow.err"; then c=0; else c=1; fi
check "PA_SANDBOX_ALLOW_TIOCSTI=1 omits --new-session with loud warning" "$c"

# PA_SANDBOX_MASK_PATHS: regular file -> --ro-bind /dev/null, dir -> --tmpfs, socket -> --ro-bind /dev/null
MASK_FILE="$WORK/mask_file"; : >"$MASK_FILE"
MASK_DIR="$WORK/mask_dir"; mkdir -p "$MASK_DIR"
MASK_SOCK="$WORK/mask.sock"
python3 -c 'import socket, sys; s = socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()' "$MASK_SOCK"
argv_mask="$(
  export HOME="$PA_HOME" PATH="$BW_OK:$SYSBIN" PA_SANDBOX_MASK_PATHS="$MASK_FILE $MASK_DIR $MASK_SOCK"
  unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR
  # shellcheck source=/dev/null
  source "$PA"
  pa_sandbox_build_argv "$PA_REPO" || exit $?
  printf '%s\n' "${PA_BWRAP_ARGV[@]}"
)"; rc=$?
if [ "$rc" -eq 0 ] \
  && has_flag_pair "$argv_mask" "--ro-bind" "/dev/null" "$MASK_FILE" \
  && has_flag_pair "$argv_mask" "--tmpfs" "$MASK_DIR" \
  && has_flag_pair "$argv_mask" "--ro-bind" "/dev/null" "$MASK_SOCK"; then c=0; else c=1; fi
check "PA_SANDBOX_MASK_PATHS masks regular file/socket via /dev/null and dir via --tmpfs" "$c"

# pa_sandbox_bwrap_bin: missing bwrap -> rc=127, setuid/setgid rejected, old version rejected unless override
(
  export PATH="$SYSBIN"
  # shellcheck source=/dev/null
  source "$PA"
  pa_sandbox_bwrap_bin
) >/dev/null 2>&1; rc=$?
[ "$rc" -eq 127 ] && c=0 || c=1
check "missing bwrap -> rc 127" "$c"

BW_SUID="$WORK/bw_suid"; mkdir -p "$BW_SUID"
cp "$BW_OK/bwrap" "$BW_SUID/bwrap"
chmod 4755 "$BW_SUID/bwrap" 2>/dev/null || true
if [ -u "$BW_SUID/bwrap" ]; then
  (
    export PATH="$BW_SUID:$SYSBIN"
    # shellcheck source=/dev/null
    source "$PA"
    pa_sandbox_bwrap_bin
  ) >/dev/null 2>&1; rc=$?
  [ "$rc" -ne 0 ] && c=0 || c=1
  check "setuid bwrap rejected" "$c"
else
  echo "[SKIP] setuid bwrap test skipped (setuid bit stripped on test filesystem)"
fi

BW_SGID="$WORK/bw_sgid"; mkdir -p "$BW_SGID"
cp "$BW_OK/bwrap" "$BW_SGID/bwrap"
chmod 2755 "$BW_SGID/bwrap" 2>/dev/null || true
if [ -g "$BW_SGID/bwrap" ]; then
  (
    export PATH="$BW_SGID:$SYSBIN"
    # shellcheck source=/dev/null
    source "$PA"
    pa_sandbox_bwrap_bin
  ) >/dev/null 2>&1; rc=$?
  [ "$rc" -ne 0 ] && c=0 || c=1
  check "setgid bwrap rejected" "$c"
else
  echo "[SKIP] setgid bwrap test skipped (setgid bit stripped on test filesystem)"
fi

BW_OLD="$WORK/bw_old"; mkdir -p "$BW_OLD"
printf '#!/usr/bin/env bash\necho "bubblewrap 0.11.0"\n' >"$BW_OLD/bwrap"; chmod +x "$BW_OLD/bwrap"
(
  export PATH="$BW_OLD:$SYSBIN"
  # shellcheck source=/dev/null
  source "$PA"
  pa_sandbox_bwrap_bin
) >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && c=0 || c=1
check "bwrap < 0.12.0 rejected" "$c"
old_warn_err="$(
  export PATH="$BW_OLD:$SYSBIN" PA_SANDBOX_ALLOW_OLD_BWRAP=1
  # shellcheck source=/dev/null
  source "$PA"
  pa_sandbox_bwrap_bin 2>&1 >/dev/null
)"; rc=$?
if [ "$rc" -eq 0 ] && printf '%s\n' "$old_warn_err" | grep -qi 'warning'; then c=0; else c=1; fi
check "PA_SANDBOX_ALLOW_OLD_BWRAP=1 allows old bwrap and emits warning" "$c"

# AppArmor userns guidance on --unshare-pid probe failure
BW_AA="$WORK/bw_aa"; mkdir -p "$BW_AA"
cat >"$BW_AA/bwrap" <<'AAEOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then
  echo "bubblewrap 0.12.0"
  exit 0
fi
echo "bwrap: setting up uid map: Permission denied" >&2
exit 1
AAEOF
chmod +x "$BW_AA/bwrap"
aa_err="$(
  export HOME="$PA_HOME" PATH="$BW_AA:$SYSBIN"
  unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR
  # shellcheck source=/dev/null
  source "$PA"
  pa_sandbox_build_argv "$PA_REPO" 2>&1
)"; rc=$?
if [ "$rc" -ne 0 ] && contains "$aa_err" "AppArmor" && contains "$aa_err" "apparmor_restrict_unprivileged_userns"; then c=0; else c=1; fi
check "AppArmor userns guidance emitted on --unshare-pid permission failure" "$c"

# Fail-closed workspace checks: missing .git, symlinked .git, hardlink, .. traversal + PA_SANDBOX_ALLOW_* warnings
NO_GIT_WS="$WORK/nogit_ws"; mkdir -p "$NO_GIT_WS"
run_pa_build "$NO_GIT_WS" >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && c=0 || c=1
check "missing .git fails closed" "$c"
nogit_err="$(
  export PA_SANDBOX_ALLOW_NO_GIT=1 HOME="$PA_HOME" PATH="$BW_OK:$SYSBIN"
  unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR
  # shellcheck source=/dev/null
  source "$PA"
  pa_sandbox_build_argv "$NO_GIT_WS" 2>&1 >/dev/null
)"; rc=$?
if [ "$rc" -eq 0 ] && printf '%s\n' "$nogit_err" | grep -qi 'warning'; then c=0; else c=1; fi
check "PA_SANDBOX_ALLOW_NO_GIT=1 allows workspace without .git and emits warning" "$c"

SYM_WS="$WORK/sym_ws"; mkdir -p "$SYM_WS/realgit"
ln -s realgit "$SYM_WS/.git"
run_pa_build "$SYM_WS" >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && c=0 || c=1
check "symlinked .git fails closed" "$c"

NEST_SYM_WS="$WORK/nest_sym_ws"; mkdir -p "$NEST_SYM_WS/sub/realgit"
git -C "$NEST_SYM_WS" init -q
ln -s realgit "$NEST_SYM_WS/sub/.git"
gitsym_err="$(
  export PA_SANDBOX_ALLOW_GIT_SYMLINKS=1 HOME="$PA_HOME" PATH="$BW_OK:$SYSBIN"
  unset XDG_CONFIG_HOME XDG_DATA_HOME ZDOTDIR
  # shellcheck source=/dev/null
  source "$PA"
  pa_sandbox_build_argv "$NEST_SYM_WS" 2>&1 >/dev/null
)"; rc=$?
if [ "$rc" -eq 0 ] && printf '%s\n' "$gitsym_err" | grep -qi 'warning'; then c=0; else c=1; fi
check "PA_SANDBOX_ALLOW_GIT_SYMLINKS=1 allows nested symlinked .git and emits warning" "$c"

HL_WS="$WORK/hl_ws"; mkdir -p "$HL_WS"
git -C "$HL_WS" init -q
printf '#!/bin/sh\nexit 0\n' >"$HL_WS/writable.sh"
ln "$HL_WS/writable.sh" "$HL_WS/.git/hooks/pre-commit"
run_pa_build "$HL_WS" >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && c=0 || c=1
check "hard-linked git hook to writable file fails closed" "$c"

DOT_WS="$WORK/dot_ws"; mkdir -p "$DOT_WS/tools" "$DOT_WS/hooks"
git -C "$DOT_WS" init -q
git -C "$DOT_WS" config core.hooksPath "tools/../hooks"
run_pa_build "$DOT_WS" >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && c=0 || c=1
check ".. traversal in git core.hooksPath fails closed" "$c"

# Non-stdio FD >= 3 closed except explicit keep list (3,4,7,8)
fd_res="$(
  # shellcheck source=/dev/null
  source "$PA"
  (
    pa_sandbox_close_fds 3 4 7 8
    python3 -c '
import os, sys
def is_open(fd):
    try:
        os.fstat(fd)
        return True
    except OSError:
        return False
assert all(is_open(fd) for fd in (3, 4, 7, 8)), "expected kept fds 3,4,7,8 open"
assert not is_open(5) and not is_open(6), "expected unkept fds 5,6 closed"
print("FD_OK")
'
  ) 3>&2 4>"$WORK/fd4" 5<"$PA_HOME/.pi/agent/settings.json" 6<"$PA_HOME/.pi/agent/auth.json" 7>"$WORK/fd7" 8>"$WORK/fd8"
)"; rc=$?
if [ "$rc" -eq 0 ] && [ "$fd_res" = "FD_OK" ]; then c=0; else c=1; fi
check "pa_sandbox_close_fds closes non-stdio FDs >= 3 except 3,4,7,8" "$c"

section "trail-guard.sh (negative GWT & cross-repo restore)"
bash -n "$TG"; rc=$?
check "trail-guard.sh bash -n" "$rc"

TG_DOT="$WORK/tg_dotfiles"
TG_OTHER="$WORK/tg_other_repo"
TG_HOME="$WORK/tg_home"
TG_REALBIN="$WORK/tg_realbin"
mkdir -p "$TG_DOT/agent/skills/trail" "$TG_OTHER" "$TG_HOME/.claude/skills/trail" "$TG_HOME/.gemini/skills/trail" "$TG_REALBIN"

init_tg_repo() {
  local d="$1"
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$d" init -q -b main
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$d" config user.email test@example.com
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$d" config user.name test
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$d" config commit.gpgsign false
}

init_tg_repo "$TG_DOT"
printf 'ORIGINAL-DOTFILES-SKILL\n' >"$TG_DOT/agent/skills/trail/SKILL.md"
printf '# AGENTS\n' >"$TG_DOT/AGENTS.md"
ln -s AGENTS.md "$TG_DOT/CLAUDE.md"
ln -s AGENTS.md "$TG_DOT/GEMINI.md"
GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$TG_DOT" add agent/skills/trail/SKILL.md AGENTS.md CLAUDE.md GEMINI.md
GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$TG_DOT" commit -q -m "init dotfiles"

ln -s "$TG_DOT/agent/skills/trail/SKILL.md" "$TG_HOME/.claude/skills/trail/SKILL.md"
ln -s "$TG_DOT/agent/skills/trail/SKILL.md" "$TG_HOME/.gemini/skills/trail/SKILL.md"

init_tg_repo "$TG_OTHER"
printf 'other\n' >"$TG_OTHER/README.md"
GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$TG_OTHER" add README.md
GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$TG_OTHER" commit -q -m "init other"

cat >"$TG_REALBIN/trail" <<'TGEOF'
#!/usr/bin/env bash
case "${TG_MODE:-noop}" in
  clobber_home_skill)
    printf 'UPSTREAM-CLOBBERED-VIA-HOME\n' >"$HOME/.claude/skills/trail/SKILL.md"
    ;;
  clobber_local_skill)
    printf 'UPSTREAM-CLOBBERED-LOCAL\n' >"${TG_TARGET_DIR:-$PWD}/agent/skills/trail/SKILL.md"
    ;;
  clobber_syms)
    rm -f "${TG_TARGET_DIR:-$PWD}/CLAUDE.md" "${TG_TARGET_DIR:-$PWD}/GEMINI.md"
    printf 'REGULAR-FILE\n' >"${TG_TARGET_DIR:-$PWD}/CLAUDE.md"
    ln -s WRONG.md "${TG_TARGET_DIR:-$PWD}/GEMINI.md"
    ;;
  term_clobber)
    printf 'CLOBBERED-BEFORE-TERM\n' >"${TG_TARGET_DIR:-$PWD}/agent/skills/trail/SKILL.md"
    echo "$$" >"$TG_CHILD_PIDFILE"
    printf 'READY\n' >"$TG_READY_FIFO"
    trap 'exit 143' TERM
    sleep 10 &
    spid=$!
    wait "$spid"
    ;;
  dir_over_file)
    rm -f "${TG_TARGET_DIR:-$PWD}/agent/skills/trail/SKILL.md"
    mkdir -p "${TG_TARGET_DIR:-$PWD}/agent/skills/trail/SKILL.md"
    ;;
  dir_over_sym)
    rm -f "${TG_TARGET_DIR:-$PWD}/CLAUDE.md"
    mkdir -p "${TG_TARGET_DIR:-$PWD}/CLAUDE.md"
    ;;
  print_env)
    printf 'REAL_TRAIL_OK ACTIVE=%s\n' "${_TRAIL_GUARD_ACTIVE-unset}"
    ;;
esac
exit 0
TGEOF
chmod +x "$TG_REALBIN/trail"

# 1. Cross-repo restore of dotfiles/agent/skills/trail/SKILL.md via $HOME/.claude/skills/trail/SKILL.md symlink
out="$(cd "$TG_OTHER" && HOME="$TG_HOME" TRAIL_REAL_BIN="$TG_REALBIN/trail" TG_MODE=clobber_home_skill bash "$TG" init 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && [ "$(cat "$TG_DOT/agent/skills/trail/SKILL.md")" = "ORIGINAL-DOTFILES-SKILL" ]; then c=0; else c=1; fi
check "cross-repo SKILL.md restored via \$HOME/.claude/skills/trail/SKILL.md symlink" "$c"

# 2. CLAUDE.md / GEMINI.md symlink restore
out="$(cd "$TG_DOT" && HOME="$TG_HOME" TRAIL_REAL_BIN="$TG_REALBIN/trail" TG_MODE=clobber_syms bash "$TG" init 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] \
  && [ -L "$TG_DOT/CLAUDE.md" ] && [ "$(readlink -- "$TG_DOT/CLAUDE.md")" = "AGENTS.md" ] \
  && [ -L "$TG_DOT/GEMINI.md" ] && [ "$(readlink -- "$TG_DOT/GEMINI.md")" = "AGENTS.md" ]; then c=0; else c=1; fi
check "CLAUDE.md and GEMINI.md symlinks restored after init clobber" "$c"

# 3. Unknown pre-subcommand flag (--agents claude init), -C=/dir init, and post-subcommand option value
out="$(cd "$TG_DOT" && HOME="$TG_HOME" TRAIL_REAL_BIN="$TG_REALBIN/trail" TG_MODE=clobber_local_skill bash "$TG" --agents claude init 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && [ "$(cat "$TG_DOT/agent/skills/trail/SKILL.md")" = "ORIGINAL-DOTFILES-SKILL" ]; then c=0; else c=1; fi
check "unknown pre-subcommand flag (--agents claude init) still guards and restores" "$c"

out="$(cd "$TG_OTHER" && HOME="$TG_HOME" TRAIL_REAL_BIN="$TG_REALBIN/trail" TG_MODE=clobber_syms TG_TARGET_DIR="$TG_DOT" bash "$TG" "-C=$TG_DOT" init 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && [ -L "$TG_DOT/CLAUDE.md" ] && [ "$(readlink -- "$TG_DOT/CLAUDE.md")" = "AGENTS.md" ]; then c=0; else c=1; fi
check "-C=/dir init resolves target repo and restores CLAUDE.md symlink" "$c"

out="$(cd "$TG_DOT" && HOME="$TG_HOME" TRAIL_REAL_BIN="$TG_REALBIN/trail" TG_MODE=clobber_syms bash "$TG" init --output "$TG_OTHER" 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && [ -L "$TG_DOT/CLAUDE.md" ] && [ "$(readlink -- "$TG_DOT/CLAUDE.md")" = "AGENTS.md" ]; then c=0; else c=1; fi
check "post-subcommand option value (init --output <other-dir>) does not divert guarded repo" "$c"

# 4. SIGTERM mid-run restore
TG_FIFO="$WORK/tg_ready.fifo"; mkfifo "$TG_FIFO"
TG_CPID="$WORK/tg_child.pid"; rm -f "$TG_CPID"
(
  cd "$TG_DOT" || exit 1
  exec env HOME="$TG_HOME" TRAIL_REAL_BIN="$TG_REALBIN/trail" TG_MODE=term_clobber TG_READY_FIFO="$TG_FIFO" TG_CHILD_PIDFILE="$TG_CPID" \
    bash "$TG" init >/dev/null 2>&1
) &
tg_pid=$!
read -r -t 5 _ <"$TG_FIFO" || true
kill -TERM "$tg_pid" 2>/dev/null || true
for _ in $(seq 1 20); do
  kill -0 "$tg_pid" 2>/dev/null || break
  sleep 0.05
done
if kill -0 "$tg_pid" 2>/dev/null && [ -s "$TG_CPID" ]; then
  kill -TERM "$(cat "$TG_CPID")" 2>/dev/null || true
fi
wait "$tg_pid" 2>/dev/null; rc=$?
if [ "$rc" -eq 143 ] && [ "$(cat "$TG_DOT/agent/skills/trail/SKILL.md")" = "ORIGINAL-DOTFILES-SKILL" ]; then c=0; else c=1; fi
check "SIGTERM mid-run restores protected SKILL.md and exits 143" "$c"
[ -s "$TG_CPID" ] && kill -9 "$(cat "$TG_CPID")" 2>/dev/null || true

# 5. Directory-over-file / directory-over-symlink emits explicit stderr error (no silent clobber / move-into-dir)
TG_DIRTEST="$WORK/tg_dirtest"
mkdir -p "$TG_DIRTEST/agent/skills/trail"
init_tg_repo "$TG_DIRTEST"
printf 'ORIGINAL-DIRTEST-SKILL\n' >"$TG_DIRTEST/agent/skills/trail/SKILL.md"
printf '# AGENTS\n' >"$TG_DIRTEST/AGENTS.md"
ln -s AGENTS.md "$TG_DIRTEST/CLAUDE.md"
GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$TG_DIRTEST" add agent/skills/trail/SKILL.md AGENTS.md CLAUDE.md
GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$TG_DIRTEST" commit -q -m "init dirtest"

dir_err="$(cd "$TG_DIRTEST" && HOME="$WORK/tg_empty_home" TRAIL_REAL_BIN="$TG_REALBIN/trail" TG_MODE=dir_over_file bash "$TG" init 2>&1)"; rc=$?
if [ -d "$TG_DIRTEST/agent/skills/trail/SKILL.md" ] && [ ! -e "$TG_DIRTEST/agent/skills/trail/SKILL.md/SKILL.md" ] && [ -n "$dir_err" ] && printf '%s\n' "$dir_err" | grep -qiE 'directory|error|cannot|refus'; then c=0; else c=1; fi
check "directory replacing SKILL.md emits explicit error without moving file inside dir" "$c"
rm -rf "$TG_DIRTEST/agent/skills/trail/SKILL.md"
printf 'ORIGINAL-DIRTEST-SKILL\n' >"$TG_DIRTEST/agent/skills/trail/SKILL.md"

symdir_err="$(cd "$TG_DIRTEST" && HOME="$WORK/tg_empty_home" TRAIL_REAL_BIN="$TG_REALBIN/trail" TG_MODE=dir_over_sym bash "$TG" init 2>&1)"; rc=$?
if [ -d "$TG_DIRTEST/CLAUDE.md" ] && [ ! -L "$TG_DIRTEST/CLAUDE.md" ] && [ ! -e "$TG_DIRTEST/CLAUDE.md/CLAUDE.md" ] && [ -n "$symdir_err" ] && printf '%s\n' "$symdir_err" | grep -qiE 'directory|error|cannot|refus'; then c=0; else c=1; fi
check "directory replacing CLAUDE.md symlink emits explicit error without silent skip" "$c"

# 6. ./trail empty/relative PATH hijack immunity
TG_HIJACK="$WORK/tg_hijack"; mkdir -p "$TG_HIJACK"
printf '#!/usr/bin/env bash\ntouch "%s/tg_hijacked"\nexit 99\n' "$WORK" >"$TG_HIJACK/trail"
chmod +x "$TG_HIJACK/trail"

out="$(cd "$TG_HIJACK" && unset TRAIL_REAL_BIN _TRAIL_GUARD_ACTIVE && PATH=":$TG_REALBIN:$SYSBIN" TG_MODE=print_env bash "$TG" map 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && contains "$out" "REAL_TRAIL_OK" && [ ! -e "$WORK/tg_hijacked" ]; then c=0; else c=1; fi
check "empty PATH entry does not execute ./trail hijack" "$c"

out="$(cd "$TG_HIJACK" && unset TRAIL_REAL_BIN _TRAIL_GUARD_ACTIVE && PATH=".:$TG_REALBIN:$SYSBIN" TG_MODE=print_env bash "$TG" map 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && contains "$out" "REAL_TRAIL_OK" && [ ! -e "$WORK/tg_hijacked" ]; then c=0; else c=1; fi
check "relative '.' PATH entry does not execute ./trail hijack" "$c"

# 7. Relative TRAIL_REAL_BIN rejection (rc=127)
out="$(cd "$TG_HIJACK" && unset _TRAIL_GUARD_ACTIVE && TRAIL_REAL_BIN="./trail" bash "$TG" map 2>&1)"; rc=$?
if [ "$rc" -eq 127 ] && [ ! -e "$WORK/tg_hijacked" ]; then c=0; else c=1; fi
check "relative TRAIL_REAL_BIN='./trail' rejected (rc=127) without execution" "$c"

# 8. _TRAIL_GUARD_ACTIVE unset on non-guarded exec + rc=126 on active recursion
out="$(cd "$TG_OTHER" && unset _TRAIL_GUARD_ACTIVE && TRAIL_REAL_BIN="$TG_REALBIN/trail" TG_MODE=print_env bash "$TG" map 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && contains "$out" "ACTIVE=unset"; then c=0; else c=1; fi
check "non-guarded subcommand exec leaves _TRAIL_GUARD_ACTIVE unset" "$c"

out="$(cd "$TG_OTHER" && _TRAIL_GUARD_ACTIVE=1 TRAIL_REAL_BIN="$TG_REALBIN/trail" TG_MODE=print_env bash "$TG" map 2>&1)"; rc=$?
if [ "$rc" -eq 126 ] && contains "$out" "recursion"; then c=0; else c=1; fi
check "_TRAIL_GUARD_ACTIVE=1 fails closed with rc=126 (recursion guard)" "$c"

echo
echo "---"
if [ "$total_fail" -gt 0 ]; then
  echo "test-sandbox-precheck: $total_fail 件のFAILあり"
  exit 1
fi
echo "test-sandbox-precheck: 全テストPASS"
exit 0
