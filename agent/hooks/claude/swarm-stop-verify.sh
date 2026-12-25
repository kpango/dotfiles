#!/usr/bin/env bash
# Stop hook: 「完了しました」の自己申告終了を禁止する強制検証ゲート。
# - セッション中に Write/Edit したファイル ∩ git 未コミット変更 のみを検証対象にする
#   (無関係な dirty ファイルで Q&A セッションをブロックしない)
# - 失敗時は exit 2 でエラーログと共に修正ループへ引き戻す
# - stop_hook_active=true かつ diff+error ハッシュが前回と同一なら停滞と判断し即座に停止を許可する
# - SWARM_MAX_STOP_RETRIES (既定 5) 回連続で失敗したら Unified Credit Feedback として
#   停止を許可し、人間へのエスカレーションを指示する
# NOTE: リポジトリローカルの `.claude/swarm-stop-check.conf` による任意 `bash -c` 実行は
# CVE-2025-59536 相当の RCE ベクタになるため意図的に廃止した。
set -uo pipefail

command -v jq >/dev/null 2>&1 || exit 0

START_TS=$(date +%s)
DEADLINE_SECS=45

_time_left() {
    local now left
    now=$(date +%s)
    left=$((DEADLINE_SECS - (now - START_TS)))
    if [ "$left" -lt 0 ]; then
        left=0
    fi
    printf '%s' "$left"
}

