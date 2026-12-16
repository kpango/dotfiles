#!/usr/bin/env bash
# agent/scripts/bench/run-agent-bench.sh の受け入れテスト(正常系 + NGWT-01..14 敵対的異常系)。
#   - --hooks --quick / --suite --quick が実行でき exit 0
#   - --json / --tsv / --format / --interleave / --seed / --cooldown-ms / --out の厳格スキーマと原子的出力
#   - NGWT-01..14: 環境変数シークレット隔離・出力リダクション・env -i 密閉性・symlink/FIFO/dir/欠損親拒否・
#     巨大/不正UTF-8/NUL入力拒否・厳格JSON検証・重複YAMLキー拒否・CWE-1236数式無害化・
#     ANSI/OSC-8/BiDi/Unicode-Tag除去・不正CLI引数・不正YAML型・timeout孫プロセス回収・
#     --interleave fast-fail・SIGTERM(rc=143)クリーンアップ
#   - 通常終了および SIGTERM 中断後に $TMPDIR 配下に decide_daemon.py と一時ファイルが一切残らない
#   - テスト前後で git status --porcelain が不変
# 一時物は全て mktemp -d 配下。実 $XDG_RUNTIME_DIR のソケットには触れない。
#
# usage: agent/scripts/test-agent-bench.sh
# exit: 0 = 全テストPASS, 1 = 1件以上FAIL
set -uo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)" || exit 1
BENCH="$ROOT/agent/scripts/bench/run-agent-bench.sh"
REAL_BASH="$(command -v bash)" || { echo "bash not found" >&2; exit 1; }
raw_t="$(mktemp -d)" || exit 1
T="$(cd -P "$raw_t" && pwd)" || exit 1
mkdir -p "$T/tmp" || exit 1
export TMPDIR="$T/tmp"

BG_PIDS=()
# shellcheck disable=SC2329
cleanup() {
    local rc="${1:-$?}"
    trap - EXIT HUP INT TERM QUIT
    local p
    for p in "${BG_PIDS[@]}"; do
        kill -9 "$p" 2>/dev/null || true
    done
    if [[ -n "${T:-}" && "$T" != "/" && "$T" != "$ROOT" && "$T" != "${HOME:-}" ]]; then
        chmod -R u+w "$T" 2>/dev/null || true
        command rm -rf "$T"
    fi
    return "$rc"
}
trap 'cleanup $?' EXIT
trap 'cleanup 129; exit 129' HUP
trap 'cleanup 130; exit 130' INT
trap 'cleanup 131; exit 131' QUIT
trap 'cleanup 143; exit 143' TERM

fail=0
ok() { echo "[OK] $1"; }
ng() { echo "[FAIL] $1"; fail=$((fail + 1)); }
check() { if [[ "$2" == "$3" ]]; then ok "$1"; else ng "$1 : expected=[$2] got=[$3]"; fi; }
pyj() { python3 -I -B -c "$@"; }

# 改行入りファイル名にも安全なディレクトリ項目数カウンタ(os.listdir)
count_dir_entries() {
    pyj '
import os, sys
d = sys.argv[1]
prefix = sys.argv[2] if len(sys.argv) > 2 else ""
entries = os.listdir(d)
if prefix:
    entries = [e for e in entries if e.startswith(prefix)]
print(len(entries))
' "$1" "${2:-}"
}

# RFC 8259 厳格 JSON ローダ(NaN/Infinity/重複キー/NUL/BOM を拒否) + 検証スクリプト実行
pyj_json() {
    local json_file="$1"
    local expr="$2"
    shift 2
    pyj '
import json, math, re, sys

def _reject_const(c):
    raise ValueError(f"non-RFC8259 constant: {c}")

def _no_dup_keys(pairs):
    out = {}
    for k, v in pairs:
        if k in out:
            raise ValueError(f"duplicate JSON key: {k!r}")
        out[k] = v
    return out

def _check_finite(x):
    if isinstance(x, float) and not math.isfinite(x):
        raise ValueError(f"non-finite float: {x!r}")
    elif isinstance(x, dict):
        for v in x.values():
            _check_finite(v)
    elif isinstance(x, list):
        for v in x:
            _check_finite(v)

def load_strict_json_bytes(raw):
    if raw.startswith(b"\xef\xbb\xbf"):
        raise ValueError("UTF-8 BOM forbidden in JSON")
    if b"\x00" in raw:
        raise ValueError("NUL byte forbidden in JSON")
    text = raw.decode("utf-8")
    obj = json.loads(text, parse_constant=_reject_const, object_pairs_hook=_no_dup_keys)
    _check_finite(obj)
    return obj

with open(sys.argv[1], "rb") as _f:
    d = load_strict_json_bytes(_f.read())
ns = {"d": d, "sys": sys, "re": re, "json": json, "math": math, "argv": sys.argv[3:]}
exec(compile(sys.argv[2], "<json-assert>", "exec"), ns)
' "$json_file" "$expr" "$@"
}

# 不正 CLI / suite 入力の rc=2 + 空 stdout 検証ヘルパ
check_reject_rc2() {
    local label="$1"
    shift
    local out_f="$T/reject.stdout"
    local err_f="$T/reject.stderr"
    timeout 10 "$BENCH" "$@" >"$out_f" 2>"$err_f"
    local rc=$?
    if [[ "$rc" -eq 2 && ! -s "$out_f" && -s "$err_f" ]]; then
        ok "$label (rc=2, empty stdout)"
    else
        ng "$label : expected rc=2 + empty stdout + non-empty stderr, got rc=$rc stdout_bytes=$(wc -c <"$out_f" | tr -d ' ') stderr_bytes=$(wc -c <"$err_f" | tr -d ' ')"
    fi
}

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
            with open(base + "/cmdline", "rb") as f:
                parts = f.read().split(b"\x00")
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
            with open(base + "/environ", "rb") as f:
                if prefix.encode() in f.read():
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

RUNNER_JSON_FILES=()

# --- 0. 存在と権限 ---
if [[ -x "$BENCH" ]]; then
    ok "run-agent-bench.sh is executable"
else
    ng "run-agent-bench.sh missing or not executable"
fi
if [[ -f "$ROOT/agent/benchmarks/vald-suite.yaml" ]]; then
    ok "vald-suite.yaml exists"
else
    ng "vald-suite.yaml missing"
fi
if [[ ! -x "$BENCH" ]]; then
    echo "FAIL: $fail"
    exit 1
fi

# --- 1. --hooks --quick ---
timeout 300 "$BENCH" --hooks --quick >"$T/hooks.out" 2>&1
check "--hooks --quick exits 0" 0 $?
if grep -q 'p95=' "$T/hooks.out"; then ok "--hooks output reports p95"; else ng "--hooks output lacks p95"; fi
if grep -q 'p99=' "$T/hooks.out"; then ok "--hooks output reports p99"; else ng "--hooks output lacks p99"; fi
if grep -q 'iqr=' "$T/hooks.out"; then ok "--hooks output reports iqr"; else ng "--hooks output lacks iqr"; fi

