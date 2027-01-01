#!/usr/bin/env bash
# graph-compile.sh — @fix_plan.md の "## Tasks" 節を JSON DAG へコンパイルする (swarm-graph)。
# usage: graph-compile.sh [--fit] [--stale <task-id>] [--] [plan-path]
#   plan-path 省略時: $(git rev-parse --show-toplevel)/@fix_plan.md
#   (--show-toplevel はミッションworktree内から呼べばそのミッションworktree根を返す。呼び出し元
#    〈オーケストレーター〉がミッションworktreeルートから起動する責務を負う —
#    本スクリプト自身は渡された plan-path 引数をそのまま信頼する)
# 契約全文: claude/skills/swarm-graph の仕様書「graph-compile.sh 契約」参照。
set -euo pipefail

# 本スクリプトは git + python3 のみに依存する自己完結・再配置可能設計(test-graph-compile.sh
# case20 が一時ディレクトリへコピーして実行し検証する)。共有ライブラリを source しない。
fit=false
stale_id=""
plan_path=""
plan_set=false
end_opts=false
cli_err=""

while [ $# -gt 0 ]; do
  if [ "$end_opts" = false ]; then
    case "$1" in
      --)
        end_opts=true
        shift
        continue
        ;;
      --fit)
        fit=true
        shift
        continue
        ;;
      --stale)
        if [ $# -lt 2 ] || [ -z "${2:-}" ]; then
          cli_err="--stale requires a non-empty task-id"
          break
        fi
        stale_id="$2"
        shift 2
        continue
        ;;
      -*)
        cli_err="unknown option: $1"
        break
        ;;
    esac
  fi
  if [ "$plan_set" = true ]; then
    cli_err="unexpected extra positional argument: $1"
    break
  fi
  plan_path="$1"
  plan_set=true
  shift
done

if [ -z "$cli_err" ]; then
  if [ "$plan_set" = false ]; then
    if top="$(git rev-parse --show-toplevel 2>/dev/null)" && [ -n "$top" ]; then
      plan_path="$top/@fix_plan.md"
    else
      cli_err="plan-path omitted outside a git repository"
    fi
  elif [ -z "$plan_path" ]; then
    cli_err="plan-path must not be empty"
  fi
fi

exec env -u LD_PRELOAD -u LD_LIBRARY_PATH python3 -I -B - "$plan_path" "$fit" "$stale_id" "$cli_err" <<'PYEOF'
import errno
import json
import os
import re
import stat
import sys
from collections import Counter

plan_path, fit_arg, stale_id, cli_err = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
fit = fit_arg == "true"

MAX_PLAN_BYTES = 2 * 1024 * 1024
MAX_NODES = 10000
MAX_EDGES = 100000

# status 語彙 (仕様書「graph-compile.sh 契約」)。未知の status はエラーにせず
# ready から除外し warnings に記録する (blocked 相当の扱い)。
KNOWN_STATUSES = {
    "pending", "in_progress", "done",
    "blocked(budget)", "blocked(design)", "blocked(spec)", "stale",
}

# "## Tasks" で始まる見出しのみを対象とする (replan は同じ見出しの節を末尾に追記する。版番号は付けない)
# (word boundary: 直後が ASCII 水平空白か行末。"## Tasksxyz" のような別見出しは対象外)。
TASKS_HEADING_RE = re.compile(r'^##[ \t]+Tasks(?:[ \t]|$)')
# 節の終端は次に現れる任意の "## " 見出し (### 等の深い見出しでは終端しない)。
ANY_HEADING_RE = re.compile(r'^##[ \t]')
FENCE_OPEN_RE = re.compile(r'^[ \t]*(`{3,}|~{3,})(.*)$')
SEP_CELL_RE = re.compile(r'^:?-+:?$')


def emit(nodes, edges, metrics, ready, warnings, verdict, exit_code, stale_closure=None):
    out = {
        "nodes": nodes,
        "edges": edges,
        "metrics": metrics,
        "ready": ready,
        "warnings": warnings,
        "verdict": verdict,
    }
    # --stale 未指定時はキー自体を出力しない (仕様: "stale_closure（--stale 時のみ）")。
    if stale_closure is not None:
        out["stale_closure"] = stale_closure
    print(json.dumps(out))
    sys.exit(exit_code)


