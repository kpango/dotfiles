#!/usr/bin/env bash
# agent/vald-law-rules.json を実際に消費する実装(agent/hooks/claude/vald-law-gate.sh・
# agent/hooks/agy/vald-law-gate.sh・agent/hooks/pi/security-gate.ts のVald Lawセクション)を
# 横断的に検証する統合テスト。
#
# usage: agent/scripts/test-vald-law-rules.sh
# exit: 0 = 全テストPASS, 1 = 1件以上FAIL
set -uo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CLAUDE_GATE="$ROOT/agent/hooks/claude/vald-law-gate.sh"
AGY_HOOK="$ROOT/agent/hooks/agy/vald-law-gate.sh"
PI_EXT="$ROOT/agent/hooks/pi/security-gate.ts"

# Synthetic vdaas/{vald,qbg} workspace under mktemp -d so tests are 100% deterministic
# in clean CI/containers with ZERO [SKIP] on missing host directories.
WORK="$(mktemp -d)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

VALD_CWD="$WORK/vdaas/vald"
QBG_CWD="$WORK/vdaas/qbg"
mkdir -p "$VALD_CWD/internal" "$QBG_CWD"

# Symlink fixtures for Law 1 (real .pb.go, dangling .pb.go, and benign .go)
touch "$VALD_CWD/internal/svc.pb.go" "$VALD_CWD/internal/normal.go"
ln -s "$VALD_CWD/internal/svc.pb.go" "$VALD_CWD/internal/alias_pb.go"
ln -s "$VALD_CWD/internal/future.pb.go" "$VALD_CWD/internal/dangling_pb.go"
ln -s "$VALD_CWD/internal/normal.go" "$VALD_CWD/internal/safe_link.go"

total_fail=0
section() { echo; echo "=== $1 ==="; }

check_exit2() {
    local desc="$1" out="$2" ec="$3" expect_block="$4" # true|false
    local got expected
    if [[ "$ec" -eq 2 ]]; then got="block"; else got="allow"; fi
    if [[ "$expect_block" == "true" ]]; then expected="block"; else expected="allow"; fi
    if [[ "$got" == "$expected" ]]; then
        echo "[OK] $desc"
    else
        echo "[FAIL] $desc : expected=$expected got=$got out=$out"
        total_fail=$((total_fail + 1))
    fi
}

check345() {
    local desc="$1" tool_json="$2" expect_ask="$3"
    local out got expected
    out="$(printf '%s' "$tool_json" | "$CLAUDE_GATE" 2>&1)"
    if echo "$out" | jq -e '.hookSpecificOutput.permissionDecision=="ask"' >/dev/null 2>&1; then
        got="ask"
    else
        got="allow"
    fi
    if [[ "$expect_ask" == "true" ]]; then expected="ask"; else expected="allow"; fi
    if [[ "$got" == "$expected" ]]; then
        echo "[OK] $desc"
    else
        echo "[FAIL] $desc : expected=$expected got=$got out=$out"
        total_fail=$((total_fail + 1))
    fi
}

agy_check() { # <desc> <payload> <expected: deny|allow> [cwd]
    local desc="$1" payload="$2" expected="$3" cwd="${4:-.}" out got
    out="$(cd "$cwd" && printf '%s' "$payload" | "$AGY_HOOK" 2>&1)"
    got="$(echo "$out" | jq -r '.decision' 2>/dev/null || echo ERROR)"
    if [[ "$got" == "deny" ]]; then got="deny"; else got="allow"; fi
    if [[ "$got" == "$expected" ]]; then
        echo "[OK] $desc"
    else
        echo "[FAIL] $desc : expected=$expected got=$got out=$out"
        total_fail=$((total_fail + 1))
    fi
}

