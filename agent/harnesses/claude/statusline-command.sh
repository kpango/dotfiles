#!/usr/bin/env bash
# Claude Code status line — cwd / git branch+status / model / context remaining / rate limits
# Input: JSON from stdin (Claude Code statusLine protocol)
export LC_ALL=C
set -uo pipefail

input=$(cat 2>/dev/null || true)

command -v jq &>/dev/null || exit 0

# --- single jq pass: cwd (stripped, safe $HOME->~, 6-segment), git_cwd, model, remaining, rate_limits ---
_jq_filter='
def strip_ctrl:
  tostring
  | gsub("(?:\u001b\\[|\u009b)[0-9;?]*[ -/]*[@-~]"; "")
  | gsub("(?:\u001b\\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\\\|\u009c)?"; "")
  | gsub("(?:\u001b[PX^_]|\u0090|\u0098|\u009e|\u009f)[^\u001b\u009c]*(?:\u001b\\\\|\u009c)?"; "")
  | gsub("\u001b[@-Z\\\\^_-]"; "")
  | gsub("[\u0000-\u001f\u007f-\u009f]"; "");
def finite_num:
  if type == "number" then (if isfinite and . >= -1e6 and . <= 1e6 then . else null end)
  elif type == "string" then (try tonumber catch null | if type == "number" and isfinite and . >= -1e6 and . <= 1e6 then . else null end)
  else null end;
def fmt_cwd($h):
  strip_ctrl
  | ($h | sub("/+$"; "")) as $home
  | (if $home != "" and . == $home then "~"
     elif $home != "" and startswith($home + "/") then "~" + .[($home | length):]
     else . end)
  | split("/")
  | if length > 6 then "…/" + (.[-6:] | join("/")) else join("/") end;
