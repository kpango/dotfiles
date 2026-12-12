#!/usr/bin/env bash
# agent/settings-common.json に登録した「claude/agyのsettings.jsonで値まで一致するキー」および
# 現在選択中のmodel_profileが、各ツールの実settings.jsonと一致しているかを検証する(drift検出)。
# settings.json自体は各ツールの実ファイルが正典であり、本スクリプトは実リポジトリ側の書き換えを
# 一切行わない(後半の apply-settings-common.sh 動作検証は全て mktemp -d の隔離フィクスチャで実施)。
#
# usage: agent/scripts/test-settings-common.sh
# exit: 0 = 全entry一致 + 全フィクスチャテストPASS, 1 = 1件以上FAIL
set -uo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMMON="$ROOT/agent/settings-common.json"
APPLY_SCRIPT="$ROOT/agent/scripts/apply-settings-common.sh"

if [ ! -f "$COMMON" ]; then
    echo "FAIL: $COMMON not found" >&2
    exit 1
fi

# 1. Single-pass strict JSON & drift check on live repository files (read-only)
python3 -I -B - "$ROOT" "$COMMON" <<'PY'
import errno
import json
import os
import stat
import sys
from pathlib import Path

root = Path(sys.argv[1])
common_path = Path(sys.argv[2])
_MISSING = object()


def strict_json_loads(data: bytes, location: str):
    text = data.decode("utf-8")

    def reject_duplicate_keys(pairs):
        obj = {}
        for key, value in pairs:
            if key in obj:
                raise ValueError(f"duplicate JSON key {key!r} in {location}")
            obj[key] = value
        return obj

    def reject_constant(token):
        raise ValueError(f"non-standard JSON constant {token!r} in {location}")

    return json.loads(
        text,
        object_pairs_hook=reject_duplicate_keys,
        parse_constant=reject_constant,
    )


def exact_json_equal(left, right) -> bool:
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        if left.keys() != right.keys():
            return False
        return all(exact_json_equal(left[k], right[k]) for k in left)
    if isinstance(left, list):
        return len(left) == len(right) and all(
            exact_json_equal(a, b) for a, b in zip(left, right)
        )
    return left == right


def open_dir_below_root(base: Path, directory: Path) -> int:
    try:
        parts = directory.relative_to(base).parts
    except ValueError:
        raise ValueError(f"path outside repository root: {directory}") from None
    dir_fd = os.open(base, os.O_RDONLY | os.O_DIRECTORY)
    cur = base
    try:
        for part in parts:
            cur = cur / part
            try:
                next_fd = os.open(
                    part,
                    os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                    dir_fd=dir_fd,
                )
            except OSError as exc:
                if exc.errno == errno.ELOOP:
                    raise ValueError(f"refusing symlink at {cur}") from None
                raise ValueError(f"invalid directory {cur}: {exc.strerror}") from None
            os.close(dir_fd)
            dir_fd = next_fd
        return dir_fd
    except BaseException:
        os.close(dir_fd)
        raise


def read_regular_json(base: Path, path: Path):
    dir_fd = open_dir_below_root(base, path.parent)
    fd = -1
    try:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"not a regular file: {path}")
        if st.st_nlink != 1:
            raise ValueError(f"refusing hardlinked file ({st.st_nlink} links): {path}")
        with os.fdopen(fd, "rb") as stream:
            fd = -1
            data = stream.read()
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise ValueError(f"refusing symlink at {path}") from None
        raise ValueError(f"cannot open {path}: {exc.strerror}") from None
    finally:
        if fd >= 0:
            os.close(fd)
        os.close(dir_fd)
    parsed = strict_json_loads(data, str(path))
    if not isinstance(parsed, dict):
        raise ValueError(f"expected JSON object in {path}")
    return parsed


def parse_json_pointer(pointer: str) -> list[str]:
    if not isinstance(pointer, str) or not pointer.startswith("/"):
        raise ValueError(f"invalid JSON pointer: {pointer!r}")
    return [part.replace("~1", "/").replace("~0", "~") for part in pointer[1:].split("/")]