# ------------------------------------------------------------------
# agent/hooks/claude/vald-law-gate.sh (Law1, PreToolUse:Write|Edit, block/allow)
# ------------------------------------------------------------------
section "agent/hooks/claude/vald-law-gate.sh (Law1: all 4 suffixes + symlinks + controls)"
claude_law1() {
    local desc="$1" fp="$2" expect_block="$3" out ec
    out="$(jq -n --arg fp "$fp" '{"tool_name":"Write","tool_input":{"file_path":$fp}}' | "$CLAUDE_GATE" 2>&1)"; ec=$?
    check_exit2 "$desc" "$out" "$ec" "$expect_block"
}
claude_law1 "Law1: write to .pb.go" "$VALD_CWD/internal/foo.pb.go" true
claude_law1 "Law1: write to _vtproto.pb.go" "$VALD_CWD/internal/foo_vtproto.pb.go" true
claude_law1 "Law1: write to _grpc.pb.go" "$VALD_CWD/internal/foo_grpc.pb.go" true
claude_law1 "Law1: write to .pb.gw.go" "$VALD_CWD/internal/foo.pb.gw.go" true
claude_law1 "Law1: symlink to .pb.go (bypass fix)" "$VALD_CWD/internal/alias_pb.go" true
claude_law1 "Law1: dangling symlink to .pb.go (bypass fix)" "$VALD_CWD/internal/dangling_pb.go" true
claude_law1 "Law1: write to normal .go (control)" "$VALD_CWD/internal/foo.go" false
claude_law1 "Law1: write to foo_pb.go (control)" "$VALD_CWD/internal/foo_pb.go" false
claude_law1 "Law1: write to doc.pb.go.md (control)" "$VALD_CWD/internal/doc.pb.go.md" false
claude_law1 "Law1: write to foo.pb.go.bak (control)" "$VALD_CWD/internal/foo.pb.go.bak" false
claude_law1 "Law1: symlink to normal .go (control)" "$VALD_CWD/internal/safe_link.go" false

# ------------------------------------------------------------------
# agent/hooks/claude/vald-law-gate.sh (Law2, PreToolUse:Bash, block/allow)
# ------------------------------------------------------------------
section "agent/hooks/claude/vald-law-gate.sh (Law2: all 4 families + bypasses + controls)"
claude_law2() {
    local desc="$1" cmd="$2" cwd="$3" expect_block="$4" out ec
    out="$(cd "$cwd" && jq -n --arg c "$cmd" '{"tool_name":"Bash","tool_input":{"command":$c}}' | "$CLAUDE_GATE" 2>&1)"; ec=$?
    check_exit2 "$desc" "$out" "$ec" "$expect_block"
}
claude_law2 "Law2: go build in vald cwd" "go build ./..." "$VALD_CWD" true
claude_law2 "Law2: go test in vald cwd" "go test ./..." "$VALD_CWD" true
claude_law2 "Law2: go run in vald cwd" "go run ./cmd/main.go" "$VALD_CWD" true
claude_law2 "Law2: go install in vald cwd" "go install ./..." "$VALD_CWD" true
claude_law2 "Law2: cargo build" "cargo build" "$VALD_CWD" true
claude_law2 "Law2: cargo test" "cargo test" "$VALD_CWD" true
claude_law2 "Law2: cargo run" "cargo run" "$VALD_CWD" true
claude_law2 "Law2: cargo install" "cargo install foo" "$VALD_CWD" true
claude_law2 "Law2: cargo +nightly build (toolchain prefix fix)" "cargo +nightly build" "$VALD_CWD" true
claude_law2 "Law2: kubectl apply" "kubectl apply -f deploy.yaml" "$VALD_CWD" true
claude_law2 "Law2: kubectl --context prod apply (global flag fix)" "kubectl --context prod apply -f deploy.yaml" "$VALD_CWD" true
claude_law2 "Law2: helm install" "helm install vald ./charts/vald" "$VALD_CWD" true
claude_law2 "Law2: helm upgrade" "helm upgrade vald ./charts/vald" "$VALD_CWD" true
claude_law2 "Law2: helm uninstall" "helm uninstall vald" "$VALD_CWD" true
claude_law2 "Law2: helm delete" "helm delete vald" "$VALD_CWD" true
# Lane B bypass fixes: /usr/bin/go, env, CGO_ENABLED=0, ;, \n, -C
claude_law2 "Law2: /usr/bin/go build (abs binary bypass fix)" "/usr/bin/go build ./..." "$VALD_CWD" true
claude_law2 "Law2: env go build (env wrapper bypass fix)" "env go build ./..." "$VALD_CWD" true
claude_law2 "Law2: CGO_ENABLED=0 go build (var assign bypass fix)" "CGO_ENABLED=0 go build ./..." "$VALD_CWD" true
claude_law2 "Law2: echo ok; go build (semicolon separator fix)" "echo ok; go build ./..." "$VALD_CWD" true
claude_law2 "Law2: newline-separated go build (newline fix)" $'echo ok\ngo build ./...' "$VALD_CWD" true
claude_law2 "Law2: go -C <dir> build (-C flag fix)" "go -C $VALD_CWD build ./..." "$VALD_CWD" true
# このhookはvaldのproject-scoped .claude/settings.jsonでのみ配線されるためcwd非依存で発火する設計
claude_law2 "Law2: go build (fires unconditionally once wired, cwd-independent by design)" "go build ./..." "$ROOT" true
claude_law2 "Law2: compound cd+go-build" "cd $VALD_CWD && go build ./..." "$ROOT" true
# Benign negative controls
claude_law2 "Law2: make build (control)" "make build" "$VALD_CWD" false
claude_law2 "Law2: make test (control)" "make test" "$VALD_CWD" false
claude_law2 "Law2: go fmt ./... (control)" "go fmt ./..." "$VALD_CWD" false
claude_law2 "Law2: go version (control)" "go version" "$VALD_CWD" false
claude_law2 "Law2: kubectl get pods (control)" "kubectl get pods" "$VALD_CWD" false
claude_law2 "Law2: helm list (control)" "helm list" "$VALD_CWD" false

