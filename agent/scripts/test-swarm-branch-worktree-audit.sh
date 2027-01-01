#!/usr/bin/env bash
# Regression tests for swarm-branch-worktree-audit.sh.
# 様式: swarm-loop/scripts/test-self-improve-register.sh 準拠
# (mktemp -d 隔離 / check() / PASS・FAIL 集計 / 失敗1件以上でexit 1)。
# 実リポジトリには一切触れない — 使い捨てのローカル git repo を都度組み立てて検証する。
set -euo pipefail

here="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REAL_SCRIPT="$here/swarm-branch-worktree-audit.sh"

WORK="$(mktemp -d)"
cleanup() {
  [ -n "${WORK:-}" ] && [ -d "$WORK" ] || return 0
  chmod -R u+rwx -- "$WORK" 2>/dev/null || true
  command rm -rf -- "$WORK"
}
trap cleanup EXIT INT TERM

# Isolate git from host ~/.gitconfig, /etc/gitconfig, hooks, and fsmonitor.
mkdir -p "$WORK/home"
export HOME="$WORK/home"
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_NOSYSTEM=1

pass=0 fail=0
check() { # check <desc> <cond: 0=pass>
  local desc="$1" cond="$2"
  if [ "$cond" -eq 0 ]; then
    echo "ok: $desc"; pass=$((pass+1))
  else
    echo "FAIL: $desc"; fail=$((fail+1))
  fi
}

# 各テストケースを独立した使い捨てrepoで実行する(状態が前後のケースへ漏れないように)。
setup_repo() {
  local repo
  repo="$(mktemp -d "$WORK/repo.XXXXXX")"
  HOME="$WORK/home" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    git -C "$repo" init -q -b main
  git -C "$repo" config user.email test@example.com
  git -C "$repo" config user.name test
  # Throwaway repo: never sign, so a global commit.gpgsign=true cannot block on a
  # gpg-agent passphrase prompt (same guard as test-sync-verify-live-root.sh).
  git -C "$repo" config commit.gpgsign false
  echo init > "$repo/f.txt"
  git -C "$repo" add f.txt
  git -C "$repo" commit -q -m init
  printf '%s' "$repo"
}

# --- ケース1: worktree+branchがmainへ完全マージ済み・作業ツリークリーン -> 両方削除される ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q -b feat-merged "$repo/.wt-merged" >/dev/null
git -C "$repo/.wt-merged" commit -q --allow-empty -m "feat work"
git -C "$repo" merge -q --no-ff feat-merged -m "merge feat-merged"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case1: merged worktree path reported as removed" "$([ "$rc" -eq 0 ] && [[ "$out" == *".wt-merged"* && "$out" == *"removed (1)"* ]] && echo 0 || echo 1)"
check "case1: merged branch reported as deleted" "$([[ "$out" == *"branches deleted (1)"* && "$out" == *"feat-merged"* ]] && echo 0 || echo 1)"
check "case1: worktree actually gone from disk" "$([ ! -d "$repo/.wt-merged" ] && echo 0 || echo 1)"
check "case1: branch actually gone" "$(git -C "$repo" show-ref --verify -q refs/heads/feat-merged && echo 1 || echo 0)"

# --- ケース2: worktree+branchが未マージ -> 両方とも温存される ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q -b feat-unmerged "$repo/.wt-unmerged" >/dev/null
git -C "$repo/.wt-unmerged" commit -q --allow-empty -m "unmerged work"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case2: unmerged worktree skipped, not removed" "$([ "$rc" -eq 0 ] && [[ "$out" == *"worktrees removed (0)"* ]] && echo 0 || echo 1)"
check "case2: unmerged branch skipped, not deleted" "$([[ "$out" == *"branches deleted (0)"* ]] && echo 0 || echo 1)"
check "case2: worktree still on disk" "$([ -d "$repo/.wt-unmerged" ] && echo 0 || echo 1)"
check "case2: branch still exists" "$(git -C "$repo" show-ref --verify -q refs/heads/feat-unmerged && echo 0 || echo 1)"