# --- 2. --suite --quick ---
timeout 600 "$BENCH" --suite --quick >"$T/suite.out" 2>&1
check "--suite --quick exits 0" 0 $?
if grep -Eq 'PASS|SKIP' "$T/suite.out"; then ok "--suite output has PASS/SKIP lines"; else ng "--suite output lacks PASS/SKIP"; fi

# --- 3. --json (後方互換キー + 分散統計 + provenance PII 保護) ---
timeout 300 "$BENCH" --hooks --quick --json >"$T/hooks.json" 2>"$T/hooks.json.err"
check "--hooks --json exits 0" 0 $?
RUNNER_JSON_FILES+=("$T/hooks.json")
if pyj_json "$T/hooks.json" '
p = d["provenance"]
for k in ("schema_version", "seed", "interleave", "cooldown_ms", "python_version", "uname", "loadavg", "git_head"):
    assert k in p, f"missing provenance.{k}"
u = p["uname"]
assert isinstance(u, dict), u
for k in ("sysname", "release", "version", "machine"):
    assert k in u, f"missing uname.{k}"
assert "nodename" not in u, f"raw nodename leaked in provenance.uname: {u}"
assert isinstance(u.get("nodename_sha256"), str) and re.fullmatch(r"[0-9a-f]{16}", u["nodename_sha256"]), u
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
    for opt in ("rcov_pct", "outliers_low", "outliers_high"):
        if opt in r:
            assert r[opt] >= 0, f"negative {opt} in {r}"
' 2>"$T/hooks.validate.err"; then
    ok "--hooks --json has valid provenance (no raw nodename) + dispersion/tail stats"
else
    ng "--hooks --json invalid: $(cat "$T/hooks.validate.err")"
fi

timeout 600 "$BENCH" --suite --quick --json >"$T/suite.json" 2>"$T/suite.json.err"
check "--suite --json exits 0" 0 $?
RUNNER_JSON_FILES+=("$T/suite.json")
if pyj_json "$T/suite.json" '
assert "provenance" in d
s = d["suite"]
assert s["workloads"] and all(w["status"] in ("PASS", "FAIL", "SKIP") for w in s["workloads"])
for k in ("PASS", "FAIL", "SKIP", "omitted_non_quick"):
    assert k in s["summary"]
' 2>"$T/suite.validate.err"; then
    ok "--suite --json is valid with statuses and summary"
else
    ng "--suite --json invalid: $(cat "$T/suite.validate.err")"
fi

# --- 4. --interleave / --seed / --cooldown-ms / --tsv / --format / atomic --out ---
timeout 300 "$BENCH" --hooks --quick --interleave --seed 42 --cooldown-ms 1 --tsv --out "$T/hooks.tsv" >"$T/tsv.stdout" 2>"$T/tsv.err"
check "--hooks --interleave --tsv --out exits 0" 0 $?
check "--out leaves stdout empty" "" "$(cat "$T/tsv.stdout")"
if pyj '
import sys
with open(sys.argv[1], encoding="utf-8") as f:
    lines = f.read().splitlines()
rows = [line.split("\t") for line in lines]
assert len(rows) >= 10, len(rows)
hdr = rows[0]
expected = ["kind", "name", "status", "iterations", "p50_ms", "p95_ms", "p99_ms", "min_ms", "max_ms", "iqr_ms", "mad_ms", "outlier_count", "cv_pct", "exit_codes", "reason"]
assert hdr == expected, hdr
for r in rows[1:]:
    assert len(r) == 15, r
    assert r[0] == "hook" and r[2] == "OK", r
    for idx in range(4, 13):
        float(r[idx])
' "$T/hooks.tsv" 2>"$T/tsv.validate.err"; then
    ok "--tsv --out has valid header, 15 columns, and numeric dispersion stats"
else
    ng "--tsv --out invalid: $(cat "$T/tsv.validate.err")"
fi

timeout 300 "$BENCH" --hooks --quick --format json --seed 7 --out "$T/hooks-out.json" >"$T/jout.stdout" 2>"$T/jout.err"
check "--format json --seed 7 --out exits 0" 0 $?
RUNNER_JSON_FILES+=("$T/hooks-out.json")
if pyj_json "$T/hooks-out.json" '
assert d["provenance"]["seed"] == 7, d["provenance"]
assert d["hooks_meta"]["seed"] == 7
' 2>"$T/jout.validate.err"; then
    ok "--format json --seed 7 --out valid"
else
    ng "--format json --seed 7 --out invalid: $(cat "$T/jout.validate.err")"
fi
check "atomic --out leaves no .agent-bench-* temp files" "0" "$(count_dir_entries "$T" ".agent-bench-")"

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
if [[ $rc -ne 0 ]]; then
    ok "failing workload yields non-zero exit (rc=$rc)"
else
    ng "failing workload yielded rc=0"
fi
if grep -q 'FAIL' "$T/fail.out"; then
    ok "failing workload reported FAIL"
else
    ng "FAIL not reported"
fi

# hook measure() expected_rc=0 fast-fail negative test (stub bash in PATH returning 42)
mkdir -p "$T/badbin"
cat >"$T/badbin/bash" <<'EOF'
#!/usr/bin/env sh
echo "stub-hook-boom" >&2
exit 42
EOF
chmod +x "$T/badbin/bash"
PATH="$T/badbin:$PATH" timeout 120 "$REAL_BASH" "$BENCH" --hooks --quick --json >"$T/hookfail.json" 2>"$T/hookfail.err"
rc=$?
check "failing hook target yields exit 1" 1 "$rc"
RUNNER_JSON_FILES+=("$T/hookfail.json")
if pyj_json "$T/hookfail.json" '
failed = [r for r in d["hooks"] if r["status"] == "FAIL"]
assert len(failed) >= 7, failed
for r in failed:
    assert 42 in r["exit_codes"], r
    assert "unexpected exit code 42" in r.get("reason", ""), r
    assert "p50_ms" not in r and "p95_ms" not in r and "p99_ms" not in r, r
' 2>"$T/hookfail.validate.err"; then
    ok "hook fast-fail marks FAIL, records rc=42, excludes failed runs from quantiles"
else
    ng "hook fast-fail validation failed: $(cat "$T/hookfail.validate.err")"
fi

# --- 6. 前提欠落 -> SKIP(PASS ではない)・exit 0 (stderr 分離) ---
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
timeout 60 "$BENCH" --suite --quick --suite-file "$T/skip.yaml" --json >"$T/skip.json" 2>"$T/skip.err"
check "missing prerequisite exits 0" 0 $?
RUNNER_JSON_FILES+=("$T/skip.json")
if pyj_json "$T/skip.json" '
w = d["suite"]["workloads"]
assert len(w) == 1 and w[0]["status"] == "SKIP" and w[0]["reason"] and "definitely-not-a-real-tool-xyz" in w[0]["reason"], w
' 2>"$T/skip.validate.err"; then
    ok "missing prerequisite => SKIP with reason (not PASS)"
else
    ng "missing prerequisite not reported as SKIP: $(cat "$T/skip.validate.err")"
fi

