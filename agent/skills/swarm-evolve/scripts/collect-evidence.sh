#!/usr/bin/env bash
# swarm-evolve の証拠集約: 軌跡ログ + hook rejection ログを機械的に集めるだけ
# (解釈・パターン判定は行わない。判定は Drafter/Checker agent が行う)。
# usage: collect-evidence.sh [repo-root] [days=30]
#        collect-evidence.sh <repo-root> <days> --traces <target>   # JSONL for harness2-offline.py (rejection log only)
set -euo pipefail

_script_self="${BASH_SOURCE[0]}"
if command -v readlink >/dev/null 2>&1; then
  _script_self="$(readlink -f -- "$_script_self" 2>/dev/null || printf '%s' "$_script_self")"
fi
_script_dir="$(dirname -- "$_script_self")"
# shellcheck source-path=SCRIPTDIR
# shellcheck source=../../swarm-implement/scripts/swarm-common-lib.sh
. "$_script_dir/../../swarm-implement/scripts/swarm-common-lib.sh"
# shellcheck source-path=SCRIPTDIR
# shellcheck source=../../swarm-implement/scripts/agents-log-lib.sh
. "$_script_dir/../../swarm-implement/scripts/agents-log-lib.sh"
unset _script_self _script_dir

_valid_days() {
  local LC_ALL=C
  [[ "$1" =~ ^[0-9]{1,5}$ ]]
}

