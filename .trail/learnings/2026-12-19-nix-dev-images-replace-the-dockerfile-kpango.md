---
title: Nix dev images replace the Dockerfile images; Docker-only tools stay container-only
author: Kpango
date: 2026-12-19
branch: main
cost: { minutes: 1, tokens: 1605 }
id: l-c95b2f7b
scope: repo
status: active
src: agent
touches:
  - nix/core/devenv.nix
  - nix/images/groups.nix
  - nix/images/checks.nix
  - Makefile.d/docker.mk
---

## Decided

- The Nix-built dev images replace the Dockerfile images under the same names (kpango/<name>:nightly), because the user chose replacement over a side-by-side tag to finish the unification at once.
- Tools only the Docker images need stay container-only, because the user wants the host free of them; the common set is only what the host already uses, otherwise the host package sets would change.

## Tried and ruled out

- Side-by-side tags (kpango/dev-nix): not chosen by the user.
- Adding Dockerfile-only tools to host home.packages to unify: rejected because the host does not need them.

## Watch out

- Nix images came out larger than the Dockerfile ones for base, rust and k8s because clang/LLVM ship static archives; only dev, gcloud, docker and nix got smaller. Measured by the agent in a chroot store, not reproduced here.
- Dockerfiles are not deleted yet, because makefile-test.yaml and hermes.Dockerfile still consume kpango/dev.
  In the code: nix/core/devenv.nix, nix/images/groups.nix, nix/images/checks.nix (devenv-layers), Makefile.d/docker.mk.