# --- 7. parse_suite() 異常入力・不正 CLI 引数はエラー(PASS 扱いにしない) ---
printf 'not: [valid\n' >"$T/bad.yaml"
check_reject_rc2 "malformed suite file rejected" --suite --quick --suite-file "$T/bad.yaml"

mkfifo "$T/suite.fifo"
check_reject_rc2 "FIFO suite file rejected fast without hanging" --suite --quick --suite-file "$T/suite.fifo"

check_reject_rc2 "directory suite file rejected" --suite --quick --suite-file "$T"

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
check_reject_rc2 "duplicate workload id rejected" --suite --quick --suite-file "$T/dupid.yaml"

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
check_reject_rc2 "timeout: 0 rejected" --suite --quick --suite-file "$T/to0.yaml"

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
check_reject_rc2 "timeout: -5 rejected" --suite --quick --suite-file "$T/toneg.yaml"

check_reject_rc2 "unknown --format rejected" --hooks --format xml
check_reject_rc2 "non-integer --seed rejected" --hooks --seed nope
check_reject_rc2 "negative --cooldown-ms rejected" --hooks --cooldown-ms -1
check_reject_rc2 "conflicting --json --tsv rejected" --hooks --json --tsv

# --- NGWT-01: 環境シークレット canary + 失敗 stderr リダクション (ゼロ漏洩 / [REDACTED]) ---
mkdir -p "$T/ngwt01"
canary_ant="sk-ant""-api03-CANARY9f3a7c2e0011223344556677889900AA"
canary_aws="CANARY_AWS_SECRET_9f3a7c2e_DO_NOT_LEAK"
canary_gh="ghp_""CANARY9f3a7c2e0011223344556677889900"
canary_custom="CANARY_9f3a7c2e_DO_NOT_LEAK"
canary_bearer_tok="CANARYbearer9f3a7c2e001122334455667788"

pyj '
import json, sys
out_path, c_ant, c_gh, c_bt = sys.argv[1:5]
cmd = (
    "printenv ANTHROPIC_API_KEY AWS_SECRET_ACCESS_KEY GITHUB_TOKEN BENCH_CANARY_SECRET >&2 || true; "
    f"printf \"err1: %s err2: %s Authorization: Bearer %s\\n\" {c_ant!r} {c_gh!r} {c_bt!r} >&2; "
    "exit 1"
)
yaml_text = (
    "version: 1\n"
    "workloads:\n"
    "  - id: WSEC\n"
    "    title: \"secret redaction canary\"\n"
    "    quick: true\n"
    "    needs: []\n"
    "    checks:\n"
    "      - name: leak-attempt\n"
    f"        cmd: {json.dumps(cmd)}\n"
)
with open(out_path, "w", encoding="utf-8") as f:
    f.write(yaml_text)
' "$T/ngwt01/secret.yaml" "$canary_ant" "$canary_gh" "$canary_bearer_tok"

ANTHROPIC_API_KEY="$canary_ant" AWS_SECRET_ACCESS_KEY="$canary_aws" GITHUB_TOKEN="$canary_gh" BENCH_CANARY_SECRET="$canary_custom" \
    timeout 300 "$BENCH" --hooks --quick --json >"$T/ngwt01/hooks.json" 2>"$T/ngwt01/hooks.err"
check "NGWT-01 --hooks --json exits 0 with canary env" 0 $?
RUNNER_JSON_FILES+=("$T/ngwt01/hooks.json")

ANTHROPIC_API_KEY="$canary_ant" AWS_SECRET_ACCESS_KEY="$canary_aws" GITHUB_TOKEN="$canary_gh" BENCH_CANARY_SECRET="$canary_custom" \
    timeout 300 "$BENCH" --hooks --quick --tsv >"$T/ngwt01/hooks.tsv" 2>"$T/ngwt01/hooks-tsv.err"
check "NGWT-01 --hooks --tsv exits 0 with canary env" 0 $?

ANTHROPIC_API_KEY="$canary_ant" AWS_SECRET_ACCESS_KEY="$canary_aws" GITHUB_TOKEN="$canary_gh" BENCH_CANARY_SECRET="$canary_custom" \
    timeout 300 "$BENCH" --hooks --quick --format text >"$T/ngwt01/hooks.txt" 2>"$T/ngwt01/hooks-txt.err"
check "NGWT-01 --hooks --format text exits 0 with canary env" 0 $?

ANTHROPIC_API_KEY="$canary_ant" AWS_SECRET_ACCESS_KEY="$canary_aws" GITHUB_TOKEN="$canary_gh" BENCH_CANARY_SECRET="$canary_custom" \
    timeout 60 "$BENCH" --suite --quick --suite-file "$T/ngwt01/secret.yaml" --json --out "$T/ngwt01/suite.json" >"$T/ngwt01/suite.stdout" 2>"$T/ngwt01/suite.err"
check "NGWT-01 failing secret suite --json --out exits 1" 1 $?
check "NGWT-01 --out leaves stdout empty" "" "$(cat "$T/ngwt01/suite.stdout")"
RUNNER_JSON_FILES+=("$T/ngwt01/suite.json")

ANTHROPIC_API_KEY="$canary_ant" AWS_SECRET_ACCESS_KEY="$canary_aws" GITHUB_TOKEN="$canary_gh" BENCH_CANARY_SECRET="$canary_custom" \
    timeout 60 "$BENCH" --suite --quick --suite-file "$T/ngwt01/secret.yaml" --format text >"$T/ngwt01/suite.txt" 2>"$T/ngwt01/suite-txt.err"
check "NGWT-01 failing secret suite --format text exits 1" 1 $?

ANTHROPIC_API_KEY="$canary_ant" AWS_SECRET_ACCESS_KEY="$canary_aws" GITHUB_TOKEN="$canary_gh" BENCH_CANARY_SECRET="$canary_custom" \
    timeout 60 "$BENCH" --suite --quick --suite-file "$T/ngwt01/secret.yaml" --tsv >"$T/ngwt01/suite.tsv" 2>"$T/ngwt01/suite-tsv.err"
check "NGWT-01 failing secret suite --tsv exits 1" 1 $?

if pyj '
import base64, json, sys, urllib.parse
canaries = sys.argv[1:6]
extra_markers = [
    "CANARY9f3a7c2e",
    "CANARYbearer9f3a7c2e",
    "CANARY_AWS_SECRET_9f3a7c2e",
    "CANARY_9f3a7c2e",
]
needles = set(canaries + extra_markers)
for c in canaries:
    needles.add(base64.b64encode(c.encode()).decode())
    needles.add(urllib.parse.quote(c, safe=""))
files = sys.argv[6:]
for path in files:
    with open(path, "rb") as f:
        text = f.read().decode("utf-8", errors="replace")
    for n in needles:
        assert n not in text, f"canary leaked in {path}: {n!r}"
with open(sys.argv[6], "rb") as f:
    d = json.loads(f.read().decode("utf-8"))
tail = d["suite"]["workloads"][0]["checks"][0].get("output_tail", "")
assert "[REDACTED]" in tail, f"expected [REDACTED] in output_tail, got: {tail!r}"
with open(sys.argv[7], "r", encoding="utf-8") as f:
    assert "[REDACTED]" in f.read(), "expected [REDACTED] in text output"
