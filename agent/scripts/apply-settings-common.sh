#!/usr/bin/env bash
# agent/settings-common.json の shared_values・現在選択中の model_profiles を、claude/agy の
# 実settings.jsonへ明示的に反映する。test-settings-common.sh は検証のみ(書き込みなし)だが、
# 本スクリプトは実際にファイルを書き換える唯一の箇所であり、自動実行はされない
# (swarm-*系フックからも呼ばれない、常にユーザー/エージェントが明示的に実行する設計)。
#
# 全キーの上書きではなく、agent/settings-common.jsonに登録された特定のjson_pointerだけを
# jq(unicodeをエスケープせず、当該フィールド以外の整形を変えない)で書き換える。
# Python json.load+dumpは非ASCII文字(em-dash等)を\uXXXXへエスケープし全体を再整形して
# しまうため使わない(検証中に実際に発生させて確認した副作用、コミット直前にgit checkoutで
# 復旧した実例がある)。
#
# usage:
#   agent/scripts/apply-settings-common.sh --dry-run   # 何が変わるかを表示するだけ(既定)
#   agent/scripts/apply-settings-common.sh --apply      # 実際に書き込む
set -euo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMMON="$ROOT/agent/settings-common.json"

MODE="dry-run"
if [ "$#" -gt 1 ]; then
    echo "usage: $0 [--dry-run|--apply]" >&2
    exit 2
fi
case "${1:-}" in
    --apply) MODE="apply" ;;
    --dry-run|"") MODE="dry-run" ;;
    *) echo "usage: $0 [--dry-run|--apply]" >&2; exit 2 ;;
esac

command -v python3 >/dev/null 2>&1 || { echo "FAIL: python3 not found" >&2; exit 1; }
command -v jq >/dev/null 2>&1 || { echo "FAIL: jq not found" >&2; exit 1; }
[ -e "$COMMON" ] || { echo "FAIL: $COMMON not found" >&2; exit 1; }

_APPLY_TMP=""
_cleanup_apply_tmp() {
    if [ -n "${_APPLY_TMP:-}" ]; then
        rm -f -- "$_APPLY_TMP"
        _APPLY_TMP=""
    fi
}
trap '_cleanup_apply_tmp' EXIT
trap '_cleanup_apply_tmp; trap - INT; kill -INT $$' INT
trap '_cleanup_apply_tmp; trap - TERM; kill -TERM $$' TERM

apply_target_jq() {
    local target_file="$1" updates_json="$2"
    local target_dir mode nlink tmp
    target_dir="$(dirname -- "$target_file")"
    if [ -L "$target_dir" ] || [ ! -d "$target_dir" ]; then
        echo "FAIL: refusing symlinked or missing parent dir: $target_dir" >&2
        return 1
    fi
    if [ -L "$target_file" ] || [ ! -f "$target_file" ]; then
        echo "FAIL: refusing symlink or non-regular file: $target_file" >&2
        return 1
    fi
    nlink="$(stat -c %h -- "$target_file" 2>/dev/null || stat -f %l -- "$target_file" 2>/dev/null || true)"
    if [[ ! "$nlink" =~ ^[0-9]+$ || "$nlink" -ne 1 ]]; then
        echo "FAIL: refusing hardlinked target ($nlink links): $target_file" >&2
        return 1
    fi
    mode="$(stat -c %a -- "$target_file" 2>/dev/null || stat -f %Lp -- "$target_file" 2>/dev/null || echo 0644)"
    [[ "$mode" =~ ^[0-7]{1,4}$ ]] || mode=0644

    tmp="$(mktemp "$target_dir/.tmp.settings-common.XXXXXX")" || return 1
    _APPLY_TMP="$tmp"

    jq --argjson updates "$updates_json" 'reduce $updates[] as $u (.; setpath($u.path; $u.value))' "$target_file" > "$tmp"
    chmod "$mode" -- "$tmp"

    if [ -L "$target_file" ] || [ ! -f "$target_file" ]; then
        echo "FAIL: target changed to symlink/non-regular during update: $target_file" >&2
        return 1
    fi
    mv -f -- "$tmp" "$target_file"
    _APPLY_TMP=""
}

