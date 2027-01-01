#!/usr/bin/env bash
# 自己改善ミッションを self-improve-registry.tsv へ登録する(GATE 完了時の必須ブックキーピング)。
# これまで手動追記に依存しており、2回連続(all-skills-phrasing-audit・memory-driven-agent-skill-dev)で
# 登録漏れが発生したため機械化した(SWARM.md §5「2回目の学びの機械化」)。
# usage: self-improve-register.sh <slug> <date:YYYY-MM-DD> <targets(comma-separated)>
# 冪等: 同一 slug が既に登録済みなら何もせず exit 0(重複行を作らない)。
set -euo pipefail

slug="${1:?usage: self-improve-register.sh <slug> <date:YYYY-MM-DD> <targets>}"
date_str="${2:?date (YYYY-MM-DD) required}"
targets="${3:?comma-separated targets required}"

validate_args() {
  local LC_ALL=C
  if [[ ! "$slug" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || [[ "$slug" == *..* ]]; then
    printf 'REFUSE: invalid slug (must match ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ without ..)\n' >&2
    return 1
  fi
  if [[ ! "$date_str" =~ ^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$ ]]; then
    printf 'REFUSE: date must be YYYY-MM-DD\n' >&2
    return 1
  fi
  if [[ "$targets" =~ [[:cntrl:]] ]]; then
    printf 'REFUSE: targets must not contain control characters (TAB/CR/LF)\n' >&2
    return 1
  fi
  local arr=() tok trimmed has_tok=0
  IFS=',' read -ra arr <<<"$targets"
  if [ "${#arr[@]}" -gt 0 ]; then
    for tok in "${arr[@]}"; do
      trimmed="${tok#"${tok%%[![:space:]]*}"}"
      trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
      if [ -n "$trimmed" ]; then
        has_tok=1
        break
      fi
    done
  fi
  if [ "$has_tok" -ne 1 ]; then
    printf 'REFUSE: targets must contain at least one non-empty token\n' >&2
    return 1
  fi
}
validate_args || exit 1

# readlink -f でファイル自身のsymlinkを解決してからdirnameする(GNU coreutils限定、
# self-improve-check.shと同じ理由 — 2026-09-04、claude/pi/agy個別のself-improve-registry.tsvを
# agent/へ統合したことに伴う変更)。readlinkを独立したstatementにする理由もself-improve-check.sh
# と同じ(dirnameへの直接ネストはreadlink失敗をset -eから隠してしまう)。
resolved_self="$(readlink -f -- "${BASH_SOURCE[0]}")"
script_dir="$(dirname -- "$resolved_self")"
reg_dir="$(dirname -- "$script_dir")"
registry="$reg_dir/self-improve-registry.tsv"

if [ -L "$registry" ]; then
  printf 'REFUSE: registry is a symlink: %s\n' "$registry" >&2
  exit 1
fi
if [ ! -f "$registry" ]; then
  printf 'REFUSE: registry not found at %s\n' "$registry" >&2
  exit 1
fi

# check-then-append を flock で直列化する(budget-guard.sh の共有カウンタと同じパターン)。
# ロック無しだと並行呼び出し(同一 slug の重複起動)が両方 "not found" を読んで二重登録し、
# 冪等性(重複行を作らない)が破れる。
lockfile="$registry.lock"

# flock (util-linux) が PATH に無い環境 (例: Homebrew 未導入の macOS) では失敗するため、
# ロック取得やファイル書込の前に fail-closed で検出する。
flock_guard_lib="$script_dir/../../swarm-implement/scripts/flock-guard-lib.sh"
# shellcheck source-path=SCRIPTDIR
# shellcheck source=../../swarm-implement/scripts/flock-guard-lib.sh
. "$flock_guard_lib"
require_flock "registry writes"

_reg_lfd=""
tmp_reg=""
cleanup() {
  if [ -n "$tmp_reg" ]; then
    rm -f -- "$tmp_reg" 2>/dev/null || true
  fi
  flock_release_fd _reg_lfd 2>/dev/null || true
}
trap cleanup EXIT

if ! flock_acquire_fd _reg_lfd "$lockfile"; then
  printf 'REFUSE: failed to acquire lock on %s\n' "$lockfile" >&2
  exit 1
fi

if [ -L "$registry" ] || [ ! -f "$registry" ]; then
  printf 'REFUSE: registry is unsafe or missing: %s\n' "$registry" >&2
  exit 1
fi

if TARGET_SLUG="$slug" awk -F'\t' '$1 == ENVIRON["TARGET_SLUG"] { found=1; exit } END { exit !found }' "$registry"; then
  printf 'SKIP: %s already registered (idempotent no-op)\n' "$slug"
  exit 0
fi

template_dir="$reg_dir"
case "$template_dir" in
  -*) template_dir="./$template_dir" ;;
esac
if command -v mktemp >/dev/null 2>&1; then
  tmp_reg=$(umask 077 && mktemp "${template_dir}/.self-improve-registry.tsv.tmp.XXXXXX")
else
  _try=0
  while [ "$_try" -lt 16 ]; do
    _cand="${template_dir}/.self-improve-registry.tsv.tmp.$$.${RANDOM}.${_try}"
    if ( umask 077; set -C; : >"$_cand" ) 2>/dev/null; then
      tmp_reg="$_cand"
      break
    fi
    _try=$((_try + 1))
  done
  if [ -z "$tmp_reg" ]; then
    printf 'REFUSE: failed to create temporary registry file in %s\n' "$reg_dir" >&2
    exit 1
  fi
fi

if command -v stat >/dev/null 2>&1 && command -v chmod >/dev/null 2>&1; then
  reg_mode=""
  if reg_mode=$(stat -c '%a' -- "$registry" 2>/dev/null) && [ -n "$reg_mode" ]; then
    :
  elif reg_mode=$(stat -f '%Lp' -- "$registry" 2>/dev/null) && [ -n "$reg_mode" ]; then
    :
  else
    reg_mode=""
  fi
  if [ -n "$reg_mode" ]; then
    chmod "$reg_mode" -- "$tmp_reg" 2>/dev/null || true
  fi
fi

# 既存内容をコピー (末尾改行が無い既存ファイルでも awk が改行を補う) + 新規行を追記し原子置換する
awk '{ print }' "$registry" >"$tmp_reg"
printf '%s\t%s\t%s\n' "$slug" "$date_str" "$targets" >>"$tmp_reg"

if ! mv -fT -- "$tmp_reg" "$registry" 2>/dev/null; then
  if [ -L "$registry" ] || [ -d "$registry" ] || ! mv -f -- "$tmp_reg" "$registry"; then
    printf 'REFUSE: failed to atomically update %s\n' "$registry" >&2
    exit 1
  fi
fi
tmp_reg=""

printf 'REGISTERED: %s %s %s\n' "$slug" "$date_str" "$targets"
