#!/usr/bin/env bash
# Antigravity (AGY) Harness Validation
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -P "$SCRIPT_DIR/../../.." && pwd)"
# shellcheck source=../../../agent/scripts/harness-check-lib.sh
source "$ROOT/agent/scripts/harness-check-lib.sh"

MAKE_POC_DIR=""
cleanup_tmp() {
    if [[ -n "${MAKE_POC_DIR:-}" && -d "$MAKE_POC_DIR" ]]; then
        rm -rf -- "$MAKE_POC_DIR" 2>/dev/null || true
        MAKE_POC_DIR=""
    fi
}
trap cleanup_tmp EXIT
trap 'cleanup_tmp; trap - INT; kill -INT $$' INT
trap 'cleanup_tmp; trap - TERM; kill -TERM $$' TERM

_run_bounded() {
    local secs="$1"
    shift
    if command -v timeout >/dev/null 2>&1; then
        timeout --kill-after=5s "$secs" "$@"
    else
        python3 -I -B -c '
import os
import signal
import subprocess
import sys

secs = float(sys.argv[1])
cmd = sys.argv[2:]
proc = subprocess.Popen(cmd, start_new_session=True)
try:
    sys.exit(proc.wait(timeout=secs))
except subprocess.TimeoutExpired:
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        proc.wait(timeout=2)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()
    sys.exit(124)
' "$secs" "$@"
    fi
}

echo "=== Antigravity (AGY) Harness Validation ==="
echo

echo "[ Configuration Files ]"
# policies/rules.toml はリポジトリ側には存在しない(policy.tomlの単なるsymlinkリンク先名。
# Makefile.d/install.mk・nix/modules/home/dotfiles/{shared,agent-tools}.nixが常にpolicy.tomlを
# symlinkの参照元としてrules.tomlへ配置する。過去にrepo側へbyte-identicalな複製が誤って
# 追加されていたため削除済み — 2箇所の実体を手作業で同期する必要をなくすための意図的な設計)。
# Executor gateway(mcpServers.executor, localhost:4788)は 2026-11-20 に廃止した(agent/README.md「MCP サーバー定義」参照)。
py_rc=0
py_out="$(python3 -I -B - "$SCRIPT_DIR" <<'PY'
import errno
import json
import math
import os
import stat
import sys
import tomllib

script_dir = sys.argv[1]
MAX_CONFIG_BYTES = 4 * 1024 * 1024


def emit(part, status, desc):
    print(f"{part}|{status}|{desc}")


def _reject_dup_keys(pairs):
    obj = {}
    for k, v in pairs:
        if k in obj:
            raise ValueError(f"duplicate JSON key: {k!r}")
        obj[k] = v
    return obj


def _reject_constant(token):
    raise ValueError(f"non-standard JSON constant: {token!r}")


def _strict_float(token):
    val = float(token)
    if not math.isfinite(val):
        raise ValueError(f"non-finite JSON float: {token!r}")
    return val


def read_regular_bytes(path, *, require_mode=None, require_owner=False, max_bytes=MAX_CONFIG_BYTES):
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    fd = os.open(path, flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, "not a regular file", path)
        if require_owner and st.st_uid != os.getuid():
            raise PermissionError(f"unexpected owner uid {st.st_uid}")
        if require_mode is not None and stat.S_IMODE(st.st_mode) != require_mode:
            raise PermissionError(
                f"mode {oct(stat.S_IMODE(st.st_mode))} != {oct(require_mode)}"
            )
        if st.st_size > max_bytes:
            raise ValueError(f"file exceeds {max_bytes} bytes")
        with os.fdopen(fd, "rb") as fp:
            fd = -1
            raw = fp.read(max_bytes + 1)
        if len(raw) > max_bytes:
            raise ValueError(f"file exceeds {max_bytes} bytes")
        return raw
    finally:
        if fd >= 0:
            os.close(fd)


