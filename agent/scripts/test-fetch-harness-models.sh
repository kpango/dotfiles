#!/usr/bin/env bash
# fetch-harness-models.py: fake pi/agy binaries on PATH, no live CLI calls.
set -euo pipefail

ROOT="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../.." && pwd)"
FETCH="$ROOT/agent/scripts/fetch-harness-models.py"
HOOK="$ROOT/agent/hooks/agy/session-start.sh"
umask 077
TMP="$(mktemp -d)"
trap 'rm -rf -- "$TMP"' EXIT INT TERM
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

# Intrinsic -max preservation & effort variant capture
mkdir -p "$TMP/max-bin" "$TMP/max-cache"
cat >"$TMP/max-bin/agy" <<'FAKE'
#!/usr/bin/env bash
printf "Fetching available models...\n"
printf "gpt-5.1-codex-max\tGPT 5.1 Codex Max\n"
printf "gpt-5.1-codex-max-high\tGPT 5.1 Codex Max High\n"
printf "qwen-max\tQwen Max\n"
printf "qwen4-max\tQwen4 Max\n"
printf "gemini-4-hydrogen\tGemini 4 Hydrogen\n"
printf "gemini-4-hydrogen-high\tGemini 4 Hydrogen High\n"
printf "claude-opus-5-5-max\tClaude Opus 5.5 Max\n"
FAKE
chmod +x "$TMP/max-bin/agy"
AGENT_MODEL_LIST_DIR="$TMP/max-cache" PATH="$TMP/max-bin:$PATH" python3 -I "$FETCH" agy >/dev/null
check "agy preserves intrinsic -max slugs, strips effort variants, and records variants + efforts_by_model" python3 -I - "$TMP/max-cache/agy.json" <<'PY'
import json, sys
from pathlib import Path

d = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
assert d["status"] == "ok", d
assert d["models"] == [
    "antigravity-cli/claude-opus-5-5",
    "antigravity-cli/gemini-4-hydrogen",
    "antigravity-cli/gpt-5.1-codex-max",
    "antigravity-cli/qwen-max",
    "antigravity-cli/qwen4-max",
], d["models"]
assert isinstance(d.get("variants"), list) and len(d["variants"]) == 7, d.get("variants")
norm_variants = {v.removeprefix("antigravity-cli/") for v in d["variants"]}
assert norm_variants == {
    "gpt-5.1-codex-max",
    "gpt-5.1-codex-max-high",
    "qwen-max",
    "qwen4-max",
    "gemini-4-hydrogen",
    "gemini-4-hydrogen-high",
    "claude-opus-5-5-max",
}, norm_variants
ebm = d.get("efforts_by_model")
assert isinstance(ebm, dict), ebm
norm_ebm = {k.removeprefix("antigravity-cli/"): v for k, v in ebm.items()}
assert "high" in norm_ebm.get("gpt-5.1-codex-max", []), norm_ebm
assert "max" not in norm_ebm.get("gpt-5.1-codex-max", []), norm_ebm
assert "max" not in norm_ebm.get("qwen-max", []), norm_ebm
assert "max" not in norm_ebm.get("qwen4-max", []), norm_ebm
assert "high" in norm_ebm.get("gemini-4-hydrogen", []), norm_ebm
assert "max" in norm_ebm.get("claude-opus-5-5", []), norm_ebm
PY

# Fast-exit EOF drain (>256 KiB) & bounded stderr (>32 KiB never overflows; failing stderr surfaces in reason)
mkdir -p "$TMP/drain-bin" "$TMP/drain-cache"
cat >"$TMP/drain-bin/agy" <<'FAKE'
#!/usr/bin/env bash
awk 'BEGIN { for (i = 0; i < 6000; i++) printf "model-%05d\tDisplay Name Padding For Large Output Row %05d\n", i, i }'
FAKE
chmod +x "$TMP/drain-bin/agy"
AGENT_MODEL_LIST_DIR="$TMP/drain-cache" PATH="$TMP/drain-bin:$PATH" python3 -I "$FETCH" agy >/dev/null
check "fast-exit child emitting >256 KiB loses 0 rows" python3 -I - "$TMP/drain-cache/agy.json" <<'PY'
import json, sys
from pathlib import Path

d = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
assert d["status"] == "ok", d
assert len(d["models"]) == 6000, len(d["models"])
assert d["models"][0] == "antigravity-cli/model-00000", d["models"][0]
assert d["models"][-1] == "antigravity-cli/model-05999", d["models"][-1]
PY

cat >"$TMP/drain-bin/agy" <<'FAKE'
#!/usr/bin/env bash
printf "auth token expired for tenant-xyz\n" >&2
exit 7
FAKE
chmod +x "$TMP/drain-bin/agy"
AGENT_MODEL_LIST_DIR="$TMP/drain-cache" PATH="$TMP/drain-bin:$PATH" python3 -I "$FETCH" agy >/dev/null 2>&1
check "failing child stderr snippet surfaces in reason" python3 -I - "$TMP/drain-cache/agy.json" <<'PY'
import json, sys
from pathlib import Path

d = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
assert d["status"] == "unavailable" and d["models"] == [], d
assert "exit 7" in d.get("reason", ""), d
assert "auth token expired for tenant-xyz" in d.get("reason", ""), d
PY

cat >"$TMP/drain-bin/agy" <<'FAKE'
#!/usr/bin/env bash
awk 'BEGIN { for (i = 0; i < 1000; i++) printf "stderr-noise-line-%04d-xxxxxxxxxxxxxxxxxxxxxxxxxxxx\n", i }' >&2
printf "gemini-4-argon\tGemini 4 Argon\n"
FAKE
chmod +x "$TMP/drain-bin/agy"
AGENT_MODEL_LIST_DIR="$TMP/drain-cache" PATH="$TMP/drain-bin:$PATH" python3 -I "$FETCH" agy >/dev/null 2>&1
check ">32 KiB stderr on succeeding child never overflows" python3 -I - "$TMP/drain-cache/agy.json" <<'PY'
import json, sys
from pathlib import Path

d = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
assert d["status"] == "ok" and d["models"] == ["antigravity-cli/gemini-4-argon"], d
PY

cat >"$TMP/drain-bin/agy" <<'FAKE'
#!/usr/bin/env bash
awk 'BEGIN { for (i = 0; i < 1000; i++) printf "stderr-noise-line-%04d-xxxxxxxxxxxxxxxxxxxxxxxxxxxx\n", i }' >&2
printf "FATAL_TAIL_MARKER_99\n" >&2
exit 9
FAKE
chmod +x "$TMP/drain-bin/agy"
AGENT_MODEL_LIST_DIR="$TMP/drain-cache" PATH="$TMP/drain-bin:$PATH" python3 -I "$FETCH" agy >/dev/null 2>&1
check ">32 KiB stderr on failing child stays bounded and surfaces tail snippet" python3 -I - "$TMP/drain-cache/agy.json" <<'PY'
import json, sys
from pathlib import Path

d = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
assert d["status"] == "unavailable" and d["models"] == [], d
reason = d.get("reason", "")
assert "exit 9" in reason and "FATAL_TAIL_MARKER_99" in reason, reason
assert len(reason) < 2048, len(reason)
PY

# --timeout + SIGTERM PGID cleanup & fail-closed tombstone + invalid --timeout exit 2
check "--timeout invalid values, timeout PGID cleanup, and SIGTERM fail-closed tombstone" python3 -I - "$FETCH" "$TMP" <<'PY'
import json, os, signal, subprocess, sys, time
from pathlib import Path

fetch = sys.argv[1]
tmp = Path(sys.argv[2])

def alive_pids(pids: list[int]) -> list[int]:
    alive = []
    for pid in pids:
        try:
            os.kill(pid, 0)
            alive.append(pid)
        except ProcessLookupError:
            pass
        except PermissionError:
            alive.append(pid)
    return alive

def wait_dead(pids: list[int], timeout_s: float = 2.0) -> list[int]:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        rem = alive_pids(pids)
        if not rem:
            return []
        time.sleep(0.05)
    return alive_pids(pids)

def force_cleanup(pids: list[int]) -> None:
    for pid in pids:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass

# 1. Invalid --timeout values must exit 2
for bad in ("0", "-1", "abc", "nan", "inf"):
    res = subprocess.run(
        [sys.executable, "-I", fetch, "--timeout", bad, "agy"],
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert res.returncode == 2, (bad, res.returncode, res.stderr)

# 2. --timeout 0.5 terminates hanging child + grandchild PGID (0 survivors) and writes unavailable
to_bin = tmp / "to-bin"
to_cache = tmp / "to-cache"
to_bin.mkdir(parents=True, exist_ok=True)
to_cache.mkdir(parents=True, exist_ok=True)
to_pids_file = tmp / "to-pids.txt"
to_agy = to_bin / "agy"
to_agy.write_text(
    "#!/usr/bin/env bash\n"
    "sleep 60 &\n"
    "gc=$!\n"
    f"printf '%s\\n%s\\n' \"$$\" \"$gc\" > '{to_pids_file}.tmp'\n"
    f"mv '{to_pids_file}.tmp' '{to_pids_file}'\n"
    "wait \"$gc\"\n",
    encoding="utf-8",
)
to_agy.chmod(0o700)

to_env = dict(os.environ)
to_env["AGENT_MODEL_LIST_DIR"] = str(to_cache)
to_env["PATH"] = f"{to_bin}:{os.environ.get('PATH', '')}"
to_pids: list[int] = []
try:
    res = subprocess.run(
        [sys.executable, "-I", fetch, "--timeout", "0.5", "agy"],
        env=to_env,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert res.returncode == 0, (res.returncode, res.stderr)
    d = json.loads((to_cache / "agy.json").read_text(encoding="utf-8"))
    assert d["status"] == "unavailable" and d["models"] == [], d
    assert to_pids_file.is_file(), "hanging fake agy did not record child/grandchild PIDs"
    to_pids = [int(x) for x in to_pids_file.read_text(encoding="utf-8").split() if x.strip()]
    assert len(to_pids) == 2, to_pids
    survivors = wait_dead(to_pids, timeout_s=2.0)
    assert survivors == [], f"timeout left survivor PIDs: {survivors}"
finally:
    force_cleanup(to_pids)

# 3. SIGTERM while prior ok cache exists terminates child PGID, writes unavailable tombstone, and exits 143
sig_bin = tmp / "sig-bin"
sig_cache = tmp / "sig-cache"
sig_bin.mkdir(parents=True, exist_ok=True)
sig_cache.mkdir(parents=True, exist_ok=True)
sig_agy = sig_bin / "agy"
sig_agy.write_text("#!/usr/bin/env bash\nprintf 'gemini-4-argon\\tArgon\\n'\n", encoding="utf-8")
sig_agy.chmod(0o700)

sig_env = dict(os.environ)
sig_env["AGENT_MODEL_LIST_DIR"] = str(sig_cache)
sig_env["PATH"] = f"{sig_bin}:{os.environ.get('PATH', '')}"
seed = subprocess.run(
    [sys.executable, "-I", fetch, "agy"],
    env=sig_env,
    capture_output=True,
    text=True,
    timeout=10,
)
assert seed.returncode == 0, (seed.returncode, seed.stderr)
seeded = json.loads((sig_cache / "agy.json").read_text(encoding="utf-8"))
assert seeded["status"] == "ok" and seeded["models"] == ["antigravity-cli/gemini-4-argon"], seeded

sig_pids_file = tmp / "sig-pids.txt"
sig_agy.write_text(
    "#!/usr/bin/env bash\n"
    "sleep 60 &\n"
    "gc=$!\n"
    f"printf '%s\\n%s\\n' \"$$\" \"$gc\" > '{sig_pids_file}.tmp'\n"
    f"mv '{sig_pids_file}.tmp' '{sig_pids_file}'\n"
    "wait \"$gc\"\n",
    encoding="utf-8",
)
sig_agy.chmod(0o700)

sig_pids: list[int] = []
proc = subprocess.Popen(
    [sys.executable, "-I", fetch, "--timeout", "30", "agy"],
    env=sig_env,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
)
try:
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline and not sig_pids_file.is_file():
        if proc.poll() is not None:
            raise AssertionError(f"fetch exited prematurely: {proc.returncode}")
        time.sleep(0.05)
    assert sig_pids_file.is_file(), "hanging child did not start before SIGTERM"
    sig_pids = [int(x) for x in sig_pids_file.read_text(encoding="utf-8").split() if x.strip()]
    assert len(sig_pids) == 2, sig_pids
    time.sleep(0.1)
    proc.send_signal(signal.SIGTERM)
    rc = proc.wait(timeout=10)
    assert rc == 143, f"expected exit 143 on SIGTERM, got {rc}"
    tomb = json.loads((sig_cache / "agy.json").read_text(encoding="utf-8"))
    assert tomb["status"] == "unavailable" and tomb["models"] == [], tomb
    assert "SIGTERM" in tomb.get("reason", ""), tomb
    survivors = wait_dead(sig_pids, timeout_s=2.0)
    assert survivors == [], f"SIGTERM left survivor PIDs: {survivors}"
finally:
    if proc.poll() is None:
        proc.kill()
        proc.wait(timeout=5)
    force_cleanup(sig_pids)
PY

# parse_pi() ANSI CSI/OSC parsing, noise rejection, and terminal env hygiene
mkdir -p "$TMP/ansi-bin" "$TMP/ansi-cache"
cat >"$TMP/ansi-bin/pi" <<'FAKE'
#!/usr/bin/env bash
[[ "${NO_COLOR:-}" == "1" ]] || { echo "BAD NO_COLOR=${NO_COLOR:-}" >&2; exit 51; }
[[ "${TERM:-}" == "dumb" ]] || { echo "BAD TERM=${TERM:-}" >&2; exit 52; }
[[ "${FORCE_COLOR:-}" == "0" ]] || { echo "BAD FORCE_COLOR=${FORCE_COLOR:-}" >&2; exit 53; }
[[ "${PAGER:-}" == "cat" ]] || { echo "BAD PAGER=${PAGER:-}" >&2; exit 54; }
printf "Error: failed to connect\n"
printf "Note: refreshing token\n"
printf "Fetching models...\n"
printf "failed to load config\n"
printf "\033[1;36mprovider\033[0m      \033[1;36mmodel\033[0m              context  max-out  thinking  images\n"
printf "\033[90m----          ----               -------  -------  --------  ------\033[0m\n"
printf "\033[32manthropic\033[0m     \033[1mclaude-opus-5-5\033[0m    \033[33m1M\033[0m       64K      yes       yes\n"
printf "\033]8;;https://example.com\007openai-codex\033]8;;\007  \033]0;title\033\\\\gpt-6.2-astra  256K  32K  yes  no\n"
FAKE
chmod +x "$TMP/ansi-bin/pi"
NO_COLOR="" TERM="xterm-256color" FORCE_COLOR="1" PAGER="less" \
    AGENT_MODEL_LIST_DIR="$TMP/ansi-cache" PATH="$TMP/ansi-bin:$PATH" \
    python3 -I "$FETCH" pi >/dev/null
check "parse_pi enforces terminal env hygiene, strips ANSI CSI/OSC, and rejects noise lines" python3 -I - "$TMP/ansi-cache/pi.json" <<'PY'
import json, sys
from pathlib import Path

d = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
assert d["status"] == "ok", d
assert d["models"] == ["anthropic/claude-opus-5-5", "openai-codex/gpt-6.2-astra"], d["models"]
PY

cat >"$TMP/ansi-bin/pi" <<'FAKE'
#!/usr/bin/env bash
printf "Error: failed to connect\n"
printf "Note: refreshing token\n"
printf "Fetching models...\n"
printf "failed to load config\n"
FAKE
chmod +x "$TMP/ansi-bin/pi"
AGENT_MODEL_LIST_DIR="$TMP/ansi-cache" PATH="$TMP/ansi-bin:$PATH" \
    python3 -I "$FETCH" pi >/dev/null 2>&1
check "parse_pi rejects noise-only output as unavailable" python3 -I - "$TMP/ansi-cache/pi.json" <<'PY'
import json, sys
from pathlib import Path

d = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
assert d["status"] == "unavailable" and d["models"] == [], d
PY

echo "fetch-harness-models: $pass passed, $fail failed"
[[ $fail -eq 0 ]]
