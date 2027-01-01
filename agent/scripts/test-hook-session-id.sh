#!/usr/bin/env bash
# CONTEXT.md "ai-env-followup-refactor" F-2: agent/hooks/claude/{post-write,session-end,
# session-start,post-tool-failure}.sh each carry an identical
#   SESSION_ID=$(printf '%s' "$INPUT" | jq -rs '<filter>' 2>/dev/null || echo unknown)
#   SESSION_ID=${SESSION_ID:-unknown}
# pair, meant to accept the canonical `[A-Za-z0-9._-]+` non-`.`/`..` session_id strings
# checked by `_sanitize_session_id()` below (max len 128 in Python). Nothing pinned these 4 shell copies to each other or to the Python
# source before this test; the parity-test pattern (mktemp -d isolation, [OK]/[FAIL] lines,
# non-zero exit on any FAIL) follows agent/scripts/test-write-scope-parity.sh.
#
# Structure:
#   Part 1: extract the `SESSION_ID=$(printf ... jq -rs '...')` line from each of the 4 hooks
#           and assert all 4 are byte-identical (and each also carries the
#           `SESSION_ID=${SESSION_ID:-unknown}` fallback line). This is what actually pins the
#           4 copies to each other -- a change to only one copy fails here.
#   Part 2: run the (now-confirmed-shared) extracted line verbatim -- not a re-typed
#           re-implementation of it -- in a throwaway bash script with a controlled $INPUT,
#           under both LC_ALL=C and LC_ALL=en_US.UTF-8 (the latter is skipped with a note if
#           `locale -a` doesn't have it), for a fixed table of JSON inputs. Each result is
#           compared against `_sanitize_session_id()` (oracle below, legacy parity contract)
#           applied (via a small stdlib-only oracle script) to the same input's first parsed
#           JSON value -- Python is the parity oracle here, so Part 2 does not hardcode the expected
#           values; for the inputs in the table, a regression in either side that disagrees
#           with the other fails this part.
#   Part 2b: pin the jq filter's allowed set itself to CONTEXT.md F-2's [A-Za-z0-9._-] for every
#           ASCII code 0-127 (catches a change made identically to both sides).
#   Part 3: end-to-end run of all 4 hooks with $HOME redirected to a fresh, per-case tmp dir,
#           once with a valid session id and once with a path-traversal id, asserting exit 0,
#           that the resulting log file name / log line uses the first 8 chars of the valid id
#           (or "unknown" for the traversal id), and that after the run the fake $HOME holds
#           no files outside $HOME/.claude/session-data (files created and removed during the run,
#           or outside the fake $HOME such as /tmp, are not checked).
#
# Offline / HOME-independent: no external network calls, no real desktop
# notification (post-tool-failure.sh's dunstify call is shadowed by a no-op stub on PATH), and
# every hook invocation in Part 3 runs with HOME pointed at a throwaway mktemp -d directory.
#
# usage: agent/scripts/test-hook-session-id.sh
# exit: 0 = 全テストPASS, 1 = 1件以上FAIL
set -euo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HOOKS_DIR="$ROOT/agent/hooks/claude"

HOOKS=(
    "$HOOKS_DIR/post-write.sh"
    "$HOOKS_DIR/session-end.sh"
    "$HOOKS_DIR/session-start.sh"
    "$HOOKS_DIR/post-tool-failure.sh"
)

WORK="$(mktemp -d)"
cleanup() { chmod -R u+rwx "$WORK" 2>/dev/null || true; rm -rf "$WORK"; }
pass() { echo "[OK] $1"; }
fail() { echo "[FAIL] $1"; total_fail=$((total_fail + 1)); }
trap cleanup EXIT

total_fail=0

echo "=== Part 1: SESSION_ID line byte-identical across the 4 hooks ==="
SESSION_LINE=""
POST_WRITE_MERGED=0
for h in "${HOOKS[@]}"; do
    line="$(grep -F 'SESSION_ID=$(printf' "$h" | head -1 || true)"
    if [[ -z "$line" && "$h" == "$HOOKS_DIR/post-write.sh" ]]; then
        # post-write.sh は jq 起動回数削減のため file_path と session_id を 1 回の jq で取り出す
        # (test-hook-jq-consolidation.sh 参照)。単独行は無いので、フィルタ本体を `def sid: ...;` として
        # 持つことを下の「フィルタ一致」チェックで検証する。
        POST_WRITE_MERGED=1
        if grep -qxF 'SESSION_ID=${SESSION_ID:-unknown}' "$h"; then
            pass "$h: has the exact line SESSION_ID=\${SESSION_ID:-unknown}"
        else
            fail "$h: missing SESSION_ID=\${SESSION_ID:-unknown} fallback line"
        fi
        continue
    fi
    if [[ -z "$line" ]]; then
        fail "$h: no 'SESSION_ID=\$(printf ...)' line found"
        continue
    fi
    if grep -qxF 'SESSION_ID=${SESSION_ID:-unknown}' "$h"; then
        pass "$h: has the exact line SESSION_ID=\${SESSION_ID:-unknown}"
    else
        fail "$h: missing SESSION_ID=\${SESSION_ID:-unknown} fallback line"
    fi
    if [[ -z "$SESSION_LINE" ]]; then
        SESSION_LINE="$line"
        pass "$h: captured as reference SESSION_ID line"
    elif [[ "$line" == "$SESSION_LINE" ]]; then
        pass "$h: byte-identical to reference"
    else
        fail "$h: differs from reference SESSION_ID line"
        echo "  ref : $SESSION_LINE"
        echo "  this: $line"
    fi
done

