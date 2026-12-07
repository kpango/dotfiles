#!/usr/bin/env bash
# Regression tests for agent/scripts/gen-tool-agents.sh・gen-tool-system.sh (T5)。
# 様式: test-sync-verify-live-root.sh 準拠 (mktemp -d 隔離 / section() / [OK]・[FAIL] /
# total_fail 集計 / trap による後片付け)。
#
# 背景: 両generatorは command substitution (`generated="$(...)"`) が末尾改行を全て
# 剥ぎ取ってしまうため、`printf '%s' "$generated" > "$dst"` で書き出すと生成物が末尾改行
# 無しになる一方、commit済みの pi/agy 向け AGENTS.md・SYSTEM.md は(このリポジトリの
# Style Notesに合わせ)末尾改行1つを持つ。この不一致により `gen-*.sh --check` と
# sync-verify.sh が常時STALEを誤検出していた。修正は書き出し側で `printf '%s\n'` に
# 変更し、末尾改行ちょうど1つで揃えること。
#
# もう一つの回帰対象は引数検証: 両generatorは元々 `${2:-}` を素通しで見ていたため、
# `gen-tool-agents.sh pi --stdout` のような未知の第2引数が --check 扱いされず、
# 気づかれないまま書き込みモードへ倒れてしまっていた(オーケストレーターが実際に踏んだ事故)。
# 修正は受理形式([pi|agy|all] [--check]、計2引数まで)以外を早期にusage+exit 2する。
#
# 本テストは実際の生成物 (agent/harnesses/{pi,agy}/{AGENTS,SYSTEM}.md) を一切書き換えない:
# (a)(c) は --check のみで確認し、(b) は隔離した一時ディレクトリへ入力一式をコピーしてから
# 未知引数を渡し、コピー側のハッシュ/mtimeが変化しないことを確認する。
#
# usage: agent/scripts/test-gen-tool-md.sh
# exit: 0 = 全テストPASS, 1 = 1件以上FAIL
set -uo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
total_fail=0
section() { echo; echo "=== $1 ==="; }

check() { # check <desc> <cond: 0=pass>
  local desc="$1" cond="$2"
  if [ "$cond" -eq 0 ]; then
    echo "[OK] $desc"
  else
    echo "[FAIL] $desc"
    total_fail=$((total_fail + 1))
  fi
}

WORK="$(mktemp -d)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

# --- (b)用の隔離コピー: 実リポジトリのgeneratorと入力一式を$WORK配下に複製する -----------
# root解決 (`$(dirname "$0")/../..`) を成立させるため、agent/scripts/以下と、
# gen_oneが参照する core・supplement・生成先ファイルのみを同じ相対パスで複製する。
ISO="$WORK/iso"
mkdir -p "$ISO/agent/scripts" "$ISO/agent/harnesses/pi" "$ISO/agent/harnesses/agy"
cp "$ROOT/agent/scripts/gen-tool-agents.sh" "$ISO/agent/scripts/gen-tool-agents.sh"
cp "$ROOT/agent/scripts/gen-tool-system.sh" "$ISO/agent/scripts/gen-tool-system.sh"
cp "$ROOT/agent/scripts/gen-agents-md-for-pi.sh" "$ISO/agent/scripts/gen-agents-md-for-pi.sh"
cp "$ROOT/agent/scripts/gen-agents-md-for-agy.sh" "$ISO/agent/scripts/gen-agents-md-for-agy.sh"
cp "$ROOT/agent/scripts/gen-system-md-for-pi.sh" "$ISO/agent/scripts/gen-system-md-for-pi.sh"
cp "$ROOT/agent/scripts/gen-system-md-for-agy.sh" "$ISO/agent/scripts/gen-system-md-for-agy.sh"
# T15: both generators now source this lib; copy it too so the isolated (b) run works.
cp "$ROOT/agent/scripts/harness-check-lib.sh" "$ISO/agent/scripts/harness-check-lib.sh"
cp "$ROOT/agent/AGENTS.md" "$ISO/agent/AGENTS.md"
cp "$ROOT/agent/AGENTS-pi-supplement.md" "$ISO/agent/AGENTS-pi-supplement.md"
cp "$ROOT/agent/AGENTS-agy-supplement.md" "$ISO/agent/AGENTS-agy-supplement.md"
cp "$ROOT/agent/SYSTEM.md" "$ISO/agent/SYSTEM.md"
cp "$ROOT/agent/SYSTEM-pi-supplement.md" "$ISO/agent/SYSTEM-pi-supplement.md"
cp "$ROOT/agent/SYSTEM-agy-supplement.md" "$ISO/agent/SYSTEM-agy-supplement.md"
cp "$ROOT/agent/harnesses/pi/AGENTS.md" "$ISO/agent/harnesses/pi/AGENTS.md"
cp "$ROOT/agent/harnesses/agy/AGENTS.md" "$ISO/agent/harnesses/agy/AGENTS.md"
cp "$ROOT/agent/harnesses/pi/SYSTEM.md" "$ISO/agent/harnesses/pi/SYSTEM.md"
cp "$ROOT/agent/harnesses/agy/SYSTEM.md" "$ISO/agent/harnesses/agy/SYSTEM.md"

