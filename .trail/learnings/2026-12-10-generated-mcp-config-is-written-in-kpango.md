---
title: "Generated MCP config is written in the formatter's style so the freshness check and the JSON formatter agree"
author: Kpango
date: 2026-12-10
branch: fix/harness-parity-prettier-json
cost: { minutes: 1, tokens: 839 }
id: l-77e4715c
scope: repo
status: active
src: agent
touches:
  - agent/scripts/gen-harness-parity.py
  - agent/project/claude/trail-mcp.json
---

## Decided

The generator emits the Trail MCP file for Claude with plain-string arrays on one line, matching what the repo's JSON formatter (prettier) produces, because otherwise the freshness check fails with "stale" every time `make format/json` collapses the args array. The check stays strict; the generator was changed, not the check.
In the code: prettier_json_bytes in agent/scripts/gen-harness-parity.py, used for agent/project/claude/trail-mcp.json.

## Tried and ruled out

Loosening the check to compare parsed JSON: dropped, because it would hide real drift in generated files.

## Watch out

Any other generated JSON written with plain indent=2 will fail the check after `make format/json` collapses short arrays, because the two disagree on layout.
