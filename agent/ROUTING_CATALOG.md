# SWARM & Multi-Harness Agent / Skill Routing Catalog

Single source of truth for multi-agent and skill routing across kpango's 4-harness environment (`claude`, `pi`, `agy`, `hermes`). Follows AAIF progressive disclosure (`AGENTS.md` always-on invariants + on-demand `SKILL.md` + lightweight Pi slash prompts), organizing **25 specialized agents** (`ls agent/agents/*.md | wc -l`) and **36 top-level domain skills** (`find agent/skills -maxdepth 2 -name SKILL.md | wc -l`, plus shared `_swarm-common` and **2 `.system` utility skills**: `skill-creator`, `skill-installer`) — verified by `agent/scripts/test-catalog-health.sh` and orchestrated via `/swarm-meta`.

---

## 1. Architectural Hierarchy & Entrypoints

```text
User Goal / Prompt
  -> /swarm-meta (M0 PROFILE & M1 SELECT via agent/skills/swarm-meta/scripts/harness-select.sh)
       -> Governance Gate: impact-scope.md (impact-A/B/C) + grill-interview.md §2.5 (Type-1 6-axis)
       -> Harness Choice: swarm-loop (Linear State Machine) | swarm-graph (DAG Compiled Frontier)
       -> Scale: Quick (Single Maker/Checker) | Interactive (Grill + Guided Loop) | Mission (Low fan-out + Full Swarm)
       -> Domain Agent Clusters:
            Cluster A (Language) | Cluster B (Infra/Systems) | Cluster C (Quality/Diag)
            Cluster D (Gate 4.5 Adversarial Reviewers, 8) | Cluster E (Orchestration & Hubs)
```

---

## 2. The 5 Functional Clusters

### Cluster A: Language Specialists (Implementation & Optimization)

| Specialized Agent | Paired Skills                                           | Primary Focus & Capabilities                                                       | Frontmatter Model / Effort |
| ----------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------- |
| `go-expert`       | `golang-patterns`, `golang-testing`, `claude-api-go`    | Go implementation, table-driven tests, concurrency, stdlib-first, Anthropic Go SDK | `inherit` (`high`)         |
| `rust-expert`     | `rust-patterns`, `rust-testing`                         | Rust ownership, lifetimes, traits, unsafe audits, performance, async testing       | `inherit` (`high`)         |
| `cpp-expert`      | `cpp-patterns`, `cpp-testing`                           | Modern C++ Core Guidelines, GoogleTest, CMake, sanitizers, low-latency             | `inherit` (`high`)         |
| `python-expert`   | `python-patterns`, `python-testing`, `pytorch-patterns` | Pythonic idioms, pytest, fixtures, PyTorch pipelines, packaging                    | `inherit` (`high`)         |

### Cluster B: Infrastructure, Systems & Tooling Specialists

| Specialized Agent       | Paired Skills                                    | Primary Focus & Capabilities                                                                | Frontmatter Model / Effort |
| ----------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------- | -------------------------- |
| `k8s-expert`            | `k8s-patterns`                                   | Kubernetes manifests, Helm charts, Kustomize overlays, Operator design                      | `inherit` (`high`)         |
| `nix-expert`            | `nix-patterns`                                   | Nix flakes, derivations, overlays, home-manager, reproducible environments                  | `inherit` (`high`)         |
| `github-actions-expert` | `github-actions-patterns`, `deployment-patterns` | GitHub Actions workflows, SHA pinning, OIDC, `actionlint`/`zizmor` hardening                | `inherit` (`high`)         |
| `proto-expert`          | `protobuf-patterns`                              | Protobuf schema design, `buf lint/breaking`, gRPC service patterns, codegen                 | `inherit` (`high`)         |
| `ann-expert`            | `ann-benchmark-patterns`                         | ANN architecture (Vamana/HNSW/quantization/OOD/ArcFlare), SIMD kernels, VIBE/ann-benchmarks | `inherit` (`high`)         |
| `arch-ops`              | —                                                | Arch Linux operations (pacman/AUR, systemd, Hyprland/Wayland, Docker containerd)            | `low` (`medium`)           |
| `unifi-expert`          | `unifi-api`                                      | UniFi/UDM Pro network ops: GatewayConfigurationError, GeoIP, API config integrity           | `high` (`high`)            |

### Cluster C: Quality, Performance & Diagnostics (First Line of Defense)

