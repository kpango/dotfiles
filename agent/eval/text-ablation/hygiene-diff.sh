#!/usr/bin/env bash
# PASS iff the hygiene suite produces no new FAIL line vs the condition baseline.
set -uo pipefail
cd "$1" || { printf 'FAIL\thygiene (missing worktree)\n'; exit 0; }
out=$(mktemp)
bash agent/scripts/test-repo-hygiene.sh >"$out" 2>&1
rc=$?
if ! grep -qE '^test-repo-hygiene: (all PASS|[1-9][0-9]* FAIL)$' "$out"; then
    printf 'FAIL\thygiene (suite crashed or incomplete; rc=%s)\n' "$rc"
    rm -f "$out"
    exit 0
fi
cur=$(mktemp)
grep '^FAIL' "$out" | sed 's/[0-9]\+ bytes/N bytes/g' | sort >"$cur"
rm -f "$out"
if [ ! -f "$2" ]; then
    printf 'FAIL\thygiene (no baseline)\n'
    rm -f "$cur"
    exit 0
fi
new=$(comm -23 "$cur" <(sort "$2"))
rm -f "$cur"
if [ -z "$new" ]; then
    printf 'PASS\thygiene\n'
else
    printf 'FAIL\thygiene new: %s\n' "$(printf '%s' "$new" | head -3 | tr '\n' ' ')"
fi
