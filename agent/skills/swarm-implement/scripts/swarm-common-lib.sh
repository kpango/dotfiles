#!/usr/bin/env bash
# swarm-* skill scripts が共有する root/path 解決・予算設定ロード・原子的書込の単一ソース。
# これまで各スクリプトへ直書きされていた以下カテゴリの重複を集約する
# (flock-guard-lib.sh / write-scope-lib.sh と同じ「1箇所修正」パターン)。
#
#  (1) swarm 状態ディレクトリのベースパス
#      ($HOME/.claude/session-data/swarm を 10+ スクリプトが直書きしていた)。
#  (2) git root 解決の2系統。**用途で必ず使い分ける** — 両者を混同すると
#      project_dotfiles_swarm_trajectory_log_worktree_fragmentation のような
#      「軌跡ログがworktreeごとに分裂する」バグや、ミッションworktree内の
#      @fix_plan.md を取り違えるバグを生む:
#        - swarm_repo_root      : `git rev-parse --show-toplevel` 相当。呼び出し
#          位置の worktree 根を返す(worktree-local)。@fix_plan.md 等、ミッション
#          worktree 内にあるローカル成果物を扱うスクリプトはこちらを使う。
#        - swarm_canonical_root : worktree/本体間で共有される --git-common-dir から
#          本体リポジトリ根を逆算する(worktree-safe)。worktree を跨いで共有する
#          状態(軌跡ログ・relay・cross-worktree集計)を扱うスクリプトはこちら
#          (agents-log-lib.sh / list-siblings.sh と同一idiom)。
#  (3) fable-budget.conf の非実行 KEY=INT パーサ (CWE-94 対策)。
#  (4) 原子的ファイル書込ヘルパ (swarm_atomic_write)。
#
# 本ライブラリは sourced 前提のため `set -e` / `set -u` を張らない(呼び出し元の
# オプションを尊重する)。関数のみを定義し、直接実行時のみ簡易セルフテストを行う。

if [[ "${BASH_SOURCE[0]:-}" != "${0:-}" ]]; then
  if [[ "${_SWARM_COMMON_LIB_LOADED:-0}" == "1" ]]; then
    return 0
  fi
  _SWARM_COMMON_LIB_LOADED=1
fi

# swarm 状態ディレクトリのベース。既定は Claude Code の
# $HOME/.claude/session-data/swarm。テスト等では $HOME を隔離するか、
# SWARM_STATE_DIR で明示上書きする(既存の FABLE_BUDGET_CONF/PASS_REPO_ROOT と
# 同様の上書き規約)。
swarm_state_dir() { # -> swarm 状態ディレクトリのベース絶対パス (末尾スラッシュ無し)
  local dir
  if [ -n "${SWARM_STATE_DIR:-}" ]; then
    dir="$SWARM_STATE_DIR"
  elif [ -n "${HOME:-}" ]; then
    dir="$HOME"
    while [[ "$dir" == */ && "$dir" != "/" ]]; do
      dir="${dir%/}"
    done
    if [ "$dir" = "/" ]; then
      dir="/.claude/session-data/swarm"
    else
      dir="${dir}/.claude/session-data/swarm"
    fi
  else
    return 1
  fi
  case "$dir" in
    /*) ;;
    *) return 1 ;;
  esac
  while [[ "$dir" == */ && "$dir" != "/" ]]; do
    dir="${dir%/}"
  done
  printf '%s' "$dir"
}

swarm_repo_root() { # -> 呼び出し位置の worktree 根 (worktree-local)
  git rev-parse --show-toplevel
}

swarm_canonical_root() { # -> 本体リポジトリ根 (worktree-safe canonical)
  local git_dir common_dir is_bare
  git_dir=$(git rev-parse --git-common-dir 2>/dev/null) || return 1
  [ -n "$git_dir" ] || return 1
  common_dir=$(CDPATH='' cd -P -- "$git_dir" 2>/dev/null && pwd -P) || return 1
  is_bare=$(git rev-parse --is-bare-repository 2>/dev/null || true)
  if [ "$is_bare" = "true" ]; then
    printf '%s\n' "$common_dir"
  else
    dirname -- "$common_dir"
  fi
}

