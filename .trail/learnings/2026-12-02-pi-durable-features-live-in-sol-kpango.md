---
title: "Pi durable features live in sol-pi via session custom entries, not the SDK session repo; Pi version is left unpinned"
author: Kpango
date: 2026-12-02
branch: main
cost: { minutes: 19, tokens: 123079 }
id: l-b4b21792
scope: repo
status: active
src: agent
touches:
  - agent/harnesses/pi/extensions/lib/sol-pi-durable.ts
  - agent/harnesses/pi/extensions/sol-pi.ts
  - agent/harnesses/pi/extensions/lib/sol-pi-durable.test.ts
  - agent/harnesses/pi/settings.json
  - arch/aur_desk.list
  - dockers/tools.Dockerfile
  - agent/harnesses/pi/extensions/lib/lsp-client-runtime.ts
---

## Decided

- Pi is installed unpinned so the tools image always takes the latest release.
- Durable behaviour (checkpoint entries, resume command, auto session name) is added to sol-pi using only session custom entries and entry ids as a cursor, the same cursor RPC get_entries takes.
- Only the identical command-exists helper (executable lookup with a PATH-keyed bounded cache) duplicated between the LSP and DAP runtimes is worth moving into one shared lib file.
- The user chose "share exact matches only".

## Tried and ruled out

- Pi's v4 SDK Session/SessionRepo: it belongs to pi-agent-core and would duplicate the session Pi already owns when used from an extension.
- Using every unused extension API: most are not needed; cache_warming_decision is skipped because Pi already decides on cost.
- Merging the edit-payload and AST-target parsers of the Vald guard and the security gate: the two copies already diverged, so merging would change security-gate behaviour.
- Sharing the hashline header unwrap across the hooks and harness dirs: the two lib dirs are separate in the source tree and only merged at staging, so a relative import breaks.
- Merging the lstat/stat helpers: each copy differs slightly.
- Facade/runtime pairs are lazy-load delegation, not duplication. k8s-native and k8s-cli MCP entries are separate disabled implementations; Pi and agy MCP sets match apart from agy's LSP servers.

## Watch out

- "Pi missing in dev container" was a stale dev image (built before Pi was added to tools), not a Dockerfile bug; rebuild dev after tools.
- Writes under the pi harness dir need a per-edit write-scope grant; the auto-mode classifier can refuse issuing one, so get explicit approval or apply via /swarm-evolve.
- budget-guard.sh treats --help as a task name and consumes an attempt.

In the code: dockers/tools.Dockerfile, agent/harnesses/pi/extensions/lib/sol-pi-durable.ts, agent/harnesses/pi/extensions/sol-pi.ts

- The shared-helper edit was not applied: it needs one write-scope grant per file and the auto-mode classifier refused issuing them, so it needs explicit user approval.

In the code: agent/harnesses/pi/extensions/lib/lsp-client-runtime.ts, dap-client-runtime.ts
