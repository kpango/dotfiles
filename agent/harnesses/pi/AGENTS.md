> Generated file — do not edit directly. Canonical sources: `agent/AGENTS.md`
> (generic core) + `agent/AGENTS-pi-supplement.md` (tool-specific supplement).
> Regenerate with `agent/scripts/gen-tool-agents.sh pi`.

# Global Agent Instructions

Use hooks, tests and generators for mechanical checks. This file also retains safety invariants whose
hook/test coverage is intentionally incomplete.

- User: kpango. Reply in Japanese; code, commands, logs and identifiers in English. Concise: no preamble,
  no trailing summary, no emojis.
- Read the relevant code first; change only what the task needs (no speculative refactors, shims or dead code).
  Comments only for a non-obvious "why".
- Go: stdlib first, minimal deps, table-driven tests. Shell: POSIX where possible.
- Done means verified: run the repo's tests/linters/builds (prefer its `make` targets) and show the output.
  Never weaken, skip or delete a check to make it pass.
- If a hook blocks a command or write, report it instead of working around it.
- Isolate parallel write work in separate git worktrees.

## Standing Approval for Agent Configuration Maintenance

- Proceed without confirmation on scoped, reversible maintenance of repo-managed agent files during user tasks: skill docs/examples, coverage-preserving tests, and sync/compatibility fixes keeping tool/approval behavior.
- Inspect diffs and run checks in an isolated checkout; use the write-scope procedure for protected files.
- Excluded: changes to permissions, tool/MCP auto-enablement, approval policy, security hooks/gates, or active-workflow self-modification. Live deploy, merge, and push remain separate decisions.

## Vald Law (in `vdaas/vald`)

1. Never edit generated `*.pb.go` / `*_vtproto.pb.go` — edit `.proto` and run `make proto/all`.
2. Never run `go build` / `cargo build` / `kubectl apply` / `helm install` directly — use `make` targets.
3. Never introduce bare `panic()` in production code paths.
4. Never call `log.Fatal()` outside `main()`.
5. Never silently discard an error (`_ = err`) — handle or propagate it.

## Security

- Never commit secrets, tokens, or credentials
- Destructive commands (recursive `rm`/`chmod` on system paths, force-push to protected branches, unverified `curl | sh`, mass `git add -A`/`--all`/`.`, production `kubectl`/`helm` deletes) require confirmation or are blocked (see tool supplement)
- Writes to credential/key paths (`~/.ssh/`, `~/.gnupg/`, `~/.aws/`, `~/.kube/config`, `.env*`, `*.pem`/`*.key`/`*.p12`/`*.pfx`, Terraform state/vars, `~/.cargo/credentials`, `~/.npmrc`, etc.) are blocked
- `.credentials.json` and session credentials stay out of dotfiles; root sessions share config via symlink

## Pi Supplements

- Autonomous SWARM runs must use official API/OAuth providers (`anthropic|openai-codex|opencode-go|ollama`), not
  the `agy acp` bridge (ToS §6, `agent/context/pi-google-ai-ultra-tracking.md`).