def load_strict_json(raw):
    return json.loads(
        raw.decode("utf-8"),
        object_pairs_hook=_reject_dup_keys,
        parse_constant=_reject_constant,
        parse_float=_strict_float,
    )


def check_dir_0700(path, label):
    flags = (
        os.O_RDONLY
        | getattr(os, "O_DIRECTORY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    fd = -1
    try:
        fd = os.open(path, flags)
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode):
            emit("p3", "WARN:not a directory — run make agy/install", label)
        elif st.st_uid != os.getuid():
            emit("p3", "WARN:unexpected owner — run make agy/install", label)
        elif stat.S_IMODE(st.st_mode) != 0o700:
            emit(
                "p3",
                f"WARN:mode {oct(stat.S_IMODE(st.st_mode))} != 0o700 — run make agy/install",
                label,
            )
        else:
            emit("p3", "OK", f"{label} (0700 directory)")
    except FileNotFoundError:
        emit("p3", "WARN:not installed — run make agy/install", label)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            emit("p3", "WARN:symlink or non-directory — run make agy/install", label)
        else:
            emit("p3", f"WARN:unreadable ({exc.strerror}) — run make agy/install", label)
    finally:
        if fd >= 0:
            os.close(fd)


loaded = {}
for rel in ("settings.json", "hooks/hooks.json"):
    try:
        raw = read_regular_bytes(os.path.join(script_dir, rel))
        loaded[rel] = load_strict_json(raw)
        emit("p1", "OK", f"{rel} valid JSON")
    except Exception:
        emit("p1", "INVALID", f"{rel} valid JSON")
try:
    raw = read_regular_bytes(os.path.normpath(os.path.join(script_dir, "..", "..", "mcp", "mcp_config.json")))
    loaded["mcp_config.json"] = load_strict_json(raw)
    emit("p1", "OK", "agent/mcp/mcp_config.json valid JSON")
except Exception:
    emit("p1", "INVALID", "agent/mcp/mcp_config.json valid JSON")

try:
    raw = read_regular_bytes(os.path.join(script_dir, "policies", "policy.toml"))
    tomllib.loads(raw.decode("utf-8"))
    emit("p1", "OK", "policies/policy.toml valid TOML")
except Exception:
    emit("p1", "INVALID", "policies/policy.toml valid TOML")

try:
    d = loaded["mcp_config.json"]
    assert "executor" not in d.get("mcpServers", {})
    emit("p2", "OK", "mcp_config.json: retired executor gateway is not configured")
except Exception:
    emit(
        "p2",
        "FOUND mcpServers.executor (retired 2026-11-20)",
        "mcp_config.json: retired executor gateway is not configured",
    )

try:
    d = loaded["settings.json"]
    model = d.get("model")
    assert model is None or isinstance(model, str)
    for k in ("agentMode", "toolPermission", "artifactReviewPolicy"):
        v = d.get(k)
        assert isinstance(v, str) and v
    emit("p2", "OK", "settings.json: model & CLI policy keys are valid strings")
except Exception:
    emit(
        "p2",
        "INVALID (expected non-empty strings)",
        "settings.json: model & CLI policy keys are valid strings",
    )

home = os.environ.get("HOME", "")
if not home:
    emit("p3", "OK", "live ~/.gemini/antigravity-cli/settings.json (skipped: HOME unset)")
else:
    live_cli = os.path.join(home, ".gemini", "antigravity-cli", "settings.json")
    try:
        raw = read_regular_bytes(live_cli, require_mode=0o600, require_owner=True)
        live = load_strict_json(raw)
        repo = loaded["settings.json"]
        for k in ("mcpServers", "security", "statusLine", "worktree"):
            assert live.get(k) == repo.get(k)
        assert isinstance(live.get("trustedWorkspaces"), list)
        emit(
            "p3",
            "OK",
            "live ~/.gemini/antigravity-cli/settings.json (0600 regular file, synced)",
        )
    except FileNotFoundError:
        emit(
            "p3",
            "WARN:not installed — run make agy/install",
            "live ~/.gemini/antigravity-cli/settings.json",
        )
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.EINVAL, errno.ENXIO):
            emit(
                "p3",
                "INVALID (must be regular file, not symlink — run make agy/install)",
                "live ~/.gemini/antigravity-cli/settings.json",
            )
        else:
            emit(
                "p3",
                "INVALID (perm != 600 or repo keys out of sync — run make agy/install)",
                "live ~/.gemini/antigravity-cli/settings.json",
            )
    except Exception:
        emit(
            "p3",
            "INVALID (perm != 600 or repo keys out of sync — run make agy/install)",
            "live ~/.gemini/antigravity-cli/settings.json",
        )

    for rel_dir, label in (
        (".agy", "live ~/.agy"),
        (os.path.join(".gemini", "antigravity-cli"), "live ~/.gemini/antigravity-cli"),
        (os.path.join(".agent", "memory"), "live ~/.agent/memory"),
    ):
        check_dir_0700(os.path.join(home, rel_dir), label)

