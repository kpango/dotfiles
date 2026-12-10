#!/usr/bin/env bash
# semgrep-scan.sh — run semgrep on the given paths and print a compact, line-oriented summary.
#
# usage: semgrep-scan.sh [--config <cfg> | --config=<cfg>]... [--] <path>...
#   --config  semgrep/opengrep ruleset (repeatable; default: $SEMGREP_CONFIG, else p/security-audit;
#             registry rulesets need network, pass a local rules file/dir for offline use)
#
# exit: 0 no findings | 1 findings | 2 usage or semgrep error | 3 semgrep not installed (UNAVAILABLE)
# Exit 3 is deliberate: a missing scanner must never read as "scanned, clean".
# SEMGREP_BIN overrides the binary (tests use a fake).
set -euo pipefail

export SEMGREP_SEND_METRICS=off

usage() {
    echo "usage: semgrep-scan.sh [--config <cfg> | --config=<cfg>]... [--] <path>..." >&2
    exit 2
}

configs=()
while [ $# -gt 0 ]; do
    case "$1" in
        --config)
            [ $# -ge 2 ] || usage
            configs+=("$2")
            shift 2
            ;;
        --config=*)
            cfg_val="${1#--config=}"
            [ -n "$cfg_val" ] || usage
            configs+=("$cfg_val")
            shift
            ;;
        --)
            shift
            break
            ;;
        *)
            break
            ;;
    esac
done
[ $# -ge 1 ] || usage

if [ ${#configs[@]} -eq 0 ]; then
    configs=("${SEMGREP_CONFIG:-p/security-audit}")
fi

bin="${SEMGREP_BIN:-semgrep}"
resolved_bin="$(command -v "$bin" 2>/dev/null || true)"
if [ -z "$resolved_bin" ]; then
    echo "UNAVAILABLE: semgrep not found ($bin); this is NOT a clean result" >&2
    exit 3
fi

# Detect opengrep vs semgrep without invoking the scanner an extra time.
is_opengrep=0
bin_base="${bin##*/}"
case "$bin_base" in
    opengrep*) is_opengrep=1 ;;
    *)
        if real_bin="$(readlink -f "$resolved_bin" 2>/dev/null)"; then
            case "${real_bin##*/}" in
                opengrep*) is_opengrep=1 ;;
            esac
        fi
        ;;
esac

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
out="$tmpdir/out.json"
err="$tmpdir/err.log"

cmd=("$bin" scan)
for cfg in "${configs[@]}"; do
    cmd+=(--config "$cfg")
done
if [ "$is_opengrep" -eq 0 ]; then
    cmd+=(--metrics=off --disable-version-check)
fi
cmd+=(--quiet --json --output "$out" -- "$@")

# semgrep/opengrep exits 0 (clean) or 1 (findings, only with --error); anything else is a scan failure.
if ! "${cmd[@]}" >/dev/null 2>"$err"; then
    echo "semgrep failed:" >&2
    head -c 2000 "$err" >&2 || true
    exit 2
fi

python3 -I -B - "$out" <<'PYEOF'
import json
import re
import sys

_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]+")


def clean_field(val):
    if val is None:
        return ""
    lines = str(val).splitlines()
    first = lines[0] if lines else ""
    return _CTRL_RE.sub(" ", first).strip()


try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        data = json.load(fh)
except (OSError, ValueError) as e:
    print(f"semgrep produced unreadable output: {e}", file=sys.stderr)
    sys.exit(2)

if not isinstance(data, dict):
    print("semgrep produced non-object JSON output", file=sys.stderr)
    sys.exit(2)

errors = data.get("errors") or []
results = data.get("results") or []
paths = data.get("paths")
skipped = paths.get("skipped") if isinstance(paths, dict) else None
skipped_count = len(skipped) if isinstance(skipped, list) else 0

for r in results:
    if not isinstance(r, dict):
        continue
    extra = r.get("extra") or {}
    start = r.get("start") or {}
    sev = clean_field(extra.get("severity", "?")) or "?"
    path = clean_field(r.get("path", "?")) or "?"
    line = clean_field(start.get("line", "?")) or "?"
    check_id = clean_field(r.get("check_id", "?")) or "?"
    msg = clean_field(extra.get("message") or "")
    print(f"{sev}\t{path}:{line}\t{check_id}\t{msg}")

summary = f"semgrep: {len(results)} finding(s), {len(errors)} scan error(s)"
if skipped_count:
    summary += f", {skipped_count} skipped path(s)"
print(summary)

if errors:
    for err in errors[:10]:
        if isinstance(err, dict):
            emsg = clean_field(
                err.get("message")
                or err.get("short_msg")
                or err.get("long_msg")
                or err.get("type")
                or str(err)
            )
            epath = clean_field(err.get("path") or "")
            if epath:
                print(f"semgrep error ({epath}): {emsg}", file=sys.stderr)
            else:
                print(f"semgrep error: {emsg}", file=sys.stderr)
        else:
            print(f"semgrep error: {clean_field(err)}", file=sys.stderr)
    if len(errors) > 10:
        print(f"semgrep error: ... and {len(errors) - 10} more", file=sys.stderr)
    print("scan errors mean some files were NOT analysed", file=sys.stderr)
    sys.exit(2)
sys.exit(1 if results else 0)
PYEOF