' "$canary_ant" "$canary_aws" "$canary_gh" "$canary_custom" "$canary_bearer_tok" \
    "$T/ngwt01/suite.json" "$T/ngwt01/suite.txt" "$T/ngwt01/suite.tsv" \
    "$T/ngwt01/suite.err" "$T/ngwt01/suite-txt.err" "$T/ngwt01/suite-tsv.err" \
    "$T/ngwt01/hooks.json" "$T/ngwt01/hooks.err" "$T/ngwt01/hooks.tsv" "$T/ngwt01/hooks-tsv.err" \
    "$T/ngwt01/hooks.txt" "$T/ngwt01/hooks-txt.err" 2>"$T/ngwt01/validate.err"; then
    ok "NGWT-01 zero canary leak across all outputs and [REDACTED] enforced"
else
    ng "NGWT-01 secret canary check failed: $(cat "$T/ngwt01/validate.err")"
fi

# --- NGWT-02: env -i + BASH_ENV/ENV/PYTHONSTARTUP (no LD_PRELOAD) + decoy XDG_RUNTIME_DIR ---
mkdir -p "$T/ngwt02/home" "$T/ngwt02/tmp" "$T/ngwt02/xdg"
chmod 700 "$T/ngwt02/home" "$T/ngwt02/tmp" "$T/ngwt02/xdg"
printf 'DECOY_SOCK_SENTINEL\n' >"$T/ngwt02/xdg/canary.sock"
ngwt02_decoy_before="$(pyj 'import os, sys; st = os.stat(sys.argv[1]); print(f"{st.st_ino}:{st.st_size}:{st.st_mtime_ns}")' "$T/ngwt02/xdg/canary.sock")"

cat >"$T/ngwt02/pwn_bash.sh" <<EOF
printf 'pwn\n' > "$T/ngwt02/pwn_bash.marker"
EOF
cat >"$T/ngwt02/pwn_env.sh" <<EOF
printf 'pwn\n' > "$T/ngwt02/pwn_env.marker"
EOF
pyj '
import sys
with open(sys.argv[1], "w", encoding="utf-8") as f:
    f.write(f"open({sys.argv[2]!r}, \"w\").write(\"pwn\\n\")\n")
' "$T/ngwt02/pwn_py.py" "$T/ngwt02/pwn_py.marker"

cat >"$T/ngwt02/ok.yaml" <<'EOF'
version: 1
workloads:
  - id: WHERM
    title: "hermetic env check"
    quick: true
    needs: []
    checks:
      - name: noop
        cmd: "true"
EOF

# bash -p prevents outer runner shebang from sourcing BASH_ENV before Python scrubs child envs
env -i \
    PATH="$PATH" \
    HOME="$T/ngwt02/home" \
    TMPDIR="$T/ngwt02/tmp" \
    XDG_RUNTIME_DIR="$T/ngwt02/xdg" \
    BASH_ENV="$T/ngwt02/pwn_bash.sh" \
    ENV="$T/ngwt02/pwn_env.sh" \
    PYTHONSTARTUP="$T/ngwt02/pwn_py.py" \
    timeout 300 "$REAL_BASH" -p "$BENCH" --hooks --quick --json >"$T/ngwt02/hooks.json" 2>"$T/ngwt02/hooks.err"
check "NGWT-02 env -i --hooks --quick --json exits 0" 0 $?
RUNNER_JSON_FILES+=("$T/ngwt02/hooks.json")

env -i \
    PATH="$PATH" \
    HOME="$T/ngwt02/home" \
    TMPDIR="$T/ngwt02/tmp" \
    XDG_RUNTIME_DIR="$T/ngwt02/xdg" \
    BASH_ENV="$T/ngwt02/pwn_bash.sh" \
    ENV="$T/ngwt02/pwn_env.sh" \
    PYTHONSTARTUP="$T/ngwt02/pwn_py.py" \
    timeout 60 "$REAL_BASH" -p "$BENCH" --suite --quick --suite-file "$T/ngwt02/ok.yaml" --json >"$T/ngwt02/suite.json" 2>"$T/ngwt02/suite.err"
check "NGWT-02 env -i --suite --quick --json exits 0" 0 $?
RUNNER_JSON_FILES+=("$T/ngwt02/suite.json")

ngwt02_decoy_after="$(pyj 'import os, sys; st = os.stat(sys.argv[1]); print(f"{st.st_ino}:{st.st_size}:{st.st_mtime_ns}")' "$T/ngwt02/xdg/canary.sock")"
if [[ ! -e "$T/ngwt02/pwn_bash.marker" && ! -e "$T/ngwt02/pwn_env.marker" && ! -e "$T/ngwt02/pwn_py.marker" ]]; then
    ok "NGWT-02 BASH_ENV/ENV/PYTHONSTARTUP never executed"
else
    ng "NGWT-02 startup hook marker created (bash=$(test -e "$T/ngwt02/pwn_bash.marker" && echo 1 || echo 0) env=$(test -e "$T/ngwt02/pwn_env.marker" && echo 1 || echo 0) py=$(test -e "$T/ngwt02/pwn_py.marker" && echo 1 || echo 0))"
fi
check "NGWT-02 decoy XDG_RUNTIME_DIR/canary.sock stat unchanged" "$ngwt02_decoy_before" "$ngwt02_decoy_after"
check "NGWT-02 decoy XDG_RUNTIME_DIR/canary.sock content unchanged" "DECOY_SOCK_SENTINEL" "$(cat "$T/ngwt02/xdg/canary.sock")"
check "NGWT-02 XDG_RUNTIME_DIR has only canary.sock" "1" "$(count_dir_entries "$T/ngwt02/xdg")"
check "NGWT-02 isolated HOME remains clean" "0" "$(count_dir_entries "$T/ngwt02/home")"
check "NGWT-02 isolated TMPDIR remains clean" "0" "$(count_dir_entries "$T/ngwt02/tmp")"

# --- NGWT-03: --suite-file symlink + dangling symlink -> rc=2 ---
mkdir -p "$T/ngwt03"
cat >"$T/ngwt03/valid.yaml" <<EOF
version: 1
workloads:
  - id: WSYM
    title: "should not run via symlink"
    quick: true
    needs: []
    checks:
      - name: touch-marker
        cmd: "touch '$T/ngwt03/ran.marker'"
EOF
ln -s "$T/ngwt03/valid.yaml" "$T/ngwt03/link.yaml"
ln -s "$T/ngwt03/no-such-target.yaml" "$T/ngwt03/dangle.yaml"
check_reject_rc2 "NGWT-03 --suite-file symlink rejected" --suite --quick --suite-file "$T/ngwt03/link.yaml"
check_reject_rc2 "NGWT-03 --suite-file dangling symlink rejected" --suite --quick --suite-file "$T/ngwt03/dangle.yaml"
if [[ ! -e "$T/ngwt03/ran.marker" ]]; then
    ok "NGWT-03 symlinked suite never executed"
else
    ng "NGWT-03 symlinked suite executed its check!"
fi

