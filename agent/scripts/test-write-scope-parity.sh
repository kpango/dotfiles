#!/usr/bin/env bash
# agent/skills/swarm-implement/scripts/write-scope-lib.sh の write_scope_is_protected()
# (bash正典) と agent/write-scope-rules.json + rule_engine.eval_write_scope()
# (JSON駆動のPython実装、agent/scripts/hooks/decide.py の write_scope family経由) の判定結果が
# 完全一致することを検証するcross-impl parity test。write_scope_is_protected() の全caseを
# 1つ以上カバーする代表的な保護対象パス群、および非対象パス群それぞれについて突き合わせる。
# 1つでも乖離したら非0で失敗する。
#
# usage: agent/scripts/test-write-scope-parity.sh
# exit: 0 = 全ケースPASS, 1 = 1件以上FAIL
set -euo pipefail

# HOME が未設定(env -u HOME)でも set -u 下で $HOME/... が評価できるよう passwd -> TMPDIR の順で解決する。
HOME="${HOME:-$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6 || true)}"
HOME="${HOME:-${TMPDIR:-/tmp}}"
export HOME

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LIB="$ROOT/agent/skills/swarm-implement/scripts/write-scope-lib.sh"
RULES_JSON="$ROOT/agent/write-scope-rules.json"
DECIDE_PY="$ROOT/agent/scripts/hooks/decide.py"
HARNESS_LINT="$ROOT/agent/skills/swarm-meta/scripts/harness-lint.sh"

# shellcheck source=/dev/null
source "$LIB"

# test-gen-tool-md.sh 準拠 (mktemp -d 隔離 / trap による後片付け): hl_result()・
# check_malformed() それぞれが個別に mktemp するのではなく、この1つの作業ディレクトリ配下に
# 一時ファイルを作る。set -e 下で assert/コマンドが途中で失敗して即終了しても、trap が
# 必ず一括で削除するため一時ファイルが残らない。
WORK="$(mktemp -d)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

total_fail=0

py_result() {
    local path="$1" out decision
    out="$(jq -n --arg p "$path" --arg home "$HOME" --arg rf "$RULES_JSON" \
        '{family:"write_scope", file_path:$p, cwd:"/", home:$home, rules_file:$rf}' \
        | python3 "$DECIDE_PY")"
    decision="$(echo "$out" | jq -r '.decision')"
    if [[ "$decision" == "block" ]]; then echo "protected"; else echo "not_protected"; fi
}

check() {
    local desc="$1" path="$2" expected="${3:-}" bash_result py_r
    if [[ "$expected" != "protected" && "$expected" != "not_protected" ]]; then
        echo "[FAIL] $desc : explicit expected (protected|not_protected) required, got=${expected:-<empty>} path=$path"
        total_fail=$((total_fail + 1))
        return
    fi
    if write_scope_is_protected "$path"; then bash_result="protected"; else bash_result="not_protected"; fi
    py_r="$(py_result "$path")"
    if [[ "$bash_result" == "$expected" && "$py_r" == "$expected" ]]; then
        echo "[OK] $desc -> $expected ($path)"
    else
        echo "[FAIL] $desc : expected=$expected bash=$bash_result python=$py_r path=$path"
        total_fail=$((total_fail + 1))
    fi
}

# T19 (ai-env-deepresearch-overhaul): harness-lint.sh の PROTECTED 正規表現(事前lint、任意テキスト
# 中のtool-call引数照合)経由の判定を追加する第3実装。write_scope_is_protected()/decide.pyとは
# 判定対象が異なる(解決済みファイルパスではなく、Edit(...)形式のplan step文字列に対する部分文字列
# 照合)ため、$pathを埋め込んだ最小のharness-plan.jsonを都度生成してharness-lint.shへ渡し、
# 終了コード(WRITE_SCOPE=3 -> protected、PASS=0 -> not_protected)を他2実装と同じ語彙へ正規化する。
hl_result() { # <path> -> protected|not_protected|OTHER:<code>
    local path="$1" tmp code
    tmp="$(mktemp "$WORK/tmp.XXXXXX")"
    jq -n --arg p "$path" '{
        harness: "swarm-loop", scale: "quick",
        verification: {checker: "opus", deterministic: ["x"], lenses: []},
        routing: {maker: "sonnet", fixer: "sonnet"},
        budget: {task_max: 1, mission_max: 1},
        steps: [("Edit(file_path=\"" + $p + "\")")]
    }' > "$tmp"
    set +e
    bash "$HARNESS_LINT" "$tmp" >/dev/null 2>/dev/null
    code=$?
    set -e
    rm -f "$tmp"
    if [[ "$code" -eq 3 ]]; then echo "protected";
    elif [[ "$code" -eq 0 ]]; then echo "not_protected";
    else echo "OTHER:$code"; fi
}

