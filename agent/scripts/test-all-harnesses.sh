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
#   --strict                 treat runtime skips & missing prereqs as failures; fail if 0 passed
#   --summary-json PATH      write structured JSON test summary atomically
#   --junit PATH             write JUnit XML test report atomically
#   -h, --help               show this help and exit 0
# env:
#   HARNESS_STRICT=1         same as --strict
#   GITHUB_STEP_SUMMARY      if set, appends a Markdown summary table to this path
# exit: 0 = all executed suites passed, 1 = 1+ suites failed (or report/strict failure), 2 = CLI usage error
set -uo pipefail
export LC_NUMERIC=C

SCRIPT_DIR="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -P "$SCRIPT_DIR/../.." && pwd)"
REAL_HOME="$HOME"
CALLER_SET_SKIP_SHARED=0
[[ -n "${HARNESS_SKIP_SHARED_TESTS+x}" ]] && CALLER_SET_SKIP_SHARED=1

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
  --strict               Fail on runtime skips (exit 77), missing prereqs, or 0 passing suites
  --summary-json PATH    Write JSON summary report atomically
  --junit PATH           Write JUnit XML report atomically
  -h, --help             Show this help
USAGE
}

QUICK=0
JOBS=1
MAX_FAILS=0
LIST_ONLY=0
STRICT=0
[[ "${HARNESS_STRICT:-0}" == "1" ]] && STRICT=1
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
        --strict)
            STRICT=1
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
# 4. Swarm Skill Regression Suites (all 14 suites from verify.sh)
register_suite "Swarm Common Helpers" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/_swarm-common/test-common.sh"
register_suite "Swarm Implement Fable Guard" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-implement/scripts/test-fable-guard.sh"
register_suite "Swarm Implement Fable Gate" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-implement/scripts/test-fable-gate.sh"
register_suite "Swarm Implement Parallel Gate" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-implement/scripts/test-parallel-gate.sh"
register_suite "Swarm Implement Stats Record" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-implement/scripts/test-stats-record.sh"
register_suite "Swarm Implement Write-Scope Gate" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-implement/scripts/test-write-scope-gate.sh"
register_suite "Swarm Loop Nesting Guards" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-loop/scripts/test-nesting-guards.sh"
register_suite "Swarm Loop Status" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-loop/scripts/test-loop-status.sh"
register_suite "Swarm Loop Self-Improve Register" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-loop/scripts/test-self-improve-register.sh"
register_suite "Swarm Graph Compile" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-graph/scripts/test-graph-compile.sh"
register_suite "Swarm Meta & Harness Guard" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-meta/scripts/test-harness-guard.sh"
register_suite "Swarm Meta Record Retention" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-meta/scripts/test-harness-record-retention.sh"
register_suite "Swarm Meta Select Regression" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-meta/scripts/test-harness-select-regression.sh"
register_suite "Swarm Relay Protocol" "" 1 "" "" 0 "" -- bash "$ROOT/agent/skills/swarm-relay/scripts/test-relay-protocol.sh"
# 5. Shared Security Rules Engine
register_suite "Security Rules Engine" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-security-rules.sh"
# 6. Vald Law Enforcer Engine
register_suite "Vald Law Rules Engine" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-vald-law-rules.sh"
# 7. Merged Directory Root Resolution
register_suite "Merged Directory Root Resolution" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-merged-dir-root-resolution.sh"
# 7b. Zsh Helper Optimizations (chword/zcache_eval/valdup NUL/skill-stats metadata)
register_suite "Zsh Helper Optimizations" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-zsh-helpers.sh"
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
register_suite "Pi Host Capability Conformance" "" 1 "" "" 0 "HARNESS_EXIT_77_ON_SKIP=1" -- bash "$ROOT/agent/scripts/test-host-capabilities.sh"
register_suite "Hook jq Consolidation" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-hook-jq-consolidation.sh"
register_suite "Decide Daemon" "daemon" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-decide-daemon.sh"
register_suite "Hermes Cron Installer" "" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-hermes-cron.sh"
register_suite "Agent Bench Suite Test" "daemon,perf" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/test-agent-bench.sh"
register_suite "Agent Bench Hooks (quick)" "daemon,perf" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/bench/run-agent-bench.sh" --hooks --quick
register_suite "Agent Bench Suite (quick)" "perf" 1 "" "" 0 "" -- bash "$ROOT/agent/scripts/bench/run-agent-bench.sh" --suite --quick
# 20. Individual Harness Diagnostics (skipped under --quick; HARNESS_SKIP_SHARED_TESTS=1 injected conditionally below)
register_suite "Pi Harness Diagnostic" "validate" 0 "" "" 0 "" -- bash "$ROOT/agent/harnesses/pi/validate-harness.sh"
register_suite "AGY Harness Diagnostic" "validate" 0 "" "" 0 "" -- bash "$ROOT/agent/harnesses/agy/validate-harness.sh"
register_suite "Claude Harness Diagnostic" "validate" 0 "" "" 0 "" -- bash "$ROOT/agent/harnesses/claude/validate-harness.sh"
register_suite "Hermes Harness Diagnostic" "validate" 0 "" "" 0 "" -- bash "$ROOT/agent/harnesses/hermes/validate-harness.sh"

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
    listed_count=0
    for idx in "${SELECTED_INDICES[@]}"; do
        if [[ "$QUICK" -eq 1 && "${SUITE_QUICK[$idx]}" -eq 0 ]]; then
            continue
        fi
        mode="quick"
        [[ "${SUITE_QUICK[$idx]}" -eq 0 ]] && mode="full"
        locks="${SUITE_LOCKS[$idx]:-none}"
        printf '%-4d %-7s %-14s %s\n' "$((idx + 1))" "$mode" "$locks" "${SUITE_NAMES[$idx]}"
        listed_count=$((listed_count + 1))
    done
    echo "Total selected suites: $listed_count"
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
WORK_DIR="$(mktemp -d)" || exit 1
# Isolated HOME base for Bun test suites must NOT live under /tmp or /var/tmp
# because skill-synthesizer-core.ts scrubs /tmp/* before $HOME.
ISO_HOME_ROOT=""
for _cand in \
    "${XDG_RUNTIME_DIR:-}" \
    "${XDG_CACHE_HOME:-}" \
    "$REAL_HOME/.cache" \
    "${XDG_STATE_HOME:-}" \
    "$REAL_HOME/.local/state" \
    "/dev/shm"; do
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

