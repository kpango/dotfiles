#!/usr/bin/env bash
# PostToolUse(Write|Edit) hook: 編集直後の即時 lint によるクローズドループ形成。
# 失敗時は exit 2 で stderr を Claude に差し戻し、修正ループへ引き戻す。
# NOTE: Makefile/`.mk` の lint (make -n 等) は GNU Make の $(shell ...) による RCE を引き起こすため
# 意図的に実装しない (絶対に導入しないこと)。
set -uo pipefail

command -v jq >/dev/null 2>&1 || exit 0

file=$(head -c 65536 | jq -r '
  if type == "object" and (.tool_input | type == "object") and (.tool_input.file_path | type == "string")
  then .tool_input.file_path
  else empty end
' 2>/dev/null || true)
[ -n "$file" ] || exit 0
# Reject control chars (newline/CR) in path.
case "$file" in
    *$'\n'* | *$'\r'*) exit 0 ;;
esac

# Refuse symlinks, FIFOs, devices, dirs, and files > 2 MiB.
[ ! -L "$file" ] && [ -f "$file" ] || exit 0
fsize=$(stat -c '%s' -- "$file" 2>/dev/null || echo 0)
if [[ ! "$fsize" =~ ^[0-9]+$ ]] || (( ${#fsize} > 18 || 10#$fsize > 2097152 )); then
    exit 0
fi

file_dir=$(dirname -- "$file")
root=$(GIT_OPTIONAL_LOCKS=0 git -C "$file_dir" rev-parse --show-toplevel 2>/dev/null) || exit 0
real_root=$(realpath -- "$root" 2>/dev/null) || exit 0
real_file=$(realpath -- "$file" 2>/dev/null) || exit 0
case "$real_file" in
    "$real_root"/*) ;;
    *) exit 0 ;;
esac
[ ! -L "$real_file" ] && [ -f "$real_file" ] || exit 0

# hadolint/golangci-lint呼び出しはswarm-lint-lib.shの共有実装を使う(swarm-stop-verify.shと重複
# していたロジックを統合、2026-09-04、claude-hooks-full-agent-consolidationミッション)。欠落時は
# fail-open(既存の「lintツール自体が無ければ何もしない」方針と同じ縮退)。
# 重要: swarm-lint-lib.shの場所は編集対象ファイルの$root(vald等、任意のリポジトリになりうる)
# ではなく、本フック自身の実配置(常にdotfiles配下)から解決する。
# パフォーマンス上の理由により、sourceはcase分岐の中でDockerfile/Go分岐に入った時だけ遅延実行する。
_source_lint_lib() {
    local here lib
    here="$(cd -P "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)"
    lib="$(cd -P "$here/../.." && pwd)/skills/swarm-implement/scripts/swarm-lint-lib.sh"
    # shellcheck disable=SC1090
    [ ! -L "$lib" ] && [ -f "$lib" ] && . "$lib"
}

_run_sanitized() {
    local -a env_cmd=(
        env
        -u LD_PRELOAD -u LD_AUDIT -u LD_LIBRARY_PATH -u GCONV_PATH
        -u DYLD_INSERT_LIBRARIES -u DYLD_LIBRARY_PATH
        -u PYTHONPATH -u PYTHONSTARTUP -u PYTHONHOME
        -u PYTHONINSPECT -u PYTHONUSERBASE -u PYTHONEXECUTABLE
        -u ZDOTDIR -u ENV -u BASH_ENV
    )
    if command -v timeout >/dev/null 2>&1; then
        "${env_cmd[@]}" timeout -k 5 10 "$@"
    else
        "${env_cmd[@]}" "$@"
    fi
}

# swarm-evolve 用の証拠ログ: rejection の要旨のみ追記 (機密なし・軽量・symlink/FIFO耐性)
log_evolve_event() {
    local hook="$1" category="$2"
    local log_dir="$HOME/.claude/session-data/swarm"
    local log="$log_dir/evolve-log.jsonl"
    (
        umask 077
        [ ! -L "$log_dir" ] || exit 0
        mkdir -p "$log_dir" 2>/dev/null || exit 0
        [ ! -L "$log_dir" ] && [ -d "$log_dir" ] || exit 0
        [ ! -L "$log" ] || exit 0
        jq -nc --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg repo "$(basename -- "$real_root")" \
            --arg hook "$hook" --arg category "$category" \
            '{ts:$ts,repo:$repo,hook:$hook,category:$category}' 2>/dev/null \
            | dd of="$log" oflag=append,nofollow,nonblock conv=notrunc status=none 2>/dev/null
    ) || true
}

case "$real_file" in
    *.Dockerfile | */Dockerfile)
        command -v hadolint >/dev/null 2>&1 || exit 0
        _source_lint_lib
        command -v swarm_lint_dockerfile >/dev/null 2>&1 || exit 0
        # .hadolint.yaml の ignored ルールは意図的なインフラ固有設定 — 必ず尊重する。
        out=$(swarm_lint_dockerfile "$real_file" "$real_root")
        rc=$?
        if [ "$rc" -ne 0 ] && [ -n "$out" ]; then
            {
                echo "[swarm-post-edit-lint] hadolint failed for $real_file:"
                printf '%s\n' "$out" | head -40
                echo "NOTE: .hadolint.yaml の ignored ルールを修正・削除して解決してはならない。"
            } >&2
            log_evolve_event "post-edit-lint" "hadolint"
            exit 2
        fi
        ;;
    *.go)
        # vald のみ: 編集したパッケージに限定して golangci-lint を即時実行(PostToolUse、1ファイル単位で即block)。
        _source_lint_lib
        command -v swarm_lint_is_vald_repo >/dev/null 2>&1 || exit 0
        swarm_lint_is_vald_repo "$real_root" || exit 0
        command -v golangci-lint >/dev/null 2>&1 || exit 0
        command -v swarm_lint_go_package >/dev/null 2>&1 || exit 0
        case "$real_file" in
            *_vtproto.pb.go | *.pb.go) exit 0 ;;
        esac
        real_dir=$(dirname -- "$real_file")
        rel=$(realpath --relative-to="$real_root" -- "$real_dir" 2>/dev/null) || exit 0
        out=$(swarm_lint_go_package "$real_dir" "$real_root" 120)
        rc=$?
        if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
            {
                echo "[swarm-post-edit-lint] golangci-lint failed for ./$rel/ :"
                printf '%s\n' "$out" | head -60
            } >&2
            log_evolve_event "post-edit-lint" "golangci-lint"
            exit 2
        fi
        ;;
    */zsh/* | *.zsh | */zshrc | */zshenv)
        command -v zsh >/dev/null 2>&1 || exit 0
        out=$(_run_sanitized zsh -f -n -- "$real_file" 2>&1)
        rc=$?
        if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
            {
                echo "[swarm-post-edit-lint] zsh syntax check failed for $real_file:"
                printf '%s\n' "$out" | head -20
            } >&2
            log_evolve_event "post-edit-lint" "zsh-syntax"
            exit 2
        fi
        ;;
esac

exit 0