# ------------------------------------------------------------------
# agent/hooks/claude/vald-law-gate.sh (Law3/4/5, PreToolUse:Write|Edit|MultiEdit|NotebookEdit, ask/allow)
# ------------------------------------------------------------------
section "agent/hooks/claude/vald-law-gate.sh (Law3/4/5)"
check345 "Law3: panic() via Write content" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c 'func f() { panic("bad") }' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" true
check345 "Law3: log.Fatal() via Write" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c 'func f() { log.Fatal("bad") }' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" true
check345 "Law3: log.Fatalf() via Write" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c 'func f(e error) { log.Fatalf("%v", e) }' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" true
check345 "Law3: log.Fatalln() via Write" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c 'func f() { log.Fatalln("bad") }' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" true
check345 "Law3: u := \"a//b\"; panic(u) (string // comment-strip bypass fix)" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c 'func f() { u := "a//b"; panic(u) }' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" true
check345 "Law3: panic /* */ (1) (block comment bypass fix)" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c 'func f() { panic /* comment */ (1) }' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" true
check345 "Law4: discarded error via Edit new_string" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg old x --arg new '_ = doSomething()' '{"tool_name":"Edit","tool_input":{"file_path":$fp,"old_string":$old,"new_string":$new}}')" true
check345 "Law4: inline defer func(){ _ = f.Close() }() (bypass fix)" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c 'func f() { defer func(){ _ = f.Close() }() }' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" true
check345 "Law5: stdlib import \"log\"" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c $'import (\n\t"log"\n)' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" true
check345 "Law5: stdlib import \"errors\"" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c $'import (\n\t"errors"\n)' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" true
check345 "Law5: aliased stdlib import stdlog \"log\"" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c $'import (\n\tstdlog "log"\n)' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" true
check345 "Law5: dot stdlib import . \"errors\"" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c $'import (\n\t. "errors"\n)' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" true
check345 "Law5: single-line import \"sync\"" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c 'import "sync"' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" true
check345 "Law5: single-line aliased import stdstr \"strings\"" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c 'import stdstr "strings"' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" true
check345 "Law3: panic() via MultiEdit edits[].new_string" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg new 'func f() { panic("bad") }' '{"tool_name":"MultiEdit","tool_input":{"file_path":$fp,"edits":[{"old_string":"a","new_string":$new}]}}')" true
check345 "Law3: panic() via NotebookEdit new_source" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg src 'func f() { panic("bad") }' '{"tool_name":"NotebookEdit","tool_input":{"notebook_path":$fp,"new_source":$src}}')" true
# Benign negative controls
check345 "clean content (control)" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c 'func f() error { return nil }' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" false
check345 "line-commented panic() allowed (control)" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c '// panic("commented")' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" false
check345 "block-commented log.Fatal() allowed (control)" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c '/* log.Fatal("commented") */' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" false
check345 "line-commented _ = err allowed (control)" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c '// _ = err' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" false
check345 "_test.go excluded (control)" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo_test.go" --arg c 'func f() { panic("bad") }' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" false
check345 "non-.go file excluded (control)" \
    "$(jq -n --arg fp "$VALD_CWD/README.md" --arg c 'func f() { panic("bad") }' '{"tool_name":"Write","tool_input":{"file_path":$fp,"content":$c}}')" false

# Claude vald-law-gate shim-level malformed JSON fail-closed checks
for shim_case in "malformed:{broken" 'dup:{"tool_name":"Bash","tool_input":{"command":"ls"},"tool_input":{"command":"go build"}}'; do
    lbl="${shim_case%%:*}"
    pay="${shim_case#*:}"
    out="$(printf '%s' "$pay" | "$CLAUDE_GATE" 2>&1)"; ec=$?
    check_exit2 "claude vald shim fail-closed ($lbl)" "$out" "$ec" true
