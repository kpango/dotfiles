#!/usr/bin/env bash
# fetch-harness-models.py: fake pi/agy binaries on PATH, no live CLI calls.
set -euo pipefail

ROOT="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../.." && pwd)"
FETCH="$ROOT/agent/scripts/fetch-harness-models.py"
HOOK="$ROOT/agent/hooks/agy/session-start.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
export AGENT_MODEL_LIST_DIR="$TMP/cache"

pass=0 fail=0
check() { # desc, command...
    local desc="$1"; shift
    if "$@" >/dev/null 2>&1; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL: $desc"; fi
}
field() { python3 -I -c "import json,sys; d=json.load(open(sys.argv[1])); print(eval(sys.argv[2], {'__builtins__': {}}, {'d': d, 'len': len, 'type': type}))" "$AGENT_MODEL_LIST_DIR/$1.json" "$2"; }

cat >"$TMP/bin/pi" <<'FAKE'
#!/usr/bin/env bash
[[ "$*" == "--list-models --no-extensions" ]] || exit 9
printf "Warning: ignored probe noise\n"
printf "provider      model              context  max-out  thinking  images\n"
printf "----          ----               -------  -------  --------  ------\n"
printf "============  =================  =======  =======  ========  ======\n"
printf "────────────  ─────────────────  ───────  ───────  ────────  ──────\n"
printf "anthropic     claude-opus-5-5    1M       64K      yes       yes\n"
printf "openai-codex  gpt-6.2-astra      256K     32K      yes       no\n"
FAKE
printf '#!/usr/bin/env bash\nprintf "Fetching available models...\\n"\nprintf "gemini-4-hydrogen\\tGemini 4 H\\ngemini-4-hydrogen-high\\tGemini 4 H High\\nclaude-opus-5-5-max\\tOpus Max\\ngemini-pro-orchestrator-neon\\tOrch\\n"\n' >"$TMP/bin/agy"
chmod +x "$TMP/bin/pi" "$TMP/bin/agy"
PATH="$TMP/bin:$PATH"

python3 -I "$FETCH" pi agy >/dev/null
check "pi ok" test "$(field pi "d['status']")" = ok
check "pi models parsed from table as provider/id" test "$(field pi "','.join(d['models'])")" = "anthropic/claude-opus-5-5,openai-codex/gpt-6.2-astra"
check "agy ok" test "$(field agy "d['status']")" = ok
check "agy strips effort suffix, drops orchestrator, dedups" test "$(field agy "','.join(d['models'])")" = "antigravity-cli/claude-opus-5-5,antigravity-cli/gemini-4-hydrogen"
check "fetched_at recorded" test "$(field agy "type(d['fetched_at']).__name__")" = float

# Env sanitization: strip loader/Python/Node injection vars while preserving PI_CODING_AGENT_DIR & AGENT_MODEL_LIST_DIR
mkdir -p "$TMP/env-bin" "$TMP/env-cache"
cat >"$TMP/env-bin/pi" <<'FAKE'
#!/usr/bin/env bash
for v in PYTHONPATH PYTHONSTARTUP PYTHONHOME PYTHONUSERBASE PYTHONINSPECT LD_PRELOAD LD_LIBRARY_PATH DYLD_INSERT_LIBRARIES NODE_OPTIONS NODE_EXTRA_CA_CERTS; do
    if [[ -n "${!v:-}" ]]; then
        echo "LEAKED:$v" >&2
        exit 42
    fi
