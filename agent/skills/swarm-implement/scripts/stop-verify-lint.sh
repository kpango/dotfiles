#!/usr/bin/env bash
# Session stop-verify dispatcher (advisory): lint a set of target files by type,
# reusing swarm-lint-lib.sh (swarm_lint_json_file / swarm_lint_python_file /
# swarm_lint_dockerfile=hadolint / swarm_lint_go_package=golangci-lint /
# swarm_lint_is_vald_repo). json=swarm_lint_json_file、py=swarm_lint_python_file
# (in-memory compile, __pycache__ 書込ゼロ)、zsh=zsh -f -d -n --、.sh=bash -n --、
# .go=gofmt -l --(+構文エラー検知 + vald限定 golangci-lint)。各ツール欠落時は
# 当該チェックを skip(fail-open)。全外部 linter は環境変数スクラブ + timeout +
# 2 MiB 上限 + symlink 除外で実行する。
#
# 種別別 dispatch は claude の agent/hooks/claude/swarm-stop-verify.sh と**一致**させてある
# (Phase 4.5 で pi 版の非等価—.sh/.go/gofmt 欠落・関数存在チェック欠落・vald限定ゲート
# 欠落・Dockerfile glob 緩和—が指摘され修正)。golangci-lint は swarm_lint_is_vald_repo ゲート下で
# timeout 180 + --new-from-rev=HEAD。ブロッキングの有無は呼び出し側の違い(claude=Stop hook
# exit 2 強制 / pi=session_shutdown の助言通知)であり、lint ロジック自体は同一。
#
# usage: stop-verify-lint.sh <root> <file>...
# stdout: 診断メッセージ(空 = クリーン)。exit 0=完了、2=usage、3=swarm-lint-lib.sh 欠落(infra)。
set -uo pipefail

self_path="${BASH_SOURCE[0]}"
if command -v readlink >/dev/null 2>&1; then
  resolved_self=$(readlink -f -- "$self_path" 2>/dev/null || printf '%s' "$self_path")
else
  resolved_self="$self_path"
fi
HERE="$(CDPATH='' cd -P -- "$(dirname -- "$resolved_self")" && pwd -P)"
lint_lib="$HERE/swarm-lint-lib.sh"
if [ -L "$lint_lib" ] || [ ! -f "$lint_lib" ]; then
  echo "__INFRA__: swarm-lint-lib.sh not found next to stop-verify-lint.sh" >&2
  exit 3
fi
# shellcheck source-path=SCRIPTDIR
# shellcheck source=swarm-lint-lib.sh
. "$lint_lib"

root="${1:-}"
if [ -z "$root" ]; then
  echo "usage: stop-verify-lint.sh <root> <file>..." >&2
  exit 2
fi
shift

