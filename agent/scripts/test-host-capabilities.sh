#!/usr/bin/env bash
# Pi ホスト (@earendil-works/pi-coding-agent) および自己ホスト型拡張の能力表明を検証する。
#
# 契約:
# - Phase 0 (リポジトリ内オフライン不変条件: 自己ホスト拡張 5 件 / settings.json pin /
#   session-hub・guard-hub 購読 / 死んだ Pi イベント購読ゼロ / RLM / ObservationPack) は
#   ホスト有無に関わらず常時実行し、違反があれば即 exit 1。
# - Phase 1 (ホスト dist/core/extensions/types.d.ts のシンボル検証) はホスト未導入時
#   (PI_HOME=/nonexistent 等) に SKIP を出力する:
#     - FAILS > 0                          -> exit 1
#     - SKIPS > 0 && --strict / HARNESS_STRICT=1 -> exit 1
#     - SKIPS > 0 && --strict-skip / HARNESS_EXIT_77_ON_SKIP=1 -> exit 77
#     - SKIPS > 0 (既定; verify.sh 互換)    -> exit 0
#     - 全件 PASS                          -> exit 0
#
# usage: agent/scripts/test-host-capabilities.sh [--strict] [--strict-skip] [-h|--help]
# env:   PI_HOME=<host package dir | install root>
#        HARNESS_STRICT=1           treat SKIP as FAIL (exit 1)
#        HARNESS_EXIT_77_ON_SKIP=1  exit 77 when Phase 1 is skipped (and Phase 0 passes)
set -euo pipefail

usage() {
    cat <<'USAGE'
usage: agent/scripts/test-host-capabilities.sh [options]
  --strict         Treat any SKIP as FAIL (exit 1); same as HARNESS_STRICT=1
  --strict-skip    Exit 77 when host checks are skipped; same as HARNESS_EXIT_77_ON_SKIP=1
  -h, --help       Show this help and exit 0
USAGE
}

STRICT=0
EXIT_77_ON_SKIP=0
[[ "${HARNESS_STRICT:-0}" == "1" ]] && STRICT=1
[[ "${HARNESS_EXIT_77_ON_SKIP:-0}" == "1" ]] && EXIT_77_ON_SKIP=1

while [[ $# -gt 0 ]]; do
    case "$1" in
        --strict)
            STRICT=1
            shift
            ;;
        --strict-skip)
            EXIT_77_ON_SKIP=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "error: unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

SCRIPT_DIR="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -P "$SCRIPT_DIR/../.." && pwd)"
PI_SETTINGS="$ROOT/agent/harnesses/pi/settings.json"
EXT_DIR="$ROOT/agent/harnesses/pi/extensions"
EXT_LIB="$EXT_DIR/lib"

PASSES=0
FAILS=0
SKIPS=0

pass() { printf 'PASS: %s\n' "$1"; PASSES=$((PASSES + 1)); }
skip() { printf 'SKIP: %s\n' "$1"; SKIPS=$((SKIPS + 1)); }
fail() { printf 'FAIL: %s\n' "$1"; FAILS=$((FAILS + 1)); }

is_pkg_dir() { [[ -f "$1/dist/core/extensions/types.d.ts" ]]; }