done

# ------------------------------------------------------------------
# agent/hooks/agy/vald-law-gate.sh (Law1/2/3-5, toolCall schema, deny/allow)
# ------------------------------------------------------------------
section "agent/hooks/agy/vald-law-gate.sh"
agy_check "Law1: write to .pb.go" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.pb.go" '{"toolCall":{"name":"write_to_file","args":{"file_path":$fp,"code_content":"x"}}}')" deny
agy_check "Law1: write to _vtproto.pb.go" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo_vtproto.pb.go" '{"toolCall":{"name":"write_to_file","args":{"file_path":$fp,"code_content":"x"}}}')" deny
agy_check "Law1: write to _grpc.pb.go" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo_grpc.pb.go" '{"toolCall":{"name":"write_to_file","args":{"file_path":$fp,"code_content":"x"}}}')" deny
agy_check "Law1: write to .pb.gw.go" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo.pb.gw.go" '{"toolCall":{"name":"write_to_file","args":{"file_path":$fp,"code_content":"x"}}}')" deny
agy_check "Law1: symlink to .pb.go" \
    "$(jq -n --arg fp "$VALD_CWD/internal/alias_pb.go" '{"toolCall":{"name":"write_to_file","args":{"TargetFile":$fp,"CodeContent":"x"}}}')" deny
agy_check "Law1: dangling symlink to .pb.go" \
    "$(jq -n --arg fp "$VALD_CWD/internal/dangling_pb.go" '{"toolCall":{"name":"write_to_file","args":{"TargetFile":$fp,"CodeContent":"x"}}}')" deny
agy_check "Law1: foo_pb.go allowed (control)" \
    "$(jq -n --arg fp "$VALD_CWD/internal/foo_pb.go" '{"toolCall":{"name":"write_to_file","args":{"TargetFile":$fp,"CodeContent":"package p"}}}')" allow

agy_check "Law2: go test in vald workspace" \
    "$(jq -n --arg ws "$VALD_CWD" '{"toolCall":{"name":"run_command","args":{"command":"go test ./..."}},"workspacePaths":[$ws]}')" deny
agy_check "Law2: cargo build in vald workspace" \
    "$(jq -n --arg ws "$VALD_CWD" '{"toolCall":{"name":"run_command","args":{"CommandLine":"cargo build"}},"workspacePaths":[$ws]}')" deny
agy_check "Law2: kubectl apply in vald workspace" \
    "$(jq -n --arg ws "$VALD_CWD" '{"toolCall":{"name":"run_command","args":{"CommandLine":"kubectl apply -f x.yaml"}},"workspacePaths":[$ws]}')" deny
agy_check "Law2: helm upgrade in vald workspace" \
    "$(jq -n --arg ws "$VALD_CWD" '{"toolCall":{"name":"run_command","args":{"CommandLine":"helm upgrade vald ./chart"}},"workspacePaths":[$ws]}')" deny
agy_check "Law2: /usr/bin/go build in vald workspace" \
    "$(jq -n --arg ws "$VALD_CWD" '{"toolCall":{"name":"run_command","args":{"CommandLine":"/usr/bin/go build ./..."}},"workspacePaths":[$ws]}')" deny
agy_check "Law2: CGO_ENABLED=0 env go build in vald workspace" \
    "$(jq -n --arg ws "$VALD_CWD" '{"toolCall":{"name":"run_command","args":{"CommandLine":"CGO_ENABLED=0 env go build ./..."}},"workspacePaths":[$ws]}')" deny
agy_check "Law2: go -C vald build from non-vald workspace" \
    "$(jq -n --arg c "go -C $VALD_CWD build ./..." '{"toolCall":{"name":"run_command","args":{"CommandLine":$c}},"workspacePaths":["/tmp/somewhere-else"]}')" deny "$ROOT"
agy_check "Law2: multi-cd && go build from non-vald workspace" \
    "$(jq -n --arg c "cd /tmp && cd $VALD_CWD && go build ./..." '{"toolCall":{"name":"run_command","args":{"CommandLine":$c}},"workspacePaths":["/tmp/somewhere-else"]}')" deny "$ROOT"
agy_check "Law2: semicolon cd + go build from non-vald workspace" \
    "$(jq -n --arg c "cd /tmp; cd $VALD_CWD; go test ./..." '{"toolCall":{"name":"run_command","args":{"CommandLine":$c}},"workspacePaths":["/tmp/somewhere-else"]}')" deny "$ROOT"
