#!/usr/bin/env bash
# graph-status.sh — @fix_plan.md の graph ミッション状態を人間可読に要約する (swarm-graph)。
# usage: graph-status.sh [plan-path]
#   plan-path 省略時: $(git rev-parse --show-toplevel)/@fix_plan.md
#   (ミッションworktree内から呼ぶ前提 — --show-toplevel はそのミッションworktree根を返す)
# graph-compile.sh を同ディレクトリ解決 ($(dirname "$0")) で呼び出し、JSON を
# mission ヘッダ・status 別集計・ready フロンティア・in_progress/blocked/stale 詳細・
# width/depth/critical path・warnings の人間可読サマリーへ変換する。
# graph ミッションの状態確認は本スクリプトのみを使う — loop-status.sh は節スコープを
# 持たず、replan 後の複数 "## Tasks" 節を二重集計するため graph ミッションでは使用禁止。
set -euo pipefail

SELF_DIR="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
COMPILE="$SELF_DIR/graph-compile.sh"

if [ $# -gt 0 ] && [ "$1" = "--" ]; then
  shift
fi

plan_provided=false
plan_path=""
if [ $# -ge 1 ]; then
  plan_provided=true
  plan_path="$1"
fi

# compile が非 0 の場合は verdict とエラー内容をそのまま表示して同じ exit code で終了する。
set +e
if [ "$plan_provided" = true ]; then
  json_out="$(bash "$COMPILE" -- "$@")"
  rc=$?
else
  json_out="$(bash "$COMPILE")"
  rc=$?
fi
set -e

if [ "$rc" -ne 0 ]; then
  printf '%s\n' "$json_out"
  exit "$rc"
fi

if [ "$plan_provided" = false ]; then
  plan_path="$(git rev-parse --show-toplevel)/@fix_plan.md"
fi

IFS= read -r -d '' py_script <<'PYEOF' || true
import errno
import json
import os
import re
import stat
import sys
from collections import Counter

MAX_JSON_BYTES = 4 * 1024 * 1024
MAX_PLAN_BYTES = 2 * 1024 * 1024

OSC_RE = re.compile(r"(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)")
DCS_RE = re.compile(r"(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c|$)")
CSI_RE = re.compile(r"(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]")
ESC_RE = re.compile(r"\x1b[ -/]*[0-~]")
CTRL_BIDI_RE = re.compile(r"[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]")


def sanitize(val):
    s = str(val)
    s = s.replace("\r", " ").replace("\n", " ").replace("\t", " ")
    s = OSC_RE.sub("", s)
    s = DCS_RE.sub("", s)
    s = CSI_RE.sub("", s)
    s = ESC_RE.sub("", s)
    s = CTRL_BIDI_RE.sub("", s)
    return s


def read_bounded_stdin(limit):
    chunks = []
    total = 0
    while True:
        buf = sys.stdin.buffer.read(65536)
        if not buf:
            break
        total += len(buf)
        if total > limit:
            sys.stderr.write("graph-status: compiled JSON exceeds %d byte limit\n" % limit)
            sys.exit(7)
        chunks.append(buf)
    return b"".join(chunks).decode("utf-8")


def read_headers(path):
    headers = {
        "mission": "",
        "goal": "",
        "scale": "",
        "graph_managed": "",
    }
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = -1
    try:
        fd = os.open(path, flags)
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            sys.stderr.write("graph-status: plan-path is not a regular file\n")
            sys.exit(7)
        if st.st_size > MAX_PLAN_BYTES:
            sys.stderr.write("graph-status: plan file exceeds %d byte limit\n" % MAX_PLAN_BYTES)
            sys.exit(7)
        chunks = []
        total = 0
        while True:
            buf = os.read(fd, 65536)
            if not buf:
                break
            total += len(buf)
            if total > MAX_PLAN_BYTES:
                sys.stderr.write("graph-status: plan file exceeds %d byte limit\n" % MAX_PLAN_BYTES)
                sys.exit(7)
            chunks.append(buf)
        text = b"".join(chunks).decode("utf-8")
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            sys.stderr.write("graph-status: plan-path must not be a symlink\n")
        else:
            sys.stderr.write("graph-status: cannot read plan file (%s)\n" % exc.strerror)
        sys.exit(7)
    except UnicodeDecodeError:
        sys.stderr.write("graph-status: invalid UTF-8 in plan file\n")
        sys.exit(7)
    finally:
        if fd >= 0:
            os.close(fd)

    for line in text.splitlines():
        if not headers["mission"] and line.startswith("# @fix_plan.md"):
            headers["mission"] = line.strip()
        elif not headers["goal"] and line.startswith("- goal:"):
            headers["goal"] = line.strip()
        elif not headers["scale"] and line.startswith("- scale:"):
            headers["scale"] = line.strip()
        elif not headers["graph_managed"] and line.startswith("- graph-managed:"):
            headers["graph_managed"] = line.strip()
        if all(headers.values()):
            break
    return headers


plan_path = sys.argv[1]
d = json.loads(read_bounded_stdin(MAX_JSON_BYTES))
headers = read_headers(plan_path)
nodes_by_id = {n["id"]: n for n in d["nodes"]}

print(sanitize(headers["mission"]) or "# @fix_plan.md — mission: (不明。graph-managed 節が見当たらない)")
for key in ("goal", "scale", "graph_managed"):
    v = sanitize(headers[key])
    if v:
        print(v)
print()

counts = Counter(n["status"] for n in d["nodes"])
print("## Status")
for status in sorted(counts):
    print("  %s: %d" % (sanitize(status), counts[status]))
print("  total: %d" % len(d["nodes"]))
print()

print("## Ready frontier")
if d["ready"]:
    for rid in d["ready"]:
        print("  - %s: %s" % (sanitize(rid), sanitize(nodes_by_id[rid]["summary"])))
else:
    print("  (none)")
print()

for label, statuses in (
    ("In progress", ("in_progress",)),
    ("Blocked", ("blocked(budget)", "blocked(design)", "blocked(spec)")),
    ("Stale", ("stale",)),
):
    matched = [n for n in d["nodes"] if n["status"] in statuses]
    print("## %s" % label)
    if matched:
        for n in matched:
            deps = ",".join(sanitize(dep) for dep in n["depends"]) if n["depends"] else "-"
            print("  - %s [%s] depends=%s: %s" % (
                sanitize(n["id"]),
                sanitize(n["status"]),
                deps,
                sanitize(n["summary"]),
            ))
    else:
        print("  (none)")
    print()

m = d["metrics"]
print("## Graph metrics")
print("  nodes: %d  width: %d  depth: %d" % (m["nodes"], m["width"], m["depth"]))
cp = [sanitize(x) for x in m["critical_path"]]
print("  critical_path: %s" % (" -> ".join(cp) if cp else "(none)"))
print()

print("## Warnings")
if d["warnings"]:
    for w in d["warnings"]:
        print("  - %s" % sanitize(w))
else:
    print("  (none)")
PYEOF

printf '%s' "$json_out" | env -u LD_PRELOAD -u LD_LIBRARY_PATH python3 -I -B -c "$py_script" "$plan_path"
