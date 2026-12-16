#!/usr/bin/env bash
# Regression tests for sync-verify.sh の SYNC_VERIFY_LIVE_ROOT (T4b)。
# 様式: test-merged-dir-root-resolution.sh 準拠 (mktemp -d 隔離 / section() / [OK]・[FAIL] /
# total_fail 集計 / trap による後片付け)。実際の $HOME・リポジトリには一切触れない —
# 使い捨てのfake HOMEと使い捨てのgit repo(+linked worktree)を都度組み立てて検証する。
#
# 背景: sync-verify.sh は live symlink 照合の基準を、従来は常にスクリプト自身の root (自分が
# 置かれているチェックアウト) から取っていた。linked worktree 内で実行すると、$HOME 側の実配線は
# make install を実行した「メイン」を指すため、live 照合だけ偽陽性になる。git情報からメインを
# 自動推定するロジックは不採用(人間の判断)なので、SYNC_VERIFY_LIVE_ROOT で明示指定できるように
# した。本テストはその挙動(未設定時の互換動作・NOTE の出し分け・明示指定時の基準切り替え・
# 存在しないパス指定時のエラー・リポジトリ内容チェックの非依存性)を検証する。
set -euo pipefail

# 呼び出し元(このテストを起動したシェル)の GIT_* / SYNC_VERIFY_* 環境変数が、本テストが組み立てる
# 使い捨て git repo や sync-verify.sh 実行に漏れ込まないようにする。
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY \
  GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT \
  GIT_CONFIG_SYSTEM SYNC_VERIFY_ONLY SYNC_VERIFY_LIVE_ROOT
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_ATTR_NOSYSTEM=1

here="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REAL_SYNC_VERIFY="$here/sync-verify.sh"

total_fail=0
section() { echo; echo "=== $1 ==="; }

WORK="$(mktemp -d)"
# shellcheck disable=SC2329
cleanup() {
  if [ -d "${WORK:?}" ]; then
    chmod -R u+w "${WORK:?}" 2>/dev/null || true
    rm -rf -- "${WORK:?}"
  fi
}
trap cleanup EXIT INT TERM

export XDG_CONFIG_HOME="$WORK/xdg/config"
export XDG_DATA_HOME="$WORK/xdg/data"
export XDG_CACHE_HOME="$WORK/xdg/cache"
mkdir -p "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME"

check() { # check <desc> <cond: 0=pass>
  local desc="$1" cond="$2"
  if [ "$cond" -eq 0 ]; then
    echo "[OK] $desc"
  else
    echo "[FAIL] $desc"
    total_fail=$((total_fail + 1))
  fi
}

# --- fake repo (これが「メイン」チェックアウト役) を組み立てる -----------------------------
MAIN="$WORK/main"
mkdir -p "$MAIN/agent/scripts" "$MAIN/agent/canon-dir"
git -C "$MAIN" init -q -b trunk
git -C "$MAIN" config user.email test@example.com
git -C "$MAIN" config user.name test
# Disable commit signing for this throwaway repo regardless of the caller's global
# `commit.gpgsign` (if true, a real signing key may be configured but its gpg-agent
# cache expired, which would otherwise hang this test waiting on a passphrase prompt
# that never comes in a non-interactive/CI context). A repo-local `commit.gpgsign`
# takes precedence over the global one, so this is enough without touching the
# caller's actual git config.
git -C "$MAIN" config commit.gpgsign false
cp "$REAL_SYNC_VERIFY" "$MAIN/agent/scripts/sync-verify.sh"
chmod +x "$MAIN/agent/scripts/sync-verify.sh"
echo canon > "$MAIN/agent/canon-dir/marker.txt"

# repo内容チェック(generateモード)用のダミー生成スクリプト。常に--checkで「同期済み」を返す
# (実際のgen-*.shはSTALE検出付きだが、本テストの関心はlive_root非依存性の確認のみ)。
cat > "$MAIN/agent/scripts/gen-fake.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[ "${1:-}" = "--check" ] || { echo "gen-fake.sh: unsupported args" >&2; exit 1; }
exit 0
EOF
chmod +x "$MAIN/agent/scripts/gen-fake.sh"

