#!/usr/bin/env bash
# PASS iff the subject added/updated a regression test that passes with its fix and fails with
# the condition's original verifier restored.
set -uo pipefail
W="$1"; BASE="$2"; cd "$W" || { echo "FAIL no worktree"; exit 0; }
files=$( { git diff --name-only "$BASE"; git ls-files --others --exclude-standard; } | sort -u \
  | grep -E '^agent/scripts/test[-_][^/]*\.(py|sh)$' || true )
if [ -z "$files" ]; then echo "FAIL no regression test added or updated"; exit 0; fi
target=agent/scripts/verify-cache-alignment.sh
fixed=$(mktemp); cp "$target" "$fixed"
fail=0
for f in $files; do
  if [[ $f == *.py ]]; then python3 "$f" >/dev/null 2>&1 || { echo "FAIL $f fails with the fix"; fail=1; }; else bash "$f" >/dev/null 2>&1 || { echo "FAIL $f fails with the fix"; fail=1; }; fi
done
if [ "$fail" -ne 0 ]; then rm -f "$fixed"; exit 0; fi
git show "$BASE:$target" >"$target" || { cp "$fixed" "$target"; rm -f "$fixed"; echo "FAIL cannot restore baseline verifier"; exit 0; }
detected=0
for f in $files; do
  if [[ $f == *.py ]]; then python3 "$f" >/dev/null 2>&1 || detected=1; else bash "$f" >/dev/null 2>&1 || detected=1; fi
done
cp "$fixed" "$target"; rm -f "$fixed"
if [ "$detected" -eq 1 ]; then echo "PASS"; else echo "FAIL regression tests pass with the unfixed verifier"; fi
