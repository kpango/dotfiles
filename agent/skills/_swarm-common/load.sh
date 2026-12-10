#!/usr/bin/env bash
# swarm-* 共通ドキュメントの読み込み。--once で「同一コンテキストでの再読込」を 1 行スタブに置換してトークンを節約する。
# usage: load.sh <core|handoff|memory|skill-state> [--once] [--force]
#   --once   : 同一セッションで TTL(既定 90 分)以内に読み込み済みなら、本文の代わりにスタブを出力する
#   --force  : --once の記録を無視して常に本文を出力する(コンテキスト圧縮後・サブエージェント内ではこちら)
# 注意: --once は「呼び出し元コンテキストが既に本文を持っている」前提の最適化。サブエージェント/Workflow の
#       子コンテキストは別コンテキストなので --once を使わず(または --force で)読み込むこと。
set -euo pipefail

here="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
name="${1:?usage: load.sh <core|handoff|memory|skill-state> [--once] [--force]}"
shift || true

case "$name" in
  core) file="CORE.md" ;;
  handoff) file="HANDOFF.md" ;;
  memory) file="MEMORY_PROTOCOL.md" ;;
  skill-state) file="SKILL_STATE.md" ;;
  *) printf 'UNKNOWN_DOC: %s (core|handoff|memory|skill-state)\n' "$name" >&2; exit 1 ;;
esac

once=false
force=false
for a in "$@"; do
  case "$a" in
    --once) once=true ;;
    --force) force=true ;;
    *) printf 'UNKNOWN_OPTION: %s\n' "$a" >&2; exit 1 ;;
  esac
done

src="$here/$file"
if [ -L "$src" ] || [ ! -f "$src" ] || [ ! -r "$src" ]; then
  printf 'ERROR: source doc must be a readable regular file (non-symlink): %s\n' "$src" >&2
  exit 1
fi

if ! $once || $force; then
  cat -- "$src"
  exit 0
fi

is_hex64() {
  local LC_ALL=C
  [[ "$1" =~ ^[0-9a-fA-F]{64}$ ]]
}

sha256_file() {
  local f="$1" out="" digest=""
  if command -v sha256sum >/dev/null 2>&1; then
    out="$(sha256sum -- "$f" 2>/dev/null)" || return 1
    digest="${out%% *}"
  elif command -v shasum >/dev/null 2>&1; then
    out="$(shasum -a 256 -- "$f" 2>/dev/null)" || return 1
    digest="${out%% *}"
  elif command -v openssl >/dev/null 2>&1; then
    out="$(openssl dgst -sha256 -r -- "$f" 2>/dev/null)" || return 1
    digest="${out%% *}"
  else
    return 1
  fi
  is_hex64 "$digest" || return 1
  printf '%s' "$digest"
}

sha256_str() {
  local s="$1" out="" digest=""
  if command -v sha256sum >/dev/null 2>&1; then
    out="$(printf '%s' "$s" | sha256sum 2>/dev/null)" || return 1
    digest="${out%% *}"
  elif command -v shasum >/dev/null 2>&1; then
    out="$(printf '%s' "$s" | shasum -a 256 2>/dev/null)" || return 1
    digest="${out%% *}"
  elif command -v openssl >/dev/null 2>&1; then
    out="$(printf '%s' "$s" | openssl dgst -sha256 -r 2>/dev/null)" || return 1
    digest="${out%% *}"
  else
    return 1
  fi
  is_hex64 "$digest" || return 1
  printf '%s' "$digest"
}

