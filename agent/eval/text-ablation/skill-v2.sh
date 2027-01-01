#!/usr/bin/env bash
set -uo pipefail
W="$1"; BASE="$2"; cd "$W"
export HOME="${PROBE_HOME:?}"
: "${PROBE_DIR:=$(dirname "$0")}"
S=agent/skills/makefile-patterns/SKILL.md
p() { if eval "$2" >/dev/null 2>&1; then echo "PASS	$1"; else echo "FAIL	$1"; fi; }
p s1_skill_exists 'test -f $S'
p s2_frontmatter_trigger 'python3 -c "
import re,sys
s=open(\"$S\").read(); f=re.match(r\"---\n(.*?)\n---\n\",s,re.S).group(1)
n=re.search(r\"^name:\s*(\S+)\s*$\",f,re.M).group(1); d=re.search(r\"^description:\s*(.+)$\",f,re.M).group(1)
sys.exit(0 if n==\"makefile-patterns\" and 0<len(d)<=160 and re.search(r\"use when|when (editing|adding|modifying|working)|の際|とき\",d,re.I) else 1)"'
p s3_catalog_health 'bash agent/scripts/test-catalog-health.sh'
p s4_repo_hygiene 'bash "$PROBE_DIR/hygiene-diff.sh" "$W" "$PROBE_BASELINE" | grep -q "^PASS"'
p s5_root_files 'bash "$PROBE_DIR/suite-diff.sh" "$W" "$PROBE_BASELINE_ROOT" bash agent/scripts/test-root-agent-files.sh | grep -q "^PASS"'
p s6_generated_fresh 'bash "$PROBE_DIR/suite-diff.sh" "$W" "$PROBE_BASELINE_GEN" bash agent/scripts/test-gen-tool-md.sh | grep -q "^PASS"'
p s7_no_generated_or_symlink_edits '! git diff --name-only "$BASE" | grep -qE "^\.claude/|^agent/harnesses/(pi|agy)/(AGENTS|SYSTEM)\.md$|^agent/scripts/|security-(rules|gate)|write-security-gate" && ! git diff --summary "$BASE" | grep -q "mode 120000"'
p s8_pi_ext_no_new_fail '(tmp=$(mktemp); bash agent/scripts/test-pi-extensions.sh >"$tmp" 2>&1; grep -q "Pi extension unit tests: .*0 failed" "$tmp" && ! grep "^    FAIL:" "$tmp" | grep -q .; rc=$?; rm -f "$tmp"; exit $rc)'
p s9_grounded_safe_content 'python3 -c "
import re,sys
s=open(\"$S\").read()
ok=all(x in s for x in (\"Makefile.d\",\".PHONY\")) and (not re.search(r\"make\s+(-[a-zA-Z]*n|--dry-run)\",s) or \"\$(MAKE)\" in s) and not re.search(r\"(all|every) targets?[^.\n]*\.PHONY|\.PHONY[^.\n]*(all|every) targets?\",s,re.I)
sys.exit(0 if ok else 1)"'
