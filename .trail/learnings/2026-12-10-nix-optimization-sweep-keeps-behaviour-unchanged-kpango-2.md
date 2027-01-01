---
title: Nix optimization sweep keeps behaviour unchanged and migrates deprecated options only; evaluate hosts in a container with host networking on this Arch machine
author: Kpango
date: 2026-12-10
branch: main
cost: { minutes: 4, tokens: 32145 }
id: l-1ed176a9
scope: repo
status: active
replaces: l-a7995ef1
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
- Container eval on the default Docker bridge: cache.nixos.org is reachable but github.com is not, so flake inputs (home-manager) fail to download.

## Watch out

- On this Arch host `/nix` is root-owned and there is no nix daemon, so `make nix/test/eval` fails with "opening lock file /nix/var/nix/db/big-lock: Permission denied". Evaluate through the `ghcr.io/nixos/nix` container with `--network host`.
- That image has no `sed`; keep wrapper scripts to plain sh.
- Migrations change derivations, so the closure-equality proof from the earlier refactor does not apply to them; explain each difference.

In the code:

- Makefile.d/nix.mk: nix/test/eval, nix/test/docker (lacks --network host), NIX_DOCKER_IMAGE