_stop_lint_size_ok() {
  local fpath="${1:-}" fsize=""
  [ -n "$fpath" ] && [ ! -L "$fpath" ] && [ -f "$fpath" ] || return 1
  if command -v stat >/dev/null 2>&1; then
    fsize=$(stat -c '%s' -- "$fpath" 2>/dev/null || stat -f '%z' -- "$fpath" 2>/dev/null || true)
  fi
  local LC_ALL=C
  [[ "$fsize" =~ ^[0-9]+$ ]] && (( ${#fsize} <= 18 && 10#$fsize <= 2097152 ))
}

_stop_lint_run_sanitized() {
  local secs="$1"
  shift
  local -a env_cmd=(
    env
    -u LD_PRELOAD -u LD_AUDIT -u LD_LIBRARY_PATH -u GCONV_PATH
    -u DYLD_INSERT_LIBRARIES -u DYLD_LIBRARY_PATH
    -u DYLD_FRAMEWORK_PATH -u DYLD_FALLBACK_LIBRARY_PATH
    -u PYTHONPATH -u PYTHONSTARTUP -u PYTHONHOME
    -u PYTHONINSPECT -u PYTHONUSERBASE -u PYTHONEXECUTABLE
    -u PYTHONWARNINGS -u PYTHONDEBUG
    -u ZDOTDIR -u ENV -u BASH_ENV -u SHELLOPTS -u BASHOPTS -u PS4 -u CDPATH
    -u GOFLAGS -u GOENV
  )
  if command -v timeout >/dev/null 2>&1; then
    "${env_cmd[@]}" timeout -k 5 "$secs" "$@" </dev/null
  else
    "${env_cmd[@]}" "$@" </dev/null
  fi
}

# 以下の種別別 dispatch は claude の swarm-stop-verify.sh と**一致**させる（docs-comment/
# shell-config の Phase 4.5 指摘で、以前の簡易版は (a) *.sh の bash -n ・.go の gofmt 欠落
# (b) swarm_lint_dockerfile/swarm_lint_go_package の関数存在チェック欠落（`||` が関数未定義時の
# exit 127 を拾い誤報告する既知バグの再導入）(c) vald 限定ゲート欠落（非valdで誤検出）
# (d) `*Dockerfile` の境界なし glob など claude 版と非等価だったため。
errors=""
declare -a go_dirs=()
declare -A seen_go_dirs=()
append_err() { errors="${errors}${errors:+$'\n'}$1"; }

for f in "$@"; do
  [ ! -L "$f" ] && [ -f "$f" ] || continue
  case "$f" in
  *.json)
    command -v python3 >/dev/null 2>&1 && command -v swarm_lint_json_file >/dev/null 2>&1 || continue
    out=$(
      unset LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH GCONV_PATH \
        DYLD_INSERT_LIBRARIES DYLD_LIBRARY_PATH DYLD_FRAMEWORK_PATH DYLD_FALLBACK_LIBRARY_PATH \
        PYTHONEXECUTABLE
      swarm_lint_json_file "$f" 10
    )
    rc=$?
    if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
      append_err "JSON invalid: $f"$'\n'"$(printf '%s' "$out" | head -5)"
    fi
    ;;
  *.py)
    command -v python3 >/dev/null 2>&1 && command -v swarm_lint_python_file >/dev/null 2>&1 || continue
    out=$(
      unset LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH GCONV_PATH \
        DYLD_INSERT_LIBRARIES DYLD_LIBRARY_PATH DYLD_FRAMEWORK_PATH DYLD_FALLBACK_LIBRARY_PATH \
        PYTHONEXECUTABLE
      swarm_lint_python_file "$f" 10
    )
    rc=$?
    if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
      append_err "python syntax error: $f"$'\n'"$(printf '%s' "$out" | head -10)"
    fi
    ;;
  *.Dockerfile | */Dockerfile)
    # 関数未定義時(lint_lib source 失敗)に `||` が exit 127 を拾って誤報告するのを防ぐため
    # hadolint と swarm_lint_dockerfile の両方を command -v で確認する（claude 版と同一）。
    if command -v hadolint >/dev/null 2>&1 && command -v swarm_lint_dockerfile >/dev/null 2>&1; then
      out=$(swarm_lint_dockerfile "$f" "$root")
      rc=$?
      if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
        append_err "hadolint failed: $f"$'\n'"$(printf '%s' "$out" | head -20)"
      fi
    fi
    ;;
  */zsh/* | *.zsh | */zshrc | */zshenv)
    command -v zsh >/dev/null 2>&1 || continue
    _stop_lint_size_ok "$f" || continue
    out=$(_stop_lint_run_sanitized 10 zsh -f -d -n -- "$f" 2>&1)
    rc=$?
    if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
      append_err "zsh syntax error: $f"$'\n'"$(printf '%s' "$out" | head -10)"
    fi
    ;;
  *.go)
    case "$f" in *_vtproto.pb.go | *.pb.go) continue ;; esac
    if command -v gofmt >/dev/null 2>&1 && _stop_lint_size_ok "$f"; then
      fmt=$(_stop_lint_run_sanitized 10 gofmt -l -- "$f" 2>&1)
      rc=$?
      if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
        append_err "gofmt failed: $f"$'\n'"$(printf '%s' "$fmt" | head -10)"
      elif [ "$rc" -eq 0 ] && [ -n "$fmt" ]; then
        append_err "gofmt required: $f"
      fi
    fi
    d=$(dirname -- "$f")
    if [ -n "$d" ] && [ -z "${seen_go_dirs[$d]+x}" ]; then
      seen_go_dirs["$d"]=1
      go_dirs+=("$d")
    fi
    ;;
  *.sh)
    _stop_lint_size_ok "$f" || continue
    out=$(_stop_lint_run_sanitized 10 bash -n -- "$f" 2>&1)
    rc=$?
    if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
      append_err "bash syntax error: $f"$'\n'"$(printf '%s' "$out" | head -10)"
    fi
    ;;
  esac
done

# vald: 編集した Go パッケージに限定した golangci-lint。swarm_lint_is_vald_repo ゲートで
# 非vald リポジトリでは呼ばない（claude 版と同一。非vald の Go で誤検出しない）。
# timeout 180 + --new-from-rev=HEAD も claude 版に合わせる（既存 issue での誤 block を避ける）。
if command -v swarm_lint_is_vald_repo >/dev/null 2>&1 && swarm_lint_is_vald_repo "$root"; then
  if [ "${#go_dirs[@]}" -gt 0 ] && command -v golangci-lint >/dev/null 2>&1 && command -v swarm_lint_go_package >/dev/null 2>&1; then
    for d in "${go_dirs[@]}"; do
      rel=$(realpath --relative-to="$root" -- "$d" 2>/dev/null) || continue
      out=$(swarm_lint_go_package "$d" "$root" 180 --new-from-rev=HEAD)
      rc=$?
      if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
        append_err "golangci-lint failed: ./$rel/"$'\n'"$(printf '%s' "$out" | head -40)"
      fi
    done
  fi
fi

printf '%s' "$errors"
exit 0
