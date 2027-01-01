#!/usr/bin/env bash
# Test hermes-cron-install.sh with a FAKE hermes (no Hermes install, no gateway, no network):
# manifest validation, generated pre-run gates (regular files, strict jq wakeAgent contract,
# compact/multiline JSON), idempotent job creation, --check, --dry-run, TZ matrix invariance,
# static DST/syntax/jobs.json audit, and hostile environment sanitization.
set -euo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
INSTALL="$ROOT/agent/scripts/bot/hermes-cron-install.sh"
PRECHECK_REAL="$ROOT/agent/scripts/bot/precheck-cron.sh"
MANIFEST_REAL="$ROOT/agent/harnesses/hermes/cron/jobs.json"

TMP="$(cd -P "$(mktemp -d)" && pwd)"
cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  rm -rf -- "$TMP"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

PASS_COUNT=0
pass() { PASS_COUNT=$((PASS_COUNT + 1)); echo "PASS: $1"; }
fail() { echo "FAIL: $1" >&2; exit 1; }

assert_wake_verdict() { # assert_wake_verdict <full_stdout> <true|false> <label>
  local out="$1" want="$2" label="$3" last_line
  last_line="$(printf '%s\n' "$out" | tail -n 1)"
  printf '%s\n' "$last_line" | jq -e --argjson want "$want" \
    'type == "object" and (keys == ["wakeAgent"]) and (.wakeAgent | type == "boolean") and (.wakeAgent == $want)' \
    >/dev/null 2>&1 || fail "$label: expected strict {\"wakeAgent\": $want} on last line (got: $last_line)"
}

# A scratch dotfiles tree: the real manifest + installer, a fake precheck-cron.sh whose answer the test controls.
TREE="$TMP/tree"
mkdir -p "$TREE/agent/scripts/bot" "$TREE/agent/harnesses/hermes/cron"
cp "$MANIFEST_REAL" "$TREE/agent/harnesses/hermes/cron/jobs.json"
cat >"$TREE/agent/scripts/bot/precheck-cron.sh" <<'PC'
#!/usr/bin/env bash
case "${FAKE_PRECHECK:-false}" in
  true)
    echo '{"action_required": true, "tasks": ["pr-review: 2 open"]}'
    ;;
  compact-true)
    echo '{"action_required":true,"tasks":["pr-review: 1 open"]}'
    ;;
  multiline-true)
    printf '{\n  "action_required": true,\n  "tasks": [\n    "pr-review: 3 open"\n  ]\n}\n'
    ;;
  compact-false)
    echo '{"action_required":false}'
    ;;
  multiline-false)
    printf '{\n  "action_required": false,\n  "tasks": []\n}\n'
    ;;
  empty)
    ;;
  true-nonzero)
    echo '{"action_required": true, "tasks": ["pr-review: partial"]}'
    exit 1
    ;;
  null)
    echo '{"action_required": null, "error": "gh unavailable"}'
    exit 3
    ;;
  *)
    echo '{"action_required": false}'
    ;;
esac
PC
chmod +x "$TREE/agent/scripts/bot/precheck-cron.sh"

# Fake hermes: `cron list` prints the names recorded by earlier `cron create` calls; every call is logged.
BIN="$TMP/bin"
mkdir -p "$BIN"
cat >"$BIN/hermes" <<'FH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${FAKE_HERMES_LOG:?}"
if [ "${1:-}" = cron ] && [ "${2:-}" = list ]; then
  cat "${FAKE_HERMES_STATE:?}" 2>/dev/null || true
  [ -z "${FAKE_HERMES_EXTRA_LIST:-}" ] || printf '%s\n' "$FAKE_HERMES_EXTRA_LIST"