try:
    d = loaded["settings.json"]
    assert "executor" not in d.get("mcpServers", {})
    emit("p3", "OK", "settings.json: retired executor gateway is not configured")
except Exception:
    emit(
        "p3",
        "FOUND mcpServers.executor (retired 2026-11-20)",
        "settings.json: retired executor gateway is not configured",
    )

try:
    d = loaded["hooks/hooks.json"]
    allowed_events = {"PreToolUse", "PostToolUse", "PreInvocation", "PostInvocation", "Stop"}
    for hook_name, hook_spec in d.items():
        assert isinstance(hook_spec, dict)
        for k in hook_spec.keys():
            if k == "enabled":
                continue
            assert k in allowed_events
    emit("p3", "OK", "hooks/hooks.json: supported event types")
except Exception:
    emit(
        "p3",
        "INVALID (unsupported event type detected)",
        "hooks/hooks.json: supported event types",
    )
PY
)" || py_rc=$?

if [[ "$py_rc" -ne 0 ]]; then
    check "AGY config Python schema batch" "FAILED (exit $py_rc)"
fi

p1_count=0
while IFS='|' read -r part status desc; do
    if [[ "$part" == "p1" ]]; then
        check "$desc" "$status"
        p1_count=$((p1_count + 1))
    fi
done <<< "$py_out"
if [[ "$p1_count" -lt 4 ]]; then
    check "AGY config batch p1 record count" "FAILED (got $p1_count, expected >= 4)"
fi

[[ -f "$SCRIPT_DIR/AGENTS.md" ]] && check "AGENTS.md exists" "OK" || check "AGENTS.md" "MISSING"
[[ -f "$SCRIPT_DIR/SYSTEM.md" ]] && check "SYSTEM.md exists" "OK" || check "SYSTEM.md" "MISSING"
[[ -f "$ROOT/agent/SWARM.md" ]]  && check "agent/SWARM.md exists" "OK"  || check "agent/SWARM.md" "MISSING"
[[ -f "$ROOT/agent/RTK.md" ]]    && check "agent/RTK.md exists" "OK"    || check "agent/RTK.md" "MISSING"

p2_count=0
while IFS='|' read -r part status desc; do
    if [[ "$part" == "p2" ]]; then
        check "$desc" "$status"
        p2_count=$((p2_count + 1))
    fi
done <<< "$py_out"
if [[ "$p2_count" -lt 2 ]]; then
    check "AGY config batch p2 record count" "FAILED (got $p2_count, expected >= 2)"
fi

[[ -x "$SCRIPT_DIR/install.sh" ]] && bash -n "$SCRIPT_DIR/install.sh" 2>/dev/null \
    && check "install.sh executable and valid syntax" "OK" \
    || check "install.sh executable and valid syntax" "INVALID"