def get_by_tokens(doc: dict, tokens: list[str]):
    cur = doc
    for tok in tokens:
        if not isinstance(cur, dict) or tok not in cur:
            return _MISSING
        cur = cur[tok]
    return cur


try:
    common = read_regular_json(root, common_path)
    shared_values = common["shared_values"]
    current_name = common["model_profiles"]["current"]
    active_profile = common["model_profiles"]["profiles"][current_name]
except Exception as exc:
    print(f"FAIL: settings-common.json のパースに失敗: {exc}", file=sys.stderr)
    sys.exit(1)

checks = []
target_names = set()
for key, entry in shared_values.items():
    for target in entry["targets"]:
        target_names.add(target)
        checks.append((f"{key}/{target}", target, entry["json_pointer"], entry["value"]))

for tool in ("claude", "agy"):
    entry = active_profile.get(tool)
    if not entry:
        continue
    target_names.add(tool)
    checks.append((f"model_profile/{tool}", tool, entry["json_pointer"], entry["value"]))

loaded_targets = {}
target_errors = {}
for target in sorted(target_names):
    tpath = root / "agent" / "harnesses" / target / "settings.json"
    try:
        loaded_targets[target] = (tpath, read_regular_json(root, tpath))
    except Exception as exc:
        target_errors[target] = (tpath, str(exc))

fail = 0
for label, target, pointer, expected in checks:
    if target in target_errors:
        tpath, err = target_errors[target]
        print(f"FAIL: {label}: {tpath} の読み込みに失敗({err})", file=sys.stderr)
        fail += 1
        continue
    tpath, doc = loaded_targets[target]
    tokens = parse_json_pointer(pointer)
    cur = get_by_tokens(doc, tokens)
    if cur is _MISSING:
        print(f"FAIL: {label}: {tpath} に {pointer} が存在しない", file=sys.stderr)
        fail += 1
        continue
    if not exact_json_equal(cur, expected):
        print(f"FAIL: {label}: {tpath} の {pointer} が agent/settings-common.json と乖離している", file=sys.stderr)
        print(f"  expected: {json.dumps(expected, ensure_ascii=False, sort_keys=True)}", file=sys.stderr)
        print(f"  actual:   {json.dumps(cur, ensure_ascii=False, sort_keys=True)}", file=sys.stderr)
        fail += 1
        continue
    print(f"PASS: {label} ({tpath}{pointer})")

if fail > 0:
    print(f"test-settings-common: {fail} 件のdriftあり(agent/settings-common.jsonとの不一致)", file=sys.stderr)
    sys.exit(1)
PY
py_status=$?
if [ "$py_status" -ne 0 ]; then
    exit 1
fi

# 2. Isolated mktemp -d fixture tests for apply-settings-common.sh (never touch live $ROOT)
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fixture_fail=0
assert_ok() {
    local desc="$1" cond="$2"
    if [ "$cond" -eq 0 ]; then
        echo "PASS: [fixture] $desc"
    else
        echo "FAIL: [fixture] $desc" >&2
        fixture_fail=$((fixture_fail + 1))
    fi
}

mode_of() {
    stat -c %a -- "$1" 2>/dev/null || stat -f %Lp -- "$1"
}

inode_mtime_of() {
    stat -c '%i:%Y.%N' -- "$1" 2>/dev/null || stat -f '%i:%m' -- "$1"
}

assert_no_stray_tmp() {
    local dir="$1" label="$2"
    local stray
    stray="$(find "$dir" -name '.tmp*' -print)"
    assert_ok "$label: zero stray .tmp* files" "$([ -z "$stray" ] && echo 0 || echo 1)"
}

