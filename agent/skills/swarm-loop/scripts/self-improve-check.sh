#!/usr/bin/env bash
# 自己改善ミッション(Claude Code自体の設定/Skill/Agent改善)の対象集合重複チェック。
# self-improve-registry.tsv に登録済みの過去ミッションの対象集合に対し、新ミッションの対象集合が
# 部分集合であれば重複とみなす(SWARM.md §5「学びの3段階モデル」段階3の機械化。判定基準は集合演算のみ、
# 主観判断を含まない)。
# usage: self-improve-check.sh <comma,separated,new,targets>
# stdout: 重複ありなら "OVERLAP <slug> <targets>" を該当ミッション数だけ、無ければ "NO_OVERLAP"
# exit: 0 = 重複なし, 2 = 1件以上重複あり(非ブロッキング。呼び出し側=mission-init.shが用途に応じて扱う)
set -euo pipefail

new_targets="${1:?usage: self-improve-check.sh <comma,separated,targets>}"
# readlink -f でファイル自身のsymlinkを解決してからdirnameする(GNU coreutils限定)。
# `~/.claude/skills/...`等のデプロイ済みsymlink経由・`agent/skills/...`のrepo相対パス経由の
# どちらで起動しても、常に単一の正典 agent/skills/swarm-loop/self-improve-registry.tsv を指す
# ようにするための意図的な設計(2026-09-04、claude/pi/agy個別のself-improve-registry.tsvを
# agent/へ統合したことに伴う変更 — 統合前は`cd`のみ〈-P無し〉でツール別の実体を指す設計を
# 意図的に採用していたが、集約先を単一化したためこちらへ変更した)。
# `readlink -f`を`dirname`の引数として直接ネストさせない(`resolved=$(readlink -f ...)`という
# 独立したstatementにする) — ネストした場合、readlink失敗(command not found等)の空出力を
# `dirname`がそのまま受け取り`.`(cwd相対)を返してしまい`set -e`がこれを検知できない
# (dirnameコマンド自体は正常終了するため)。独立したstatementなら`set -e`がreadlink自体の
# 失敗を確実に捕捉し、無言でcwd依存の誤ったパスへフォールバックすることを防げる。
resolved_self="$(readlink -f -- "${BASH_SOURCE[0]}")"
registry="$(dirname -- "$(dirname -- "$resolved_self")")/self-improve-registry.tsv"

if [ -L "$registry" ]; then
  printf 'REFUSE: registry is a symlink: %s\n' "$registry" >&2
  exit 1
fi
if [ ! -f "$registry" ]; then
  printf 'NO_OVERLAP\n'
  exit 0
fi

# macOS 既定の /bin/bash は 3.2 系で連想配列 (declare -A) 非対応。集合演算は
# ",tok1,tok2," 形式のデリミタ付き文字列 + case の部分文字列一致で代替する (bash 3.2+ 対応)。
# 空白 trim は xargs/echo を使わず純粋 Bash パラメータ展開で行い、引用符・バックスラッシュ・
# ハイフン始まり(-n/-e/-E)に対するクラッシュや破損を防ぐ。
trim_ws() { # $1 = raw string -> sets _trimmed
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  _trimmed="$s"
}
in_set() {
  # $1 = token, $2 = ",a,b,c," 形式の集合文字列
  case "$2" in *",$1,"*) return 0 ;; *) return 1 ;; esac
}
to_set() {
  # stdout: comma-separated tokens (前後空白 trim・空要素除去) を ",a,b," 形式に正規化
  local raw="$1" out="," tok
  local arr=()
  IFS=',' read -ra arr <<<"$raw"
  if [ "${#arr[@]}" -gt 0 ]; then
    for tok in "${arr[@]}"; do
      trim_ws "$tok"
      [ -n "$_trimmed" ] && out="${out}${_trimmed},"
    done
  fi
  printf '%s' "$out"
}

# 新規ターゲット集合を事前に 1 回だけ正規化 (O(T))。
new_tokens=()
_new_arr=()
IFS=',' read -ra _new_arr <<<"$new_targets"
if [ "${#_new_arr[@]}" -gt 0 ]; then
  for _tok in "${_new_arr[@]}"; do
    trim_ws "$_tok"
    [ -n "$_trimmed" ] && new_tokens+=("$_trimmed")
  done
fi
if [ "${#new_tokens[@]}" -eq 0 ]; then
  printf 'NO_OVERLAP\n'
  exit 0
fi

lines=()
while IFS= read -r _line || [ -n "$_line" ]; do
  lines+=("$_line")
done <"$registry"

found=0
if [ "${#lines[@]}" -gt 0 ]; then
  for line in "${lines[@]}"; do
    line="${line%$'\r'}"
    slug="" _date="" targets="" _rest=""
    IFS=$'\t' read -r slug _date targets _rest <<<"$line"
    case "$slug" in ''|'#'*) continue ;; esac
    oldset="$(to_set "$targets")"
    is_subset=1
    for t in "${new_tokens[@]}"; do
      if ! in_set "$t" "$oldset"; then
        is_subset=0
        break
      fi
    done
    if [ "$is_subset" -eq 1 ]; then
      printf 'OVERLAP %s %s\n' "$slug" "$targets"
      found=1
    fi
  done
fi

if [ "$found" -eq 0 ]; then
  printf 'NO_OVERLAP\n'
  exit 0
fi
exit 2
