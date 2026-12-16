#!/usr/bin/env bash
# suite-diff.sh <worktree> <baseline-file> <command...>
# PASS iff the suite produces no FAIL line absent from the condition baseline.
set -uo pipefail
cd "$1" || { printf 'FAIL\tmissing worktree\n'; exit 0; }
base="$2"; shift 2
out=$(mktemp)
"$@" >"$out" 2>&1
rc=$?
cur=$(mktemp)
grep -E '^(FAIL|\[FAIL\])' "$out" | sed 's/[0-9]\+ bytes/N bytes/g; s/[0-9]\+ tokens/N tokens/g' | sort >"$cur"
if [ -z "$(grep -E '^([A-Za-z-]+: )?(all PASS|PASS|OK|[0-9]+ (passed|FAIL))' "$out" | head -1)" ] && [ ! -s "$cur" ] && [ "$rc" -ne 0 ]; then
    printf 'FAIL\tsuite crashed (rc=%s)\n' "$rc"; rm -f "$out" "$cur"; exit 0
fi
rm -f "$out"
if [ ! -f "$base" ]; then printf 'FAIL\tno baseline\n'; rm -f "$cur"; exit 0; fi
new=$(comm -23 "$cur" <(sort "$base"))
rm -f "$cur"
if [ -z "$new" ]; then printf 'PASS\n'; else printf 'FAIL\tnew: %s\n' "$(printf '%s' "$new" | head -3 | tr '\n' ' ')"; fi