| Specialized Agent | Paired Skills                      | Primary Focus & Role                                                            | Frontmatter Model / Effort |
| ----------------- | ---------------------------------- | ------------------------------------------------------------------------------- | -------------------------- |
| `code-reviewer`   | —                                  | Proactive multi-language review (Go/Rust/C++/Python/Shell/TS/K8s) before gate   | `high` (`high`)            |
| `security-audit`  | `security-review`, `security-scan` | Vulnerability scanning, OWASP/Agentic Top 10, secret detection, input isolation | `high` (`high`)            |
| `debugger`        | —                                  | Root-cause analysis, test failure investigation, clean-slate Fixer role         | `inherit` (`high`)         |
| `perf-analyzer`   | `benchmark`                        | Performance baselines, pprof, criterion, bottleneck identification              | `inherit` (`high`)         |
| `ci-investigator` | `github-actions-patterns`          | CI/build pipeline failure root-cause analysis, toolchain drift diagnosis        | `inherit` (`high`)         |
| `vald-reviewer`   | — (`vald-guard` ext)               | Vald Law 1–5 enforcement, config sync protocol, K8s QoS verification            | `high` (`high`)            |

> **Verified Frontmatter Distribution (25 agents)**: `inherit` (12) / `high` (12) / `low` (1: `arch-ops`).

### Cluster D: Gate 4.5 Adversarial Reviewers (Second Line of Defense)

All 8 adversarial reviewers run immediately before Phase 5 / G5 Gate on the complete candidate diff (`high`, effort `high`):

| Reviewer Agent                      | Paired Skill / Rule                          | Lens & Scrutiny Dimension                                                      | Frontmatter Model / Effort |
| ----------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------- |
| `security-adversarial-reviewer`     | `security-review`, `grill-interview.md` §2.5 | Second-line security attack, permission bypasses, secret leaks, IPI isolation  | `high` (`high`)            |
| `architecture-adversarial-reviewer` | `swarm-architect`, `impact-scope.md` (rule)  | Architectural consistency, layer separation, dependency inversion, scope drift | `high` (`high`)            |
| `perf-simd-adversarial-reviewer`    | `ann-benchmark-patterns`                     | Performance regressions, SIMD kernel validity, algorithmic complexity          | `high` (`high`)            |
| `code-quality-adversarial-reviewer` | `ponytail-patterns`                          | Ponytail 7-step anti-overengineering, bloat detection, YAGNI enforcement       | `high` (`high`)            |
| `docs-comment-adversarial-reviewer` | `verify-before-assert.md` (rule)             | Documentation overclaims, stale comments, broken cross-references              | `high` (`high`)            |
| `systems-lang-adversarial-reviewer` | Language idioms                              | Strict Go, Rust, and C++ language specification compliance                     | `high` (`high`)            |
| `shell-config-adversarial-reviewer` | POSIX / Zsh specs                            | Shell, Zsh, and Makefile syntax, portability (GNU vs BSD), `set -euo pipefail` | `high` (`high`)            |
| `infra-config-adversarial-reviewer` | Schema specs                                 | Nix, Lua, YAML, and JSON syntax, schema validity, idiom compliance             | `high` (`high`)            |

### Cluster E: Orchestration, Governance, Knowledge & Pi Hub Extensions

