#!/usr/bin/env bash
# PreToolUse:Task|Agent hook。SWARM.md §1「実装層 Maker/Checker の並列実行は独立タスクにつき最大3並列まで」
# を機械強制する。swarm-fable-gate.sh / swarm-write-scope-gate.sh と同じ marker+TTL+task束縛パターンを
# 採用する。fail-open方針(jq欠如・パース不能時はexit 0)も同じ — 本hookは並列数ガードであり安全ゲートではない。
#
# prompt に `[parallel-task:<task-id>]` マーカーが無い呼び出し(Haiku探索・一般調査エージェント等)には
# 一切干渉しない(fail-open、exit 0)。マーカーがある場合のみ以下を強制する:
#   - 同一 task-id が既にスロットを保持していれば更新して継続許可(Maker→Checkerの同一タスク内連続
#     起動を1並列としてカウントするため — 別タスクの新規スロットではない)。
#   - 他の distinct task-id が既に最大スロット数を保持中なら block(exit 2)。
#   - それ以外は新規スロットを原子的に作成して許可(exit 0)。
# スロットは TTL(既定1800s)で自動失効する(オーケストレーターが --release を忘れた場合の安全弁)。
# 解放は parallel-gate.sh --release <task-id> を明示的に呼ぶ(worktree-release.shと同じ設計)。
set -uo pipefail

command -v jq >/dev/null 2>&1 || exit 0

