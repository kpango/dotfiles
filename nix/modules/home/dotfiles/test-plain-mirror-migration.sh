#!/usr/bin/env bash
set -euo pipefail

recover=$1 check=$2 checkout_rel=$3
# Nix interpolates the two scripts as store paths; keep all fixture writes local.
cd "$(mktemp -d "$PWD"/plain-mirrors.XXXXXX)"
export HOME="$PWD/test home" newGenPath="$PWD/new-gen" HOME_MANAGER_BACKUP_EXT=hm-bak LC_ALL=C
export HOME_MANAGER_BACKUP_COMMAND='' HOME_MANAGER_BACKUP_OVERWRITE=''
printf 'ID=nixos\n' >os-release-nixos
printf 'ID=debian\n' >os-release-debian
export RECOVER_OS_RELEASE=$PWD/os-release-nixos
checkout=$HOME/$checkout_rel
suffix=.make-link-bak
pairs=(.zfunc:zfunc .tmux.conf.d:tmux.conf.d .config/helix/themes:helix/themes
  .config/ghostty/themes:ghostty/themes .config/ghostty/shaders:ghostty/shaders)

fail() { echo "$*" >&2; exit 1; }
reject() { if "$@"; then fail "Unexpected success: $*"; fi; }
assert_target() {
  local actual
  if ! IFS= read -r -d '' actual < <(readlink -z -- "$1") || [[ $actual != "$2" ]]; then
    fail "Expected symlink $1 -> $2"
  fi
}
absent() { [[ ! -e $1 && ! -L $1 ]] || fail "Unexpected entry: $1"; }
if (( EUID == 0 )); then
  mkdir -p "$checkout/zfunc"
  ln -s "$checkout/zfunc" "$HOME/.zfunc"
  reject bash "$recover" --apply
  assert_target "$HOME/.zfunc" "$checkout/zfunc"
  absent "$HOME/.zfunc$suffix"
  fail "Full migration fixture requires a non-root build user"
fi

check_errors() {
  reject "$check" >checker.log 2>&1
  grep -F 'would be clobbered' checker.log | sort >actual
  for dest; do printf "Existing file '%s/%s' would be clobbered\n" "$HOME" "$dest"; done | sort >expected
  diff -u expected actual
}