agy_check "Law2: compound cd+go-build from non-vald workspace" \
    "$(jq -n --arg c "cd $VALD_CWD && go build ./..." '{"toolCall":{"name":"run_command","args":{"command":$c}},"workspacePaths":["/tmp/somewhere-else"]}')" deny "$ROOT"
# Relative cd from synthetic $QBG_CWD -> ../vald resolves to $VALD_CWD (zero host dependency!)
agy_check "Law2: relative cd ../vald + go build from synthetic qbg" \
    "$(jq -n --arg ws "$QBG_CWD" '{"toolCall":{"name":"run_command","args":{"command":"cd ../vald && go build ./..."}},"workspacePaths":[$ws]}')" deny "$QBG_CWD"
# Benign controls
agy_check "Law2: go build outside vald (control)" \
    "$(jq -n --arg ws "$ROOT" '{"toolCall":{"name":"run_command","args":{"command":"go build ./..."}},"workspacePaths":[$ws]}')" allow "$ROOT"
agy_check "Law repo precision: 'myvald-test' no longer false-positives (control)" \
    '{"toolCall":{"name":"run_command","args":{"command":"go build ./..."}},"workspacePaths":["/tmp/myvald-test"]}' allow "$ROOT"
agy_check "Law2: make test in vald workspace (control)" \
    "$(jq -n --arg ws "$VALD_CWD" '{"toolCall":{"name":"run_command","args":{"command":"make test"}},"workspacePaths":[$ws]}')" allow

PANIC_PAYLOAD="$(jq -n --arg fp "/x/foo.go" --arg c 'func f() { panic("bad") }' --arg ws "$VALD_CWD" \
    '{"toolCall":{"name":"write_to_file","args":{"TargetFile":$fp,"CodeContent":$c}},"workspacePaths":[$ws]}')"
PANIC_TARGET_ONLY_PAYLOAD="$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c 'func f() { panic("bad") }' \
    '{"toolCall":{"name":"write_to_file","args":{"TargetFile":$fp,"CodeContent":$c}},"workspacePaths":["/tmp/somewhere-else"]}')"
EDIT_PANIC_PAYLOAD="$(jq -n --arg fp "/x/foo.go" --arg c 'func f() { panic("bad") }' --arg ws "$VALD_CWD" \
    '{"toolCall":{"name":"edit_file","args":{"TargetFile":$fp,"CodeContent":$c}},"workspacePaths":[$ws]}')"
CHUNKS_FATAL_PAYLOAD="$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c 'func f() { log.Fatalf("boom") }' --arg ws "$VALD_CWD" \
    '{"toolCall":{"name":"multi_replace_file_content","args":{"TargetFile":$fp,"ReplacementChunks":[{"ReplacementContent":$c}]}},"workspacePaths":[$ws]}')"
CHUNKS_STDLIB_PAYLOAD="$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c 'import "errors"' --arg ws "$VALD_CWD" \
    '{"toolCall":{"name":"multi_replace_file_content","args":{"TargetFile":$fp,"ReplacementChunks":[{"ReplacementContent":$c}]}},"workspacePaths":[$ws]}')"
CHUNKS_COMMENT_CONTROL="$(jq -n --arg fp "$VALD_CWD/internal/foo.go" --arg c '// panic("ignored")' --arg ws "$VALD_CWD" \
    '{"toolCall":{"name":"multi_replace_file_content","args":{"TargetFile":$fp,"ReplacementChunks":[{"ReplacementContent":$c}]}},"workspacePaths":[$ws]}')"

agy_check "Law3: panic() caught via target path even when workspacePaths is non-vald (regression check)" "$PANIC_TARGET_ONLY_PAYLOAD" deny
agy_check "Law3: edit_file covered" "$EDIT_PANIC_PAYLOAD" deny
agy_check "Law3: panic() in vald Go content" "$PANIC_PAYLOAD" deny
agy_check "Law3: log.Fatalf() via AGY ReplacementChunks" "$CHUNKS_FATAL_PAYLOAD" deny
agy_check "Law5: single-line import \"errors\" via AGY ReplacementChunks" "$CHUNKS_STDLIB_PAYLOAD" deny
agy_check "Law3: commented panic() via AGY ReplacementChunks allowed (control)" "$CHUNKS_COMMENT_CONTROL" allow
agy_check "AGY vald shim: malformed JSON -> deny" '{broken' deny
agy_check "AGY vald shim: non-list workspacePaths -> deny" '{"toolCall":{"name":"run_command","args":{"command":"ls"}},"workspacePaths":"bad"}' deny