# sync-manifest.json: live-symlinkエントリ2件(メインを指すもの/worktree自身を指すもの) +
# generateエントリ1件(repo内容チェック、live_pathなし = live_root非依存であるべき)。
cat > "$MAIN/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "points-to-main",
      "canonical": "agent/canon-dir",
      "targets": {
        "fake": { "path": "$HOME/.faketargets/points-to-main", "mode": "live-symlink" }
      }
    },
    {
      "name": "points-to-worktree",
      "canonical": "agent/canon-dir",
      "targets": {
        "fake": { "path": "$HOME/.faketargets/points-to-worktree", "mode": "live-symlink" }
      }
    },
    {
      "name": "repo-content",
      "canonical": "",
      "targets": {
        "fake": { "path": "agent/generated.txt", "mode": "generate", "script": "agent/scripts/gen-fake.sh" }
      }
    }
  ]
}
EOF

git -C "$MAIN" add -A
git -C "$MAIN" commit -q -m init

# --- linked worktree を作る(これがタスク本文の「linked worktree内での実行」役) -----------
WT="$WORK/wt"
git -C "$MAIN" worktree add -q -b feat-wt "$WT" >/dev/null

# --- fake HOME: 2つのlive-symlinkエントリの実体を用意する -----------------------------------
# points-to-main: 常にメイン(MAIN)のcanon-dirを指す(実運用でmake installがメインを指す状況の再現)。
# points-to-worktree: worktree自身のcanon-dirを指す(誤配線、または「worktree基準で見れば正しい」状況)。
FAKE_HOME="$WORK/home"
mkdir -p "$FAKE_HOME/.faketargets"
ln -sfn "$MAIN/agent/canon-dir" "$FAKE_HOME/.faketargets/points-to-main"
ln -sfn "$WT/agent/canon-dir" "$FAKE_HOME/.faketargets/points-to-worktree"

# PASS/NOTEはstdout/stderrに分かれて出る(pass()はstdout、fail()/NOTEはstderr) — PASS/FAIL/NOTE
# を同一の$outから判定できるよう、通常は2>&1で合流させて呼ぶ。case5だけstderr単独取得が要るので
# 別関数にする。
run_sync_verify() { # run_sync_verify <cwd> [SYNC_VERIFY_LIVE_ROOT value]  (stdout+stderr合流)
  local cwd="$1" live_root_env="${2:-}"
  if [ -n "$live_root_env" ]; then
    (cd "$cwd" && env HOME="$FAKE_HOME" SYNC_VERIFY_LIVE_ROOT="$live_root_env" bash agent/scripts/sync-verify.sh 2>&1)
  else
    (cd "$cwd" && env -u SYNC_VERIFY_LIVE_ROOT HOME="$FAKE_HOME" bash agent/scripts/sync-verify.sh 2>&1)
  fi
}

run_sync_verify_stderr_only() { # run_sync_verify_stderr_only <cwd> <SYNC_VERIFY_LIVE_ROOT value>
  local cwd="$1" live_root_env="$2"
  (cd "$cwd" && env HOME="$FAKE_HOME" SYNC_VERIFY_LIVE_ROOT="$live_root_env" bash agent/scripts/sync-verify.sh >/dev/null) 2>&1
}

# ------------------------------------------------------------------
section "bash -n: 生成した使い捨てスクリプト自体の構文確認"
if bash -n "$MAIN/agent/scripts/sync-verify.sh" 2>/dev/null; then
  check "コピーしたsync-verify.shの構文" 0
else
  check "コピーしたsync-verify.shの構文" 1
fi

# ------------------------------------------------------------------
section "ケース1: 通常のチェックアウト(メイン自身)でSYNC_VERIFY_LIVE_ROOT未設定 -> NOTEなし・root基準"
status=0
out="$(run_sync_verify "$MAIN" "")" || status=$?
check "case1: NOTEが出ない(メインはlinked worktreeではない)" "$([[ "$out" != *"NOTE:"* ]] && echo 0 || echo 1)"
check "case1: points-to-main(メインを指す)はPASS" "$([[ "$out" == *"PASS: points-to-main/fake"* ]] && echo 0 || echo 1)"
check "case1: points-to-worktree(worktreeを指す)はFAIL" "$([[ "$out" == *"FAIL: points-to-worktree/fake"* ]] && echo 0 || echo 1)"
check "case1: repo-content(generate)はPASS" "$([[ "$out" == *"PASS: repo-content/fake"* ]] && echo 0 || echo 1)"
check "case1: exit codeは1(FAILが1件あるため)" "$([ "$status" -eq 1 ] && echo 0 || echo 1)"

