---
title: "tmux status.conf must be idempotent: tmux 3.8 loads two config files, and option values are not re-expanded"
author: Kpango
date: 2026-12-13
branch: main
cost: { minutes: 21, tokens: 110151 }
id: l-6f832d11
scope: repo
status: active
src: agent
touches:
  - ".gemini/settings.json"
  - ".github/actions/docker/action.yaml"
  - ".github/actions/nix-setup/action.yaml"
  - ".github/dependabot.yaml"
  - ".github/workflows/agent-sync-verify.yaml"
  - ".github/workflows/cprm-lint.yaml"
  - ".github/workflows/docker-matrix.yaml"
  - ".github/workflows/docker-reusable.yaml"
  - ".github/workflows/github-actions-workflow-linter.yaml"
  - ".github/workflows/makefile-test.yaml"
---

## Decided

status-right is assigned in full with set -g (the host-only branch re-sets the whole string including the clock). Never append with set -ag.

## Tried and ruled out

Putting the clock segment in a user option (@status_clock) referenced from status-right: tmux does not re-expand #{...} or strftime (%H) inside an option value, so the clock rendered as literal text and effectively vanished.

## Watch out

tmux 3.8 reads both ~/.tmux.conf and ~/.config/tmux/tmux.conf. On NixOS the home-manager file embeds tmux.conf and the repo symlink also exists, so status.conf runs twice and appended segments duplicate.

In the code: tmux.conf.d/status.conf; nix/modules/home/programs/tmux.nix.
