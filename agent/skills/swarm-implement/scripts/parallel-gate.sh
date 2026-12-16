#!/usr/bin/env bash
# swarm-parallel-gate.sh (hook) が作るスロットファイルの解放・状態確認用。
# タスクのMaker/Checker/Fixerループが完全に終わった時点(完了処理 or ESCALATE)で
# --release を呼ぶ(worktree-release.sh / mission-cleanup.sh と同じ「オーケストレーターが
# 明示的にライフサイクルを終端する」設計)。呼び忘れてもhook側のTTL(既定1800s)で自動失効する。
# usage: parallel-gate.sh --release <task-id>
#        parallel-gate.sh --status
set -euo pipefail
umask 077

SCRIPT_DIR="$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source-path=SCRIPTDIR
# shellcheck source=swarm-common-lib.sh
. "$SCRIPT_DIR/swarm-common-lib.sh"
# shellcheck source=flock-guard-lib.sh
. "$SCRIPT_DIR/flock-guard-lib.sh"

swarm_dir="$(swarm_state_dir)"
slots_dir="$swarm_dir/.parallel-slots"
# CRITICAL: lockfile MUST live outside $slots_dir so slot counts in $slots_dir exclude it.
lock_file="$swarm_dir/.parallel-slots.lock"

# PARALLEL_GATE_MAX_SLOTS / PARALLEL_GATE_TTL_SECONDS の単一ソース (fable-budget.conf)。
swarm_load_budget_conf
: "${PARALLEL_GATE_MAX_SLOTS:=3}" "${PARALLEL_GATE_TTL_SECONDS:=1800}"

_release_slots_lock() {
  local saved_err=""
  exec {saved_err}>&2
  flock_release_fd _lock_fd 2>/dev/null || true
  exec 2>&"${saved_err}" {saved_err}>&-
}
trap '_release_slots_lock' EXIT

_is_valid_task_id() {
  local LC_ALL=C
  [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] && [[ "$1" != *..* ]]
}

_is_valid_epoch() {
  local LC_ALL=C
  [[ "$1" =~ ^[0-9]+$ ]] && (( ${#1} <= 18 ))
}

_file_mtime() {
  local mt=""
  if command -v stat >/dev/null 2>&1; then
    mt=$(stat -c '%Y' -- "$1" 2>/dev/null || stat -f '%m' -- "$1" 2>/dev/null || true)
  fi
  printf '%s' "$mt"
}

_ensure_state_dir() {
  if [ -L "$swarm_dir" ]; then
    echo "UNSAFE_STATE_DIR: refusing symlinked state dir '$swarm_dir'" >&2
    exit 1
  fi
  mkdir -p -- "$swarm_dir"
  if [ -L "$swarm_dir" ] || [ ! -d "$swarm_dir" ]; then
    echo "UNSAFE_STATE_DIR: invalid state dir '$swarm_dir'" >&2
    exit 1
  fi
}

_acquire_slots_lock() {
  local saved_err="" rc=0
  if [ -L "$lock_file" ]; then
    echo "UNSAFE_LOCKFILE: refusing symlinked lockfile '$lock_file'" >&2
    exit 1
  fi
  if flock_available; then
    exec {saved_err}>&2
    flock_acquire_fd _lock_fd "$lock_file" || rc=$?
    exec 2>&"${saved_err}" {saved_err}>&-
    if [ "$rc" -ne 0 ]; then
      echo "LOCK_ACQUIRE_FAILED: failed to acquire lock '$lock_file'" >&2
      exit 1
    fi
  fi
}

case "${1:-}" in
--release)
  task_id="${2:?usage: parallel-gate.sh --release <task-id>}"
  if ! _is_valid_task_id "$task_id"; then
    echo "INVALID_TASK_ID: task-id '$task_id' must match ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\$ without '..'" >&2
    exit 1
  fi
  _ensure_state_dir
  if [ -L "$slots_dir" ]; then
    echo "UNSAFE_SLOTS_DIR: refusing symlinked slots dir '$slots_dir'" >&2
    exit 1
  fi
  _acquire_slots_lock
  if [ -L "$slots_dir" ]; then
    echo "UNSAFE_SLOTS_DIR: refusing symlinked slots dir '$slots_dir'" >&2
    exit 1
  fi
  if [ -d "$slots_dir" ]; then
    slot_file="$slots_dir/$task_id"
    if [ -L "$slot_file" ]; then
      echo "UNSAFE_SLOT_FILE: refusing symlinked slot file '$slot_file'" >&2
      exit 1
    fi
    rm -f -- "$slot_file"
  fi
  _release_slots_lock
  echo "released slot for task '$task_id'"
  ;;
--status)
  _ensure_state_dir
  if [ -L "$slots_dir" ]; then
    echo "UNSAFE_SLOTS_DIR: refusing symlinked slots dir '$slots_dir'" >&2
    exit 1
  fi
  mkdir -p -- "$slots_dir"
  if [ -L "$slots_dir" ] || [ ! -d "$slots_dir" ]; then
    echo "UNSAFE_SLOTS_DIR: invalid slots dir '$slots_dir'" >&2
    exit 1
  fi
  _acquire_slots_lock
  if [ -L "$slots_dir" ] || [ ! -d "$slots_dir" ]; then
    echo "UNSAFE_SLOTS_DIR: invalid slots dir '$slots_dir'" >&2
    exit 1
  fi
  now=$(date +%s)
  active_slots=()
  shopt -s nullglob dotglob
  for sf in "$slots_dir"/*; do
    if [ -L "$sf" ] || [ ! -f "$sf" ]; then
      continue
    fi
    mt=$(_file_mtime "$sf")
    if _is_valid_epoch "$mt" && [ $((now - 10#$mt)) -ge "$PARALLEL_GATE_TTL_SECONDS" ]; then
      rm -f -- "$sf" 2>/dev/null || true
      continue
    fi
    active_slots+=("${sf##*/}")
  done
  shopt -u nullglob dotglob
  _release_slots_lock
  echo "active slots: ${#active_slots[@]}/$PARALLEL_GATE_MAX_SLOTS"
  if (( ${#active_slots[@]} > 0 )); then
    for name in "${active_slots[@]}"; do
      printf '  %s\n' "$name"
    done
  fi
  ;;
*)
  echo "usage: parallel-gate.sh --release <task-id> | --status" >&2
  exit 1
  ;;
esac