elif [ "${1:-}" = cron ] && [ "${2:-}" = create ]; then
  while [ $# -gt 0 ]; do [ "$1" = --name ] && { printf '%s\n' "$2" >>"$FAKE_HERMES_STATE"; break; }; shift; done
fi
FH
chmod +x "$BIN/hermes"
export FAKE_HERMES_LOG="$TMP/hermes.log" FAKE_HERMES_STATE="$TMP/hermes.state"

HH="$TMP/hermes-home"
inst() { DOTFILES_ROOT="$TREE" HERMES_HOME="$HH" PATH="$BIN:$PATH" bash "$INSTALL" "$@"; }

echo "[ --dry-run touches nothing and never calls hermes ]"
: >"$FAKE_HERMES_LOG"
inst --dry-run >"$TMP/dry.out"
[ ! -e "$HH" ] || fail "--dry-run created $HH"
[ ! -s "$FAKE_HERMES_LOG" ] || fail "--dry-run called hermes: $(cat "$FAKE_HERMES_LOG")"
[ "$(grep -c 'would run: hermes cron create' "$TMP/dry.out")" = 3 ] || fail "--dry-run should list 3 jobs"
pass "--dry-run: nothing written, hermes never called, 3 jobs planned"

echo
echo "[ install: gates + jobs ]"
: >"$FAKE_HERMES_LOG"
inst >"$TMP/inst.out"
for t in pr-review ci-failure catalog-drift; do
  g="$HH/scripts/dotfiles-precheck-$t.sh"
  [ -f "$g" ] && [ ! -L "$g" ] || fail "gate for $t is not a regular file"
  [ "$(stat -c %a "$g")" = 700 ] || fail "gate for $t must be mode 0700 (got $(stat -c %a "$g"))"
  grep -q "'$TREE/agent/scripts/bot/precheck-cron.sh' --task '$t' --json" "$g" || fail "gate for $t does not call precheck-cron.sh with its task"
done
[ "$(stat -c %a "$HH/scripts")" = 700 ] || fail "scripts dir must be 0700"
[ "$(grep -c '^cron create ' "$FAKE_HERMES_LOG")" = 3 ] || fail "expected 3 'cron create' calls, got: $(cat "$FAKE_HERMES_LOG")"
grep -q -- "--name dotfiles-pr-review --script dotfiles-precheck-pr-review.sh --deliver local" "$FAKE_HERMES_LOG" || fail "pr-review job arguments wrong"
grep -q "^cron create weekdays at 9am " "$FAKE_HERMES_LOG" || fail "schedule must be the first positional argument"
! grep -q -- "--no-agent" "$FAKE_HERMES_LOG" || fail "jobs must wake the agent (pre-check gate), not run --no-agent"
! grep -q "$HH/scripts" "$FAKE_HERMES_LOG" || fail "--script must be the bare gate name (Hermes resolves it inside ~/.hermes/scripts)"
pass "gates are regular 0700 files; 3 jobs created with the gate name, schedule first, --deliver local"

echo
echo "[ idempotent ]"
: >"$FAKE_HERMES_LOG"
inst >"$TMP/inst2.out"
! grep -q '^cron create ' "$FAKE_HERMES_LOG" || fail "second run must not create jobs again"
grep -q "job exists: dotfiles-ci-failure" "$TMP/inst2.out" || fail "second run should report existing jobs"
pass "re-run creates nothing"

: >"$TMP/hermes.state"
: >"$FAKE_HERMES_LOG"
FAKE_HERMES_EXTRA_LIST="dotfiles-pr-review-2  weekdays" inst >/dev/null
[ "$(grep -c '^cron create ' "$FAKE_HERMES_LOG")" = 3 ] || fail "a job named dotfiles-pr-review-2 must not suppress dotfiles-pr-review"
pass "job-name match respects boundaries (x vs x-2)"

echo
echo "[ gate contract: strict jq {\"wakeAgent\": boolean} + compact & multiline JSON ]"
g="$HH/scripts/dotfiles-precheck-pr-review.sh"
out="$(FAKE_PRECHECK=true bash "$g")"
assert_wake_verdict "$out" true "action_required=true"
printf '%s\n' "$out" | grep -q '"action_required": true' || fail "the pre-check findings must be printed before the verdict"

out="$(FAKE_PRECHECK=compact-true bash "$g")"
assert_wake_verdict "$out" true "compact {\"action_required\":true}"
printf '%s\n' "$out" | grep -q '"action_required":true' || fail "compact pre-check findings must be printed before the verdict"

out="$(FAKE_PRECHECK=multiline-true bash "$g")"
assert_wake_verdict "$out" true "multiline action_required=true"
printf '%s\n' "$out" | grep -q '"pr-review: 3 open"' || fail "multiline pre-check findings must be printed before the verdict"
[ "$(printf '%s\n' "$out" | wc -l)" -ge 6 ] || fail "multiline findings + verdict should span multiple lines"

out="$(FAKE_PRECHECK=false bash "$g")"
assert_wake_verdict "$out" false "action_required=false"
[ "$(printf '%s\n' "$out" | wc -l)" -eq 1 ] || fail "false verdict must emit only 1 line (got: $out)"

out="$(FAKE_PRECHECK=compact-false bash "$g")"
assert_wake_verdict "$out" false "compact {\"action_required\":false}"
[ "$(printf '%s\n' "$out" | wc -l)" -eq 1 ] || fail "compact false verdict must emit only 1 line (got: $out)"

out="$(FAKE_PRECHECK=multiline-false bash "$g")"
assert_wake_verdict "$out" false "multiline action_required=false"
[ "$(printf '%s\n' "$out" | wc -l)" -eq 1 ] || fail "multiline false verdict must emit only 1 line (got: $out)"

out="$(FAKE_PRECHECK=empty bash "$g")"
assert_wake_verdict "$out" false "empty exit-0 output"
[ "$(printf '%s\n' "$out" | wc -l)" -eq 1 ] || fail "empty output verdict must emit only 1 line (got: $out)"

out="$(FAKE_PRECHECK=null bash "$g" 2>"$TMP/gate.err")"
assert_wake_verdict "$out" false "incomplete check (exit 3)"
grep -q "could not complete" "$TMP/gate.err" || fail "an incomplete check must say so on stderr"

out="$(FAKE_PRECHECK=true-nonzero bash "$g" 2>"$TMP/gate-nz.err")"
assert_wake_verdict "$out" false "action_required=true with non-zero exit"
grep -q "could not complete" "$TMP/gate-nz.err" || fail "non-zero precheck exit must report failure on stderr"
pass "gate: strict jq boolean wakeAgent verified for spaced, compact, multiline, empty, null, and non-zero precheck outputs"

echo
echo "[ --check ]"
inst --check >/dev/null || fail "--check should pass right after install"
printf '# tampered\n' >>"$HH/scripts/dotfiles-precheck-ci-failure.sh"
! inst --check >/dev/null 2>&1 || fail "--check must fail on a stale gate"
inst >/dev/null
inst --check >/dev/null || fail "re-install must repair the stale gate"
rm "$HH/scripts/dotfiles-precheck-catalog-drift.sh"
! inst --check >/dev/null 2>&1 || fail "--check must fail on a missing gate"
inst >/dev/null
: >"$TMP/hermes.state"
! inst --check >/dev/null 2>&1 || fail "--check must fail when jobs are not listed"
pass "--check: stale / missing gate and missing jobs are detected"

echo
echo "[ gate is a regular file, never a link ]"
before="$(sha256sum "$TREE/agent/scripts/bot/precheck-cron.sh" | cut -d' ' -f1)"
rm -f "$HH/scripts/dotfiles-precheck-pr-review.sh"
ln -s "$TREE/agent/scripts/bot/precheck-cron.sh" "$HH/scripts/dotfiles-precheck-pr-review.sh"
! inst --check >/dev/null 2>&1 || fail "--check must reject a symlinked gate (Hermes refuses symlink escapes)"
inst >/dev/null
[ ! -L "$HH/scripts/dotfiles-precheck-pr-review.sh" ] || fail "install must replace a symlink with a regular file"
[ "$(sha256sum "$TREE/agent/scripts/bot/precheck-cron.sh" | cut -d' ' -f1)" = "$before" ] || fail "install wrote through the symlink into the repo's precheck-cron.sh"
pass "symlinked gate rejected by --check and replaced by install without writing through it"

echo
echo "[ negative GWT: symlinks, FIFO/dir gate paths, permissive mode recovery ]"
SYM_HH_TARGET="$TMP/sym-hh-target"
mkdir -p "$SYM_HH_TARGET"
SYM_HH="$TMP/sym-hh-link"
ln -s "$SYM_HH_TARGET" "$SYM_HH"
: >"$FAKE_HERMES_LOG"
! DOTFILES_ROOT="$TREE" HERMES_HOME="$SYM_HH" PATH="$BIN:$PATH" bash "$INSTALL" >"$TMP/sym-hh.out" 2>&1 || fail "install must reject symlinked HERMES_HOME"
! DOTFILES_ROOT="$TREE" HERMES_HOME="$SYM_HH" PATH="$BIN:$PATH" bash "$INSTALL" --check >"$TMP/sym-hh-chk.out" 2>&1 || fail "--check must reject symlinked HERMES_HOME"
[ ! -e "$SYM_HH_TARGET/scripts" ] || fail "symlinked HERMES_HOME wrote into target"
! grep -q '^cron create ' "$FAKE_HERMES_LOG" || fail "symlinked HERMES_HOME called cron create"

SYM_SC_HH="$TMP/sym-scripts-home"
SYM_SC_TARGET="$TMP/sym-scripts-target"
mkdir -p "$SYM_SC_HH" "$SYM_SC_TARGET"
ln -s "$SYM_SC_TARGET" "$SYM_SC_HH/scripts"
: >"$FAKE_HERMES_LOG"
! DOTFILES_ROOT="$TREE" HERMES_HOME="$SYM_SC_HH" PATH="$BIN:$PATH" bash "$INSTALL" >"$TMP/sym-sc.out" 2>&1 || fail "install must reject symlinked scripts dir"
! DOTFILES_ROOT="$TREE" HERMES_HOME="$SYM_SC_HH" PATH="$BIN:$PATH" bash "$INSTALL" --check >"$TMP/sym-sc-chk.out" 2>&1 || fail "--check must reject symlinked scripts dir"
[ -z "$(ls -A "$SYM_SC_TARGET")" ] || fail "symlinked scripts dir wrote into target"
! grep -q '^cron create ' "$FAKE_HERMES_LOG" || fail "symlinked scripts dir called cron create"

if command -v flock >/dev/null 2>&1; then
  SYM_LK_HH="$TMP/sym-lock-home"
  SYM_LK_VICTIM="$TMP/cron-lock-victim"
  mkdir -p "$SYM_LK_HH"
  printf 'untouched\n' >"$SYM_LK_VICTIM"
  lk_before="$(sha256sum "$SYM_LK_VICTIM" | cut -d' ' -f1)"
  ln -s "$SYM_LK_VICTIM" "$SYM_LK_HH/.cron-install.lock"
  : >"$FAKE_HERMES_LOG"
  ! DOTFILES_ROOT="$TREE" HERMES_HOME="$SYM_LK_HH" PATH="$BIN:$PATH" bash "$INSTALL" >"$TMP/sym-lk.out" 2>&1 || fail "install must reject symlinked .cron-install.lock"
  grep -q "refusing symlinked lock file" "$TMP/sym-lk.out" || fail "symlinked .cron-install.lock missing refusal message"
  [ "$(sha256sum "$SYM_LK_VICTIM" | cut -d' ' -f1)" = "$lk_before" ] || fail "symlinked .cron-install.lock modified victim file"
  ! grep -q '^cron create ' "$FAKE_HERMES_LOG" || fail "symlinked .cron-install.lock called cron create"

  SYM_PLK_HH="$TMP/sym-precheck-lock-home"
  SYM_PLK_STATE="$TMP/sym-precheck-lock.state"
  SYM_PLK_LOG="$TMP/sym-precheck-lock.log"
  : >"$SYM_PLK_STATE"
  : >"$SYM_PLK_LOG"
  DOTFILES_ROOT="$TREE" HERMES_HOME="$SYM_PLK_HH" FAKE_HERMES_STATE="$SYM_PLK_STATE" FAKE_HERMES_LOG="$SYM_PLK_LOG" PATH="$BIN:$PATH" bash "$INSTALL" >/dev/null
  PLK_VICTIM="$TMP/precheck-lock-victim"
  ln -s "$PLK_VICTIM" "$SYM_PLK_HH/scripts/.precheck-pr-review.lock"
  plk_out="$(FAKE_PRECHECK=true bash "$SYM_PLK_HH/scripts/dotfiles-precheck-pr-review.sh" 2>"$TMP/sym-plk.err")"
  assert_wake_verdict "$plk_out" false "symlinked .precheck-pr-review.lock"
  grep -q "refusing symlinked lock file" "$TMP/sym-plk.err" || fail "symlinked .precheck-<task>.lock missing stderr warning"
  [ ! -e "$PLK_VICTIM" ] || fail "symlinked .precheck-<task>.lock created victim file"
fi
pass "symlinked HERMES_HOME, scripts dir, .cron-install.lock, and .precheck-<task>.lock fail closed"

SPEC_HH="$TMP/special-gate-home"
SPEC_STATE="$TMP/special-gate.state"
SPEC_LOG="$TMP/special-gate.log"
: >"$SPEC_STATE"
: >"$SPEC_LOG"
DOTFILES_ROOT="$TREE" HERMES_HOME="$SPEC_HH" FAKE_HERMES_STATE="$SPEC_STATE" FAKE_HERMES_LOG="$SPEC_LOG" PATH="$BIN:$PATH" bash "$INSTALL" >/dev/null
fifo_gate="$SPEC_HH/scripts/dotfiles-precheck-pr-review.sh"
rm -f "$fifo_gate"
mkfifo "$fifo_gate"
fifo_chk_rc=0
timeout 5 env DOTFILES_ROOT="$TREE" HERMES_HOME="$SPEC_HH" FAKE_HERMES_STATE="$SPEC_STATE" FAKE_HERMES_LOG="$SPEC_LOG" PATH="$BIN:$PATH" bash "$INSTALL" --check >/dev/null 2>&1 || fifo_chk_rc=$?
[ "$fifo_chk_rc" -ne 0 ] || fail "--check must reject a FIFO at gate path"
[ "$fifo_chk_rc" -ne 124 ] || fail "--check hung on a FIFO at gate path"
timeout 5 env DOTFILES_ROOT="$TREE" HERMES_HOME="$SPEC_HH" FAKE_HERMES_STATE="$SPEC_STATE" FAKE_HERMES_LOG="$SPEC_LOG" PATH="$BIN:$PATH" bash "$INSTALL" >/dev/null || fail "install must atomically replace FIFO gate"
[ -f "$fifo_gate" ] && [ ! -L "$fifo_gate" ] && [ ! -p "$fifo_gate" ] || fail "FIFO gate was not replaced with a regular file"
[ "$(stat -c %a "$fifo_gate")" = 700 ] || fail "replaced FIFO gate must be mode 0700 (got $(stat -c %a "$fifo_gate"))"
DOTFILES_ROOT="$TREE" HERMES_HOME="$SPEC_HH" FAKE_HERMES_STATE="$SPEC_STATE" FAKE_HERMES_LOG="$SPEC_LOG" PATH="$BIN:$PATH" bash "$INSTALL" --check >/dev/null || fail "--check should pass after FIFO gate replacement"

dir_gate="$SPEC_HH/scripts/dotfiles-precheck-ci-failure.sh"
rm -f "$dir_gate"
mkdir "$dir_gate"
dir_chk_rc=0
timeout 5 env DOTFILES_ROOT="$TREE" HERMES_HOME="$SPEC_HH" FAKE_HERMES_STATE="$SPEC_STATE" FAKE_HERMES_LOG="$SPEC_LOG" PATH="$BIN:$PATH" bash "$INSTALL" --check >/dev/null 2>&1 || dir_chk_rc=$?
[ "$dir_chk_rc" -ne 0 ] || fail "--check must reject a directory at gate path"
[ "$dir_chk_rc" -ne 124 ] || fail "--check hung on a directory at gate path"
pass "FIFO & directory at gate path rejected by --check without hanging; install atomically replaces FIFO with 0700 gate"

PERM_HH="$TMP/perm-recovery-home"
PERM_STATE="$TMP/perm-recovery.state"
PERM_LOG="$TMP/perm-recovery.log"
: >"$PERM_STATE"
: >"$PERM_LOG"
DOTFILES_ROOT="$TREE" HERMES_HOME="$PERM_HH" FAKE_HERMES_STATE="$PERM_STATE" FAKE_HERMES_LOG="$PERM_LOG" PATH="$BIN:$PATH" bash "$INSTALL" >/dev/null
chmod 0755 "$PERM_HH"
chmod 0777 "$PERM_HH/scripts"
chmod 0755 "$PERM_HH/scripts/dotfiles-precheck-pr-review.sh"
chmod 0777 "$PERM_HH/scripts/dotfiles-precheck-ci-failure.sh"
DOTFILES_ROOT="$TREE" HERMES_HOME="$PERM_HH" FAKE_HERMES_STATE="$PERM_STATE" FAKE_HERMES_LOG="$PERM_LOG" PATH="$BIN:$PATH" bash "$INSTALL" >/dev/null
[ "$(stat -c %a "$PERM_HH")" = 700 ] || fail "install did not tighten HERMES_HOME from 0755 to 0700 (got $(stat -c %a "$PERM_HH"))"
[ "$(stat -c %a "$PERM_HH/scripts")" = 700 ] || fail "install did not tighten scripts dir from 0777 to 0700 (got $(stat -c %a "$PERM_HH/scripts"))"
for t in pr-review ci-failure catalog-drift; do
  pg="$PERM_HH/scripts/dotfiles-precheck-$t.sh"
  [ "$(stat -c %a "$pg")" = 700 ] || fail "install did not tighten gate $t back to 0700 (got $(stat -c %a "$pg"))"
done
pass "permissive 0755/0777 modes on HERMES_HOME, scripts dir, and gates tightened back to 0700 by install"

echo
echo "[ fail closed ]"
mk_tree_with() { # mk_tree_with <jq filter>: a tree whose manifest is the real one passed through the filter
  local t="$TMP/bad-$RANDOM"
  mkdir -p "$t/agent/scripts/bot" "$t/agent/harnesses/hermes/cron"
  cp "$TREE/agent/scripts/bot/precheck-cron.sh" "$t/agent/scripts/bot/"
  jq "$1" "$TREE/agent/harnesses/hermes/cron/jobs.json" >"$t/agent/harnesses/hermes/cron/jobs.json"
  echo "$t"
}
expect_reject() { # expect_reject <label> <jq filter>
  local t h="$TMP/bad-home-$RANDOM"
  t="$(mk_tree_with "$2")"
  : >"$FAKE_HERMES_LOG"
  if DOTFILES_ROOT="$t" HERMES_HOME="$h" PATH="$BIN:$PATH" bash "$INSTALL" >"$TMP/rej.out" 2>&1; then fail "$1: accepted"; fi
  [ ! -e "$h/scripts" ] || fail "$1: gates were written from a bad manifest"
  ! grep -q '^cron create ' "$FAKE_HERMES_LOG" || fail "$1: jobs were created from a bad manifest"
  pass "$1 rejected before anything is written"
}
expect_reject "unknown task" '.jobs[0].task = "rm-rf"'
expect_reject "name with a space / uppercase" '.jobs[0].name = "Bad Name"'
expect_reject "name starting with a dash" '.jobs[0].name = "-x"'
expect_reject "empty prompt" '.jobs[0].prompt = ""'
expect_reject "control character in the prompt" '.jobs[0].prompt = "a\u0001b"'
expect_reject "non-printable schedule" '.jobs[0].schedule = "every 2h\u0007"'
expect_reject "duplicate names" '.jobs[1].name = .jobs[0].name'
expect_reject "empty jobs array" '.jobs = []'
expect_reject "unknown top-level key" '.extra = "nope"'
expect_reject "unknown job key" '.jobs[0].extra = "nope"'
expect_reject "leading-dash schedule (-x)" '.jobs[0].schedule = "-x"'
expect_reject "leading-dash prompt (--inject)" '.jobs[0].prompt = "--inject"'
expect_reject "DST wall-clock schedule (weekdays at 2:30am)" '.jobs[0].schedule = "weekdays at 2:30am"'
expect_reject "DST cron schedule (30 2 * * *)" '.jobs[0].schedule = "30 2 * * *"'

! DOTFILES_ROOT="$TREE" HERMES_HOME="relative/hermes-home" PATH="$BIN:$PATH" bash "$INSTALL" --dry-run >/dev/null 2>&1 || fail "relative HERMES_HOME must be rejected (--dry-run)"
! DOTFILES_ROOT="$TREE" HERMES_HOME="relative/hermes-home" PATH="$BIN:$PATH" bash "$INSTALL" >/dev/null 2>&1 || fail "relative HERMES_HOME must be rejected (install)"
! DOTFILES_ROOT="$TREE" HERMES_HOME="relative/hermes-home" PATH="$BIN:$PATH" bash "$INSTALL" --check >/dev/null 2>&1 || fail "relative HERMES_HOME must be rejected (--check)"
pass "relative HERMES_HOME rejected across --dry-run, install, and --check"

BADROOT="$TMP/we ird"
mkdir -p "$BADROOT/agent/scripts/bot" "$BADROOT/agent/harnesses/hermes/cron"
cp "$TREE/agent/scripts/bot/precheck-cron.sh" "$BADROOT/agent/scripts/bot/"
cp "$TREE/agent/harnesses/hermes/cron/jobs.json" "$BADROOT/agent/harnesses/hermes/cron/"
! DOTFILES_ROOT="$BADROOT" HERMES_HOME="$TMP/h2" PATH="$BIN:$PATH" bash "$INSTALL" --dry-run >/dev/null 2>&1 || fail "a root path with a space must be refused (it is embedded in a script)"
pass "a root path outside [A-Za-z0-9_./+-] is refused"

NOHERMES="$TMP/nohermes"
mkdir -p "$NOHERMES"
for t in bash jq cat grep mktemp chmod mv mkdir dirname stat tail cmp sed head tr sort; do ln -sf "$(command -v "$t")" "$NOHERMES/$t" 2>/dev/null || true; done
! DOTFILES_ROOT="$TREE" HERMES_HOME="$TMP/h3" PATH="$NOHERMES" bash "$INSTALL" >"$TMP/nh.out" 2>&1 || fail "install without hermes must fail"
grep -q "hermes not found" "$TMP/nh.out" || fail "missing-hermes message absent"
DOTFILES_ROOT="$TREE" HERMES_HOME="$TMP/h3" PATH="$NOHERMES" bash "$INSTALL" --dry-run >/dev/null 2>&1 || fail "--dry-run must work without hermes"
! inst --dry-run --check >/dev/null 2>&1 || fail "--dry-run and --check together must be rejected"
! inst --bogus >/dev/null 2>&1 || fail "unknown argument must be rejected"
pass "missing hermes fails closed (dry-run still works); bad flags rejected"

echo
echo "[ TZ matrix invariance ]"
baseline_gate_hash="$(sha256sum "$HH/scripts/dotfiles-precheck-pr-review.sh" | cut -d' ' -f1)"
tz_checked=0
for tz_val in UTC Asia/Tokyo America/New_York America/Los_Angeles Europe/London Pacific/Auckland __UNSET__; do
  tz_hh="$TMP/tz-home-$tz_checked"
  tz_state="$TMP/tz-state-$tz_checked"
  tz_log="$TMP/tz-log-$tz_checked"
  : >"$tz_state"
  : >"$tz_log"
  if [ "$tz_val" = "__UNSET__" ]; then
    (unset TZ; DOTFILES_ROOT="$TREE" HERMES_HOME="$tz_hh" FAKE_HERMES_STATE="$tz_state" FAKE_HERMES_LOG="$tz_log" PATH="$BIN:$PATH" bash "$INSTALL" --dry-run >/dev/null)
    (unset TZ; DOTFILES_ROOT="$TREE" HERMES_HOME="$tz_hh" FAKE_HERMES_STATE="$tz_state" FAKE_HERMES_LOG="$tz_log" PATH="$BIN:$PATH" bash "$INSTALL" >/dev/null)
    (unset TZ; DOTFILES_ROOT="$TREE" HERMES_HOME="$tz_hh" FAKE_HERMES_STATE="$tz_state" FAKE_HERMES_LOG="$tz_log" PATH="$BIN:$PATH" bash "$INSTALL" --check >/dev/null)
    tz_out_t="$(unset TZ; FAKE_PRECHECK=compact-true bash "$tz_hh/scripts/dotfiles-precheck-pr-review.sh")"
    tz_out_f="$(unset TZ; FAKE_PRECHECK=false bash "$tz_hh/scripts/dotfiles-precheck-pr-review.sh")"
  else
    TZ="$tz_val" DOTFILES_ROOT="$TREE" HERMES_HOME="$tz_hh" FAKE_HERMES_STATE="$tz_state" FAKE_HERMES_LOG="$tz_log" PATH="$BIN:$PATH" bash "$INSTALL" --dry-run >/dev/null
    TZ="$tz_val" DOTFILES_ROOT="$TREE" HERMES_HOME="$tz_hh" FAKE_HERMES_STATE="$tz_state" FAKE_HERMES_LOG="$tz_log" PATH="$BIN:$PATH" bash "$INSTALL" >/dev/null
    TZ="$tz_val" DOTFILES_ROOT="$TREE" HERMES_HOME="$tz_hh" FAKE_HERMES_STATE="$tz_state" FAKE_HERMES_LOG="$tz_log" PATH="$BIN:$PATH" bash "$INSTALL" --check >/dev/null
    tz_out_t="$(TZ="$tz_val" FAKE_PRECHECK=compact-true bash "$tz_hh/scripts/dotfiles-precheck-pr-review.sh")"
    tz_out_f="$(TZ="$tz_val" FAKE_PRECHECK=false bash "$tz_hh/scripts/dotfiles-precheck-pr-review.sh")"
  fi
  [ "$(sha256sum "$tz_hh/scripts/dotfiles-precheck-pr-review.sh" | cut -d' ' -f1)" = "$baseline_gate_hash" ] || fail "TZ=$tz_val produced different gate bytes"
  assert_wake_verdict "$tz_out_t" true "TZ=$tz_val wakeAgent=true"
  assert_wake_verdict "$tz_out_f" false "TZ=$tz_val wakeAgent=false"
  tz_checked=$((tz_checked + 1))
done
pass "TZ matrix ($tz_checked timezones including unset TZ): byte-identical gates, --check ok, strict wakeAgent verdicts"

echo
echo "[ hostile environment sanitization ]"
ENV_SENTINEL="$TMP/env-poison.ran"
cat >"$TMP/env-poison.sh" <<EOF
touch "$ENV_SENTINEL"
EOF
cat >"$TMP/bash-env-pollute.sh" <<EOF
export GH_REPO="evil/repo" GH_HOST="evil.invalid" GIT_DIR="$TMP/no.git" GIT_WORK_TREE="$TMP/no-wt" CDPATH="$TMP/cdpath-decoy:/"
EOF
mkdir -p "$TMP/cdpath-decoy/agent"

HOSTILE_HH="$TMP/hostile-home"
HOSTILE_STATE="$TMP/hostile.state"
HOSTILE_LOG="$TMP/hostile.log"
: >"$HOSTILE_STATE"
: >"$HOSTILE_LOG"
(
  umask 0000
  ENV="$TMP/env-poison.sh" \
  BASH_ENV="$TMP/bash-env-pollute.sh" \
  CDPATH="$TMP/cdpath-decoy:/" \
  IFS=":" \
  GH_REPO="evil/repo" \
  GH_HOST="evil.invalid" \
  GIT_DIR="$TMP/no.git" \
  GIT_WORK_TREE="$TMP/no-wt" \
  DOTFILES_ROOT="$TREE" \
  HERMES_HOME="$HOSTILE_HH" \
  FAKE_HERMES_STATE="$HOSTILE_STATE" \
  FAKE_HERMES_LOG="$HOSTILE_LOG" \
  PATH="$BIN:$PATH" \
  bash "$INSTALL" >/dev/null
)
[ ! -e "$ENV_SENTINEL" ] || fail "ENV poison file was sourced during install"
[ "$(stat -c %a "$HOSTILE_HH")" = 700 ] || fail "umask 0000 leaked permissions on HERMES_HOME (got $(stat -c %a "$HOSTILE_HH"))"
[ "$(stat -c %a "$HOSTILE_HH/scripts")" = 700 ] || fail "umask 0000 leaked permissions on scripts dir (got $(stat -c %a "$HOSTILE_HH/scripts"))"
for t in pr-review ci-failure catalog-drift; do
  hg="$HOSTILE_HH/scripts/dotfiles-precheck-$t.sh"
  [ "$(stat -c %a "$hg")" = 700 ] || fail "umask 0000 leaked permissions on gate $t (got $(stat -c %a "$hg"))"
done
[ "$(sha256sum "$HOSTILE_HH/scripts/dotfiles-precheck-pr-review.sh" | cut -d' ' -f1)" = "$baseline_gate_hash" ] || fail "hostile env altered generated gate content"
(
  umask 0000
  ENV="$TMP/env-poison.sh" \
  BASH_ENV="$TMP/bash-env-pollute.sh" \
  CDPATH="$TMP/cdpath-decoy:/" \
  IFS=":" \
  GH_REPO="evil/repo" \
  GH_HOST="evil.invalid" \
  GIT_DIR="$TMP/no.git" \
  GIT_WORK_TREE="$TMP/no-wt" \
  DOTFILES_ROOT="$TREE" \
  HERMES_HOME="$HOSTILE_HH" \
  FAKE_HERMES_STATE="$HOSTILE_STATE" \
  FAKE_HERMES_LOG="$HOSTILE_LOG" \
  PATH="$BIN:$PATH" \
  bash "$INSTALL" --check >/dev/null
)
hostile_gate_out="$(
  ENV="$TMP/env-poison.sh" \
  BASH_ENV="$TMP/bash-env-pollute.sh" \
  CDPATH="$TMP/cdpath-decoy:/" \
  IFS=":" \
  GH_REPO="evil/repo" \
  GH_HOST="evil.invalid" \
  GIT_DIR="$TMP/no.git" \
  GIT_WORK_TREE="$TMP/no-wt" \
  FAKE_PRECHECK=true \
  bash "$HOSTILE_HH/scripts/dotfiles-precheck-pr-review.sh"
)"
assert_wake_verdict "$hostile_gate_out" true "hostile env gate wakeAgent=true"
[ ! -e "$ENV_SENTINEL" ] || fail "ENV poison file was sourced during --check or gate execution"
pass "hostile env (ENV, BASH_ENV, CDPATH, IFS, GH_*, GIT_*, umask 0000): installer, 0700 perms, --check, and gate clean"

