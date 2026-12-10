#!/usr/bin/env bash
# Mechanical replacements for prose style rules formerly in AGENTS.md:
#   1. every tracked JSON file parses strictly and is indented with 2 spaces
#   2. no trailing whitespace in tracked agent/, Makefile, .github/ and root AGENTS.md text
#   3. agent/ shell scripts (except sourced *-lib.sh) set pipefail; ALLOW_NO_PIPEFAIL is a ratchet
#   4. always-loaded root instruction prose stays within agent-text-inventory.py ROOT_BUDGET
set -euo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
fails=0
fail() { echo "FAIL: $1"; fails=$((fails + 1)); }

# Tests that intentionally run without errexit/pipefail to tally failures. Shrink only.
ALLOW_NO_PIPEFAIL=(
    agent/skills/swarm-graph/scripts/test-graph-compile.sh
    agent/skills/swarm-implement/scripts/test-fable-gate.sh
    agent/skills/swarm-implement/scripts/test-fable-guard.sh
    agent/skills/swarm-implement/scripts/test-write-scope-gate.sh
    agent/skills/swarm-loop/scripts/test-loop-status.sh
    agent/skills/swarm-loop/scripts/test-self-improve-register.sh
    agent/skills/swarm-meta/scripts/test-harness-guard.sh
)

py_status=0
py_out="$(python3 -I - 2>&1 <<'PY'
import json, os, re, subprocess
files = subprocess.run(["git", "ls-files", "-z"], check=True, capture_output=True).stdout.decode().split("\0")
text_re = re.compile(r"\.(md|sh|json|py|ts|ya?ml|toml|mk|tsv)$|(^|/)Makefile$")
for f in files:
    if not f or os.path.islink(f) or not os.path.isfile(f):
        continue
    if f.endswith(".json"):
        s = open(f, encoding="utf-8").read()
        def no_dup(pairs):
            keys = [k for k, _ in pairs]
            if len(keys) != len(set(keys)):
                raise ValueError("duplicate key")
            return dict(pairs)
        def no_constant(value):
            raise ValueError("non-standard numeric constant: " + value)
        try:
            json.loads(s, object_pairs_hook=no_dup, parse_constant=no_constant)
        except ValueError as e:
            print("json-parse\t%s\t%s" % (f, e))
            continue
        if re.search(r"\n\t+\S", s):
            print("json-indent\t%s\ttab indentation" % f)
        ind = [len(m.group(1)) for m in re.finditer(r"\n( +)\S", s)]
        if ind and min(ind) != 2:
            print("json-indent\t%s\tmin indent %d" % (f, min(ind)))
    if text_re.search(f) and f.startswith(("agent/", "Makefile", ".github/", "AGENTS.md")):
        for n, line in enumerate(open(f, encoding="utf-8", errors="replace"), 1):
            if line.rstrip("\n") != line.rstrip("\n").rstrip(" \t"):
                print("trailing-ws\t%s\tline %d" % (f, n))
                break
PY
)" || py_status=$?
if [[ "$py_status" -ne 0 ]]; then
    fail "static scan crashed (exit $py_status): $py_out"
elif [[ -n "$py_out" ]]; then
    while IFS=$'\t' read -r kind file detail; do fail "$kind: $file ($detail)"; done <<<"$py_out"
else
    echo "PASS: JSON strict/2-space and no trailing whitespace"
fi

pf_bad=0
for a in "${ALLOW_NO_PIPEFAIL[@]}"; do
    git ls-files --error-unmatch "$a" >/dev/null 2>&1 || { fail "pipefail: stale allowlist entry: $a"; pf_bad=1; }
done
while IFS= read -r f; do
    case "$f" in *-lib.sh|agent/scripts/lib/*) continue ;; esac
    allowed=0
    for a in "${ALLOW_NO_PIPEFAIL[@]}"; do [[ "$f" == "$a" ]] && allowed=1; done
    if head -40 "$f" | grep -E '^[[:space:]]*set[[:space:]].*pipefail' >/dev/null; then
        [[ "$allowed" -eq 1 ]] && { fail "pipefail: $f now sets pipefail; remove it from ALLOW_NO_PIPEFAIL"; pf_bad=1; }
    elif [[ "$allowed" -eq 0 ]]; then
        fail "pipefail: $f must set pipefail (set -euo pipefail)"
        pf_bad=1
    fi
done < <(git ls-files 'agent/*.sh')
[[ "$pf_bad" -eq 0 ]] && echo "PASS: agent/ shell scripts set pipefail (ratchet: ${#ALLOW_NO_PIPEFAIL[@]} allowed)"

if budget_out="$(python3 -I agent/scripts/agent-text-inventory.py --check-budget 2>&1)"; then
    echo "PASS: root instruction prose within budget"
else
    fail "root prose budget: $(grep FAIL <<<"$budget_out" | tr '\n' ' ')"
fi

if ! python3 -I agent/scripts/test-agent-text-inventory.py; then
    fail "agent-text inventory unit tests"
fi
if ! python3 -I agent/scripts/test-cache-rules.py; then
    fail "cache rule-scope regression tests"
fi
if ! python3 -I agent/eval/text-ablation/test_ablate.py; then
    fail "text-ablation regression tests"
fi
if ! bash agent/scripts/test-catalog-health-regressions.sh; then
    fail "catalog-health regression tests"
fi

[[ "$fails" -eq 0 ]] || { echo "test-repo-hygiene: $fails FAIL"; exit 1; }
echo "test-repo-hygiene: all PASS"