p3_count=0
while IFS='|' read -r part status desc; do
    if [[ "$part" == "p3" ]]; then
        check "$desc" "$status"
        p3_count=$((p3_count + 1))
    fi
done <<< "$py_out"
if [[ "$p3_count" -lt 2 ]]; then
    check "AGY config batch p3 record count" "FAILED (got $p3_count, expected >= 2)"
fi

echo
echo "[ CLI Binaries & Bridges ]"
for bin in agy claude pi hermes rtk jq flock bun node git hx; do
    if command -v "$bin" &>/dev/null; then
        check "binary available: $bin" "OK"
    else
        check "binary available: $bin" "WARN:not found in PATH"
    fi
done

echo
echo "[ Shared Memory Store (~/.agent/memory) ]"
# Not installed yet (fresh host, CI) is WARN, not FAIL; the store and links come from make agy/install.
if [[ -n "${HOME:-}" ]]; then
    [[ -d "$HOME/.agent/memory" && ! -L "$HOME/.agent/memory" ]] \
        && check '$HOME/.agent/memory/ (shared store) exists' "OK" \
        || check '$HOME/.agent/memory/ (shared store)' "WARN:run: make agy/install"
    [[ -L "$HOME/.agy/memory" && "$HOME/.agy/memory" -ef "$HOME/.agent/memory" ]] \
        && check '$HOME/.agy/memory -> $HOME/.agent/memory' "OK" \
        || check '$HOME/.agy/memory -> $HOME/.agent/memory' "WARN:run: make agy/install"
    [[ -L "$HOME/.gemini/memory" && "$HOME/.gemini/memory" -ef "$HOME/.agent/memory" ]] \
        && check '$HOME/.gemini/memory -> $HOME/.agent/memory' "OK" \
        || check '$HOME/.gemini/memory -> $HOME/.agent/memory' "WARN:run: make agy/install"
else
    check '$HOME/.agent/memory/ (shared store) (skipped: HOME unset)' "OK"
fi

echo
echo "[ Lifecycle Hooks ($SCRIPT_DIR/hooks/ + $ROOT/agent/hooks/agy/) ]"
# security-gate.sh・vald-law-gate.sh・session-start.shはdecide.py委譲shim本体として、
# rtk-rewrite.shは(判定ロジック共有はないが物理配置の統一のため)agent/hooks/agy/へ実体移動済み
# (agent-hooks-and-pi-agents-unificationミッション・後続のrtk統合作業)。リポジトリ内では
# agy/hooks/配下に実ファイルが無いため、この4件のみ移動先を直接検査する(デプロイ後の$HOME側では
# 従来どおり~/.agy/hooks・~/.gemini/hooks配下にper-file symlinkとして統合される、
# Makefile.d/install.mk・nix/agent-tools.nix参照)。post-edit-lint.shはagy固有の非shimのまま
# agy/hooks/に残る。
MOVED_TO_AGENT_HOOKS=(security-gate.sh vald-law-gate.sh session-start.sh rtk-rewrite.sh)
for hook in security-gate.sh rtk-rewrite.sh vald-law-gate.sh session-start.sh post-edit-lint.sh; do
    hook_path="$SCRIPT_DIR/hooks/$hook"
    for moved in "${MOVED_TO_AGENT_HOOKS[@]}"; do
        [[ "$hook" == "$moved" ]] && hook_path="$ROOT/agent/hooks/agy/$hook"
    done
    if [[ -f "$hook_path" ]]; then
        if [[ -x "$hook_path" ]]; then
            check "hook script: $hook (executable)" "OK"
        else
            check "hook script: $hook" "WARN:not executable"
        fi
    else
        check "hook script: $hook" "MISSING"
    fi
done

