#!/usr/bin/env bash
# semgrep-scan.sh — run semgrep/opengrep on the given paths and print a compact, line-oriented summary.
#
# usage: semgrep-scan.sh [--config <cfg> | --config=<cfg>]... [--offline] [--allow-empty-scan] [--] <path>...
#   --config            semgrep/opengrep ruleset (repeatable; default: $SEMGREP_CONFIG, else p/security-audit;
#                       registry rulesets need network, pass a local rules file/dir for offline use)
#   --offline           reject remote/registry configs (p/*, r/*, auto, http(s)://*) and require local paths
#   --allow-empty-scan  do not fail closed (rc=2) when paths.scanned is empty / all targets skipped
#   -h, --help          print this usage and exit 0
#
# env:
#   SEMGREP_BIN               override scanner binary (tests use a fake)
#   SEMGREP_FLAVOR            force scanner flavor: opengrep | semgrep
#   SEMGREP_OFFLINE           set to 1 to enable --offline
#   SEMGREP_ALLOW_EMPTY_SCAN  set to 1 to enable --allow-empty-scan
#   SEMGREP_TIMEOUT           per-file/rule timeout seconds (default: 10)
#   SEMGREP_TIMEOUT_THRESHOLD per-file timeout threshold (default: 2)
#   SEMGREP_MAX_TARGET_BYTES  max target file size in bytes (default: 1000000)
#   SEMGREP_MAX_MEMORY        max scanner memory in MB (default: 2048)
#   SEMGREP_WALL_TIMEOUT      outer wall-clock timeout seconds (default: 300)
#
# exit: 0 no findings | 1 findings | 2 usage or semgrep/unscanned error | 3 semgrep not installed (UNAVAILABLE)
# Exit 3 is deliberate: a missing scanner must never read as "scanned, clean".
set -euo pipefail

export SEMGREP_SEND_METRICS=off
export SEMGREP_ENABLE_VERSION_CHECK=0
export DO_NOT_TRACK=1

print_usage() {
    echo "usage: semgrep-scan.sh [--config <cfg> | --config=<cfg>]... [--offline] [--allow-empty-scan] [--] <path>..."
}

usage() {
    print_usage >&2
    exit 2
}

validate_pos_int() {
    local name="$1" val="$2"
    if ! [[ "$val" =~ ^[1-9][0-9]*$ ]]; then
        echo "semgrep-scan: invalid $name='$val' (must be a positive integer)" >&2
        exit 2
    fi
}

offline=0
case "${SEMGREP_OFFLINE:-0}" in
    1) offline=1 ;;
    0|"") offline=0 ;;
    *)
        echo "semgrep-scan: invalid SEMGREP_OFFLINE='${SEMGREP_OFFLINE}' (expected 0 or 1)" >&2
        exit 2
        ;;
esac

allow_empty_scan=0
case "${SEMGREP_ALLOW_EMPTY_SCAN:-0}" in
    1) allow_empty_scan=1 ;;
    0|"") allow_empty_scan=0 ;;
    *)
        echo "semgrep-scan: invalid SEMGREP_ALLOW_EMPTY_SCAN='${SEMGREP_ALLOW_EMPTY_SCAN}' (expected 0 or 1)" >&2
        exit 2
        ;;
esac

configs=()
while [ $# -gt 0 ]; do
    case "$1" in
        -h|--help)
            print_usage
            exit 0
            ;;
        --config)
            [ $# -ge 2 ] && [ -n "$2" ] && [ "$2" != "--" ] || usage
            configs+=("$2")
            shift 2
            ;;
        --config=*)
            cfg_val="${1#--config=}"
            [ -n "$cfg_val" ] && [ "$cfg_val" != "--" ] || usage
            configs+=("$cfg_val")
            shift
            ;;
        --offline)
            offline=1
            shift
            ;;
        --allow-empty-scan)
            allow_empty_scan=1
            shift
            ;;
        --)
            shift
            break
            ;;
        -*)
            echo "semgrep-scan: unknown option '$1'" >&2
            usage
            ;;
        *)
            break
            ;;
    esac
