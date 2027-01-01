#!/usr/bin/env bash
# SWARM.md を編集したら実行する。CORE.md の「節インデックス」の行範囲を SWARM.md の実見出しから再生成する。
# 節の説明文(2列目)は CORE.md の既存行を保持する。SWARM.md に無い節番号の行は error。
# usage: refresh-index.sh [--check]
set -euo pipefail

check_only=false
for arg in "$@"; do
  case "$arg" in
    --check) check_only=true ;;
    *)
      printf 'ERROR: unknown option: %s (usage: refresh-index.sh [--check])\n' "$arg" >&2
      exit 2
      ;;
  esac
done

here="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
swarm="$(CDPATH='' cd -P -- "$here/../.." && pwd -P)/SWARM.md"
core="$here/CORE.md"

if [ -L "$swarm" ] || [ ! -f "$swarm" ] || [ ! -r "$swarm" ]; then
  printf 'ERROR: SWARM.md must be a readable regular file (non-symlink): %s\n' "$swarm" >&2
  exit 1
fi
if [ -L "$core" ] || [ ! -f "$core" ] || [ ! -r "$core" ]; then
  printf 'ERROR: CORE.md must be a readable regular file (non-symlink): %s\n' "$core" >&2
  exit 1
fi

# CommonMark §4.5 のフェンスコードブロックを無視しつつ「## N.」見出しと総行数を抽出する。
# 重複する節番号は fail-closed で拒否する。
scan_out=""
if ! scan_out="$(LC_ALL=C awk '
  BEGIN {
    in_fence = 0
    fence_char = ""
    fence_len = 0
    dup = 0
  }
  {
    line = $0
    sub(/\r$/, "", line)
    if (in_fence) {
      if (line ~ /^ ? ? ?[`~]/) {
        s = line
        sub(/^ ? ? ?/, "", s)
        sub(/[ \t]*$/, "", s)
        n = length(s)
        if (n >= fence_len) {
          all_same = 1
          for (i = 1; i <= n; i++) {
            if (substr(s, i, 1) != fence_char) {
              all_same = 0
              break
            }
          }
          if (all_same) {
            in_fence = 0
            fence_char = ""
            fence_len = 0
          }
        }
      }
      next
    }
    if (line ~ /^ ? ? ?```/) {
      s = line
      sub(/^ ? ? ?/, "", s)
      n = 0
      while (substr(s, n + 1, 1) == "`") n++
      info = substr(s, n + 1)
      if (index(info, "`") == 0) {
        in_fence = 1
        fence_char = "`"
        fence_len = n
      }
      next
    }
    if (line ~ /^ ? ? ?~~~/) {
      s = line
      sub(/^ ? ? ?/, "", s)
      n = 0
      while (substr(s, n + 1, 1) == "~") n++
      in_fence = 1
      fence_char = "~"
      fence_len = n
      next
    }
    if (line ~ /^## [0-9]+\./) {
      sec = substr(line, 4)
      sub(/\..*$/, "", sec)
      if (sec in seen) {
        printf "ERROR: duplicate section heading ## %s. at lines %d and %d\n", sec, seen[sec], NR > "/dev/stderr"
        dup = 1
        exit 1
      }
      seen[sec] = NR
      printf "HEAD %s %d\n", sec, NR
    }
  }
  END {
    if (dup) exit 1
    printf "TOTAL %d\n", NR
  }
' "$swarm")"; then
  exit 1
fi

declare -A start=()
order=()
total=""
while IFS=' ' read -r kind a b; do
  case "$kind" in
    HEAD)
      start["$a"]="$b"
      order+=("$a")
      ;;
    TOTAL)
      total="$a"
      ;;
  esac
done <<< "$scan_out"

case "$total" in
  ''|*[!0-9]*)
    printf 'ERROR: failed to determine line count of %s\n' "$swarm" >&2
    exit 1
    ;;
esac
if [ "${#order[@]}" -eq 0 ]; then
  printf 'ERROR: no section headings found in %s\n' "$swarm" >&2
  exit 1
fi

tmp=""
cleanup() {
  if [ -n "$tmp" ]; then
    rm -f -- "$tmp"
  fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

if $check_only; then
  tmp="$(umask 077 && mktemp "${TMPDIR:-/tmp}/.CORE.md.check.XXXXXX")"
else
  tmp="$(umask 077 && mktemp "$here/.CORE.md.tmp.XXXXXX")"
fi

matched=0
{
  while true; do
    has_nl=1
    if ! IFS= read -r line; then
      has_nl=0
      [ -n "$line" ] || break
    fi
    # 列整形のため「§N」直後と行範囲後の空白は可変長。旧来の固定 1 空白 regex は
    # 整形済み CORE.md に一致せず、全行を素通ししたまま exit 0 で「refreshed」と
    # 表示する無言の no-op になっていた(2026-11-21 layer-integration で発覚)。
    if [[ "$line" =~ ^(\|[[:space:]]+§([0-9]+)[[:space:]]+\|.*\|[[:space:]]+)([0-9]+-[0-9]+)([[:space:]]*\|)$ ]]; then
      prefix="${BASH_REMATCH[1]}"
      n="${BASH_REMATCH[2]}"
      old_range="${BASH_REMATCH[3]}"
      suffix="${BASH_REMATCH[4]}"
      if [ -z "${start[$n]:-}" ]; then
        printf 'ERROR: §%s not found in SWARM.md\n' "$n" >&2
        exit 1
      fi
      a="${start[$n]}"
      b="$total"
      for m in "${order[@]}"; do
        next_start="${start[$m]}"
        if [ "$next_start" -gt "$a" ]; then
          b=$(( next_start - 1 ))
          break
        fi
      done
      new_range="${a}-${b}"
      pad_width=$(( ${#old_range} + ${#suffix} - 1 ))
      if (( ${#new_range} < pad_width )); then
        pad_spaces=$(( pad_width - ${#new_range} ))
        out_line="${prefix}${new_range}$(printf '%*s' "$pad_spaces" '')|"
      elif [ "${#suffix}" -gt 1 ]; then
        out_line="${prefix}${new_range} |"
      else
        out_line="${prefix}${new_range}|"
      fi
      matched=$((matched + 1))
    else
      out_line="$line"
    fi
    if [ "$has_nl" -eq 1 ]; then
      printf '%s\n' "$out_line"
    else
      printf '%s' "$out_line"
    fi
  done
} <"$core" >"$tmp"

if [ "$matched" -eq 0 ]; then
  printf 'ERROR: no '\''| §N | ... | start-end |'\'' rows matched in CORE.md\n' >&2
  exit 1
fi

if $check_only; then
  if cmp -s -- "$tmp" "$core"; then
    printf 'CORE.md index is up to date (SWARM.md: %s lines, %s rows)\n' "$total" "$matched"
    exit 0
  fi
  printf 'ERROR: CORE.md index is out of date with SWARM.md (%s lines, %s rows); run refresh-index.sh\n' "$total" "$matched" >&2
  exit 1
fi

if [ -L "$core" ] || [ ! -f "$core" ]; then
  printf 'ERROR: refusing to replace non-regular or symlink target: %s\n' "$core" >&2
  exit 1
fi

chmod 644 -- "$tmp"
if ! mv -fT -- "$tmp" "$core" 2>/dev/null; then
  if [ -L "$core" ] || [ -d "$core" ] || ! mv -f -- "$tmp" "$core"; then
    printf 'ERROR: failed to atomically replace %s\n' "$core" >&2
    exit 1
  fi
fi
tmp=""
printf 'CORE.md index refreshed (SWARM.md: %s lines, %s rows)\n' "$total" "$matched"
