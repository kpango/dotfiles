#!/usr/bin/env bash
# Regression tests for agent-memory-link.sh (shared ~/.agent/memory wiring).
# 様式: test-sync-verify-dir-modes.sh 準拠 (mktemp -d 隔離 / [OK]・[FAIL] / total_fail 集計 / trap 後片付け)。
# 実際の $HOME には触れない — 各ケースで使い捨ての fake HOME を組み立て、HOME=<fake> で実行する。
set -uo pipefail

here="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/agent-memory-link.sh"
total_fail=0
section() {
	echo
	echo "=== $1 ==="
}
check() { # check <desc> <cond: 0=pass>
	if [ "$2" -eq 0 ]; then
		echo "[OK] $1"
	else
		echo "[FAIL] $1"
		total_fail=$((total_fail + 1))
	fi
}
ok() { "$@" && echo 0 || echo 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
n=0
fresh_home() {
	n=$((n + 1))
	FH="$WORK/home$n"
	mkdir -p "$FH"
	STORE="$FH/.agent/memory"
}
run() { # run <link>... ; sets rc and out
	out="$(HOME="$FH" bash "$script" "$@" 2>&1)"
	rc=$?
}
# a link is OK when it is a symlink, written relative (no leading /), and resolves to the store
links_ok() { [[ -L "$1" && "$(readlink "$1")" != /* && "$1" -ef "$STORE" ]]; }
mode_of() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
# store_intact <file> <content>: the store is still a real dir and <file> still holds <content>
store_intact() { [[ -d "$STORE" && ! -L "$STORE" && "$(cat "$STORE/$1" 2>/dev/null)" == "$2" ]]; }

section "fresh install creates the store (700) and symlinks"
fresh_home
run "$FH/.claude/memory" "$FH/.pi/agent/memory"
check "exit 0" "$(ok test "$rc" -eq 0)"
check "store is a real dir with mode 700" "$(ok test -d "$STORE" -a ! -L "$STORE" -a "$(mode_of "$STORE")" = 700)"
check "HOME/.agent is mode 700" "$(ok test "$(mode_of "$FH/.agent")" = 700)"
check "claude link points at the store" "$(ok links_ok "$FH/.claude/memory")"
check "pi link (nested parent created) points at the store" "$(ok links_ok "$FH/.pi/agent/memory")"
check "claude link is relative (../.agent/memory)" "$(ok test "$(readlink "$FH/.claude/memory")" = ../.agent/memory)"
check "pi link is relative (../../.agent/memory)" "$(ok test "$(readlink "$FH/.pi/agent/memory")" = ../../.agent/memory)"

section "idempotent re-run"
run "$FH/.claude/memory" "$FH/.pi/agent/memory"
check "second run exits 0 and keeps links" "$(ok test "$rc" -eq 0)"
check "links unchanged" "$(ok links_ok "$FH/.claude/memory")"
check "link text unchanged" "$(ok test "$(readlink "$FH/.claude/memory")" = ../.agent/memory)"

section "relative links survive relocating HOME (container mount at another path)"
command cp -a "$FH" "$WORK/relocated"
printf 'moved\n' >"$WORK/relocated/.agent/memory/probe.md"
check "relocated claude link resolves inside the relocated HOME" "$(ok test "$(cat "$WORK/relocated/.claude/memory/probe.md" 2>/dev/null)" = moved)"
check "relocated pi link resolves inside the relocated HOME" "$(ok test "$(cat "$WORK/relocated/.pi/agent/memory/probe.md" 2>/dev/null)" = moved)"

section "an absolute link to the store is accepted and rewritten relative"
fresh_home
mkdir -p "$STORE" "$FH/.claude"
printf 'keep\n' >"$STORE/k.md"
ln -s "$STORE" "$FH/.claude/memory"
run "$FH/.claude/memory"
check "exit 0" "$(ok test "$rc" -eq 0)"
check "link rewritten relative and resolves to the store" "$(ok links_ok "$FH/.claude/memory")"
check "store content kept" "$(ok store_intact k.md keep)"

section "trailing slash on a harness link is normalized"
fresh_home
run "$FH/.claude/memory/"
check "exit 0" "$(ok test "$rc" -eq 0)"
check "link created without the trailing slash" "$(ok links_ok "$FH/.claude/memory")"

section "mode: a new ~/.agent gets 700, an existing ~/.agent keeps its mode"
fresh_home
mkdir -p "$FH/.agent"
chmod 755 "$FH/.agent"
run "$FH/.claude/memory"
check "exit 0" "$(ok test "$rc" -eq 0)"
check "existing ~/.agent stays 755" "$(ok test "$(mode_of "$FH/.agent")" = 755)"
check "store is 700" "$(ok test "$(mode_of "$STORE")" = 700)"

section "existing real dirs are migrated, identical duplicates collapse"
fresh_home
mkdir -p "$FH/.claude/memory/sub" "$FH/.gemini/memory" "$STORE"
printf 'index\n' >"$FH/.claude/memory/MEMORY.md"
printf 'fact\n' >"$FH/.claude/memory/fact.md"
printf 'nested\n' >"$FH/.claude/memory/sub/x.md"
printf 'hidden\n' >"$FH/.claude/memory/.hidden"
printf 'same\n' >"$FH/.gemini/memory/dup.md"
printf 'same\n' >"$STORE/dup.md"
run "$FH/.claude/memory" "$FH/.gemini/memory"
check "exit 0" "$(ok test "$rc" -eq 0)"
check "entries moved (incl. dotfile and subdir)" "$(ok test -f "$STORE/MEMORY.md" -a -f "$STORE/fact.md" -a -f "$STORE/sub/x.md" -a -f "$STORE/.hidden")"
check "content preserved" "$(ok test "$(cat "$STORE/fact.md")" = fact)"
check "identical duplicate kept once" "$(ok test "$(cat "$STORE/dup.md")" = same)"
check "both harness dirs replaced by symlinks" "$(ok links_ok "$FH/.claude/memory")"
check "gemini link" "$(ok links_ok "$FH/.gemini/memory")"

section "conflict with the store aborts without changing anything"
fresh_home
mkdir -p "$FH/.claude/memory" "$STORE"
printf 'claude version\n' >"$FH/.claude/memory/MEMORY.md"
printf 'ok\n' >"$FH/.claude/memory/other.md"
printf 'store version\n' >"$STORE/MEMORY.md"
run "$FH/.claude/memory" "$FH/.pi/agent/memory"
check "non-zero exit" "$(ok test "$rc" -ne 0)"
check "message names the conflicting path" "$(ok grep -q 'MEMORY.md' <<<"$out")"
check "harness dir untouched" "$(ok test -d "$FH/.claude/memory" -a ! -L "$FH/.claude/memory" -a -f "$FH/.claude/memory/other.md")"
check "store untouched" "$(ok test "$(cat "$STORE/MEMORY.md")" = "store version" -a ! -e "$STORE/other.md")"
check "no link created for the other harness either" "$(ok test ! -e "$FH/.pi/agent/memory" -a ! -L "$FH/.pi/agent/memory")"

section "same name in two harness dirs with different content aborts"
fresh_home
mkdir -p "$FH/.agy/memory" "$FH/.gemini/memory"
printf 'a\n' >"$FH/.agy/memory/n.md"
printf 'b\n' >"$FH/.gemini/memory/n.md"
run "$FH/.agy/memory" "$FH/.gemini/memory"
check "non-zero exit" "$(ok test "$rc" -ne 0)"
check "both originals intact" "$(ok test "$(cat "$FH/.agy/memory/n.md")" = a -a "$(cat "$FH/.gemini/memory/n.md")" = b)"
check "nothing moved into the store" "$(ok test ! -e "$STORE/n.md")"

section "foreign symlink / regular file / symlinked store / path outside HOME abort"
fresh_home
mkdir -p "$FH/.claude" "$FH/elsewhere"
ln -s "$FH/elsewhere" "$FH/.claude/memory"
run "$FH/.claude/memory"
check "foreign symlink: non-zero exit and link kept" "$(ok test "$rc" -ne 0 -a "$(readlink "$FH/.claude/memory")" = "$FH/elsewhere")"
fresh_home
mkdir -p "$FH/.claude"
printf 'x\n' >"$FH/.claude/memory"
run "$FH/.claude/memory"
check "regular file: non-zero exit and file kept" "$(ok test "$rc" -ne 0 -a -f "$FH/.claude/memory")"
fresh_home
mkdir -p "$FH/real-store" "$FH/.agent"
ln -s "$FH/real-store" "$STORE"
run "$FH/.claude/memory"
check "symlinked store: non-zero exit, no link created" "$(ok test "$rc" -ne 0 -a ! -e "$FH/.claude/memory")"
fresh_home
run "$WORK/outside/memory"
check "link outside HOME: non-zero exit" "$(ok test "$rc" -ne 0 -a ! -e "$WORK/outside")"
run "$STORE"
check "store itself as a link: non-zero exit" "$(ok test "$rc" -ne 0)"

section "aliases of the store are rejected and never delete the store contents"
# Regression: these spellings used to be treated as a harness dir, same_file compared each
# store entry with itself, the "duplicate" was removed and a self-referencing link replaced
# the store -- every memory was lost.
alias_case() { # alias_case <desc> <link suffix appended to the fresh HOME>
	fresh_home
	mkdir -p "$STORE" "$FH/.claude"
	printf 'only copy\n' >"$STORE/MEMORY.md"
	run "$FH$2"
	check "$1: non-zero exit" "$(ok test "$rc" -ne 0)"
	check "$1: store still a real dir with its content" "$(ok store_intact MEMORY.md "only copy")"
}
alias_case "store with trailing slash" "/.agent/memory/"
alias_case "store via ./" "/./.agent/memory"
alias_case "store via .." "/.claude/../.agent/memory"
alias_case "store via //" "//.agent/memory"
alias_case "HOME/.agent (ancestor of the store)" "/.agent"
alias_case "path inside the store" "/.agent/memory/sub"
fresh_home
mkdir -p "$STORE"
printf 'only copy\n' >"$STORE/MEMORY.md"
ln -s .agent "$FH/.alias"
run "$FH/.alias/memory"
check "store via a symlinked parent: non-zero exit" "$(ok test "$rc" -ne 0)"
check "store via a symlinked parent: content kept" "$(ok store_intact MEMORY.md "only copy")"
fresh_home
mkdir -p "$STORE" "$FH/.claude/memory"
printf 'only copy\n' >"$STORE/MEMORY.md"
ln "$STORE/MEMORY.md" "$FH/.claude/memory/MEMORY.md"
run "$FH/.claude/memory"
check "hard link to a store file: non-zero exit (same inode is not a droppable duplicate)" "$(ok test "$rc" -ne 0)"
check "hard link to a store file: store content kept" "$(ok store_intact MEMORY.md "only copy")"

section "preflight: an unwritable parent aborts before anything is moved (skipped as root: -w is always true)"
if [[ "$(id -u)" -eq 0 ]]; then
	printf '[SKIP] running as root\n'
else
	fresh_home
	mkdir -p "$FH/.claude/memory" "$FH/ro"
	printf 'fact\n' >"$FH/.claude/memory/fact.md"
	chmod 555 "$FH/ro"
	run "$FH/.claude/memory" "$FH/ro/x/memory"
	chmod 755 "$FH/ro"
	check "non-zero exit" "$(ok test "$rc" -ne 0)"
	check "first harness dir untouched (no partial apply)" "$(ok test -d "$FH/.claude/memory" -a ! -L "$FH/.claude/memory" -a -f "$FH/.claude/memory/fact.md")"
	check "nothing moved into the store" "$(ok test ! -e "$STORE/fact.md")"
fi

section "pre-staged store-pointing relative dangling symlink is adopted vs foreign dangling rejected"
fresh_home
mkdir -p "$FH/.claude" "$FH/.pi/agent"
ln -s ../.agent/memory "$FH/.claude/memory"
ln -s ../../.agent/../.agent/memory "$FH/.pi/agent/memory"
run "$FH/.claude/memory" "$FH/.pi/agent/memory"
check "store-pointing dangling symlinks: exit 0" "$(ok test "$rc" -eq 0)"
check "store created with mode 700" "$(ok test -d "$STORE" -a "$(mode_of "$STORE")" = 700)"
check "claude pre-staged relative link kept and now resolves" "$(ok links_ok "$FH/.claude/memory")"
check "pi non-canonical relative dangling link rewritten canonically" "$(ok test "$(readlink "$FH/.pi/agent/memory")" = ../../.agent/memory)"

fresh_home
mkdir -p "$FH/.claude"
ln -s ../nonexistent-foreign "$FH/.claude/memory"
run "$FH/.claude/memory"
check "foreign dangling symlink: non-zero exit" "$(ok test "$rc" -ne 0)"
check "foreign dangling symlink: link untouched" "$(ok test -L "$FH/.claude/memory" -a "$(readlink "$FH/.claude/memory")" = ../nonexistent-foreign)"
check "foreign dangling symlink: store not created" "$(ok test ! -e "$STORE")"

section "circular symlink (ELOOP) is rejected"
fresh_home
mkdir -p "$FH/.claude"
ln -s "$FH/.claude/loop-b" "$FH/.claude/memory"
ln -s "$FH/.claude/memory" "$FH/.claude/loop-b"
run "$FH/.claude/memory"
check "2-node ELOOP: non-zero exit" "$(ok test "$rc" -ne 0)"
check "2-node ELOOP: diagnostic mentions ELOOP" "$(ok grep -q 'ELOOP' <<<"$out")"
check "2-node ELOOP: store not created" "$(ok test ! -e "$STORE")"

fresh_home
mkdir -p "$FH/.claude"
ln -s memory "$FH/.claude/memory"
run "$FH/.claude/memory"
check "self-loop ELOOP: non-zero exit" "$(ok test "$rc" -ne 0)"
check "self-loop ELOOP: diagnostic mentions ELOOP" "$(ok grep -q 'ELOOP' <<<"$out")"

section "chmod 700 clamp on pre-existing 0755 store"
fresh_home
mkdir -p "$STORE"
chmod 755 "$STORE"
printf 'secret\n' >"$STORE/secret.md"
run "$FH/.claude/memory"
check "0755 pre-existing store: exit 0" "$(ok test "$rc" -eq 0)"
check "0755 pre-existing store: clamped to 700" "$(ok test "$(mode_of "$STORE")" = 700)"
check "0755 pre-existing store: content kept" "$(ok store_intact secret.md secret)"

section "spaces in HOME and memory entry paths"
n=$((n + 1))
FH="$WORK/home with space $n"
STORE="$FH/.agent/memory"
mkdir -p "$FH/.claude/memory/sub dir"
printf 'spaced\n' >"$FH/.claude/memory/sub dir/my note.md"
run "$FH/.claude/memory" "$FH/.pi/agent dir/memory"
check "spaces in paths: exit 0" "$(ok test "$rc" -eq 0)"
check "spaces in paths: nested file moved" "$(ok test "$(cat "$STORE/sub dir/my note.md" 2>/dev/null)" = spaced)"
check "spaces in paths: claude link resolves relative" "$(ok links_ok "$FH/.claude/memory")"
check "spaces in paths: pi link resolves relative" "$(ok links_ok "$FH/.pi/agent dir/memory")"

section "nested conflict handling and st_nlink > 1 hardlink rejection"
fresh_home
mkdir -p "$FH/.claude/memory/sub" "$STORE/sub"
printf 'same\n' >"$FH/.claude/memory/sub/same.md"
printf 'same\n' >"$STORE/sub/same.md"
printf 'new\n' >"$FH/.claude/memory/sub/new.md"
printf 'existing\n' >"$STORE/sub/existing.md"
run "$FH/.claude/memory"
check "nested dir merge without conflict: exit 0" "$(ok test "$rc" -eq 0)"
check "nested dir merge: existing, same, and new all present" "$(ok test "$(cat "$STORE/sub/existing.md")" = existing -a "$(cat "$STORE/sub/same.md")" = same -a "$(cat "$STORE/sub/new.md")" = new)"
check "nested dir merge: claude replaced by link" "$(ok links_ok "$FH/.claude/memory")"

fresh_home
mkdir -p "$FH/.claude/memory/sub" "$STORE/sub"
printf 'claude-sub\n' >"$FH/.claude/memory/sub/x.md"
printf 'store-sub\n' >"$STORE/sub/x.md"
run "$FH/.claude/memory"
check "nested dir conflict: non-zero exit" "$(ok test "$rc" -ne 0)"
check "nested dir conflict: names nested path" "$(ok grep -q 'sub/x.md' <<<"$out")"
check "nested dir conflict: store untouched" "$(ok test "$(cat "$STORE/sub/x.md")" = store-sub)"

fresh_home
mkdir -p "$FH/.claude/memory" "$FH/outside"
printf 'linked\n' >"$FH/outside/ext.md"
ln "$FH/outside/ext.md" "$FH/.claude/memory/ext.md"
run "$FH/.claude/memory"
check "st_nlink > 1 regular file in harness dir: non-zero exit" "$(ok test "$rc" -ne 0)"
check "st_nlink > 1: file not moved into store" "$(ok test ! -e "$STORE/ext.md" -a -f "$FH/.claude/memory/ext.md")"

stray_memlink="$(find "$WORK" -name '.tmp.memlink*' -print)"
check "zero stray .tmp.memlink* files" "$(ok test -z "$stray_memlink")"

echo
if [ "$total_fail" -eq 0 ]; then
	echo "test-agent-memory-link: all assertions passed"
else
	echo "test-agent-memory-link: $total_fail assertion(s) failed"
	exit 1
fi