# The canonical source path can itself be a symlink; destinations cannot have symlinked parents.
mkdir -p "${checkout%/*}" "$PWD/checkout"
ln -s "$PWD/checkout" "$checkout"
red=()
for pair in "${pairs[@]}"; do
  dest=${pair%%:*} rel=${pair#*:}
  mkdir -p "$checkout/$rel" "$PWD/new-sources/$rel" "$(dirname "$HOME/$dest")" \
    "$(dirname "$newGenPath/home-files/$dest")"
  ln -s "$checkout/$rel" "$HOME/$dest"
  ln -s "$PWD/new-sources/$rel" "$newGenPath/home-files/$dest"
  red+=("$dest")
done

# Red: all and only the five reported paths fail the actual checker.
check_errors "${red[@]}"

# Outside NixOS the Make links are legitimate, so --apply must refuse and leave
# every branch untouched even when the plan matches exactly.
RECOVER_OS_RELEASE=$PWD/os-release-debian reject bash "$recover" --apply
for dest in "${red[@]}"; do absent "$HOME/$dest$suffix"; done
check_errors "${red[@]}"
for mode in default --dry-run; do
  args=()
  if [[ $mode != default ]]; then args+=("$mode"); fi
  bash "$recover" "${args[@]}" >preview
  [[ $(grep -c '^Would move ' preview) == 5 ]]
  for dest in "${red[@]}"; do absent "$HOME/$dest$suffix"; done
  check_errors "${red[@]}"
done

# A dangling backup on the last path must block the whole static plan.
last=$HOME/.config/ghostty/shaders$suffix
ln -s "$PWD/missing" "$last"
reject bash "$recover" --apply
assert_target "$last" "$PWD/missing"
check_errors "${red[@]}"
unlink "$last"

# Green: only the five links move, retaining their literal contents; rerun is a no-op.
bash "$recover" --apply
"$check"
bash "$recover" --apply | grep -Fx 'No matching legacy Make links.'
for pair in "${pairs[@]}"; do
  dest=${pair%%:*} rel=${pair#*:}
  absent "$HOME/$dest"
  absent "$HOME/$dest.hm-bak"
  assert_target "$HOME/$dest$suffix" "$checkout/$rel"
  [[ -d $checkout/$rel ]]
done
mv --no-copy --update=none-fail -T -- "$HOME/.zfunc$suffix" "$HOME/.zfunc"
assert_target "$HOME/.zfunc" "$checkout/zfunc"
check_errors .zfunc
bash "$recover" --apply
"$check"

touch "$checkout/.editorconfig"
printf 'new content\n' >"$newGenPath/home-files/.editorconfig"
ln -s "$checkout/.editorconfig" "$HOME/.editorconfig"
bash "$recover" --apply
check_errors .editorconfig
assert_target "$HOME/.editorconfig" "$checkout/.editorconfig"
absent "$HOME/.editorconfig$suffix"

# An exact link whose checkout directory is gone is surfaced, never moved.
mv -T -- "$checkout/ghostty/shaders" "$PWD/gone-shaders"
ln -s "$checkout/ghostty/shaders" "$HOME/.config/ghostty/shaders"
bash "$recover" --apply 2>skip.log | grep -Fx 'No matching legacy Make links.'
printf -v skipped 'Skipping %q: target %q is not a directory.' \
  "$HOME/.config/ghostty/shaders" "$checkout/ghostty/shaders"
grep -Fx "$skipped" skip.log
assert_target "$HOME/.config/ghostty/shaders" "$checkout/ghostty/shaders"
assert_target "$HOME/.config/ghostty/shaders$suffix" "$checkout/ghostty/shaders"
unlink "$HOME/.config/ghostty/shaders"
mv -T -- "$PWD/gone-shaders" "$checkout/ghostty/shaders"

# Real entries, foreign links (including an almost exact target), and both
# immediate and higher symlinked parents must be left alone.
mkdir "$HOME/.zfunc" "$PWD/external-helix" "$checkout/ghostty/"$'shaders\n'
touch "$HOME/.zfunc/keep"
printf 'unknown file\n' >"$HOME/.tmux.conf.d"
mv -T "$HOME/.config/helix" "$PWD/original-helix"
ln -s "$PWD/external-helix" "$HOME/.config/helix"
ln -s "$checkout/helix/themes" "$PWD/external-helix/themes"
ln -s "$checkout/ghostty/"$'shaders\n' "$HOME/.config/ghostty/shaders"
mv --no-copy --update=none-fail -T -- "$HOME/.config/ghostty/themes$suffix" "$HOME/.config/ghostty/themes"
bash "$recover" --apply
absent "$HOME/.config/ghostty/themes"
assert_target "$HOME/.config/ghostty/themes$suffix" "$checkout/ghostty/themes"
[[ -f $HOME/.zfunc/keep && -f $HOME/.tmux.conf.d ]]
grep -Fx 'unknown file' "$HOME/.tmux.conf.d"
assert_target "$PWD/external-helix/themes" "$checkout/helix/themes"
assert_target "$HOME/.config/ghostty/shaders" "$checkout/ghostty/"$'shaders\n'
mv -T "$HOME/.config" "$PWD/external-config"
ln -s "$PWD/external-config" "$HOME/.config"
ln -s "$checkout/ghostty/themes" "$PWD/external-config/ghostty/themes"
bash "$recover" --apply | grep -Fx 'No matching legacy Make links.'
assert_target "$PWD/external-config/ghostty/themes" "$checkout/ghostty/themes"
ln -s "$HOME" "$PWD/home-alias"
HOME="$PWD/home-alias" reject bash "$recover" --apply

# Deterministic races at the rename calls: an occupied backup fails, a replaced
# leaf is restored only to a vacant source, and a moved parent is not followed.
REAL_MV="$(command -v mv)"
export REAL_MV
mkdir race-bin
printf '#!%s\n' "$BASH" >race-bin/mv
cat >>race-bin/mv <<'MV'
set -euo pipefail
case "$RACE:${@: -2:1}" in
  backup:.zfunc) ln -s missing .zfunc.make-link-bak ;;
  leaf:.zfunc|occupied:.zfunc)
    "$REAL_MV" -T -- .zfunc original
    printf 'raced object\n' >.zfunc ;;
  occupied:.zfunc.make-link-bak.pin) ln -s occupied .zfunc ;;
  swap:.zfunc)
    "$REAL_MV" -T -- .zfunc original
    printf 'raced object\n' >.zfunc ;;
  swap:.zfunc.make-link-bak.pin)
    "$REAL_MV" -T -- .zfunc.make-link-bak swapped-object
    printf 'swapped\n' >.zfunc.make-link-bak ;;
  parent:themes)
    "$REAL_MV" -T -- "$HOME/.config/helix" "$HOME/moved-helix"
    ln -s "$HOME/other-helix" "$HOME/.config/helix"
    "$REAL_MV" -T -- themes original
    printf 'raced object\n' >themes ;;
