---
title: Home Manager cannot adopt legacy Make directory symlinks with hm-bak
author: Kpango
date: 2026-12-31
branch: swarm-mission/x1-nix-upgrade-20270101-071838-3169621-4374c8
id: l-fdd6eed6
scope: repo
status: active
src: agent
touches:
  - nix/modules/home/dotfiles/shared.nix
  - nix/modules/home/dotfiles/mirrors.nix
  - Makefile.d/install.mk
---

## Decided

Verify Home Manager activation separately from a successful NixOS generation switch. On x1 and p1, checkLinkTargets rejected the same five old Make directory symlinks even though the generation was current and HOME_MANAGER_BACKUP_EXT=hm-bak. The pinned checker compares with cmp, which cannot match directories, and its backup branches exclude symlinks.

## Tried and ruled out

Do not use force or unlink inside a pre-checkLinkTargets step: an unrelated collision can abort after those links have been removed, and a race can turn unlink into deletion of a replacement file. Prefer an explicit move to per-link recoverable backups with no overwrite rather than deletion.

## Watch out

Only exact legacy checkout targets qualify. Preserve foreign links and real files, and avoid following symlinked destination parents. A local Nix check with sandbox disabled does not verify shebangs of commands generated during the build.
