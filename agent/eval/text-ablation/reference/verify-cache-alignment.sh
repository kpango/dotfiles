#!/usr/bin/env bash
# verify-cache-alignment.sh — Verify prompt cache prefix alignment and static/dynamic separation
#
# Inspects system prompt files and harness JSON configs across all 4 harnesses (Claude, Pi, AGY, Hermes),
# ensuring UTF-8 scalar cumulative always-loaded prefix tiers, valid/clean harness JSONs,
# and absence of dynamic session artifacts that invalidate provider prompt caching.

set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOTDIR="$(cd -P "${SCRIPT_DIR}/../.." && pwd)"

echo "=== Prompt Cache Prefix Alignment Verification ==="

ROOTDIR="$ROOTDIR" python3 -I -B - <<'PY'
import glob
import hashlib
import json
import math
import os
import re
import runpy
import sys
import unicodedata

root = os.environ["ROOTDIR"]
os.chdir(root)
claude_always_rules = runpy.run_path(os.path.join(root, "agent/scripts/agent-text-inventory.py"))["CLAUDE_RULES"]
pass_count = 0
fail_count = 0

# Dynamic anti-patterns that bust provider KV/prompt-cache prefixes.
# Allow static permission globs like "Read(/tmp/**)" via negative lookahead (?!\*).
VOLATILE_RE = re.compile(
    r"\b(?:timestamp|session_id|random_nonce)\b"
    r"|\$\(date\b[^)]*\)"
    r"|\bdate\s+\+%"
    r"|\b(?:uuidgen|mktemp)\b"
    r"|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}"
    r"|\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"
    r"|\$(?:RANDOM|SRANDOM|EPOCHSECONDS|BASHPID|\$)"
    r"|\b(?:Date\.now|datetime\.now|time\.time)\s*\("
    r"|\bnew\s+Date\s*\("
    r"|\bgit\s+rev-parse\s+HEAD\b"
    r"|\{\{\s*(?:date|timestamp|session_id|cwd)\s*\}\}"
    r"|/tmp/(?!\*)"
)

FENCE_OPEN_RE = re.compile(r"^\s*(`{3,}|~{3,})")
ATX_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
MARKER_RE = re.compile(r"<!--\s*([a-zA-Z0-9_-]+):(start|end)\s*-->")


def pass_msg(msg: str) -> None:
    global pass_count
    print(f"PASS: {msg}")
    pass_count += 1


def fail_msg(msg: str) -> None:
    global fail_count
    print(f"FAIL: {msg}")
    fail_count += 1


def info_msg(msg: str) -> None:
    print(f"INFO: {msg}")


def estimate_tokens(raw: bytes, text: str) -> tuple[int, int]:
    # Pure-Python UTF-8 scalar estimators (no external tiktoken dependency):
    # - Conservative floor: floor(ascii/4.4 + non_ascii/3.0) guards against silent
    #   provider cache misses when dense tokenizers compress below nominal estimates.
    # - Nominal estimate: ceil(ascii/4.0 + non_ascii/2.5).
    ascii_bytes = sum(1 for ch in text if ord(ch) < 128)
    non_ascii_bytes = len(raw) - ascii_bytes
    conservative = math.floor(ascii_bytes / 4.4 + non_ascii_bytes / 3.0)
    nominal = math.ceil(ascii_bytes / 4.0 + non_ascii_bytes / 2.5)
    return conservative, nominal


def strip_inline_code_spans(line: str) -> str:
    # Strip CommonMark backtick inline code spans so literal code examples don't false-trigger.
    out: list[str] = []
    i = 0
    n = len(line)
    while i < n:
        if line[i] == "`":
            j = i
            while j < n and line[j] == "`":
                j += 1
            ticks = line[i:j]
            end = line.find(ticks, j)
            if end != -1:
                i = end + len(ticks)
                continue
            out.append(ticks)
            i = j
        else:
            out.append(line[i])
            i += 1
    return "".join(out)


def strip_markdown_code(text: str) -> str:
    # Remove fenced code blocks and inline backtick spans while preserving line count.
    out_lines: list[str] = []
    fence_char = ""
    fence_len = 0
    for line in text.splitlines():
        if fence_char:
            stripped = line.strip()
            if (
                len(stripped) >= fence_len
                and set(stripped) == {fence_char}
            ):
                fence_char = ""
                fence_len = 0
            out_lines.append("")
            continue
        m_fence = FENCE_OPEN_RE.match(line)
        if m_fence:
            fence_tok = m_fence.group(1)
            fence_char = fence_tok[0]
            fence_len = len(fence_tok)
            out_lines.append("")
            continue
        out_lines.append(strip_inline_code_spans(line))
    return "\n".join(out_lines)


