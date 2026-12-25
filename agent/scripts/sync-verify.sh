#!/usr/bin/env bash
# agent/sync-manifest.json を読み、claude/pi/agy/hermes 各ターゲットの実際の配線を検証する。
# 「リポジトリ側は正しいがライブ環境(~/.claude 等)への反映を忘れている」というクラスの事故
# を機械検出するために設けた。
#
# 2026-09-03: リポジトリ内の中間symlinkを全廃し、Makefile.d/install.mkがagent/から$HOME側へ
# 直接symlinkする設計に一本化したのに伴い、`live-symlink`・`repo-canonical`・`generate`・
# `live-symlink-dir`・`live-regular-file`・`host-symlink`の6modeで各ターゲットを検証する。`host-symlink`(2026-11-30
# 追加)はリポジトリ外のホスト専用正典(共有記憶ストア ~/.agent/memory)への symlink を、リンク文字列
# ではなく解決後の同一性(realpath)で検証する(相対 symlink も絶対 symlink も PASS)。
#
# usage: agent/scripts/sync-verify.sh
# env: SYNC_VERIFY_LIVE_ROOT=<path|auto> — live symlink照合(live-symlink)の期待値の基準を
#      このパスに固定する(linked worktree内で実行し、live配線がメインのチェックアウトを指す場合は
#      メインのパス、または `auto` で `git rev-parse --git-common-dir` から自動解決する)。
#      SYNC_VERIFY_ONLY=<ecosystem> — 指定したecosystem(targetsのキー、例: hermes)のtargetだけを
#      検証する。
# exit: 0 = 全entry PASS, 1 = 1件以上FAIL(詳細を stderr に列挙)
set -uo pipefail

root="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
manifest="$root/agent/sync-manifest.json"

if [ ! -f "$manifest" ]; then
  echo "FAIL: manifest not found: $manifest" >&2
  exit 1
fi

# --- live_root: live symlink照合専用の基準パス。$HOME側の実配線は
#     `make <ecosystem>/install` を実行したメインのチェックアウトを指すため、linked worktree内で
#     本スクリプトを実行するとlive照合だけ偽陽性になる。SYNC_VERIFY_LIVE_ROOTで明示指定できるようにし、
#     未設定時は従来通りrootを使う。リポジトリ内容のチェック(generateのSTALE判定等)は
#     この変数の影響を受けず、常にrootを使う。
live_root="$root"
if [ "${SYNC_VERIFY_LIVE_ROOT:-}" = "auto" ]; then
  if git_common_dir="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" \
    && [ "${git_common_dir%/.git}" != "$git_common_dir" ]; then
    live_root="${git_common_dir%/.git}"
  fi
elif [ -n "${SYNC_VERIFY_LIVE_ROOT:-}" ]; then
  if ! live_root="$(cd -P "$SYNC_VERIFY_LIVE_ROOT" 2>/dev/null && pwd)"; then
    echo "FAIL: SYNC_VERIFY_LIVE_ROOT のディレクトリが存在しない: $SYNC_VERIFY_LIVE_ROOT" >&2
    exit 1
  fi
elif git_dir="$(git -C "$root" rev-parse --path-format=absolute --git-dir 2>/dev/null)" \
  && git_common_dir="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" \
  && [ "$git_dir" != "$git_common_dir" ]; then
  main_hint=""
  if [ "${git_common_dir%/.git}" != "$git_common_dir" ]; then
    main_hint=" (推定メイン: ${git_common_dir%/.git})"
  fi
  echo "NOTE: linked worktree 内で実行中です。live 配線はこの worktree を基準に照合しています。メインのチェックアウトを基準にするには SYNC_VERIFY_LIVE_ROOT=<メインのパス> または SYNC_VERIFY_LIVE_ROOT=auto を指定してください${main_hint}" >&2
fi

SV_MANIFEST="$manifest" \
SV_ROOT="$root" \
SV_LIVE_ROOT="$live_root" \
SV_HOME="${HOME:-}" \
SV_ONLY="${SYNC_VERIFY_ONLY:-}" \
python3 - <<'PY'
from collections import Counter
import errno
import json
import os
import stat
import subprocess
import sys

root_real = os.path.realpath(os.environ["SV_ROOT"])
live_root_real = os.path.realpath(os.environ["SV_LIVE_ROOT"])
home = os.environ.get("SV_HOME", "")
only = os.environ.get("SV_ONLY", "")
manifest_path = os.environ["SV_MANIFEST"]