done
[[ "${PI_CODING_AGENT_DIR:-}" == "/tmp/pi-agent-dir-check" ]] || exit 43
[[ "${AGENT_MODEL_LIST_DIR:-}" == *"env-cache" ]] || exit 44
printf "anthropic\tclaude-opus-5-5\t1M\t64K\tyes\tyes\n"
FAKE
chmod +x "$TMP/env-bin/pi"
PYTHONPATH="/evil/py" \
PYTHONSTARTUP="/evil/startup.py" \
PYTHONHOME="/evil/pyhome" \
PYTHONUSERBASE="/evil/userbase" \
PYTHONINSPECT="1" \
LD_PRELOAD="/evil/lib.so" \
LD_LIBRARY_PATH="/evil/lib" \
DYLD_INSERT_LIBRARIES="/evil/lib.dylib" \
NODE_OPTIONS="--require /evil.js" \
NODE_EXTRA_CA_CERTS="/evil/ca.pem" \
PI_CODING_AGENT_DIR="/tmp/pi-agent-dir-check" \
AGENT_MODEL_LIST_DIR="$TMP/env-cache" \
PATH="$TMP/env-bin:$PATH" \
python3 -I "$FETCH" pi >/dev/null
check "fetch-harness-models strips dangerous loader env vars while keeping PI_CODING_AGENT_DIR and AGENT_MODEL_LIST_DIR" \
    test "$(AGENT_MODEL_LIST_DIR="$TMP/env-cache" field pi "d['status']")" = ok

# CLI failure overwrites a previous good list with unavailable (no stale reuse)
printf '#!/usr/bin/env bash\nexit 3\n' >"$TMP/bin/agy"
python3 -I "$FETCH" agy >/dev/null 2>&1
check "failing CLI -> unavailable" test "$(field agy "d['status']")" = unavailable
check "failing CLI -> models emptied" test "$(field agy "len(d['models'])")" = 0

# Missing binary -> unavailable, exit 0
rm "$TMP/bin/agy"
PATH="$TMP/bin:/usr/bin:/bin" python3 -I "$FETCH" agy >/dev/null 2>&1
check "missing binary -> unavailable" test "$(field agy "d['status']")" = unavailable

# Warning-only output -> unavailable (empty model list)
printf '#!/usr/bin/env bash\necho "Warning: No models available."\n' >"$TMP/bin/pi"
python3 -I "$FETCH" pi >/dev/null 2>&1
check "empty table output -> unavailable" test "$(field pi "d['status']")" = unavailable

check "unknown cli rejected" bash -c "! python3 -I '$FETCH' bogus"

# agy SessionStart hook refreshes agy's cache and still allows the session
printf '#!/usr/bin/env bash\nprintf "gemini-4-argon\\tA\\n"\n' >"$TMP/bin/agy"
chmod +x "$TMP/bin/agy"
out="$(HOME="$TMP/home" bash "$HOOK" </dev/null)"
check "hook allows session" test "$out" = '{"continue":true,"decision":"allow"}'
check "hook refreshed agy cache" test "$(field agy "d['models'][0]")" = antigravity-cli/gemini-4-argon

# write_cache cleans up .tmp on error
check "write_cache unlinks temp file on os.replace error" python3 -I - "$FETCH" "$TMP/err-cache" <<'PY'
import importlib.util, os, sys
from pathlib import Path
from unittest import mock

spec = importlib.util.spec_from_file_location("fhm", sys.argv[1])
fhm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fhm)

d = Path(sys.argv[2])
with mock.patch.object(os, "replace", side_effect=OSError("boom")):
    try:
        fhm.write_cache(d, "pi", {"status": "ok", "models": ["a/b"]})
        raise AssertionError("expected OSError")
    except OSError:
        pass
assert list(d.glob("*.tmp")) == [], f"leftover tmp files: {list(d.glob('*.tmp'))}"
PY

# update-model-catalog.py _fetch_json_source guards: fixture/offline before URL validation,
# SSRF private-IP/http rejection vs loopback ollama allowlist, ETag 304 reuse, bounded reads, and atomic cleanup.
UPDATER="$ROOT/agent/scripts/update-model-catalog.py"
check "update-model-catalog.py SSRF/ETag/offline/fixture/bounded/atomic guards" python3 -I - "$UPDATER" "$TMP/upd-test" <<'PY'
import importlib.util, io, json, os, socket, sys, urllib.error, urllib.request
from pathlib import Path
from unittest import mock