def fmt_rate($label; $obj):
  ($obj | if type == "object" then (.used_percentage // .utilization) else null end | finite_num) as $v
  | if $v != null and $v >= 80 then " \($label):\($v | round)%" else "" end;
(if length > 0 and (.[0] | type) == "object" then .[0] else null end) as $d |
if $d == null then empty else
  ($d.cwd | if type == "string" then . else "" end) as $raw_cwd |
  ($raw_cwd | fmt_cwd($home)) as $cwd |
  (if $raw_cwd != "" then ($raw_cwd | gsub("\u0000"; "")) else "." end) as $git_cwd |
  ($d.model | if type == "object" then .display_name else null end | if type == "string" then strip_ctrl else "" end) as $model |
  ($d.context_window | if type == "object" then .remaining_percentage else null end | finite_num | if . != null then (round | if . == 0 then 0 else . end | tostring) else "" end) as $rem |
  ($d.rate_limits | if type == "object" then fmt_rate("5h"; .five_hour) + fmt_rate("7d"; .seven_day) else "" end) as $rate |
  (if $use_nul then "\u0000" else "\u001f" end) as $sep |
  $cwd, $sep, $git_cwd, $sep, $model, $sep, $rem, $sep, $rate, $sep
end
'

set +m
shopt -s lastpipe
_lp=0
: | _lp=1

cwd=""
git_cwd=""
model=""
remaining=""
rate_part=""

if [[ "$_lp" == 1 ]]; then
  { printf '%s' "$input" | jq -rsj --arg home "${HOME:-}" --argjson use_nul true "$_jq_filter" 2>/dev/null; } 2>/dev/null | {
    IFS= read -r -d '' cwd || true
    IFS= read -r -d '' git_cwd || true
    IFS= read -r -d '' model || true
    IFS= read -r -d '' remaining || true
    IFS= read -r -d '' rate_part || true
  } || true
else
  _parsed=$(printf '%s' "$input" | jq -rsj --arg home "${HOME:-}" --argjson use_nul false "$_jq_filter" 2>/dev/null || true)
  if [[ -n "$_parsed" ]]; then
    cwd="${_parsed%%$'\x1f'*}"; _parsed="${_parsed#*$'\x1f'}"
    git_cwd="${_parsed%%$'\x1f'*}"; _parsed="${_parsed#*$'\x1f'}"
    model="${_parsed%%$'\x1f'*}"; _parsed="${_parsed#*$'\x1f'}"
    remaining="${_parsed%%$'\x1f'*}"; _parsed="${_parsed#*$'\x1f'}"
    rate_part="${_parsed%%$'\x1f'*}"
  fi
fi

# --- strip ANSI CSI/OSC/DCS, C0, DEL, and UTF-8 C1 from git branch ---
_strip_ctrl_branch() {
  local s="$1"
  if [[ "$s" != *[[:cntrl:]]* && "$s" != *$'\xc2'* ]]; then
    printf -v branch '%s' "$s"
    return 0
  fi
  local re_csi=$'(\x1b\\[|\xc2\x9b)[0-9;?]*[ -/]*[@-~]'
  local re_osc7=$'\x1b\\][^\x07\x1b]*(\x07|\x1b\\\\)?'
  local re_osc8=$'\xc2\x9d([^\x07\x1b\xc2]|\xc2[^\x9c])*(\x07|\x1b\\\\|\xc2\x9c)?'
  local re_dcs7=$'\x1b[PX^_][^\x1b]*(\x1b\\\\)?'
  local re_dcs8=$'\xc2[\x90\x98\x9e\x9f]([^\x1b\xc2]|\xc2[^\x9c])*(\x1b\\\\|\xc2\x9c)?'
  local re_esc2=$'\x1b[@-Z\\\\^_-]'
  local re_c1=$'\xc2[\x80-\x9f]'
  local re _next
  for re in "$re_csi" "$re_osc7" "$re_osc8" "$re_dcs7" "$re_dcs8" "$re_esc2" "$re_c1"; do
    while [[ "$s" =~ $re ]]; do
      _next="${s/"${BASH_REMATCH[0]}"/}"
      [[ "$_next" == "$s" ]] && break
      s="$_next"
    done
  done
  s="${s//[[:cntrl:]]/}"
  printf -v branch '%s' "$s"
}

# --- .git/HEAD fallback when git status times out ---
_read_git_head_fallback() {
  local dir="$1" depth=0 gitdir="" head_file="" line=""
  if [[ "$dir" != /* ]]; then
    dir="$(cd -P -- "$dir" 2>/dev/null && pwd -P)" || return 1
  fi
  while [[ -n "$dir" && $depth -lt 32 ]]; do
    if [[ -f "$dir/.git/HEAD" && ! -L "$dir/.git/HEAD" ]]; then
      head_file="$dir/.git/HEAD"
      break
    elif [[ -f "$dir/.git" && ! -L "$dir/.git" ]]; then
      IFS= read -r line < "$dir/.git" 2>/dev/null || break
      line="${line%$'\r'}"
      if [[ "$line" == "gitdir: "* ]]; then
        gitdir="${line#gitdir: }"
        [[ "$gitdir" == /* ]] || gitdir="$dir/$gitdir"
        if [[ -f "$gitdir/HEAD" && ! -L "$gitdir/HEAD" ]]; then
          head_file="$gitdir/HEAD"
        fi
      fi
      break
    fi
    [[ "$dir" == "/" ]] && break
    dir="${dir%/*}"
    [[ -z "$dir" ]] && dir="/"
    depth=$((depth + 1))
  done
  [[ -n "$head_file" ]] || return 1
  IFS= read -r line < "$head_file" 2>/dev/null || return 1
  line="${line%$'\r'}"
  if [[ "$line" == "ref: refs/heads/"* ]]; then
    branch="${line#ref: refs/heads/}"
  elif [[ "$line" == "ref: "* ]]; then
    branch="${line#ref: }"
  elif [[ "$line" =~ ^[0-9a-fA-F]{7,64}$ ]]; then
    branch="${line:0:7}"
  else
    return 1
  fi
  return 0
}

_parse_porcelain_line() {
  local line="$1" xy="" x="" y=""
  case "$line" in
    "# branch.oid "*)
      branch_oid="${line#\# branch.oid }"
      ;;
    "# branch.head "*)
      branch="${line#\# branch.head }"
      ;;
    "1 "*|"2 "*|"u "*)
      xy="${line:2:2}"
      x="${xy:0:1}"
      y="${xy:1:1}"
      [[ "$x" != "." && -n "$x" ]] && staged=$((staged + 1))
      [[ "$y" != "." && -n "$y" ]] && unstaged=$((unstaged + 1))
      ;;
    "? "*)
      untracked=$((untracked + 1))
      ;;
  esac
}

# --- single git status --porcelain=v2 --branch call (bounded by timeout 0.3s) ---
branch=""
branch_oid=""
staged=0
unstaged=0
untracked=0
git_part=""

if [[ -n "$git_cwd" && -d "$git_cwd" ]] && command -v git &>/dev/null; then
  _git_cmd=(git -C "$git_cwd" --no-optional-locks status --porcelain=v2 --branch)
  if command -v timeout &>/dev/null; then
    _git_cmd=(timeout 0.3 "${_git_cmd[@]}")
  fi
  git_rc=0
  if [[ "$_lp" == 1 ]]; then
    { GIT_OPTIONAL_LOCKS=0 "${_git_cmd[@]}" 2>/dev/null; } 2>/dev/null | {
      while IFS= read -r _line; do
        _parse_porcelain_line "$_line"
      done
    }
    git_rc=${PIPESTATUS[0]}
  else
    _git_out=$(GIT_OPTIONAL_LOCKS=0 "${_git_cmd[@]}" 2>/dev/null)
    git_rc=$?
    if [[ "$git_rc" -eq 0 && -n "$_git_out" ]]; then
      _old_ifs="$IFS"
      IFS=$'\n'
      set -f
      for _line in $_git_out; do
        _parse_porcelain_line "$_line"
      done
      set +f
      IFS="$_old_ifs"
    fi
  fi

  if [[ "$git_rc" -eq 0 ]]; then
    if [[ "$branch" == "(detached)" ]]; then
      if [[ "$branch_oid" =~ ^[0-9a-fA-F]{7,64}$ ]]; then
        branch="${branch_oid:0:7}"
      else
        branch="HEAD"
      fi
    fi
  elif [[ "$git_rc" -eq 124 || "$git_rc" -eq 137 ]]; then
    branch=""
    staged=0
    unstaged=0
    untracked=0
    _read_git_head_fallback "$git_cwd" || true
  else
    branch=""
    staged=0
    unstaged=0
    untracked=0
  fi
fi

if [[ -n "$branch" ]]; then
  _strip_ctrl_branch "$branch"
fi

if [[ -n "$branch" ]]; then
  if [[ "${#branch}" -gt 12 ]]; then
    branch="${branch:0:12}…"
  fi
  git_part="  ${branch}"
  status_str=""
  (( staged > 0 ))    && status_str="${status_str}+${staged}"
  (( unstaged > 0 ))  && status_str="${status_str}!${unstaged}"
  (( untracked > 0 )) && status_str="${status_str}?${untracked}"
  [[ -n "$status_str" ]] && git_part="${git_part} [${status_str}]"
fi

# --- context remaining ---
if [[ "$remaining" =~ ^-?[0-9]+$ ]]; then
  ctx_part=" ctx:${remaining}%"
else
  ctx_part=""
fi

# --- assemble ---
printf '\033[34m%s\033[0m%s  \033[33m%s\033[0m%s%s' \
  "$cwd" \
  "$git_part" \
  "$model" \
  "$ctx_part" \
  "$rate_part"
