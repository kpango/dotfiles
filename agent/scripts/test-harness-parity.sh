#!/usr/bin/env bash
set -euo pipefail
cd -P "$(dirname "${BASH_SOURCE[0]}")/../.."

python3 -I - <<'PY'
import json
from pathlib import Path


def load(path):
    return json.loads(Path(path).read_text())


stdio = {'command': 'trail', 'args': ['mcp']}
assert load('agent/project/claude/trail-mcp.json') == {'type': 'stdio', **stdio}
assert load('.gemini/settings.json')['mcpServers']['trail'] == stdio
opencode_trail = load('opencode.json')['mcp']['trail']
assert opencode_trail['type'] == 'local'
assert opencode_trail['command'] == ['trail', 'mcp']
assert isinstance(opencode_trail['enabled'], bool), 'OpenCode Trail enabled must be a boolean'
agy = load('agent/mcp/mcp_config.json')['mcpServers']
assert agy.pop('trail') == stdio
assert load('agent/harnesses/agy/settings.json')['mcpServers'] == agy
pi_trail = load('agent/harnesses/pi/mcp.json')['mcpServers']['trail']
assert pi_trail['command'] == stdio['command'] and pi_trail['args'] == stdio['args']
zvec = {'command': 'zg', 'args': ['--server', '--stdio', '--mcp-toolset', 'full']}
assert agy['zvec-grep']['command'] == zvec['command'] and agy['zvec-grep']['args'] == zvec['args']
pi_zvec = load('agent/harnesses/pi/mcp.json')['mcpServers']['zvec-grep']
assert pi_zvec['command'] == zvec['command'] and pi_zvec['args'] == zvec['args']
assert load('agent/project/claude/zvec-grep-mcp.json') == {'type': 'stdio', **zvec}

manifest = load('agent/sync-manifest.json')['entries']
links = {(entry.get('canonical'), target['path']) for entry in manifest
         for target in entry['targets'].values() if target.get('mode') == 'live-symlink'}
assert {
    ('agent/harnesses/agy/settings.json', '$HOME/.agy/settings.json'),
    ('agent/harnesses/agy/settings.json', '$HOME/.gemini/settings.json'),
    ('agent/mcp/mcp_config.json', '$HOME/.agy/mcp_config.json'),
    ('agent/mcp/mcp_config.json', '$HOME/.gemini/config/mcp_config.json'),
    ('agent/harnesses/pi/mcp.json', '$HOME/.pi/agent/mcp.json'),
}.issubset(links), 'Agy/Pi sync manifest does not cover deployed settings and MCP links'
PY

python3 -I agent/scripts/gen-harness-parity.py --check