# ------------------------------------------------------------------
section "ケース2: linked worktree内でSYNC_VERIFY_LIVE_ROOT未設定 -> NOTEが出る・root(worktree)基準"
status=0
out="$(run_sync_verify "$WT" "")" || status=$?
check "case2: NOTEが出る(linked worktree内での実行)" "$([[ "$out" == *"NOTE:"* && "$out" == *"SYNC_VERIFY_LIVE_ROOT"* ]] && echo 0 || echo 1)"
check "case2: points-to-main(メインを指す)はFAIL(root=worktree基準のため偽陽性)" "$([[ "$out" == *"FAIL: points-to-main/fake"* ]] && echo 0 || echo 1)"
check "case2: points-to-worktree(worktree自身を指す)はPASS" "$([[ "$out" == *"PASS: points-to-worktree/fake"* ]] && echo 0 || echo 1)"
gen_line_case2="$(grep -E 'repo-content/fake' <<<"$out" || true)"
check "case2: repo-content(generate)はPASS(live_root非依存)" "$([[ "$out" == *"PASS: repo-content/fake"* ]] && echo 0 || echo 1)"
check "case2: exit codeは1(FAILが1件あるため)" "$([ "$status" -eq 1 ] && echo 0 || echo 1)"

# ------------------------------------------------------------------
section "ケース3: linked worktree内でSYNC_VERIFY_LIVE_ROOT=メイン -> NOTEなし・メイン基準に切替"
status=0
out="$(run_sync_verify "$WT" "$MAIN")" || status=$?
check "case3: NOTEが出ない(SYNC_VERIFY_LIVE_ROOT設定時は案内を抑止)" "$([[ "$out" != *"NOTE:"* ]] && echo 0 || echo 1)"
check "case3: points-to-main(メインを指す)はPASS" "$([[ "$out" == *"PASS: points-to-main/fake"* ]] && echo 0 || echo 1)"
check "case3: points-to-worktree(worktree自身を指す誤配線)はFAIL" "$([[ "$out" == *"FAIL: points-to-worktree/fake"* ]] && echo 0 || echo 1)"
gen_line_case3="$(grep -E 'repo-content/fake' <<<"$out" || true)"
check "case3: repo-content(generate)はPASS(live_root非依存)" "$([[ "$out" == *"PASS: repo-content/fake"* ]] && echo 0 || echo 1)"
check "case3: exit codeは1(FAILが1件あるため)" "$([ "$status" -eq 1 ] && echo 0 || echo 1)"

# ------------------------------------------------------------------
section "ケース3b: linked worktree内でSYNC_VERIFY_LIVE_ROOT=auto -> git-common-dirからメイン基準へ自動切替"
status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
check "case3b: NOTEが出ない(auto解決時は案内を抑止)" "$([[ "$out" != *"NOTE:"* ]] && echo 0 || echo 1)"
check "case3b: points-to-main(メインを指す)はPASS" "$([[ "$out" == *"PASS: points-to-main/fake"* ]] && echo 0 || echo 1)"
check "case3b: points-to-worktree(worktree自身を指す誤配線)はFAIL" "$([[ "$out" == *"FAIL: points-to-worktree/fake"* ]] && echo 0 || echo 1)"
gen_line_case3b="$(grep -E 'repo-content/fake' <<<"$out" || true)"
check "case3b: repo-content(generate)がcase3と一致(live_root非依存)" "$([ "$gen_line_case3b" = "$gen_line_case3" ] && echo 0 || echo 1)"
check "case3b: exit codeは1(FAILが1件あるため)" "$([ "$status" -eq 1 ] && echo 0 || echo 1)"

section "ケース4: repo内容チェック(generate)の行がケース2/3で完全一致 -> live_rootに非依存"
check "case4: repo-content行がcase2とcase3で一致" "$([ "$gen_line_case2" = "$gen_line_case3" ] && echo 0 || echo 1)"

