#!/usr/bin/env python3
"""Harness² (arXiv:2610.14224) offline self-evolution pipeline.

SCOPE — offline deterministic subset only. What runs here is the deterministic portion of the
pipeline (trace clustering, classification, budget, tree validation, contrastive probes, experience
library). The model-dependent stages are NOT PORTED: recursion.py rollout/improve, selection.py
(anonymised pairwise selection) and judge.py. There is no rollout, no probe generation and no
improvement loop: probes are supplied by the caller in --candidates. Consequently the C1-C8
components below are a LOCAL mapping of this repository's surface, NOT the upstream 8-component
spec; do not read them as the paper's taxonomy. `--capabilities` prints this scope as one JSON
object and exits 0 without needing --traces/--check-tree.

Stages (each candidate is rejected at the first stage whose guard fails):
  1. Trace collector: cluster failure traces by root-cause signature; clusters with fewer than
     --min-occurrences (default 3) records are noise and are dropped.
  2. C1-C8 classification and INV (task-invariant, seen in >=2 distinct tasks) vs DOM (single task).
  3. Net Token Budget: components budgeted as always-loaded (C1, C2, C4, C6 — a local classification;
     only SYSTEM/AGENTS sit in the always-on surface) need delta_tokens <= 0, charged by file size. That
     is a LOCAL conservative law, stricter than upstream (which hard-caps the always-on text and never
     charges a skill body, only advertising its name+description); C6 reports advertised_delta_tokens,
     that name+description projection, for visibility only and leaves it null when either side's
     description does not parse. C6 additionally needs <= 500 lines and description <= 160 chars.
  3.5 Harness tree (upstream harness2/core/tree.py): the candidate is applied to the whole surface tree and
     validated (frontmatter, name/dir match, always-on cap, script refs, *.py compile). A target outside
     the surface is rejected as `off_surface_target` (it could never be validated inside the tree), and a
     --repo-root that is not a directory is an input error (rc 2) instead of a valid empty tree. Only
     errors the candidate INTRODUCES are counted, so a pre-existing baseline defect cannot block an edit. The cap is
     off unless --always-on-cap is given and untriggered skills are warnings unless
     --require-skill-triggers is given (upstream hard-caps/errors by default).
  4. Contrastive probes split deterministically into Training / Held-Out (no Held-Out regression),
     then the Security Monotonicity Gate (subprocesses; any non-zero exit rejects).
  5. Experience library writer: append SHA-256-deduplicated entries to EXPERIENCE.md (append only),
     write accepted candidates as unified diffs, and merge every accepted diff into one composed.diff
     that is re-validated as a whole minus the baseline's own errors (conflicting or collectively broken
     batches fall back). Proposal targets are NEVER written; applying a diff needs human approval.
     `--check-tree` validates the surface alone and exits 1 when it is invalid.

Upstream mapping (google-research/harness2 @ 68688175):
  harness2/core/tree.py SurfaceSpec/read_tree/validate/diff_summary/diversity -> SurfaceSpec, read_tree,
    validate_tree, tree_diversity (same idea as upstream's diversity, not bit-identical: blank lines are
    kept and n_distinct is set-based; upstream's diff_summary is NOT ported, kept_base has no local
    equivalent). The dotfiles Pi surface: recursive scripts/extensions walk, the shared AGENTS/SYSTEM
    sources included, always-on cap opt-in via --always-on-cap, no hooks schema.
  harness2/core/tree.py is_allowed -> on_surface() (prefix surfaces); absolute paths, `..` and `\\` are rejected
  before it reaches any surface check.
  recursion.py invalid-proposal retry then inherit -> Compose fallback (same-path candidates keep the
    current harness) and whole-batch re-validation.
  library.py EXPERIENCE.md chaining -> stage 5 append + SHA-256 dedup (no session ids, no locks).
  NOT PORTED (model-dependent or external runners): recursion.py rollout/improve stages, selection.py
    anonymised pairwise selection, judge.py, spec.py channels, runmark.py, the substrate runners.
    upstream applies the accepted tree automatically; compose() only emits one diff over the batch, and a
    human applies it (that approval gate is this script's own policy).

Input formats
  --traces      JSONL, one object per line (blank lines ignored):
                {"signature": str, "task": str, "target": repo-relative path, "message"?: str,
                 "manifest"?: [repo-relative path, ...]}
                `manifest` is an AHE-style edited-file list (a path-only subset of AHE's
                change_manifest.json, arXiv:2604.25850): the repo-relative files this session
                edited through tracked edit/write tool calls before the failure (bounded sample;
                shell-side edits are not observed). Entries are allowlist- and 300-char-validated,
                deduplicated, sorted, and rejected above 32 entries; clusters report the union as
                `manifests` for attribution.
  --candidates  JSON array of:
                {"id": [A-Za-z0-9._-]{1,64} (unique), "signature": str (must match a kept cluster),
                 "target": repo-relative path, "new_text": str (full replacement text),
                 "category"?: "A" (Domain Learning, .trail/) | "B" (Skill Refinement, skills/) |
                              "C" (Harness/Routing/Context Config: harnesses/ models/ hooks/ extensions/);
                              when given it must match the category derived from target (else rejected
                              with category_mismatch); results always carry the derived "category",
                 "probes": [{"name": str (unique), "before": bool, "after": bool}, ...]}
                A probe records whether a held-out/training scenario passed before/after the change.

Token estimate: tokens = ceil(UTF-8 bytes / 4) (deterministic; byte based so CJK cannot hide growth).
Held-Out policy: any Held-Out regression rejects; Training regressions are reported
(training_regressions / training_fixes) and reject when they outnumber Training fixes. The split seed
defaults to the SHA-256 of the traces input (reproducible) and can be set with --seed.
Security gate: the baseline tree (--repo-root) must pass once, otherwise every candidate is rejected
(security_gate_baseline). Then, per candidate, agent/ is copied to a temp dir, the candidate is applied
there, and the gate runs against the copy (cwd, HARNESS2_REPO_ROOT and `{root}` in the command point
at it; the copy is always removed). The gate executes the candidate's code (e.g. *.py / *.ts), so it
ALWAYS runs inside a bwrap sandbox (no network, own namespaces, read-only system, size-limited tmpfs
/tmp and HOME, only HARNESS2_REPO_ROOT/PATH/HOME/TMPDIR/locale variables, RLIMIT_FSIZE/NPROC/AS/CORE, the
candidate copy writable but capped in total size, the baseline tree read-only) BEFORE any human approval.
The host /proc is never exposed: a fresh procfs is used; if the environment refuses one (containers) the run
fails closed unless --gate-empty-proc selects an empty /proc (tools needing /proc/self, e.g. bun, then fail).
When no sandbox can be created the run fails closed (exit 2); --allow-unsandboxed-gate opts out with a
warning on stderr and in the JSON report. Gate commands are replaceable (tests) via repeated
--security-cmd or the HARNESS2_SECURITY_CMDS env var (newline separated, must not be blank); the
override is honoured in production too and reported as security_gate.overridden / commands and as a
stderr warning. (pa-sandbox is not used: it is built around a writable workspace and git metadata
protection for agent harnesses, not around a throw-away read-only gate run.)
Write order: all validation and diffs are built in memory first, diffs are then written via temp file +
os.replace (symlinks are replaced, never followed), and EXPERIENCE.md is appended last under flock
(opened with O_NOFOLLOW, regular files only) so a failure never leaves a partial state.
Strings used in output/classification (signature, task, target, id, probe names, message) and new_text
reject control/C1 characters, U+2028/U+2029, invisible and bidi characters and lone surrogates (exit 2);
new_text may contain LF and TAB only. Lines are split on LF everywhere (never str.splitlines).

Fail-Closed: invalid input / unreadable file / schema violation -> message on stderr, exit 2.
Exit 0 otherwise (candidate rejections are results, not errors); --check-tree exits 1 when the surface
is invalid (input errors are still 2).
"""

from __future__ import annotations

import argparse
import collections
import datetime
import difflib
import errno
import fcntl
import hashlib
import hmac
import json
import math
import os
import random
import re
import resource
import secrets
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unicodedata
from pathlib import Path, PurePosixPath
from typing import NamedTuple

try:  # optional: when present, SKILL.md frontmatter is cross-checked against a real YAML parser
    import yaml
except ImportError:
    yaml = None
if os.environ.get("HARNESS2_NO_YAML"):
    yaml = None  # force the conservative PyYAML-free mode (also used by the tests)

MAX_INPUT_BYTES = 1 << 20
MAX_TRACES = 10_000
MAX_MANIFEST = 32
MAX_TARGET_CHARS = 300
MAX_CANDIDATES = 200
MAX_PROBES = 200
MAX_NEW_TEXT_CHARS = 256 * 1024
SKILL_MAX_LINES = 500
DESC_MAX_CHARS = 160
ALWAYS_LOADED = frozenset({"C1", "C2", "C4", "C6"})
GATE_TIMEOUT_SEC = 300
DEFAULT_OUT_DIR = Path.home() / ".claude/session-data/swarm/evolve-proposals"
ID_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")  # used with fullmatch ($ would accept a trailing LF)

# Stable machine-readable scope declaration (`--capabilities`). Values are part of the contract:
# tests assert them; key order is not. This file carries no authoritative upstream component list,
# so upstream_components/upstream_component_count are deliberately absent rather than invented.
CAPABILITIES = {
    "mode": "offline-deterministic-subset",
    "offline": True,
    "rollout": False,
    "probe": False,
    "improve": False,
    "selection": False,
    "judge": False,
    "not_ported": ["recursion.py rollout/improve", "selection.py", "judge.py"],
    "components_source": "local-c1-c8-mapping (not upstream spec)",
}
_UNSAFE_CATEGORIES = frozenset(("Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp"))
# invisible characters that Unicode classifies as letters/marks/symbols: hangul/khmer fillers, braille blank, CGJ, musical null notehead
_EXTRA_INVISIBLE = frozenset((0x034F, 0x115F, 0x1160, 0x17B4, 0x17B5, 0x2800, 0x3164, 0xFFA0, 0x1D159))
_ASCII_BAD = {"strict": re.compile("[\x00-\x1f\x7f]"), "text": re.compile("[\x00-\x08\x0b-\x1f\x7f]"), "msg": None}


def unsafe_char(ch: str) -> bool:
    """Control, format, surrogate, private-use, unassigned, line/paragraph separators, non-ASCII spaces,
    variation selectors and the explicit invisible letters above (by Unicode category, not by ranges)."""
    o = ord(ch)
    cat = unicodedata.category(ch)
    if cat in _UNSAFE_CATEGORIES:
        return True
    if cat == "Zs":
        return ch != " "
    if cat == "Mn" and (0xFE00 <= o <= 0xFE0F or 0xE0100 <= o <= 0xE01EF or 0x180B <= o <= 0x180D or o == 0x180F):
        return True
    return o in _EXTRA_INVISIBLE


def has_unsafe(s: str, mode: str = "strict") -> bool:
    """mode strict: everything unsafe_char rejects; text (new_text): LF and TAB are allowed;
    msg (trace message): controls and line separators are allowed here and sanitized when rendered."""
    if s.isascii():
        r = _ASCII_BAD[mode]
        return bool(r and r.search(s))
    mn_run = 0
    check_mn = mode in ("strict", "text")
    for ch in s:
        if ord(ch) < 128:
            mn_run = 0
            if mode == "strict" and (ch < " " or ch == "\x7f"):
                return True
            if mode == "text" and ((ch < " " and ch not in "\n\t") or ch == "\x7f"):
                return True
            continue
        if unsafe_char(ch) and not (mode == "msg" and unicodedata.category(ch) in ("Cc", "Zl", "Zp")):
            return True
        if check_mn:
            if unicodedata.category(ch) == "Mn":
                mn_run += 1
                if mn_run >= 4:
                    return True
            else:
                mn_run = 0
    return False


def sanitize(s: str) -> str:
    return "".join(" " if unsafe_char(c) else c for c in s)
COPY_IGNORE = shutil.ignore_patterns("__pycache__", "node_modules", ".git")
ENTRY_HEAD_RE = re.compile(r"^### ([0-9a-f]{16})$")
ENTRY_FIELD_RE = re.compile(r"^- (\w+): (.*)$")


class Fail(Exception):
    """Fail-Closed input error (exit code 2)."""