# ------------------------------------------------------------------
section "bash -n: generator本体・ラッパー・共通ライブラリの構文確認"
for s in \
  gen-tool-agents.sh \
  gen-tool-system.sh \
  harness-check-lib.sh \
  gen-agents-md-for-pi.sh \
  gen-agents-md-for-agy.sh \
  gen-system-md-for-pi.sh \
  gen-system-md-for-agy.sh; do
  rc=0
  bash -n "$ROOT/agent/scripts/$s" 2>/dev/null || rc=$?
  check "$s" "$rc"
done

# ------------------------------------------------------------------
# T18 Checker指摘(試行1の後退): harness_parse_tool_args()の最後の行が
# `[[ "$HARNESS_CHECK_FLAG" == "--check" ]] && HARNESS_CHECK_ONLY=1` という`&&`の
# ショートハンドで、check_flagが"--check"でない(=通常の書き込みモード)場合に
# `[[ ]]`自体の(偽の)終了statusをそのまま関数の戻り値にしてしまう。呼び出し側は
# `set -euo pipefail`下で`if`/`&&`/`||`に包まずトップレベルで呼ぶため、errexitが
# 書き込みモードの通常実行それ自体を(何も書き込まないまま)殺していた
# (`gen-tool-agents.sh all`が出力無し・exit 1で終わり、生成物が一切更新されない)。
#
# (a-0)/(a-1) は gen-tool-agents.sh の書き込みモード終了statusとstaleからの実更新を、
# (a-2) は gen-tool-system.sh のsupplement/core双方のstale検知・実更新を検査する。
section "(a-0)/(a-1) gen-tool-agents.sh: 書き込みモードの終了statusとstaleからの実更新"
MARKER_LINE="T18-mutation-marker-$$-$RANDOM"
cp "$ISO/agent/AGENTS-pi-supplement.md" "$ISO/agent/AGENTS-pi-supplement.md.orig"
printf '\n%s\n' "$MARKER_LINE" >> "$ISO/agent/AGENTS-pi-supplement.md"
pre_cond=0
if grep -qF "$MARKER_LINE" "$ISO/agent/harnesses/pi/AGENTS.md"; then
  pre_cond=1
fi
check "staleセットアップ直後はまだマーカーを含まない(前提の健全性)" "$pre_cond"

stale_rc=0
stale_out="$(cd "$ISO" && bash agent/scripts/gen-tool-agents.sh pi --check 2>&1)" || stale_rc=$?
cond=1; [ "$stale_rc" -eq 1 ] && cond=0
check "stale状態の gen-tool-agents.sh pi --check: exit 1" "$cond"
cond=1; [[ "$stale_out" == *"STALE"* ]] && cond=0
check "stale状態の gen-tool-agents.sh pi --check: STALEを報告する" "$cond"

write_status=0
(cd "$ISO" && bash agent/scripts/gen-tool-agents.sh pi >/dev/null 2>&1) || write_status=$?
check "gen-tool-agents.sh pi (書き込みモード): exit 0" "$write_status"
rc=0
grep -qF "$MARKER_LINE" "$ISO/agent/harnesses/pi/AGENTS.md" || rc=$?
check "書き込みモード後、生成物にマーカーが反映されている(staleからの実更新)" "$rc"

