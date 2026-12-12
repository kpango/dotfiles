#!/usr/bin/env bash
# agent/scripts/bench/run-agent-bench.sh の受け入れテスト。
#   - --hooks --quick / --suite --quick が実行でき exit 0
#   - --json / --tsv / --format / --interleave / --seed / --cooldown-ms / --out のスキーマと原子的出力
#   - 意図的に失敗する workload / hook(expected_rc=0 違反)で非0終了し FAIL 報告・量子統計から除外
#   - parse_suite() 異常入力(非通常ファイル FIFO/dir、重複 ID、timeout<=0、不正構文)の拒否
#   - 前提欠落の workload は SKIP(PASS ではない)・終了コードは 0
#   - 通常終了および SIGTERM 中断後に $TMPDIR 配下に decide_daemon.py と一時ファイルが一切残らない
#   - テスト前後で git status --porcelain が不変
# 一時物は全て mktemp -d 配下。実 $XDG_RUNTIME_DIR のソケットには触れない。
#
# usage: agent/scripts/test-agent-bench.sh
# exit: 0 = 全テストPASS, 1 = 1件以上FAIL
set -uo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BENCH="$ROOT/agent/scripts/bench/run-agent-bench.sh"
T="$(cd -P "$(mktemp -d)" && pwd)"
mkdir -p "$T/tmp"
export TMPDIR="$T/tmp"

BG_PIDS=()
cleanup() {
    local p
    for p in "${BG_PIDS[@]}"; do
        kill -9 "$p" 2>/dev/null || true
    done
    chmod -R u+w "$T" 2>/dev/null || true
    command rm -rf "$T"
}
trap cleanup EXIT INT TERM

fail=0
ok() { echo "[OK] $1"; }
ng() { echo "[FAIL] $1"; fail=$((fail + 1)); }
check() { if [[ "$2" == "$3" ]]; then ok "$1"; else ng "$1 : expected=[$2] got=[$3]"; fi; }
pyj() { python3 -I -B -c "$@"; }

# $T/tmp にスコープされた decide_daemon.py プロセス数を /proc 経由で数える(他プロセス非干渉)
wait_scoped_daemons_gone() {
    pyj '
import os, sys, time
prefix = os.path.realpath(sys.argv[1])
deadline = time.monotonic() + float(sys.argv[2])
my_pid = os.getpid()
def count():
    n = 0
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        pid = int(entry)
        if pid == my_pid:
            continue
        base = "/proc/" + entry
        try:
            parts = open(base + "/cmdline", "rb").read().split(b"\x00")
        except OSError:
            continue
        if not any(p.endswith(b"decide_daemon.py") for p in parts) or b"--daemon" not in parts:
            continue
        try:
            cwd = os.path.realpath(base + "/cwd")
            if cwd == prefix or cwd.startswith(prefix + "/"):
                n += 1
                continue
        except OSError:
            pass
        try:
            if prefix.encode() in open(base + "/environ", "rb").read():
                n += 1
        except OSError:
            pass
    return n
while True:
    c = count()
    if c == 0 or time.monotonic() >= deadline:
        print(c)
        break
    time.sleep(0.02)
' "$T/tmp" "${1:-5.0}"
}

git_status_before=""
if command -v git >/dev/null 2>&1 && git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git_status_before="$(git -C "$ROOT" status --porcelain 2>/dev/null || true)"
fi

# --- 0. 存在と権限 ---
[[ -x "$BENCH" ]] && ok "run-agent-bench.sh is executable" || ng "run-agent-bench.sh missing or not executable"
[[ -f "$ROOT/agent/benchmarks/vald-suite.yaml" ]] && ok "vald-suite.yaml exists" || ng "vald-suite.yaml missing"
if [[ ! -x "$BENCH" ]]; then
    echo "FAIL: $fail"
    exit 1
fi

# --- 1. --hooks --quick ---
timeout 300 "$BENCH" --hooks --quick >"$T/hooks.out" 2>&1
check "--hooks --quick exits 0" 0 $?
grep -q 'p95=' "$T/hooks.out" && ok "--hooks output reports p95" || ng "--hooks output lacks p95"
grep -q 'p99=' "$T/hooks.out" && ok "--hooks output reports p99" || ng "--hooks output lacks p99"
grep -q 'iqr=' "$T/hooks.out" && ok "--hooks output reports iqr" || ng "--hooks output lacks iqr"