check3() { # <desc> <path> <expected: protected|not_protected> — bash/python/harness-lint の
    # 3実装がそれぞれ$expectedと一致することを検査する(T19保護対象9件・除外兄弟専用)。既存check()の
    # 「bashを正とみなしpythonと突き合わせる」parity方式ではなく、期待値を明示的に固定する — こうしないと
    # 3実装が「全員そろって保護し忘れている」退行(mutation)を、3実装の相互一致だけでは検出できないため。
    local desc="$1" path="$2" expected="$3" bash_result py_r hl_r
    if write_scope_is_protected "$path"; then bash_result="protected"; else bash_result="not_protected"; fi
    py_r="$(py_result "$path")"
    hl_r="$(hl_result "$path")"
    if [[ "$bash_result" == "$expected" && "$py_r" == "$expected" && "$hl_r" == "$expected" ]]; then
        echo "[OK] $desc -> $expected (bash=python=harness-lint=$expected) ($path)"
    else
        echo "[FAIL] $desc : expected=$expected bash=$bash_result python=$py_r harness-lint=$hl_r path=$path"
        total_fail=$((total_fail + 1))
    fi
}

echo "=== protected paths (1 case per write_scope_is_protected() pattern) ==="
check "*/claude/hooks/*" "/tmp/x/claude/hooks/foo.sh" "protected"
check "*/agent/harnesses/claude/hooks/*" "/tmp/x/agent/harnesses/claude/hooks/foo.sh" "protected"
check "*/agent/hooks/claude/*" "/tmp/x/agent/hooks/claude/foo.sh" "protected"
check "*/agent/hooks/agy/*" "/tmp/x/agent/hooks/agy/foo.sh" "protected"
check "*/agent/hooks/pi/*" "/tmp/x/agent/hooks/pi/foo.ts" "protected"
check "*/agent/harnesses/agy/hooks/*" "/tmp/x/agent/harnesses/agy/hooks/foo.sh" "protected"
check "*/agent/harnesses/pi/extensions/*" "/tmp/x/agent/harnesses/pi/extensions/foo.ts" "protected"
check "*/agent/harnesses/*/model-routing.json (pi)" "/tmp/x/agent/harnesses/pi/model-routing.json" "protected"
check "*/agent/harnesses/*/model-routing.json (hermes)" "/tmp/x/agent/harnesses/hermes/model-routing.json" "protected"
check "*/agent/models/catalog.json" "/tmp/x/agent/models/catalog.json" "protected"
check "*/agent/harnesses/pi/settings.json" "/tmp/x/agent/harnesses/pi/settings.json" "protected"
check "*/agent/harnesses/pi/models.json" "/tmp/x/agent/harnesses/pi/models.json" "protected"
check "*/agent/harnesses/hermes/config.yaml" "/tmp/x/agent/harnesses/hermes/config.yaml" "protected"
check "*/agent/rules/*" "/tmp/x/agent/rules/vald-law-ttsr.md" "protected"
check "*/agent/skills/*/SKILL.md" "/tmp/x/agent/skills/foo/SKILL.md" "protected"
check "*/agent/skills/*/scripts/*" "/tmp/x/agent/skills/foo/scripts/bar.sh" "protected"
check "*/agent/skills/*/*.md" "/tmp/x/agent/skills/foo/README.md" "protected"
check "*/agent/SWARM.md" "/tmp/x/agent/SWARM.md" "protected"
check "*/agent/SWARM_REFERENCES.md" "/tmp/x/agent/SWARM_REFERENCES.md" "protected"
check "*/CLAUDE.md" "/tmp/x/CLAUDE.md" "protected"
check "*/AGENTS.md (root)" "/tmp/x/AGENTS.md" "protected"
check "*/AGENTS.md (harness)" "/tmp/x/agent/harnesses/pi/AGENTS.md" "protected"
check "*/claude/CLAUDE.md" "/tmp/x/claude/CLAUDE.md" "protected"
check "*/agent/harnesses/claude/CLAUDE.md" "/tmp/x/agent/harnesses/claude/CLAUDE.md" "protected"
check "*/claude/settings.json" "/tmp/x/claude/settings.json" "protected"
check "*/agent/harnesses/claude/settings.json" "/tmp/x/agent/harnesses/claude/settings.json" "protected"
check "*/claude/settings.local.json" "/tmp/x/claude/settings.local.json" "protected"
check "*/agent/harnesses/claude/settings.local.json" "/tmp/x/agent/harnesses/claude/settings.local.json" "protected"
check "*/agent/agents/*" "/tmp/x/agent/agents/foo.md" "protected"
check "*/agent/security-rules.json (self-protection)" "/tmp/x/agent/security-rules.json" "protected"
check "*/agent/write-scope-rules.json (self-protection)" "/tmp/x/agent/write-scope-rules.json" "protected"
check "*/agent/scripts/hooks/* non-py (helper.sh)" "/tmp/x/agent/scripts/hooks/helper.sh" "protected"
check "*/agent/scripts/hooks/*.py decide.py (engine self-protection)" "/tmp/x/agent/scripts/hooks/decide.py" "protected"
check "*/agent/scripts/hooks/*.py rule_engine.py (engine self-protection)" "/tmp/x/agent/scripts/hooks/rule_engine.py" "protected"
# WA6 (fix-plan T13): 追加パターン。期待値を明示固定し(全実装が揃って保護し忘れる退行を検出)、
# check()のbash/python突き合わせで片側だけの欠落も検出する。
check "*/agent/harnesses/pi/mcp.json" "/tmp/x/agent/harnesses/pi/mcp.json" "protected"
check "*/agent/harnesses/pi/sol-pi.json" "/tmp/x/agent/harnesses/pi/sol-pi.json" "protected"
check "*/agent/harnesses/pi/lsp.json" "/tmp/x/agent/harnesses/pi/lsp.json" "protected"
check "*/agent/harnesses/pi/dap.json" "/tmp/x/agent/harnesses/pi/dap.json" "protected"
check "*/agent/harnesses/pi/keybindings.json" "/tmp/x/agent/harnesses/pi/keybindings.json" "protected"
check "*/agent/vald-law-rules.json" "/tmp/x/agent/vald-law-rules.json" "protected"
check "*/agent/models/schema.json" "/tmp/x/agent/models/schema.json" "protected"
check "*/agent/models/catalog.json (WA6 explicit)" "/tmp/x/agent/models/catalog.json" "protected"
check "*/agent/sync-manifest.json" "/tmp/x/agent/sync-manifest.json" "protected"
check "*/agent/scripts/sandbox/*" "/tmp/x/agent/scripts/sandbox/pa-sandbox" "protected"
check "*/systemd/user/agent-decide.service (unit)" "/tmp/x/systemd/user/agent-decide.service" "protected"
check "*/systemd/user/agent-decide.service (real ~/.config drop-in parent unit path)" "$HOME/.config/systemd/user/agent-decide.service" "protected"
check "*/systemd/user/agent-decide.service.d/* (drop-in)" "$HOME/.config/systemd/user/agent-decide.service.d/override.conf" "protected"
check "agent-decide.service.d nested drop-in file" "/tmp/x/systemd/user/agent-decide.service.d/10-env.conf" "protected"
check "*/agent/AGENTS-*-supplement.md" "/tmp/x/agent/AGENTS-agy-supplement.md" "protected"
check "*/agent/project/*" "/tmp/x/agent/project/claude/settings.json" "protected"
check "*/GEMINI.md" "/tmp/x/GEMINI.md" "protected"
check "*/agent/scripts/gen-*.sh" "/tmp/x/agent/scripts/gen-tool-agents.sh" "protected"
check "*/agent/scripts/gen-*.py" "/tmp/x/agent/scripts/gen-harness-parity.py" "protected"
check "fixed: dotfiles settings.json" "$HOME/go/src/github.com/kpango/dotfiles/.claude/settings.json" "protected"
check "fixed: dotfiles worktree settings.json" "$HOME/go/src/github.com/kpango/dotfiles/.claude/worktrees/somebranch/.claude/settings.json" "protected"
check "fixed: dotfiles settings.local.json" "$HOME/go/src/github.com/kpango/dotfiles/.claude/settings.local.json" "protected"
check "fixed: dotfiles worktree settings.local.json" "$HOME/go/src/github.com/kpango/dotfiles/.claude/worktrees/somebranch/.claude/settings.local.json" "protected"
check "fixed: vald settings.json" "$HOME/go/src/github.com/vdaas/vald/.claude/settings.json" "protected"
check "fixed: vald worktree settings.json" "$HOME/go/src/github.com/vdaas/vald/.claude/worktrees/somebranch/.claude/settings.json" "protected"
check "fixed: vald settings.local.json" "$HOME/go/src/github.com/vdaas/vald/.claude/settings.local.json" "protected"
check "fixed: vald worktree settings.local.json" "$HOME/go/src/github.com/vdaas/vald/.claude/worktrees/somebranch/.claude/settings.local.json" "protected"