# Single bounded jq pass (64 KiB) extracting session_id, cwd, transcript_path, stop_hook_active.
parsed=$(head -c 65536 | jq -r '
  if type != "object" then empty else
  [
    (.session_id // "" | if type == "string" then gsub("[\\x00-\\x1f\\x7f]"; "") else "" end),
    (.cwd // "" | if type == "string" then gsub("[\\x00-\\x1f\\x7f]"; "") else "" end),
    (.transcript_path // "" | if type == "string" then gsub("[\\x00-\\x1f\\x7f]"; "") else "" end),
    (if .stop_hook_active == true then "true" else "false" end),
    "_"
  ] | join("\u001f")
  end
' 2>/dev/null || true)

[ -n "$parsed" ] || exit 0
IFS=$'\x1f' read -r raw_session cwd transcript stop_hook_active _ <<<"$parsed"
[ -n "$cwd" ] && [ -d "$cwd" ] || exit 0

root=$(GIT_OPTIONAL_LOCKS=0 git -C "$cwd" rev-parse --show-toplevel 2>/dev/null) || exit 0
real_root=$(realpath -- "$root" 2>/dev/null) || exit 0

_sanitize_slug() {
    local LC_ALL=C
    local s="$1"
    if [[ "$s" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]]; then
        printf '%s' "$s"
    else
        printf 'unknown'
    fi
}

session=$(_sanitize_slug "$raw_session")
repo_name=$(basename -- "$real_root")
repo_slug=$(_sanitize_slug "${repo_name//[^A-Za-z0-9_.-]/_}")

# hadolint/golangci-lint呼び出しはswarm-lint-lib.shの共有実装を使う。欠落時は fail-open。
HERE="$(cd -P "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)"
lint_lib="$(cd -P "$HERE/../.." && pwd)/skills/swarm-implement/scripts/swarm-lint-lib.sh"
# shellcheck disable=SC1090
[ ! -L "$lint_lib" ] && [ -f "$lint_lib" ] && . "$lint_lib"

state_dir="$HOME/.claude/session-data/swarm"
counter_file="$state_dir/stop-retries-${session}-${repo_slug}"
hash_file="$state_dir/stop-hash-${session}-${repo_slug}"
lock_file="$state_dir/.stop-verify-${session}-${repo_slug}.lock"

raw_max="${SWARM_MAX_STOP_RETRIES:-5}"
if [[ "$raw_max" =~ ^[0-9]+$ ]] && (( ${#raw_max} <= 6 && 10#$raw_max >= 1 )); then
    max=$((10#$raw_max))
else
    max=5
fi

_clear_state() {
    [ ! -L "$counter_file" ] && rm -f -- "$counter_file" 2>/dev/null || true
    [ ! -L "$hash_file" ] && rm -f -- "$hash_file" 2>/dev/null || true
}

_run_sanitized() {
    local secs="$1"
    shift
    local -a env_cmd=(
        env
        -u LD_PRELOAD -u LD_AUDIT -u LD_LIBRARY_PATH -u GCONV_PATH
        -u DYLD_INSERT_LIBRARIES -u DYLD_LIBRARY_PATH
        -u PYTHONPATH -u PYTHONSTARTUP -u PYTHONHOME
        -u PYTHONINSPECT -u PYTHONUSERBASE -u PYTHONEXECUTABLE
        -u ZDOTDIR -u ENV -u BASH_ENV
    )
    if command -v timeout >/dev/null 2>&1; then
        "${env_cmd[@]}" timeout -k 5 "$secs" "$@"
    else
        "${env_cmd[@]}" "$@"
    fi
}

_validate_json_file() {
    local secs="$1" fpath="$2"
    _run_sanitized "$secs" python3 -I -B -c '
import json, os, stat, sys
p = sys.argv[1]
fd = -1
try:
    fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_size > 2097152:
        sys.exit(0)
    with os.fdopen(fd, "rb") as fp:
        fd = -1
        json.load(fp)
except (json.JSONDecodeError, UnicodeDecodeError) as e:
    print(e, file=sys.stderr)
    sys.exit(1)
except OSError:
    sys.exit(0)
finally:
    if fd >= 0:
        os.close(fd)
' "$fpath" 2>&1
}

_file_within_size_cap() {
    local fpath="$1" fsize
    [ ! -L "$fpath" ] && [ -f "$fpath" ] || return 1
    fsize=$(stat -c '%s' -- "$fpath" 2>/dev/null || echo 0)
    [[ "$fsize" =~ ^[0-9]+$ ]] && (( ${#fsize} <= 18 && 10#$fsize <= 2097152 ))
}

# swarm-evolve 用の証拠ログ: rejection のカテゴリのみ追記 (機密なし・軽量・symlink/FIFO耐性)
log_evolve_event() {
    local category="$1"
    local log="$state_dir/evolve-log.jsonl"
    (
        umask 077
        [ ! -L "$state_dir" ] || exit 0
        mkdir -p "$state_dir" 2>/dev/null || exit 0
        [ ! -L "$state_dir" ] && [ -d "$state_dir" ] || exit 0
        [ ! -L "$log" ] || exit 0
        jq -nc --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg repo "$repo_name" \
            --arg hook "stop-verify" --arg category "$category" \
            '{ts:$ts,repo:$repo,hook:$hook,category:$category}' 2>/dev/null \
            | dd of="$log" oflag=append,nofollow,nonblock conv=notrunc status=none 2>/dev/null
    ) || true
}

# --- セッション中に編集されたファイルを transcript から抽出 (NUL-safe) ---
declare -A edited_set=()
if [ -n "$transcript" ] && [ ! -L "$transcript" ] && [ -f "$transcript" ]; then
    while IFS= read -r -d '' ep; do
        [ -n "$ep" ] || continue
        if [ ! -L "$ep" ] && [ -f "$ep" ]; then
            rep=$(realpath -- "$ep" 2>/dev/null) || continue
            edited_set["$rep"]=1
        fi
    done < <(jq -rj '
        .message.content[]?
        | select(.type == "tool_use")
        | select(.name == "Write" or .name == "Edit" or .name == "MultiEdit" or .name == "NotebookEdit")
        | .input.file_path // empty
        | select(type == "string" and (contains("\u0000") | not))
        | . + "\u0000"
    ' -- "$transcript" 2>/dev/null || true)
fi

if [ "${#edited_set[@]}" -eq 0 ]; then
    _clear_state
    exit 0
fi

# --- git 未コミット変更との積集合 (NUL-safe, handles renames/copies) ---
declare -a targets=()
declare -A seen_targets=()
while IFS= read -r -d '' entry; do
    [ "${#entry}" -ge 4 ] || continue
    xy="${entry:0:2}"
    rel_path="${entry:3}"
    case "$xy" in
        R? | ?R | C? | ?C)
            IFS= read -r -d '' _orig || true
            ;;
    esac
    full_path="$real_root/$rel_path"
    [ ! -L "$full_path" ] && [ -f "$full_path" ] || continue
    real_f=$(realpath -- "$full_path" 2>/dev/null) || continue
    case "$real_f" in
        "$real_root"/*) ;;
        *) continue ;;
    esac
    if [ -n "${edited_set[$real_f]+x}" ] && [ -z "${seen_targets[$real_f]+x}" ]; then
        seen_targets["$real_f"]=1
        targets+=("$real_f")
    fi
done < <(GIT_OPTIONAL_LOCKS=0 git -C "$real_root" status -z --porcelain=v1 --untracked-files=all 2>/dev/null || true)

if [ "${#targets[@]}" -eq 0 ]; then
    _clear_state
    exit 0
fi

errors=""
append_err() { errors="${errors}${errors:+$'\n'}$1"; }

# --- リポジトリ別の検証 (global 45s wall-clock deadline) ---
declare -a go_dirs=()
declare -A seen_go_dirs=()
for f in "${targets[@]}"; do
    left=$(_time_left)
    [ "$left" -gt 0 ] || break
    cmd_t=10
    [ "$left" -lt "$cmd_t" ] && cmd_t="$left"
    [ ! -L "$f" ] && [ -f "$f" ] || continue
    case "$f" in
        *.json)
            command -v python3 >/dev/null 2>&1 || continue
            out=$(_validate_json_file "$cmd_t" "$f")
            rc=$?
            if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
                append_err "JSON invalid: $f"$'\n'"$(printf '%s' "$out" | head -5)"
            fi
            ;;
        *.Dockerfile | */Dockerfile)
            if command -v hadolint >/dev/null 2>&1 && command -v swarm_lint_dockerfile >/dev/null 2>&1; then
                out=$(swarm_lint_dockerfile "$f" "$real_root")
                rc=$?
                if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
                    append_err "hadolint failed: $f"$'\n'"$(printf '%s' "$out" | head -20)"
                fi
            fi
            ;;
        */zsh/* | *.zsh | */zshrc | */zshenv)
            command -v zsh >/dev/null 2>&1 || continue
            _file_within_size_cap "$f" || continue
            out=$(_run_sanitized "$cmd_t" zsh -f -n -- "$f" 2>&1)
            rc=$?
            if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
                append_err "zsh syntax error: $f"$'\n'"$(printf '%s' "$out" | head -10)"
            fi
            ;;
        *.go)
            case "$f" in *_vtproto.pb.go | *.pb.go) continue ;; esac
            if command -v gofmt >/dev/null 2>&1 && _file_within_size_cap "$f"; then
                fmt=$(_run_sanitized "$cmd_t" gofmt -l -- "$f" 2>/dev/null || true)
                [ -n "$fmt" ] && append_err "gofmt required: $f"
            fi
            d=$(dirname -- "$f")
            if [ -z "${seen_go_dirs[$d]+x}" ]; then
                seen_go_dirs["$d"]=1
                go_dirs+=("$d")
            fi
            ;;
        *.sh)
            _file_within_size_cap "$f" || continue
            out=$(_run_sanitized "$cmd_t" bash -n -- "$f" 2>&1)
            rc=$?
            if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
                append_err "bash syntax error: $f"$'\n'"$(printf '%s' "$out" | head -10)"
            fi
            ;;
    esac
done

# vald: 編集した Go パッケージに限定した golangci-lint (bounded by remaining global deadline)。
if command -v swarm_lint_is_vald_repo >/dev/null 2>&1 && swarm_lint_is_vald_repo "$real_root"; then
    if [ "${#go_dirs[@]}" -gt 0 ] && command -v golangci-lint >/dev/null 2>&1 && command -v swarm_lint_go_package >/dev/null 2>&1; then
        for d in "${go_dirs[@]}"; do
            left=$(_time_left)
            [ "$left" -gt 0 ] || break
            rel=$(realpath --relative-to="$real_root" -- "$d" 2>/dev/null) || continue
            out=$(swarm_lint_go_package "$d" "$real_root" "$left" --new-from-rev=HEAD)
            rc=$?
            if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
                append_err "golangci-lint failed: ./$rel/"$'\n'"$(printf '%s' "$out" | head -40)"
            fi
        done
    fi
fi

# --- 判定 ---
if [ -z "$errors" ]; then
    _clear_state
    exit 0
fi

# Compute diff + target-file + error stagnation fingerprint.
cur_hash=""
if command -v sha256sum >/dev/null 2>&1; then
    cur_hash=$(
        {
            GIT_OPTIONAL_LOCKS=0 git -C "$real_root" diff -- "${targets[@]}" 2>/dev/null || true
            sha256sum -- "${targets[@]}" 2>/dev/null || true
            printf '\n---ERRORS---\n%s\n' "$errors"
        } | sha256sum | awk '{print $1}'
    )
fi

# Persist counter & stagnation hash under flock + umask 077 + O_NOFOLLOW.
n=1
stagnated=0
if [ ! -L "$state_dir" ]; then
    (
        umask 077
        mkdir -p "$state_dir" 2>/dev/null || exit 0
    )
fi
if [ ! -L "$state_dir" ] && [ -d "$state_dir" ] && [ ! -L "$lock_file" ]; then
    umask 077
    if dd if=/dev/null of="$lock_file" oflag=append,nofollow conv=notrunc status=none 2>/dev/null; then
        exec 9>>"$lock_file"
        if command -v flock >/dev/null 2>&1; then
            flock -w 5 9 || true
        fi
        prev_hash=""
        if [ ! -L "$hash_file" ] && [ -f "$hash_file" ]; then
            prev_hash=$(head -c 128 -- "$hash_file" 2>/dev/null | tr -d '\r\n' || true)
        fi
        if [ "$stop_hook_active" = "true" ] && [ -n "$cur_hash" ] && [ -n "$prev_hash" ] && [ "$cur_hash" = "$prev_hash" ]; then
            stagnated=1
            _clear_state
        else
            raw_n="0"
            if [ ! -L "$counter_file" ] && [ -f "$counter_file" ]; then
                raw_n=$(head -c 32 -- "$counter_file" 2>/dev/null | tr -d '\r\n' || echo 0)
            fi
            if [[ "$raw_n" =~ ^[0-9]+$ ]] && (( ${#raw_n} <= 6 )); then
                n=$((10#$raw_n + 1))
            else
                n=1
            fi
            if [ ! -L "$counter_file" ]; then
                printf '%s\n' "$n" | dd of="$counter_file" oflag=nofollow status=none 2>/dev/null || true
            fi
            if [ -n "$cur_hash" ] && [ ! -L "$hash_file" ]; then
                printf '%s\n' "$cur_hash" | dd of="$hash_file" oflag=nofollow status=none 2>/dev/null || true
            fi
        fi
        exec 9>&-
    fi
fi

if [ "$stagnated" -eq 1 ]; then
    jq -nc --arg msg "[swarm] Stop 検証が同一の diff・エラー状態で停滞 (stop_hook_active=true) したためループを停止します。失敗内容を確認し人間の判断を仰いでください。" \
        '{systemMessage: $msg}'
    exit 0
fi

if [ "$n" -ge "$max" ]; then
    # Unified Credit Feedback: 予算超過 — 停止を許可し人間へエスカレーション
    _clear_state
    jq -nc --arg msg "[swarm] Stop 検証が ${max} 回連続で失敗しました。試行予算を超過したためループを停止します。軌跡ログに失敗の軌跡 (エラー内容・試した対処) を記録し、人間の判断を仰いでください。" \
        '{systemMessage: $msg}'
    exit 0
fi

for cat in "JSON invalid" "hadolint failed" "golangci-lint failed" "gofmt required" \
           "zsh syntax error" "bash syntax error"; do
    case "$errors" in *"$cat"*) log_evolve_event "$cat" ;; esac
done

{
    echo "[swarm-stop-verify] 検証失敗 (試行 $n/$max)。完了申告は許可されない。以下を修正してから終了すること:"
    printf '%s\n' "$errors"
} >&2
exit 2
