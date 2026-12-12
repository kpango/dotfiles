#!/usr/bin/env bash
# ミッション軌跡ログ(旧: プロジェクトルート AGENTS.md)の書き込み先を返す単一ソース。
# 背景: 一部のコーディングエージェントは "AGENTS.md" をプロジェクトルートで自動検出し
# CLAUDE.md と同格の指示ファイルとして読み込む。プロジェクトルートの AGENTS.md を巨大な
# 追記専用ログに転用すると、そうしたツールに壊れた/無関係な指示として渡ってしまうため、
# 軌跡ログはリポジトリ外の kpango/pass リポジトリへ退避する(個人環境固有の前提。他環境では
# 下記 PASS_REPO_ROOT を上書きすること)。
if [[ "${BASH_SOURCE[0]:-}" != "${0:-}" ]]; then
  if [ "${_AGENTS_LOG_LIB_LOADED:-0}" = "1" ]; then
    return 0
  fi
  _AGENTS_LOG_LIB_LOADED=1
fi

_agents_log_self="${BASH_SOURCE[0]:-}"
if command -v readlink >/dev/null 2>&1; then
  _agents_log_self=$(readlink -f -- "$_agents_log_self" 2>/dev/null || printf '%s' "$_agents_log_self")
fi
_agents_log_dir="${_agents_log_self%/*}"
if [ "$_agents_log_dir" = "$_agents_log_self" ]; then
  _agents_log_dir="."
fi
# shellcheck source=swarm-common-lib.sh
. "$_agents_log_dir/swarm-common-lib.sh"
unset _agents_log_self _agents_log_dir

: "${PASS_REPO_ROOT:=${HOME:-}/go/src/github.com/kpango/pass}"

agents_log_path() { # -> 現在のリポジトリ用ミッション軌跡ログの絶対パス
  local root slug base dir
  # `git rev-parse --show-toplevel` はミッションworktree内ではworktree自身の絶対パスを返し、
  # 本体リポジトリと異なるslugになって軌跡ログが分裂する(2026-08-26 agent-skill-evolution-research・
  # 2026-08-27 swarm-workflow-optimization で2回独立に観測、swarm-evolve提案2026-09-03採択)。
  # worktree/本体リポジトリ間で共有される --git-common-dir(常にmain repoの.gitディレクトリを指す)
  # から本体rootを逆算し、常に本体リポジトリの絶対パスへ正規化する。導出ロジックは
  # swarm-common-lib.sh の swarm_canonical_root に集約(list-siblings.sh と同一idiom)。
  root=$(swarm_canonical_root) || return 1
  slug="${root//\//-}"   # Claude Code の claude/projects/<slug> 命名規則に揃える
  slug="${slug//./-}"    # (例: github.com -> github-com)
  base="${PASS_REPO_ROOT:-${HOME:-}/go/src/github.com/kpango/pass}"
  while [ "$base" != "/" ] && [ "${base%/}" != "$base" ]; do
    base="${base%/}"
  done
  [ -n "$base" ] || return 1
  if [ "$base" = "/" ]; then
    dir="/claude/swarm-history"
  else
    dir="$base/claude/swarm-history"
  fi
  if [ ! -L "$base" ] && [ ! -L "${dir%/swarm-history}" ] && [ ! -L "$dir" ]; then
    ( umask 077; mkdir -p -- "$dir" ) 2>/dev/null || true
  fi
  printf '%s/%s.md\n' "$dir" "$slug"
}

