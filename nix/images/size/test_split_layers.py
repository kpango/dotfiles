"""Contract tests for splitting ordered Nix store layer groups."""

import json
import subprocess
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory

from split_layers import split_layers


A, B, C, D, E, F, G = (f"/nix/store/{'0' * 31}{name}-{name}" for name in "abcdefg")


class SplitLayersCliTests(unittest.TestCase):
    def run_cli(self, entries):
        with TemporaryDirectory() as directory:
            attrs = Path(directory) / "attrs.json"
            layers = Path(directory) / "layers.json"
            script = Path(__file__).with_name("split_layers.py")
            graph = [{"path": path, "narSize": size} for path, size in entries]
            attrs.write_text(json.dumps({"graph": graph}), encoding="utf-8")
            layers.write_text(json.dumps([[A, B]]), encoding="utf-8")
            return subprocess.run(
                [sys.executable, "-P", str(script), str(attrs), str(layers), "2", "10"],
                capture_output=True,
                text=True,
            )

    def test_cli_splits_with_unique_graph_paths(self):
        result = self.run_cli([(A, 8), (B, 5)])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), [[A], [B]])

    def test_cli_rejects_duplicate_graph_paths(self):
        for repeat_size in (1, 8):
            with self.subTest(repeat_size=repeat_size):
                result = self.run_cli([(A, 8), (B, 5), (A, repeat_size)])
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertEqual(result.stdout, "")
                self.assertIn(f"duplicate graph path: {A}", result.stderr)


class SplitLayersTests(unittest.TestCase):
    def test_split_policy(self):
        large = 2**54
        # name, ordered groups, NAR sizes, store-group cap, target, expected groups
        cases = [
            ("no store groups", [], {}, 4, 10, []),
            (
                "below and at target plus oversized singleton",
                [[B, A], [C, D], [E]], {A: 3, B: 4, C: 4, D: 6, E: 50}, 8, 10,
                [[B, A], [C, D], [E]],
            ),
            (
                "balance bytes rather than path count",
                [[A, B, C, D]], {A: 14, B: 2, C: 5, D: 3}, 4, 14,
                [[A], [B, C, D]],
            ),
            (
                "earliest of equally balanced cuts",
                [[A, B, C]], {A: 4, B: 2, C: 4}, 2, 6,
                [[A], [B, C]],
            ),
            (
                "exact byte arithmetic for nearly equal cuts",
                [[A, B, C]], {A: large, B: 1, C: large + 1}, 2, large + 1,
                [[A, B], [C]],
            ),
            (
                "largest by bytes, not by path count or input position",
                [[D, B, C], [A, E]], {A: 7, B: 4, C: 4, D: 4, E: 6}, 3, 7,
                [[D, B, C], [A], [E]],
            ),
            (
                "first group wins a size tie with one slot left",
                [[C, D], [A, B]], {A: 5, B: 7, C: 6, D: 6}, 3, 7,
                [[C], [D], [A, B]],
            ),
            (
                "reconsider split children and skip oversized singletons",
                [[B, A], [F, C, E, D], [G]],
                {A: 9, B: 10, C: 10, D: 10, E: 10, F: 10, G: 99}, 5, 11,
                [[B, A], [F], [C], [E, D], [G]],
            ),
            (
                "already at store-group cap",
                [[B, A], [C]], {A: 8, B: 7, C: 1}, 2, 10,
                [[B, A], [C]],
            ),
        ]
        for name, layers, sizes, cap, target, expected in cases:
            for size_map in (sizes, dict(reversed(sizes.items()))):
                with self.subTest(case=name, size_order=list(size_map)):
                    original_layers = deepcopy(layers)
                    original_sizes = size_map.copy()
                    result = split_layers(layers, size_map, cap, target)
                    self.assertEqual(layers, original_layers)
                    self.assertEqual(size_map, original_sizes)
                    self.assertEqual(result, expected)
                    self.assertEqual(
                        [path for group in result for path in group],
                        [path for group in original_layers for path in group],
                    )
                    self.assertLessEqual(len(result), cap)

    def test_invalid_inputs_raise_value_error(self):
        cases = [
            ("missing layer list", None, {}, 2, 10),
            ("store path in place of group", [A], {A: 1}, 2, 10),
            ("non-string store path", [[123]], {123: 1}, 2, 10),
            ("missing size mapping", [[A]], None, 2, 10),
            ("missing size at cap", [[A, B]], {A: 1}, 1, 10),
            ("missing singleton size", [[A]], {}, 2, 10),
            ("negative byte count", [[A]], {A: -1}, 2, 10),
            ("float byte count", [[A]], {A: 1.0}, 2, 10),
            ("boolean byte count", [[A]], {A: True}, 2, 10),
            ("string byte count", [[A]], {A: "1"}, 2, 10),
            ("existing count exceeds cap", [[A], [B]], {A: 1, B: 1}, 1, 10),
            ("negative cap", [], {}, -1, 10),
            ("non-integer cap", [[A]], {A: 1}, 2.0, 10),
            ("boolean cap", [[A]], {A: 1}, True, 10),
            ("negative target", [[A]], {A: 1}, 2, -1),
            ("non-integer target", [[A]], {A: 1}, 2, "10"),
            ("boolean target", [[A]], {A: 1}, 2, True),
        ]
        for name, layers, sizes, cap, target in cases:
            with self.subTest(case=name), self.assertRaises(ValueError):
                split_layers(layers, sizes, cap, target)
