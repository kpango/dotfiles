#!/usr/bin/env bash
# swarm-evolve の Drafter/Checker 独立性を構造的に隔離する(SWARM.md §2 既知の未機械化ギャップ:
# 「Drafterの主観的理由づけをCheckerに渡すこと」の禁止が現状prompt指示のみで機械強制が無い)。
# draft Markdown から指定した提案の `evidence`/`target`/`diff_type`/diff コードブロックのみを
# 機械的に抜き出し、`pattern`(Drafterの理由づけ)を含む地の文は一切出力しない。呼び出し側
# (swarm-evolve本体)はこのスクリプトの出力だけをCheckerへ渡す — draft全体やpattern文言を
# 手で編集して渡す余地を無くす。
# usage: extract-checker-input.sh <draft.md> <heading-substring>
set -euo pipefail

draft="${1:?usage: extract-checker-input.sh <draft.md> <heading-substring>}"
heading="${2:?usage: extract-checker-input.sh <draft.md> <heading-substring>}"

if [ -L "$draft" ]; then
  echo "UNREADABLE: draft file '$draft' is a symlink (refused)" >&2
  exit 1
fi
if [ ! -e "$draft" ]; then
  echo "NOT_FOUND: draft file '$draft' does not exist" >&2
  exit 1
fi
if [ ! -f "$draft" ]; then
  echo "UNREADABLE: draft file '$draft' is not a regular file" >&2
  exit 1
fi

env \
  -u PYTHONPATH -u PYTHONHOME -u PYTHONSTARTUP -u PYTHONINSPECT \
  -u PYTHONUSERBASE -u PYTHONWARNINGS -u PYTHONDEBUG \
  -u LD_PRELOAD -u LD_LIBRARY_PATH \
  python3 -I -B - "$draft" "$heading" <<'PYEOF'
import os
import re
import stat
import sys

MAX_BYTES = 2 * 1024 * 1024
FENCE_OPEN_RE = re.compile(r"^([ ]{0,3})(`{3,}|~{3,})(.*)$")
HEADING_RE = re.compile(r"^[ ]{0,3}#{1,6}(?:\s|$)")

KEEP_BULLETS = ("- **evidence**", "- **target**", "- **diff_type**")
DROP_BULLETS = ("- **pattern**",)