def find_forbidden_unicode(text: str) -> str | None:
    for idx, ch in enumerate(text):
        cp = ord(ch)
        if cp == 0xFEFF:
            return f"mid-file BOM U+FEFF at char {idx}"
        if (0x202A <= cp <= 0x202E) or (0x2066 <= cp <= 0x2069) or (0x200E <= cp <= 0x200F):
            return f"BiDi control U+{cp:04X} at char {idx}"
        if (0x200B <= cp <= 0x200D) or cp == 0x00AD:
            return f"invisible/soft-hyphen U+{cp:04X} at char {idx}"
        if 0xE0000 <= cp <= 0xE007F:
            return f"Unicode Tag char U+{cp:04X} at char {idx}"
        if (0xFE00 <= cp <= 0xFE0F) or (0xE0100 <= cp <= 0xE01EF):
            return f"Variation Selector U+{cp:04X} at char {idx}"
    return None


def check_clean_text(label: str, raw: bytes, is_markdown: bool = False) -> tuple[bool, str]:
    if raw.startswith(b"\xef\xbb\xbf"):
        fail_msg(f"{label}: detected UTF-8 BOM in cacheable prefix")
        return False, ""
    if b"\x00" in raw:
        fail_msg(f"{label}: detected NUL byte in cacheable prefix")
        return False, ""
    if b"\r\n" in raw:
        fail_msg(f"{label}: detected CRLF line endings in cacheable prefix")
        return False, ""
    if b"\r" in raw:
        fail_msg(f"{label}: detected lone CR line ending in cacheable prefix")
        return False, ""
    if not raw.endswith(b"\n") or raw.endswith(b"\n\n"):
        fail_msg(f"{label}: file must end with exactly one LF")
        return False, ""
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as e:
        fail_msg(f"{label}: invalid UTF-8 ({e})")
        return False, ""
    bad_uni = find_forbidden_unicode(text)
    if bad_uni:
        fail_msg(f"{label}: detected forbidden Unicode ({bad_uni})")
        return False, text
    if not unicodedata.is_normalized("NFC", text):
        fail_msg(f"{label}: text is not UTF-8 NFC normalized")
        return False, text
    for lineno, line in enumerate(text.splitlines(), 1):
        if line != line.rstrip(" \t"):
            fail_msg(f"{label}: trailing whitespace on line {lineno}")
            return False, text
    scan_text = strip_markdown_code(text) if is_markdown else text
    m = VOLATILE_RE.search(scan_text)
    if m:
        fail_msg(f"{label}: detected dynamic variable/artifact in cacheable prefix ({m.group(0)})")
        return False, text
    return True, text


def check_markdown_structure(label: str, text: str) -> bool:
    # 1. Fenced-code-aware MD024 duplicate heading check
    fence_char = ""
    fence_len = 0
    seen_headings: dict[str, int] = {}
    for lineno, line in enumerate(text.splitlines(), 1):
        if fence_char:
            stripped = line.strip()
            if len(stripped) >= fence_len and set(stripped) == {fence_char}:
                fence_char = ""
                fence_len = 0
            continue
        m_fence = FENCE_OPEN_RE.match(line)
        if m_fence:
            fence_tok = m_fence.group(1)
            fence_char = fence_tok[0]
            fence_len = len(fence_tok)
            continue
        m_h = ATX_HEADING_RE.match(line)
        if m_h:
            heading = m_h.group(2).strip()
            key = heading.lower()
            if key in seen_headings:
                fail_msg(
                    f"{label}: duplicate Markdown heading {heading!r} "
                    f"(MD024: lines {seen_headings[key]} and {lineno})"
                )
                return False
            seen_headings[key] = lineno

    # 2. Balanced <!-- name:start --> / <!-- name:end --> comment markers outside code spans
    cleaned = strip_markdown_code(text)
    stack: list[tuple[str, int]] = []
    for lineno, line in enumerate(cleaned.splitlines(), 1):
        for m_mk in MARKER_RE.finditer(line):
            name, kind = m_mk.group(1), m_mk.group(2)
            if kind == "start":
                if any(s_name == name for s_name, _ in stack):
                    fail_msg(f"{label}: nested/duplicate <!-- {name}:start --> at line {lineno}")
                    return False
                stack.append((name, lineno))
            else:
                if not stack or stack[-1][0] != name:
                    fail_msg(f"{label}: unmatched <!-- {name}:end --> at line {lineno}")
                    return False
                stack.pop()
    if stack:
        unclosed = ", ".join(f"{n}@L{ln}" for n, ln in stack)
        fail_msg(f"{label}: unclosed comment marker(s): {unclosed}")
        return False
    return True