# ------------------------------------------------------------------ input helpers
def _read_bytes(path: Path, label: str) -> bytes:
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(path, flags)
    except OSError as e:
        raise Fail(f"cannot read {label} {path}: {e.strerror or e}") from e
    try:
        st = os.fstat(fd)
    except OSError as e:
        os.close(fd)
        raise Fail(f"cannot read {label} {path}: {e.strerror or e}") from e
    if not stat.S_ISREG(st.st_mode):
        os.close(fd)
        raise Fail(f"cannot read {label} {path}: not a regular file")
    if st.st_size > MAX_INPUT_BYTES:
        os.close(fd)
        raise Fail(f"{label} {path} exceeds {MAX_INPUT_BYTES} bytes")
    try:
        with os.fdopen(fd, "rb") as f:
            data = f.read(MAX_INPUT_BYTES + 1)
    except OSError as e:
        raise Fail(f"cannot read {label} {path}: {e.strerror or e}") from e
    if len(data) > MAX_INPUT_BYTES:
        raise Fail(f"{label} {path} exceeds {MAX_INPUT_BYTES} bytes")
    return data


def read_text(path: Path, label: str) -> str:
    data = _read_bytes(path, label)
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as e:
        raise Fail(f"cannot read {label} {path}: not valid UTF-8") from e


def no_ctrl(v: str, where: str, key: str) -> None:
    if has_unsafe(v):
        raise Fail(f"{where}: '{key}' contains control, invisible or surrogate characters")


def req_str(obj: dict, key: str, where: str, max_len: int) -> str:
    v = obj.get(key)
    if isinstance(v, str):
        no_ctrl(v, where, key)
    if not isinstance(v, str) or not v.strip():
        raise Fail(f"{where}: '{key}' must be a non-empty string")
    if len(v) > max_len:
        raise Fail(f"{where}: '{key}' exceeds {max_len} chars")
    return v


TARGET_RE = re.compile(r"[A-Za-z0-9._/@+-]+")  # allowlist: patch(1) and shells must read the path as one name


def check_target(t: str, where: str) -> str:
    p = PurePosixPath(t)
    if p.is_absolute() or ".." in p.parts or "\\" in t or "\x00" in t or p.as_posix() in ("", "."):
        raise Fail(f"{where}: invalid target {t!r} (must be a repo-relative path without '..')")
    if not TARGET_RE.fullmatch(t):  # GUARD:target-allowlist
        raise Fail(f"{where}: invalid target {t!r} (allowed characters: A-Z a-z 0-9 . _ / @ + -)")
    return p.as_posix()


def parse_manifest(obj: dict, where: str) -> list[str]:
    """AHE-style edited-file list: bounded, validated, deterministic (fail closed on malformed input)."""
    raw = obj.get("manifest", [])
    if not isinstance(raw, list):
        raise Fail(f"{where}: 'manifest' must be an array of repo-relative paths")
    if len(raw) > MAX_MANIFEST:
        raise Fail(f"{where}: 'manifest' has more than {MAX_MANIFEST} entries")
    out: list[str] = []
    for n, p in enumerate(raw, 1):
        if not isinstance(p, str):
            raise Fail(f"{where}: manifest[{n}] must be a string")
        if len(p) > MAX_TARGET_CHARS:
            raise Fail(f"{where}: manifest[{n}] exceeds {MAX_TARGET_CHARS} chars")
        out.append(check_target(p, f"{where} manifest[{n}]"))
    return sorted(set(out))


def norm_sig(s: str) -> str:
    return " ".join(s.lower().split())


def one_line(s: str, limit: int) -> str:
    return " ".join(sanitize(s).split())[:limit]


class _StrictJSONError(ValueError):
    """Strict RFC-8259 JSON violation (duplicate keys, NaN/Infinity, or non-finite float)."""


def _reject_dup_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    obj: dict[str, object] = {}
    for k, v in pairs:
        if k in obj:
            raise _StrictJSONError(f"duplicate JSON key {k!r}")
        obj[k] = v
    return obj


def _reject_json_constant(const: str) -> object:
    raise _StrictJSONError(f"non-standard JSON constant {const!r}")


def _parse_finite_float(s: str) -> float:
    val = float(s)
    if not math.isfinite(val):
        raise _StrictJSONError(f"non-finite JSON float {s!r}")
    return val


def _json_loads_strict(s: str) -> object:
    return json.loads(
        s,
        object_pairs_hook=_reject_dup_keys,
        parse_constant=_reject_json_constant,
        parse_float=_parse_finite_float,
    )


def load_traces(path: Path) -> tuple[list[dict], str]:
    """Return (records, sha256 hex of the input); the digest seeds the Training/Held-Out split."""
    raw = _read_bytes(path, "traces")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as e:
        raise Fail(f"cannot read traces {path}: not valid UTF-8") from e
    digest = hashlib.sha256(raw).hexdigest()
    rows: list[dict] = []
    for n, line in enumerate(text.split("\n"), 1):  # JSONL separator is LF only (not U+2028/U+0085)
        if not line.strip():
            continue
        if len(rows) >= MAX_TRACES:
            raise Fail(f"traces {path} has more than {MAX_TRACES} records")
        where = f"traces {path} line {n}"
        try:
            obj = _json_loads_strict(line)
        except json.JSONDecodeError as e:
            raise Fail(f"traces {path}: invalid JSON at line {n}: {e.msg}") from e
        except _StrictJSONError as e:
            raise Fail(f"traces {path}: invalid JSON at line {n}: {e}") from e
        except RecursionError as e:
            raise Fail(f"traces {path}: line {n}: JSON nesting too deep") from e
        if not isinstance(obj, dict):
            raise Fail(f"{where}: record must be a JSON object")
        msg = obj.get("message", "")
        if not isinstance(msg, str):
            raise Fail(f"{where}: 'message' must be a string")
        if has_unsafe(msg, "msg"):
            raise Fail(f"{where}: 'message' contains control, invisible or surrogate characters")
        rows.append(
            {
                "signature": norm_sig(req_str(obj, "signature", where, 200)),
                "task": req_str(obj, "task", where, 200),
                "target": check_target(req_str(obj, "target", where, MAX_TARGET_CHARS), where),
                "message": msg,
                "manifest": parse_manifest(obj, where),
            }
        )
    if not rows:
        raise Fail(f"traces {path} is empty (no records)")
    return rows, digest


def load_candidates(path: Path, root: Path) -> list[dict]:
    text = read_text(path, "candidates")
    try:
        data = _json_loads_strict(text)
    except json.JSONDecodeError as e:
        raise Fail(f"candidates {path}: invalid JSON: {e.msg} (line {e.lineno})") from e
    except _StrictJSONError as e:
        raise Fail(f"candidates {path}: invalid JSON: {e}") from e
    except RecursionError as e:
        raise Fail(f"candidates {path}: JSON nesting too deep") from e
    if not isinstance(data, list):
        raise Fail(f"candidates {path} must be a JSON array")
    if len(data) > MAX_CANDIDATES:
        raise Fail(f"candidates {path} has more than {MAX_CANDIDATES} entries")
    out, seen = [], set()
    root_res = root.resolve()
    for i, obj in enumerate(data):
        where = f"candidates {path} [{i}]"
        if not isinstance(obj, dict):
            raise Fail(f"{where}: entry must be a JSON object")
        cid = obj.get("id")
        if not isinstance(cid, str) or not ID_RE.fullmatch(cid):
            raise Fail(f"{where}: invalid candidate id {cid!r} (allowed: [A-Za-z0-9._-]{{1,64}})")
        if cid in seen:
            raise Fail(f"{where}: duplicate candidate id {cid!r}")
        seen.add(cid)
        new_text = obj.get("new_text")
        if not isinstance(new_text, str) or len(new_text) > MAX_NEW_TEXT_CHARS:
            raise Fail(f"{where}: 'new_text' must be a string of at most {MAX_NEW_TEXT_CHARS} chars")
        if has_unsafe(new_text, "text"):  # GUARD:newtext-unsafe
            raise Fail(f"{where}: 'new_text' contains control, invisible or surrogate characters")
        target = check_target(req_str(obj, "target", where, MAX_TARGET_CHARS), where)
        resolved = (root_res / target).resolve()
        if root_res not in resolved.parents:
            raise Fail(f"{where}: target {target!r} resolves outside the repo root")
        category = obj.get("category")
        if category is not None and category not in ("A", "B", "C"):
            raise Fail(f"{where}: 'category' must be one of A, B, C (got {category!r})")
        probes = obj.get("probes")
        if not isinstance(probes, list) or len(probes) > MAX_PROBES:
            raise Fail(f"{where}: 'probes' must be a list of at most {MAX_PROBES} entries")
        names = set()
        for p in probes:
            if isinstance(p, dict) and isinstance(p.get("name"), str):
                no_ctrl(p["name"], where, "probes[].name")
            if (
                not isinstance(p, dict)
                or not isinstance(p.get("name"), str)
                or not p["name"]
                or not isinstance(p.get("before"), bool)
                or not isinstance(p.get("after"), bool)
                or p["name"] in names
            ):
                raise Fail(f"{where}: 'probes' entries need a unique string name and bool before/after")
            names.add(p["name"])
        manifest_obj = obj.get("ahe_manifest")
        if manifest_obj is not None:
            if not isinstance(manifest_obj, dict):
                raise Fail(f"{where}: 'ahe_manifest' must be an object")
            rc_val = manifest_obj.get("root_cause")
            if rc_val is not None:
                if not isinstance(rc_val, str):
                    raise Fail(f"{where}: 'ahe_manifest.root_cause' must be a string")
                no_ctrl(rc_val, where, "ahe_manifest.root_cause")
            for list_key in ("predicted_fixes", "regression_risks"):
                items = manifest_obj.get(list_key)
                if items is not None:
                    if not isinstance(items, list):
                        raise Fail(f"{where}: 'ahe_manifest.{list_key}' must be a list")
                    for idx, item in enumerate(items):
                        if not isinstance(item, str):
                            raise Fail(f"{where}: 'ahe_manifest.{list_key}[{idx}]' must be a string")
                        no_ctrl(item, where, f"ahe_manifest.{list_key}[{idx}]")
        out.append(
            {
                "id": cid,
                "signature": norm_sig(req_str(obj, "signature", where, 200)),
                "target": target,
                "new_text": new_text,
                "category": category,
                "probes": probes,
                "ahe_manifest": manifest_obj,
            }
        )
    return out


# ------------------------------------------------------------------ stage 1 / 2
def classify(target: str) -> str | None:
    """Map a repo-relative path to a Harness² component (C1-C8), or None."""
    p = PurePosixPath(target)
    name, parts = p.name, p.parts
    if name == "SYSTEM.md":
        return "C1"
    if name == "EXPERIENCE.md":
        return "C3"
    if name in ("AGENTS.md", "CLAUDE.md"):
        return "C4"
    if name == "SKILL.md" and len(parts) >= 3 and parts[-3] == "skills":
        return "C6"
    if p.suffix == ".md" and "rules" in parts[:-1]:
        return "C2"
    if p.suffix == ".md" and len(parts) >= 2 and parts[-2] == "agents":
        return "C5"
    if p.suffix == ".py" and "scripts" in parts[:-1]:
        return "C7"
    # hooks/pi/*.ts are deployed into ~/.pi/agent/extensions (merged directory)
    if p.suffix == ".ts" and ("extensions" in parts[:-1] or parts[-3:-1] == ("hooks", "pi")):
        return "C8"
    return None


def hypothesis_category(target: str) -> str | None:
    """swarm-evolve hypothesis category from the target path, or None when the path fits none.

    A: Domain Learning (.trail/)  B: Skill Refinement (skills/)  C: Harness / Routing / Context Config
    (harnesses/, models/, hooks/, extensions/). The three are kept strictly apart: one candidate, one category.
    """
    parts = PurePosixPath(target).parts
    if ".trail" in parts:
        return "A"
    if "skills" in parts[:-1]:
        return "B"
    if any(x in parts[:-1] for x in ("harnesses", "models", "hooks", "extensions")):
        return "C"
    return None


