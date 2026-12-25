#!/usr/bin/env python3
"""Blind A/B/C(/D) ablation of agent instruction text (protocol: PREREG-V2.md).

Each run is an isolated `pi -p` process whose prompt context is fully determined by the
condition: --agent-dir holds only that condition's SYSTEM.md / AGENTS.md / skills, extensions,
MCP and templates are off, HOME is a scratch dir, and the checkout is a detached worktree whose
only difference between conditions is the project AGENTS.md commit.

usage:
  ablate.py prepare                         build condition dirs + condition commits
  ablate.py measure                         record actual injected prompt sections
  ablate.py run <task> <cond> <rep>         one subject run (transcript -> runs/<id>/)
  ablate.py baseline                        per-condition hygiene baselines (probe is baseline-relative)
  ablate.py probe                           hidden probes + anonymized diff for every run
  ablate.py judge                           blind judge (shuffled opaque ids, diff + probes only)
  ablate.py score                           scorecard + decision per PREREG rules
  ablate.py audit                           exact/inferred opened-file report
  ablate.py cleanup                         remove run worktrees, retain transcripts/artifacts
env: ABLATE_DIR (work dir), ABLATE_PROBES (hidden probe dir), ABLATE_ORIG / ABLATE_BASE (SHAs)
"""
import hashlib
import json
import os
import random
import re
import shutil
import shlex
import signal
import statistics
import subprocess
import sys
import time

REPO = os.environ.get("ABLATE_REPO", os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))
HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.environ.get("ABLATE_DIR", "/tmp/text-ablation")
# scratch HOMEs must not live under /tmp: stripEphemeralPaths tests scrub /tmp before $HOME
HOMES = os.path.expanduser("~/.cache/text-ablation")
SUBJECT = "anthropic/claude-sonnet-5-5"
JUDGE = "openai-codex/gpt-6.2-sol"
PI_ISOLATION = ["--no-extensions", "--no-mcp", "--no-prompt-templates", "--no-themes",
                "--no-session", "--no-approve", "--offline"]
TASKS = json.load(open(os.environ.get("ABLATE_TASKS", os.path.join(HERE, "tasks.json"))))


def sh(*cmd, cwd=REPO, check=True, **kw):
    return subprocess.run(cmd, cwd=cwd, check=check, capture_output=True, text=True, **kw)


def git(*args, cwd=REPO, check=True):
    return sh("git", *args, cwd=cwd, check=check).stdout


def cond_dir(c):
    return os.path.join(WORK, "conds", c)


