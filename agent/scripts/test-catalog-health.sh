#!/usr/bin/env bash
# Shared catalog-health audit for the Agent/Skill harness catalogs.
#
# Canonical entry point for [ Skill Catalog Health ] and [ Agent Config
# Consistency ] checks. All harnesses (claude/pi/agy/hermes) call this via
# harness_run_shared_test("... catalog health ...", "$ROOT/agent/scripts/test-catalog-health.sh");
# so the checks live in exactly one place (agent/scripts/test-*.sh single-entity
# principle documented in validate-harness.sh).
#
# Output: `[OK] <msg>` or `[FAIL] <msg>` lines; exit 1 when any check fails.
set -euo pipefail

root="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

exec python3 -I - "$root" <<'PY'
import os
import re
import stat
import sys
from pathlib import Path

try:
    import yaml
except ImportError:
    yaml = None

ROOT = Path(sys.argv[1])
SKILLS_DIR = ROOT / "agent" / "skills"
AGENTS_DIR = ROOT / "agent" / "agents"

SKILL_NAME_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
SKILL_DESC_MAX = 160
SKILL_DESC_BUDGET = 12000

INVISIBLE_BIDI_RE = re.compile(
    r"[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]"
)
AGENT_REF_RE = re.compile(r"[`@]([a-z][a-z0-9-]+)")
AGENT_REF_SKIP = frozenset({"budget-guard", "memory-guard"})
AGENT_REF_SUFFIXES = (
    "-expert",
    "-reviewer",
    "-auditor",
    "-analyzer",
    "-investigator",
    "-engineer",
    "-audit",
    "-ops",
)

ALLOWED_TOOLS = frozenset(
    {"Bash", "Read", "Write", "Edit", "Grep", "Glob", "Agent", "Workflow", "Skill"}
)
ALLOWED_MODELS = frozenset(
    {
        "inherit",
        "Inherit",
        "auto",
        "sonnet",
        "opus",
        "haiku",
        "fable",
        "sonnet-5",
        "opus-5",
        "haiku-5",
        "medium",
        "Medium",
        "high",
        "High",
        "low",
        "Low",
        "Low-Code",
        "Low-Web",
        "xhigh",
        "XHigh",
        "max",
        "Max",
        "@smol",
        "@good",
        "@review",
        "@slow",
        "@fast",
        "@plan",
        "@judge",
        "@tiny",
        "@memory",
    }
)
ALLOWED_MODEL_PREFIXES = (
    "anthropic/",
    "opencode-go/",
    "antigravity/",
    "antigravity-cli/",
    "openai/",
    "ollama/",
    "gemini-",
    "claude-",
    "grok-",
    "kimi-",
    "deepseek-",
    "qwen",
    "gpt-",
)

ANCHOR_OR_ALIAS_RE = re.compile(r"(?:^|\s)[&*][A-Za-z0-9_-]+")

fail = 0


def ok(msg: str) -> None:
    print(f"[OK] {msg}")


def fail_msg(msg: str) -> None:
    global fail
    print(f"[FAIL] {msg}")
    fail += 1


def extract_frontmatter(text: str) -> str:
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        raise ValueError("missing opening frontmatter delimiter")
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            return "\n".join(lines[1:idx])
    raise ValueError("missing closing frontmatter delimiter")


if yaml is not None:
    _BaseYamlLoader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)

    class _StrictYamlLoader(_BaseYamlLoader):
        pass

    def _construct_unique_mapping(loader, node, deep=False):
        mapping = {}
        for key_node, value_node in node.value:
            key = loader.construct_object(key_node, deep=deep)
            try:
                dup = key in mapping
            except TypeError as exc:
                raise yaml.constructor.ConstructorError(
                    "while constructing a mapping",
                    node.start_mark,
                    f"unhashable key {key!r}",
                    key_node.start_mark,
                ) from exc
            if dup:
                raise yaml.constructor.ConstructorError(
                    "while constructing a mapping",
                    node.start_mark,
                    f"duplicate key {key!r}",
                    key_node.start_mark,
                )
            mapping[key] = loader.construct_object(value_node, deep=deep)
        return mapping

    _StrictYamlLoader.add_constructor(
        yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG,
        _construct_unique_mapping,
    )


