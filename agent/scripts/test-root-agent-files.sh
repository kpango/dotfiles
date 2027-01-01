#!/usr/bin/env bash
# The repo-root AGENTS.md is the single project body (a regular file); CLAUDE.md and GEMINI.md must be
# symlinks to it (no copies that can drift).
# A tool that rewrites one of them as a regular file (e.g. `trail init`) is caught here.
set -euo pipefail

unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY \
    GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT \
    GIT_CONFIG_SYSTEM
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_ATTR_NOSYSTEM=1

SCRIPT_PATH="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BODY_REL="AGENTS.md"

verify_root() {
    local target_root="$1"
    local fails=0
    local body_real=""
    local f file_fail raw_target resolved_target mode blob_target hygiene_rc

    fail() { echo "FAIL: $1"; fails=$((fails + 1)); }

    if [ -f "$target_root/$BODY_REL" ] && [ ! -L "$target_root/$BODY_REL" ]; then
        echo "PASS: $BODY_REL is a regular file"
    else
        fail "$BODY_REL must be a regular file"
    fi
    body_real="$(readlink -f "$target_root/$BODY_REL" 2>/dev/null || true)"

    for f in CLAUDE.md GEMINI.md; do
        file_fail=0
        file_fail_msg() {
            fail "$1"
            file_fail=$((file_fail + 1))
        }
        if [ ! -L "$target_root/$f" ]; then
            file_fail_msg "$f must be a symlink to $BODY_REL (it is not a symlink)"
            continue
        fi
        raw_target="$(readlink "$target_root/$f" 2>/dev/null || true)"
        if [ "$raw_target" != "$BODY_REL" ]; then
            file_fail_msg "$f symlink target is '$raw_target', want relative '$BODY_REL'"
        fi
        resolved_target="$(readlink -f "$target_root/$f" 2>/dev/null || true)"
        if [ -z "$body_real" ] || [ -z "$resolved_target" ] || [ "$resolved_target" != "$body_real" ]; then
            file_fail_msg "$f resolves to '${resolved_target:-<unresolved>}', want '${body_real:-<unresolved>}'"
        fi
        # tracked as a symlink (mode 120000) with relative blob target, not a file copy or untracked
        if ! git -C "$target_root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
            file_fail_msg "$f cannot verify git index mode (not a git repository)"
        elif ! git -C "$target_root" ls-files --error-unmatch -- "$f" >/dev/null 2>&1; then
            file_fail_msg "$f is untracked in git (want mode 120000 symlink)"
        else
            mode="$(git -C "$target_root" ls-files -s -- "$f" | awk '{print $1}')"
            if [ "$mode" != "120000" ]; then
                file_fail_msg "$f is tracked with mode $mode, want 120000 (symlink)"
            else
                blob_target="$(git -C "$target_root" cat-file -p ":$f" 2>/dev/null || true)"
                if [ "$blob_target" != "$BODY_REL" ]; then
                    file_fail_msg "$f git index symlink blob is '$blob_target', want '$BODY_REL'"
                fi
            fi
        fi
        if [ "$file_fail" -eq 0 ]; then
            echo "PASS: $f -> $BODY_REL (relative symlink, mode 120000)"
        fi
    done

    if [ -f "$target_root/$BODY_REL" ] && [ ! -L "$target_root/$BODY_REL" ]; then
        if grep -q 'one body, one root' "$target_root/$BODY_REL"; then
            echo "PASS: $BODY_REL contains instruction-file topology note"
        else
            fail "$BODY_REL lost its instruction-file topology note"
        fi
    else
        fail "$BODY_REL cannot verify instruction-file topology note (not a regular file)"
    fi

    # Verify trail marker integrity and UTF-8/Unicode/whitespace hygiene on root AGENTS.md.
    hygiene_rc=0
    python3 -I -B - "$target_root/$BODY_REL" <<'PY' || hygiene_rc=$?
import errno
import os
import re
import stat
import sys
import unicodedata

path = sys.argv[1]
errs: list[str] = []
raw: bytes | None = None

open_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0)
fd = -1
try:
    fd = os.open(path, open_flags)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        errs.append("not a regular file")
    elif st.st_nlink != 1:
        errs.append(f"hardlinked file (st_nlink={st.st_nlink}, want 1)")
    else:
        with os.fdopen(fd, "rb") as f:
            fd = -1
            raw = f.read()
