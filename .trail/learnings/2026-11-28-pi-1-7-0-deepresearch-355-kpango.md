---
title: "Pi 1.7.0 DeepResearch (355 unique URLs) and Wave 3 runtime, routing, and evolution optimization"
author: Kpango
date: 2026-11-28
branch: main
id: l-aeb57f9d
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

- Pi 1.7.0 native tuning in `agent/harnesses/pi/settings.json`: enabled `transport: "websocket-cached"`, kept `cacheWarming: "streaming"` (zero idle-spend churn), enabled `notices.compactionCosts: true`, set `retry.provider.maxRetries: 0`, configured `thinkingBudgets`, `compaction.modelOverrides` for 64K Ollama models, and verified `modelThinkingLevels` (`"opencode-go/deepseek-v4.1-flash": "low"`, `"anthropic/claude-fable-5-2": "xhigh"`).
- Split lightweight pricing/compaction helpers into `agent/harnesses/pi/extensions/lib/sol-pi-pricing-core.ts` and converted heavy runtime dependencies (`lsp-client.ts`, `dap-client.ts`, `auto-memory.ts`, `evolution-hub.ts`, `tooling-hub.ts`) to lazy dynamic `import()` with `export type *` so `jiti` startup avoids duplicate `sol-pi-core.ts` transforms (`context-hub.ts` load 36ms -> 7.5ms, `directToolTotalChars` 7911 -> 4251) while keeping `@earendil-works/pi-tui` static for synchronous renderers.
- Routing & Org integrity: added non-blocking cached Ollama `/api/tags` + `/api/ps` health probe (`model-roles.ts` / `model-roles-core.ts`), shared `CircuitBreakerRegistry` + `Retry-After` full-jitter backoff + downward thinking clamp + `role/*` subagent failover (`model-hub.ts`, `subagents.ts`), `baseSha` worktree patch persistence + auto-worktree DAG concurrency (`worktree-core.ts`, `subagents.ts`), and blocked heuristic-only `/swarm gate` passes (`quality-hub.ts`, `swarm-hub.ts`, `subagent-mesh-core.ts`).
- KV-Cache & Security/Evolution closed loop: replaced `Date.now()` in `context-hub.ts` (`registerLcmContext` and default export) with deterministic `span.pushedAt`, wired `catalog.json` model pricing + 1h cache write telemetry + `lcm_expand`, added RRSI/AHE preflight + `Skill.disableModelInvocation` guards + MCP schema TOFU SHA-256 pinning (`security-gate.ts`) + IMDS/exfil/`/dev/tcp` rules (`agent/security-rules.json`).

## Tried and ruled out

- Flipping `onlineContextCompact: true` in `sol-pi.json` was ruled out without explicit plan revision because Pi native compaction handles threshold summarization and flipping breaks existing `validate-harness.sh` / `sol-pi.test.ts` expectations and risks pre-break-even KV-cache invalidation.
- Lazy-loading `@earendil-works/pi-tui` in `lsp-client.ts` / `dap-client.ts` was ruled out because `renderCall` / `renderResult` are synchronous hooks called during session replay before `execute()`.

## Watch out

- When landing changes from multiple `share` worktrees, never copy raw `git status --porcelain` sequentially if worktrees inherited pre-existing dirty files from HEAD; earlier worktree edits (`pi-config-opt` / `routing-org-eng`) were overwritten by `harness-evolve-eng` and had to be replayed cleanly.
- In `agent/hooks/pi/security-gate.ts`, `pi.on("tool_call", ...)` must remain registered AFTER `session_start` / `tool_result` because `test-security-rules.sh`, `test-vald-law-rules.sh`, and `security-gate.test.ts` use single-slot handler mocks.