# supplementをマーカー追記前の状態に戻す — 以降の(a)(a')が汚染された状態で
# 「commit済みの現物と一致するはず」と誤って検査してしまわないようにする。
mv "$ISO/agent/AGENTS-pi-supplement.md.orig" "$ISO/agent/AGENTS-pi-supplement.md"

# ------------------------------------------------------------------
section "(a-2) gen-tool-system.sh: supplement/core変更のstale検知と実更新"
SYS_SUPP_MARKER="C48-system-supp-marker-$$-$RANDOM"
cp "$ISO/agent/SYSTEM-agy-supplement.md" "$ISO/agent/SYSTEM-agy-supplement.md.orig"
printf '\n%s\n' "$SYS_SUPP_MARKER" >> "$ISO/agent/SYSTEM-agy-supplement.md"
stale_sys_rc=0
stale_sys_out="$(cd "$ISO" && bash agent/scripts/gen-tool-system.sh agy --check 2>&1)" || stale_sys_rc=$?
cond=1; [ "$stale_sys_rc" -eq 1 ] && cond=0
check "stale状態の gen-tool-system.sh agy --check: exit 1" "$cond"
cond=1; [[ "$stale_sys_out" == *"STALE"* ]] && cond=0
check "stale状態の gen-tool-system.sh agy --check: STALEを報告する" "$cond"

write_sys_rc=0
(cd "$ISO" && bash agent/scripts/gen-tool-system.sh agy >/dev/null 2>&1) || write_sys_rc=$?
check "gen-tool-system.sh agy (書き込みモード): exit 0" "$write_sys_rc"
rc=0
grep -qF "$SYS_SUPP_MARKER" "$ISO/agent/harnesses/agy/SYSTEM.md" || rc=$?
check "gen-tool-system.sh agy 書き込み後、agy/SYSTEM.md にマーカー反映" "$rc"
mv "$ISO/agent/SYSTEM-agy-supplement.md.orig" "$ISO/agent/SYSTEM-agy-supplement.md"

SYS_CORE_MARKER="C48-system-core-marker-$$-$RANDOM"
cp "$ISO/agent/SYSTEM.md" "$ISO/agent/SYSTEM.md.orig"
printf '\n%s\n' "$SYS_CORE_MARKER" >> "$ISO/agent/SYSTEM.md"
write_sys_all_rc=0
(cd "$ISO" && bash agent/scripts/gen-tool-system.sh all >/dev/null 2>&1) || write_sys_all_rc=$?
check "gen-tool-system.sh all (core変更後の書き込みモード): exit 0" "$write_sys_all_rc"
rc_pi=0; grep -qF "$SYS_CORE_MARKER" "$ISO/agent/harnesses/pi/SYSTEM.md" || rc_pi=$?
rc_agy=0; grep -qF "$SYS_CORE_MARKER" "$ISO/agent/harnesses/agy/SYSTEM.md" || rc_agy=$?
check "core変更が pi/SYSTEM.md へ反映されている" "$rc_pi"
check "core変更が agy/SYSTEM.md へ反映されている" "$rc_agy"
mv "$ISO/agent/SYSTEM.md.orig" "$ISO/agent/SYSTEM.md"

# ------------------------------------------------------------------
section "(a) generatorの書き込み出力が末尾改行ちょうど1つで終わる"
# 隔離コピー側で実際に書き込みモードを走らせ、書いたファイルの末尾を検査する
# (実リポジトリのagent/harnesses/配下は一切触らない)。上の(a-0)〜(a-2)で変更した
# 生成物をここで全ツール分書き込み直し、以降の(a')(a-idemp)(b)がcommit済みの現物と一致する状態に戻す。
write_status_agents=0
write_status_system=0
(cd "$ISO" && bash agent/scripts/gen-tool-agents.sh all >/dev/null) || write_status_agents=$?
(cd "$ISO" && bash agent/scripts/gen-tool-system.sh all >/dev/null) || write_status_system=$?
check "gen-tool-agents.sh all (書き込みモード): exit 0" "$write_status_agents"
check "gen-tool-system.sh all (書き込みモード): exit 0" "$write_status_system"
for f in agent/harnesses/pi/AGENTS.md agent/harnesses/agy/AGENTS.md \
         agent/harnesses/pi/SYSTEM.md agent/harnesses/agy/SYSTEM.md; do
  tail2="$(tail -c 2 "$ISO/$f" | od -An -c | tr -d ' \n')"
  # 末尾2バイトが "\n\n"(改行2つ)ではなく、末尾1バイトが"\n"(改行1つ)であること。
  last1="$(tail -c 1 "$ISO/$f" | od -An -c | tr -d ' \n')"
  cond=1
  if [ "$last1" = '\n' ] && [ "$tail2" != '\n\n' ]; then
    cond=0
  fi
  check "$f は末尾改行ちょうど1つ" "$cond"
