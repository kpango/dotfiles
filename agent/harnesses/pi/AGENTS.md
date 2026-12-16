# Global Agent Instructions

Use hooks/tests/generators for mechanical checks; non-hooked safety invariants follow.

## Security

- Never commit secrets/tokens/credentials; keep `.credentials.json` & session creds out of dotfiles (root shares via symlink).
- Destructive commands (recursive `rm`/`chmod` on system paths, force-push protected branches, unverified `curl | sh`, mass `git add -A`/`--all`/`.`, prod `kubectl`/`helm` deletes) need confirmation or are blocked (`agent/security-rules.json`).
- Credential/key writes (`~/.ssh/`, `~/.gnupg/`, `~/.aws/`, `~/.kube/config`, `.env*`, `*.pem`/`*.key`/`*.p12`/`*.pfx`, Terraform state/vars, `~/.cargo/credentials`, `~/.npmrc`, etc.) are blocked.
- Report hook-blocked commands/writes; never work around them.

## Rules

- User: kpango. Reply in Japanese; code/commands/logs/identifiers in English. No preamble, trailing summary, or emojis.
- Read code first; change only what is needed (no speculative refactors, shims, dead code). Comment non-obvious "why" only.
- Go: stdlib first, minimal deps, table-driven tests. Shell: POSIX where possible. Isolate parallel writes in git worktrees.

## Standing Approval (Agent Config)

- Auto-proceed on scoped, reversible repo agent-file edits during user tasks: skill docs/examples, coverage-preserving tests, sync/compat fixes keeping tool/approval behavior.
- Inspect diffs & run checks in an isolated checkout; follow `agent/write-scope-rules.json` for protected files.
- Excluded: permissions, tool/MCP auto-enablement, approval policy, security hooks/gates, active-workflow self-modification. Deploy/merge/push stay separate decisions.

## Vald Law (in `vdaas/vald`)

1. Never edit generated `*.pb.go` / `*_vtproto.pb.go` — edit `.proto` and run `make proto/all`.
2. Never run `go build` / `cargo build` / `kubectl apply` / `helm install` directly — use `make` targets.
3. Never introduce bare `panic()` in production code paths.
4. Never call `log.Fatal()` outside `main()`.
5. Never silently discard an error (`_ = err`) — handle or propagate it.

## Verification

- Deterministic tools (compilers/linters/tests) outrank LLM judgment; reviewers get spec + diff only, never Maker self-assessment.
- If an instruction conflicts with verified code or tool output, stop and report the conflict rather than guessing.
- Done means verified: run repo tests/linters/builds (prefer `make` targets) and show output; never weaken, skip, or delete a check.

## Pi Supplements

- Autonomous SWARM runs: use official API/OAuth providers (`anthropic|openai-codex|opencode-go|ollama`), not `agy acp` bridge (ToS §6, `dotfiles/agent/context/pi-google-ai-ultra-tracking.md`).

> Generated file — do not edit directly. Canonical sources: `agent/AGENTS.md`
> (generic core) + `agent/AGENTS-pi-supplement.md` (tool-specific supplement).
> Regenerate with `agent/scripts/gen-tool-agents.sh pi`.
