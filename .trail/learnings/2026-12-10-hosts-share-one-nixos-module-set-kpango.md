---
title: "Hosts share one NixOS module set; only drivers and the Linux UI differ, and ollama uses the cached Vulkan build"
author: Kpango
date: 2026-12-10
branch: main
cost: { minutes: 1, tokens: 719 }
id: l-b45701af
scope: repo
status: active
src: agent
touches:
  - nix/hosts/tr/default.nix
  - nix/modules/nixos/desktop/workstation-packages.nix
  - nix/core/settings.nix
---

## Decided

- Every NixOS host takes the same shared modules; a host file holds only its own hardware, driver and UI tuning. tr imports the shared set itself (baseModules = [ ]) because it boots an mdadm RAID by UUID, so the label-based fileSystems live in their own module and tr skips only that and k3s.
- ollama runs on every host with the Vulkan build (one cached binary for AMD, Intel and NVIDIA GPUs); proart overrides it with the ROCm build.
- A package stays in workstation-packages only if it has a consumer in the repo or an entry in the Arch package lists (arch/*.list). lm_sensors is kept because the Waybar temperature click and a zsh function call `sensors`.
- tcp_notsent_lowat and tcp_mtu_probing, the Tailscale `--ssh` flag, linger, journald limits, envfs and the cargo tmpfiles are shared, not proart-only.

In the code: nix/modules/nixos/core/{arch-parity,ollama,filesystems}.nix, nix/hosts/tr/default.nix, nix/modules/nixos/desktop/workstation-packages.nix, nix/core/settings.nix (kernel.sysctl).

## Tried and ruled out

- ollama-cuda for the NVIDIA hosts (p1, tr): it is unfree, so it is not in the binary cache and `nix switch` compiles it locally (27 derivations in a dry-run). The dry-run showed ollama-vulkan is a 26 MiB fetch instead.
- Comparing hosts by enumerating `config.services` or `config.programs`: deprecated alias options abort evaluation (`abort` cannot be caught by `tryEval`). Compare `systemd.services` names, sysctl keys, packages and `home.*` names instead.

## Watch out

- Flakes only see git-tracked files: `git add -N <file>` a new module before `make nix/test/eval`, or every host fails with "not tracked by Git".
- tr's sysctl block is wrapped in `lib.mkOverride 90` so its tuned values beat the shared ones; keys only the shared set has (fs.file-max) still apply to tr. firewall allowPing needs `lib.mkForce true` on tr for the same reason.
- Not decided yet: k3s autostarts on p1, x1 and g2 (proart disables it because etcd recorded a DHCP Wi-Fi address and the unit hung boot after the IP changed); tr has no k3s. tr also has no bluetooth or fwupd.
- In this shell the remove command is aliased to its Rust replacement, `time` to hyperfine, and `ps`/`du`/`df` to other tools: a failed recursive remove silently broke an `&&` chain and the following redirects overwrote a tracked Makefile. Use the `command` prefix or a backslash to reach the real tool, and guard `cd` before any write.
- The repo's security hook rejects `git add` with the all flag, a dot or a star; stage explicit paths.
