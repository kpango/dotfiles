---
name: nix-patterns
description: Nix flakes, pure eval, home-manager, devShells. 実装は nix-expert に委譲。
trigger: /nix-patterns
---

# Nix Patterns

## Pre-Implementation Grill (Type-1 Axes)

Resolve Type-1 axes per `agent/rules/grill-interview.md` §2.5 (never `accept_defaults`):

| ID       | Door (§2.5 Axis)                                   | MECE Options                                                                                                                               | Negative GWT                                                                                                                     | Verifier                                                                        |
| -------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| **N-D1** | Host Ownership (`Least-Privilege/Sandbox`)         | `A: home-manager owns ~/ only; Arch pacman owns /etc & systemd` **[Recommended on Arch]** vs `B: NixOS/nix-darwin system+HM`               | Given Arch edit, when Nix writes `/etc/` or system `systemd` units, reject.                                                      | `nix flake check` + `git diff`                                                  |
| **N-D2** | `stateVersion` (`Untrusted-Data/Spec-Boundary`)    | `A: Freeze at bootstrap; migrate explicitly` **[Recommended]** vs `B: Fresh bootstrap`                                                     | Given existing `home.nix`, when PR bumps `home.stateVersion` sans ADR/backup, block.                                             | `git diff` guard                                                                |
| **N-D3** | Daemon/Cache (`Auth/AuthZ`, `Symlink/TOCTOU/Path`) | `A: sandbox=true, minimal trusted-users, trusted-public-keys, no --accept-flake-config` **[Recommended]** vs `B: Self-hosted Attic/Cachix` | Given flake/CI, when `--accept-flake-config` runs on untrusted repo, `sandbox=false`, or unsigned cache added, fail.             | `nix show-config \| grep -E 'sandbox\|trusted-users'`                           |
| **N-D4** | Pure Eval/Pin (`Untrusted-Data/Spec-Boundary`)     | `A: flake.lock + nixpkgs.follows + IFD off + SRI hash` **[Recommended]** vs `B: flake-parts partitions`                                    | Given flake edit, when `--impure`, unhashed `fetchTarball`, unpinned `nix eval nixpkgs#<pkg>`, or stale lock appears, fail.      | `flake-checker` + `nix flake check --option allow-import-from-derivation false` |
| **N-D5** | Closure/OS (`Symlink/TOCTOU/Path`)                 | `A: Real nix build + meta.priority/lib.setPrio + IPC check` **[Recommended]** vs `B: Drop redundant pkg`                                   | Given `home.packages`, when only `nix eval nixpkgs#<pkg>`/`meta.platforms` checked or collision relies on `lib.lowPrio`, reject. | `nix build .#<target> --no-link` + `nix eval --apply`                           |

## 2025–2026 Security, Pure Eval & Supply-Chain Invariants

- **Nix/Lix CVEs:** Patch daemon for FOD symlink root overwrite (`CVE-2024-27297` / `CVE-2026-39860`), eval list-alloc heap OOB (`CVE-2026-110449` — `nix eval` on untrusted flakes is **not** a sandbox), unprivileged store-path repair LPE (`CVE-2026-110450`), macOS Seatbelt truncation (`CVE-2026-110451`), and macOS `buildUsersGroup` root-build bypass (`CVE-2025-53819`).
- **Trust Boundaries:** `trusted-users` = passwordless `root` (overrides substituters/sandbox); enforce `sandbox = true`. Verify binary caches via `trusted-public-keys`; never pass `--accept-flake-config` on unvetted repos (`nixConfig` elevates trust); prefer Attic or signed Cachix.
- **Pure Eval & Lock Hygiene:** Commit `flake.lock`, set `inputs.nixpkgs.follows = "nixpkgs"`, disable IFD in CI (`--option allow-import-from-derivation false`), audit lock freshness/official `NixOS` origin via `DeterminateSystems/flake-checker`, and isolate dev inputs via `flake-parts` partitions (`partitions.<name>.extraInputsFlake`).

## Core Flake, Home Manager & Commands