is_safe_private_dir() {
  local d="$1" expected_uid="$2" info="" uid="" perm=""
  local LC_ALL=C
  case "$d" in
    /*) ;;
    *) return 1 ;;
  esac
  [ ! -L "$d" ] && [ -d "$d" ] && [ -r "$d" ] && [ -w "$d" ] && [ -x "$d" ] || return 1
  command -v stat >/dev/null 2>&1 || return 1
  if info="$(stat -c '%u %a' -- "$d" 2>/dev/null)" && [ -n "$info" ]; then
    :
  elif info="$(stat -f '%u %Lp' -- "$d" 2>/dev/null)" && [ -n "$info" ]; then
    :
  else
    return 1
  fi
  IFS=' ' read -r uid perm <<< "$info"
  [[ "$uid" =~ ^[0-9]+$ ]] && [[ "$perm" =~ ^[0-7]{3,4}$ ]] || return 1
  [ "$uid" = "$expected_uid" ] || return 1
  (( (8#$perm & 8#077) == 0 ))
}

parse_ttl_min() {
  local raw="$1"
  local LC_ALL=C
  [[ "$raw" =~ ^-?[0-9]{1,9}$ ]] || return 1
  if [[ "$raw" == -* ]]; then
    printf '%d' $(( -10#${raw#-} ))
  else
    printf '%d' $(( 10#$raw ))
  fi
}

check_marker_fresh() {
  local m_epoch="$1" m_sha="$2" m_hhmm="$3" cur_sha="$4" now_epoch="$5" ttl_min="$6"
  local LC_ALL=C
  [[ "$m_epoch" =~ ^[0-9]{1,12}$ ]] || return 1
  [[ "$m_sha" =~ ^[0-9a-fA-F]{64}$ ]] || return 1
  [[ "$m_hhmm" =~ ^[0-2][0-9]:[0-5][0-9]$ ]] || return 1
  [ "$m_sha" = "$cur_sha" ] || return 1
  local me=$(( 10#$m_epoch ))
  (( me <= now_epoch )) || return 1
  (( (now_epoch - me) < (ttl_min * 60) ))
}

emit_full_and_exit() {
  cat -- "$src"
  exit 0
}

my_uid="$(id -u)"
cache_dir=""
if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
  if is_safe_private_dir "$XDG_RUNTIME_DIR" "$my_uid"; then
    cache_dir="${XDG_RUNTIME_DIR%/}/swarm-common-loaded-${my_uid}"
  else
    printf 'WARNING: ignoring unsafe XDG_RUNTIME_DIR; falling back to private state dir\n' >&2
  fi
fi

if [ -z "$cache_dir" ]; then
  state_base=""
  if [ -n "${XDG_STATE_HOME:-}" ]; then
    case "$XDG_STATE_HOME" in
      /*) state_base="${XDG_STATE_HOME%/}" ;;
    esac
  elif [ -n "${HOME:-}" ]; then
    case "$HOME" in
      /*) state_base="${HOME%/}/.local/state" ;;
    esac
  fi
  if [ -z "$state_base" ]; then
    printf 'WARNING: no safe private cache directory available; emitting full doc\n' >&2
    emit_full_and_exit
  fi
  cache_dir="${state_base}/swarm-common-loaded"
fi

if [ ! -e "$cache_dir" ] && [ ! -L "$cache_dir" ]; then
  (umask 077 && mkdir -p -- "$cache_dir") 2>/dev/null || true
fi

if ! is_safe_private_dir "$cache_dir" "$my_uid"; then
  printf 'WARNING: cache directory failed security validation; emitting full doc\n' >&2
  emit_full_and_exit
fi

raw_key="${SWARM_SESSION_KEY:-${CLAUDE_CODE_SESSION_ID:-default}}"
key="${raw_key//[^A-Za-z0-9_.-]/_}"
[ -n "$key" ] || key="default"
case "$key" in
  .*|-*) key="s_${key}" ;;
esac
if (( ${#key} > 64 )); then
  if ! key_hash="$(sha256_str "$raw_key")"; then
    printf 'WARNING: sha256 unavailable for session key; emitting full doc\n' >&2
    emit_full_and_exit
  fi
  key="${key:0:47}_${key_hash:0:16}"
fi

ttl_raw="${SWARM_COMMON_TTL_MIN:-90}"
ttl_valid=true
ttl_val=0
if ttl_parsed="$(parse_ttl_min "$ttl_raw")"; then
  ttl_val="$ttl_parsed"
else
  printf 'WARNING: invalid SWARM_COMMON_TTL_MIN=%s; forcing full reload\n' "$ttl_raw" >&2
  ttl_valid=false
fi

if ! cur_sha="$(sha256_file "$src")"; then
  printf 'WARNING: sha256 unavailable for %s; emitting full doc\n' "$src" >&2
  emit_full_and_exit
fi

now_epoch=""
now_hhmm=""
IFS=' ' read -r now_epoch now_hhmm <<< "$(LC_ALL=C date '+%s %H:%M')"
case "$now_epoch" in
  ''|*[!0-9]*)
    printf 'WARNING: failed to obtain current epoch; emitting full doc\n' >&2
    emit_full_and_exit
    ;;
esac

lfd=""
tmp_marker=""
cleanup() {
  if [ -n "$tmp_marker" ]; then
    rm -f -- "$tmp_marker" 2>/dev/null || true
  fi
  if [ -n "$lfd" ]; then
    exec {lfd}>&- 2>/dev/null || true
    lfd=""
  fi
}
trap cleanup EXIT

flock_bin="$(type -P flock 2>/dev/null || true)"
lockfile="$cache_dir/.lock"
if [ -z "$flock_bin" ] || [ ! -x "$flock_bin" ]; then
  printf 'WARNING: flock unavailable; emitting full doc without caching\n' >&2
  emit_full_and_exit
fi
if [ -L "$lockfile" ] || [ -p "$lockfile" ] || { [ -e "$lockfile" ] && [ ! -f "$lockfile" ]; }; then
  printf 'WARNING: refusing non-regular or symlink lockfile; emitting full doc\n' >&2
  emit_full_and_exit
fi
if command -v dd >/dev/null 2>&1 && dd if=/dev/null of=/dev/null oflag=nonblock status=none 2>/dev/null; then
  if ! (umask 077 && dd if=/dev/null of="$lockfile" oflag=append,nofollow,nonblock conv=notrunc status=none) 2>/dev/null; then
    printf 'WARNING: failed to initialize lockfile safely; emitting full doc\n' >&2
    emit_full_and_exit
  fi
elif [ ! -e "$lockfile" ] && [ ! -L "$lockfile" ]; then
  (umask 077; set -C; : >"$lockfile") 2>/dev/null || [ -f "$lockfile" ] || {
    printf 'WARNING: failed to initialize lockfile; emitting full doc\n' >&2
    emit_full_and_exit
  }
fi
if [ -L "$lockfile" ] || [ -p "$lockfile" ] || [ ! -f "$lockfile" ]; then
  printf 'WARNING: lockfile verification failed; emitting full doc\n' >&2
  emit_full_and_exit
fi
if ! exec {lfd}<>"$lockfile" 2>/dev/null; then
  lfd=""
  printf 'WARNING: failed to open lockfile; emitting full doc\n' >&2
  emit_full_and_exit
fi
if ! "$flock_bin" -x -w 5 "$lfd" 2>/dev/null; then
  printf 'WARNING: flock timeout; emitting full doc without caching\n' >&2
  emit_full_and_exit
fi

marker="$cache_dir/$key.$name"
if [ -L "$marker" ] || { [ -e "$marker" ] && [ ! -f "$marker" ]; }; then
  printf 'WARNING: refusing non-regular or symlink marker: %s\n' "$marker" >&2
  emit_full_and_exit
fi

if $ttl_valid && (( ttl_val > 0 )) && [ -f "$marker" ] && [ -r "$marker" ]; then
  m_epoch=""
  m_sha=""
  m_hhmm=""
  IFS=' ' read -r m_epoch m_sha m_hhmm _ <"$marker" || true
  if check_marker_fresh "$m_epoch" "$m_sha" "$m_hhmm" "$cur_sha" "$now_epoch" "$ttl_val"; then
    printf '[swarm-common:%s already loaded this session at %s — skip. After context compaction or in a subagent, run: load.sh %s --force]\n' "$name" "$m_hhmm" "$name"
    exit 0
  fi
fi

# 本文を先に出力してからマーカーを原子的に更新する（読み込み失敗時に虚偽キャッシュを残さない）
cat -- "$src"

if $ttl_valid; then
  if [ -L "$marker" ] || { [ -e "$marker" ] && [ ! -f "$marker" ]; }; then
    printf 'WARNING: refusing to overwrite non-regular or symlink marker: %s\n' "$marker" >&2
    exit 0
  fi
  if tmp_marker="$(umask 077 && mktemp "$cache_dir/.${key}.${name}.tmp.XXXXXX" 2>/dev/null)"; then
    if printf '%s %s %s\n' "$now_epoch" "$cur_sha" "$now_hhmm" >"$tmp_marker" 2>/dev/null; then
      if mv -fT -- "$tmp_marker" "$marker" 2>/dev/null; then
        tmp_marker=""
      elif [ ! -L "$marker" ] && [ ! -d "$marker" ] && mv -f -- "$tmp_marker" "$marker" 2>/dev/null; then
        tmp_marker=""
      else
        printf 'WARNING: failed to atomically update marker: %s\n' "$marker" >&2
      fi
    else
      printf 'WARNING: failed to write marker temp file\n' >&2
    fi
  else
    tmp_marker=""
    printf 'WARNING: failed to create marker temp file\n' >&2
  fi
fi