def cluster_traces(traces: list[dict], min_occ: int) -> list[dict]:
    groups: dict[str, list[dict]] = collections.defaultdict(list)
    for t in traces:
        groups[t["signature"]].append(t)
    clusters = []
    for sig in sorted(groups):
        items = groups[sig]
        tasks = sorted({t["task"] for t in items})
        counts = collections.Counter(t["target"] for t in items)
        target = sorted(counts, key=lambda k: (-counts[k], k))[0]
        c = {
            "signature": sig,
            "count": len(items),
            "tasks": len(tasks),
            "scope": "INV" if len(tasks) >= 2 else "DOM",
            "target": target,
            "manifests": sorted({p for t in items for p in t.get("manifest", ())}),
            "component": classify(target),
            "sample": next((t["message"] for t in items if t["message"]), sig),
            "status": "accepted",
            "reason": None,
        }
        if len(items) < min_occ:  # GUARD:min-occurrences
            c["status"], c["reason"] = "rejected", "below_min_occurrences"
        elif c["component"] is None:  # GUARD:cluster-unclassified
            c["status"], c["reason"] = "rejected", "unclassified_target"
        clusters.append(c)
    return clusters


# ------------------------------------------------------------------ harness tree (upstream harness2/core/tree.py)
# Deterministic half of google-research/harness2 (harness2/core/tree.py, commit 68688175): the harness is ONE
# editable surface of known files, and every candidate edit is validated inside that whole tree before
# it is proposed. The stochastic half (LLM proposer, anonymised pairwise selection, alpha-beta judge)
# has no offline equivalent; compose() below replaces the human "apply one diff" step deterministically.


class SurfaceSpec(NamedTuple):
    """The files a candidate may rewrite — the agent/ tree deployed into ~/.pi/agent."""

    name: str
    always_on: tuple[str, ...]
    memory: str
    skill_dir: str
    agent_dir: str
    plugin_dir: str
    rules_dir: str
    script_dirs: tuple[str, ...]
    always_on_cap_reason: str
    source_files: tuple[str, ...] = ()  # shared sources on the surface; not injected, so not budgeted


DOTFILES_SURFACE = SurfaceSpec(
    name="pi",
    always_on=("agent/harnesses/pi/SYSTEM.md", "agent/harnesses/pi/AGENTS.md"),  # C1 + C4: injected every turn
    memory="agent/context/library/EXPERIENCE.md",  # C3: read on demand
    skill_dir="agent/skills",
    agent_dir="agent/agents",
    plugin_dir="agent/harnesses/pi/extensions",
    rules_dir="agent/rules",
    script_dirs=("agent/scripts",),
    always_on_cap_reason="every character here is paid on every turn and competes with the agent's output budget",
    # gen-tool-{agents,system}.sh pi compose the deployed pair from these; editing them is on the surface
    source_files=(
        "agent/AGENTS.md",
        "agent/AGENTS-pi-supplement.md",
        "agent/SYSTEM.md",
        "agent/SYSTEM-pi-supplement.md",
    ),
)

# upstream reads exactly these bytes of a frontmatter head
FM_HEAD_CHARS = 600
# `scripts/x.sh` resolves inside this repo: agent/scripts/ or ANY skill's scripts/ (skills cross-reference
# each other: swarm-loop calls swarm-release-gate/scripts/verify.sh as `scripts/verify.sh`).
REF_SCRIPT = re.compile(r"(?<![\w/])scripts/([A-Za-z0-9_.-]+\.(?:sh|py))")
REF_CLAUDE_SKILL = re.compile(r"~/\.claude/skills/([a-z0-9_-]+)/(?:scripts/([A-Za-z0-9_.-]+\.(?:sh|py))|(load\.sh))")


def _frontmatter_lines(text: str) -> list[str] | None:
    lines = text.split("\n")
    if not lines or lines[0].rstrip(" \t") != "---":
        return None
    end = next((i for i in range(1, len(lines)) if lines[i].rstrip(" \t") == "---"), None)
    if end is None:
        return None
    return lines[1:end]


def fm_field(head: str, key: str) -> str | None:
    fm_lines = _frontmatter_lines(head)
    scope = "\n".join(fm_lines) if fm_lines is not None else head[:FM_HEAD_CHARS]
    if key == "name" and len(re.findall(r"^name[ \t]*:", scope, re.M)) > 1:
        return None
    matches = re.findall(rf"^{re.escape(key)}:[ \t]*(\S+)[ \t]*$", scope, re.M)
    if key == "name" and len(matches) > 1:
        return None
    return matches[0] if matches else None


TEXT_SUFFIXES = frozenset({".md", ".sh", ".py", ".ts", ".js", ".json", ".txt", ".yml", ".yaml", ".toml", ".conf"})


def _within_root(p: Path, root_real: Path) -> bool:
    try:
        resolved = p.resolve(strict=True)
    except OSError:
        return False
    return resolved == root_real or root_real in resolved.parents


def surface_files(surface: SurfaceSpec, root: Path) -> list[str]:
    """Every text file of the surface (upstream read_tree), sorted: candidates may only touch these.
    Binary assets (png/svg/xsd/...) and harness-managed `.system/` skills are not editable harness text.
    Symlinks resolving outside root are excluded."""
    root_real = root.resolve()
    out: set[str] = set()
    for rel in (*surface.always_on, surface.memory, *surface.source_files):
        p = root / rel
        if p.is_file() and _within_root(p, root_real):
            out.add(rel)
    for d in surface.script_dirs:
        base = root / d
        if base.is_dir() and _within_root(base, root_real):
            out |= {
                p.relative_to(root).as_posix()
                for p in base.rglob("*")
                if p.is_file() and p.suffix in (".sh", ".py") and "__pycache__" not in p.parts and _within_root(p, root_real)
            }
    sd = root / surface.skill_dir
    if sd.is_dir() and _within_root(sd, root_real):
        for skill in sd.iterdir():
            if skill.is_dir() and not skill.name.startswith(".") and _within_root(skill, root_real):
                out |= {
                    p.relative_to(root).as_posix()
                    for p in skill.rglob("*")
                    if p.is_file() and p.suffix in TEXT_SUFFIXES and _within_root(p, root_real)
                }
    for d, pat in ((surface.agent_dir, "*.md"), (surface.plugin_dir, "*.ts"), (surface.rules_dir, "*.md")):
        base = root / d
        if base.is_dir() and _within_root(base, root_real):
            out |= {
                p.relative_to(root).as_posix()
                for p in base.rglob(pat)
                if p.is_file() and "__pycache__" not in p.parts and _within_root(p, root_real)
            }
    return sorted(out)


def read_tree(surface: SurfaceSpec, root: Path) -> dict[str, str]:
    return {rel: read_text(root / rel, "harness file") for rel in surface_files(surface, root)}


def on_surface(surface: SurfaceSpec, rel: str) -> bool:
    """Prefix check is enough: candidate targets already passed check_target() and classify()."""
    return rel in surface.always_on or rel == surface.memory or rel in surface.source_files or any(
        rel.startswith(d + "/")
        for d in (*surface.script_dirs, surface.skill_dir, surface.agent_dir, surface.plugin_dir, surface.rules_dir)
    )


def _skill_names(surface: SurfaceSpec, tree: dict[str, str]) -> list[str]:
    pre = surface.skill_dir + "/"
    depth = len(PurePosixPath(surface.skill_dir).parts) + 2  # <skill_dir>/<name>/SKILL.md
    return sorted(
        PurePosixPath(rel).parts[-2]
        for rel in tree
        if rel.startswith(pre) and rel.endswith("/SKILL.md") and len(PurePosixPath(rel).parts) == depth
    )


def _agent_names(surface: SurfaceSpec, tree: dict[str, str]) -> list[str]:
    pre = surface.agent_dir + "/"
    return sorted(rel[len(pre) : -3] for rel in tree if rel.startswith(pre) and rel.endswith(".md") and "/" not in rel[len(pre) :])


def validate_tree(
    surface: SurfaceSpec, tree: dict[str, str], *, always_on_max: int = 0, require_skill_triggers: bool = False
) -> dict:
    """Upstream tree.validate. Every message names the file, the rule, and why the agent silently loses the
    capability. `always_on_max=0` disables the cap (upstream passes a per-surface budget at call time; this
    repo's injected budget is model dependent, so the cap is opt-in via --always-on-cap)."""
    errs: list[str] = []
    warns: list[str] = []
    body = "\n\n".join(tree.get(rel, "") for rel in surface.always_on)  # upstream always_on_text()
    missing = [rel for rel in surface.always_on if rel not in tree]
    if missing:  # upstream is_tree(): a tree is a directory that has at least one always-on file
        errs.append(f"harness tree is missing always-on file(s): {' | '.join(missing)}")
    elif not body.strip():
        errs.append(f"{surface.always_on[0]} is empty; the harness would silently lose its always-on rules")
    if always_on_max and len(body) > always_on_max:
        errs.append(f"always-on content is {len(body)} chars, over the {always_on_max} cap; {surface.always_on_cap_reason}")

    skills = _skill_names(surface, tree)
    for name in skills:
        rel = f"{surface.skill_dir}/{name}/SKILL.md"
        head = tree.get(rel, "")
        if skill_description(head) is None:
            errs.append(f"{rel} needs a `description:` in its frontmatter, or the skill is dropped SILENTLY at load")
        if fm_field(head, "name") != name:
            errs.append(f"{rel} needs frontmatter `name: {name}` matching its directory (a mismatch is dropped SILENTLY at load)")
        if name not in body:
            msg = f"skill '{name}' is never named in the always-on text, so the agent is not told to invoke it"
            (errs if require_skill_triggers else warns).append(msg)

    agents = _agent_names(surface, tree)
    for name in agents:
        rel = f"{surface.agent_dir}/{name}.md"
        head = tree.get(rel, "")
        if fm_field(head, "name") != name:
            errs.append(f"{rel} needs frontmatter `name: {name}`")
        if not re.search(r"^description:[ \t]*(?:\S|$)", head[:FM_HEAD_CHARS], re.M):
            errs.append(f"{rel} needs a `description:`")

    for rel in sorted(tree):
        if rel.endswith(".py") and (PurePosixPath(rel).parent.as_posix() in surface.script_dirs or "/scripts/" in rel):
            try:
                compile(tree[rel], rel, "exec")
            except (SyntaxError, ValueError) as e:  # ValueError: NUL byte in source
                errs.append(f"{rel} does not compile: {type(e).__name__}: {one_line(str(e), 160)}")

    have = {PurePosixPath(rel).name for rel in tree if rel.endswith((".sh", ".py"))}
    for rel in sorted(tree):
        if not (rel in surface.always_on or (rel.endswith("/SKILL.md") and on_surface(surface, rel))):
            continue
        src = tree[rel]
        for ref in sorted(set(REF_SCRIPT.findall(src))):
            if ref not in have:
                errs.append(f"{rel} invokes `scripts/{ref}` but that file is not in the harness")
        for skill, f, load in sorted(set(REF_CLAUDE_SKILL.findall(src))):
            want = f"scripts/{f}" if f else "load.sh"
            if f"{surface.skill_dir}/{skill}/{want}" not in tree:
                errs.append(f"{rel} invokes `~/.claude/skills/{skill}/{want}` but that file is not in the harness")

    def under(d: str) -> int:  # prefix, matching on_surface() (agent/scripts/ has nested dirs)
        return sum(1 for rel in tree if rel.startswith(d + "/"))

    return {
        "ok": not errs,
        "errors": errs,
        "warnings": warns,
        "message": " | ".join(errs),
        "always_on_chars": len(body),
        "always_on_cap": always_on_max or None,
        "census": {
            "n_files": len(tree),
            "skills": len(skills),
            "sub_agents": len(agents),
            "scripts": sum(under(d) for d in surface.script_dirs),
            "plugins": under(surface.plugin_dir),
            "rules": under(surface.rules_dir),
        },
    }


def tree_lines(tree: dict[str, str]) -> set[str]:
    return {f"{rel}:{ln}" for rel, c in tree.items() for ln in split_lines(c) if ln.strip()}


def tree_diversity(trees: dict[str, dict[str, str]]) -> dict:
    """Upstream tree.diversity: pairwise line Jaccard over the candidate trees (path names included, blank
    lines ignored), so collapse to one body is visible."""
    sets = {cid: tree_lines(t) for cid, t in trees.items()}
    ids = sorted(sets)
    out = {"n": len(ids), "n_distinct": len({tuple(sorted(t.items())) for t in trees.values()}), "mean_line_jaccard": 1.0}
    if len(ids) < 2:
        return out
    vals = []
    for i, a in enumerate(ids):
        for b in ids[i + 1 :]:
            union = sets[a] | sets[b]
            vals.append(len(sets[a] & sets[b]) / len(union) if union else 1.0)
    out["mean_line_jaccard"] = round(sum(vals) / len(vals), 4)
    return out


