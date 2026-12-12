#!/usr/bin/env bash
# SSoT Multi-Harness Universal Comprehensive Test Suite
#
# 全 4 ハーネス (Claude, Pi, AGY, Hermes) の自己診断、
# ガードスクリプト、単体テスト、および SSoT 整合性をワンショットで検証する。
#
# usage:
#   agent/scripts/test-all-harnesses.sh [options]
# options:
#   --quick                  skip the 4 per-harness validate-harness.sh diagnostics
#   --jobs N, -j N           max concurrent suites (default: 1; conflict-aware locks enforced)
#   --fail-fast              stop launching new suites after the first failure (--max-fails 1)
#   --max-fails N            stop launching new suites after N failures (default: 0 = unlimited)
#   --filter REGEX           run only suites whose name matches ERE REGEX (repeatable)
#   --only NAME              run only suites whose exact name matches NAME (repeatable / CSV)
#   --list                   list matching suites and exit 0 without executing
#   --summary-json PATH      write structured JSON test summary atomically
#   --junit PATH             write JUnit XML test report atomically
#   -h, --help               show this help and exit 0
# env:
#   GITHUB_STEP_SUMMARY      if set, appends a Markdown summary table to this path
# exit: 0 = all executed suites passed, 1 = 1+ suites failed, 2 = CLI usage error
set -uo pipefail
export LC_NUMERIC=C

SCRIPT_DIR="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -P "$SCRIPT_DIR/../.." && pwd)"
REAL_HOME="$HOME"

usage() {
    cat <<'USAGE'
usage: agent/scripts/test-all-harnesses.sh [options]
  --quick                Skip the 4 per-harness validate-harness.sh diagnostics
  --jobs N, -j N         Max concurrent suites (default: 1)
  --fail-fast            Stop launching new suites on first failure
  --max-fails N          Stop launching new suites after N failures (default: unlimited)
  --filter REGEX         Include suites whose name matches ERE REGEX (repeatable)
  --only NAME            Include exact suite name (repeatable or comma-separated)
  --list                 List matching suites and exit 0
  --summary-json PATH    Write JSON summary report atomically
  --junit PATH           Write JUnit XML report atomically
  -h, --help             Show this help
USAGE
}

QUICK=0
JOBS=1
MAX_FAILS=0
LIST_ONLY=0
SUMMARY_JSON=""
JUNIT_XML=""
FILTERS=()
ONLY_NAMES=()

