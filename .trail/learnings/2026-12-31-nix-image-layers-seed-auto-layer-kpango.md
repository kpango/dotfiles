---
title: "Nix image layers: seed auto-layer small then split by NAR; UPX --lzma -1"
author: Kpango
date: 2026-12-31
branch: perf/nix-image-layer-slim
id: l-8302cd98
scope: repo
status: active
src: agent
touches:
  - nix/images/README.md
  - nix/images/dev.nix
  - nix/images/mk-image.nix
  - nix/images/size/upx.nix
---

## Decided

- `nix/images/mk-image.nix` now defaults to `maxLayers = 25`, `autoLayers = 8`, `layerTarget = 512 MiB`: dockerTools' popularity auto-layer is seeded with at most 7 store groups, then `split_layers.py` splits oversized groups by NAR bytes up to 24 store groups (+1 customisation layer). Every store path stays in exactly one layer (all 13 linux image path counts unchanged).
- `nix/images/size/upx.nix` uses `upx --lzma -1` instead of `upx -9`. On all 21 real ELF payloads the new flag is 4.94x faster (CPU sum 648.1s -> 131.1s) and 14.71% smaller (475.8 MB -> 405.8 MB); e.g. k9s 79.3s/56.2M -> 15.9s/48.2M, trivy 105.3s/72.6M -> 20.6s/61.7M.

## Tried and ruled out

- Lowering `maxLayers` alone with dockerTools auto-layer: its catch-all group reached 7.9-8.3 GiB NAR for dev; seed 8 + byte-splitting keeps max NAR at unavoidable singletons (rustc 1061 MiB) and total layers at 25.
- `--lzma -2`/`-3`: -2 adds ~50% time for ~5% size; -3 jumps to near -9 time and size.

## Watch out

- The 512 MiB NAR target is soft: single store paths cannot be split (rustc/tinygo/qwen in dev exceed it), and dev hits the 24-store cap so its largest zstd layer is ~425 MB vs 335 MB before, though total zstd drops 4.7249 GB -> 4.6430 GB (-1.73%) and layers drop 125 -> 25. k8s drops 99 -> 6 layers, zstd 676.7 MB -> 615.6 MB (-9.0%); base drops 100 -> 11, zstd -0.39%.