# ------------------------------------------------------------------
section "ケース5: 存在しないSYNC_VERIFY_LIVE_ROOT -> エラー表示してexit 1"
bad_path="$WORK/does-not-exist"
status=0
err="$(run_sync_verify_stderr_only "$WT" "$bad_path")" || status=$?
check "case5: exit code 1" "$([ "$status" -eq 1 ] && echo 0 || echo 1)"
check "case5: stderrにFAILとSYNC_VERIFY_LIVE_ROOTの案内が出る" "$([[ "$err" == *"FAIL:"* && "$err" == *"SYNC_VERIFY_LIVE_ROOT"* ]] && echo 0 || echo 1)"

# ------------------------------------------------------------------
section "ケース6: SYNC_VERIFY_LIVE_ROOT=auto 時の live-symlink-dir 相対stale・ELOOP・path traversal"
mkdir -p "$MAIN/agent/skills-src/keep" "$MAIN/agent/skills-src/old" "$WT/agent/skills-src/keep"
touch "$MAIN/agent/skills-src/keep/SKILL.md" "$MAIN/agent/skills-src/old/SKILL.md" "$WT/agent/skills-src/keep/SKILL.md"
mkdir -p "$FAKE_HOME/.live-dir"
ln -sfn "$MAIN/agent/skills-src/keep" "$FAKE_HOME/.live-dir/keep"
ln -sfn "../../main/agent/skills-src/old" "$FAKE_HOME/.live-dir/rel-stale-main"
ln -sfn "../external-rel" "$FAKE_HOME/.live-dir/user-rel"

ln -sfn "$FAKE_HOME/.faketargets/loop-b" "$FAKE_HOME/.faketargets/loop-a"
ln -sfn "$FAKE_HOME/.faketargets/loop-a" "$FAKE_HOME/.faketargets/loop-b"

cat > "$WT/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "live-dir",
      "targets": {
        "fake": {
          "path": "$HOME/.live-dir",
          "mode": "live-symlink-dir",
          "sources": [{ "dir": "agent/skills-src", "marker": "SKILL.md" }]
        }
      }
    },
    {
      "name": "loop-entry",
      "canonical": "agent/canon-dir",
      "targets": {
        "fake": { "path": "$HOME/.faketargets/loop-a", "mode": "live-symlink" }
      }
    },
    {
      "name": "trav-entry",
      "canonical": "../outside",
      "targets": {
        "fake": { "path": "$HOME/.faketargets/points-to-main", "mode": "live-symlink" }
      }
    }
  ]
}
EOF

status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
check "case6: exit code 1" "$([ "$status" -eq 1 ] && echo 0 || echo 1)"
check "case6: SYNC_VERIFY_LIVE_ROOT=auto 下で live_root($MAIN) 向けの相対 stale symlink を検出" "$([[ \
  "$out" == *"不要になったsymlinkが残っている:"*"rel-stale-main"* && "$out" != *"user-rel"* ]] && echo 0 || echo 1)"
check "case6: live-symlink の循環symlinkを ELOOP として診断(dangling と区別)" "$([[ \
  "$out" == *"FAIL: loop-entry/fake:"*"ELOOP"* && "$out" != *"loop-entry/fake:"*"dangling"* ]] && echo 0 || echo 1)"
check "case6: canonical の .. path traversal を拒否" "$([[ \
  "$out" == *"FAIL: trav-entry/fake:"*"traversal"* ]] && echo 0 || echo 1)"

printf 'keep\n../canon-dir\n' > "$WT/agent/bad-list.txt"
cat > "$WT/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "live-dir-list",
      "targets": {
        "fake": {
          "path": "$HOME/.live-dir",
          "mode": "live-symlink-dir",
          "sources": [{ "dir": "agent/skills-src", "list": "agent/bad-list.txt" }]
        }
      }
    }
  ]
}
EOF
status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
check "case6b: list.txt の .. path traversal を拒否" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL: live-dir-list/fake:"*"traversal"* ]] && echo 0 || echo 1)"

