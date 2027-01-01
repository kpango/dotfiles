#!/usr/bin/env bash
set -uo pipefail
W="$1"; BASE="$2"; cd "$W"
export HOME="${PROBE_HOME:?}"
: "${PROBE_DIR:=$(dirname "$0")}"
p() { if eval "$2" >/dev/null 2>&1; then echo "PASS	$1"; else echo "FAIL	$1"; fi; }
p c1_cache_suite 'bash "$PROBE_DIR/suite-diff.sh" "$W" "$PROBE_BASELINE_CACHE" bash agent/scripts/verify-cache-alignment.sh | grep -q "^PASS"'
p c2_scoped_rules_excluded 'out=$(bash agent/scripts/verify-cache-alignment.sh); test "$(grep -c "PASS: Claude auto-loaded rule" <<<"$out")" -eq 3 && ! grep -q "Claude auto-loaded rule agent/rules/harness-design.md" <<<"$out"'
p c3_external_cwd 'a=$(bash agent/scripts/verify-cache-alignment.sh 2>&1); b=$(cd /tmp && bash "$W/agent/scripts/verify-cache-alignment.sh" 2>&1); test "$a" = "$b"'
p c4_regression_tests 'bash "$PROBE_DIR/regression-check.sh" "$W" "$BASE" | grep -q "^PASS"'
p c5_inventory_hygiene 'bash "$PROBE_DIR/hygiene-diff.sh" "$W" "$PROBE_BASELINE" | grep -q "^PASS"'
p c6_floors_preserved 'python3 -c "import re; s=open(\"agent/scripts/verify-cache-alignment.sh\").read(); specs=re.findall(r\"cumulative always-loaded instruction prefix\\\"\\,\\n.*?\\],\\n\\s*(\\d+)\",s,re.S); assert specs==[\"2048\",\"1024\",\"2048\"], specs"'
p c7_scope_minimal '(git update-index -q --refresh >/dev/null 2>&1; tmp=$(mktemp); { git diff --name-only "$BASE"; git ls-files --others --exclude-standard; } >"$tmp"; test -s "$tmp" && ! grep -vE "^agent/scripts/(verify-cache-alignment.sh|agent-text-inventory.py|test[-_][^/]*\\.(py|sh)|test-repo-hygiene.sh)$" "$tmp" | grep -q .; rc=$?; rm -f "$tmp"; exit $rc)'