# --- NGWT-04: --out symlink/dangling/dir/FIFO/missing-parent -> rc=2, zero .agent-bench-* leaks ---
mkdir -p "$T/ngwt04/out.dir"
printf 'SENTINEL\n' >"$T/ngwt04/victim.txt"
ln -s "$T/ngwt04/victim.txt" "$T/ngwt04/out.link"
ln -s "$T/ngwt04/new.txt" "$T/ngwt04/out.dangle"
mkfifo "$T/ngwt04/out.fifo"
cat >"$T/ngwt04/tiny.yaml" <<'EOF'
version: 1
workloads:
  - id: WOUT
    title: "atomic out negative test"
    quick: true
    needs: []
    checks:
      - name: ok
        cmd: "true"
EOF

check_reject_rc2 "NGWT-04 --out symlink rejected" --suite --quick --suite-file "$T/ngwt04/tiny.yaml" --json --out "$T/ngwt04/out.link"
check_reject_rc2 "NGWT-04 --out dangling symlink rejected" --suite --quick --suite-file "$T/ngwt04/tiny.yaml" --json --out "$T/ngwt04/out.dangle"
check_reject_rc2 "NGWT-04 --out directory rejected" --suite --quick --suite-file "$T/ngwt04/tiny.yaml" --json --out "$T/ngwt04/out.dir"
check_reject_rc2 "NGWT-04 --out FIFO rejected" --suite --quick --suite-file "$T/ngwt04/tiny.yaml" --json --out "$T/ngwt04/out.fifo"
check_reject_rc2 "NGWT-04 --out missing parent rejected" --suite --quick --suite-file "$T/ngwt04/tiny.yaml" --json --out "$T/ngwt04/missing-parent/out.json"
check "NGWT-04 symlink victim untouched" "SENTINEL" "$(cat "$T/ngwt04/victim.txt")"
if [[ ! -e "$T/ngwt04/new.txt" ]]; then
    ok "NGWT-04 dangling symlink target not created"
else
    ng "NGWT-04 dangling symlink target was created!"
fi
check "NGWT-04 zero .agent-bench-* leaks in output dir" "0" "$(count_dir_entries "$T/ngwt04" ".agent-bench-")"
check "NGWT-04 zero .agent-bench-* leaks in root temp dir" "0" "$(count_dir_entries "$T" ".agent-bench-")"

# --- NGWT-05: /dev/zero, 1 MiB + 1B, invalid UTF-8 (\xff\xfe), NUL byte -> rc=2 ---
mkdir -p "$T/ngwt05"
pyj '
import sys
big_p, utf8_p, nul_p = sys.argv[1:4]
with open(big_p, "wb") as f:
    f.write(b"#" * ((1 << 20) + 1))
with open(utf8_p, "wb") as f:
    f.write(b"version: 1\n# \xff\xfe\n")
with open(nul_p, "wb") as f:
    f.write(b"version: 1\nworkloads:\n  - id: WNUL\x00\n    title: \"nul\"\n    quick: true\n    needs: []\n    checks:\n      - name: c\n        cmd: \"true\"\n")
' "$T/ngwt05/big.yaml" "$T/ngwt05/badutf8.yaml" "$T/ngwt05/nul.yaml"

check_reject_rc2 "NGWT-05 /dev/zero suite rejected" --suite --quick --suite-file /dev/zero
check_reject_rc2 "NGWT-05 1 MiB + 1B suite rejected" --suite --quick --suite-file "$T/ngwt05/big.yaml"
check_reject_rc2 "NGWT-05 invalid UTF-8 suite rejected" --suite --quick --suite-file "$T/ngwt05/badutf8.yaml"
check_reject_rc2 "NGWT-05 NUL byte suite rejected" --suite --quick --suite-file "$T/ngwt05/nul.yaml"

# --- NGWT-07: duplicate YAML keys (top-level, workload, check) -> rc=2 ---
mkdir -p "$T/ngwt07"
cat >"$T/ngwt07/dup-wl.yaml" <<'EOF'
version: 1
workloads:
  - id: WDK
    title: "dup workload key"
    quick: true
    needs: []
    timeout: 5
    timeout: 300
    checks:
      - name: c1
        cmd: "true"
EOF
cat >"$T/ngwt07/dup-chk.yaml" <<'EOF'
version: 1
workloads:
  - id: WDC
    title: "dup check key"
    quick: true
    needs: []
    checks:
      - name: c1
        cmd: "true"
        cmd: "false"
EOF
cat >"$T/ngwt07/dup-top.yaml" <<'EOF'
version: 1
version: 1
workloads:
  - id: WDT
    title: "dup top key"
    quick: true
    needs: []
    checks:
      - name: c1
        cmd: "true"
EOF
check_reject_rc2 "NGWT-07 duplicate workload key rejected" --suite --quick --suite-file "$T/ngwt07/dup-wl.yaml"
check_reject_rc2 "NGWT-07 duplicate check key rejected" --suite --quick --suite-file "$T/ngwt07/dup-chk.yaml"
check_reject_rc2 "NGWT-07 duplicate top-level key rejected" --suite --quick --suite-file "$T/ngwt07/dup-top.yaml"

# --- NGWT-08: CWE-1236 formula titles + exact 15 columns + numeric exit_codes="-9" NOT quoted ---
mkdir -p "$T/ngwt08/bin"
pyj '
import json, sys
out_p = sys.argv[1]
cases = [
    ("WF1", "=cmd|\x27 /C calc\x27!A0"),
    ("WF2", "+1+1"),
    ("WF3", "-2+3"),
    ("WF4", "@SUM(1+1)"),
    ("WF5", "\uff1dHYPERLINK(\"http://example.invalid\",\"x\")"),
    ("WN1", "-9"),
]
lines = ["version: 1", "workloads:"]
for wid, title in cases:
    lines += [
        f"  - id: {wid}",
        f"    title: {json.dumps(title, ensure_ascii=False)}",
        "    quick: true",
        "    needs: []",
        "    checks:",
        "      - name: ok",
        "        cmd: \"true\"",
    ]
with open(out_p, "w", encoding="utf-8") as f:
    f.write("\n".join(lines) + "\n")
' "$T/ngwt08/formula.yaml"

timeout 60 "$BENCH" --suite --quick --suite-file "$T/ngwt08/formula.yaml" --tsv >"$T/ngwt08/formula.tsv" 2>"$T/ngwt08/formula.err"
check "NGWT-08 formula suite --tsv exits 0" 0 $?
if pyj '
import sys
with open(sys.argv[1], encoding="utf-8") as f:
    lines = f.read().splitlines()
assert len(lines) == 7, f"expected 7 TSV lines, got {len(lines)}: {lines}"
hdr = lines[0].split("\t")
assert len(hdr) == 15, hdr
by_id = {}
for line in lines[1:]:
    cols = line.split("\t")
    assert len(cols) == 15, f"expected 15 cols, got {len(cols)}: {cols}"
    by_id[cols[1]] = cols[14]
for wid, prefix in [("WF1", "\x27=cmd|"), ("WF2", "\x27+1+1"), ("WF3", "\x27-2+3"), ("WF4", "\x27@SUM"), ("WF5", "\x27\uff1dHYPERLINK")]:
    val = by_id[wid]
    assert val.startswith(prefix), f"{wid}: expected prefix {prefix!r}, got {val!r}"