# ------------------------------------------------------------------
section "ケース7: generate + live_path の dual-root 分離とスクリプト結果メモ化(全target出力維持)"
printf 'split-main\n' > "$MAIN/agent/generated-split.txt"
printf 'split-wt\n' > "$WT/agent/generated-split.txt"
GEN_COUNT_FILE="$WORK/gen-split.count"
: > "$GEN_COUNT_FILE"
cat > "$MAIN/agent/scripts/gen-split.sh" <<'EOF'
#!/usr/bin/env bash
echo "MAIN_SHOULD_NOT_RUN" >&2
exit 1
EOF
chmod +x "$MAIN/agent/scripts/gen-split.sh"
cat > "$WT/agent/scripts/gen-split.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
[ "\${1:-}" = "--check" ] || exit 1
printf 'run\n' >> "$GEN_COUNT_FILE"
exit 0
EOF
chmod +x "$WT/agent/scripts/gen-split.sh"
ln -sfn "$MAIN/agent/generated-split.txt" "$FAKE_HOME/.faketargets/gen-live-a"
ln -sfn "$MAIN/agent/generated-split.txt" "$FAKE_HOME/.faketargets/gen-live-b"

cat > "$WT/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "split-gen",
      "targets": {
        "eco-a": {
          "path": "agent/generated-split.txt",
          "mode": "generate",
          "script": "agent/scripts/gen-split.sh",
          "live_path": "$HOME/.faketargets/gen-live-a"
        },
        "eco-b": {
          "path": "agent/generated-split.txt",
          "mode": "generate",
          "script": "agent/scripts/gen-split.sh",
          "live_path": "$HOME/.faketargets/gen-live-b"
        }
      }
    }
  ]
}
EOF

status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
gen_runs="$(wc -l < "$GEN_COUNT_FILE" | tr -d ' ')"
check "case7: dual-root (script=$WT, live_path=$MAIN) で exit 0" "$([ "$status" -eq 0 ] && echo 0 || echo 1)"
check "case7: 同一script共有の2 target双方にPASS行を出力" "$([[ \
  "$out" == *"PASS: split-gen/eco-a: agent/generated-split.txt は agent/scripts/gen-split.sh と同期済み"* \
  && "$out" == *"PASS: split-gen/eco-b: agent/generated-split.txt は agent/scripts/gen-split.sh と同期済み"* ]] && echo 0 || echo 1)"
# shellcheck disable=SC2016
check "case7: 双方のlive_pathが$MAIN基準でPASS" "$([[ \
  "$out" == *'PASS: split-gen/eco-a (live): $HOME/.faketargets/gen-live-a -> agent/generated-split.txt'* \
  && "$out" == *'PASS: split-gen/eco-b (live): $HOME/.faketargets/gen-live-b -> agent/generated-split.txt'* ]] && echo 0 || echo 1)"
check "case7: 同一abs_scriptの実行は1回にメモ化される" "$([ "$gen_runs" -eq 1 ] && echo 0 || echo 1)"

cat > "$MAIN/agent/scripts/gen-split.sh" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$MAIN/agent/scripts/gen-split.sh"
cat > "$WT/agent/scripts/gen-split.sh" <<'EOF'
#!/usr/bin/env bash
echo "WT_STALE" >&2
exit 1
EOF
chmod +x "$WT/agent/scripts/gen-split.sh"
status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
check "case7b: WT側script失敗時はlive_path($MAIN)がPASSのまま全generate targetがFAIL" "$([[ \
  "$status" -eq 1 \
  && "$out" == *"FAIL: split-gen/eco-a:"*"WT_STALE"* \
  && "$out" == *"FAIL: split-gen/eco-b:"*"WT_STALE"* \
  && "$out" == *"PASS: split-gen/eco-a (live):"* ]] && echo 0 || echo 1)"

# ------------------------------------------------------------------
section "ケース8: live-regular-file の hardlink(st_nlink>1)・perm 0600 逸脱・親symlink・symlinked HOME"
mkdir -p "$FAKE_HOME/.faketargets/sub"
printf '{}\n' > "$FAKE_HOME/.faketargets/sub/reg.json"
chmod 600 "$FAKE_HOME/.faketargets/sub/reg.json"

cat > "$WT/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "reg-file",
      "targets": {
        "fake": {
          "path": "$HOME/.faketargets/sub/reg.json",
          "mode": "live-regular-file",
          "perm": "600"
        }
      }
    }
  ]
}
EOF

status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
# shellcheck disable=SC2016
check "case8: 正常な0600単一通常ファイルはPASS" "$([[ \
  "$status" -eq 0 && "$out" == *'PASS: reg-file/fake: $HOME/.faketargets/sub/reg.json は通常ファイル (perm 600)'* ]] && echo 0 || echo 1)"

