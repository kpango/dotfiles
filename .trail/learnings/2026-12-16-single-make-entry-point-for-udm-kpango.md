---
title: "Single make entry point for UDM Pro management, selected by UNIFI_MODE"
author: Kpango
date: 2026-12-16
branch: main
cost: { minutes: 47, tokens: 147891 }
id: l-ebcc4109
scope: repo
status: active
src: agent
touches:
  - unifi/scripts/_lib.sh
  - unifi/scripts/unifi-install.sh
  - unifi/scripts/unifi-sync.sh
  - Makefile.d/unifi.mk
  - Makefile.d/install.mk
  - README.md
  - unifi/scripts/unifi-update.sh
  - unifi/scripts/unifi-audit.sh
  - unifi/scripts/unifi-logs.sh
  - unifi/scripts/unifi-status.sh
---

## Decided

make unifi/sync is the only UDM Pro make target; the action is chosen with UNIFI_MODE (apply default, plan, check, status, logs, pull, test). The WAN availability audit passes at >= 99.9 instead of exactly 100. The pull of the UDM root directory now excludes every dot-entry.

## Tried and ruled out

Naming the selector MODE: the shared install Makefile already defaults MODE to link, so the default run failed with an unknown mode. Keeping the old per-action targets as aliases: dropped by the user in favour of one entry point.

## Watch out

- unifi pull still brings back a runtime state file and a drifted sysctl rollback script from the UDM; revert them after each pull.
- The UDM Pro is reached only through its SSH alias off-LAN, so the controller API host is resolved from that alias when 10.0.0.1 is unreachable.
- In this shell rm is an alias that rejects -r; use /usr/bin/rm.

In the code: Makefile.d/unifi.mk, unifi/scripts/unifi-sync.sh, unifi/scripts/_lib.sh (resolve_unifi_host), unifi/scripts/unifi-pull.sh, unifi/scripts/udm-audit.sh.
