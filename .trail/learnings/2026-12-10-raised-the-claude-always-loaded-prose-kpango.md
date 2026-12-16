---
title: Raised the Claude always-loaded prose budget to match five always-on rules instead of trimming prose
author: Kpango
date: 2026-12-10
branch: main
cost: { minutes: 22, tokens: 88864 }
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
The scheduled pin-update job opens its pull request with a personal access token stored as a repository secret (not an environment secret). It needs write access to contents, pull requests and workflows; nothing else.
In the code: .github/workflows/update-actions.yaml (GH_PAT, HAS_GH_PAT gate); secret set with `gh secret set GH_PAT --repo kpango/dotfiles`.

## Tried and ruled out

- Making some rules path-scoped to return to 3 always-on rules: dropped, would stop those rules applying always and may still exceed the old budget.
- Compressing the rule prose by about 7KB: dropped, rewrites the user's operating rules.
- Environment secrets or Environments permission: the job names no environment, so it cannot see them.
- Running it right after pushing: main was rewritten to a single squashed commit afterwards, so the job's branch shared no history with main and GitHub refused the pull request.

## Watch out

The script comment says raising a budget needs an ablation result (agent/eval/text-ablation/); none was run, so this loosens the no-regrowth ratchet.
Main history gets squashed to one "init" commit; re-run the job after the squash, not before. A stale update/actions-* branch may be left on the remote.
Raising the Claude prose budget needs the ablation result named in its script comment; none was run.