resolve_host_dir() {
    local cand="" dir="" real="" npm_root=""

    if [[ -n "${PI_HOME:-}" ]]; then
        if is_pkg_dir "$PI_HOME"; then
            printf '%s' "$PI_HOME"
        elif is_pkg_dir "$PI_HOME/node_modules/@earendil-works/pi-coding-agent"; then
            printf '%s' "$PI_HOME/node_modules/@earendil-works/pi-coding-agent"
        fi
        return 0
    fi

    if command -v pi >/dev/null 2>&1; then
        real="$(readlink -f "$(command -v pi)" 2>/dev/null || true)"
        if [[ -n "$real" && -e "$real" ]]; then
            dir="$(dirname "$real")"
            while [[ -n "$dir" && "$dir" != "/" ]]; do
                if [[ "$(basename "$dir")" == "pi-coding-agent" \
                    && "$(basename "$(dirname "$dir")")" == "@earendil-works" ]] && is_pkg_dir "$dir"; then
                    printf '%s' "$dir"
                    return 0
                fi
                dir="$(dirname "$dir")"
            done
        fi
    fi

    for cand in \
        "$HOME/.bun/install/global/node_modules/@earendil-works/pi-coding-agent" \
        "${BUN_INSTALL:+$BUN_INSTALL/install/global/node_modules/@earendil-works/pi-coding-agent}" \
        "/usr/local/install/global/node_modules/@earendil-works/pi-coding-agent" \
        "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent"; do
        [[ -n "$cand" ]] || continue
        if is_pkg_dir "$cand"; then
            printf '%s' "$cand"
            return 0
        fi
    done

    if command -v npm >/dev/null 2>&1; then
        npm_root="$(npm root -g 2>/dev/null || true)"
        if [[ -n "$npm_root" ]] && is_pkg_dir "$npm_root/@earendil-works/pi-coding-agent"; then
            printf '%s' "$npm_root/@earendil-works/pi-coding-agent"
            return 0
        fi
    fi

    return 0
}