# --- ケース3: mainへマージ済みだが未コミット差分がある worktree -> 削除しない(データ喪失防止) ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q -b feat-dirty "$repo/.wt-dirty" >/dev/null
git -C "$repo/.wt-dirty" commit -q --allow-empty -m "dirty branch work"
git -C "$repo" merge -q --no-ff feat-dirty -m "merge feat-dirty"
echo "uncommitted" > "$repo/.wt-dirty/scratch.txt"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case3: dirty worktree skipped despite being merged" "$([ "$rc" -eq 0 ] && [[ "$out" == *"uncommitted changes"* ]] && echo 0 || echo 1)"
check "case3: worktree still on disk" "$([ -d "$repo/.wt-dirty" ] && echo 0 || echo 1)"
check "case3: branch still checked out, not force-deleted" "$(git -C "$repo" show-ref --verify -q refs/heads/feat-dirty && echo 0 || echo 1)"

# --- ケース4: worktreeを伴わない通常branchのみ、マージ済み -> 削除される ---
repo="$(setup_repo)"
git -C "$repo" branch feat-plain-merged
git -C "$repo" checkout -q feat-plain-merged
git -C "$repo" commit -q --allow-empty -m "plain branch work"
git -C "$repo" checkout -q main
git -C "$repo" merge -q --no-ff feat-plain-merged -m "merge feat-plain-merged"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case4: plain merged branch (no worktree) deleted" "$([ "$rc" -eq 0 ] && [[ "$out" == *"feat-plain-merged"* && "$out" == *"branches deleted (1)"* ]] && echo 0 || echo 1)"

# --- ケース5: --dry-run は何も削除しない ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q -b feat-dryrun "$repo/.wt-dryrun" >/dev/null
git -C "$repo/.wt-dryrun" commit -q --allow-empty -m "dry-run work"
git -C "$repo" merge -q --no-ff feat-dryrun -m "merge feat-dryrun"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main --dry-run 2>&1)" || rc=$?
check "case5: dry-run reports would-remove, not removed count" "$([ "$rc" -eq 0 ] && [[ "$out" == *"would remove"* ]] && echo 0 || echo 1)"
check "case5: dry-run leaves worktree on disk" "$([ -d "$repo/.wt-dryrun" ] && echo 0 || echo 1)"
check "case5: dry-run leaves branch intact" "$(git -C "$repo" show-ref --verify -q refs/heads/feat-dryrun && echo 0 || echo 1)"

# --- ケース6: base branch自体は(理論上マージ済み判定になっても)対象から除外される ---
repo="$(setup_repo)"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case6: base branch itself untouched" "$([ "$rc" -eq 0 ] && git -C "$repo" show-ref --verify -q refs/heads/main && echo 0 || echo 1)"
check "case6: no branches deleted when only base exists" "$([[ "$out" == *"branches deleted (0)"* ]] && echo 0 || echo 1)"

# --- ケース7: worktree パスにスペースが含まれる場合も安全に削除される ---
repo="$(setup_repo)"
wt_space="$repo/.wt with spaces"
git -C "$repo" worktree add -q -b feat-space "$wt_space" >/dev/null
git -C "$wt_space" commit -q --allow-empty -m "space path work"
git -C "$repo" merge -q --no-ff feat-space -m "merge feat-space"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case7: spaces in worktree path exits 0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
check "case7: spaces in worktree path removed" "$([ ! -d "$wt_space" ] && [[ "$out" == *"worktrees removed (1)"* ]] && echo 0 || echo 1)"
check "case7: spaces worktree branch deleted" "$(git -C "$repo" show-ref --verify -q refs/heads/feat-space && echo 1 || echo 0)"

# --- ケース8: git worktree lock されたマージ済み worktree はエラーにせずスキップされる ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q -b feat-locked "$repo/.wt-locked" >/dev/null
git -C "$repo/.wt-locked" commit -q --allow-empty -m "locked work"
git -C "$repo" merge -q --no-ff feat-locked -m "merge feat-locked"
git -C "$repo" worktree lock --reason "keep for audit" "$repo/.wt-locked"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case8: locked worktree audit exits 0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
check "case8: locked worktree reported as locked/skipped" "$([[ "$out" == *"locked, skip"* && "$out" == *"worktrees removed (0)"* ]] && echo 0 || echo 1)"
check "case8: locked worktree still on disk" "$([ -d "$repo/.wt-locked" ] && echo 0 || echo 1)"
check "case8: locked worktree branch still exists" "$(git -C "$repo" show-ref --verify -q refs/heads/feat-locked && echo 0 || echo 1)"

