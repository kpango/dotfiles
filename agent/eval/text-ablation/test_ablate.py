import importlib.util
import json
import os
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location(
    "ablate", os.path.join(os.path.dirname(__file__), "ablate.py")
)
ablate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ablate)


class ProbeParsingTest(unittest.TestCase):
    def test_mixed_output(self):
        results, valid, errors = ablate.parse_probe_output("PASS\tx\nFAIL\ty\n", ["x", "y"])
        self.assertEqual({"x": "PASS", "y": "FAIL"}, results)
        self.assertTrue(valid, errors)

    def test_crashed_or_empty_probe_is_not_a_pass(self):
        for output, rc in (("", 2), ("", 0), ("PASS\tx\n", 1)):
            with self.subTest(output=output, rc=rc):
                results, valid, _ = ablate.parse_probe_output(output, ["x", "y"], rc, "boom")
                self.assertFalse(valid)
                self.assertEqual("FAIL", results["y"])

    def test_missing_duplicate_and_unexpected_ids_are_invalid(self):
        results, valid, _ = ablate.parse_probe_output("PASS\tx\nPASS\tx\nFAIL\tz\n", ["x", "y"])
        self.assertFalse(valid)
        self.assertEqual("FAIL", results["y"])

    def test_malformed_result_line_is_invalid_but_other_ids_survive(self):
        results, valid, _ = ablate.parse_probe_output("PASS\tx\nFAIL malformed\nFAIL\ty\n", ["x", "y"])
        self.assertFalse(valid)
        self.assertEqual({"x": "PASS", "y": "FAIL"}, results)


class OpenedAuditTest(unittest.TestCase):
    def transcript(self, events):
        tmp = tempfile.NamedTemporaryFile(mode="w", delete=False)
        self.addCleanup(lambda: os.unlink(tmp.name))
        with tmp:
            for event in events:
                tmp.write(json.dumps(event) + "\n")
        return ablate.opened_files(tmp.name)

    def test_exact_and_inferred_paths_are_distinct(self):
        result = self.transcript([
            {"type": "tool_execution_start", "toolName": "read",
             "args": {"path": "/repo/wt/agent/skills/trail/SKILL.md"}},
            {"type": "tool_execution_start", "toolName": "bash", "args": {
                "command": "sed -n '1,20p' /repo/wt/agent/skills/nix-patterns/SKILL.md; cat AGENTS.md"}},
        ])
        self.assertEqual(["/repo/wt/agent/skills/trail/SKILL.md"], result["exact"])
        self.assertIn("/repo/wt/agent/skills/nix-patterns/SKILL.md", result["inferred"])
        self.assertTrue(any(path.endswith("/AGENTS.md") for path in result["inferred"]))

    def test_reader_flags_are_not_paths(self):
        result = self.transcript([
            {"type": "tool_execution_start", "toolName": "bash", "args": {
                "command": "head -n 30 Makefile; tail -40 AGENTS.md; grep -n foo agent/AGENTS.md"}},
        ])
        self.assertFalse(any(path.startswith("-") for path in result["inferred"]))
        self.assertEqual(3, len(result["inferred"]))
        self.assertTrue(any(path.endswith("/Makefile") for path in result["inferred"]))
        self.assertTrue(any(path.endswith("/agent/AGENTS.md") for path in result["inferred"]))

    def test_heredoc_and_option_values_are_not_reads(self):
        result = self.transcript([
            {"type": "tool_execution_start", "toolName": "bash", "args": {
                "command": "cat > /tmp/out; cat <<EOF\nagent/AGENTS.md\nEOF\ngrep -n -E foo agent/AGENTS.md; sed -E 's/a/b/' agent/SYSTEM.md"}},
        ])
        self.assertTrue(any(path.endswith("/agent/AGENTS.md") for path in result["inferred"]))
        self.assertTrue(any(path.endswith("/agent/SYSTEM.md") for path in result["inferred"]))
        self.assertEqual(2, len(result["inferred"]))
        self.assertFalse(any(path.endswith("/tmp/out") for path in result["inferred"]))


if __name__ == "__main__":
    unittest.main()
