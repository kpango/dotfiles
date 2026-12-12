#!/usr/bin/env bash
# ミッション終了後の実績記録。registry へ TSV 追記/置換する。
# usage: harness-record.sh <mission-slug> <harness> <profile-primary> <model-version> "<outcome>"
#   outcome 例: "done=4 blocked=1 attempts=7 replans=1"
#
# flock は read+modify+write の全体を 1 クリティカルセクションで囲む
# (flock-guard-lib.sh の flock_acquire_fd 動的 FD + タイムアウトパターン準拠)。
# 冪等: 同一 mission-slug の既存行があれば置換 (重複行を作らない)。置換も flock 内で行う。
# 入力の TAB/改行 (CR/LF) は空白に正規化し、制御文字/ANSI/BiDi を除去する (TSV 破壊防止)。
# 仕様: /tmp/a970d944-5c72-44e0-bf62-429e73ed60c4/swarm/specs/sm-spec.md
set -euo pipefail

mission="${1:?usage: harness-record.sh <mission-slug> <harness> <profile-primary> <model-version> \"<outcome>\"}"
harness="${2:?usage: harness-record.sh <mission-slug> <harness> <profile-primary> <model-version> \"<outcome>\"}"
profile="${3:?usage: harness-record.sh <mission-slug> <harness> <profile-primary> <model-version> \"<outcome>\"}"
model_version="${4:?usage: harness-record.sh <mission-slug> <harness> <profile-primary> <model-version> \"<outcome>\"}"
outcome="${5:?usage: harness-record.sh <mission-slug> <harness> <profile-primary> <model-version> \"<outcome>\"}"

# 追記(2026-09-04、設計変更): 旧コメント(pi-agent-consolidation-phase2 直後)は「logical cd
# (symlinkを辿らない)でclaude/skills/swarm-meta/等、呼び出し元のエコシステムディレクトリを
# 意図的に保つ」設計を説明していたが、claude/pi/agy個別のharness-registry.tsvをagent/skills/
# swarm-meta/harness-registry.tsvへ統合したことに伴い、この意図は逆転した——今後は常に単一の
# 正典を指すことが正しい挙動になったため、`readlink -f`でファイル自身のsymlinkを解決してから
# `dirname`する物理解決方式へ変更する(bash側CRITICAL修正〈agent/hooks/{claude,agy,pi}/〉と
# 同じ順序の考え方)。旧設計が「意図的に物理解決を避けていた」経緯を知らずに読むと今回の変更が
# バグに見えるため、この節はあえて削除せず経緯として残す。readlinkを`dirname`へ直接ネストさせず
# 独立したstatementにする理由はself-improve-check.shと同じ(ネストするとreadlink失敗をset -eが
# 検知できず、無言でcwd依存の誤ったパスへフォールバックしてしまう)。
resolved_self="$(readlink -f -- "${BASH_SOURCE[0]}")"
script_dir="$(dirname -- "$resolved_self")"
registry_dir="$(dirname -- "$script_dir")"
registry="${HARNESS_REGISTRY:-$registry_dir/harness-registry.tsv}"
lockfile="$registry.lock"

# flock (util-linux) が PATH に無い環境 (例: Homebrew 未導入の macOS) では失敗するため、
# registry/lockfile へ触れる前に fail-closed で検出する。
flock_guard_lib="$script_dir/../../swarm-implement/scripts/flock-guard-lib.sh"
# shellcheck source-path=SCRIPTDIR
# shellcheck source=../../swarm-implement/scripts/flock-guard-lib.sh
. "$flock_guard_lib"
require_flock "registry writes"

