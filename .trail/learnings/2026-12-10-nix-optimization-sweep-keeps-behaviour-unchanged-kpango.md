---
title: Nix optimization sweep keeps behaviour unchanged and migrates deprecated options only; evaluate hosts in a container on this Arch machine
author: Kpango
date: 2026-12-10
branch: main
cost: { minutes: 2, tokens: 60875 }
id: l-a7995ef1
scope: repo
status: active
src: agent
touches:
  - Makefile.d/nix.mk
---

## Decided

- The Nix/NixOS optimization pass is limited to behaviour-preserving refactors plus migration of deprecated or renamed options that eval warnings point at. Version bumps and other behaviour changes are reported as suggestions, not applied.
- Research is tied to real `evaluation warning` lines, not a target item count.

## Tried and ruled out

- Pure behaviour-preserving only: provable with closure fingerprints, but leaves deprecation warnings in place.
- Report-only: no code change at all.

## Watch out

- On this Arch host `/nix` is root-owned and there is no nix daemon, so `make nix/test/eval` fails with "opening lock file /nix/var/nix/db/big-lock: Permission denied". Evaluate through the container instead (the same image `nix/test/docker` uses).
- Migrations change derivations, so the closure-equality proof from the earlier refactor does not apply to them; explain each difference.

In the code:

- Makefile.d/nix.mk: nix/test/eval, nix/test/docker, NIX_DOCKER_IMAGE (ghcr.io/nixos/nix:latest)
