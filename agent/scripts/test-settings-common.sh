#!/usr/bin/env bash
# agent/settings-common.json に登録した「claude/agyのsettings.jsonで値まで一致するキー」および
# 現在選択中のmodel_profileが、各ツールの実settings.jsonと一致しているかを検証する(drift検出)。
# settings.json自体は各ツールの実ファイルが正典であり、本スクリプトは実リポジトリ側の書き換えを
# 一切行わない(後半の apply-settings-common.sh 動作検証は全て mktemp -d の隔離フィクスチャで実施)。
#
# usage: agent/scripts/test-settings-common.sh
# exit: 0 = 全entry一致 + 全フィクスチャテストPASS, 1 = 1件以上FAIL
set -euo pipefail

unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY \
    GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT \
    GIT_CONFIG_SYSTEM
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_ATTR_NOSYSTEM=1

SCRIPT_PATH="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMMON="$ROOT/agent/settings-common.json"
APPLY_SCRIPT="$ROOT/agent/scripts/apply-settings-common.sh"

# 1. Single-pass strict JSON & drift check (reusable for live repo and Section 1 negative fixtures)
run_section1_verify() {
    local target_root="$1"
    local target_common="$2"

    if [ ! -e "$target_common" ]; then
        echo "FAIL: $target_common not found" >&2
        return 1
    fi

    python3 -I -B - "$target_root" "$target_common" <<'PY'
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
    if data.startswith(b"\xef\xbb\xbf"):
        raise ValueError(f"unexpected UTF-8 BOM in {location}")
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

    try:
        return json.loads(
            text,
            object_pairs_hook=reject_duplicate_keys,
            parse_constant=reject_constant,
        )
    except RecursionError:
        raise ValueError(f"JSON nesting depth exceeds limit in {location}") from None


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
                if exc.errno == errno.ENOTDIR:
                    try:
                        st = os.lstat(part, dir_fd=dir_fd)
                    except OSError:
                        st = None
                    if st is not None and stat.S_ISLNK(st.st_mode):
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
    open_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0)
    try:
        try:
            fd = os.open(path.name, open_flags, dir_fd=dir_fd)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise ValueError(f"refusing symlink at {path}") from None
            raise ValueError(f"cannot open {path}: {exc.strerror}") from None
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"not a regular file: {path}")
        if st.st_nlink != 1:
            raise ValueError(f"refusing hardlinked file ({st.st_nlink} links): {path}")
        with os.fdopen(fd, "rb") as stream:
            fd = -1
            data = stream.read()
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


def get_by_tokens(doc: dict, tokens: list[str], location: str):
    cur = doc
    for idx, tok in enumerate(tokens):
        if not isinstance(cur, dict):
            prefix = "/" + "/".join(tokens[:idx])
            raise ValueError(f"non-object intermediate at {prefix} in {location}")
        if tok not in cur:
            return _MISSING
        cur = cur[tok]
    return cur


try:
    common = read_regular_json(root, common_path)
    shared_values = common.get("shared_values")
    if not isinstance(shared_values, dict):
        raise ValueError("shared_values must be a JSON object")
    model_profiles = common.get("model_profiles")
    if not isinstance(model_profiles, dict):
        raise ValueError("model_profiles must be a JSON object")
    current_name = model_profiles.get("current")
    profiles = model_profiles.get("profiles")
    if not isinstance(current_name, str) or not isinstance(profiles, dict) or current_name not in profiles:
        raise ValueError(f"invalid model_profiles.current: {current_name!r}")
    active_profile = profiles[current_name]
    if not isinstance(active_profile, dict):
        raise ValueError(f"profile {current_name!r} must be a JSON object")

    checks = []
    target_names = set()
    for key, entry in shared_values.items():
        if not isinstance(entry, dict):
            raise ValueError(f"shared_values[{key!r}] must be an object")
        targets = entry.get("targets")
        pointer = entry.get("json_pointer")
        if not isinstance(targets, list) or "value" not in entry:
            raise ValueError(f"shared_values[{key!r}] missing targets/value")
        parse_json_pointer(pointer)
        for target in targets:
            if not isinstance(target, str) or "/" in target or "\\" in target or target in ("", ".", ".."):
                raise ValueError(f"invalid target name {target!r} in shared_values[{key!r}]")
            target_names.add(target)
            checks.append((f"{key}/{target}", target, pointer, entry["value"]))

    for tool in ("claude", "agy"):
        entry = active_profile.get(tool)
        if not entry:
            continue
        if not isinstance(entry, dict) or "value" not in entry:
            raise ValueError(f"model_profiles.profiles[{current_name!r}][{tool!r}] must be an object with value")
        pointer = entry.get("json_pointer")
        parse_json_pointer(pointer)
        target_names.add(tool)
        checks.append((f"model_profile/{tool}", tool, pointer, entry["value"]))
