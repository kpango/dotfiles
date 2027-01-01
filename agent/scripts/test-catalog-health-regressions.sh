#!/usr/bin/env bash
# Negative/positive fixtures for skill-content lints, isolated from the real catalog.
set -euo pipefail
ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp -a "$ROOT/agent" "$tmp/agent"
skill="$tmp/agent/skills/makefile-patterns"
mkdir -p "$skill"
printf -- '---\nname: makefile-patterns\ndescription: Makefile conventions.\n---\nRun `make -n` safely.\n' > "$skill/SKILL.md"
if "$tmp/agent/scripts/test-catalog-health.sh" >"$tmp/out" 2>&1; then
    echo "FAIL: catalog-health accepted unsafe/topic-only fixture"
    exit 1
fi
grep -q 'description trigger' "$tmp/out"
grep -q 'dry-run safety' "$tmp/out"
cat > "$skill/SKILL.md" <<'MD'
---
name: makefile-patterns
description: Use when editing this repo's Makefile.d targets.
---
Use tabs. `make -n` still executes recursive `$(MAKE)` recipes.
MD
"$tmp/agent/scripts/test-catalog-health.sh" >/dev/null
echo "PASS: catalog-health trigger and dry-run fixtures"