done

section "(a') 生成した内容がcommit済みの現物と一致する(往復確認)"
for f in agent/harnesses/pi/AGENTS.md agent/harnesses/agy/AGENTS.md \
         agent/harnesses/pi/SYSTEM.md agent/harnesses/agy/SYSTEM.md; do
  rc=0
  diff -q "$ISO/$f" "$ROOT/$f" >/dev/null 2>&1 || rc=$?
  check "$f はcommit済みの $ROOT/$f と完全一致" "$rc"
done

# ------------------------------------------------------------------
section "(a-idemp) 変更無し時の再生成はmtime・inodeを保持する(write-if-changed)"
for f in agent/harnesses/pi/AGENTS.md agent/harnesses/agy/AGENTS.md \
         agent/harnesses/pi/SYSTEM.md agent/harnesses/agy/SYSTEM.md; do
  touch -d '2025-01-01T00:00:00Z' "$ISO/$f"
done
before_pi_agents="$(stat -c '%Y %i' "$ISO/agent/harnesses/pi/AGENTS.md")"
before_agy_agents="$(stat -c '%Y %i' "$ISO/agent/harnesses/agy/AGENTS.md")"
before_pi_system="$(stat -c '%Y %i' "$ISO/agent/harnesses/pi/SYSTEM.md")"
before_agy_system="$(stat -c '%Y %i' "$ISO/agent/harnesses/agy/SYSTEM.md")"

idemp_agents_rc=0
idemp_system_rc=0
(cd "$ISO" && bash agent/scripts/gen-tool-agents.sh all >/dev/null 2>&1) || idemp_agents_rc=$?
(cd "$ISO" && bash agent/scripts/gen-tool-system.sh all >/dev/null 2>&1) || idemp_system_rc=$?
check "gen-tool-agents.sh all (no-op再生成): exit 0" "$idemp_agents_rc"
check "gen-tool-system.sh all (no-op再生成): exit 0" "$idemp_system_rc"

after_pi_agents="$(stat -c '%Y %i' "$ISO/agent/harnesses/pi/AGENTS.md")"
after_agy_agents="$(stat -c '%Y %i' "$ISO/agent/harnesses/agy/AGENTS.md")"
after_pi_system="$(stat -c '%Y %i' "$ISO/agent/harnesses/pi/SYSTEM.md")"
after_agy_system="$(stat -c '%Y %i' "$ISO/agent/harnesses/agy/SYSTEM.md")"

cond=1; [ "$before_pi_agents" = "$after_pi_agents" ] && cond=0
check "pi/AGENTS.md: no-op再生成でmtime・inode不変" "$cond"
cond=1; [ "$before_agy_agents" = "$after_agy_agents" ] && cond=0
check "agy/AGENTS.md: no-op再生成でmtime・inode不変" "$cond"
cond=1; [ "$before_pi_system" = "$after_pi_system" ] && cond=0
check "pi/SYSTEM.md: no-op再生成でmtime・inode不変" "$cond"
cond=1; [ "$before_agy_system" = "$after_agy_system" ] && cond=0
check "agy/SYSTEM.md: no-op再生成でmtime・inode不変" "$cond"

# ------------------------------------------------------------------
section "(a-perm) symlink先書き込み・0600モード保持・dangling symlink/入力欠損エラー"
SYM_DIR="$WORK/sym-target"
mkdir -p "$SYM_DIR"
REAL_TARGET="$SYM_DIR/pi-agents-real.md"
mv "$ISO/agent/harnesses/pi/AGENTS.md" "$REAL_TARGET"
chmod 0600 "$REAL_TARGET"
ln -s "$REAL_TARGET" "$ISO/agent/harnesses/pi/AGENTS.md"

