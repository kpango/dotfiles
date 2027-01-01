#!/usr/bin/env bash
# verify-cache-alignment.sh — Verify prompt cache prefix alignment and static/dynamic separation
#
# Inspects system prompt files and harness JSON configs across all 4 harnesses (Claude, Pi, AGY, Hermes),
# ensuring UTF-8 scalar cumulative always-loaded prefix tiers, valid/clean harness JSONs,
# and absence of dynamic session artifacts that invalidate provider prompt caching.

set -euo pipefail
export LC_ALL=C PYTHONUTF8=1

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
    r"|\$\((?:date\b[^)]*|hostname|pwd)\)"
    r"|`date\b[^`]*`"
    r"|\bdate\s+\+%"
    r"|\b(?:uuidgen|mktemp)\b"
    r"|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}"
    r"|\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"
    r"|\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b"
    r"|\$(?:RANDOM|SRANDOM|EPOCHSECONDS|EPOCHREALTIME|BASHPID|\$)"
    r"|\$\{(?:RANDOM|SRANDOM|EPOCHSECONDS|EPOCHREALTIME|DATE|TIMESTAMP|SESSION_ID|GIT_SHA|BUILD_ID)\}"
    r"|\b(?:Date\.now|datetime\.now|datetime\.utcnow|time\.time|time\.Now|SystemTime::now|uuid\.uuid4|crypto\.randomUUID|Math\.random|os\.getpid)\s*\("
    r"|\bnew\s+Date\s*\("
    r"|\bgit\s+rev-parse\s+HEAD\b"
    r"|\{\{\s*(?:date|timestamp|session_id|cwd|now|time|uuid|hostname)\s*\}\}"
    r"|/tmp/(?!\*)"
)

TRAILING_WS_CHARS = " \t\u00a0\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u3000"

FENCE_OPEN_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
FENCE_CLOSE_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})[ \t]*$")
ATX_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
MARKER_RE = re.compile(r"<!--\s*([a-zA-Z0-9_-]+):(start|end)\s*-->")

EXPECTED_MCP_ORDER_DIGESTS = {
    "agent/mcp/mcp_config.json": "c12aabe05f9e",
    "agent/harnesses/agy/settings.json": "ae6dade6e469",
    "agent/harnesses/claude/settings.json": "a849ff11c231",
    "agent/harnesses/pi/mcp.json": "6eaef22c4b0b",
}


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


def strip_markdown_code(text: str) -> tuple[str, int | None]:
    # Remove CommonMark §4.5 fenced code blocks and inline backtick spans while preserving line count.
    # Returns (cleaned_text, unclosed_fence_lineno_or_None).
    out_lines: list[str] = []
    fence_char = ""
    fence_len = 0
    fence_open_line = 0
    for lineno, line in enumerate(text[:-1].split("\n"), 1):
        if fence_char:
            m_close = FENCE_CLOSE_RE.match(line)
            if m_close:
                close_tok = m_close.group(1)
                if close_tok[0] == fence_char and len(close_tok) >= fence_len:
                    fence_char = ""
                    fence_len = 0
                    fence_open_line = 0
            out_lines.append("")
            continue
        m_fence = FENCE_OPEN_RE.match(line)
        if m_fence:
            fence_tok = m_fence.group(1)
            info_str = m_fence.group(2)
            # CommonMark §4.5: backtick code fence info strings cannot contain backticks.
            if not (fence_tok[0] == "`" and "`" in info_str):
                fence_char = fence_tok[0]
                fence_len = len(fence_tok)
                fence_open_line = lineno
                out_lines.append("")
                continue
        out_lines.append(strip_inline_code_spans(line))
    if fence_char:
        return "\n".join(out_lines), fence_open_line
    return "\n".join(out_lines), None