# post-write.sh / session-end.sh / post-tool-failure.sh は 1 回の jq 抽出(lastpipe fast path)と、
# lastpipe 無効時のフォールバック(上の行と同一)を併せ持つ。各 fast path が基準フィルタと逐語一致する
# ことを必ず確認する。
if grep -qF 'def sid:' "$HOOKS_DIR/post-write.sh"; then POST_WRITE_MERGED=1; fi
if [[ -n "$SESSION_LINE" ]]; then
    _filter="${SESSION_LINE#*jq -rs \'}"
    _filter="${_filter%\' 2>/dev/null*}"
    if [[ "$POST_WRITE_MERGED" == 1 ]]; then
        if [[ -n "$_filter" ]] && grep -qF -- "def sid: $_filter;" "$HOOKS_DIR/post-write.sh"; then
            pass "post-write.sh: embeds the reference jq filter verbatim as 'def sid: ...;'"
        else
            fail "post-write.sh: 'def sid: <reference filter>;' not found (filter drifted from the other hooks)"
        fi
    fi
    for _lp_hook in "$HOOKS_DIR/session-end.sh" "$HOOKS_DIR/post-tool-failure.sh"; do
        if [[ -n "$_filter" ]] && grep -qF -- "($_filter) as \$sid |" "$_lp_hook"; then
            pass "$_lp_hook: lastpipe fast-path embeds the reference jq filter verbatim"
        else
            fail "$_lp_hook: lastpipe fast-path '(<reference filter>) as \$sid |' not found (filter drifted from fallback line)"
        fi
    done
fi

if [[ -z "$SESSION_LINE" ]]; then
    echo "[FAIL] could not extract a SESSION_ID line from any hook; skipping Part 2/3"
    echo "---"
    echo "test-hook-session-id: $((total_fail + 1)) 件のFAILあり"
    exit 1
fi

# The extracted line is run verbatim: it reads only $INPUT and assigns $SESSION_ID.
# set -euo pipefail mirrors each hook's own top-of-file setting; the line's own
# `2>/dev/null || echo unknown` fallback means neither -e nor pipefail change its outcome.
cat > "$WORK/run_line_batch.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
while IFS= read -r -d '' INPUT; do
$SESSION_LINE
printf '%s\0' "\$SESSION_ID"
done
EOF

# Python parity oracle for the inputs below: decode the first top-level JSON value, require it
# to be a JSON object, and pass its "session_id" to the inline _sanitize_session_id() reference
# implementation ([A-Za-z0-9._-]+, non-`.`/`..`, len <= 128).
# Supports `--batch` over JSONL (one JSON-encoded raw input string per line) to avoid per-case
# Python startup overhead in Part 2.
cat > "$WORK/oracle.py" <<'PYEOF'
import json
import re
import sys

_SESSION_ID_ALLOWED = re.compile(r"[A-Za-z0-9._-]+")
_SESSION_ID_MAX_LEN = 128


def _sanitize_session_id(session_id) -> str:
    if (
        not isinstance(session_id, str)
        or not session_id
        or session_id in (".", "..")
        or len(session_id) > _SESSION_ID_MAX_LEN
        or not _SESSION_ID_ALLOWED.fullmatch(session_id)
    ):
        return "unknown"
    return session_id


def _first_json_value(text):
    dec = json.JSONDecoder()
    i, n = 0, len(text)
    while i < n and text[i] in " \t\r\n":
        i += 1
    if i >= n:
        raise ValueError("empty input")
    value, _ = dec.raw_decode(text, i)
    return value


def _eval_text(text: str) -> str:
    try:
        value = _first_json_value(text)
    except Exception:
        return "unknown"
    if not isinstance(value, dict):
        return "unknown"
    return _sanitize_session_id(value.get("session_id"))


def main():
    if "--batch" in sys.argv[1:]:
        for raw_line in sys.stdin.buffer:
            raw_line = raw_line.rstrip(b"\r\n")
            if not raw_line:
                continue
            try:
                text = json.loads(raw_line.decode("utf-8"))
            except Exception:
                print("unknown")
                continue
            print(_eval_text(text) if isinstance(text, str) else "unknown")
        return
    raw = sys.stdin.buffer.read()
    try:
        text = raw.decode("utf-8")
    except Exception:
        print("unknown")
        return
    print(_eval_text(text))


if __name__ == "__main__":
    main()
PYEOF

echo
echo "=== Part 2: jq filter vs Python _sanitize_session_id() parity ==="

LOCALES=(C)
if locale -a 2>/dev/null | grep -qiE '^en_US\.utf-?8$'; then
    LOCALES+=("en_US.UTF-8")
else
    echo "[SKIP] en_US.UTF-8 locale not installed on this system (per 'locale -a'); testing LC_ALL=C only"
fi

TEST_DESC=()
TEST_INPUT=()
add_case() { TEST_DESC+=("$1"); TEST_INPUT+=("$2"); }

add_case "valid: sess-abc_1.2"                          '{"session_id":"sess-abc_1.2"}'
add_case "valid: ..x (not exactly \"..\")"              '{"session_id":"..x"}'
add_case "exactly \".\""                                '{"session_id":"."}'
add_case "exactly \"..\""                                '{"session_id":".."}'
add_case "traversal: ../x"                              '{"session_id":"../x"}'
add_case "slash: a/b"                                   '{"session_id":"a/b"}'
add_case "empty string value"                           '{"session_id":""}'
add_case "embedded newline: abc\\n (\\A..\\z vs \$ anchor regression guard)" '{"session_id":"abc\n"}'
add_case "embedded NUL escape: ab\\u0000cd"              '{"session_id":"ab\u0000cd"}'
add_case "non-ASCII: café"                              '{"session_id":"café"}'
add_case "fullwidth: Ａbc"                               '{"session_id":"Ａbc"}'
add_case "leading space: \" x\""                        '{"session_id":" x"}'
add_case "number 123"                                   '{"session_id":123}'
add_case "boolean true"                                 '{"session_id":true}'
add_case "boolean false"                                '{"session_id":false}'
add_case "null"                                         '{"session_id":null}'
add_case "object {}"                                    '{"session_id":{}}'
add_case "array []"                                     '{"session_id":[]}'
add_case "missing key"                                  '{}'
add_case "non-object top-level (array)"                 '[1,2,3]'
add_case "malformed JSON"                               '{not json'
add_case "empty stdin"                                  ''
add_case "two concatenated objects (jq -s -> .[0] is the first)" '{"session_id":"abc123"}{"session_id":"def456"}'
add_case "allowed-set boundaries: AZaz09._-"            '{"session_id":"AZaz09._-"}'
# Every ASCII code 0-127 as "a<ch>b", whether inside or outside [A-Za-z0-9._-]; the character is
# built inside jq so that newline and NUL are real characters of the JSON string. Removing or
# adding any single ASCII character to the allowed set on either side changes the result for
# its input.
mapfile -t _ascii_cases < <(jq -nc 'range(0;128) | {session_id: ("a" + ([.] | implode) + "b")}')
for _code in $(seq 0 127); do
    add_case "ASCII code $_code" "${_ascii_cases[$_code]}"
