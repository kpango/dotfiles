#!/usr/bin/env bash
# swarm-implement/scripts/budget-guard.sh・swarm-loop/scripts/self-improve-register.sh・
# swarm-meta/scripts/harness-record.sh の全てが source する単一ソース。3箇所に同一の
# flock 存在ガード + メッセージ・動的 FD ロック取得ヘルパを重複させない
# (write-scope-lib.sh と同じ「1箇所修正」パターン)。
# 本ライブラリは単独コピーされるテスト(test-self-improve-register.sh 等)があるため
# 自己完結とし、他ライブラリを source しない。また sourced 前提のためトップレベルで
# `set -e` / `set -u` を張らない。
#
# flock (util-linux) が PATH に無い環境 (例: Homebrew 未導入の macOS) では `flock -x <fd>` が
# exit 127 でクラッシュしうる。書き込み (カウンタ/registry への追記等) の前に fail-closed で
# 検出するために各呼び出し元が require_flock を呼ぶ (flock 存在時の挙動はここでは変更しない)。
#
# Homebrew での修正 (Homebrew の一次ソースで検証済み): util-linux は
# `keg_only :shadowed_by_macos` (Formula/u/util-linux.rb) であり、デフォルト prefix への
# シンボリックリンク配置は Homebrew 側の cmd/link.rb がそもそも拒否する (force指定でも効果なし)。
# 正しい修正は 'brew install flock' (非keg-only の単体formula。同ファイルの
# `conflicts_with "flock"` が示す通り util-linux 自体も flock バイナリを提供するが、使うには
# prefix 経由 PATH が必要) か、util-linux を prefix 経由 PATH で使うこと。

if [[ "${BASH_SOURCE[0]:-}" != "${0:-}" ]]; then
  if [[ "${_FLOCK_GUARD_LIB_LOADED:-0}" == "1" ]]; then
    return 0
  fi
  _FLOCK_GUARD_LIB_LOADED=1
fi

# PATH 上に実行可能な外部 flock バイナリが存在するか検査する (shell 関数 / alias による
# シャドーイングを排し、/usr/bin/flock 等へのフォールバックも行わない)。
flock_available() {
  local flock_bin
  flock_bin=$(type -P flock 2>/dev/null) || return 1
  [ -n "$flock_bin" ] && [ -x "$flock_bin" ]
}

require_flock() { # <context-noun> (例: "budget-counter writes" / "registry writes")
  local noun="${1:-locked operations}"
  if ! flock_available; then
    echo "FLOCK_MISSING: 'flock' is required to serialize $noun but was not found on PATH. Install it: on macOS run 'brew install flock' (simplest fix), or install util-linux via 'brew install util-linux' and add \"\$(brew --prefix util-linux)/bin\" to PATH (util-linux is keg-only/shadowed on macOS and does not support Homebrew's default symlink placement), or run this on Linux/NixOS where flock ships by default." >&2
    exit 1
  fi
}

# 内部ヘルパ: 呼び出し元の FD 2 (stderr) を保存・復元しながら lockfile を動的 FD で開く。
# 呼び出し元が FD 2 を閉じた状態 (2>&-) で入った場合も EBADF や FD リークを起こさない。
_fg_open_lock_fd() { # <lockfile> -> sets caller-local _fg_lfd
  local _fg_path="$1" _fg_saved_err="" _fg_had_err=0 _fg_open_rc=0
  if [ -e /proc/self/fd/2 ] || [ -e /dev/fd/2 ]; then
    if exec {_fg_saved_err}>&2; then
      _fg_had_err=1
    fi
  fi
  if ! exec 2>/dev/null {_fg_lfd}<>"$_fg_path"; then
    _fg_open_rc=1
  fi
  if [ "$_fg_had_err" -eq 1 ]; then
    exec 2>&"$_fg_saved_err" {_fg_saved_err}>&-
  else
    exec 2>&-
  fi
  return "$_fg_open_rc"
}

# 内部ヘルパ: 呼び出し元の FD 2 を破壊せずに動的 FD を閉じる。
_fg_close_fd() { # <fd_num>
  local _fg_cfd="$1" _fg_saved_err="" _fg_had_err=0
  if [ -e /proc/self/fd/2 ] || [ -e /dev/fd/2 ]; then
    if exec {_fg_saved_err}>&2; then
      _fg_had_err=1
    fi
  fi
  exec 2>/dev/null {_fg_cfd}>&- || true
  if [ "$_fg_had_err" -eq 1 ]; then
    exec 2>&"$_fg_saved_err" {_fg_saved_err}>&-
  else
    exec 2>&-
  fi
  return 0
}