wn1 = by_id["WN1"]
assert wn1 == "-9", f"plain numeric -9 must NOT be quoted: got {wn1!r}"
' "$T/ngwt08/formula.tsv" 2>"$T/ngwt08/formula.validate.err"; then
    ok "NGWT-08 CWE-1236 formula titles quoted, 15 columns preserved, plain -9 unquoted"
else
    ng "NGWT-08 formula TSV validation failed: $(cat "$T/ngwt08/formula.validate.err")"
fi

# SIGKILL stub for one hook to verify numeric exit_codes="-9" in hook TSV is NOT quoted
python3 -I -B - "$T/ngwt08/bin/bash" "$REAL_BASH" <<'PY'
import shlex, sys
stub_p, real_bash = sys.argv[1:3]
script = (
    "#!/usr/bin/env sh\n"
    'case "${1:-}" in\n'
    "    *claude/security-gate.sh)\n"
    "        kill -9 $$\n"
    "        ;;\n"
    "    *)\n"
    f'        exec {shlex.quote(real_bash)} "$@"\n'
    "        ;;\n"
    "esac\n"
)
with open(stub_p, "w", encoding="utf-8") as f:
    f.write(script)
PY
chmod +x "$T/ngwt08/bin/bash"
PATH="$T/ngwt08/bin:$PATH" timeout 120 "$REAL_BASH" "$BENCH" --hooks --quick --tsv >"$T/ngwt08/hooks-rc9.tsv" 2>"$T/ngwt08/hooks-rc9.err"
check "NGWT-08 SIGKILL hook stub exits 1" 1 $?
if pyj '
import sys
with open(sys.argv[1], encoding="utf-8") as f:
    lines = f.read().splitlines()
assert len(lines) >= 2, lines
found_m9 = False
for line in lines[1:]:
    cols = line.split("\t")
    assert len(cols) == 15, f"expected 15 cols, got {len(cols)}: {cols}"
    if cols[1] == "claude/security-gate.sh":
        assert cols[2] == "FAIL", cols
        assert cols[13] == "-9", f"numeric exit_codes=-9 must NOT be quoted: got {cols[13]!r}"
        found_m9 = True
assert found_m9, "claude/security-gate.sh row missing"
' "$T/ngwt08/hooks-rc9.tsv" 2>"$T/ngwt08/hooks-rc9.validate.err"; then
    ok "NGWT-08 hook TSV exit_codes=\"-9\" unquoted with exact 15 columns"
else
    ng "NGWT-08 hook exit_codes=-9 check failed: $(cat "$T/ngwt08/hooks-rc9.validate.err")"
fi

# --- NGWT-09: CSI/OSC-8/BiDi/Unicode-Tag in title + stderr -> zero raw escape/BiDi/Tag codepoints ---
mkdir -p "$T/ngwt09"
pyj '
import json, shlex, sys
out_p = sys.argv[1]
evil_title = (
    "\x1b[31mSPOOF\x1b[0m "
    "\x1b]8;;https://example.invalid\x07click\x1b]8;;\x07 "
    "\u202eEVIL\u202c \u2066LRI\u2069 \u061cALM "
    "\U000e0041\U000e0042"
)
py_emit = (
    "import sys; "
    "sys.stderr.write("
    "\"\\x1b[31mRED\\x1b[0m "
    "\\x1b]8;;https://evil.invalid\\x07link\\x1b]8;;\\x07 "
    "\\u202eRTL\\u202c \\u2066ISO\\u2069 \\u061cALM "
    "\\U000e0041\\U000e0042\\n\""
    "); sys.exit(1)"
)
cmd = "python3 -I -B -c " + shlex.quote(py_emit)
yaml_text = (
    "version: 1\n"
    "workloads:\n"
    "  - id: WINJ\n"
    f"    title: {json.dumps(evil_title, ensure_ascii=False)}\n"
    "    quick: true\n"
    "    needs: []\n"
    "    checks:\n"
    "      - name: emit-escapes\n"
    f"        cmd: {json.dumps(cmd)}\n"
)
with open(out_p, "w", encoding="utf-8") as f:
    f.write(yaml_text)
' "$T/ngwt09/inject.yaml"

timeout 60 "$BENCH" --suite --quick --suite-file "$T/ngwt09/inject.yaml" --format text >"$T/ngwt09/out.txt" 2>"$T/ngwt09/txt.err"
check "NGWT-09 escape-injection suite --format text exits 1" 1 $?
timeout 60 "$BENCH" --suite --quick --suite-file "$T/ngwt09/inject.yaml" --json >"$T/ngwt09/out.json" 2>"$T/ngwt09/json.err"
check "NGWT-09 escape-injection suite --json exits 1" 1 $?
RUNNER_JSON_FILES+=("$T/ngwt09/out.json")
timeout 60 "$BENCH" --suite --quick --suite-file "$T/ngwt09/inject.yaml" --tsv >"$T/ngwt09/out.tsv" 2>"$T/ngwt09/tsv.err"
check "NGWT-09 escape-injection suite --tsv exits 1" 1 $?

if pyj '
import json, sys

BIDI = {0x061C, 0x200E, 0x200F} | set(range(0x202A, 0x202F)) | set(range(0x2066, 0x206A))

def check_clean(s, ctx, allow_nl=True, allow_tab=False):
    for ch in s:
        cp = ord(ch)
        if cp == 0x0A and allow_nl:
            continue
        if cp == 0x09 and allow_tab:
            continue
        assert cp >= 0x20 and cp != 0x7F, f"{ctx}: raw control U+{cp:04X} in {s!r}"
        assert not (0x80 <= cp <= 0x9F), f"{ctx}: C1 control U+{cp:04X} in {s!r}"
        assert cp not in BIDI, f"{ctx}: BiDi U+{cp:04X} in {s!r}"
        assert not (0xE0000 <= cp <= 0xE007F), f"{ctx}: Unicode Tag U+{cp:05X} in {s!r}"

txt_p, json_p, tsv_p = sys.argv[1:4]
with open(txt_p, encoding="utf-8") as f:
    txt = f.read()
check_clean(txt, "text", allow_nl=True, allow_tab=False)
assert "SPOOF" in txt and "RED" in txt, f"expected sanitized visible text in text output: {txt!r}"

with open(tsv_p, encoding="utf-8") as f:
    tsv = f.read()
check_clean(tsv, "tsv", allow_nl=True, allow_tab=True)
tsv_lines = tsv.splitlines()
assert len(tsv_lines) == 2 and len(tsv_lines[1].split("\t")) == 15, tsv_lines

with open(json_p, encoding="utf-8") as f:
    raw_json = f.read()
check_clean(raw_json, "json-raw", allow_nl=True, allow_tab=False)
for esc in ("\\u001b", "\\u0007", "\\u202e", "\\u202c", "\\u2066", "\\u2069", "\\u061c", "\\udb40"):
    assert esc not in raw_json.lower(), f"escaped forbidden codepoint {esc} remained in JSON"