# ------------------------------------------------------------------
# agent/hooks/pi/security-gate.ts (Law1/2/3-5, bun経由でハンドラを直接起動)
# ------------------------------------------------------------------
section "agent/hooks/pi/security-gate.ts (Vald Law)"
if command -v bun &>/dev/null; then
    PI_TEST_TS="$WORK/pi-vald-law-test.ts"
    cat > "$PI_TEST_TS" <<TSEOF
import securityGate from "$PI_EXT";
type Handler = (event: any, ctx: any) => Promise<any>;
let handler: Handler | null = null;
securityGate({ on(_n: string, fn: Handler) { handler = fn; } } as any);
let fail = 0;
const VALD_CWD = "$VALD_CWD";
const QBG_CWD = "$QBG_CWD";
const NONVALD_CWD = "$ROOT";
async function checkCmd(desc: string, command: string, cwd: string, expected: "block" | "allow") {
  const r = await handler!({ toolName: "bash", input: { command } }, { cwd, hasUI: false });
  const got = r?.block ? "block" : "allow";
  if (got === expected) console.log("[OK] " + desc);
  else { console.log("[FAIL] " + desc + " expected=" + expected + " got=" + got); fail++; }
}
async function checkWrite(desc: string, filePath: string, content: string, cwd: string, expected: "block" | "allow") {
  const r = await handler!({ toolName: "write", input: { path: filePath, content } }, { cwd, hasUI: false });
  const got = r?.block ? "block" : "allow";
  if (got === expected) console.log("[OK] " + desc);
  else { console.log("[FAIL] " + desc + " expected=" + expected + " got=" + got); fail++; }
}
async function main() {
  // Law 1: all 4 suffixes + symlinks + benign controls
  await checkWrite("Law1: write to .pb.go", VALD_CWD + "/internal/foo.pb.go", "x", VALD_CWD, "block");
  await checkWrite("Law1: write to _vtproto.pb.go", VALD_CWD + "/internal/foo_vtproto.pb.go", "x", VALD_CWD, "block");
  await checkWrite("Law1: write to _grpc.pb.go", VALD_CWD + "/internal/foo_grpc.pb.go", "x", VALD_CWD, "block");
  await checkWrite("Law1: write to .pb.gw.go", VALD_CWD + "/internal/foo.pb.gw.go", "x", VALD_CWD, "block");
  await checkWrite("Law1: symlink to .pb.go", VALD_CWD + "/internal/alias_pb.go", "x", VALD_CWD, "block");
  await checkWrite("Law1: dangling symlink to .pb.go", VALD_CWD + "/internal/dangling_pb.go", "x", VALD_CWD, "block");
  await checkWrite("Law1: foo_pb.go allowed (control)", VALD_CWD + "/internal/foo_pb.go", "package p", VALD_CWD, "allow");

  // Law 2: all 4 families + bypass fixes + benign controls
  await checkCmd("Law2: go test in vald cwd", "go test ./...", VALD_CWD, "block");
  await checkCmd("Law2: cargo build in vald cwd", "cargo build", VALD_CWD, "block");
  await checkCmd("Law2: kubectl apply in vald cwd", "kubectl apply -f deploy.yaml", VALD_CWD, "block");
  await checkCmd("Law2: helm install in vald cwd", "helm install vald ./chart", VALD_CWD, "block");
  await checkCmd("Law2: /usr/bin/go build in vald cwd", "/usr/bin/go build ./...", VALD_CWD, "block");
  await checkCmd("Law2: CGO_ENABLED=0 go build in vald cwd", "CGO_ENABLED=0 go build ./...", VALD_CWD, "block");
  await checkCmd("Law2: go -C vald build from non-vald cwd", "go -C " + VALD_CWD + " build ./...", NONVALD_CWD, "block");
  await checkCmd("Law2: compound cd+go-build from non-vald cwd", "cd " + VALD_CWD + " && go build ./...", NONVALD_CWD, "block");
  await checkCmd("Law2: multi-cd+go-build from non-vald cwd", "cd /tmp && cd " + VALD_CWD + " && go build ./...", NONVALD_CWD, "block");
  await checkCmd("Law2: relative cd ../vald from synthetic qbg", "cd ../vald && go build ./...", QBG_CWD, "block");
  await checkCmd("Law2: go build outside vald (control)", "go build ./...", NONVALD_CWD, "allow");
  await checkCmd("Law2: make build in vald cwd (control)", "make build", VALD_CWD, "allow");

  // Law 3/4/5 + comment/test controls
  await checkWrite("Law3: panic() in vald Go write content", VALD_CWD + "/internal/foo.go", 'func f() { panic("bad") }', VALD_CWD, "block");
  await checkWrite("Law3: log.Fatal() in vald Go write content", VALD_CWD + "/internal/foo.go", 'func f() { log.Fatal("bad") }', VALD_CWD, "block");
  await checkWrite("Law3: u := \"a//b\"; panic(u)", VALD_CWD + "/internal/foo.go", 'func f() { u := "a//b"; panic(u) }', VALD_CWD, "block");
  await checkWrite("Law3: panic /* */ (1)", VALD_CWD + "/internal/foo.go", 'func f() { panic /* c */ (1) }', VALD_CWD, "block");
  await checkWrite("Law4: inline defer func(){ _ = f.Close() }()", VALD_CWD + "/internal/foo.go", 'func f() { defer func(){ _ = f.Close() }() }', VALD_CWD, "block");
  await checkWrite("Law5: import \"log\"", VALD_CWD + "/internal/foo.go", 'import "log"', VALD_CWD, "block");
  await checkWrite("Law3: panic() in _test.go excluded (control)", VALD_CWD + "/internal/foo_test.go", 'func f() { panic("bad") }', VALD_CWD, "allow");
  await checkWrite("Law3: commented panic() allowed (control)", VALD_CWD + "/internal/foo.go", '// panic("bad")', VALD_CWD, "allow");

  console.log(fail > 0 ? fail + " FAILURES" : "PI_ALL_PASS");
  process.exit(fail > 0 ? 1 : 0);
}
main();
TSEOF
    bun run "$PI_TEST_TS"
    pi_status=$?
    [[ "$pi_status" -ne 0 ]] && total_fail=$((total_fail + 1))