# --- ケース9: detached HEAD の worktree はスキップされる ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q --detach "$repo/.wt-detached" HEAD >/dev/null
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case9: detached HEAD audit exits 0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
check "case9: detached HEAD worktree skipped" "$([[ "$out" == *"detached HEAD, skip"* && "$out" == *"worktrees removed (0)"* ]] && echo 0 || echo 1)"
check "case9: detached HEAD worktree still on disk" "$([ -d "$repo/.wt-detached" ] && echo 0 || echo 1)"

# --- ケース10: --dry-run は prunable な worktree メタデータを消さない ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q -b feat-prunable "$repo/.wt-prunable" >/dev/null
rm -rf "$repo/.wt-prunable"
wt_meta_before="$(find "$repo/.git/worktrees" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | head -n 1 || true)"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main --dry-run 2>&1)" || rc=$?
check "case10: dry-run with prunable worktree exits 0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
check "case10: dry-run preserves prunable metadata in .git/worktrees" "$([ -n "$wt_meta_before" ] && [ -d "$wt_meta_before" ] && echo 0 || echo 1)"

# --- ケース11: worktree パスが symlink に差し替えられていても本体やリンク先を壊さずスキップ ---
repo="$(setup_repo)"
precious="$WORK/precious-target"
git -C "$repo" worktree add -q -b feat-sym "$repo/.wt-sym" >/dev/null
git -C "$repo/.wt-sym" commit -q --allow-empty -m "sym work"
git -C "$repo" merge -q --no-ff feat-sym -m "merge feat-sym"
mv "$repo/.wt-sym" "$precious"
ln -s "$precious" "$repo/.wt-sym"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case11: symlink worktree audit exits 0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
check "case11: symlink worktree skipped" "$([[ "$out" == *"symlink worktree path, skip"* && "$out" == *"worktrees removed (0)"* ]] && echo 0 || echo 1)"
check "case11: symlink target directory intact" "$([ -d "$precious" ] && [ -L "$repo/.wt-sym" ] && echo 0 || echo 1)"

# --- ケース12: ドットを含むブランチ名 release/v1.0 と release/v1X0 が正規表現で誤一致しない ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q -b release/v1X0 "$repo/.wt-v1x0" >/dev/null
git -C "$repo/.wt-v1x0" commit -q --allow-empty -m "v1X0 unmerged"
git -C "$repo" branch release/v1.0 main
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case12: dotted branch audit exits 0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
check "case12: release/v1.0 deleted (not falsely matched by release/v1X0)" "$(git -C "$repo" show-ref --verify -q refs/heads/release/v1.0 && echo 1 || echo 0)"
check "case12: release/v1X0 still exists (checked out in worktree)" "$(git -C "$repo" show-ref --verify -q refs/heads/release/v1X0 && echo 0 || echo 1)"

# --- ケース13: git status が非ゼロ終了する壊れた worktree は fail-closed でスキップされる ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q -b feat-broken-status "$repo/.wt-broken" >/dev/null
git -C "$repo/.wt-broken" commit -q --allow-empty -m "broken work"
git -C "$repo" merge -q --no-ff feat-broken-status -m "merge feat-broken-status"
wt_git_dir="$(git -C "$repo/.wt-broken" rev-parse --git-dir)"
printf 'corrupt-index-header' > "$wt_git_dir/index"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case13: fail-closed on broken git status exits 0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
check "case13: broken git status skipped, not treated as clean" "$([[ "$out" == *"git status failed"* && "$out" == *"worktrees removed (0)"* ]] && echo 0 || echo 1)"
check "case13: broken worktree still on disk" "$([ -d "$repo/.wt-broken" ] && echo 0 || echo 1)"