# TSV 破壊防止: 各フィールドの TAB/CR/LF を空白へ正規化し、ANSI/C0/C1/BiDi 制御文字を除去する。
# MINPATH 互換のため python3 に依存せず bash + LC_ALL=C sed/tr のみを使用する。
normalize() {
  local s="$1"
  local esc=$'\033'
  local bel=$'\007'
  local c1_range=$'\xc2[\x80-\x9f]'
  local bidi_alm=$'\xd8\x9c'
  local bidi_zw=$'\xe2\x80[\x8b-\x8f]'
  local bidi_dir=$'\xe2\x80[\xaa-\xae]'
  local bidi_iso=$'\xe2\x81[\xa6-\xa9]'
  local bom=$'\xef\xbb\xbf'

  s="${s//$'\t'/ }"
  s="${s//$'\r'/ }"
  s="${s//$'\n'/ }"
  s="$(printf '%s\n' "$s" | LC_ALL=C sed -E \
    -e "s/${esc}\[[0-?]*[ -\/]*[@-~]//g" \
    -e "s/${esc}\][^${bel}${esc}]*(${bel}|${esc}\\\\)//g" \
    -e "s/${esc}[@-Z\\\\-_]//g" \
    -e "s/${c1_range}//g" \
    -e "s/${bidi_alm}//g" \
    -e "s/${bidi_zw}//g" \
    -e "s/${bidi_dir}//g" \
    -e "s/${bidi_iso}//g" \
    -e "s/${bom}//g" | LC_ALL=C tr -d '\000-\037\177')"
  printf '%s' "$s"
}

is_blank() {
  local LC_ALL=C
  [[ ! "$1" =~ [^[:space:]] ]]
}

validate_keep_limit() {
  local LC_ALL=C
  local name="$1" val="$2" def="$3"
  if [[ "$val" =~ ^[0-9]{1,9}$ ]]; then
    printf '%d' "$((10#$val))"
  else
    printf 'WARN: invalid %s=%s; falling back to %s\n' "$name" "$val" "$def" >&2
    printf '%s' "$def"
  fi
}

mission="$(normalize "$mission")"
if is_blank "$mission"; then
  printf 'REFUSE: mission-slug must not be empty or whitespace-only\n' >&2
  exit 1
fi
harness="$(normalize "$harness")"
profile="$(normalize "$profile")"
model_version="$(normalize "$model_version")"
outcome="$(normalize "$outcome")"

date_str="$(LC_ALL=C date +%Y-%m-%d)"
new_row="$date_str	$mission	$harness	$profile	$model_version	$outcome"

keep_graph="$(validate_keep_limit HARNESS_REGISTRY_KEEP_GRAPH "${HARNESS_REGISTRY_KEEP_GRAPH:-100}" 100)"
keep_other="$(validate_keep_limit HARNESS_REGISTRY_KEEP_OTHER "${HARNESS_REGISTRY_KEEP_OTHER:-50}" 50)"

if [[ "$registry" == */* ]]; then
  reg_dir="${registry%/*}"
  [ -n "$reg_dir" ] || reg_dir="/"
  reg_base="${registry##*/}"
else
  reg_dir="."
  reg_base="$registry"
fi
if [ -z "$reg_base" ] || [ "$reg_base" = "." ] || [ "$reg_base" = ".." ]; then
  printf 'REFUSE: invalid registry path: %s\n' "$registry" >&2
  exit 1
fi
if [ -L "$reg_dir" ] || [ ! -d "$reg_dir" ]; then
  printf 'REFUSE: registry parent directory is unsafe or missing: %s\n' "$reg_dir" >&2
  exit 1
fi

# shellcheck disable=SC2034
_reg_lfd=""
tmp=""
cleanup() {
  if [ -n "$tmp" ]; then
    rm -f -- "$tmp" 2>/dev/null || true
  fi
  flock_release_fd _reg_lfd 2>/dev/null || true
}
trap cleanup EXIT

if ! flock_acquire_fd _reg_lfd "$lockfile"; then
  printf 'REFUSE: failed to acquire lock on %s\n' "$lockfile" >&2
  exit 1
fi

if [ -L "$registry" ] || { [ -e "$registry" ] && [ ! -f "$registry" ]; }; then
  printf 'REFUSE: registry is a symlink or non-regular file: %s\n' "$registry" >&2
  exit 1
fi

template_dir="$reg_dir"
case "$template_dir" in
  -*) template_dir="./$template_dir" ;;
esac
if command -v mktemp >/dev/null 2>&1; then
  tmp=$(umask 077 && mktemp "${template_dir}/.${reg_base}.tmp.XXXXXX")
