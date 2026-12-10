#!/usr/bin/env bash
# Hermes Agent + Oh My Hermes (OMH) Harness Validation
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -P "$SCRIPT_DIR/../../.." && pwd)"
# shellcheck source=../../../agent/scripts/harness-check-lib.sh
source "$ROOT/agent/scripts/harness-check-lib.sh"

HERMES_VAL_TMPDIR=""
cleanup_tmp() {
    if [[ -n "${HERMES_VAL_TMPDIR:-}" && -d "$HERMES_VAL_TMPDIR" ]]; then
        rm -rf -- "$HERMES_VAL_TMPDIR" 2>/dev/null || true
        HERMES_VAL_TMPDIR=""
    fi
}
trap cleanup_tmp EXIT
trap 'cleanup_tmp; trap - INT; kill -INT $$' INT
trap 'cleanup_tmp; trap - TERM; kill -TERM $$' TERM

_run_bounded() {
    local secs="$1"
    shift
    if command -v timeout >/dev/null 2>&1; then
        timeout --kill-after=5s "$secs" "$@"
    else
        python3 -I -B -c '
import os
import signal
import subprocess
import sys

secs = float(sys.argv[1])
cmd = sys.argv[2:]
proc = subprocess.Popen(cmd, start_new_session=True)
try:
    sys.exit(proc.wait(timeout=secs))
except subprocess.TimeoutExpired:
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        proc.wait(timeout=2)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()
    sys.exit(124)
' "$secs" "$@"
    fi
}

echo "=== Hermes Agent + Oh My Hermes (OMH) Harness Validation ==="
echo

PROFILES=(chief researcher swe perf sec-reviewer ops)
py_rc=0
py_out="$(python3 -I -B - "$SCRIPT_DIR" "${PROFILES[@]}" <<'PY'
import errno
import json
import math
import os
import stat
import sys
from pathlib import Path

try:
    import yaml
except ImportError:
    yaml = None

root = Path(sys.argv[1])
profiles = sys.argv[2:]
MAX_BYTES = 1024 * 1024


def emit(sec, status, desc):
    print(f"{sec}|{status}|{desc}")


def read_regular_text(path, max_bytes=MAX_BYTES):
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    fd = os.open(os.fspath(path), flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, "not a regular file", os.fspath(path))
        if st.st_size > max_bytes:
            raise ValueError(f"file exceeds {max_bytes} bytes: {path}")
        with os.fdopen(fd, "rb") as fp:
            fd = -1
            raw = fp.read(max_bytes + 1)
        if len(raw) > max_bytes:
            raise ValueError(f"file exceeds {max_bytes} bytes: {path}")
        return raw.decode("utf-8")
    finally:
        if fd >= 0:
            os.close(fd)


def _reject_dup_keys(pairs):
    obj = {}
    for k, v in pairs:
        if k in obj:
            raise ValueError(f"duplicate JSON key: {k!r}")
        obj[k] = v
    return obj


def _reject_constant(token):
    raise ValueError(f"non-standard JSON constant: {token!r}")


def _strict_float(token):
    val = float(token)
    if not math.isfinite(val):
        raise ValueError(f"non-finite JSON float: {token!r}")
    return val


def load_strict_json(path):
    return json.loads(
        read_regular_text(path),
        object_pairs_hook=_reject_dup_keys,
        parse_constant=_reject_constant,
        parse_float=_strict_float,
    )