# --- ケース14: 中間親ディレクトリが symlink に差し替えられた worktree -> スキップ・実体無傷 ---
repo="$(setup_repo)"
precious_parent="$WORK/precious-parent"
mkdir -p "$repo/parent-real"
git -C "$repo" worktree add -q -b feat-mid-sym "$repo/parent-real/.wt-mid" >/dev/null
git -C "$repo/parent-real/.wt-mid" commit -q --allow-empty -m "mid symlink work"
git -C "$repo" merge -q --no-ff feat-mid-sym -m "merge feat-mid-sym"
mv "$repo/parent-real" "$precious_parent"
ln -s "$precious_parent" "$repo/parent-real"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case14: intermediate parent symlink audit exits 0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
check "case14: intermediate parent symlink skipped" "$([[ "$out" == *"symlink worktree path, skip"* && "$out" == *"worktrees removed (0)"* ]] && echo 0 || echo 1)"
check "case14: precious directory behind intermediate symlink intact" "$([ -d "$precious_parent/.wt-mid" ] && git -C "$repo" show-ref --verify -q refs/heads/feat-mid-sym && echo 0 || echo 1)"

# --- ケース15: initialized submodule を含む worktree (remove 失敗は非致命・後続の監査が継続) ---
sub_origin="$(setup_repo)"
repo="$(setup_repo)"
git -c protocol.file.allow=always -C "$repo" submodule add -q "$sub_origin" sub >/dev/null 2>&1
git -C "$repo" commit -q -m "add submodule"
git -C "$repo" worktree add -q -b feat-with-sub "$repo/.wt-sub" >/dev/null
git -c protocol.file.allow=always -C "$repo/.wt-sub" submodule update --init -q >/dev/null 2>&1
git -C "$repo" worktree add -q -b feat-clean-sibling "$repo/.wt-clean-sibling" >/dev/null
git -C "$repo" branch feat-plain-after main
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case15: submodule worktree remove failure is non-fatal (rc=0)" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
check "case15: submodule worktree skipped and kept on disk" "$([ -d "$repo/.wt-sub" ] && [[ "$out" == *"worktrees skipped (1)"* ]] && echo 0 || echo 1)"
check "case15: remaining clean worktree still removed after submodule failure" "$([ ! -d "$repo/.wt-clean-sibling" ] && [[ "$out" == *"worktrees removed (1)"* ]] && echo 0 || echo 1)"
check "case15: remaining merged branches still audited and deleted" "$(! git -C "$repo" show-ref --verify -q refs/heads/feat-plain-after && ! git -C "$repo" show-ref --verify -q refs/heads/feat-clean-sibling && echo 0 || echo 1)"

# --- ケース16: status.showUntrackedFiles=no / diff.ignoreSubmodules=all 設定下でも dirty worktree を保護 ---
repo="$(setup_repo)"
git -C "$repo" config status.showUntrackedFiles no
git -C "$repo" worktree add -q -b feat-cfg-untracked "$repo/.wt-cfg-untracked" >/dev/null
echo "keep-me" > "$repo/.wt-cfg-untracked/untracked.txt"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case16a: status.showUntrackedFiles=no does not blind dirty check" "$([ "$rc" -eq 0 ] && [[ "$out" == *"uncommitted changes"* && "$out" == *"worktrees removed (0)"* ]] && [ -f "$repo/.wt-cfg-untracked/untracked.txt" ] && echo 0 || echo 1)"

repo="$(setup_repo)"
git -c protocol.file.allow=always -C "$repo" submodule add -q "$sub_origin" sub >/dev/null 2>&1
git -C "$repo" commit -q -m "add submodule"
git -C "$repo" config diff.ignoreSubmodules all
git -C "$repo" worktree add -q -b feat-cfg-subdirty "$repo/.wt-cfg-subdirty" >/dev/null
git -c protocol.file.allow=always -C "$repo/.wt-cfg-subdirty" submodule update --init -q >/dev/null 2>&1
echo "dirty-sub" > "$repo/.wt-cfg-subdirty/sub/local.txt"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case16b: diff.ignoreSubmodules=all does not blind dirty submodule check" "$([ "$rc" -eq 0 ] && [[ "$out" == *"uncommitted changes"* && "$out" == *"worktrees removed (0)"* ]] && [ -f "$repo/.wt-cfg-subdirty/sub/local.txt" ] && echo 0 || echo 1)"