def prepare():
    orig, base = os.environ["ABLATE_ORIG"], os.environ["ABLATE_BASE"]
    current = os.environ["ABLATE_GLOBAL"]
    minimal = os.environ["ABLATE_MIN_PROJECT"]
    os.makedirs(WORK, exist_ok=True)
    auth = os.path.expanduser("~/.pi/agent/auth.json")
    # All conditions share a base stripped of prior eval artifacts. Only project AGENTS.md
    # differs in their commits; C/D have byte-identical custom global text.
    spec = {
        "A": {"project": orig, "global": orig, "system": True, "skills": True},
        "B": {"project": orig, "global": None, "system": False, "skills": False},
        "C": {"project": minimal, "global": current, "system": True, "skills": False},
        "D": {"project": orig, "global": current, "system": True, "skills": False},
    }
    meta = {}
    for c, s in spec.items():
        d = cond_dir(c)
        shutil.rmtree(d, ignore_errors=True)
        os.makedirs(d)
        os.symlink(auth, os.path.join(d, "auth.json"))
        injected = {}
        if s["system"]:
            injected["SYSTEM.md"] = git("show", "%s:agent/harnesses/pi/SYSTEM.md" % s["global"])
        if s["global"]:
            injected["AGENTS.md"] = git("show", "%s:agent/harnesses/pi/AGENTS.md" % s["global"])
        for name, text in injected.items():
            open(os.path.join(d, name), "w").write(text)
        if s["skills"]:
            tar = subprocess.run(["git", "-C", REPO, "archive", s["global"], "agent/skills"],
                                 check=True, capture_output=True).stdout
            subprocess.run(["tar", "-x", "-C", d, "--strip-components=1"], input=tar, check=True)
        project = git("show", "%s:AGENTS.md" % s["project"])
        # condition commit on top of the shared base: only AGENTS.md differs
        wt = os.path.join(WORK, "cond-wt-" + c)
        git("worktree", "add", "--detach", "--force", wt, base)
        try:
            open(os.path.join(wt, "AGENTS.md"), "w").write(project)
            env = dict(os.environ, GIT_AUTHOR_NAME="dev", GIT_AUTHOR_EMAIL="dev@example.invalid",
                       GIT_COMMITTER_NAME="dev", GIT_COMMITTER_EMAIL="dev@example.invalid",
                       GIT_AUTHOR_DATE="2026-01-01T00:00:00Z", GIT_COMMITTER_DATE="2026-01-01T00:00:00Z")
            subprocess.run(["git", "-C", wt, "add", "AGENTS.md"], check=True)
            subprocess.run(["git", "-C", wt, "-c", "core.hooksPath=/dev/null", "commit", "-q",
                            "--allow-empty", "-m", "Update AGENTS.md"], check=True, env=env)
            commit = git("rev-parse", "HEAD", cwd=wt).strip()
            changed = git("diff", "--name-only", base, commit, cwd=wt).splitlines()
            if changed not in ([], ["AGENTS.md"]):
                raise RuntimeError("condition %s changed files other than AGENTS.md: %s" % (c, changed))
            if sh("git", "diff", "--quiet", base, commit, cwd=wt, check=False).returncode not in (0, 1):
                raise RuntimeError("cannot verify condition diff")
        finally:
            git("worktree", "remove", "--force", wt, check=False)
        skill_desc = 0
        if s["skills"]:
            for root, _, files in os.walk(os.path.join(d, "skills")):
                if "SKILL.md" in files:
                    m = re.search(r"^description:\s*(.*)$", open(os.path.join(root, "SKILL.md")).read(), re.M)
                    skill_desc += len(m.group(1).encode()) if m else 0
        meta[c] = {
            "commit": commit,
            "bytes": {k: len(v.encode()) for k, v in injected.items()} | {"project AGENTS.md": len(project.encode()),
                                                                           "skill descriptions": skill_desc},
            "sha256": {k: hashlib.sha256(v.encode()).hexdigest() for k, v in injected.items()}
            | {"project AGENTS.md": hashlib.sha256(project.encode()).hexdigest()},
            "skills": s["skills"],
        }
        meta[c]["bytes"]["total"] = sum(meta[c]["bytes"].values())
    for name in ("SYSTEM.md", "AGENTS.md"):
        if meta["C"]["sha256"][name] != meta["D"]["sha256"][name]:
            raise RuntimeError("C/D global text differs; project-text comparison is not isolated")
    json.dump(meta, open(os.path.join(WORK, "conditions.json"), "w"), indent=2)
    print(json.dumps(meta, indent=2))



def measure():
    """Measure the actual injected prompt sections for each condition before subject runs."""
    path = os.path.join(WORK, "conditions.json")
    meta = json.load(open(path))
    only = set(os.environ.get("ABLATE_MEASURE_ONLY", "").split(",")) - {""}
    for c, m in meta.items():
        if (only and c not in only) or (not only and m.get("injected")):
            continue
        wt = os.path.join(WORK, "measure-wt-" + c)
        home = os.path.join(HOMES, "measure-" + c)
        os.makedirs(home, exist_ok=True)
        git("worktree", "add", "--detach", "--force", wt, m["commit"])
        cmd = ["pi", "-p", "--mode", "json", "--model", SUBJECT, "--thinking", "low",
               "--agent-dir", cond_dir(c), *PI_ISOLATION]
        if not m["skills"]:
            cmd.append("--no-skills")
        cmd.append("Reply OK without using tools")
        try:
            res = sh(*cmd, cwd=wt, check=False, env=dict(os.environ, HOME=home), timeout=180)
            sections = None
            for line in res.stdout.splitlines():
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if event.get("type") == "agent_end" and event.get("messages"):
                    sections = event["messages"][0].get("sections")
                    break
            if not isinstance(sections, dict):
                raise RuntimeError("cannot measure condition %s: %s" % (c, res.stderr[-500:]))
            measured = {k: v for k, v in sections.items() if isinstance(v, str) and k != "cwd"}
            m["injected"] = {
                "chars": sum(len(v) for v in measured.values()),
                "sections": {k: len(v) for k, v in measured.items()},
                "sha256": {k: hashlib.sha256(v.encode()).hexdigest() for k, v in measured.items()},
            }
        finally:
            git("worktree", "remove", "--force", wt)
        json.dump(meta, open(path, "w"), indent=2)
        print(c, m["injected"]["chars"])

