#!/usr/bin/env bash
# hook結果(決定論的検証)とChecker判定の食い違いを機械的に検出する(SWARM.md §2「両者が食い違う場合は
# hook側を優先し、Checkerには理由を再提示させる」の既知の未機械化ギャップへの対応)。
# 判定そのものは上書きしない — 検出のみ。問題になるのは非対称な1パターン(hook=FAIL かつ
# Checker=PASS、Checkerが誤って甘く判定したケース)のみで、hook=PASS/Checker=FAILは通常の
# 不合格フロー(次試行)であり矛盾ではない。
#
# 状態ディレクトリ解決順(symlink / 他ユーザー所有 / group-or-world writable は fail-closed):
#   1. $(swarm_state_dir)/verify/${CLAUDE_CODE_SESSION_ID:-manual}
#   2. $XDG_RUNTIME_DIR/swarm/verify/${CLAUDE_CODE_SESSION_ID:-manual} (0700 / EUID / !symlink)
#   3. /tmp/${CLAUDE_CODE_SESSION_ID:-manual}/swarm (後方互換フォールバック、所有権+非書込検証必須)
# 各ディレクトリに以下2ファイルを書いてから本スクリプトを呼ぶ:
#   task-<id>-hook-result     (PASS|FAIL の1行、<=64B、regular file)
#   task-<id>-checker-verdict (PASS|FAIL の1行、<=64B、regular file)
# usage: verify-consistency.sh <task-id>
set -euo pipefail

self_path="${BASH_SOURCE[0]}"
if command -v readlink >/dev/null 2>&1; then
  resolved_self=$(readlink -f -- "$self_path" 2>/dev/null || printf '%s' "$self_path")
else
  resolved_self="$self_path"
fi
HERE="$(CDPATH='' cd -P -- "$(dirname -- "$resolved_self")" && pwd -P)"
common_lib="$HERE/swarm-common-lib.sh"
if [ ! -L "$common_lib" ] && [ -f "$common_lib" ]; then
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=swarm-common-lib.sh
  . "$common_lib"
fi

task="${1:-}"
if [ -z "$task" ]; then
  echo "usage: verify-consistency.sh <task-id>" >&2
  exit 1
fi

_is_valid_task() {
  local LC_ALL=C
  [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] && [[ "$1" != *..* ]]
}

_is_valid_session() {
  local LC_ALL=C
  [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$ ]] && [[ "$1" != *..* ]]
}

if ! _is_valid_task "$task"; then
  echo "INVALID: task-id must match ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ without '..'" >&2
  exit 1
fi

session="${CLAUDE_CODE_SESSION_ID:-manual}"
if ! _is_valid_session "$session"; then
  echo "INVALID: CLAUDE_CODE_SESSION_ID must match ^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$ without '..'" >&2
  exit 1
fi

my_uid="${EUID:-}"
if [[ ! "$my_uid" =~ ^[0-9]+$ ]]; then
  my_uid=$(id -u 2>/dev/null || true)
fi
if [[ ! "$my_uid" =~ ^[0-9]+$ ]]; then
  echo "UNSAFE_STATE_DIR: unable to determine current UID" >&2
  exit 1
