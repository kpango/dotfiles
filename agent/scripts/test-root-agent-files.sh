#!/usr/bin/env bash
# The repo-root AGENTS.md is the single project body (a regular file); CLAUDE.md and GEMINI.md must be
# symlinks to it (no copies that can drift).
# A tool that rewrites one of them as a regular file (e.g. `trail init`) is caught here.
set -euo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BODY_REL="AGENTS.md"
fails=0
fail() { echo "FAIL: $1"; fails=$((fails + 1)); }

if [ -f "$ROOT/$BODY_REL" ] && [ ! -L "$ROOT/$BODY_REL" ]; then
    echo "PASS: $BODY_REL is a regular file"
else
    fail "$BODY_REL must be a regular file"
fi
body_real="$(readlink -f "$ROOT/$BODY_REL")"

for f in CLAUDE.md GEMINI.md; do
    file_fail=0
    file_fail_msg() {
        fail "$1"
        file_fail=$((file_fail + 1))
    }
    if [ ! -L "$ROOT/$f" ]; then
        file_fail_msg "$f must be a symlink to $BODY_REL (it is not a symlink)"
        continue
    fi
    raw_target="$(readlink "$ROOT/$f")"
    if [ "$raw_target" != "$BODY_REL" ]; then
        file_fail_msg "$f symlink target is '$raw_target', want relative '$BODY_REL'"
    fi
    resolved_target="$(readlink -f "$ROOT/$f")"
    if [ "$resolved_target" != "$body_real" ]; then
        file_fail_msg "$f resolves to $resolved_target, want $body_real"
    fi
    # tracked as a symlink (mode 120000) with relative blob target, not a file copy
    if git -C "$ROOT" ls-files --error-unmatch -- "$f" >/dev/null 2>&1; then
        mode="$(git -C "$ROOT" ls-files -s -- "$f" | awk '{print $1}')"
        if [ "$mode" != "120000" ]; then
            file_fail_msg "$f is tracked with mode $mode, want 120000 (symlink)"
        else
            blob_target="$(git -C "$ROOT" cat-file -p ":$f" 2>/dev/null || true)"
            if [ "$blob_target" != "$BODY_REL" ]; then
                file_fail_msg "$f git index symlink blob is '$blob_target', want '$BODY_REL'"
            fi
        fi
    fi
    if [ "$file_fail" -eq 0 ]; then
        echo "PASS: $f -> $BODY_REL (relative symlink, mode 120000)"
    fi
done

if grep -q 'one body, one root' "$ROOT/$BODY_REL"; then
    echo "PASS: $BODY_REL contains instruction-file topology note"
else
    fail "$BODY_REL lost its instruction-file topology note"
fi

# Verify trail marker integrity and UTF-8/Unicode/whitespace hygiene on root AGENTS.md.
hygiene_rc=0
python3 -I -B - "$ROOT/$BODY_REL" <<'PY' || hygiene_rc=$?
import re
import sys
import unicodedata

path = sys.argv[1]
errs: list[str] = []

with open(path, "rb") as f:
    raw = f.read()

if raw.startswith(b"\xef\xbb\xbf"):
    errs.append("detected leading UTF-8 BOM")
if b"\x00" in raw:
    errs.append("detected NUL byte")
if b"\r\n" in raw:
    errs.append("detected CRLF line endings")
elif b"\r" in raw:
    errs.append("detected lone CR line ending")
if not raw.endswith(b"\n") or raw.endswith(b"\n\n"):
    errs.append("must end with exactly one LF")

try:
    text = raw.decode("utf-8")
except UnicodeDecodeError as e:
    errs.append(f"invalid UTF-8 ({e})")
    text = ""

if text:
    if not unicodedata.is_normalized("NFC", text):
        errs.append("not UTF-8 NFC normalized")
    for idx, ch in enumerate(text):
        cp = ord(ch)
        if cp == 0xFEFF:
            errs.append(f"mid-file BOM U+FEFF at char {idx}")
            break
        if (0x202A <= cp <= 0x202E) or (0x2066 <= cp <= 0x2069) or (0x200E <= cp <= 0x200F):
            errs.append(f"BiDi control U+{cp:04X} at char {idx}")
            break
        if (0x200B <= cp <= 0x200D) or cp == 0x00AD:
            errs.append(f"invisible/soft-hyphen U+{cp:04X} at char {idx}")
            break
        if 0xE0000 <= cp <= 0xE007F:
            errs.append(f"Unicode Tag char U+{cp:04X} at char {idx}")
            break
        if (0xFE00 <= cp <= 0xFE0F) or (0xE0100 <= cp <= 0xE01EF):
            errs.append(f"Variation Selector U+{cp:04X} at char {idx}")
            break

    lines = text.splitlines()
    for lineno, line in enumerate(lines, 1):
        if line != line.rstrip(" \t"):
            errs.append(f"trailing whitespace on line {lineno}")
            break

    # Standalone trail markers (outside fenced code blocks)
    fence_char = ""
    fence_len = 0
    fence_re = re.compile(r"^\s*(`{3,}|~{3,})")
    start_lines: list[int] = []
    end_lines: list[int] = []
    notes_lines: list[int] = []

    for lineno, line in enumerate(lines, 1):
        if fence_char:
            s = line.strip()
            if len(s) >= fence_len and set(s) == {fence_char}:
                fence_char = ""
                fence_len = 0
            continue
        mf = fence_re.match(line)
        if mf:
            tok = mf.group(1)
            fence_char = tok[0]
            fence_len = len(tok)
            continue
        stripped = line.strip()
        if stripped == "<!-- trail:start -->":
            start_lines.append(lineno)
        elif stripped == "<!-- trail:end -->":
            end_lines.append(lineno)
        if "**Trail-Code notes**" in line:
            notes_lines.append(lineno)

    if len(start_lines) != 1:
        errs.append(f"expected exactly 1 standalone <!-- trail:start -->, found {len(start_lines)} ({start_lines})")
    if len(end_lines) != 1:
        errs.append(f"expected exactly 1 standalone <!-- trail:end -->, found {len(end_lines)} ({end_lines})")
    if len(start_lines) == 1 and len(end_lines) == 1:
        if start_lines[0] >= end_lines[0]:
            errs.append(f"trail:start (L{start_lines[0]}) must precede trail:end (L{end_lines[0]})")
        if not notes_lines:
            errs.append("missing '**Trail-Code notes**' section outside trail markers")
        elif any(ln <= end_lines[0] for ln in notes_lines):
            errs.append(f"'**Trail-Code notes**' (L{notes_lines}) must appear strictly after <!-- trail:end --> (L{end_lines[0]})")

if errs:
    for e in errs:
        print(f"FAIL: AGENTS.md: {e}")
    sys.exit(1)

print("PASS: AGENTS.md trail markers balanced & UTF-8/NFC/whitespace hygiene clean")
PY
if [ "$hygiene_rc" -ne 0 ]; then
    fails=$((fails + 1))
fi

[ "$fails" -eq 0 ] || { echo "test-root-agent-files: $fails FAIL"; exit 1; }
echo "test-root-agent-files: 全テストPASS"
