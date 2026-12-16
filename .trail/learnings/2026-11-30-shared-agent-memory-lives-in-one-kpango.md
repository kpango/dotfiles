---
title: "Shared agent memory lives in one harness-neutral host directory, not in any harness's own dir"
author: Kpango
date: 2026-11-30
branch: swarm-mission/omp-to-pi-unify-shared-memory-20261130-150952
cost: { minutes: 7, tokens: 326838 }
id: l-9e101401
scope: repo
status: active
src: agent
touches:
  - CONTEXT.md
  - agent/hooks/pi/auto-memory.ts
  - agent/SWARM.md
  - agent/skills/_swarm-common/CORE.md
  - agent/skills/_swarm-common/SKILL_STATE.md
  - agent/skills/swarm-evolve/SKILL.md
  - agent/skills/swarm-explore/SKILL.md
  - agent/skills/swarm-implement/scripts/write-scope-lib.sh
  - agent/skills/swarm-implement/scripts/budget-guard.sh
---

## Decided

pi, claude and agy share one memory store in a neutral host-only directory (`~/.agent/memory`), not in git because it holds private details (credential entry names, LAN layout) and the dotfiles repo is public. Each harness's own memory path becomes a symlink or points its memory setting at it. Hermes stays a fourth official harness; only omp is removed.
For this mission the user let the orchestrator issue Tier B write grants itself. Each grant is consumed by a single Edit on a single file (TTL 300s), so a file needing N replacements needs N grants issued beforehand; subagents are blocked by the same gate and must report diffs instead.

## Tried and ruled out

- Making `~/.claude/memory` the canonical store: matches the existing SWARM_MEMORY_DIR order, but keeps one harness's name as the source for all; user preferred a neutral location.
- Per-harness stores mirrored by a sync script: guaranteed conflicts and drift.
- One grant per file, then several Edits: the first Edit passes, the rest are blocked.
- Sed or subagent edits to dodge the gate: not done; the gate is the authority.

## Watch out

- pi's auto-memory reads ~/.agent/memory directly; its realpath-allowlist guard only matters when a symlinked memory dir is configured explicitly.
- claude and agy `autoMemoryDirectory` must stay value-identical (settings-common.json).
- Old omp config exists only in `~/.omp` (git history is squashed): audit parity before deleting it.

In the code: agent/hooks/pi/auto-memory.ts, agent/SWARM.md §9.5, agent/harnesses/{claude,agy}/settings.json, CONTEXT.md in the mission worktree.

- Issue all N grants in one call right before the Edits; the 300s TTL expires them.

In the code: agent/skills/swarm-implement/scripts/budget-guard.sh (--write-scope-grant), agent/skills/swarm-implement/scripts/write-scope-lib.sh.
