#!/usr/bin/env bash
# agent/SYSTEM-<tool>-supplement.md(ツール固有: アイデンティティ宣言・冒頭のBehavioral/Operational
# Directives)+ agent/SYSTEM.md(汎用コア: 全ツール共通のSecurity/Teamwork-Preview/Deterministic
# Tool Supremacy)を連結して pi/SYSTEM.md・agy/SYSTEM.md(実体ファイル)を機械生成する。
#
# agent/scripts/gen-tool-agents.sh(AGENTS.md用)と連結順が逆(こちらは supplement が先、core が後)
# なのは意図的: システムプロンプトは「あなたは<ツール名>である」という自己同一化の宣言が
# 常に先頭に来る必要があるため、ツール名を持たない汎用コアを先頭には置けない。
#
# claude には対応する SYSTEM.md 相当ファイルが無い(Claude Codeのsystem promptはユーザーが
# 永続ファイルで上書きする仕組みを持たず、`--append-system-prompt`という都度指定のCLIフラグのみ
# — 2026-09-03、code.claude.com/docs/en/memory実査で確認: 「CLAUDE.md content is delivered as
# a user message after the system prompt, not as part of the system prompt itself」)。
# hermes は SOUL.md を使用するため、SYSTEM.md 生成は pi/agy の2ツールのみが対象。
#
# usage: agent/scripts/gen-tool-system.sh [pi|agy|all] [--check]
#   第1引数省略時は "all"(pi・agy両方を対象)。
#   --check: 書き込みは行わず、対象の現行 <tool>/SYSTEM.md との差分有無のみを報告する
#            (exit 1 = 差分あり)。
#
# agent/sync-manifest.json の generate モードは「1 target = 1 script」の呼び出し契約
# (sync-verify.sh が `$script --check` を引数無しで呼ぶ)であるため、pi/agy それぞれの
# manifest entry からは本体を直接ではなく agent/scripts/gen-system-md-for-pi.sh /
# agent/scripts/gen-system-md-for-agy.sh という薄いラッパー経由で呼ぶ
# (agent/scripts/gen-agents-md-for-{pi,agy}.sh と同じパターン)。
set -euo pipefail
export LC_ALL=C TZ=UTC PYTHONUTF8=1

script_dir="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd -P "$script_dir/../.." && pwd)"
core="$root/agent/SYSTEM.md"
# shellcheck source=agent/scripts/harness-check-lib.sh
source "$script_dir/harness-check-lib.sh"

# 引数検証(usage・$#検査・--check特例・case文)は harness-check-lib.sh の
# harness_parse_tool_args に集約されている(gen-tool-agents.sh と重複していた約25行)。
harness_parse_tool_args "$0" "$@"
target_arg="$HARNESS_TARGET_ARG"
check_only="$HARNESS_CHECK_ONLY"

