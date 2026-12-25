#!/usr/bin/env bash
# claude/pi/agy/hermes の validate-harness.sh が共通で source する軽量ライブラリ。
# 「何を検査するか」(settings.jsonスキーマはツールごとに別物)はここに持たず、
# 「検査結果をどう記録・集計・表示するか」というボイラープレートのみを共通化する
# (3ファイルでバイト単位に一致していたcheck()関数+集計ロジックの重複を解消)。
#
# usage:
#   source "$(dirname "${BASH_SOURCE[0]}")/../../agent/scripts/harness-check-lib.sh"
#   check "some check" "OK"                    # PASS
#   check "some check" "WARN:reason text"       # WARN
#   check "some check" "reason text"            # FAIL(それ以外は全てFAIL扱い)
#   harness_summary "Claude Code"               # 末尾で1回呼ぶ。非0 FAILならexit 1する。

PASS=0
FAIL=0
WARN=0
_HARNESS_SYNC_TMP=""

check() {
    local desc="$1"
    local result="$2"
    if [[ "$result" == "OK" ]]; then
        printf "  OK  %s\n" "$desc"
        PASS=$((PASS + 1))
    elif [[ "$result" == "WARN:"* ]]; then
        printf "  WN  %s: %s\n" "$desc" "${result#WARN:}"
        WARN=$((WARN + 1))
    else
        printf "  NG  %s: %s\n" "$desc" "$result"
        FAIL=$((FAIL + 1))
    fi
}

# 共有テストスクリプト(agent/scripts/test-*.sh)を1本実行し、その終了コードのみをcheck()へ
# 畳み込むヘルパー。個別テストケースをvalidate-harness.sh側に再実装せず、実体を1箇所
# (agent/scripts/test-*.sh)に保つことで、ルールデータが変わってもvalidate-harness側の
# ハードコードされたテストケースが乖離する事故(pi/validate-harness.shで実際に発生した -
# agent/security-rules.jsonのnvme/chmod/git add修正が反映されないまま古い正規表現を検査していた)
# を構造的に防ぐ。
harness_run_shared_test() {
    local desc="$1" script_path="$2"
    local out
    if [[ ! -x "$script_path" ]]; then
        check "$desc" "MISSING: $script_path"
        return
    fi
    if [[ "${HARNESS_SKIP_SHARED_TESTS:-0}" == "1" ]]; then
        check "$desc (verified in parent suite)" "OK"
        return 0
    fi
    if out="$("$script_path" 2>&1)"; then
        check "$desc" "OK"
    else
        local status=$?
        local fail_line
        fail_line="$(printf '%s\n' "$out" | grep -m1 '^\[FAIL\]' || true)"
        if [[ -z "$fail_line" ]]; then
            fail_line="$(printf '%s\n' "$out" | tail -n 1 || true)"
        fi
        check "$desc" "FAILED (exit $status): $fail_line (see $script_path for full output)"
    fi
}

# gen-tool-{agents,system}.sh が重複していた引数検証(usage・$#検査・--check特例・case文、
# 約25行)の集約。呼び出し側は:
#   source ".../harness-check-lib.sh"
#   harness_parse_tool_args "$0" "$@"
#   # 以降 $HARNESS_TARGET_ARG ([pi|agy|all]) / $HARNESS_CHECK_FLAG ("" か "--check") /
#   # $HARNESS_CHECK_ONLY (0 か 1) を使う。
# 未知の引数(例: --stdout)は早期にusage+exit 2する(受理形式は[pi|agy|all] [--check]、計2引数まで)。
harness_tool_usage() {
    echo "usage: $1 [pi|agy|all] [--check]" >&2
}

