---
title: "Pi 1.7.0 extension hub consolidation (50 -> 19 modules) and token overhead reduction"
author: Kpango
date: 2026-11-28
branch: main
id: l-911e654f
scope: repo
status: active
src: agent
touches:
  - agent/AGENTS-pi-supplement.md
  - agent/ROUTING_CATALOG.md
  - agent/SYSTEM-pi-supplement.md
  - agent/harnesses/pi/AGENTS.md
  - agent/harnesses/pi/SYSTEM.md
  - agent/harnesses/pi/extensions/adversarial-reviewer.ts
  - agent/harnesses/pi/extensions/ast-grep-bridge.ts
  - agent/harnesses/pi/extensions/bridge-antigravity.ts
  - agent/harnesses/pi/extensions/bridge-claude.ts
  - agent/harnesses/pi/extensions/bridge-hermes.ts
---

## Decided

- Consolidated 39 Pi extensions under `agent/harnesses/pi/extensions/` into 8 cohesive domain hubs (`context-hub.ts`, `model-hub.ts`, `guard-hub.ts`, `session-hub.ts`, `swarm-hub.ts`, `quality-hub.ts`, `evolution-hub.ts`, `tooling-hub.ts`), keeping 11 core/selective-load/hook files (`security-gate.ts`, `rtk-optimizer.ts`, `auto-memory.ts`, `vald-guard.ts`, `ttsr-guard.ts`, `hashline-edit.ts`, `model-roles.ts`, `subagents.ts`, `sol-pi.ts`, `lsp-client.ts`, `dap-client.ts`) = 19 local extensions total.
- Excluded redundant external `trail-hooks.ts` via `!extensions/trail-hooks.ts` in `agent/harnesses/pi/settings.json` (keeping Trail MCP behind codemode), lowered `codemode.inlineBudget` to `1200`, and disabled direct `AskAntigravity` in `~/.pi/agent/antigravity-bridge/config.json` (`askTool: false`) without affecting `/agy` or `antigravity/*` models.
- Made `session-journal` `tool_result` disk writes opt-in (`PI_SESSION_JOURNAL=1`) and unified `tool_call` / `tool_result` / `turn_end` / `session_start` handlers per hub (`123 -> 86` handlers, including `pi-antigravity-bridge`).
- Fixed `MODULE_DIR` resolution under jiti `data:` URIs in `subagents.ts` and `lib/*-core.ts` using `!/^\/?data:/` because Bun `import.meta.dir` prepends a leading slash (`/data:...`).

## Tried and ruled out

- Checking `!import.meta.dir.startsWith("data:")` alone still failed under Bun jiti evaluation because Bun produces `"/data:text/javascript;base64,..."`; leading-slash-optional regex `/^\/?data:/` is required.
- Consolidating `subagents.ts` or the 6 selective-load extensions (`security-gate`, `vald-guard`, `rtk-optimizer`, `hashline-edit`, `ttsr-guard`, `model-roles`) into hubs was ruled out because `subagents.ts` spawns worker `--no-extensions -e <file>` with only those 6 lightweight files.

## Watch out

- `agent/harnesses/pi/validate-harness.sh` enforces `'execute' in b` on every `pi.registerTool({...});` literal and maintains an explicit `EXTENSIONS=(...)` allowlist; keep it updated when adding or renaming extensions.
- Unit tests under `extensions/lib/*.test.ts` sometimes pass partial fake `pi` objects (e.g. `swarm-orchestrator.test.ts`, `harness-refine-confirm.test.ts`, `skill-state.test.ts`, `bridge-args.test.ts`); hubs should export named `register*()` functions alongside the combined `default` export so tests can exercise sub-registrations cleanly.