_valid_trace_target() {
  local LC_ALL=C
  local t="$1"
  case "$t" in
    "" | /* | -* | */ | . | ./* | */. | */./* | *..* | *//* | *[!A-Za-z0-9._/@+-]*)
      return 1
      ;;
  esac
  [ "${#t}" -le 300 ]
}

# Open a regular (non-symlink) file with O_NOFOLLOW | O_NONBLOCK and stream at most
# max_bytes (default 16 MiB) to stdout; exits 0 cleanly on early consumer close (EPIPE).
_stream_regular_file() {
  local path="$1" max_bytes="${2:-16777216}"
  if [ -L "$path" ] || { [ -e "$path" ] && [ ! -f "$path" ]; }; then
    echo "collect-evidence.sh: refused symlink or non-regular file: $path" >&2
    return 1
  fi
  env \
    -u PYTHONPATH -u PYTHONHOME -u PYTHONSTARTUP -u PYTHONINSPECT \
    -u PYTHONUSERBASE -u PYTHONWARNINGS -u PYTHONDEBUG \
    -u LD_PRELOAD -u LD_LIBRARY_PATH \
    python3 -I -B -c '
import os, stat, sys

path = sys.argv[1]
max_bytes = int(sys.argv[2])
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
try:
    fd = os.open(path, flags)
except OSError as e:
    print(f"collect-evidence.sh: cannot open {path}: {e}", file=sys.stderr)
    sys.exit(1)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        print(f"collect-evidence.sh: refused non-regular file: {path}", file=sys.stderr)
        sys.exit(1)
    rem = max_bytes
    while rem > 0:
        chunk = os.read(fd, min(65536, rem))
        if not chunk:
            break
        rem -= len(chunk)
        view = memoryview(chunk)
        while view:
            try:
                written = os.write(1, view)
            except BrokenPipeError:
                sys.exit(0)
            view = view[written:]
except OSError as e:
    print(f"collect-evidence.sh: read error on {path}: {e}", file=sys.stderr)
    sys.exit(1)
finally:
    os.close(fd)
' "$path" "$max_bytes"
}

# 解析対象リポジトリ根。省略時は呼び出し位置の worktree 根 (behavior 保存)。
root="${1:-$(swarm_repo_root)}"
days="${2:-30}"

if ! _valid_days "$days"; then
  echo "collect-evidence.sh: days must be a non-negative integer (0-99999)" >&2
  exit 2
fi
days=$((10#$days))

if [ ! -d "$root" ]; then
  echo "collect-evidence.sh: repo root directory not found: $root" >&2
  exit 2
fi
root="$(CDPATH='' cd -P -- "$root" && pwd -P)"
repo_name="$(basename -- "$root")"

sdir="$(swarm_state_dir)"
log="$sdir/evolve-log.jsonl"
spotlog="$sdir/fable-spot-log.jsonl"
writescopelog="$sdir/write-scope-log.jsonl"
cutoff="$(LC_ALL=C date -u -d "-${days} days" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null \
  || LC_ALL=C date -u -v-"${days}"d +%Y-%m-%dT%H:%M:%SZ 2>/dev/null \
  || echo "1970-01-01T00:00:00Z")"

# --traces <target>: hook rejection ログを harness2-offline.py の trace 形式 (JSONL) で出力して終わる。
# signature=hook:category, task=発生日。target は変更対象の repo 相対 path (harness2-offline.py と同じ許可文字)。
# 行ごとに独立に処理し、harness2 が拒否する行 (非 object / 非 string / 制御・不可視・行区切り文字 / 長さ超過) は
# 捨てて続行する (1 行の不正で harness2 の run 全体が fail-closed になるのを防ぐ)。出力は最大 10000 行。
if [ "${3:-}" = "--traces" ]; then
  target="${4:-}"
  if ! _valid_trace_target "$target"; then
    if [ "${#target}" -gt 300 ]; then
      echo "collect-evidence.sh: --traces target exceeds 300 chars" >&2
    else
      echo "collect-evidence.sh: --traces needs a repo-relative target (A-Z a-z 0-9 . _ / @ + -, no '..')" >&2
    fi
    exit 2
  fi
  if [ -L "$log" ] || { [ -e "$log" ] && [ ! -f "$log" ]; }; then
    echo "collect-evidence.sh: refused symlink or non-regular file: $log" >&2
    exit 1
  fi
  [ -e "$log" ] || exit 0
  _stream_regular_file "$log" 16777216 | jq -R -c -n --arg cutoff "$cutoff" --arg repo "$repo_name" --arg target "$target" '
    def unsafe: test("[\\p{Cc}\\p{Cf}\\p{Co}\\p{Cn}\\p{Zl}\\p{Zp}]|(?! )\\p{Zs}|[\\x{FE00}-\\x{FE0F}\\x{E0100}-\\x{E01EF}\\x{180B}-\\x{180D}\\x{034F}\\x{115F}\\x{1160}\\x{17B4}\\x{17B5}\\x{2800}\\x{3164}\\x{FFA0}\\x{1D159}]");
    limit(10000; inputs
      | (try (fromjson
          | select(type == "object"
              and (.ts | type) == "string" and (.repo | type) == "string"
              and (.hook | type) == "string" and (.category | type) == "string"
              and .ts >= $cutoff and .repo == $repo
              and ((.hook + ":" + .category) | length) <= 200
              and (.ts | length) >= 10
              and ((.hook + .category + .ts) | unsafe | not))
          | {signature: (.hook + ":" + .category), task: .ts[0:10], target: $target,
             message: ((.hook + " " + .category + " " + .ts)[0:200])}) catch empty))
  '
  exit 0
fi

agents="$(CDPATH='' cd -P -- "$root" && agents_log_path)"

echo "## 軌跡ログ ($agents)"
if [ -L "$agents" ] || { [ -e "$agents" ] && [ ! -f "$agents" ]; }; then
  echo "collect-evidence.sh: refused symlink or non-regular file: $agents" >&2
  echo "(軌跡ログが拒否された: symlink または非通常ファイル)"
elif [ -f "$agents" ] && [ -r "$agents" ]; then
  # ヘッダ行以降のテーブル行のみ抽出 (UTF-8 CJK マッチのため LC_ALL は上書きしない)
  _stream_regular_file "$agents" 16777216 | awk '/^\|.*日付.*タスク/{h=1} h && /^\|/'
elif [ -e "$agents" ]; then
  echo "(軌跡ログを読み込めない)"
else
  echo "(軌跡ログが存在しない)"
fi

echo
echo "## Hook rejection ログ集計 (直近 ${days} 日, $log)"
if [ -L "$log" ] || { [ -e "$log" ] && [ ! -f "$log" ]; }; then
  echo "collect-evidence.sh: refused symlink or non-regular file: $log" >&2
  echo "(拒否: symlink または非通常ファイル)"
elif [ -f "$log" ] && [ -r "$log" ]; then
  _stream_regular_file "$log" 16777216 | jq -Rn -c --arg cutoff "$cutoff" --arg repo "$repo_name" '
    reduce limit(100000;
      inputs
      | try (fromjson
          | select(type == "object"
              and (.ts | type) == "string"
              and (.repo | type) == "string"
              and (.hook | type) == "string"
              and (.category | type) == "string"
              and .ts >= $cutoff
              and .repo == $repo))
        catch empty
    ) as $r ({};
      ([$r.hook, $r.category] | tojson) as $k
      | .[$k] = (
          if .[$k] then
            .[$k]
            | .count += 1
            | .last = (if $r.ts > .last then $r.ts else .last end)
          else
            {hook: $r.hook, category: $r.category, count: 1, last: $r.ts}
          end
        )
    )
    | [ .[] ]
    | sort_by([-.count, .hook, .category])
  ' 2>/dev/null || echo "(集計失敗またはログなし)"
elif [ -e "$log" ]; then
  echo "(集計失敗またはログなし)"
else
  echo "(evolve-log.jsonl がまだ無い — hook 発火実績なし)"
fi

echo
echo "## fable スポット発火集計 (直近 ${days} 日, $spotlog)"
if [ -L "$spotlog" ] || { [ -e "$spotlog" ] && [ ! -f "$spotlog" ]; }; then
  echo "collect-evidence.sh: refused symlink or non-regular file: $spotlog" >&2
  echo "(拒否: symlink または非通常ファイル)"
elif [ -f "$spotlog" ] && [ -r "$spotlog" ]; then
  # decision 別の件数・最終発生。トリガー/上限チューニングの証跡 (機械集計のみ、判定はしない)
  _stream_regular_file "$spotlog" 16777216 | jq -Rn -c --arg cutoff "$cutoff" '
    reduce limit(100000;
      inputs
      | try (fromjson
          | select(type == "object"
              and (.ts | type) == "string"
              and (.decision | type) == "string"
              and .ts >= $cutoff))
        catch empty
    ) as $r ({total: 0, by: {}};
      .total += 1
      | ($r.decision) as $d
      | .by[$d] = (
          if .by[$d] then
            .by[$d]
            | .count += 1
            | .last = (if $r.ts > .last then $r.ts else .last end)
          else
            {decision: $d, count: 1, last: $r.ts}
          end
        )
    )
    | {total: .total,
       by_decision: ([ .by[] ] | sort_by([-.count, .decision]))}
  ' 2>/dev/null || echo "(集計失敗)"
elif [ -e "$spotlog" ]; then
  echo "(集計失敗)"
else
  echo "(fable-spot-log.jsonl がまだ無い — スポット発火実績なし)"
fi

echo
echo "## write-scope grant/deny 集計 (直近 ${days} 日, $writescopelog)"
if [ -L "$writescopelog" ] || { [ -e "$writescopelog" ] && [ ! -f "$writescopelog" ]; }; then
  echo "collect-evidence.sh: refused symlink or non-regular file: $writescopelog" >&2
  echo "(拒否: symlink または非通常ファイル)"
elif [ -f "$writescopelog" ] && [ -r "$writescopelog" ]; then
  _stream_regular_file "$writescopelog" 16777216 | jq -Rn -c --arg cutoff "$cutoff" '
    reduce limit(100000;
      inputs
      | try (fromjson
          | select(type == "object"
              and (.ts | type) == "string"
              and (.decision | type) == "string"
              and .ts >= $cutoff))
        catch empty
    ) as $r ({total: 0, by: {}};
      .total += 1
      | ($r.decision) as $d
      | .by[$d] = (
          if .by[$d] then
            .by[$d]
            | .count += 1
            | .last = (if $r.ts > .last then $r.ts else .last end)
          else
            {decision: $d, count: 1, last: $r.ts}
          end
        )
    )
    | {total: .total,
       by_decision: ([ .by[] ] | sort_by([-.count, .decision]))}
  ' 2>/dev/null || echo "(集計失敗)"
elif [ -e "$writescopelog" ]; then
  echo "(集計失敗)"
else
  echo "(write-scope-log.jsonl がまだ無い — write-scope-gate 発火実績なし)"
fi

echo
echo "## 直近の SKILL.md 変更履歴 (churn 確認用、直近 20 件)"
git -C "$root" log --oneline -20 -- '*/skills/*/SKILL.md' 2>/dev/null || echo "(git log 失敗)"
