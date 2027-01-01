#!/usr/bin/env bash
# swarm-* Skill の SKILL.stats.json へ実行結果を決定論的に記録する (LLM 不使用)。
# usage: stats-record.sh <skill> <ok|fail|partial> [duration_ms] [failure_signature] [called_by]
# 記録するのは件数・時間・失敗署名・呼び出し元のみ。プロンプト本文や秘密情報は書かない。
set -euo pipefail
umask 077

SCRIPT_DIR="$(dirname -- "${BASH_SOURCE[0]}")"
if [ ! -L "$SCRIPT_DIR/swarm-common-lib.sh" ] && [ -f "$SCRIPT_DIR/swarm-common-lib.sh" ]; then
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=swarm-common-lib.sh
  . "$SCRIPT_DIR/swarm-common-lib.sh"
fi
if [ ! -L "$SCRIPT_DIR/flock-guard-lib.sh" ] && [ -f "$SCRIPT_DIR/flock-guard-lib.sh" ]; then
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=flock-guard-lib.sh
  . "$SCRIPT_DIR/flock-guard-lib.sh"
fi

skill="${1:?usage: stats-record.sh <skill> <ok|fail|partial> [duration_ms] [signature] [called_by]}"
status="${2:?status required: ok|fail|partial}"
duration="${3:-0}"
signature="${4:-}"
called_by="${5:-}"

_validate_args() {
  local LC_ALL=C
  [[ "$skill" =~ ^swarm-[a-z-]+$ ]] || { echo "INVALID_SKILL: $skill" >&2; exit 1; }
  [[ "$status" =~ ^(ok|fail|partial)$ ]] || { echo "INVALID_STATUS: $status" >&2; exit 1; }
  [[ "$duration" =~ ^[0-9]{1,15}$ ]] || { echo "INVALID_DURATION: $duration" >&2; exit 1; }
  [[ -z "$called_by" || "$called_by" =~ ^(swarm-[a-z-]+|human)$ ]] || { echo "INVALID_CALLED_BY: $called_by" >&2; exit 1; }
  # 署名は短い識別子のみ (自由文・秘密の混入防止)。
  [[ -z "$signature" || "$signature" =~ ^[A-Za-z0-9_.:-]{1,64}$ ]] || { echo "INVALID_SIGNATURE (A-Za-z0-9_.:- 64字以内)" >&2; exit 1; }
}
_validate_args
duration=$((10#$duration))

command -v jq >/dev/null 2>&1 || { echo "jq not found; stats skipped" >&2; exit 0; }

root="$(cd -P -- "$SCRIPT_DIR/../.." && pwd -P)"
skill_dir="$root/$skill"
file="$skill_dir/SKILL.stats.json"
if [ -L "$skill_dir" ] || [ ! -d "$skill_dir" ] || [ -L "$file" ] || [ ! -f "$file" ]; then
  echo "NO_STATS_FILE: $file" >&2
  exit 1
fi

_stat_uid_mode() {
  local out=""
  if command -v stat >/dev/null 2>&1; then
    out=$(stat -c '%u %a' -- "$1" 2>/dev/null || stat -f '%u %Lp' -- "$1" 2>/dev/null || true)
  fi
  printf '%s' "$out"
}

_is_valid_octal_mode() {
  local LC_ALL=C
  [[ "$1" =~ ^[0-7]{3,4}$ ]]
}

_is_private_dir_0700() {
  local d="${1:-}" info="" uid="" mode="" my_uid="${EUID:-$(id -u)}"
  case "$d" in
    /*) ;;
    *) return 1 ;;
  esac
  [ ! -L "$d" ] && [ -d "$d" ] || return 1
  info=$(_stat_uid_mode "$d")
  read -r uid mode <<<"$info" || true
  [ -n "$uid" ] && [ "$uid" = "$my_uid" ] && [ "$mode" = "700" ]
}

_resolve_state_base() {
  if declare -F swarm_state_dir >/dev/null 2>&1; then
    swarm_state_dir
    return $?
  fi
  local dir
  if [ -n "${SWARM_STATE_DIR:-}" ]; then
    dir="$SWARM_STATE_DIR"
  elif [ -n "${HOME:-}" ]; then
    dir="$HOME"
    while [[ "$dir" == */ && "$dir" != "/" ]]; do
      dir="${dir%/}"
    done
    if [ "$dir" = "/" ]; then
      dir="/.claude/session-data/swarm"
    else
      dir="${dir}/.claude/session-data/swarm"
    fi
  else
    return 1
  fi
  case "$dir" in
    /*) ;;
    *) return 1 ;;
  esac
  while [[ "$dir" == */ && "$dir" != "/" ]]; do
    dir="${dir%/}"
  done
  printf '%s' "$dir"
}