done

printf '%s\0' "${TEST_INPUT[@]}" > "$WORK/cases.nul"
jq -Rsr 'split("\u0000")[:-1][] | @json' < "$WORK/cases.nul" > "$WORK/cases.jsonl"

for loc in "${LOCALES[@]}"; do
    echo "--- LC_ALL=$loc ---"
    set +e
    mapfile -t -d '' bash_outs < <(LC_ALL="$loc" bash "$WORK/run_line_batch.sh" < "$WORK/cases.nul" 2>"$WORK/bash_err.txt")
    mapfile -t py_outs < <(LC_ALL="$loc" python3 -I -B "$WORK/oracle.py" --batch < "$WORK/cases.jsonl" 2>"$WORK/py_err.txt")
    set -e
    if [[ "${#bash_outs[@]}" -ne "${#TEST_DESC[@]}" || "${#py_outs[@]}" -ne "${#TEST_DESC[@]}" ]]; then
        fail "Part 2 ($loc): batch output count mismatch (bash=${#bash_outs[@]} py=${#py_outs[@]} want=${#TEST_DESC[@]})"
        continue
    fi
    for i in "${!TEST_DESC[@]}"; do
        desc="${TEST_DESC[$i]}"
        bash_out="${bash_outs[$i]}"
        py_out="${py_outs[$i]}"
        if [[ "$bash_out" == "$py_out" ]]; then
            pass "$desc -> '$bash_out' (bash=python)"
        else
            fail "$desc : bash='$bash_out' python='$py_out'"
        fi
    done
done

echo
echo "=== Part 2b: the jq filter's allowed set equals CONTEXT.md F-2's [A-Za-z0-9._-] ==="
# Part 2 compares the two implementations with each other, so a change made identically to
# both would not show there. This part pins the set itself: for each ASCII code 0-127, "a<ch>b"
# is kept only for the codes of [A-Za-z0-9._-] (listed by code, not by a locale-dependent
# range) and is "unknown" otherwise.
printf '%s\0' "${_ascii_cases[@]}" > "$WORK/ascii.nul"
mapfile -t -d '' _ascii_gots < <(LC_ALL=C bash "$WORK/run_line_batch.sh" < "$WORK/ascii.nul" 2>/dev/null)
mapfile -t _ascii_wants < <(jq -nr 'range(0;128) | if (. == 45 or . == 46 or (. >= 48 and . <= 57) or (. >= 65 and . <= 90) or . == 95 or (. >= 97 and . <= 122)) then ("a" + ([.] | implode) + "b") else "unknown" end')
for _code in $(seq 0 127); do
    _got="${_ascii_gots[$_code]:-}"
    _want="${_ascii_wants[$_code]:-}"
    if [[ "$_got" == "$_want" ]]; then
        pass "2b ASCII code $_code -> '$_got'"
    else
        fail "2b ASCII code $_code : got='$_got' want='$_want'"
    fi
done

# The other two F-2 rules, as fixed expectations: exactly "." / ".." and every non-string
# value become "unknown", while other strings built only from the allowed set are kept.
_spec_descs=()
_spec_inputs=()
_spec_wants=()
while IFS=$'\t' read -r _desc _input _want; do
    _spec_descs+=("$_desc")
    _spec_inputs+=("$_input")
    _spec_wants+=("$_want")
done <<'SPECEOF'
exactly "."	{"session_id":"."}	unknown
exactly ".."	{"session_id":".."}	unknown
"..."	{"session_id":"..."}	...
"..x"	{"session_id":"..x"}	..x
empty string	{"session_id":""}	unknown
trailing newline	{"session_id":"abc\n"}	unknown
two trailing newlines	{"session_id":"abc\n\n"}	unknown
trailing CR	{"session_id":"abc\r"}	unknown
leading newline	{"session_id":"\nabc"}	unknown
number 123	{"session_id":123}	unknown
number 1.5	{"session_id":1.5}	unknown
true	{"session_id":true}	unknown
false	{"session_id":false}	unknown
null	{"session_id":null}	unknown
object	{"session_id":{"a":"b"}}	unknown
array	{"session_id":["abc"]}	unknown
missing key	{}	unknown
SPECEOF
printf '%s\0' "${_spec_inputs[@]}" > "$WORK/spec.nul"
mapfile -t -d '' _spec_gots < <(LC_ALL=C bash "$WORK/run_line_batch.sh" < "$WORK/spec.nul" 2>/dev/null)
if [[ "${#_spec_gots[@]}" -ne "${#_spec_descs[@]}" ]]; then
    fail "2b fixed-expectation batch output count mismatch (got=${#_spec_gots[@]} want=${#_spec_descs[@]})"
else
    for _i in "${!_spec_descs[@]}"; do
        _got="${_spec_gots[$_i]:-}"
        _want="${_spec_wants[$_i]}"
        if [[ "$_got" == "$_want" ]]; then
            pass "2b ${_spec_descs[$_i]} -> '$_got'"
        else
            fail "2b ${_spec_descs[$_i]} : got='$_got' want='$_want'"
        fi
    done
fi

# Python side of the same rules, checked on the returned value itself (repr), so a trailing
# newline is not hidden by $() the way it is for the shell side above.
python3 -B - > "$WORK/py_fixed.tsv" <<'PYEOF'
import re

