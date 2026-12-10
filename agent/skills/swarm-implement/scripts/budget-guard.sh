#!/usr/bin/env bash
# Unified Credit Feedback: タスクごとの試行回数を計数し、上限超過で exit 1。
# usage: budget-guard.sh <task-id> [max-attempts=5] [--mission=<root-slug>] [--mission-max=<N>=20]
#        budget-guard.sh --fable <task-id> [--mission=<root-slug>]
#        budget-guard.sh --fable-maker <base-task-id>
#        budget-guard.sh --reset <task-id> [--mission=<root-slug>]
#   --fable-maker: Fable Maker (診断→実装昇格) の継続 grant。base task の --fable 消費実績
#     (_fable-<base> カウンタ >= 1) を機械的に検証してから <base>-maker 名義の grant を
#     発行する (mission 枠は消費しない・継続も 1 回のみ)。実績が無ければ FABLE_MAKER_NO_BASE
#     で拒否 — 任意タスクが -maker 名義で mission 枠を回避する抜け穴を塞ぐ。
#   --fable: Fable スポット判断ルート (SWARM.md §1 スポット判断層) の消費カウンタ。
#     試行カウンタとは独立に、1 タスク 1 回・1 ミッション 2 回を機械的に強制する
#     (上限は SWARM.md の設計合意による固定値。--mission-max は --fable モードでは無視される。
#     超過は FABLE_BUDGET_EXCEEDED で exit 1 → 呼び出し元は Fable を使わず発動トリガーごとの
#     従来経路へフォールバックする — SWARM.md §1 参照)。--reset は fable カウンタも削除する。
#   --mission=<root-slug>: ネストされた /swarm-loop ツリー全体で共有する予算カウンタ
#     (_mission-total-<root-slug>)をタスク単位カウンタとは独立にインクリメントする。
#     共有カウンタが --mission-max (省略時 20) を超えたら MISSION_BUDGET_EXCEEDED で exit 1
#     (個々の task-id が自身の max-attempts 以下でも関係ない)。
#   共有カウンタの read-modify-write は flock (util-linux) で直列化する。ロック無しの
#   cat→+1→printf は並行呼び出し(2 worktree 以上の並列実装、SWARM.md §4)でインクリメントが
#   失われるレースコンディションになるため必須。
set -euo pipefail
umask 077

SCRIPT_DIR="$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source-path=SCRIPTDIR
# shellcheck source=swarm-common-lib.sh
. "$SCRIPT_DIR/swarm-common-lib.sh"
# shellcheck source=flock-guard-lib.sh
. "$SCRIPT_DIR/flock-guard-lib.sh"

state_dir="$(swarm_state_dir)"
if [ -L "$state_dir" ]; then
  echo "UNSAFE_STATE_DIR: refusing symlinked state dir '$state_dir'" >&2
  exit 1
fi
dir="$state_dir/budget"
if [ -L "$dir" ]; then
  echo "UNSAFE_STATE_DIR: refusing symlinked budget dir '$dir'" >&2
  exit 1
fi
# require_flock (下記) より前に mkdir する: --reset / --write-scope-grant は flock 必須ではないため。
mkdir -p -- "$dir"
if [ -L "$state_dir" ] || [ ! -d "$state_dir" ] || [ -L "$dir" ] || [ ! -d "$dir" ]; then
  echo "UNSAFE_STATE_DIR: invalid budget dir '$dir'" >&2
  exit 1
fi

# 定数の単一ソース (fable-budget.conf)。欠落時は同値のフォールバック既定値。
swarm_load_budget_conf
: "${FABLE_TASK_MAX:=1}" "${FABLE_MISSION_MAX:=2}" "${FABLE_GRANT_TTL_SECONDS:=600}"
: "${FABLE_SPOT_LOG_MAX_LINES:=1000}" "${FABLE_SPOT_LOG_KEEP_LINES:=500}"
: "${BUDGET_TASK_MAX_DEFAULT:=5}" "${BUDGET_MISSION_MAX_DEFAULT:=20}"
: "${WRITE_SCOPE_GRANT_TTL_SECONDS:=300}"