_resolve_lockdir() {
  local cand="" state_base=""
  if [ -n "${XDG_RUNTIME_DIR:-}" ] && _is_private_dir_0700 "$XDG_RUNTIME_DIR"; then
    cand="${XDG_RUNTIME_DIR%/}/swarm"
    if [ ! -L "$cand" ]; then
      mkdir -p -- "$cand" 2>/dev/null || true
      if [ ! -L "$cand" ] && [ -d "$cand" ] && [ -O "$cand" ]; then
        chmod 0700 -- "$cand" 2>/dev/null || true
      fi
      if _is_private_dir_0700 "$cand"; then
        printf '%s' "$cand"
        return 0
      fi
    fi
  fi
  state_base="$(_resolve_state_base)" || return 1
  if [ -L "$state_base" ]; then
    return 1
  fi
  cand="$state_base/locks"
  if [ -L "$cand" ]; then
    return 1
  fi
  mkdir -p -- "$cand" 2>/dev/null || return 1
  if [ -L "$state_base" ] || [ ! -d "$state_base" ] || [ -L "$cand" ] || [ ! -d "$cand" ]; then
    return 1
  fi
  if [ -O "$cand" ]; then
    chmod 0700 -- "$cand" 2>/dev/null || true
  fi
  if ! _is_private_dir_0700 "$cand"; then
    return 1
  fi
  printf '%s' "$cand"
}

_require_flock_local() {
  if declare -F require_flock >/dev/null 2>&1; then
    require_flock "skill stats writes"
    return 0
  fi
  local fb=""
  fb=$(type -P flock 2>/dev/null || true)
  if [ -z "$fb" ] || [ ! -x "$fb" ]; then
    echo "FLOCK_MISSING: 'flock' is required to serialize skill stats writes but was not found on PATH." >&2
    exit 1
  fi
}

_close_fd_quiet() { # <fd_num>
  local fd="$1" saved_err=""
  exec {saved_err}>&2
  exec {fd}>&- 2>/dev/null || true
  exec 2>&"${saved_err}" {saved_err}>&-
}

_acquire_lock_local() { # <out_fd_var> <lockfile>
  local out_var="$1" lfile="$2" saved_err="" rc=0
  if declare -F flock_acquire_fd >/dev/null 2>&1; then
    exec {saved_err}>&2
    flock_acquire_fd "$out_var" "$lfile" 10 || rc=$?
    exec 2>&"${saved_err}" {saved_err}>&-
    return "$rc"
  fi
  local fb="" lfd=""
  fb=$(type -P flock 2>/dev/null) || return 1
  [ -n "$fb" ] && [ -x "$fb" ] || return 1
  if [ -L "$lfile" ] || [ -p "$lfile" ]; then
    return 1
  fi
  if [ -e "$lfile" ] && [ ! -f "$lfile" ]; then
    return 1
  fi
  command -v dd >/dev/null 2>&1 || return 1
  ( umask 077 && dd if=/dev/null of="$lfile" oflag=append,nofollow,nonblock conv=notrunc status=none ) 2>/dev/null || return 1
  if [ -L "$lfile" ] || [ -p "$lfile" ] || [ ! -f "$lfile" ]; then
    return 1
  fi
  exec {saved_err}>&2
  if ! exec {lfd}<>"$lfile" 2>/dev/null; then
    exec 2>&"${saved_err}" {saved_err}>&-
    return 1
  fi
  exec 2>&"${saved_err}" {saved_err}>&-
  if [ -e "/proc/self/fd/$lfd" ]; then
    if [ ! -f "/proc/self/fd/$lfd" ]; then
      _close_fd_quiet "$lfd"
      return 1
    fi
    if command -v stat >/dev/null 2>&1; then
      local fd_info="" path_info="" fd_uid="" fd_dev="" fd_ino="" p_uid="" p_dev="" p_ino=""
      fd_info=$(stat -L -c '%u %d %i' -- "/proc/self/fd/$lfd" 2>/dev/null || true)
      path_info=$(stat -c '%u %d %i' -- "$lfile" 2>/dev/null || true)
      read -r fd_uid fd_dev fd_ino <<<"$fd_info" || true
      read -r p_uid p_dev p_ino <<<"$path_info" || true
      if [ -z "$fd_uid" ] || [ -z "$p_dev" ] || \
         [ "$fd_uid" != "${EUID:-}" ] || \
         [ "$fd_uid" != "$p_uid" ] || \
         [ "$fd_dev" != "$p_dev" ] || \
         [ "$fd_ino" != "$p_ino" ]; then
        _close_fd_quiet "$lfd"
        return 1
      fi
    elif [ ! -O "/proc/self/fd/$lfd" ]; then
      _close_fd_quiet "$lfd"
      return 1
    fi
  fi
  "$fb" -x -w 10 -E 75 "$lfd" || rc=$?
  if [ "$rc" -ne 0 ]; then
    _close_fd_quiet "$lfd"
    return "$rc"
  fi
  printf -v "$out_var" '%s' "$lfd"
  return 0
}

