#!/usr/bin/env bash
# swarm-relay メッセージプロトコル（SKILL.md §2）のエンコーダ。
# usage: relay-format.sh <init|precommit-check|handoff|gate-done> key1=val1 [key2=val2 ...]
# stdout: "[swarm-relay:<event>] key1=val1 key2=val2 ..." の1行
#
# 既知の制約: フィールドは空白区切りで連結する。value に空白を含めると relay-parse.sh が正しく分割
# できないため、本スクリプトは空白（タブ・改行含む）・制御文字・BiDi制御文字を含む value を拒否する。
# 自由文フィールド（handoff の summary 等）はハイフン/アンダースコア区切りの短い要約に収めること（SKILL.md §2 参照）。
set -euo pipefail
export LC_ALL=C

MAX_FIELD_BYTES=512
MAX_TOTAL_BYTES=2048

usage() {
  printf 'usage: relay-format.sh <init|precommit-check|handoff|gate-done> key1=val1 [key2=val2 ...]\n' >&2
  exit 1
}

validate_non_ascii_val() {
  local val="$1"
  if command -v python3 >/dev/null 2>&1; then
    printf '%s' "$val" | env -u LD_PRELOAD -u LD_LIBRARY_PATH python3 -I -B -c '
import sys

raw = sys.stdin.buffer.read()
try:
    text = raw.decode("utf-8")
except UnicodeDecodeError:
    sys.exit(1)

for ch in text:
    cp = ord(ch)
    if cp <= 0x1F or 0x7F <= cp <= 0x9F:
        sys.exit(1)
    if cp in (0x00A0, 0x061C, 0x200E, 0x200F, 0x2028, 0x2029):
        sys.exit(1)
    if 0x202A <= cp <= 0x202E or 0x2066 <= cp <= 0x2069:
        sys.exit(1)
    if ch.isspace():
        sys.exit(1)
'
    return $?
  fi

  # Fallback when python3 is unavailable: reject UTF-8 encodings of C1 (U+0080..U+009F),
  # NBSP (U+00A0), ALM (U+061C), LRM/RLM (U+200E..U+200F), LS/PS (U+2028..U+2029),
  # and BiDi overrides/isolates (U+202A..U+202E, U+2066..U+2069).
  case "$val" in
    *$'\xc2'[$'\x80'-$'\xa0']* | *$'\xd8\x9c'* | *$'\xe2\x80'[$'\x8e'$'\x8f'$'\xa8'-$'\xae']* | *$'\xe2\x81'[$'\xa6'-$'\xa9']*)
      return 1
      ;;
  esac
  return 0
}

event="${1:-}"
case "$event" in
  init | precommit-check | handoff | gate-done) ;;
  *) usage ;;
esac
shift

if [ "$#" -eq 0 ]; then
  usage
fi

total_bytes=$((14 + ${#event}))
idx=0

for field in "$@"; do
  idx=$((idx + 1))

  if (( ${#field} > MAX_FIELD_BYTES )); then
    printf 'swarm-relay: field #%d exceeds maximum length (%d bytes)\n' "$idx" "$MAX_FIELD_BYTES" >&2
    exit 1
  fi

  total_bytes=$((total_bytes + 1 + ${#field}))
  if (( total_bytes > MAX_TOTAL_BYTES )); then
    printf 'swarm-relay: total message length exceeds maximum (%d bytes)\n' "$MAX_TOTAL_BYTES" >&2
    exit 1
  fi

  case "$field" in
    *[[:space:]]* | *'|'* | *'['* | *']'*)
      printf 'swarm-relay: field #%d contains a reserved protocol delimiter (whitespace / newline / | / [ / ])\n' "$idx" >&2
      exit 1
      ;;
    *[[:cntrl:]]*)
      printf 'swarm-relay: field #%d contains a forbidden control character\n' "$idx" >&2
      exit 1
      ;;
  esac

  case "$field" in
    *=*) ;;
    *)
      printf 'swarm-relay: field #%d is not in key=val form\n' "$idx" >&2
      exit 1
      ;;
  esac

  key="${field%%=*}"
  val="${field#*=}"

  if [[ ! "$key" =~ ^[a-z][a-z0-9_-]{0,31}$ ]]; then
    printf 'swarm-relay: field #%d has an invalid key (must match ^[a-z][a-z0-9_-]{0,31}$)\n' "$idx" >&2
    exit 1
  fi

  if [ -z "$val" ]; then
    printf 'swarm-relay: field #%d has an empty value\n' "$idx" >&2
    exit 1
  fi

  if [[ ! "$val" =~ ^[!-~]+$ ]]; then
    if ! validate_non_ascii_val "$val"; then
      printf 'swarm-relay: field #%d contains a forbidden non-ASCII control, separator, BiDi, or invalid UTF-8 sequence\n' "$idx" >&2
      exit 1
    fi
  fi
done

IFS=' '
printf '[swarm-relay:%s] %s\n' "$event" "$*"