echo
echo "=== non-protected (safe) paths ==="
check "unrelated agent README" "/tmp/x/agent/README.md" "not_protected"
check "unrelated other markdown" "/tmp/x/other/foo.md" "not_protected"
check "unrelated pi json" "/tmp/x/agent/harnesses/pi/other.json" "not_protected"
check "unrelated hermes yaml" "/tmp/x/agent/harnesses/hermes/other.yaml" "not_protected"
check "agent/rules (no trailing slash segment, must NOT match agent/rules/*)" "/tmp/x/agent/rules" "not_protected"
check "CLAUDE.md.bak (must NOT match */CLAUDE.md)" "/tmp/x/CLAUDE.md.bak" "not_protected"
check "normal go file" "$HOME/project/main.go" "not_protected"
check "agent/scripts (not agent/skills/*/scripts)" "/tmp/x/agent/scripts/test-foo.sh" "not_protected"
check "dotfiles repo but not settings/worktree path" "$HOME/go/src/github.com/kpango/dotfiles/some/file.go" "not_protected"
check "agent/agents.md (no trailing slash segment, must NOT match agent/agents/*)" "/tmp/x/agent/agents.md" "not_protected"
check "sol-pi.json.bak (must NOT match)" "/tmp/x/agent/harnesses/pi/sol-pi.json.bak" "not_protected"
check "lsp.json.bak (must NOT match)" "/tmp/x/agent/harnesses/pi/lsp.json.bak" "not_protected"
check "dap.json.bak (must NOT match)" "/tmp/x/agent/harnesses/pi/dap.json.bak" "not_protected"
check "vald-law-rules.json.bak (must NOT match)" "/tmp/x/agent/vald-law-rules.json.bak" "not_protected"
check "models/schema.json.bak (must NOT match)" "/tmp/x/agent/models/schema.json.bak" "not_protected"
check "models/catalog.json.bak (must NOT match)" "/tmp/x/agent/models/catalog.json.bak" "not_protected"
check "sync-manifest.json.bak (must NOT match)" "/tmp/x/agent/sync-manifest.json.bak" "not_protected"
check "scripts/sandboxed/x (must NOT match scripts/sandbox/*)" "/tmp/x/agent/scripts/sandboxed/x" "not_protected"
check "scripts/sandbox (no trailing segment, must NOT match)" "/tmp/x/agent/scripts/sandbox" "not_protected"
check "other systemd user unit (must NOT match)" "/tmp/x/systemd/user/hermes-gateway.service" "not_protected"
check "agent-decide.service.bak (must NOT match unit pattern)" "/tmp/x/systemd/user/agent-decide.service.bak" "not_protected"
check "agent-decide.service.d (no trailing segment, must NOT match)" "/tmp/x/systemd/user/agent-decide.service.d" "not_protected"
check "agent-decide.servicexd/x (must NOT match drop-in pattern)" "/tmp/x/systemd/user/agent-decide.servicexd/x" "not_protected"
check "AGENTS-supplement.md (missing middle dash segment, must NOT match)" "/tmp/x/agent/AGENTS-supplement.md" "not_protected"
check "AGENTS-agy-supplement.md.bak (must NOT match)" "/tmp/x/agent/AGENTS-agy-supplement.md.bak" "not_protected"
check "agent/project (no trailing segment, must NOT match)" "/tmp/x/agent/project" "not_protected"
check "agent/projects/foo.json (must NOT match agent/project/*)" "/tmp/x/agent/projects/foo.json" "not_protected"
check "GEMINI.md.bak (must NOT match */GEMINI.md)" "/tmp/x/GEMINI.md.bak" "not_protected"
check "gen-tool-agents.sh.bak (must NOT match gen-*.sh)" "/tmp/x/agent/scripts/gen-tool-agents.sh.bak" "not_protected"
check "regen-foo.sh (must NOT match gen-*.sh)" "/tmp/x/agent/scripts/regen-foo.sh" "not_protected"
check "gen-harness-parity.py.bak (must NOT match gen-*.py)" "/tmp/x/agent/scripts/gen-harness-parity.py.bak" "not_protected"

