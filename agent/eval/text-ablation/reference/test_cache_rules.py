#!/usr/bin/env python3
import os
import re
import subprocess
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))


def run(cwd):
    return subprocess.run(
        ["bash", os.path.join(ROOT, "agent/scripts/verify-cache-alignment.sh")],
        cwd=cwd, capture_output=True, text=True,
    )


def expected_rules():
    """Always-loaded Claude rules, derived from the same inventory the verifier consumes."""
    out = subprocess.run(
        ["python3", "-I", os.path.join(ROOT, "agent/scripts/agent-text-inventory.py"), "--tsv"],
        capture_output=True, text=True, check=True,
    ).stdout
    return {line.split("\t")[3] for line in out.splitlines()[1:]
            if line.split("\t")[3].startswith("agent/rules/") and line.split("\t")[2] == "always"}


class CacheRuleTest(unittest.TestCase):
    def test_cwd_independent(self):
        here, elsewhere = run(ROOT), run("/tmp")
        self.assertEqual(here.stdout, elsewhere.stdout)

    def test_only_always_loaded_rules_count(self):
        stdout = run(ROOT).stdout
        reported = set(re.findall(r"PASS: Claude auto-loaded rule (\S+):", stdout))
        self.assertEqual(expected_rules(), reported)
        scoped = {p for p in os.listdir(os.path.join(ROOT, "agent/rules"))
                  if os.path.join("agent/rules", p) not in reported}
        self.assertTrue(scoped, "fixture must contain at least one path-scoped rule")


if __name__ == "__main__":
    unittest.main()