py_fails = 0
gen_tasks = []


def fail(msg: str) -> None:
    global py_fails
    print(f"FAIL: {msg}", file=sys.stderr)
    py_fails += 1


def pass_msg(msg: str) -> None:
    print(f"PASS: {msg}", file=sys.stdout)


def strict_json_loads(text: str):
    if text.startswith("\ufeff"):
        raise ValueError("unexpected UTF-8 BOM in manifest")

    def reject_duplicate_keys(pairs):
        obj = {}
        for key, value in pairs:
            if key in obj:
                raise ValueError(f"duplicate JSON key {key!r}")
            obj[key] = value
        return obj

    def reject_constant(token: str):
        raise ValueError(f"non-standard JSON constant {token!r}")

    try:
        return json.loads(
            text,
            object_pairs_hook=reject_duplicate_keys,
            parse_constant=reject_constant,
        )
    except RecursionError:
        raise ValueError("JSON nesting depth exceeds limit") from None


def expand_home(path_str: str) -> str:
    if path_str == "$HOME":
        return home
    if path_str.startswith("$HOME/"):
        prefix = "" if home == "/" else home.rstrip("/")
        return prefix + path_str[len("$HOME"):]
    return path_str


def safe_readlink(path_str: str, dir_fd: int | None = None) -> str:
    try:
        return os.readlink(path_str, dir_fd=dir_fd)
    except OSError:
        return ""


def is_within_lexical(base_real: str, rel_path: str, allow_equal: bool = False) -> tuple[bool, str]:
    if not rel_path or os.path.isabs(rel_path):
        return False, ""
    candidate = os.path.abspath(os.path.join(base_real, rel_path))
    try:
        common = os.path.commonpath([candidate, base_real])
    except ValueError:
        return False, ""
    if common != base_real:
        return False, ""
    if not allow_equal and candidate == base_real:
        return False, ""
    return True, candidate


def is_within_real(base_real: str, rel_path: str, allow_equal: bool = False) -> tuple[bool, str]:
    ok, candidate = is_within_lexical(base_real, rel_path, allow_equal=allow_equal)
    if not ok:
        return False, ""
    # Only call realpath when the target exists (never inspect/leak dangling symlink targets).
    if os.path.exists(candidate):
        real_cand = os.path.realpath(candidate)
        try:
            common = os.path.commonpath([real_cand, base_real])
        except ValueError:
            return False, ""
        if common != base_real or (not allow_equal and real_cand == base_real):
            return False, ""
    return True, candidate


def path_in_base(abs_path: str, base_real: str) -> bool:
    try:
        return os.path.commonpath([abs_path, base_real]) == base_real
    except ValueError:
        return False