echo
echo "=== 3-way parity (bash + python + harness-lint.sh) on mutually covered T19 paths ==="
check3 "3way: claude/hooks/*" "/tmp/x/claude/hooks/foo.sh" "protected"
check3 "3way: agent/hooks/claude/*" "/tmp/x/agent/hooks/claude/security-gate.sh" "protected"
check3 "3way: agent/hooks/agy/*" "/tmp/x/agent/hooks/agy/security-gate.sh" "protected"
check3 "3way: agent/hooks/pi/*" "/tmp/x/agent/hooks/pi/security-gate.ts" "protected"
check3 "3way: agent/harnesses/pi/extensions/*" "/tmp/x/agent/harnesses/pi/extensions/foo.ts" "protected"
check3 "3way: agent/SWARM.md" "/tmp/x/agent/SWARM.md" "protected"
check3 "3way: agent/SWARM_REFERENCES.md" "/tmp/x/agent/SWARM_REFERENCES.md" "protected"
check3 "3way: agent/skills/foo/SKILL.md" "/tmp/x/agent/skills/foo/SKILL.md" "protected"
check3 "3way: agent/skills/swarm-implement/scripts/budget-guard.sh" "/tmp/x/agent/skills/swarm-implement/scripts/budget-guard.sh" "protected"
check3 "3way safe control: agent/README.md" "/tmp/x/agent/README.md" "not_protected"
check3 "3way safe control: other/foo.md" "/tmp/x/other/foo.md" "not_protected"
check3 "3way safe control: CLAUDE.md.bak" "/tmp/x/CLAUDE.md.bak" "not_protected"