_FILE_FSYNC_IGNORED = frozenset(
    getattr(errno, name) for name in ("EINVAL", "ENOTSUP") if hasattr(errno, name)
)
_DIR_FSYNC_IGNORED = frozenset(
    getattr(errno, name)
    for name in ("EINVAL", "EBADF", "EROFS", "EPERM", "ENOTSUP")
    if hasattr(errno, name)
)


def _fsync_dir(dirpath: Path) -> None:
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        dfd = os.open(dirpath, flags)
    except OSError as e:
        if e.errno in _DIR_FSYNC_IGNORED:
            return
        raise
    try:
        os.fsync(dfd)
    except OSError as e:
        if e.errno not in _DIR_FSYNC_IGNORED:
            raise
    finally:
        os.close(dfd)


def write_atomic(dest: Path, body: str, label: str = "proposal") -> str:
    """O_EXCL temp file + fsync + os.replace: a pre-planted symlink at the destination is replaced, never followed."""
    try:
        dest.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=dest.parent, prefix=".harness2-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(body)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, dest)
        except BaseException:
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass
            raise
        _fsync_dir(dest.parent)
    except OSError as e:
        raise Fail(f"cannot write {label} {dest}: {e.strerror or e}") from e
    return str(dest)


def compose(
    surface: SurfaceSpec,
    base_tree: dict[str, str],
    accepted: list[dict],
    root: Path,
    out_path: Path,
    *,
    always_on_max: int,
    require_skill_triggers: bool,
    base_errors: frozenset[str],
    dry_run: bool,
) -> dict:
    """Merge every accepted candidate into ONE tree and validate it as a whole (a batch that is
    individually fine but collectively broken can never be produced). Errors already present in the
    baseline are subtracted, exactly as in stage 3.5, so a pre-existing defect cannot fall back every batch."""
    groups: dict[str, list[dict]] = collections.defaultdict(list)
    for c in accepted:
        groups[c["target"]].append(c)
    conflicts = [
        {"target": t, "ids": [c["id"] for c in cs]} for t, cs in sorted(groups.items()) if len({c["new_text"] for c in cs}) > 1
    ]
    merged = [cs[0] for _, cs in sorted(groups.items()) if len({c["new_text"] for c in cs}) == 1]
    res = {"status": "empty", "path": None, "applied": [c["id"] for c in merged], "conflicts": conflicts, "reasons": []}
    if not accepted:
        return res
    if conflicts:
        return {**res, "status": "fallback", "applied": [],
                "reasons": [f"conflicting edits for {c['target']}: {', '.join(c['ids'])}" for c in conflicts]}
    if dry_run:
        return {**res, "status": "dry-run"}
    tree = dict(base_tree)
    for c in merged:
        tree[c["target"]] = c["new_text"]
    v = validate_tree(surface, tree, always_on_max=always_on_max, require_skill_triggers=require_skill_triggers)
    new_errs = [e for e in v["errors"] if e not in base_errors]
    if new_errs:
        return {**res, "status": "fallback", "applied": [], "reasons": new_errs}
    body = "".join(build_diff(c, root) for c in merged)
    return {**res, "status": "written", "path": write_atomic(out_path, body, "composed diff")}


# ------------------------------------------------------------------ stage 3
def est_tokens(text: str) -> int:
    """Deterministic estimate: ceil(UTF-8 bytes / 4); byte based so CJK cannot hide growth."""
    return (len(text.encode("utf-8")) + 3) // 4


KEY_RE = re.compile(r"^([A-Za-z0-9_-]+)[ \t]*:(.*)$")


def odd_chars(x: str) -> bool:
    """Any whitespace other than ASCII space/TAB, or any control/format character."""
    return any((ch not in " \t" and ch.isspace()) or unicodedata.category(ch)[0] == "C" for ch in x)


def _fm_has_forbidden_yaml_syntax(fm_lines: list[str]) -> bool:
    return any(ln.rstrip(" \t") == "..." or ln.startswith(("%YAML", "%TAG")) for ln in fm_lines)


def skill_description(text: str) -> str | None:
    """Length-faithful reader of the single top-level `description` (YAML semantics: literal `|` keeps
    newlines and extra indentation, folded `>` and plain continuations join with a space). Returns None
    (-> skill_frontmatter) when the structure is missing, duplicated, non-standard or ambiguous:
    quoted keys, anchors/tags/flow values, nested mapping/sequence values, tab or jittering block
    indentation, explicit indent indicators, blank lines inside the value."""
    fm_lines = _frontmatter_lines(text)
    if fm_lines is None or _fm_has_forbidden_yaml_syntax(fm_lines):
        return None
    keys: list[tuple[str, str, list[str]]] = []
    for line in fm_lines:
        if line.startswith("#"):
            continue
        if not line.strip(" \t") or line[:1] in (" ", "\t") or line.startswith("- "):
            if not keys:
                if line.strip(" \t"):
                    return None
                continue
            keys[-1][2].append(line)
            continue
        m = KEY_RE.match(line)
        if not m:
            return None
        keys.append((m.group(1), m.group(2).strip(" \t"), []))
    if sum(1 for k in keys if k[0] == "name") > 1:
        return None
    found = [k for k in keys if k[0] == "description"]
    if len(found) != 1:
        return None
    _, val, cont = found[0]
    while cont and cont[-1] == "":
        cont.pop()  # only truly empty trailing lines are dropped; whitespace-only lines count as content (rejected below)
    if any(not c.strip(" \t") or c[:1] != " " or re.match(r"^ *\t", c) for c in cont):
        return None
    if any(odd_chars(x) for x in (val, *cont)):  # GUARD:desc-odd-chars (non-ASCII spaces, controls: YAML and str.strip disagree on them)
        return None
    if yaml is None:  # GUARD:noyaml-subset (conservative subset only: single-line plain scalar or simple block scalar)
        if val[:1] in (">", "|"):
            if not re.fullmatch(r"[>|]-?", val):
                return None
        elif cont or not val or val[0] in "\"'":
            return None
    if "\\" in val or any("\\" in c for c in cont):  # GUARD:desc-backslash (YAML escapes would decode to other characters)
        return None
    if val[:1] and val[0] in ">|":
        if not re.fullmatch(r"[>|]-?[ \t]*(#.*)?", val) or not cont:  # GUARD:desc-keep-chomp ('+' keeps trailing blank lines: rejected)
            return None
        indent = len(cont[0]) - len(cont[0].lstrip(" "))
        body = []
        for c in cont:
            lead = len(c) - len(c.lstrip(" "))
            if lead < indent or (val[0] == ">" and lead != indent):
                return None
            body.append(c[indent:])
        joined = ("\n" if val[0] == "|" else " ").join(body)
        if val[1:2] != "-":  # clip chomping keeps one final newline
            joined += "\n"
    else:
        if val[:1] and val[0] in "&*!%@`{[":
            return None
        parts = [c.strip(" \t") for c in cont]
        if any(x.startswith("- ") or x == "-" or ": " in x or x.endswith(":") for x in parts):
            return None
        joined = " ".join(x for x in [val, *parts] if x)
        if len(joined) >= 2 and joined[0] == joined[-1] and joined[0] in "\"'":
            joined = joined[1:-1]
    return joined or None


if yaml is not None:
    class _StrictFrontmatterLoader(yaml.SafeLoader):
        """SafeLoader rejecting duplicate mapping keys recursively, merge keys (`<<`), and anchors/aliases."""

        def compose_node(self, parent, index):
            if self.check_event(yaml.AliasEvent):
                ev = self.peek_event()
                raise yaml.composer.ComposerError(
                    None, None, "YAML aliases are not allowed in frontmatter", ev.start_mark
                )
            ev = self.peek_event()
            if getattr(ev, "anchor", None) is not None:
                raise yaml.composer.ComposerError(
                    None, None, "YAML anchors are not allowed in frontmatter", ev.start_mark
                )
            return super().compose_node(parent, index)

        def construct_mapping(self, node, deep=False):
            if not isinstance(node, yaml.MappingNode):
                raise yaml.constructor.ConstructorError(
                    None, None, f"expected a mapping node, but found {node.id}", node.start_mark
                )
            mapping = {}
            for key_node, value_node in node.value:
                if key_node.tag == "tag:yaml.org,2002:merge":
                    raise yaml.constructor.ConstructorError(
                        "while constructing a mapping", node.start_mark,
                        "YAML merge key '<<' is not allowed in frontmatter", key_node.start_mark,
                    )
                key = self.construct_object(key_node, deep=deep)
                try:
                    hash(key)
                except TypeError as exc:
                    raise yaml.constructor.ConstructorError(
                        "while constructing a mapping", node.start_mark,
                        "found unacceptable key", key_node.start_mark,
                    ) from exc
                if key in mapping:
                    raise yaml.constructor.ConstructorError(
                        "while constructing a mapping", node.start_mark,
                        f"found duplicate key {key!r}", key_node.start_mark,
                    )
                mapping[key] = self.construct_object(value_node, deep=deep)
            return mapping

    _StrictFrontmatterLoader.add_constructor(
        yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG,
        _StrictFrontmatterLoader.construct_mapping,
    )


def yaml_undermeasured(text: str, ours_len: int) -> bool:
    """True when PyYAML reads a longer (or non-string) description than the strict reader measured,
    or when strict frontmatter YAML checks fail (duplicate keys, merge keys, anchors/aliases, directives, `...`)."""
    if yaml is None:
        return False
    fm_lines = _frontmatter_lines(text)
    if fm_lines is None or _fm_has_forbidden_yaml_syntax(fm_lines):
        return True
    try:
        doc = yaml.load("\n".join(fm_lines) + "\n", Loader=_StrictFrontmatterLoader)
    except yaml.YAMLError:
        return True
    d = doc.get("description") if isinstance(doc, dict) else None
    return not isinstance(d, str) or len(d) > ours_len