make_fixture() {
    local dest="$1"
    mkdir -p "$dest/agent/scripts" "$dest/agent/harnesses/claude" "$dest/agent/harnesses/agy"
    cp -- "$APPLY_SCRIPT" "$dest/agent/scripts/apply-settings-common.sh"
    chmod +x "$dest/agent/scripts/apply-settings-common.sh"
    cp -- "$COMMON" "$dest/agent/settings-common.json"
    cp -- "$ROOT/agent/harnesses/claude/settings.json" "$dest/agent/harnesses/claude/settings.json"
    cp -- "$ROOT/agent/harnesses/agy/settings.json" "$dest/agent/harnesses/agy/settings.json"
}

# (a) --dry-run does not modify drifted 0600 file; --apply updates & preserves 0600, UTF-8, idempotency
FX1="$WORK/fx1"
make_fixture "$FX1"
python3 -I -B - "$FX1/agent/harnesses/claude/settings.json" <<'PY'
import json, sys
from pathlib import Path
p = Path(sys.argv[1])
d = json.loads(p.read_text(encoding="utf-8"))
d["subagentPromptCacheTtl"] = "5m"
d["_utf8_note"] = "日本語 — em-dash café"
p.write_text(json.dumps(d, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY
chmod 0600 "$FX1/agent/harnesses/claude/settings.json"
cp -- "$FX1/agent/harnesses/claude/settings.json" "$WORK/fx1-before.json"

out="$(bash "$FX1/agent/scripts/apply-settings-common.sh" --dry-run 2>&1)"; rc=$?
assert_ok "dry-run exits 0 on drifted fixture" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
assert_ok "dry-run leaves drifted file byte-identical" "$(cmp -s "$WORK/fx1-before.json" "$FX1/agent/harnesses/claude/settings.json" && echo 0 || echo 1)"
assert_ok "dry-run leaves 0600 mode intact" "$([ "$(mode_of "$FX1/agent/harnesses/claude/settings.json")" = "600" ] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX1" "dry-run"

out="$(bash "$FX1/agent/scripts/apply-settings-common.sh" --apply 2>&1)"; rc=$?
assert_ok "apply exits 0 on drifted fixture" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
assert_ok "apply preserves 0600 mode" "$([ "$(mode_of "$FX1/agent/harnesses/claude/settings.json")" = "600" ] && echo 0 || echo 1)"
assert_ok "apply updates drifted value to 1h" "$(jq -e '.subagentPromptCacheTtl == "1h"' "$FX1/agent/harnesses/claude/settings.json" >/dev/null 2>&1 && echo 0 || echo 1)"
assert_ok "apply preserves UTF-8 non-ASCII unescaped" "$(grep -Fq '日本語 — em-dash café' "$FX1/agent/harnesses/claude/settings.json" && echo 0 || echo 1)"
assert_no_stray_tmp "$FX1" "first apply"

sig_before="$(inode_mtime_of "$FX1/agent/harnesses/claude/settings.json")"
sig_agy_before="$(inode_mtime_of "$FX1/agent/harnesses/agy/settings.json")"
out="$(bash "$FX1/agent/scripts/apply-settings-common.sh" --apply 2>&1)"; rc=$?
sig_after="$(inode_mtime_of "$FX1/agent/harnesses/claude/settings.json")"
sig_agy_after="$(inode_mtime_of "$FX1/agent/harnesses/agy/settings.json")"
assert_ok "second apply is idempotent (exit 0)" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
assert_ok "second apply preserves inode+mtime (no rewrite)" "$([ "$sig_before" = "$sig_after" ] && [ "$sig_agy_before" = "$sig_agy_after" ] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX1" "second apply"

# (b) RFC 6901 ~1 / ~0 pointer unescaping & bool vs int (false vs 0)
FX2="$WORK/fx2"
make_fixture "$FX2"
python3 -I -B - "$FX2/agent/settings-common.json" "$FX2/agent/harnesses/claude/settings.json" <<'PY'
import json, sys
from pathlib import Path
cp, tp = Path(sys.argv[1]), Path(sys.argv[2])
c = json.loads(cp.read_text(encoding="utf-8"))
c["shared_values"]["rfc6901.test"] = {
    "targets": ["claude"],
    "json_pointer": "/tilde~0slash~1key",
    "value": False,
}
cp.write_text(json.dumps(c, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
t = json.loads(tp.read_text(encoding="utf-8"))
t["tilde~slash/key"] = 0
tp.write_text(json.dumps(t, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY
out="$(bash "$FX2/agent/scripts/apply-settings-common.sh" --apply 2>&1)"; rc=$?
assert_ok "RFC 6901 ~1/~0 apply exits 0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
assert_ok "RFC 6901 ~1/~0 sets boolean false (not 0)" "$(jq -e '.["tilde~slash/key"] == false and (.["tilde~slash/key"] | type == "boolean")' "$FX2/agent/harnesses/claude/settings.json" >/dev/null 2>&1 && echo 0 || echo 1)"
assert_no_stray_tmp "$FX2" "rfc6901"

# (c) Symlink rejection (file symlink and symlinked ancestor directory)
FX3="$WORK/fx3"
make_fixture "$FX3"
mv -- "$FX3/agent/harnesses/claude/settings.json" "$WORK/real-claude.json"
ln -s "$WORK/real-claude.json" "$FX3/agent/harnesses/claude/settings.json"
cp -- "$WORK/real-claude.json" "$WORK/real-claude.bak"
out="$(bash "$FX3/agent/scripts/apply-settings-common.sh" --apply 2>&1)"; rc=$?
assert_ok "symlinked target file rejected (non-zero)" "$([ "$rc" -ne 0 ] && echo 0 || echo 1)"
assert_ok "symlink target left untouched" "$(cmp -s "$WORK/real-claude.bak" "$WORK/real-claude.json" && echo 0 || echo 1)"
assert_no_stray_tmp "$FX3" "symlinked file"

FX4="$WORK/fx4"
make_fixture "$FX4"
mv -- "$FX4/agent/harnesses/claude" "$WORK/real-claude-dir"
ln -s "$WORK/real-claude-dir" "$FX4/agent/harnesses/claude"
out="$(bash "$FX4/agent/scripts/apply-settings-common.sh" --apply 2>&1)"; rc=$?
assert_ok "symlinked ancestor dir rejected (non-zero)" "$([ "$rc" -ne 0 ] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX4" "symlinked ancestor"

# (d) Hardlink rejection (st_nlink > 1)
FX5="$WORK/fx5"
make_fixture "$FX5"
ln "$FX5/agent/harnesses/claude/settings.json" "$WORK/hardlinked-claude.json"
out="$(bash "$FX5/agent/scripts/apply-settings-common.sh" --apply 2>&1)"; rc=$?
assert_ok "hardlinked target (st_nlink > 1) rejected (non-zero)" "$([ "$rc" -ne 0 ] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX5" "hardlink"

# (e) Strict JSON rejection (duplicate key and NaN)
FX6="$WORK/fx6"
make_fixture "$FX6"
printf '{"subagentPromptCacheTtl":"5m","subagentPromptCacheTtl":"1h"}\n' >"$FX6/agent/harnesses/claude/settings.json"
out="$(bash "$FX6/agent/scripts/apply-settings-common.sh" --apply 2>&1)"; rc=$?
assert_ok "duplicate JSON key rejected (non-zero)" "$([ "$rc" -ne 0 ] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX6" "dup key"

FX7="$WORK/fx7"
make_fixture "$FX7"
printf '{"subagentPromptCacheTtl": NaN}\n' >"$FX7/agent/harnesses/claude/settings.json"
out="$(bash "$FX7/agent/scripts/apply-settings-common.sh" --apply 2>&1)"; rc=$?
assert_ok "NaN JSON constant rejected (non-zero)" "$([ "$rc" -ne 0 ] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX7" "NaN"

echo "---"
if [ "$fixture_fail" -gt 0 ]; then
    echo "test-settings-common: $fixture_fail 件のFAILあり" >&2
    exit 1
fi
echo "test-settings-common: 全entry一致"
exit 0
