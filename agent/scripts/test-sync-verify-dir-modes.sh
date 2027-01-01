#!/usr/bin/env bash
# Regression tests for sync-verify.sh の live-symlink-dir / live-regular-file / host-symlink mode と SYNC_VERIFY_ONLY
# (primeagent-max-customize T11)。様式: test-sync-verify-live-root.sh 準拠(mktemp -d 隔離 / [OK]・[FAIL] /
# total_fail 集計 / trap による後片付け)。実際の $HOME・リポジトリには触れない — 使い捨ての fake repo
# (sync-verify.sh のコピー + 専用 manifest)と fake HOME を都度組み立てる。
# 期待文字列中の $HOME は sync-verify.sh が manifest の表記のまま出力するリテラルなので single quote(SC2016)。
# shellcheck disable=SC2016
set -euo pipefail

unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY \
  GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT \
  GIT_CONFIG_SYSTEM SYNC_VERIFY_LIVE_ROOT SYNC_VERIFY_ONLY
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_ATTR_NOSYSTEM=1

here="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
total_fail=0
section() { echo; echo "=== $1 ==="; }
check() { # check <desc> <cond: 0=pass>
  if [ "$2" -eq 0 ]; then
    echo "[OK] $1"
  else
    echo "[FAIL] $1"
    total_fail=$((total_fail + 1))
  fi
}
has() { [[ "$out" == *"$1"* ]] && echo 0 || echo 1; }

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

REPO="$WORK/repo"
FH="$WORK/home"
mkdir -p "$REPO/agent/scripts" "$REPO/shared/a" "$REPO/shared/b" "$REPO/shared/unlisted" \
  "$REPO/own/p1" "$REPO/own/nomarker" "$FH"
cp "$here/sync-verify.sh" "$REPO/agent/scripts/sync-verify.sh"
touch "$REPO/own/p1/SKILL.md" "$REPO/shared/file.txt"
printf '# comment\n a # trailing comment\n\nb\n' >"$REPO/list.txt"

write_manifest() { # <list file> <second source dir>
  cat >"$REPO/agent/sync-manifest.json" <<EOF
{
  "entries": [
    {
      "name": "dir",
      "targets": {
        "eco": {
          "path": "\$HOME/d",
          "mode": "live-symlink-dir",
          "sources": [{ "dir": "shared", "list": "$1" }, { "dir": "$2", "marker": "SKILL.md" }]
        }
      }
    },
    {
      "name": "file",
      "targets": { "eco": { "path": "\$HOME/settings.json", "mode": "live-regular-file", "perm": "600" } }
    },
    {
      "name": "other",
      "canonical": "shared/file.txt",
      "targets": { "other-eco": { "path": "\$HOME/other.txt", "mode": "live-symlink" } }
    },
    {
      "name": "memory",
      "canonical": "\$HOME/.agent/memory",
      "targets": { "eco": { "path": "\$HOME/.eco/memory", "mode": "host-symlink" } }
    }
  ]
}
EOF
}
write_manifest list.txt own