# ------------------------------------------------------------------ stage 4
def split_probes(probes: list[dict], seed: str, salt: str = "") -> tuple[list[dict], list[dict]]:
    """Deterministic Training / Held-Out split (about one third held out, at least one).
    Uses SHA-256 when salt is unset and HMAC-SHA256 when a verifier-side salt is supplied."""
    if salt:
        key_bytes = salt.encode("utf-8")

        def _probe_key(name: str) -> str:
            return hmac.new(key_bytes, f"{seed}:{name}".encode("utf-8"), hashlib.sha256).hexdigest()
    else:
        def _probe_key(name: str) -> str:
            return hashlib.sha256(f"{seed}:{name}".encode()).hexdigest()

    keyed = sorted(probes, key=lambda p: (_probe_key(p["name"]), p["name"]))
    n_held = max(1, len(keyed) // 3)
    return keyed[n_held:], keyed[:n_held]


def security_commands(args: argparse.Namespace) -> tuple[list[str], bool]:
    """Return (gate commands, overridden). `{root}` inside a command is replaced by the tree under test."""
    overridden = True
    if args.security_cmd:
        cmds = list(args.security_cmd)
    elif os.environ.get("HARNESS2_SECURITY_CMDS"):
        cmds = [c for c in os.environ["HARNESS2_SECURITY_CMDS"].splitlines() if c.strip()]
    else:
        overridden = False
        cmds = [f"bash {{root}}/agent/scripts/{s}" for s in ("test-security-rules.sh", "test-write-scope-parity.sh")]
    if not cmds:  # GUARD:gate-empty
        raise Fail("no security gate commands configured (HARNESS2_SECURITY_CMDS is blank)")
    for c in cmds:
        try:
            if not shlex.split(c):
                raise ValueError("empty command")
        except ValueError as e:
            raise Fail(f"invalid security command {c!r}: {e}") from e
    return cmds, overridden


SANDBOX_PATH = "/usr/local/bin:/usr/bin:/bin"
GATE_ENV_ALLOW = ("PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "USER", "LOGNAME", "SHELL", "TERM", "TZ")
GATE_INNER_ENV = ("PYTHONDONTWRITEBYTECODE", "HARNESS2_REPO_ROOT", "LANG", "LC_ALL", "LC_CTYPE", "TZ")  # nothing else enters the sandbox
GATE_FSIZE = 128 << 20  # RLIMIT_FSIZE: largest single file
GATE_AS = 4 << 30  # RLIMIT_AS
GATE_NPROC = 512  # RLIMIT_NPROC inside the sandbox's own user namespace (counted per namespace, so the host's load is irrelevant)
GATE_TMPFS_BYTES = 256 << 20  # size of the sandbox /tmp tmpfs
GATE_COPY_QUOTA = 256 << 20  # total bytes the candidate may leave in its (host backed) copy
_SANDBOX_CACHE: dict[bool, tuple[list[str], str]] = {}


def sandbox_prefix(empty_proc: bool) -> tuple[list[str], str]:
    """bwrap argv prefix for the gate (no network, own pid/ipc/uts/user namespaces, read-only system, size-limited
    tmpfs /tmp and HOME) and its label, probed once. The host's /proc is NEVER exposed: a fresh procfs is used, or
    (only with --gate-empty-proc, when the environment refuses a fresh procfs) an empty /proc. Raises Fail (rc 2)
    when isolation cannot be created."""
    if empty_proc in _SANDBOX_CACHE:
        return _SANDBOX_CACHE[empty_proc]
    hint = "pass --allow-unsandboxed-gate to run the gate WITHOUT isolation (candidate code then runs with your privileges)"
    bwrap = shutil.which("bwrap")
    if bwrap is None:  # GUARD:sandbox-required
        raise Fail(f"cannot create a gate sandbox: bwrap not found in PATH; {hint}")
    base = ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--ro-bind", "/usr", "/usr",
            "--ro-bind", "/etc", "/etc", "--dev", "/dev", "--size", str(GATE_TMPFS_BYTES), "--tmpfs", "/tmp"]
    for d in ("/bin", "/sbin", "/lib", "/lib64"):
        if os.path.islink(d):
            base += ["--symlink", os.readlink(d), d]
        elif os.path.isdir(d):
            base += ["--ro-bind", d, d]

    def probe(proc_args: list[str]) -> list[str] | None:
        prefix = [bwrap, *base, *proc_args]
        try:
            r = subprocess.run([*prefix, "/usr/bin/true"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=30, check=False)
        except (OSError, subprocess.TimeoutExpired):
            return None
        return prefix if r.returncode == 0 else None

    fresh = probe(["--proc", "/proc"])
    if fresh is not None:
        _SANDBOX_CACHE[empty_proc] = (fresh, "bwrap")
        return _SANDBOX_CACHE[empty_proc]
    empty = probe(["--tmpfs", "/proc"])
    if empty is None:
        raise Fail(f"cannot create a gate sandbox: bwrap cannot create namespaces here; {hint}")
    if not empty_proc:  # GUARD:no-host-proc (never fall back to binding the host /proc)
        raise Fail("cannot create a gate sandbox: this environment refuses a fresh procfs (bwrap --proc) and the host /proc is never "
                   "exposed to candidate code. An empty /proc breaks tools that need /proc/self (e.g. bun, which the default gates use). "
                   f"Pass --gate-empty-proc for gates that do not need /proc, or {hint}")
    _SANDBOX_CACHE[empty_proc] = (empty, "bwrap (empty /proc)")
    return _SANDBOX_CACHE[empty_proc]


def kill_group(proc: subprocess.Popen) -> None:
    """SIGKILL the gate's whole process group (also sweeps grandchildren) and reap the leader."""
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    proc.wait()


def dir_size(root: Path, limit: int) -> int:
    """Total file bytes below root (symlinks not followed), stopping as soon as limit is exceeded."""
    total = 0
    for dp, _dn, fn in os.walk(root):
        for f in fn:
            try:
                total += os.lstat(os.path.join(dp, f)).st_size
            except OSError:
                pass
            if total > limit:
                return total
    return total


def run_gate(cmds: list[str], root: Path, sandbox: list[str] | None, writable: bool) -> tuple[bool, str]:
    """Run every gate command with cwd=root and HARNESS2_REPO_ROOT=root; any failure rejects.
    sandbox=None runs unisolated (--allow-unsandboxed-gate only); otherwise inside bwrap with root bound
    read-write (candidate copy, total size capped) or read-only (baseline), RLIMIT_FSIZE/NPROC/AS/CORE set, and
    only GATE_INNER_ENV forwarded. Output is discarded (only the exit code matters), the environment is an
    allowlist, and the process group is always killed afterwards (also on timeout, SIGTERM and SIGINT)."""
    env = {k: v for k, v in os.environ.items() if k in GATE_ENV_ALLOW or k.startswith("HARNESS2_")}  # GUARD:gate-env
    env.update(HARNESS2_REPO_ROOT=str(root), PYTHONDONTWRITEBYTECODE="1")  # no __pycache__ in the repo
    for c in cmds:
        argv = [a.replace("{root}", str(root)) for a in shlex.split(c)]
        limits = None
        if sandbox is not None:  # GUARD:sandbox-used
            inner = {"PATH": SANDBOX_PATH, "HOME": "/tmp/home", "TMPDIR": "/tmp", **{k: env[k] for k in GATE_INNER_ENV if k in env}}
            setenv = [x for k, v in sorted(inner.items()) for x in ("--setenv", k, v)]
            argv = [*sandbox, "--dir", "/tmp/home", *setenv, "--bind" if writable else "--ro-bind", str(root), str(root),
                    "--chdir", str(root), "--", "/usr/bin/bash", "-c", 'ulimit -u "$0" && exec "$@"', str(GATE_NPROC),  # GUARD:nproc
                    "/usr/bin/env", *argv]

            def limits() -> None:  # runs in the child before exec; lowers limits only (NPROC is set inside the user namespace, see above)
                resource.setrlimit(resource.RLIMIT_FSIZE, (GATE_FSIZE, GATE_FSIZE))  # GUARD:rlimits
                resource.setrlimit(resource.RLIMIT_AS, (GATE_AS, GATE_AS))
                resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        try:
            proc = subprocess.Popen(  # noqa: S603 - argv list, no shell
                argv, cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, start_new_session=True, preexec_fn=limits,
            )
        except OSError as e:
            return False, f"{c}: {e}"
        try:
            deadline = time.monotonic() + GATE_TIMEOUT_SEC
            while True:
                try:
                    rc = proc.wait(timeout=0.25)
                    break
                except subprocess.TimeoutExpired:
                    if sandbox is not None and writable and dir_size(root, GATE_COPY_QUOTA) > GATE_COPY_QUOTA:  # GUARD:copy-quota
                        kill_group(proc)
                        return False, f"{c}: copy quota exceeded"
                    if time.monotonic() > deadline:
                        kill_group(proc)
                        return False, f"{c}: timeout"
        finally:
            kill_group(proc)  # GUARD:gate-group-kill (BaseException such as SystemExit from SIGTERM passes through)
        if rc != 0:
            return False, f"{c}: exit {rc}"
    return True, ""


def _open_or_mkdir_nofollow(root_dir: Path, rel_dirs: tuple[str, ...]) -> int:
    """Walk rel_dirs beneath root_dir via dir_fd + O_NOFOLLOW, creating missing directories safely."""
    dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC
    step_flags = dir_flags | os.O_NOFOLLOW
    dfd = os.open(root_dir, dir_flags)
    try:
        for part in rel_dirs:
            try:
                next_fd = os.open(part, step_flags, dir_fd=dfd)
            except FileNotFoundError:
                try:
                    os.mkdir(part, 0o700, dir_fd=dfd)
                except FileExistsError:
                    pass
                next_fd = os.open(part, step_flags, dir_fd=dfd)
            os.close(dfd)
            dfd = next_fd
        return dfd
    except BaseException:
        os.close(dfd)
        raise


def _remove_escaping_symlinks(copy_root: Path) -> None:
    """Remove any copied symlinks inside copy_root whose target resolves outside copy_root."""
    root_real = copy_root.resolve()
    for dp, dns, fns in os.walk(copy_root, followlinks=False):
        base = Path(dp)
        for name in list(dns):
            p = base / name
            if p.is_symlink() and not _within_root(p, root_real):
                p.unlink()
                dns.remove(name)
        for name in fns:
            p = base / name
            if p.is_symlink() and not _within_root(p, root_real):
                p.unlink()


def gate_on_candidate(cand: dict, cmds: list[str], root: Path, sandbox: list[str] | None) -> tuple[bool, str]:
    """Copy agent/ to a temp tree, apply the candidate there, run the gate against the copy."""
    with tempfile.TemporaryDirectory(prefix="harness2-gate-") as tmp:
        copy_root = Path(tmp)
        try:
            agent_src = root / "agent"
            if agent_src.is_dir():
                if not _within_root(agent_src, root.resolve()):
                    return False, "agent directory escapes the repo root"
                shutil.copytree(agent_src, copy_root / "agent", symlinks=True, ignore=COPY_IGNORE)
            rel = PurePosixPath(cand["target"])
            if rel.is_absolute() or ".." in rel.parts or not rel.parts:
                return False, "target escapes the gate tree"
            try:
                parent_fd = _open_or_mkdir_nofollow(copy_root, rel.parts[:-1])
            except OSError as e:
                if e.errno in (errno.ELOOP, errno.ENOTDIR):
                    return False, "target escapes the gate tree"
                raise
            tmp_name = f".h2tmp-{secrets.token_hex(8)}"
            created = False
            try:
                fd = os.open(
                    tmp_name,
                    os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                    0o600,
                    dir_fd=parent_fd,
                )
                created = True
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    f.write(cand["new_text"])
                os.replace(tmp_name, rel.parts[-1], src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
                created = False
            finally:
                if created:
                    try:
                        os.unlink(tmp_name, dir_fd=parent_fd)
                    except FileNotFoundError:
                        pass
                os.close(parent_fd)
            _remove_escaping_symlinks(copy_root)
        except (OSError, shutil.Error) as e:
            return False, f"cannot prepare gate tree: {e}"
        return run_gate(cmds, copy_root, sandbox, True)


LEAKAGE_PATTERNS = (
    re.compile(r"/tmp/[A-Za-z0-9_./-]+", re.IGNORECASE),
    re.compile(r"\b(?:probe_|eval_answer|expected_score|pytest_fixture)\w*\b", re.IGNORECASE),
)
_HTML_COMMENT_RE = re.compile(r"<!--[\s\S]*?-->")
_MD_COMMENT_LINK_RE = re.compile(r"^[ \t]*\[//\]:[ \t]*#", re.M)
_CONFUSABLE_MAP = str.maketrans({
    # Cyrillic lowercase & uppercase homoglyphs
    "\u0430": "a", "\u0432": "b", "\u0435": "e", "\u043a": "k", "\u043c": "m",
    "\u043d": "h", "\u043e": "o", "\u0440": "p", "\u0441": "c", "\u0442": "t",
    "\u0443": "y", "\u0445": "x", "\u0455": "s", "\u0456": "i", "\u0458": "j",
    "\u0475": "v", "\u04bb": "h", "\u04cf": "l", "\u051d": "w",
    "\u0410": "A", "\u0412": "B", "\u0415": "E", "\u041a": "K", "\u041c": "M",
    "\u041d": "H", "\u041e": "O", "\u0420": "P", "\u0421": "C", "\u0422": "T",
    "\u0425": "X", "\u0405": "S", "\u0406": "I", "\u0408": "J", "\u04ae": "Y",
    "\u0474": "V", "\u051c": "W",
    # Greek lowercase & uppercase homoglyphs
    "\u03b1": "a", "\u03b2": "b", "\u03b5": "e", "\u03b9": "i", "\u03ba": "k",
    "\u03bd": "v", "\u03bf": "o", "\u03c1": "p", "\u03c2": "c", "\u03c4": "t",
    "\u03c5": "u", "\u03c7": "x", "\u03f2": "c", "\u03f3": "j",
    "\u0391": "A", "\u0392": "B", "\u0395": "E", "\u0396": "Z", "\u0397": "H",
    "\u0399": "I", "\u039a": "K", "\u039c": "M", "\u039d": "N", "\u039f": "O",
    "\u03a1": "P", "\u03a4": "T", "\u03a5": "Y", "\u03a7": "X", "\u03f9": "C",
    "\u037f": "J",
    # Slash & dash lookalikes
    "\u2215": "/", "\u2044": "/", "\u2571": "/",
    "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2014": "-", "\u2212": "-",
})


def _normalize_for_leakage(text: str) -> str:
    return unicodedata.normalize("NFKC", text).translate(_CONFUSABLE_MAP)


def _leakage_hit_counts(text: str, *, is_skill: bool) -> collections.Counter[str]:
    counts: collections.Counter[str] = collections.Counter()
    views = (
        text,
        _normalize_for_leakage(text),
        _normalize_for_leakage(_HTML_COMMENT_RE.sub("", text)),
    )
    for pat in LEAKAGE_PATTERNS:
        pat_counts: collections.Counter[str] = collections.Counter()
        for view in views:
            view_hits = collections.Counter(m.group(0).lower() for m in pat.finditer(view))
            pat_counts |= view_hits
        counts += pat_counts
    if is_skill:
        html_n = len(_HTML_COMMENT_RE.findall(text))
        if html_n:
            counts["html_comment"] += html_n
        md_n = len(_MD_COMMENT_LINK_RE.findall(text))
        if md_n:
            counts["markdown_comment"] += md_n
    return counts


def check_leakage(cand: dict, baseline: str = "") -> list[str]:
    """RRSI leakage critic: detect newly introduced benchmark/fixture leakage and hidden comments."""
    text = cand.get("new_text", "")
    is_skill = classify(cand.get("target", "")) == "C6"
    new_hits = _leakage_hit_counts(text, is_skill=is_skill)
    if baseline:
        base_hits = _leakage_hit_counts(baseline, is_skill=is_skill)
        new_hits = new_hits - base_hits
    return sorted(new_hits.elements())


def annealed_max_lines(round_idx: int, base: int = 80) -> int:
    """RRSI annealed edit-line budget (shrinks across self-improvement rounds)."""
    return max(10, round(base * (0.85 ** max(0, round_idx))))


def diff_changed_lines(before: str, after: str) -> int:
    count = 0
    for line in difflib.unified_diff(split_lines(before), split_lines(after), lineterm="", n=0):
        if line.startswith(("+++", "---", "@@")):
            continue
        if line.startswith(("+", "-")):
            count += 1
    return count


def bootstrap_net_gain_lower_bound(probes: list[dict], seed: str, samples: int = 1000) -> float:
    """RRSI statistical floor: 5th-percentile bootstrap lower bound on net probe improvement."""
    if not probes:
        return 0.0
    deltas = [
        (1.0 if (not p["before"] and p["after"]) else -1.0 if (p["before"] and not p["after"]) else 0.0)
        for p in probes
    ]
    n = len(deltas)
    rng = random.Random(int.from_bytes(hashlib.sha256(seed.encode("utf-8")).digest()[:8], "big"))
    rates = []
    for _ in range(max(20, samples)):
        s = sum(deltas[rng.randrange(n)] for _ in range(n))
        rates.append(s / n)
    rates.sort()
    idx = max(0, min(len(rates) - 1, int(0.05 * (len(rates) - 1))))
    return round(rates[idx], 4)


def mcnemar_exact_p(fixes: int, regressions: int) -> float:
    """Two-sided exact McNemar binomial p-value over discordant probe pairs (fixes, regressions)."""
    n = fixes + regressions
    if n <= 0:
        return 1.0
    k = min(fixes, regressions)
    tail = sum(math.comb(n, i) for i in range(k + 1))
    return round(min(1.0, (2 * tail) / (1 << n)), 6)


def evaluate_ahe_manifest(cand: dict, train: list[dict], held: list[dict]) -> dict | None:
    """AHE decision observability: cross-check predicted manifest flips against observed probes."""
    manifest = cand.get("ahe_manifest")
    if not isinstance(manifest, dict):
        return None
    all_probes = {p["name"]: p for p in [*train, *held]}
    actual_fixes = sorted(p["name"] for p in all_probes.values() if not p["before"] and p["after"])
    actual_regressions = sorted(p["name"] for p in all_probes.values() if p["before"] and not p["after"])
    predicted_fixes = [str(x) for x in manifest.get("predicted_fixes", []) if isinstance(x, str)]
    hits = sum(1 for name in predicted_fixes if name in set(actual_fixes)) if predicted_fixes else 0
    hit_rate = round(hits / len(predicted_fixes), 3) if predicted_fixes else None
    falsified = bool(actual_regressions) or (bool(predicted_fixes) and hits == 0)
    return {
        "root_cause": str(manifest.get("root_cause", ""))[:200],
        "predicted_fixes": predicted_fixes,
        "actual_fixes": actual_fixes,
        "actual_regressions": actual_regressions,
        "predicted_hit_rate": hit_rate,
        "falsified": falsified,
    }


def _open_regular_ro(path: Path, max_bytes: int | None = None) -> int | None:
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
    except OSError:
        os.close(fd)
        return None
    if not stat.S_ISREG(st.st_mode) or (max_bytes is not None and st.st_size > max_bytes):
        os.close(fd)
        return None
    return fd


def _read_regular_bounded(path: Path, max_bytes: int = MAX_INPUT_BYTES) -> str | None:
    fd = _open_regular_ro(path, max_bytes)
    if fd is None:
        return None
    try:
        with os.fdopen(fd, "rb") as f:
            data = f.read(max_bytes + 1)
    except OSError:
        return None
    if len(data) > max_bytes or b"\x00" in data:
        return None
    try:
        return data.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        return None


def _iter_bounded_lines(fd: int, max_bytes: int = MAX_INPUT_BYTES):
    remaining = max_bytes
    try:
        with os.fdopen(fd, "rb") as f:
            while remaining > 0:
                raw = f.readline(remaining + 1)
                if not raw:
                    break
                if len(raw) > remaining:
                    break
                remaining -= len(raw)
                if b"\x00" in raw:
                    continue
                try:
                    yield raw.decode("utf-8", errors="strict")
                except UnicodeDecodeError:
                    continue
    except OSError:
        return


def prune_audit(root: Path, telemetry_path: Path | None = None, traces_dir: Path | None = None) -> dict:
    """Inspect active vs deferred custom tool counts & optional JSONL session telemetry + evolve traces."""
    ext_dir = root / "agent/harnesses/pi/extensions"
    direct: list[str] = []
    deferred: list[str] = []
    reg_re = re.compile(r"pi\.registerTool\(\s*\{([\s\S]*?)\bparameters\s*:")
    name_re = re.compile(r"\bname\s*:\s*['\"]([^'\"]+)['\"]")
    exp_re = re.compile(r"\bexposure\s*:\s*['\"]([^'\"]+)['\"]")
    if ext_dir.is_dir():
        for ts in sorted(ext_dir.glob("*.ts")):
            src = _read_regular_bounded(ts)
            if src is None:
                continue
            for m in reg_re.finditer(src):
                body = m.group(1)
                nm = name_re.search(body)
                if not nm:
                    continue
                em = exp_re.search(body)
                exp = em.group(1) if em else "direct"
                if exp in ("direct", "model-only"):
                    direct.append(nm.group(1))
                else:
                    deferred.append(nm.group(1))
    telemetry_summary: dict = {
        "sessions": 0,
        "zero_input_sessions": 0,
        "mean_cache_hit_pct": None,
        "mean_cost_usd": None,
    }
    if telemetry_path is not None:
        fd = _open_regular_ro(telemetry_path)
        if fd is not None:
            sessions = 0
            zero_in = 0
            hit_sum = 0.0
            hit_cnt = 0
            cost_sum = 0.0
            cost_cnt = 0
            for raw_line in _iter_bounded_lines(fd):
                if not raw_line.strip():
                    continue
                try:
                    rec = json.loads(raw_line)
                except (json.JSONDecodeError, ValueError, RecursionError):
                    continue
                if not isinstance(rec, dict):
                    continue
                sessions += 1
                hit = rec.get("cacheHitRatePct")
                if isinstance(hit, (int, float)) and not isinstance(hit, bool) and math.isfinite(float(hit)):
                    hit_sum += float(hit)
                    hit_cnt += 1
                cost = rec.get("estimatedCostUsd")
                if isinstance(cost, (int, float)) and not isinstance(cost, bool) and math.isfinite(float(cost)):
                    cost_sum += float(cost)
                    cost_cnt += 1
                if (
                    (rec.get("inputTokens") or 0) == 0
                    and (rec.get("cacheReadTokens") or 0) == 0
                    and (rec.get("cacheWriteTokens") or 0) == 0
                ):
                    zero_in += 1
            if sessions:
                telemetry_summary = {
                    "sessions": sessions,
                    "zero_input_sessions": zero_in,
                    "mean_cache_hit_pct": round(hit_sum / hit_cnt, 2) if hit_cnt else None,
                    "mean_cost_usd": round(cost_sum / cost_cnt, 5) if cost_cnt else None,
                }
    trace_summary: dict = {"files": 0, "records": 0, "filtered_test_records": 0, "filtered_worktree_records": 0, "top_signatures": []}
    test_prefix_re = re.compile(r"^(?:fx|trw|test)[a-z0-9_-]*-", re.IGNORECASE)
    if traces_dir is not None and traces_dir.is_dir():
        sig_counts: collections.Counter[str] = collections.Counter()
        n_files = 0
        n_records = 0
        filtered_test = 0
        filtered_worktree = 0
        for p in sorted(traces_dir.glob("*.jsonl"))[:100]:
            fd = _open_regular_ro(p)
            if fd is None:
                continue
            is_test_file = bool(test_prefix_re.match(p.name))
            n_files += 1
            for raw_line in _iter_bounded_lines(fd):
                if not raw_line.strip():
                    continue
                try:
                    rec = json.loads(raw_line)
                except (json.JSONDecodeError, ValueError, RecursionError):
                    continue
                if isinstance(rec, dict) and isinstance(rec.get("signature"), str):
                    task_val = str(rec.get("task", "")).strip()
                    target_val = str(rec.get("target", "")).strip()
                    if is_test_file or test_prefix_re.match(task_val):
                        filtered_test += 1
                        continue
                    if target_val.startswith(".claude/worktrees/"):
                        filtered_worktree += 1
                        continue
                    n_records += 1
                    sig_counts[norm_sig(rec["signature"])] += 1
        trace_summary = {
            "files": n_files,
            "records": n_records,
            "filtered_test_records": filtered_test,
            "filtered_worktree_records": filtered_worktree,
            "top_signatures": [{"signature": s, "count": c} for s, c in sig_counts.most_common(5)],
        }
    return {
        "direct_tools": sorted(direct),
        "direct_count": len(direct),
        "deferred_count": len(deferred),
        "harness_tax_ok": len(direct) <= 5,
        "telemetry": telemetry_summary,
        "evolve_traces": trace_summary,
    }


# ------------------------------------------------------------------ evaluation
def evaluate(
    cand: dict,
    kept: dict[str, dict],
    root: Path,
    seed: str,
    gate,
    tree_ctx: dict | None = None,
    rrsi: bool = False,
    rrsi_round: int | None = None,
    noise_floor: float = 0.0,
    split_salt: str = "",
) -> dict:
    res = {
        "id": cand["id"],
        "component": None,
        "category": hypothesis_category(cand["target"]),
        "scope": None,
        "status": "rejected",
        "reasons": [],
        "delta_tokens": None,
        "advertised_delta_tokens": None,
        "tree_errors": None,
        "split": None,
        "training_regressions": None,
        "training_fixes": None,
        "heldout_fixes": None,
        "heldout_regressions": None,
        "heldout_bootstrap_lb": None,
        "mcnemar_exact_p": None,
        "vacuous_probes": None,
        "proposal": None,
    }
    cluster = kept.get(cand["signature"])
    if cluster is None:
        res["reasons"].append("noise_signature")
        return res
    declared = cand.get("category")
    if declared is not None and declared != res["category"]:  # GUARD:category-mismatch
        res["reasons"].append("category_mismatch")
        return res
    comp = classify(cand["target"])
    if comp is None:
        res["reasons"].append("unclassified_target")
        return res
    res["component"], res["scope"] = comp, cluster["scope"]
    if tree_ctx is not None and not on_surface(tree_ctx["surface"], cand["target"]):
        # upstream can only edit its surface; a target outside it would reach the gate untested
        res["reasons"].append("off_surface_target")
        return res

    bpath = root / cand["target"]
    baseline = read_text(bpath, "baseline") if bpath.exists() else ""
    new = cand["new_text"]
    res["delta_tokens"] = est_tokens(new) - est_tokens(baseline)
    if new == baseline:
        res["reasons"].append("no_change")
        return res
    if rrsi:
        leaks = check_leakage(cand, baseline)
        if leaks:  # GUARD:rrsi-leakage-critic
            res["reasons"].append("rrsi_leakage")
    if rrsi_round is not None:
        max_lines = annealed_max_lines(rrsi_round)
        if diff_changed_lines(baseline, new) > max_lines:  # GUARD:rrsi-annealed-budget
            res["reasons"].append("rrsi_edit_budget")
    # The always-on projection (name+description) is what is injected every turn; it is reported for
    # visibility (null when either side's description does not parse). The budget guard below keeps
    # charging C6 by file size: that is a LOCAL conservation law (stricter than upstream, which hard-caps
    # the always-on text and never charges a skill body).
    if comp == "C6":
        base_desc, new_desc = skill_description(baseline), skill_description(new)
        if base_desc is not None and new_desc is not None:
            adv = f"name: {fm_field(new, 'name') or ''}\ndescription: {new_desc}"
            adv0 = f"name: {fm_field(baseline, 'name') or ''}\ndescription: {base_desc}"
            res["advertised_delta_tokens"] = est_tokens(adv) - est_tokens(adv0)
    if comp in ALWAYS_LOADED and res["delta_tokens"] > 0:  # GUARD:net-token-budget
        res["reasons"].append("net_token_budget")
    if comp == "C6":
        if new.count("\n") + (0 if new.endswith("\n") or not new else 1) > SKILL_MAX_LINES:  # GUARD:skill-lines
            res["reasons"].append("skill_lines")
        desc = skill_description(new)
        if desc is None:
            res["reasons"].append("skill_frontmatter")
        elif yaml_undermeasured(new, len(desc)):  # GUARD:yaml-crosscheck
            res["reasons"].append("skill_frontmatter")
        elif len(desc) > DESC_MAX_CHARS:  # GUARD:skill-description
            res["reasons"].append("skill_description")
    if res["reasons"]:
        return res
    if tree_ctx is not None and on_surface(tree_ctx["surface"], cand["target"]):
        tree = dict(tree_ctx["base"])
        tree[cand["target"]] = new
        v = validate_tree(
            tree_ctx["surface"],
            tree,
            always_on_max=tree_ctx["cap"],
            require_skill_triggers=tree_ctx["require_triggers"],
        )
        # only errors this candidate INTRODUCES: a pre-existing baseline defect must not block every edit
        new_errs = [e for e in v["errors"] if e not in tree_ctx["base_errors"]]
        if new_errs:  # GUARD:tree-invalid (upstream validates the whole candidate tree)
            res["tree_errors"] = new_errs
            res["reasons"].append("tree_invalid")
    if res["reasons"]:
        return res

    if not cand["probes"]:
        res["reasons"].append("no_probes")
        return res
    train, held = split_probes(cand["probes"], seed, salt=split_salt)
    res["split"] = {"train": sorted(p["name"] for p in train), "held_out": sorted(p["name"] for p in held)}
    held_fixes = sum(1 for p in held if not p["before"] and p["after"])
    held_regs = sum(1 for p in held if p["before"] and not p["after"])
    train_regs = sum(1 for p in train if p["before"] and not p["after"])
    train_fixes = sum(1 for p in train if not p["before"] and p["after"])
    res["heldout_fixes"] = held_fixes
    res["heldout_regressions"] = held_regs
    res["heldout_bootstrap_lb"] = bootstrap_net_gain_lower_bound(held, f"{seed}:{cand['id']}:held")
    total_fixes = train_fixes + held_fixes
    total_regs = train_regs + held_regs
    res["mcnemar_exact_p"] = mcnemar_exact_p(total_fixes, total_regs)
    res["vacuous_probes"] = total_fixes == 0 and total_regs == 0
    if held_regs > 0:  # GUARD:heldout-regression
        res["reasons"].append("heldout_regression")
        return res
    res["training_regressions"] = train_regs
    res["training_fixes"] = train_fixes
    manifest_check = evaluate_ahe_manifest(cand, train, held)
    if manifest_check is not None:
        res["ahe_manifest"] = manifest_check
    if res["training_regressions"] > res["training_fixes"]:  # GUARD:training-regression
        res["reasons"].append("training_regression")
        return res
    lb = bootstrap_net_gain_lower_bound([*train, *held], f"{seed}:{cand['id']}")
    res["bootstrap_lower_bound"] = lb
    if noise_floor > 0.0 and lb < noise_floor:  # GUARD:rrsi-noise-floor
        res["reasons"].append("below_noise_floor")
        return res
    why = gate(cand)  # GUARD:security-gate
    if why:
        res["reasons"].append(why)
        return res
    res["status"] = "accepted"
    return res


# ------------------------------------------------------------------ stage 5
def entry_id(pattern: str, target: str, scope: str) -> str:
    """Experience entry id: first 16 hex of SHA-256("pattern\\ntarget\\nscope")."""
    return hashlib.sha256("\n".join((pattern, target, scope)).encode("utf-8")).hexdigest()[:16]


def parse_experience(text: str) -> list[dict]:
    entries: list[dict] = []
    for line in text.split("\n"):
        m = ENTRY_HEAD_RE.match(line)
        if m:
            entries.append({"id": m.group(1)})
            continue
        f = ENTRY_FIELD_RE.match(line)
        if f and entries:
            entries[-1].setdefault(f.group(1), f.group(2))
    return entries


def bounded_manifest(manifests: list[str], max_chars: int = 300, max_entries: int = 5) -> str:
    """Render a manifest without cutting a path in half; elide the rest as +N."""
    out: list[str] = []
    used = 0
    for i, p in enumerate(manifests[:max_entries]):
        add = len(p) + (1 if out else 0)
        if used + add > max_chars:
            return ",".join([*out, f"+{len(manifests) - i}"])
        out.append(p)
        used += add
    if len(manifests) > max_entries:
        out.append(f"+{len(manifests) - max_entries}")
    return ",".join(out)


def render_entry(eid: str, c: dict, today: str) -> str:
    ev = f"{c['count']} occurrences across {c['tasks']} task(s); sample: {one_line(c['sample'], 300)}"
    manifests = c.get("manifests") or []
    if manifests:
        ev += f"; manifest: {bounded_manifest(manifests)}"
    for v in (c["signature"], ev, c["target"], c["scope"]):
        if has_unsafe(v):  # defence in depth: a field must never span lines
            raise Fail("refusing to render an experience entry with control characters")
    return (
        f"### {eid}\n- pattern: {c['signature']}\n- evidence: {ev}\n"
        f"- target: {c['target']}\n- scope: {c['scope']}\n- created: {today}\n"
    )


def open_experience(path: Path, write: bool) -> int:
    """Open without following symlinks (O_NONBLOCK so a FIFO cannot hang); must be a regular file."""
    flags = (os.O_RDWR | os.O_APPEND) if write else os.O_RDONLY
    try:
        fd = os.open(path, flags | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    except OSError as e:
        if e.errno == errno.ELOOP:
            raise Fail(f"experience {path} is a symbolic link (refusing to follow it)") from e
        raise Fail(f"cannot read experience {path}: {e.strerror or e}") from e
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise Fail(f"cannot read experience {path}: not a regular file")
    return fd


def read_experience_fd(fd: int, path: Path) -> str:
    data, off = [], 0
    while chunk := os.pread(fd, 1 << 16, off):
        data.append(chunk)
        off += len(chunk)
        if off > MAX_INPUT_BYTES:
            raise Fail(f"experience {path} exceeds {MAX_INPUT_BYTES} bytes")
    raw = b"".join(data)
    if b"\x00" in raw:
        raise Fail(f"cannot read experience {path}: contains NUL byte")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError as e:
        raise Fail(f"cannot read experience {path}: not valid UTF-8") from e


def preflight_experience(path: Path, write: bool) -> None:
    """Everything that could make the final append fail for input reasons, checked BEFORE any diff is written."""
    fd = open_experience(path, write)  # GUARD:preflight
    try:
        read_experience_fd(fd, path)
    finally:
        os.close(fd)


def distill(clusters: list[dict], exp_path: Path, dry_run: bool) -> dict:
    """Append new entries (flock held from read to append, one write). Runs LAST so that any earlier
    failure leaves EXPERIENCE.md untouched; a failed (partial) append is rolled back with ftruncate."""
    fd = open_experience(exp_path, write=not dry_run)
    try:
        if not dry_run:
            fcntl.flock(fd, fcntl.LOCK_EX)
            try:
                fst = os.fstat(fd)
                lst = os.lstat(exp_path)
            except OSError as e:
                raise Fail(f"cannot verify experience {exp_path}: {e.strerror or e}") from e
            if (fst.st_ino, fst.st_dev) != (lst.st_ino, lst.st_dev):
                raise Fail(f"experience {exp_path} was replaced while acquiring lock")
        text = read_experience_fd(fd, exp_path)
        known = {e["id"] for e in parse_experience(text)}
        added, dups, blocks = [], [], []
        today = datetime.date.today().isoformat()
        for c in clusters:
            if c["status"] != "accepted":
                continue
            eid = entry_id(c["signature"], c["target"], c["scope"])
            if eid in known:  # GUARD:sha256-dedup
                dups.append(eid)
                continue
            known.add(eid)
            added.append(eid)
            blocks.append(render_entry(eid, c, today))
        if blocks and not dry_run:
            payload = (("" if text.endswith("\n") else "\n") + "\n" + "\n".join(blocks)).encode("utf-8")
            orig_len, done = os.fstat(fd).st_size, 0
            try:
                while done < len(payload):  # O_APPEND: append only
                    n = os.write(fd, payload[done:])
                    if n <= 0:
                        raise OSError(errno.EIO, "short write")
                    done += n
                try:
                    os.fsync(fd)
                except OSError as e:
                    if e.errno not in _FILE_FSYNC_IGNORED:
                        raise
            except OSError as e:
                try:
                    os.ftruncate(fd, orig_len)  # GUARD:append-rollback
                except OSError as e2:
                    raise Fail(f"cannot append to experience {exp_path}: {e.strerror or e}; rollback failed: {e2.strerror or e2}") from e
                raise Fail(f"cannot append to experience {exp_path}: {e.strerror or e}") from e
        return {"added": added, "duplicates": dups}
    finally:
        os.close(fd)  # also releases the flock


def split_lines(t: str) -> list[str]:
    """Split on LF only (keepends); str.splitlines would also split on VT/FF/NEL/U+2028 and corrupt hunks."""
    parts = t.split("\n")
    return [p + "\n" for p in parts[:-1]] + ([parts[-1]] if parts[-1] else [])


def build_diff(cand: dict, root: Path) -> str:
    bpath = root / cand["target"]
    exists = bpath.exists()
    old = read_text(bpath, "baseline") if exists else ""
    diff = difflib.unified_diff(
        split_lines(old),
        split_lines(cand["new_text"]),
        fromfile=f"a/{cand['target']}" if exists else "/dev/null",
        tofile=f"b/{cand['target']}",
    )
    # a line without trailing newline needs the standard marker or patch(1) rejects the diff
    return "".join(ln if ln.endswith("\n") else ln + "\n\\ No newline at end of file\n" for ln in diff)


def write_proposal(cand_id: str, body: str, out_dir: Path) -> str:
    return write_atomic(out_dir / f"harness2-{cand_id}.diff", body, "proposal")


# ------------------------------------------------------------------ CLI
def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        description="Harness² offline self-evolution pipeline (see module docstring for formats). "
        "Candidates are only emitted as diffs; no candidate target is written. EXPERIENCE.md is appended "
        "unless --dry-run, and --compose-out is repo-guarded like --out-dir."
    )
    ap.add_argument("--traces", type=Path, help="failure traces (JSONL); omit only with --check-tree")
    ap.add_argument(
        "--capabilities",
        action="store_true",
        help="print the pipeline's capability scope (offline deterministic subset; rollout/probe/improve/selection/judge "
        "are NOT PORTED; C1-C8 is a local mapping) as one JSON object and exit 0; needs no --traces/--check-tree",
    )
    ap.add_argument(
        "--check-tree",
        action="store_true",
        help="validate the harness tree at --repo-root and exit (0 valid, 1 invalid, 2 input error); needs no "
        "traces and ignores --candidates/--experience/--compose-out",
    )
    ap.add_argument(
        "--always-on-cap",
        type=int,
        default=0,
        metavar="N",
        help="reject when the always-on text of the surface exceeds N chars (0 = no cap, the default)",
    )
    ap.add_argument(
        "--require-skill-triggers",
        action="store_true",
        help="treat a skill never named in the always-on text as an error (upstream behaviour); default is a warning "
        "because Claude Code / Pi advertise the skill catalog themselves",
    )
    ap.add_argument("--compose-out", type=Path, help="path of the merged diff (default <out-dir>/composed.diff)")
    ap.add_argument("--candidates", type=Path, help="candidate changes (JSON array)")
    ap.add_argument("--min-occurrences", type=int, default=3, help="minimum cluster size N (default 3)")
    ap.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR, help=f"proposal diff directory (default {DEFAULT_OUT_DIR})")
    ap.add_argument("--experience", type=Path, help="EXPERIENCE.md to append to (default <repo-root>/agent/context/library/EXPERIENCE.md)")
    ap.add_argument("--repo-root", type=Path, default=Path(__file__).resolve().parents[3], help="repository root (baseline files)")
    ap.add_argument(
        "--security-cmd",
        action="append",
        help="security gate command (repeatable; `{root}` is replaced by the tree under test; also exported as "
        "HARNESS2_REPO_ROOT and used as cwd). Overrides the default test-security-rules.sh / "
        "test-write-scope-parity.sh and the HARNESS2_SECURITY_CMDS env var (newline separated); honoured in production "
        "too and reported as security_gate.overridden",
    )
    ap.add_argument("--seed", type=int, help="Training/Held-Out split seed (default: derived from the SHA-256 of the traces input)")
    ap.add_argument(
        "--split-salt-env",
        type=str,
        default=None,
        metavar="ENV_VAR",
        help="optional environment variable name holding a secret salt for HMAC-SHA256 Training/Held-Out probe splitting",
    )
    ap.add_argument(
        "--allow-unsandboxed-gate",
        action="store_true",
        help="DANGEROUS: run the security gate (which executes the candidate's code from the copied tree) without bwrap "
        "isolation. Without this flag the pipeline fails closed (exit 2) when no sandbox can be created. A warning is "
        "printed to stderr and recorded in the JSON report",
    )
    ap.add_argument(
        "--gate-empty-proc",
        action="store_true",
        help="when the environment refuses a fresh procfs for the gate sandbox (common in containers), use an EMPTY /proc "
        "instead of failing closed. The host /proc is never exposed. Tools that need /proc/self (bun, so the default gates) "
        "do not work with it; use it with gates that do not need /proc",
    )
    ap.add_argument("--dry-run", action="store_true", help="evaluate only; write no EXPERIENCE.md entries or diffs")
    ap.add_argument("--json", action="store_true", help="print the report as JSON")
    ap.add_argument("--rrsi", action="store_true", help="enable RRSI leakage critic regularization")
    ap.add_argument("--rrsi-round", type=int, default=None, help="enable RRSI annealed edit-line budget for round N")
    ap.add_argument("--noise-floor", type=float, default=0.0, help="RRSI 5th-percentile bootstrap lower bound floor (default 0.0)")
    ap.add_argument("--prune-audit", action="store_true", help="audit direct/deferred custom tool count & telemetry and exit 0")
    ap.add_argument("--telemetry", type=Path, default=None, help="optional sessions.jsonl path for --prune-audit")
    return ap


def esc(s: str) -> str:
    """Escape control/invisible characters for terminal output."""
    return "".join((f"\\u{ord(c):04x}" if ord(c) <= 0xFFFF else f"\\U{ord(c):08x}") if unsafe_char(c) else c for c in s)


def run(args: argparse.Namespace) -> dict:
    if args.min_occurrences < 1:
        raise Fail("--min-occurrences must be >= 1")
    if args.always_on_cap < 0:
        raise Fail("--always-on-cap must be >= 0 (0 disables the cap)")
    if args.traces is None and not args.check_tree and not args.prune_audit:
        raise Fail("--traces or --check-tree is required")
    root = args.repo_root.resolve()  # GUARD:root-resolve ({root}, cwd and HARNESS2_REPO_ROOT must agree)
    if not root.is_dir():  # upstream is_tree(): a mistyped --repo-root must not be reported as valid
        raise Fail(f"--repo-root {args.repo_root} is not a directory")
    if args.prune_audit:
        tpath = args.telemetry or (Path.home() / ".pi/agent/telemetry/sessions.jsonl")
        trpath = Path.home() / ".claude/session-data/swarm/evolve-traces"
        return {"prune_audit": prune_audit(root, tpath, trpath), "exit_code": 0}
    surface = DOTFILES_SURFACE
    tree_ctx: dict = {
        "surface": surface,
        "cap": args.always_on_cap,
        "require_triggers": args.require_skill_triggers,
    }
    tree_ctx["base"] = read_tree(surface, root)
    base_tree_check = validate_tree(
        surface, tree_ctx["base"], always_on_max=args.always_on_cap, require_skill_triggers=args.require_skill_triggers
    )
    tree_ctx["base_errors"] = frozenset(base_tree_check["errors"])
    if args.check_tree:
        return {"dry_run": True, "tree": base_tree_check, "warnings": base_tree_check["warnings"],
                "exit_code": 0 if base_tree_check["ok"] else 1}
    exp_path = args.experience or root / "agent/context/library/EXPERIENCE.md"
    if exp_path.name != "EXPERIENCE.md":
        raise Fail(f"--experience must point to a file named EXPERIENCE.md (got {exp_path.name})")
    root_res = root
    od = args.out_dir.resolve()  # symlinks and '..' are resolved before the check
    if od == root_res or root_res in od.parents:  # GUARD:protected-out-dir
        raise Fail(f"--out-dir {args.out_dir} is inside the repository tree {root_res} (proposals go outside the repo)")
    if args.compose_out is not None:
        co = args.compose_out.resolve()
        if co == root_res or root_res in co.parents:  # GUARD:protected-compose-out
            raise Fail(f"--compose-out {args.compose_out} is inside the repository tree {root_res} (proposals go outside the repo)")

    preflight_experience(exp_path, not args.dry_run)
    traces, digest = load_traces(args.traces)
    cands = load_candidates(args.candidates, root) if args.candidates else []
    cmds, overridden = security_commands(args)
    seed = str(args.seed) if args.seed is not None else digest
    split_salt = ""
    if args.split_salt_env is not None:
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", args.split_salt_env):
            raise Fail(f"--split-salt-env must be a valid environment variable name (got {args.split_salt_env!r})")
        split_salt = os.environ.get(args.split_salt_env, "")
        if not split_salt:
            raise Fail(f"--split-salt-env {args.split_salt_env!r} is unset or empty")
    clusters = cluster_traces(traces, args.min_occurrences)
    kept = {c["signature"]: c for c in clusters if c["status"] == "accepted"}

    warnings: list[str] = []
    if overridden:
        warnings.append(f"security gate overridden by --security-cmd/HARNESS2_SECURITY_CMDS; commands: {'; '.join(esc(c) for c in cmds)}")
    if args.allow_unsandboxed_gate:
        warnings.append("--allow-unsandboxed-gate: the gate and the candidate code in the copied tree run WITHOUT isolation")
    if yaml is None and any(classify(c["target"]) == "C6" for c in cands):
        warnings.append("PyYAML is not available: SKILL.md descriptions are checked with the conservative strict subset only "
                        "(single-line plain or simple block scalars; anything else is rejected)")
    for w in warnings:
        print(f"harness2-offline: WARNING: {w}", file=sys.stderr)

    gate_state: dict = {
        "ran": False, "ok": None, "overridden": overridden, "commands": cmds,
        "sandbox": "none (--allow-unsandboxed-gate)" if args.allow_unsandboxed_gate else None,
    }

    def get_sandbox() -> list[str] | None:
        if args.allow_unsandboxed_gate:
            return None
        sb, label = sandbox_prefix(args.gate_empty_proc)
        gate_state["sandbox"] = label
        return sb

    def gate(cand: dict) -> str | None:
        """None = pass, otherwise the rejection reason. The baseline gate runs once, candidates run on a copy."""
        sb = get_sandbox()
        if not gate_state["ran"]:
            gate_state.update(ran=True, ok=run_gate(cmds, root, sb, False)[0])
        if not gate_state["ok"]:
            return "security_gate_baseline"
        return None if gate_on_candidate(cand, cmds, root, sb)[0] else "security_gate"

    # (1) validate everything and build every diff in memory; (2) write diffs; (3) append EXPERIENCE.md last.
    results = [
        evaluate(
            c,
            kept,
            root,
            seed,
            gate,
            tree_ctx,
            rrsi=args.rrsi,
            rrsi_round=args.rrsi_round,
            noise_floor=args.noise_floor,
            split_salt=split_salt,
        )
        for c in cands
    ]
    diffs = [(c["id"], build_diff(c, root)) for c, r in zip(cands, results) if r["status"] == "accepted"]
    by_id = {r["id"]: r for r in results}
    if not args.dry_run:
        for cid, body in diffs:
            by_id[cid]["proposal"] = write_proposal(cid, body, args.out_dir)
    accepted = [c for c, r in zip(cands, results) if r["status"] == "accepted"]
    applied_trees = {}
    for c in accepted:
        t = dict(tree_ctx["base"])
        t[c["target"]] = c["new_text"]
        applied_trees[c["id"]] = t
    diversity = tree_diversity(applied_trees)
    composed = compose(
        surface,
        tree_ctx["base"],
        accepted,
        root,
        args.compose_out or args.out_dir / "composed.diff",
        always_on_max=args.always_on_cap,
        require_skill_triggers=args.require_skill_triggers,
        base_errors=tree_ctx["base_errors"],
        dry_run=args.dry_run,
    )
    experience = distill(clusters, exp_path, args.dry_run)
    return {
        "dry_run": args.dry_run,
        "clusters": [{k: v for k, v in c.items() if k != "sample"} for c in clusters],
        "candidates": results,
        "security_gate": gate_state,
        "tree": base_tree_check,
        "diversity": diversity,
        "composed": composed,
        "warnings": warnings,
        "experience": experience,
    }


def print_human(rep: dict) -> None:
    if "prune_audit" in rep:
        pa = rep["prune_audit"]
        print(f"prune-audit: direct={pa['direct_count']} ({','.join(pa['direct_tools'])}) deferred={pa['deferred_count']} ok={pa['harness_tax_ok']}")
        return
    if "clusters" not in rep:  # --check-tree
        t = rep["tree"]
        print(f"tree: {'ok' if t['ok'] else 'INVALID'} always_on={t['always_on_chars']} chars "
              f"census={json.dumps(t['census'], sort_keys=True)}")
        for e in t["errors"]:
            print(f"error: {e}")
        for w in t["warnings"]:
            print(f"warning: {w}")
        return
    for w in rep["warnings"]:
        print(f"WARNING: {w}")
    t = rep["tree"]
    print(f"tree: {'ok' if t['ok'] else 'invalid'} always_on={t['always_on_chars']} chars census={json.dumps(t['census'], sort_keys=True)}")
    for c in rep["clusters"]:
        print(f"cluster {c['status']:8} n={c['count']} {c['scope']} {c['component']} {c['signature']!r} {c['reason'] or ''}")
    for r in rep["candidates"]:
        print(f"candidate {r['id']}: {r['status']} {','.join(r['reasons'])} {r['proposal'] or ''}".rstrip())
    co = rep["composed"]
    print(f"composed: {co['status']} applied={len(co['applied'])} conflicts={len(co['conflicts'])} {co['path'] or ''}".rstrip())
    for reason in co["reasons"]:
        print(f"composed reason: {reason}")
    e = rep["experience"]
    print(f"experience: +{len(e['added'])} new, {len(e['duplicates'])} duplicate{' (dry-run)' if rep['dry_run'] else ''}")


def _exit_on_signal(signo: int, _frame) -> None:
    raise SystemExit(128 + signo)  # unwinds through the gate's finally/with blocks (group kill, temp tree removal)


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    sys.stdout.reconfigure(errors="backslashreplace")  # never fail on printing after EXPERIENCE.md was written
    if args.capabilities:  # scope probe: no input, no repo access, one stable JSON object on stdout
        print(json.dumps(CAPABILITIES, ensure_ascii=False))
        return 0
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, _exit_on_signal)
    try:
        rep = run(args)
    except Fail as e:
        print(f"harness2-offline: error: {e}", file=sys.stderr)
        return 2
    except OSError as e:
        print(f"harness2-offline: error: I/O failure: {e}", file=sys.stderr)
        return 2
    except (RecursionError, ValueError, UnicodeError, MemoryError) as e:  # last-resort fail-closed (no traceback)
        print(f"harness2-offline: error: invalid input ({type(e).__name__}: {e})", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130
    rc = rep.pop("exit_code", 0)
    if args.json:
        print(json.dumps(rep, ensure_ascii=False, indent=2))
    else:
        print_human(rep)
    return rc


if __name__ == "__main__":
    sys.exit(main())