# Minimal PATH check (installer + --check + generated gate)
MINPATH="$TMP/minpath"
mkdir -p "$MINPATH"
ln -sf "$BIN/hermes" "$MINPATH/hermes"
for t in env bash jq cat grep mktemp chmod mv mkdir dirname stat tail cmp sed head tr sort rm; do
  if p="$(command -v "$t" 2>/dev/null)"; then
    ln -sf "$p" "$MINPATH/$t"
  fi
done
MIN_HH="$TMP/minpath-home"
MIN_STATE="$TMP/minpath.state"
MIN_LOG="$TMP/minpath.log"
: >"$MIN_STATE"
: >"$MIN_LOG"
DOTFILES_ROOT="$TREE" HERMES_HOME="$MIN_HH" FAKE_HERMES_STATE="$MIN_STATE" FAKE_HERMES_LOG="$MIN_LOG" PATH="$MINPATH" bash "$INSTALL" >/dev/null
DOTFILES_ROOT="$TREE" HERMES_HOME="$MIN_HH" FAKE_HERMES_STATE="$MIN_STATE" FAKE_HERMES_LOG="$MIN_LOG" PATH="$MINPATH" bash "$INSTALL" --check >/dev/null
min_out_t="$(FAKE_PRECHECK=true PATH="$MINPATH" bash "$MIN_HH/scripts/dotfiles-precheck-pr-review.sh")"
min_out_f="$(FAKE_PRECHECK=false PATH="$MINPATH" bash "$MIN_HH/scripts/dotfiles-precheck-pr-review.sh")"
assert_wake_verdict "$min_out_t" true "minimal PATH gate wakeAgent=true"
assert_wake_verdict "$min_out_f" false "minimal PATH gate wakeAgent=false"
pass "minimal PATH: install, --check, and generated gates succeed with coreutils+jq+hermes only"