_release_lock() { # <fd_var>
  local var="$1" saved_err=""
  exec {saved_err}>&2
  flock_release_fd "$var" 2>/dev/null || true
  exec 2>&"${saved_err}" {saved_err}>&-
}

_release_all_locks() {
  local v
  for v in _lock_fd_fable_log _lock_fd_fable_mission _lock_fd_mission \
           _lock_fd_fable_maker _lock_fd_fable_task _lock_fd_fable_base _lock_fd_task; do
    _release_lock "$v"
  done
}
trap '_release_all_locks' EXIT

_acquire_lock() { # <fd_var> <lockfile>
  local var="$1" lfile="$2" saved_err="" rc=0
  exec {saved_err}>&2
  flock_acquire_fd "$var" "$lfile" || rc=$?
  exec 2>&"${saved_err}" {saved_err}>&-
  if [ "$rc" -ne 0 ]; then
    echo "LOCK_ACQUIRE_FAILED: failed to acquire lock '$lfile'" >&2
    exit 1
  fi
}

_is_valid_id() {
  local LC_ALL=C
  [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] && [[ "$1" != *..* ]]
}

_is_valid_pos_int() {
  local LC_ALL=C
  [[ "$1" =~ ^[0-9]{1,9}$ ]] && (( 10#$1 >= 1 ))
}

# task-id が予約カウンタのファイル名と衝突すると混線するため _is_valid_id より先に検査する:
#   _mission-total-* / _fable-* : 予約ファイルの接頭辞そのもの (先頭 _ なので順序が必須)。
#   mission-total-* (アンダースコアなし) : fable モードのタスクカウンタ実ファイル名が
#     "_fable-<task-id>" のため共有カウンタ "_fable-mission-total-<slug>" と衝突する。
check_reserved_prefix() {
  local raw="$1"
  if [[ "$raw" == _mission-total-* || "$raw" == _fable-* || "$raw" == mission-total-* ]]; then
    echo "RESERVED_PREFIX_COLLISION: task-id '$raw' collides with a reserved counter-file prefix ('_mission-total-' / '_fable-' / 'mission-total-') — choose a different task-id" >&2
    exit 1
  fi
}

_validate_task_id() {
  local raw="$1"
  check_reserved_prefix "$raw"
  if ! _is_valid_id "$raw"; then
    echo "INVALID_TASK_ID: task-id '$raw' must match ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\$ without '..'" >&2
    exit 1
  fi
}

_validate_mission_slug() {
  local raw="$1"
  if ! _is_valid_id "$raw"; then
    echo "INVALID_MISSION_SLUG: mission '$raw' must match ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\$ without '..'" >&2
    exit 1
  fi
}

# fable スポットの grant/deny 観測ログ (JSONL) 用エスケープ (0x00-0x1f / 0x7f を含む)。
# ログはトリガー別発火頻度・上限妥当性の調整証跡であり --reset でも削除しない。
json_escape() {
  local s="$1" out="" i ch code
  local LC_ALL=C
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  if [[ ! "$s" =~ [$'\x01'-$'\x1f'$'\x7f'] ]]; then
    printf '%s' "$s"
    return 0
  fi
  for ((i = 0; i < ${#s}; i++)); do
    ch="${s:i:1}"
    if [[ "$ch" =~ [$'\x01'-$'\x1f'$'\x7f'] ]]; then
      printf -v code '%04x' "'$ch"
      out+="\\u${code}"
    else
      out+="$ch"
    fi
  done
  printf '%s' "$out"
}

_epoch_nanos() {
  local ts
  local LC_ALL=C
  ts=$(date +%s%N 2>/dev/null || true)
  if [[ "$ts" =~ ^[0-9]{10,}$ ]]; then
    printf '%s' "$ts"
  else
    printf '%s000000000' "$(date +%s)"
  fi
}

_read_counter_file() {
  local cf="$1" raw=""
  local LC_ALL=C
  if [ -L "$cf" ] || [ -d "$cf" ]; then
    echo "UNSAFE_COUNTER_FILE: refusing non-regular counter '$cf'" >&2
    return 1
  fi
  if [ -f "$cf" ]; then
    IFS= read -r raw <"$cf" || true
    raw="${raw//[[:space:]]/}"
    if [ -z "$raw" ]; then
      printf '0'
      return 0
    fi
    if [[ ! "$raw" =~ ^[0-9]{1,9}$ ]]; then
      echo "CORRUPT_COUNTER_FILE: invalid counter value in '$cf'" >&2
      return 1
    fi
    printf '%s' "$((10#$raw))"
  else
    printf '0'
  fi
}

_write_grant_atomic() { # <grants_dir> <grant_name> <content>
  local gdir="$1" gname="$2" content="$3" tmp="" target=""
  target="$gdir/$gname"
  if [ -L "$gdir" ] || [ ! -d "$gdir" ] || [ -L "$target" ] || [ -d "$target" ]; then
    return 1
  fi
  tmp=$(umask 077 && mktemp "$gdir/.grant.tmp.XXXXXX") || return 1
  if ! printf '%s' "$content" >"$tmp"; then
    rm -f -- "$tmp"
    return 1
  fi
  if ! mv -fT -- "$tmp" "$target" 2>/dev/null; then
    if [ -L "$target" ] || [ -d "$target" ] || ! mv -f -- "$tmp" "$target"; then
      rm -f -- "$tmp"
      return 1
    fi
  fi
  return 0
}

reset_mode=false
fable_mode=false
fable_maker_mode=false
write_scope_grant_mode=false
if [ "${1:-}" = "--reset" ]; then
  reset_mode=true
  shift
elif [ "${1:-}" = "--fable" ]; then
  fable_mode=true
  shift
elif [ "${1:-}" = "--fable-maker" ]; then
  fable_maker_mode=true
  shift
elif [ "${1:-}" = "--write-scope-grant" ]; then
  write_scope_grant_mode=true
  shift
fi

mission=""
mission_max=$BUDGET_MISSION_MAX_DEFAULT
mission_max_explicit=false
positional=()
for arg in "$@"; do
  case "$arg" in
    --mission=*) mission="${arg#--mission=}" ;;
    --mission-max=*) mission_max="${arg#--mission-max=}"; mission_max_explicit=true ;;
    *) positional+=("$arg") ;;
  esac
done

# --mission-max は正整数 (1..999999999) のみ許可する。
if $mission_max_explicit; then
  if ! _is_valid_pos_int "$mission_max"; then
    echo "INVALID_MISSION_MAX: --mission-max=\"$mission_max\" is not a positive integer (1..999999999)" >&2
    exit 1
  fi
  mission_max=$((10#$mission_max))
fi

if $reset_mode; then
  task="${positional[0]:?task-id required}"
  _validate_task_id "$task"
  if [ -n "$mission" ]; then
    _validate_mission_slug "$mission"
  fi
  # flock(2) unlink split-brain 防止のため .lock-* は絶対に削除しない。
  # カウンタ・grant のみを固定ロック順 (task -> fable-task -> fable-task-maker -> mission -> fable-mission)
  # の排他ロック内で削除する。
  if flock_available; then
    _acquire_lock _lock_fd_task "$dir/.lock-$task"
    _acquire_lock _lock_fd_fable_task "$dir/.lock-fable-$task"
    _acquire_lock _lock_fd_fable_maker "$dir/.lock-fable-$task-maker"
    if [ -n "$mission" ]; then
      _acquire_lock _lock_fd_mission "$dir/.lock-mission-$mission"
      _acquire_lock _lock_fd_fable_mission "$dir/.lock-fable-mission-$mission"
    fi
  fi
  for cf in "$dir/$task" "$dir/_fable-$task" "$dir/_fable-$task-maker"; do
    if [ ! -L "$cf" ] && [ -f "$cf" ]; then
      rm -f -- "$cf"
    fi
  done
  # grant の回収は task-id 完全一致で行う (suffix glob だと task "b" の reset が task "a-b" の
  # grant を巻き込む)。base の reset は Fable Maker 継続分 (<base>-maker) も回収する。
  if [ ! -L "$dir/.fable-grants" ] && [ -d "$dir/.fable-grants" ]; then
    shopt -s nullglob
    for gf in "$dir/.fable-grants"/*; do
      [ ! -L "$gf" ] && [ -f "$gf" ] || continue
      tp="${gf##*/}"
      tp="${tp#*-}"
      if [ "$tp" = "$task" ] || [ "$tp" = "$task-maker" ]; then
        rm -f -- "$gf"
      fi
    done
    shopt -u nullglob
  fi
  if [ -n "$mission" ]; then
    for cf in "$dir/_mission-total-$mission" "$dir/_fable-mission-total-$mission"; do
      if [ ! -L "$cf" ] && [ -f "$cf" ]; then
        rm -f -- "$cf"
      fi
    done
  fi
  _release_all_locks
  echo "reset: $task"
  exit 0
fi

if $write_scope_grant_mode; then
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=write-scope-lib.sh
  . "$SCRIPT_DIR/write-scope-lib.sh"
  target="${positional[0]:?usage: budget-guard.sh --write-scope-grant <file-path>}"
  real=$(realpath -m -- "$target" 2>/dev/null || printf '%s' "$target")
  if ! write_scope_is_protected "$real"; then
    echo "NOT_PROTECTED: '$real' is not a Tier B write-scope path — no grant needed, Edit directly" >&2
    exit 1
  fi
  key=$(write_scope_key "$real")
  grants_dir="$dir/.write-scope-grants"
  if [ -L "$grants_dir" ]; then
    echo "UNSAFE_GRANTS_DIR: refusing symlinked grants dir '$grants_dir'" >&2
    exit 1
  fi
  mkdir -p -- "$grants_dir"
  if [ -L "$grants_dir" ] || [ ! -d "$grants_dir" ]; then
    echo "UNSAFE_GRANTS_DIR: invalid grants dir '$grants_dir'" >&2
    exit 1
  fi
  find "$grants_dir" -maxdepth 1 -type f -mmin +"$(((WRITE_SCOPE_GRANT_TTL_SECONDS + 59) / 60))" -delete 2>/dev/null || true
  printf -v grant_body 'path=%s\ngranted_at=%s\n' "$real" "$(date -Is)"
  if ! _write_grant_atomic "$grants_dir" "$(_epoch_nanos)-$key" "$grant_body"; then
    echo "GRANT_WRITE_FAILED: failed to issue write-scope grant" >&2
    exit 1
  fi
  echo "write-scope grant issued: $key (ttl=${WRITE_SCOPE_GRANT_TTL_SECONDS}s)"
  exit 0
fi

# Fable スポット消費 (試行カウンタとは独立。上限は設計合意の固定値):
# 本ガードは Fable スポーンの前に呼ばれる許可ゲートであり、拒否した呼び出しは消費させない。
# Fable Maker 継続 grant: base spot の消費実績をロック下で検証してから、task=<base>-maker
# として通常の fable 発行経路 (mission 無し = mission 枠不消費) に合流する。
if $fable_maker_mode; then
  base="${positional[0]:?usage: budget-guard.sh --fable-maker <base-task-id>}"
  _validate_task_id "$base"
  if [[ "$base" == *-maker ]]; then
    echo "RESERVED_SUFFIX: --fable-maker の base '$base' が '-maker' で終わる — 継続の連鎖 (X-maker-maker) は禁止。base には元の task-id を渡せ" >&2
    exit 1
  fi
  task="$base-maker"
  if ! _is_valid_id "$task"; then
    echo "INVALID_TASK_ID: derived task-id '$task' exceeds maximum length (128)" >&2
    exit 1
  fi
  require_flock "budget-counter writes"
  _acquire_lock _lock_fd_fable_base "$dir/.lock-fable-$base"
  bn=$(_read_counter_file "$dir/_fable-$base")
  _release_lock _lock_fd_fable_base
  if [ "$bn" -lt 1 ]; then
    echo "FABLE_MAKER_NO_BASE: task=$base の base spot 消費実績が無い — Fable Maker 継続 grant は base の budget-guard.sh --fable 消費後にのみ発行できる (SWARM.md §1 スポット判断層)" >&2
    exit 1
  fi
  mission=""
  fable_mode=true
fi

if $fable_mode; then
  fable_task_max=$FABLE_TASK_MAX
  fable_mission_max=$FABLE_MISSION_MAX
  if ! $fable_maker_mode; then
    task="${positional[0]:?usage: budget-guard.sh --fable <task-id> [--mission=<root-slug>]}"
    _validate_task_id "$task"
    if [[ "$task" == *-maker ]]; then
      echo "RESERVED_SUFFIX: task-id '$task' は '-maker' で終わる — このサフィックスは Fable Maker 継続 grant 専用 (budget-guard.sh --fable-maker <base-task-id> を使うか task-id を変更せよ)" >&2
      exit 1
    fi
    if [ -n "$mission" ]; then
      _validate_mission_slug "$mission"
    fi
  fi

  # 検証通過後、ロック取得・原子的書込より前に flock 存在を検査する (fail-closed)。
  require_flock "budget-counter writes"

  grants_dir="$dir/.fable-grants"
  spot_log="$state_dir/fable-spot-log.jsonl"
  spot_log_max=$FABLE_SPOT_LOG_MAX_LINES
  spot_log_keep=$FABLE_SPOT_LOG_KEEP_LINES
  fn=0; fm=0
  # 追記とローテーションは同一ロック内で行う (1000 行超 → 直近 500 行)。
  log_spot() { # <decision: grant|deny_task|deny_mission>
    local log_lines rot_tmp
    if [ -L "$spot_log" ] || [ -d "$spot_log" ]; then
      echo "UNSAFE_SPOT_LOG: refusing non-regular spot log '$spot_log'" >&2
      exit 1
    fi
    _acquire_lock _lock_fd_fable_log "$dir/.lock-fable-log"
    if [ -L "$spot_log" ] || [ -d "$spot_log" ]; then
      _release_lock _lock_fd_fable_log
      echo "UNSAFE_SPOT_LOG: refusing non-regular spot log '$spot_log'" >&2
      exit 1
    fi
    rm -f -- "$spot_log".rotating.* "$state_dir"/.fable-spot-log.rotating.* 2>/dev/null || true
    printf '{"ts":"%s","task":"%s","mission":"%s","decision":"%s","task_count":%s,"mission_count":%s}\n' \
      "$(date -Is)" "$(json_escape "$task")" "$(json_escape "$mission")" "$1" "$fn" "$fm" >>"$spot_log"
    log_lines=$(wc -l <"$spot_log")
    log_lines="${log_lines//[[:space:]]/}"
    if [ "$log_lines" -gt "$spot_log_max" ]; then
      rot_tmp=$(umask 077 && mktemp "$state_dir/.fable-spot-log.rotating.XXXXXX")
      if tail -n "$spot_log_keep" -- "$spot_log" >"$rot_tmp"; then
        if ! mv -fT -- "$rot_tmp" "$spot_log" 2>/dev/null; then
          if [ -L "$spot_log" ] || [ -d "$spot_log" ] || ! mv -f -- "$rot_tmp" "$spot_log"; then
            rm -f -- "$rot_tmp"
            _release_lock _lock_fd_fable_log
            exit 1
          fi
        fi
      else
        rm -f -- "$rot_tmp"
        _release_lock _lock_fd_fable_log
        exit 1
      fi
    fi
    _release_lock _lock_fd_fable_log
  }

  ff="$dir/_fable-$task"
  # ロック順序は常に fable-task -> fable-mission -> fable-log の一方向。
  _acquire_lock _lock_fd_fable_task "$dir/.lock-fable-$task"
  fn=$(_read_counter_file "$ff")
  if [ "$fn" -ge "$fable_task_max" ]; then
    log_spot deny_task
    echo "FABLE_BUDGET_EXCEEDED: task=$task fable-spots=$fn max=$fable_task_max — このタスクは既にスポット判断を消費済み。Fable を使わず発動トリガーの従来経路へフォールバックせよ (SWARM.md §1)" >&2
    exit 1
  fi

  fm=0
  if [ -n "$mission" ]; then
    fmf="$dir/_fable-mission-total-$mission"
    granted=false
    _acquire_lock _lock_fd_fable_mission "$dir/.lock-fable-mission-$mission"
    fm=$(_read_counter_file "$fmf")
    if [ "$fm" -lt "$fable_mission_max" ]; then
      fm=$((fm + 1))
      swarm_atomic_write "$fmf" "${fm}"$'\n'
      granted=true
    fi
    _release_lock _lock_fd_fable_mission
    if ! $granted; then
      log_spot deny_mission
      echo "FABLE_BUDGET_EXCEEDED: mission=$mission fable-spots=$fm max=$fable_mission_max (task=$task) — スポット判断層の予算超過。Fable を使わず発動トリガーの従来経路へフォールバックせよ (SWARM.md §1)" >&2
      exit 1
    fi
  fi

  fn=$((fn + 1))
  swarm_atomic_write "$ff" "${fn}"$'\n'

  # grant トークン発行 (1 grant = 1 スポーン)
  if [ -L "$grants_dir" ]; then
    echo "UNSAFE_GRANTS_DIR: refusing symlinked grants dir '$grants_dir'" >&2
    exit 1
  fi
  mkdir -p -- "$grants_dir"
  if [ -L "$grants_dir" ] || [ ! -d "$grants_dir" ]; then
    echo "UNSAFE_GRANTS_DIR: invalid grants dir '$grants_dir'" >&2
    exit 1
  fi
  find "$grants_dir" -maxdepth 1 -type f -mmin +"$(((FABLE_GRANT_TTL_SECONDS + 59) / 60))" -delete 2>/dev/null || true
  printf -v grant_body 'task=%s\nmission=%s\ngranted_at=%s\n' "$task" "$mission" "$(date -Is)"
  if ! _write_grant_atomic "$grants_dir" "$(_epoch_nanos)-$task" "$grant_body"; then
    echo "GRANT_WRITE_FAILED: failed to issue fable grant" >&2
    exit 1
  fi
  log_spot grant
  _release_lock _lock_fd_fable_task

  if [ -n "$mission" ]; then
    echo "fable spot $fn/$fable_task_max (task=$task, mission=$mission $fm/$fable_mission_max)"
  else
    echo "fable spot $fn/$fable_task_max (task=$task)"
  fi
  exit 0
fi

task="${positional[0]:?usage: budget-guard.sh <task-id> [max-attempts]}"
max="${positional[1]:-$BUDGET_TASK_MAX_DEFAULT}"
_validate_task_id "$task"
if ! _is_valid_pos_int "$max"; then
  echo "INVALID_MAX: max-attempts=\"$max\" must be a positive integer (1..999999999)" >&2
  exit 1
fi
max=$((10#$max))
if [ -n "$mission" ]; then
  _validate_mission_slug "$mission"
fi

f="$dir/$task"
require_flock "budget-counter writes"

# 共有ミッションカウンタは task 自身の予算超過判定より先に、かつ独立にインクリメントする。
mission_exceeded=false
mn=0
if [ -n "$mission" ]; then
  mf="$dir/_mission-total-$mission"
  _acquire_lock _lock_fd_mission "$dir/.lock-mission-$mission"
  mn=$(_read_counter_file "$mf")
  mn=$((mn + 1))
  swarm_atomic_write "$mf" "${mn}"$'\n'
  _release_lock _lock_fd_mission
  if [ "$mn" -gt "$mission_max" ]; then
    mission_exceeded=true
  fi
fi

# task カウンタの read-modify-write も flock で直列化する。
_acquire_lock _lock_fd_task "$dir/.lock-$task"
n=$(_read_counter_file "$f")
n=$((n + 1))
swarm_atomic_write "$f" "${n}"$'\n'
_release_lock _lock_fd_task

if $mission_exceeded; then
  echo "MISSION_BUDGET_EXCEEDED: mission=$mission attempts=$mn max=$mission_max (task=$task) — ツリー全体の共有予算超過。即座に停止し、@fix_plan.md に軌跡を書き出して人間に報告せよ" >&2
  exit 1
fi

if [ "$n" -gt "$max" ]; then
  echo "BUDGET_EXCEEDED: task=$task attempts=$n max=$max — 即座に停止し、@fix_plan.md に軌跡を書き出して人間に報告せよ" >&2
  exit 1
fi

echo "attempt $n/$max (task=$task)"
# SWARM.md §3 の3試行目ソフトチェックポイントを機械的にフラグする。判定・分岐自体はしない(exit 0のまま)。
if [ "$n" -eq 3 ]; then
  echo "SOFT_CHECKPOINT_DUE: attempt 3/$max reached — 同じ仮説のまま試行4-5を消費する前にFixer切替を検討せよ(SWARM.md §3)"
fi