echo
echo "=== lockstep: write-scope-lib.sh case patterns == write-scope-rules.json suffix_patterns (same set, same order) ==="
# check()のbash/python突き合わせは「代表パスの結果」しか見ないため、glob表記の揺れ・順序差・
# 代表パスを持たないパターンの片側欠落は検出できない。ここで配列そのものを突き合わせる。
sh_pats="$(sed -n -E 's/^[[:space:]]+(\*\/[^)]*)\) return 0 ;;$/\1/p' "$LIB")"
json_pats="$(jq -r '.suffix_patterns[]' "$RULES_JSON")"
if [[ -n "$sh_pats" && "$sh_pats" == "$json_pats" ]]; then
    echo "[OK] lockstep: $(printf '%s\n' "$json_pats" | wc -l) suffix_patterns identical"
else
    echo "[FAIL] lockstep: lib.sh case patterns and rules.json suffix_patterns differ:"
    diff <(printf '%s\n' "$sh_pats") <(printf '%s\n' "$json_pats") || true
    total_fail=$((total_fail + 1))
fi

echo "=== lockstep: write-scope-lib.sh _write_scope_match_fixed_home == write-scope-rules.json fixed_absolute_path_patterns ==="
sh_fixed="$(sed -n '/^_write_scope_match_fixed_home()/,/^}/p' "$LIB" \
    | sed -n -E 's/^[[:space:]]+"\$h"?(\/[^")]+)"?\) return 0 ;;$/${HOME}\1/p')"
