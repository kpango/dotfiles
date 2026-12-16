---
title: "Home-manager-owned files must be skipped by dotfiles/install, or nix/upgrade fails at the home-manager service"
author: Kpango
date: 2026-12-13
branch: main
cost: { minutes: 3, tokens: 47823 }
id: l-0867fd23
scope: repo
status: active
src: agent
touches:
  - Makefile.d/install.mk
  - nix/flake.nix
  - nix/modules/home/services.nix
---

## Decided

Destinations that a home-manager module generates are skipped by dotfiles/install when NIX_MANAGED is set. hyprland-session.target joins .zshrc/.zshenv/.zprofile on that list, because home-manager also generates it.

## Tried and ruled out

Relying on backupFileExtension = "hm-bak" to absorb the leftover repo symlinks: it was active (HOME_MANAGER_BACKUP_EXT=hm-bak in the service), yet home-manager-kpango.service still failed with "Existing file ... would be clobbered" and no .hm-bak file was created. Why it does not back up these symlinks was not investigated.

## Watch out

A plain make dotfiles/install (without NIX_MANAGED) re-creates repo symlinks at ~/.zshrc, ~/.zshenv and the hyprland-session.target unit. The next make nix/upgrade then builds fine but fails at home-manager-kpango.service. Recovery: remove those three symlinks, then rerun make nix/upgrade.
In the code: Makefile.d/install.mk (dotfiles/install NIX_MANAGED case list); nix/flake.nix (backupFileExtension); nix/modules/home/services.nix (hyprland-session).