PERM_MARKER="C48-perm-marker-$$-$RANDOM"
cp "$ISO/agent/AGENTS-pi-supplement.md" "$ISO/agent/AGENTS-pi-supplement.md.orig"
printf '\n%s\n' "$PERM_MARKER" >> "$ISO/agent/AGENTS-pi-supplement.md"

sym_rc=0
(cd "$ISO" && bash agent/scripts/gen-tool-agents.sh pi >/dev/null 2>&1) || sym_rc=$?
check "symlink経由の書き込みモード: exit 0" "$sym_rc"
cond=1; [ -L "$ISO/agent/harnesses/pi/AGENTS.md" ] && cond=0
check "書き込み後も生成先パスはsymlinkのまま保持される" "$cond"
rc=0; grep -qF "$PERM_MARKER" "$REAL_TARGET" || rc=$?
check "symlink先の正典ファイルに新内容が書き込まれる" "$rc"
real_mode="$(stat -c %a "$REAL_TARGET")"
cond=1; [ "$real_mode" = "600" ] && cond=0
check "symlink先の正典ファイルが 0600 モードを保持する (actual=$real_mode)" "$cond"

# restore clean pi/AGENTS.md & supplement
mv "$ISO/agent/AGENTS-pi-supplement.md.orig" "$ISO/agent/AGENTS-pi-supplement.md"
rm -f "$ISO/agent/harnesses/pi/AGENTS.md"
cp "$ROOT/agent/harnesses/pi/AGENTS.md" "$ISO/agent/harnesses/pi/AGENTS.md"

# dangling symlink must fail closed
mv "$ISO/agent/harnesses/agy/SYSTEM.md" "$WORK/agy-system.bak"
ln -s "$WORK/nonexistent-dangling-target.md" "$ISO/agent/harnesses/agy/SYSTEM.md"
dangling_rc=0
(cd "$ISO" && bash agent/scripts/gen-tool-system.sh agy >/dev/null 2>&1) || dangling_rc=$?
cond=1; [ "$dangling_rc" -ne 0 ] && cond=0
check "dangling symlink への書き込みは非0で失敗する (rc=$dangling_rc)" "$cond"
rm -f "$ISO/agent/harnesses/agy/SYSTEM.md"
mv "$WORK/agy-system.bak" "$ISO/agent/harnesses/agy/SYSTEM.md"

# missing/unreadable canonical source pre-check
mv "$ISO/agent/AGENTS-agy-supplement.md" "$WORK/AGENTS-agy-supplement.bak"
missing_src_rc=0
(cd "$ISO" && bash agent/scripts/gen-tool-agents.sh agy >/dev/null 2>&1) || missing_src_rc=$?
cond=1; [ "$missing_src_rc" -ne 0 ] && cond=0
check "欠損supplementに対する事前読み取り検査は非0で失敗する (rc=$missing_src_rc)" "$cond"
mv "$WORK/AGENTS-agy-supplement.bak" "$ISO/agent/AGENTS-agy-supplement.md"

# ------------------------------------------------------------------
section "(b) 未知引数(--stdout等)はusage+exit 2、生成物は一切書き換えない"
# 隔離コピーを基準にする: 同期済み現物のハッシュ/mtimeを記録してから、
# 未知引数を渡して差分が無いことを確認する。
before_hash_pi="$(sha256sum "$ISO/agent/harnesses/pi/AGENTS.md")"
before_mtime_pi="$(stat -c %Y "$ISO/agent/harnesses/pi/AGENTS.md")"

status=0
out="$(cd "$ISO" && bash agent/scripts/gen-tool-agents.sh pi --stdout 2>&1)" || status=$?
cond=1; [ "$status" -eq 2 ] && cond=0
check "gen-tool-agents.sh pi --stdout: exit 2" "$cond"
cond=1; [[ "$out" == *"usage:"* ]] && cond=0
check "gen-tool-agents.sh pi --stdout: usageをstderrに出す" "$cond"

after_hash_pi="$(sha256sum "$ISO/agent/harnesses/pi/AGENTS.md")"
after_mtime_pi="$(stat -c %Y "$ISO/agent/harnesses/pi/AGENTS.md")"
cond=1; [ "$before_hash_pi" = "$after_hash_pi" ] && cond=0
check "未知引数実行後もハッシュ不変" "$cond"
cond=1; [ "$before_mtime_pi" = "$after_mtime_pi" ] && cond=0
check "未知引数実行後もmtime不変" "$cond"