def parse_error(reason):
    # rev3 追加: plan が「存在するが読めない/解析不能」な場合の構造化応答。
    # 決定論的ツールとしての契約 (出力語彙の外に出ない) — 生の Python traceback は
    # 絶対に漏らさない。exit 7 は NO_TASKS(6, ファイル不在=新規ミッション扱い) と
    # 明確に区別する (「存在するが読めない」を新規ミッションと誤認しないため)。
    emit([], [], {"nodes": 0, "width": 0, "depth": 0, "critical_path": []},
         [], ["parse error: %s" % reason], "PARSE_ERROR", 7,
         stale_closure=([] if stale_id else None))


def read_plan_text(path):
    # FileNotFoundError のみ「有効な Tasks 節が無い」= NO_TASKS 相当として空文字列を
    # 返す (新規ミッション扱い、従来どおり)。それ以外の読み取り失敗 (symlink・FIFO/device・
    # ディレクトリ・サイズ超過・不正 UTF-8・権限エラー等) は PARSE_ERROR (exit 7) を返す。
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = -1
    try:
        fd = os.open(path, flags)
        st = os.fstat(fd)
        if stat.S_ISDIR(st.st_mode):
            parse_error("plan-path is a directory, not a file: %s" % path)
        if not stat.S_ISREG(st.st_mode):
            parse_error("plan-path is not a regular file: %s" % path)
        if st.st_size > MAX_PLAN_BYTES:
            parse_error("plan file exceeds %d byte limit: %s" % (MAX_PLAN_BYTES, path))
        chunks = []
        total = 0
        while True:
            buf = os.read(fd, 65536)
            if not buf:
                break
            total += len(buf)
            if total > MAX_PLAN_BYTES:
                parse_error("plan file exceeds %d byte limit: %s" % (MAX_PLAN_BYTES, path))
            chunks.append(buf)
        return b"".join(chunks).decode("utf-8")
    except FileNotFoundError:
        return ""
    except UnicodeDecodeError as e:
        parse_error("invalid UTF-8 while reading plan file %s (%s)" % (path, e))
    except IsADirectoryError:
        parse_error("plan-path is a directory, not a file: %s" % path)
    except PermissionError as e:
        parse_error("permission denied reading plan file %s (%s)" % (path, e))
    except OSError as e:
        if e.errno == errno.ELOOP:
            parse_error("plan-path must not be a symlink: %s" % path)
        if e.errno == errno.ENXIO:
            parse_error("plan-path is not a regular file: %s" % path)
        parse_error("cannot read plan file %s (%s)" % (path, e))
    finally:
        if fd >= 0:
            os.close(fd)


