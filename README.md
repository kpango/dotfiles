# dotfiles

[![FOSSA Status](https://app.fossa.io/api/projects/git%2Bgithub.com%2Fkpango%2Fdotfiles.svg?type=shield)](https://app.fossa.io/projects/git%2Bgithub.com%2Fkpango%2Fdotfiles?ref=badge_shield)

kpango's cross-platform dotfiles, declarative system configurations (NixOS / nix-darwin),
containerized development environments, and a shared configuration source for AI coding-agent harnesses.

Everything is installed and maintained through a modular `Makefile`; nothing is meant to be symlinked by hand.

## Table of contents

- [Highlights](#highlights)
- [Repository layout](#repository-layout)
- [Requirements](#requirements)
- [Installation](#installation)
- [Make targets](#make-targets)
- [Nix and NixOS](#nix-and-nixos)
- [macOS](#macos)
- [Containerized development environments](#containerized-development-environments)
- [Agent harnesses (`agent/`)](#agent-harnesses-agent)
- [Network and UniFi](#network-and-unifi)
- [CI](#ci)
- [Conventions](#conventions)
- [Contribution](#contribution)
- [Author](#author)
- [License](#license)

## Highlights

- **Editor:** [Helix](https://helix-editor.com/) with language servers for Go, Rust, Nim, Python, C/C++, Ruby, JS and HTML/CSS, plus custom themes (`helix/`).
- **Shell:** `zsh` configured as numbered modules (`zsh/00-env.zsh` ... `30-atuin.zsh`), plugins managed by [Sheldon](https://github.com/rossmacarthur/sheldon) (`sheldon.toml`), history via [Atuin](https://atuin.sh/), and a custom inline prompt (`prmt`). Startup is optimized with precompiled `.zwc` files and cached init scripts (`zfunc/`).
- **Multiplexer:** `tmux` with split configuration in `tmux.conf.d/` (colors, key bindings, status segments, Kubernetes context, Go helpers such as `tmux-pane-info`).
- **Terminal:** [Ghostty](https://github.com/ghostty-org/ghostty) (`ghostty.conf`, `ghostty/`).
- **Desktop (Linux):** Hyprland/Wayland with Waybar, Wofi, Fcitx5, mako, greetd (`desktop/`, wired in by `nix/modules/nixos/desktop/hyprland.nix`).
- **Version control:** global `gitconfig`, `gitattributes`, and `gitui` settings.
- **Systems:** flake-based NixOS / nix-darwin / home-manager (`nix/`), disko disk layouts (`nix/disko/`), macOS Homebrew setup (`macos/`).
- **Containers:** multi-architecture dev images built from the same Nix definitions as the hosts (`nix/images/`, `nix/core/devenv-*.nix`); `dockers/` keeps the legacy Dockerfiles.
- **Agents:** a single source of truth for Claude Code, Pi, Antigravity and Hermes configuration (`agent/`).

## Repository layout

| Path                                                   | Description                                                                                                                                                                                  |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Makefile`, `Makefile.d/`                              | Entry point and modular make fragments (`install`, `docker`, `nix`, `git`, `devbox`, `game`, `format`, `update`, `unifi`, `lint`, `bench`, `test`, `help`, `variables`).                     |
| `agent/`                                               | Shared configuration for AI agent harnesses: rules, skills, agents, hooks, model routing, SWARM orchestration docs, verification scripts. See [Agent harnesses](#agent-harnesses-agent).     |
| `nix/`                                                 | Nix flake (`flake.nix`, `flake.lock`) with `core/`, `hosts/` (`g2`, `p1`, `proart`, `tr`, `x1`), `modules/{nixos,darwin,home}`, `overlays/`, and helper `scripts/`.                          |
| `macos/`                                               | Brewfile, launch agents (auto-update, ulimit), terminal profile, `terminfo.src`, install script.                                                                                             |
| `dockers/`                                             | Dockerfiles for the development environments plus Docker client/daemon config and the Go tool list.                                                                                          |
| `systemd/`, `desktop/`                                 | User-level systemd units and environment; Hyprland, Waybar, Wofi, mako and Fcitx5 assets read by the Nix modules, `.desktop` entries.                                                        |
| `network/`                                             | DNS (dnsmasq, systemd-resolved), NetworkManager profiles, sysctl tuning, network helper scripts, UniFi gateway JSON.                                                                         |
| `unifi/`                                               | Source of truth for user-created assets on a UniFi Dream Machine Pro, plus the `unifictl` Go tool.                                                                                           |
| `tailscale/`                                           | Tailscale ACL template and related files.                                                                                                                                                    |
| `nvidia/`                                              | NVIDIA-related system configuration.                                                                                                                                                         |
| `game/`                                                | Containerized game runtime (Dockerfile, DXVK/Unreal configs, run scripts); see `game/README.md`.                                                                                             |
| `herdr/`                                               | Configuration for the `herdr` terminal workspace manager.                                                                                                                                    |
| `helix/`, `ghostty/`, `gitui/`, `atuin/`               | Per-tool configuration.                                                                                                                                                                      |
| `zsh/`, `zfunc/`, `zshrc`, `zshenv`                    | Shell configuration and autoloaded functions.                                                                                                                                                |
| `tmux.conf`, `tmux.conf.d/`                            | tmux configuration and helper scripts.                                                                                                                                                       |
| `scripts/`                                             | Repository-level tooling (`skill-stats.sh`, `merge-skill-stats.py`).                                                                                                                         |
| `design/table/`                                        | Small Go program that generates a DXF drawing of a table top.                                                                                                                                |
| `.github/`                                             | GitHub Actions workflows, a reusable Docker build action, and Dependabot config.                                                                                                             |
| `.trail/`                                              | Trail repository context graph and saved learnings for agents.                                                                                                                               |
| `AGENTS.md` (`CLAUDE.md` and `GEMINI.md` are symlinks) | Project instructions for coding agents.                                                                                                                                                      |
| `CONTEXT.md`                                           | Recorded design decisions (D1..Dn) and invariants for the agent harness work.                                                                                                                |
| Root config files                                      | `editorconfig`, `gitconfig`, `gitattributes`, `go.env`, `devbox.json`, `bunfig.toml`, `lumen.json`, `opencode.json`, `chrome-beta-flags.conf`, `.hadolint.yaml`, and SSH/GPG client configs. |

## Requirements

- `git`, `make`
- [`ghq`](https://github.com/x-motemen/ghq) (recommended for managing the checkout location)
- `docker` (for loading and running the containerized environments)
- `bash` / `zsh`
- Optional, depending on the target: [Nix](https://nixos.org/) with flakes, [Devbox](https://www.jetify.com/devbox), Homebrew (macOS)

## Installation

```shell
# Configure the ghq root
git config --global ghq.root $HOME/go/src

# Fetch the repository
ghq get kpango/dotfiles
cd $HOME/go/src/github.com/kpango/dotfiles

# Install dotfiles
make link   # symlink into $HOME (default)
make copy   # or copy instead of symlinking
```

`MODE=link|copy` selects the deployment mode (default: `link`). The mapping from repository files to their
destinations is `DOTFILES_MAP` in `Makefile.d/install.mk`; verify a deployment with `ls -la ~/<target>`.

### OS-specific setup

- **macOS:** `make mac/install` (or `make mac/link` / `make mac/copy`); the same command on every Mac.
- **NixOS:** `make nix/setup`, then `make nix/switch` or `make nix/nixos/rebuild`; see [Nix and NixOS](#nix-and-nixos).
- **Docker environments:** `make build` / `make prod`.

## Make targets

Run `make help` for the authoritative, auto-generated list. Main groups (defined in `Makefile.d/`):

| Group            | Examples                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install / deploy | `link`, `copy`, `clean`, `perm`, `mac/install`, `pinentry/install`                                                                                |
| Agent harnesses  | `claude/install`, `pi/install`, `agy/install`, `hermes/install`, `pi/models/sync`, `agent-decide/systemd/install`                                 |
| Docker           | `docker/build`, `docker/build/dev`, `docker/build/tools`, `docker/build/hermes`, `docker/login`, `docker/push`, `docker/profile`, `docker/load/*` |
| Nix              | `nix/setup`, `nix/switch`, `nix/nixos/rebuild`, `nix/update`, `nix/fmt`, `nix/lint`, `nix/test/*`                                                 |
| Git              | `git/status`, `git/diff`, `git/commit`, `git/pull`, `git/push`, `git/sync`                                                                        |
| Devbox           | `devbox/install`, `devbox/shell`, `devbox/update`                                                                                                 |
| Format / lint    | `format`, `format/{go,json,md,nix,rust,yaml,zsh,...}`, `workflow/lint`, `actionlint/lint`, `ghalint/lint`, `pinact/fix`                           |
| Update           | `update`, `update/versions`, `update/versions/actions`, `update/versions/tools`, `update/models`                                                  |
| Test / bench     | `test/harness`, `test/e2e`, `test/e2e/tier1` .. `tier4`, `test/adversarial`, `test/dotfiles-map`, `bench/zsh`, `bench/agent`                      |
| UniFi            | `unifi/sync`（`UNIFI_MODE=apply                                                                                                                   | plan | check | status | logs | pull | test`） |
| Game             | `game/build`, `game/run`, `game/tune`                                                                                                             |

## Nix and NixOS

`nix/flake.nix` defines NixOS configurations for the hosts under `nix/hosts/` (`g2`, `p1`, `proart`, `tr`, `x1`) and a
nix-darwin configuration for macOS. Shared logic lives in `nix/core/` and `nix/modules/{nixos,darwin,home}`;
home-manager modules (including the agent-tool wiring) are under `nix/modules/home/`. The host defaults to the
machine's hostname (override with `NIX_HOST_NAME`).

```shell
make nix/setup            # bootstrap
make nix/switch           # apply the configuration for this host
make nix/test/eval        # evaluate configurations (NIX_TEST_HOSTS="tr proart")
make nix/fmt nix/lint     # format and lint
```

On macOS, [apple/container](https://github.com/apple/container) is the container backend, managed declaratively via
`nix/modules/darwin/containerization.nix` (colima and Docker Desktop are not used). Two steps remain manual because
they need an interactive prompt or change system-wide networking:

```shell
# Container-to-container DNS names (<name>.test); disables iCloud Private Relay while active
container system stop && container system start
sudo container system dns create test

# Private registry auth (container does not read Docker's credsStore/credHelpers; see apple/container#820)
container registry login <registry>
```

## macOS

`macos/` contains a `Brewfile`, Homebrew auto-update/upgrade launch agents, `ulimit` and `gopls` agents, a Terminal
profile, `terminfo.src`, and `install.sh`. Use `make mac/install`.

## Containerized development environments

Dockerized environments keep the host clean. They are built by Nix (`nix build ./nix#image-<name>`, streamed to a registry with skopeo) for amd64 and arm64 on native runners:

- Base and development images: `base`, `dev`, `tools`, `docker`, `nix` (`env` is folded into `base`)
- Language/tool environments: Go, Rust, Dart, Nim, Zig, Kubernetes (`k8s`), Google Cloud (`gcloud`), Vald

Image definitions live in `nix/images/<name>.nix` (see `nix/images/README.md` for where to add a package); `dockers/go.tools` still lists the Go tools synced at run time. Build helpers:
`make docker/build/dev`, `make docker/load/dev`, `make docker/login`, `make docker/push`.

## Agent harnesses (`agent/`)

`agent/` is the single source of truth for four AI coding-agent harnesses: **Claude Code**, **Pi**, **Antigravity**
and **Hermes**. Tool-specific settings live under `agent/harnesses/<name>/`; everything shared is defined once:

- `rules/`, `skills/`, `agents/`: common rules, skills and sub-agent definitions
- `hooks/`: hook implementations for each tool; `scripts/` contains the hook decision engine, sandbox helpers, generators and tests
- `models/`, `ROUTING_CATALOG.md`: abstract model tiers and routing
- `security-rules.json`, `vald-law-rules.json`, `write-scope-rules.json`: shared guardrail rule data
- `SWARM.md`, `SWARM_REFERENCES.md`: multi-agent (Maker/Checker) orchestration conventions
- `sync-manifest.json`: declares the canonical-source to harness wiring

Wiring into `$HOME` is performed by `Makefile.d/install.mk` and `nix/modules/home/dotfiles/agent-tools.nix`, and is
verified with `agent/scripts/sync-verify.sh`. Generated files (for example `.claude/settings.json`) must not be
edited by hand; edit `agent/harnesses/claude/settings*.json` or `agent/project/claude/` instead. See
[`agent/README.md`](agent/README.md) for details.

## Network and UniFi

`network/` ships DNS, NetworkManager (including bonding profiles), sysctl and helper scripts. `unifi/` is the source
of truth for user-created assets on a UniFi Dream Machine Pro (scripts, configs, systemd units) and for declarative
controller policy applied by the `unifictl` Go tool. Controller state dumps are intentionally not stored because they
contain secrets. See [`unifi/README.md`](unifi/README.md); deploy with `make unifi/sync`.

## CI

GitHub Actions workflows in `.github/workflows/` cover agent sync verification, Docker matrix builds, Makefile tests,
Nix checks, zsh checks, workflow linting, and scheduled updates of actions, the Nix lock file, and the model catalog.
Dependabot is configured in `.github/dependabot.yaml`.

## Conventions

- Install and deploy only through `make` targets; do not create manual symlinks.
- Edit `AGENTS.md` (the single project instruction file); `CLAUDE.md` and `GEMINI.md` are symlinks to it.
- Run the relevant check (`make format`, `make nix/test/eval`, `agent/scripts/sync-verify.sh`, ...) after each change.

## Contribution

1. Fork it (http://github.com/kpango/dotfiles/fork)
2. Create your feature branch (`git checkout -b my-new-feature`)
3. Commit your changes (`git commit -am 'Add some feature'`)
4. Push to the branch (`git push origin my-new-feature`)
5. Create new Pull Request

## Author

[kpango](https://github.com/kpango)

## License

[![FOSSA Status](https://app.fossa.io/api/projects/git%2Bgithub.com%2Fkpango%2Fdotfiles.svg?type=large)](https://app.fossa.io/projects/git%2Bgithub.com%2Fkpango%2Fdotfiles?ref=badge_large)