except OSError as exc:
    if exc.errno == errno.ELOOP:
        errs.append("refusing symlink or circular symlink (ELOOP)")
    else:
        errs.append(f"cannot open file ({exc.strerror})")
finally:
    if fd >= 0:
        os.close(fd)

if raw is not None:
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

    return "$([ "$fails" -eq 0 ] && echo 0 || echo 1)"
}

if [ "${1:-}" = "--verify-only" ]; then
    [ "$#" -eq 2 ] || { echo "usage: $0 --verify-only <dir>" >&2; exit 2; }
    verify_root "$2"
    exit $?
fi

live_fails=0
if ! verify_root "$ROOT"; then
    live_fails=1
fi

# Hermetic mktemp -d throwaway git-repo positive + negative GWT fixture suite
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

fixture_fails=0
assert_fx() {
    local desc="$1" cond="$2"
    if [ "$cond" -eq 0 ]; then
        echo "PASS: [fixture] $desc"
    else
        echo "FAIL: [fixture] $desc" >&2
        fixture_fails=$((fixture_fails + 1))
    fi
}

VALID_BODY=$'# Sample Repo\n\n- **Instruction files — one body, one root.**\n\n<!-- trail:start -->\nTrail block body.\n<!-- trail:end -->\n\n**Trail-Code notes**: kept outside markers.\n'

TMPL="$WORK/tmpl"
mkdir -p "$TMPL"
git -C "$TMPL" init -q -b main
git -C "$TMPL" config user.email test@example.com
git -C "$TMPL" config user.name test
git -C "$TMPL" config commit.gpgsign false
printf '%s' "$VALID_BODY" >"$TMPL/AGENTS.md"
ln -s AGENTS.md "$TMPL/CLAUDE.md"
ln -s AGENTS.md "$TMPL/GEMINI.md"
git -C "$TMPL" add AGENTS.md CLAUDE.md GEMINI.md
git -C "$TMPL" commit -q -m init

new_fx() {
    local dest="$WORK/$1"
    cp -a "$TMPL" "$dest"
    printf '%s\n' "$dest"
}

run_fx() {
    fx_rc=0
    fx_out="$(bash "$SCRIPT_PATH" --verify-only "$1" 2>&1)" || fx_rc=$?
}

run_fx_timeout() {
    fx_rc=0
    fx_out="$(timeout 5s bash "$SCRIPT_PATH" --verify-only "$1" 2>&1)" || fx_rc=$?
}

# Positive 1: valid baseline throwaway git repo
fx="$(new_fx pos-valid)"
run_fx "$fx"
assert_fx "valid throwaway git repo exits 0" "$([ "$fx_rc" -eq 0 ] && echo 0 || echo 1)"

# Positive 2: fenced-block decoy containing trail markers and Trail-Code notes
fx="$(new_fx pos-fenced-decoy)"
cat >"$fx/AGENTS.md" <<'EOF'
# Sample Repo

- **Instruction files — one body, one root.**

```markdown
<!-- trail:start -->
<!-- trail:end -->
**Trail-Code notes**
```

~~~text
<!-- trail:start -->
<!-- trail:end -->
**Trail-Code notes**
~~~

<!-- trail:start -->
Real trail block.
<!-- trail:end -->

**Trail-Code notes**: kept strictly after markers.
EOF
run_fx "$fx"
assert_fx "fenced-block decoy positive control exits 0" "$([ "$fx_rc" -eq 0 ] && echo 0 || echo 1)"

# Negative 1: regular-file CLAUDE.md
fx="$(new_fx neg-regular-claude)"
rm -f "$fx/CLAUDE.md"
cp -- "$fx/AGENTS.md" "$fx/CLAUDE.md"
run_fx "$fx"
assert_fx "regular-file CLAUDE.md fails with not a symlink" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"not a symlink"* ]] && echo 0 || echo 1)"

# Negative 2: absolute symlink
fx="$(new_fx neg-abs-symlink)"
ln -sfn "$fx/AGENTS.md" "$fx/CLAUDE.md"
run_fx "$fx"
assert_fx "absolute symlink CLAUDE.md fails with want relative" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"want relative 'AGENTS.md'"* ]] && echo 0 || echo 1)"

# Negative 3: tracked as 100644 in git index
fx="$(new_fx neg-mode-100644)"
blob_sha="$(git -C "$fx" hash-object -w "$fx/AGENTS.md")"
git -C "$fx" update-index --cacheinfo "100644,$blob_sha,CLAUDE.md"
run_fx "$fx"
assert_fx "100644 tracked CLAUDE.md fails with mode 100644" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"tracked with mode 100644, want 120000"* ]] && echo 0 || echo 1)"

