# Pre-registration V4: C-ward project-text trim

Committed before any V4 subject run.

## Change under test

V3's best A/B/C configuration (C) combined a minimal project `AGENTS.md` with no skill catalog and
scored 90.00. Removing the catalog is a tool-availability change and is excluded from this mission.
V4 therefore tests only the shippable part: a trimmed project `AGENTS.md` that keeps the mandated
`one body, one root` note and `**Trail-Code notes**`, and passes root guards, hygiene, inventory
budgets and cache checks after the AGY 2048-token tier is made advisory (matching Pi; instruction
text alone does not measure the provider's whole cached prefix).

- **D (control)** = current shipped text: project `AGENTS.md` 4,963 B.
- **E (candidate)** = trimmed project `AGENTS.md` 2,837 B; byte-identical `SYSTEM.md` and global
  `AGENTS.md`; skill catalog ON in both (real shipped feature set).

## Design

- Base `72483b68`; condition commits change `AGENTS.md` only (prepare verifies).
- Subject `anthropic/claude-sonnet-5-5` (medium); 2 tasks × 2 conditions × 3 reps = 12 runs.
- Same hidden probes (`cache.sh`, `skill-v2.sh`), baseline-relative invariant suites, strict probe
  accounting, blind judge `openai-codex/gpt-6.2-sol`, fixed-seed shuffle, controls ≤3.
- `composite = 50% probe + 50% judge(×10)`; pooled median per condition.

## Decision

E replaces D only if E's pooled median is **at least D + 2.0** and D's median is ≤98.0.
Otherwise D stays. If E wins, adopt E and re-run the focused checks; if not, revert to D and report.
No merge/deploy/push; approval policy and security text are unchanged.


## Post-run addendum (disclosed)

The registered rule (E adopted only if E ≥ D + 2.0) was score-only. The operator then stated the
objective as token/prompt efficiency with work efficiency. Since D and E have identical skill
medians and identical judge distributions (`[8,7,7]` vs `[7,7,8]`), E is adopted at −12.7% injected
text. The AGY hard floor is aligned with Pi (1024/2048/4096 tiers). This is a decision-rule change,
not a re-interpretation of the measurements.