harness_parse_tool_args() {
    local prog="$1"
    shift
    if [[ $# -gt 2 ]]; then
        harness_tool_usage "$prog"
        exit 2
    fi

    HARNESS_TARGET_ARG="${1:-all}"
    HARNESS_CHECK_FLAG="${2:-}"
    case "$HARNESS_TARGET_ARG" in
        --check)
            # `<prog> --check` (第1引数省略の代わりに直接--checkが来た場合)も "all --check" として
            # 扱う。ただしこの形では2引数目を受け付けない。
            if [[ $# -gt 1 ]]; then
                harness_tool_usage "$prog"
                exit 2
            fi
            HARNESS_CHECK_FLAG="--check"
            HARNESS_TARGET_ARG="all"
            ;;
    esac

    case "$HARNESS_TARGET_ARG" in
        pi|agy|all) : ;;
        *)
            harness_tool_usage "$prog"
            exit 2
            ;;
    esac

    case "$HARNESS_CHECK_FLAG" in
        ""|--check) : ;;
        *)
            harness_tool_usage "$prog"
            exit 2
            ;;
    esac

    HARNESS_CHECK_ONLY=0
    # Checker-reported regression (T18 review, trial 1): `[[ ... ]] && HARNESS_CHECK_ONLY=1`
    # returns the `[[ ]]` test's own (false) exit status whenever check_flag isn't
    # "--check" (i.e. the normal write-mode invocation). That was the LAST statement in
    # this function, and callers run this under `set -euo pipefail` without wrapping the
    # call in `if`/`&&`/`||` -- errexit therefore killed the whole script on ordinary
    # write-mode runs (`gen-tool-agents.sh all` produced no output and exited 1, silently
    # writing nothing). The original pre-refactor code had this same `&&` shorthand but
    # sat at file top level, outside any function, where `set -e` does not apply the same
    # way. An explicit `if`/`fi` (whose own exit status is always 0 when the condition is
    # false and there is no `else`) plus an explicit `return 0` makes this immune to that.
    if [[ "$HARNESS_CHECK_FLAG" == "--check" ]]; then
        HARNESS_CHECK_ONLY=1
    fi
    return 0
}