except Exception as exc:
    print(f"FAIL: settings-common.json のパースに失敗: {exc}", file=sys.stderr)
    sys.exit(1)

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
    try:
        tokens = parse_json_pointer(pointer)
        cur = get_by_tokens(doc, tokens, str(tpath))
    except ValueError as exc:
        print(f"FAIL: {label}: {exc}", file=sys.stderr)
        fail += 1
        continue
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
}

if [ "${1:-}" = "--verify-only" ]; then
    [ "$#" -eq 3 ] || { echo "usage: $0 --verify-only <root> <common.json>" >&2; exit 2; }
    run_section1_verify "$2" "$3"
    exit $?
fi

py_status=0
run_section1_verify "$ROOT" "$COMMON" || py_status=$?
if [ "$py_status" -ne 0 ]; then
    exit 1
fi

# 2. Isolated mktemp -d fixture tests for apply-settings-common.sh and Section 1 verifier (never touch live $ROOT)
WORK="$(mktemp -d)"
# shellcheck disable=SC2329
cleanup() {
    if [ -d "${WORK:?}" ]; then
        chmod -R u+w "${WORK:?}" 2>/dev/null || true
        rm -rf -- "${WORK:?}"
    fi
}
trap cleanup EXIT INT TERM

export XDG_CONFIG_HOME="$WORK/xdg/config"
export XDG_DATA_HOME="$WORK/xdg/data"
export XDG_CACHE_HOME="$WORK/xdg/cache"
mkdir -p "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME"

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

run_apply() {
    local fx_dir="$1"
    shift
    rc=0
    out="$(bash "$fx_dir/agent/scripts/apply-settings-common.sh" "$@" 2>&1)" || rc=$?
}