# Negative 4: untracked GEMINI.md in git repo (no silent skip)
fx="$(new_fx neg-untracked-gemini)"
git -C "$fx" rm --cached -q GEMINI.md
run_fx "$fx"
assert_fx "untracked GEMINI.md fails (no silent skip)" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"GEMINI.md is untracked in git"* ]] && echo 0 || echo 1)"

# Negative 5: leading UTF-8 BOM
fx="$(new_fx neg-bom)"
python3 -I -B -c 'from pathlib import Path; import sys; p=Path(sys.argv[1]); p.write_bytes(b"\xef\xbb\xbf" + p.read_bytes())' "$fx/AGENTS.md"
run_fx "$fx"
assert_fx "leading UTF-8 BOM rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"UTF-8 BOM"* ]] && echo 0 || echo 1)"

# Negative 6: NUL byte
fx="$(new_fx neg-nul)"
python3 -I -B -c 'from pathlib import Path; import sys; p=Path(sys.argv[1]); p.write_bytes(p.read_bytes().replace(b"body.", b"bo\x00dy."))' "$fx/AGENTS.md"
run_fx "$fx"
assert_fx "NUL byte rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"NUL byte"* ]] && echo 0 || echo 1)"

# Negative 7: CRLF
fx="$(new_fx neg-crlf)"
python3 -I -B -c 'from pathlib import Path; import sys; p=Path(sys.argv[1]); p.write_bytes(p.read_bytes().replace(b"\n", b"\r\n"))' "$fx/AGENTS.md"
run_fx "$fx"
assert_fx "CRLF rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"CRLF"* ]] && echo 0 || echo 1)"

# Negative 8: missing final LF
fx="$(new_fx neg-no-lf)"
python3 -I -B -c 'from pathlib import Path; import sys; p=Path(sys.argv[1]); p.write_bytes(p.read_bytes().rstrip(b"\n"))' "$fx/AGENTS.md"
run_fx "$fx"
assert_fx "missing final LF rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"exactly one LF"* ]] && echo 0 || echo 1)"

# Negative 9: double final LF
fx="$(new_fx neg-double-lf)"
python3 -I -B -c 'from pathlib import Path; import sys; p=Path(sys.argv[1]); p.write_bytes(p.read_bytes() + b"\n")' "$fx/AGENTS.md"
run_fx "$fx"
assert_fx "double final LF rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"exactly one LF"* ]] && echo 0 || echo 1)"

# Negative 10: NFD (non-NFC)
fx="$(new_fx neg-nfd)"
python3 -I -B -c 'from pathlib import Path; import sys; p=Path(sys.argv[1]); p.write_text(p.read_text("utf-8").replace("body.", "cafe\u0301."), "utf-8")' "$fx/AGENTS.md"
run_fx "$fx"
assert_fx "NFD non-NFC rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"not UTF-8 NFC normalized"* ]] && echo 0 || echo 1)"

# Negative 11: BiDi U+202E
fx="$(new_fx neg-bidi)"
python3 -I -B -c 'from pathlib import Path; import sys; p=Path(sys.argv[1]); p.write_text(p.read_text("utf-8").replace("body.", "bo\u202edy."), "utf-8")' "$fx/AGENTS.md"
run_fx "$fx"
assert_fx "BiDi U+202E rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"BiDi control U+202E"* ]] && echo 0 || echo 1)"

# Negative 12: ZWSP U+200B
fx="$(new_fx neg-zwsp)"
python3 -I -B -c 'from pathlib import Path; import sys; p=Path(sys.argv[1]); p.write_text(p.read_text("utf-8").replace("body.", "bo\u200bdy."), "utf-8")' "$fx/AGENTS.md"
run_fx "$fx"
assert_fx "ZWSP U+200B rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"U+200B"* ]] && echo 0 || echo 1)"

# Negative 13: Unicode Tag U+E0001
fx="$(new_fx neg-tag)"
python3 -I -B -c 'from pathlib import Path; import sys; p=Path(sys.argv[1]); p.write_text(p.read_text("utf-8").replace("body.", "bo\U000E0001dy."), "utf-8")' "$fx/AGENTS.md"
run_fx "$fx"
assert_fx "Unicode Tag U+E0001 rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"U+E0001"* ]] && echo 0 || echo 1)"