d = json.loads(raw_json)
def walk(x, path="root"):
    if isinstance(x, str):
        check_clean(x, path, allow_nl=path.endswith("output_tail"), allow_tab=False)
    elif isinstance(x, dict):
        for k, v in x.items():
            walk(k, f"{path}.<key>")
            walk(v, f"{path}.{k}")
    elif isinstance(x, list):
        for i, v in enumerate(x):
            walk(v, f"{path}[{i}]")
walk(d)
w = d["suite"]["workloads"][0]
assert "SPOOF" in w["title"], w
assert "RED" in w["checks"][0]["output_tail"], w
' "$T/ngwt09/out.txt" "$T/ngwt09/out.json" "$T/ngwt09/out.tsv" 2>"$T/ngwt09/validate.err"; then
    ok "NGWT-09 zero raw CSI/OSC-8/BiDi/Unicode-Tag codepoints across text/JSON/TSV"
else
    ng "NGWT-09 escape/BiDi/Tag sanitization failed: $(cat "$T/ngwt09/validate.err")"
fi

# --- NGWT-10: adversarial CLI flags -> rc=2, empty stdout ---
check_reject_rc2 "NGWT-10 --cooldown-ms NaN rejected" --hooks --cooldown-ms NaN
check_reject_rc2 "NGWT-10 --cooldown-ms inf rejected" --hooks --cooldown-ms inf
check_reject_rc2 "NGWT-10 --cooldown-ms -inf rejected" --hooks --cooldown-ms -inf
check_reject_rc2 "NGWT-10 --out empty rejected" --hooks --out ""
check_reject_rc2 "NGWT-10 --suite-file empty rejected" --suite --suite-file ""
check_reject_rc2 "NGWT-10 trailing --seed without arg rejected" --hooks --seed

# --- NGWT-11: invalid YAML types/version/empty workloads/unknown needs -> rc=2, zero checks run ---
mkdir -p "$T/ngwt11"
cat >"$T/ngwt11/to-bool.yaml" <<EOF
version: 1
workloads:
  - id: WTB
    title: "bool timeout"
    quick: true
    needs: []
    timeout: true
    checks:
      - name: c
        cmd: "touch '$T/ngwt11/ran.marker'"
EOF
cat >"$T/ngwt11/to-str.yaml" <<EOF
version: 1
workloads:
  - id: WTS
    title: "str timeout"
    quick: true
    needs: []
    timeout: "10"
    checks:
      - name: c
        cmd: "touch '$T/ngwt11/ran.marker'"
EOF
cat >"$T/ngwt11/ver2.yaml" <<EOF
version: 2
workloads:
  - id: WV2
    title: "bad version"
    quick: true
    needs: []
    checks:
      - name: c
        cmd: "touch '$T/ngwt11/ran.marker'"
EOF
cat >"$T/ngwt11/empty-wl.yaml" <<'EOF'
version: 1
workloads:
EOF
cat >"$T/ngwt11/bad-needs.yaml" <<EOF
version: 1
workloads:
  - id: WBN
    title: "unknown needs"
    quick: true
    needs: [http:evil]
    checks:
      - name: c
        cmd: "touch '$T/ngwt11/ran.marker'"
EOF

check_reject_rc2 "NGWT-11 timeout: true rejected" --suite --quick --suite-file "$T/ngwt11/to-bool.yaml"
check_reject_rc2 "NGWT-11 timeout: \"10\" rejected" --suite --quick --suite-file "$T/ngwt11/to-str.yaml"
check_reject_rc2 "NGWT-11 version: 2 rejected" --suite --quick --suite-file "$T/ngwt11/ver2.yaml"
check_reject_rc2 "NGWT-11 empty workloads rejected" --suite --quick --suite-file "$T/ngwt11/empty-wl.yaml"
check_reject_rc2 "NGWT-11 needs: [http:evil] rejected" --suite --quick --suite-file "$T/ngwt11/bad-needs.yaml"
if [[ ! -e "$T/ngwt11/ran.marker" ]]; then
    ok "NGWT-11 zero checks executed across all invalid suite fixtures"
else
    ng "NGWT-11 invalid suite fixture executed a check!"
fi

# --- NGWT-12: timeout: 1 subshell grandchild sleep 30 -> rc=1, FAIL, rc==-9, TIMEOUT, reaped <=2s ---
mkdir -p "$T/ngwt12"
python3 -I -B - "$T/ngwt12/timeout.yaml" "$T/ngwt12/gc.pid" <<'PY'
import json, shlex, sys
out_p, pid_p = sys.argv[1:3]
inner = f'sleep 30 & pid=$!; printf "%s\\n" "$pid" > {shlex.quote(pid_p)}; wait'
cmd = "sh -c " + shlex.quote(inner)
yaml_text = (
    "version: 1\n"
    "workloads:\n"
    "  - id: WTO\n"
    '    title: "timeout grandchild reap"\n'
    "    quick: true\n"
    "    needs: []\n"
    "    timeout: 1\n"
    "    checks:\n"
    "      - name: hang-subshell\n"
    f"        cmd: {json.dumps(cmd)}\n"
)
with open(out_p, "w", encoding="utf-8") as f:
    f.write(yaml_text)
PY

timeout 20 "$BENCH" --suite --quick --suite-file "$T/ngwt12/timeout.yaml" --json >"$T/ngwt12/out.json" 2>"$T/ngwt12/out.err"
check "NGWT-12 timeout workload exits 1" 1 $?
RUNNER_JSON_FILES+=("$T/ngwt12/out.json")
if pyj_json "$T/ngwt12/out.json" '
w = d["suite"]["workloads"][0]
assert w["status"] == "FAIL", w
c = w["checks"][0]
assert c["status"] == "FAIL", c
assert c["rc"] == -9, c
assert c.get("output_tail", "").startswith("TIMEOUT"), c
assert c["seconds"] < 10.0, c
' 2>"$T/ngwt12/validate.err"; then
    ok "NGWT-12 check FAIL with rc==-9 and TIMEOUT prefix"
else
    ng "NGWT-12 timeout JSON assertion failed: $(cat "$T/ngwt12/validate.err")"
fi

if pyj '
import os, signal, sys, time
pid_file = sys.argv[1]
assert os.path.isfile(pid_file), f"grandchild pid file missing: {pid_file}"
with open(pid_file, encoding="utf-8") as f:
    gc_pid = int(f.read().strip())
deadline = time.monotonic() + 2.0
alive = True
while time.monotonic() < deadline:
    try:
        os.kill(gc_pid, 0)
    except ProcessLookupError:
        alive = False
        break
    time.sleep(0.05)
if alive:
    try:
        os.kill(gc_pid, signal.SIGKILL)
    except OSError:
        pass
    raise AssertionError(f"grandchild pid {gc_pid} survived >2s after timeout")
' "$T/ngwt12/gc.pid" 2>"$T/ngwt12/gc.err"; then
    ok "NGWT-12 grandchild sleep 30 reaped within 2s"
else
    ng "NGWT-12 grandchild reap check failed: $(cat "$T/ngwt12/gc.err")"
fi

