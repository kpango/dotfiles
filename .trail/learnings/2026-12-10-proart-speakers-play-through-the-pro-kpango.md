---
title: "proart speakers play through the pro-audio profile pinned in WirePlumber, and trail init strips tracked wiring"
author: Kpango
date: 2026-12-10
branch: main
cost: { minutes: 17, tokens: 176005 }
id: l-9fb481d3
scope: repo
status: active
src: agent
touches:
  - nix/hosts/proart/hardware.nix
  - AGENTS.md
  - ".gemini/settings.json"
  - opencode.json
  - agent/scripts/gen-harness-parity.py
  - nix/modules/nixos/desktop/audio.nix
---

## Decided

- The proart speakers (SoundWire amps behind the AMD audio coprocessor) have no usable HiFi profile yet, so the card is pinned to the pro-audio profile and the speaker sink is the second output of that card. Both speakers were confirmed audible with left-only and right-only test tones.
- The pin is a host-only WirePlumber rule, not part of the shared desktop audio module, because other hosts have working HiFi profiles.
- PulseAudio clients resample at the highest quality because the sink is fixed at 48 kHz. Nothing else was tuned (no EQ, no amp gain change) because nobody could listen to verify it.

In the code:

- nix/hosts/proart/hardware.nix: services.pipewire.wireplumber.extraConfig."51-proart-sdw-pro-audio" sets device.profile = "pro-audio" for alsa_card.pci-0000_c4_00.5-platform-amd_sdw; services.pipewire.extraConfig.pipewire-pulse."92-resample-quality" sets resample.quality = 10.
- Drop both once a kernel fix and a UCM config for the amp make HiFi usable.

## Tried and ruled out

- Reading amp mute registers over debugfs to decide whether the right speaker was muted: the address math was unverified and the reading said the right amp was muted while it clearly played. Do not trust those register values without the datasheet.
- Firmware as the cause of silence: the amp firmware files exist and no firmware error is logged. Mixer, DAPM path, DMA and codec attach state were all healthy; the missing piece was only the profile.
- Editing the shared shell PATH builder to expose ~/.npm-global/bin: left alone, it is shared wiring with fragile startup ordering.

## Watch out

- trail init --no-agents deleted tracked wiring (the trail block in AGENTS.md, .gemini/settings.json, the trail MCP in the agy config, opencode.json). The files were clean before, so git restore on exactly those paths, then python3 agent/scripts/gen-harness-parity.py --write, brought it back.
- A global npm install fails inside the Nix store (read-only prefix, ENOENT rather than EACCES). Set the npm prefix to ~/.npm-global; the trail wrapper then needs TRAIL_REAL_BIN until that directory is on PATH.
- rm -f is aliased to rmz here and rejects a repeated force flag, which silently broke an && chain.
