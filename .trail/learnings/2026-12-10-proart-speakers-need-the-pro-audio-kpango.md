---
title: "proart speakers need the pro-audio profile pinned and the SmartAmp capture input hidden, or opening any recorder silences them"
author: Kpango
date: 2026-12-10
branch: main
cost: { minutes: 29, tokens: 252954 }
id: l-d261999b
scope: repo
status: active
replaces: l-9fb481d3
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

- The proart speaker amps have no usable HiFi profile, so the card is pinned to pro-audio and played through its second output.
- The amps' own capture input (the default source, "Pro 3") is hidden. Opening it fails, and the failed close powers both amps off while the playback stream keeps running, so the sound dies until the playback stream is reopened. Clicking the Waybar volume widget opens the default source through pavucontrol and triggered it.
- Verified: amp power register reads ON during playback, flips to OFF right after opening that input; after hiding it, opening the other inputs mid-playback leaves it ON and the Waybar click keeps playing.

In the code:

- nix/hosts/proart/hardware.nix: WirePlumber rules pin device.profile = "pro-audio" for the card and set node.disabled = true for node alsa_input.pci-0000_c4_00.5-platform-amd_sdw.pro-input-3.
- Drop both once the driver fix and a UCM config land.

## Tried and ruled out

- Firmware as the cause: the amp firmware files exist and no firmware error is logged.
- Trusting the debugfs mute registers for the right speaker: wrong reading, it played fine.

## Watch out

- Do not poll the amp registers through debugfs in a loop: each read dumps ~17k registers over SoundWire, flooded the kernel log (20k "Defer on undeferrable control") and itself dropped the sound once.
- trail init --no-agents deletes tracked wiring (trail block in AGENTS.md, .gemini/settings.json, agy trail MCP, opencode.json); git restore those paths, then run agent/scripts/gen-harness-parity.py --write.
- Global npm install fails in the Nix store; use prefix ~/.npm-global and TRAIL_REAL_BIN until it is on PATH.
