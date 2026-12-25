#!/usr/bin/env bash
# swarm-relay メッセージプロトコル（SKILL.md §2）のデコーダ。
# usage: relay-parse.sh ["<message text>"]
#   引数を渡した場合はその文字列を、省略した場合は標準入力の先頭行（最大 8192B）を入力として使う。
# stdout (一致時, exit 0): "EVENT=<event>" の1行に続けてフィールドを1行ずつ
# stdout (非一致時, exit 1): "NOT_SWARM_RELAY_MESSAGE"
#   (swarm-relay の構造化メッセージではない = 普通の自由文として扱うべき、というシグナル)
set -euo pipefail
export LC_ALL=C

sanitize_rest() {
  local raw="$1"
  if command -v python3 >/dev/null 2>&1; then
    printf '%s' "$raw" | env -u LD_PRELOAD -u LD_LIBRARY_PATH python3 -I -B -c '
import re, sys

s = sys.stdin.buffer.read().decode("utf-8", errors="replace")
# Strip OSC (7-bit ESC ] and 8-bit 0x9D)
s = re.sub(r"(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)", "", s)
# Strip DCS / SOS / PM / APC (7-bit and 8-bit)
s = re.sub(r"(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)", "", s)
# Strip CSI (7-bit ESC [ and 8-bit 0x9B)
s = re.sub(r"(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]", "", s)
# Strip remaining 2-byte / nF ESC sequences (e.g. ESC c RIS, charset designators)
s = re.sub(r"\x1b[ -/]*[@-~]", "", s)
# Strip remaining C0 (preserving \t as field separator), DEL, C1, LS/PS, and BiDi controls
s = re.sub(r"[\x00-\x08\x0a-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]", "", s)
sys.stdout.buffer.write(s.encode("utf-8"))
'
    return $?
  fi

  # Fallback when python3 is unavailable
  local s="$raw"
  if command -v sed >/dev/null 2>&1; then
    s=$(printf '%s' "$s" | LC_ALL=C sed -E \
      -e 's/\x1b\][^\x07\x1b]*(\x07|\x1b\\)//g' \
      -e 's/\x1b\[[0-9;:?]*[ -\/]*[@-~]//g' \
      -e 's/\x1b[ -\/]*[@-~]//g' 2>/dev/null) || true
  fi
  if command -v tr >/dev/null 2>&1; then
    s=$(printf '%s' "$s" | LC_ALL=C tr -d '\000-\010\012-\037\177') || true
  fi
  printf '%s' "$s"
}

first_line=""
if [ "$#" -ge 1 ]; then
  first_line="${1%%$'\n'*}"
  first_line="${first_line:0:8192}"
else
  IFS= read -r -n 8192 first_line || true
fi

first_line="${first_line%$'\r'}"

if [[ "$first_line" =~ ^\[swarm-relay:(init|precommit-check|handoff|gate-done)\]([[:space:]]+(.*))?$ ]]; then
  event="${BASH_REMATCH[1]}"
  rest="${BASH_REMATCH[3]:-}"
  printf 'EVENT=%s\n' "$event"
  if [ -n "$rest" ]; then
    # ASCII printable + space/tab fast path; invoke sanitizer when any control or non-ASCII byte is present.
    if [[ ! "$rest" =~ ^[[:print:][:blank:]]*$ ]]; then
      rest=$(sanitize_rest "$rest")
    fi
    # word-splitting のみを行い glob 展開は行わない read を使う（受信メッセージは未検証入力であり、
    # `for field in $rest` の unquoted 展開は $rest に `*`/`?`/`[...]` が含まれるとカレントディレクトリの
    # ファイル名展開を引き起こすため使わない）。
    fields=()
    IFS=$' \t' read -ra fields <<< "$rest" || true
    if (( ${#fields[@]} > 0 )); then
      for tok in "${fields[@]}"; do
        [ -n "$tok" ] || continue
        case "$tok" in
          EVENT=*) continue ;;
        esac
        printf '%s\n' "$tok"
      done
    fi
  fi
  exit 0
fi

printf 'NOT_SWARM_RELAY_MESSAGE\n'
exit 1
