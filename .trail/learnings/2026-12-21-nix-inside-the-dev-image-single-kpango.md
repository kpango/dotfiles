---
title: "Nix inside the dev image: single-user store owned by the dev user, image paths kept as GC roots"
author: Kpango
date: 2026-12-21
branch: feat/nix-dev-images
cost: { minutes: 127, tokens: 262674 }
id: l-fadd6ceb
scope: repo
status: active
src: agent
touches:
  - ".github/actions/docker/action.yaml"
  - ".github/workflows/docker-matrix.yaml"
  - ".github/workflows/docker-reusable.yaml"
  - Makefile
  - Makefile.d/docker.mk
  - Makefile.d/scripts/check-cprm.sh
  - README.md
---

## Decided

- Nix inside the dev/nix images runs single-user without a daemon: /nix and /nix/store belong to the dev user, the image's own store paths stay root-owned, and sandbox is off only in these two images because plain docker has no user namespaces.
- The image closure is pre-registered in the Nix DB and its paths are listed as GC roots, because otherwise nix re-downloads them and a garbage collection deletes the home-manager files and the rust toolchain link.

## Tried and ruled out

- Chowning every image store path to the dev user: sudo then refuses its plugins and config, because it rejects files owned by another user.

## Watch out

- The nix flake check of the repo copy in dev needs the copy to be a git tree; without it nix fails with a forbidden absolute path under the store.
- Signing commits needs the GPG passphrase cached; a session without a pinentry TTY fails with "signing failed: Operation cancelled".
  In the code: nix/images/nix-conf.nix, nix/images/mk-image.nix (share/image-gc-roots), nix/images/dev.nix.