status2=0
(cd "$ISO" && bash agent/scripts/gen-tool-agents.sh foo >/dev/null 2>&1) || status2=$?
cond=1; [ "$status2" -eq 2 ] && cond=0
check "gen-tool-agents.sh foo: exit 2" "$cond"

status3=0
(cd "$ISO" && bash agent/scripts/gen-tool-agents.sh pi --check extra >/dev/null 2>&1) || status3=$?
cond=1; [ "$status3" -eq 2 ] && cond=0
check "gen-tool-agents.sh pi --check extra (3引数): exit 2" "$cond"

status4=0
(cd "$ISO" && bash agent/scripts/gen-tool-agents.sh --check pi >/dev/null 2>&1) || status4=$?
cond=1; [ "$status4" -eq 2 ] && cond=0
check "gen-tool-agents.sh --check pi (順序違い): exit 2" "$cond"

status5=0
out5="$(cd "$ISO" && bash agent/scripts/gen-tool-system.sh agy --xyz 2>&1)" || status5=$?
cond=1; [ "$status5" -eq 2 ] && cond=0
check "gen-tool-system.sh agy --xyz: exit 2" "$cond"
cond=1; [[ "$out5" == *"usage:"* ]] && cond=0
check "gen-tool-system.sh agy --xyz: usageをstderrに出す" "$cond"

# ------------------------------------------------------------------
section "(c) --check: 実リポジトリ4生成物・1引数省略形・欠損ターゲット検知"
for wrapper in gen-agents-md-for-pi gen-agents-md-for-agy gen-system-md-for-pi gen-system-md-for-agy; do
  status=0
  out="$(bash "$ROOT/agent/scripts/${wrapper}.sh" --check 2>&1)" || status=$?
  cond=1; [ "$status" -eq 0 ] && cond=0
  check "${wrapper}.sh --check: exit 0" "$cond"
  cond=1; [[ "$out" != *"STALE"* ]] && cond=0
  check "${wrapper}.sh --check: STALEを報告しない" "$cond"
done

short_a_rc=0
short_a_out="$(cd "$ISO" && bash agent/scripts/gen-tool-agents.sh --check 2>&1)" || short_a_rc=$?
cond=1; [ "$short_a_rc" -eq 0 ] && [[ "$short_a_out" != *"STALE"* ]] && cond=0
check "gen-tool-agents.sh --check (1引数省略形): exit 0 & no STALE" "$cond"

short_s_rc=0
short_s_out="$(cd "$ISO" && bash agent/scripts/gen-tool-system.sh --check 2>&1)" || short_s_rc=$?
cond=1; [ "$short_s_rc" -eq 0 ] && [[ "$short_s_out" != *"STALE"* ]] && cond=0
check "gen-tool-system.sh --check (1引数省略形): exit 0 & no STALE" "$cond"

mv "$ISO/agent/harnesses/pi/AGENTS.md" "$WORK/pi-agents-missing.bak"
miss_rc=0
miss_out="$(cd "$ISO" && bash agent/scripts/gen-tool-agents.sh pi --check 2>&1)" || miss_rc=$?
cond=1; [ "$miss_rc" -eq 1 ] && [[ "$miss_out" == *"STALE"* ]] && cond=0
check "欠損ターゲットの --check: exit 1 & STALE を報告する" "$cond"
mv "$WORK/pi-agents-missing.bak" "$ISO/agent/harnesses/pi/AGENTS.md"

# ------------------------------------------------------------------
section "(d) 一時ファイル(.tmp.*)の残留ゼロ確認"
leftover_tmps="$(find "$ISO" "$SYM_DIR" -name '.tmp.*' 2>/dev/null || true)"
cond=1; [ -z "$leftover_tmps" ] && cond=0
check "隔離実行ディレクトリ・symlink先ディレクトリに .tmp.* の残留が無い" "$cond"

echo
echo "---"
if [ "$total_fail" -gt 0 ]; then
  echo "test-gen-tool-md: $total_fail 件のFAILあり"
  exit 1
fi
echo "test-gen-tool-md: 全テストPASS"
exit 0
