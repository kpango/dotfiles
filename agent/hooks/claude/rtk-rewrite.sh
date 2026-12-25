#!/usr/bin/env bash
set -euo pipefail
shopt -u nocasematch

if [[ "${RTK_DISABLED:-}" == "1" ]]; then
  exit 0
fi

if ! command -v jq >/dev/null 2>&1; then
  exit 0
fi

# Read hook payload once
payload="$(cat || true)"
if [[ -z "$payload" ]]; then
  exit 0
fi

# Fast-path check without spawning multiple jq processes if command is absent,
# oversized (> 65536 bytes), or skipped in auto permission_mode when opt-in is enabled.
cmd="$(printf '%s' "$payload" | jq -r --arg skip_auto "${RTK_SKIP_AUTO_MODE:-0}" '
  if $skip_auto == "1" and (.permission_mode // "") == "auto" then empty
  elif (.tool_input.command | type) == "string" and (.tool_input.command | utf8bytelength) <= 65536 then .tool_input.command
  else empty end
' 2>/dev/null || true)"
if [[ -z "$cmd" ]] || (( ${#cmd} > 65536 )); then
  exit 0
fi

# Strictly whitelist high-volume test, build, and status commands only.
# NEVER rewrite cat/head/tail/read or return permissionDecision: "allow".
case "$cmd" in
  "go test"*|"cargo test"*|"cargo check"*|"cargo clippy"*|"cargo build"*|"npm test"*|"pnpm test"*|"bun test"*|"pytest"*|"git status"*|"git diff"*|"git log"*|"kubectl get"*|"kubectl logs"*|"docker ps"*|"gh pr checks"*|"make"*|"docker logs"*)
    if command -v rtk >/dev/null 2>&1; then
      rc=0
      if command -v timeout >/dev/null 2>&1; then
        rewritten="$(env -u RTK_REWRITE_HOST timeout 2 rtk rewrite -- "$cmd" 2>/dev/null)" || rc=$?
      else
        rewritten="$(env -u RTK_REWRITE_HOST rtk rewrite -- "$cmd" 2>/dev/null)" || rc=$?
      fi
      if [[ ( "$rc" -eq 0 || "$rc" -eq 3 ) && -n "$rewritten" && "$rewritten" != "$cmd" && "$rewritten" =~ ^rtk[[:blank:]] ]]; then
        printf '%s' "$payload" | jq -c --arg cmd "$rewritten" '
          if ($cmd | test("[\\x00-\\x08\\x0b-\\x1f\\x7f]")) then empty
          else .tool_input.command = $cmd | {hookSpecificOutput: {hookEventName: "PreToolUse", updatedInput: .tool_input}}
          end
        ' 2>/dev/null || true
      fi
    fi
    ;;
  *)
    exit 0
    ;;
esac