# Real precheck-cron.sh hostile env sanitization (GH_REPO, GH_HOST, GIT_DIR, GIT_WORK_TREE, CDPATH, IFS, ENV)
FAKE_GH_BIN="$TMP/fake-gh-bin"
mkdir -p "$FAKE_GH_BIN"
GH_ENV_DUMP="$TMP/gh-env.dump"
cat >"$FAKE_GH_BIN/gh" <<'FGH'
#!/usr/bin/env bash
printf 'GH_REPO=%s\nGH_HOST=%s\nGIT_DIR=%s\nGIT_WORK_TREE=%s\nPWD=%s\n' \
  "${GH_REPO-<UNSET>}" "${GH_HOST-<UNSET>}" "${GIT_DIR-<UNSET>}" "${GIT_WORK_TREE-<UNSET>}" "$PWD" >"${GH_ENV_DUMP:?}"
if [ "${1:-}" = auth ] && [ "${2:-}" = status ]; then
  exit 0
fi
echo "0"
FGH
chmod +x "$FAKE_GH_BIN/gh"
precheck_out="$(
  cd "$TMP" && \
  ENV="$TMP/env-poison.sh" \
  CDPATH="$TMP/cdpath-decoy:/" \
  IFS=":" \
  GH_REPO="evil/repo" \
  GH_HOST="evil.invalid" \
  GIT_DIR="$TMP/no.git" \
  GIT_WORK_TREE="$TMP/no-wt" \
  GH_ENV_DUMP="$GH_ENV_DUMP" \
  PATH="$FAKE_GH_BIN:$PATH" \
  bash "$PRECHECK_REAL" --task pr-review --json
)"
printf '%s\n' "$precheck_out" | jq -e '.action_required == false' >/dev/null || fail "precheck-cron.sh under hostile env failed: $precheck_out"
grep -qx 'GH_REPO=<UNSET>' "$GH_ENV_DUMP" || fail "precheck-cron.sh did not unset GH_REPO: $(cat "$GH_ENV_DUMP")"
grep -qx 'GH_HOST=<UNSET>' "$GH_ENV_DUMP" || fail "precheck-cron.sh did not unset GH_HOST: $(cat "$GH_ENV_DUMP")"
grep -qx 'GIT_DIR=<UNSET>' "$GH_ENV_DUMP" || fail "precheck-cron.sh did not unset GIT_DIR: $(cat "$GH_ENV_DUMP")"
grep -qx 'GIT_WORK_TREE=<UNSET>' "$GH_ENV_DUMP" || fail "precheck-cron.sh did not unset GIT_WORK_TREE: $(cat "$GH_ENV_DUMP")"
grep -qx "PWD=$ROOT" "$GH_ENV_DUMP" || fail "precheck-cron.sh did not cd to dotfiles root: $(cat "$GH_ENV_DUMP")"
[ ! -e "$ENV_SENTINEL" ] || fail "ENV poison file was sourced during precheck-cron.sh"
pass "precheck-cron.sh sanitizes GH_REPO/GH_HOST/GIT_DIR/GIT_WORK_TREE, ignores CDPATH/IFS/ENV, and pins cwd to dotfiles root"