def _strip_quotes_or_validate_scalar(raw: str):
    val = raw.strip()
    if not val:
        return ""
    if val[0] == '"':
        if len(val) < 2 or val[-1] != '"':
            raise ValueError("unterminated double-quoted scalar")
        inner = val[1:-1]
        return (
            inner.replace('\\"', '"')
            .replace("\\\\", "\\")
            .replace("\\n", "\n")
            .replace("\\t", "\t")
        )
    if val[0] == "'":
        if len(val) < 2 or val[-1] != "'":
            raise ValueError("unterminated single-quoted scalar")
        return val[1:-1].replace("''", "'")
    if ANCHOR_OR_ALIAS_RE.search(val):
        raise ValueError("YAML anchor/alias is disallowed")
    if ": " in val or val.endswith(":"):
        raise ValueError("unquoted mapping separator in plain scalar")
    if val == "true":
        return True
    if val == "false":
        return False
    if val in ("null", "~"):
        return None
    return val


def _parse_flow_list(text: str) -> list:
    inner = text.strip()
    if not (inner.startswith("[") and inner.endswith("]")):
        raise ValueError("unterminated flow sequence")
    body = inner[1:-1].strip()
    if not body:
        return []
    items = []
    for part in body.split(","):
        tok = part.strip()
        if not tok:
            continue
        items.append(_strip_quotes_or_validate_scalar(tok))
    return items


def _parse_frontmatter_stdlib(fm_text: str) -> dict:
    """Fallback strict frontmatter parser when PyYAML is absent."""
    lines = fm_text.splitlines()
    data: dict = {}
    i = 0
    n = len(lines)
    while i < n:
        line = lines[i]
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            i += 1
            continue
        if line[0] in (" ", "\t"):
            raise ValueError(f"unexpected indentation at frontmatter line {i + 1}")
        if ":" not in line:
            raise ValueError(f"invalid mapping line {i + 1}")
        key, rest = line.split(":", 1)
        key = key.strip()
        if not key:
            raise ValueError(f"empty key at frontmatter line {i + 1}")
        if key in data:
            raise ValueError(f"duplicate key {key!r}")
        rest_s = rest.strip()
        if rest_s:
            if rest_s.startswith("["):
                buf = rest_s
                while not buf.rstrip().endswith("]"):
                    i += 1
                    if i >= n:
                        raise ValueError(f"unterminated flow sequence for {key!r}")
                    buf += " " + lines[i].strip()
                data[key] = _parse_flow_list(buf)
            else:
                data[key] = _strip_quotes_or_validate_scalar(rest_s)
            i += 1
            continue

        # Nested value on subsequent indented lines (block list, flow list, or nested map)
        i += 1
        nested_lines = []
        while i < n:
            nxt = lines[i]
            if not nxt.strip() or nxt.lstrip().startswith("#"):
                i += 1
                continue
            if nxt[0] not in (" ", "\t"):
                break
            nested_lines.append(nxt.strip())
            i += 1

        if not nested_lines:
            data[key] = None
        elif nested_lines[0].startswith("["):
            data[key] = _parse_flow_list(" ".join(nested_lines))
        elif all(nl.startswith("- ") for nl in nested_lines):
            data[key] = [_strip_quotes_or_validate_scalar(nl[2:]) for nl in nested_lines]
        else:
            sub: dict = {}
            for nl in nested_lines:
                if ":" not in nl:
                    raise ValueError(f"invalid nested entry under {key!r}")
                sk, sv = nl.split(":", 1)
                sk = sk.strip()
                if sk in sub:
                    raise ValueError(f"duplicate nested key {sk!r} under {key!r}")
                sub[sk] = _strip_quotes_or_validate_scalar(sv)
            data[key] = sub
    return data


def parse_frontmatter(text: str) -> dict:
    fm_text = extract_frontmatter(text)
    if yaml is not None:
        for ev in yaml.parse(fm_text, Loader=_BaseYamlLoader):
            if isinstance(ev, yaml.AliasEvent):
                raise ValueError(f"YAML alias *{ev.anchor} is disallowed")
            anchor = getattr(ev, "anchor", None)
            if anchor is not None:
                raise ValueError(f"YAML anchor &{anchor} is disallowed")
        parsed = yaml.load(fm_text, Loader=_StrictYamlLoader)
    else:
        parsed = _parse_frontmatter_stdlib(fm_text)
    if not isinstance(parsed, dict):
        raise ValueError("frontmatter must be a YAML mapping")
    return parsed


def check_invisible_bidi(kind: str, label: str, text: str) -> None:
    match = INVISIBLE_BIDI_RE.search(text)
    if match:
        line_no = text.count("\n", 0, match.start()) + 1
        code = f"U+{ord(match.group(0)):04X}"
        fail_msg(f"{kind} unicode: {label} (invisible/BiDi {code} at line {line_no})")