fixture=$(mktemp -d)
trap 'rm -r -f -- "$fixture"' EXIT
fixture_files=(
    agent/scripts/gen-harness-parity.py
    agent/project/claude/settings.json agent/project/claude/trail-mcp.json agent/project/claude/zvec-grep-mcp.json
    agent/mcp/mcp_config.json agent/harnesses/agy/settings.json
    agent/harnesses/pi/mcp.json
    .claude/settings.json .gemini/settings.json opencode.json
)
copy_fixture() {
    local dest=$1 file
    for file in "${fixture_files[@]}"; do
        mkdir -p -- "$dest/$(dirname "$file")"
        cp -- "$file" "$dest/$file"
    done
}
assert_no_stray_tmp() {
    local stray
    stray=$(find . -name 'tmp*' -print)
    if [[ -n "$stray" ]]; then
        echo "unexpected stray temp files: $stray" >&2
        exit 1
    fi
}
copy_fixture "$fixture"
(
    cd "$fixture"
    printf '%s\n' '{"disabledMcpjsonServers":["trail"]}' >.claude/settings.local.json
    printf '%s\n' '{"mcp":{"trail":{"type":"local","enabled":false}},"permission":{"bash":"deny"}}' >opencode.json
    printf '%s\n' '{"mcpServers":{"other":{"command":"fixture"}},"security":{"disableYoloMode":true}}' >.gemini/settings.json
    cp -- opencode.json before-opencode.json
    if python3 -I agent/scripts/gen-harness-parity.py --check --diff >diff.log 2>&1; then
        echo "expected config drift to fail --check --diff" >&2
        exit 1
    fi
    grep -F -- '--- a/opencode.json' diff.log
    grep -F -- '+++ b/opencode.json' diff.log
    rm -- diff.log
    cmp before-opencode.json opencode.json
    chmod 0600 opencode.json
    python3 -I agent/scripts/gen-harness-parity.py --write
    cp -- opencode.json after-first-write.json
    python3 -I agent/scripts/gen-harness-parity.py --write
    cmp after-first-write.json opencode.json
    test "$(stat -c '%a' opencode.json)" = "600"
    rm -- after-first-write.json
    chmod 0644 opencode.json
    python3 -I - <<'PY'
import json
from pathlib import Path

opencode = json.loads(Path('opencode.json').read_text())
assert opencode['permission'] == {'bash': 'deny'}
assert opencode['mcp']['trail'] == {
    'type': 'local', 'enabled': False, 'command': ['trail', 'mcp'],
}
gemini = json.loads(Path('.gemini/settings.json').read_text())
assert gemini['security'] == {'disableYoloMode': True}
assert gemini['mcpServers']['trail'] == {'command': 'trail', 'args': ['mcp']}
assert gemini['mcpServers']['other'] == {'command': 'fixture'}
assert Path('.claude/settings.local.json').read_text() == '{"disabledMcpjsonServers":["trail"]}\n'
PY
    python3 -I agent/scripts/gen-harness-parity.py --check
    assert_no_stray_tmp
    cp -- opencode.json valid-opencode.json
    sed 's/"enabled": false/"enabled": "false"/' valid-opencode.json >opencode.json
    cp -- opencode.json invalid-opencode.json
    for mode in --check --write; do
        if python3 -I agent/scripts/gen-harness-parity.py "$mode" >validation.log 2>&1; then
            echo "string-valued OpenCode enabled must be rejected in $mode" >&2
            exit 1
        fi
        grep -F 'OpenCode Trail enabled must be a boolean' validation.log
        cmp invalid-opencode.json opencode.json
        assert_no_stray_tmp
    done
    mv -- valid-opencode.json opencode.json
    ln -s missing-mcp.json .mcp.json
    if python3 -I agent/scripts/gen-harness-parity.py --check; then
        echo "dangling root MCP link must be rejected" >&2
        exit 1
    fi
    rm -- .mcp.json
    cp -- .claude/settings.json before-claude.json
    printf '%s\n' '[]' >agent/project/claude/settings.json
    if python3 -I agent/scripts/gen-harness-parity.py --write; then
        echo "invalid Claude project settings must not be projected" >&2
        exit 1
    fi
    cmp before-claude.json .claude/settings.json
    cp -- before-claude.json agent/project/claude/settings.json
    mv -- agent/harnesses/agy/settings.json before-agy.json
    if python3 -I agent/scripts/gen-harness-parity.py --write; then
        echo "missing Agy base settings must not be replaced with MCP-only settings" >&2
        exit 1
    fi
    test ! -e agent/harnesses/agy/settings.json
    mv -- before-agy.json agent/harnesses/agy/settings.json
    mv -- .claude/settings.json before-claude.json
    mv -- .gemini before-gemini
    if python3 -I agent/scripts/gen-harness-parity.py --write; then
        echo "missing native settings must fail before writing any output" >&2
        exit 1
    fi
    test ! -e .claude/settings.json
    mv -- before-gemini .gemini
    mv -- opencode.json before-opencode.json
    if python3 -I agent/scripts/gen-harness-parity.py --write; then
        echo "missing OpenCode settings must fail before writing any output" >&2
        exit 1
    fi
    test ! -e .claude/settings.json
    test ! -e opencode.json
    mv -- before-opencode.json opencode.json
    mv -- before-claude.json .claude/settings.json
    printf '%s\n' '{"mcp":{"trail":{"type":"remote","url":"https://example.invalid"}}}' >opencode.json
    cp -- opencode.json before-opencode.json
    if python3 -I agent/scripts/gen-harness-parity.py --write; then
        echo "conflicting Trail transport must not be overwritten" >&2
        exit 1
    fi
    cmp before-opencode.json opencode.json
    printf '%s\n' '{"mcp":{"trail":{"enabled":false}}}' >opencode.json
    python3 -I - <<'PY'
import json
from pathlib import Path

path = Path('agent/mcp/mcp_config.json')
config = json.loads(path.read_text())
config['mcpServers']['trail']['command'] = 'unexpected-command'
path.write_text(json.dumps(config))
PY
    if python3 -I agent/scripts/gen-harness-parity.py --write; then
        echo "unexpected Trail command must not be projected" >&2
        exit 1
    fi
    assert_no_stray_tmp
)

