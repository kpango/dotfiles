#!/usr/bin/env bash
# Deterministic gate: run the Pi extension unit test suite (bun test / bun run).
#
# Motivation: ~12 `agent/harnesses/pi/extensions/lib/*.test.ts` files import an
# extension entrypoint that depends on runtime-only packages (`typebox`,
# `@earendil-works/pi-tui`, `@earendil-works/pi-coding-agent`). Under a bare `bun test` these previously errored at
# module-load and silently never ran, so no deterministic gate covered the
# extension logic. `extensions/bunfig.toml` registers virtual-module stubs
# (`lib/test-preload.ts`) for `bun test`, and custom `bun run` scripts fall back
# to `--preload ./lib/test-preload.ts` only on module-load errors (never for
# `token0-budget.test.ts`, which asserts on real TypeBox parameter schemas).
#
# IMPORTANT (2026-09-07): the suite must be run **one file at a time**, NOT via a
# bare directory-mode `bun test`. Most test files use module-level assertions
# (a `check()` accumulator + `process.exit(1)` on failure) rather than bun's
# `test()` API. Files importing `bun:test` run directly under single-file `bun test`;
# custom-runner files run directly under `bun run` (avoiding redundant double spawns).
#
# Contract: exit 0 on all-pass OR when bun is unavailable (graceful skip, matching
# the other bun-dependent shared tests); exit 1 on any test failure, timeout, or
# module-load error. Deliberately NOT `set -e` to avoid a cascade abort inside the
# command-substitution used by harness_run_shared_test.
set -uo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -P "$SCRIPT_DIR/.." && pwd)"
EXT_DIR="$ROOT/harnesses/pi/extensions"

if ! command -v bun &>/dev/null; then
    echo "[SKIP] bun not found, Pi extension unit tests skipped"
    exit 0
fi

if [[ ! -d "$EXT_DIR" ]]; then
    echo "[FAIL] Pi extensions dir not found: $EXT_DIR"
    exit 1
fi

