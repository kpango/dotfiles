---
title: "Prove a nix refactor changes nothing by comparing normalized derivation closures, not output paths"
author: Kpango
date: 2026-12-10
branch: main
cost: { minutes: 9, tokens: 88451 }
id: l-d09d0ac0
scope: repo
status: active
src: agent
touches:
  - Makefile.d/install.mk
  - nix/core/settings.nix
  - nix/flake.nix
  - nix/hosts/proart/default.nix
  - nix/hosts/tr/default.nix
  - nix/hosts/tr/hardware/default.nix
  - nix/hosts/tr/hardware/nvidia.nix
  - nix/hosts/tr/networking/default.nix
  - nix/hosts/tr/system/performance.nix
---

## Decided

- To show a pure refactor (moving options, splitting files, factoring flake helpers) changes no behaviour, fingerprint every host's derivation closure and compare before and after. Done for p1, x1, g2, proart, tr and the darwin host; all six matched after splitting core/settings.nix, factoring mkSpecialArgs in flake.nix and making the RTC a mkDefault.
- A plain data move can also be checked directly: evaluate the old file from git and the new one to JSON and compare byte for byte.

## Tried and ruled out

- Comparing toplevel output paths: any edit to any file in the flake (even a newline in a README) changes them, because path literals such as `${./x}` resolve under the flake source hash and flow into etc, activate and the home-manager files.
- Normalizing store hashes in the textual .drv files: inputDrvs are listed in hash order, so replacing the hashes reorders them and gives false differences.

## Watch out

- Use `nix derivation show --recursive`, rewrite every store hash to a constant, re-sort dict keys and input source lists, keep argument-list order, and hash each derivation. Validate the method first: an unrelated edit must give the same fingerprint, a real option change a different one.
- Capture the drv path with stderr kept out of the variable, otherwise the dirty-tree warning ends up in the path.
- `time` is hyperfine here and runs the command ten times; new files must be `git add -N` before flake evaluation.
- Flake `checks` is not needed: make nix/test/check, nix/lint and nix/fmt/check already gate this in CI.