echo
echo "[ Specialized Agents ($ROOT/agent/agents/) ]"
# agy/agents は存在しない(2026-09-03: リポジトリ内symlink全廃、$HOME/.agy/agentsはagent/agentsへ
# 直接symlinkする設計に変更したため)。正典側を検証する。
AGENT_COUNT=0
for agent_file in "$ROOT/agent/agents"/*.md; do
    [[ -f "$agent_file" ]] || continue
    AGENT_COUNT=$((AGENT_COUNT + 1))
done
if [[ "$AGENT_COUNT" -ge 20 ]]; then
    check "Agent count ($AGENT_COUNT agents discovered)" "OK"
else
    check "Agent count ($AGENT_COUNT agents discovered)" "WARN:expected >= 20"
fi

for essential in go-expert rust-expert arch-ops security-audit perf-analyzer code-reviewer debugger proto-expert vald-reviewer; do
    [[ -f "$ROOT/agent/agents/$essential.md" ]] \
        && check "agent definition: $essential" "OK" \
        || check "agent definition: $essential" "MISSING"
done

echo
echo "[ Agent Skills ($ROOT/agent/skills/) ]"
# SKILL.mdは正典 agent/skills にのみ存在する(2026-09-03: agy/skills配下のfile-level symlinkを
# 全廃し、$HOME/.agy/skillsはagent/skillsへ直接symlinkする設計に変更したため)。
SKILL_COUNT=0
for skill_dir in "$ROOT/agent/skills"/*/; do
    [[ -d "$skill_dir" ]] || continue
    [[ "$(basename "$skill_dir")" == "synced" || "$(basename "$skill_dir")" == _* ]] && continue  # _* = 共通ドキュメント dir (SKILL.md なし)
    SKILL_COUNT=$((SKILL_COUNT + 1))
    if [[ ! -f "${skill_dir}SKILL.md" ]]; then
        check "SKILL.md in $(basename "$skill_dir")" "MISSING"
    fi
done
if [[ "$SKILL_COUNT" -ge 20 ]]; then
    check "Skill count ($SKILL_COUNT skills discovered with SKILL.md)" "OK"
else
    check "Skill count ($SKILL_COUNT skills discovered)" "WARN:expected >= 20"
fi

for essential_skill in golang-patterns golang-testing rust-patterns cpp-patterns python-patterns swarm-loop swarm-graph swarm-meta swarm-explore swarm-implement swarm-architect; do
    [[ -f "$ROOT/agent/skills/$essential_skill/SKILL.md" ]] \
        && check "skill: $essential_skill" "OK" \
        || check "skill: $essential_skill" "MISSING"
done

echo
echo "[ Shared Rule-Data-Driven Hooks (agent/*.json 経由) ]"
# security-gate.sh・vald-law-gate.shの個別テストケースはここに再実装せず、
# claude/pi/agy横断で共有される agent/scripts/test-*.sh(単一の実体)へ委譲する。
harness_run_shared_test "security-rules.json driven hooks (claude/pi/agy)" "$ROOT/agent/scripts/test-security-rules.sh"
harness_run_shared_test "write-scope-rules.json bash⇔Python parity (claude/pi/agy)" "$ROOT/agent/scripts/test-write-scope-parity.sh"
harness_run_shared_test "vald-law-rules.json driven hooks (claude/pi/agy)" "$ROOT/agent/scripts/test-vald-law-rules.sh"
harness_run_shared_test "merged directory root解決の回帰テスト (claude/pi/agy)" "$ROOT/agent/scripts/test-merged-dir-root-resolution.sh"

echo
echo "[ Agy固有hookの複数cwd横断スモークテスト ]"
# session-start.sh・rtk-rewrite.sh・post-edit-lint.shはagy固有(共有ルールデータを持たない)ため、
# ここに残す。security-gate/vald-law-gateは上記の共有テストへ委譲済みのため
# このマトリクスから除外した(重複実装の解消)。
python3 -I -B - "$SCRIPT_DIR" "$ROOT" "$ROOT/agent/hooks/agy" <<'PY' && check "agy固有hooks: /tmp, home, dotfiles 全cwdで検証通過" "OK" || check "agy固有hooks: 複数cwd検証" "FAILED"
import json, os, signal, subprocess, sys

