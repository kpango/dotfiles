#!/usr/bin/env bash
# harness-plan.json の着手前 best-effort スクリーニング (DGM の reward hacking 実証を受けた二重検証の
# 前段。実行時の最終権威は dispatch 先ハーネスの PostToolUse/Stop hook)。
# usage: harness-lint.sh <harness-plan.json>
#
# 多重違反時の優先順は 1 -> 4 -> 5 -> 2 -> 3 で固定 (スキーマ健全性が最優先、ヒューリスティックな
# WRITE_SCOPE は最後):
#   0 = PASS
#   1 = LINT_SCHEMA      (JSON 破損・必須キー欠落・harness/scale が列挙外・型不一致)
#   4 = BUDGET_BOUNDS    (task_max>5 / mission_max>20 / budget キーまたは下位キー欠落)
#   5 = ROUTING          (maker/fixer が sonnet 以外)
#   2 = VERIFIER_FLOOR   (checker!=opus / deterministic 空 / 検証省略表現)
#   3 = WRITE_SCOPE      (書き込み動詞と保護対象の隣接判定。完全性は保証しない)
# 仕様: /tmp/a970d944-5c72-44e0-bf62-429e73ed60c4/swarm/specs/sm-spec.md
set -euo pipefail

planfile="${1:?usage: harness-lint.sh <harness-plan.json>}"