def find_forbidden_unicode(text: str) -> str | None:
    for idx, ch in enumerate(text):
        cp = ord(ch)
        if cp == 0xFEFF:
            return f"mid-file BOM U+FEFF at char {idx}"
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
            return f"invisible/soft-hyphen U+{cp:04X} at char {idx}"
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
    for lineno, line in enumerate(text[:-1].split("\n"), 1):
        if line != line.rstrip(TRAILING_WS_CHARS):
            fail_msg(f"{label}: trailing whitespace on line {lineno}")
            return False, text
    if is_markdown:
        scan_text, unclosed_line = strip_markdown_code(text)
        if unclosed_line is not None:
            fail_msg(f"{label}: unclosed Markdown code fence opened at line {unclosed_line}")
            return False, text
    else:
        scan_text = text
    m = VOLATILE_RE.search(scan_text)
    if m:
        fail_msg(f"{label}: detected dynamic variable/artifact in cacheable prefix ({m.group(0)})")
        return False, text
    return True, text


def check_markdown_structure(label: str, text: str) -> bool:
    # 1. CommonMark §4.5 fenced-code-aware MD024 duplicate heading check + unclosed-fence fail-closed
    fence_char = ""
    fence_len = 0
    fence_open_line = 0
    seen_headings: dict[str, int] = {}
    for lineno, line in enumerate(text[:-1].split("\n"), 1):
        if fence_char:
            m_close = FENCE_CLOSE_RE.match(line)
            if m_close:
                close_tok = m_close.group(1)
                if close_tok[0] == fence_char and len(close_tok) >= fence_len:
                    fence_char = ""
                    fence_len = 0
                    fence_open_line = 0
            continue
        m_fence = FENCE_OPEN_RE.match(line)
        if m_fence:
            fence_tok = m_fence.group(1)
            info_str = m_fence.group(2)
            if not (fence_tok[0] == "`" and "`" in info_str):
                fence_char = fence_tok[0]
                fence_len = len(fence_tok)
                fence_open_line = lineno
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
    if fence_char:
        fail_msg(f"{label}: unclosed Markdown code fence opened at line {fence_open_line}")
        return False

    # 2. Balanced <!-- name:start --> / <!-- name:end --> comment markers outside code spans
    cleaned, unclosed_line = strip_markdown_code(text)
    if unclosed_line is not None:
        fail_msg(f"{label}: unclosed Markdown code fence opened at line {unclosed_line}")
        return False
    stack: list[tuple[str, int]] = []
    for lineno, line in enumerate(cleaned.split("\n"), 1):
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
    ("Claude Harness CLAUDE.md", "agent/harnesses/claude/CLAUDE.md", 0),
    ("SSoT Canonical AGENTS.md", "agent/AGENTS.md", 0),
    ("SSoT Canonical SYSTEM.md", "agent/SYSTEM.md", 0),
    ("Claude AGENTS supplement", "agent/AGENTS-claude-supplement.md", 0),
    ("Pi AGENTS supplement", "agent/AGENTS-pi-supplement.md", 0),
    ("AGY AGENTS supplement", "agent/AGENTS-agy-supplement.md", 0),
    ("Pi SYSTEM supplement", "agent/SYSTEM-pi-supplement.md", 0),
    ("AGY SYSTEM supplement", "agent/SYSTEM-agy-supplement.md", 0),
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
        [
            "agent/harnesses/claude/CLAUDE.md",
            "agent/AGENTS.md",
            "agent/AGENTS-claude-supplement.md",
            *claude_always_rules,
            "AGENTS.md",
        ],
        2048,
        [4096],
        "Anthropic 512/1024/2048/4096 (Haiku 4.5 / Opus 4.5-4.6)",
    ),
    (
        "Pi cumulative always-loaded instruction prefix",
        ["agent/harnesses/pi/SYSTEM.md", "agent/harnesses/pi/AGENTS.md", "AGENTS.md"],
        1024,
        [2048, 4096],
        "Anthropic 512/1024/2048/4096, OpenAI 1024, Gemini 2.5: 2048 / 3-4: 4096",
    ),
    (
        "AGY cumulative always-loaded instruction prefix",
        ["agent/harnesses/agy/SYSTEM.md", "agent/harnesses/agy/AGENTS.md", "AGENTS.md"],
        1024,
        [2048, 4096],
        "Gemini 2.5: 2048 / 3-4: 4096 (runtime tool schemas are not counted here)",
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
#    (Preserve intentional insertion order of mcpServers keys and assert deterministic digests.)
def reject_dup_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    out: dict[str, object] = {}
    for k, v in pairs:
        if k in out:
            raise ValueError(f"duplicate JSON key: {k!r}")
        out[k] = v
    return out


def reject_nonfinite(val: str) -> object:
    raise ValueError(f"non-standard JSON constant: {val}")


def find_bad_env_headers(obj: object, path: str = "") -> str | None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            sub_path = f"{path}.{k}" if path else k
            if k in ("env", "headers"):
                if not isinstance(v, dict):
                    return f"{sub_path} must be a JSON object"
                for nk in v.keys():
                    if not isinstance(nk, str) or not nk.strip() or nk != nk.strip():
                        return f"{sub_path} contains empty/whitespace key {nk!r}"
            err = find_bad_env_headers(v, sub_path)
            if err is not None:
                return err
    elif isinstance(obj, list):
        for i, item in enumerate(obj):
            err = find_bad_env_headers(item, f"{path}[{i}]")
            if err is not None:
                return err
    return None


json_paths = sorted(
    set(
        glob.glob(os.path.join(root, "agent/harnesses/*/mcp*.json")) + glob.glob(os.path.join(root, "agent/mcp/*.json"))
        + glob.glob(os.path.join(root, "agent/harnesses/*/settings*.json"))
        + glob.glob(os.path.join(root, "agent/project/claude/settings*.json"))
    )
)

mcp_keys_by_rel: dict[str, list[str]] = {}
seen_json_rels: set[str] = set()

if not json_paths:
    fail_msg("Harness JSON validation: no mcp*.json or settings*.json files found")
else:
    for jp in json_paths:
        rel = os.path.relpath(jp, root)
        seen_json_rels.add(rel)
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
        env_err = find_bad_env_headers(parsed)
        if env_err is not None:
            fail_msg(f"{label}: {env_err}")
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
            if rel in EXPECTED_MCP_ORDER_DIGESTS and digest != EXPECTED_MCP_ORDER_DIGESTS[rel]:
                fail_msg(
                    f"{label}: mcpServers key-order digest drift "
                    f"(got {digest}, expected {EXPECTED_MCP_ORDER_DIGESTS[rel]}; keys={keys})"
                )
                continue
            mcp_keys_by_rel[rel] = keys
            mcp_note = f", mcpServers[{len(keys)}] order={digest}"
        elif rel in EXPECTED_MCP_ORDER_DIGESTS:
            fail_msg(f"{label}: missing expected mcpServers object")
            continue
        pass_msg(f"{label}: {len(raw)} bytes (valid JSON, NFC/clean prefix{mcp_note})")

    for expected_rel in EXPECTED_MCP_ORDER_DIGESTS:
        if expected_rel not in seen_json_rels:
            fail_msg(f"Harness JSON {expected_rel}: expected config file not found")

    agy_mcp_rel = "agent/mcp/mcp_config.json"
    agy_set_rel = "agent/harnesses/agy/settings.json"
    if agy_mcp_rel in mcp_keys_by_rel and agy_set_rel in mcp_keys_by_rel:
        expected_agy_settings_keys = [k for k in mcp_keys_by_rel[agy_mcp_rel] if k != "trail"]
        if mcp_keys_by_rel[agy_set_rel] == expected_agy_settings_keys:
            pass_msg(
                f"AGY mcpServers parity: {agy_set_rel} matches {agy_mcp_rel} minus 'trail' "
                f"({len(expected_agy_settings_keys)} servers)"
            )
        else:
            fail_msg(
                f"AGY mcpServers parity: {agy_set_rel} keys {mcp_keys_by_rel[agy_set_rel]} "
                f"!= expected {expected_agy_settings_keys}"
            )

print("")
print(f"Cache Alignment: {pass_count} passed, {fail_count} failed")
sys.exit(1 if fail_count > 0 else 0)
PY