if yaml is not None:
    class StrictSafeLoader(yaml.SafeLoader):
        def compose_node(self, parent, index):
            if self.check_event(yaml.AliasEvent):
                ev = self.peek_event()
                raise yaml.constructor.ConstructorError(
                    None, None, "YAML aliases are not allowed", ev.start_mark
                )
            ev = self.peek_event()
            if getattr(ev, "anchor", None) is not None:
                raise yaml.constructor.ConstructorError(
                    None, None, "YAML anchors are not allowed", ev.start_mark
                )
            return super().compose_node(parent, index)

        def construct_mapping(self, node, deep=False):
            if not isinstance(node, yaml.MappingNode):
                raise yaml.constructor.ConstructorError(
                    None, None, f"expected a mapping node, but found {node.id}", node.start_mark
                )
            self.flatten_mapping(node)
            mapping = {}
            for key_node, value_node in node.value:
                key = self.construct_object(key_node, deep=deep)
                if key in mapping:
                    raise yaml.constructor.ConstructorError(
                        "while constructing a mapping",
                        node.start_mark,
                        f"found duplicate key {key!r}",
                        key_node.start_mark,
                    )
                mapping[key] = self.construct_object(value_node, deep=deep)
            return mapping


def load_strict_yaml(path):
    assert yaml is not None
    return yaml.load(read_regular_text(path), Loader=StrictSafeLoader)


def check_soul(path):
    try:
        txt = read_regular_text(path)
    except Exception:
        return False
    return (
        "Test · verified" in txt
        and "agent/security-rules.json" in txt
        and "agent/write-scope-rules.json" in txt
    )


base_cfg = None
try:
    data = load_strict_yaml(root / "config.yaml")
    assert isinstance(data, dict)
    base_cfg = data
    emit("base", "OK", "config.yaml valid YAML")
except Exception:
    emit("base", "INVALID", "config.yaml valid YAML")

try:
    assert base_cfg is not None
    required = {"model", "terminal", "approvals", "skills", "platform_toolsets", "plugins"}
    missing = required - set(base_cfg.keys())
    assert not missing, f"missing keys: {sorted(missing)}"
    omh = base_cfg["plugins"]["entries"]["omh"]
    assert omh.get("enabled") is True
    assert omh["settings"]["omh_home"] == "~/.omh"
    emit("base", "OK", "config.yaml schema & omh_home (~/.omh)")
except Exception:
    emit("base", "INVALID", "config.yaml schema & omh_home (~/.omh)")

if check_soul(root / "SOUL.md"):
    emit("base", "OK", "SOUL.md exists with core invariants")
else:
    emit("base", "MISSING or incomplete", "SOUL.md exists with core invariants")

try:
    d = load_strict_json(root / "omh" / "category-maestro.json")
    assert d.get("schema_version") == "omh_category_maestro/v1"
    profs = d.get("profiles", {})
    assert "pi" in profs and "claude-code" in profs
    for p in ("pi", "claude-code"):
        for cat in ("ultrabrain", "deep", "quick"):
            assert isinstance(profs[p].get(cat), list) and len(profs[p][cat]) >= 1
    emit("base", "OK", "omh/category-maestro.json valid JSON & schema")
except Exception:
    emit("base", "INVALID", "omh/category-maestro.json valid JSON & schema")

try:
    load_strict_json(root / "model-routing.json")
    emit("base", "OK", "model-routing.json valid JSON")
except Exception:
    emit("base", "INVALID", "model-routing.json valid JSON")

profile_cfgs = {}
for prof in profiles:
    pdir = root / "profiles" / prof
    try:
        pdata = load_strict_yaml(pdir / "profile.yaml")
        assert isinstance(pdata, dict) and pdata.get("name") == prof
        emit("prof", "OK", f"profile[{prof}]: profile.yaml valid YAML")
    except Exception:
        emit("prof", "INVALID", f"profile[{prof}]: profile.yaml valid YAML")

    pcfg = None
    try:
        cdata = load_strict_yaml(pdir / "config.yaml")
        assert isinstance(cdata, dict)
        pcfg = cdata
        profile_cfgs[prof] = cdata
        emit("prof", "OK", f"profile[{prof}]: config.yaml valid YAML")
    except Exception:
        emit("prof", "INVALID", f"profile[{prof}]: config.yaml valid YAML")

    try:
        assert pcfg is not None
        expected = f"~/.omh/profiles/{prof}"
        omh_home = pcfg["plugins"]["entries"]["omh"]["settings"]["omh_home"]
        assert omh_home == expected, f"expected {expected}, got {omh_home}"
        emit("prof", "OK", f"profile[{prof}]: unique omh_home (~/.omh/profiles/{prof})")
    except Exception:
        emit("prof", "INVALID", f"profile[{prof}]: unique omh_home (~/.omh/profiles/{prof})")

    if check_soul(pdir / "SOUL.md"):
        emit("prof", "OK", f"profile[{prof}]: SOUL.md exists with core invariants")
    else:
        emit("prof", "MISSING or incomplete", f"profile[{prof}]: SOUL.md exists with core invariants")