# --- NGWT-13: --hooks --quick --interleave --seed 42 --json with stub bash (exit 42) ---
PATH="$T/badbin:$PATH" timeout 120 "$REAL_BASH" "$BENCH" --hooks --quick --interleave --seed 42 --json >"$T/ngwt13.json" 2>"$T/ngwt13.err"
check "NGWT-13 interleaved failing hook yields exit 1" 1 $?
RUNNER_JSON_FILES+=("$T/ngwt13.json")
if pyj_json "$T/ngwt13.json" '
assert d["provenance"]["interleave"] is True and d["provenance"]["seed"] == 42, d["provenance"]
assert d["hooks_meta"]["interleave"] is True and d["hooks_meta"]["seed"] == 42, d["hooks_meta"]
failed = [r for r in d["hooks"] if r["status"] == "FAIL"]
healthy = [r for r in d["hooks"] if r["status"] == "OK"]
assert len(failed) >= 7, failed
assert len(healthy) >= 2, healthy
for r in failed:
    assert 42 in r["exit_codes"], r
    assert "unexpected exit code 42" in r.get("reason", ""), r
    assert "p50_ms" not in r and "p95_ms" not in r and "p99_ms" not in r, r
for r in healthy:
    assert r["min_ms"] <= r["p50_ms"] <= r["p95_ms"] <= r["p99_ms"] <= r["max_ms"], r
    assert r["iqr_ms"] >= 0 and r["mad_ms"] >= 0 and r["outlier_count"] >= 0 and r["cv_pct"] >= 0, r
' 2>"$T/ngwt13.validate.err"; then
    ok "NGWT-13 interleaved fail-fast excludes failed hooks and preserves healthy monotonic quantiles"
else
    ng "NGWT-13 interleaved fail-fast validation failed: $(cat "$T/ngwt13.validate.err")"
fi

# --- NGWT-06: strict JSON validator self-test + all runner JSON outputs pass ---
if pyj '
import json, math, sys

MAX_LINE_BYTES = 1 << 20

def _reject_const(c):
    raise ValueError(f"non-RFC8259 constant: {c}")

def _no_dup_keys(pairs):
    out = {}
    for k, v in pairs:
        if k in out:
            raise ValueError(f"duplicate key: {k!r}")
        out[k] = v
    return out

def _check_finite(x):
    if isinstance(x, float) and not math.isfinite(x):
        raise ValueError(f"non-finite float: {x!r}")
    elif isinstance(x, dict):
        for v in x.values():
            _check_finite(v)
    elif isinstance(x, list):
        for v in x:
            _check_finite(v)

def strict_load_json(raw):
    if raw.startswith(b"\xef\xbb\xbf"):
        raise ValueError("UTF-8 BOM rejected")
    if b"\x00" in raw:
        raise ValueError("NUL byte rejected")
    obj = json.loads(raw.decode("utf-8"), parse_constant=_reject_const, object_pairs_hook=_no_dup_keys)
    _check_finite(obj)
    return obj

def strict_load_jsonl(raw):
    for idx, line in enumerate(raw.splitlines(), 1):
        if len(line) > MAX_LINE_BYTES:
            raise ValueError(f"line {idx} exceeds {MAX_LINE_BYTES} bytes")
        strict_load_json(line)

corrupt_cases = [
    ("NaN", b"{\"a\": NaN}"),
    ("Infinity", b"{\"a\": Infinity}"),
    ("-Infinity", b"{\"a\": -Infinity}"),
    ("dup-key", b"{\"p50_ms\": 1, \"p50_ms\": 999}"),
    ("nested-dup-key", b"{\"nested\": {\"k\": 1, \"k\": 2}}"),
    ("truncated", b"{\"a\": 1"),
    ("embedded-nul", b"{\"a\": 1}\x00"),
    ("utf8-bom", b"\xef\xbb\xbf{\"a\": 1}"),
]
for label, payload in corrupt_cases:
    try:
        strict_load_json(payload)
    except ValueError:
        pass
    else:
        raise AssertionError(f"strict validator failed to reject {label}")

try:
    strict_load_jsonl(b"{\"a\": \"" + b"x" * (1 << 20) + b"\"}\n")
except ValueError:
    pass
else:
    raise AssertionError("strict JSONL validator failed to reject >1 MiB line")

assert strict_load_json(b"{\"p50_ms\": 1.25, \"ok\": true}") == {"p50_ms": 1.25, "ok": True}

paths = sys.argv[1:]
assert len(paths) >= 8, f"expected >=8 runner JSON outputs, got {len(paths)}"
for p in paths:
    with open(p, "rb") as f:
        strict_load_json(f.read())
' "${RUNNER_JSON_FILES[@]}" 2>"$T/ngwt06.validate.err"; then
    ok "NGWT-06 strict JSON validator rejects all corrupt fixtures and validates all ${#RUNNER_JSON_FILES[@]} runner JSON outputs"
else
    ng "NGWT-06 strict JSON validation failed: $(cat "$T/ngwt06.validate.err")"
fi

# --- 8. 通常終了後の $T/tmp ゼロリーク & スコープド daemon 残存なし ---
check "zero scoped decide_daemon processes after normal runs" "0" "$(wait_scoped_daemons_gone 5.0)"
leftover_normal="$(count_dir_entries "$T/tmp")"
check "zero leftover temp entries in \$T/tmp after normal runs" "0" "$leftover_normal"

# --- 9 / NGWT-14. SIGTERM 中断時のクリーンアップ(rc=143 + daemon + $T/tmp ゼロリーク) ---
"$BENCH" --hooks --quick --cooldown-ms 50 >"$T/term.out" 2>"$T/term.err" &
bpid=$!
BG_PIDS+=("$bpid")
# daemon ソケット出現(または temp dir 出現)まで monotonic deadline で待機し SIGTERM 送信
saw_target="$(pyj '
import glob, os, sys, time
tmpd, pid = sys.argv[1], int(sys.argv[2])
deadline = time.monotonic() + 30.0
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
if [[ "$saw_target" == "daemon" || "$saw_target" == "dir" ]]; then
    ok "NGWT-14 SIGTERM interrupt caught active bench ($saw_target, rc=$term_rc)"
else
    ng "NGWT-14 SIGTERM interrupt did not observe active bench (saw=$saw_target, rc=$term_rc)"
fi
check "NGWT-14 SIGTERM exit code is 143 (128+SIGTERM)" 143 "$term_rc"
check "NGWT-14 zero scoped decide_daemon processes after SIGTERM" "0" "$(wait_scoped_daemons_gone 5.0)"
leftover_term="$(count_dir_entries "$T/tmp")"
check "NGWT-14 zero leftover temp entries in \$T/tmp after SIGTERM" "0" "$leftover_term"

# --- 10. git status --porcelain 不変 ---
if command -v git >/dev/null 2>&1 && git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git_status_after="$(git -C "$ROOT" status --porcelain 2>/dev/null || true)"
    check "git status --porcelain unchanged by bench runs" "$git_status_before" "$git_status_after"
fi

echo
if [[ $fail -eq 0 ]]; then echo "ALL PASS"; exit 0; fi
echo "FAIL: $fail"
exit 1
