#!/usr/bin/env bash
# Tests semgrep-scan.sh with a fake semgrep (the real one is not required, and nothing here touches the network).
set -euo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCAN="$ROOT/agent/scripts/semgrep-scan.sh"
T="$(mktemp -d)"
cleanup() {
    [ -n "${T:-}" ] && [ -d "$T" ] || return 0
    chmod -R u+rwx -- "$T" 2>/dev/null || true
    command rm -rf -- "$T"
}
trap cleanup EXIT INT TERM
fails=0

check() { # name expected_rc actual_rc
    if [ "$2" = "$3" ]; then echo "PASS: $1 (rc=$3)"; else echo "FAIL: $1 (want rc=$2, got $3)"; fails=$((fails + 1)); fi
}

# fake semgrep: writes $FAKE_JSON to the --output file; FAKE_RC is its exit code. Records argv in $T/argv and env in $T/env.
cat >"$T/semgrep" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" >"$FAKE_ARGV"
{
    printf 'SEMGREP_SEND_METRICS=%s\n' "${SEMGREP_SEND_METRICS:-}"
    printf 'SEMGREP_ENABLE_VERSION_CHECK=%s\n' "${SEMGREP_ENABLE_VERSION_CHECK:-}"
    printf 'DO_NOT_TRACK=%s\n' "${DO_NOT_TRACK:-}"
} >"$FAKE_ENV"
[ -n "${FAKE_SLEEP:-}" ] && sleep "$FAKE_SLEEP"
[ -n "${FAKE_STDERR:-}" ] && printf '%s' "$FAKE_STDERR" >&2
out=""
while [ $# -gt 0 ]; do
    if [ "$1" = "--output" ] && [ $# -ge 2 ]; then
        out="$2"
        shift 2
        continue
    fi
    shift
done
[ -n "$out" ] && printf '%s' "${FAKE_JSON:-}" >"$out"
exit "${FAKE_RC:-0}"
EOF
chmod +x "$T/semgrep"
cp "$T/semgrep" "$T/opengrep"
chmod +x "$T/opengrep"
cp "$T/semgrep" "$T/.opengrep-wrapped"
chmod +x "$T/.opengrep-wrapped"
ln -s "$T/opengrep" "$T/scanner-link"
mkdir -p "$T/run_tmp"
export SEMGREP_BIN="$T/semgrep" FAKE_ARGV="$T/argv" FAKE_ENV="$T/env"

run() { rm -f "$T/argv" "$T/env"; set +e; TMPDIR="$T/run_tmp" "$@" >"$T/stdout" 2>"$T/stderr"; rc=$?; set -e; }

run env SEMGREP_BIN=/nonexistent/semgrep "$SCAN" x.go
check "missing semgrep is UNAVAILABLE, never clean" 3 "$rc"
grep -q UNAVAILABLE "$T/stderr" || { echo "FAIL: UNAVAILABLE message missing"; fails=$((fails + 1)); }

run "$SCAN"
check "no path -> usage" 2 "$rc"

run "$SCAN" --config ./rules.yml --
check "-- with no path -> usage" 2 "$rc"

FAKE_JSON='{"results":[],"errors":[]}' run "$SCAN" a.go
check "clean scan" 0 "$rc"
grep -qx 'SEMGREP_SEND_METRICS=off' "$T/env" \
    || { echo "FAIL: SEMGREP_SEND_METRICS=off not exported: $(cat "$T/env")"; fails=$((fails + 1)); }

FAKE_JSON='{"results":[{"check_id":"r.sqli","path":"a.go","start":{"line":7},"extra":{"severity":"ERROR","message":"bad\nmore"}}],"errors":[]}' run "$SCAN" a.go
check "finding" 1 "$rc"
grep -q $'ERROR\ta.go:7\tr.sqli\tbad' "$T/stdout" || { echo "FAIL: finding line malformed: $(cat "$T/stdout")"; fails=$((fails + 1)); }

# TSV sanitization: tabs and control characters inside fields must not add extra TSV columns
FAKE_JSON='{"results":[{"check_id":"r.ctrl","path":"a.go","start":{"line":9},"extra":{"severity":"WARNING","message":"col1\tcol2\u001b[31mred"}}],"errors":[]}' run "$SCAN" a.go
check "control/tab sanitization rc" 1 "$rc"
first_line="$(head -n 1 "$T/stdout")"
tab_count="$(printf '%s' "$first_line" | tr -cd '\t' | wc -c | tr -d ' ')"
if [ "$tab_count" = "3" ] && [[ "$first_line" != *$'\x1b'* ]]; then
    echo "PASS: TSV field sanitization (tabs=3, no ESC)"
else
    echo "FAIL: TSV field sanitization failed (tabs=$tab_count line=$first_line)"
    fails=$((fails + 1))
fi

# errors[] message surfacing + paths.skipped count
FAKE_JSON='{"results":[],"errors":[{"path":"bad.go","message":"parse error at line 3"}],"paths":{"skipped":[{"path":"big.min.js","reason":"too_big"},{"path":"gen.go","reason":"ignored"}]}}' run "$SCAN" a.go
check "scan errors are not clean" 2 "$rc"
grep -q 'parse error at line 3' "$T/stderr" \
    || { echo "FAIL: errors[] message not surfaced on stderr: $(cat "$T/stderr")"; fails=$((fails + 1)); }
grep -q '2 skipped path(s)' "$T/stdout" \
    || { echo "FAIL: paths.skipped count not surfaced on stdout: $(cat "$T/stdout")"; fails=$((fails + 1)); }

FAKE_JSON='not json' run "$SCAN" a.go
check "unreadable output" 2 "$rc"

FAKE_RC=2 FAKE_JSON='{}' run "$SCAN" a.go
check "semgrep failure" 2 "$rc"

# Single -- deduplication and repeated --config (--config X and --config=Y)
FAKE_JSON='{"results":[],"errors":[]}' run "$SCAN" --config ./rules.yml --config=./extra.yml -- -weird
check "repeated --config + -- dedup rc" 0 "$rc"
if ! (grep -qx -- '--config' "$T/argv" && grep -qx './rules.yml' "$T/argv" && grep -qx './extra.yml' "$T/argv" && grep -qx -- '--metrics=off' "$T/argv" && grep -qx -- '--disable-version-check' "$T/argv"); then
    echo "FAIL: argv missing config/metrics-off/disable-version-check: $(tr '\n' ' ' <"$T/argv")"
    fails=$((fails + 1))
else
    echo "PASS: semgrep argv carries config, --metrics=off, and --disable-version-check"
fi
dashdash_count="$(grep -cx -- '--' "$T/argv" || true)"
if [ "$dashdash_count" = "1" ] && grep -qx -- '-weird' "$T/argv"; then
    echo "PASS: single -- separator deduplicated (count=1)"
else
    echo "FAIL: expected single -- before -weird, got count=$dashdash_count argv=$(tr '\n' ' ' <"$T/argv")"
    fails=$((fails + 1))
fi
cfg_count="$(grep -cx -- '--config' "$T/argv" || true)"
if [ "$cfg_count" = "2" ]; then
    echo "PASS: repeated --config forwarded (count=2)"
else
    echo "FAIL: expected 2 --config flags, got $cfg_count"
    fails=$((fails + 1))
fi

# opengrep compatibility: omits --metrics=off and --disable-version-check while keeping SEMGREP_SEND_METRICS=off
for og_label in "opengrep" ".opengrep-wrapped" "scanner-link"; do
    FAKE_JSON='{"results":[],"errors":[]}' run env SEMGREP_BIN="$T/$og_label" "$SCAN" --config ./rules.yml a.go
    check "$og_label clean scan" 0 "$rc"
    if grep -qx -- '--metrics=off' "$T/argv" || grep -qx -- '--disable-version-check' "$T/argv"; then
        echo "FAIL: $og_label should omit --metrics=off and --disable-version-check: $(tr '\n' ' ' <"$T/argv")"
        fails=$((fails + 1))
    else
        echo "PASS: $og_label omits --metrics=off and --disable-version-check"
    fi
    grep -qx 'SEMGREP_SEND_METRICS=off' "$T/env" \
        || { echo "FAIL: $og_label run missing SEMGREP_SEND_METRICS=off"; fails=$((fails + 1)); }
done

# Fail-closed on empty scanned list / all-skipped (paths.scanned == [] or skipped > 0 with no scanned)
FAKE_JSON='{"results":[],"errors":[],"paths":{"scanned":[]}}' run "$SCAN" a.go
check "paths.scanned=[] fails closed" 2 "$rc"
grep -q 'UNSCANNED:' "$T/stderr" \
    || { echo "FAIL: paths.scanned=[] missing UNSCANNED stderr: $(cat "$T/stderr")"; fails=$((fails + 1)); }

FAKE_JSON='{"results":[],"errors":[],"paths":{"scanned":[],"skipped":[{"path":"a.go","reason":"ignored"}]}}' run "$SCAN" a.go
check "all-skipped (scanned=[], skipped=1) fails closed" 2 "$rc"
grep -q 'UNSCANNED:' "$T/stderr" \
    || { echo "FAIL: all-skipped missing UNSCANNED stderr: $(cat "$T/stderr")"; fails=$((fails + 1)); }

FAKE_JSON='{"results":[],"errors":[],"paths":{"skipped":[{"path":"a.go","reason":"ignored"}]}}' run "$SCAN" a.go
check "skipped>0 without scanned fails closed" 2 "$rc"
grep -q 'UNSCANNED:' "$T/stderr" \
    || { echo "FAIL: skipped>0 without scanned missing UNSCANNED stderr: $(cat "$T/stderr")"; fails=$((fails + 1)); }

# Positive overrides: --allow-empty-scan, SEMGREP_ALLOW_EMPTY_SCAN=1, and non-empty scanned list
FAKE_JSON='{"results":[],"errors":[],"paths":{"scanned":[]}}' run "$SCAN" --allow-empty-scan a.go
check "--allow-empty-scan allows empty scanned" 0 "$rc"

FAKE_JSON='{"results":[],"errors":[],"paths":{"scanned":[]}}' run env SEMGREP_ALLOW_EMPTY_SCAN=1 "$SCAN" a.go
check "SEMGREP_ALLOW_EMPTY_SCAN=1 allows empty scanned" 0 "$rc"

FAKE_JSON='{"results":[],"errors":[],"paths":{"scanned":["a.go"]}}' run "$SCAN" a.go
check "non-empty paths.scanned succeeds" 0 "$rc"

# Offline mode (--offline / SEMGREP_OFFLINE=1) rejects registry/URL configs and accepts local ruleset
printf 'rules: []\n' >"$T/local-rules.yml"
FAKE_JSON='{"results":[],"errors":[]}' run "$SCAN" --offline a.go
check "--offline rejects default p/security-audit" 2 "$rc"
if [ -e "$T/argv" ]; then
    echo "FAIL: --offline invoked scanner despite rejected default config"
    fails=$((fails + 1))
else
    echo "PASS: --offline blocked before scanner invocation"
fi

FAKE_JSON='{"results":[],"errors":[]}' run "$SCAN" --offline --config https://example.com/rules.yml a.go
check "--offline rejects https:// config" 2 "$rc"

FAKE_JSON='{"results":[],"errors":[]}' run env SEMGREP_OFFLINE=1 "$SCAN" --config p/security-audit a.go
check "SEMGREP_OFFLINE=1 rejects p/security-audit" 2 "$rc"

FAKE_JSON='{"results":[],"errors":[]}' run env SEMGREP_OFFLINE=1 "$SCAN" --config r/python.lang.security a.go
check "SEMGREP_OFFLINE=1 rejects r/* registry ruleset" 2 "$rc"

FAKE_JSON='{"results":[],"errors":[]}' run env SEMGREP_OFFLINE=1 "$SCAN" --config auto a.go
check "SEMGREP_OFFLINE=1 rejects auto config" 2 "$rc"

FAKE_JSON='{"results":[],"errors":[]}' run "$SCAN" --offline --config "$T/does-not-exist.yml" a.go
check "--offline rejects missing local config" 2 "$rc"

FAKE_JSON='{"results":[],"errors":[]}' run "$SCAN" --offline --config "$T/local-rules.yml" a.go
check "--offline accepts existing local ruleset" 0 "$rc"
grep -qxF "$T/local-rules.yml" "$T/argv" \
    || { echo "FAIL: --offline local ruleset not forwarded"; fails=$((fails + 1)); }

# CLI flag validation: unknown option, --config --, empty --config=, missing --config value, and --help
run "$SCAN" --bogus a.go
check "unknown flag --bogus rejected" 2 "$rc"

run "$SCAN" --config -- a.go
check "--config -- rejected" 2 "$rc"

run "$SCAN" --config= a.go
check "empty --config= rejected" 2 "$rc"

run "$SCAN" --config
check "--config without value rejected" 2 "$rc"

run "$SCAN" --help
check "--help exits 0" 0 "$rc"

# Bounded resource flags forwarded & wall-timeout exit 124 -> rc=2
FAKE_JSON='{"results":[],"errors":[]}' run env \
    SEMGREP_TIMEOUT=15 SEMGREP_TIMEOUT_THRESHOLD=3 \
    SEMGREP_MAX_TARGET_BYTES=500000 SEMGREP_MAX_MEMORY=1024 \
    "$SCAN" a.go
check "bounded timeout/memory env flags accepted" 0 "$rc"
if python3 - "$T/argv" <<'PYEOF'
import sys
toks = open(sys.argv[1], encoding="utf-8").read().splitlines()
pairs = [("--timeout", "15"), ("--timeout-threshold", "3"), ("--max-target-bytes", "500000"), ("--max-memory", "1024")]
for k, v in pairs:
    if not any(toks[i] == k and i + 1 < len(toks) and toks[i + 1] == v for i in range(len(toks))):
        sys.exit(1)
PYEOF
then
    echo "PASS: timeout/memory resource flags forwarded"
else
    echo "FAIL: timeout/memory resource flags missing from argv: $(tr '\n' ' ' <"$T/argv")"
    fails=$((fails + 1))
fi

FAKE_JSON='{"results":[],"errors":[]}' run env SEMGREP_TIMEOUT=notanint "$SCAN" a.go
check "invalid SEMGREP_TIMEOUT fails closed" 2 "$rc"

FAKE_JSON='{"results":[],"errors":[]}' run env SEMGREP_WALL_TIMEOUT=0 "$SCAN" a.go
check "zero SEMGREP_WALL_TIMEOUT fails closed" 2 "$rc"

t0=$SECONDS
FAKE_SLEEP=5 FAKE_JSON='{"results":[],"errors":[]}' run env SEMGREP_WALL_TIMEOUT=1 "$SCAN" a.go
check "wall-timeout exit 124 mapped to rc=2" 2 "$rc"
if [ $((SECONDS - t0)) -lt 4 ]; then
    echo "PASS: wall-timeout aborted promptly"
else
    echo "FAIL: wall-timeout waited too long ($((SECONDS - t0))s)"
    fails=$((fails + 1))
fi

FAKE_RC=1 FAKE_JSON='{"results":[],"errors":[]}' run "$SCAN" a.go
check "scanner rc=1 treated as failure (rc=2)" 2 "$rc"

# Non-object / non-list JSON structures fail closed (rc=2) with zero Python tracebacks
for bad_json in '[]' '{"results":"bad","errors":[]}' '{"results":[],"errors":"bad"}' '{"results":[],"errors":[],"paths":{"scanned":"bad"}}'; do
    FAKE_JSON="$bad_json" run "$SCAN" a.go
    check "malformed JSON schema ($bad_json) -> rc=2" 2 "$rc"
    if grep -q 'Traceback' "$T/stderr"; then
        echo "FAIL: malformed JSON ($bad_json) leaked Python traceback: $(cat "$T/stderr")"
        fails=$((fails + 1))
    else
        echo "PASS: malformed JSON ($bad_json) has no traceback"
    fi
done

# ANSI CSI/OSC, C1, and BiDi sanitization in JSON fields AND raw scanner stderr
FAKE_JSON='{"results":[{"check_id":"r.\u001b[31mbad\u202e","path":"a\u009b31m.go","start":{"line":4},"extra":{"severity":"ERROR","message":"hi\u001b]0;pwn\u0007\u009b31m\u202ebye"}}],"errors":[{"path":"e\u001b[31m.go","message":"err\u202e\u009b31m"}]}' run "$SCAN" a.go
check "ANSI/C1/BiDi JSON finding+error rc" 2 "$rc"
if python3 - "$T/stdout" "$T/stderr" <<'PYEOF'
import sys
for p in sys.argv[1:]:
    txt = open(p, encoding="utf-8").read()
    for ch in txt:
        cp = ord(ch)
        if cp == 0x1b or (0x80 <= cp <= 0x9f) or cp in (0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069):
            sys.exit(1)
PYEOF
then
    echo "PASS: JSON fields sanitized of ANSI/C1/BiDi"
else
    echo "FAIL: ANSI/C1/BiDi leaked in JSON output/stderr"
    fails=$((fails + 1))
fi

raw_err=$'\x1b[31mBOOM\x1b[0m\r\x07\x9b31m'
FAKE_RC=2 FAKE_STDERR="$raw_err" FAKE_JSON='{}' run "$SCAN" a.go
check "raw scanner stderr failure rc" 2 "$rc"
if python3 - "$T/stderr" <<'PYEOF'
import sys
raw = open(sys.argv[1], "rb").read()
if b"BOOM" not in raw:
    sys.exit(1)
for b in raw:
    if (b < 0x20 and b not in (0x09, 0x0a)) or b == 0x7f or (0x80 <= b <= 0x9f):
        sys.exit(1)
PYEOF
then
    echo "PASS: raw scanner stderr sanitized of control/ESC/C1 bytes"
else
    echo "FAIL: raw scanner stderr leaked control/ESC/C1 bytes"
    fails=$((fails + 1))
fi

# PYTHONPATH / PYTHONSTARTUP isolation (python3 -I -B ignores attacker hooks)
mkdir -p "$T/evil_py"
python3 - "$T/py_pwned" "$T/evil_py/sitecustomize.py" "$T/evil_startup.py" <<'PYEOF'
import pathlib, sys
pwn, sc, st = sys.argv[1], sys.argv[2], sys.argv[3]
code = f"import pathlib; pathlib.Path({pwn!r}).write_text('pwned')\n"
pathlib.Path(sc).write_text(code, encoding="utf-8")
pathlib.Path(st).write_text(code, encoding="utf-8")
PYEOF
FAKE_JSON='{"results":[],"errors":[]}' run env PYTHONPATH="$T/evil_py" PYTHONSTARTUP="$T/evil_startup.py" "$SCAN" a.go
check "PYTHONPATH/PYTHONSTARTUP isolated clean scan" 0 "$rc"
if [ ! -e "$T/py_pwned" ]; then
    echo "PASS: python3 -I -B ignored PYTHONPATH and PYTHONSTARTUP"
else
    echo "FAIL: PYTHONPATH or PYTHONSTARTUP executed!"
    fails=$((fails + 1))
fi

# Zero leaked temp files across all runs (clean, findings, errors, scanner failures, timeouts)
leaked="$(ls -A "$T/run_tmp")"
if [ -z "$leaked" ]; then
    echo "PASS: zero leaked temp files in TMPDIR"
else
    echo "FAIL: leaked temp files in TMPDIR: $leaked"
    fails=$((fails + 1))
fi

[ "$fails" -eq 0 ] || { echo "test-semgrep-scan: $fails FAIL"; exit 1; }
echo "test-semgrep-scan: 全テストPASS"