def read_regular_text(path: Path, kind: str, label: str):
    try:
        st = os.lstat(path)
    except OSError as exc:
        fail_msg(f"{kind} read: {label} ({exc})")
        return None
    if stat.S_ISLNK(st.st_mode):
        fail_msg(f"{kind} symlink: {label} (symlinks are disallowed)")
        return None
    if not stat.S_ISREG(st.st_mode):
        fail_msg(f"{kind} file type: {label} (not a regular file)")
        return None
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError as exc:
        fail_msg(f"{kind} open: {label} ({exc})")
        return None
    try:
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode):
            fail_msg(f"{kind} file type: {label} (not a regular file)")
            return None
        with os.fdopen(fd, "r", encoding="utf-8") as fh:
            fd = -1
            return fh.read()
    except (OSError, UnicodeDecodeError) as exc:
        fail_msg(f"{kind} read: {label} ({exc})")
        return None
    finally:
        if fd >= 0:
            os.close(fd)


def parse_token_list(value, field: str, label: str):
    if isinstance(value, str):
        return [tok for tok in re.split(r"[,\s]+", value.strip()) if tok]
    if isinstance(value, list):
        tokens = []
        for item in value:
            if not isinstance(item, str) or not item.strip():
                fail_msg(f"agent {field}: {label} (list items must be non-empty strings)")
                return None
            tokens.append(item.strip())
        return tokens
    fail_msg(f"agent {field}: {label} (expected CSV string or list)")
    return None


# ---------------------------------------------------------------------------
# Pre-scan directories for symlink hygiene and known agent targets
# ---------------------------------------------------------------------------
for base_dir, label in (
    (SKILLS_DIR, "agent/skills"),
    (SKILLS_DIR / ".system", "agent/skills/.system"),
    (AGENTS_DIR, "agent/agents"),
):
    if os.path.lexists(base_dir) and os.path.islink(base_dir):
        fail_msg(f"catalog symlink: {label} (directory symlink is disallowed)")

known_agents: set[str] = set()
agent_paths: list[Path] = []
if AGENTS_DIR.is_dir() and not os.path.islink(AGENTS_DIR):
    for entry in sorted(os.scandir(AGENTS_DIR), key=lambda e: e.name):
        if entry.is_symlink():
            fail_msg(f"agent symlink: {entry.name} (symlinks are disallowed)")
            continue
        if entry.name.endswith(".md"):
            agent_paths.append(Path(entry.path))
            known_agents.add(entry.name[:-3])


# ---------------------------------------------------------------------------
# Skill Catalog Health
# ---------------------------------------------------------------------------
skill_entries: list[tuple[str, Path]] = []
for parent in (SKILLS_DIR, SKILLS_DIR / ".system"):
    if not parent.is_dir() or os.path.islink(parent):
        continue
    for entry in sorted(os.scandir(parent), key=lambda e: e.name):
        if parent == SKILLS_DIR and entry.name == ".system":
            continue
        if entry.is_symlink():
            fail_msg(f"skill symlink: {entry.name} (directory symlink is disallowed)")
            continue
        if not entry.is_dir(follow_symlinks=False):
            continue
        skill_md = Path(entry.path) / "SKILL.md"
        if os.path.lexists(skill_md):
            skill_entries.append((entry.name, skill_md))

skill_count = 0
total_skill_desc_chars = 0
seen_skill_names: set[str] = set()

for skill_dir_name, skill_md in skill_entries:
    skill_count += 1
    text = read_regular_text(skill_md, "skill", skill_dir_name)
    if text is None:
        continue
    check_invisible_bidi("skill", skill_dir_name, text)

    try:
        fm = parse_frontmatter(text)
    except Exception as exc:
        fail_msg(f"skill frontmatter: {skill_dir_name} ({exc})")
        continue

    name = fm.get("name")
    desc = fm.get("description")
    if not isinstance(name, str) or not name.strip() or not isinstance(desc, str):
        fail_msg(f"skill frontmatter: {skill_dir_name} (missing name/description)")
    else:
        name_s = name.strip()
        if not SKILL_NAME_RE.match(name_s):
            fail_msg(f"skill name format: {skill_dir_name} ({name_s!r})")
        if name_s != skill_dir_name:
            fail_msg(f"skill name mismatch: {skill_dir_name} (frontmatter name={name_s!r})")
        if name_s in seen_skill_names:
            fail_msg(f"skill name uniqueness: {name_s} (duplicate)")
        seen_skill_names.add(name_s)

        desc_s = desc.strip()
        if not (1 <= len(desc_s) <= SKILL_DESC_MAX):
            fail_msg(
                f"skill description length: {skill_dir_name} (len={len(desc_s)}, expected 1..{SKILL_DESC_MAX})"
            )
        total_skill_desc_chars += len(desc_s)
        # V2 ablation: topic-only descriptions recurred for this fixture. Keep the
        # regression mechanical without imposing a new rule on unrelated skills.
        if skill_dir_name == "makefile-patterns" and not re.search(
            r"use when|when (editing|adding|modifying|working)|の際|とき", desc_s, re.I
        ):
            fail_msg("skill description trigger: makefile-patterns (say when to use it)")

    # Ablation 2026-12-05: 8/9 subjects wrote `make -n` up as safe verification.
    # GNU Make still executes recursive $(MAKE) recipe lines under -n, so the
    # caveat is mandatory wherever dry-run verification is suggested.
    if re.search(r"\bmake\s+(-[a-zA-Z]*n|--dry-run)\b", text) and "$(MAKE)" not in text:
        fail_msg(f"skill dry-run safety: {skill_dir_name} (make -n without $(MAKE) recursion caveat)")

    dangling = []
    for tok in sorted(set(AGENT_REF_RE.findall(text))):
        if tok in AGENT_REF_SKIP:
            continue
        if tok == "debugger" or tok.endswith(AGENT_REF_SUFFIXES):
            if tok not in known_agents:
                dangling.append(tok)
    if dangling:
        fail_msg(f"skill agent refs: {skill_dir_name} (dangling: {' '.join(dangling)})")

