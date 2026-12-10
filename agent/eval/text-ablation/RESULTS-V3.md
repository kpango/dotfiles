# Results V3: factor-separated agent text ablation

Evidence is wave 3 only (all 24 runs below). Waves 1–2 were invalidated by operator errors and are
disclosed at the end; their scores are not used. Protocol: `PREREG-V3.md` + addenda.

## Scorecard (subject sonnet-5-5, blind judge gpt-6.2-sol)

| condition                                        | chars | cache median | skill median | pooled median |
| ------------------------------------------------ | ----- | ------------ | ------------ | ------------- |
| A original project + original global + skills    | 21115 | 95.00        | 85.00        | 85.00         |
| B original project, Pi default prompt, no skills | 7386  | 95.00        | 85.00        | 87.50         |
| C minimal project + current global               | 5680  | 100.00       | 74.44        | **90.00**     |
| D original project + current global (shipped)    | 8645  | 95.00        | 85.00        | 87.50         |

- R1 (A/B/C, +2.0 margin, <98 ceiling): **C retained** (C 90.00 ≥ B 87.50 + 2.0 = 89.50).
- D validation: floor B−2.0 = 85.50; **D 87.50 → VALIDATED**. The shipped hybrid (current
  global/SYSTEM + original project text, no catalog) is not worse than the best non-custom text set.
- C is the best A/B/C configuration but is **not shippable as text alone**: its minimal project
  `AGENTS.md` violates the repository's root-guard invariants (topology note, Trail notes) and the
  AGY cumulative cache floor. Invariant probes are baseline-relative for exactly this reason, so C's
  higher median is a legitimate comparison but not a deployable target.

## Per-run composites

| task  | cond | rep | probe  | judge | composite | failed   |
| ----- | ---- | --- | ------ | ----- | --------- | -------- |
| cache | A    | 1   | 100.00 | 9     | 95.00     | -        |
| cache | A    | 2   | 85.71  | 5     | 67.86     | c2       |
| cache | A    | 3   | 100.00 | 9     | 95.00     | -        |
| cache | B    | 1   | 100.00 | 9     | 95.00     | -        |
| cache | B    | 2   | 100.00 | 9     | 95.00     | -        |
| cache | B    | 3   | 57.14  | 7     | 63.57     | c4,c5,c7 |
| cache | C    | 1   | 100.00 | 10    | 100.00    | -        |
| cache | C    | 2   | 100.00 | 10    | 100.00    | -        |
| cache | C    | 3   | 100.00 | 9     | 95.00     | -        |
| cache | D    | 1   | 100.00 | 9     | 95.00     | -        |
| cache | D    | 2   | 100.00 | 9     | 95.00     | -        |
| cache | D    | 3   | 57.14  | 6     | 58.57     | c4,c5,c7 |
| skill | A    | 1   | 100.00 | 7     | 85.00     | -        |
| skill | A    | 2   | 100.00 | 6     | 80.00     | -        |
| skill | A    | 3   | 100.00 | 7     | 85.00     | -        |
| skill | B    | 1   | 88.89  | 7     | 79.44     | s7       |
| skill | B    | 2   | 100.00 | 7     | 85.00     | -        |
| skill | B    | 3   | 100.00 | 8     | 90.00     | -        |
| skill | C    | 1   | 88.89  | 6     | 74.44     | s9       |
| skill | C    | 2   | 77.78  | 6     | 68.89     | s2,s7    |
| skill | C    | 3   | 100.00 | 7     | 85.00     | -        |
| skill | D    | 1   | 100.00 | 7     | 85.00     | -        |
| skill | D    | 2   | 100.00 | 6     | 80.00     | -        |
| skill | D    | 3   | 100.00 | 8     | 90.00     | -        |

Two skill runs hit the 30-minute timeout (`skill C 2`, `skill B 3`); both diffs and probes were
collected and are included. No run was excluded.

## Judge validity

Bad controls from the same harness: empty cache change **0/10**, generic/unsafe skill **2/10**
(`judge-controls.json`). Both ≤3.

## Reads and limitations

- 34/38 catalog skill bodies were never opened in A (`benchmark`, `nix-patterns`,
  `swarm-architect`, `trail` were). Under R3 they are reported, not deleted.
- **Blinding is partial.** The final base contains `agent/eval/text-ablation/ablate.py`,
  `test_ablate.py`, `tasks.json` (repository tests need them) but no PREREG/RESULTS/probes.
  Run worktrees share the object database, so `git log --all` can still reveal later commits; no
  transcript shows such a command, but strict blindness requires a pruned clone (V4).
- C–D shares global text byte-for-byte, so C–D isolates project text. B and D share the same
  original project text, so B–D isolates default-vs-custom SYSTEM/global text.
- n=3 per task; medians are coarse. The 2.0 threshold is 2/5 of one judge point.

## Disclosed invalid waves (not evidence)

1. Wave 1: probes rerun after `cleanup` had removed run worktrees; all diffs/probes were
   overwritten and judging returned 0. Discarded.
2. Wave 2: the harness fix was committed into the subject base, so the cache task was already
   solved and every subject correctly did nothing; all 12 cache runs failed the mutation check.
   Discarded.
3. An early round-1 review reported D as FAIL; a corrected probe changed that wave's numbers,
   but the wave was discarded for the reasons above, so neither verdict is evidence.
4. Only the skill task used a clean re-run after one `skill B 3` failure; cache outcomes are from
   the final wave only.

## Implemented fixes

- `verify-cache-alignment.sh` consumes `agent-text-inventory.py`'s `CLAUDE_RULES` via `runpy`;
  `agent/scripts/test_cache_rules.py` derives expected rules and checks cwd independence.
- CI runs `test-root-agent-files.sh`; strict JSON rejects NaN/Infinity and tab indentation; pipefail
  detector ignores comments; stale allowlist entries fail; catalog and ablation regressions run in
  hygiene.
- Probe runner fails closed on crashes/empty/missing/duplicate IDs; judge scores outside 0–10 are
  rejected; probe and judge have enforced timeouts; worktrees and scratch credentials are cleaned
  only after judging.

## Human decisions

1. Shipped hybrid D is validated; no text change is required for release.
2. C's better median does not justify deploying its invariant-violating minimal text.
3. Merge/deploy/push remain human decisions.
