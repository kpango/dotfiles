#!/usr/bin/env bash
# trail-guard — transparent `trail` wrapper that keeps `trail init` away from
# dotfiles-authored skill files.
#
# Why this exists: `trail init` rewrites `~/.claude/skills/trail/SKILL.md` (and
# `~/.gemini/skills/trail/SKILL.md`) with upstream's own description, which is
# far longer than the repo-wide 160-character catalog limit. On this machine
# both paths are symlinks into `agent/skills/` of the dotfiles checkout, so an
# upstream rewrite silently corrupts a tracked, protected file and fails
# `agent/scripts/test-catalog-health.sh`.
#
# The wrapper snapshots `agent/skills/trail/SKILL.md` (in both the target repo
# and the canonical targets of `~/.claude/skills/trail/SKILL.md` and
# `~/.gemini/skills/trail/SKILL.md`) plus `CLAUDE.md`/`GEMINI.md` symlinks in
# the target repo, runs the real CLI unchanged for `init`/`build`, and
# atomically restores them if clobbered. Every other subcommand is exec'd as-is
# with DO_NOT_TRACK exported (without leaking _TRAIL_GUARD_ACTIVE).
# There is no way to make the file unwritable for a checkout owned by the same
# user; this is the restore guard, not a filesystem lock.
#
# env:
#   TRAIL_REAL_BIN   absolute path to the real trail binary (default: first
#                    `trail` on absolute PATH entries that is not this wrapper)
#
# usage: installed as ~/.local/bin/trail (Makefile.d/install.mk DOTFILES_MAP).
set -euo pipefail
shopt -s assoc_expand_once 2>/dev/null || true

if [ "${_TRAIL_GUARD_ACTIVE:-0}" = "1" ]; then
  echo "trail-guard: recursion detected (_TRAIL_GUARD_ACTIVE=1)" >&2
  exit 126
fi
export DO_NOT_TRACK="${DO_NOT_TRACK:-1}"

protected_rel="agent/skills/trail/SKILL.md"
self="${BASH_SOURCE[0]}"

