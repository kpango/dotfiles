---
name: systematic-debugging
description: Root-cause-first debugging for bugs, test/build failures, and unexpected behavior; failing test before fix, 3-strike architecture check.
---

# Systematic Debugging

## When to Activate

- Test failures, production bugs, build/CI failures, or unexpected behavior
- Performance regressions or integration issues, especially after a failed fix attempt

## Iron Law

Do not propose or apply fixes before completing Phase 1 root-cause investigation and writing a failing reproducer test.

## Four-Phase Process

1. **Root Cause Investigation**:
   - Read full error messages, warnings, and stack traces (line numbers, file paths, error codes).
   - Establish deterministic reproduction; check recent `git diff`, commits, config, and dependencies.
   - Across multi-component boundaries (CI -> build -> runtime -> DB), instrument entry/exit values at each boundary once to isolate the failing layer before editing.
   - Trace bad values backward through the call stack to their origin; fix at the source, never at the symptom.
2. **Pattern & Diff Analysis**:
   - Locate a working reference in the same codebase and read it completely (never skim).
   - List every difference and dependency assumption between working and broken paths.
3. **Minimal Hypothesis Testing**:
   - State one specific hypothesis ("X is root cause because Y").
   - Test with the smallest single-variable change; if disproved, revert/form a new hypothesis instead of stacking fixes.
4. **Failing Test -> Single Fix -> Verify**:
   - Write the minimal failing reproducer test first and confirm it fails for the expected defect (not a typo or syntax error).
   - Apply one targeted root-cause fix with no bundled refactoring.
   - Verify with fresh command output (`verify-before-assert.md`).

## 3-Strike Architecture Gate

If `>= 3` fix attempts fail, or each fix exposes new shared state/coupling or symptoms elsewhere, **STOP** (do not attempt Fix #4). Question the underlying architecture/assumptions and discuss with the user before proceeding.

## Supporting Techniques

- **Defense-in-Depth**: After fixing the root cause, add validation at multiple boundaries so invalid state fails fast.
- **Condition-Based Waiting**: Replace arbitrary `sleep`/timeouts in tests or retries with explicit condition polling.