| Component                                                | Type           | Responsibility & Invariant                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `swarm`                                                  | Skill          | Native swarm message-board coordination & worker lifecycle                                                                                                                                                                                                                                                                                                                                                                        |
| `swarm-meta`                                             | Skill & Prompt | 2-stage meta-harness router: M0 profile, M1 select, M2 dispatch, M3 record, M4 evolve                                                                                                                                                                                                                                                                                                                                             |
| `swarm-loop`                                             | Skill & Prompt | Linear self-driving state machine (SCALE -> INIT -> EXPLORE -> PLAN -> EXECUTE -> CHECKPOINT -> GATE)                                                                                                                                                                                                                                                                                                                             |
| `swarm-graph`                                            | Skill & Prompt | DAG compiled frontier execution with dynamic replanning and worktree isolation                                                                                                                                                                                                                                                                                                                                                    |
| `swarm-explore`                                          | Skill          | Low-tier wide-area distributed read-only exploration                                                                                                                                                                                                                                                                                                                                                                              |
| `swarm-secretary`                                        | Skill          | Medium-tier noise reduction, deduplication, and Priority Queue structuring                                                                                                                                                                                                                                                                                                                                                        |
| `swarm-implement`                                        | Skill          | Isolated Maker/Checker execution loop (max 3 parallel worktree tasks, 5-attempt cap)                                                                                                                                                                                                                                                                                                                                              |
| `swarm-architect`                                        | Skill & Prompt | Read-only High/Max architectural diagnosis, ADR proposals, capped spot screening                                                                                                                                                                                                                                                                                                                                                  |
| `grill-interview`                                        | Skill & Rule   | Grounded design-tree interview synthesizing `CONTEXT.md` (`D1..Dn` + §2.5 6-axis security)                                                                                                                                                                                                                                                                                                                                        |
| `swarm-release-gate`                                     | Skill          | Final deterministic validation (`verify.sh`) and human signoff gate                                                                                                                                                                                                                                                                                                                                                               |
| `swarm-evolve`                                           | Skill          | Meta-evolution loop proposing diffs for `SKILL.md` and hooks from trajectory logs                                                                                                                                                                                                                                                                                                                                                 |
| `swarm-memory-sync`                                      | Skill          | Knowledge distillation from completed missions into persistent auto-memory                                                                                                                                                                                                                                                                                                                                                        |
| `swarm-relay`                                            | Skill & Ext    | Cross-session swarm messaging avoiding git index conflicts and sharing findings                                                                                                                                                                                                                                                                                                                                                   |
| `_swarm-common`                                          | Shared Lib     | Common SWARM loader (`load.sh`), handoff schemas, and memory protocol contracts                                                                                                                                                                                                                                                                                                                                                   |
| `trail`                                                  | Skill          | Local repo context graph (`trail map/ask/grep/skeleton/callers/note/check`)                                                                                                                                                                                                                                                                                                                                                       |
| rlm-deep-audit                                           | Skill          | Depth-1 chunked audit of 200K+ token logs via `rlm-bounded.py`                                                                                                                                                                                                                                                                                                                                                                    |
| `impact-scope.md` & `grill-interview.md` §2.5            | Rules          | Mandatory `impact-A/B/C` classification + 6-axis Type-1 Security-Boundary Checklist                                                                                                                                                                                                                                                                                                                                               |
| Pi Hub Extensions (`agent/harnesses/pi/extensions/*.ts`) | Extensions     | Consolidated hubs: `swarm-hub.ts` (mesh/daemon/loop), `context-hub.ts`, `session-hub.ts`, `tooling-hub.ts` (`claude_code`/`antigravity_cli`/`hermes_query`), `quality-hub.ts`, `guard-hub.ts` (IFC taint-tracking & `security-gate`), `evolution-hub.ts`, `model-hub.ts`, `model-roles.ts`, `hashline-edit.ts`, `ttsr-guard.ts`, `lsp-client.ts`, `dap-client.ts`, `sol-pi.ts`, `subagents.ts`, `vald-guard.ts` (`lib/*-core.ts`) |

---

## 3. Automatic Routing Decision Matrix