spec = importlib.util.spec_from_file_location("upd", sys.argv[1])
upd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upd)

work = Path(sys.argv[2])
work.mkdir(parents=True, exist_ok=True)
cache_path = work / "feed.json"
fixture_path = work / "fixture.json"
fixture_path.write_text('{"ok": true}\n', encoding="utf-8")

def public_addrinfo(host, port, *args, **kwargs):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", int(port or 443)))]

def loopback_addrinfo(host, port, *args, **kwargs):
    addr = "::1" if ":" in str(host) else "127.0.0.1"
    fam = socket.AF_INET6 if addr == "::1" else socket.AF_INET
    sa = (addr, int(port or 11434), 0, 0) if fam == socket.AF_INET6 else (addr, int(port or 11434))
    return [(fam, socket.SOCK_STREAM, 6, "", sa)]

# 1. Fixture early return runs BEFORE URL scheme validation
with mock.patch.dict(os.environ, {"TEST_FIXTURE_ENV": str(fixture_path)}, clear=False):
    os.environ.pop("MODEL_CATALOG_OFFLINE", None)
    data, src = upd._fetch_json_source("file:///ignored", "TEST_FIXTURE_ENV", cache_path)
    assert data == {"ok": True} and src.startswith("fixture:"), (data, src)

# 2. MODEL_CATALOG_OFFLINE early return runs BEFORE URL scheme validation
with mock.patch.dict(os.environ, {"MODEL_CATALOG_OFFLINE": "1"}, clear=False):
    os.environ.pop("TEST_FIXTURE_ENV", None)
    data, src = upd._fetch_json_source("file:///ignored", "TEST_FIXTURE_ENV", cache_path)
    assert data is None and src == "offline-skipped", (data, src)

# 3. URL scheme, netloc, and SSRF validation rejects file://, ftp://, remote http://, metadata/private/loopback IPs
os.environ.pop("MODEL_CATALOG_OFFLINE", None)
os.environ.pop("TEST_FIXTURE_ENV", None)
for bad_url in (
    "file:///etc/passwd",
    "file://localhost/etc/passwd",
    "ftp://example.com/a.json",
    "https:///no-host",
    "http://",
    "",
    "http://example.com/feed.json",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/feed.json",
    "https://127.0.0.1/feed.json",
    "http://169.254.169.254/api/tags",
):
    try:
        upd._fetch_json_source(bad_url, "TEST_FIXTURE_ENV", cache_path)
        raise AssertionError(f"expected ValueError for {bad_url!r}")
    except ValueError:
        pass

# 3b. DNS resolution to private/metadata IPs fails closed even if cache exists
cache_path.write_text('{"cached": 1}\n', encoding="utf-8")
for evil_ip in ("169.254.169.254", "10.0.0.1"):
    with mock.patch.object(socket, "getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", (evil_ip, 443))]):
        try:
            upd._fetch_json_source("https://evil.example/feed.json", "TEST_FIXTURE_ENV", cache_path)
            raise AssertionError(f"expected SSRF ValueError for {evil_ip}")
        except ValueError:
            pass

# 3c. Redirect handler blocks redirect to metadata IP and HTTPS->HTTP downgrade
redir = upd._SafeRedirectHandler(allow_loopback_http=False)
orig_req = urllib.request.Request("https://public.example/feed.json")
for bad_target in ("https://169.254.169.254/meta", "http://public.example/feed.json"):
    try:
        redir.redirect_request(orig_req, None, 302, "Found", {}, bad_target)
        raise AssertionError(f"expected redirect block for {bad_target}")
    except ValueError:
        pass

# 3d. Loopback HTTP is explicitly allowlisted ONLY for allow_loopback_http=True (ollama_tags_url)
class FakeResp(io.BytesIO):
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False