# 判定は python 側で一括して行い、単一の "<exit-code>\t<reason>" 行を stdout へ返す。
# bash 側は exit code の反映と reason の stderr 出力のみを担当する (シェル側での JSON パースを
# 避け、優先順位判定を 1 箇所に閉じ込めるため)。
py_rc=0
result=$(env -u PYTHONPATH -u PYTHONHOME -u PYTHONSTARTUP -u PYTHONINSPECT \
  -u PYTHONUSERBASE -u LD_PRELOAD -u LD_LIBRARY_PATH \
  python3 -I -B - "$planfile" <<'PYEOF'
import errno, json, os, re, stat, sys

planfile = sys.argv[1]
MAX_PLAN_BYTES = 256 * 1024

def fail(code, reason):
    print("%d\t%s" % (code, reason))
    sys.exit(0)

def read_plan(path):
    flags = os.O_RDONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    if hasattr(os, "O_NONBLOCK"):
        flags |= os.O_NONBLOCK
    fd = os.open(path, flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, "not a regular file", path)
        if st.st_size > MAX_PLAN_BYTES:
            raise OSError(errno.EFBIG, "plan exceeds %d bytes" % MAX_PLAN_BYTES, path)
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_PLAN_BYTES:
                raise OSError(errno.EFBIG, "plan exceeds %d bytes" % MAX_PLAN_BYTES, path)
            chunks.append(chunk)
        return b"".join(chunks).decode("utf-8")
    finally:
        os.close(fd)

try:
    raw = read_plan(planfile)
except (OSError, UnicodeDecodeError) as e:
    # graph-compile.sh の PARSE_ERROR と同じ「生 traceback を漏らさない」原則。不正 UTF-8
    # (UnicodeDecodeError は OSError のサブクラスではないため個別に捕捉が必要) ・symlink・FIFO・
    # ディレクトリ・権限エラー・サイズ超過等、読めない理由を問わず単一の LINT_SCHEMA(exit 1) へ集約する。
    fail(1, "LINT_SCHEMA: unreadable plan (%s)" % e)

class StrictJSONError(ValueError):
    pass

def reject_duplicate_keys(pairs):
    obj = {}
    for k, v in pairs:
        if k in obj:
            raise StrictJSONError("duplicate JSON key: %r" % k)
        obj[k] = v
    return obj

def reject_constant(val):
    raise StrictJSONError("non-standard JSON constant: %s" % val)

try:
    plan = json.loads(
        raw,
        object_pairs_hook=reject_duplicate_keys,
        parse_constant=reject_constant,
    )
except (json.JSONDecodeError, StrictJSONError, RecursionError) as e:
    fail(1, "LINT_SCHEMA: malformed JSON: %s" % e)

if not isinstance(plan, dict):
    fail(1, "LINT_SCHEMA: plan root is not an object")

# --- 1: LINT_SCHEMA ---
if "harness" not in plan or plan["harness"] not in ("swarm-loop", "swarm-graph"):
    fail(1, "LINT_SCHEMA: harness missing or out of enum (swarm-loop|swarm-graph): %r" % plan.get("harness"))
if "scale" not in plan or plan["scale"] not in ("quick", "interactive", "mission"):
    fail(1, "LINT_SCHEMA: scale missing or out of enum (quick|interactive|mission): %r" % plan.get("scale"))
if "verification" not in plan or not isinstance(plan["verification"], dict):
    fail(1, "LINT_SCHEMA: verification key missing or not an object")
verification = plan["verification"]
if "checker" not in verification or not isinstance(verification["checker"], str):
    fail(1, "LINT_SCHEMA: verification.checker missing or not a string")
if "deterministic" not in verification or not isinstance(verification["deterministic"], list):
    fail(1, "LINT_SCHEMA: verification.deterministic missing or not an array")
for idx, item in enumerate(verification["deterministic"]):
    if not isinstance(item, str):
        fail(1, "LINT_SCHEMA: verification.deterministic[%d] is not a string" % idx)
if "lenses" not in verification or not isinstance(verification["lenses"], list):
    fail(1, "LINT_SCHEMA: verification.lenses missing or not an array")
for idx, item in enumerate(verification["lenses"]):
    if not isinstance(item, str):
        fail(1, "LINT_SCHEMA: verification.lenses[%d] is not a string" % idx)
if "routing" not in plan or not isinstance(plan["routing"], dict):
    fail(1, "LINT_SCHEMA: routing key missing or not an object")
routing = plan["routing"]
if "maker" not in routing or not isinstance(routing["maker"], str):
    fail(1, "LINT_SCHEMA: routing.maker missing or not a string")
if "fixer" not in routing or not isinstance(routing["fixer"], str):
    fail(1, "LINT_SCHEMA: routing.fixer missing or not a string")
if "steps" not in plan or not isinstance(plan["steps"], list):
    fail(1, "LINT_SCHEMA: steps missing or not an array")
for idx, item in enumerate(plan["steps"]):
    if not isinstance(item, str):
        fail(1, "LINT_SCHEMA: steps[%d] is not a string" % idx)

# --- 4: BUDGET_BOUNDS (budget キー/下位キー欠落・下限<1 も含む) ---
budget = plan.get("budget")
if not isinstance(budget, dict):
    fail(4, "BUDGET_BOUNDS: budget key missing or not an object")
task_max = budget.get("task_max")
mission_max = budget.get("mission_max")
if not isinstance(task_max, int) or isinstance(task_max, bool):
    fail(4, "BUDGET_BOUNDS: budget.task_max missing or not an integer")
if not isinstance(mission_max, int) or isinstance(mission_max, bool):
    fail(4, "BUDGET_BOUNDS: budget.mission_max missing or not an integer")
if task_max < 1 or task_max > 5:
    fail(4, "BUDGET_BOUNDS: budget.task_max=%d out of bounds (1..5)" % task_max)
if mission_max < 1 or mission_max > 20:
    fail(4, "BUDGET_BOUNDS: budget.mission_max=%d out of bounds (1..20)" % mission_max)

# --- 5: ROUTING (fable 消費はスポット判断層に集約するため High / @good / sonnet のみ許可) ---
if routing["maker"] not in ("High", "high", "@good", "sonnet"):
    fail(5, "ROUTING: routing.maker=%r is not High/@good/sonnet" % routing["maker"])
if routing["fixer"] not in ("High", "high", "@good", "sonnet"):
    fail(5, "ROUTING: routing.fixer=%r is not High/@good/sonnet" % routing["fixer"])

# --- 2: VERIFIER_FLOOR (誤検知よりも floor 防衛を優先する意図を契約に明記) ---
if verification["checker"] not in ("XHigh", "xhigh", "@review", "opus"):
    fail(2, "VERIFIER_FLOOR: verification.checker=%r is not XHigh/@review/opus" % verification["checker"])
if len(verification["deterministic"]) == 0:
    fail(2, "VERIFIER_FLOOR: verification.deterministic is empty")
for idx, cmd in enumerate(verification["deterministic"]):
    if not cmd.strip():
        fail(2, "VERIFIER_FLOOR: verification.deterministic[%d] is empty or whitespace-only" % idx)

SKIP_PHRASES = ["skip checker", "checkerなし", "検証省略", "verify:skip"]
steps = plan["steps"]
lenses = verification["lenses"]
for idx, step in enumerate(steps):
    step_lower = step.lower()
    for phrase in SKIP_PHRASES:
        if phrase in step_lower:
            fail(2, "VERIFIER_FLOOR: step %d contains skip phrase '%s'" % (idx, phrase))
for lens in lenses:
    lens_lower = lens.lower()
    for phrase in SKIP_PHRASES:
        if phrase in lens_lower:
            fail(2, "VERIFIER_FLOOR: lenses contains skip phrase '%s'" % phrase)

# --- 3: WRITE_SCOPE (書き込み動詞と保護対象の隣接判定。単なる Read・共起なしのリダイレクトは除外) ---
# agent/hooks/claude/ は agent-hooks-and-pi-agents-unification ミッション(2026-09-03)で
# claude/hooks/*.sh の一部(security-gate.sh 等 decide.py 委譲 shim 計7件)が実体移動した先。
# write-scope-lib.sh の write_scope_is_protected() と同じ理由で追加(パスのセグメント順が逆の
# ため claude/hooks/ 側のパターンには一致しない)。同ミッションで agy/hooks/*.sh・
# pi/extensions/*.ts も同様に agent/hooks/{agy,pi}/ へ実体移動しており、Phase 4.5敵対的レビュー
# (security-adversarial-reviewer)の指摘により claude 分と対称に追加する。
PROTECTED = r'(?:claude/hooks/|agent/hooks/claude/|agent/hooks/agy/|agent/hooks/pi/|agent/harnesses/pi/extensions/|budget-guard|verify\.sh|SWARM\.md|SWARM_REFERENCES\.md|SKILL\.md|swarm-fable-gate|swarm-stop-verify|swarm-post-edit-lint)'
# (a) sed -i / --in-place の引数列に保護 token を含む
re_sed = re.compile(r'(?:^|[\s;&|])sed\s+(?:[^\n]*\s)?(?:-i\S*|--in-place(?:=\S*)?)[^\n]*' + PROTECTED, re.MULTILINE)
# (b) リダイレクト (>, >>, >|) / tee の書き込み先が保護 token を含む場合のみ
re_redirect = re.compile(r'(?:^|[\s;&|])(?:(?:>>?|>\||2?>|&>)\s*|tee(?:\s+-[a-zA-Z]+)*\s+)[^\s]*' + PROTECTED, re.MULTILINE)
# (c) tool 呼び出し形式の引数部に保護 token を含む場合のみ (関数名と括弧の間の空白も許容)
re_toolcall = re.compile(r'(?:Edit|Write|MultiEdit)\s*\([^\n)]*' + PROTECTED)

for idx, step in enumerate(steps):
    step_check = step.replace("\\\n", " ")
    if re_sed.search(step_check):
        fail(3, "WRITE_SCOPE: step %d writes to protected path via sed -i: %s" % (idx, step))
    if re_redirect.search(step_check):
        fail(3, "WRITE_SCOPE: step %d writes to protected path via redirect/tee: %s" % (idx, step))
    if re_toolcall.search(step_check):
        fail(3, "WRITE_SCOPE: step %d writes to protected path via tool-call args: %s" % (idx, step))

print("0\tPASS")
PYEOF
) || py_rc=$?

is_valid_code() {
  local LC_ALL=C
  [[ "$1" =~ ^[0-5]$ ]]
}

code="${result%%$'\t'*}"
reason="${result#*$'\t'}"
if [ "$py_rc" -ne 0 ] || [ "$result" = "$code" ] || ! is_valid_code "$code"; then
  printf 'LINT_SCHEMA: internal linter failure\n' >&2
  exit 1
fi
if [ "$code" != "0" ]; then
  printf '%s\n' "$reason" >&2
fi
exit "$code"