_SESSION_ID_ALLOWED = re.compile(r"[A-Za-z0-9._-]+")
_SESSION_ID_MAX_LEN = 128


def _sanitize_session_id(session_id) -> str:
    if (
        not isinstance(session_id, str)
        or not session_id
        or session_id in (".", "..")
        or len(session_id) > _SESSION_ID_MAX_LEN
        or not _SESSION_ID_ALLOWED.fullmatch(session_id)
    ):
        return "unknown"
    return session_id


cases = [("abc\n", "unknown"), ("abc\n\n", "unknown"), ("abc\r", "unknown"), ("\nabc", "unknown"),
         (".", "unknown"), ("..", "unknown"), ("...", "..."), ("", "unknown"), (123, "unknown"),
         (True, "unknown"), (None, "unknown"), ("sess-abc_1.2", "sess-abc_1.2")]
for value, want in cases:
    got = _sanitize_session_id(value)
    print(("OK" if got == want else "FAIL") + "\t" + repr(value) + "\t" + repr(got) + "\t" + repr(want))
PYEOF
_py_fixed_count=0
while IFS=$'\t' read -r _st _val _got _want; do
    _py_fixed_count=$((_py_fixed_count + 1))
    if [[ "$_st" == "OK" ]]; then
        pass "2b python _sanitize_session_id($_val) -> $_got"
    else
        fail "2b python _sanitize_session_id($_val) : got=$_got want=$_want"
    fi
done < "$WORK/py_fixed.tsv"
if [[ "$_py_fixed_count" -eq 0 ]]; then
    fail "2b python fixed-expectation check produced no output"
fi

echo "=== Part 3: end-to-end hook execution (HOME redirected per case, never the real \$HOME) ==="

VALID_ID="abcd1234efgh5678"
VALID_PREFIX="${VALID_ID:0:8}"
TRAVERSAL_ID="../x"
TRAVERSAL_PREFIX="unknown"

# Neutralizes post-tool-failure.sh's `dunstify -u critical ...` real-desktop-notification call
# so this test never pops a visible notification on a machine that happens to have dunst
# installed; `command -v dunstify` will resolve to this stub via the prepended PATH below.
STUBBIN="$WORK/stubbin"
mkdir -p "$STUBBIN"
cat > "$STUBBIN/dunstify" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$STUBBIN/dunstify"