_release_lock_local() { # <fd_var>
  local var="$1" fd="" saved_err="" rc=0
  if declare -F flock_release_fd >/dev/null 2>&1; then
    exec {saved_err}>&2
    flock_release_fd "$var" 2>/dev/null || rc=$?
    exec 2>&"${saved_err}" {saved_err}>&-
    return "$rc"
  fi
  fd="${!var:-}"
  if [ -n "$fd" ]; then
    _close_fd_quiet "$fd"
    printf -v "$var" ''
  fi
}

tmp=""
_cleanup() {
  if [ -n "$tmp" ]; then
    rm -f -- "$tmp" 2>/dev/null || true
  fi
  _release_lock_local _lock_fd 2>/dev/null || true
}
trap '_cleanup' EXIT

_require_flock_local
lockdir="$(_resolve_lockdir)" || { echo "UNSAFE_LOCK_DIR: failed to resolve private 0700 lock directory" >&2; exit 1; }
lockfile="$lockdir/swarm-stats-$skill.lock"
_acquire_lock_local _lock_fd "$lockfile" || { echo "LOCK_ACQUIRE_FAILED: failed to acquire lock '$lockfile'" >&2; exit 1; }

if [ -L "$file" ] || [ ! -f "$file" ]; then
  echo "NO_STATS_FILE: $file" >&2
  exit 1
fi

file_mode="0600"
if command -v stat >/dev/null 2>&1; then
  detected_mode=$(stat -c '%a' -- "$file" 2>/dev/null || stat -f '%Lp' -- "$file" 2>/dev/null || true)
  if _is_valid_octal_mode "$detected_mode"; then
    file_mode="$detected_mode"
  fi
fi

now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
tmp="$(umask 077 && mktemp "$skill_dir/.SKILL.stats.json.tmp.XXXXXX")"

jq --arg st "$status" --argjson d "$duration" --arg sig "$signature" \
   --arg cb "$called_by" --arg now "$now" '
  .metrics.execution_count += 1
  | (if $st == "ok" then .metrics.success_count += 1
     elif $st == "fail" then .metrics.failure_count += 1
     else .metrics.retry_count += 1 end)
  | .metrics.total_duration_ms += $d
  | .metrics.avg_duration_ms = (.metrics.total_duration_ms / .metrics.execution_count)
  | .metrics.min_duration_ms = (if .metrics.execution_count == 1 then $d else ([.metrics.min_duration_ms, $d] | min) end)
  | .metrics.max_duration_ms = ([.metrics.max_duration_ms, $d] | max)
  | .metrics.success_rate = (.metrics.success_count / .metrics.execution_count)
  | (if $cb != "" then .metrics.called_by = ((.metrics.called_by // {}) | .[$cb] = ((.[$cb] // 0) + 1)) else . end)
  | (if $sig != "" then
       .failure_signatures = (
         if any(.failure_signatures[]?; .signature == $sig)
         then (.failure_signatures | map(if .signature == $sig then .count += 1 | .last_seen = $now else . end))
         else (.failure_signatures + [{signature: $sig, count: 1, last_seen: $now}]) end)
     else . end)
  | .lifecycle.first_executed = (.lifecycle.first_executed // $now)
  | .lifecycle.last_executed = $now
  | .lifecycle.last_status = $st
' "$file" >"$tmp"
jq -e . "$tmp" >/dev/null
chmod -- "$file_mode" "$tmp"
if ! mv -fT -- "$tmp" "$file" 2>/dev/null; then
  if [ -L "$file" ] || [ -d "$file" ] || ! mv -f -- "$tmp" "$file"; then
    echo "STATS_WRITE_FAILED: failed to replace '$file'" >&2
    exit 1
  fi
fi
tmp=""
_release_lock_local _lock_fd
echo "stats recorded: $skill $status"
