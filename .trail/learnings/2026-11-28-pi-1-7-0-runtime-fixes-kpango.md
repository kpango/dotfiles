---
title: "Pi 1.7.0 runtime fixes, KV-cache invariants, and model routing parity"
author: Kpango
date: 2026-11-28
branch: main
id: l-dfffc1ca
scope: repo
status: active
src: agent
touches:
  - agent/skills/trail/SKILL.md
---

## Decided

- Aligned `sol-pi.ts` with Pi 1.7.0 (`getSystemPrompt(): string`, no `systemPrompt` array spreading or `forceSystemPrompt` mutation in `before_agent_start`; project plan/mission diffs via `{ message }` on change; prefer `ctx.modelRegistry.streamSimple(...).result()` over compat `completeSimple`).
- Added downward-only `thinkingLevelMap` clamping and session-cap guard in `thinking-budget.ts` plus `invalid_effort` self-learning in `continual-harness-core.ts` to eliminate Anthropic `400 Invalid effort level`.
- Eliminated `opencode-go` built-in `baseUrl`/`api`/`contextWindow` overwrite in `models.json` and `update-model-catalog.py` (omitting `opencode-go` from `models.json` unless non-builtin models exist), and fixed `medium: null` / `claude-opus-5-5: xhigh` in `model-routing.json` and `model-roles-core.ts`.
- Added `"skills": ["!skills/synced/**"]` and `"cacheWarming": "streaming"` in `settings.json`, tightened `codemode.inlineBudget` to `1500`, compacted `AGENTS-pi-supplement.md` and `SYSTEM-pi-supplement.md`, and deduplicated `plan-mode.ts` / `skill-state.ts` / `auto-memory.ts` / `reasoning-preserver.ts` injections.
- Switched `subagents.ts` child `pi -p` spawns to selective loading (`--no-session --no-extensions -e <6 essential> --no-skills --no-prompt-templates --no-themes --no-mcp`), fixed `session-journal.ts` (`block: true` replay incompatibility), fixed `context-economy.ts` `pi-ai` `Usage` fields (`input`/`output`/`cacheRead`/`cacheWrite`), and wired `test-pi-runtime-smoke.sh` (RPC + selective-load + MCP + `tsc`) into `validate-harness.sh`.

## Tried and ruled out

- Putting `opencode-go` with `"baseUrl": "https://opencode.ai/zen/go/v1"` or `"models": []` in `models.json` overwrites built-in `inference/go/{anthropic,google/v1beta,openai/v1}` URLs via `provider-composer.js` or fails `applyModelsJson`.
- Returning `{ systemPrompt }` from `before_agent_start` triggers `forceSystemPrompt` and breaks Prefix KV-Cache; mutating `messages` in `context` triggers `restoreSystemMessages` folding.

## Watch out

- Always run `make pi/install` after updating `settings.json` (managed copy, perm 600) or adding/modifying Pi extensions, and keep `agent/skills/trail/SKILL.md` description <= 160 chars (`test-catalog-health.sh`).