echo
echo "[ negative GWT: secret-canary non-leakage ]"
CANARY_GH="ghp_CANARY_C78_SECRET"
CANARY_AN="sk-ant-CANARY_C78_SECRET"
assert_no_canary() { # assert_no_canary <label> <file...>
  local label="$1" f
  shift
  for f in "$@"; do
    [ -e "$f" ] || continue
    if grep -Fq "$CANARY_GH" "$f" || grep -Fq "$CANARY_AN" "$f"; then
      fail "$label: secret canary leaked into $f"
    fi
  done
}

CANARY_HH="$TMP/canary-home"
CANARY_STATE="$TMP/canary.state"
CANARY_LOG="$TMP/canary.log"
: >"$CANARY_STATE"
: >"$CANARY_LOG"

GITHUB_TOKEN="$CANARY_GH" ANTHROPIC_API_KEY="$CANARY_AN" \
  DOTFILES_ROOT="$TREE" HERMES_HOME="$CANARY_HH" FAKE_HERMES_STATE="$CANARY_STATE" FAKE_HERMES_LOG="$CANARY_LOG" PATH="$BIN:$PATH" \
  bash "$INSTALL" --dry-run >"$TMP/c-dry.out" 2>"$TMP/c-dry.err"
assert_no_canary "--dry-run" "$TMP/c-dry.out" "$TMP/c-dry.err" "$CANARY_LOG"

