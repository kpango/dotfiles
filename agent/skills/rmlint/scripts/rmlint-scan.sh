#!/usr/bin/env bash
# rmlint-scan.sh <dir>...  — NON-DESTRUCTIVE scan. Never deletes, never runs the generated rmlint.sh.
# Output: ${XDG_STATE_HOME:-~/.local/state}/rmlint/<UTC timestamp>/{rmlint.json,rmlint.sh,summary.txt}; `latest` symlink points at the newest run.
set -euo pipefail

command -v rmlint >/dev/null || { echo "rmlint not found (workstation-packages.nix provides it)" >&2; exit 127; }

dirs=("$@")
[ ${#dirs[@]} -gt 0 ] || dirs=("$HOME")

resolved=()
for d in "${dirs[@]}"; do
  [ -d "$d" ] || { echo "not a directory: $d" >&2; exit 2; }
  r=$(realpath -e -- "$d")
  case "$r" in
    / | /nix | /nix/store | /proc | /sys | /dev | /run | /boot | /etc | /usr | /bin | /sbin | /lib | /var)
      echo "refusing to scan system path: $r (pass a user data directory)" >&2; exit 2 ;;
  esac
  resolved+=("$r")
done

state="${XDG_STATE_HOME:-$HOME/.local/state}/rmlint"
out="$state/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$out"

# duplicates (df), empty dirs (ed), empty files (ef), broken symlinks (bl).
# -F: do not follow symlinks, -x: stay on one filesystem. Hidden dirs (.git, caches) are skipped by default.
nice -n 19 ionice -c3 rmlint -T df,ed,ef,bl -F -x -S a \
  -o json:"$out/rmlint.json" -o sh:"$out/rmlint.sh" -o summary:"$out/summary.txt" \
  "${resolved[@]}" >"$out/run.log" 2>&1 || true

ln -sfn "$out" "$state/latest"
cat "$out/summary.txt" 2>/dev/null || cat "$out/run.log"
echo "report: $out"