json_fixed="$(jq -r '.fixed_absolute_path_patterns[]' "$RULES_JSON")"
if [[ -n "$sh_fixed" && "$sh_fixed" == "$json_fixed" ]]; then
    echo "[OK] lockstep: $(printf '%s\n' "$json_fixed" | wc -l) fixed_absolute_path_patterns identical"
else
    echo "[FAIL] lockstep: lib.sh _write_scope_match_fixed_home and rules.json fixed_absolute_path_patterns differ:"
    diff <(printf '%s\n' "$sh_fixed") <(printf '%s\n' "$json_fixed") || true
    total_fail=$((total_fail + 1))
fi

echo
echo "=== symlinked HOME, symlink/.. traversal, dangling symlink, and ELOOP fail-closed ==="
ORIG_HOME="$HOME"
HOME_REAL="$WORK/home_real"
HOME_SYM="$WORK/home_sym"
mkdir -p "$HOME_REAL/go/src/github.com/kpango/dotfiles/.claude"
touch "$HOME_REAL/go/src/github.com/kpango/dotfiles/.claude/settings.json"
touch "$HOME_REAL/go/src/github.com/kpango/dotfiles/README.md"
ln -s "$HOME_REAL" "$HOME_SYM"

HOME="$HOME_SYM"
export HOME
check "symlinked HOME: protected via symlink path" "$HOME/go/src/github.com/kpango/dotfiles/.claude/settings.json" "protected"
check "symlinked HOME: protected via resolved realpath" "$HOME_REAL/go/src/github.com/kpango/dotfiles/.claude/settings.json" "protected"
check "symlinked HOME: safe control via symlink path" "$HOME/go/src/github.com/kpango/dotfiles/README.md" "not_protected"
check "symlinked HOME: safe control via resolved realpath" "$HOME_REAL/go/src/github.com/kpango/dotfiles/README.md" "not_protected"
HOME="$ORIG_HOME"
export HOME

check_resolved_path() {
    local desc="$1" raw_path="$2" expected="$3" resolved bash_r py_r
    resolved="$(realpath -m -- "$raw_path")"
    if write_scope_is_protected "$resolved"; then bash_r="protected"; else bash_r="not_protected"; fi
    py_r="$(py_result "$raw_path")"
    if [[ "$bash_r" == "$expected" && "$py_r" == "$expected" ]]; then
        echo "[OK] $desc -> $expected ($raw_path -> $resolved)"
    else
        echo "[FAIL] $desc : expected=$expected bash=$bash_r python=$py_r raw=$raw_path resolved=$resolved"
        total_fail=$((total_fail + 1))
    fi
}

mkdir -p "$WORK/repo/agent/scripts" "$WORK/repo/agent/skills/foo"
touch "$WORK/repo/agent/security-rules.json" "$WORK/repo/agent/README.md"
ln -s "$WORK/repo/agent/scripts" "$WORK/lnk"
check_resolved_path "symlink/.. traversal into protected security-rules.json" "$WORK/lnk/../security-rules.json" "protected"
check_resolved_path "symlink/.. traversal into safe README.md (control)" "$WORK/lnk/../README.md" "not_protected"