render_validated_system() {
    local tool="$1" supp_path="$2" core_path="$3"
    python3 -I -B - "$tool" "$supp_path" "$core_path" <<'PY'
import os
import stat
import sys
import unicodedata

TRAILING_WS = " \t\u00a0\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u3000"


def find_forbidden_unicode(text: str) -> str | None:
    for idx, ch in enumerate(text):
        cp = ord(ch)
        if cp == 0xFEFF:
            return f"BOM U+FEFF at char {idx}"
        if (0x00 <= cp <= 0x1F and cp not in (0x09, 0x0A)) or cp == 0x7F:
            return f"C0/DEL control U+{cp:04X} at char {idx}"
        if 0x80 <= cp <= 0x9F:
            return f"C1 control U+{cp:04X} at char {idx}"
        if (
            cp == 0x061C
            or (0x202A <= cp <= 0x202E)
            or (0x2066 <= cp <= 0x2069)
            or (0x200E <= cp <= 0x200F)
        ):
            return f"BiDi control U+{cp:04X} at char {idx}"
        if (
            (0x200B <= cp <= 0x200D)
            or cp in (0x00AD, 0x034F, 0x180E)
            or (0x2060 <= cp <= 0x2064)
        ):
            return f"invisible char U+{cp:04X} at char {idx}"
        if cp in (0x115F, 0x1160, 0x3164, 0xFFA0):
            return f"Hangul filler U+{cp:04X} at char {idx}"
        if cp in (0x2028, 0x2029):
            return f"Unicode line/paragraph separator U+{cp:04X} at char {idx}"
        if 0xE0000 <= cp <= 0xE007F:
            return f"Unicode Tag char U+{cp:04X} at char {idx}"
        if (0xFE00 <= cp <= 0xFE0F) or (0xE0100 <= cp <= 0xE01EF):
            return f"Variation Selector U+{cp:04X} at char {idx}"
        if (0xFDD0 <= cp <= 0xFDEF) or (cp & 0xFFFF) in (0xFFFE, 0xFFFF):
            return f"Unicode noncharacter U+{cp:04X} at char {idx}"
    return None


def read_validated_source(path: str) -> str:
    flags = os.O_RDONLY
    for name in ("O_NOFOLLOW", "O_NONBLOCK", "O_CLOEXEC"):
        flags |= getattr(os, name, 0)
    try:
        fd = os.open(path, flags)
    except OSError as exc:
        raise ValueError(f"cannot safely open canonical source {path}: {exc.strerror or exc}") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"canonical source is not a regular file: {path}")
        chunks: list[bytes] = []
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            chunks.append(chunk)
        raw = b"".join(chunks)
    finally:
        os.close(fd)

    if raw.startswith(b"\xef\xbb\xbf"):
        raise ValueError(f"UTF-8 BOM detected in canonical source: {path}")
    if b"\x00" in raw:
        raise ValueError(f"NUL byte detected in canonical source: {path}")
    if b"\r\n" in raw:
        raise ValueError(f"CRLF line ending detected in canonical source: {path}")
    if b"\r" in raw:
        raise ValueError(f"lone CR line ending detected in canonical source: {path}")
    if not raw.endswith(b"\n") or raw.endswith(b"\n\n"):
        raise ValueError(f"canonical source must end with exactly one LF: {path}")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError(f"invalid UTF-8 in canonical source {path}: {exc}") from exc
    bad = find_forbidden_unicode(text)
    if bad is not None:
        raise ValueError(f"forbidden Unicode in canonical source {path}: {bad}")
    if not unicodedata.is_normalized("NFC", text):
        raise ValueError(f"canonical source is not UTF-8 NFC normalized: {path}")
    for lineno, line in enumerate(text[:-1].split("\n"), 1):
        if line != line.rstrip(TRAILING_WS):
            raise ValueError(f"trailing whitespace in canonical source {path} at line {lineno}")
    return text


def main() -> int:
    tool, supp_path, core_path = sys.argv[1], sys.argv[2], sys.argv[3]
    try:
        supp_text = read_validated_source(supp_path)
        core_text = read_validated_source(core_path)
    except ValueError as exc:
        sys.stderr.write(f"ERROR: {exc}\n")
        return 1
    footer = (
        "> Generated file — do not edit directly. Canonical sources:\n"
        f"> `agent/SYSTEM-{tool}-supplement.md` + `agent/SYSTEM.md`.\n"
        f"> Regenerate with `agent/scripts/gen-tool-system.sh {tool}`.\n"
    )
    sys.stdout.write(f"{supp_text}\n{core_text}\n{footer}")
    return 0


raise SystemExit(main())
PY
}

gen_one() {
    local tool="$1" dst="$2"
    local supplement="$root/agent/SYSTEM-${tool}-supplement.md"
    local generated
    if ! generated="$(render_validated_system "$tool" "$supplement" "$core")"; then
        return 1
    fi
    harness_sync_generated_file "$generated" "$dst" "$check_only" \
        "$dst は agent/SYSTEM-${tool}-supplement.md + agent/SYSTEM.md と同期済み"
}

fail=0
case "$target_arg" in
    pi) gen_one "pi" "$root/agent/harnesses/pi/SYSTEM.md" || fail=1 ;;
    agy) gen_one "agy" "$root/agent/harnesses/agy/SYSTEM.md" || fail=1 ;;
    all)
        gen_one "pi" "$root/agent/harnesses/pi/SYSTEM.md" || fail=1
        gen_one "agy" "$root/agent/harnesses/agy/SYSTEM.md" || fail=1
        ;;
    *)
        echo "usage: $0 [pi|agy|all] [--check]" >&2
        exit 2
        ;;
esac

exit "$fail"
