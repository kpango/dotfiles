## Pi Supplements

- **Bridges**: `claude_code` (`/claude`), `antigravity_cli` (`/agy-cli`; `/agy`/`antigravity` reserved for `pi-antigravity-bridge`), `hermes_query` (`chief|researcher|swe|perf|sec-reviewer|ops`).
- **Auth**: `agy acp` pins `npm:@estebanforge/pi-antigravity-bridge@1.16.0` (`settings.json`); autonomous SWARM MUST use official API/OAuth (`anthropic|openai-codex|opencode-go|ollama`) per ToS §6 (`agent/context/pi-google-ai-ultra-tracking.md`).
- **Roles (`model-roles.ts`)**: `role/*` (`default|slow|plan|good|smol|fast|review|judge|tiny|memory`).
- **Subagents (`~/.pi/agent/agents/`)**: `subagent` (`agent: 'auto'`), `/agent-list`, `agent/ROUTING_CATALOG.md`; `8 *-adversarial-reviewer` Phase 4.5/G4.5; `unifi-expert`: human confirm + `unifi-api`.
- **Skills/Prompts**: `/swarm` (`--auto|--loop|--graph|--architect|--evolve|--gate|--memory|--relay`, `--every|--until|--stop`) -> `skills/swarm-*/SKILL.md`; `/review|/audit|/architect|/claude|/agy-cli|/agy`.
- **Memory (`auto-memory.ts`)**: host-only store `~/.agent/memory/` shared with claude/agy (`MEMORY.md` index injected once per session; `/memory-search` greps every `*.md`; never commit it).
- **Extensions (`~/.pi/agent/extensions/`)**: 8 hubs + 11 core/hooks; deferred via `tool_search`/`codemode`.