def verify_live_symlink(name: str, eco: str, target_path: str, canonical: str) -> None:
    ok_can, _ = is_within_real(live_root_real, canonical, allow_equal=False)
    if not ok_can:
        fail(f"{name}/{eco}: canonical '{canonical}' がリポジトリ外を指している(path traversal)")
        return

    expanded = expand_home(target_path)
    canonical_abs = os.path.join(live_root_real, canonical)

    try:
        lst = os.lstat(expanded)
    except OSError as e:
        if e.errno == errno.ELOOP:
            fail(f"{name}/{eco}: {target_path} の解決中に循環symlink(ELOOP)を検出した")
        else:
            fail(f"{name}/{eco}: {target_path} が存在しない(make <ecosystem>/install の実行漏れの可能性)")
        return

    if not stat.S_ISLNK(lst.st_mode):
        fail(f"{name}/{eco}: {target_path} はsymlinkではない(実体コピーになっている、docker/copy-install経路の可能性)")
        return

    try:
        resolved = os.path.realpath(expanded, strict=True)
    except OSError as e:
        raw_link = safe_readlink(expanded)
        if e.errno == errno.ELOOP:
            fail(f"{name}/{eco}: {target_path} は循環symlink(ELOOP)(リンク先 {raw_link} がループしている)")
        else:
            fail(f"{name}/{eco}: {target_path} はdangling symlink(リンク先 {raw_link} が存在しない、make <ecosystem>/install の再実行漏れまたはcanonicalの移動・削除の可能性)")
        return

    try:
        canonical_real = os.path.realpath(canonical_abs, strict=True)
    except OSError as e:
        if e.errno == errno.ELOOP:
            fail(f"{name}/{eco}: canonical '{canonical}' の解決中に循環symlink(ELOOP)を検出した")
        else:
            fail(f"{name}/{eco}: canonical '{canonical}' が存在しない")
        return

    open_flags = getattr(os, "O_PATH", os.O_RDONLY)
    tfd = -1
    cfd = -1
    try:
        try:
            tfd = os.open(expanded, open_flags)
        except OSError as e:
            raw_link = safe_readlink(expanded)
            if e.errno == errno.ELOOP:
                fail(f"{name}/{eco}: {target_path} は循環symlink(ELOOP)(リンク先 {raw_link} がループしている)")
            else:
                fail(f"{name}/{eco}: {target_path} はdangling symlink(リンク先 {raw_link} が存在しない、make <ecosystem>/install の再実行漏れまたはcanonicalの移動・削除の可能性)")
            return
        try:
            cfd = os.open(canonical_abs, open_flags)
        except OSError as e:
            if e.errno == errno.ELOOP:
                fail(f"{name}/{eco}: canonical '{canonical}' の解決中に循環symlink(ELOOP)を検出した")
            else:
                fail(f"{name}/{eco}: canonical '{canonical}' が存在しない")
            return
        same = os.path.samestat(os.fstat(tfd), os.fstat(cfd))
    finally:
        if tfd >= 0:
            os.close(tfd)
        if cfd >= 0:
            os.close(cfd)

    if resolved != canonical_real or not same:
        fail(f"{name}/{eco}: {target_path} は {canonical} ではなく {resolved} を指している(配線ミス)")
        return
    pass_msg(f"{name}/{eco}: {target_path} -> {canonical}")



def verify_repo_canonical(name: str, eco: str, target_path: str, canonical: str) -> None:
    """Accept a symlink to the live checkout OR a Nix store snapshot of the repo."""
    ok_can, _ = is_within_real(live_root_real, canonical, allow_equal=False)
    if not ok_can:
        fail(f"{name}/{eco}: canonical '{canonical}' がリポジトリ外を指している(path traversal)")
        return

    expanded = expand_home(target_path)
    try:
        lst = os.lstat(expanded)
    except OSError as e:
        if e.errno == errno.ELOOP:
            fail(f"{name}/{eco}: {target_path} の解決中に循環symlink(ELOOP)を検出した")
        else:
            fail(f"{name}/{eco}: {target_path} が存在しない")
        return
    if not stat.S_ISLNK(lst.st_mode):
        fail(f"{name}/{eco}: {target_path} はsymlinkではない")
        return
    try:
        resolved = os.path.realpath(expanded, strict=True)
    except OSError as e:
        raw_link = safe_readlink(expanded)
        if e.errno == errno.ELOOP:
            fail(f"{name}/{eco}: {target_path} は循環symlink(ELOOP)(リンク先 {raw_link})")
        else:
            fail(f"{name}/{eco}: {target_path} はdangling symlink(リンク先 {raw_link})")
        return

    canonical_abs = os.path.join(live_root_real, canonical)
    try:
        canonical_real = os.path.realpath(canonical_abs, strict=True)
    except OSError:
        fail(f"{name}/{eco}: canonical '{canonical}' が存在しない")
        return
    import filecmp
    store_ok = (
        resolved.startswith("/nix/store/")
        and resolved.endswith("/" + canonical)
        and os.path.isfile(resolved)
        and filecmp.cmp(resolved, canonical_real, shallow=False)
    )
    if resolved == canonical_real or store_ok:
        pass_msg(f"{name}/{eco}: {target_path} -> {resolved}")
    else:
        fail(
            f"{name}/{eco}: {target_path} -> {resolved} "
            f"(expected live {canonical_real} or Nix store snapshot ending /{canonical})"
        )

