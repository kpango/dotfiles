---
title: "Arch directory retired; disks declared with disko, p1 uses RAID0 plus swap"
author: Kpango
date: 2026-12-11
branch: main
cost: { minutes: 50, tokens: 554438 }
id: l-c24d5d79
scope: repo
status: active
src: agent
touches:
  - nix/flake.nix
  - nix/disko/single-disk.nix
  - nix/disko/raid0-swap.nix
  - nix/hosts/x1/disk.nix
  - nix/hosts/g2/disk.nix
  - nix/hosts/proart/disk.nix
  - nix/hosts/p1/disk.nix
  - nix/hosts/tr/disk.nix
  - nix/hosts/x1/default.nix
  - nix/hosts/g2/default.nix
---

## Decided

- arch/ was retired in one pass: installers and Arch-only files deleted, files the Nix modules read moved to desktop/, nix/hosts/tr/acpi/ and dockers/limits.conf.
- Disks are declared with disko (nix/disko, hosts/<h>/disk.nix). Installed hosts keep label/UUID mounts (disko.enableConfig = false); only p1 (RAID0 + swap, the install_p1.sh layout) lets disko generate its mounts.
- make nix/install/nixos prints the disks the host declares; NIX_INSTALL_CONFIRM must repeat that list.
- Secrets use sops-nix with a per-host age key kept outside the repo; the module is opt-in per host and inert by default, so existing hosts' closures are unchanged.
- The login password hash stays a hand-placed file by default and switches to a sops secret only when a host sets the enable option with its encrypted file.

## Tried and ruled out

- A --disk device override: the pinned disko CLI has no such flag, so devices live in disk.nix.
- Size strings like 2GiB: disko accepts only [0-9]+[KMGTP]? or 100%.
- agenix: it decrypts with SSH host keys, which does not fit hosts that run no sshd (Tailscale SSH only).
- Keeping only the hand-placed hash file: leaves the hash and Wi-Fi profiles to be recreated by hand on every reinstall.

## Watch out

- Subagent audit claims were partly wrong (tr irqbalance and fwupd were already set); re-check each against the code before applying.
- agent/agents/arch-ops.md still mentions make arch/install: Tier B file, needs /swarm-evolve approval.

In the code:

- nix/disko/_.nix, nix/hosts/_/disk.nix, Makefile.d/nix.mk (nix/install/nixos)
- The age key (generated on the host, never committed) must exist before the first activation that enables sops, and its public key must be in the repo's sops config first.
- Wi-Fi profiles are not wired to sops yet; only the login hash is.

- nix/modules/nixos/core/secrets.nix, nix/modules/nixos/core/security.nix
- make nix/secrets/sops/key (Makefile.d/nix.mk)