done
[ $# -ge 1 ] || usage

semgrep_timeout="${SEMGREP_TIMEOUT:-10}"
semgrep_timeout_threshold="${SEMGREP_TIMEOUT_THRESHOLD:-2}"
semgrep_max_target_bytes="${SEMGREP_MAX_TARGET_BYTES:-1000000}"
semgrep_max_memory="${SEMGREP_MAX_MEMORY:-2048}"
semgrep_wall_timeout="${SEMGREP_WALL_TIMEOUT:-300}"

validate_pos_int "SEMGREP_TIMEOUT" "$semgrep_timeout"
validate_pos_int "SEMGREP_TIMEOUT_THRESHOLD" "$semgrep_timeout_threshold"
validate_pos_int "SEMGREP_MAX_TARGET_BYTES" "$semgrep_max_target_bytes"
validate_pos_int "SEMGREP_MAX_MEMORY" "$semgrep_max_memory"
validate_pos_int "SEMGREP_WALL_TIMEOUT" "$semgrep_wall_timeout"

if [ ${#configs[@]} -eq 0 ]; then
    configs=("${SEMGREP_CONFIG:-p/security-audit}")
fi

if [ "$offline" -eq 1 ]; then
    for cfg in "${configs[@]}"; do
        case "$cfg" in
            p/*|r/*|auto|[Hh][Tt][Tt][Pp]://*|[Hh][Tt][Tt][Pp][Ss]://*)
                echo "semgrep-scan: offline mode rejects remote/registry config '$cfg'" >&2
                exit 2
                ;;
        esac
        if [ ! -e "$cfg" ]; then
            echo "semgrep-scan: offline mode requires existing local config path: '$cfg'" >&2
            exit 2
        fi
    done
fi

bin="${SEMGREP_BIN:-semgrep}"
resolved_bin="$(command -v -- "$bin" 2>/dev/null || true)"
if [ -z "$resolved_bin" ]; then
    echo "UNAVAILABLE: semgrep not found ($bin); this is NOT a clean result" >&2
    exit 3
fi

if ! command -v python3 >/dev/null 2>&1; then
    echo "semgrep-scan: python3 not found (required to parse JSON output)" >&2
    exit 2
fi

# Detect opengrep vs semgrep without invoking the scanner an extra time.
is_opengrep=0
case "${SEMGREP_FLAVOR:-}" in
    opengrep)
        is_opengrep=1
        ;;
    semgrep)
        is_opengrep=0
        ;;
    "")
        bin_base="${bin##*/}"
        case "$bin_base" in
            *opengrep*) is_opengrep=1 ;;
            *)
                if real_bin="$(readlink -f -- "$resolved_bin" 2>/dev/null)"; then
                    case "${real_bin##*/}" in
                        *opengrep*) is_opengrep=1 ;;
                    esac
                fi
                ;;
        esac
        ;;
    *)
        echo "semgrep-scan: invalid SEMGREP_FLAVOR='${SEMGREP_FLAVOR}' (expected opengrep or semgrep)" >&2
        exit 2
        ;;
esac

