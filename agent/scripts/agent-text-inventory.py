#!/usr/bin/env python3
"""Inventory of agent-facing prose and the bytes each costs a session's context window.

Load classes (what a harness puts in context without the model asking for it):
  always       root instruction text injected every session (per harness, see ROOTS)
  generated    build output of `always` sources (counted once, via its sources)
  description  SKILL.md / agents/*.md: frontmatter description always, body on demand
  on-demand    other agent/ prose: costs context only when a tool call opens it
  human        repo docs for people; agents only see them if they open them

usage: agent-text-inventory.py [--tsv] [--check-budget]
  --tsv           one row per file: bytes, always_bytes, class, path
  --check-budget  exit 1 if any harness root exceeds ROOT_BUDGET (no regrowth of prose)
"""
import glob
import os
import re
import subprocess
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))

# Files each harness injects every session (sources, not generated copies).
# Claude auto-loads rules without paths/globs frontmatter; scoped rules are on-demand.
def claude_rule_always(path):
    with open(path, encoding="utf-8") as f:
        text = f.read()
    front = re.match(r"\A---\n(.*?)\n---\n", text, re.S)
    return not (front and re.search(r"^(paths|globs):", front.group(1), re.M))


CLAUDE_RULES = sorted(
    os.path.relpath(p, ROOT) for p in glob.glob(os.path.join(ROOT, "agent", "rules", "*.md"))
    if claude_rule_always(p)
)
ROOTS = {
    "claude": ["agent/harnesses/claude/CLAUDE.md", "agent/AGENTS.md",
               "agent/AGENTS-claude-supplement.md", *CLAUDE_RULES, "AGENTS.md"],
    "pi": ["agent/SYSTEM.md", "agent/SYSTEM-pi-supplement.md", "agent/AGENTS.md",
           "agent/AGENTS-pi-supplement.md", "AGENTS.md"],
    "agy": ["agent/SYSTEM.md", "agent/SYSTEM-agy-supplement.md", "agent/AGENTS.md",
            "agent/AGENTS-agy-supplement.md", "AGENTS.md"],
    "hermes": ["agent/harnesses/hermes/SOUL.md"],
}
# Ceiling in bytes per harness root (sources + skill/agent descriptions are reported separately).
# Lower it when prose is removed; raising it needs an ablation result (agent/eval/text-ablation/).
MEASURED_ROOTS = dict(ROOTS)
MEASURED_ROOTS["pi"] = ["agent/harnesses/pi/SYSTEM.md", "agent/harnesses/pi/AGENTS.md", "AGENTS.md"]
MEASURED_ROOTS["agy"] = ["agent/harnesses/agy/SYSTEM.md", "agent/harnesses/agy/AGENTS.md", "AGENTS.md"]
ROOT_BUDGET = {"claude": 22700, "pi": 6600, "agy": 7900, "hermes": 600}

GENERATED = re.compile(r"^agent/harnesses/(pi|agy)/(AGENTS|SYSTEM)\.md$")
TEXT = re.compile(r"(\.md|\.mdc|\.cursorrules)$")
FRONT = re.compile(r"\A---\n(.*?)\n---\n", re.S)


def tracked():
    out = subprocess.run(["git", "-C", ROOT, "ls-files", "-z"], check=True,
                         capture_output=True).stdout.decode()
    return [p for p in out.split("\0") if p and TEXT.search(p)
            and not os.path.islink(os.path.join(ROOT, p))]


def description_bytes(path):
    with open(os.path.join(ROOT, path), encoding="utf-8") as f:
        m = FRONT.match(f.read())
    if not m:
        return 0
    d = re.search(r"^description:\s*(.*)$", m.group(1), re.M)
    return len(d.group(1).encode()) if d else 0


def classify(path):
    always = {p for ps in ROOTS.values() for p in ps}
    if path in always:
        return "always"
    if GENERATED.match(path):
        return "generated"
    if path.startswith("agent/rules/"):
        return "path-scoped"
    if re.search(r"(^|/)SKILL\.md$", path) or re.match(r"^agent/agents/[^/]+\.md$", path):
        return "description"
    if path.startswith("agent/") or path.startswith(".trail/learnings/"):
        return "on-demand"
    return "human"


def rows():
    for p in tracked():
        cls = classify(p)
        size = os.path.getsize(os.path.join(ROOT, p))
        always = size if cls == "always" else description_bytes(p) if cls == "description" else 0
        yield size, always, cls, p


def root_bytes():
    return {h: sum(os.path.getsize(os.path.join(ROOT, p)) for p in ps) for h, ps in MEASURED_ROOTS.items()}


def root_errors():
    errors = []
    for harness, paths in MEASURED_ROOTS.items():
        for path in paths:
            full = os.path.join(ROOT, path)
            if not os.path.isfile(full):
                errors.append("%s root file missing or unreadable: %s" % (harness, path))
    return errors


def main(argv):
    try:
        data = sorted(rows(), key=lambda r: (-r[0], r[3]))
    except (OSError, UnicodeError, subprocess.CalledProcessError) as exc:
        print("FAIL: inventory unreadable: %s" % exc, file=sys.stderr)
        return 1
    if "--tsv" in argv:
        print("bytes\talways_bytes\tclass\tpath")
        for r in data:
            print("%d\t%d\t%s\t%s" % r)
    elif "--check-budget" not in argv:
        by = {}
        for size, always, cls, _ in data:
            n, s, a = by.get(cls, (0, 0, 0))
            by[cls] = (n + 1, s + size, a + always)
        print("class\tfiles\tbytes\talways_bytes")
        for cls, (n, s, a) in sorted(by.items()):
            print("%s\t%d\t%d\t%d" % (cls, n, s, a))
        try:
            for h, b in root_bytes().items():
                print("root:%s\t-\t%d\tbudget=%d" % (h, b, ROOT_BUDGET[h]))
        except OSError as exc:
            print("FAIL: root size unreadable: %s" % exc, file=sys.stderr)
            return 1
    if "--check-budget" in argv:
        errors = root_errors()
        try:
            over = {} if errors else {h: b for h, b in root_bytes().items() if b > ROOT_BUDGET[h]}
        except OSError as exc:
            errors.append("root size unreadable: %s" % exc)
            over = {}
        for error in errors:
            print("FAIL: %s" % error, file=sys.stderr)
        for h, b in over.items():
            print("FAIL: %s root prose %d bytes > budget %d" % (h, b, ROOT_BUDGET[h]), file=sys.stderr)
        return 1 if errors or over else 0
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