# --- ケース17: tag と同名 branch の衝突 (v1.0 tag + v1.0 merged branch) ---
repo="$(setup_repo)"
git -C "$repo" branch v1.0 main
git -C "$repo" tag v1.0 main
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case17: tag+branch name collision exits 0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
check "case17: merged branch v1.0 deleted cleanly despite v1.0 tag" "$(! git -C "$repo" show-ref --verify -q refs/heads/v1.0 && [[ "$out" == *"branches deleted (1)"* ]] && echo 0 || echo 1)"
check "case17: tag v1.0 preserved untouched" "$(git -C "$repo" show-ref --verify -q refs/tags/v1.0 && echo 0 || echo 1)"

# --- ケース18: bare repo + linked worktrees (GIT_DIR を漏らさず worktree status が機能する) ---
src_bare="$(setup_repo)"
bare_repo="$WORK/bare.git"
git clone --bare -q "$src_bare" "$bare_repo"
git -C "$bare_repo" config user.email test@example.com
git -C "$bare_repo" config user.name test
git -C "$bare_repo" config commit.gpgsign false
bare_wt_merged="$WORK/bare-wt-merged"
bare_wt_dirty="$WORK/bare-wt-dirty"
bare_wt_unmerged="$WORK/bare-wt-unmerged"
git -C "$bare_repo" worktree add -q -b feat-bare-merged "$bare_wt_merged" main >/dev/null
git -C "$bare_repo" worktree add -q -b feat-bare-dirty "$bare_wt_dirty" main >/dev/null
echo "dirty" > "$bare_wt_dirty/uncommitted.txt"
git -C "$bare_repo" worktree add -q -b feat-bare-unmerged "$bare_wt_unmerged" main >/dev/null
git -C "$bare_wt_unmerged" commit -q --allow-empty -m "unmerged bare work"
rc=0
out="$(cd "$bare_repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case18: bare repo audit exits 0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
check "case18: bare repo removes clean merged worktree and branch" "$([ ! -d "$bare_wt_merged" ] && ! git -C "$bare_repo" show-ref --verify -q refs/heads/feat-bare-merged && [[ "$out" == *"worktrees removed (1)"* ]] && echo 0 || echo 1)"
check "case18: bare repo protects dirty and unmerged linked worktrees" "$([ -d "$bare_wt_dirty" ] && [ -d "$bare_wt_unmerged" ] && [[ "$out" == *"uncommitted changes"* ]] && echo 0 || echo 1)"

# --- ケース19: linked worktree 内部からの実行 (canonical root を解決して兄弟 worktree を監査) ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q -b feat-caller "$repo/.wt-caller" >/dev/null
git -C "$repo/.wt-caller" commit -q --allow-empty -m "caller unmerged"
git -C "$repo" worktree add -q -b feat-sibling "$repo/.wt-sibling" >/dev/null
rc=0
out="$(cd "$repo/.wt-caller" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case19: invocation from inside linked worktree exits 0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"
check "case19: sibling merged worktree removed and branch deleted" "$([ ! -d "$repo/.wt-sibling" ] && ! git -C "$repo" show-ref --verify -q refs/heads/feat-sibling && echo 0 || echo 1)"
check "case19: caller unmerged worktree preserved" "$([ -d "$repo/.wt-caller" ] && git -C "$repo" show-ref --verify -q refs/heads/feat-caller && echo 0 || echo 1)"