# --- 2. --suite --quick ---
timeout 600 "$BENCH" --suite --quick >"$T/suite.out" 2>&1
check "--suite --quick exits 0" 0 $?
grep -Eq 'PASS|SKIP' "$T/suite.out" && ok "--suite output has PASS/SKIP lines" || ng "--suite output lacks PASS/SKIP"

# --- 3. --json (後方互換キー + 分散統計 + provenance) ---
timeout 300 "$BENCH" --hooks --quick --json >"$T/hooks.json" 2>"$T/hooks.json.err"
check "--hooks --json exits 0" 0 $?
pyj '
import json, sys
d = json.load(open(sys.argv[1]))
p = d["provenance"]
for k in ("schema_version", "seed", "python_version", "uname", "loadavg", "git_head"):
    assert k in p, f"missing provenance.{k}"
assert isinstance(p["uname"], dict) and "sysname" in p["uname"], p["uname"]
m = d["hooks_meta"]
for k in ("quick", "iterations", "warmup", "results", "not_benchmarked"):
    assert k in m, f"missing hooks_meta.{k}"
h = d["hooks"]
assert h and len(h) == len(m["results"])
for r in h:
    assert "name" in r and r["status"] == "OK", r
    for k in ("p50_ms", "p95_ms", "p99_ms", "min_ms", "max_ms", "iqr_ms", "mad_ms", "outlier_count", "cv_pct", "iterations", "exit_codes"):
        assert k in r, f"missing {k} in {r}"
    assert r["min_ms"] <= r["p50_ms"] <= r["p95_ms"] <= r["p99_ms"] <= r["max_ms"], r
    assert r["iqr_ms"] >= 0 and r["mad_ms"] >= 0 and r["outlier_count"] >= 0 and r["cv_pct"] >= 0, r
' "$T/hooks.json" 2>"$T/hooks.validate.err" \
    && ok "--hooks --json has valid provenance + dispersion/tail stats" \
    || ng "--hooks --json invalid: $(cat "$T/hooks.validate.err")"

timeout 600 "$BENCH" --suite --quick --json >"$T/suite.json" 2>"$T/suite.json.err"
check "--suite --json exits 0" 0 $?
pyj '
import json, sys
d = json.load(open(sys.argv[1]))
assert "provenance" in d
s = d["suite"]
assert s["workloads"] and all(w["status"] in ("PASS", "FAIL", "SKIP") for w in s["workloads"])
for k in ("PASS", "FAIL", "SKIP", "omitted_non_quick"):
    assert k in s["summary"]
' "$T/suite.json" 2>/dev/null \
    && ok "--suite --json is valid with statuses and summary" || ng "--suite --json invalid"

# --- 4. --interleave / --seed / --cooldown-ms / --tsv / --format / atomic --out ---
timeout 300 "$BENCH" --hooks --quick --interleave --seed 42 --cooldown-ms 1 --tsv --out "$T/hooks.tsv" >"$T/tsv.stdout" 2>"$T/tsv.err"
check "--hooks --interleave --tsv --out exits 0" 0 $?
check "--out leaves stdout empty" "" "$(cat "$T/tsv.stdout")"
pyj '
import csv, sys
with open(sys.argv[1], newline="", encoding="utf-8") as f:
    rows = list(csv.reader(f, delimiter="\t"))
assert len(rows) >= 10, len(rows)
hdr = rows[0]
expected = ["kind", "name", "status", "iterations", "p50_ms", "p95_ms", "p99_ms", "min_ms", "max_ms", "iqr_ms", "mad_ms", "outlier_count", "cv_pct", "exit_codes", "reason"]
assert hdr == expected, hdr
for r in rows[1:]:
    assert len(r) == len(hdr), r
    assert r[0] == "hook" and r[2] == "OK", r
    for idx in range(4, 13):
        float(r[idx])
' "$T/hooks.tsv" 2>"$T/tsv.validate.err" \
    && ok "--tsv --out has valid header, columns, and numeric dispersion stats" \
    || ng "--tsv --out invalid: $(cat "$T/tsv.validate.err")"

timeout 300 "$BENCH" --hooks --quick --format json --seed 7 --out "$T/hooks-out.json" >"$T/jout.stdout" 2>"$T/jout.err"
check "--format json --seed 7 --out exits 0" 0 $?
pyj '
import json, sys
d = json.load(open(sys.argv[1]))
assert d["provenance"]["seed"] == 7, d["provenance"]
assert d["hooks_meta"]["seed"] == 7
' "$T/hooks-out.json" 2>/dev/null \
    && ok "--format json --seed 7 --out valid" || ng "--format json --seed 7 --out invalid"