else
  _try=0
  while [ "$_try" -lt 16 ]; do
    _cand="${template_dir}/.${reg_base}.tmp.$$.${RANDOM}.${_try}"
    if ( umask 077; set -C; : >"$_cand" ) 2>/dev/null; then
      tmp="$_cand"
      break
    fi
    _try=$((_try + 1))
  done
  if [ -z "$tmp" ]; then
    printf 'REFUSE: failed to create temporary registry file in %s\n' "$reg_dir" >&2
    exit 1
  fi
fi

if command -v stat >/dev/null 2>&1 && command -v chmod >/dev/null 2>&1; then
  reg_mode="0644"
  if [ -f "$registry" ]; then
    if _m=$(stat -c '%a' -- "$registry" 2>/dev/null) && [ -n "$_m" ]; then
      reg_mode="$_m"
    elif _m=$(stat -f '%Lp' -- "$registry" 2>/dev/null) && [ -n "$_m" ]; then
      reg_mode="$_m"
    fi
  fi
  chmod "$reg_mode" -- "$tmp" 2>/dev/null || true
fi

if [ -e "$registry" ]; then
  awk_input="$registry"
  init_header="0"
else
  awk_input="/dev/null"
  init_header="1"
fi

# 1 パスで冪等置換 + 保持上限 (registry を有界に保つ): (C) registry 降格判定が読む swarm-graph 行は
# 直近 HARNESS_REGISTRY_KEEP_GRAPH 件 (既定 100)、それ以外 (非コメントの <6 列行を含む) は直近
# HARNESS_REGISTRY_KEEP_OTHER 件 (既定 50)。行は追記順 = 時系列。# ヘッダ行は常に保持する。
REC_MISSION="$mission" \
REC_HARNESS="$harness" \
REC_NEW_ROW="$new_row" \
REC_KEEP_GRAPH="$keep_graph" \
REC_KEEP_OTHER="$keep_other" \
REC_INIT_HEADER="$init_header" \
LC_ALL=C awk -F'\t' '
  BEGIN {
    mission = ENVIRON["REC_MISSION"]
    new_harness = ENVIRON["REC_HARNESS"]
    new_row = ENVIRON["REC_NEW_ROW"]
    g = ENVIRON["REC_KEEP_GRAPH"] + 0
    o = ENVIRON["REC_KEEP_OTHER"] + 0
    init_header = ENVIRON["REC_INIT_HEADER"] + 0
    n = 0
    replaced = 0
  }
  $0 == "" { next }
  /^#/ {
    n++
    lines[n] = $0
    kind[n] = "H"
    next
  }
  NF >= 6 && $2 == mission {
    if (!replaced) {
      n++
      lines[n] = new_row
      kind[n] = (new_harness == "swarm-graph" ? "G" : "O")
      replaced = 1
    }
    next
  }
  {
    n++
    lines[n] = $0
    kind[n] = (NF >= 6 && $3 == "swarm-graph" ? "G" : "O")
  }
  END {
    if (init_header && n == 0) {
      n++
      lines[n] = "# date\tmission\tharness\tprofile\tmodel-version\toutcome"
      kind[n] = "H"
    }
    if (!replaced) {
      n++
      lines[n] = new_row
      kind[n] = (new_harness == "swarm-graph" ? "G" : "O")
    }
    gc = 0
    oc = 0
    for (i = n; i >= 1; i--) {
      if (kind[i] == "H") {
        keep[i] = 1
      } else if (kind[i] == "G") {
        if (++gc <= g) keep[i] = 1
      } else {
        if (++oc <= o) keep[i] = 1
      }
    }
    for (i = 1; i <= n; i++) {
      if (keep[i]) print lines[i]
    }
  }
' "$awk_input" >"$tmp"

if ! mv -fT -- "$tmp" "$registry" 2>/dev/null; then
  if [ -L "$registry" ] || [ -d "$registry" ] || ! mv -f -- "$tmp" "$registry"; then
    printf 'REFUSE: failed to atomically update %s\n' "$registry" >&2
    exit 1
  fi
fi
tmp=""

printf 'recorded: mission=%s harness=%s\n' "$mission" "$harness"
