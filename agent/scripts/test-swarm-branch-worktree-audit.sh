#!/usr/bin/env bash
# Regression tests for swarm-branch-worktree-audit.sh.
# 様式: swarm-loop/scripts/test-self-improve-register.sh 準拠
# (mktemp -d 隔離 / check() / PASS・FAIL 集計 / 失敗1件以上でexit 1)。
# 実リポジトリには一切触れない — 使い捨てのローカル git repo を都度組み立てて検証する。
set -uo pipefail

here="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REAL_SCRIPT="$here/swarm-branch-worktree-audit.sh"

WORK="$(mktemp -d)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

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
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)"
check "case1: merged worktree path reported as removed" "$([[ "$out" == *".wt-merged"* && "$out" == *"removed (1)"* ]] && echo 0 || echo 1)"
check "case1: merged branch reported as deleted" "$([[ "$out" == *"branches deleted (1)"* && "$out" == *"feat-merged"* ]] && echo 0 || echo 1)"
check "case1: worktree actually gone from disk" "$([ ! -d "$repo/.wt-merged" ] && echo 0 || echo 1)"
check "case1: branch actually gone" "$(git -C "$repo" show-ref --verify -q refs/heads/feat-merged && echo 1 || echo 0)"

# --- ケース2: worktree+branchが未マージ -> 両方とも温存される ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q -b feat-unmerged "$repo/.wt-unmerged" >/dev/null
git -C "$repo/.wt-unmerged" commit -q --allow-empty -m "unmerged work"
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)"
check "case2: unmerged worktree skipped, not removed" "$([[ "$out" == *"worktrees removed (0)"* ]] && echo 0 || echo 1)"
check "case2: unmerged branch skipped, not deleted" "$([[ "$out" == *"branches deleted (0)"* ]] && echo 0 || echo 1)"
check "case2: worktree still on disk" "$([ -d "$repo/.wt-unmerged" ] && echo 0 || echo 1)"
check "case2: branch still exists" "$(git -C "$repo" show-ref --verify -q refs/heads/feat-unmerged; echo $?)"

# --- ケース3: mainへマージ済みだが未コミット差分がある worktree -> 削除しない(データ喪失防止) ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q -b feat-dirty "$repo/.wt-dirty" >/dev/null
git -C "$repo/.wt-dirty" commit -q --allow-empty -m "dirty branch work"
git -C "$repo" merge -q --no-ff feat-dirty -m "merge feat-dirty"
echo "uncommitted" > "$repo/.wt-dirty/scratch.txt"
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)"
check "case3: dirty worktree skipped despite being merged" "$([[ "$out" == *"uncommitted changes"* ]] && echo 0 || echo 1)"
check "case3: worktree still on disk" "$([ -d "$repo/.wt-dirty" ] && echo 0 || echo 1)"
check "case3: branch still checked out, not force-deleted" "$(git -C "$repo" show-ref --verify -q refs/heads/feat-dirty; echo $?)"

# --- ケース4: worktreeを伴わない通常branchのみ、マージ済み -> 削除される ---
repo="$(setup_repo)"
git -C "$repo" branch feat-plain-merged
git -C "$repo" checkout -q feat-plain-merged
git -C "$repo" commit -q --allow-empty -m "plain branch work"
git -C "$repo" checkout -q main
git -C "$repo" merge -q --no-ff feat-plain-merged -m "merge feat-plain-merged"
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)"
check "case4: plain merged branch (no worktree) deleted" "$([[ "$out" == *"feat-plain-merged"* && "$out" == *"branches deleted (1)"* ]] && echo 0 || echo 1)"

# --- ケース5: --dry-run は何も削除しない ---
repo="$(setup_repo)"
git -C "$repo" worktree add -q -b feat-dryrun "$repo/.wt-dryrun" >/dev/null
git -C "$repo/.wt-dryrun" commit -q --allow-empty -m "dry-run work"
git -C "$repo" merge -q --no-ff feat-dryrun -m "merge feat-dryrun"
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main --dry-run 2>&1)"
check "case5: dry-run reports would-remove, not removed count" "$([[ "$out" == *"would remove"* ]] && echo 0 || echo 1)"
check "case5: dry-run leaves worktree on disk" "$([ -d "$repo/.wt-dryrun" ] && echo 0 || echo 1)"
check "case5: dry-run leaves branch intact" "$(git -C "$repo" show-ref --verify -q refs/heads/feat-dryrun; echo $?)"

# --- ケース6: base branch自体は(理論上マージ済み判定になっても)対象から除外される ---
repo="$(setup_repo)"
out="$(cd "$repo" && bash "$REAL_SCRIPT" --base main 2>&1)"
check "case6: base branch itself untouched" "$(git -C "$repo" show-ref --verify -q refs/heads/main; echo $?)"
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
check "case8: locked worktree branch still exists" "$(git -C "$repo" show-ref --verify -q refs/heads/feat-locked; echo $?)"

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
check "case12: release/v1X0 still exists (checked out in worktree)" "$(git -C "$repo" show-ref --verify -q refs/heads/release/v1X0; echo $?)"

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

echo
echo "PASS=$pass FAIL=$fail"
[ "$fail" -eq 0 ]