| Detected Goal Signatures                         | Target Domain  | Auto-Dispatched Agent(s)           | Associated Skill(s)                   | Recommended Lens / Verification                                                             |
| ------------------------------------------------ | -------------- | ---------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------- |
| Go, golang, `*.go`, `go.mod`                     | Go Development | `go-expert`                        | `golang-patterns`, `golang-testing`   | `systems-lang-adversarial-reviewer`, `golangci-lint`                                        |
| Rust, cargo, `*.rs`, `Cargo.toml`                | Rust Systems   | `rust-expert`                      | `rust-patterns`, `rust-testing`       | `systems-lang-adversarial-reviewer`, `cargo clippy/test`                                    |
| C++, cmake, `*.cpp`, `*.h`                       | Modern C++     | `cpp-expert`                       | `cpp-patterns`, `cpp-testing`         | `systems-lang-adversarial-reviewer`, cmake build                                            |
| Python, pytorch, `*.py`                          | Python / ML    | `python-expert`                    | `python-patterns`, `python-testing`   | pytest, ruff, `code-quality-adversarial-reviewer`                                           |
| K8s, Helm, manifests, `*.yaml`                   | Kubernetes     | `k8s-expert`                       | `k8s-patterns`                        | `infra-config-adversarial-reviewer`, yamllint                                               |
| Nix, flake, `*.nix`                              | Nix Infra      | `nix-expert`                       | `nix-patterns`                        | `infra-config-adversarial-reviewer`, `nix eval/build`                                       |
| CI, Workflow, GitHub Actions                     | CI/CD          | `github-actions-expert`            | `github-actions-patterns`             | `actionlint`, `zizmor`, `infra-config-adversarial-reviewer`                                 |
| Protobuf, gRPC, `*.proto`                        | Schema         | `proto-expert`                     | `protobuf-patterns`                   | `buf lint`, `buf breaking`, Vald Law 1                                                      |
| Benchmark, perf, pprof, SIMD, ANN, OOD           | Perf / ANN Eng | `perf-analyzer` / `ann-expert`     | `benchmark`, `ann-benchmark-patterns` | `perf-simd-adversarial-reviewer`, criterion                                                 |
| Security, CVE, auth, secret                      | Security Audit | `security-audit`                   | `security-review`, `security-scan`    | `security-adversarial-reviewer`, `semgrep-scan.sh`                                          |
| Bug, failure, panic, crash                       | Root-Cause Fix | `debugger`                         | — (Fixer clean slate)                 | `make test`, independent verification                                                       |
| Vald, `vdaas/vald`                               | Vald Core      | `vald-reviewer`                    | — (`vald-guard` ext)                  | Vald Laws 1–5, config sync, `make test`                                                     |
| Arch, pacman, systemd, Sway                      | OS / Env       | `arch-ops`                         | —                                     | `systemctl --user`, pacman verify                                                           |
| UniFi, UDM Pro, GatewayConfigurationError, GeoIP | Network Ops    | `unifi-expert`                     | `unifi-api`                           | `iptables-restore --test`, non-destructive PostgreSQL (>=11.0.83; mongo prior) / API verify |
| Architecture, ADR, design                        | System Design  | `swarm-architect`                  | `grill-interview`, `trail`            | `architecture-adversarial-reviewer`, `impact-scope.md`                                      |
| Large 200K+ log / trace audit                    | Deep Log Audit | `ci-investigator` / `debugger`     | rlm-deep-audit                        | bounded chunk evidence                                                                      |
| Audit, scan, review                              | Multi-Lens     | `code-reviewer` + `security-audit` | `trail`                               | 8-lens adversarial review, Honest Consensus Pre-Screen (Lens 10)                            |

---

## 4. End-to-End Orchestration Lifecycle