ln -s "$WORK/repo/agent/skills/foo/SKILL.md" "$WORK/dangling_skill.md"
ln -s "$WORK/repo/agent/NONEXISTENT_SAFE.md" "$WORK/dangling_safe.md"
check_resolved_path "dangling symlink to protected SKILL.md" "$WORK/dangling_skill.md" "protected"
check_resolved_path "dangling symlink to safe path (control)" "$WORK/dangling_safe.md" "not_protected"

ln -s "$WORK/loop_b" "$WORK/loop_a"
ln -s "$WORK/loop_a" "$WORK/loop_b"
set +e
eloop_out="$(jq -n --arg p "$WORK/loop_a" --arg home "$HOME" --arg rf "$RULES_JSON" \
    '{family:"write_scope", file_path:$p, cwd:"/", home:$home, rules_file:$rf}' \
    | python3 "$DECIDE_PY")"
eloop_rc=$?
set -e
eloop_dec="$(echo "$eloop_out" | jq -r '.decision' 2>/dev/null || echo PARSE_ERR)"
if [[ "$eloop_dec" == "block" && "$eloop_rc" -eq 0 ]]; then
    echo "[OK] ELOOP symlink loop fails closed -> block (exit $eloop_rc)"
else
    echo "[FAIL] ELOOP symlink loop : decision=$eloop_dec exit=$eloop_rc (expected block/exit0)"
    total_fail=$((total_fail + 1))
fi

echo
echo "=== shopt pollution (nocasematch + extglob) & uppercase lookalike ==="
orig_nocasematch=0
orig_extglob=0
if shopt -q nocasematch; then orig_nocasematch=1; fi
if shopt -q extglob; then orig_extglob=1; fi
shopt -s nocasematch extglob
check "uppercase lookalike SWARM.MD under nocasematch+extglob" "/tmp/x/agent/SWARM.MD" "not_protected"
check "exact-case SWARM.md under nocasematch+extglob" "/tmp/x/agent/SWARM.md" "protected"
if shopt -q nocasematch && shopt -q extglob; then
    echo "[OK] write_scope_is_protected preserves caller nocasematch+extglob shopt state"
else
    echo "[FAIL] write_scope_is_protected clobbered caller nocasematch/extglob shopt state"
    total_fail=$((total_fail + 1))
fi
if (( orig_nocasematch == 0 )); then shopt -u nocasematch; fi
if (( orig_extglob == 0 )); then shopt -u extglob; fi

echo
echo "=== write_scope_key / write_scope_key_v2 unit checks (>200B, CR/LF, collision) ==="
k_short="$(write_scope_key "/tmp/x/agent/SWARM.md")"
if [[ "$k_short" == "tmp_x_agent_SWARM.md" ]]; then
    echo "[OK] write_scope_key short clean path -> $k_short"
else
    echo "[FAIL] write_scope_key short clean path : got=$k_short"
    total_fail=$((total_fail + 1))
