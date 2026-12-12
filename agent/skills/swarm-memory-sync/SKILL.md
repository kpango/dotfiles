---
name: swarm-memory-sync
description: Distill @fix_plan.md via memory-guard.sh (GATE/PLAN, /swarm-memory-sync).
allowed-tools: [Read, Grep, Glob, Bash, Write, Edit]
user-invocable: true
disable-model-invocation: false
---

# swarm-memory-sync — Distilling Domain Knowledge

Before starting, run `~/.claude/skills/_swarm-common/load.sh core --once` for the shared summary (do not read full 63KB SWARM.md; Read a section with `offset`/`limit` via CORE.md's index only when needed; use `--force` after compaction).

## Position and Boundary

Distinct in axis from `swarm-evolve` (SWARM.md §5): both set `disable-model-invocation: false` so `swarm-loop` internal calls are not blocked, but their approval boundaries differ. `swarm-memory-sync` records reversible, low-risk domain knowledge and requires **no human approval**, whereas `swarm-evolve` proposes skill/hook/policy diffs that always require individual human approval.

Never ingest raw Low-tier exploration or Maker/Checker logs verbatim. Inputs are already distilled into structured reports (`swarm-secretary`), `@fix_plan.md`, and trajectory logs (Observation Masking invariant).

## Triggers and Input Sources

1. **`swarm-loop` Phase 5 GATE** (default): newly appended trajectory-log lines + `@fix_plan.md` `## Escalations / Learnings` + `## Secretary Report` Root Causes.
2. **`swarm-loop` Phase 2 PLAN** (post-interview): immediately preceding dialogue turns (human design decisions, preferences, constraints). Apply steps 2–5 on the spot per entry.
3. **Explicit `/swarm-memory-sync`** (retroactive): full repository trajectory log or human-specified date range.

## Procedure

1. **Extract candidates** — enumerate learning entries one by one from the input source.
2. **Filter for generalizability** (follow global CLAUDE.md auto-memory rules; do not invent new criteria):
   - **Exclude**: code patterns/architecture/file paths derivable from current code, git history, raw debugging steps, rules already in CLAUDE.md, transient task state, mission-local facts.
   - **Include**: cross-session facts, corrections, and rationale about this project, user, or tools that prevent recurring mistakes or rework.
3. **Classify into the 4 native types** (`~/.agent/memory/`): `user` | `feedback` | `project` | `reference`.
4. **Deterministic duplicate check (mandatory, fail-closed)**:
   ```bash
   ~/.claude/skills/swarm-memory-sync/scripts/memory-guard.sh <topic-keyword> [<topic-keyword> ...]
   ```
   Searches `SWARM_MEMORY_DIR` (`~/.agent/memory/*.md` with legacy fallback), `~/.claude/projects/*/memory/*.md`, and `~/.hermes/memories/*.md`, returning `{"results": [...], "backend": "local-memory"}`. (`--ingest`/`--status`/`--record` are retired and exit 1; write directly to native stores.)
   - **Empty `results` is NOT proof of absence**: consider alternate phrasing/keywords before creating a new file.
   - **Non-zero exit blocks the write**: mark the duplicate check **unresolved** and report it; never fail open into an unchecked write.
   - **Prefer folding over proliferating**: if a related topic file exists, fold new facts into it to keep distilled memory bounded.
5. **Write with bi-temporal / superseding discipline**:
   - Write to the host-only persistent store (`~/.agent/memory/` for pi/claude/agy — never committed to git — or `~/.hermes/memories/*.md` for Hermes), preserving Markdown structure and frontmatter (`name` / `description` / `type`).
   - **Append-only superseding corrections**: never silently rewrite prior free-form text in place (repeated rewrites drift from ground truth). Record updates as clearly dated superseding entries (e.g., `YYYY-MM-DD (supersedes <prior>)`: what changed, validity boundary, and why) so prior decisions stay auditable.
   - **Capacity bounds**: keep each topic file concise and bounded; retire or explicitly mark superseded facts invalid so stale entries do not accumulate unboundedly and degrade retrieval precision.
6. **Completion report** — report counts (`extracted`, `written`, `rejected`, `unresolved`) plus 1–2 concrete rejection reasons for audit transparency.

## Retroactive Processing

On explicit `/swarm-memory-sync`, apply steps 1–5 entry by entry. When processing multiple entries, display the planned write list in conversation before writing for visibility (not to request approval).

## Handoff Contract

Format, rules, and stats recording: `~/.claude/skills/_swarm-common/load.sh handoff` (HANDOFF.md, canonical). `from: swarm-memory-sync`.
Done criteria (`status: done`): distilled learnings written (via `memory-guard.sh`) and any unresolved items explicitly reported.

## Prohibitions

- Editing `SKILL.md` / hooks / `SWARM.md` (policy changes belong to `swarm-evolve` with human approval)
- Writing without a passing `memory-guard.sh` check, or failing open on guard error
- Recording non-generalizable, code-derivable, git-history-derivable, or raw Low/Maker/Checker log content
- Silent in-place overwriting of prior facts instead of dated superseding entries
- Writing outside native persistent memory directories (`allowed-tools` `Edit`/`Write` are not hook-scoped here; staying within persistent memory dirs is a procedural responsibility of the executor)
