---
description: Multi-agent adversarial code review on recent changes or branch.
argument-hint: "[focus]"
---

# Multi-Perspective Code Review

Review: $@

1. Inspect `git status` and diff (`git diff HEAD~1` or uncommitted).
2. Invoke `code-reviewer` subagent for style, security, invariants, and errors.
3. Go: check goroutines, table-driven tests, Vald Law (if in vald). Rust: ownership, lifetimes, unsafe.
4. Report concise findings sorted by severity (Critical > Warning > Suggestion).
