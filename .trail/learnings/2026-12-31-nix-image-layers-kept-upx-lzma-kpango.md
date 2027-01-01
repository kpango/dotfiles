---
title: Nix image layers kept; UPX --lzma -1 reverted for fast startup
author: Kpango
date: 2026-12-31
branch: main
id: l-de733814
scope: repo
status: active
replaces: l-8302cd98
src: agent
touches:
  - agent/skills/swarm-meta/harness-registry.tsv
  - agent/skills/trail/SKILL.md
  - nix/images/README.md
  - nix/images/size/upx.nix
---

## Decided

- Keep the layer policy from 1630e26b: seed dockerTools auto-layer with `autoLayers = 8`, split oversized groups by NAR bytes up to `maxLayers - 1` (25 total layers), all store paths retained.
- Revert `nix/images/size/upx.nix` from `upx --lzma -1` back to `upx -9`. LZMA packs faster and 15% smaller, but its stub slows every tool start: kubectl 180 -> 841 ms, k9s 520 -> 2814 ms, trivy 661 -> 3628 ms (5-run medians).

## Tried and ruled out

- `upx --lzma -1`: build time ~5x faster and packed binaries 14.7% smaller, but rejected because tool startup latency regression is user-visible.
- `upx -5`/`-2`: NRV decompression stays fast, but packed size is larger than `-9` (baseline), so it regresses image size.

## Watch out

- With old UPX and 25 layers: dev layers 125 -> 25, raw archive -0.004%, zstd total -0.023%, max zstd layer 334.7 -> 472.9 MB (fewer, larger groups). k8s 99 -> 7 layers.