def read_regular_text(path: str) -> str:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(path, flags)
    except OSError as exc:
        print(f"UNREADABLE: cannot open draft file '{path}': {exc}", file=sys.stderr)
        sys.exit(1)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            print(f"UNREADABLE: draft file '{path}' is not a regular file", file=sys.stderr)
            sys.exit(1)
        if st.st_size > MAX_BYTES:
            print(
                f"UNREADABLE: draft file '{path}' exceeds {MAX_BYTES} bytes",
                file=sys.stderr,
            )
            sys.exit(1)
        chunks = []
        total = 0
        while total <= MAX_BYTES:
            chunk = os.read(fd, min(65536, MAX_BYTES + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        if total > MAX_BYTES:
            print(
                f"UNREADABLE: draft file '{path}' exceeds {MAX_BYTES} bytes",
                file=sys.stderr,
            )
            sys.exit(1)
        raw = b"".join(chunks)
    except OSError as exc:
        print(f"UNREADABLE: read error on draft file '{path}': {exc}", file=sys.stderr)
        sys.exit(1)
    finally:
        os.close(fd)
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        print(f"UNREADABLE: invalid UTF-8 in draft file '{path}': {exc}", file=sys.stderr)
        sys.exit(1)
    return text.replace("\r\n", "\n").replace("\r", "\n")


def match_open_fence(line: str):
    m = FENCE_OPEN_RE.match(line)
    if not m:
        return None
    fence = m.group(2)
    info = m.group(3)
    fence_char = fence[0]
    # CommonMark 4.5: backtick code fence info strings cannot contain backticks.
    if fence_char == "`" and "`" in info:
        return None
    return fence_char, len(fence), info.strip()


def is_close_fence(line: str, fence_char: str, fence_len: int) -> bool:
    m = FENCE_OPEN_RE.match(line)
    if not m:
        return False
    fence = m.group(2)
    rest = m.group(3)
    if fence[0] != fence_char or len(fence) < fence_len:
        return False
    return rest.strip(" \t") == ""


def split_h2_sections(lines):
    sections = []
    current = None
    fence_char = None
    fence_len = 0
    for line in lines:
        if fence_char is not None:
            if current is not None:
                current.append(line)
            if is_close_fence(line, fence_char, fence_len):
                fence_char = None
                fence_len = 0
            continue
        opened = match_open_fence(line)
        if opened is not None:
            fence_char, fence_len, _ = opened
            if current is not None:
                current.append(line)
            continue
        if line.startswith("## "):
            current = [line]
            sections.append(current)
        elif current is not None:
            current.append(line)
    return sections


def select_section(sections, heading: str):
    matches = [sec for sec in sections if heading in sec[0][3:]]
    if not matches:
        print(f"NOT_FOUND: no '## ' heading contains '{heading}'", file=sys.stderr)
        sys.exit(1)
    if len(matches) == 1:
        return matches[0]
    exact = [sec for sec in matches if sec[0][3:].strip() == heading.strip()]
    if len(exact) == 1:
        return exact[0]
    boundary_re = re.compile(
        r"(?<![A-Za-z0-9_])" + re.escape(heading) + r"(?![A-Za-z0-9_])"
    )
    bounded = [sec for sec in matches if boundary_re.search(sec[0][3:])]
    if len(bounded) == 1:
        return bounded[0]
    print(
        f"WARNING: multiple '## ' headings contain '{heading}' ({len(matches)} matches); using first match",
        file=sys.stderr,
    )
    return matches[0]


draft_path, heading = sys.argv[1], sys.argv[2]
text = read_regular_text(draft_path)
sections = split_h2_sections(text.split("\n"))
target_lines = select_section(sections, heading)

out = []
fence_char = None
fence_len = 0
keep_fence = False
in_kept_bullet = False
has_evidence = False
has_diff_block = False

for idx, line in enumerate(target_lines):
    if fence_char is not None:
        if keep_fence:
            out.append(line)
        if is_close_fence(line, fence_char, fence_len):
            fence_char = None
            fence_len = 0
            keep_fence = False
        continue

    opened = match_open_fence(line)
    if opened is not None:
        in_kept_bullet = False
        fence_char, fence_len, info = opened
        lang = info.split()[0].lower() if info else ""
        keep_fence = lang == "diff"
        if keep_fence:
            has_diff_block = True
            out.append(line)
        continue

    if idx == 0 and line.startswith("## "):
        out.append(line)
        continue

    stripped = line.strip()
    if stripped == "":
        in_kept_bullet = False
        continue

    if HEADING_RE.match(line):
        in_kept_bullet = False
        continue

    is_indented = bool(line) and line[0] in (" ", "\t")

    if not is_indented:
        if stripped.startswith(KEEP_BULLETS):
            in_kept_bullet = True
            if stripped.startswith("- **evidence**"):
                has_evidence = True
            out.append(line)
            continue
        if stripped.startswith(DROP_BULLETS) or stripped.startswith("- **"):
            in_kept_bullet = False
            continue
        # Non-indented non-continuation line (prose, unlabelled bullet, etc.) terminates kept bullet.
        in_kept_bullet = False
        continue

    if stripped.startswith(DROP_BULLETS):
        in_kept_bullet = False
        continue

    if in_kept_bullet:
        out.append(line)
        continue

result = "\n".join(out)
# evidence bullet と diff コードブロックはCheckerが判定するための最重要2要素であり、draftが
# proposed_diffの規約(pattern/evidence/target/diff_type/proposed_diff)に従っていない場合
# (例: 散文の「実装概要」節で書かれている等)、この2つが欠落したまま無警告でCheckerへ渡ってしまう
# (実際にこのミッションのround 11 draftで発生した自己適用ギャップ)。欠落時はstderrへ警告する
# (fail-openで出力自体は続ける — Checker側が気づいて呼び出し元へ差し戻す判断材料にする)。
if not has_evidence or not has_diff_block:
    missing = []
    if not has_evidence:
        missing.append("evidence bullet")
    if not has_diff_block:
        missing.append("diff code block")
    print(
        f"WARNING: extraction for '{heading}' is missing {' and '.join(missing)} — "
        f"draft may not follow the pattern/evidence/target/diff_type/proposed_diff schema "
        f"(swarm-evolve/SKILL.md Step 2). Checker input may be insufficient to judge.",
        file=sys.stderr,
    )

print(result)
PYEOF
