> Generated file — do not edit directly. Canonical sources: `agent/AGENTS.md`
> (generic core) + `agent/AGENTS-pi-supplement.md` (tool-specific supplement).
> Regenerate with `agent/scripts/gen-tool-agents.sh pi`.

# Global Agent Instructions

Shared instructions for AI coding agents (Claude Code, Pi, Antigravity, Hermes) following [AGENTS.md](https://agents.md). Tool supplements: `agent/AGENTS-<tool>-supplement.md` (see `agent/README.md`).

## Identity & Context

- User: kpango (Yusuke Kato, yusukato@lycorp.co.jp)
- Platform: Arch Linux (zen kernel), Wayland/Sway, Ghostty, Tmux
- Languages: Go (primary), Rust, C/C++, Python, TypeScript, Nix, Zsh
- Editors / Shell: Helix (`hx`, primary), VS Code (secondary); Zsh + Sheldon + Atuin
- Paths: dotfiles `/home/kpango/go/src/github.com/kpango/dotfiles`; Go workspace `/home/kpango/go/src/github.com/kpango/`

## Response Style

- Japanese by default; English for code, commands, and technical identifiers
- Concise, direct (no preamble or trailing summaries); prefer code over prose; no emojis unless requested

## Development Environment

- Packages / Container: pacman / AUR (`paru`); Docker (containerd backend)
- Build / VCS: Make (`Makefile.d/`), Go toolchain, Bun; Git + `gh` CLI
- External tools (`rtk`, `codegraph`, `trail`, `golangci-lint`, `hadolint`, `buf`, `dlv`, `jq`, `flock`, `pass`): hooks/skills fail open when absent (install ref: `agent/README.md`)

## Code Style Preferences

- Go: stdlib first, minimal deps, table-driven tests; Shell: POSIX where possible, prefer zsh builtins
- Comments: only for non-obvious "why"; no docstrings for obvious functions; no dead-code shims
- Trust internal invariants — validate only at system boundaries
- **Think before coding**: understand constraints and plan first; **Simplicity & surgical diffs**: minimal change, no speculative refactors
- **Read before write**: inspect relevant code before editing; **Verify independently**: run tests/builds before claiming done

## Standing Approval for Agent Configuration Maintenance

- Proceed without confirmation on scoped, reversible maintenance of repo-managed agent files during user tasks: skill docs/examples, coverage-preserving tests, and sync/compatibility fixes keeping tool/approval behavior.
- Inspect diffs and run checks in an isolated checkout; use the write-scope procedure for protected files.
- Excluded: changes to permissions, tool/MCP auto-enablement, approval policy, security hooks/gates, or active-workflow self-modification. Live deploy, merge, and push remain separate decisions.

## Tool Usage

- Prefer dedicated read/write/edit tools over shell; run independent ops in parallel
- Use `make` targets for install/config (no manual symlinks) and `gh` CLI for GitHub; write descriptive commits after tests/lints

## Specialized Subagents & Skills

Subagents (language experts, `security-audit`, `code-reviewer`, `debugger`, `perf-analyzer`, `ci-investigator`, 8 `*-adversarial-reviewer` for SWARM Phase 5/G5) and skills live in `agent/agents/` and `agent/skills/` (invocation in tool supplements).

## Vald Law (in `vdaas/vald`)

1. Never edit generated `*.pb.go` / `*_vtproto.pb.go` — edit `.proto` and run `make proto/all`.
2. Never run `go build` / `cargo build` / `kubectl apply` / `helm install` directly — use `make` targets.
3. Never introduce bare `panic()` in production code paths.
4. Never call `log.Fatal()` outside `main()`.
5. Never silently discard an error (`_ = err`) — handle or propagate it.

## Multi-Agent Principles

- Isolate background/parallel work in git worktrees; run independent subtasks concurrently, dependent ones sequentially
- Delegate specialized work (language experts, security, performance) to matching subagents

## Security

- Never commit secrets, tokens, or credentials
- Destructive commands (recursive `rm`/`chmod` on system paths, force-push to protected branches, unverified `curl | sh`, mass `git add -A`/`--all`/`.`, production `kubectl`/`helm` deletes) require confirmation or are blocked (see tool supplement)
- Writes to credential/key paths (`~/.ssh/`, `~/.gnupg/`, `~/.aws/`, `~/.kube/config`, `.env*`, `*.pem`/`*.key`/`*.p12`/`*.pfx`, Terraform state/vars, `~/.cargo/credentials`, `~/.npmrc`, etc.) are blocked
- `.credentials.json` and session credentials stay out of dotfiles; root sessions share config via symlink

## Pi Supplements

- **Bridges**: `claude_code` (`/claude`), `antigravity_cli` (`/agy-cli`; `/agy`/`antigravity` reserved for `pi-antigravity-bridge`), `hermes_query` (`chief|researcher|swe|perf|sec-reviewer|ops`).
- **Auth**: `agy acp` pins `npm:@estebanforge/pi-antigravity-bridge@1.16.0` (`settings.json`); autonomous SWARM MUST use official API/OAuth (`anthropic|openai-codex|opencode-go|ollama`) per ToS §6 (`agent/context/pi-google-ai-ultra-tracking.md`).
- **Roles (`model-roles.ts`)**: `role/*` (`default|slow|plan|good|smol|fast|review|judge|tiny|memory`).
- **Subagents (`~/.pi/agent/agents/`)**: `subagent` (`agent: 'auto'`), `/agent-list`, `agent/ROUTING_CATALOG.md`; `8 *-adversarial-reviewer` Phase 4.5/G4.5; `unifi-expert`: human confirm + `unifi-api`.
- **Skills/Prompts**: `/swarm` (`--auto|--loop|--graph|--architect|--evolve|--gate|--memory|--relay`, `--every|--until|--stop`) -> `skills/swarm-*/SKILL.md`; `/review|/audit|/architect|/claude|/agy-cli|/agy`.
- **Memory (`auto-memory.ts`)**: host-only store `~/.agent/memory/` shared with claude/agy (`MEMORY.md` index injected once per session; `/memory-search` greps every `*.md`; never commit it).
- **Extensions (`~/.pi/agent/extensions/`)**: 8 hubs + 11 core/hooks; deferred via `tool_search`/`codemode`.
