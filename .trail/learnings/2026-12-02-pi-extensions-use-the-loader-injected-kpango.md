---
title: "Pi extensions use the loader-injected require, never createRequire or bare import.meta"
author: Kpango
date: 2026-12-02
branch: main
id: l-06998aca
scope: repo
status: active
src: agent
touches:
  - agent/harnesses/pi/extensions/context-hub.ts
  - agent/harnesses/pi/extensions/dap-client.ts
  - agent/harnesses/pi/extensions/evolution-hub.ts
  - agent/harnesses/pi/extensions/guard-hub.ts
  - agent/harnesses/pi/extensions/hashline-edit.ts
  - agent/harnesses/pi/extensions/lib/cold-split-invariants.test.ts
  - agent/harnesses/pi/extensions/lib/context-economy-pressure.test.ts
  - agent/harnesses/pi/extensions/lib/dap-core.ts
  - agent/harnesses/pi/extensions/lib/lsp-core.ts
  - agent/harnesses/pi/extensions/lib/model-roles-core.ts
---

## Decided

- Pi (bundled Node) loads extensions through jiti with virtual modules. Lazy loaders in agent/harnesses/pi/extensions and agent/hooks/pi call the bare `require` that jiti and Bun inject; module-dir detection reads only `__dirname` and `import.meta.url`.
- The sol-pi durable checkpoint renderer returns a plain `{ render, invalidate }` component instead of loading pi-tui; checkpoint and `/sol-pi resume|durable` run in sol-pi-runtime so sol-pi.ts stays inside its cold-split budget.

## Tried and ruled out

- `createRequire(import.meta.url)`: the native resolver finds neither extensionless `./lib/*.ts` nor `@earendil-works/pi-tui` ("Cannot find module"). Bun tests still pass, so it only breaks in live Pi.
- `(import.meta as {...}).dir` or `const m = import.meta`: jiti's sync require() rewrites only `import.meta.<prop>`, so bare `import.meta` throws "Cannot use 'import.meta' outside a module". Async import() works, which hides the bug until a sync path runs first.

## Watch out

- cold-split-invariants.test.ts guards both patterns statically.
- test-pi-runtime-smoke.sh drops enabledModels in the hermetic HOME (no auth means every pattern warns). Its tsc step locates the bundled install by walking up to `pi-coding-agent` and needs `strictNullChecks` so `ok: true | false` unions narrow.