else
    echo "[SKIP] bun not found, agent/hooks/pi/security-gate.ts のVald Law統合テストをスキップ"
fi

# ------------------------------------------------------------------
# decide.py Vald Law hygiene & strict JSON unit tests (Cycle 46 + Cycle 75)
# ------------------------------------------------------------------
section "decide.py Vald Law hygiene & strict JSON unit tests (Cycle 46 + Cycle 75)"
c46_vald_out="$(python3 -I -B - "$ROOT/agent/scripts/hooks" "$ROOT/agent/vald-law-rules.json" "$VALD_CWD" "$ROOT" <<'PYEOF'
import os, sys, tempfile
sys.path.insert(0, sys.argv[1])
import decide

hooks_dir, vald_file, vald_cwd, nonvald_cwd = sys.argv[1:5]
results = []
def rec(name, ok):
    results.append((name, bool(ok)))

def _l1(fp):
    return decide.dispatch({"family": "vald_law1", "file_path": fp, "vald_rules_file": vald_file}).get("decision")

def _l2(cmd, cwd=vald_cwd, scope_mode="cwd_and_resolved_path"):
    return decide.dispatch({
        "family": "vald_law2", "command": cmd, "cwd": cwd,
        "vald_rules_file": vald_file, "scope_mode": scope_mode,
    }).get("decision")

def _l345(fp, content, cwd=vald_cwd, scope_mode="cwd_and_resolved_path"):
    return decide.dispatch({
        "family": "vald_law345", "file_path": fp, "content": content, "cwd": cwd,
        "vald_rules_file": vald_file, "scope_mode": scope_mode,
    }).get("decision")

# Law 1: NUL / BiDi / TAG fail-closed on file_path; CJK IVS & normal .go allowed
rec("vald-law1-blocks-nul", _l1("/x/foo\x00.go") == "block")
rec("vald-law1-blocks-bidi-override", _l1("/x/foo\u202e.go") == "block")
rec("vald-law1-blocks-bidi-isolate", _l1("/x/foo\u2066.go") == "block")
rec("vald-law1-blocks-unicode-tag", _l1("/x/foo\U000e0041.go") == "block")
rec("vald-law1-allows-normal-go", _l1("/x/foo.go") == "allow")
rec("vald-law1-allows-cjk-ivs", _l1("/x/\u845b\U000e0100.go") == "allow")

