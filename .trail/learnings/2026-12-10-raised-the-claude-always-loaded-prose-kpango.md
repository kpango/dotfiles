---
title: Raised the Claude always-loaded prose budget to match five always-on rules instead of trimming prose
author: Kpango
date: 2026-12-10
branch: main
cost: { minutes: 2, tokens: 36925 }
id: l-cc6fba03
scope: repo
status: active
src: agent
touches:
  - ".gemini/settings.json"
  - ".github/actions/docker/action.yaml"
  - ".github/dependabot.yaml"
  - ".github/workflows/agent-sync-verify.yaml"
  - ".github/workflows/cprm-lint.yaml"
  - ".github/workflows/docker-matrix.yaml"
  - ".github/workflows/docker-reusable.yaml"
  - ".github/workflows/github-actions-workflow-linter.yaml"
  - ".github/workflows/makefile-test.yaml"
  - ".github/workflows/nix.yaml"
---

## Decided

The user chose to raise the Claude root-prose budget (15,400B to 22,700B) and update the unit test's expected always-loaded rule count (3 to 5) so the agent-sync CI passes, rather than shrinking the rules.
In the code: ROOT_BUDGET["claude"] in agent/scripts/agent-text-inventory.py; assertEqual(5, len(rules)) in agent/scripts/test-agent-text-inventory.py.

## Tried and ruled out

- Making some rules path-scoped to return to 3 always-on rules: dropped, would stop those rules applying always and may still exceed the old budget.
- Compressing the rule prose by about 7KB: dropped, rewrites the user's operating rules.

## Watch out

The script comment says raising a budget needs an ablation result (agent/eval/text-ablation/); none was run, so this loosens the no-regrowth ratchet.
