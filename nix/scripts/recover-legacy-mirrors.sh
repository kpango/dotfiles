#!/usr/bin/env bash
# One-time recovery for the five legacy Make directory mirrors.
set -euo pipefail

usage() { printf 'Usage: %s [--dry-run | --apply]\n' "$0"; }
die() { printf 'recover-legacy-mirrors: %s\n' "$*" >&2; exit 1; }

if (( $# > 1 )); then usage >&2; exit 2; fi
case ${1:---dry-run} in
  --dry-run) apply=false ;;
  --apply) apply=true ;;
  -h|--help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac
if $apply; then
  (( EUID != 0 )) || die 'run --apply as the affected user, not root'
  # A valid Make link is only a collision when a NixOS upgrade has to adopt it;
  # refuse elsewhere so this can never damage a plain Make-managed Linux home.
  # RECOVER_OS_RELEASE exists only so the Nix sandbox fixture can supply a
  # stand-in os-release; it is ignored outside a Nix build.
  os_release=/etc/os-release
  if [[ -n ${NIX_BUILD_TOP:-} && -n ${RECOVER_OS_RELEASE:-} ]]; then
    os_release=$RECOVER_OS_RELEASE
  fi
  os_id=
  if [[ -r $os_release ]]; then
    IFS= read -r os_id < <(sed -n 's/^ID=//p' "$os_release") || true
  fi
  [[ ${os_id//\"/} == nixos ]] || die "refusing --apply: $os_release does not identify NixOS"
fi

# Walk from the root down without resolving symlinks; HOME must be lexical
# and canonical before we derive any absolute paths from it.
plain_dir() {
  [[ -z $1 ]] || { plain_dir "${1%/*}" && [[ ! -L $1 && -d $1 ]]; }
}
points_to() {
  local link
  IFS= read -r -d '' link < <(readlink -z -- "$1") && [[ $link == "$2" ]]
}

if [[ ${HOME:-} != /* || $HOME/ == *//* || $HOME/ == */./* || $HOME/ == */../* ]] || ! plain_dir "$HOME"; then
  die 'HOME must be an absolute path to a real directory with no symlink components'
fi
# Keep in sync with nix/core/settings/constants.nix (dotfilesRelPath).
checkout=$HOME/go/src/github.com/kpango/dotfiles
suffix=.make-link-bak
paths=() targets=()

# Only these five entries from DOTFILES_MAP. Preflight all backup names
# before moving anything. A sidecar with no matching live link is a no-op.
for dest in .zfunc .tmux.conf.d .config/helix/themes .config/ghostty/themes .config/ghostty/shaders; do
  path=$HOME/$dest
  rel=${dest#.config/}
  target=$checkout/${rel#.}
  if plain_dir "${path%/*}" && points_to "$path" "$target"; then
    # An exact link whose checkout no longer resolves is not this migration's
    # business: Home Manager will still report it, so surface it instead.
    if [[ ! -d $target ]]; then
      printf 'Skipping %q: target %q is not a directory.\n' "$path" "$target" >&2
      continue
    fi
    [[ ! -e $path$suffix && ! -L $path$suffix ]] || die "backup already exists: $path$suffix"
    paths+=("$path") targets+=("$target")
  fi
done

move_link() (
  path=$1 target=$2
  parent=${path%/*} name=${path##*/} backup=${path##*/}$suffix
  # Pin the working directory so mv won't follow a replacement parent.
  if ! plain_dir "$parent" || ! cd -P -- "$parent" || [[ $PWD != "$parent" ]] \
    || [[ ! -d $target ]] || ! points_to "$name" "$target"; then
    die "path changed before rename: $path"
  fi
  mv --no-copy --update=none-fail -T -- "$name" "$backup" \
    || die "could not rename $path to $path$suffix"

  # The leaf could have changed after readlink. Resolve the pinned directory
  # afresh before considering a rollback; Bash's $PWD can be stale.
  matches=true
  moved_id=$(stat -c '%d:%i' -- "$backup" 2>/dev/null) || moved_id=
  points_to "$backup" "$target" || matches=false
  IFS= read -r -d '' actual_parent < <(realpath -z -- .) \
    || die "rename succeeded; could not locate $backup (last known directory: $parent)"
  if [[ $actual_parent != "$parent" ]]; then
    printf 'Parent moved during rename. Inspect the retained object at %q.\n' "$actual_parent/$backup" >&2
    exit 1
  fi
  if ! $matches; then
    # Bind the rollback to the object this run moved. Hardlinking pins that
    # inode, so a sidecar replaced at the last moment stays where the other
    # writer put it instead of being pulled into the vacant original name.
    pin=$name$suffix.pin
    [[ ! -e $pin && ! -L $pin ]] || die "rollback pin already exists: $parent/$pin"
    if [[ -z $moved_id ]] || ! ln -P -- "$backup" "$pin" \
      || [[ $(stat -c '%d:%i' -- "$pin" 2>/dev/null) != "$moved_id" ]]; then
      printf 'Path changed during rename. Inspect the retained object at %q and the original path %q.\n' \
        "$path$suffix" "$path" >&2
      exit 1
    fi
    if mv --no-copy --update=none-fail -T -- "$pin" "$name"; then
      # The pin is a hardlink; drop the duplicate sidecar name only when it is
      # still the very object just restored.
      if [[ $(stat -c '%d:%i' -- "$backup" 2>/dev/null) == "$moved_id" ]]; then
        unlink -- "$backup"
      fi
      printf 'Path changed during rename. Restored the unexpected object to %q.\n' "$path" >&2
    else
      printf 'Path changed during rename. Inspect the retained object at %q, its pin %q, and the original path %q.\n' \
        "$path$suffix" "$path$suffix.pin" "$path" >&2
    fi
    exit 1
  fi
  printf 'Saved %q -> %q\n' "$path" "$path$suffix"
)

for i in "${!paths[@]}"; do
  if $apply; then
    move_link "${paths[i]}" "${targets[i]}"
  else
    printf 'Would move %q -> %q\n' "${paths[i]}" "${paths[i]}$suffix"
  fi
done
if (( ${#paths[@]} == 0 )); then
  printf 'No matching legacy Make links.\n'
fi
