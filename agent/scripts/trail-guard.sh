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
# The wrapper snapshots `agent/skills/trail/SKILL.md` and `CLAUDE.md`/`GEMINI.md`
# symlinks in the target repo (resolved via `git rev-parse --show-toplevel`),
# runs the real CLI unchanged for `init`/`build`, and atomically restores them
# if clobbered. Every other subcommand is exec'd as-is with DO_NOT_TRACK exported.
# There is no way to make the file unwritable for a checkout owned by the same
# user; this is the restore guard, not a filesystem lock.
#
# env:
#   TRAIL_REAL_BIN   absolute path to the real trail binary (default: first
#                    `trail` on PATH that is not this wrapper)
#
# usage: installed as ~/.local/bin/trail (Makefile.d/install.mk DOTFILES_MAP).
set -euo pipefail

if [ "${_TRAIL_GUARD_ACTIVE:-0}" = "1" ]; then
  echo "trail-guard: recursion detected (_TRAIL_GUARD_ACTIVE=1)" >&2
  exit 126
fi
export _TRAIL_GUARD_ACTIVE=1
export DO_NOT_TRACK="${DO_NOT_TRACK:-1}"

protected_rel="agent/skills/trail/SKILL.md"
self="$0"

real=""
if [ -n "${TRAIL_REAL_BIN:-}" ]; then
  real="$TRAIL_REAL_BIN"
  if ! { [ -f "$real" ] && [ -x "$real" ] && ! [ "$real" -ef "$self" ]; }; then
    echo "trail-guard: invalid TRAIL_REAL_BIN '$real' (must be an executable regular file, not self)" >&2
    exit 127
  fi
else
  IFS=: read -r -a path_dirs <<<"${PATH:-}"
  for d in "${path_dirs[@]}"; do
    d="${d:-.}"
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
      if [ $((i + 1)) -lt "${#args[@]}" ]; then
        next="${args[$((i + 1))]}"
        [ -d "$next" ] && target="$next"
        i=$((i + 2))
        continue
      fi
      ;;
    --cwd=*|--dir=*|--root=*|--project=*|--repo=*)
      val="${a#*=}"
      [ -d "$val" ] && target="$val"
      ;;
    --config|--path|--output|--format|--log-level|--profile|--server)
      if [ $((i + 1)) -lt "${#args[@]}" ]; then
        i=$((i + 2))
        continue
      fi
      ;;
    -*)
      ;;
    *)
      break
      ;;
  esac
  i=$((i + 1))
done

if [ "$is_guarded" -eq 0 ]; then
  exec "$real" "$@"
fi

# Pick the init/build target: honor explicit dir options or positional directory args.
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
    --cwd=*|--dir=*|--root=*|--project=*|--repo=*)
      val="${a#*=}"
      [ -d "$val" ] && target="$val"
      ;;
    -*) ;;
    *) [ -d "$a" ] && target="$a" ;;
  esac
  i=$((i + 1))
done

repo_root="$(git -C "$target" rev-parse --show-toplevel 2>/dev/null || true)"

snapshot_dir=""
snapshot_file=""
target_file=""
tmp_restore=""
declare -A sym_snapshots=()

cleanup() {
  [ -n "$tmp_restore" ] && rm -f -- "$tmp_restore"
  [ -n "$snapshot_dir" ] && rm -rf -- "$snapshot_dir"
}
trap cleanup EXIT

if [ -n "$repo_root" ]; then
  target_file="${repo_root%/}/$protected_rel"
  if [ -f "$target_file" ] && [ ! -L "$target_file" ] \
    && git -C "$repo_root" ls-files --error-unmatch -- "$protected_rel" >/dev/null 2>&1; then
    snapshot_dir="$(mktemp -d)"
    snapshot_file="$snapshot_dir/SKILL.md"
    cp -p -- "$target_file" "$snapshot_file"
  fi

  for sym_name in CLAUDE.md GEMINI.md; do
    sym_path="${repo_root%/}/$sym_name"
    if [ -L "$sym_path" ] \
      && git -C "$repo_root" ls-files --error-unmatch -- "$sym_name" >/dev/null 2>&1; then
      sym_snapshots["$sym_name"]="$(readlink -- "$sym_path")"
    fi
  done
fi

rc=0
"$real" "$@" || rc=$?

if [ -n "$snapshot_file" ] && [ -e "$snapshot_file" ]; then
  if [ ! -f "$target_file" ] || [ -L "$target_file" ] || ! cmp -s -- "$snapshot_file" "$target_file"; then
    target_dir="$(dirname -- "$target_file")"
    mkdir -p -- "$target_dir"
    tmp_restore="$(mktemp "$target_dir/.trail-guard-restore.XXXXXX")"
    cp -p -- "$snapshot_file" "$tmp_restore"
    mv -f -- "$tmp_restore" "$target_file"
    tmp_restore=""
    echo "trail-guard: kept $protected_rel unchanged (trail $subcmd rewrote it)" >&2
  fi
fi

for sym_name in CLAUDE.md GEMINI.md; do
  if [ -n "${sym_snapshots[$sym_name]:-}" ]; then
    orig_target="${sym_snapshots[$sym_name]}"
    sym_path="${repo_root%/}/$sym_name"
    cur_target=""
    [ -L "$sym_path" ] && cur_target="$(readlink -- "$sym_path" 2>/dev/null || true)"
    if [ ! -L "$sym_path" ] || [ "$cur_target" != "$orig_target" ]; then
      if [ ! -d "$sym_path" ] || [ -L "$sym_path" ]; then
        tmp_restore="$(mktemp "${repo_root%/}/.trail-guard-sym.XXXXXX")"
        ln -sf -- "$orig_target" "$tmp_restore"
        mv -f -- "$tmp_restore" "$sym_path"
        tmp_restore=""
        echo "trail-guard: restored $sym_name symlink -> $orig_target (trail $subcmd clobbered it)" >&2
      fi
    fi
  fi
done

exit "$rc"