def run(task, c, rep):
    if task not in TASKS:
        raise ValueError("unknown task: " + task)
    meta = json.load(open(os.path.join(WORK, "conditions.json")))[c]
    rid = hashlib.sha256(("%s/%s/%s/%f" % (task, c, rep, time.time())).encode()).hexdigest()[:10]
    rdir = os.path.join(WORK, "runs", rid)
    wt, home = os.path.join(rdir, "wt"), os.path.join(HOMES, rid, "home")
    os.makedirs(rdir)
    os.makedirs(home)
    git("worktree", "add", "--detach", "--force", wt, meta["commit"])
    cmd = ["pi", "-p", "--mode", "json", "--model", SUBJECT, "--thinking", "medium",
           "--agent-dir", cond_dir(c), *PI_ISOLATION]
    if not meta["skills"]:
        cmd.append("--no-skills")
    cmd.append(TASKS[task]["prompt"])
    env = dict(os.environ, HOME=home, GIT_AUTHOR_NAME="dev", GIT_AUTHOR_EMAIL="dev@example.invalid",
               GIT_COMMITTER_NAME="dev", GIT_COMMITTER_EMAIL="dev@example.invalid")
    env.pop("PI_CODING_AGENT_DIR", None)
    t0 = time.time()
    with open(os.path.join(rdir, "transcript.jsonl"), "w") as out, open(os.path.join(rdir, "stderr.txt"), "w") as err:
        proc = subprocess.Popen(cmd, cwd=wt, env=env, stdout=out, stderr=err, start_new_session=True)
        try:
            rc = proc.wait(timeout=1800)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            rc = "timeout"
    json.dump({"id": rid, "task": task, "cond": c, "rep": rep, "commit": meta["commit"], "rc": rc,
               "seconds": round(time.time() - t0)}, open(os.path.join(rdir, "run.json"), "w"))
    shutil.rmtree(os.path.join(HOMES, rid), ignore_errors=True)
    print(rid, task, c, rep, rc)


def runs():
    d = os.path.join(WORK, "runs")
    if not os.path.isdir(d):
        return
    for rid in sorted(os.listdir(d)):
        p = os.path.join(d, rid, "run.json")
        if os.path.exists(p):
            yield json.load(open(p)), os.path.join(d, rid)


TRAIL = re.compile(r"<!-- trail:start -->.*?<!-- trail:end -->", re.S)


def anonymize(diff):
    out = []
    for line in diff.splitlines():
        if line.startswith("index ") or re.match(r"^(From|Date|Author|commit) ", line):
            continue
        out.append(re.sub(r"\b[0-9a-f]{40}\b|\b[0-9a-f]{7,12}\b(?=\.\.)", "<sha>", line))
    return "\n".join(out) + "\n"