try:
    assert yaml is not None and base_cfg is not None
    homes = [
        profile_cfgs[prof]["plugins"]["entries"]["omh"]["settings"]["omh_home"]
        for prof in profiles
    ]
    base_home = base_cfg["plugins"]["entries"]["omh"]["settings"]["omh_home"]
    assert len(homes) == len(set(homes)) == 6
    assert base_home not in homes
    emit("prof", "OK", "all 6 profiles have distinct omh_home stores")
except Exception:
    emit("prof", "DUPLICATE or collision", "all 6 profiles have distinct omh_home stores")
PY
)" || py_rc=$?

echo "[ Base Configuration Files ]"
if [[ "$py_rc" -ne 0 ]]; then
    check "Hermes config Python schema batch" "FAILED (exit $py_rc)"
fi
base_count=0
while IFS='|' read -r sec status desc; do
    if [[ "$sec" == "base" ]]; then
        check "$desc" "$status"
        base_count=$((base_count + 1))
    fi
done <<< "$py_out"
if [[ "$base_count" -lt 5 ]]; then
    check "Hermes config batch base record count" "FAILED (got $base_count, expected >= 5)"
fi

if _run_bounded 30 python3 -I -B "$ROOT/agent/scripts/resolve-model-tier.py" --check hermes > /dev/null 2>&1; then
    check "resolve-model-tier.py --check hermes" "OK"
else
    check "resolve-model-tier.py --check hermes" "FAILED"
fi

echo
echo "[ 6 Bot Profiles & OMH Store Isolation ]"
prof_count=0
while IFS='|' read -r sec status desc; do
    if [[ "$sec" == "prof" ]]; then
        check "$desc" "$status"
        prof_count=$((prof_count + 1))
    fi
done <<< "$py_out"
if [[ "$prof_count" -lt 25 ]]; then
    check "Hermes config batch prof record count" "FAILED (got $prof_count, expected >= 25)"
fi

echo
echo "[ Nov 2026 Model Alignment (No Retired Models) ]"
if python3 -I -B -c '
import errno, os, re, stat, sys
from pathlib import Path
MAX_BYTES = 1024 * 1024
def read_regular_text(path):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    fd = os.open(os.fspath(path), flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, "not a regular file", os.fspath(path))
        if st.st_size > MAX_BYTES:
            raise ValueError(f"file exceeds {MAX_BYTES} bytes")
        with os.fdopen(fd, "rb") as fp:
            fd = -1
            raw = fp.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ValueError(f"file exceeds {MAX_BYTES} bytes")
        return raw.decode("utf-8")
    finally:
        if fd >= 0:
            os.close(fd)
root = Path(sys.argv[1])
retired = re.compile(r"(claude-(?:sonnet|opus|haiku)-4-6|claude-3-5-haiku|gemini-3\.[0-9]|gpt-oss-120b)", re.IGNORECASE)
files = [
    root / "config.yaml",
    root / "model-routing.json",
    root / "omh" / "category-maestro.json",
]
for prof in sys.argv[2:]:
    files.append(root / "profiles" / prof / "profile.yaml")
    files.append(root / "profiles" / prof / "config.yaml")
bad = []
for f in files:
    txt = read_regular_text(f)
    m = retired.search(txt)
    if m:
        bad.append(f"{f.name}:{m.group(0)}")
