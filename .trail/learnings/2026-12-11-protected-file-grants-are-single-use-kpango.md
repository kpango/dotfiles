---
title: Protected-file grants are single-use; Waybar drops mute-only styling
author: Kpango
date: 2026-12-11
branch: main
cost: { minutes: 24, tokens: 535566 }
id: l-a814b85f
scope: repo
status: active
src: agent
touches:
  - AGENTS.md
  - agent/agents/arch-ops.md
  - desktop/waybar/config-hyprland.json
  - desktop/waybar/style-p1.css
  - desktop/waybar/style.css
  - ".gemini/settings.json"
  - ".github/actions/docker/action.yaml"
  - ".github/actions/nix-setup/action.yaml"
  - ".github/dependabot.yaml"
  - ".github/workflows/agent-sync-verify.yaml"
---

## Decided

- Waybar shows no mute-specific format or style: a muted sink reads as 0%, so the plain volume format is enough.
- The Arch-era mechanism of linking repo unit files and enabling them by hand is gone for ghostty, tmux, herdr, zsh-patina and atuin: they are home-manager user services now. hermes-gateway, agent-decide and the model-catalog timer stay repo files because their opt-in make targets and validators read the files.
- Tailscale node flags (accept-routes, accept-dns, shields-up off, stateful-filtering off, operator) are declared for every host; only tr advertises 10.0.0.0/24 and acts as subnet router.
- The generic non-NixOS Docker branch in the dotfiles install target stays: CI runs it in a plain container.

## Watch out

- A Tier B write-scope grant is consumed by one edit call. A multi-edit on a protected file fails partway (earlier replacements stay applied), so issue a fresh grant before each remaining edit and re-check the file.
- Whether Waybar really prints 0% while muted is unverified on a real session; if it prints the real volume, the muted state becomes hard to see.

In the code:

- budget-guard.sh --write-scope-grant <file> (swarm-implement scripts)
- desktop/waybar/config-hyprland.json, style.css, style-p1.css
- Subnet-router advertising was previously run by hand on the desk only; applying it to every host would make laptops advertise the home LAN.

- nix/modules/home/services.nix, nix/modules/nixos/network/ssh.nix, nix/hosts/tr/networking/default.nix
