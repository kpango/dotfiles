---
title: "proart NixOS host: Tailscale-only SSH, password via hash file, and Linux hadolint prebuilt"
author: Kpango
date: 2026-12-09
branch: main
cost: { minutes: 104, tokens: 832536 }
id: l-6d7d7b54
scope: repo
status: active
src: agent
touches:
  - ".gemini/settings.json"
  - ".github/actions/docker/action.yaml"
  - ".github/dependabot.yaml"
  - ".github/workflows/agent-sync-verify.yaml"
  - ".github/workflows/cprm-lint.yaml"
  - ".github/workflows/docker-matrix.yaml"
  - ".github/workflows/docker-reusable.yaml"
  - ".github/workflows/github-actions-workflow-linter.yaml"
  - ".github/workflows/makefile-test.yaml"
  - ".github/workflows/nix.yaml"
---

## Decided

- The proart host (AMD-only Ryzen AI Max+ 395, no NVIDIA) is maintained remotely through Tailscale SSH only; sshd is disabled on it. The node must join the tailnet once by hand and the tailnet ACL must allow SSH.
- The login password comes from a hash file outside the repo, because the shared security module makes users immutable and gives the account no password (a fresh install would otherwise be a lockout).
- Hyprland config is shared with the Arch desktop; the NVIDIA-only env lines are stripped in Nix for this host instead of editing the shared file.
- x86_64-linux now uses upstream's prebuilt hadolint, same self-disabling guard as darwin.
- Remote deploys to proart go through nixos-rebuild build, then `nix-env -p /nix/var/nix/profiles/system --set`, then switch-to-configuration. Running switch-to-configuration alone activates the build but never registers it, so the next reboot comes back on the install-time generation (and its older home-manager activation).
- tmux-continuum's disable hook is neutralised in the tmux module: the plugin runs `systemctl --user disable tmux.service` on every tmux start while @continuum-boot is off, which makes systemd delete the repo-linked unit file about a second later. Boot autostart belongs to systemd/user/tmux.service, not to the plugin.
- /usr/local/lib/rust/cargo/bin is a real user-writable directory (links only for herdr and atuin), because zsh points CARGO_HOME there once /usr/local/lib/rust exists and cargo binstall must be able to write cpz/rmz into it.

## Tried and ruled out

- Keeping sshd plus an authorized key: dropped, the user wants Tailscale SSH only.
- Assuming a hybrid NVIDIA laptop (PX13): the real machine has no dGPU, so PRIME/nvidia config was removed.
- Checking only with `nix eval`: it passed while the real build failed on hadolint's spdx dependency; only a real build (install) exposed it.
- Ordering home-manager-kpango.service after the wrappers unit: not the cause. "sudo: command not found" at boot came from running a stale generation; the PATH fix was already in the new one.
- A symlink for the whole cargo/bin directory into the store: read-only, so cpz/rmz could never be installed.

## Watch out

- Existing NixOS hosts such as tr were only evaluated, not built, after the hadolint overlay change.
- Copying the repo to the ISO with tar keeps the sender's uid; nix's libgit2 then refuses it ("not owned by current user"). chown to root first.
- The ISO's chained `parted` call failed with "Can't lookup blockdev"; one command per call with `udevadm settle` between works.

In the code:

- hosts/proart/default.nix (hashedPasswordFile, openssh off, tailscale extraSetFlags --ssh)
- Makefile.d/nix.mk target nix/install/nixos (NIX_INSTALL_PASSWD_FILE)
- overlays/default.nix hadolint block
- On the remote, `rm`, `ls` and `grep` are aliases (rmz, lsd, rg). `rm -f` fails with "--force cannot be used multiple times"; use `command rm`, `command ls`, `\grep` in scripts and one-off checks.
- Non-interactive ssh resolves `sudo` to the non-setuid copy in sw/bin; call /run/wrappers/bin/sudo.
- cargo's fallback build needs `cc`; the activation PATH therefore includes stdenv.cc.

In the code: Makefile.d/nix.mk, nix/hosts/proart/default.nix, nix/modules/home/programs/tmux.nix, nix/modules/home/packages/shared.nix.