assert not bad, f"retired models found: {bad}"
' "$SCRIPT_DIR" "${PROFILES[@]}" 2>/dev/null; then
    check "zero retired models across Hermes configs & profiles" "OK"
else
    check "zero retired models across Hermes configs & profiles" "RETIRED MODEL FOUND"
fi

echo
echo "[ Systemd User Service Unit (Static INI Check) ]"
SERVICE_FILE="$ROOT/systemd/user/hermes-gateway.service"
if [[ -f "$SERVICE_FILE" ]] && python3 -I -B -c '
import configparser, errno, os, stat, sys
MAX_BYTES = 1024 * 1024
path = sys.argv[1]
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
fd = os.open(path, flags)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        raise OSError(errno.EINVAL, "not a regular file", path)
    if st.st_size > MAX_BYTES:
        raise ValueError(f"file exceeds {MAX_BYTES} bytes")
    with os.fdopen(fd, "rb") as fp:
        fd = -1
        raw = fp.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError(f"file exceeds {MAX_BYTES} bytes")
    txt = raw.decode("utf-8")
finally:
    if fd >= 0:
        os.close(fd)
cp = configparser.ConfigParser(interpolation=None, strict=True)
cp.read_string(txt)
assert cp.has_section("Unit")
assert cp.has_section("Service")
assert cp.has_section("Install")
assert cp.get("Service", "ExecStart") == "%h/.local/bin/hermes gateway run"
assert cp.get("Install", "WantedBy") == "default.target"
' "$SERVICE_FILE" 2>/dev/null; then
    check "systemd/user/hermes-gateway.service valid INI" "OK"
else
    check "systemd/user/hermes-gateway.service valid INI" "MISSING or INVALID"
fi

echo
echo "[ Cron jobs (pre-check gated, 0 tokens when quiet) ]"
CRON_INSTALL="$ROOT/agent/scripts/bot/hermes-cron-install.sh"
HERMES_VAL_TMPDIR="$(umask 077 && mktemp -d)"
if [[ -x "$CRON_INSTALL" ]] && [[ -f "$ROOT/agent/harnesses/hermes/cron/jobs.json" ]] \
    && HERMES_HOME="$HERMES_VAL_TMPDIR/home" _run_bounded 15 bash "$CRON_INSTALL" --dry-run >/dev/null 2>&1; then
    check "cron/jobs.json valid + installer dry-run (make hermes/cron/install registers it)" "OK"
else
    check "cron/jobs.json valid + installer dry-run" "INVALID (see agent/scripts/bot/hermes-cron-install.sh --dry-run)"
fi
cleanup_tmp

echo
echo "[ Dedicated Hermes container (static; no Docker or Landlock needed) ]"
if python3 -I -B -c '
import errno, os, re, stat, subprocess, sys
from pathlib import Path
MAX_BYTES = 1024 * 1024
def read_regular_text(path):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    fd = os.open(os.fspath(path), flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, "not a regular file", os.fspath(path))
        if st.st_size > MAX_BYTES:
            raise ValueError(f"file exceeds {MAX_BYTES} bytes")
        with os.fdopen(fd, "rb") as fp:
            fd = -1
            raw = fp.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ValueError(f"file exceeds {MAX_BYTES} bytes")
        return raw.decode("utf-8")
    finally:
        if fd >= 0:
            os.close(fd)