assert_only_session_data() { # <fake_home> <desc>
    local fake_home="$1" desc="$2" bad
    bad="$(find "$fake_home" -type f ! -path "$fake_home/.claude/session-data/*" 2>/dev/null || true)"
    if [[ -z "$bad" ]]; then
        pass "$desc: no files left in the fake \$HOME outside \$HOME/.claude/session-data"
    else
        fail "$desc: unexpected file(s) outside \$HOME/.claude/session-data:"
        echo "$bad"
    fi
}

echo "--- post-write.sh ---"
for case_name in valid traversal; do
    if [[ "$case_name" == valid ]]; then sid="$VALID_ID"; prefix="$VALID_PREFIX"; else sid="$TRAVERSAL_ID"; prefix="$TRAVERSAL_PREFIX"; fi
    FAKE_HOME="$WORK/home-post-write-$case_name"
    RUN_CWD="$WORK/cwd-post-write-$case_name"
    mkdir -p "$FAKE_HOME" "$RUN_CWD"
    input_json="$(jq -n --arg sid "$sid" '{session_id:$sid, tool_input:{file_path:"/tmp/fake-post-write-test.log"}}')"
    set +e
    ( cd "$RUN_CWD" && printf '%s' "$input_json" | env HOME="$FAKE_HOME" bash "${HOOKS[0]}" ) >"$WORK/out.txt" 2>"$WORK/err.txt"
    rc=$?
    set -e
    if [[ "$rc" -eq 0 ]]; then
        pass "post-write.sh ($case_name): exit 0"
    else
        fail "post-write.sh ($case_name): exit $rc"
    fi
    log_file="$FAKE_HOME/.claude/session-data/${prefix}-writes.log"
    if [[ -f "$log_file" ]] && grep -qF "write: /tmp/fake-post-write-test.log" "$log_file"; then
        pass "post-write.sh ($case_name): wrote $log_file with expected content"
    else
        fail "post-write.sh ($case_name): expected log file $log_file (with write: line) not found as expected"
    fi
    assert_only_session_data "$FAKE_HOME" "post-write.sh ($case_name)"
done

echo "--- session-end.sh ---"
for case_name in valid traversal; do
    if [[ "$case_name" == valid ]]; then sid="$VALID_ID"; prefix="$VALID_PREFIX"; else sid="$TRAVERSAL_ID"; prefix="$TRAVERSAL_PREFIX"; fi
    FAKE_HOME="$WORK/home-session-end-$case_name"
    RUN_CWD="$WORK/cwd-session-end-$case_name"
    mkdir -p "$FAKE_HOME/.claude/session-data" "$RUN_CWD"
    start_file="$FAKE_HOME/.claude/session-data/.session-${prefix}.start"
    date +%s > "$start_file"
    input_json="$(jq -n --arg sid "$sid" '{session_id:$sid, turn_count:3}')"
    set +e
    ( cd "$RUN_CWD" && printf '%s' "$input_json" | env HOME="$FAKE_HOME" bash "${HOOKS[1]}" ) >"$WORK/out.txt" 2>"$WORK/err.txt"
    rc=$?
    set -e
    if [[ "$rc" -eq 0 ]]; then
        pass "session-end.sh ($case_name): exit 0"
    else
        fail "session-end.sh ($case_name): exit $rc"
    fi
    if [[ ! -e "$start_file" ]]; then
        pass "session-end.sh ($case_name): consumed .session-${prefix}.start (proves SESSION_ID:0:8 == $prefix)"
    else
        fail "session-end.sh ($case_name): .session-${prefix}.start was not consumed as expected"
    fi
    sessions_log="$FAKE_HOME/.claude/session-data/sessions.log"
    if [[ -f "$sessions_log" ]] && grep -q "session-end.*duration=.*turns=3" "$sessions_log"; then
        pass "session-end.sh ($case_name): sessions.log has session-end/duration/turns line"
    else
        fail "session-end.sh ($case_name): sessions.log missing expected session-end line"
    fi
    assert_only_session_data "$FAKE_HOME" "session-end.sh ($case_name)"
done

echo "--- session-start.sh ---"
for case_name in valid traversal; do
    if [[ "$case_name" == valid ]]; then sid="$VALID_ID"; prefix="$VALID_PREFIX"; else sid="$TRAVERSAL_ID"; prefix="$TRAVERSAL_PREFIX"; fi
    FAKE_HOME="$WORK/home-session-start-$case_name"
    RUN_CWD="$WORK/cwd-session-start-$case_name"
    mkdir -p "$FAKE_HOME" "$RUN_CWD"
    input_json="$(jq -n --arg sid "$sid" '{session_id:$sid}')"
    set +e
    ( cd "$RUN_CWD" && printf '%s' "$input_json" | env HOME="$FAKE_HOME" bash "${HOOKS[2]}" ) >"$WORK/out.txt" 2>"$WORK/err.txt"
    rc=$?
    set -e
    if [[ "$rc" -eq 0 ]]; then
        pass "session-start.sh ($case_name): exit 0"
    else
        fail "session-start.sh ($case_name): exit $rc"
    fi
    if jq -e '.continue == true' "$WORK/out.txt" >/dev/null 2>&1; then
        pass "session-start.sh ($case_name): stdout is valid hook-output JSON with continue:true"
    else
        fail "session-start.sh ($case_name): stdout is not the expected JSON"
    fi
    sessions_log="$FAKE_HOME/.claude/session-data/sessions.log"
    if [[ -f "$sessions_log" ]] && grep -qF "Session started: ${prefix} cwd=" "$sessions_log"; then
        pass "session-start.sh ($case_name): sessions.log line uses ${prefix}"
    else
        fail "session-start.sh ($case_name): sessions.log missing 'Session started: ${prefix} cwd='"
    fi
    start_files="$(find "$FAKE_HOME/.claude/session-data" -maxdepth 1 -name '.session-*.start' -printf '%f\n' 2>/dev/null)"
    if [[ "$start_files" == ".session-${prefix}.start" ]]; then
        pass "session-start.sh ($case_name): start file is .session-${prefix}.start"
    else
        fail "session-start.sh ($case_name): start files '${start_files}', want '.session-${prefix}.start'"
    fi
    assert_only_session_data "$FAKE_HOME" "session-start.sh ($case_name)"
done

echo "--- post-tool-failure.sh ---"
for case_name in valid traversal; do
    if [[ "$case_name" == valid ]]; then sid="$VALID_ID"; prefix="$VALID_PREFIX"; else sid="$TRAVERSAL_ID"; prefix="$TRAVERSAL_PREFIX"; fi
    FAKE_HOME="$WORK/home-post-tool-failure-$case_name"
    RUN_CWD="$WORK/cwd-post-tool-failure-$case_name"
    mkdir -p "$FAKE_HOME" "$RUN_CWD"
    input_json="$(jq -n --arg sid "$sid" '{session_id:$sid, tool_name:"Bash", error:"boom"}')"
    set +e
    ( cd "$RUN_CWD" && printf '%s' "$input_json" | env HOME="$FAKE_HOME" PATH="$STUBBIN:$PATH" bash "${HOOKS[3]}" ) >"$WORK/out.txt" 2>"$WORK/err.txt"
    rc=$?
    set -e
    if [[ "$rc" -eq 0 ]]; then
        pass "post-tool-failure.sh ($case_name): exit 0"
    else
        fail "post-tool-failure.sh ($case_name): exit $rc"
    fi
    sessions_log="$FAKE_HOME/.claude/session-data/sessions.log"
    failures_log="$FAKE_HOME/.claude/session-data/tool-failures.log"
    if [[ -f "$sessions_log" ]] && grep -qF "TOOL_FAILURE session=${prefix} Bash: boom" "$sessions_log"; then
        pass "post-tool-failure.sh ($case_name): sessions.log line uses session=${prefix}"
    else
        fail "post-tool-failure.sh ($case_name): sessions.log missing expected TOOL_FAILURE line"
    fi
    if [[ -f "$failures_log" ]] && grep -qF "session=${prefix} tool=Bash: boom" "$failures_log"; then
        pass "post-tool-failure.sh ($case_name): tool-failures.log line uses session=${prefix}"
    else
        fail "post-tool-failure.sh ($case_name): tool-failures.log missing expected line"
    fi
    assert_only_session_data "$FAKE_HOME" "post-tool-failure.sh ($case_name)"
done

echo
echo "=== Part 3b: hardening checks (>70KB TMPDIR/ulimit-f-0, SHELLOPTS=monitor parity, symlink refusal) ==="

# --- (a) >70KB stdin under read-only/nonexistent TMPDIR and ulimit -f 0 ---
head -c 75000 /dev/zero | tr '\0' 'a' > "$WORK/pad75k.txt"
{ printf '{"session_id":"%s","tool_input":{"file_path":"/tmp/fake-post-write-big.log"},"pad":"' "$VALID_ID"; cat "$WORK/pad75k.txt"; printf '"}'; } > "$WORK/big-post-write.in"
{ printf '{"session_id":"%s","turn_count":5,"pad":"' "$VALID_ID"; cat "$WORK/pad75k.txt"; printf '"}'; } > "$WORK/big-session-end.in"
{ printf '{"session_id":"%s","pad":"' "$VALID_ID"; cat "$WORK/pad75k.txt"; printf '"}'; } > "$WORK/big-session-start.in"
{ printf '{"session_id":"%s","tool_name":"Bash","error":"bigboom","pad":"' "$VALID_ID"; cat "$WORK/pad75k.txt"; printf '"}'; } > "$WORK/big-post-tool-failure.in"

RO_TMP="$WORK/rotmp"
mkdir -p "$RO_TMP"
chmod 500 "$RO_TMP"
BAD_TMP="$WORK/no/such/tmpdir"

for _tmode in rotmp badtmp; do
    if [[ "$_tmode" == rotmp ]]; then _tmpdir="$RO_TMP"; else _tmpdir="$BAD_TMP"; fi

    # post-write.sh
    FAKE_HOME="$WORK/home-3b-$_tmode-pw"
    RUN_CWD="$WORK/cwd-3b-$_tmode-pw"
    mkdir -p "$FAKE_HOME" "$RUN_CWD"
    set +e
    ( cd "$RUN_CWD" && env HOME="$FAKE_HOME" TMPDIR="$_tmpdir" bash "${HOOKS[0]}" < "$WORK/big-post-write.in" ) >"$WORK/out.txt" 2>"$WORK/err.txt"
    rc=$?
    set -e
    log_file="$FAKE_HOME/.claude/session-data/${VALID_PREFIX}-writes.log"
    if [[ "$rc" -eq 0 && -f "$log_file" ]] && grep -qF "write: /tmp/fake-post-write-big.log" "$log_file"; then
        pass "3b post-write.sh (>70KB, $_tmode): exit 0 and logged ${VALID_PREFIX}-writes.log"
    else
        fail "3b post-write.sh (>70KB, $_tmode): rc=$rc log_file=$log_file"
    fi

    # session-end.sh
    FAKE_HOME="$WORK/home-3b-$_tmode-se"
    RUN_CWD="$WORK/cwd-3b-$_tmode-se"
    mkdir -p "$FAKE_HOME/.claude/session-data" "$RUN_CWD"
    start_file="$FAKE_HOME/.claude/session-data/.session-${VALID_PREFIX}.start"
    date +%s > "$start_file"
    set +e
    ( cd "$RUN_CWD" && env HOME="$FAKE_HOME" TMPDIR="$_tmpdir" bash "${HOOKS[1]}" < "$WORK/big-session-end.in" ) >"$WORK/out.txt" 2>"$WORK/err.txt"
    rc=$?
    set -e
    sessions_log="$FAKE_HOME/.claude/session-data/sessions.log"
    if [[ "$rc" -eq 0 && ! -e "$start_file" && -f "$sessions_log" ]] && grep -q "session-end.*turns=5" "$sessions_log"; then
        pass "3b session-end.sh (>70KB, $_tmode): exit 0, consumed .start, logged turns=5"
    else
        fail "3b session-end.sh (>70KB, $_tmode): rc=$rc start_exists=$(test -e "$start_file" && echo yes || echo no)"
    fi

    # session-start.sh
    FAKE_HOME="$WORK/home-3b-$_tmode-ss"
    RUN_CWD="$WORK/cwd-3b-$_tmode-ss"
    mkdir -p "$FAKE_HOME" "$RUN_CWD"
    set +e
    ( cd "$RUN_CWD" && env HOME="$FAKE_HOME" TMPDIR="$_tmpdir" bash "${HOOKS[2]}" < "$WORK/big-session-start.in" ) >"$WORK/out.txt" 2>"$WORK/err.txt"
    rc=$?
    set -e
    sessions_log="$FAKE_HOME/.claude/session-data/sessions.log"
    if [[ "$rc" -eq 0 && -f "$FAKE_HOME/.claude/session-data/.session-${VALID_PREFIX}.start" && -f "$sessions_log" ]] \
        && jq -e '.continue == true' "$WORK/out.txt" >/dev/null 2>&1 \
        && grep -qF "Session started: ${VALID_PREFIX} cwd=" "$sessions_log"; then
        pass "3b session-start.sh (>70KB, $_tmode): exit 0, continue:true, created .start & sessions.log"
    else
        fail "3b session-start.sh (>70KB, $_tmode): rc=$rc"
    fi

    # post-tool-failure.sh
    FAKE_HOME="$WORK/home-3b-$_tmode-ptf"
    RUN_CWD="$WORK/cwd-3b-$_tmode-ptf"
    mkdir -p "$FAKE_HOME" "$RUN_CWD"
    set +e
    ( cd "$RUN_CWD" && env HOME="$FAKE_HOME" TMPDIR="$_tmpdir" PATH="$STUBBIN:$PATH" bash "${HOOKS[3]}" < "$WORK/big-post-tool-failure.in" ) >"$WORK/out.txt" 2>"$WORK/err.txt"
    rc=$?
    set -e
    sessions_log="$FAKE_HOME/.claude/session-data/sessions.log"
    failures_log="$FAKE_HOME/.claude/session-data/tool-failures.log"
    if [[ "$rc" -eq 0 && -f "$sessions_log" && -f "$failures_log" ]] \
        && grep -qF "TOOL_FAILURE session=${VALID_PREFIX} Bash: bigboom" "$sessions_log" \
        && grep -qF "session=${VALID_PREFIX} tool=Bash: bigboom" "$failures_log"; then
        pass "3b post-tool-failure.sh (>70KB, $_tmode): exit 0 and logged both logs"
    else
        fail "3b post-tool-failure.sh (>70KB, $_tmode): rc=$rc"
    fi
done

# ulimit -f 0 with >70KB stdin:
# - session-end.sh & post-tool-failure.sh use external `dd ... || true`, so they must exit 0.
# - post-write.sh & session-start.sh use shell-builtin `>>` / `>` writes which can receive SIGXFSZ (rc=153)
#   under `ulimit -f 0` — accept rc=0 or rc=153 accurately without false-failing on SIGXFSZ.
FAKE_HOME="$WORK/home-3b-ulimit-se"
RUN_CWD="$WORK/cwd-3b-ulimit-se"
mkdir -p "$FAKE_HOME/.claude/session-data" "$RUN_CWD"
start_file="$FAKE_HOME/.claude/session-data/.session-${VALID_PREFIX}.start"
date +%s > "$start_file"
set +e
( cd "$RUN_CWD" && bash -c 'ulimit -f 0; exec env HOME="$1" bash "$2"' _ "$FAKE_HOME" "${HOOKS[1]}" < "$WORK/big-session-end.in" ) >/dev/null 2>&1
rc=$?
set -e
if [[ "$rc" -eq 0 && ! -e "$start_file" ]]; then
    pass "3b session-end.sh (>70KB, ulimit -f 0): exit 0 and consumed .session-${VALID_PREFIX}.start"
else
    fail "3b session-end.sh (>70KB, ulimit -f 0): rc=$rc start_exists=$(test -e "$start_file" && echo yes || echo no)"
fi

FAKE_HOME="$WORK/home-3b-ulimit-ptf"
RUN_CWD="$WORK/cwd-3b-ulimit-ptf"
mkdir -p "$FAKE_HOME" "$RUN_CWD"
set +e
( cd "$RUN_CWD" && bash -c 'ulimit -f 0; exec env HOME="$1" PATH="$2" bash "$3"' _ "$FAKE_HOME" "$STUBBIN:$PATH" "${HOOKS[3]}" < "$WORK/big-post-tool-failure.in" ) >/dev/null 2>&1
rc=$?
set -e
if [[ "$rc" -eq 0 ]]; then
    pass "3b post-tool-failure.sh (>70KB, ulimit -f 0): exit 0"
else
    fail "3b post-tool-failure.sh (>70KB, ulimit -f 0): rc=$rc"
fi

for _u_idx in 0 2; do
    _u_name="$(basename "${HOOKS[$_u_idx]}")"
    _u_in="$WORK/big-${_u_name%.sh}.in"
    FAKE_HOME="$WORK/home-3b-ulimit-$_u_name"
    RUN_CWD="$WORK/cwd-3b-ulimit-$_u_name"
    mkdir -p "$FAKE_HOME" "$RUN_CWD"
    set +e
    ( cd "$RUN_CWD" && bash -c 'ulimit -f 0; exec env HOME="$1" bash "$2"' _ "$FAKE_HOME" "${HOOKS[$_u_idx]}" < "$_u_in" ) >/dev/null 2>&1
    rc=$?
    set -e
    if [[ "$rc" -eq 0 || "$rc" -eq 153 ]]; then
        pass "3b $_u_name (>70KB, ulimit -f 0): exit $rc (0 or SIGXFSZ=153 from builtin redirect)"
    else
        fail "3b $_u_name (>70KB, ulimit -f 0): unexpected exit $rc (expected 0 or 153)"
    fi
    assert_only_session_data "$FAKE_HOME" "3b $_u_name (ulimit -f 0)"
done

# --- (b) SHELLOPTS=monitor parity against normal fast path ---
_norm_snap() { # <home> <stdout_file> -> normalized snapshot
    local h="$1" outf="$2"
    sed -E 's/[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}/TS/g; s/\[[0-9]{2}:[0-9]{2}:[0-9]{2}\]/[TS]/g; s/duration=[0-9]+s \([0-9]+m[0-9]+s\)/duration=Ds/g' "$outf"
    ( cd "$h" && find . -type f -print0 | sort -z | while IFS= read -r -d '' f; do
        printf '== %s\n' "$f"
        if [[ "$f" == *.start ]]; then
            sed -E 's/^[0-9]+$/EPOCH/' "$f"
        else
            sed -E 's/[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}/TS/g; s/\[[0-9]{2}:[0-9]{2}:[0-9]{2}\]/[TS]/g; s/duration=[0-9]+s \([0-9]+m[0-9]+s\)/duration=Ds/g' "$f"
        fi
    done )
}

for _m_idx in 0 1 2 3; do
    _m_hook="${HOOKS[$_m_idx]}"
    _m_name="$(basename "$_m_hook")"
    _m_in="$WORK/big-${_m_name%.sh}.in"
    _m_cwd="$WORK/cwd-3b-mon-$_m_name"
    mkdir -p "$_m_cwd"
    for _m_variant in fast monitor; do
        _m_home="$WORK/home-3b-mon-$_m_name-$_m_variant"
        mkdir -p "$_m_home/.claude/session-data"
        if [[ "$_m_idx" -eq 1 ]]; then
            date +%s > "$_m_home/.claude/session-data/.session-${VALID_PREFIX}.start"
        fi
        set +e
        if [[ "$_m_variant" == fast ]]; then
            ( cd "$_m_cwd" && env HOME="$_m_home" PATH="$STUBBIN:$PATH" bash "$_m_hook" < "$_m_in" ) >"$WORK/mon-$_m_variant.out" 2>"$WORK/mon-$_m_variant.err"
        else
            ( cd "$_m_cwd" && env HOME="$_m_home" PATH="$STUBBIN:$PATH" SHELLOPTS=monitor bash "$_m_hook" < "$_m_in" ) >"$WORK/mon-$_m_variant.out" 2>"$WORK/mon-$_m_variant.err"
        fi
        printf '%s\n' "$?" > "$WORK/mon-$_m_variant.rc"
        set -e
        _norm_snap "$_m_home" "$WORK/mon-$_m_variant.out" > "$WORK/mon-$_m_variant.snap"
    done
    if cmp -s "$WORK/mon-fast.rc" "$WORK/mon-monitor.rc" \
        && cmp -s "$WORK/mon-fast.snap" "$WORK/mon-monitor.snap" \
        && [[ "$(cat "$WORK/mon-monitor.rc")" == "0" ]]; then
        pass "3b $_m_name: SHELLOPTS=monitor matches normal fast-path output/rc/files"
    else
        fail "3b $_m_name: SHELLOPTS=monitor diverged from fast path (fast_rc=$(cat "$WORK/mon-fast.rc") mon_rc=$(cat "$WORK/mon-monitor.rc"))"
    fi
done

# --- (c) O_NOFOLLOW / symlink refusal on $LOG_DIR, sessions.log, *-writes.log, tool-failures.log, .session-*.start ---
for _s_idx in 0 1 2 3; do
    _s_hook="${HOOKS[$_s_idx]}"
    _s_name="$(basename "$_s_hook")"
    _s_in="$WORK/big-${_s_name%.sh}.in"
    _s_home="$WORK/home-3b-symdir-$_s_name"
    _s_cwd="$WORK/cwd-3b-symdir-$_s_name"
    _s_victim="$WORK/victim-dir-$_s_name"
    mkdir -p "$_s_home/.claude" "$_s_cwd" "$_s_victim"
    ln -s "$_s_victim" "$_s_home/.claude/session-data"
    set +e
    ( cd "$_s_cwd" && env HOME="$_s_home" PATH="$STUBBIN:$PATH" bash "$_s_hook" < "$_s_in" ) >/dev/null 2>&1
    rc=$?
    set -e
    if [[ "$rc" -eq 0 && -z "$(find "$_s_victim" -mindepth 1 2>/dev/null)" ]]; then
        pass "3b $_s_name: symlinked \$LOG_DIR refused (rc=0, victim dir untouched)"
    else
        fail "3b $_s_name: symlinked \$LOG_DIR followed or failed (rc=$rc)"
    fi
done

# Symlinked sessions.log (session-start, session-end, post-tool-failure)
for _s_idx in 1 2 3; do
    _s_hook="${HOOKS[$_s_idx]}"
    _s_name="$(basename "$_s_hook")"
    _s_in="$WORK/big-${_s_name%.sh}.in"
    _s_home="$WORK/home-3b-symlog-$_s_name"
    _s_cwd="$WORK/cwd-3b-symlog-$_s_name"
    _s_victim="$WORK/victim-sessions-$_s_name.txt"
    mkdir -p "$_s_home/.claude/session-data" "$_s_cwd"
    printf 'SENTINEL\n' > "$_s_victim"
    ln -s "$_s_victim" "$_s_home/.claude/session-data/sessions.log"
    set +e
    ( cd "$_s_cwd" && env HOME="$_s_home" PATH="$STUBBIN:$PATH" bash "$_s_hook" < "$_s_in" ) >/dev/null 2>&1
    rc=$?
    set -e
    if [[ "$rc" -eq 0 && "$(cat "$_s_victim")" == "SENTINEL" ]]; then
        pass "3b $_s_name: symlinked sessions.log refused (rc=0, victim file untouched)"
    else
        fail "3b $_s_name: symlinked sessions.log followed or failed (rc=$rc)"
    fi
done

# Symlinked *-writes.log (post-write.sh)
_s_home="$WORK/home-3b-symwrites"
_s_cwd="$WORK/cwd-3b-symwrites"
_s_victim="$WORK/victim-writes.txt"
mkdir -p "$_s_home/.claude/session-data" "$_s_cwd"
printf 'SENTINEL\n' > "$_s_victim"
ln -s "$_s_victim" "$_s_home/.claude/session-data/${VALID_PREFIX}-writes.log"
set +e
( cd "$_s_cwd" && env HOME="$_s_home" bash "${HOOKS[0]}" < "$WORK/big-post-write.in" ) >/dev/null 2>&1
rc=$?
set -e
if [[ "$rc" -eq 0 && "$(cat "$_s_victim")" == "SENTINEL" ]]; then
    pass "3b post-write.sh: symlinked *-writes.log refused (rc=0, victim file untouched)"
else
    fail "3b post-write.sh: symlinked *-writes.log followed or failed (rc=$rc)"
fi

# Symlinked tool-failures.log (post-tool-failure.sh)
_s_home="$WORK/home-3b-symfailures"
_s_cwd="$WORK/cwd-3b-symfailures"
_s_victim="$WORK/victim-failures.txt"
mkdir -p "$_s_home/.claude/session-data" "$_s_cwd"
printf 'SENTINEL\n' > "$_s_victim"
ln -s "$_s_victim" "$_s_home/.claude/session-data/tool-failures.log"
set +e
( cd "$_s_cwd" && env HOME="$_s_home" PATH="$STUBBIN:$PATH" bash "${HOOKS[3]}" < "$WORK/big-post-tool-failure.in" ) >/dev/null 2>&1
rc=$?
set -e
if [[ "$rc" -eq 0 && "$(cat "$_s_victim")" == "SENTINEL" ]]; then
    pass "3b post-tool-failure.sh: symlinked tool-failures.log refused (rc=0, victim file untouched)"
else
    fail "3b post-tool-failure.sh: symlinked tool-failures.log followed or failed (rc=$rc)"
fi

# Symlinked .session-*.start (session-start.sh & session-end.sh)
for _s_idx in 1 2; do
    _s_hook="${HOOKS[$_s_idx]}"
    _s_name="$(basename "$_s_hook")"
    _s_in="$WORK/big-${_s_name%.sh}.in"
    _s_home="$WORK/home-3b-symstart-$_s_name"
    _s_cwd="$WORK/cwd-3b-symstart-$_s_name"
    _s_victim="$WORK/victim-start-$_s_name.txt"
    mkdir -p "$_s_home/.claude/session-data" "$_s_cwd"
    printf '1000\n' > "$_s_victim"
    _s_link="$_s_home/.claude/session-data/.session-${VALID_PREFIX}.start"
    ln -s "$_s_victim" "$_s_link"
    set +e
    ( cd "$_s_cwd" && env HOME="$_s_home" bash "$_s_hook" < "$_s_in" ) >/dev/null 2>&1
    rc=$?
    set -e
    if [[ "$rc" -eq 0 && -L "$_s_link" && "$(cat "$_s_victim")" == "1000" ]]; then
        pass "3b $_s_name: symlinked .session-*.start refused (rc=0, symlink & victim untouched)"
    else
        fail "3b $_s_name: symlinked .session-*.start followed or failed (rc=$rc)"
    fi
done

echo
echo "---"
if [[ "$total_fail" -gt 0 ]]; then
    echo "test-hook-session-id: $total_fail 件のFAILあり"
    exit 1
fi
echo "test-hook-session-id: 全テストPASS"
exit 0