1. **Invocation**: User summons `/swarm-meta <goal>` (or natural-language task).
2. **M0 PROFILE & M1 SELECT**: `agent/skills/swarm-meta/scripts/harness-select.sh` computes `parallel`/`sequential`/`risk` signals, checks `agent/rules/impact-scope.md` (`impact-A/B/C`) + `agent/rules/grill-interview.md` §2.5, queries `agent/skills/swarm-meta/harness-registry.tsv`, and outputs harness (`swarm-loop` or `swarm-graph`), scale, budget, and lenses.
3. **M2 DISPATCH**: Reads selected `SKILL.md`, allocates isolated worktree (`.claude/worktrees/<scale>-<slug>-<timestamp>`), and initializes `@fix_plan.md` with `- meta-managed: true` and `## Harness Plan`.
4. **Execution Loop**:
   - `swarm-explore` (Low-tier fan-out) surveys codebase -> `swarm-secretary` builds Priority Queue.
   - `grill-interview` resolves Type-1 unknowns & §2.5 security axes -> `CONTEXT.md` (`D1..Dn`, Non-Goals, EARS/GWT AC).
   - Maker implements minimal Ponytail diffs; Checker independently refutes from spec + diff + `impact-A/B/C` (never Maker self-assessment); `swarm-hub.ts` tracks blackboard events and confidence ($C \ge 0.95$).
   - Cross-CLI headless delegation (`agent/harnesses/pi/prompts/{claude,agy}.md`) enforces least-privilege flags, `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, untrusted-output isolation, and post-delegation `git diff --stat` + checks.
5. **Phase 4.5 Adversarial Review**:
   - 8-lens adversarial reviewers audit the candidate diff from disjoint perspectives.
   - Honest Consensus Pre-Screen (Lens 10: `run_consensus_verification`) runs deterministic heuristic checks; optional cross-model review is explicitly dispatched via external CLI bridges (never fabricated).
6. **Phase 5 Release Gate**: Deterministic `verify.sh` (100% pass) -> human signoff -> fast-forward merge and worktree release.
7. **M3 RECORD & M4 EVOLVE**: `agent/skills/swarm-meta/scripts/harness-record.sh` appends outcomes to `agent/skills/swarm-meta/harness-registry.tsv`; `agent/skills/swarm-meta/scripts/harness-status.sh` tracks trends feeding `/swarm-evolve`; `swarm-memory-sync` distills learnings to `~/.agent/memory/`.

---

## 5. Advanced Runtime Capabilities (Lens Catalog)

The Pi (`@earendil-works/pi-coding-agent`) runtime (`agent/harnesses/pi/`) layers orthogonal, independently testable capabilities onto the routing topology:

| Lens | Capability                          | Runtime Surface                                                                                                | Behavior                                                                                                                                                                                                                                                                       |
| ---- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | Context & Token Economy             | `extensions/context-hub.ts`, `capTaskOutput()` (`extensions/subagents.ts`)                                     | Oversized subagent outputs spill to REPL store (`repl_filter` `bufferId` hint) with head/tail summary in context; `/economy` exposes token/cache/cost telemetry.                                                                                                               |
| 2    | Fault Recovery & Circuit Breaker    | `extensions/lib/cli-bridge.ts`, `extensions/tooling-hub.ts` (`claude_code`, `antigravity_cli`, `hermes_query`) | Per-binary circuit breakers (3 consecutive failures -> OPEN, 30s cooldown) + configurable timeouts (default 180s) with SIGTERM -> SIGKILL escalation; least-privilege & untrusted-output isolation enforced in `prompts/{claude,agy}.md`.                                      |
| 3    | Dynamic Capability Negotiation      | `resolveAgentTools()` (`extensions/subagents.ts`)                                                              | Subagents without explicit `tools:` get capability-derived defaults (reviewers/auditors omit Write/Edit); `mapToolNames()` normalizes tokens for `--tools`.                                                                                                                    |
| 4    | Mesh Telemetry & Causal DAG         | `extensions/lib/subagent-mesh-core.ts`, `extensions/swarm-hub.ts`                                              | `mesh_query` emits `dagValid`/`danglingParents`/`cycles`; `/mesh dag <id>` verifies causal DAGs and `/mesh stale [ms]` flags idle handoffs (default 5 min).                                                                                                                    |
| 5    | Editor Ergonomics                   | `extensions/tooling-hub.ts` (`open_in_helix`)                                                                  | `open_in_helix` supports `split` (`h`/`v`) in tmux with standalone `hx` fallback.                                                                                                                                                                                              |
| 6    | Deterministic Health Gates          | `agent/scripts/test-catalog-health.sh` (called by `{claude,pi,agy,hermes}/validate-harness.sh`)                | Enforces valid `SKILL.md` names/descriptions (<=160 chars), resolvable agent refs, invisible/BiDi rejection, unique agents, valid `tools:`/`model:` tokens, and top-level Pi extension syntax/`execute` contracts.                                                             |
| 7    | Recovery & Duplicate-Run Prevention | `extensions/swarm-hub.ts`, `extensions/context-hub.ts`, `extensions/guard-hub.ts`                              | `daemon_spawn` reuses matching live daemons; `/tokens` renders directly; `guard-hub.ts` enforces IFC taint-tracking and `security-gate` write/exec boundaries.                                                                                                                 |
| 8    | Session-Recall Freshness            | `extensions/session-hub.ts` (`search_sessions`)                                                                | Sorts sessions by mtime descending before `maxResults` truncation and attaches `timestamp`.                                                                                                                                                                                    |
| 9    | Worktree-Safe Checkpoints           | `extensions/session-hub.ts` (`checkpoint`)                                                                     | Resolves git dir via `git rev-parse --git-dir` so `/checkpoint`, `/cptree`, `/cp-rewind` work in linked worktrees.                                                                                                                                                             |
| 10   | Honest Consensus Pre-Screen         | `extensions/quality-hub.ts` (`run_consensus_verification`)                                                     | Reports deterministic heuristic results as a PRE-SCREEN (`ModelVote.heuristic`) instead of fabricating a 3-model unanimous vote; true cross-model review is explicitly external.                                                                                               |
| 11   | Stale-Read Journal Guard            | `extensions/session-hub.ts`, `extensions/lib/session-journal-core.ts`                                          | `checkReplay` enforces `maxAgeMs` (30s TTL) on read-only tools so replays stay fresh after edits while side-effecting tools keep durable replay.                                                                                                                               |
| 12   | Trail & Explicit Opt-In MCP         | `agent/harnesses/agy/mcp_config.json`, `agent/scripts/gen-harness-parity.py --write`                           | Trail MCP (`trail mcp`) and hardened containerized MCP servers live in `agy/mcp_config.json` and mirror via `gen-harness-parity.py --write` with explicit opt-in and no root `.mcp.json` (legacy Executor HTTP gateway retired 2026-11-20 and rejected by harness validators). |