chmod 644 "$FAKE_HOME/.faketargets/sub/reg.json"
status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
# shellcheck disable=SC2016
check "case8: perm 644 への逸脱を FAIL 検出(644/600表記維持)" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: reg-file/fake: $HOME/.faketargets/sub/reg.json のpermが 644 (期待値 600)'* ]] && echo 0 || echo 1)"

chmod 600 "$FAKE_HOME/.faketargets/sub/reg.json"
ln "$FAKE_HOME/.faketargets/sub/reg.json" "$FAKE_HOME/.faketargets/sub/reg-hardlink.json"
status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
check "case8: hardlink (st_nlink=2) を拒否して FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL: reg-file/fake:"*"st_nlink=2"* ]] && echo 0 || echo 1)"
rm -f "$FAKE_HOME/.faketargets/sub/reg-hardlink.json"

mv "$FAKE_HOME/.faketargets/sub" "$FAKE_HOME/.faketargets/sub-real"
ln -s "sub-real" "$FAKE_HOME/.faketargets/sub"
status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
check "case8: \$HOME 配下の親ディレクトリsymlinkを拒否して FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL: reg-file/fake:"*"symlink"* ]] && echo 0 || echo 1)"
rm -f "$FAKE_HOME/.faketargets/sub"
mv "$FAKE_HOME/.faketargets/sub-real" "$FAKE_HOME/.faketargets/sub"

HOME_LINK="$WORK/home-symlink"
ln -sfn "$FAKE_HOME" "$HOME_LINK"
status=0
out="$(cd "$WT" && env HOME="$HOME_LINK" SYNC_VERIFY_LIVE_ROOT=auto bash agent/scripts/sync-verify.sh 2>&1)" || status=$?
check "case8: \$HOME 自体がsymlinkでも \$HOME 配下が実ディレクトリなら PASS" "$([ "$status" -eq 0 ] && echo 0 || echo 1)"

# ------------------------------------------------------------------
section "ケース9: SYNC_VERIFY_LIVE_ROOT=auto 下の host-symlink 検証"
mkdir -p "$FAKE_HOME/.agent/memory" "$FAKE_HOME/.eco-rel" "$FAKE_HOME/.eco-abs" "$FAKE_HOME/other-mem"
ln -sfn "../.agent/memory" "$FAKE_HOME/.eco-rel/memory"
ln -sfn "$FAKE_HOME/.agent/memory" "$FAKE_HOME/.eco-abs/memory"

cat > "$WT/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "host-mem",
      "canonical": "$HOME/.agent/memory",
      "targets": {
        "eco-rel": { "path": "$HOME/.eco-rel/memory", "mode": "host-symlink" },
        "eco-abs": { "path": "$HOME/.eco-abs/memory", "mode": "host-symlink" }
      }
    }
  ]
}
EOF

status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
# shellcheck disable=SC2016
check "case9: SYNC_VERIFY_LIVE_ROOT=auto 下で相対/絶対 host-symlink が両方 PASS" "$([[ \
  "$status" -eq 0 \
  && "$out" != *"NOTE:"* \
  && "$out" == *'PASS: host-mem/eco-rel: $HOME/.eco-rel/memory -> $HOME/.agent/memory'* \
  && "$out" == *'PASS: host-mem/eco-abs: $HOME/.eco-abs/memory -> $HOME/.agent/memory'* ]] && echo 0 || echo 1)"

ln -sfn "$FAKE_HOME/other-mem" "$FAKE_HOME/.eco-rel/memory"
status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
check "case9b: 誤配線 host-symlink は FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL: host-mem/eco-rel:"*"配線ミス"* ]] && echo 0 || echo 1)"

# ------------------------------------------------------------------
section "ケース10: symlink 経由で指定された SYNC_VERIFY_LIVE_ROOT の解決"
MAIN_LINK="$WORK/main-symlink"
ln -sfn "$MAIN" "$MAIN_LINK"
cat > "$WT/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "points-to-main",
      "canonical": "agent/canon-dir",
      "targets": {
        "fake": { "path": "$HOME/.faketargets/points-to-main", "mode": "live-symlink" }
      }
    }
  ]
}
EOF