run() {
  status=0
  out="$(cd "$WORK" && env HOME="$FH" bash "$REPO/agent/scripts/sync-verify.sh" 2>&1)" || status=$?
}
good_layout() {
  chmod -R u+w "${FH:?}" 2>/dev/null || true
  rm -rf "${FH:?}"/* "$FH"/.[!.]* 2>/dev/null || true
  mkdir -p "$FH/d"
  ln -s "$REPO/shared/a" "$FH/d/a"
  ln -s "$REPO/shared/b" "$FH/d/b"
  ln -s "$REPO/own/p1" "$FH/d/p1"
  printf '{}\n' >"$FH/settings.json"
  chmod 600 "$FH/settings.json"
  ln -s "$REPO/shared/file.txt" "$FH/other.txt"
  mkdir -p "$FH/.agent/memory" "$FH/.eco"
  ln -s "$FH/.agent/memory" "$FH/.eco/memory"
}

section "正常系: 期待エントリが揃い、settings.json が 0600 の通常ファイル"
good_layout
echo user >"$FH/d/user-file"
ln -s /etc/hostname "$FH/d/foreign-link"
run
check "exit 0" "$([ "$status" -eq 0 ] && echo 0 || echo 1)"
check "list の各名前(コメント・空白除去後 a, b)が live-symlink として PASS" "$([[ "$out" == *'PASS: dir/eco: $HOME/d/a -> shared/a'* && "$out" == *'PASS: dir/eco: $HOME/d/b -> shared/b'* ]] && echo 0 || echo 1)"
check "marker を持つディレクトリ(p1)だけが期待集合に入る" "$([[ "$out" == *'$HOME/d/p1 -> own/p1'* && "$out" != *nomarker* && "$out" != *unlisted* ]] && echo 0 || echo 1)"
check "ディレクトリ行 PASS(利用者の実ファイル・リポジトリ外 symlink は無視)" "$(has 'PASS: dir/eco: $HOME/d は実ディレクトリ(古いエントリ無し)')"
check "live-regular-file PASS" "$(has 'PASS: file/eco: $HOME/settings.json は通常ファイル (perm 600)')"

section "live-symlink-dir: 古いエントリ・欠落・ディレクトリ自体が symlink"
good_layout
ln -s "$REPO/shared/unlisted" "$FH/d/unlisted"
run
check "期待集合に無いリポジトリ向け symlink は FAIL(名前を列挙)" "$([[ "$status" -eq 1 && "$out" == *'FAIL: dir/eco: $HOME/d にリポジトリ側で不要になったsymlinkが残っている: unlisted'* ]] && echo 0 || echo 1)"
good_layout
rm "$FH/d/b"
run
check "期待エントリの欠落は FAIL" "$([[ "$status" -eq 1 && "$out" == *'FAIL: dir/eco: $HOME/d/b が存在しない'* ]] && echo 0 || echo 1)"
good_layout
rm -rf "$FH/d"
ln -s "$REPO/shared" "$FH/d"
run
check "ディレクトリ自体が symlink(旧レイアウト)は FAIL" "$(has 'FAIL: dir/eco: $HOME/d は実ディレクトリではない')"

section "live-symlink-dir: sources の不整合は error 行として FAIL(他 entry の検査は続行)"
good_layout
printf 'a\nmissing\n' >"$REPO/bad-list.txt"
write_manifest bad-list.txt own
run
check "list が存在しない名前を挙げると FAIL" "$([[ "$status" -eq 1 && "$out" == *"FAIL: dir/eco: bad-list.txt names 'missing' but shared/missing does not exist"* ]] && echo 0 || echo 1)"
check "他 entry(file)は検査が続く" "$(has 'PASS: file/eco:')"
mkdir -p "$REPO/dup/a"
touch "$REPO/dup/a/SKILL.md"
write_manifest list.txt dup
run
check "同名が複数 source にあると FAIL" "$(has 'FAIL: dir/eco: entry names in more than one source: a')"
printf 'a\na\nb\n' >"$REPO/intra-dup-list.txt"
write_manifest intra-dup-list.txt own
run
check "同一 list 内の重複エントリも FAIL" "$([[ "$status" -eq 1 && "$out" == *'FAIL: dir/eco: entry names in more than one source: a'* ]] && echo 0 || echo 1)"
check "同一 list 内重複でも他 entry(file)は検査が続く" "$(has 'PASS: file/eco:')"
ln -s $'../gone|bad\ninjected' "$REPO/shared/dangling-entry"
printf 'a\ndangling-entry\n' >"$REPO/dangling-list.txt"
write_manifest dangling-list.txt own
run
check "list がリポジトリ内 dangling symlink を挙げると専用メッセージで FAIL(ターゲット文字列を漏らさない)" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL: dir/eco: dangling-list.txt names 'dangling-entry' which is a dangling symlink under shared"* \
  && "$out" != *'does not exist'* && "$out" != *'injected'* ]] && echo 0 || echo 1)"
check "list 内 dangling symlink でも他 entry(file)は検査が続く" "$(has 'PASS: file/eco:')"
rm -f "$REPO/shared/dangling-entry"
write_manifest list.txt own

section "live-regular-file: symlink / perm 違い / 不在"
good_layout
rm "$FH/settings.json"
ln -s "$REPO/shared/file.txt" "$FH/settings.json"
run
check "symlink は FAIL" "$(has 'FAIL: file/eco: $HOME/settings.json がsymlinkになっている')"
good_layout
chmod 644 "$FH/settings.json"
run
check "perm 644 は FAIL" "$(has 'FAIL: file/eco: $HOME/settings.json のpermが 644 (期待値 600)')"
good_layout
rm "$FH/settings.json"
run
check "不在は FAIL" "$(has 'FAIL: file/eco: $HOME/settings.json が存在しないか通常ファイルではない')"

section "dangling symlink: live-symlink / live-symlink-dir を実体不在と区別して診断する"
good_layout
ln -sfn "$REPO/shared/gone" "$FH/other.txt"
run
check "live-symlink: dangling は専用診断で FAIL(リンク先を表示、「存在しない(実行漏れ)」には落ちない)" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: other/other-eco: $HOME/other.txt はdangling symlink'* && "$out" == *"$REPO/shared/gone"* \
  && "$out" != *'$HOME/other.txt が存在しない'* ]] && echo 0 || echo 1)"
good_layout
rm "$FH/other.txt"
run
check "live-symlink: 完全な不在は従来どおり「存在しない」(dangling 診断と混同しない)" "$([[ \
  "$out" == *'FAIL: other/other-eco: $HOME/other.txt が存在しない'* && "$out" != *dangling* ]] && echo 0 || echo 1)"
good_layout
rm "$FH/d/b"
ln -s "$REPO/shared/gone" "$FH/d/b"
run
check "live-symlink-dir: 期待エントリが dangling なら live-symlink 行が dangling FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: dir/eco: $HOME/d/b はdangling symlink'* ]] && echo 0 || echo 1)"
check "live-symlink-dir: 期待エントリの dangling を stale 行で二重報告しない" "$([[ \
  "$out" != *'不要になったsymlink'* ]] && echo 0 || echo 1)"
good_layout
ln -s "$REPO/shared/removed" "$FH/d/old"
ln -s "$REPO/shared/removed" "$FH/d/.hidden-old"
run
check "live-symlink-dir: リポジトリ向けの dangling stale は (dangling) 付きで列挙(dotfile も対象)" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: dir/eco: $HOME/d にリポジトリ側で不要になったsymlinkが残っている:'*'old(dangling)'* \
  && "$out" == *'.hidden-old(dangling)'* ]] && echo 0 || echo 1)"
good_layout
ln -s /nonexistent-sync-verify-target "$FH/d/foreign-dangling"
run
check "live-symlink-dir: リポジトリ外向けの dangling は利用者所有として無視(偽陽性なし、exit 0)" "$([ "$status" -eq 0 ] && echo 0 || echo 1)"
good_layout
rm -rf "$FH/d"
ln -s /nonexistent-sync-verify-target "$FH/d"
run
check "live-symlink-dir: ディレクトリ自体が dangling symlink なら専用診断で FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: dir/eco: $HOME/d はdangling symlink'* ]] && echo 0 || echo 1)"
good_layout
run
check "dangling 追加後も正常レイアウトは exit 0 / FAIL 無し(回帰なし)" "$([[ "$status" -eq 0 && "$out" != *FAIL* ]] && echo 0 || echo 1)"

section "host-symlink: リポジトリ外のホスト専用正典(共有記憶ストア)への symlink"
good_layout
run
check "正常系は PASS" "$(has 'PASS: memory/eco: $HOME/.eco/memory -> $HOME/.agent/memory')"
good_layout
ln -sfn ../.agent/memory "$FH/.eco/memory"
run
check "相対 symlink(agent-memory-link.sh の形式)も解決後の同一性で PASS" "$(has 'PASS: memory/eco: $HOME/.eco/memory -> $HOME/.agent/memory')"
good_layout
rm "$FH/.eco/memory"
mkdir -p "$FH/.eco/memory"
run
check "実ディレクトリのままなら FAIL" "$([[ "$status" -eq 1 && "$out" == *'FAIL: memory/eco: $HOME/.eco/memory はsymlinkではない'* ]] && echo 0 || echo 1)"
good_layout
mkdir -p "$FH/elsewhere"
ln -sfn "$FH/elsewhere" "$FH/.eco/memory"
run
check "別の場所を指す symlink は FAIL" "$(has 'FAIL: memory/eco: $HOME/.eco/memory は $HOME/.agent/memory ではなく')"
good_layout
rm "$FH/.eco/memory"
run
check "不在は FAIL" "$(has 'FAIL: memory/eco: $HOME/.eco/memory が存在しない')"
good_layout
rm -rf "$FH/.agent/memory"
mkdir -p "$FH/real-store"
ln -s "$FH/real-store" "$FH/.agent/memory"
ln -sfn "$FH/.agent/memory" "$FH/.eco/memory"
run
check "正典自体が symlink なら FAIL" "$(has 'FAIL: memory/eco: canonical $HOME/.agent/memory が実ディレクトリではない')"
good_layout
rm -rf "$FH/.agent"
run
check "正典不在なら FAIL" "$(has 'FAIL: memory/eco: canonical $HOME/.agent/memory が実ディレクトリではない')"

section "SYNC_VERIFY_ONLY"
good_layout
rm "$FH/other.txt"
status=0
out="$(cd "$WORK" && env HOME="$FH" SYNC_VERIFY_ONLY=eco bash "$REPO/agent/scripts/sync-verify.sh" 2>&1)" || status=$?
check "指定 ecosystem だけを検査(other-eco の FAIL は出ない、exit 0)" "$([[ "$status" -eq 0 && "$out" != *other* ]] && echo 0 || echo 1)"
status=0
out="$(cd "$WORK" && env HOME="$FH" bash "$REPO/agent/scripts/sync-verify.sh" 2>&1)" || status=$?
check "未指定なら other-eco も検査される(FAIL、exit 1)" "$([[ "$status" -eq 1 && "$out" == *'FAIL: other/other-eco'* ]] && echo 0 || echo 1)"
status=0
out="$(cd "$WORK" && env HOME="$FH" SYNC_VERIFY_ONLY=nope bash "$REPO/agent/scripts/sync-verify.sh" 2>&1)" || status=$?
check "該当 target が無い ecosystem 指定は exit 1(沈黙 PASS しない)" "$([[ "$status" -eq 1 && "$out" == *'SYNC_VERIFY_ONLY=nope'* ]] && echo 0 || echo 1)"

section "空白を含む HOME パス: live-symlink / live-symlink-dir / host-symlink / live-regular-file"
FH_SPACE="$WORK/home with space"
mkdir -p "$FH_SPACE/d" "$FH_SPACE/.agent/memory" "$FH_SPACE/.eco"
ln -s "$REPO/shared/a" "$FH_SPACE/d/a"
ln -s "$REPO/shared/b" "$FH_SPACE/d/b"
ln -s "$REPO/own/p1" "$FH_SPACE/d/p1"
printf '{}\n' >"$FH_SPACE/settings.json"
chmod 600 "$FH_SPACE/settings.json"
ln -s "$REPO/shared/file.txt" "$FH_SPACE/other.txt"
ln -s "$FH_SPACE/.agent/memory" "$FH_SPACE/.eco/memory"
status=0
out="$(cd "$WORK" && env HOME="$FH_SPACE" bash "$REPO/agent/scripts/sync-verify.sh" 2>&1)" || status=$?
check "空白を含む HOME でも全モード PASS (exit 0)" "$([[ "$status" -eq 0 && "$out" != *FAIL* ]] && echo 0 || echo 1)"
check "空白を含む HOME: live-symlink / live-symlink-dir PASS" "$([[ \
  "$out" == *'PASS: dir/eco: $HOME/d/a -> shared/a'* \
  && "$out" == *'PASS: dir/eco: $HOME/d は実ディレクトリ(古いエントリ無し)'* \
  && "$out" == *'PASS: other/other-eco: $HOME/other.txt -> shared/file.txt'* ]] && echo 0 || echo 1)"
check "空白を含む HOME: host-symlink / live-regular-file PASS" "$([[ \
  "$out" == *'PASS: memory/eco: $HOME/.eco/memory -> $HOME/.agent/memory'* \
  && "$out" == *'PASS: file/eco: $HOME/settings.json は通常ファイル (perm 600)'* ]] && echo 0 || echo 1)"

section "circular symlink (ELOOP vs ENOENT): live-symlink / host-symlink / live-symlink-dir"
good_layout
rm -f "$FH/other.txt"
ln -s "$FH/other-loop-b" "$FH/other.txt"
ln -s "$FH/other.txt" "$FH/other-loop-b"
run
check "live-symlink: 循環symlinkは ELOOP として診断し dangling/不在と区別する" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: other/other-eco: $HOME/other.txt'* && "$out" == *ELOOP* \
  && "$out" != *dangling* && "$out" != *'$HOME/other.txt が存在しない'* ]] && echo 0 || echo 1)"

good_layout
rm -f "$FH/.eco/memory"
ln -s "$FH/.eco/mem-loop" "$FH/.eco/memory"
ln -s "$FH/.eco/memory" "$FH/.eco/mem-loop"
run
check "host-symlink: 循環symlinkは ELOOP として診断する" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: memory/eco: $HOME/.eco/memory'* && "$out" == *ELOOP* \
  && "$out" != *dangling* ]] && echo 0 || echo 1)"

good_layout
rm -rf "$FH/d"
ln -s "$FH/d-loop" "$FH/d"
ln -s "$FH/d" "$FH/d-loop"
run
check "live-symlink-dir: ディレクトリ自体が循環symlinkなら ELOOP として診断する" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: dir/eco: $HOME/d'* && "$out" == *ELOOP* \
  && "$out" != *dangling* ]] && echo 0 || echo 1)"

good_layout
rm -f "$FH/d/b"
ln -s "$FH/d/b-loop" "$FH/d/b"
ln -s "$FH/d/b" "$FH/d/b-loop"
run
check "live-symlink-dir: 期待エントリの循環symlinkは ELOOP FAIL(stale 二重報告なし)" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: dir/eco: $HOME/d/b'* && "$out" == *ELOOP* \
  && "$out" != *'不要になったsymlink'* ]] && echo 0 || echo 1)"

good_layout
ln -s loop-b "$REPO/shared/loop-a"
ln -s loop-a "$REPO/shared/loop-b"
ln -s "$REPO/shared/loop-a" "$FH/d/stale-loop"
run
check "live-symlink-dir: リポジトリ内の循環symlinkを指す stale symlink は (loop) 付きで検出" "$([[ \
  "$status" -eq 1 && "$out" == *'不要になったsymlinkが残っている:'*'stale-loop(loop)'* ]] && echo 0 || echo 1)"
rm -f "$REPO/shared/loop-a" "$REPO/shared/loop-b"

section "live-symlink-dir: 相対パスによる古い repo symlink 検出 (外部相対 symlink への偽陽性なし)"
good_layout
mkdir -p "$FH/user-real-dir"
ln -s ../../repo/shared/unlisted "$FH/d/rel-unlisted"
ln -s ../../repo/shared/removed "$FH/d/rel-dangling"
ln -s ../user-rel-target "$FH/d/user-rel-dangling"
ln -s ../user-real-dir "$FH/d/user-rel-live"
run
check "相対パスの stale repo symlink (実在・dangling とも) を検出し、外部相対 symlink には偽陽性しない" "$([[ \
  "$status" -eq 1 && "$out" == *'不要になったsymlinkが残っている:'*'rel-dangling(dangling)'* \
  && "$out" == *'rel-unlisted'* && "$out" != *'user-rel-dangling'* && "$out" != *'user-rel-live'* ]] && echo 0 || echo 1)"
rm -f "$FH/d/rel-unlisted" "$FH/d/rel-dangling"
run
check "外部相対 symlink のみ残る場合は exit 0 (偽陽性なし)" "$([ "$status" -eq 0 ] && echo 0 || echo 1)"

section "path-traversal (..) rejection: list.txt と canonical (host-symlink は対象外)"
good_layout
printf 'a\n../own/p1\n' >"$REPO/trav-list.txt"
write_manifest trav-list.txt own
run
check "list.txt 内の .. トラバーサル (../own/p1) を拒否し他 entry は続行" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: dir/eco:'* && "$out" == *traversal* && "$out" == *'PASS: file/eco:'* ]] && echo 0 || echo 1)"
printf 'a\n../../outside\n' >"$REPO/trav-list2.txt"
write_manifest trav-list2.txt own
run
check "list.txt 内の repo 外 .. トラバーサル (../../outside) を拒否" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: dir/eco:'* && "$out" == *traversal* ]] && echo 0 || echo 1)"

cat >"$REPO/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "trav",
      "canonical": "../outside",
      "targets": { "eco": { "path": "$HOME/other.txt", "mode": "live-symlink" } }
    },
    {
      "name": "memory",
      "canonical": "$HOME/.agent/memory",
      "targets": { "eco": { "path": "$HOME/.eco/memory", "mode": "host-symlink" } }
    }
  ]
}
EOF
run
check "live-symlink の canonical .. トラバーサルを拒否し host-symlink は影響を受けず PASS" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: trav/eco:'* && "$out" == *traversal* \
  && "$out" == *'PASS: memory/eco: $HOME/.eco/memory -> $HOME/.agent/memory'* ]] && echo 0 || echo 1)"
write_manifest list.txt own
good_layout

section "UTF-8 non-ASCII preservation: live-symlink-dir / live-symlink / live-regular-file"
mkdir -p "$REPO/shared/日本語スキル" "$FH/d-utf8"
printf '日本語スキル\n' >"$REPO/utf8-list.txt"
printf '設定値\n' >"$REPO/shared/設定-café.txt"
cat >"$REPO/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "utf8dir",
      "targets": {
        "eco": {
          "path": "$HOME/d-utf8",
          "mode": "live-symlink-dir",
          "sources": [{ "dir": "shared", "list": "utf8-list.txt" }]
        }
      }
    },
    {
      "name": "utf8file",
      "canonical": "shared/設定-café.txt",
      "targets": { "eco": { "path": "$HOME/設定-café.txt", "mode": "live-symlink" } }
    },
    {
      "name": "utf8reg",
      "targets": { "eco": { "path": "$HOME/reg-日本語.json", "mode": "live-regular-file", "perm": "600" } }
    }
  ]
}
EOF
ln -s "$REPO/shared/日本語スキル" "$FH/d-utf8/日本語スキル"
ln -s "$REPO/shared/設定-café.txt" "$FH/設定-café.txt"
printf '{"note":"日本語 — café"}\n' >"$FH/reg-日本語.json"
chmod 600 "$FH/reg-日本語.json"
run
check "UTF-8 non-ASCII エントリが全モードで PASS (exit 0)" "$([[ \
  "$status" -eq 0 && "$out" == *'PASS: utf8dir/eco: $HOME/d-utf8/日本語スキル -> shared/日本語スキル'* \
  && "$out" == *'PASS: utf8file/eco: $HOME/設定-café.txt -> shared/設定-café.txt'* \
  && "$out" == *'PASS: utf8reg/eco: $HOME/reg-日本語.json は通常ファイル (perm 600)'* ]] && echo 0 || echo 1)"
mkdir -p "$REPO/shared/古い日本語"
ln -s "$REPO/shared/古い日本語" "$FH/d-utf8/古い日本語"
run
check "UTF-8 non-ASCII の stale repo symlink を検出して FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'不要になったsymlinkが残っている:'*'古い日本語'* ]] && echo 0 || echo 1)"

section ">100-entry live-symlink-dir: 120 entries scale + stale/missing detection"
mkdir -p "$REPO/many-shared" "$FH/d-many"
: >"$REPO/many-list.txt"
for idx in $(seq -w 1 120); do
  mkdir -p "$REPO/many-shared/item-$idx"
  printf 'item-%s\n' "$idx" >>"$REPO/many-list.txt"
  ln -s "$REPO/many-shared/item-$idx" "$FH/d-many/item-$idx"
done
cat >"$REPO/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "many",
      "targets": {
        "eco": {
          "path": "$HOME/d-many",
          "mode": "live-symlink-dir",
          "sources": [{ "dir": "many-shared", "list": "many-list.txt" }]
        }
      }
    }
  ]
}
EOF
run
check ">100-entry (120件) live-symlink-dir が PASS (exit 0)" "$([[ \
  "$status" -eq 0 && "$out" == *'PASS: many/eco: $HOME/d-many は実ディレクトリ(古いエントリ無し)'* \
  && "$out" == *'PASS: many/eco: $HOME/d-many/item-120 -> many-shared/item-120'* ]] && echo 0 || echo 1)"
mkdir -p "$REPO/many-shared/item-extra-121"
ln -s "$REPO/many-shared/item-extra-121" "$FH/d-many/item-extra-121"
run
check ">100-entry で 1件 stale を検出して FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'不要になったsymlinkが残っている:'*'item-extra-121'* ]] && echo 0 || echo 1)"
rm -f "$FH/d-many/item-extra-121" "$FH/d-many/item-075"
run
check ">100-entry で 1件欠落 (item-075) を検出して FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: many/eco: $HOME/d-many/item-075 が存在しない'* ]] && echo 0 || echo 1)"
write_manifest list.txt own
good_layout

section "type-overwrite / FIFO / hardlink: live-regular-file & live-symlink-dir"
good_layout
rm -f "$FH/settings.json"
mkdir -p "$FH/settings.json"
run
check "dir-overwrites-file (live-regular-file が実ディレクトリ) は FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: file/eco: $HOME/settings.json が存在しないか通常ファイルではない'* ]] && echo 0 || echo 1)"

good_layout
rm -rf "$FH/d"
printf 'not-a-dir\n' >"$FH/d"
run
check "file-overwrites-dir (live-symlink-dir が通常ファイル) は FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: dir/eco: $HOME/d は実ディレクトリではない'* ]] && echo 0 || echo 1)"

good_layout
rm -f "$FH/settings.json"
mkfifo "$FH/settings.json"
status=0
out="$(cd "$WORK" && env HOME="$FH" timeout 5s bash "$REPO/agent/scripts/sync-verify.sh" 2>&1)" || status=$?
check "FIFO at live-regular-file はハングせず即座に FAIL (rc=1, rc!=124)" "$([[ \
  "$status" -eq 1 && "$status" -ne 124 && "$out" == *'FAIL: file/eco: $HOME/settings.json が存在しないか通常ファイルではない'* ]] && echo 0 || echo 1)"

good_layout
ln "$FH/settings.json" "$FH/settings-hardlink.json"
run
check "hardlink (st_nlink=2) on live-regular-file は FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: file/eco: $HOME/settings.json がハードリンクされている(st_nlink=2'* ]] && echo 0 || echo 1)"

section "live-regular-file: special perm bits & invalid octal perm"
for bad_perm in 1600 0400 0640 0666; do
  good_layout
  chmod "$bad_perm" "$FH/settings.json"
  expected_shown="${bad_perm#0}"
  run
  check "live-regular-file perm $bad_perm は FAIL (のpermが $expected_shown)" "$([[ \
    "$status" -eq 1 && "$out" == *"FAIL: file/eco: \$HOME/settings.json のpermが ${expected_shown} (期待値 600)"* ]] && echo 0 || echo 1)"
done
for special_perm in 2600 4600; do
  good_layout
  chmod "$special_perm" "$FH/settings.json" 2>/dev/null || true
  actual_perm="$(stat -c %a -- "$FH/settings.json" 2>/dev/null || stat -f %Lp -- "$FH/settings.json" 2>/dev/null || true)"
  if [ "$actual_perm" = "$special_perm" ]; then
    run
    check "live-regular-file special perm $special_perm は FAIL (のpermが $special_perm)" "$([[ \
      "$status" -eq 1 && "$out" == *"FAIL: file/eco: \$HOME/settings.json のpermが ${special_perm} (期待値 600)"* ]] && echo 0 || echo 1)"
  fi
done
good_layout
cat >"$REPO/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "file",
      "targets": { "eco": { "path": "$HOME/settings.json", "mode": "live-regular-file", "perm": "999" } }
    }
  ]
}
EOF
run
check "invalid octal perm '999' は FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL: file/eco: manifest の perm '999' が不正な8進数"* ]] && echo 0 || echo 1)"
write_manifest list.txt own

section "host-symlink: dangling / regular-file / non-dir canonical / ELOOP canonical"
good_layout
ln -sfn "$FH/nonexistent-store" "$FH/.eco/memory"
run
check "host-symlink: dangling symlink は専用診断で FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: memory/eco: $HOME/.eco/memory はdangling symlink'* ]] && echo 0 || echo 1)"

good_layout
rm -f "$FH/.eco/memory"
printf 'not-a-symlink\n' >"$FH/.eco/memory"
run
check "host-symlink: 通常ファイル自体は symlink ではないとして FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: memory/eco: $HOME/.eco/memory はsymlinkではない'* ]] && echo 0 || echo 1)"

good_layout
printf 'regular-target\n' >"$FH/regular-target"
ln -sfn "$FH/regular-target" "$FH/.eco/memory"
run
check "host-symlink: 通常ファイルを指す symlink (ENOTDIR) は配線ミスで FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: memory/eco: $HOME/.eco/memory は $HOME/.agent/memory ではなく'* && "$out" == *'配線ミス'* ]] && echo 0 || echo 1)"

good_layout
rm -rf "$FH/.agent/memory"
printf 'not-a-dir\n' >"$FH/.agent/memory"
run
check "host-symlink: canonical が通常ファイルなら FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: memory/eco: canonical $HOME/.agent/memory が実ディレクトリではない'* ]] && echo 0 || echo 1)"

good_layout
rm -rf "$FH/.agent"
ln -s "$FH/.agent-loop" "$FH/.agent"
ln -s "$FH/.agent" "$FH/.agent-loop"
run
check "host-symlink: canonical 解決中の ELOOP は ELOOP として FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: memory/eco: canonical $HOME/.agent/memory'* && "$out" == *'ELOOP'* ]] && echo 0 || echo 1)"

section "manifest strict JSON & schema rejection: BOM / Infinity / -Infinity / RecursionError / empty / unknown mode"
good_layout
python3 -I -B -c 'from pathlib import Path; import sys; Path(sys.argv[1]).write_bytes(b"\xef\xbb\xbf" + b"{\"entries\":[]}\n")' "$REPO/agent/sync-manifest.json"
run
check "manifest UTF-8 BOM を拒否して FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: manifest のパースに失敗した:'*'UTF-8 BOM'* ]] && echo 0 || echo 1)"

printf '{"entries": [], "bad": Infinity}\n' >"$REPO/agent/sync-manifest.json"
run
check "manifest Infinity 定数を拒否して FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: manifest のパースに失敗した:'*"non-standard JSON constant 'Infinity'"* ]] && echo 0 || echo 1)"

printf '{"entries": [], "bad": -Infinity}\n' >"$REPO/agent/sync-manifest.json"
run
check "manifest -Infinity 定数を拒否して FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: manifest のパースに失敗した:'*"non-standard JSON constant '-Infinity'"* ]] && echo 0 || echo 1)"

python3 -I -B -c 'from pathlib import Path; import sys; d = 200000; Path(sys.argv[1]).write_text("{\"entries\":" + "[" * d + "]" * d + "}\n", encoding="utf-8")' "$REPO/agent/sync-manifest.json"
run
check "manifest 深ネスト RecursionError を拒否して FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: manifest のパースに失敗した:'*'JSON nesting depth exceeds limit'* ]] && echo 0 || echo 1)"

printf '{"entries": []}\n' >"$REPO/agent/sync-manifest.json"
run
check "manifest 空 entries: [] は FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: manifest から検証対象 entry を1件も抽出できなかった'* ]] && echo 0 || echo 1)"

cat >"$REPO/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "badmode",
      "targets": { "eco": { "path": "$HOME/x", "mode": "bogus-mode" } }
    }
  ]
}
EOF
run
check "未知の mode は FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL: badmode/eco: 未知のmode 'bogus-mode'"* ]] && echo 0 || echo 1)"

section "HOME='' & live-regular-file 不正パス要素 (\$HOME/../x, \$HOME//x)"
write_manifest list.txt own
good_layout
status=0
out="$(cd "$WORK" && env HOME="" bash "$REPO/agent/scripts/sync-verify.sh" 2>&1)" || status=$?
check "HOME='' で live-regular-file は FAIL" "$([[ \
  "$status" -eq 1 && "$out" == *'FAIL: file/eco: HOME が未設定のため $HOME/settings.json を検証できない'* ]] && echo 0 || echo 1)"

cat >"$REPO/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "badpath1",
      "targets": { "eco": { "path": "$HOME/../x", "mode": "live-regular-file", "perm": "600" } }
    },
    {
      "name": "badpath2",
      "targets": { "eco": { "path": "$HOME//x", "mode": "live-regular-file", "perm": "600" } }
    }
  ]
}
EOF
run
check 'live-regular-file の $HOME/../x と $HOME//x を不正なパス要素として拒否' "$([[ \
  "$status" -eq 1 \
  && "$out" == *'FAIL: badpath1/eco: $HOME/../x に不正なパス要素が含まれている'* \
  && "$out" == *'FAIL: badpath2/eco: $HOME//x に不正なパス要素が含まれている'* ]] && echo 0 || echo 1)"

section "sources[].{dir,list} & marker の .. traversal と list.txt 内 ELOOP"
good_layout
cat >"$REPO/agent/sync-manifest.json" <<'EOF'
{
  "entries": [
    {
      "name": "dir-trav",
      "targets": {
        "eco": {
          "path": "$HOME/d",
          "mode": "live-symlink-dir",
          "sources": [{ "dir": "../outside", "list": "list.txt" }]
        }
      }
    },
    {
      "name": "list-trav",
      "targets": {
        "eco": {
          "path": "$HOME/d",
          "mode": "live-symlink-dir",
          "sources": [{ "dir": "shared", "list": "../outside.txt" }]
        }
      }
    },
    {
      "name": "marker-trav",
      "targets": {
        "eco": {
          "path": "$HOME/d",
          "mode": "live-symlink-dir",
          "sources": [{ "dir": "own", "marker": "../SKILL.md" }]
        }
      }
    }
  ]
}
EOF
run
check "sources[].dir の .. traversal を拒否" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL: dir-trav/eco: source dir '../outside' escapes repository root"* ]] && echo 0 || echo 1)"
check "sources[].list の .. traversal を拒否" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL: list-trav/eco: source list '../outside.txt' escapes repository root"* ]] && echo 0 || echo 1)"
check "sources[].marker の .. traversal を拒否" "$([[ \
  "$status" -eq 1 && "$out" == *"FAIL: marker-trav/eco: invalid marker '../SKILL.md'"* ]] && echo 0 || echo 1)"

ln -s list-loop-b "$REPO/shared/list-loop-a"
ln -s list-loop-a "$REPO/shared/list-loop-b"
printf 'a\nlist-loop-a\n' >"$REPO/eloop-list.txt"
write_manifest eloop-list.txt own
good_layout
run
check "list.txt がリポジトリ内循環 symlink (ELOOP) を挙げると専用メッセージで FAIL(他 entry は続行)" "$([[ \
  "$status" -eq 1 \
  && "$out" == *"FAIL: dir/eco: eloop-list.txt names 'list-loop-a' which is a circular symlink (ELOOP) under shared"* \
  && "$out" == *'PASS: file/eco:'* ]] && echo 0 || echo 1)"
rm -f "$REPO/shared/list-loop-a" "$REPO/shared/list-loop-b"
write_manifest list.txt own
good_layout
echo "---"
if [ "$total_fail" -gt 0 ]; then
  echo "test-sync-verify-dir-modes: $total_fail 件のFAILあり"
  exit 1
fi
echo "test-sync-verify-dir-modes: 全テストPASS"
exit 0
