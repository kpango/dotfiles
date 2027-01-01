---
title: "Tailscale hardening: tags, one-way iPad and Mac, SSH check for iPad because mesh hosts have passwordless sudo"
author: Kpango
date: 2026-12-20
branch: main
cost: { minutes: 13, tokens: 102944 }
id: l-3f489833
scope: repo
status: active
replaces: l-5997571c
src: agent
touches:
  - tailscale/acl.hujson.tmpl
  - tailscale/CONTEXT.md
  - nix/core/settings/network.nix
  - nix/modules/nixos/network/firewall.nix
  - nix/modules/nixos/core/invariants.nix
  - nix/modules/nixos/network/ssh.nix
  - nix/scripts/nix-run.sh
---

## Decided

The tailnet ACL identifies devices by tag: tag:mesh (proart, tr, x1, p1, g2), tag:mobile (iPad and the Mac), tag:infra (udm-pro). Mesh hosts talk both ways; mobile and infra never get an inbound rule from mesh. SSH is accept between mesh hosts but check (Google re-auth, 12h) from the iPad/Mac, because wheelNeedsPassword = false makes SSH as the login user root. Root SSH to udm-pro is mesh only. The iPad/Mac reach mesh on a port list only (22, 80, 443, the dev ports, mosh UDP range). Dev ports are opened on tailscale0 only. tr, the subnet router and exit node, runs stateful filtering like udm-pro.

## Tried and ruled out

autogroup:self for SSH (does not apply to tagged devices); dropping the noexpiry nodeAttr (tagging does not change expiry, so it targets the tags); a per-host duplicate --stateful-filtering flag for tr (derived from useRoutingFeatures instead); changing checkReversePath to loose (not verifiable here).

## Watch out

Pasting the final ACL before devices are tagged can cut every device off. Add the tag rules next to the legacy ones, tag in the admin console (no re-auth), then remove the legacy rules. A new service on a mesh host needs its port added to the mobile rule. make nix/test/eval fails on this Arch host (nix daemon permission); evaluate with FORCE_NIX_DOCKER=1 nix/scripts/nix-run.sh.

In the code: tailscale/acl.hujson.tmpl, tailscale/CONTEXT.md (D1..D9, migration, admin-console checklist), nix/modules/nixos/network/ssh.nix, nix/modules/nixos/network/firewall.nix, nix/core/settings/network.nix (tailnetTCPPorts), nix/modules/nixos/core/invariants.nix.