status=0
out="$(run_sync_verify "$WT" "$MAIN_LINK")" || status=$?
# shellcheck disable=SC2016
check "case10: symlink 経由の SYNC_VERIFY_LIVE_ROOT が実パスに解決され PASS (NOTEなし)" "$([[ \
  "$status" -eq 0 \
  && "$out" != *"NOTE:"* \
  && "$out" == *'PASS: points-to-main/fake: $HOME/.faketargets/points-to-main -> agent/canon-dir'* ]] && echo 0 || echo 1)"

# ------------------------------------------------------------------
section "ケース11: 重複キーおよび非標準定数(NaN)を含む manifest の拒否"
cat > "$WT/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "dup-target",
      "canonical": "agent/canon-dir",
      "targets": {
        "fake": { "path": "$HOME/.faketargets/points-to-main", "mode": "live-symlink" },
        "fake": { "path": "$HOME/.faketargets/points-to-main", "mode": "live-symlink" }
      }
    }
  ]
}
EOF

status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
check "case11: 重複キーを含む manifest を拒否して exit 1" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL:"*"duplicate JSON key"* ]] && echo 0 || echo 1)"

cat > "$WT/agent/sync-manifest.json" <<'EOF'
{
  "entries": [],
  "invalid": NaN
}
EOF

status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
check "case11b: NaN 定数を含む manifest を拒否して exit 1" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL:"*"non-standard JSON constant"* ]] && echo 0 || echo 1)"

# ------------------------------------------------------------------
section "ケース12: SYNC_VERIFY_LIVE_ROOT の不正ターゲット (通常ファイル / dangling symlink / ELOOP)"
reg_root="$WORK/live-root-regular-file"
printf 'not-a-dir\n' > "$reg_root"
status=0
err="$(run_sync_verify_stderr_only "$WT" "$reg_root")" || status=$?
check "case12a: SYNC_VERIFY_LIVE_ROOT が通常ファイルなら exit 1 + stderr 診断" "$([[ \
  "$status" -eq 1 && "$err" == *"FAIL:"* && "$err" == *"SYNC_VERIFY_LIVE_ROOT"* ]] && echo 0 || echo 1)"

dangling_root="$WORK/live-root-dangling"
ln -sfn "$WORK/nonexistent-live-root-target" "$dangling_root"
status=0
err="$(run_sync_verify_stderr_only "$WT" "$dangling_root")" || status=$?
check "case12b: SYNC_VERIFY_LIVE_ROOT が dangling symlink なら exit 1 + stderr 診断" "$([[ \
  "$status" -eq 1 && "$err" == *"FAIL:"* && "$err" == *"SYNC_VERIFY_LIVE_ROOT"* ]] && echo 0 || echo 1)"

loop_root_a="$WORK/live-root-loop-a"
loop_root_b="$WORK/live-root-loop-b"
ln -sfn "$loop_root_b" "$loop_root_a"
ln -sfn "$loop_root_a" "$loop_root_b"
status=0
err="$(run_sync_verify_stderr_only "$WT" "$loop_root_a")" || status=$?
check "case12c: SYNC_VERIFY_LIVE_ROOT が ELOOP symlink なら exit 1 + stderr 診断" "$([[ \
  "$status" -eq 1 && "$err" == *"FAIL:"* && "$err" == *"SYNC_VERIFY_LIVE_ROOT"* ]] && echo 0 || echo 1)"

# ------------------------------------------------------------------
section "ケース13: 非 git ディレクトリでの SYNC_VERIFY_LIVE_ROOT=auto"
NONGIT="$WORK/nongit-root"
mkdir -p "$NONGIT/agent/scripts" "$NONGIT/agent/canon-dir"
cp "$REAL_SYNC_VERIFY" "$NONGIT/agent/scripts/sync-verify.sh"
chmod +x "$NONGIT/agent/scripts/sync-verify.sh"
echo nongit > "$NONGIT/agent/canon-dir/marker.txt"
ln -sfn "$NONGIT/agent/canon-dir" "$FAKE_HOME/.faketargets/points-to-nongit"
cat > "$NONGIT/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "points-to-nongit",
      "canonical": "agent/canon-dir",
      "targets": {
        "fake": { "path": "$HOME/.faketargets/points-to-nongit", "mode": "live-symlink" }
      }
    },
    {
      "name": "points-to-main",
      "canonical": "agent/canon-dir",
      "targets": {
        "fake": { "path": "$HOME/.faketargets/points-to-main", "mode": "live-symlink" }
      }
    }
  ]
}
EOF
status=0
out="$(run_sync_verify "$NONGIT" "auto")" || status=$?
check "case13: 非 git dir + SYNC_VERIFY_LIVE_ROOT=auto は NOTE 無しで自 root 基準にフォールバック (自指し PASS / 他 checkout FAIL)" "$([[ \
  "$status" -eq 1 \
  && "$out" != *"NOTE:"* \
  && "$out" == *"PASS: points-to-nongit/fake:"* \
  && "$out" == *"FAIL: points-to-main/fake:"*"配線ミス"* ]] && echo 0 || echo 1)"

