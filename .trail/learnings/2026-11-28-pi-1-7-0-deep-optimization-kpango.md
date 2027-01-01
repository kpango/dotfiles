---
title: "Pi 1.7.0 deep optimization: prompt diet, openai-codex subagent aliasing, bounded trace projection"
author: Kpango
date: 2026-11-28
branch: main
id: l-33771921
scope: repo
status: active
src: agent
touches:
  - AGENTS.md
  - agent/AGENTS-agy-supplement.md
  - agent/AGENTS-pi-supplement.md
  - agent/AGENTS.md
  - agent/README.md
  - agent/ROUTING_CATALOG.md
  - agent/SYSTEM-agy-supplement.md
  - agent/SYSTEM-pi-supplement.md
  - agent/SYSTEM.md
  - agent/harnesses/agy/AGENTS.md
---

## Decided

- Excluded internal `swarm-*` sub-skills from Pi auto-discovery (`"!skills/swarm-*/**"`) while keeping `skills/swarm/SKILL.md`, set `quietStartup: "header"`, and lowered `codemode.inlineBudget` to `600` in `agent/harnesses/pi/settings.json`.
- Moved Antigravity-only `teamwork_preview_*` archetypes out of shared `agent/SYSTEM.md` into `agent/SYSTEM-agy-supplement.md` (and deduplicated from `AGENTS-agy-supplement.md`), and moved verbose tool install steps from `agent/AGENTS.md` to `agent/README.md`, cutting Pi live Turn-1 `cacheWrite` from `18,000` to `13,032` tokens while keeping `verify-cache-alignment.sh` floors intact.
- Fixed `toChildCliModelArg()` in `subagents.ts` to map `openai/<id>` -> `openai-codex/<id>`, added `role/<valid-role>` passthrough, replaced static min-concurrency in `executeWorkflowDag()` with dynamic per-category frontier limits, decoupled `sol-pi.ts` from `guard-hub.ts` via `extractWrittenPaths` in `lib/sol-pi-core.ts`, and bounded `evolution-hub.ts` `accumulatedEvents` trace projection.

## Tried and ruled out

- Deleting `teamwork_preview_*` from `agent/SYSTEM.md` without relocating it to `agent/SYSTEM-agy-supplement.md` would drop `agent/harnesses/agy/SYSTEM.md` below `verify-cache-alignment.sh`'s `2000B` floor.
- Passing raw abstract tiers (`XHigh`, `High`, `@review`) as fallback `--model` args in `subagents.ts` fails in child `pi -p` when `verified-models.json` is empty.

## Watch out

- Do not let `trail init` mutate `agent/skills/trail/SKILL.md`; check `git status -s agent/skills/trail/SKILL.md` if `test-catalog-health.sh` reports `len=924 > 160`.