def compile_graph(text):
    lines = text.splitlines()

    # CommonMark/GFM コードフェンス内は見出し・テーブル行として解釈しない。
    in_fence = False
    fence_char = ""
    fence_len = 0
    fenced = [False] * len(lines)
    for idx, line in enumerate(lines):
        if not in_fence:
            m = FENCE_OPEN_RE.match(line)
            if m:
                marker, info = m.group(1), m.group(2)
                if marker[0] == "`" and "`" in info:
                    continue
                in_fence = True
                fence_char = marker[0]
                fence_len = len(marker)
                fenced[idx] = True
        else:
            fenced[idx] = True
            stripped_fence = line.strip(" \t")
            if (stripped_fence and len(stripped_fence) >= fence_len
                    and set(stripped_fence) == {fence_char}):
                in_fence = False
                fence_char = ""
                fence_len = 0

    heading_indices = [
        i for i, l in enumerate(lines)
        if not fenced[i] and TASKS_HEADING_RE.match(l)
    ]

    no_tasks_metrics = {"nodes": 0, "width": 0, "depth": 0, "critical_path": []}

    if not heading_indices:
        emit([], [], no_tasks_metrics, [], [], "NO_TASKS", 6,
             stale_closure=([] if stale_id else None))

    # 最後に出現する "## Tasks" 節のみを有効とする。範囲はその見出し行の直後から
    # 次の "## " 見出し行 (または EOF) まで。範囲外の "|" 行は一切ノード化しない。
    last_idx = heading_indices[-1]
    end_idx = len(lines)
    for j in range(last_idx + 1, len(lines)):
        if not fenced[j] and ANY_HEADING_RE.match(lines[j]):
            end_idx = j
            break

    def split_row(stripped_line):
        # 先頭・末尾の単一 "|" のみ除去し、エスケープ済み "\|" はセル内に保持する。
        inner = stripped_line[1:] if stripped_line.startswith("|") else stripped_line
        if inner.endswith("|"):
            bs = 0
            idx = len(inner) - 2
            while idx >= 0 and inner[idx] == "\\":
                bs += 1
                idx -= 1
            if bs % 2 == 0:
                inner = inner[:-1]
        cells = []
        buf = []
        i = 0
        n = len(inner)
        while i < n:
            if inner[i] == "\\":
                j = i
                while j < n and inner[j] == "\\":
                    j += 1
                if j < n and inner[j] == "|":
                    if (j - i) % 2 == 1:
                        buf.append(inner[i:j + 1])
                    else:
                        buf.append(inner[i:j])
                        cells.append("".join(buf).strip())
                        buf = []
                    i = j + 1
                else:
                    buf.append(inner[i:j])
                    i = j
            elif inner[i] == "|":
                cells.append("".join(buf).strip())
                buf = []
                i += 1
            else:
                buf.append(inner[i])
                i += 1
        cells.append("".join(buf).strip())
        return cells

    def is_separator(cells):
        return bool(cells) and all(SEP_CELL_RE.match(c) is not None for c in cells)

    rows = []
    # rev3 追加: セル数が 8 でない行 (summary 等に未エスケープ "|" を含む場合に
    # 発生) や task-id が空の行は truncate/padding せずノード化から完全に除外し、
    # warnings に記録する。
    malformed_warnings = []
    for j in range(last_idx + 1, end_idx):
        if fenced[j]:
            continue
        stripped = lines[j].strip()
        if not stripped.startswith("|"):
            continue
        cells = split_row(stripped)
        if is_separator(cells):
            continue
        if cells and cells[0].strip().lower() == "task-id":
            continue
        if len(cells) != 8:
            malformed_warnings.append("malformed row (ncells=%d): %s" % (len(cells), stripped[:40]))
            continue
        if not cells[0]:
            malformed_warnings.append("malformed row (empty task-id): %s" % stripped[:40])
            continue
        rows.append(cells)

    if not rows:
        emit([], [], no_tasks_metrics, [], malformed_warnings, "NO_TASKS", 6,
             stale_closure=([] if stale_id else None))

    nodes = {}
    order_ids = []
    dup_id_warnings = []
    for cells in rows:
        task_id, summary, depends_raw, _worktree, status, _attempts, domain, note = cells
        depends = list(dict.fromkeys(
            d for d in (p.strip() for p in depends_raw.split(","))
            if d and d != "-"
        ))
        if task_id in nodes:
            dup_id_warnings.append("duplicate task-id '%s'" % task_id)
        else:
            order_ids.append(task_id)
        nodes[task_id] = {
            "summary": summary,
            "status": status,
            "depends": depends,
            "domain": domain,
            "note": note,
        }

    if len(order_ids) > MAX_NODES:
        parse_error("node count %d exceeds limit %d" % (len(order_ids), MAX_NODES))

    total_deps = sum(len(nodes[tid]["depends"]) for tid in order_ids)
    if total_deps > MAX_EDGES:
        parse_error("edge count %d exceeds limit %d" % (total_deps, MAX_EDGES))

    # MISSING_DEP: depends が既知ノードに存在しない参照を持つ場合。
    missing_flag = any(
        dep not in nodes
        for tid in order_ids
        for dep in nodes[tid]["depends"]
    )

    # depends グラフ (a -> b は "b が a に depends") の順方向隣接。存在しない dep への
    # 辺は張らない (MISSING_DEP は別途検出済みであり、循環検出をここで誤爆させない)。
    children = {tid: [] for tid in order_ids}
    indeg = {tid: 0 for tid in order_ids}
    for tid in order_ids:
        for dep in nodes[tid]["depends"]:
            if dep in nodes:
                indeg[tid] += 1
                children[dep].append(tid)

    # Kahn 法をフロンティア伝播 O(V log V + E) で処理する: ラウンド番号がそのままレベル
    # (= ルートからの最長経路長) になる。全ノードを処理し切れなければ循環。
    levels = {}
    round_no = 0
    frontier = sorted(i for i in order_ids if indeg[i] == 0)
    while frontier:
        nxt = []
        for i in frontier:
            levels[i] = round_no
            for c in children[i]:
                indeg[c] -= 1
                if indeg[c] == 0:
                    nxt.append(c)
        frontier = sorted(nxt)
        round_no += 1

    cycle_flag = len(levels) != len(order_ids)

    # VERIFIER_FLOOR: note の空白区切りトークンに "verify:skip" が完全一致するノードは
    # domain が docs-wiring の場合のみ許可 (部分一致トークンはマッチしない)。
    verifier_violations = [
        tid for tid in order_ids
        if "verify:skip" in nodes[tid]["note"].split() and nodes[tid]["domain"] != "docs-wiring"
    ]
    verifier_flag = len(verifier_violations) > 0

    if cycle_flag:
        # 循環時は正しいレベルが定義できないため、メトリクスは意味を持たせず 0 埋めする。
        metrics = {"nodes": len(order_ids), "width": 0, "depth": 0, "critical_path": []}
    else:
        level_counts = Counter(levels.values())
        width = max(level_counts.values()) if levels else 0
        depth = (max(levels.values()) + 1) if levels else 0
        max_level = max(levels.values()) if levels else 0
        at_max = sorted(i for i in order_ids if levels.get(i) == max_level)
        critical_path = []
        if at_max:
            # 決定的選択: 最長レベルのノードのうち id 辞書順で最小のものを終点にし、
            # 各ステップで「レベルが 1 つ下の depends」のうち id 辞書順最小を選んで遡る。
            cur = at_max[0]
            critical_path = [cur]
            cur_level = max_level
            while cur_level > 0:
                candidates = sorted(
                    d for d in nodes[cur]["depends"]
                    if d in nodes and levels.get(d) == cur_level - 1
                )
                if not candidates:
                    break
                nxt = candidates[0]
                critical_path.append(nxt)
                cur = nxt
                cur_level -= 1
            critical_path.reverse()
        metrics = {"nodes": len(order_ids), "width": width, "depth": depth, "critical_path": critical_path}

    edges = []
    for tid in order_ids:
        for dep in nodes[tid]["depends"]:
            if dep in nodes:
                edges.append([dep, tid])

    warnings = []
    for tid in order_ids:
        st = nodes[tid]["status"]
        if st not in KNOWN_STATUSES:
            warnings.append("unknown status '%s' on %s" % (st, tid))
    warnings.extend(dup_id_warnings)
    warnings.extend(malformed_warnings)

    ready = []
    for tid in order_ids:
        st = nodes[tid]["status"]
        if st not in ("pending", "stale"):
            continue
        deps_done = all(
            d in nodes and nodes[d]["status"] == "done"
            for d in nodes[tid]["depends"]
        )
        if deps_done:
            ready.append(tid)

    stale_closure = None
    if stale_id:
        stale_closure = []
        if stale_id in nodes:
            visited = {stale_id}
            stack = list(children.get(stale_id, []))
            while stack:
                cur = stack.pop()
                if cur in visited:
                    continue
                visited.add(cur)
                stack.extend(children.get(cur, []))
            stale_closure = sorted(
                i for i in visited
                if i != stale_id and nodes[i]["status"] == "done"
            )

    node_list = [
        {
            "id": tid,
            "summary": nodes[tid]["summary"],
            "status": nodes[tid]["status"],
            "depends": nodes[tid]["depends"],
            "domain": nodes[tid]["domain"],
            "note": nodes[tid]["note"],
        }
        for tid in order_ids
    ]

    # 判定優先順 (複数該当時は先勝ち): PARSE_ERROR (例外時に既に emit 済み) ->
    # NO_TASKS (既に上で処理済み) -> CYCLE -> MISSING_DEP -> VERIFIER_FLOOR ->
    # (--fit 時のみ) UNFIT_FALLBACK_LOOP -> OK。
    if cycle_flag:
        emit(node_list, edges, metrics, ready, warnings, "CYCLE", 3, stale_closure=stale_closure)
    if missing_flag:
        emit(node_list, edges, metrics, ready, warnings, "MISSING_DEP", 4, stale_closure=stale_closure)
    if verifier_flag:
        emit(node_list, edges, metrics, ready, warnings, "VERIFIER_FLOOR", 5, stale_closure=stale_closure)
    if fit and (len(order_ids) <= 2 or metrics["width"] == 1):
        emit(node_list, edges, metrics, ready, warnings, "UNFIT_FALLBACK_LOOP", 2, stale_closure=stale_closure)

    emit(node_list, edges, metrics, ready, warnings, "OK", 0, stale_closure=stale_closure)


# rev3 追加: 入力読取〜JSON emit 全体を防御的 try/except で囲む。emit() の
# sys.exit() は意図した制御フロー (SystemExit は BaseException 直下で Exception
# を継承しないため except Exception には捕捉されず、正常に伝播する)。それ以外の
# 未知の例外は全て PARSE_ERROR (exit 7) の構造化 JSON へ変換し、生 traceback を
# 一切標準出力へ漏らさない。
try:
    if cli_err:
        parse_error(cli_err)
    plan_text = read_plan_text(plan_path)
    compile_graph(plan_text)
except SystemExit:
    raise
except Exception as e:
    parse_error("%s: %s" % (type(e).__name__, e))
PYEOF