fi
my_uid=$((10#$my_uid))

_stat_dir_uid_mode() {
  local d="$1"
  command -v stat >/dev/null 2>&1 || return 1
  stat -c '%u %a' -- "$d" 2>/dev/null || stat -f '%u %Lp' -- "$d" 2>/dev/null
}

_dir_is_private_0700() {
  local d="$1" st uid mode
  local LC_ALL=C
  [ -n "$d" ] && [ ! -L "$d" ] && [ -d "$d" ] || return 1
  st=$(_stat_dir_uid_mode "$d") || return 1
  uid="${st%% *}"
  mode="${st#* }"
  [[ "$uid" =~ ^[0-9]+$ ]] && [[ "$mode" =~ ^[0-7]{1,4}$ ]] || return 1
  [ "$((10#$uid))" -eq "$my_uid" ] && [ "$((8#$mode))" -eq "$((8#700))" ]
}

_dir_is_owned_no_gw_write() {
  local d="$1" st uid mode
  local LC_ALL=C
  [ -n "$d" ] && [ ! -L "$d" ] && [ -d "$d" ] || return 1
  st=$(_stat_dir_uid_mode "$d") || return 1
  uid="${st%% *}"
  mode="${st#* }"
  [[ "$uid" =~ ^[0-9]+$ ]] && [[ "$mode" =~ ^[0-7]{1,4}$ ]] || return 1
  [ "$((10#$uid))" -eq "$my_uid" ] && [ "$((8#$mode & 8#022))" -eq 0 ]
}

_has_any_verdict() {
  local d="$1"
  [ -e "$d/task-$task-hook-result" ] || [ -L "$d/task-$task-hook-result" ] || \
    [ -e "$d/task-$task-checker-verdict" ] || [ -L "$d/task-$task-checker-verdict" ]
}

state_base=""
if command -v swarm_state_dir >/dev/null 2>&1; then
  state_base=$(swarm_state_dir 2>/dev/null || true)
elif [ -n "${SWARM_STATE_DIR:-}" ] && [[ "$SWARM_STATE_DIR" == /* ]]; then
  state_base="$SWARM_STATE_DIR"
  while [[ "$state_base" == */ && "$state_base" != "/" ]]; do
    state_base="${state_base%/}"
  done
elif [ -n "${HOME:-}" ] && [[ "$HOME" == /* ]]; then
  home_clean="$HOME"
  while [[ "$home_clean" == */ && "$home_clean" != "/" ]]; do
    home_clean="${home_clean%/}"
  done
  if [ "$home_clean" = "/" ]; then
    state_base="/.claude/session-data/swarm"
  else
    state_base="${home_clean}/.claude/session-data/swarm"
  fi
fi

base=""
primary_base=""
xdg_base=""
tmp_parent="/tmp/$session"
tmp_base="$tmp_parent/swarm"

# Tier 1: primary $(swarm_state_dir)/verify/${session}
if [ -n "$state_base" ]; then
  primary_verify="$state_base/verify"
  primary_base="$primary_verify/$session"
  if [ -L "$state_base" ] || [ -L "$primary_verify" ] || [ -L "$primary_base" ]; then
    echo "UNSAFE_STATE_DIR: refusing symlink in primary state path $primary_base" >&2
    exit 1
  fi
  if [ -e "$primary_verify" ] && ! _dir_is_owned_no_gw_write "$primary_verify"; then
    echo "UNSAFE_STATE_DIR: unsafe ownership or permissions on $primary_verify" >&2
    exit 1
  fi
  if [ -e "$primary_base" ]; then
    if ! _dir_is_owned_no_gw_write "$primary_base"; then
      echo "UNSAFE_STATE_DIR: unsafe ownership or permissions on $primary_base" >&2
      exit 1
    fi
    if _has_any_verdict "$primary_base"; then
      base="$primary_base"
    fi
  fi
fi

# Tier 2: validated XDG_RUNTIME_DIR/swarm/verify/${session}
if [ -z "$base" ] && [ -n "${XDG_RUNTIME_DIR:-}" ] && [[ "$XDG_RUNTIME_DIR" == /* ]]; then
  xdg_root="$XDG_RUNTIME_DIR"
  while [[ "$xdg_root" == */ && "$xdg_root" != "/" ]]; do
    xdg_root="${xdg_root%/}"
  done
  if _dir_is_private_0700 "$xdg_root"; then
    xdg_swarm="$xdg_root/swarm"
    xdg_verify="$xdg_swarm/verify"
    xdg_base="$xdg_verify/$session"
    if [ -L "$xdg_swarm" ] || [ -L "$xdg_verify" ] || [ -L "$xdg_base" ]; then
      echo "UNSAFE_STATE_DIR: refusing symlink in XDG state path $xdg_base" >&2
      exit 1
    fi
    if [ -e "$xdg_swarm" ] && ! _dir_is_owned_no_gw_write "$xdg_swarm"; then
      echo "UNSAFE_STATE_DIR: unsafe ownership or permissions on $xdg_swarm" >&2
      exit 1
    fi
    if [ -e "$xdg_verify" ] && ! _dir_is_owned_no_gw_write "$xdg_verify"; then
      echo "UNSAFE_STATE_DIR: unsafe ownership or permissions on $xdg_verify" >&2
      exit 1
    fi
    if [ -e "$xdg_base" ]; then
      if ! _dir_is_owned_no_gw_write "$xdg_base"; then
        echo "UNSAFE_STATE_DIR: unsafe ownership or permissions on $xdg_base" >&2
        exit 1
      fi
      if _has_any_verdict "$xdg_base"; then
        base="$xdg_base"
      fi
    fi
  fi
fi

# Tier 3: backward-compat fallback /tmp/${session}/swarm (strictly verified)
if [ -z "$base" ]; then
  if [ -L "$tmp_parent" ] || [ -L "$tmp_base" ]; then
    echo "UNSAFE_STATE_DIR: refusing symlink in fallback state path $tmp_base" >&2
    exit 1
  fi
  if [ -e "$tmp_parent" ]; then
    if ! _dir_is_owned_no_gw_write "$tmp_parent"; then
      echo "UNSAFE_STATE_DIR: unsafe ownership or permissions on $tmp_parent" >&2
      exit 1
    fi
    if [ -e "$tmp_base" ]; then
      if ! _dir_is_owned_no_gw_write "$tmp_base"; then
        echo "UNSAFE_STATE_DIR: unsafe ownership or permissions on $tmp_base" >&2
        exit 1
      fi
      if _has_any_verdict "$tmp_base"; then
        base="$tmp_base"
      fi
    fi
  fi
fi

if [ -z "$base" ]; then
  if [ -n "$primary_base" ]; then
    base="$primary_base"
  elif [ -n "$xdg_base" ]; then
    base="$xdg_base"
  else
    base="$tmp_base"
  fi
fi

hook_file="$base/task-$task-hook-result"
checker_file="$base/task-$task-checker-verdict"

_verify_regular_verdict_file() {
  local f="$1" st f_uid f_nlink f_size
  local LC_ALL=C
  if [ -L "$f" ]; then
    echo "UNSAFE_STATE_FILE: refusing symlink $f" >&2
    exit 1
  fi
  if [ ! -e "$f" ]; then
    echo "INCOMPLETE: missing state file $f — write hook-result and checker-verdict before calling verify-consistency.sh" >&2
    exit 1
  fi
  if [ ! -f "$f" ]; then
    echo "UNSAFE_STATE_FILE: not a regular file $f" >&2
    exit 1
  fi
  if ! command -v stat >/dev/null 2>&1; then
    echo "UNSAFE_STATE_FILE: stat unavailable to verify $f" >&2
    exit 1
  fi
  st=$(stat -c '%u %h %s' -- "$f" 2>/dev/null || stat -f '%u %l %z' -- "$f" 2>/dev/null || true)
  f_uid="${st%% *}"
  st="${st#* }"
  f_nlink="${st%% *}"
  f_size="${st#* }"
  if [[ ! "$f_uid" =~ ^[0-9]+$ ]] || [[ ! "$f_nlink" =~ ^[0-9]+$ ]] || [[ ! "$f_size" =~ ^[0-9]+$ ]]; then
    echo "UNSAFE_STATE_FILE: unable to stat $f" >&2
    exit 1
  fi
  if [ "$((10#$f_uid))" -ne "$my_uid" ]; then
    echo "UNSAFE_STATE_FILE: unexpected owner on $f" >&2
    exit 1
  fi
  if [ "$((10#$f_nlink))" -ne 1 ]; then
    echo "UNSAFE_STATE_FILE: unexpected hardlink count on $f" >&2
    exit 1
  fi
  if (( ${#f_size} > 10 || 10#$f_size > 64 )); then
    echo "UNSAFE_STATE_FILE: file exceeds 64-byte limit $f" >&2
    exit 1
  fi
}

for f in "$hook_file" "$checker_file"; do
  _verify_regular_verdict_file "$f"
done

hook_result=$(head -c 64 -- "$hook_file" | tr -d '[:space:]')
checker_verdict=$(head -c 64 -- "$checker_file" | tr -d '[:space:]')

case "$hook_result" in
  PASS | FAIL) ;;
  *)
    echo "INVALID: hook-result must be PASS or FAIL, got '$hook_result'" >&2
    exit 1
    ;;
esac
case "$checker_verdict" in
  PASS | FAIL) ;;
  *)
    echo "INVALID: checker-verdict must be PASS or FAIL, got '$checker_verdict'" >&2
    exit 1
    ;;
esac

if [ "$hook_result" = "FAIL" ] && [ "$checker_verdict" = "PASS" ]; then
  echo "CONTRADICTION: hook=FAIL but Checker=PASS (task=$task) — hookが第一権威(SWARM.md §2)。Checkerの合格判定は無効。矛盾点を提示して再判定させよ。" >&2
  exit 1
fi

echo "CONSISTENT: hook=$hook_result checker=$checker_verdict (task=$task)"