echo "=== apply-settings-common.sh ($MODE) ==="
echo

py_out="$(python3 -I -B - "$ROOT" "$COMMON" <<'PY'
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
                if exc.errno == errno.ENOTDIR:
                    try:
                        st = os.lstat(part, dir_fd=dir_fd)
                    except OSError:
                        st = None
                    if st is not None and stat.S_ISLNK(st.st_mode):
                        raise ValueError(f"refusing symlink at {cur}") from None
                raise ValueError(f"missing or invalid directory {cur}: {exc.strerror}") from None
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
        try:
            fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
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


def compact_json(val) -> str:
    return json.dumps(val, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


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
        tokens = parse_json_pointer(pointer)
        for target in targets:
            if not isinstance(target, str) or "/" in target or "\\" in target or target in ("", ".", ".."):
                raise ValueError(f"invalid target name {target!r} in shared_values[{key!r}]")
            target_names.add(target)
            checks.append(("shared", f"{key}/{target}", target, pointer, tokens, entry["value"]))

    for tool in ("claude", "agy"):
        entry = active_profile.get(tool)
        if not entry:
            continue
        if not isinstance(entry, dict) or "value" not in entry:
            raise ValueError(f"model_profiles.profiles[{current_name!r}][{tool!r}] must be an object with value")
        pointer = entry.get("json_pointer")
        tokens = parse_json_pointer(pointer)
        target_names.add(tool)
        checks.append(("profile", f"model_profile/{tool}", tool, pointer, tokens, entry["value"]))

    loaded_targets = {}
    target_paths = {}
    for target in sorted(target_names):
        tpath = root / "agent" / "harnesses" / target / "settings.json"
        target_paths[target] = tpath
        loaded_targets[target] = read_regular_json(root, tpath)

    plans: dict[str, list[dict]] = {}
    print("[ shared_values ]")
    printed_profile_header = False
    for section, label, target, pointer, tokens, expected in checks:
        if section == "profile" and not printed_profile_header:
            print("")
            print("[ model_profiles.current ]")
            printed_profile_header = True
        tpath = target_paths[target]
        doc = loaded_targets[target]
        cur = get_by_tokens(doc, tokens, str(tpath))
        if cur is not _MISSING and exact_json_equal(cur, expected):
            print(f"  = {label}: 既に一致 ({tpath}{pointer})")
            continue
        cur_repr = '"__MISSING__"' if cur is _MISSING else compact_json(cur)
        exp_repr = compact_json(expected)
        print(f"  * {label}: {tpath}{pointer}")
        print(f"      現在値: {cur_repr}")
        print(f"      反映値: {exp_repr}")
        plans.setdefault(str(tpath), []).append({"path": tokens, "value": expected})

    for tpath_str, updates in plans.items():
        print(f"__APPLY_PLAN__\t{tpath_str}\t{compact_json(updates)}")
except Exception as exc:
    print(f"FAIL: {exc}", file=sys.stderr)
    sys.exit(1)
PY
)"

while IFS= read -r line; do
    if [[ "$line" == __APPLY_PLAN__$'\t'* ]]; then
        rest="${line#__APPLY_PLAN__$'\t'}"
        target_file="${rest%%$'\t'*}"
        updates_json="${rest#*$'\t'}"
        if [ "$MODE" == "apply" ]; then
            apply_target_jq "$target_file" "$updates_json"
            echo "      -> 反映しました ($target_file)"
        fi
    else
        printf '%s\n' "$line"
    fi
done <<< "$py_out"

echo
if [ "$MODE" == "dry-run" ]; then
    echo "dry-run完了。実際に反映するには --apply を付けて再実行してください。"
else
    echo "apply完了。agent/scripts/test-settings-common.sh で反映結果を確認してください。"
fi
