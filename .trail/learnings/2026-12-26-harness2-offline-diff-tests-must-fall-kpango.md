---
title: Harness2 offline diff tests must fall back to git apply when GNU patch is absent
author: Kpango
date: 2026-12-26
branch: swarm-mission/nix-docker-layer-size-20261226-092349-924612-734e0b
id: l-0ae23740
scope: repo
status: active
src: agent
touches:
  - agent/scripts/test-harness2-offline.sh
  - nix/images/dev.nix
  - nix/images/mk-image.nix
  - nix/images/size/split_layers.py
  - nix/images/size/test_split_layers.py
  - nix/overlays/default.nix
---

## Decided

Use GNU patch when available, otherwise git apply --unsafe-paths --whitespace=nowarn for the FF and no-newline diff round-trip assertions in agent/scripts/test-harness2-offline.sh.

## Tried and ruled out

Skipping the two assertions when patch is absent would weaken coverage; installing patch on the host would not fix clean checkout/CI reproducibility.

## Watch out

GNU patch is optional on this host path even though verify.sh tests a repo that may assume it.
