#!/usr/bin/env bash
# Tests semgrep-scan.sh with a fake semgrep (the real one is not required, and nothing here touches the network).
set -euo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCAN="$ROOT/agent/scripts/semgrep-scan.sh"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fails=0

check() { # name expected_rc actual_rc
    if [ "$2" = "$3" ]; then echo "PASS: $1 (rc=$3)"; else echo "FAIL: $1 (want rc=$2, got $3)"; fails=$((fails + 1)); fi
}

# fake semgrep: writes $FAKE_JSON to the --output file; FAKE_RC is its exit code. Records argv in $T/argv and env in $T/env.
cat >"$T/semgrep" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" >"$FAKE_ARGV"
printf 'SEMGREP_SEND_METRICS=%s\n' "${SEMGREP_SEND_METRICS:-}" >"$FAKE_ENV"
out=""
while [ $# -gt 0 ]; do [ "$1" = "--output" ] && out="$2"; shift; done
[ -n "$out" ] && printf '%s' "${FAKE_JSON:-}" >"$out"
exit "${FAKE_RC:-0}"
EOF
chmod +x "$T/semgrep"
cp "$T/semgrep" "$T/opengrep"
chmod +x "$T/opengrep"
mkdir -p "$T/run_tmp"
export SEMGREP_BIN="$T/semgrep" FAKE_ARGV="$T/argv" FAKE_ENV="$T/env"

run() { set +e; TMPDIR="$T/run_tmp" "$@" >"$T/stdout" 2>"$T/stderr"; rc=$?; set -e; }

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
grep -qx -- '--config' "$T/argv" && grep -qx './rules.yml' "$T/argv" && grep -qx './extra.yml' "$T/argv" && grep -qx -- '--metrics=off' "$T/argv" \
    || { echo "FAIL: argv missing config/metrics-off: $(tr '\n' ' ' <"$T/argv")"; fails=$((fails + 1)); }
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

# opengrep compatibility: omits --metrics=off while keeping SEMGREP_SEND_METRICS=off
FAKE_JSON='{"results":[],"errors":[]}' run env SEMGREP_BIN="$T/opengrep" "$SCAN" --config ./rules.yml a.go
check "opengrep clean scan" 0 "$rc"
if grep -qx -- '--metrics=off' "$T/argv"; then
    echo "FAIL: opengrep should not receive --metrics=off: $(tr '\n' ' ' <"$T/argv")"
    fails=$((fails + 1))
else
    echo "PASS: opengrep omits --metrics=off"
fi
grep -qx 'SEMGREP_SEND_METRICS=off' "$T/env" \
    || { echo "FAIL: opengrep run missing SEMGREP_SEND_METRICS=off"; fails=$((fails + 1)); }

# Zero leaked temp files across all runs (clean, findings, errors, scanner failures)
leaked="$(ls -A "$T/run_tmp")"
if [ -z "$leaked" ]; then
    echo "PASS: zero leaked temp files in TMPDIR"
else
    echo "FAIL: leaked temp files in TMPDIR: $leaked"
    fails=$((fails + 1))
fi

[ "$fails" -eq 0 ] || { echo "test-semgrep-scan: $fails FAIL"; exit 1; }
echo "test-semgrep-scan: 全テストPASS"