```nix
# flake.nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    home-manager = { url = "github:nix-community/home-manager"; inputs.nixpkgs.follows = "nixpkgs"; };
  };
  outputs = { self, nixpkgs, home-manager, ... }: let pkgs = nixpkgs.legacyPackages.x86_64-linux; in {
    overlays.default = final: prev: { myapp = final.callPackage ./pkgs/myapp.nix {}; };
    homeConfigurations."kpango" = home-manager.lib.homeManagerConfiguration { inherit pkgs; modules = [ ./home.nix ]; };
    devShells.x86_64-linux.default = pkgs.mkShell { packages = with pkgs; [ go gopls golangci-lint rustup rust-analyzer buf protobuf ]; CGO_ENABLED = "0"; };
  };
}
# home.nix (~/ only; freeze stateVersion; SRI sha256-... hashes on fetchers)
{ pkgs, ... }: {
  home = { username = "kpango"; homeDirectory = "/home/kpango"; stateVersion = "24.11"; packages = with pkgs; [ ripgrep fd fzf jq ]; };
  xdg.configFile."helix/config.toml".source = ./helix/config.toml;
  programs.git = { enable = true; userName = "kpango"; userEmail = "you@example.com"; extraConfig.push.autoSetupRemote = true; };
}
```

```bash
nix flake update [nixpkgs] && nix flake check --option allow-import-from-derivation false
nix run github:DeterminateSystems/flake-checker && nix build .#myapp --no-link && home-manager switch --flake .#kpango
```

## Arch Linux + Nix Coexistence

- On Arch: install Nix (not NixOS) via the Determinate installer; `/nix/store` is the store while system packages come from `pacman`.
- Use `home-manager` only — no system-level changes (never manage `/etc/` or system `systemd` units, only `~/` paths); prefer `home.packages` over system packages to avoid `pacman` conflicts.

## macOS / nix-darwin Caveats

- `nix-darwin switch` / `darwin-rebuild` steps that need `sudo` cannot run through an agent's Bash tool (or `!`-prefixed shell): there is no tty, so password prompts hang. A GUI askpass (`osascript` dialog set as `SUDO_ASKPASS`, with a `sudo -A` wrapper prepended to `PATH`) can route the password through the OS instead of the agent.
- Beyond the tty issue, processes spawned this way run with `launchctl managername == Background`, not `Aqua`. Some nix-darwin activation steps (e.g. App Management) require an Aqua session and refuse otherwise — this is a structural OS-level constraint with **no workaround**; it must be run from the user's actual terminal app.

## Anti-Patterns

- Top-level `with pkgs;`, legacy `nix-env`/`default.nix`, unhashed `builtins.fetchTarball`, non-flake inputs without `flake = false`, or `--impure`/`--accept-flake-config` in CI.
- Verifying package existence with `nix eval nixpkgs#<pkg>` — it resolves against the unpinned flake **registry** (always latest), not your `flake.lock` revision, causing false positives/negatives. Verify against the pinned input: `nix eval --impure --expr '(builtins.getFlake (toString ./.)).inputs.nixpkgs.legacyPackages.<system>.<pkg>.name'` (or `nix build` the real output), and re-verify after any `flake.lock` update.
- Trusting `meta.platforms` as proof a package works on that OS — it is self-declared and a hard dependency deep in the closure (only surfacing at `nix build`/instantiation) or a missing runtime IPC counterpart can silently contradict it; check both build success and runtime counterpart before porting.
- Adding colliding binaries (e.g. `gotools`+`gopls` `bin/modernize`, `clang`+`gcc` `bin/c++`) to `home.packages` without checking — `pkgs.buildEnv` fails with "conflicting subpath", and `lib.lowPrio` can tie with default priority (e.g. `clang-wrapper` defaults to 10). Inspect actual `meta.priority` via `nix eval --apply` over your config's `home.packages` (`homeConfigurations.<name>.config` standalone vs `darwinConfigurations.<host>.config.home-manager.users.<user>` / `nixosConfigurations.<host>....` as a module), then apply `lib.setPrio <explicit number>` or drop the redundant package.