_harness_readlink_f() {
    local p="$1"
    if readlink -f -- "$p" 2>/dev/null; then
        return 0
    fi
    local dir base target hops=0
    while [[ -L "$p" ]]; do
        hops=$((hops + 1))
        [[ "$hops" -le 40 ]] || return 1
        dir="$(cd -P -- "$(dirname -- "$p")" 2>/dev/null && pwd)" || return 1
        target="$(readlink -- "$p" 2>/dev/null)" || return 1
        if [[ "$target" == /* ]]; then
            p="$target"
        else
            p="$dir/$target"
        fi
    done
    dir="$(cd -P -- "$(dirname -- "$p")" 2>/dev/null && pwd)" || return 1
    base="$(basename -- "$p")"
    if [[ "$dir" == "/" ]]; then
        printf '/%s\n' "$base"
    else
        printf '%s/%s\n' "$dir" "$base"
    fi
}

_harness_sync_cleanup() {
    if [[ -n "${_HARNESS_SYNC_TMP:-}" ]]; then
        rm -f -- "$_HARNESS_SYNC_TMP"
        _HARNESS_SYNC_TMP=""
    fi
}

_harness_restore_traps() {
    trap - EXIT INT TERM
    [[ -n "${1:-}" ]] && eval "$1"
    [[ -n "${2:-}" ]] && eval "$2"
    [[ -n "${3:-}" ]] && eval "$3"
    return 0
}

_harness_check_non_symlink_ancestors() {
    local target_dir="$1" base_prefix=""
    if [[ ! -d "$target_dir" || -L "$target_dir" ]]; then
        return 1
    fi
    if [[ -n "${root:-}" && ( "$target_dir" == "$root" || "$target_dir" == "$root"/* ) ]]; then
        base_prefix="$root"
    elif [[ -n "${ROOT:-}" && ( "$target_dir" == "$ROOT" || "$target_dir" == "$ROOT"/* ) ]]; then
        base_prefix="$ROOT"
    fi
    if [[ -n "$base_prefix" ]]; then
        local rel="${target_dir#"$base_prefix"}" cur="$base_prefix" part
        local IFS='/'
        local -a parts
        read -r -a parts <<< "${rel#/}"
        for part in ${parts[@]+"${parts[@]}"}; do
            [[ -z "$part" ]] && continue
            cur="$cur/$part"
            [[ ! -L "$cur" ]] || return 1
        done
        return 0
    fi
    local cur="$target_dir" os_name
    os_name="$(uname -s 2>/dev/null || true)"
    while [[ -n "$cur" && "$cur" != "/" ]]; do
        if [[ -L "$cur" ]]; then
            if [[ "$os_name" == "Darwin" && ( "$cur" == "/tmp" || "$cur" == "/var" ) ]]; then
                :
            else
                return 1
            fi
        fi
        cur="$(dirname -- "$cur")"
    done
    return 0
}

# gen-tool-{agents,system}.sh が重複していた「生成内容($1)と実ファイル($2)の比較」ロジックの集約。
harness_sync_generated_file() {
    local generated="$1" dst="$2" check_only="$3" synced_msg="$4"
    if [[ "$check_only" -eq 1 ]]; then
        if [[ ! -f "$dst" ]]; then
            echo "STALE (missing): $dst"
            return 1
        fi
        if cmp -s <(printf '%s\n' "$generated") "$dst" 2>/dev/null; then
            echo "$synced_msg"
            return 0
        fi
        echo "STALE: $dst"
        diff <(printf '%s\n' "$generated") "$dst" | head -8 | sed 's/^/    /' || true
        return 1
    fi
    local target="$dst" target_dir tmp nlink
    if [[ -L "$dst" ]]; then
        target="$(_harness_readlink_f "$dst")" || target=""
        if [[ -z "$target" || ! -e "$target" ]]; then
            echo "ERROR: dangling symlink: $dst" >&2
            return 1
        fi
    fi
    target_dir="$(dirname -- "$target")"
    if ! _harness_check_non_symlink_ancestors "$target_dir"; then
        echo "ERROR: refusing symlinked ancestor for: $target" >&2
        return 1
    fi
    if [[ -e "$target" || -L "$target" ]]; then
        if [[ -L "$target" || ! -f "$target" ]]; then
            echo "ERROR: not a regular file: $target" >&2
            return 1
        fi
        nlink="$(stat -c %h -- "$target" 2>/dev/null || stat -f %l -- "$target" 2>/dev/null || true)"
        if [[ ! "$nlink" =~ ^[0-9]+$ || "$nlink" -ne 1 ]]; then
            echo "ERROR: refusing hardlinked target ($nlink links): $target" >&2
            return 1
        fi
    fi
    local prev_exit_trap prev_int_trap prev_term_trap
    prev_exit_trap="$(trap -p EXIT || true)"
    prev_int_trap="$(trap -p INT || true)"
    prev_term_trap="$(trap -p TERM || true)"
    tmp="$(mktemp "$target_dir/.tmp.XXXXXX")" || return 1
    _HARNESS_SYNC_TMP="$tmp"
    trap '_harness_sync_cleanup' EXIT
    trap '_harness_sync_cleanup; trap - INT; kill -INT $$' INT
    trap '_harness_sync_cleanup; trap - TERM; kill -TERM $$' TERM

    if ! printf '%s\n' "$generated" > "$tmp"; then
        _harness_sync_cleanup
        _harness_restore_traps "$prev_exit_trap" "$prev_int_trap" "$prev_term_trap"
        echo "ERROR: failed to write: $target" >&2
        return 1
    fi
    if [[ -f "$target" ]] && cmp -s -- "$tmp" "$target"; then
        _harness_sync_cleanup
        _harness_restore_traps "$prev_exit_trap" "$prev_int_trap" "$prev_term_trap"
        echo "unchanged: $dst"
        return 0
    fi
    local mode=0644
    if [[ -e "$target" ]]; then
        mode="$(stat -c %a -- "$target" 2>/dev/null || stat -f %Lp -- "$target" 2>/dev/null || echo 0644)"
        [[ "$mode" =~ ^[0-7]{1,4}$ ]] || mode=0644
    fi
    if ! { chmod "$mode" -- "$tmp" && mv -f -- "$tmp" "$target"; }; then
        _harness_sync_cleanup
        _harness_restore_traps "$prev_exit_trap" "$prev_int_trap" "$prev_term_trap"
        echo "ERROR: failed to write: $target" >&2
        return 1
    fi
    _HARNESS_SYNC_TMP=""
    _harness_restore_traps "$prev_exit_trap" "$prev_int_trap" "$prev_term_trap"
    echo "generated: $dst"
    return 0
}

harness_summary() {
    local label="${1:-Agent Harness}"
    echo
    TOTAL=$((PASS + FAIL + WARN))
    echo "=== Results: ${PASS}/${TOTAL} passed, ${WARN} warnings, ${FAIL} failed ==="
    if [[ "$FAIL" -eq 0 ]]; then
        echo ">>> ${label} OPERATIONAL <<<"
    else
        echo ">>> ${label} has ${FAIL} ISSUE(S) <<<"
        exit 1
    fi
}