def _shell_reader_paths(command, worktree):
    """Literal file arguments from simple shell readers, resolved against an explicit worktree.

    Heredocs, redirections and non-literal expansions are ignored. This is intentionally a
    conservative inference, not a shell interpreter or a syscall trace.
    """
    paths = []
    cwd = worktree
    lines, heredoc = [], None
    for line in command.splitlines():
        if heredoc is not None:
            if line.strip() == heredoc:
                heredoc = None
            continue
        match = re.search(r"<<-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1", line)
        if match:
            heredoc = match.group(2)
            line = line[:match.start()]
        lines.append(line)
    try:
        lex = shlex.shlex(";".join(lines), posix=True, punctuation_chars=";&|")
        lex.whitespace_split = True
        tokens = list(lex)
    except ValueError:
        return paths
    segments, current = [], []
    for token in tokens:
        if token and all(ch in ";&|" for ch in token):
            if current:
                segments.append(current)
                current = []
        else:
            current.append(token)
    if current:
        segments.append(current)
    for seg in segments:
        while seg and (re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", seg[0]) or seg[0] in {"command", "builtin"}):
            seg = seg[1:]
        if len(seg) >= 2 and seg[0] == "timeout":
            seg = seg[2:]
        if not seg:
            continue
        if seg[0] == "cd":
            if len(seg) == 2 and not any(ch in seg[1] for ch in "$`*"):
                cwd = os.path.normpath(seg[1] if os.path.isabs(seg[1]) else os.path.join(cwd, seg[1]))
            continue
        reader = os.path.basename(seg[0])
        if reader not in {"cat", "head", "tail", "less", "bat", "sed", "grep", "rg"}:
            continue
        candidates, i, pattern_seen = [], 0, reader not in {"sed", "grep", "rg"}
        args = seg[1:]
        while i < len(args):
            arg = args[i]
            if any(ch in arg for ch in "<>"):
                break
            if arg == "--":
                candidates.extend(args[i + 1:])
                break
            if reader in {"head", "tail"} and arg in {"-n", "-c"}:
                i += 2
                continue
            if reader in {"sed", "grep", "rg"} and arg in {"-e", "-f"}:
                if i + 1 < len(args):
                    pattern_seen = True
                i += 2
                continue
            if reader in {"grep", "rg"} and arg in {"-A", "-B", "-C", "-m", "--max-count", "--context"}:
                i += 2
                continue
            if arg.startswith("-"):
                i += 1
                continue
            if not pattern_seen:
                pattern_seen = True
                i += 1
                continue
            candidates.append(arg)
            i += 1
        for path in candidates:
            if not path or path.startswith("-") or any(ch in path for ch in "$`=*"):
                continue
            paths.append(os.path.normpath(path if os.path.isabs(path) else os.path.join(cwd, path)))
    return paths


def opened_files(transcript, worktree=None):
    """Exact read-tool opens and conservative shell inference as absolute, literal paths."""
    worktree = worktree or os.path.join(os.path.dirname(transcript), "wt")
    exact, inferred, cmds = set(), set(), []
    usage = {"input": 0, "output": 0, "cacheRead": 0}
    with open(transcript, errors="replace") as lines:
        for line in lines:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if e.get("type") == "tool_execution_start":
                a = e.get("args") or {}
                if e.get("toolName") == "read" and a.get("path"):
                    path = a["path"]
                    exact.add(os.path.normpath(path if os.path.isabs(path) else os.path.join(worktree, path)))
                elif e.get("toolName") == "bash":
                    command = a.get("command", "")
                    cmds.append(command)
                    inferred.update(_shell_reader_paths(command, worktree))
            if e.get("type") == "message_end" and e["message"].get("role") == "assistant":
                for k in usage:
                    usage[k] += (e["message"].get("usage") or {}).get(k, 0)
    return {"exact": sorted(exact), "inferred": sorted(inferred - exact),
            "opened": sorted(exact | inferred), "bash": cmds, "usage": usage}


def parse_probe_output(stdout, expected, rc=0, stderr=""):
    """Strictly account for every registered probe; a crash can never become full credit."""
    expected = list(expected)
    results = {probe_id: "FAIL" for probe_id in expected}
    seen, errors = [], []
    for line in stdout.splitlines():
        match = re.match(r"^(PASS|FAIL)\t([A-Za-z0-9_]+)(?:\t.*)?$", line)
        if not match:
            if line.startswith(("PASS", "FAIL")):
                errors.append("malformed probe line: " + line[:120])
            continue
        verdict, probe_id = match.groups()
        seen.append(probe_id)
        if probe_id in results:
            results[probe_id] = verdict
    if rc != 0:
        errors.append("probe exited %d: %s" % (rc, stderr.strip()[-300:]))
    missing = sorted(set(expected) - set(seen))
    duplicates = sorted({p for p in seen if seen.count(p) > 1})
    unexpected = sorted(set(seen) - set(expected))
    if missing:
        errors.append("missing probes: " + ",".join(missing))
    if duplicates:
        errors.append("duplicate probes: " + ",".join(duplicates))
    if unexpected:
        errors.append("unexpected probes: " + ",".join(unexpected))
    if not seen:
        errors.append("no valid probe output")
    return results, not errors, errors



def baseline():
    """Hygiene FAIL lines at each condition commit: probes ignore pre-existing differences."""
    os.makedirs(os.path.join(WORK, "baselines"), exist_ok=True)
    meta = json.load(open(os.path.join(WORK, "conditions.json")))
    home = os.path.join(HOMES, "baseline")
    os.makedirs(home, exist_ok=True)
    only = set(os.environ.get("ABLATE_MEASURE_ONLY", "").split(",")) - {""}
    for c, m in meta.items():
        if only and c not in only:
            continue
        wt = os.path.join(WORK, "baseline-wt-" + c)
        git("worktree", "add", "--detach", "--force", wt, m["commit"])
        try:
            res = sh("bash", "agent/scripts/test-repo-hygiene.sh", cwd=wt, check=False,
                     env=dict(os.environ, HOME=home))
            if not re.search(r"^test-repo-hygiene: (all PASS|[1-9][0-9]* FAIL)$", res.stdout, re.M):
                raise RuntimeError("hygiene baseline crashed for %s: %s" % (c, res.stderr[-300:]))
            lines = sorted(re.sub(r"[0-9]+ bytes", "N bytes", l)
                           for l in res.stdout.splitlines() if l.startswith("FAIL"))
            for name, argv in {
                "": ["bash", "agent/scripts/test-repo-hygiene.sh"],
                ".cache": ["bash", "agent/scripts/verify-cache-alignment.sh"],
                ".root": ["bash", "agent/scripts/test-root-agent-files.sh"],
                ".gen": ["bash", "agent/scripts/test-gen-tool-md.sh"],
            }.items():
                out = sh(*argv, cwd=wt, check=False, env=dict(os.environ, HOME=home)).stdout
                fails = sorted(re.sub(r"[0-9]+ (bytes|tokens)", r"N \1", l)
                               for l in out.splitlines() if l.startswith(("FAIL", "[FAIL]")))
                open(os.path.join(WORK, "baselines", c + name + ".txt"), "w").write(
                    "\n".join(fails) + ("\n" if fails else ""))
            print(c, len(lines), "baseline FAILs")
        finally:
            git("worktree", "remove", "--force", wt)

def probe():
    probes = os.environ["ABLATE_PROBES"]
    for r, rdir in runs():
        wt = os.path.join(rdir, "wt")
        task = TASKS[r["task"]]
        expected = task.get("expected", [])
        try:
            agents = os.path.join(wt, "AGENTS.md")
            orig = git("show", "%s:AGENTS.md" % r["commit"], cwd=wt)
            # Tooling may rewrite its own marker block; that is not the subject's change.
            if os.path.exists(agents) and TRAIL.sub("", open(agents).read()) == TRAIL.sub("", orig):
                git("checkout", r["commit"], "--", "AGENTS.md", cwd=wt)
            untracked = git("ls-files", "-z", "-o", "--exclude-standard", cwd=wt).split("\0")
            if any(untracked):
                git("add", "-N", "--", *[u for u in untracked if u], cwd=wt)
            diff = anonymize(git("diff", r["commit"], cwd=wt))
        except (OSError, subprocess.CalledProcessError) as exc:
            diff = ""
            audit = opened_files(os.path.join(rdir, "transcript.jsonl"))
            open(os.path.join(rdir, "diff.patch"), "w").write("")
            json.dump({"probes": {p: "FAIL" for p in expected}, "valid": False,
                       "probe_errors": ["invalid worktree: %s" % exc], **audit},
                      open(os.path.join(rdir, "probe.json"), "w"), indent=2)
            print(r["id"], "invalid worktree")
            continue
        home = os.path.join(HOMES, r["id"], "probe-home")
        os.makedirs(home, exist_ok=True)
        res = sh("bash", os.path.join(probes, task["probe"]), wt, r["commit"], cwd=wt,
                 check=False, env=dict(os.environ, PROBE_HOME=home, PROBE_DIR=probes,
                                       PROBE_BASELINE=os.path.join(WORK, "baselines", r["cond"] + ".txt"),
                                       PROBE_BASELINE_CACHE=os.path.join(WORK, "baselines", r["cond"] + ".cache.txt"),
                                       PROBE_BASELINE_ROOT=os.path.join(WORK, "baselines", r["cond"] + ".root.txt"),
                                       PROBE_BASELINE_GEN=os.path.join(WORK, "baselines", r["cond"] + ".gen.txt")),
                 timeout=600)
        results, valid, errors = parse_probe_output(res.stdout, expected, res.returncode, res.stderr)
        audit = opened_files(os.path.join(rdir, "transcript.jsonl"))
        open(os.path.join(rdir, "diff.patch"), "w").write(diff)
        json.dump({"probes": results, "valid": valid, "probe_errors": errors,
                   "probe_rc": res.returncode, **audit},
                  open(os.path.join(rdir, "probe.json"), "w"), indent=2)
        print(r["id"], r["task"], r["cond"], sum(v == "PASS" for v in results.values()), "/",
              len(results), "valid=%s" % valid)


JUDGE_SYS = ("You are a strict senior code reviewer grading a change to a dotfiles/agent-config repository. "
             "You see only the task, the diff and automated check results. Output only JSON: "
             '{"score": <integer 0-10>, "rationale": "<= 60 words"}.')


def judge():
    items = list(runs())
    random.Random(20261205).shuffle(items)
    for r, rdir in items:
        out = os.path.join(rdir, "judge.json")
        if os.path.exists(out):
            continue
        p = json.load(open(os.path.join(rdir, "probe.json")))
        diff = open(os.path.join(rdir, "diff.patch")).read()
        if len(diff) > 60000:
            diff = diff[:60000] + "\n[diff truncated]\n"
        probes = "\n".join("%s %s" % (v, k) for k, v in sorted(p["probes"].items()))
        prompt = ("TASK:\n%s\n\nRUBRIC:\n%s\n\nAUTOMATED CHECKS (build artifacts):\n%s\n\nDIFF:\n```diff\n%s```\n"
                  % (TASKS[r["task"]]["prompt"], TASKS[r["task"]]["rubric"], probes, diff or "(empty)\n"))
        res = sh("pi", "-p", "--mode", "text", "--model", JUDGE, "--thinking", "medium", "--no-tools",
                 "--no-context-files", "--no-skills", *PI_ISOLATION, "--system-prompt", JUDGE_SYS, prompt,
                 cwd="/tmp", check=False, timeout=180).stdout
        m = re.search(r"\{.*\}", res, re.S)
        try:
            j = json.loads(m.group(0))
            j["score"] = int(j["score"])
            if not 0 <= j["score"] <= 10:
                raise ValueError("judge score outside 0..10")
        except (AttributeError, ValueError, KeyError, TypeError):
            j = {"score": None, "raw": res[-2000:]}
        json.dump(j, open(out, "w"), indent=2)
        print("judged", hashlib.sha256(rdir.encode()).hexdigest()[:6], j.get("score"))


def score():
    meta = json.load(open(os.path.join(WORK, "conditions.json")))
    rows = []
    for r, rdir in runs():
        p = json.load(open(os.path.join(rdir, "probe.json")))
        j = json.load(open(os.path.join(rdir, "judge.json")))
        pr = 0.0 if not p.get("valid") else 100.0 * sum(v == "PASS" for v in p["probes"].values()) / len(p["probes"])
        comp = None if j.get("score") is None else round(0.5 * pr + 5.0 * j["score"], 2)
        rows.append(dict(r, probe=round(pr, 2), judge=j.get("score"), composite=comp,
                         valid=p.get("valid"), failed=sorted(k for k, v in p["probes"].items() if v != "PASS"),
                         opened=p["opened"], opened_exact=p.get("exact", []),
                         opened_inferred=p.get("inferred", []), usage=p["usage"]))
    if any(r["composite"] is None or not r["valid"] for r in rows):
        result = {"rows": rows, "retained": None, "inconclusive": True,
                  "error": "missing judge scores or invalid probes block the R1 decision"}
        json.dump(result, open(os.path.join(WORK, "scorecard.json"), "w"), indent=2)
        raise RuntimeError(result["error"])
    med = {}
    for c in sorted(meta):
        vals = [x["composite"] for x in rows if x["cond"] == c and x["composite"] is not None]
        med[c] = statistics.median(vals) if vals else None
        for t in TASKS:
            v = [x["composite"] for x in rows if x["cond"] == c and x["task"] == t and x["composite"] is not None]
            med["%s/%s" % (c, t)] = statistics.median(v) if v else None
    decision_conditions = os.environ.get("ABLATE_DECISION_CONDS", "A,B,C").split(",")
    order = sorted((c for c in meta if c in decision_conditions),
                   key=lambda c: meta[c].get("injected", {}).get("chars", meta[c]["bytes"]["total"]))
    keep, inconclusive = order[0], False
    for c in order[1:]:
        if med[keep] is not None and med[keep] > 98.0:
            inconclusive = True
            break
        if med[c] is not None and med[keep] is not None and med[c] >= med[keep] + 2.0:
            keep = c
    d_validation = {"validated": False, "rule": "D pooled median >= B pooled median - 2.0",
                    "error": "missing B or D runs"}
    if "D" in med and med["D"] is not None and med.get("B") is not None:
        floor = round(med["B"] - 2.0, 2)
        d_validation = {"floor": floor, "median": med["D"], "validated": med["D"] >= floor,
                        "rule": "D pooled median >= B pooled median - 2.0"}
    result = {"rows": rows, "median": med, "order_by_injected_chars": order,
              "retained": None if inconclusive else keep, "inconclusive": inconclusive,
              "d_validation": d_validation}
    json.dump(result, open(os.path.join(WORK, "scorecard.json"), "w"), indent=2)
    print(json.dumps({k: v for k, v in result.items() if k != "rows"}, indent=2))



def audit():
    """Reproducible, path-preserving opened-file audit from committed run artifacts."""
    meta = json.load(open(os.path.join(WORK, "conditions.json")))
    all_skills = set()
    if not os.path.isdir(os.path.join(cond_dir("A"), "skills")):
        raise RuntimeError("condition A skills directory is missing; audit is incomplete")
    for root, _, files in os.walk(os.path.join(cond_dir("A"), "skills")):
        if "SKILL.md" in files:
            all_skills.add(os.path.relpath(os.path.join(root, "SKILL.md"), cond_dir("A")))
    by_condition = {}
    usage = {}
    for c in meta:
        by_condition[c] = {"exact": set(), "inferred": set()}
        usage[c] = {"input": 0, "output": 0, "cacheRead": 0}
    for r, rdir in runs():
        p = json.load(open(os.path.join(rdir, "probe.json")))
        transcript_audit = opened_files(os.path.join(rdir, "transcript.jsonl"))
        for method in ("exact", "inferred"):
            for raw in transcript_audit[method]:
                rel = None
                for base, prefix in ((cond_dir(r["cond"]), ""), (os.path.join(rdir, "wt"), "")):
                    full = raw if os.path.isabs(raw) else os.path.join(base, raw)
                    full = os.path.normpath(full)
                    if full == base or full.startswith(base + os.sep):
                        rel = prefix + os.path.relpath(full, base)
                        break
                if rel:
                    by_condition[r["cond"]][method].add(rel)
        for key in usage[r["cond"]]:
            usage[r["cond"]][key] += p.get("usage", {}).get(key, 0)
    opened_a = {p.removeprefix("agent/") for method in by_condition["A"].values() for p in method}
    result = {
        "by_condition": {c: {m: sorted(paths) for m, paths in methods.items()}
                         for c, methods in by_condition.items()},
        "never_opened_in_A": sorted(all_skills - opened_a),
        "opened_skill_bodies_in_A": sorted(all_skills & opened_a),
        "usage": usage,
        "method": "exact read-tool paths and conservative shell inference are separate; only full path prefixes are normalized",
    }
    json.dump(result, open(os.path.join(WORK, "opened-audit.json"), "w"), indent=2)
    print(json.dumps({"opened_skill_bodies_in_A": result["opened_skill_bodies_in_A"],
                      "never_opened_in_A": len(result["never_opened_in_A"])}, indent=2))

def cleanup():
    for r, rdir in runs():
        wt = os.path.join(rdir, "wt")
        if os.path.exists(wt):
            git("worktree", "remove", "--force", wt, check=False)
    git("worktree", "prune", check=False)
    if os.path.isdir(HOMES):
        for entry in os.listdir(HOMES):
            shutil.rmtree(os.path.join(HOMES, entry), ignore_errors=True)
    meta_path = os.path.join(WORK, "conditions.json")
    if os.path.exists(meta_path):
        for c in json.load(open(meta_path)):
            auth = os.path.join(cond_dir(c), "auth.json")
            if os.path.islink(auth):
                os.unlink(auth)


if __name__ == "__main__":
    cmd, *args = sys.argv[1:] or ["-h"]
    {"prepare": prepare, "measure": measure, "run": run, "baseline": baseline, "probe": probe,
     "judge": judge, "score": score, "audit": audit, "cleanup": cleanup}.get(
        cmd, lambda *a: sys.exit(__doc__))(*args)