for lb_url in ("http://127.0.0.1:11434/api/tags", "http://[::1]:11434/api/tags", "http://localhost:11434/api/tags"):
    with mock.patch.object(socket, "getaddrinfo", side_effect=loopback_addrinfo), \
         mock.patch.object(urllib.request, "urlopen", return_value=FakeResp(b'{"models": []}')):
        data, src = upd._fetch_json_source(lb_url, "TEST_FIXTURE_ENV", work / "ol.json", allow_loopback_http=True)
        assert data == {"models": []} and src == f"live:{lb_url}", (data, src)

# 4. Bounded read: oversize feed falls back cleanly to cache (and unavailable without cache)
cache_path.unlink(missing_ok=True)
with mock.patch.object(socket, "getaddrinfo", side_effect=public_addrinfo):
    with mock.patch.object(upd, "MAX_FEED_BYTES", 16):
        with mock.patch.object(urllib.request, "urlopen", return_value=FakeResp(b'{"k":"' + b'x' * 32 + b'"}')):
            data, src = upd._fetch_json_source("https://example.com/feed.json", "TEST_FIXTURE_ENV", cache_path)
            assert data is None and src.startswith("unavailable:"), (data, src)

        cache_path.write_text('{"cached": 1}\n', encoding="utf-8")
        with mock.patch.object(urllib.request, "urlopen", return_value=FakeResp(b'{"k":"' + b'x' * 32 + b'"}')):
            data, src = upd._fetch_json_source("https://example.com/feed.json", "TEST_FIXTURE_ENV", cache_path)
            assert data == {"cached": 1} and src.startswith("cache:"), (data, src)

    # 5. Atomic cache write + temp cleanup on os.replace failure
    with mock.patch.object(urllib.request, "urlopen", return_value=FakeResp(b'{"live": 2}')):
        data, src = upd._fetch_json_source("https://example.com/feed.json", "TEST_FIXTURE_ENV", cache_path)
        assert data == {"live": 2} and src == "live:https://example.com/feed.json", (data, src)
        assert json.loads(cache_path.read_text(encoding="utf-8")) == {"live": 2}
        assert list(work.glob("*.tmp")) == []

    with mock.patch.object(urllib.request, "urlopen", return_value=FakeResp(b'{"live": 3}')), \
         mock.patch.object(os, "replace", side_effect=OSError("replace failed")):
        data, src = upd._fetch_json_source("https://example.com/feed.json", "TEST_FIXTURE_ENV", cache_path)
        assert data == {"live": 2} and src.startswith("cache:"), (data, src)
        assert list(work.glob("*.tmp")) == []

    # 6. Conditional HTTP ETag / Last-Modified (304 Not Modified) cache reuse
    class FakeRespWithHeaders(FakeResp):
        def __init__(self, body: bytes, hdrs: dict):
            super().__init__(body)
            self.headers = hdrs

    etag_cache = work / "etag_feed.json"
    with mock.patch.object(urllib.request, "urlopen", return_value=FakeRespWithHeaders(b'{"v": 10}', {"ETag": '"v10"', "Last-Modified": "Mon, 01 Dec 2026 00:00:00 GMT"})):
        data, src = upd._fetch_json_source("https://example.com/etag.json", "TEST_FIXTURE_ENV", etag_cache)
        assert data == {"v": 10} and src == "live:https://example.com/etag.json"

    seen_headers = {}
    def fake_304(req, timeout=5.0):
        seen_headers.update({k.lower(): v for k, v in req.header_items()})
        raise urllib.error.HTTPError(req.full_url, 304, "Not Modified", {}, None)

    with mock.patch.object(urllib.request, "urlopen", side_effect=fake_304):
        data, src = upd._fetch_json_source("https://example.com/etag.json", "TEST_FIXTURE_ENV", etag_cache)
        assert data == {"v": 10} and src == "not-modified:https://example.com/etag.json", (data, src)
        assert seen_headers.get("if-none-match") == '"v10"', seen_headers
        assert seen_headers.get("if-modified-since") == "Mon, 01 Dec 2026 00:00:00 GMT", seen_headers
PY

echo "fetch-harness-models: $pass passed, $fail failed"
[[ $fail -eq 0 ]]
