#!/usr/bin/env python3
import contextlib
import importlib.util
import io
import os
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location(
    "agent_text_inventory", os.path.join(os.path.dirname(__file__), "agent-text-inventory.py")
)
inventory = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(inventory)


class InventoryTest(unittest.TestCase):
    def setUp(self):
        self.root = inventory.ROOT
        self.roots = inventory.ROOTS
        self.measured_roots = inventory.MEASURED_ROOTS
        self.rows = inventory.rows

    def tearDown(self):
        inventory.ROOT = self.root
        inventory.ROOTS = self.roots
        inventory.MEASURED_ROOTS = self.measured_roots
        inventory.rows = self.rows

    def test_claude_auto_loaded_rules_are_roots(self):
        rules = {p for p in inventory.ROOTS["claude"] if p.startswith("agent/rules/")}
        self.assertEqual(5, len(rules))
        for path in rules:
            self.assertEqual("always", inventory.classify(path))

    def test_broken_root_symlink_is_a_diagnostic_not_a_traceback(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.symlink(os.path.join(tmp, "missing"), os.path.join(tmp, "broken"))
            inventory.ROOT = tmp
            inventory.ROOTS = {"test": ["broken"]}
            inventory.MEASURED_ROOTS = inventory.ROOTS
            inventory.rows = lambda: []
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                self.assertEqual(1, inventory.main(["--check-budget"]))
            self.assertIn("missing or unreadable: broken", stderr.getvalue())
            self.assertNotIn("Traceback", stderr.getvalue())

    def test_scan_error_is_a_diagnostic(self):
        def failing_rows():
            raise OSError("synthetic read failure")

        inventory.rows = failing_rows
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            self.assertEqual(1, inventory.main([]))
        self.assertIn("inventory unreadable: synthetic read failure", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