# shellcheck disable=SC2329
cleanup() {
    local rc="${1:-$?}"
    [[ "${BASHPID:-$MAIN_PID}" -eq "$MAIN_PID" ]] || return "$rc"
    trap - EXIT HUP INT QUIT TERM
    local p alive_pids=() still=() ticks=0
    if (( ${#RUNNING_PIDS[@]} > 0 )); then
        for p in "${RUNNING_PIDS[@]}"; do
            [[ -n "$p" ]] || continue
            if kill -0 "$p" 2>/dev/null; then
                kill -TERM "$p" 2>/dev/null || true
                alive_pids+=("$p")
            fi
        done
        if (( ${#alive_pids[@]} > 0 )); then
            while (( ticks < 20 )); do
                still=()
                for p in "${alive_pids[@]}"; do
                    if kill -0 "$p" 2>/dev/null; then
                        still+=("$p")
                    fi
                done
                alive_pids=("${still[@]}")
                (( ${#alive_pids[@]} == 0 )) && break
                sleep 0.1
                ticks=$((ticks + 1))
            done
            for p in "${alive_pids[@]}"; do
                kill -KILL "$p" 2>/dev/null || true
            done
        fi
        for p in "${RUNNING_PIDS[@]}"; do
            [[ -n "$p" ]] && wait "$p" 2>/dev/null || true
        done
    fi
    if [[ -n "${WORK_DIR:-}" && "$WORK_DIR" != "/" && "$WORK_DIR" != "$ROOT" && "$WORK_DIR" != "$REAL_HOME" ]]; then
        rm -rf -- "$WORK_DIR"
    fi
    if [[ -n "${ISO_HOME_ROOT:-}" && "$ISO_HOME_ROOT" != "/" && "$ISO_HOME_ROOT" != "$ROOT" && "$ISO_HOME_ROOT" != "$REAL_HOME" ]]; then
        rm -rf -- "$ISO_HOME_ROOT"
    fi
    return "$rc"
}
trap 'cleanup $?' EXIT
trap 'cleanup 129; exit 129' HUP
trap 'cleanup 130; exit 130' INT
trap 'cleanup 131; exit 131' QUIT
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

    if [[ "$STRICT" -eq 1 ]]; then
        env_args+=(
            "HARNESS_STRICT=1"
            "PI_RUNTIME_SMOKE_REQUIRE_PI=1"
        )
    fi

    if [[ "$iso_home" -eq 1 ]]; then
        if [[ -z "${ISO_HOME_ROOT:-}" ]]; then
            echo "error: ISO_HOME_ROOT unavailable; refusing to pollute real HOME for suite '${SUITE_NAMES[$idx]}'" >&2
            return 1
        fi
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
        trap - HUP INT QUIT TERM
        if [[ -n "$child_pid" ]]; then
            if [[ "$SETSID_WAIT_OK" -eq 1 ]]; then
                kill -TERM -- "-$child_pid" 2>/dev/null || true
            fi
            kill -TERM "$child_pid" 2>/dev/null || true
            local ticks=0
            while (( ticks < 15 )) && kill -0 "$child_pid" 2>/dev/null; do
                sleep 0.1
                ticks=$((ticks + 1))
            done
            if kill -0 "$child_pid" 2>/dev/null; then
                if [[ "$SETSID_WAIT_OK" -eq 1 ]]; then
                    kill -KILL -- "-$child_pid" 2>/dev/null || true
                fi
                kill -KILL "$child_pid" 2>/dev/null || true
            fi
            wait "$child_pid" 2>/dev/null || true
        fi
        exit 143
    }
    trap worker_term HUP INT QUIT TERM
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
            if [[ -s "$log_file" ]]; then
                echo "  RUNNING: $name"
                echo "================================================================================"
                cat "$log_file"
                echo ">>> SKIPPED: $name ($reason, $dur)"
            else
                echo "  SKIPPED: $name ($reason)"
                echo "================================================================================"
                echo ">>> SKIPPED: $name ($reason)"
            fi
        else
            echo "  RUNNING: $name"
            echo "================================================================================"
            if [[ -f "$log_file" ]]; then
                cat "$log_file"
            elif [[ -n "${RES_REASON[$idx]:-}" ]]; then
                echo "error: ${RES_REASON[$idx]}"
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

record_suite_result() {
    local idx="$1" rc="$2" ms="$3"
    local name="${SUITE_NAMES[$idx]}"
    RES_RC[$idx]="$rc"
    RES_MS[$idx]="$ms"
    if [[ "$rc" -eq 0 ]]; then
        RES_STATUS[$idx]="PASS"
        TOTAL_PASS=$((TOTAL_PASS + 1))
    elif [[ "$rc" -eq 77 ]]; then
        if [[ "$STRICT" -eq 1 ]]; then
            RES_STATUS[$idx]="FAIL"
            RES_REASON[$idx]="skipped in strict mode (exit 77)"
            TOTAL_FAIL=$((TOTAL_FAIL + 1))
            FAILED_TESTS+=("$name (strict: exit 77)")
        else
            RES_STATUS[$idx]="SKIP"
            RES_REASON[$idx]="runtime skip (exit 77)"
            TOTAL_SKIP=$((TOTAL_SKIP + 1))
            SKIPPED_TESTS+=("$name (runtime skip)")
        fi
    else
        RES_STATUS[$idx]="FAIL"
        TOTAL_FAIL=$((TOTAL_FAIL + 1))
        FAILED_TESTS+=("$name")
    fi
}

# ---------------------------------------------------------------------------
# Main execution
# ---------------------------------------------------------------------------
RUN_START_ISO="$(date -Iseconds)"
RUN_T0="$(now_epoch)"

echo "=== SSoT Multi-Harness Universal Test Suite ==="
echo "Root: $ROOT"
echo "Timestamp: $RUN_START_ISO"
echo "Options: quick=$QUICK jobs=$JOBS max_fails=$MAX_FAILS strict=$STRICT selected=${#SELECTED_INDICES[@]}"

# Pre-classify suites that must be skipped (or failed under --strict) before launch.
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
        if [[ "$STRICT" -eq 1 ]]; then
            RES_STATUS[$idx]="FAIL"
            RES_RC[$idx]=127
            RES_MS[$idx]=0
            RES_REASON[$idx]="missing $req (strict)"
            TOTAL_FAIL=$((TOTAL_FAIL + 1))
            FAILED_TESTS+=("${SUITE_NAMES[$idx]} (missing $req)")
        else
            RES_STATUS[$idx]="SKIP"
            RES_RC[$idx]=0
            RES_MS[$idx]=0
            RES_REASON[$idx]="missing $req"
            TOTAL_SKIP=$((TOTAL_SKIP + 1))
            SKIPPED_TESTS+=("${SUITE_NAMES[$idx]} (missing $req)")
        fi
        continue
    fi
    PENDING_IDXS+=("$idx")
done

# Fail closed if isolated HOME root could not be created and any pending suite needs isolation.
if [[ -z "$ISO_HOME_ROOT" && ${#PENDING_IDXS[@]} -gt 0 ]]; then
    for idx in "${PENDING_IDXS[@]}"; do
        if [[ "${SUITE_ISOLATE_HOME[$idx]}" -eq 1 ]]; then
            echo "error: failed to create isolated HOME root (checked XDG_RUNTIME_DIR, XDG_CACHE_HOME, \$HOME/.cache, XDG_STATE_HOME, \$HOME/.local/state, /dev/shm); refusing to pollute real HOME for suite '${SUITE_NAMES[$idx]}'" >&2
            exit 1
        fi
    done
fi

# Conditionally inject HARNESS_SKIP_SHARED_TESTS=1 into validate-harness.sh diagnostics
# ONLY when all corresponding shared suites are actually selected to run in this invocation,
# unless the caller explicitly exported HARNESS_SKIP_SHARED_TESTS.
if [[ "$CALLER_SET_SKIP_SHARED" -eq 0 && ${#PENDING_IDXS[@]} -gt 0 ]]; then
    declare -A PENDING_NAME_SET=()
    for idx in "${PENDING_IDXS[@]}"; do
        PENDING_NAME_SET["${SUITE_NAMES[$idx]}"]=1
    done
    common_shared_selected=1
    for _sname in \
        "Security Rules Engine" \
        "Write-Scope Parity" \
        "Vald Law Rules Engine" \
        "Merged Directory Root Resolution" \
        "Agent/Skill Catalog Health"; do
        if [[ -z "${PENDING_NAME_SET[$_sname]:-}" ]]; then
            common_shared_selected=0
            break
        fi
    done
    pi_shared_selected="$common_shared_selected"
    if [[ "$pi_shared_selected" -eq 1 ]]; then
        for _sname in \
            "SSoT Model Catalog Updater" \
            "Prompt Cache Alignment" \
            "Pi Extension Unit Tests"; do
            if [[ -z "${PENDING_NAME_SET[$_sname]:-}" ]]; then
                pi_shared_selected=0
                break
            fi
        done
    fi
    for idx in "${PENDING_IDXS[@]}"; do
        case "${SUITE_NAMES[$idx]}" in
            "Pi Harness Diagnostic")
                if [[ "$pi_shared_selected" -eq 1 ]]; then
                    SUITE_ENV[idx]="${SUITE_ENV[$idx]:+${SUITE_ENV[$idx]}|}HARNESS_SKIP_SHARED_TESTS=1"
                fi
                ;;
            "AGY Harness Diagnostic"|"Claude Harness Diagnostic"|"Hermes Harness Diagnostic")
                if [[ "$common_shared_selected" -eq 1 ]]; then
                    SUITE_ENV[idx]="${SUITE_ENV[$idx]:+${SUITE_ENV[$idx]}|}HARNESS_SKIP_SHARED_TESTS=1"
                fi
                ;;
        esac
    done
fi

if [[ "$JOBS" -eq 1 ]]; then
    # Sequential path (default): streams output live while still recording logs & durations.
    for idx in "${SELECTED_INDICES[@]}"; do
        if [[ -n "${RES_STATUS[$idx]:-}" ]]; then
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
        record_suite_result "$idx" "$rc" "$ms"
        if [[ "${RES_STATUS[$idx]}" == "PASS" ]]; then
            echo ">>> SUCCESS: $name ($dur)"
        elif [[ "${RES_STATUS[$idx]}" == "SKIP" ]]; then
            echo ">>> SKIPPED: $name (${RES_REASON[$idx]:-runtime skip}, $dur)"
        else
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
                record_suite_result "$ridx" "$rc" "$ms"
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

REPORT_FAIL=0
if [[ -n "$SUMMARY_JSON" || -n "$JUNIT_XML" || -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    if ! python3 -I -B - "$RESULTS_TSV" "$SUMMARY_JSON" "$JUNIT_XML" "${GITHUB_STEP_SUMMARY:-}" \
        "$RUN_START_ISO" "$ROOT" "$QUICK" "$JOBS" "$STRICT" "$TOTAL_PASS" "$TOTAL_FAIL" "$TOTAL_SKIP" "$TOTAL_MS" <<'PY'
import json
import os
import sys
import tempfile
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
    strict,
    total_pass,
    total_fail,
    total_skip,
    total_ms,
) = sys.argv[1:14]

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
    dest_abs = os.path.abspath(dest)
    parent = os.path.dirname(dest_abs)
    if parent:
        os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".test-all-harnesses-", dir=parent or ".")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            out.write(content)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp_path, dest_abs)
        try:
            dir_fd = os.open(parent or ".", os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


if json_path:
    payload = {
        "timestamp": timestamp,
        "root": root,
        "quick": quick == "1",
        "strict": strict == "1",
        "jobs": int(jobs),
        "total": len(suites),
        "passed": int(total_pass),
        "failed": int(total_fail),
        "skipped": int(total_skip),
        "duration_ms": int(total_ms),
        "suites": [{k: v for k, v in s.items() if k != "log_path"} for s in suites],
    }
    atomic_write(json_path, json.dumps(payload, indent=2, allow_nan=False) + "\n")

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
            msg = f"exit code {s['exit_code']}"
            if s["skip_reason"]:
                msg = f"{msg} ({s['skip_reason']})"
            fail_el = ET.SubElement(tc, "failure", {"message": msg})
            if os.path.isfile(s["log_path"]):
                with open(s["log_path"], encoding="utf-8", errors="replace") as lf:
                    lines = lf.readlines()
                fail_el.text = "".join(lines[-80:])
            elif s["skip_reason"]:
                fail_el.text = s["skip_reason"]
    root_el = ET.Element("testsuites")
    root_el.append(ts)
    xml_bytes = ET.tostring(root_el, encoding="unicode", xml_declaration=True)
    atomic_write(junit_path, xml_bytes + "\n")

if gh_summary_path:
    lines = [
        "### Multi-Harness Test Summary",
        "",
        f"- **Pass**: {total_pass} | **Fail**: {total_fail} | **Skip**: {total_skip} | **Duration**: {int(total_ms) / 1000.0:.2f}s (jobs={jobs}, quick={quick}, strict={strict})",
        "",
        "| Suite | Status | Duration | Notes |",
        "| --- | --- | ---: | --- |",
    ]
    for s in suites:
        dur = f"{s['duration_ms']}ms" if s["duration_ms"] < 1000 else f"{s['duration_ms'] / 1000.0:.2f}s"
        if s["status"] == "SKIP":
            note = s["skip_reason"]
        elif s["status"] == "FAIL":
            note = f"exit {s['exit_code']}" + (f" ({s['skip_reason']})" if s["skip_reason"] else "")
        else:
            note = ""
        lines.append(f"| {s['name']} | {s['status']} | {dur} | {note} |")
    lines.append("")
    with open(gh_summary_path, "a", encoding="utf-8") as ghf:
        ghf.write("\n".join(lines))
PY
    then
        echo "ERROR: structured report writer failed" >&2
        REPORT_FAIL=1
    fi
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

if [[ "$REPORT_FAIL" -ne 0 ]]; then
    exit 1
fi

if [[ "$STRICT" -eq 1 && "$TOTAL_PASS" -eq 0 ]]; then
    echo
    echo "ERROR: strict mode forbids zero passing suites (pass=0 fail=$TOTAL_FAIL skip=$TOTAL_SKIP)" >&2
    exit 1
fi

echo
if [[ "$TOTAL_PASS" -eq 0 && "$TOTAL_SKIP" -gt 0 ]]; then
    echo ">>> NO SUITES FAILED (ALL SELECTED SUITES SKIPPED) <<<"
else
    echo ">>> ALL MULTI-HARNESS SUITES OPERATIONAL AND VERIFIED <<<"
fi
exit 0