check "atomic --out leaves no .agent-bench-* temp files" "0" "$(find "$T" -maxdepth 1 -name '.agent-bench-*' | wc -l | tr -d ' ')"

# --- 5. 意図的に失敗する workload / hook fast-fail (FAIL) ---
cat >"$T/fail.yaml" <<'EOF'
version: 1
workloads:
  - id: WX
    title: "deliberately failing"
    quick: true
    needs: []
    checks:
      - name: always-fails
        cmd: "false"
EOF
timeout 60 "$BENCH" --suite --quick --suite-file "$T/fail.yaml" >"$T/fail.out" 2>&1
rc=$?
[[ $rc -ne 0 ]] && ok "failing workload yields non-zero exit (rc=$rc)" || ng "failing workload yielded rc=0"
grep -q 'FAIL' "$T/fail.out" && ok "failing workload reported FAIL" || ng "FAIL not reported"

# hook measure() expected_rc=0 fast-fail negative test (stub bash in PATH returning 42)
mkdir -p "$T/badbin"
cat >"$T/badbin/bash" <<'EOF'
#!/usr/bin/env sh
echo "stub-hook-boom" >&2
exit 42
EOF
chmod +x "$T/badbin/bash"
PATH="$T/badbin:$PATH" timeout 120 /usr/bin/bash "$BENCH" --hooks --quick --json >"$T/hookfail.json" 2>"$T/hookfail.err"
rc=$?
check "failing hook target yields exit 1" 1 "$rc"
pyj '
import json, sys
d = json.load(open(sys.argv[1]))
failed = [r for r in d["hooks"] if r["status"] == "FAIL"]
assert len(failed) >= 7, failed
for r in failed:
    assert 42 in r["exit_codes"], r
    assert "unexpected exit code 42" in r.get("reason", ""), r
    assert "p50_ms" not in r and "p95_ms" not in r and "p99_ms" not in r, r
' "$T/hookfail.json" 2>"$T/hookfail.validate.err" \
    && ok "hook fast-fail marks FAIL, records rc=42, excludes failed runs from quantiles" \
    || ng "hook fast-fail validation failed: $(cat "$T/hookfail.validate.err")"

# --- 6. 前提欠落 -> SKIP(PASS ではない)・exit 0 ---
cat >"$T/skip.yaml" <<'EOF'
version: 1
workloads:
  - id: WS
    title: "missing prerequisite"
    quick: true
    needs: [bin:definitely-not-a-real-tool-xyz, dir:/nonexistent/path/xyz]
    checks:
      - name: would-pass-if-run
        cmd: "true"
EOF
timeout 60 "$BENCH" --suite --quick --suite-file "$T/skip.yaml" --json >"$T/skip.json" 2>&1
check "missing prerequisite exits 0" 0 $?
pyj 'import json,sys; w=json.load(open(sys.argv[1]))["suite"]["workloads"]; assert len(w)==1 and w[0]["status"]=="SKIP" and w[0]["reason"] and "definitely-not-a-real-tool-xyz" in w[0]["reason"]' "$T/skip.json" 2>/dev/null \
    && ok "missing prerequisite => SKIP with reason (not PASS)" || ng "missing prerequisite not reported as SKIP"

# --- 7. parse_suite() 異常入力・不正 CLI 引数はエラー(PASS 扱いにしない) ---
printf 'not: [valid\n' >"$T/bad.yaml"
timeout 60 "$BENCH" --suite --quick --suite-file "$T/bad.yaml" >"$T/bad.out" 2>&1
check "malformed suite file rejected (rc=2)" 2 $?

mkfifo "$T/suite.fifo"
timeout 10 "$BENCH" --suite --quick --suite-file "$T/suite.fifo" >"$T/fifo.out" 2>&1
check "FIFO suite file rejected fast without hanging (rc=2)" 2 $?

timeout 10 "$BENCH" --suite --quick --suite-file "$T" >"$T/dir.out" 2>&1
check "directory suite file rejected (rc=2)" 2 $?

cat >"$T/dupid.yaml" <<'EOF'
version: 1
workloads:
  - id: WD
    title: "first"
    quick: true
    needs: []
    checks:
      - name: c1
        cmd: "true"
  - id: WD
    title: "duplicate"
    quick: true
    needs: []
    checks:
      - name: c2
        cmd: "true"