# Isolated negative & strictness regression cases.
cases=$fixture/cases
mkdir -p -- "$cases"
snapshot() { (cd "$1" && find . \( -type f -o -type l \) -print | LC_ALL=C sort); }

# (a) symlinked inputs are rejected with no output or temp-file changes.
for input in agent/mcp/mcp_config.json agent/project/claude/settings.json; do
    dir=$cases/input-$(basename "$input")
    copy_fixture "$dir"
    (
        cd "$dir"
        mv -- "$input" real-input.json
        ln -s "$PWD/real-input.json" "$input"
        before=$(snapshot .)
        for mode in --check --write; do
            if python3 -I agent/scripts/gen-harness-parity.py "$mode" >err.log 2>&1; then
                echo "symlinked input $input must be rejected in $mode" >&2
                exit 1
            fi
            grep -F 'refusing symlink' err.log
            rm -- err.log
            test -L "$input"
            test "$(readlink "$input")" = "$PWD/real-input.json"
            test "$before" = "$(snapshot .)"
            assert_no_stray_tmp
        done
    )
done

# (b) symlinked outputs (file and parent directory) are rejected and left untouched.
for output in opencode.json .gemini; do
    dir=$cases/output-${output#.}
    copy_fixture "$dir"
    (
        cd "$dir"
        mv -- "$output" real-output
        ln -s "$PWD/real-output" "$output"
        before=$(snapshot .)
        for mode in --check --write; do
            if python3 -I agent/scripts/gen-harness-parity.py "$mode" >err.log 2>&1; then
                echo "symlinked output $output must be rejected in $mode" >&2
                exit 1
            fi
            grep -F 'refusing symlink' err.log
            rm -- err.log
            test -L "$output"
            test "$(readlink "$output")" = "$PWD/real-output"
            test "$before" = "$(snapshot .)"
            assert_no_stray_tmp
        done
    )
done

# (c) a ROOT below a symlinked parent directory still works.
mkdir -p -- "$cases/real-parent"
ln -s real-parent "$cases/link-parent"
copy_fixture "$cases/real-parent/repo"
(
    cd "$cases/link-parent/repo"
    python3 -I agent/scripts/gen-harness-parity.py --check
    python3 -I agent/scripts/gen-harness-parity.py --write
    assert_no_stray_tmp
)

# (d) duplicate JSON keys rejected fail-closed in both target and canonical input.
dir=$cases/duplicate-keys
copy_fixture "$dir"
(
    cd "$dir"
    printf '%s\n' '{"mcp":{"trail":{"type":"local","command":["trail","mcp"],"enabled":true,"enabled":false}}}' >opencode.json
    cp -- opencode.json before-opencode.json
    for mode in --check --write; do
        if python3 -I agent/scripts/gen-harness-parity.py "$mode" >err.log 2>&1; then
            echo "duplicate JSON key in opencode.json must be rejected in $mode" >&2
            exit 1
        fi
        grep -F 'duplicate JSON key' err.log
        rm -- err.log
        cmp before-opencode.json opencode.json
        assert_no_stray_tmp
    done
    rm -- before-opencode.json
    printf '%s\n' '{"mcpServers":{"trail":{"command":"trail","args":["mcp"]},"trail":{"command":"trail","args":["mcp"]}}}' >agent/mcp/mcp_config.json
    for mode in --check --write; do
        if python3 -I agent/scripts/gen-harness-parity.py "$mode" >err.log 2>&1; then
            echo "duplicate JSON key in agent/mcp/mcp_config.json must be rejected in $mode" >&2
            exit 1
        fi
        grep -F 'duplicate JSON key' err.log
        rm -- err.log
        assert_no_stray_tmp
    done
)

# (e) non-standard JSON constants (NaN / Infinity / -Infinity) rejected fail-closed.
for tok in NaN Infinity -Infinity; do
    dir=$cases/const-${tok#-}
    copy_fixture "$dir"
    (
        cd "$dir"
        printf '{"mcp":{"trail":{"type":"local","command":["trail","mcp"],"enabled":true,"timeout":%s}}}\n' "$tok" >opencode.json
        cp -- opencode.json before-opencode.json
        for mode in --check --write; do
            if python3 -I agent/scripts/gen-harness-parity.py "$mode" >err.log 2>&1; then
                echo "JSON constant $tok must be rejected in $mode" >&2
                exit 1
            fi
            grep -F 'non-standard JSON constant' err.log
            rm -- err.log
            cmp before-opencode.json opencode.json
            assert_no_stray_tmp
        done
    )
done

# (f) strict type validation: enabled=1, bool timeout, non-list args.
dir=$cases/invalid-types
copy_fixture "$dir"
(
    cd "$dir"
    # enabled: 1 (integer instead of boolean)
    cp -- opencode.json orig-opencode.json
    printf '%s\n' '{"mcp":{"trail":{"type":"local","command":["trail","mcp"],"enabled":1}}}' >opencode.json
    cp -- opencode.json bad-opencode.json
    for mode in --check --write; do
        if python3 -I agent/scripts/gen-harness-parity.py "$mode" >err.log 2>&1; then
            echo "integer enabled=1 must be rejected in $mode" >&2
            exit 1
        fi
        grep -F 'OpenCode Trail enabled must be a boolean' err.log
        rm -- err.log
        cmp bad-opencode.json opencode.json
        assert_no_stray_tmp
    done
    mv -- orig-opencode.json opencode.json
    rm -- bad-opencode.json

    # timeout: true (bool masquerading as int) in pi/mcp.json
    cp -- agent/harnesses/pi/mcp.json orig-pi.json
    python3 -I - <<'PY'
import json
from pathlib import Path
p = Path('agent/harnesses/pi/mcp.json')
data = json.loads(p.read_text())
data['mcpServers']['trail']['timeout'] = True
p.write_text(json.dumps(data))
PY
    cp -- agent/harnesses/pi/mcp.json bad-pi.json
    for mode in --check --write; do
        if python3 -I agent/scripts/gen-harness-parity.py "$mode" >err.log 2>&1; then
            echo "bool timeout must be rejected in $mode" >&2
            exit 1
        fi
        grep -F 'must be a positive integer' err.log
        rm -- err.log
        cmp bad-pi.json agent/harnesses/pi/mcp.json
        assert_no_stray_tmp
    done
    mv -- orig-pi.json agent/harnesses/pi/mcp.json
    rm -- bad-pi.json

    # non-list args in .gemini/settings.json
    cp -- .gemini/settings.json orig-gemini.json
    printf '%s\n' '{"mcpServers":{"trail":{"command":"trail","args":"mcp"}}}' >.gemini/settings.json
    cp -- .gemini/settings.json bad-gemini.json
    for mode in --check --write; do
        if python3 -I agent/scripts/gen-harness-parity.py "$mode" >err.log 2>&1; then
            echo "non-list args in .gemini/settings.json must be rejected in $mode" >&2
            exit 1
        fi
        grep -F 'conflicting Trail MCP definition' err.log
        rm -- err.log
        cmp bad-gemini.json .gemini/settings.json
        assert_no_stray_tmp
    done
    mv -- orig-gemini.json .gemini/settings.json
    rm -- bad-gemini.json

    # non-list args in canonical agent/mcp/mcp_config.json
    cp -- agent/mcp/mcp_config.json orig-agy.json
    python3 -I - <<'PY'
import json
from pathlib import Path
p = Path('agent/mcp/mcp_config.json')
data = json.loads(p.read_text())
data['mcpServers']['trail']['args'] = 'mcp'
p.write_text(json.dumps(data))
PY
    for mode in --check --write; do
        if python3 -I agent/scripts/gen-harness-parity.py "$mode" >err.log 2>&1; then
            echo "non-list args in agent/mcp/mcp_config.json must be rejected in $mode" >&2
            exit 1
        fi
        grep -F 'args in agent/mcp/mcp_config.json must be a list of strings' err.log
        rm -- err.log
        assert_no_stray_tmp
    done
    mv -- orig-agy.json agent/mcp/mcp_config.json
)

# (g) UTF-8 non-ASCII preservation across --write and --check (no \uXXXX escaping)
dir=$cases/utf8-preserve
copy_fixture "$dir"
(
    cd "$dir"
    python3 -I - <<'PY'
import json
from pathlib import Path

for rel in ('opencode.json', '.gemini/settings.json', 'agent/harnesses/agy/settings.json'):
    p = Path(rel)
    data = json.loads(p.read_text(encoding='utf-8'))
    data['_utf8_note'] = '日本語 — em-dash café'
    p.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
PY
    python3 -I agent/scripts/gen-harness-parity.py --write
    python3 -I agent/scripts/gen-harness-parity.py --check
    for rel in opencode.json .gemini/settings.json agent/harnesses/agy/settings.json; do
        grep -Fq '日本語 — em-dash café' "$rel"
    done
    assert_no_stray_tmp
)

printf '%s\n' 'test-harness-parity: all assertions passed'