GITHUB_TOKEN="$CANARY_GH" ANTHROPIC_API_KEY="$CANARY_AN" \
  DOTFILES_ROOT="$TREE" HERMES_HOME="$CANARY_HH" FAKE_HERMES_STATE="$CANARY_STATE" FAKE_HERMES_LOG="$CANARY_LOG" PATH="$BIN:$PATH" \
  bash "$INSTALL" >"$TMP/c-inst.out" 2>"$TMP/c-inst.err"
assert_no_canary "install" "$TMP/c-inst.out" "$TMP/c-inst.err" "$CANARY_LOG" \
  "$CANARY_HH/scripts/dotfiles-precheck-pr-review.sh" \
  "$CANARY_HH/scripts/dotfiles-precheck-ci-failure.sh" \
  "$CANARY_HH/scripts/dotfiles-precheck-catalog-drift.sh"

GITHUB_TOKEN="$CANARY_GH" ANTHROPIC_API_KEY="$CANARY_AN" \
  DOTFILES_ROOT="$TREE" HERMES_HOME="$CANARY_HH" FAKE_HERMES_STATE="$CANARY_STATE" FAKE_HERMES_LOG="$CANARY_LOG" PATH="$BIN:$PATH" \
  bash "$INSTALL" --check >"$TMP/c-chk.out" 2>"$TMP/c-chk.err"