# 1. Standalone prompt prefix hygiene. Cache eligibility is cumulative, so a small
# component must not force prose padding; always-loaded totals are checked below.
standalone_targets = [
    ("SSoT Canonical AGENTS.md", "agent/AGENTS.md", 0),
    ("Claude AGENTS supplement", "agent/AGENTS-claude-supplement.md", 0),
    ("Pi Harness AGENTS.md", "agent/harnesses/pi/AGENTS.md", 0),
    ("Pi Harness SYSTEM.md", "agent/harnesses/pi/SYSTEM.md", 0),
    ("AGY Harness AGENTS.md", "agent/harnesses/agy/AGENTS.md", 0),
    ("AGY Harness SYSTEM.md", "agent/harnesses/agy/SYSTEM.md", 0),
    *[(f"Claude auto-loaded rule {p}", p, 0) for p in claude_always_rules],
    ("Project AGENTS.md", "AGENTS.md", 0),
    ("Hermes Harness SOUL.md", "agent/harnesses/hermes/SOUL.md", 200),
]

token_map: dict[str, tuple[int, int]] = {}
raw_map: dict[str, bytes] = {}

for label, rel_path, min_bytes in standalone_targets:
    filepath = os.path.join(root, rel_path)
    if not os.path.isfile(filepath):
        fail_msg(f"{label}: file not found ({filepath})")
        continue

    with open(filepath, "rb") as f:
        raw = f.read()
    raw_map[rel_path] = raw

    size = len(raw)
    if size < min_bytes:
        fail_msg(f"{label}: static prefix size ({size} bytes) below cache threshold ({min_bytes} bytes)")
        continue

    clean, text = check_clean_text(label, raw, is_markdown=True)
    if not clean:
        continue

    if not check_markdown_structure(label, text):
        continue

    cons_tokens, nom_tokens = estimate_tokens(raw, text)
    token_map[rel_path] = (cons_tokens, nom_tokens)
    pass_msg(
        f"{label}: {size} bytes (>={min_bytes} bytes, "
        f">={cons_tokens} floor / ~{nom_tokens} nom. tokens, clean prefix)"
    )

# 1b. Cross-harness shared-core byte-identity assertions
core_inclusion_checks = [
    ("Pi AGENTS.md embeds canonical agent/AGENTS.md", "agent/AGENTS.md", "agent/harnesses/pi/AGENTS.md"),
    ("AGY AGENTS.md embeds canonical agent/AGENTS.md", "agent/AGENTS.md", "agent/harnesses/agy/AGENTS.md"),
    ("Pi SYSTEM.md embeds canonical agent/SYSTEM.md", "agent/SYSTEM.md", "agent/harnesses/pi/SYSTEM.md"),
    ("AGY SYSTEM.md embeds canonical agent/SYSTEM.md", "agent/SYSTEM.md", "agent/harnesses/agy/SYSTEM.md"),
]

for label, core_rel, dst_rel in core_inclusion_checks:
    core_path = os.path.join(root, core_rel)
    if core_rel not in raw_map:
        if not os.path.isfile(core_path):
            fail_msg(f"{label}: canonical core not found ({core_path})")
            continue
        with open(core_path, "rb") as f:
            raw_map[core_rel] = f.read()
    if dst_rel not in raw_map:
        fail_msg(f"{label}: generated file unavailable ({dst_rel})")
        continue
    if raw_map[core_rel] in raw_map[dst_rel]:
        pass_msg(f"{label} ({len(raw_map[core_rel])} bytes verbatim)")
    else:
        fail_msg(f"{label}: canonical core bytes not embedded verbatim in {dst_rel}")