detect_runtime_context() {
    local tags=() virt="" joined="" t=""
    if [[ -n "${CI:-}" && "${CI}" != "0" && "${CI}" != "false" ]]; then
        tags+=("CI=${CI}")
    fi
    if [[ -f "/.dockerenv" ]]; then
        tags+=("docker:/.dockerenv")
    fi
    if [[ -f "/run/.containerenv" ]]; then
        tags+=("podman:/run/.containerenv")
    fi
    if [[ -r "/run/systemd/container" ]]; then
        virt="$(tr -d '\r\n' < /run/systemd/container 2>/dev/null || true)"
        [[ -n "$virt" ]] && tags+=("systemd-container:${virt}")
    fi
    if command -v systemd-detect-virt >/dev/null 2>&1; then
        if virt="$(systemd-detect-virt --container 2>/dev/null)" && [[ -n "$virt" && "$virt" != "none" ]]; then
            tags+=("virt:${virt}")
        fi
    fi
    if (( ${#tags[@]} == 0 )); then
        printf '%s' "host (no container/CI markers)"
        return 0
    fi
    for t in "${tags[@]}"; do
        joined="${joined:+${joined}, }${t}"
    done
    printf 'container/CI (%s)' "$joined"
}

HOST_DIR="$(resolve_host_dir)"
RUNTIME_CTX="$(detect_runtime_context)"

display_path() {
    local file="$1"
    if [[ -n "${HOST_DIR:-}" && "$file" == "$HOST_DIR"/* ]]; then
        printf '%s' "host:${file#"$HOST_DIR"/}"
    elif [[ "$file" == "$ROOT"/* ]]; then
        printf '%s' "${file#"$ROOT"/}"
    else
        printf '%s' "$file"
    fi
}

# Match \b<sym>\b in TypeScript source/declarations while excluding // and /* ... */ comments.
evidence_ts_symbol() {
    local file="$1" sym="$2" hit=""
    [[ -f "$file" ]] || return 0
    if command -v python3 >/dev/null 2>&1; then
        hit="$(python3 -I -B - "$file" "$sym" <<'PYEOF'
import re
import sys

path, sym = sys.argv[1], sys.argv[2]
with open(path, encoding="utf-8", errors="replace") as fh:
    src = fh.read()

token_re = re.compile(r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|`(?:\\.|[^`\\])*`|/\*.*?\*/|//[^\n]*', re.S)


def strip_comment(match):
    tok = match.group(0)
    if tok.startswith("/*"):
        return "\n" * tok.count("\n")
    if tok.startswith("//"):
        return ""
    return tok


cleaned = token_re.sub(strip_comment, src)
pat = re.compile(r"\b" + re.escape(sym) + r"\b")
orig_lines = src.splitlines()
for lineno, code_line in enumerate(cleaned.splitlines(), 1):
    if pat.search(code_line):
        raw = orig_lines[lineno - 1] if lineno <= len(orig_lines) else code_line
        print(f"{lineno}:{raw}")
        break
PYEOF
)"
    else
        hit="$(grep -nE -- "(^|[^[:alnum:]_])${sym}([^[:alnum:]_]|$)" "$file" 2>/dev/null | grep -vE '^[0-9]+:[[:space:]]*(//|/\*|\*)' | head -n 1 || true)"
    fi
    [[ -n "$hit" ]] || return 0
    printf '%s:%s' "$(display_path "$file")" "$hit"
}

# Match pi.on("<event>" | '<event>') across one or more TS files while excluding // and /* ... */ comments.
# Prints "<display_path>:<lineno>:<line>" for the first hit, or empty output if none.
find_ts_pi_on() {
    local event="$1"
    shift
    local hit="" f=""
    (( $# > 0 )) || return 0
    if command -v python3 >/dev/null 2>&1; then
        hit="$(python3 -I -B - "$event" "$@" <<'PYEOF'
import re
import sys

event = sys.argv[1]
paths = sys.argv[2:]
token_re = re.compile(r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|`(?:\\.|[^`\\])*`|/\*.*?\*/|//[^\n]*', re.S)
pat = re.compile(r"\bpi\s*\.\s*on\s*\(\s*['\"]" + re.escape(event) + r"['\"]")


def strip_comment(match):
    tok = match.group(0)
    if tok.startswith("/*"):
        return "\n" * tok.count("\n")
    if tok.startswith("//"):
        return ""
    return tok


for path in paths:
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            src = fh.read()
    except OSError:
        continue
    cleaned = token_re.sub(strip_comment, src)
    orig_lines = src.splitlines()
    for lineno, code_line in enumerate(cleaned.splitlines(), 1):
        if pat.search(code_line):
            raw = orig_lines[lineno - 1] if lineno <= len(orig_lines) else code_line
            print(f"{path}\t{lineno}:{raw}")
            sys.exit(0)
PYEOF
)"
        if [[ -n "$hit" ]]; then
            local hit_file="${hit%%$'\t'*}"
            local hit_rest="${hit#*$'\t'}"
            printf '%s:%s' "$(display_path "$hit_file")" "$hit_rest"
        fi
    else
        for f in "$@"; do
            [[ -f "$f" ]] || continue
            hit="$(grep -nE -- "pi\.on\([[:space:]]*['\"]${event}['\"]" "$f" 2>/dev/null | grep -vE '^[0-9]+:[[:space:]]*(//|/\*|\*)' | head -n 1 || true)"
            if [[ -n "$hit" ]]; then
                printf '%s:%s' "$(display_path "$f")" "$hit"
                return 0
            fi
        done
    fi
    return 0
}

check_bridge_pin() {
    local file="$1"
    [[ -f "$file" ]] || return 0
    if command -v python3 >/dev/null 2>&1; then
        python3 -I -B - "$file" <<'PYEOF'
import json
import re
import sys

pat = re.compile(r"^npm:@estebanforge/pi-antigravity-bridge@[0-9]+\.[0-9]+\.[0-9]+$")
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        data = json.load(fh)
except Exception:
    sys.exit(0)
pkgs = data.get("packages")
if isinstance(pkgs, list):
    for item in pkgs:
        if isinstance(item, str) and pat.match(item):
            print(item)
            break
PYEOF
    else
        grep -oE '"npm:@estebanforge/pi-antigravity-bridge@[0-9]+\.[0-9]+\.[0-9]+"' "$file" 2>/dev/null \
            | head -n 1 | tr -d '"' || true
    fi
}

echo "=== Host Capability Conformance (Pi) ==="
if [[ -n "$HOST_DIR" ]]; then
    echo "host: $HOST_DIR"
else
    echo "host: absent ($RUNTIME_CTX)"
fi
echo

# ---------------------------------------------------------------------------
# Phase 0: Always-on offline repo invariants (independent of host package)
# ---------------------------------------------------------------------------
echo "[ Phase 0: Repo-Local Extension & Event Subscriptions ]"
checkpoint="$EXT_DIR/session-hub.ts"
cp_ev="$(find_ts_pi_on 'session_before_fork' "$checkpoint")"
if [[ -n "$cp_ev" ]]; then
    pass "session-hub.ts registers session_before_fork [$cp_ev]"
else
    fail "session-hub.ts does not register session_before_fork"
fi

stop_v="$EXT_DIR/guard-hub.ts"
sv_ev="$(find_ts_pi_on 'agent_before_settle' "$stop_v")"
if [[ -n "$sv_ev" ]]; then
    pass "guard-hub.ts registers agent_before_settle [$sv_ev]"
else
    fail "guard-hub.ts does not register agent_before_settle"
fi

ts_scan_files=()
for dir in "$EXT_DIR" "$ROOT/agent/hooks/pi"; do
    [[ -d "$dir" ]] || continue
    while IFS= read -r -d '' f; do
        ts_scan_files+=("$f")
    done < <(find "$dir" -maxdepth 2 -type f -name '*.ts' -print0 2>/dev/null | sort -z)
done

for dead_ev in session_stop session_before_branch; do
    dead_hits=""
    if (( ${#ts_scan_files[@]} > 0 )); then
        dead_hits="$(find_ts_pi_on "$dead_ev" "${ts_scan_files[@]}")"
    fi
    if [[ -n "$dead_hits" ]]; then
        fail "handler subscribes to dead Pi event $dead_ev [$dead_hits]"
    else
        pass "zero dead Pi subscriptions for $dead_ev"
    fi
done
echo

echo "[ Self-Hosted Local Extensions & Settings ]"
for ext in hashline-edit.ts lsp-client.ts dap-client.ts ttsr-guard.ts model-roles.ts; do
    if [[ -f "$EXT_DIR/$ext" ]]; then
        pass "self-hosted extension present: $ext"
    else
        fail "self-hosted extension missing: $EXT_DIR/$ext"
    fi
done

bridge_pin="$(check_bridge_pin "$PI_SETTINGS")"
if [[ -n "$bridge_pin" ]]; then
    pass "settings.json pins $bridge_pin"
else
    fail "settings.json missing semver-pinned npm:@estebanforge/pi-antigravity-bridge@X.Y.Z"
fi
echo

echo "[ RLM ]"
repl_core="$EXT_LIB/repl-context-core.ts"
if [[ -f "$repl_core" ]] && grep -qE 'RLM_ENV_PASSTHROUGH.*RLM_BACKEND|RLM_BACKEND"' "$repl_core"; then
    pass "repl core passes RLM_BACKEND through"
else
    fail "repl core missing or does not pass RLM_BACKEND"
fi

cfg_files=()
if command -v git >/dev/null 2>&1 && git -C "$ROOT" rev-parse --git-dir >/dev/null 2>&1; then
    while IFS= read -r -d '' rel; do
        case "$rel" in
            .claude/*|.trail/*|node_modules/*) continue ;;
        esac
        cfg_files+=("$rel")
    done < <(git -C "$ROOT" ls-files -z -co --exclude-standard -- \
        '*.yml' '*.yaml' '*.json' '*.toml' '*.sh' '*.bash' '*.zsh' '*.conf' \
        '*.env' '*.service' '*.mk' 'Makefile' 2>/dev/null | sort -z)
else
    while IFS= read -r -d '' rel; do
        rel="${rel#./}"
        cfg_files+=("$rel")
    done < <(cd "$ROOT" && find . -type f \
        \( -name '*.yml' -o -name '*.yaml' -o -name '*.json' -o -name '*.toml' \
        -o -name '*.sh' -o -name '*.bash' -o -name '*.zsh' -o -name '*.conf' \
        -o -name '*.env' -o -name '*.service' -o -name '*.mk' -o -name 'Makefile' \) \
        -not -path './.git/*' -not -path './.trail/*' -not -path './.claude/*' \
        -not -path './node_modules/*' -print0 2>/dev/null | sort -z)
fi

rlm_cfg_hits=""
scanned=0
if (( ${#cfg_files[@]} > 0 )); then
    for rel in "${cfg_files[@]}"; do
        [[ -n "$rel" ]] || continue
        case "$rel" in
            test-*.sh | */test-*.sh) continue ;;
        esac
        [[ -f "$ROOT/$rel" ]] || continue
        scanned=$((scanned + 1))
        hit="$(grep -nE -- 'RLM_BACKEND[[:space:]]*[:=]' "$ROOT/$rel" 2>/dev/null | head -n 1 || true)"
        if [[ -n "$hit" ]]; then
            rlm_cfg_hits="$rel:$hit"
            break
        fi
    done
fi
if [[ -n "$rlm_cfg_hits" ]]; then
    fail "repo/shell config assigns RLM_BACKEND (unexpected): $rlm_cfg_hits"
else
    pass "no repo/shell config assigns RLM_BACKEND ($scanned config/shell files scanned, test fixtures excluded)"
fi

repl_ext="$EXT_DIR/context-hub.ts"
if [[ -f "$repl_ext" ]] && grep -qE 'RLM_BACKEND.*\?\? "stub"' "$repl_ext"; then
    pass "repl_query defaults to the offline stub backend"
else
    fail "repl_query missing offline default backend"
fi
echo

echo "[ ObservationPack ]"
sol_pi_core="$EXT_LIB/sol-pi-core.ts"
if [[ -f "$sol_pi_core" ]] && grep -qE 'minBytesThreshold: *10240' "$sol_pi_core"; then
    pass "observation pack threshold is 10240 bytes"
else
    fail "observation pack threshold is not 10240 bytes"
fi
if [[ -f "$sol_pi_core" ]] && grep -qE 'path\.join\(sessionDir, *"sol-pi", *"observations"\)' "$sol_pi_core"; then
    pass "archive path has a session-dir branch"
else
    fail "archive path is not resolved under the session dir"
fi
echo

# ---------------------------------------------------------------------------
# Phase 1: Host package ExtensionAPI types.d.ts conformance
# ---------------------------------------------------------------------------
echo "[ Phase 1: Pi 1.7.0 ExtensionAPI Types ]"
if [[ -z "$HOST_DIR" ]]; then
    printf 'Host package (@earendil-works/pi-coding-agent) not found'
    [[ -n "${PI_HOME:-}" ]] && printf ' at PI_HOME=%s' "$PI_HOME"
    printf ' (context: %s); skipping Phase 1 host symbol checks.\n' "$RUNTIME_CTX"
    skip "Pi extension types (session_before_fork, agent_before_settle, agent_settled, registerVirtualModel) (host absent; $RUNTIME_CTX)"
else
    EXT_TYPES="$HOST_DIR/dist/core/extensions/types.d.ts"
    for sym in session_before_fork agent_before_settle agent_settled registerVirtualModel; do
        ev="$(evidence_ts_symbol "$EXT_TYPES" "$sym")"
        if [[ -n "$ev" ]]; then
            pass "ExtensionAPI declares $sym [$ev]"
        else
            fail "ExtensionAPI missing $sym ($(display_path "$EXT_TYPES"))"
        fi
    done
fi
echo

printf -- '---\npass=%d fail=%d skip=%d\n' "$PASSES" "$FAILS" "$SKIPS"
if [[ "$FAILS" -gt 0 ]]; then
    echo "RESULT: FAIL"
    exit 1
fi
if [[ "$SKIPS" -gt 0 ]]; then
    if [[ "$STRICT" -eq 1 ]]; then
        echo "RESULT: FAIL (strict: skips treated as failures)"
        exit 1
    fi
    echo "RESULT: SKIP"
    if [[ "$EXIT_77_ON_SKIP" -eq 1 ]]; then
        exit 77
    fi
    exit 0
fi
echo "RESULT: PASS"
exit 0
