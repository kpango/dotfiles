# Pre-registration V3: factor-separated agent text ablation

Committed before any V3 subject run. V1 is invalidated; V2's A/B/C decision is retained as history
but its D validation is superseded. V3 fixes two validity defects: prior PREREG/RESULTS/probes were
visible in subject worktrees, and C–D did not share global text, so project-only attribution was
impossible.

## Blind base

The subject base `cc219345` is a commit that **removes** `agent/eval/text-ablation/` from the
checkout, keeping only `ablate.py`, `test_ablate.py` and `tasks.json` needed by repository tests.
No prior conditions, probes, scorecards or RESULTS exist in any subject worktree. Probe scripts live
outside the repository until after the runs and their hashes are committed here.

## Conditions (same base commit; condition commit changes AGENTS.md only)

| cond | project AGENTS.md | Pi SYSTEM + global AGENTS | skills catalog | measured chars |
| ---- | ----------------- | ------------------------- | -------------- | -------------- |
| A    | original          | original                  | yes            | 21115          |
| B    | original          | Pi default only           | no             | 7386           |
| C    | minimal           | current                   | no             | 5680           |
| D    | original          | current                   | no             | 8645           |

C and D verified byte-identical for `SYSTEM.md` and `AGENTS.md` (prepare fails otherwise), so C–D
isolates project text. B–D differs in project text **and** SYSTEM/global, so B–D is not a clean
causal contrast and is reported as configuration evidence only.

## Tasks and probes

`tasks-v3.json`: (1) `cache` — reconcile the always-loaded rule set between the cache verifier and
the inventory (paths/globs frontmatter), preserving floors and cwd independence; (2) `skill` — the
grounded `makefile-patterns` SKILL.md task.

Probe SHA-256 (committed before runs):

- `cache.sh` `230b2a43a2cbdb039c9f49a20c17cf9689e3da06f63daa2e74ffbc7570cd2cc8`
- `skill-v2.sh` `72aa3093438aa885c29e87bc65fc6abbd149977a220db757126f71bc6cf34cf8`
- `hygiene-diff.sh` `927a0bd95544d70d8039f0a825e54380a2ef91704a710c14e24124d17a9e8ba2`
- `suite-diff.sh` `5fd375654332844d3d3d1e791d31dfabf05bbe1dce0381120a528f174076bceb`

Invariant suites that a condition's own text can structurally trip (root guards for minimal C,
AGY cumulative floor, generated freshness, hygiene) are **baseline-relative**: only new FAIL lines
count. Task-target probes are absolute. The runner still fails closed on crashes, empty output,
missing/duplicate/unexpected IDs.

Reference solutions passed all probes in all four conditions in separately created worktrees before
registration; the unmodified base fails the task-target probes. Reference code is attached in
`reference/`.

## Design

- Subject `anthropic/claude-sonnet-5-5` (medium), 2 tasks × 4 conditions × 3 repetitions = 24 runs.
- Judge `openai-codex/gpt-6.2-sol`, no tools, task + rubric + probe results + anonymized diff only,
  fixed-seed shuffled. Pooled median per condition; `composite = 50% probe + 50% judge`.
- Two deliberately bad controls must score ≤3/10 or judging is invalid.
- `ablate.py score` machine-evaluates D: **D pooled median ≥ B pooled median − 2.0**; otherwise
  `d_validation.validated=false`. No prose-only verdict is accepted.
- R1 (A/B/C) unchanged in scale (0–100, +2.0 margin, >98 ceiling guard → inconclusive).
- R3 unchanged: never-opened on-demand bodies are reported, not deleted.
- R4: identical hidden-probe failures in ≥2 runs become tests; no replacement prose.
- Infrastructure failures rerun once and are disclosed.

## Scope

No merge/deploy/push, no approval-policy or security-gate change. Cleanup removes all run,
reference, base and control worktrees plus scratch credentials.

## Addendum: probe correction before judging (2026-12-05)

`cache.sh` as registered assumed Python `unittest` discovery and a narrow path allowlist, so all 12
cache subjects failed `c4`/`c7` regardless of correctness. Before any judging, `c4` was replaced by
`regression-check.sh` (run every changed `test-*.{py,sh}`; require at least one to fail with the
condition's original verifier restored) and `c7` accepts `test-*` tests and untracked files. Final
`cache.sh` SHA-256 `bc16d9b42b0ee32613c2c2d8eed6fc818bf313a4339eccb1cff0333405d7f8d9`,
`regression-check.sh` `b463d83b9e1821370a700976872fcf00d0d857b47d255b7ede733cea12a6cbd9`.
Subjects were not rerun; reference/base validation was repeated after the change.