is_pos_int() {
    [[ "$1" =~ ^[1-9][0-9]*$ ]] && [[ ${#1} -le 6 ]]
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --quick)
            QUICK=1
            shift
            ;;
        --jobs|-j)
            if [[ $# -lt 2 ]] || ! is_pos_int "$2"; then
                echo "error: $1 requires a positive integer" >&2
                exit 2
            fi
            JOBS=$((10#$2))
            shift 2
            ;;
        --jobs=*)
            val="${1#*=}"
            if ! is_pos_int "$val"; then
                echo "error: --jobs requires a positive integer" >&2
                exit 2
            fi
            JOBS=$((10#$val))
            shift
            ;;
        --fail-fast)
            MAX_FAILS=1
            shift
            ;;
        --max-fails)
            if [[ $# -lt 2 ]] || ! is_pos_int "$2"; then
                echo "error: --max-fails requires a positive integer" >&2
                exit 2
            fi
            MAX_FAILS=$((10#$2))
            shift 2
            ;;
        --max-fails=*)
            val="${1#*=}"
            if ! is_pos_int "$val"; then
                echo "error: --max-fails requires a positive integer" >&2
                exit 2
            fi
            MAX_FAILS=$((10#$val))
            shift
            ;;
        --filter)
            if [[ $# -lt 2 || -z "$2" ]]; then
                echo "error: --filter requires a non-empty regex pattern" >&2
                exit 2
            fi
            FILTERS+=("$2")
            shift 2
            ;;
        --filter=*)
            val="${1#*=}"
            if [[ -z "$val" ]]; then
                echo "error: --filter requires a non-empty regex pattern" >&2
                exit 2
            fi
            FILTERS+=("$val")
            shift
            ;;
        --only)
            if [[ $# -lt 2 || -z "$2" ]]; then
                echo "error: --only requires a suite name" >&2
                exit 2
            fi
            IFS=',' read -r -a _parts <<< "$2"
            for _p in "${_parts[@]}"; do
                [[ -n "$_p" ]] && ONLY_NAMES+=("$_p")
            done
            shift 2
            ;;
        --only=*)
            val="${1#*=}"
            if [[ -z "$val" ]]; then
                echo "error: --only requires a suite name" >&2
                exit 2
            fi
            IFS=',' read -r -a _parts <<< "$val"
            for _p in "${_parts[@]}"; do
                [[ -n "$_p" ]] && ONLY_NAMES+=("$_p")
            done
            shift
            ;;
        --list)
            LIST_ONLY=1
            shift
            ;;
        --summary-json)
            if [[ $# -lt 2 || -z "$2" ]]; then
                echo "error: --summary-json requires a file path" >&2
                exit 2
            fi
            SUMMARY_JSON="$2"
            shift 2
            ;;
        --summary-json=*)
            SUMMARY_JSON="${1#*=}"
            if [[ -z "$SUMMARY_JSON" ]]; then
                echo "error: --summary-json requires a file path" >&2
                exit 2
            fi
            shift
            ;;
        --junit)
            if [[ $# -lt 2 || -z "$2" ]]; then
                echo "error: --junit requires a file path" >&2
                exit 2
            fi
            JUNIT_XML="$2"
            shift 2
            ;;
        --junit=*)
            JUNIT_XML="${1#*=}"
            if [[ -z "$JUNIT_XML" ]]; then
                echo "error: --junit requires a file path" >&2
                exit 2
            fi
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "error: unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

# ---------------------------------------------------------------------------
# Structured suite registry (zero eval; literal argv slices)
#
# Concurrency lock tags (enforced when --jobs > 1):
#   - daemon:    test-decide-daemon.sh, test-agent-bench.sh, run-agent-bench.sh --hooks --quick
#                (never run concurrently: global pgrep / decide_daemon socket conflicts)
#   - perf:      Agent Bench Suite, SoL-Pi, RLM, Harness2 (never run concurrently with each other)
#   - exclusive: Pi Extension Unit Tests (runs alone: subagent-mesh.test.ts has <1ms/<10ms latency checks)
#   - validate:  per-harness validate-harness.sh diagnostics (real HOME symlink checks)
# ---------------------------------------------------------------------------
SUITE_NAMES=()
SUITE_LOCKS=()
SUITE_QUICK=()
SUITE_REQUIRES=()
SUITE_CWD=()
SUITE_ISOLATE_HOME=()
SUITE_ENV=()
SUITE_ARG_START=()
SUITE_ARG_LEN=()
SUITE_ARGS=()

register_suite() {
    local name="$1" locks="$2" quick="$3" req="$4" cwd="$5" iso_home="$6" env_spec="$7"
    shift 7
    if [[ "${1:-}" != "--" ]]; then
        echo "internal error: register_suite missing '--' separator for $name" >&2
        exit 2
    fi
    shift
    local start="${#SUITE_ARGS[@]}"
    local len="$#"
    SUITE_NAMES+=("$name")
    SUITE_LOCKS+=("$locks")
    SUITE_QUICK+=("$quick")
    SUITE_REQUIRES+=("$req")
    SUITE_CWD+=("$cwd")
    SUITE_ISOLATE_HOME+=("$iso_home")
    SUITE_ENV+=("$env_spec")
    SUITE_ARG_START+=("$start")
    SUITE_ARG_LEN+=("$len")
    SUITE_ARGS+=("$@")
}

# 1. SSoT Symlink Wiring Verification (verifies real $HOME symlinks)
register_suite "SSoT Symlink Verification" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/sync-verify.sh"
# 2. Prompt Cache Prefix Alignment
register_suite "Prompt Cache Alignment" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/verify-cache-alignment.sh"
# 3. Model Routing & Fallback Resolution
register_suite "Model Routing & Tier Fallbacks" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-model-routing.sh"
# 3b. SSoT Model Catalog Daily Updater & Pareto Optimizer
register_suite "SSoT Model Catalog Updater" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-model-catalog-update.sh"
register_suite "Harness Model List Fetcher" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-fetch-harness-models.sh"
# 4. Swarm Meta & Harness Guard Tests
register_suite "Swarm Meta & Harness Guard" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-meta/scripts/test-harness-guard.sh"
# 5. Shared Security Rules Engine
register_suite "Security Rules Engine" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-security-rules.sh"
# 6. Vald Law Enforcer Engine
register_suite "Vald Law Rules Engine" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-vald-law-rules.sh"
# 7. Merged Directory Root Resolution
register_suite "Merged Directory Root Resolution" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-merged-dir-root-resolution.sh"
# 8. Pi Extensions & Hooks Unit Tests (isolated HOME for blackboard; exclusive lock for subagent-mesh timing)
register_suite "Pi Extension Unit Tests" "exclusive" 1 "bun" "" 1 "" -- bash "$ROOT/agent/scripts/test-pi-extensions.sh"
# 8b. Pi Runtime Smoke (offline merged-dir staging + config + Bun dynamic-import smoke; live RPC gated on pi)
register_suite "Pi Runtime Smoke" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-pi-runtime-smoke.sh"

register_suite "Semgrep Scan Wrapper" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-semgrep-scan.sh"
register_suite "Root Agent Instruction Files" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-root-agent-files.sh"
register_suite "Repo Hygiene & Root Prose Budget" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-repo-hygiene.sh"
# 9. Swarm Branch/Worktree Audit
register_suite "Swarm Branch/Worktree Audit" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-swarm-branch-worktree-audit.sh"
# 10. gen-tool-agents.sh / gen-tool-system.sh freshness + arg-validation regressions
register_suite "Gen Tool AGENTS/SYSTEM.md" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-gen-tool-md.sh"
# 11. Settings Common, Harness Parity, Write-Scope Parity, Catalog Health, Hook Session ID
register_suite "Settings Common Consistency" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-settings-common.sh"
register_suite "Harness Project and MCP Parity" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-harness-parity.sh"
register_suite "Write-Scope Parity" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-write-scope-parity.sh"
register_suite "Agent/Skill Catalog Health" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-catalog-health.sh"
register_suite "Hook Session ID Parity" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-hook-session-id.sh"
# 12. sync-verify linked-worktree / dir-modes / agent-memory-link
register_suite "Sync Verify Live Root" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-sync-verify-live-root.sh"
register_suite "Sync Verify Dir Modes" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-sync-verify-dir-modes.sh"
register_suite "Agent Memory Link" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-agent-memory-link.sh"
# 13. WA1-WA7: SoL-Pi / Sandbox / RLM / Harness2 / Host Cap / Hook jq / Decide Daemon / Hermes Cron / Bench
register_suite "SoL-Pi Unit Tests" "perf" 1 "bun" "$ROOT/agent/harnesses/pi/extensions" 1 "" -- \
    bun test lib/sol-pi.test.ts lib/continual-harness.test.ts lib/repl-context.test.ts lib/context-economy-pressure.test.ts
register_suite "Sandbox Precheck (gondolin/zshenv)" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-sandbox-precheck.sh"
register_suite "RLM Bounded Query" "perf" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-rlm-bounded.sh"
register_suite "Harness2 Offline Evolution" "perf" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-harness2-offline.sh"
register_suite "Pi Host Capability Conformance" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-host-capabilities.sh"
register_suite "Hook jq Consolidation" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-hook-jq-consolidation.sh"
register_suite "Decide Daemon" "daemon" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-decide-daemon.sh"
register_suite "Hermes Cron Installer" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-hermes-cron.sh"
register_suite "Agent Bench Suite Test" "daemon,perf" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-agent-bench.sh"
register_suite "Agent Bench Hooks (quick)" "daemon,perf" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/bench/run-agent-bench.sh" --hooks --quick
register_suite "Agent Bench Suite (quick)" "perf" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/bench/run-agent-bench.sh" --suite --quick
# 20. Individual Harness Diagnostics (skipped under --quick; HARNESS_SKIP_SHARED_TESTS=1 preserves parity)
register_suite "Pi Harness Diagnostic" "validate" 0 "" "" 0 "HARNESS_SKIP_SHARED_TESTS=1" -- bash "$ROOT/agent/harnesses/pi/validate-harness.sh"
register_suite "AGY Harness Diagnostic" "validate" 0 "" "" 0 "HARNESS_SKIP_SHARED_TESTS=1" -- bash "$ROOT/agent/harnesses/agy/validate-harness.sh"
register_suite "Claude Harness Diagnostic" "validate" 0 "" "" 0 "HARNESS_SKIP_SHARED_TESTS=1" -- bash "$ROOT/agent/harnesses/claude/validate-harness.sh"
register_suite "Hermes Harness Diagnostic" "validate" 0 "" "" 0 "HARNESS_SKIP_SHARED_TESTS=1" -- bash "$ROOT/agent/harnesses/hermes/validate-harness.sh"

suite_matches_selection() {
    local name="$1"
    if [[ ${#ONLY_NAMES[@]} -gt 0 ]]; then
        local matched=0 o
        for o in "${ONLY_NAMES[@]}"; do
            if [[ "$name" == "$o" ]]; then
                matched=1
                break
            fi
        done
        [[ "$matched" -eq 1 ]] || return 1
    fi
    if [[ ${#FILTERS[@]} -gt 0 ]]; then
        local matched=0 pat
        for pat in "${FILTERS[@]}"; do
            if [[ "$name" =~ $pat ]]; then
                matched=1
                break
            fi
        done
        [[ "$matched" -eq 1 ]] || return 1
    fi
    return 0
}

SELECTED_INDICES=()
for i in "${!SUITE_NAMES[@]}"; do
    if suite_matches_selection "${SUITE_NAMES[$i]}"; then
        SELECTED_INDICES+=("$i")
    fi
done

if [[ ${#SELECTED_INDICES[@]} -eq 0 ]]; then
    echo "error: no suites matched --filter/--only selection" >&2
    exit 2
fi

if [[ "$LIST_ONLY" -eq 1 ]]; then
    printf '%-4s %-7s %-14s %s\n' "IDX" "MODE" "LOCKS" "SUITE"
    for idx in "${SELECTED_INDICES[@]}"; do
        mode="quick"
        [[ "${SUITE_QUICK[$idx]}" -eq 0 ]] && mode="full"
        locks="${SUITE_LOCKS[$idx]:-none}"
        printf '%-4d %-7s %-14s %s\n' "$((idx + 1))" "$mode" "$locks" "${SUITE_NAMES[$idx]}"
    done
    echo "Total selected suites: ${#SELECTED_INDICES[@]}"
    exit 0
fi

# ---------------------------------------------------------------------------
# Timing & formatting helpers (EPOCHREALTIME)
# ---------------------------------------------------------------------------
now_epoch() {
    if [[ -n "${EPOCHREALTIME:-}" ]]; then
        printf '%s' "$EPOCHREALTIME"
    else
        date +%s.%3N
    fi
}

elapsed_ms() {
    local s="$1" e="$2"
    local s_sec="${s%.*}" s_frac="${s#*.}"
    local e_sec="${e%.*}" e_frac="${e#*.}"
    [[ "$s_frac" == "$s" ]] && s_frac="000"
    [[ "$e_frac" == "$e" ]] && e_frac="000"
    s_frac="${s_frac}000"
    e_frac="${e_frac}000"
    local s_ms=$(( 10#$s_sec * 1000 + 10#${s_frac:0:3} ))
    local e_ms=$(( 10#$e_sec * 1000 + 10#${e_frac:0:3} ))
    local diff=$(( e_ms - s_ms ))
    (( diff < 0 )) && diff=0
    printf '%d' "$diff"
}

format_ms() {
    local ms="$1"
    if [[ "$ms" -lt 1000 ]]; then
        printf '%dms' "$ms"
    else
        printf '%d.%02ds' "$((ms / 1000))" "$(((ms % 1000) / 10))"
    fi
}

# ---------------------------------------------------------------------------
# Workspace & signal-safe cleanup
# ---------------------------------------------------------------------------
WORK_DIR="$(mktemp -d)"
# Isolated HOME base for Bun test suites must NOT live under /tmp or /var/tmp
# because skill-synthesizer-core.ts scrubs /tmp/* before $HOME.
ISO_HOME_ROOT=""
for _cand in "${XDG_RUNTIME_DIR:-}" "${XDG_CACHE_HOME:-$REAL_HOME/.cache}"; do
    [[ -n "$_cand" ]] || continue
    case "$_cand" in
        /tmp|/tmp/*|/var/tmp|/var/tmp/*) continue ;;
    esac
    if mkdir -p "$_cand" 2>/dev/null && [[ -w "$_cand" ]]; then
        if ISO_HOME_ROOT="$(mktemp -d "$_cand/dotfiles-test-home.XXXXXX" 2>/dev/null)"; then
            break
        fi
    fi
done

MAIN_PID="$$"
RUNNING_PIDS=()
RUNNING_IDXS=()

cleanup() {
    local rc="${1:-$?}"
    [[ "${BASHPID:-$MAIN_PID}" -eq "$MAIN_PID" ]] || return "$rc"
    trap - EXIT INT TERM
    local p
    for p in "${RUNNING_PIDS[@]:-}"; do
        [[ -n "$p" ]] && kill "$p" 2>/dev/null || true
    done
    for p in "${RUNNING_PIDS[@]:-}"; do
        [[ -n "$p" ]] && wait "$p" 2>/dev/null || true
    done
    rm -rf -- "${WORK_DIR:-}"
    [[ -n "${ISO_HOME_ROOT:-}" ]] && rm -rf -- "$ISO_HOME_ROOT"
    return "$rc"
}
trap 'cleanup $?' EXIT
trap 'cleanup 130; exit 130' INT
trap 'cleanup 143; exit 143' TERM

# ---------------------------------------------------------------------------
# Signal restoration probe for --jobs > 1
# Per POSIX, non-interactive bash sets SIGINT/SIGQUIT to SIG_IGN for `&` jobs,
# and Python preserves SIG_IGN on startup. Reset both to SIG_DFL for workers.
# ---------------------------------------------------------------------------
ENV_HAS_DEFAULT_SIGNAL=0
if env --default-signal=INT --default-signal=QUIT true 2>/dev/null; then
    ENV_HAS_DEFAULT_SIGNAL=1
fi
SETSID_WAIT_OK=0
if command -v setsid &>/dev/null && setsid --wait true 2>/dev/null; then
    SETSID_WAIT_OK=1
fi

# ---------------------------------------------------------------------------
# Suite execution primitive (structured argv, optional isolated HOME, no eval)
# ---------------------------------------------------------------------------
exec_suite_body() {
    local idx="$1"
    local reset_sigs="${2:-0}"
    local start="${SUITE_ARG_START[$idx]}"
    local len="${SUITE_ARG_LEN[$idx]}"
    local cwd="${SUITE_CWD[$idx]}"
    local iso_home="${SUITE_ISOLATE_HOME[$idx]}"
    local env_spec="${SUITE_ENV[$idx]}"
    local argv=("${SUITE_ARGS[@]:$start:$len}")
    local env_args=()

    if [[ -n "$env_spec" ]]; then
        local kv
        IFS='|' read -r -a _kvs <<< "$env_spec"
        for kv in "${_kvs[@]}"; do
            [[ -n "$kv" ]] && env_args+=("$kv")
        done
    fi

    if [[ "$iso_home" -eq 1 && -n "$ISO_HOME_ROOT" ]]; then
        local iso_dir="$ISO_HOME_ROOT/home-$idx"
        mkdir -p "$iso_dir/.pi/agent" "$iso_dir/.config" "$iso_dir/.local/state" "$iso_dir/.cache"
        env_args+=(
            "HOME=$iso_dir"
            "XDG_CONFIG_HOME=$iso_dir/.config"
            "XDG_STATE_HOME=$iso_dir/.local/state"
            "XDG_CACHE_HOME=$iso_dir/.cache"
            "BUN_INSTALL=${BUN_INSTALL:-$REAL_HOME/.bun}"
        )
    fi

    (
        if [[ -n "$cwd" ]]; then
            cd "$cwd" || exit 1
        fi
        if [[ "$reset_sigs" -eq 1 ]]; then
            local prefix=()
            [[ "$SETSID_WAIT_OK" -eq 1 ]] && prefix=(setsid --wait)
            if [[ "$ENV_HAS_DEFAULT_SIGNAL" -eq 1 ]]; then
                exec "${prefix[@]}" env --default-signal=INT --default-signal=QUIT "${env_args[@]}" "${argv[@]}"
            else
                exec "${prefix[@]}" env "${env_args[@]}" python3 -I -B -c \
                    'import os, signal, sys; signal.signal(signal.SIGINT, signal.SIG_DFL); signal.signal(signal.SIGQUIT, signal.SIG_DFL); os.execvp(sys.argv[1], sys.argv[1:])' \
                    "${argv[@]}"
            fi
        elif [[ ${#env_args[@]} -gt 0 ]]; then
            exec env "${env_args[@]}" "${argv[@]}"
        else
            exec "${argv[@]}"
        fi
    )
}

run_suite_worker() {
    local idx="$1"
    local log_file="$WORK_DIR/suite-${idx}.log"
    local meta_file="$WORK_DIR/suite-${idx}.meta"
    local t0 t1 rc child_pid=""
    # shellcheck disable=SC2329
    worker_term() {
        if [[ -n "$child_pid" ]]; then
            if [[ "$SETSID_WAIT_OK" -eq 1 ]]; then
                kill -TERM -- "-$child_pid" 2>/dev/null || true
            fi
            kill -TERM "$child_pid" 2>/dev/null || true
            wait "$child_pid" 2>/dev/null || true
        fi
        exit 143
    }
    trap worker_term TERM INT
    t0="$(now_epoch)"
    exec_suite_body "$idx" 1 </dev/null >"$log_file" 2>&1 &
    child_pid=$!
    wait "$child_pid"
    rc=$?
    child_pid=""
    t1="$(now_epoch)"
    printf '%d\t%s\t%s\n' "$rc" "$t0" "$t1" >"$meta_file"
}

# ---------------------------------------------------------------------------
# Concurrency lock checking
# ---------------------------------------------------------------------------
locks_conflict() {
    local a="$1" b="$2"
    [[ -z "$a" || -z "$b" ]] && return 1
    if [[ "$a" == "exclusive" || "$b" == "exclusive" ]]; then
        return 0
    fi
    local ta tb
    IFS=',' read -r -a _la <<< "$a"
    IFS=',' read -r -a _lb <<< "$b"
    for ta in "${_la[@]}"; do
        for tb in "${_lb[@]}"; do
            [[ "$ta" == "$tb" ]] && return 0
        done
    done
    return 1
}

can_launch_suite() {
    local idx="$1"
    local cand_locks="${SUITE_LOCKS[$idx]}"
    local running_cnt="${#RUNNING_IDXS[@]}"
    [[ "$running_cnt" -ge "$JOBS" ]] && return 1
    if [[ "$cand_locks" == "exclusive" && "$running_cnt" -gt 0 ]]; then
        return 1
    fi
    local ridx rlocks
    for ridx in "${RUNNING_IDXS[@]:-}"; do
        [[ -z "$ridx" ]] && continue
        rlocks="${SUITE_LOCKS[$ridx]}"
        if [[ "$rlocks" == "exclusive" ]]; then
            return 1
        fi
        if locks_conflict "$cand_locks" "$rlocks"; then
            return 1
        fi
    done
    return 0
}

# ---------------------------------------------------------------------------
# Result state & deterministic ordered flushing
# ---------------------------------------------------------------------------
declare -A RES_STATUS=()
declare -A RES_RC=()
declare -A RES_MS=()
declare -A RES_REASON=()

TOTAL_PASS=0
TOTAL_FAIL=0
TOTAL_SKIP=0
FAILED_TESTS=()
SKIPPED_TESTS=()

NEXT_FLUSH_POS=0

flush_ready_outputs() {
    while [[ "$NEXT_FLUSH_POS" -lt "${#SELECTED_INDICES[@]}" ]]; do
        local idx="${SELECTED_INDICES[$NEXT_FLUSH_POS]}"
        local st="${RES_STATUS[$idx]:-}"
        [[ -n "$st" ]] || break

        local name="${SUITE_NAMES[$idx]}"
        local ms="${RES_MS[$idx]:-0}"
        local dur
        dur="$(format_ms "$ms")"
        local log_file="$WORK_DIR/suite-${idx}.log"

        echo
        echo "================================================================================"
        if [[ "$st" == "SKIP" ]]; then
            local reason="${RES_REASON[$idx]:-skipped}"
            echo "  SKIPPED: $name ($reason)"
            echo "================================================================================"
            echo ">>> SKIPPED: $name ($reason)"
        else
            echo "  RUNNING: $name"
            echo "================================================================================"
            if [[ -f "$log_file" ]]; then
                cat "$log_file"
            fi
            if [[ "$st" == "PASS" ]]; then
                echo ">>> SUCCESS: $name ($dur)"
            else
                echo ">>> FAILED: $name (exit ${RES_RC[$idx]:-1}, $dur)"
            fi
        fi

        NEXT_FLUSH_POS=$((NEXT_FLUSH_POS + 1))
    done
}

# ---------------------------------------------------------------------------
# Main execution
# ---------------------------------------------------------------------------
RUN_START_ISO="$(date -Iseconds)"
RUN_T0="$(now_epoch)"

echo "=== SSoT Multi-Harness Universal Test Suite ==="
echo "Root: $ROOT"
echo "Timestamp: $RUN_START_ISO"
echo "Options: quick=$QUICK jobs=$JOBS max_fails=$MAX_FAILS selected=${#SELECTED_INDICES[@]}"

# Pre-classify suites that must be skipped before launch (e.g. --quick or missing prerequisite binary).
PENDING_IDXS=()
for idx in "${SELECTED_INDICES[@]}"; do
    if [[ "$QUICK" -eq 1 && "${SUITE_QUICK[$idx]}" -eq 0 ]]; then
        RES_STATUS[$idx]="SKIP"
        RES_RC[$idx]=0
        RES_MS[$idx]=0
        RES_REASON[$idx]="--quick"
        TOTAL_SKIP=$((TOTAL_SKIP + 1))
        SKIPPED_TESTS+=("${SUITE_NAMES[$idx]} (--quick)")
        continue
    fi
    req="${SUITE_REQUIRES[$idx]}"
    if [[ -n "$req" ]] && ! command -v "$req" &>/dev/null; then
        RES_STATUS[$idx]="SKIP"
        RES_RC[$idx]=0
        RES_MS[$idx]=0
        RES_REASON[$idx]="missing $req"
        TOTAL_SKIP=$((TOTAL_SKIP + 1))
        SKIPPED_TESTS+=("${SUITE_NAMES[$idx]} (missing $req)")
        continue
    fi
    PENDING_IDXS+=("$idx")
done

if [[ "$JOBS" -eq 1 ]]; then
    # Sequential path (default): streams output live while still recording logs & durations.
    for idx in "${SELECTED_INDICES[@]}"; do
        if [[ "${RES_STATUS[$idx]:-}" == "SKIP" ]]; then
            flush_ready_outputs
            continue
        fi
        if [[ "$MAX_FAILS" -gt 0 && "$TOTAL_FAIL" -ge "$MAX_FAILS" ]]; then
            RES_STATUS[$idx]="SKIP"
            RES_RC[$idx]=0
            RES_MS[$idx]=0
            RES_REASON[$idx]="max-fails ($MAX_FAILS) reached"
            TOTAL_SKIP=$((TOTAL_SKIP + 1))
            SKIPPED_TESTS+=("${SUITE_NAMES[$idx]} (max-fails)")
            flush_ready_outputs
            continue
        fi

        name="${SUITE_NAMES[$idx]}"
        log_file="$WORK_DIR/suite-${idx}.log"
        echo
        echo "================================================================================"
        echo "  RUNNING: $name"
        echo "================================================================================"
        t0="$(now_epoch)"
        exec_suite_body "$idx" 2>&1 | tee "$log_file"
        rc="${PIPESTATUS[0]}"
        t1="$(now_epoch)"
        ms="$(elapsed_ms "$t0" "$t1")"
        dur="$(format_ms "$ms")"
        RES_RC[$idx]="$rc"
        RES_MS[$idx]="$ms"
        if [[ "$rc" -eq 0 ]]; then
            RES_STATUS[$idx]="PASS"
            TOTAL_PASS=$((TOTAL_PASS + 1))
            echo ">>> SUCCESS: $name ($dur)"
        else
            RES_STATUS[$idx]="FAIL"
            TOTAL_FAIL=$((TOTAL_FAIL + 1))
            FAILED_TESTS+=("$name")
            echo ">>> FAILED: $name (exit $rc, $dur)"
        fi
        NEXT_FLUSH_POS=$((NEXT_FLUSH_POS + 1))
    done
else
    # Conflict-aware parallel path with deterministic ordered output flushing.
    reap_finished() {
        local new_pids=() new_idxs=()
        local k pid ridx rc t0 t1 ms
        for k in "${!RUNNING_PIDS[@]}"; do
            pid="${RUNNING_PIDS[$k]}"
            ridx="${RUNNING_IDXS[$k]}"
            if kill -0 "$pid" 2>/dev/null; then
                new_pids+=("$pid")
                new_idxs+=("$ridx")
            else
                wait "$pid" 2>/dev/null || true
                if [[ -s "$WORK_DIR/suite-${ridx}.meta" ]]; then
                    IFS=$'\t' read -r rc t0 t1 < "$WORK_DIR/suite-${ridx}.meta"
                    ms="$(elapsed_ms "$t0" "$t1")"
                else
                    rc=1
                    ms=0
                fi
                RES_RC[$ridx]="$rc"
                RES_MS[$ridx]="$ms"
                if [[ "$rc" -eq 0 ]]; then
                    RES_STATUS[$ridx]="PASS"
                    TOTAL_PASS=$((TOTAL_PASS + 1))
                else
                    RES_STATUS[$ridx]="FAIL"
                    TOTAL_FAIL=$((TOTAL_FAIL + 1))
                    FAILED_TESTS+=("${SUITE_NAMES[$ridx]}")
                fi
            fi
        done
        RUNNING_PIDS=("${new_pids[@]}")
        RUNNING_IDXS=("${new_idxs[@]}")
    }

    flush_ready_outputs

    while [[ ${#PENDING_IDXS[@]} -gt 0 || ${#RUNNING_PIDS[@]} -gt 0 ]]; do
        # If max-fails reached, mark all remaining pending suites as SKIP and stop launching.
        if [[ "$MAX_FAILS" -gt 0 && "$TOTAL_FAIL" -ge "$MAX_FAILS" && ${#PENDING_IDXS[@]} -gt 0 ]]; then
            for pidx in "${PENDING_IDXS[@]}"; do
                RES_STATUS[$pidx]="SKIP"
                RES_RC[$pidx]=0
                RES_MS[$pidx]=0
                RES_REASON[$pidx]="max-fails ($MAX_FAILS) reached"
                TOTAL_SKIP=$((TOTAL_SKIP + 1))
                SKIPPED_TESTS+=("${SUITE_NAMES[$pidx]} (max-fails)")
            done
            PENDING_IDXS=()
        fi

        # Launch any eligible pending suites in registration order.
        if [[ ${#PENDING_IDXS[@]} -gt 0 ]]; then
            still_pending=()
            for pidx in "${PENDING_IDXS[@]}"; do
                if can_launch_suite "$pidx"; then
                    run_suite_worker "$pidx" &
                    RUNNING_PIDS+=("$!")
                    RUNNING_IDXS+=("$pidx")
                else
                    still_pending+=("$pidx")
                fi
            done
            PENDING_IDXS=("${still_pending[@]}")
        fi

        if [[ ${#RUNNING_PIDS[@]} -gt 0 ]]; then
            wait -n 2>/dev/null || true
            reap_finished
            flush_ready_outputs
        fi
    done

    flush_ready_outputs
fi

RUN_T1="$(now_epoch)"
TOTAL_MS="$(elapsed_ms "$RUN_T0" "$RUN_T1")"
TOTAL_DUR="$(format_ms "$TOTAL_MS")"

# ---------------------------------------------------------------------------
# Optional structured reports (--summary-json, --junit, $GITHUB_STEP_SUMMARY)
# ---------------------------------------------------------------------------
RESULTS_TSV="$WORK_DIR/results.tsv"
: >"$RESULTS_TSV"
for idx in "${SELECTED_INDICES[@]}"; do
    printf '%d\t%s\t%s\t%d\t%d\t%s\t%s\t%s\n' \
        "$idx" \
        "${SUITE_NAMES[$idx]}" \
        "${RES_STATUS[$idx]:-SKIP}" \
        "${RES_RC[$idx]:-0}" \
        "${RES_MS[$idx]:-0}" \
        "${SUITE_LOCKS[$idx]:-none}" \
        "${RES_REASON[$idx]:-}" \
        "$WORK_DIR/suite-${idx}.log" \
        >>"$RESULTS_TSV"
done

if [[ -n "$SUMMARY_JSON" || -n "$JUNIT_XML" || -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    python3 - "$RESULTS_TSV" "$SUMMARY_JSON" "$JUNIT_XML" "${GITHUB_STEP_SUMMARY:-}" \
        "$RUN_START_ISO" "$ROOT" "$QUICK" "$JOBS" "$TOTAL_PASS" "$TOTAL_FAIL" "$TOTAL_SKIP" "$TOTAL_MS" <<'PY'
import json
import os
import sys
import xml.etree.ElementTree as ET

(
    tsv_path,
    json_path,
    junit_path,
    gh_summary_path,
    timestamp,
    root,
    quick,
    jobs,
    total_pass,
    total_fail,
    total_skip,
    total_ms,
) = sys.argv[1:13]

suites = []
with open(tsv_path, encoding="utf-8") as fh:
    for line in fh:
        parts = line.rstrip("\n").split("\t")
        if len(parts) < 8:
            continue
        idx, name, status, rc, ms, locks, reason, log_path = parts[:8]
        suites.append(
            {
                "index": int(idx) + 1,
                "name": name,
                "status": status,
                "exit_code": int(rc),
                "duration_ms": int(ms),
                "locks": locks,
                "skip_reason": reason,
                "log_path": log_path,
            }
        )

def atomic_write(dest: str, content: str) -> None:
    parent = os.path.dirname(os.path.abspath(dest))
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = f"{dest}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as out:
        out.write(content)
    os.replace(tmp, dest)

if json_path:
    payload = {
        "timestamp": timestamp,
        "root": root,
        "quick": quick == "1",
        "jobs": int(jobs),
        "total": len(suites),
        "passed": int(total_pass),
        "failed": int(total_fail),
        "skipped": int(total_skip),
        "duration_ms": int(total_ms),
        "suites": [{k: v for k, v in s.items() if k != "log_path"} for s in suites],
    }
    atomic_write(json_path, json.dumps(payload, indent=2) + "\n")

if junit_path:
    ts = ET.Element(
        "testsuite",
        {
            "name": "test-all-harnesses",
            "tests": str(len(suites)),
            "failures": str(total_fail),
            "skipped": str(total_skip),
            "time": f"{int(total_ms) / 1000.0:.3f}",
            "timestamp": timestamp,
        },
    )
    for s in suites:
        tc = ET.SubElement(
            ts,
            "testcase",
            {
                "classname": "multi-harness",
                "name": s["name"],
                "time": f"{s['duration_ms'] / 1000.0:.3f}",
            },
        )
        if s["status"] == "SKIP":
            sk = ET.SubElement(tc, "skipped")
            if s["skip_reason"]:
                sk.set("message", s["skip_reason"])
        elif s["status"] == "FAIL":
            fail_el = ET.SubElement(tc, "failure", {"message": f"exit code {s['exit_code']}"})
            if os.path.isfile(s["log_path"]):
                with open(s["log_path"], encoding="utf-8", errors="replace") as lf:
                    lines = lf.readlines()
                fail_el.text = "".join(lines[-80:])
    root_el = ET.Element("testsuites")
    root_el.append(ts)
    xml_bytes = ET.tostring(root_el, encoding="unicode", xml_declaration=True)
    atomic_write(junit_path, xml_bytes + "\n")

if gh_summary_path:
    lines = [
        "### Multi-Harness Test Summary",
        "",
        f"- **Pass**: {total_pass} | **Fail**: {total_fail} | **Skip**: {total_skip} | **Duration**: {int(total_ms) / 1000.0:.2f}s (jobs={jobs}, quick={quick})",
        "",
        "| Suite | Status | Duration | Notes |",
        "| --- | --- | ---: | --- |",
    ]
    for s in suites:
        dur = f"{s['duration_ms']}ms" if s["duration_ms"] < 1000 else f"{s['duration_ms'] / 1000.0:.2f}s"
        note = s["skip_reason"] if s["status"] == "SKIP" else (f"exit {s['exit_code']}" if s["status"] == "FAIL" else "")
        lines.append(f"| {s['name']} | {s['status']} | {dur} | {note} |")
    lines.append("")
    with open(gh_summary_path, "a", encoding="utf-8") as ghf:
        ghf.write("\n".join(lines))
PY
fi

# ---------------------------------------------------------------------------
# Final human-readable summary
# ---------------------------------------------------------------------------
echo
echo "================================================================================"
echo "  TEST SUMMARY"
echo "================================================================================"
echo "Total Suites Passed:  $TOTAL_PASS"
echo "Total Suites Failed:  $TOTAL_FAIL"
echo "Total Suites Skipped: $TOTAL_SKIP"
echo "Total Duration:       $TOTAL_DUR"

if [[ "$TOTAL_SKIP" -gt 0 ]]; then
    echo
    echo "Skipped Suites:"
    for skipped in "${SKIPPED_TESTS[@]}"; do
        echo "  - $skipped"
    done
fi

if [[ "$TOTAL_FAIL" -gt 0 ]]; then
    echo
    echo "Failed Suites:"
    for failed in "${FAILED_TESTS[@]}"; do
        echo "  - $failed"
    done
    exit 1
fi

echo
echo ">>> ALL MULTI-HARNESS SUITES OPERATIONAL AND VERIFIED <<<"
exit 0