run_sec1_timeout() {
    local fx_dir="$1"
    rc=0
    out="$(timeout 5s bash "$SCRIPT_PATH" --verify-only "$fx_dir" "$fx_dir/agent/settings-common.json" 2>&1)" || rc=$?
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

run_apply "$FX1" --dry-run
assert_ok "dry-run exits 0 on drifted fixture" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
assert_ok "dry-run leaves drifted file byte-identical" "$(cmp -s "$WORK/fx1-before.json" "$FX1/agent/harnesses/claude/settings.json" && echo 0 || echo 1)"
assert_ok "dry-run leaves 0600 mode intact" "$([ "$(mode_of "$FX1/agent/harnesses/claude/settings.json")" = "600" ] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX1" "dry-run"

run_apply "$FX1" --apply
assert_ok "apply exits 0 on drifted fixture" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
assert_ok "apply preserves 0600 mode" "$([ "$(mode_of "$FX1/agent/harnesses/claude/settings.json")" = "600" ] && echo 0 || echo 1)"
assert_ok "apply updates drifted value to 1h" "$(jq -e '.subagentPromptCacheTtl == "1h"' "$FX1/agent/harnesses/claude/settings.json" >/dev/null 2>&1 && echo 0 || echo 1)"
assert_ok "apply preserves UTF-8 non-ASCII unescaped" "$(grep -Fq '日本語 — em-dash café' "$FX1/agent/harnesses/claude/settings.json" && echo 0 || echo 1)"
assert_no_stray_tmp "$FX1" "first apply"

sig_before="$(inode_mtime_of "$FX1/agent/harnesses/claude/settings.json")"
sig_agy_before="$(inode_mtime_of "$FX1/agent/harnesses/agy/settings.json")"
run_apply "$FX1" --apply
sig_after="$(inode_mtime_of "$FX1/agent/harnesses/claude/settings.json")"
sig_agy_after="$(inode_mtime_of "$FX1/agent/harnesses/agy/settings.json")"
assert_ok "second apply is idempotent (exit 0)" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
assert_ok "second apply preserves inode+mtime (no rewrite)" "$([ "$sig_before" = "$sig_after" ] && [ "$sig_agy_before" = "$sig_agy_after" ] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX1" "second apply"

# (b) RFC 6901 ~1 / ~0 / ~01 pointer unescaping & bool vs int (false vs 0)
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
c["shared_values"]["rfc6901.tilde01"] = {
    "targets": ["claude"],
    "json_pointer": "/a~01b",
    "value": "tilde-one",
}
cp.write_text(json.dumps(c, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
t = json.loads(tp.read_text(encoding="utf-8"))
t["tilde~slash/key"] = 0
tp.write_text(json.dumps(t, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY
run_apply "$FX2" --apply
assert_ok "RFC 6901 ~1/~0/~01 apply exits 0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
assert_ok "RFC 6901 ~1/~0 sets boolean false (not 0)" "$(jq -e '.["tilde~slash/key"] == false and (.["tilde~slash/key"] | type == "boolean")' "$FX2/agent/harnesses/claude/settings.json" >/dev/null 2>&1 && echo 0 || echo 1)"
assert_ok "RFC 6901 ~01 trap decodes /a~01b to key 'a~1b' (not 'a/b')" "$(jq -e '.["a~1b"] == "tilde-one" and (has("a/b") | not)' "$FX2/agent/harnesses/claude/settings.json" >/dev/null 2>&1 && echo 0 || echo 1)"
assert_no_stray_tmp "$FX2" "rfc6901"
run_sec1_timeout "$FX2"
assert_ok "Section 1 verifier agrees with apply on RFC 6901 ~1/~0/~01" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"

# (c) Symlink rejection (file symlink and symlinked ancestor directory) — FX3/FX4
FX3="$WORK/fx3"
make_fixture "$FX3"
mv -- "$FX3/agent/harnesses/claude/settings.json" "$WORK/real-claude.json"
ln -s "$WORK/real-claude.json" "$FX3/agent/harnesses/claude/settings.json"
cp -- "$WORK/real-claude.json" "$WORK/real-claude.bak"
run_apply "$FX3" --apply
assert_ok "FX3 symlinked target file rejected with 'refusing symlink'" "$([[ "$rc" -ne 0 && "$out" == *"refusing symlink"* ]] && echo 0 || echo 1)"
assert_ok "FX3 symlink target left untouched" "$(cmp -s "$WORK/real-claude.bak" "$WORK/real-claude.json" && echo 0 || echo 1)"
assert_no_stray_tmp "$FX3" "symlinked file"

FX4="$WORK/fx4"
make_fixture "$FX4"
mv -- "$FX4/agent/harnesses/claude" "$WORK/real-claude-dir"
ln -s "$WORK/real-claude-dir" "$FX4/agent/harnesses/claude"
run_apply "$FX4" --apply
assert_ok "FX4 symlinked ancestor dir rejected with 'refusing symlink'" "$([[ "$rc" -ne 0 && "$out" == *"refusing symlink"* ]] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX4" "symlinked ancestor"
run_sec1_timeout "$FX4"
assert_ok "Section 1 rejects symlinked ancestor dir with 'refusing symlink'" "$([[ "$rc" -ne 0 && "$out" == *"refusing symlink"* ]] && echo 0 || echo 1)"

# (d) Hardlink rejection (st_nlink > 1) — FX5
FX5="$WORK/fx5"
make_fixture "$FX5"
ln "$FX5/agent/harnesses/claude/settings.json" "$WORK/hardlinked-claude.json"
run_apply "$FX5" --apply
assert_ok "FX5 hardlinked target (st_nlink > 1) rejected with 'refusing hardlinked'" "$([[ "$rc" -ne 0 && "$out" == *"refusing hardlinked"* ]] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX5" "hardlink"

# (e) Strict JSON rejection (duplicate key, NaN, Infinity, -Infinity, BOM) — FX6/FX7/FX8/FX9
FX6="$WORK/fx6"
make_fixture "$FX6"
printf '{"subagentPromptCacheTtl":"5m","subagentPromptCacheTtl":"1h"}\n' >"$FX6/agent/harnesses/claude/settings.json"
run_apply "$FX6" --apply
assert_ok "FX6 duplicate JSON key rejected with 'duplicate JSON key'" "$([[ "$rc" -ne 0 && "$out" == *"duplicate JSON key"* ]] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX6" "dup key"

FX7="$WORK/fx7"
make_fixture "$FX7"
printf '{"subagentPromptCacheTtl": NaN}\n' >"$FX7/agent/harnesses/claude/settings.json"
run_apply "$FX7" --apply
assert_ok "FX7 NaN JSON constant rejected with 'non-standard JSON constant'" "$([[ "$rc" -ne 0 && "$out" == *"non-standard JSON constant"* ]] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX7" "NaN"

FX8="$WORK/fx8"
make_fixture "$FX8"
printf '{"subagentPromptCacheTtl": Infinity}\n' >"$FX8/agent/harnesses/claude/settings.json"
run_apply "$FX8" --apply
assert_ok "FX8 Infinity JSON constant rejected with 'non-standard JSON constant'" "$([[ "$rc" -ne 0 && "$out" == *"non-standard JSON constant"* && "$out" == *"Infinity"* ]] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX8" "Infinity"

printf '{"subagentPromptCacheTtl": -Infinity}\n' >"$FX8/agent/harnesses/claude/settings.json"
run_apply "$FX8" --apply
assert_ok "FX8b -Infinity JSON constant rejected with 'non-standard JSON constant'" "$([[ "$rc" -ne 0 && "$out" == *"non-standard JSON constant"* && "$out" == *"-Infinity"* ]] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX8" "-Infinity"

FX9="$WORK/fx9"
make_fixture "$FX9"
python3 -I -B -c 'from pathlib import Path; import sys; p=Path(sys.argv[1]); p.write_bytes(b"\xef\xbb\xbf" + p.read_bytes())' "$FX9/agent/harnesses/claude/settings.json"
run_apply "$FX9" --apply
assert_ok "FX9 UTF-8 BOM in target rejected by apply-settings-common.sh" "$([[ "$rc" -ne 0 && "$out" == *"UTF-8 BOM"* ]] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX9" "BOM"
run_sec1_timeout "$FX9"
assert_ok "Section 1 rejects UTF-8 BOM with 'UTF-8 BOM'" "$([[ "$rc" -ne 0 && "$out" == *"UTF-8 BOM"* ]] && echo 0 || echo 1)"

# (f) settings-common.json symlink / hardlink rejection — FX10/FX11
FX10="$WORK/fx10"
make_fixture "$FX10"
mv -- "$FX10/agent/settings-common.json" "$WORK/real-common.json"
ln -s "$WORK/real-common.json" "$FX10/agent/settings-common.json"
run_apply "$FX10" --apply
assert_ok "FX10 symlinked settings-common.json rejected with 'refusing symlink'" "$([[ "$rc" -ne 0 && "$out" == *"refusing symlink"* ]] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX10" "symlinked common"

FX11="$WORK/fx11"
make_fixture "$FX11"
ln "$FX11/agent/settings-common.json" "$WORK/hardlinked-common.json"
run_apply "$FX11" --apply
assert_ok "FX11 hardlinked settings-common.json rejected with 'refusing hardlinked'" "$([[ "$rc" -ne 0 && "$out" == *"refusing hardlinked"* ]] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX11" "hardlinked common"

# (g) targets path traversal & non-object intermediate — FX12/FX13
FX12="$WORK/fx12"
make_fixture "$FX12"
python3 -I -B - "$FX12/agent/settings-common.json" <<'PY'
import json, sys
from pathlib import Path
p = Path(sys.argv[1])
c = json.loads(p.read_text(encoding="utf-8"))
c["shared_values"]["evil.trav"] = {
    "targets": ["../evil"],
    "json_pointer": "/foo",
    "value": "bar",
}
p.write_text(json.dumps(c, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY
run_apply "$FX12" --apply
assert_ok "FX12 targets:['../evil'] rejected by apply-settings-common.sh" "$([[ "$rc" -ne 0 && "$out" == *"invalid target name"* ]] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX12" "targets traversal"
run_sec1_timeout "$FX12"
assert_ok "Section 1 rejects targets:['../evil'] with 'invalid target name'" "$([[ "$rc" -ne 0 && "$out" == *"invalid target name"* ]] && echo 0 || echo 1)"

FX13="$WORK/fx13"
make_fixture "$FX13"
python3 -I -B - "$FX13/agent/settings-common.json" "$FX13/agent/harnesses/claude/settings.json" <<'PY'
import json, sys
from pathlib import Path
cp, tp = Path(sys.argv[1]), Path(sys.argv[2])
c = json.loads(cp.read_text(encoding="utf-8"))
c["shared_values"]["nested.child"] = {
    "targets": ["claude"],
    "json_pointer": "/nested/child",
    "value": "ok",
}
cp.write_text(json.dumps(c, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
t = json.loads(tp.read_text(encoding="utf-8"))
t["nested"] = 42
tp.write_text(json.dumps(t, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY
run_apply "$FX13" --apply
assert_ok "FX13 non-object intermediate rejected by apply-settings-common.sh" "$([[ "$rc" -ne 0 && "$out" == *"non-object intermediate"* ]] && echo 0 || echo 1)"
assert_no_stray_tmp "$FX13" "non-object intermediate"
run_sec1_timeout "$FX13"
assert_ok "Section 1 rejects non-object intermediate with parity error" "$([[ "$rc" -ne 0 && "$out" == *"non-object intermediate"* ]] && echo 0 || echo 1)"

# (h) Invalid CLI flags (--bogus -> exit 2, extra args -> exit 2) — FX14
FX14="$WORK/fx14"
make_fixture "$FX14"
run_apply "$FX14" --bogus
assert_ok "FX14 invalid CLI flag --bogus exits 2 with usage" "$([[ "$rc" -eq 2 && "$out" == *"usage:"* ]] && echo 0 || echo 1)"
run_apply "$FX14" --dry-run --apply
assert_ok "FX14 too many CLI flags exits 2 with usage" "$([[ "$rc" -eq 2 && "$out" == *"usage:"* ]] && echo 0 || echo 1)"

# (i) Section 1-only hardened negative controls: FIFO (O_NONBLOCK, NEVER against unowned apply-settings-common.sh!) & RecursionError
FX_S1_FIFO="$WORK/fx-sec1-fifo"
make_fixture "$FX_S1_FIFO"
rm -f "$FX_S1_FIFO/agent/harnesses/claude/settings.json"
mkfifo "$FX_S1_FIFO/agent/harnesses/claude/settings.json"
run_sec1_timeout "$FX_S1_FIFO"
assert_ok "Section 1 FIFO target rejected without hanging (rc!=124)" "$([[ "$rc" -eq 1 && "$rc" -ne 124 && "$out" == *"not a regular file"* ]] && echo 0 || echo 1)"

FX_S1_COMMON_FIFO="$WORK/fx-sec1-common-fifo"
make_fixture "$FX_S1_COMMON_FIFO"
rm -f "$FX_S1_COMMON_FIFO/agent/settings-common.json"
mkfifo "$FX_S1_COMMON_FIFO/agent/settings-common.json"
run_sec1_timeout "$FX_S1_COMMON_FIFO"
assert_ok "Section 1 FIFO settings-common.json rejected without hanging (rc!=124)" "$([[ "$rc" -eq 1 && "$rc" -ne 124 && "$out" == *"not a regular file"* ]] && echo 0 || echo 1)"

FX_S1_DEPTH="$WORK/fx-sec1-depth"
make_fixture "$FX_S1_DEPTH"
python3 -I -B -c 'from pathlib import Path; import sys; d = 200000; Path(sys.argv[1]).write_text("{\"a\":" + "[" * d + "]" * d + "}\n", encoding="utf-8")' "$FX_S1_DEPTH/agent/harnesses/claude/settings.json"
run_sec1_timeout "$FX_S1_DEPTH"
assert_ok "Section 1 deep-nesting RecursionError rejected" "$([[ "$rc" -eq 1 && "$out" == *"JSON nesting depth exceeds limit"* ]] && echo 0 || echo 1)"

echo "---"
if [ "$fixture_fail" -gt 0 ]; then
    echo "test-settings-common: $fixture_fail 件のFAILあり" >&2
    exit 1
fi
echo "test-settings-common: 全entry一致"
exit 0