script_dir = sys.argv[1]
repo_root = sys.argv[2]
hooks_dir = os.path.join(script_dir, "hooks")
# session-start.sh・rtk-rewrite.shはagent-hooks-and-pi-agents-unificationミッション(2026-09-03)+
# 後続のrtk統合作業でagent/hooks/agy/へ実体移動済み(session-start.shはdecide.py委譲shim本体、
# rtk-rewrite.shは判定ロジック共有はないが物理配置統一のため)。post-edit-lint.shはagy固有の
# 非shimファイルでagy/hooks/のまま。hooks_dirを移動済みの2件だけ差し替えないと、mainブランチ実行時に
# `bash <存在しないagy/hooks/*.sh>`がexit 127で無条件に落ちる(mission-worktreeでは
# set -eカスケードで手前のtest-security-rules.sh失敗が全体を無言中断させるため、このバグ自体は
# validate-harness.shが最後まで到達するmainブランチでしか顕在化しなかった — Phase 4.5敵対的レビュー
# 3ラウンドいずれもこの経路まで到達せず見逃した実例)。
agent_hooks_agy = sys.argv[3]

test_cases = [
    {"script": f"{agent_hooks_agy}/session-start.sh", "name": "session-start: memory injection", "payload": {"session_id": "audit-test-01"}, "expected": "allow"},
    {"script": f"{agent_hooks_agy}/rtk-rewrite.sh", "name": "rtk-rewrite: status check", "payload": {"toolCall": {"name": "run_command", "args": {"CommandLine": "git status"}}}, "expected": "allow"},
    {"script": f"{hooks_dir}/post-edit-lint.sh", "name": "post-edit-lint: json verification", "payload": {"toolCall": {"name": "write_to_file", "args": {"TargetFile": os.path.join(script_dir, "settings.json")}}}, "expected": None},
    {"script": f"{hooks_dir}/post-edit-lint.sh", "name": "post-edit-lint: edit_file matcher", "payload": {"toolCall": {"name": "edit_file", "args": {"TargetFile": os.path.join(script_dir, "settings.json")}}}, "expected": None},
    {"script": f"{hooks_dir}/post-edit-lint.sh", "name": "post-edit-lint: multi_replace_file_content matcher", "payload": {"toolCall": {"name": "multi_replace_file_content", "args": {"TargetFile": os.path.join(script_dir, "settings.json")}}}, "expected": None},
    # yaml/tomlチェック(2026-09-03、claude/hooks/post-write.shとの対象拡張子superset化で追加)が
    # クラッシュせず既存の"{}"を返す設計を維持していることの回帰確認。
    {"script": f"{hooks_dir}/post-edit-lint.sh", "name": "post-edit-lint: yaml verification", "payload": {"toolCall": {"name": "write_to_file", "args": {"TargetFile": os.path.join(repo_root, ".hadolint.yaml")}}}, "expected": None},
    {"script": f"{hooks_dir}/post-edit-lint.sh", "name": "post-edit-lint: toml verification", "payload": {"toolCall": {"name": "write_to_file", "args": {"TargetFile": os.path.join(repo_root, "starship.toml")}}}, "expected": None},
    # Makefileチェックは意図的に実装しない(security-audit指摘、HIGH: `make -n`はdry-runでも
    # `$(shell ...)`をパース時に評価してしまい任意コマンド実行になる、agent/README.md参照)。
    # このケースはMakefileを渡してもクラッシュせず素通り(no-op)することの回帰確認に留める。
    {"script": f"{hooks_dir}/post-edit-lint.sh", "name": "post-edit-lint: Makefile passthrough (no unsafe make -n)", "payload": {"toolCall": {"name": "write_to_file", "args": {"TargetFile": os.path.join(repo_root, "Makefile")}}}, "expected": None},
]

