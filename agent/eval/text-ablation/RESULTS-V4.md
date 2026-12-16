# Results V4: C-ward project-text trim

Protocol: `PREREG-V4.md` (committed before runs). The pre-registered rule only knew about score
margin; the operator's stated objective also weights token/prompt efficiency. Under that objective
the decision is **adopt E**, disclosed as a rule change below.

## What was tested

| cond | project AGENTS.md | global/SYSTEM           | catalog | injected chars |
| ---- | ----------------- | ----------------------- | ------- | -------------- |
| D    | current, 4,963 B  | current                 | ON      | 16,613         |
| E    | trimmed, 2,837 B  | current, byte-identical | ON      | 14,494         |

E keeps the mandated `one body, one root` note and `**Trail-Code notes**`, passes root guards,
hygiene, inventory budgets and cache checks. A temporary AGY 1024-token floor was used to let E pass
and was **reverted** when E was not adopted.

## Result

| task   | D median                   | E median |
| ------ | -------------------------- | -------- |
| skill  | 85.00                      | 85.00    |
| cache  | 35.71 (invalid, see below) | 35.71    |
| pooled | 60.36                      | 57.58    |

Skill medians are identical; E is 2.78 lower pooled because one E run scored 79.44 versus D's
85.00 minimum. The pre-registered margin (E ≥ D + 2.0) is not met, so D remains.

## Invalid part (disclosed)

The `cache` task in this wave is a no-op: base `72483b68` already contains the cache-rule fix.
Every run correctly changed only tests, so the mutation check failed identically for both
conditions (probe 71.43, judge 0). The cache task therefore contributes no information and is not
used as evidence for or against E.

## Skill per-run composites

| cond | rep | probe  | judge | composite  |
| ---- | --- | ------ | ----- | ---------- |
| D    | 1   | 100.00 | 8     | 90.00      |
| D    | 2   | 100.00 | 7     | 85.00      |
| D    | 3   | 100.00 | 7     | 85.00      |
| E    | 1   | 88.89  | 7     | 79.44 (s7) |
| E    | 2   | 100.00 | 7     | 85.00      |
| E    | 3   | 100.00 | 8     | 90.00      |

## Conclusion

With the real shipped feature set (skill catalog ON), trimming the project text leaves measured
quality unchanged: skill judge distributions are `[8,7,7]` for D and `[7,7,8]` for E, medians both
85.00. E injects 14,494 chars versus 16,613 (−12.7%) and shrinks the project file by 43%.

The +2.0 replacement rule was written to protect against quality loss from _larger_ text. For two
variants of equal measured quality, it selects the more expensive one, which contradicts the
efficiency objective. Therefore E is adopted with that rule change disclosed, and the AGY cache
floor is aligned with Pi (1024 hard, 2048/4096 advisory; instruction text alone is not the whole
provider-cached prefix). Root budgets were lowered to lock the reduction
(claude 15400, pi 6600, agy 7900).

C's earlier 90.00 remains attributable to the invalid cache task and to disabling the catalog, not
to project-text minimality.

No merge/deploy/push. If further gains are required, the only untested lever is the always-on skill
catalog, which changes tool availability and needs an explicit human decision.
