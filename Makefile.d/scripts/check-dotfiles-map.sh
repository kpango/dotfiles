#!/usr/bin/env bash
# Verify every *_MAP block in Makefile.d/install.mk is installable from a fresh clone:
#   1. each line has exactly two fields (src dst); blank/# lines are skipped
#   2. src exists in the repo AND is git-tracked (an untracked file is absent from a clone)
#   3. dst is unique within its map (a duplicate silently overwrites an earlier entry)
#   4. dst has no ".." component (cannot escape $HOME / the target root)
# Usage: check-dotfiles-map.sh [repo-root]   (exit 1 on any violation)
set -euo pipefail

root="${1:-$(git -C "$(dirname "$0")" rev-parse --show-toplevel)}"
mk="$root/Makefile.d/install.mk"
[ -f "$mk" ] || { echo "ERROR: $mk not found" >&2; exit 2; }

fail=0
total=0
maps=0
cur=""
declare -A seen=()

err() { echo "FAIL [$cur] $*" >&2; fail=$((fail + 1)); }

while IFS= read -r line || [ -n "$line" ]; do
	if [[ $line =~ ^define[[:space:]]+([A-Z0-9_]*MAP)[[:space:]]*$ ]]; then
		cur="${BASH_REMATCH[1]}"
		maps=$((maps + 1))
		seen=()
		continue
	fi
	if [[ $line == endef* ]]; then
		cur=""
		continue
	fi
	[ -n "$cur" ] || continue
	[[ -z "${line//[[:space:]]/}" || $line =~ ^[[:space:]]*# ]] && continue

	read -r -a f <<<"$line"
	if [ "${#f[@]}" -ne 2 ]; then
		err "expected 2 fields, got ${#f[@]}: $line"
		continue
	fi
	src="${f[0]}"
	dst="${f[1]}"
	total=$((total + 1))

	if [ ! -e "$root/$src" ] && [ ! -L "$root/$src" ]; then
		err "src missing in repo: $src"
	elif [ -z "$(git -C "$root" ls-files -- "$src" | head -n1)" ]; then
		err "src not tracked by git (absent from a fresh clone): $src"
	fi
	if [[ "/$dst/" == *"/../"* ]]; then
		err "dst contains '..': $dst"
	fi
	if [ -n "${seen[$dst]:-}" ]; then
		err "duplicate dst '$dst' (from '${seen[$dst]}' and '$src')"
	fi
	seen[$dst]="$src"
done <"$mk"

if [ "$maps" -eq 0 ] || [ "$total" -eq 0 ]; then
	echo "ERROR: parsed $maps map(s) / $total entries from $mk; parser is broken" >&2
	exit 2
fi

echo "checked $total entries in $maps map(s): $fail violation(s)"
[ "$fail" -eq 0 ]
