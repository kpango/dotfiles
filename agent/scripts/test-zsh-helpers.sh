#!/usr/bin/env bash
# Regression tests for zsh helper optimizations (chword transport, _zcache_eval
# failure isolation, valdup NUL-safe git ls-files arrays, skill-stats metadata).
set -euo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
fails=0
fail() { echo "FAIL: $1"; fails=$((fails + 1)); }
pass() { echo "PASS: $1"; }

command -v zsh >/dev/null 2>&1 || { echo "FAIL: zsh not found"; exit 1; }

tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/my dir" "$tmp/empty"
printf 'old\n' >"$tmp/my dir/file.txt"
if zsh -f -c 'source "$1/zsh/05-functions.zsh"; chword "$2" old new' _ "$ROOT" "$tmp" >/dev/null 2>&1 &&
  [[ "$(cat "$tmp/my dir/file.txt")" == "new" ]]; then
  pass "chword edits filenames containing spaces"
else
  fail "chword failed on filename with spaces"
fi

if zsh -f -c 'source "$1/zsh/05-functions.zsh"; chword "$2" old new' _ "$ROOT" "$tmp/empty" >/dev/null 2>&1; then
  pass "chword handles empty match set"
else
  fail "chword failed on empty directory"
fi

zsh_bin=$(command -v zsh)
mkdir -p "$tmp/bin-ug" "$tmp/bin-fallback"
if command -v ug >/dev/null 2>&1; then
  ln -s "$(command -v ug)" "$tmp/bin-ug/ug"
  ln -s "$(command -v sed)" "$tmp/bin-ug/sed"
  mkdir -p "$tmp/ugdir"
  nl_name=$'n\nl.txt'
  printf 'old\n' >"$tmp/ugdir/$nl_name"
  if PATH="$tmp/bin-ug" "$zsh_bin" -f -c '(( ! $+commands[rg] && $+commands[ug] )) || exit 9; source "$1/zsh/05-functions.zsh"; chword "$2" old new' _ "$ROOT" "$tmp/ugdir" >/dev/null 2>&1 &&
    [[ "$(cat "$tmp/ugdir/$nl_name")" == "new" ]]; then
    pass "chword ug backend preserves newline filenames"
  else
    fail "chword ug backend failed on newline filename"
  fi
fi
for tool in find grep sed; do
  ln -s "$(command -v "$tool")" "$tmp/bin-fallback/$tool"
done
mkdir -p "$tmp/fbdir"
nl_fb=$'f\nb.txt'
printf 'old\n' >"$tmp/fbdir/$nl_fb"
if PATH="$tmp/bin-fallback" "$zsh_bin" -f -c '(( ! $+commands[rg] && ! $+commands[ug] )) || exit 9; source "$1/zsh/05-functions.zsh"; chword "$2" old new' _ "$ROOT" "$tmp/fbdir" >/dev/null 2>&1 &&
  [[ "$(cat "$tmp/fbdir/$nl_fb")" == "new" ]]; then
  pass "chword fallback backend preserves newline filenames"
else
  fail "chword fallback backend failed on newline filename"
fi

if [[ "$(id -u)" -ne 0 ]]; then
  mkdir -p "$tmp/rodir"
  printf 'old\n' >"$tmp/rodir/file.txt"
  chmod 555 "$tmp/rodir"
  if zsh -f -c 'source "$1/zsh/05-functions.zsh"; chword "$2" old new' _ "$ROOT" "$tmp/rodir" >/dev/null 2>&1; then
    fail "chword masked sed failure"
  else
    pass "chword propagates sed failure"
  fi
  chmod 755 "$tmp/rodir"
fi

zcache_dir="$tmp/zcache"
mkdir -p "$zcache_dir"
if ZCACHE_DIR="$zcache_dir" zsh -f -c 'fpath=("$1/zfunc" $fpath); autoload -Uz _zcache_eval; _zcache_eval fail 0 "false"' _ "$ROOT" >/dev/null 2>&1; then
  if [[ ! -e "$zcache_dir/fail.zsh" ]]; then
    pass "_zcache_eval does not promote failed generator"
  else
    fail "_zcache_eval created cache for failed generator"
  fi
else
  fail "_zcache_eval returned error on failed generator"
fi

if ZCACHE_DIR="$zcache_dir" zsh -f -c 'fpath=("$1/zfunc" $fpath); autoload -Uz _zcache_eval; _zcache_eval ok 0 "print -r -- \"export FOO=bar\""' _ "$ROOT" >/dev/null 2>&1 &&
  grep -qx 'export FOO=bar' "$zcache_dir/ok.zsh"; then
  pass "_zcache_eval promotes successful generator"
else
  fail "_zcache_eval did not promote successful generator"
fi

newline_name=$'a\nb.txt'
mkdir -p "$tmp/repo"
git -C "$tmp/repo" init -q
: >"$tmp/repo/$newline_name"
if zsh -f -c 'cd "$1" || exit 1; files=(${(0)"$(git ls-files -z --others --exclude-standard 2>/dev/null)"}); [[ ${#files} -eq 1 && "${files[1]}" == "$2" ]]' _ "$tmp/repo" "$newline_name"; then
  pass "git ls-files -z NUL array keeps newline filenames intact"
else
  fail "NUL array split mangled newline filename"
fi

# atuin async preexec id must be drained into the original precmd hook.
mkdir -p "$tmp/bin-atuin"
cat >"$tmp/bin-atuin/atuin" <<'SH'
#!/bin/sh
if [ "$1" = history ] && [ "$2" = start ]; then sleep 0.1; echo dummyid; exit 0; fi
exit 0
SH
chmod +x "$tmp/bin-atuin/atuin"
if PATH="$tmp/bin-atuin:$PATH" LOG="$tmp/atuin.log" zsh -f -c '
_atuin_precmd() { local EXIT="$?"; print -r -- "ORIG id=${ATUIN_HISTORY_ID:-} exit=$EXIT" >> "$LOG"; export ATUIN_HISTORY_ID=""; }
_atuin_preexec() { :; }
source "$1/zsh/30-atuin.zsh"
_atuin_preexec "echo hello"
sleep 0.3
(exit 42)
_atuin_precmd
(exit 7)
_atuin_precmd
' _ "$ROOT" >/dev/null 2>&1 && grep -qx 'ORIG id=dummyid exit=42' "$tmp/atuin.log" &&
  grep -qx 'ORIG id= exit=7' "$tmp/atuin.log"; then
  pass "atuin async preexec id drained and exit status preserved"
else
  fail "atuin async preexec id/exit status missing in precmd"
fi

out=$(bash "$ROOT/scripts/skill-stats.sh" record-start good-skill --invoker cli --task t1 --session s1)
if grep -qx 'INVOKER=cli' <<<"$out" && grep -qx 'TASK_ID=t1' <<<"$out" && grep -qx 'SESSION_ID=s1' <<<"$out"; then
  pass "skill-stats record-start emits invoker/task/session"
else
  fail "skill-stats record-start output missing metadata: $out"
fi
if bash "$ROOT/scripts/skill-stats.sh" get '../../tmp/escape' >/dev/null 2>&1; then
  fail "skill-stats accepted path traversal skill name"
else
  pass "skill-stats rejects path traversal skill name"
fi

if ((fails > 0)); then
  echo "test-zsh-helpers: $fails FAIL"
  exit 1
fi
echo "test-zsh-helpers: all PASS"