# Negative 14: Variation Selector U+FE00
fx="$(new_fx neg-vs)"
python3 -I -B -c 'from pathlib import Path; import sys; p=Path(sys.argv[1]); p.write_text(p.read_text("utf-8").replace("body.", "bo\ufe00dy."), "utf-8")' "$fx/AGENTS.md"
run_fx "$fx"
assert_fx "Variation Selector U+FE00 rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"U+FE00"* ]] && echo 0 || echo 1)"

# Negative 15: trailing whitespace
fx="$(new_fx neg-trailing-ws)"
python3 -I -B -c 'from pathlib import Path; import sys; p=Path(sys.argv[1]); p.write_text(p.read_text("utf-8").replace("body.", "body.   "), "utf-8")' "$fx/AGENTS.md"
run_fx "$fx"
assert_fx "trailing whitespace rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"trailing whitespace"* ]] && echo 0 || echo 1)"

# Negative 16: inverted trail markers
fx="$(new_fx neg-inverted-markers)"
cat >"$fx/AGENTS.md" <<'EOF'
# Sample Repo

- **Instruction files — one body, one root.**

<!-- trail:end -->
Inverted body.
<!-- trail:start -->

**Trail-Code notes**: after markers.
EOF
run_fx "$fx"
assert_fx "inverted trail markers rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"must precede trail:end"* ]] && echo 0 || echo 1)"

# Negative 17: unbalanced trail markers
fx="$(new_fx neg-unbalanced-markers)"
cat >"$fx/AGENTS.md" <<'EOF'
# Sample Repo

- **Instruction files — one body, one root.**

<!-- trail:start -->
Missing end marker.

**Trail-Code notes**: note.
EOF
run_fx "$fx"
assert_fx "unbalanced trail markers rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"expected exactly 1 standalone <!-- trail:end -->"* ]] && echo 0 || echo 1)"

# Negative 18: **Trail-Code notes** inside trail markers
fx="$(new_fx neg-notes-inside)"
cat >"$fx/AGENTS.md" <<'EOF'
# Sample Repo

- **Instruction files — one body, one root.**

<!-- trail:start -->
**Trail-Code notes**: misplaced inside markers.
<!-- trail:end -->
EOF
run_fx "$fx"
assert_fx "**Trail-Code notes** inside markers rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"must appear strictly after"* ]] && echo 0 || echo 1)"

# Negative 19: hardlinked AGENTS.md (st_nlink=2)
fx="$(new_fx neg-hardlink)"
ln "$fx/AGENTS.md" "$fx/AGENTS.hardlink"
run_fx "$fx"
assert_fx "hardlinked AGENTS.md (st_nlink=2) rejected" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"hardlinked file (st_nlink=2"* ]] && echo 0 || echo 1)"

# Negative 20: FIFO AGENTS.md (timeout 5s, must not hang / exit 124)
fx="$(new_fx neg-fifo)"
rm -f "$fx/AGENTS.md"
mkfifo "$fx/AGENTS.md"
run_fx_timeout "$fx"
assert_fx "FIFO AGENTS.md rejected without hanging (rc!=124)" "$([[ "$fx_rc" -eq 1 && "$fx_rc" -ne 124 && "$fx_out" == *"not a regular file"* ]] && echo 0 || echo 1)"

# Negative 21: ELOOP AGENTS.md (must not abort before CLAUDE.md/GEMINI.md or Python ELOOP check)
fx="$(new_fx neg-eloop)"
rm -f "$fx/AGENTS.md"
ln -s agents-loop "$fx/AGENTS.md"
ln -s AGENTS.md "$fx/agents-loop"
run_fx "$fx"
assert_fx "ELOOP AGENTS.md handled without early abort" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"ELOOP"* && "$fx_out" == *"CLAUDE.md"* ]] && echo 0 || echo 1)"

# Negative 22: missing AGENTS.md (must not abort before CLAUDE.md/GEMINI.md checks)
fx="$(new_fx neg-missing)"
rm -f "$fx/AGENTS.md"
run_fx "$fx"
assert_fx "missing AGENTS.md handled without early abort" "$([[ "$fx_rc" -eq 1 && "$fx_out" == *"AGENTS.md must be a regular file"* && "$fx_out" == *"CLAUDE.md"* ]] && echo 0 || echo 1)"

total_fails=$((live_fails + fixture_fails))
[ "$total_fails" -eq 0 ] || { echo "test-root-agent-files: $total_fails FAIL"; exit 1; }
echo "test-root-agent-files: 全テストPASS"
