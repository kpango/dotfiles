---
title: "Tailscale ACL: only the servers are tagged; iPad, Mac and Android stay user-owned because an SSH check rule cannot use a tag source"
author: Kpango
date: 2026-12-20
branch: main
cost: { minutes: 4, tokens: 57331 }
id: l-13ec5e77
scope: repo
status: active
replaces: l-3f489833
src: agent
touches:
  - tailscale/acl.hujson.tmpl
  - tailscale/CONTEXT.md
  - nix/modules/nixos/network/ssh.nix
  - nix/core/settings/network.nix
---

## Decided

tag:mesh (proart, tr, x1, p1, g2) and tag:infra (udm-pro) are tagged; the iPad, Mac and Android devices stay user-owned and are written as autogroup:member in the ACL. The iPad side gets SSH check (12h) to the mesh because the mesh hosts have passwordless sudo. Dev ports are open on tailscale0 only; tr runs stateful filtering; mobile reaches the mesh on a port list only. The staged policy (legacy allow-all kept, new rules added) was applied through the API on 2026-12-21; devices are not tagged yet and the legacy rules are still in place.

## Tried and ruled out

tag:mobile for the iPad: the Tailscale validate API rejects it ("check" action does not support tags in src), and tests/sshTests cannot use autogroup:member as src either. autogroup:self for SSH (does not apply to tagged devices). Mixing legacy users/ports ACLs or autogroup:members with the new syntax: rejected by validation, so the legacy rules were rewritten to src/dst and autogroup:member.

## Watch out

Always run POST /tailnet/-/acl/validate before applying: the real validator caught what the local simulation did not. Do not paste the final ACL before the six servers are tagged. pass ls <leaf entry> prints the secret, so use pass show piped into a config file and never print it. rm is an alias for rmz -f and did not remove dotfiles here; call rmz -f on each path.

In the code: tailscale/acl.hujson.tmpl, tailscale/CONTEXT.md (D1..D9, migration status), nix/modules/nixos/network/ssh.nix, firewall.nix, nix/core/settings/network.nix.
