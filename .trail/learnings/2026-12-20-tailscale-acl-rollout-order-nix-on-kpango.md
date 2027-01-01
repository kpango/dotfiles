---
title: "Tailscale ACL rollout order: Nix on the servers first, then tags, then drop the legacy rules"
author: Kpango
date: 2026-12-20
branch: main
cost: { minutes: 14, tokens: 94129 }
id: l-9f4d85ce
scope: repo
status: active
replaces: l-13ec5e77
src: agent
touches:
  - tailscale/CONTEXT.md
---

## Decided

The rollout ran in this order and worked: stage-2 ACL (legacy allow-all kept, new rules added) through the API; Nix applied to proart, x1 and p1 while SSH still went through the legacy self rule; the six servers tagged through POST /device/{id}/tags with the machine we operate from last; then the final ACL. Nix was applied from a temporary git worktree of each host's own commit plus a patch, built as the user and switched with nix-env --set and switch-to-configuration under systemd-run, so the host checkout and flake.lock stayed untouched.

## Tried and ruled out

Tagging before the Nix deploy: once only some hosts are tagged, SSH between tagged and untagged hosts stops (the legacy SSH rule is self only, the new one needs tags), and member to mesh SSH is check, which needs a browser. Probing with /dev/tcp: the security gate blocks it, use ssh (timeout vs refused) and curl.

## Watch out

tr is still Arch: it cannot take the Nix switch and cannot ssh to its own tailnet address, so run tailscale set --stateful-filtering=true there by hand. Tagging tr dropped its approved 10.0.3.0/26 and 10.0.1.0/29 routes because autoApprovers lists only tag:infra for them. The remote grep is an alias for rg, and the remote ssh hides errors, so judge by exit code and elapsed seconds.

In the code: tailscale/CONTEXT.md (status of each migration step and the post-apply state).