# 予算定数の単一ソース fable-budget.conf を厳格な allowlist KEY=INT パーサで
# 読み込む(シェル実行 / eval なし)。値のフォールバック既定値(: "${VAR:=...}")は
# 呼び出し元が必要なサブセットのみ宣言する。引数 conf_path > FABLE_BUDGET_CONF >
# 本ライブラリ隣接の fable-budget.conf の優先順で解決し、異常時は常に return 0
# で呼び出し元既定値を保持する。
swarm_load_budget_conf() { # [conf_path]
  local conf="${1:-}" self_path self_dir resolved
  if [ -z "$conf" ]; then
    if [ -n "${FABLE_BUDGET_CONF:-}" ]; then
      conf="$FABLE_BUDGET_CONF"
    else
      self_path="${BASH_SOURCE[0]:-}"
      [ -n "$self_path" ] || return 0
      if command -v readlink >/dev/null 2>&1; then
        if resolved=$(readlink -f -- "$self_path" 2>/dev/null) && [ -n "$resolved" ]; then
          self_path="$resolved"
        fi
      fi
      if [[ "$self_path" == */* ]]; then
        self_dir="${self_path%/*}"
        [ -n "$self_dir" ] || self_dir="/"
      else
        self_dir="."
      fi
      conf="${self_dir}/fable-budget.conf"
    fi
  fi

  [ ! -L "$conf" ] && [ -f "$conf" ] && [ -r "$conf" ] || return 0

  local my_uid="${EUID:-}" conf_uid="" conf_size=""
  if command -v stat >/dev/null 2>&1; then
    if conf_uid=$(stat -c '%u' -- "$conf" 2>/dev/null) && [ -n "$conf_uid" ]; then
      :
    elif conf_uid=$(stat -f '%u' -- "$conf" 2>/dev/null) && [ -n "$conf_uid" ]; then
      :
    else
      conf_uid=""
    fi
    if [ -n "$conf_uid" ]; then
      if [ -n "$my_uid" ]; then
        if [ "$conf_uid" != "$my_uid" ] && [ "$conf_uid" != "0" ]; then
          return 0
        fi
      elif [ "$conf_uid" != "0" ] && [ ! -O "$conf" ]; then
        return 0
      fi
    elif [ ! -O "$conf" ]; then
      return 0
    fi
  else
    if [ ! -O "$conf" ]; then
      return 0
    fi
  fi

  if command -v stat >/dev/null 2>&1; then
    if conf_size=$(stat -c '%s' -- "$conf" 2>/dev/null) && [ -n "$conf_size" ]; then
      :
    elif conf_size=$(stat -f '%z' -- "$conf" 2>/dev/null) && [ -n "$conf_size" ]; then
      :
    else
      conf_size=""
    fi
  fi
  if [ -z "$conf_size" ] && command -v wc >/dev/null 2>&1; then
    conf_size=$(wc -c <"$conf" 2>/dev/null || true)
    conf_size="${conf_size//[[:space:]]/}"
  fi

  local LC_ALL=C
  if [[ ! "$conf_size" =~ ^[0-9]+$ ]] || (( ${#conf_size} > 10 || 10#$conf_size > 65536 )); then
    return 0
  fi

  local line key val parsed_val
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in
      '' | '#'*) continue ;;
    esac
    if [[ "$line" =~ ^[[:space:]]*([A-Z0-9_]+)=([0-9]+)[[:space:]]*(#.*)?$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      if (( ${#val} <= 9 )); then
        parsed_val=$((10#$val))
        if (( parsed_val >= 1 )); then
          # shellcheck disable=SC2034
          case "$key" in
            FABLE_TASK_MAX)                FABLE_TASK_MAX=$parsed_val ;;
            FABLE_MISSION_MAX)             FABLE_MISSION_MAX=$parsed_val ;;
            FABLE_GRANT_TTL_SECONDS)       FABLE_GRANT_TTL_SECONDS=$parsed_val ;;
            FABLE_SPOT_LOG_MAX_LINES)      FABLE_SPOT_LOG_MAX_LINES=$parsed_val ;;
            FABLE_SPOT_LOG_KEEP_LINES)     FABLE_SPOT_LOG_KEEP_LINES=$parsed_val ;;
            BUDGET_TASK_MAX_DEFAULT)       BUDGET_TASK_MAX_DEFAULT=$parsed_val ;;
            BUDGET_MISSION_MAX_DEFAULT)    BUDGET_MISSION_MAX_DEFAULT=$parsed_val ;;
            WRITE_SCOPE_GRANT_TTL_SECONDS) WRITE_SCOPE_GRANT_TTL_SECONDS=$parsed_val ;;
            PARALLEL_GATE_TTL_SECONDS)     PARALLEL_GATE_TTL_SECONDS=$parsed_val ;;
            PARALLEL_GATE_MAX_SLOTS)       PARALLEL_GATE_MAX_SLOTS=$parsed_val ;;
          esac
        fi
      fi
    fi
  done <"$conf"
  return 0
}

# 同一ディレクトリ上の mktemp + rename(mv -fT --) による原子的ファイル書込。
swarm_atomic_write() { # <target> <content>
  local target="${1:-}" content="${2:-}" dir base template_dir tmp
  [ -n "$target" ] || return 1
  if [[ "$target" == */* ]]; then
    dir="${target%/*}"
    [ -n "$dir" ] || dir="/"
    base="${target##*/}"
  else
    dir="."
    base="$target"
  fi
  [ -n "$base" ] && [ "$base" != "." ] && [ "$base" != ".." ] || return 1
  [ ! -L "$dir" ] && [ -d "$dir" ] || return 1
  [ ! -L "$target" ] && [ ! -d "$target" ] || return 1
  command -v mktemp >/dev/null 2>&1 || return 1

  template_dir="$dir"
  case "$template_dir" in
    -*) template_dir="./$template_dir" ;;
  esac
  tmp=$(umask 077 && mktemp "${template_dir}/.${base}.tmp.XXXXXX") || return 1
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

if [[ "${BASH_SOURCE[0]:-}" == "${0:-}" ]]; then
  printf 'state_dir=%s\n' "$(swarm_state_dir || echo '(unset)')"
  printf 'repo_root=%s\n' "$(swarm_repo_root 2>/dev/null || echo '(not a git repo)')"
  printf 'canonical_root=%s\n' "$(swarm_canonical_root 2>/dev/null || echo '(not a git repo)')"
fi