# Single bounded jq pass (64 KiB); raw NUL or malformed JSON fails open (exit 0).
parsed=$(head -c 65536 | jq -r '
  if type != "object" then empty else
  [
    (.tool_name // "" | if type == "string" then gsub("[\\x00-\\x1f\\x7f]"; "") else "" end),
    ((.tool_input | if type == "object" then .prompt // "" else "" end)
      | if type == "string" then . else "" end
      | ([match("\\[parallel-task:[^\\]]+\\]")] | .[0].string // "")
      | gsub("[\\x00-\\x1f\\x7f]"; " ")),
    "_"
  ] | join("\u001f")
  end
' 2>/dev/null || true)

[ -n "$parsed" ] || exit 0
IFS=$'\x1f' read -r tool marker _ <<<"$parsed"
case "$tool" in Task | Agent) ;; *) exit 0 ;; esac
[ -n "$marker" ] || exit 0

task_id="${marker#\[parallel-task:}"
task_id="${task_id%\]}"

_is_valid_task_id() {
    local LC_ALL=C
    [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]]
}

if ! _is_valid_task_id "$task_id"; then
    echo "[swarm-parallel-gate] INVALID_TASK_ID: task_id '$task_id' must match ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\$ ('.'/'..' and leading '-' or '.' are rejected)." >&2
    exit 2
fi

# Strict allowlisted KEY=INT parser for fable-budget.conf (no shell sourcing / no eval).
_load_parallel_conf() {
    local conf="$1" my_uid conf_uid conf_size line key val
    [ ! -L "$conf" ] && [ -f "$conf" ] || return 0
    my_uid=$(id -u)
    conf_uid=$(stat -c '%u' -- "$conf" 2>/dev/null || echo -1)
    if [ "$conf_uid" != "$my_uid" ] && [ "$conf_uid" != "0" ]; then
        return 0
    fi
    conf_size=$(stat -c '%s' -- "$conf" 2>/dev/null || echo 0)
    if [[ ! "$conf_size" =~ ^[0-9]+$ ]] || (( ${#conf_size} > 10 || 10#$conf_size > 65536 )); then
        return 0
    fi
    local LC_ALL=C
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        case "$line" in
            '' | '#'*) continue ;;
        esac
        if [[ "$line" =~ ^[[:space:]]*([A-Z0-9_]+)=([0-9]+)[[:space:]]*(#.*)?$ ]]; then
            key="${BASH_REMATCH[1]}"
            val="${BASH_REMATCH[2]}"
            if (( ${#val} <= 9 )); then
                case "$key" in
                    PARALLEL_GATE_TTL_SECONDS)
                        if (( 10#$val >= 1 )); then
                            PARALLEL_GATE_TTL_SECONDS=$((10#$val))
                        fi
                        ;;
                    PARALLEL_GATE_MAX_SLOTS)
                        if (( 10#$val >= 1 )); then
                            PARALLEL_GATE_MAX_SLOTS=$((10#$val))
                        fi
                        ;;
                esac
            fi
        fi
    done <"$conf"
}

# ROOT解決(readlink -fでファイル自身のsymlinkを先に解決してからdirnameする)の理由:
# merged directory化(ディレクトリ全体symlink→per-file symlink)後は`dirname`がファイル名を落として
# から評価されるため、`cd -P dirname($BASH_SOURCE)`だけではファイル自身のsymlinkが未解決のまま
# (実測で確認済み)。
HERE="$(cd -P "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -P "$HERE/../../.." && pwd)"
conf="${FABLE_BUDGET_CONF:-$ROOT/agent/skills/swarm-implement/scripts/fable-budget.conf}"
PARALLEL_GATE_TTL_SECONDS=1800
PARALLEL_GATE_MAX_SLOTS=3
_load_parallel_conf "$conf"

umask 077
swarm_dir="$HOME/.claude/session-data/swarm"
slots_dir="$swarm_dir/.parallel-slots"
# CRITICAL: lockfile MUST live outside $slots_dir because parallel-gate.sh --status and
# test-parallel-gate.sh count active slots via `find "$slots_dir" -maxdepth 1 -type f | wc -l`.
lock_file="$swarm_dir/.parallel-slots.lock"

if [ -L "$swarm_dir" ]; then
    echo "[swarm-parallel-gate] refusing symlinked state directory: $swarm_dir" >&2
    exit 2
fi
mkdir -p "$swarm_dir"
if [ -L "$swarm_dir" ] || [ ! -d "$swarm_dir" ]; then
    echo "[swarm-parallel-gate] invalid state directory: $swarm_dir" >&2
    exit 2
fi
if [ -L "$slots_dir" ]; then
    echo "[swarm-parallel-gate] refusing symlinked slots directory: $slots_dir" >&2
    exit 2
fi
mkdir -p "$slots_dir"
if [ -L "$slots_dir" ] || [ ! -d "$slots_dir" ]; then
    echo "[swarm-parallel-gate] invalid slots directory: $slots_dir" >&2
    exit 2
fi
if [ -L "$lock_file" ]; then
    echo "[swarm-parallel-gate] refusing symlinked lockfile: $lock_file" >&2
    exit 2
fi

# Create lockfile without following symlinks before opening lock fd.
dd if=/dev/null of="$lock_file" oflag=append,nofollow conv=notrunc status=none 2>/dev/null || {
    echo "[swarm-parallel-gate] failed to initialize lockfile: $lock_file" >&2
    exit 2
}

exec 9>>"$lock_file"
if command -v flock >/dev/null 2>&1; then
    if ! flock -w 5 9; then
        echo "[swarm-parallel-gate] timed out waiting for slot mutex ($lock_file)" >&2
        exit 2
    fi
fi

# Exact-second TTL eviction + active slot count under mutex.
now=$(date +%s)
active_count=0
shopt -s nullglob dotglob
for sf in "$slots_dir"/*; do
    if [ -L "$sf" ] || [ ! -f "$sf" ]; then
        continue
    fi
    mt=$(stat -c '%Y' -- "$sf" 2>/dev/null || echo 0)
    if [[ "$mt" =~ ^[0-9]+$ ]] && (( ${#mt} <= 18 )) && [ $((now - 10#$mt)) -ge "$PARALLEL_GATE_TTL_SECONDS" ]; then
        rm -f -- "$sf" 2>/dev/null || true
        continue
    fi
    active_count=$((active_count + 1))
done
shopt -u nullglob dotglob

my_slot="$slots_dir/$task_id"
if [ -L "$my_slot" ]; then
    echo "[swarm-parallel-gate] refusing symlinked slot file: $my_slot" >&2
    exit 2
fi

if [ -f "$my_slot" ]; then
    # Idempotent refresh for same task_id without following symlinks.
    printf '%s\n' "$now" | dd of="$my_slot" oflag=nofollow status=none 2>/dev/null || {
        echo "[swarm-parallel-gate] failed to refresh slot for task '$task_id'" >&2
        exit 2
    }
    exit 0
fi

if [ "$active_count" -ge "$PARALLEL_GATE_MAX_SLOTS" ]; then
    echo "[swarm-parallel-gate] PARALLEL_LIMIT_EXCEEDED: $PARALLEL_GATE_MAX_SLOTS tasks already hold a Maker/Checker slot; wait for one to release (parallel-gate.sh --release <task-id>) before starting task '$task_id' (SWARM.md §1: 最大${PARALLEL_GATE_MAX_SLOTS}並列)." >&2
    exit 2
fi

# Atomic O_CREAT|O_EXCL|O_NOFOLLOW slot creation.
printf '%s\n' "$now" | dd of="$my_slot" conv=excl oflag=nofollow status=none 2>/dev/null || {
    echo "[swarm-parallel-gate] failed to acquire slot for task '$task_id'" >&2
    exit 2
}
exit 0