assert_no_canary "--check" "$TMP/c-chk.out" "$TMP/c-chk.err" "$CANARY_LOG"

CANARY_BAD_TREE="$(mk_tree_with '.extra = 1')"
! GITHUB_TOKEN="$CANARY_GH" ANTHROPIC_API_KEY="$CANARY_AN" \
  DOTFILES_ROOT="$CANARY_BAD_TREE" HERMES_HOME="$TMP/canary-bad-home" FAKE_HERMES_STATE="$CANARY_STATE" FAKE_HERMES_LOG="$CANARY_LOG" PATH="$BIN:$PATH" \
  bash "$INSTALL" >"$TMP/c-bad.out" 2>"$TMP/c-bad.err" || fail "canary bad-manifest run must fail"
assert_no_canary "bad-manifest rejection" "$TMP/c-bad.out" "$TMP/c-bad.err" "$CANARY_LOG"

GITHUB_TOKEN="$CANARY_GH" ANTHROPIC_API_KEY="$CANARY_AN" FAKE_PRECHECK=true \
  bash "$CANARY_HH/scripts/dotfiles-precheck-pr-review.sh" >"$TMP/c-gate-t.out" 2>"$TMP/c-gate-t.err"
assert_no_canary "gate run (true)" "$TMP/c-gate-t.out" "$TMP/c-gate-t.err"

