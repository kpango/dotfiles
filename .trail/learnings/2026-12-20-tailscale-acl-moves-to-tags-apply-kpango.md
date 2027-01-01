---
title: Tailscale ACL moves to tags; apply new rules before tagging and keep legacy rules until every device is tagged
author: Kpango
date: 2026-12-20
branch: main
cost: { minutes: 16, tokens: 116116 }
id: l-5997571c
scope: repo
status: active
src: agent
touches:
  - tailscale/acl.hujson.tmpl
  - tailscale/CONTEXT.md
---

## Decided

Devices are identified by tag in the tailnet ACL: tag:mesh (proart, tr, x1, p1, g2, both directions), tag:mobile (iPad, initiates only), tag:infra (udm-pro, reachable from all, initiates nothing). Tailscale SSH stays accept everywhere; root on udm-pro only from tag:mesh. The iPad reaches 10.0.0.0/24, 10.0.3.0/26 and exit nodes, not 10.0.1.0/29 (WAN2 device side).

## Tried and ruled out

autogroup:self for SSH: it does not apply to tagged devices. Dropping the noexpiry nodeAttr: tagging does not change a device's expiry setting, so it now targets the tags instead.

## Watch out

Pasting the final ACL before devices are tagged can cut every device off; docs do not say whether autogroup:member covers tagged devices. Add the tag rules next to the legacy ones, tag via the admin console (no re-auth), then remove the legacy rules.

In the code: tailscale/acl.hujson.tmpl, tailscale/CONTEXT.md (D1..D5 and the staged migration).