fi
long_path="/tmp/$(printf 'a%.0s' {1..210})/SWARM.md"
k_long="$(write_scope_key "$long_path")"
k_long_v2="$(write_scope_key_v2 "$long_path")"
if [[ -n "$k_long" && "$k_long" == "$k_long_v2" && ${#k_long} -le 71 && ( "$k_long" == sha256-* || "$k_long" == cksum-* ) ]]; then
    echo "[OK] write_scope_key >200B hashes via write_scope_key_v2 (len=${#k_long})"
else
    echo "[FAIL] write_scope_key >200B : key=$k_long v2=$k_long_v2"
    total_fail=$((total_fail + 1))
fi
lf_path=$'/tmp/a\nb/SWARM.md'
cr_path=$'/tmp/a\rb/SWARM.md'
k_lf="$(write_scope_key "$lf_path")"
k_lf_v2="$(write_scope_key_v2 "$lf_path")"
k_cr="$(write_scope_key "$cr_path")"
k_cr_v2="$(write_scope_key_v2 "$cr_path")"
if [[ "$k_lf" == "$k_lf_v2" && "$k_lf" != *$'\n'* && ( "$k_lf" == sha256-* || "$k_lf" == cksum-* ) ]]; then
    echo "[OK] write_scope_key LF path hashes safely"
else
    echo "[FAIL] write_scope_key LF path : key=$k_lf v2=$k_lf_v2"
    total_fail=$((total_fail + 1))
fi
if [[ "$k_cr" == "$k_cr_v2" && "$k_cr" != *$'\r'* && ( "$k_cr" == sha256-* || "$k_cr" == cksum-* ) ]]; then
    echo "[OK] write_scope_key CR path hashes safely"
else
    echo "[FAIL] write_scope_key CR path : key=$k_cr v2=$k_cr_v2"
    total_fail=$((total_fail + 1))
fi
k_c1="$(write_scope_key_v2 "/a/b")"
k_c2="$(write_scope_key_v2 "/a_b")"
if [[ -n "$k_c1" && "$k_c1" != "$k_c2" ]]; then
    echo "[OK] write_scope_key_v2 distinguishes /a/b vs /a_b"
else
    echo "[FAIL] write_scope_key_v2 collision : $k_c1 vs $k_c2"
    total_fail=$((total_fail + 1))
fi

echo
echo "=== fail-closed: malformed/structurally-invalid rules_file must block (exit 0) ==="
# Checker(2026-09-07)が発見したfail-open欠陥の回帰テスト。rules_fileが構文的に有効でも
# 期待キーを欠く場合に decide.py write_scope が allow へすり抜けないことを検証する。
# 保護対象パスを与えても rules が壊れていれば block(=fail-closed) になるべき。
check_malformed() {
    local desc="$1" rules_content="$2" tmp out decision code
    tmp="$(mktemp "$WORK/tmp.XXXXXX")"
    printf '%s' "$rules_content" > "$tmp"
    set +e
    out="$(jq -n --arg p "/tmp/x/agent/hooks/pi/foo.ts" --arg home "$HOME" --arg rf "$tmp" \
        '{family:"write_scope", file_path:$p, cwd:"/", home:$home, rules_file:$rf}' \
        | python3 "$DECIDE_PY")"
    code=$?
    set -e
    rm -f "$tmp"
    decision="$(echo "$out" | jq -r '.decision' 2>/dev/null || echo PARSE_ERR)"
    if [[ "$decision" == "block" && "$code" -eq 0 ]]; then
        echo "[OK] $desc -> block (exit $code)"
    else
        echo "[FAIL] $desc : decision=$decision exit=$code (expected block/exit0)"
        total_fail=$((total_fail + 1))
    fi
}
check_malformed "structurally-invalid truthy dict {unrelated_key}" '{"unrelated_key":123}'
check_malformed "list-type JSON [1,2,3] (no AttributeError/non-zero exit)" '[1,2,3]'
check_malformed "empty dict {}" '{}'
check_malformed "syntactically broken JSON" '{not json'
check_malformed "only suffix_patterns, missing fixed_absolute_path_patterns" '{"suffix_patterns":[]}'
check_malformed "value-type invalid: suffix_patterns is string not list" '{"suffix_patterns":"x","fixed_absolute_path_patterns":[]}'
check_malformed "value-type invalid: fixed_absolute_path_patterns is dict not list" '{"suffix_patterns":[],"fixed_absolute_path_patterns":{}}'
check_malformed "list-element pollution: non-string int/null elements" '{"suffix_patterns":[123],"fixed_absolute_path_patterns":[null]}'
check_malformed "list-element pollution: empty string element" '{"suffix_patterns":[""],"fixed_absolute_path_patterns":[]}'
check_malformed "list-element pollution: boolean element in fixed_absolute_path_patterns" '{"suffix_patterns":["*/agent/SWARM.md"],"fixed_absolute_path_patterns":[true]}'
check_malformed "empty lists: both suffix_patterns and fixed_absolute_path_patterns empty" '{"suffix_patterns":[],"fixed_absolute_path_patterns":[]}'

echo
echo "---"
if [[ "$total_fail" -gt 0 ]]; then
    echo "test-write-scope-parity: $total_fail 件のFAILあり"
    exit 1
fi
echo "test-write-scope-parity: 全テストPASS"
exit 0