# 動的 FD (exec {_fg_lfd}<>, Bash >= 4.1 必須) と有限タイムアウトで排他ロックを取得し、取得した FD 番号を
# <out_fd_var> へ格納する。symlink / FIFO / 非通常ファイル / symlink 親ディレクトリを拒否する。
flock_acquire_fd() { # <out_fd_var> <lockfile> [timeout_sec]
  local _fg_out_var="${1:-}" _fg_lockfile="${2:-}" _fg_timeout="${3:-${SWARM_LOCK_TIMEOUT:-10}}"
  local LC_ALL=C

  if [ "${BASH_VERSINFO[0]:-0}" -lt 4 ] || { [ "${BASH_VERSINFO[0]:-0}" -eq 4 ] && [ "${BASH_VERSINFO[1]:-0}" -lt 1 ]; }; then
    return 1
  fi
  if [[ ! "$_fg_out_var" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || [[ "$_fg_out_var" == _fg_* ]] || [[ "$_fg_out_var" == "LC_ALL" ]]; then
    return 1
  fi
  [ -n "$_fg_lockfile" ] || return 1
  if [[ ! "$_fg_timeout" =~ ^[0-9]+$ ]] || (( ${#_fg_timeout} > 9 || 10#$_fg_timeout < 1 )); then
    return 1
  fi
  _fg_timeout=$((10#$_fg_timeout))

  local _fg_flock_bin
  _fg_flock_bin=$(type -P flock 2>/dev/null) || return 1
  [ -n "$_fg_flock_bin" ] && [ -x "$_fg_flock_bin" ] || return 1

  local _fg_dir _fg_base
  if [[ "$_fg_lockfile" == */* ]]; then
    _fg_dir="${_fg_lockfile%/*}"
    [ -n "$_fg_dir" ] || _fg_dir="/"
    _fg_base="${_fg_lockfile##*/}"
  else
    _fg_dir="."
    _fg_base="$_fg_lockfile"
  fi
  [ -n "$_fg_base" ] && [ "$_fg_base" != "." ] && [ "$_fg_base" != ".." ] || return 1
  [ ! -L "$_fg_dir" ] && [ -d "$_fg_dir" ] || return 1

  if [ -L "$_fg_lockfile" ] || [ -p "$_fg_lockfile" ]; then
    return 1
  fi
  if [ -e "$_fg_lockfile" ] && [ ! -f "$_fg_lockfile" ]; then
    return 1
  fi

  if command -v dd >/dev/null 2>&1 && dd if=/dev/null of=/dev/null oflag=nonblock status=none 2>/dev/null; then
    ( umask 077 && dd if=/dev/null of="$_fg_lockfile" oflag=append,nofollow,nonblock conv=notrunc status=none ) 2>/dev/null || return 1
  else
    if [ ! -e "$_fg_lockfile" ] && [ ! -L "$_fg_lockfile" ]; then
      ( umask 077; set -C; : >"$_fg_lockfile" ) 2>/dev/null || [ -f "$_fg_lockfile" ] || return 1
    fi
  fi

  if [ -L "$_fg_lockfile" ] || [ -p "$_fg_lockfile" ] || [ ! -f "$_fg_lockfile" ]; then
    return 1
  fi

  local _fg_lfd=""
  if ! _fg_open_lock_fd "$_fg_lockfile"; then
    return 1
  fi

  if [ -e "/proc/self/fd/$_fg_lfd" ]; then
    if [ ! -f "/proc/self/fd/$_fg_lfd" ]; then
      _fg_close_fd "$_fg_lfd"
      return 1
    fi
    if command -v stat >/dev/null 2>&1; then
      local _fg_fd_info="" _fg_path_info=""
      local _fg_fd_uid="" _fg_fd_dev="" _fg_fd_ino=""
      local _fg_path_uid="" _fg_path_dev="" _fg_path_ino=""
      if _fg_fd_info=$(stat -L -c '%u %d %i' -- "/proc/self/fd/$_fg_lfd" 2>/dev/null) && [ -n "$_fg_fd_info" ]; then
        _fg_path_info=$(stat -c '%u %d %i' -- "$_fg_lockfile" 2>/dev/null || true)
      elif _fg_fd_info=$(stat -L -f '%u %d %i' -- "/proc/self/fd/$_fg_lfd" 2>/dev/null) && [ -n "$_fg_fd_info" ]; then
        _fg_path_info=$(stat -f '%u %d %i' -- "$_fg_lockfile" 2>/dev/null || true)
      else
        _fg_fd_info=""
      fi
      if [ -n "$_fg_fd_info" ]; then
        read -r _fg_fd_uid _fg_fd_dev _fg_fd_ino <<<"$_fg_fd_info" || true
        read -r _fg_path_uid _fg_path_dev _fg_path_ino <<<"$_fg_path_info" || true
        if [ -z "$_fg_fd_uid" ] || [ -z "$_fg_path_dev" ] || \
           [ "$_fg_fd_uid" != "${EUID:-}" ] || \
           [ "$_fg_fd_uid" != "$_fg_path_uid" ] || \
           [ "$_fg_fd_dev" != "$_fg_path_dev" ] || \
           [ "$_fg_fd_ino" != "$_fg_path_ino" ]; then
          _fg_close_fd "$_fg_lfd"
          return 1
        fi
      elif [ ! -O "/proc/self/fd/$_fg_lfd" ]; then
        _fg_close_fd "$_fg_lfd"
        return 1
      fi
    elif [ ! -O "/proc/self/fd/$_fg_lfd" ]; then
      _fg_close_fd "$_fg_lfd"
      return 1
    fi
  fi

  local _fg_rc=0
  "$_fg_flock_bin" -x -w "$_fg_timeout" -E 75 "$_fg_lfd" || _fg_rc=$?
  if [ "$_fg_rc" -ne 0 ]; then
    _fg_close_fd "$_fg_lfd"
    return "$_fg_rc"
  fi

  printf -v "$_fg_out_var" '%s' "$_fg_lfd"
  return 0
}

# flock_acquire_fd で取得した動的 FD を閉じ、変数をクリアする。
flock_release_fd() { # <fd_var>
  local _fg_var="${1:-}" _fg_fd=""
  local LC_ALL=C
  if [[ ! "$_fg_var" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || [[ "$_fg_var" == _fg_* ]] || [[ "$_fg_var" == "LC_ALL" ]]; then
    return 1
  fi
  _fg_fd="${!_fg_var:-}"
  if [ -z "$_fg_fd" ]; then
    return 0
  fi
  if [[ ! "$_fg_fd" =~ ^[0-9]+$ ]] || (( ${#_fg_fd} > 6 || 10#$_fg_fd < 3 )); then
    return 1
  fi
  _fg_close_fd "$_fg_fd"
  printf -v "$_fg_var" ''
  return 0
}