def verify_host_symlink(name: str, eco: str, target_path: str, canonical: str) -> None:
    expanded = expand_home(target_path)
    canonical_abs = expand_home(canonical)

    try:
        c_lst = os.lstat(canonical_abs)
    except OSError as e:
        if e.errno == errno.ELOOP:
            fail(f"{name}/{eco}: canonical {canonical} の解決中に循環symlink(ELOOP)を検出した")
        else:
            fail(f"{name}/{eco}: canonical {canonical} が実ディレクトリではない(symlinkか不在、make <ecosystem>/install の実行漏れの可能性)")
        return

    if stat.S_ISLNK(c_lst.st_mode) or not stat.S_ISDIR(c_lst.st_mode):
        fail(f"{name}/{eco}: canonical {canonical} が実ディレクトリではない(symlinkか不在、make <ecosystem>/install の実行漏れの可能性)")
        return

    try:
        cfd = os.open(canonical_abs, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError as e:
        if e.errno == errno.ELOOP:
            fail(f"{name}/{eco}: canonical {canonical} の解決中に循環symlink(ELOOP)を検出した")
        else:
            fail(f"{name}/{eco}: canonical {canonical} が実ディレクトリではない(symlinkか不在、make <ecosystem>/install の実行漏れの可能性)")
        return

    tfd = -1
    try:
        try:
            lst = os.lstat(expanded)
        except OSError as e:
            if e.errno == errno.ELOOP:
                fail(f"{name}/{eco}: {target_path} の解決中に循環symlink(ELOOP)を検出した")
            else:
                fail(f"{name}/{eco}: {target_path} が存在しない(make <ecosystem>/install の実行漏れの可能性)")
            return

        if not stat.S_ISLNK(lst.st_mode):
            fail(f"{name}/{eco}: {target_path} はsymlinkではない(実ディレクトリのまま、make <ecosystem>/install の実行漏れの可能性)")
            return

        try:
            resolved = os.path.realpath(expanded, strict=True)
            canonical_real = os.path.realpath(canonical_abs, strict=True)
        except OSError as e:
            raw_link = safe_readlink(expanded)
            if e.errno == errno.ELOOP:
                fail(f"{name}/{eco}: {target_path} は循環symlink(ELOOP)(リンク先 {raw_link} がループしている)")
            else:
                fail(f"{name}/{eco}: {target_path} はdangling symlink(リンク先 {raw_link} が存在しない)")
            return

        try:
            tfd = os.open(expanded, os.O_RDONLY | os.O_DIRECTORY)
        except OSError as e:
            raw_link = safe_readlink(expanded)
            if e.errno == errno.ELOOP:
                fail(f"{name}/{eco}: {target_path} は循環symlink(ELOOP)(リンク先 {raw_link} がループしている)")
            elif e.errno == errno.ENOTDIR:
                fail(f"{name}/{eco}: {target_path} は {canonical} ではなく {resolved} を指している(配線ミス)")
            else:
                fail(f"{name}/{eco}: {target_path} はdangling symlink(リンク先 {raw_link} が存在しない)")
            return

        if resolved != canonical_real or not os.path.samestat(os.fstat(tfd), os.fstat(cfd)):
            fail(f"{name}/{eco}: {target_path} は {canonical} ではなく {resolved} を指している(配線ミス)")
            return
        pass_msg(f"{name}/{eco}: {target_path} -> {canonical}")
    finally:
        if tfd >= 0:
            os.close(tfd)
        os.close(cfd)


def verify_live_symlink_dir(name: str, eco: str, target_path: str, expected_set: set[str]) -> None:
    expanded = expand_home(target_path)

    try:
        lst = os.lstat(expanded)
    except OSError as e:
        if e.errno == errno.ELOOP:
            fail(f"{name}/{eco}: {target_path} の解決中に循環symlink(ELOOP)を検出した")
        else:
            fail(f"{name}/{eco}: {target_path} は実ディレクトリではない(symlinkか不在、make <ecosystem>/install の実行漏れの可能性)")
        return

    if stat.S_ISLNK(lst.st_mode):
        try:
            os.path.realpath(expanded, strict=True)
        except OSError as e:
            raw_link = safe_readlink(expanded)
            if e.errno == errno.ELOOP:
                fail(f"{name}/{eco}: {target_path} は循環symlink(ELOOP)(リンク先 {raw_link} がループしている、実ディレクトリでなければならない)")
            else:
                fail(f"{name}/{eco}: {target_path} はdangling symlink(リンク先 {raw_link} が存在しない、実ディレクトリでなければならない)")
            return
        fail(f"{name}/{eco}: {target_path} は実ディレクトリではない(symlinkか不在、make <ecosystem>/install の実行漏れの可能性)")
        return

    if not stat.S_ISDIR(lst.st_mode):
        fail(f"{name}/{eco}: {target_path} は実ディレクトリではない(symlinkか不在、make <ecosystem>/install の実行漏れの可能性)")
        return

    try:
        dir_fd = os.open(expanded, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError as e:
        if e.errno == errno.ELOOP:
            fail(f"{name}/{eco}: {target_path} の解決中に循環symlink(ELOOP)を検出した")
        else:
            fail(f"{name}/{eco}: {target_path} は実ディレクトリではない(symlinkか不在、make <ecosystem>/install の実行漏れの可能性)")
        return

    stale = []
    try:
        try:
            expanded_real = os.path.realpath(expanded, strict=True)
            real_st = os.stat(expanded_real)
        except OSError as e:
            if e.errno == errno.ELOOP:
                fail(f"{name}/{eco}: {target_path} の解決中に循環symlink(ELOOP)を検出した")
            else:
                fail(f"{name}/{eco}: {target_path} は実ディレクトリではない(symlinkか不在、make <ecosystem>/install の実行漏れの可能性)")
            return
        if not os.path.samestat(os.fstat(dir_fd), real_st):
            fail(f"{name}/{eco}: {target_path} は実ディレクトリではない(symlinkか不在、make <ecosystem>/install の実行漏れの可能性)")
            return
        with os.scandir(dir_fd) as it:
            entries = sorted(it, key=lambda e: e.name)
        for ent in entries:
            if not ent.is_symlink():
                continue
            if ent.name in expected_set:
                continue
            raw_t = safe_readlink(ent.name, dir_fd=dir_fd)
            if not raw_t:
                continue
            target_abs = os.path.realpath(os.path.join(expanded_real, raw_t))
            if not (path_in_base(target_abs, live_root_real) or path_in_base(target_abs, root_real)):
                continue
            try:
                os.stat(ent.name, dir_fd=dir_fd)
                stale.append(ent.name)
            except OSError as e:
                if e.errno == errno.ELOOP:
                    stale.append(f"{ent.name}(loop)")
                else:
                    stale.append(f"{ent.name}(dangling)")
    finally:
        os.close(dir_fd)

    if stale:
        fail(f"{name}/{eco}: {target_path} にリポジトリ側で不要になったsymlinkが残っている: {' '.join(stale)}(make <ecosystem>/install の再実行漏れ)")
        return
    pass_msg(f"{name}/{eco}: {target_path} は実ディレクトリ(古いエントリ無し)")


def verify_live_regular_file(name: str, eco: str, target_path: str, perm: str) -> None:
    expanded = expand_home(target_path)
    dir_fd = -1
    try:
        if target_path.startswith("$HOME/"):
            rel_after_home = target_path[len("$HOME/"):]
            raw_parts = rel_after_home.split("/")
            if not raw_parts or any(p in ("", ".", "..") for p in raw_parts):
                fail(f"{name}/{eco}: {target_path} に不正なパス要素が含まれている")
                return
            parent_parts = raw_parts[:-1]
            base_name = raw_parts[-1]
            if not home:
                fail(f"{name}/{eco}: HOME が未設定のため {target_path} を検証できない")
                return
            # Traverse parent components strictly below $HOME (never O_NOFOLLOW $HOME or /tmp ancestors).
            dir_fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY)
            for comp in parent_parts:
                try:
                    next_fd = os.open(
                        comp,
                        os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                        dir_fd=dir_fd,
                    )
                except OSError as e:
                    if e.errno in (errno.ELOOP, errno.ENOTDIR):
                        try:
                            comp_lst = os.lstat(comp, dir_fd=dir_fd)
                        except OSError:
                            comp_lst = None
                        if comp_lst is not None and stat.S_ISLNK(comp_lst.st_mode):
                            try:
                                os.stat(comp, dir_fd=dir_fd)
                            except OSError as se:
                                if se.errno == errno.ELOOP:
                                    fail(f"{name}/{eco}: {target_path} の解決中に循環symlink(ELOOP)を検出した")
                                    return
                            fail(f"{name}/{eco}: {target_path} の親ディレクトリにsymlinkが含まれている(実ディレクトリでなければならない)")
                            return
                    raise
                os.close(dir_fd)
                dir_fd = next_fd
            lst = os.lstat(base_name, dir_fd=dir_fd)
        else:
            parent_dir, base_name = os.path.split(expanded)
            if parent_dir and base_name:
                dir_fd = os.open(parent_dir, os.O_RDONLY | os.O_DIRECTORY)
                lst = os.lstat(base_name, dir_fd=dir_fd)
            else:
                lst = os.lstat(expanded)
    except OSError as e:
        if e.errno == errno.ELOOP:
            fail(f"{name}/{eco}: {target_path} の解決中に循環symlink(ELOOP)を検出した")
        else:
            fail(f"{name}/{eco}: {target_path} が存在しないか通常ファイルではない(make <ecosystem>/install の実行漏れの可能性)")
        return
    finally:
        if dir_fd >= 0:
            os.close(dir_fd)

    if stat.S_ISLNK(lst.st_mode):
        fail(f"{name}/{eco}: {target_path} がsymlinkになっている(通常ファイルでなければならない)")
        return

    if not stat.S_ISREG(lst.st_mode):
        fail(f"{name}/{eco}: {target_path} が存在しないか通常ファイルではない(make <ecosystem>/install の実行漏れの可能性)")
        return

    if lst.st_nlink != 1:
        fail(f"{name}/{eco}: {target_path} がハードリンクされている(st_nlink={lst.st_nlink}、通常ファイル単体でなければならない)")
        return

    if lst.st_uid != os.getuid():
        fail(f"{name}/{eco}: {target_path} の所有者uid={lst.st_uid} が実行ユーザー({os.getuid()})と一致しない")
        return

    actual_mode = stat.S_IMODE(lst.st_mode)
    actual = format(actual_mode, "o")
    if perm:
        try:
            expected_mode = int(perm, 8)
        except ValueError:
            fail(f"{name}/{eco}: manifest の perm '{perm}' が不正な8進数")
            return
        if actual_mode != expected_mode:
            fail(f"{name}/{eco}: {target_path} のpermが {actual} (期待値 {perm})")
            return

    suffix = f" (perm {perm})" if perm else ""
    pass_msg(f"{name}/{eco}: {target_path} は通常ファイル{suffix}")


def names_from_source(src: dict) -> list[str]:
    src_dir = src["dir"]
    ok_dir, d = is_within_real(root_real, src_dir, allow_equal=False)
    if not ok_dir:
        raise ValueError(f"source dir '{src_dir}' escapes repository root")
    if "list" in src:
        src_list = src["list"]
        ok_list, list_path = is_within_real(root_real, src_list, allow_equal=False)
        if not ok_list:
            raise ValueError(f"source list '{src_list}' escapes repository root")
        out = []
        with open(list_path, encoding="utf-8") as f:
            for line in f:
                n = "".join(line.split("#", 1)[0].split())
                if not n:
                    continue
                if "/" in n or "\\" in n or n in (".", "..") or os.path.isabs(n):
                    raise ValueError(f"{src_list} contains invalid path traversal entry '{n}'")
                ok_entry, p = is_within_real(d, n, allow_equal=False)
                if not ok_entry:
                    raise ValueError(f"{src_list} contains invalid path traversal entry '{n}'")
                try:
                    os.stat(p)
                except OSError as e:
                    if os.path.lexists(p):
                        if e.errno == errno.ELOOP:
                            raise ValueError(f"{src_list} names '{n}' which is a circular symlink (ELOOP) under {src_dir}")
                        raise ValueError(f"{src_list} names '{n}' which is a dangling symlink under {src_dir}")
                    raise ValueError(f"{src_list} names '{n}' but {src_dir}/{n} does not exist")
                out.append(n)
        return out

    marker = src["marker"]
    if "/" in marker or "\\" in marker or marker in (".", ".."):
        raise ValueError(f"invalid marker '{marker}'")
    found = []
    with os.scandir(d) as it:
        for ent in it:
            if ent.is_dir(follow_symlinks=True):
                mp = os.path.join(ent.path, marker)
                if os.path.isfile(mp):
                    found.append(ent.name)
    return sorted(found)


try:
    with open(manifest_path, encoding="utf-8") as f:
        m = strict_json_loads(f.read())
    if not isinstance(m, dict) or not isinstance(m.get("entries"), list):
        raise ValueError("manifest must be a JSON object with an 'entries' list")
    entries = m["entries"]
except Exception as e:
    print(f"FAIL: manifest のパースに失敗した: {e}", file=sys.stderr)
    sys.exit(2)

matched_targets = 0
for entry in entries:
    name = entry["name"]
    canonical = entry.get("canonical", "")
    for eco, t in entry["targets"].items():
        if only and eco != only:
            continue
        matched_targets += 1
        mode = t["mode"]
        target_path = t["path"]
        if mode == "live-symlink":
            verify_live_symlink(name, eco, target_path, canonical)
        elif mode == "repo-canonical":
            verify_repo_canonical(name, eco, target_path, canonical)
        elif mode == "host-symlink":
            verify_host_symlink(name, eco, target_path, canonical)
        elif mode == "live-symlink-dir":
            try:
                pairs = [(n, src["dir"]) for src in t["sources"] for n in names_from_source(src)]
            except (OSError, KeyError, ValueError) as e:
                fail(f"{name}/{eco}: {e}")
                continue
            seen = [n for n, _ in pairs]
            dup = sorted(k for k, c in Counter(seen).items() if c > 1)
            if dup:
                fail(f"{name}/{eco}: entry names in more than one source: {' '.join(dup)}")
                continue
            verify_live_symlink_dir(name, eco, target_path, set(seen))
            for n, d in pairs:
                verify_live_symlink(name, eco, f"{target_path}/{n}", f"{d}/{n}")
        elif mode == "live-regular-file":
            verify_live_regular_file(name, eco, target_path, t.get("perm", ""))
        elif mode == "generate":
            script = t.get("script", "")
            ok_target, _ = is_within_real(root_real, target_path, allow_equal=False)
            ok_script, _ = is_within_real(root_real, script, allow_equal=False)
            if not ok_target or not ok_script:
                fail(f"{name}/{eco}: generate path/script がリポジトリ外を指している(path traversal)")
                continue
            gen_tasks.append((name, eco, target_path, script))
            live_path = t.get("live_path", "")
            if live_path:
                verify_live_symlink(name, f"{eco} (live)", live_path, target_path)
        else:
            fail(f"{name}/{eco}: 未知のmode '{mode}'")

if only and matched_targets == 0:
    print(f"FAIL: SYNC_VERIFY_ONLY={only} に該当するtargetが manifest に無い", file=sys.stderr)
    sys.exit(2)
if matched_targets == 0:
    print("FAIL: manifest から検証対象 entry を1件も抽出できなかった", file=sys.stderr)
    sys.exit(2)

# Run generate scripts directly via subprocess.run, memoizing only the verdict per unique abs_script.
gen_cache: dict[str, tuple[str, str]] = {}
for name, eco, target_path, script in gen_tasks:
    abs_script = os.path.join(root_real, script)
    if abs_script not in gen_cache:
        if not (os.path.isfile(abs_script) and os.access(abs_script, os.X_OK)):
            gen_cache[abs_script] = ("not_exec", "")
        else:
            try:
                proc = subprocess.run(
                    [abs_script, "--check"],
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    text=True,
                    errors="replace",
                )
            except OSError as e:
                gen_cache[abs_script] = ("fail", str(e))
            else:
                if proc.returncode == 0:
                    gen_cache[abs_script] = ("ok", "")
                else:
                    combined = (proc.stdout or "") + (proc.stderr or "")
                    gen_cache[abs_script] = ("fail", combined.replace("\n", " ").strip())
    verdict, detail = gen_cache[abs_script]
    if verdict == "not_exec":
        fail(f"{name}/{eco}: 生成スクリプト {script} が実行可能ではない")
    elif verdict == "ok":
        pass_msg(f"{name}/{eco}: {target_path} は {script} と同期済み")
    else:
        fail(f"{name}/{eco}: {target_path} が {script} の生成物と乖離している({detail})")

print("---", flush=True)
if py_fails > 0:
    print(f"sync-verify: {py_fails} 件のFAILあり", file=sys.stderr)
    sys.exit(1)
print("sync-verify: 全entry PASS")
sys.exit(0)
PY
py_status=$?
if [ "$py_status" -eq 0 ]; then
  exit 0
elif [ "$py_status" -eq 1 ] || [ "$py_status" -eq 2 ]; then
  exit 1
else
  echo "FAIL: manifest のパースに失敗した(python3 exit=$py_status)" >&2
  exit 1
fi