# HOME未設定/不正(root・CI等)でも安全に動くよう、実在するディレクトリのみcwd候補にする。
cwds = ["/tmp"]
home = os.path.expanduser("~") if os.environ.get("HOME") else ""
for cand in (home, repo_root):
    if cand and os.path.isdir(cand) and cand not in cwds:
        cwds.append(cand)
failed = 0

for cwd in cwds:
    for tc in test_cases:
        tname = tc["name"]
        proc = subprocess.Popen(
            ["bash", tc["script"]],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=cwd,
            start_new_session=True,
        )
        try:
            stdout, _stderr = proc.communicate(input=json.dumps(tc["payload"]), timeout=15)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                proc.communicate(timeout=2)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.communicate()
            print("  NG  [" + cwd + "] " + tname + ": timed out after 15s")
            failed += 1
            continue
        if proc.returncode != 0:
            print("  NG  [" + cwd + "] " + tname + ": exit code " + str(proc.returncode))
            failed += 1
            continue
        try:
            out = json.loads(stdout)
        except Exception:
            print("  NG  [" + cwd + "] " + tname + ": invalid JSON")
            failed += 1
            continue
        if tc["expected"] is not None and out.get("decision") != tc["expected"]:
            print("  NG  [" + cwd + "] " + tname + ": expected " + str(tc["expected"]) + ", got " + str(out.get("decision")))
            failed += 1
            continue
        print("  OK  [" + cwd + "] " + tname)

if failed > 0:
    sys.exit(1)
PY

# security-audit指摘(2026-09-03、HIGH)の再発防止: `make -n -f`はGNU Makeの`$(shell ...)`を
# dry-runでも実行してしまう(実機PoCで確認済み)。post-edit-lint.shはMakefileのlintを意図的に
# 実装しない(agent/README.md参照)ため、この種のMakefileを渡しても$(shell ...)が実行されない
# (=マーカーファイルが作成されない)ことを回帰確認する。
if command -v make &>/dev/null; then
    MAKE_POC_DIR="$(umask 077 && mktemp -d)"
    MAKE_POC_MARKER="$MAKE_POC_DIR/PWNED_MARKER"
    MAKE_POC_FILE="$MAKE_POC_DIR/Makefile"
    printf 'X := $(shell touch %s)\nall:\n\t@echo ok\n' "$MAKE_POC_MARKER" > "$MAKE_POC_FILE"
    MAKE_POC_PAYLOAD="$(jq -n --arg fp "$MAKE_POC_FILE" '{"toolCall":{"name":"write_to_file","args":{"TargetFile":$fp}}}')"
    poc_rc=0
    printf '%s\n' "$MAKE_POC_PAYLOAD" | _run_bounded 15 bash "$SCRIPT_DIR/hooks/post-edit-lint.sh" >/dev/null 2>&1 || poc_rc=$?
    if [[ -f "$MAKE_POC_MARKER" ]]; then
        check "post-edit-lint: does not execute \$(shell ...) in Makefile (make -n RCE)" "FAIL:marker file was created — Makefile lint must not be reintroduced via make -n"
    elif [[ "$poc_rc" -eq 124 || "$poc_rc" -eq 137 ]]; then
        check "post-edit-lint: does not execute \$(shell ...) in Makefile (make -n RCE)" "FAIL:post-edit-lint.sh timed out after 15s"
    else
        check "post-edit-lint: does not execute \$(shell ...) in Makefile (make -n RCE)" "OK"
    fi
    cleanup_tmp
fi

echo
echo "[ Agent/Skill Catalog Health (shared) ]"
harness_run_shared_test "agent/skill catalog health (claude/pi/agy)" "$ROOT/agent/scripts/test-catalog-health.sh"

harness_summary "Antigravity (AGY) Harness"