if skill_count > 0:
    ok(f"skill catalog health ({skill_count} skills)")
    if total_skill_desc_chars > SKILL_DESC_BUDGET:
        fail_msg(
            f"skill description budget ({total_skill_desc_chars}/{SKILL_DESC_BUDGET} chars exceeded)"
        )
    else:
        ok(f"skill description budget ({total_skill_desc_chars}/{SKILL_DESC_BUDGET} chars)")
else:
    fail_msg("skill catalog health (no SKILL.md found under agent/skills)")


# ---------------------------------------------------------------------------
# Agent Config Consistency
# ---------------------------------------------------------------------------
agent_count = 0
seen_agent_names: set[str] = set()

for agent_md in agent_paths:
    agent_count += 1
    fname = agent_md.name
    stem = agent_md.stem
    text = read_regular_text(agent_md, "agent", fname)
    if text is None:
        continue
    check_invisible_bidi("agent", fname, text)

    try:
        fm = parse_frontmatter(text)
    except Exception as exc:
        fail_msg(f"agent frontmatter: {fname} ({exc})")
        continue

    agent_name = fm.get("name")
    if not isinstance(agent_name, str) or not agent_name.strip():
        fail_msg(f"agent frontmatter: {fname} (missing name)")
        continue
    agent_name = agent_name.strip()
    if agent_name != stem:
        fail_msg(f"agent name mismatch: {fname} (frontmatter name={agent_name!r})")
    if agent_name in seen_agent_names:
        fail_msg(f"agent name uniqueness: {agent_name} (duplicate)")
    seen_agent_names.add(agent_name)

    desc = fm.get("description")
    if not isinstance(desc, str) or not desc.strip():
        fail_msg(f"agent frontmatter: {agent_name} (missing/non-string description)")

    if "tools" in fm and fm["tools"] is not None:
        tokens = parse_token_list(fm["tools"], "tools", agent_name)
        if tokens is not None:
            for bare in tokens:
                if bare not in ALLOWED_TOOLS:
                    fail_msg(f"agent tools: {agent_name} (unknown token {bare})")

    if "disallowedTools" in fm and fm["disallowedTools"] is not None:
        tokens = parse_token_list(fm["disallowedTools"], "disallowedTools", agent_name)
        if tokens is not None:
            for bare in tokens:
                if bare not in ALLOWED_TOOLS:
                    fail_msg(f"agent disallowedTools: {agent_name} (unknown token {bare})")

    if "skills" in fm and fm["skills"] is not None:
        skill_refs = parse_token_list(fm["skills"], "skills", agent_name)
        if skill_refs is not None:
            for sref in skill_refs:
                if sref not in seen_skill_names:
                    fail_msg(f"agent skills: {agent_name} (unresolved skill {sref})")

    if "model" in fm and fm["model"] is not None:
        mdl = fm["model"]
        if not isinstance(mdl, str) or not mdl.strip():
            fail_msg(f"agent model: {agent_name} (non-string model {mdl!r})")
        else:
            mdl_s = mdl.strip()
            if mdl_s not in ALLOWED_MODELS and not mdl_s.startswith(ALLOWED_MODEL_PREFIXES):
                fail_msg(f"agent model: {agent_name} (unresolved {mdl_s})")

if agent_count > 0:
    ok(f"agent config consistency ({agent_count} agents)")
else:
    fail_msg("agent config consistency (no agent files found under agent/agents)")

print(f"catalog-health: {skill_count + agent_count} entries checked, {fail} failure(s)")
sys.exit(0 if fail == 0 else 1)
PY
