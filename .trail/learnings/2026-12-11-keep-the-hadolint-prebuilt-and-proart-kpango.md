---
title: "Keep the hadolint prebuilt and proart's TCP 22 open; the rest of the nix overlay and dead config was removed in the 2026-12 review"
author: Kpango
date: 2026-12-11
branch: nix/modernize-2026-12
cost: { minutes: 58, tokens: 290323 }
id: l-fef14e56
scope: repo
status: active
src: agent
touches:
  - ".github/workflows/nix.yaml"
  - ".github/workflows/update-nix-lock.yaml"
  - Makefile.d/nix.mk
  - nix/CONTEXT.md
  - nix/core/common.nix
  - nix/core/settings/network.nix
  - nix/hosts/proart/default.nix
  - nix/hosts/tr/hardware/default.nix
  - nix/hosts/tr/networking/default.nix
---

## Decided

- golangci-lint keeps only the builder rebind to `final.go` (Invariant-3); the pinned 2.13.2 override was below nixpkgs' cached 2.15.0. The `go_1_27`/`__origGo`/`libcap` pin was removed on purpose so `go` follows nixpkgs (user approved both).
- The hadolint prebuilt overlay stays even though nixpkgs' hadolint is in cache.nixos.org now: its guard only compares spdx/language-docker versions and cannot see whether Hydra built the output.
- prmt `doCheck = false` applies to darwin only; the Linux output is cached upstream.

## Tried and ruled out

- Closing TCP 22 on proart (sshd is off): proart is reached through Tailscale SSH only and an untestable firewall change risks a lockout.
- Replacing the repo's own `nvidia-cdi-generate` unit with nixpkgs' generator, deleting tr's `services.xserver`, changing `nvidia-unload`: all need the tr host, which was in maintenance.
- Swapping cpz/rmz activation for nixpkgs `fuc`: breaks the cargo-binstall layout shared with Arch.

## Watch out

- The sandbox here cannot run nix, so evaluation goes through `docker run --network host ghcr.io/nixos/nix` with the repo mounted read-only; `make nix/test/docker` now does that for real (it used to evaluate only stateVersion).
- `nix/lint` and `nix/fmt*` now use the flake's lock-pinned statix/deadnix/nixfmt via `nix develop` / `nix fmt`.

In the code:

- nix/overlays/default.nix, nix/CONTEXT.md (Invariant-3, section 3), Makefile.d/nix.mk (nix/test/docker, nix/lint, nix/fmt)
