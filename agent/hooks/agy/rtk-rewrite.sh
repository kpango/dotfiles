#!/usr/bin/env bash
# Antigravity PreToolUse RTK Command Rewriter
set -euo pipefail

if [[ "${RTK_DISABLED:-}" == "1" ]]; then
    printf '{"decision":"allow"}\n'
    exit 0
fi

# Bounded stdin read (64 KiB cap + 1 sentinel byte)
payload="$(head -c 65537 2>/dev/null || true)"
if [[ -z "${payload//[[:space:]]/}" ]]; then
    printf '{"decision":"allow"}\n'
    exit 0
fi

payload_bytes=$(LC_ALL=C printf '%s' "$payload" | wc -c)
if (( payload_bytes > 65536 )); then
    printf '{"decision":"allow"}\n'
    exit 0
fi

if ! command -v jq >/dev/null 2>&1; then
    printf '{"decision":"allow"}\n'
    exit 0
fi

# Extract schema type, tool_name (when present), arg key, and command in a single jq invocation
parsed="$(printf '%s' "$payload" | jq -r '
  if (.toolCall | type) == "object" then
    (.toolCall.name // "") as $tn |
    if ($tn | type) != "string" then
      "AGY\u001fINVALID\u001f\u001f"
    elif ($tn != "" and ($tn != "run_command" and $tn != "bash" and $tn != "run_shell_command")) then
      "AGY\u001fSKIP\u001f\u001f"
    elif (.toolCall.args | type) == "object" then
      if (.toolCall.args.CommandLine | type) == "string" and .toolCall.args.CommandLine != "" then
        "AGY\u001fOK\u001fCommandLine\u001f" + .toolCall.args.CommandLine
      elif (.toolCall.args.command | type) == "string" and .toolCall.args.command != "" then
        "AGY\u001fOK\u001fcommand\u001f" + .toolCall.args.command
      else
        "AGY\u001fSKIP\u001f\u001f"
      end
    else
      "AGY\u001fSKIP\u001f\u001f"
    end
  elif type == "object" then
    "CLAUDE\u001fOK\u001fcommand\u001f" + ((.tool_input.command // .command // "") | if type == "string" then . else "" end)
  else
    "AGY\u001fSKIP\u001f\u001f"
  end
' 2>/dev/null || true)"

if [[ -z "$parsed" ]]; then
    printf '{"decision":"allow"}\n'
    exit 0
fi

IFS=$'\x1f' read -r schema status arg_key cmd <<< "$parsed"
# Preserve multi-line commands (IFS read stops at first newline)
rest="${parsed#*"$schema"$'\x1f'"$status"$'\x1f'"$arg_key"$'\x1f'}"
cmd="$rest"

if [[ "$status" != "OK" || -z "$cmd" ]]; then
    if [[ "$schema" != "CLAUDE" ]]; then
        printf '{"decision":"allow"}\n'
    fi
    exit 0
fi

cmd_bytes=$(LC_ALL=C printf '%s' "$cmd" | wc -c)
if (( cmd_bytes > 65536 )); then
    if [[ "$schema" != "CLAUDE" ]]; then
        printf '{"decision":"allow"}\n'
    fi
    exit 0
fi

emit_allow() {
    if [[ "$schema" != "CLAUDE" ]]; then
        printf '{"decision":"allow"}\n'
    fi
    exit 0
}

# Strictly whitelist high-volume test, build, and status commands only.
# NEVER rewrite cat/head/tail/read or return permissionDecision: "allow".
case "$cmd" in
    "go test"*|"cargo test"*|"cargo check"*|"cargo clippy"*|"cargo build"*|"npm test"*|"pnpm test"*|"bun test"*|"pytest"*|"git status"*|"git diff"*|"git log"*|"kubectl get"*|"kubectl logs"*|"docker ps"*|"gh pr checks"*|"make"*|"docker logs"*)
        if command -v rtk >/dev/null 2>&1; then
            rtk_rc=0
            if command -v timeout >/dev/null 2>&1; then
                rewritten="$(env -u RTK_REWRITE_HOST timeout 2 rtk rewrite -- "$cmd" 2>/dev/null)" || rtk_rc=$?
            else
                rewritten="$(env -u RTK_REWRITE_HOST rtk rewrite -- "$cmd" 2>/dev/null)" || rtk_rc=$?
            fi

            if [[ "$rtk_rc" -eq 2 ]]; then
                if [[ -n "${rewritten//[[:space:]]/}" ]]; then
                    jq -cn --arg r "$rewritten" '{"decision":"deny","reason":("RTK deny: " + ($r | gsub("[\\x00-\\x1f\\x7f]"; " ") | .[0:500]))}'
                    exit 0
                fi
                emit_allow
            elif [[ "$rtk_rc" -eq 0 || "$rtk_rc" -eq 3 ]]; then
                if [[ -n "$rewritten" && "$rewritten" != "$cmd" && "$rewritten" =~ ^rtk[[:space:]] ]]; then
                    if [[ "$schema" == "AGY" ]]; then
                        out="$(jq -cn --arg k "$arg_key" --arg cmd "$rewritten" 'if ($cmd | test("[\\x00-\\x08\\x0b-\\x1f\\x7f]")) then empty else {"decision":"allow","overwrite":{($k):$cmd}} end' 2>/dev/null || true)"
                    else
                        out="$(jq -n --arg cmd "$rewritten" 'if ($cmd | test("[\\x00-\\x08\\x0b-\\x1f\\x7f]")) then empty else {hookSpecificOutput:{hookEventName:"PreToolUse",updatedInput:{command:$cmd}}} end' 2>/dev/null || true)"
                    fi
                    if [[ -n "$out" ]]; then
                        printf '%s\n' "$out"
                        exit 0
                    fi
                fi
            fi
        fi
        ;;
esac

emit_allow