# Law 2: NUL / BiDi / TAG fail-closed + invisible-stripped dual check + cwd hygiene
rec("vald-law2-blocks-nul", _l2("echo ok\x00x") == "block")
rec("vald-law2-blocks-bidi-override", _l2("echo \u202eok") == "block")
rec("vald-law2-blocks-bidi-isolate", _l2("echo \u2066ok") == "block")
rec("vald-law2-blocks-unicode-tag", _l2("echo ok\U000e0061") == "block")
rec("vald-law2-blocks-cwd-bidi", _l2("ls", cwd="/tmp/a\u202eb") == "block")
rec("vald-law2-blocks-cwd-nul", _l2("ls", cwd="/tmp/a\x00b") == "block")
rec("vald-law2-blocks-non-str-cwd", _l2("ls", cwd=123) == "block")
rec("vald-law2-blocks-zwsp-go-build", _l2("go\u200b build ./...") == "block")
rec("vald-law2-blocks-shy-go-test", _l2("go\u00ad test ./...") == "block")
rec("vald-law2-blocks-fullwidth-go-build", _l2("\uff47\uff4f build ./...") == "block")
rec("vald-law2-allows-zwsp-go-build-outside-vald", _l2("go\u200b build ./...", cwd=nonvald_cwd) == "allow")
rec("vald-law2-allows-zwj-emoji", _l2('git commit -m "family \U0001F468\u200D\U0001F469\u200D\U0001F467 emoji"') == "allow")
rec("vald-law2-allows-heredoc-crlf-tab", _l2("cat <<'EOF'\r\n\thello\nEOF") == "allow")

# Law 3/4/5: BiDi / NUL / TAG hygiene on file_path, cwd, and Vald .go content (Cycle 75 F-07)
rec("vald-law345-blocks-fp-nul", _l345(f"{vald_cwd}/a\x00.go", "package a") == "block")
rec("vald-law345-blocks-fp-bidi", _l345(f"{vald_cwd}/a\u202e.go", "package a") == "block")
rec("vald-law345-blocks-fp-tag", _l345(f"{vald_cwd}/a\U000e0041.go", "package a") == "block")
rec("vald-law345-blocks-cwd-bidi", _l345(f"{vald_cwd}/a.go", "package a", cwd="/tmp/a\u202eb") == "block")
rec("vald-law345-blocks-vald-go-content-bidi", _l345(f"{vald_cwd}/a.go", 'func f() { /* \u202e */ return }') == "block")
rec("vald-law345-blocks-vald-go-content-nul", _l345(f"{vald_cwd}/a.go", "package a\x00") == "block")
rec("vald-law345-blocks-vald-go-content-tag", _l345(f"{vald_cwd}/a.go", "package a\U000e0041") == "block")
rec("vald-law345-allows-clean-vald-go", _l345(f"{vald_cwd}/a.go", "package a\nfunc f() error { return nil }\n") == "allow")
rec("vald-law345-allows-nonvald-go-content-bidi", _l345(f"{nonvald_cwd}/a.go", 'func f() { /* \u202e */ }', cwd=nonvald_cwd) == "allow")
rec("vald-law345-non-str-content-blocks-no-crash", _l345(f"{vald_cwd}/a.go", 123) == "block")

# Strict JSON rejection on malformed vald_rules_file (duplicate keys / NaN / list JSON)
with tempfile.TemporaryDirectory() as td:
    def _w(name, text):
        p = os.path.join(td, name)
        with open(p, "w", encoding="utf-8") as f:
            f.write(text)
        return p
    p_dup = _w("dup.json", '{"law1_message":"a","law1_message":"b"}')
    p_nan = _w("nan.json", '{"x":NaN}')
    p_lst = _w("lst.json", "[1,2,3]")
    rec("vald-law1-dup-keys-invalid", decide.dispatch({"family": "vald_law1", "file_path": "/x/a.pb.go", "vald_rules_file": p_dup}).get("decision") == "allow")
    rec("vald-law2-nan-rules-invalid", decide.dispatch({"family": "vald_law2", "command": "go build", "cwd": vald_cwd, "vald_rules_file": p_nan, "scope_mode": "none"}).get("decision") == "allow")
    rec("vald-law345-list-rules-no-crash", decide.dispatch({"family": "vald_law345", "file_path": "/x/a.go", "content": 'panic("x")', "vald_rules_file": p_lst, "scope_mode": "none"}).get("decision") == "allow")

for name, ok in results:
    print(f"{name}: {ok}")
PYEOF
)"
while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    if [[ "$line" == *": True" ]]; then
        echo "[OK] c46: ${line%: True}"
    else
        echo "[FAIL] c46: $line"
        total_fail=$((total_fail + 1))
    fi
done <<< "$c46_vald_out"

echo
echo "---"
if [[ "$total_fail" -gt 0 ]]; then
    echo "test-vald-law-rules: $total_fail 件のFAILあり"
    exit 1
fi
echo "test-vald-law-rules: 全テストPASS"
exit 0
