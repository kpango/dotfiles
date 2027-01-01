---
name: security-scan
description: Scan harness configs (.claude/.pi/agent) via AgentShield for risks.
origin: ECC
---

# Security Scan Skill

Audit multi-harness configs (`.claude/`, `.pi/`, `agent/`, MCP) with [AgentShield](https://github.com/affaan-m/agentshield) plus MCP/skill supply-chain checks.

## When to Activate

- After editing `agent/harnesses/*/`, `agent/skills/*/SKILL.md`, `agent/rules/`, hooks, or MCP configs
- Before committing or onboarding a repo with `.claude/` / `.pi/` / MCP configs

## Coverage Matrix (4-Harness + MCP)

| Surface                                  | Checks                                                                                                                           |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `AGENTS.md`, `CLAUDE.md`, `agent/rules/` | Prompt injection, auto-run instructions, invisible Unicode (`U+E0000`-`U+E007F`) / Rules File Backdoor                           |
| `agent/skills/*/SKILL.md`                | Tool poisoning, unsandboxed shell recipes, secret exfil, mutable tags                                                            |
| `agent/harnesses/*/`, `.claude/`, `.pi/` | `Bash(*)` allowlist, missing deny lists, pre-trust hook RCE (`CVE-2025-59536`), `ANTHROPIC_BASE_URL` redirect (`CVE-2026-21852`) |
| `mcp*.json` / MCP servers                | Hardcoded env secrets, unpinned `npx`/`bunx`, special-file/rug-pull swaps (`CVE-2025-54135`/`54136`, `ATR-2026-00581`)           |
| `agent/hooks/`, `agent/agents/*.md`      | ZSH clobber bypass (`CVE-2026-24053`), sandbox escape (`CVE-2026-50548`), silent `\|\| true`, excess tools                       |

## Pinned CLI Usage

Pin an exact CLI version or lockfile entry — avoid unpinned `bunx` auto-install:

```bash
bun add -g ecc-agentshield@<pinned-version>
ecc-agentshield scan --path . --min-severity medium
ecc-agentshield scan --path agent --format json
ecc-agentshield scan --path .pi --format markdown
ecc-agentshield scan --path agent --fix  # source configs only, never generated .claude/
```

**SSoT Gate**: Never run `ecc-agentshield init` in this repo — `.claude/` is generated from `agent/` via `gen-harness-parity.py --write`; `init` breaks SSoT parity.

### Deep Analysis (`--opus`) & MCP Pinning

Redact local secrets before external analysis and inject keys from a secret manager (no hardcoded `ANTHROPIC_API_KEY`):

```bash
ANTHROPIC_API_KEY="$(pass show anthropic-api-key)" \
  ecc-agentshield scan --path agent --opus --stream
```

Runs **Attacker (Red)** -> **Defender (Blue)** -> **Verdict**. Pair with SHA-256 MCP tool-schema pinning (`mcp-sentinel`, `sentinel-scan`) against post-approval rug pulls (`ATR-2026-00581`).

### GitHub Actions (SHA-Pinned Only)

Never use mutable tags (`@v1`). Pin an audited 40-char commit SHA and verify with `zizmor`:

```yaml
- uses: affaan-m/agentshield@<40-char-commit-sha> # verified commit SHA; audit with zizmor
  with:
    path: "."
    min-severity: "medium"
    fail-on-findings: true
```

## Severity Rubric

| Grade     | Score  | Action                                     |
| --------- | ------ | ------------------------------------------ |
| **A / B** | 75-100 | Secure / minor hygiene; review Info/Medium |
| **C**     | 60-74  | Remediate High findings before merge       |
| **D / F** | 0-59   | Significant/critical risk; block merge     |

- **Critical**: hardcoded secrets, `Bash(*)`, hook cmd injection, pre-trust hook/MCP RCE, `ANTHROPIC_BASE_URL` exfil
- **High**: prompt-injection auto-run, invisible Unicode backdoors, missing deny lists, MCP rug-pull surfaces
- **Medium**: silent hook error suppression (`|| true`), unpinned `bunx`/`npx` MCP servers, missing PreToolUse gates
- **Info**: missing MCP descriptions, verified defensive rules