real=""
if [ -n "${TRAIL_REAL_BIN:-}" ]; then
  real="$TRAIL_REAL_BIN"
  if ! { [[ "$real" == /* ]] && [ -f "$real" ] && [ -x "$real" ] && ! [ "$real" -ef "$self" ]; }; then
    echo "trail-guard: invalid TRAIL_REAL_BIN '$real' (must be an absolute executable regular file, not self)" >&2
    exit 127
  fi
else
  IFS=: read -r -a path_dirs <<<"${PATH:-}"
  for d in "${path_dirs[@]}"; do
    [[ "$d" == /* ]] || continue
    cand="${d%/}/trail"
    [ -f "$cand" ] && [ -x "$cand" ] || continue
    if [ "$cand" -ef "$self" ]; then
      continue
    fi
    real="$cand"
    break
  done
fi

if [ -z "$real" ]; then
  echo "trail-guard: no real trail binary found on PATH (set TRAIL_REAL_BIN)" >&2
  exit 127
fi

args=("$@")
is_guarded=0
subcmd=""
subcmd_idx=-1
target="."
prev_was_unknown_flag=0
i=0
while [ "$i" -lt "${#args[@]}" ]; do
  a="${args[$i]}"
  case "$a" in
    init|build)
      is_guarded=1
      subcmd="$a"
      subcmd_idx="$i"
      break
      ;;
    --)
      break
      ;;
    -C|--cwd|--dir|--root|--project|--repo)
      prev_was_unknown_flag=0
      if [ $((i + 1)) -lt "${#args[@]}" ]; then
        next="${args[$((i + 1))]}"
        [ -d "$next" ] && target="$next"
        i=$((i + 2))
        continue
      fi
      ;;
    -C=*|--cwd=*|--dir=*|--root=*|--project=*|--repo=*)
      prev_was_unknown_flag=0
      val="${a#*=}"
      [ -d "$val" ] && target="$val"
      ;;
    --config|--path|--output|--format|--log-level|--profile|--server|--agents)
      prev_was_unknown_flag=0
      if [ $((i + 1)) -lt "${#args[@]}" ]; then
        i=$((i + 2))
        continue
      fi
      ;;
    --*=*)
      prev_was_unknown_flag=0
      ;;
    -*)
      prev_was_unknown_flag=1
      ;;
    *)
      if [ "$prev_was_unknown_flag" -eq 1 ]; then
        prev_was_unknown_flag=0
      else
        break
      fi
      ;;
  esac
  i=$((i + 1))
done

if [ "$is_guarded" -eq 0 ]; then
  exec "$real" "$@"
fi

# Pick the init/build target: honor explicit dir options or positional directory args,
# skipping values of non-directory options so e.g. `trail init --output build` does not
# misidentify `./build` as the repo target.
i=$((subcmd_idx + 1))
while [ "$i" -lt "${#args[@]}" ]; do
  a="${args[$i]}"
  case "$a" in
    --)
      i=$((i + 1))
      while [ "$i" -lt "${#args[@]}" ]; do
        [ -d "${args[$i]}" ] && target="${args[$i]}"
        i=$((i + 1))
      done
      break
      ;;
    -C|--cwd|--dir|--root|--project|--repo)
      if [ $((i + 1)) -lt "${#args[@]}" ]; then
        [ -d "${args[$((i + 1))]}" ] && target="${args[$((i + 1))]}"
        i=$((i + 2))
        continue
      fi
      ;;
    -C=*|--cwd=*|--dir=*|--root=*|--project=*|--repo=*)
      val="${a#*=}"
      [ -d "$val" ] && target="$val"
      ;;
    --config|--path|--output|--format|--log-level|--profile|--server|--agents|--exclude|--include|--ignore|-o|-f|-c)
      if [ $((i + 1)) -lt "${#args[@]}" ]; then
        i=$((i + 2))
        continue
      fi
      ;;
    -*) ;;
    *) [ -d "$a" ] && target="$a" ;;
  esac
  i=$((i + 1))
done

repo_root="$(env -u GIT_DIR -u GIT_WORK_TREE git -C "$target" rev-parse --show-toplevel 2>/dev/null || true)"

snapshot_dir=""
stage_dir=""
child_pid=""
restored=0
restore_err=0
declare -a protected_targets=()
declare -a protected_snaps=()
declare -a protected_labels=()
declare -A seen_protected=()
declare -A sym_snapshots=()

snapshot_canonical_tracked_file() {
  local cand="$1" canon="" canon_dir="" own_root="" own_root_canon="" rel="" idx="" snap=""
  [ -e "$cand" ] || return 0
  canon="$(readlink -f -- "$cand" 2>/dev/null || true)"
  [ -n "$canon" ] && [ -f "$canon" ] && [ ! -L "$canon" ] || return 0
  if [ -n "${seen_protected["$canon"]:-}" ]; then
    return 0
  fi
  canon_dir="$(dirname -- "$canon")"
  own_root="$(env -u GIT_DIR -u GIT_WORK_TREE git -C "$canon_dir" rev-parse --show-toplevel 2>/dev/null || true)"
  [ -n "$own_root" ] || return 0
  own_root_canon="$(cd -P -- "$own_root" 2>/dev/null && pwd -P || true)"
  [ -n "$own_root_canon" ] || return 0
  case "$canon" in
    "${own_root_canon%/}/"*)
      rel="${canon#"${own_root_canon%/}/"}"
      ;;
    *)
      return 0
      ;;
  esac
  env -u GIT_DIR -u GIT_WORK_TREE git -C "$own_root_canon" ls-files --error-unmatch -- "$rel" >/dev/null 2>&1 || return 0
  if [ -z "$snapshot_dir" ]; then
    snapshot_dir="$(mktemp -d)"
  fi
  idx="${#protected_targets[@]}"
  snap="$snapshot_dir/file_${idx}"
  cp -p -- "$canon" "$snap"
  protected_targets+=("$canon")
  protected_snaps+=("$snap")
  protected_labels+=("$rel")
  seen_protected["$canon"]=1
}

cleanup_temps() {
  if [ -n "${stage_dir:-}" ]; then
    rm -rf -- "$stage_dir"
    stage_dir=""
  fi
  if [ -n "${snapshot_dir:-}" ]; then
    rm -rf -- "$snapshot_dir"
    snapshot_dir=""
  fi
}

restore_protected() {
  if [ "$restored" -eq 1 ]; then
    return 0
  fi
  restored=1

  local idx target_file snap label target_dir sym_name orig_target sym_path cur_target
  for idx in "${!protected_targets[@]}"; do
    target_file="${protected_targets[$idx]}"
    snap="${protected_snaps[$idx]}"
    label="${protected_labels[$idx]}"
    [ -n "$snap" ] && [ -e "$snap" ] || continue
    if [ ! -f "$target_file" ] || [ -L "$target_file" ] || ! cmp -s -- "$snap" "$target_file"; then
      if [ -d "$target_file" ] && [ ! -L "$target_file" ]; then
        echo "trail-guard: error: cannot restore $label ($target_file): replaced by a directory" >&2
        restore_err=1
        continue
      fi
      target_dir="$(dirname -- "$target_file")"
      mkdir -p -- "$target_dir"
      stage_dir="$(mktemp -d "${target_dir%/}/.trail-guard.XXXXXX")"
      cp -p -- "$snap" "$stage_dir/file"
      if mv -Tf -- "$stage_dir/file" "$target_file" 2>/dev/null; then
        echo "trail-guard: kept $label unchanged (trail $subcmd rewrote it)" >&2
      else
        echo "trail-guard: error: failed to restore $label ($target_file)" >&2
        restore_err=1
      fi
      rm -rf -- "$stage_dir"
      stage_dir=""
    fi
  done

  if [ -n "$repo_root" ]; then
    for sym_name in CLAUDE.md GEMINI.md; do
      if [ -n "${sym_snapshots[$sym_name]:-}" ]; then
        orig_target="${sym_snapshots[$sym_name]}"
        sym_path="${repo_root%/}/$sym_name"
        cur_target=""
        [ -L "$sym_path" ] && cur_target="$(readlink -- "$sym_path" 2>/dev/null || true)"
        if [ ! -L "$sym_path" ] || [ "$cur_target" != "$orig_target" ]; then
          if [ -d "$sym_path" ] && [ ! -L "$sym_path" ]; then
            echo "trail-guard: error: cannot restore $sym_name symlink ($sym_path): replaced by a directory" >&2
            restore_err=1
            continue
          fi
          stage_dir="$(mktemp -d "${repo_root%/}/.trail-guard.XXXXXX")"
          ln -s -- "$orig_target" "$stage_dir/sym"
          if mv -Tf -- "$stage_dir/sym" "$sym_path" 2>/dev/null; then
            echo "trail-guard: restored $sym_name symlink -> $orig_target (trail $subcmd clobbered it)" >&2
          else
            echo "trail-guard: error: failed to restore $sym_name symlink ($sym_path)" >&2
            restore_err=1
          fi
          rm -rf -- "$stage_dir"
          stage_dir=""
        fi
      fi
    done
  fi
}

# shellcheck disable=SC2329 # invoked via EXIT trap
finish_on_exit() {
  local exit_rc=$?
  trap - EXIT INT TERM
  restore_protected
  cleanup_temps
  if [ "$exit_rc" -eq 0 ] && [ "$restore_err" -ne 0 ]; then
    exit 1
  fi
  exit "$exit_rc"
}

# shellcheck disable=SC2329 # invoked via INT/TERM traps
finish_on_signal() {
  local sig="$1" sig_rc="$2"
  trap - EXIT INT TERM
  if [ -n "${child_pid:-}" ]; then
    kill -s "$sig" "$child_pid" 2>/dev/null || true
    wait "$child_pid" 2>/dev/null || true
    child_pid=""
  fi
  restore_protected
  cleanup_temps
  exit "$sig_rc"
}

trap finish_on_exit EXIT
trap 'finish_on_signal INT 130' INT
trap 'finish_on_signal TERM 143' TERM

if [ -n "$repo_root" ]; then
  repo_skill="${repo_root%/}/$protected_rel"
  if [ -f "$repo_skill" ] && [ ! -L "$repo_skill" ]; then
    snapshot_canonical_tracked_file "$repo_skill"
  fi

  for sym_name in CLAUDE.md GEMINI.md; do
    sym_path="${repo_root%/}/$sym_name"
    if [ -L "$sym_path" ] \
      && env -u GIT_DIR -u GIT_WORK_TREE git -C "$repo_root" ls-files --error-unmatch -- "$sym_name" >/dev/null 2>&1; then
      sym_snapshots["$sym_name"]="$(readlink -- "$sym_path")"
    fi
  done
fi

if [ -n "${HOME:-}" ]; then
  snapshot_canonical_tracked_file "${HOME%/}/.claude/skills/trail/SKILL.md"
  snapshot_canonical_tracked_file "${HOME%/}/.gemini/skills/trail/SKILL.md"
fi

rc=0
_TRAIL_GUARD_ACTIVE=1 "$real" "$@" &
child_pid=$!
wait "$child_pid" || rc=$?
child_pid=""

restore_protected
cleanup_temps
trap - EXIT INT TERM
if [ "$rc" -eq 0 ] && [ "$restore_err" -ne 0 ]; then
  rc=1
fi
exit "$rc"