GITHUB_TOKEN="$CANARY_GH" ANTHROPIC_API_KEY="$CANARY_AN" FAKE_PRECHECK=null \
  bash "$CANARY_HH/scripts/dotfiles-precheck-pr-review.sh" >"$TMP/c-gate-n.out" 2>"$TMP/c-gate-n.err"
assert_no_canary "gate run (null error)" "$TMP/c-gate-n.out" "$TMP/c-gate-n.err"

GITHUB_TOKEN="$CANARY_GH" ANTHROPIC_API_KEY="$CANARY_AN" GH_ENV_DUMP="$GH_ENV_DUMP" PATH="$FAKE_GH_BIN:$PATH" \
  bash "$PRECHECK_REAL" --task pr-review --json >"$TMP/c-pc-ok.out" 2>"$TMP/c-pc-ok.err"
assert_no_canary "precheck-cron.sh (ok)" "$TMP/c-pc-ok.out" "$TMP/c-pc-ok.err"

FAKE_GH_FAIL_BIN="$TMP/fake-gh-fail-bin"
mkdir -p "$FAKE_GH_FAIL_BIN"
cat >"$FAKE_GH_FAIL_BIN/gh" <<'FGHF'
#!/usr/bin/env bash
echo "auth failed" >&2
exit 1
FGHF
chmod +x "$FAKE_GH_FAIL_BIN/gh"
pc_fail_rc=0
GITHUB_TOKEN="$CANARY_GH" ANTHROPIC_API_KEY="$CANARY_AN" PATH="$FAKE_GH_FAIL_BIN:$PATH" \
  bash "$PRECHECK_REAL" --task pr-review --json >"$TMP/c-pc-err.out" 2>"$TMP/c-pc-err.err" || pc_fail_rc=$?
[ "$pc_fail_rc" -eq 3 ] || fail "precheck-cron.sh unauthenticated fake gh should exit 3 (got $pc_fail_rc)"
assert_no_canary "precheck-cron.sh (error)" "$TMP/c-pc-err.out" "$TMP/c-pc-err.err"
pass "secret-canary non-leakage: 0 occurrences across --dry-run, install, --check, bad-manifest, gate runs, and precheck-cron.sh"

echo
echo "[ static DST / syntax / real manifest audit ]"
bash -n "$INSTALL" || fail "bash -n failed on $INSTALL"
bash -n "$PRECHECK_REAL" || fail "bash -n failed on $PRECHECK_REAL"
for t in pr-review ci-failure catalog-drift; do
  bash -n "$HH/scripts/dotfiles-precheck-$t.sh" || fail "bash -n failed on generated gate for $t"
done
pass "bash -n syntax audit passed for installer, precheck-cron.sh, and all generated gates"

python3 - "$MANIFEST_REAL" <<'PY'
import json
import re
import sys

path = sys.argv[1]


def _reject_dup_keys(pairs):
    obj = {}
    for k, v in pairs:
        if k in obj:
            raise ValueError(f"duplicate JSON key: {k!r}")
        obj[k] = v
    return obj


with open(path, encoding="utf-8") as fh:
    data = json.load(fh, object_pairs_hook=_reject_dup_keys)

jobs = data.get("jobs")
assert isinstance(jobs, list) and len(jobs) > 0, "jobs must be a non-empty array"

schedule_patterns = [
    re.compile(r"^every [1-9][0-9]*[mhd]$"),
    re.compile(r"^weekdays at ([1-9]|1[0-2])(:[0-5][0-9])?(am|pm)$"),
    re.compile(r"^every (monday|tuesday|wednesday|thursday|friday|saturday|sunday) ([1-9]|1[0-2])(:[0-5][0-9])?(am|pm)$"),
    re.compile(r"^[0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+$"),
]

# Ambiguous/skipped local wall-clock hours during DST transitions (01:00-03:59 local time).
wall_clock_re = re.compile(r"\b([1-9]|1[0-2])(?::([0-5][0-9]))?(am|pm)\b")

for job in jobs:
    name = job.get("name", "")
    sched = job.get("schedule", "")
    assert isinstance(sched, str) and sched == sched.strip() and sched, f"{name}: invalid schedule {sched!r}"
    assert any(p.match(sched) for p in schedule_patterns), f"{name}: unrecognized Hermes schedule syntax: {sched!r}"
    m = wall_clock_re.search(sched)
    if m:
        hr = int(m.group(1))
        ampm = m.group(3)
        hr24 = (0 if hr == 12 else hr) if ampm == "am" else (12 if hr == 12 else hr + 12)
        assert not (1 <= hr24 <= 3), f"{name}: schedule {sched!r} lands in DST transition window (01:00-03:59)"
    elif len(sched.split()) == 5:
        cron_hr = sched.split()[1]
        if cron_hr.isdigit():
            assert not (1 <= int(cron_hr) <= 3), f"{name}: cron schedule {sched!r} lands in DST transition window"
PY
pass "static DST & schedule syntax audit passed on real jobs.json"

jq -e '[.jobs[].task] | sort == ["catalog-drift","ci-failure","pr-review"]' "$MANIFEST_REAL" >/dev/null || fail "real manifest should cover the three precheck tasks"
jq -e '.jobs | all(.[]; .prompt | test("Do not"))' "$MANIFEST_REAL" >/dev/null || fail "every real job prompt must state what the agent must not do"
jq -e '.jobs | map(select(.task != "catalog-drift")) | all(.[]; .prompt | test("push") and test("Tier B"))' "$MANIFEST_REAL" >/dev/null || fail "PR / CI prompts must forbid pushing and editing Tier B files"
jq -e '.jobs | map(select(.task == "catalog-drift")) | all(.[]; .prompt | test("--fetch"))' "$MANIFEST_REAL" >/dev/null || fail "the catalog-drift prompt must forbid the fetching updater"
bash "$INSTALL" --dry-run >/dev/null || fail "real manifest dry-run failed"
pass "real manifest: three tasks, every prompt states its prohibitions, dry-run clean"

echo
echo "All Hermes cron installer tests passed ($PASS_COUNT checks)"