# --- ケース20: CLI 引数検証 (--base 欠落 / 不存在 / 不明フラグ / repo 外 -> rc=1; --base=main 正常) ---
repo="$(setup_repo)"
rc=0; (cd "$repo" && bash "$REAL_SCRIPT" --base >/dev/null 2>&1) || rc=$?
check "case20a: --base missing value -> rc=1" "$([ "$rc" -eq 1 ] && echo 0 || echo 1)"
rc=0; (cd "$repo" && bash "$REAL_SCRIPT" --base= >/dev/null 2>&1) || rc=$?
check "case20b: --base= empty value -> rc=1" "$([ "$rc" -eq 1 ] && echo 0 || echo 1)"
rc=0; (cd "$repo" && bash "$REAL_SCRIPT" --base does-not-exist >/dev/null 2>&1) || rc=$?
check "case20c: nonexistent --base -> rc=1" "$([ "$rc" -eq 1 ] && echo 0 || echo 1)"
rc=0; (cd "$repo" && bash "$REAL_SCRIPT" --bogus >/dev/null 2>&1) || rc=$?
check "case20d: unknown flag --bogus -> rc=1" "$([ "$rc" -eq 1 ] && echo 0 || echo 1)"
outside_dir="$WORK/outside-not-git"; mkdir -p "$outside_dir"
rc=0; (cd "$outside_dir" && bash "$REAL_SCRIPT" >/dev/null 2>&1) || rc=$?
check "case20e: outside git repo -> rc=1" "$([ "$rc" -eq 1 ] && echo 0 || echo 1)"
rc=0; (cd "$repo" && bash "$REAL_SCRIPT" --base=main >/dev/null 2>&1) || rc=$?
check "case20f: --base=main accepted -> rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)"

# --- ケース21: $BASE ブランチをチェックアウト中の linked worktree はスキップ ---
repo="$(setup_repo)"
git -C "$repo" checkout -q -b other-main
git -C "$repo" worktree add -q "$repo/.wt-on-base" main >/dev/null
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case21: worktree checked out on base branch skipped" "$([ "$rc" -eq 0 ] && [[ "$out" == *"checked out on base branch, skip"* && "$out" == *"worktrees removed (0)"* ]] && [ -d "$repo/.wt-on-base" ] && echo 0 || echo 1)"

# --- ケース22: squash-merged ブランチは git ancestor でないため温存される ---
repo="$(setup_repo)"
git -C "$repo" checkout -q -b feat-squash
echo "squash-content" > "$repo/sq.txt"
git -C "$repo" add sq.txt
git -C "$repo" commit -q -m "squash work"
git -C "$repo" checkout -q main
git -C "$repo" merge -q --squash feat-squash >/dev/null 2>&1
git -C "$repo" commit -q -m "squash feat-squash into main"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case22: squash-merged branch preserved (not git ancestor)" "$([ "$rc" -eq 0 ] && [[ "$out" == *"branches deleted (0)"* ]] && git -C "$repo" show-ref --verify -q refs/heads/feat-squash && echo 0 || echo 1)"

# --- ケース23: worktree を伴わない未マージ通常ブランチは温存される ---
repo="$(setup_repo)"
git -C "$repo" checkout -q -b feat-plain-unmerged
git -C "$repo" commit -q --allow-empty -m "plain unmerged work"
git -C "$repo" checkout -q main
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)" || rc=$?
check "case23: unmerged plain branch preserved" "$([ "$rc" -eq 0 ] && [[ "$out" == *"branches deleted (0)"* ]] && git -C "$repo" show-ref --verify -q refs/heads/feat-plain-unmerged && echo 0 || echo 1)"

# --- ケース24: --dry-run は削除予定 worktree のブランチも would delete として投影し実体は残す ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q -b feat-dry-proj "$repo/.wt-dry-proj" >/dev/null
git -C "$repo/.wt-dry-proj" commit -q --allow-empty -m "dry proj work"
git -C "$repo" merge -q --no-ff feat-dry-proj -m "merge feat-dry-proj"
rc=0
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main --dry-run 2>&1)" || rc=$?
check "case24: dry-run projects branch deletion for would-remove worktree" "$([ "$rc" -eq 0 ] && [[ "$out" == *"would remove"* && "$out" == *"feat-dry-proj (would delete)"* && "$out" == *"branches deleted (1)"* ]] && echo 0 || echo 1)"
check "case24: dry-run projection leaves worktree and branch intact" "$([ -d "$repo/.wt-dry-proj" ] && git -C "$repo" show-ref --verify -q refs/heads/feat-dry-proj && echo 0 || echo 1)"

echo
echo "PASS=$pass FAIL=$fail"
[ "$fail" -eq 0 ]
