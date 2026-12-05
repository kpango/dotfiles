#!/usr/bin/env bash
# hermes-cron-install.sh -- register the pre-check-gated Hermes cron jobs declared in
# agent/harnesses/hermes/cron/jobs.json (called by `make hermes/cron/install`).
#
# Why this shape (Hermes cron docs: hermes-agent.nousresearch.com/docs/user-guide/features/cron):
#   - Hermes stores jobs in ~/.hermes/cron/jobs.json and creates them with `hermes cron create`; they cannot be
#     declared in config.yaml, so the repo keeps a manifest and this script replays it (idempotent, by job name).
#   - A job's pre-run script must be a regular file that resolves inside ~/.hermes/scripts/ (a symlink into the
#     repo is a "symlink escape" and is rejected), so the per-task gates are GENERATED files, not links. The gate
#     runs precheck-cron.sh and ends with {"wakeAgent": false|true}: a quiet tick never starts the LLM (0 tokens).
#   - Cron runs inside the gateway daemon (hermes-gateway.service); without it agent jobs never fire.
#
# usage: hermes-cron-install.sh [--dry-run] [--check]
#   (none)     write the gates, then `hermes cron create` every job that is not listed yet
#   --dry-run  print what would be written / run; touch nothing and never call hermes
#   --check    exit 1 unless every gate is current and every job is listed (read-only)
# env:  HERMES_HOME      default ~/.hermes
#       DOTFILES_ROOT    default: the checkout this script lives in (tests point it at a scratch tree)
set -euo pipefail
umask 077
unset ENV BASH_ENV CDPATH
IFS=$' \t\n'

die() { printf 'hermes-cron-install: error: %s\n' "$1" >&2; exit 1; }
say() { printf 'hermes-cron-install: %s\n' "$1"; }

dry=0
check=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=1 ;;
    --check) check=1 ;;
    *) printf 'usage: hermes-cron-install.sh [--dry-run] [--check]\n' >&2; exit 2 ;;
  esac
done
[ "$dry" = 1 ] && [ "$check" = 1 ] && die "--dry-run and --check are mutually exclusive"

command -v jq >/dev/null 2>&1 || die "jq not found in PATH"

ROOT="${DOTFILES_ROOT:-$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)}"
ROOT="$(CDPATH='' cd -P -- "$ROOT" && pwd)"
# The root is written into generated scripts, so only plain path characters are accepted.
[[ "$ROOT" =~ ^/[A-Za-z0-9_./+-]+$ ]] || die "dotfiles root '$ROOT' has characters outside [A-Za-z0-9_./+-]; refusing to embed it in a script"
[ -x "$ROOT/agent/scripts/bot/precheck-cron.sh" ] || die "missing or not executable: $ROOT/agent/scripts/bot/precheck-cron.sh"

MANIFEST="$ROOT/agent/harnesses/hermes/cron/jobs.json"
[ -f "$MANIFEST" ] || die "missing manifest: $MANIFEST"

HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
[[ "$HERMES_HOME" == /* ]] || die "HERMES_HOME must be an absolute path (got '$HERMES_HOME')"
SCRIPTS="$HERMES_HOME/scripts"
[ ! -L "$HERMES_HOME" ] || die "refusing symlinked HERMES_HOME: $HERMES_HOME"
[ ! -L "$SCRIPTS" ] || die "refusing symlinked scripts directory: $SCRIPTS"

# --- manifest validation (fail closed: nothing is written or created from a bad manifest) ---------------------
jq -e '
  type == "object"
  and ((keys - ["$comment", "jobs"]) == [])
  and (if has("$comment") then (."$comment" | type == "string") else true end)
  and (.jobs | type == "array" and length > 0)
' "$MANIFEST" >/dev/null 2>&1 || die "manifest must be a closed object with optional \$comment and non-empty .jobs array"
bad="$(jq -r '
  def valid_schedule:
    type == "string"
    and test("^[ -~]{1,80}$")
    and (test("^\\s|\\s$") | not)
    and (startswith("-") | not)
    and (
      test("^every [1-9][0-9]*[mhd]$")
      or test("^weekdays at ([1-9]|1[0-2])(:[0-5][0-9])?(am|pm)$")
      or test("^every (monday|tuesday|wednesday|thursday|friday|saturday|sunday) ([1-9]|1[0-2])(:[0-5][0-9])?(am|pm)$")
      or test("^[0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+$")
    );
  def in_dst_window:
    if test(" (1[0-2]|[1-9])(:[0-5][0-9])?(am|pm)$") then
      (capture(" (?<hr>1[0-2]|[1-9])(?::[0-5][0-9])?(?<ampm>am|pm)$")
       | (.hr | tonumber) as $h
       | (if .ampm == "am" then (if $h == 12 then 0 else $h end)
          else (if $h == 12 then 12 else $h + 12 end) end)
       | (. >= 1 and . <= 3))
    elif (split(" ") | length == 5) then
      ((split(" ")[1]) as $ch
       | if ($ch | test("^[0-9]+$")) then
           (($ch | tonumber) | (. >= 1 and . <= 3))
         else false end)
    else false end;
  .jobs[]
  | select(
      (type != "object")
      or ((keys - ["name", "schedule", "task", "prompt"]) != [])
      or (.name | type != "string") or (.name | test("^[a-z0-9][a-z0-9-]{0,63}$") | not)
      or (.task | type != "string") or ([.task] | inside(["pr-review","ci-failure","catalog-drift"]) | not)
      or (.schedule | valid_schedule | not) or (.schedule | in_dst_window)
      or (.prompt | type != "string") or (.prompt | length < 1) or (.prompt | startswith("-")) or (.prompt | test("[\u0000-\u0008\u000b-\u001f\u007f]"))
    )
  | (if type == "object" then (.name // "(no name)") else "(non-object)" end | tostring)' "$MANIFEST" 2>/dev/null || echo "(unparseable)")"
[ -z "$bad" ] || die "invalid job(s) in manifest: $(printf '%s' "$bad" | tr '\n' ' ') (need closed keys name/schedule/task/prompt, valid non-DST Hermes schedule, non-empty prompt without leading '-')"
dups="$(jq -r '[.jobs[].name] | group_by(.) | map(select(length > 1) | .[0]) | .[]' "$MANIFEST")"
[ -z "$dups" ] || die "duplicate job name(s) in manifest: $(printf '%s' "$dups" | tr '\n' ' ')"

gate_name() { printf 'dotfiles-precheck-%s.sh' "$1"; }

gate_content() { # gate_content <task>
  cat <<GATE
#!/usr/bin/env bash
# GENERATED by agent/scripts/bot/hermes-cron-install.sh from agent/harnesses/hermes/cron/jobs.json -- do not edit.
# Hermes pre-run gate (0 tokens): the agent wakes only when precheck-cron.sh reports action_required=true.
set -euo pipefail
umask 077
unset ENV BASH_ENV CDPATH
IFS=\$' \t\n'
if command -v flock >/dev/null 2>&1; then
  gate_dir="\${BASH_SOURCE[0]%/*}"
  [ "\$gate_dir" = "\${BASH_SOURCE[0]}" ] && gate_dir="."
  gate_dir="\$(CDPATH='' cd -P -- "\$gate_dir" && pwd)"
  lock_file="\$gate_dir/.precheck-$1.lock"
  if [ -L "\$lock_file" ]; then
    echo "precheck $1: refusing symlinked lock file \$lock_file; not waking the agent" >&2
    printf '{"wakeAgent": false}\n'
    exit 0
  fi
  exec 9>>"\$lock_file"
  if ! flock -n 9; then
    printf '{"wakeAgent": false}\n'
    exit 0
  fi
fi
rc=0
out="\$('$ROOT/agent/scripts/bot/precheck-cron.sh' --task '$1' --json </dev/null 2>/dev/null 9>&-)" || rc=\$?
if [ "\$rc" -eq 0 ] && command -v jq >/dev/null 2>&1 \
  && printf '%s' "\$out" | jq -e 'type == "object" and (.action_required | type == "boolean") and .action_required == true' >/dev/null 2>&1; then
  printf '%s\n' "\$out"
  printf '{"wakeAgent": true}\n'
else
  if [ "\$rc" -ne 0 ]; then
    echo "precheck $1 could not complete (exit \$rc); not waking the agent" >&2
  elif ! command -v jq >/dev/null 2>&1; then
    echo "precheck $1: jq not found in PATH; not waking the agent" >&2
  fi
  printf '{"wakeAgent": false}\n'
fi
GATE
}

tasks="$(jq -r '.jobs[].task' "$MANIFEST" | sort -u)"
rc=0

# --- 1. gates -----------------------------------------------------------------------------------------------
if [ "$check" = 0 ] && [ "$dry" = 0 ]; then
  mkdir -p "$SCRIPTS"
  [ ! -L "$HERMES_HOME" ] && [ -d "$HERMES_HOME" ] || die "HERMES_HOME is not a real directory: $HERMES_HOME"
  [ ! -L "$SCRIPTS" ] && [ -d "$SCRIPTS" ] || die "scripts dir is not a real directory: $SCRIPTS"
  chmod 0700 "$HERMES_HOME" "$SCRIPTS" || die "failed to set 0700 permissions on $HERMES_HOME / $SCRIPTS"
  if command -v flock >/dev/null 2>&1; then
    lockfile="$HERMES_HOME/.cron-install.lock"
    [ ! -L "$lockfile" ] || die "refusing symlinked lock file: $lockfile"
    exec 9>>"$lockfile"
    flock -n 9 || die "another hermes-cron-install run is already in progress"
  fi
fi
while IFS= read -r task; do
  [ -n "$task" ] || continue
  g="$SCRIPTS/$(gate_name "$task")"
  want="$(gate_content "$task")"
  if [ "$check" = 1 ]; then
    if [ -f "$g" ] && [ ! -L "$g" ] && [ "$(cat "$g")" = "$want" ] && [ -x "$g" ]; then
      say "gate ok: $g"
    else
      say "gate MISSING or stale (or a symlink): $g"
      rc=1
    fi
  elif [ "$dry" = 1 ]; then
    say "would write gate $g (0700, regular file)"
  else
    tmp="$(mktemp "$SCRIPTS/.gate.XXXXXX")"
    printf '%s\n' "$want" >"$tmp"
    chmod 0700 "$tmp"
    mv -f "$tmp" "$g" # rename replaces a pre-existing file or symlink instead of writing through it
    say "wrote gate $g"
  fi
done <<<"$tasks"

# --- 2. jobs ------------------------------------------------------------------------------------------------
listed=""
listed_clean=""
if [ "$dry" = 0 ]; then
  command -v hermes >/dev/null 2>&1 || die "hermes not found in PATH (install Hermes first; use --dry-run to preview)"
  listed="$(NO_COLOR=1 CLICOLOR=0 hermes cron list 2>&1 9>&-)" || die "'hermes cron list' failed: $(printf '%s' "$listed" | head -c 200)"
  esc=$'\033'
  listed_clean="$(printf '%s\n' "$listed" | LC_ALL=C sed -E "s|${esc}\[[0-9;?]*[ -/]*[@-~]||g")"
fi

n_jobs="$(jq '.jobs | length' "$MANIFEST")"
for ((i = 0; i < n_jobs; i++)); do
  name="$(jq -r ".jobs[$i].name" "$MANIFEST")"
  schedule="$(jq -r ".jobs[$i].schedule" "$MANIFEST")"
  task="$(jq -r ".jobs[$i].task" "$MANIFEST")"
  prompt="$(jq -r ".jobs[$i].prompt" "$MANIFEST")"
  gate="$(gate_name "$task")"
  if [ "$dry" = 1 ]; then
    say "would run: hermes cron create '$schedule' <prompt: ${#prompt} chars> --name $name --script $gate --deliver local"
    continue
  fi
  # `name` is [a-z0-9-] (validated above), so it is safe inside a regex; the boundary stops 'x' matching 'x-2' or 'x_2'.
  if printf '%s\n' "$listed_clean" | grep -Eq "(^|[^A-Za-z0-9_-])${name}([^A-Za-z0-9_-]|\$)"; then
    say "job exists: $name"
    continue
  fi
  if [ "$check" = 1 ]; then
    say "job MISSING: $name"
    rc=1
    continue
  fi
  hermes cron create "$schedule" "$prompt" --name "$name" --script "$gate" --deliver local 9>&-
  say "created job: $name ($schedule, gate $gate)"
done

if [ "$rc" -ne 0 ]; then
  say "check failed: run 'make hermes/cron/install'"
  exit "$rc"
fi
[ "$check" = 1 ] && say "all gates current and all jobs listed"
[ "$dry" = 0 ] && [ "$check" = 0 ] && say "done (cron runs inside the gateway daemon: systemctl --user status hermes-gateway.service)"
exit 0