esac
exec "$REAL_MV" "$@"
MV
chmod +x race-bin/mv
export HOME="$PWD/race-home"
mkdir -p "$HOME/$checkout_rel/zfunc"
ln -s "$HOME/$checkout_rel/zfunc" "$HOME/.zfunc"
PATH="$PWD/race-bin:$PATH" RACE=backup reject bash "$recover" --apply
assert_target "$HOME/.zfunc" "$HOME/$checkout_rel/zfunc"
assert_target "$HOME/.zfunc$suffix" missing
unlink "$HOME/.zfunc$suffix"
printf -v source '%q' "$HOME/.zfunc"
printf -v retained '%q' "$HOME/.zfunc$suffix"
PATH="$PWD/race-bin:$PATH" RACE=leaf reject bash "$recover" --apply 2>race.log
grep -F "Restored the unexpected object to $source." race.log
grep -Fx 'raced object' "$HOME/.zfunc"
absent "$HOME/.zfunc$suffix"
absent "$HOME/.zfunc$suffix.pin"
assert_target "$HOME/original" "$HOME/$checkout_rel/zfunc"

unlink "$HOME/.zfunc"
mv -T -- "$HOME/original" "$HOME/.zfunc"
PATH="$PWD/race-bin:$PATH" RACE=occupied reject bash "$recover" --apply 2>race.log
grep -F "retained object at $retained, its pin $retained.pin, and the original path $source." race.log
grep -Fx 'raced object' "$HOME/.zfunc$suffix.pin"
assert_target "$HOME/.zfunc" occupied
assert_target "$HOME/original" "$HOME/$checkout_rel/zfunc"

# A sidecar replaced just before the rollback keeps its own object: the pinned
# link is restored instead, so no unrelated entry is displaced.
unlink "$HOME/.zfunc"
mv -T -- "$HOME/original" "$HOME/.zfunc"
rm -f "$HOME/.zfunc$suffix" "$HOME/.zfunc$suffix.pin"
PATH="$PWD/race-bin:$PATH" RACE=swap reject bash "$recover" --apply 2>race.log
grep -F "Restored the unexpected object to $source." race.log
grep -Fx 'raced object' "$HOME/.zfunc"
grep -Fx 'swapped' "$HOME/.zfunc$suffix"
absent "$HOME/.zfunc$suffix.pin"

mkdir -p "$HOME/.config/helix" "$HOME/other-helix" "$HOME/$checkout_rel/helix/themes"
ln -s "$HOME/$checkout_rel/helix/themes" "$HOME/.config/helix/themes"
ln -s "$HOME/$checkout_rel/helix/themes" "$HOME/other-helix/themes"
PATH="$PWD/race-bin:$PATH" RACE=parent reject bash "$recover" --apply 2>race.log
printf -v retained '%q' "$HOME/moved-helix/themes$suffix"
grep -F "retained object at $retained" race.log
grep -Fx 'raced object' "$HOME/moved-helix/themes$suffix"
absent "$HOME/moved-helix/themes"
assert_target "$HOME/moved-helix/original" "$HOME/$checkout_rel/helix/themes"
assert_target "$HOME/other-helix/themes" "$HOME/$checkout_rel/helix/themes"
absent "$HOME/other-helix/themes$suffix"