root = Path(sys.argv[1])
launcher_path = root / "agent/scripts/bot/hermes-container.sh"
launcher = read_regular_text(launcher_path)
entry = read_regular_text(root / "agent/scripts/bot/hermes-container-entrypoint.py")
dockerfile = read_regular_text(root / "dockers/hermes.Dockerfile")
install = read_regular_text(root / "Makefile.d/install.mk")
subprocess.run(["bash", "-n", str(launcher_path)], check=True, timeout=15)
compile(entry, "hermes-container-entrypoint.py", "exec")
# The launcher archives a fixed path list; every input of the copy recipe and every
# non-stage COPY source of the Dockerfile must be covered by it.
paths = re.search(r"context_paths=\((.*?)\n\)", launcher, re.S)[1].split()
covered = lambda p: any(p == c or p.startswith(c.rstrip("/") + "/") for c in paths)
recipe = install.split("hermes/docker/install:", 1)[1].split("\n\n", 1)[0]
inputs = set(re.findall(r"\$\(ROOTDIR\)/([A-Za-z0-9_./-]+)", recipe))
inputs |= set(re.findall(r"^COPY (?:--chmod=\S+ )?(?!--from)(\S+) ", dockerfile, re.M))
inputs |= {"Makefile", "dockers/hermes.Dockerfile"}
missing = sorted(p for p in inputs if not covered(p.rstrip("/")))
assert not missing, f"not covered by context_paths: {missing}"
# Deployment constants shared by the Dockerfile, the entrypoint and the launcher.
assert "published=127.0.0.1:19120:19120" in launcher
for text in (dockerfile, entry):
    assert "19120" in text and "http://127.0.0.1:19120" in text
assert "readonly mountpoint=/home/kpango/go/src" in launcher and "/home/kpango/go/src" in dockerfile
for text in (launcher, dockerfile, entry):
    assert "/home/kpango/.hermes" in text
expected = set(re.search(r"expected = \{(.*?)\}", dockerfile)[1].replace("\"", "").replace("\x27", "").replace(" ", "").split(","))
actual = {p.name for p in (root / "agent/harnesses/hermes/profiles").iterdir() if p.is_dir()}
assert expected == actual, (expected, actual)
' "$ROOT" 2>/dev/null; then
    check "container recipe: syntax, build-input coverage, shared constants, six profiles" "OK"
else
    check "container recipe: syntax, build-input coverage, shared constants, six profiles" "INVALID (see Makefile.d/docker.mk hermes/container/*)"
fi

echo
echo "[ Style: Zero Trailing Whitespace ]"
if tw_err="$(python3 -I -B -c '
import errno, os, stat, sys
from pathlib import Path
MAX_BYTES = 1024 * 1024
def read_regular_text(path):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    fd = os.open(os.fspath(path), flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, "not a regular file", os.fspath(path))
        if st.st_size > MAX_BYTES:
            raise ValueError(f"file exceeds {MAX_BYTES} bytes")
        with os.fdopen(fd, "rb") as fp:
            fd = -1
            raw = fp.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ValueError(f"file exceeds {MAX_BYTES} bytes")
        return raw.decode("utf-8")
    finally:
        if fd >= 0:
            os.close(fd)
root = Path(sys.argv[1])
service = Path(sys.argv[2])
files = [f for f in root.rglob("*") if not f.is_symlink() and f.is_file()]
if not service.is_symlink():
    files.append(service)
bad = []
for f in files:
    try:
        txt = read_regular_text(f)
    except Exception as exc:
        bad.append(f"{f}: read/decode error ({exc})")
        continue
    for idx, line in enumerate(txt.splitlines(), 1):
        if line.endswith((" ", "\t")):
            bad.append(f"{f}:{idx}")
if bad:
    print("; ".join(bad[:5]))
    sys.exit(1)
' "$SCRIPT_DIR" "$SERVICE_FILE" 2>&1)"; then
    check "zero trailing whitespace in Hermes & systemd files" "OK"
else
    check "zero trailing whitespace in Hermes & systemd files" "TRAILING WHITESPACE FOUND (${tw_err:-see error})"
fi

echo
echo "[ Optional CLI Binaries ]"
for bin in hermes omh pi claude agy jq python3; do
    if command -v "$bin" &>/dev/null; then
        check "binary available: $bin" "OK"
    else
        check "binary available: $bin" "WARN:not found in PATH"
    fi
done

harness_summary "Hermes Agent + OMH Harness"