shopt -s nullglob
# hooks/pi/lib/*.test.ts: 書込ゲート(security-gate.ts)の ast_edit 等の検証(T17)。
# テストは hooks/pi/ 直下に置かない(install が hooks/pi/*.ts を拡張として配備するため)。
test_files=("$EXT_DIR"/lib/*.test.ts "$ROOT"/hooks/pi/lib/*.test.ts)
shopt -u nullglob
if [[ ${#test_files[@]} -eq 0 ]]; then
    echo "[FAIL] No Pi extension test files found under $EXT_DIR/lib"
    exit 1
fi

default_jobs=4
if command -v nproc &>/dev/null; then
    ncpu="$(nproc 2>/dev/null || echo 4)"
    if [[ "$ncpu" =~ ^[0-9]+$ ]] && [[ ${#ncpu} -le 4 ]]; then
        ncpu=$((10#$ncpu))
        if [[ "$ncpu" -ge 1 && "$ncpu" -lt 4 ]]; then
            default_jobs="$ncpu"
        fi
    fi
fi

jobs="${PI_EXT_TEST_JOBS:-}"
if [[ "$jobs" =~ ^[0-9]+$ ]]; then
    if [[ ${#jobs} -gt 4 ]]; then
        jobs=8
    else
        jobs=$((10#$jobs))
    fi
else
    jobs="$default_jobs"
fi
if [[ "$jobs" -lt 1 ]]; then
    jobs=1
elif [[ "$jobs" -gt 8 ]]; then
    jobs=8
fi

TIMEOUT_SECS="${PI_EXT_TEST_TIMEOUT_SECS:-60}"
if ! [[ "$TIMEOUT_SECS" =~ ^[0-9]+$ ]] || [[ ${#TIMEOUT_SECS} -gt 4 ]] || [[ "$TIMEOUT_SECS" -lt 5 ]]; then
    TIMEOUT_SECS=60
fi

TIMEOUT_PREFIX=()
if command -v timeout &>/dev/null; then
    if timeout --kill-after=5s 1 true &>/dev/null; then
        TIMEOUT_PREFIX=(timeout --kill-after=5s "$TIMEOUT_SECS")
    else
        TIMEOUT_PREFIX=(timeout "$TIMEOUT_SECS")
    fi
fi

if ! res_dir="$(mktemp -d)"; then
    echo "[FAIL] Failed to create temporary result directory"
    exit 1
fi

MAIN_PID="$$"
cleanup() {
    local rc="${1:-$?}"
    [[ "${BASHPID:-$MAIN_PID}" -eq "$MAIN_PID" ]] || return "$rc"
    trap - EXIT INT TERM
    local pids
    pids="$(jobs -pr 2>/dev/null || true)"
    if [[ -n "$pids" ]]; then
        kill $pids 2>/dev/null || true
        wait $pids 2>/dev/null || true
    fi
    rm -rf "${res_dir:-}"
    return "$rc"
}
trap 'cleanup $?' EXIT
trap 'cleanup 130; exit 130' INT
trap 'cleanup 143; exit 143' TERM

run_bun() {
    if [[ ${#TIMEOUT_PREFIX[@]} -gt 0 ]]; then
        (cd "$EXT_DIR" && "${TIMEOUT_PREFIX[@]}" "$@") 2>&1
    else
        (cd "$EXT_DIR" && "$@") 2>&1
    fi
}

run_one_test() {
    local f="$1"
    local res_file="$2"
    local log_file="$3"
    local out status rel base n

    rel="${f#"$EXT_DIR"/}"
    base="$(basename "$f")"

    # Route bun:test suites to `bun test` (with bunfig.toml preload) and
    # standalone scripts directly to `bun run`, eliminating redundant fallbacks.
    if grep -qE "from[[:space:]]+['\"]bun:test['\"]|require\(['\"]bun:test['\"]\)" "$f"; then
        out="$(run_bun bun test "$f")"
        status=$?
        if echo "$out" | grep -qE "Ran 0 tests"; then
            out="$(run_bun bun run "$f")"
            status=$?
        fi
    else
        out="$(run_bun bun run "$f")"
        status=$?
        # Fall back to --preload ONLY on module-load error, never on token0-budget.test.ts
        # (which needs real TypeBox schemas rather than deep-proxy stubs).
        if [[ "$base" != "token0-budget.test.ts" ]] && echo "$out" | grep -qE "Cannot find package|Cannot find module|Export named .* not found"; then
            out="$(run_bun bun run --preload ./lib/test-preload.ts "$f")"
            status=$?
        fi
    fi

    # Module-load errors: a runtime-only import escaped lib/test-preload.ts.
    if echo "$out" | grep -qE "Cannot find package|Cannot find module|Export named .* not found"; then
        printf '%s\n' "$out" > "$log_file"
        printf 'load_error\t%s\t0\n' "$rel" > "$res_file"
        return 0
    fi

    # Failure signal: non-zero exit (file called process.exit(1) or timed out) OR
    # an explicit "FAIL:" line / "N failed" (N>=1) summary.
    if [[ "$status" -ne 0 ]] || echo "$out" | grep -qE "^FAIL|[1-9][0-9]* failed"; then
        printf '%s\n' "$out" > "$log_file"
        printf 'fail\t%s\t0\n' "$rel" > "$res_file"
        return 0
    fi

    # Sum this file's self-reported count: module summaries use "<N> passed" or
    # "pass=<N>", bun's own summary uses "<N> pass". Any of them counts.
    n="$(echo "$out" | grep -oE "([0-9]+) pass(ed)?|pass=[0-9]+" | grep -oE "[0-9]+" | awk '{s+=$1} END{print s+0}')"
    printf 'ok\t%s\t%s\n' "$rel" "$n" > "$res_file"
}

# Partition out subagent-mesh.test.ts (wall-clock < 1.0ms / < 10.0ms latency benchmarks)
# and run it sequentially after the parallel worker pool drains to avoid CPU contention flakes.
parallel_indices=()
sequential_indices=()
for i in "${!test_files[@]}"; do
    if [[ "$(basename "${test_files[$i]}")" == "subagent-mesh.test.ts" ]]; then
        sequential_indices+=("$i")
    else
        parallel_indices+=("$i")
    fi
done

active=0
for i in "${parallel_indices[@]}"; do
    f="${test_files[$i]}"
    printf -v res_file "%s/%04d.res" "$res_dir" "$i"
    printf -v log_file "%s/%04d.log" "$res_dir" "$i"
    if [[ "$jobs" -le 1 ]]; then
        run_one_test "$f" "$res_file" "$log_file"
    else
        run_one_test "$f" "$res_file" "$log_file" &
        active=$((active + 1))
        if [[ "$active" -ge "$jobs" ]]; then
            wait -n || true
            active=$((active - 1))
        fi
    fi
done
wait

for i in "${sequential_indices[@]}"; do
    f="${test_files[$i]}"
    printf -v res_file "%s/%04d.res" "$res_dir" "$i"
    printf -v log_file "%s/%04d.log" "$res_dir" "$i"
    run_one_test "$f" "$res_file" "$log_file"
done

total_passed=0
nfiles=${#test_files[@]}
failed_files=()
failed_logs=()
load_error_files=()
load_error_logs=()

for i in "${!test_files[@]}"; do
    printf -v res_file "%s/%04d.res" "$res_dir" "$i"
    printf -v log_file "%s/%04d.log" "$res_dir" "$i"
    if [[ ! -s "$res_file" ]]; then
        f="${test_files[$i]}"
        failed_files+=("${f#"$EXT_DIR"/}")
        failed_logs+=("$log_file")
        continue
    fi
    IFS=$'\t' read -r kind rel count < "$res_file"
    case "$kind" in
        load_error)
            load_error_files+=("$rel")
            load_error_logs+=("$log_file")
            ;;
        fail)
            failed_files+=("$rel")
            failed_logs+=("$log_file")
            ;;
        ok)
            total_passed=$((total_passed + count))
            ;;
        *)
            failed_files+=("${rel:-${test_files[$i]#"$EXT_DIR"/}}")
            failed_logs+=("$log_file")
            ;;
    esac
done

if [[ ${#load_error_files[@]} -gt 0 ]]; then
    echo "[FAIL] Pi extension test module-load error(s) (a runtime-only import likely escaped lib/test-preload.ts):"
    for idx in "${!load_error_files[@]}"; do
        printf '  %s\n' "${load_error_files[$idx]}"
        lf="${load_error_logs[$idx]}"
        if [[ -s "$lf" ]]; then
            tail -n 40 "$lf" | sed 's/^/    /'
        fi
    done
    exit 1
fi

if [[ ${#failed_files[@]} -gt 0 ]]; then
    echo "[FAIL] Pi extension unit tests failed in ${#failed_files[@]} file(s):"
    for idx in "${!failed_files[@]}"; do
        printf '  %s\n' "${failed_files[$idx]}"
        lf="${failed_logs[$idx]}"
        if [[ -s "$lf" ]]; then
            tail -n 40 "$lf" | sed 's/^/    /'
        fi
    done
    exit 1
fi

if [ "$total_passed" -eq 0 ]; then
    echo "[FAIL] Pi extension unit tests executed no assertions (no runner reported a passing assertion count)"
    exit 1
fi

echo "[OK] Pi extension unit tests: ${total_passed} assertions passed across ${nfiles} files, 0 failed"
exit 0
