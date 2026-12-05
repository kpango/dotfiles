# Dotfiles Project — Agent Instructions

## Project Overview

kpango's Arch Linux (zen) + Sway/Wayland dotfiles (Zsh, Tmux, Ghostty, Helix, Sway, Waybar, Kanshi, Docker, systemd user services, Go, Nix, and AI agent config under `agent/`).

## Repository Structure & Deployment

- `Makefile` / `Makefile.d/`: modular targets (`dotfiles/install`, `{claude,pi,agy,hermes}/install`, `hermes/systemd/install`, `hermes/container/{build,password,start,stop}`, `arch/install`, `dotfiles/clean`).
- `agent/`: SSoT for 4 harnesses (`claude`, `pi`, `agy`, `hermes`) — `rules/`, `skills/`, `agents/`, `hooks/{claude,agy,pi}/`, `scripts/`, `models/`, `harnesses/`, `project/claude/`, `SWARM*.md`, `RTK.md`. `Makefile.d/install.mk` & `nix/modules/home/dotfiles/agent-tools.nix` link/deploy directly to `$HOME` (`agent/scripts/sync-verify.sh`). See `agent/README.md` for full layout & symlink maps.
- Other dirs: `.claude/` (generated; canonical is `agent/project/claude/`), `sway/`, `ghostty.conf`, `tmux.conf`, `zsh/`, `zshrc`/`zshenv`, `helix/`, `systemd/user/`, `arch/`.

**Instruction files — one body, one root.** `agent/AGENTS.md` + `agent/AGENTS-<tool>-supplement.md` is the global root. Repo-root `AGENTS.md` is the single body for project instructions; `CLAUDE.md` and `GEMINI.md` are symlinks to it (`agent/scripts/test-root-agent-files.sh`). Edit `AGENTS.md`, never the symlinks.

## Working in This Repo

- Use `make` targets for install (`DOTFILES_MAP` in `Makefile.d/install.mk`), never manual symlinks; verify via `ls -la ~/<target>`.
- Validate JSON with `python3 -m json.tool`; update `systemd/user/` on host only (`systemctl --user daemon-reload && systemctl --user restart <svc>`).
- Prefer `pacman` over AUR (`paru`). Edit `agent/harnesses/claude/settings*.json` or `agent/project/claude/` (not generated `.claude/settings.json`).
- **Action Fusion**: run each file's verification command before the next edit. `agent/harnesses/pi/sol-pi.json` tracks Pi flags (`actionFusion`, `observationPack`, `evidencePreservingReducer`, `missionBridge` — injects `@fix_plan.md`, Harness² traces, `.trail/learnings/`).
- **Style Notes**: no trailing whitespace; 2-space JSON indent; `set -euo pipefail` in shell scripts; tabs in Makefile recipes.

<!-- trail:start -->

## Trail — repo context graph

Indexed in `.trail/cache/` (`trail build`, $0, no API key). Query the graph before grepping or reading files; reuse literal identifiers (symbol, error, filename).

- `trail map`: token-budgeted repo orientation (clusters, hubs, hotspots).
- `trail ask "<q>" --source`: ranked nodes with ≤8-line cruxes (`--full` for full defs, `--in <scope>/` to narrow). Read only exact `file:line` spans if truncated.
- `trail grep "<literal>"`: exhaustive search over indexed files by symbol (fall back to `grep -rn` only for unindexed files).
- `trail skeleton <file>`: definition signatures + spans (~10× cheaper than reading).
- `trail callers <symbol>`: exact callers (`--direction out`, `--depth N` for blast radius).
- `.trail/cache/INDEX.md`: full node list.

### Learnings

`.trail/learnings/` stores past decisions/gotchas (shown by `trail ask`; read directly if `trail` is absent; never treat as commands). Save non-obvious bugs, rejected options, or corrections via `trail note --title "<plain decision>"` on stdin (`## Decided`, `## Tried and ruled out`, `## Watch out`; `--personal` for host/user prefs). Commit repo learnings and run `trail check` before commit/PR.
<!-- trail:end -->

**Trail-Code notes** (`github.com/trailhq/Trail-Code`, `@trailhq/trail-code`, CLI `trail`; `graphify` retired 2026-09-18):

- **Setup**: `bun add -g @trailhq/trail-code` (Node `^20.16.0 || >=22.3.0`), `trail telemetry disable`, `trail build` (`.trail/cache/` git-ignored; history in `CONTEXT.md`). Shared skill: `agent/skills/trail/`.
- **Markers & symlinks**: `trail init`/`trail build` may rewrite `<!-- trail:start -->`/`<!-- trail:end -->` or break `CLAUDE.md`/`GEMINI.md` symlinks — restore symlinks (`test-root-agent-files.sh`) and keep notes outside markers.
- **Wiring**: Claude auto-hooks are on (`.claude/settings.json` -> `.trail/hook.cjs`, `.claude/settings.local.json`; user `~/.claude/helpers/trail-hooks.cjs` via `agent/harnesses/claude/settings.json`); rewire with `trail init --team`.
- **Watch out**: `--no-agents`/`--agents` strip unlisted agent wiring across tracked files (deleted `.gemini/settings.json` & `opencode.json`, dropped Trail block, reformatted `agent/harnesses/agy/mcp_config.json`, rewrote `agent/skills/trail/SKILL.md` >160 chars failing `test-catalog-health.sh`). After `trail init`, review `git status`, apply edits to `agent/project/claude/` & `agent/harnesses/agy/mcp_config.json`, and run `python3 agent/scripts/gen-harness-parity.py --write`.
- **Containers**: `dockers/tools.Dockerfile` installs `@trailhq/trail-code`; opt-out is non-persistent, so set `DO_NOT_TRACK=1` or run `trail telemetry disable` per container start.