EOF
timeout 10 "$BENCH" --suite --quick --suite-file "$T/dupid.yaml" >"$T/dupid.out" 2>&1
check "duplicate workload id rejected (rc=2)" 2 $?

cat >"$T/to0.yaml" <<'EOF'
version: 1
workloads:
  - id: WT0
    title: "zero timeout"
    quick: true
    needs: []
    timeout: 0
    checks:
      - name: c1
        cmd: "true"
EOF
timeout 10 "$BENCH" --suite --quick --suite-file "$T/to0.yaml" >"$T/to0.out" 2>&1
check "timeout: 0 rejected (rc=2)" 2 $?

cat >"$T/toneg.yaml" <<'EOF'
version: 1
workloads:
  - id: WTN
    title: "negative timeout"
    quick: true
    needs: []
    timeout: -5
    checks:
      - name: c1
        cmd: "true"
EOF
timeout 10 "$BENCH" --suite --quick --suite-file "$T/toneg.yaml" >"$T/toneg.out" 2>&1
check "timeout: -5 rejected (rc=2)" 2 $?

timeout 10 "$BENCH" --hooks --format xml >/dev/null 2>&1
check "unknown --format rejected (rc=2)" 2 $?
timeout 10 "$BENCH" --hooks --seed nope >/dev/null 2>&1
check "non-integer --seed rejected (rc=2)" 2 $?
timeout 10 "$BENCH" --hooks --cooldown-ms -1 >/dev/null 2>&1
check "negative --cooldown-ms rejected (rc=2)" 2 $?
timeout 10 "$BENCH" --hooks --json --tsv >/dev/null 2>&1
check "conflicting --json --tsv rejected (rc=2)" 2 $?

# --- 8. 通常終了後の $T/tmp ゼロリーク & スコープド daemon 残存なし ---
check "zero scoped decide_daemon processes after normal runs" "0" "$(wait_scoped_daemons_gone 5.0)"
leftover_normal="$(find "$T/tmp" -mindepth 1 | wc -l | tr -d ' ')"
check "zero leftover temp entries in \$T/tmp after normal runs" "0" "$leftover_normal"

# --- 9. SIGTERM 中断時のクリーンアップ(daemon + $T/tmp ゼロリーク) ---
"$BENCH" --hooks --quick --cooldown-ms 25 >"$T/term.out" 2>"$T/term.err" &
bpid=$!
BG_PIDS+=("$bpid")
# daemon ソケット出現(または temp dir 出現)まで monotonic deadline で待機し SIGTERM 送信
saw_target="$(pyj '
import glob, os, sys, time
tmpd, pid = sys.argv[1], int(sys.argv[2])
deadline = time.monotonic() + 20.0
seen_dir = False
while time.monotonic() < deadline:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        break
    if glob.glob(os.path.join(tmpd, "agent-bench-*", "d.sock")):
        print("daemon")
        sys.exit(0)
    if glob.glob(os.path.join(tmpd, "agent-bench-*")):
        seen_dir = True
    time.sleep(0.02)
print("dir" if seen_dir else "none")
' "$T/tmp" "$bpid")"
kill -TERM "$bpid" 2>/dev/null || true
wait "$bpid" 2>/dev/null
term_rc=$?
[[ "$saw_target" == "daemon" || "$saw_target" == "dir" ]] \
    && ok "SIGTERM interrupt caught active bench ($saw_target, rc=$term_rc)" \
    || ng "SIGTERM interrupt did not observe active bench (saw=$saw_target, rc=$term_rc)"
check "zero scoped decide_daemon processes after SIGTERM" "0" "$(wait_scoped_daemons_gone 5.0)"
leftover_term="$(find "$T/tmp" -mindepth 1 | wc -l | tr -d ' ')"
check "zero leftover temp entries in \$T/tmp after SIGTERM" "0" "$leftover_term"

# --- 10. git status --porcelain 不変 ---
if command -v git >/dev/null 2>&1 && git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git_status_after="$(git -C "$ROOT" status --porcelain 2>/dev/null || true)"
    check "git status --porcelain unchanged by bench runs" "$git_status_before" "$git_status_after"
fi

echo
if [[ $fail -eq 0 ]]; then echo "ALL PASS"; exit 0; fi
echo "FAIL: $fail"
exit 1