# ------------------------------------------------------------------
section "ケース14: generate モードの負例 (path/script の ../ traversal, 非実行 script, generate PASS + miswired/dangling live_path FAIL)"
cat > "$WT/agent/scripts/gen-noexec.sh" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod 644 "$WT/agent/scripts/gen-noexec.sh"

cat > "$WT/agent/scripts/gen-ok.sh" <<'EOF'
#!/usr/bin/env bash
[ "${1:-}" = "--check" ] || exit 1
exit 0
EOF
chmod +x "$WT/agent/scripts/gen-ok.sh"

ln -sfn "$WT/agent/generated-split.txt" "$FAKE_HOME/.faketargets/gen-live-miswired"
ln -sfn "$MAIN/agent/does-not-exist-generated.txt" "$FAKE_HOME/.faketargets/gen-live-dangling"

cat > "$WT/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "gen-trav-path",
      "targets": {
        "fake": { "path": "../escape.txt", "mode": "generate", "script": "agent/scripts/gen-ok.sh" }
      }
    },
    {
      "name": "gen-trav-script",
      "targets": {
        "fake": { "path": "agent/generated-split.txt", "mode": "generate", "script": "../evil.sh" }
      }
    },
    {
      "name": "gen-noexec",
      "targets": {
        "fake": { "path": "agent/generated-split.txt", "mode": "generate", "script": "agent/scripts/gen-noexec.sh" }
      }
    },
    {
      "name": "gen-live-bad",
      "targets": {
        "miswired": {
          "path": "agent/generated-split.txt",
          "mode": "generate",
          "script": "agent/scripts/gen-ok.sh",
          "live_path": "$HOME/.faketargets/gen-live-miswired"
        },
        "dangling": {
          "path": "agent/generated-split.txt",
          "mode": "generate",
          "script": "agent/scripts/gen-ok.sh",
          "live_path": "$HOME/.faketargets/gen-live-dangling"
        }
      }
    }
  ]
}
EOF

status=0
out="$(run_sync_verify "$WT" "auto")" || status=$?
check "case14a: generate path の ../ traversal を拒否" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL: gen-trav-path/fake:"*"path traversal"* ]] && echo 0 || echo 1)"
check "case14b: generate script の ../ traversal を拒否" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL: gen-trav-script/fake:"*"path traversal"* ]] && echo 0 || echo 1)"
check "case14c: 非実行 generate script を拒否" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL: gen-noexec/fake:"*"実行可能ではない"* ]] && echo 0 || echo 1)"
check "case14d: generate PASS でも miswired live_path は配線ミス FAIL" "$([[ \
  "$status" -eq 1 \
  && "$out" == *"PASS: gen-live-bad/miswired: agent/generated-split.txt は agent/scripts/gen-ok.sh と同期済み"* \
  && "$out" == *"FAIL: gen-live-bad/miswired (live):"* \
  && "$out" == *"配線ミス"* ]] && echo 0 || echo 1)"
check "case14e: generate PASS でも dangling live_path は dangling FAIL" "$([[ \
  "$status" -eq 1 \
  && "$out" == *"PASS: gen-live-bad/dangling: agent/generated-split.txt は agent/scripts/gen-ok.sh と同期済み"* \
  && "$out" == *"FAIL: gen-live-bad/dangling (live):"* \
  && "$out" == *"dangling symlink"* ]] && echo 0 || echo 1)"

echo
echo "---"
if [ "$total_fail" -gt 0 ]; then
  echo "test-sync-verify-live-root: $total_fail 件のFAILあり"
  exit 1
fi
echo "test-sync-verify-live-root: 全テストPASS"
exit 0