_agents_log_sanitize_line() { # stdin -> sanitized, secret-redacted, <=4095B single line on stdout
  if command -v python3 >/dev/null 2>&1; then
    env \
      -u PYTHONPATH \
      -u PYTHONHOME \
      -u PYTHONSTARTUP \
      -u PYTHONINSPECT \
      -u PYTHONUSERBASE \
      -u PYTHONWARNINGS \
      -u PYTHONDEBUG \
      -u LD_PRELOAD \
      -u LD_LIBRARY_PATH \
      python3 -I -B -c '
import re, sys

raw = sys.stdin.buffer.read().decode("utf-8", errors="replace")
# Flatten CR/LF and tab to single space
s = raw.replace("\r", " ").replace("\n", " ").replace("\t", " ")
# Strip ANSI OSC, CSI, other ESC sequences, C0/C1, and BiDi controls
s = re.sub(r"(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)", "", s)
s = re.sub(r"(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]", "", s)
s = re.sub(r"\x1b[@-Z\\-_]", "", s)
s = re.sub(r"[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]", "", s)
# Redact common secret patterns
s = re.sub(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:.*?-----END [A-Z0-9 ]*PRIVATE KEY-----|.*)", "[REDACTED_PEM]", s)
s = re.sub(r"\b(?:A3T[A-Z0-9]|AKIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASIA)[A-Z0-9]{16}\b", "[REDACTED_AWS]", s)
s = re.sub(r"\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b", "[REDACTED_GH]", s)
s = re.sub(r"\bsk-(?:proj-|ant-api[0-9]{2}-)?[A-Za-z0-9_-]{20,}\b", "[REDACTED_API_KEY]", s)
s = re.sub(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b", "[REDACTED_SLACK]", s)
s = re.sub(r"(?i)\b(Bearer)[ \t]+[A-Za-z0-9._~+/=-]{8,}", r"\1 [REDACTED]", s)
# Cap line content at 4095 bytes (UTF-8 boundary safe; +1B LF <= 4096B)
b = s.encode("utf-8")
if len(b) > 4095:
    b = b[:4095].decode("utf-8", errors="ignore").encode("utf-8")
sys.stdout.buffer.write(b)
' 2>/dev/null && return 0
  fi
  # Fallback when python3 is unavailable
  local s
  s=$(cat)
  s="${s//$'\r'/ }"
  s="${s//$'\n'/ }"
  s="${s//$'\t'/ }"
  if command -v sed >/dev/null 2>&1; then
    s=$(printf '%s' "$s" | LC_ALL=C sed -E \
      -e 's/\x1b\][^\x07\x1b]*(\x07|\x1b\\)//g' \
      -e 's/\x1b\[[0-9;:?]*[ -\/]*[@-~]//g' \
      -e 's/[\x00-\x1f\x7f]//g' \
      -e 's/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*/[REDACTED_PEM]/g' \
      -e 's/(A3T[A-Z0-9]|AKIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASIA)[A-Z0-9]{16}/[REDACTED_AWS]/g' \
      -e 's/(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})/[REDACTED_GH]/g' \
      -e 's/sk-(proj-|ant-api[0-9]{2}-)?[A-Za-z0-9_-]{20,}/[REDACTED_API_KEY]/g' \
      -e 's/xox[baprs]-[A-Za-z0-9-]{10,}/[REDACTED_SLACK]/g' \
      -e 's/[Bb][Ee][Aa][Rr][Ee][Rr][[:space:]]+[A-Za-z0-9._~+\/=-]{8,}/Bearer [REDACTED]/g' 2>/dev/null) || true
  fi
  local LC_ALL=C
  printf '%s' "${s:0:4095}"
}

agents_log_append() { # <message> [log_path] -> safely append bounded sanitized line via O_NOFOLLOW
  local msg="${1:-}" target="${2:-}"
  if [ -z "$target" ]; then
    target=$(agents_log_path) || return 1
  fi
  [ -n "$target" ] || return 1
  command -v dd >/dev/null 2>&1 || return 1

  local parent
  parent="${target%/*}"
  if [ "$parent" = "$target" ]; then
    parent="."
  elif [ -z "$parent" ]; then
    parent="/"
  fi

  if [ -L "$parent" ]; then
    return 1
  fi
  if [ ! -d "$parent" ]; then
    if [ -e "$parent" ]; then
      return 1
    fi
    local anc="$parent"
    while [ -n "$anc" ] && [ "$anc" != "/" ] && [ "$anc" != "." ]; do
      if [ -L "$anc" ]; then
        return 1
      fi
      if [ "${anc%/*}" = "$anc" ]; then
        break
      fi
      anc="${anc%/*}"
    done
    ( umask 077; mkdir -p -- "$parent" ) 2>/dev/null || return 1
  fi
  if [ -L "$parent" ] || [ ! -d "$parent" ]; then
    return 1
  fi
  if [ -L "$target" ]; then
    return 1
  fi
  if [ -e "$target" ] && [ ! -f "$target" ]; then
    return 1
  fi

  local line
  line=$(printf '%s' "$msg" | _agents_log_sanitize_line) || return 1
  (
    umask 077
    trap '' XFSZ
    printf '%s\n' "$line" | dd of="$target" oflag=append,nofollow,nonblock conv=notrunc status=none
  ) 2>/dev/null
}

if [[ "${BASH_SOURCE[0]:-}" == "${0:-}" ]]; then
  set -euo pipefail
  agents_log_path
fi