tmpdir="$(mktemp -d)"
cleanup() {
    trap - EXIT INT TERM
    if [ -n "${tmpdir:-}" ]; then
        rm -rf -- "$tmpdir"
        tmpdir=""
    fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM
out="$tmpdir/out.json"
err="$tmpdir/err.log"

cmd=("$bin" scan)
for cfg in "${configs[@]}"; do
    cmd+=(--config "$cfg")
done
if [ "$is_opengrep" -eq 0 ]; then
    cmd+=(--metrics=off --disable-version-check)
fi
cmd+=(
    --timeout "$semgrep_timeout"
    --timeout-threshold "$semgrep_timeout_threshold"
    --max-target-bytes "$semgrep_max_target_bytes"
    --max-memory "$semgrep_max_memory"
    --quiet --json --output "$out" -- "$@"
)

if command -v timeout >/dev/null 2>&1; then
    run_cmd=(timeout -k 10s "$semgrep_wall_timeout" "${cmd[@]}")
else
    run_cmd=("${cmd[@]}")
fi

# semgrep/opengrep exits 0 (clean) or 1 (findings, only with --error); anything else is a scan failure.
scan_rc=0
"${run_cmd[@]}" >/dev/null 2>"$err" || scan_rc=$?
if [ "$scan_rc" -ne 0 ]; then
    if [ "$scan_rc" -eq 124 ] || [ "$scan_rc" -eq 137 ] || [ "$scan_rc" -eq 143 ]; then
        echo "semgrep timed out or killed (rc=$scan_rc):" >&2
    else
        echo "semgrep failed (rc=$scan_rc):" >&2
    fi
    if [ -s "$err" ]; then
        head -c 2000 -- "$err" | LC_ALL=C tr '\000-\010\013-\037\177-\237' '?' >&2 || true
        printf '\n' >&2
    fi
    exit 2
fi

python3 -I -B - "$out" "$allow_empty_scan" <<'PYEOF'
import json
import re
import sys

_ANSI_RE = re.compile(
    r"\x1b\[[0-?]*[ -/]*[@-~]"
    r"|\x9b[0-?]*[ -/]*[@-~]"
    r"|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"
    r"|\x9d[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)"
)
_BIDI_RE = re.compile(r"[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]+")


def clean_field(val):
    if val is None:
        return ""
    lines = str(val).splitlines()
    first = lines[0] if lines else ""
    cleaned = _ANSI_RE.sub("", first)
    cleaned = _BIDI_RE.sub("", cleaned)
    return _CTRL_RE.sub(" ", cleaned).strip()


allow_empty_scan = len(sys.argv) > 2 and sys.argv[2] == "1"

try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        data = json.load(fh)
except (OSError, ValueError) as e:
    print(f"semgrep produced unreadable output: {e}", file=sys.stderr)
    sys.exit(2)

if not isinstance(data, dict):
    print("semgrep produced non-object JSON output", file=sys.stderr)
    sys.exit(2)

raw_errors = data.get("errors")
if raw_errors is not None and not isinstance(raw_errors, list):
    print("semgrep produced invalid JSON: 'errors' must be a list", file=sys.stderr)
    sys.exit(2)
errors = raw_errors or []

raw_results = data.get("results")
if raw_results is not None and not isinstance(raw_results, list):
    print("semgrep produced invalid JSON: 'results' must be a list", file=sys.stderr)
    sys.exit(2)
results = raw_results or []

paths = data.get("paths")
if paths is not None and not isinstance(paths, dict):
    print("semgrep produced invalid JSON: 'paths' must be an object", file=sys.stderr)
    sys.exit(2)

skipped_count = 0
scanned = []
has_scanned_key = False
if isinstance(paths, dict):
    raw_skipped = paths.get("skipped")
    if raw_skipped is not None and not isinstance(raw_skipped, list):
        print("semgrep produced invalid JSON: 'paths.skipped' must be a list", file=sys.stderr)
        sys.exit(2)
    skipped_count = len(raw_skipped) if raw_skipped is not None else 0
    if "scanned" in paths:
        raw_scanned = paths["scanned"]
        if not isinstance(raw_scanned, list):
            print("semgrep produced invalid JSON: 'paths.scanned' must be a list", file=sys.stderr)
            sys.exit(2)
        scanned = raw_scanned
        has_scanned_key = True

for r in results:
    if not isinstance(r, dict):
        continue
    raw_extra = r.get("extra")
    extra = raw_extra if isinstance(raw_extra, dict) else {}
    raw_start = r.get("start")
    start = raw_start if isinstance(raw_start, dict) else {}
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

unscanned = isinstance(paths, dict) and (
    (has_scanned_key and len(scanned) == 0)
    or (skipped_count > 0 and not scanned)
)
if unscanned and not allow_empty_scan:
    print(
        f"UNSCANNED: 0 paths scanned ({skipped_count} skipped); "
        "pass --allow-empty-scan or SEMGREP_ALLOW_EMPTY_SCAN=1 to override",
        file=sys.stderr,
    )

if errors or (unscanned and not allow_empty_scan):
    sys.exit(2)
sys.exit(1 if results else 0)
PYEOF