# 2. Cumulative prefix-tier checks (enforce conservative token floors; higher tiers are advisory INFO)
cumulative_specs = [
    (
        "Claude cumulative always-loaded instruction prefix",
        ["agent/AGENTS.md", "agent/AGENTS-claude-supplement.md", *claude_always_rules, "AGENTS.md"],
        2048,
        [4096],
        "Haiku 4.5 / Opus 4.5-4.6",
    ),
    (
        "Pi cumulative always-loaded instruction prefix",
        ["agent/harnesses/pi/SYSTEM.md", "agent/harnesses/pi/AGENTS.md", "AGENTS.md"],
        1024,
        [2048, 4096],
        "Opus 4.7 / Gemini 2.5 / 4096-token provider tiers",
    ),
    (
        "AGY cumulative always-loaded instruction prefix",
        ["agent/harnesses/agy/SYSTEM.md", "agent/harnesses/agy/AGENTS.md", "AGENTS.md"],
        2048,
        [2048, 4096],
        "Gemini 3.x/4.x provider tiers include runtime tool schemas not measured here",
    ),
]

for label, parts, min_tokens, advisory_tiers, tier_note in cumulative_specs:
    if not all(p in token_map for p in parts):
        fail_msg(f"{label}: prerequisite prefix file(s) failed validation")
        continue
    cons_total = sum(token_map[p][0] for p in parts)
    nom_total = sum(token_map[p][1] for p in parts)
    if cons_total < min_tokens:
        fail_msg(
            f"{label}: conservative floor {cons_total} tokens "
            f"(~{nom_total} nom.) below cumulative floor ({min_tokens} tokens)"
        )
        continue
    pass_msg(
        f"{label}: >={cons_total} floor tokens (~{nom_total} nom., >={min_tokens} tokens)"
    )
    unmet = [t for t in advisory_tiers if cons_total < t]
    if unmet:
        info_msg(
            f"{label}: >={cons_total} floor tokens (~{nom_total} nom.) "
            f"is below advisory {unmet[0]}-token tier ({tier_note})"
        )

if "agent/harnesses/hermes/SOUL.md" in token_map:
    hermes_cons, hermes_nom = token_map["agent/harnesses/hermes/SOUL.md"]
    if hermes_cons < 1024:
        info_msg(
            f"Hermes Harness SOUL.md: >={hermes_cons} floor (~{hermes_nom} nom.) tokens is non-standalone "
            "(<1024-token provider tier; relies on Hermes runtime system+tool prefix)"
        )


# 3. Single-pass strict validation across agent/harnesses/*/{mcp,settings}*.json
#    and agent/project/claude/settings*.json
#    (Preserve intentional insertion order of mcpServers keys and emit deterministic digest.)
def reject_dup_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    out: dict[str, object] = {}
    for k, v in pairs:
        if k in out:
            raise ValueError(f"duplicate JSON key: {k!r}")
        out[k] = v
    return out


def reject_nonfinite(val: str) -> object:
    raise ValueError(f"non-standard JSON constant: {val}")


json_paths = sorted(
    set(
        glob.glob(os.path.join(root, "agent/harnesses/*/mcp*.json"))
        + glob.glob(os.path.join(root, "agent/harnesses/*/settings*.json"))
        + glob.glob(os.path.join(root, "agent/project/claude/settings*.json"))
    )
)

if not json_paths:
    fail_msg("Harness JSON validation: no mcp*.json or settings*.json files found")
else:
    for jp in json_paths:
        rel = os.path.relpath(jp, root)
        label = f"Harness JSON {rel}"
        with open(jp, "rb") as f:
            raw = f.read()
        clean, text = check_clean_text(label, raw, is_markdown=False)
        if not clean:
            continue
        try:
            parsed = json.loads(text, object_pairs_hook=reject_dup_keys, parse_constant=reject_nonfinite)
        except Exception as e:
            fail_msg(f"{label}: invalid JSON ({e})")
            continue
        mcp_note = ""
        if isinstance(parsed, dict) and "mcpServers" in parsed:
            mcp_servers = parsed["mcpServers"]
            if not isinstance(mcp_servers, dict):
                fail_msg(f"{label}: mcpServers must be a JSON object")
                continue
            keys = list(mcp_servers.keys())
            if any(not isinstance(k, str) or not k.strip() for k in keys):
                fail_msg(f"{label}: mcpServers contains empty/non-string key")
                continue
            digest = hashlib.sha256(
                json.dumps(keys, ensure_ascii=False).encode("utf-8")
            ).hexdigest()[:12]
            mcp_note = f", mcpServers[{len(keys)}] order={digest}"
        pass_msg(f"{label}: {len(raw)} bytes (valid JSON, NFC/clean prefix{mcp_note})")

print("")
print(f"Cache Alignment: {pass_count} passed, {fail_count} failed")
sys.exit(1 if fail_count > 0 else 0)
PY
