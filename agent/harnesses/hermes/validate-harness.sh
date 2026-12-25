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

try:
    assert yaml is not None and base_cfg is not None
    all_cfgs = [("base", base_cfg)] + [(f"profile[{p}]", profile_cfgs[p]) for p in profiles]
    bad_approvals = []
    for label, cfg in all_cfgs:
        appr = cfg.get("approvals")
        mode = appr.get("mode") if isinstance(appr, dict) else None
        if not isinstance(mode, str) or not mode.strip() or mode.strip().lower() == "off":
            bad_approvals.append(f"{label}:{mode!r}")
    assert not bad_approvals, f"invalid approvals.mode: {bad_approvals}"
    emit("sec", "OK", "approvals.mode != 'off' across base + 6 profiles")
except Exception as exc:
    emit("sec", f"INVALID ({exc})", "approvals.mode != 'off' across base + 6 profiles")

try:
    assert yaml is not None
    bad_ro = []
    for prof in ("researcher", "sec-reviewer"):
        pcfg = profile_cfgs.get(prof)
        assert isinstance(pcfg, dict), f"{prof}: missing config"
        pts = pcfg.get("platform_toolsets")
        assert isinstance(pts, dict), f"{prof}: missing platform_toolsets"
        acp = pts.get("acp")
        assert isinstance(acp, list), f"{prof}: platform_toolsets.acp is not a list"
        if "terminal" in acp:
            bad_ro.append(prof)
    assert not bad_ro, f"terminal enabled in read-only profile(s): {bad_ro}"
    emit("sec", "OK", "read-only profiles (researcher, sec-reviewer) omit 'terminal' from acp")
except Exception as exc:
    emit("sec", f"INVALID ({exc})", "read-only profiles (researcher, sec-reviewer) omit 'terminal' from acp")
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
echo "[ Config Security & Secret Hygiene ]"
sec_count=0
while IFS='|' read -r sec status desc; do
    if [[ "$sec" == "sec" ]]; then
        check "$desc" "$status"
        sec_count=$((sec_count + 1))
    fi
done <<< "$py_out"
if [[ "$sec_count" -lt 2 ]]; then
    check "Hermes config batch security record count" "FAILED (got $sec_count, expected >= 2)"
fi
if sec_err="$(python3 -I -B - "$ROOT" "$SCRIPT_DIR" "${PROFILES[@]}" <<'PY' 2>&1
import errno
import os
import re
import stat
import sys
from pathlib import Path

MAX_BYTES = 1024 * 1024


def read_regular_text(path):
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


repo_root = Path(sys.argv[1])
hermes_root = Path(sys.argv[2])
profiles = sys.argv[3:]
files = [
    hermes_root / "config.yaml",
    hermes_root / "model-routing.json",
    hermes_root / "omh" / "category-maestro.json",
    hermes_root / "cron" / "jobs.json",
    repo_root / "systemd" / "user" / "hermes-gateway.service",
    repo_root / "dockers" / "hermes.Dockerfile",
]
for prof in profiles:
    files.append(hermes_root / "profiles" / prof / "profile.yaml")
    files.append(hermes_root / "profiles" / prof / "config.yaml")

secret_re = re.compile(
    r'(?<![A-Za-z0-9_])(?:(?i:(?:password|secret|api_key)"?\s*:)|sk-[A-Za-z0-9_-]*|ghp_[A-Za-z0-9_]*|gho_[A-Za-z0-9_]*|BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY)'
)
hits = []
for f in files:
    txt = read_regular_text(f)
    for idx, line in enumerate(txt.splitlines(), 1):
        if secret_re.search(line):
            rel = f.relative_to(repo_root)
            hits.append(f"{rel}:{idx}")
if hits:
    print("; ".join(hits[:5]))
    sys.exit(1)
PY
)"; then
    check "zero secret keys/literals across Hermes configs, jobs.json, service, Dockerfile" "OK"
else
    check "zero secret keys/literals across Hermes configs, jobs.json, service, Dockerfile" "SECRET PATTERN FOUND (${sec_err:-see error})"
fi

echo
echo "[ Systemd User Service Unit (Static INI & Hardening Check) ]"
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

if svc_err="$(python3 -I -B - "$SERVICE_FILE" <<'PY' 2>&1
import configparser
import errno
import os
import stat
import sys

MAX_BYTES = 1024 * 1024
path = sys.argv[1]
flags = (
    os.O_RDONLY
    | getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_NONBLOCK", 0)
    | getattr(os, "O_CLOEXEC", 0)
)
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

def req(sec, key):
    if not cp.has_option(sec, key):
        raise AssertionError(f"missing [{sec}] {key}")
    val = cp.get(sec, key).strip()
    if not val:
        raise AssertionError(f"empty [{sec}] {key}")
    return val

interval = req("Unit", "StartLimitIntervalSec")
if interval == "0":
    raise AssertionError("[Unit] StartLimitIntervalSec must be non-zero")
burst = req("Unit", "StartLimitBurst")
if not burst.isdigit() or int(burst) <= 0:
    raise AssertionError(f"[Unit] StartLimitBurst must be positive int (got {burst!r})")
if "network-online.target" in cp.get("Unit", "After", fallback="").split():
    raise AssertionError("[Unit] After must not include no-op network-online.target")

exact_service = {
    "NoNewPrivileges": "yes",
    "UMask": "0077",
    "LimitCORE": "0",
    "LockPersonality": "yes",
    "RestrictRealtime": "yes",
    "RestrictSUIDSGID": "yes",
    "SystemCallArchitectures": "native",
}
for k, want in exact_service.items():
    got = req("Service", k)
    if got != want:
        raise AssertionError(f"[Service] {k} must be {want!r} (got {got!r})")

af_raw = req("Service", "RestrictAddressFamilies")
if af_raw.startswith("~"):
    raise AssertionError("[Service] RestrictAddressFamilies must be an allowlist, not negated")
af_tokens = set(af_raw.split())
af_missing = sorted({"AF_UNIX", "AF_INET", "AF_INET6"} - af_tokens)
if af_missing:
    raise AssertionError(f"[Service] RestrictAddressFamilies missing {af_missing}")

unset_raw = req("Service", "UnsetEnvironment")
unset_tokens = {tok.split("=", 1)[0] for tok in unset_raw.split()}
unset_missing = sorted(
    {"LD_PRELOAD", "LD_AUDIT", "LD_LIBRARY_PATH", "PYTHONPATH", "PYTHONHOME"} - unset_tokens
)
if unset_missing:
    raise AssertionError(f"[Service] UnsetEnvironment missing {unset_missing}")

mdwe = cp.get("Service", "MemoryDenyWriteExecute", fallback="").strip().lower()
if mdwe in ("yes", "true", "1"):
    raise AssertionError("[Service] MemoryDenyWriteExecute=yes is forbidden (breaks Bun JIT)")
PY
)"; then
    check "systemd/user/hermes-gateway.service hardening contract" "OK"
else
    check "systemd/user/hermes-gateway.service hardening contract" "FAILED (${svc_err:-invalid})"
fi

if command -v systemd-analyze >/dev/null 2>&1; then
    if sa_verify_out="$(_run_bounded 15 systemd-analyze --user verify --generators=no --recursive-errors=no "$SERVICE_FILE" 2>&1)"; then
        check "systemd-analyze --user verify hermes-gateway.service" "OK"
    elif [ -n "${sa_verify_out}" ] && ! printf '%s\n' "${sa_verify_out}" | grep -v 'is not executable: No such file or directory' | grep -q .; then
        # Only the ExecStart binary is missing (a CI runner has no hermes installed): the unit itself parses.
        check "systemd-analyze --user verify hermes-gateway.service" "WARN:ExecStart binary not installed on this host"
    else
        check "systemd-analyze --user verify hermes-gateway.service" "FAILED (${sa_verify_out:-non-zero exit})"
    fi

    sa_sec_rc=0
    sa_sec_json="$(_run_bounded 15 systemd-analyze security --offline=yes --json=short "$SERVICE_FILE" 2>/dev/null)" || sa_sec_rc=$?
    if [[ "$sa_sec_rc" -eq 0 ]] && sa_sec_err="$(printf '%s' "$sa_sec_json" | python3 -I -B -c '
import json
import sys

try:
    items = json.loads(sys.stdin.read())
    if not isinstance(items, list) or not items:
        raise AssertionError("empty security assessment JSON")
    fields = {
        item["json_field"]: item.get("set")
        for item in items
        if isinstance(item, dict) and "json_field" in item
    }
    required_true = (
        "NoNewPrivileges",
        "UMask",
        "LockPersonality",
        "RestrictRealtime",
        "RestrictSUIDSGID",
        "SystemCallArchitectures",
        "RestrictAddressFamilies_AF_PACKET",
        "RestrictAddressFamilies_AF_NETLINK",
        "RestrictAddressFamilies_OTHER",
    )
    missing = [k for k in required_true if fields.get(k) is not True]
    if missing:
        raise AssertionError(f"Tier-1 fields not set=True: {missing}")
except Exception as exc:
    print(exc)
    sys.exit(1)
' 2>&1)"; then
        check "systemd-analyze security Tier-1 fields (hermes-gateway.service)" "OK"
    else
        check "systemd-analyze security Tier-1 fields (hermes-gateway.service)" "FAILED (${sa_sec_err:-exit $sa_sec_rc})"
    fi
else
    check "systemd-analyze --user verify hermes-gateway.service" "WARN:systemd-analyze not found in PATH"
    check "systemd-analyze security Tier-1 fields (hermes-gateway.service)" "WARN:systemd-analyze not found in PATH"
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
if python3 -I -B - "$ROOT" <<'PY' 2>/dev/null
import errno
import json
import os
import re
import shlex
import stat
import subprocess
import sys
from pathlib import Path

MAX_BYTES = 1024 * 1024


def read_regular_text(path):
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


def parse_dockerfile_instructions(text):
    lines = text.splitlines()
    insts = []
    i = 0
    heredoc_re = re.compile(r"<<(-?)\s*['\"]?([A-Za-z_][A-Za-z0-9_]*)['\"]?")
    while i < len(lines):
        stripped = lines[i].strip()
        if not stripped or stripped.startswith("#"):
            i += 1
            continue
        buf = lines[i]
        i += 1
        while buf.rstrip().endswith("\\") and i < len(lines):
            nxt = lines[i]
            i += 1
            if nxt.lstrip().startswith("#"):
                continue
            buf = buf.rstrip()[:-1] + " " + nxt.lstrip()
        m_hd = heredoc_re.search(buf)
        if m_hd:
            strip_tabs = m_hd.group(1) == "-"
            delim = m_hd.group(2)
            while i < len(lines):
                cand = lines[i].lstrip("\t") if strip_tabs else lines[i]
                i += 1
                if cand.strip() == delim:
                    break
        parts = buf.strip().split(None, 1)
        if parts:
            insts.append((parts[0].upper(), parts[1] if len(parts) > 1 else ""))
    return insts


def extract_context_copy_sources(dockerfile_text):
    sources = set()
    flag_re = re.compile(r"^(--\S+)\s+(.*)$", re.S)
    for kw, rest in parse_dockerfile_instructions(dockerfile_text):
        if kw != "COPY":
            continue
        flags = []
        rem = rest.strip()
        while rem.startswith("--"):
            m = flag_re.match(rem)
            if not m:
                break
            flags.append(m.group(1))
            rem = m.group(2).lstrip()
        if any(f == "--from" or f.startswith("--from=") for f in flags):
            continue
        if rem.startswith("["):
            arr = json.loads(rem)
            assert isinstance(arr, list) and len(arr) >= 2 and all(isinstance(x, str) for x in arr)
            args = arr
        else:
            args = shlex.split(rem)
            assert len(args) >= 2, f"invalid COPY args: {rem!r}"
        sources.update(args[:-1])
    return sources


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
inputs |= extract_context_copy_sources(dockerfile)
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
expected = set(re.search(r"expected = \{(.*?)\}", dockerfile)[1].replace('"', "").replace("'", "").replace(" ", "").split(","))
actual = {p.name for p in (root / "agent/harnesses/hermes/profiles").iterdir() if p.is_dir()}
assert expected == actual, (expected, actual)
PY
then
    check "container recipe: syntax, build-input coverage, shared constants, six profiles" "OK"
else
    check "container recipe: syntax, build-input coverage, shared constants, six profiles" "INVALID (see Makefile.d/docker.mk hermes/container/*)"
fi

if df_err="$(python3 -I -B - "$ROOT" <<'PY' 2>&1
import errno
import json
import os
import re
import shlex
import stat
import sys
from pathlib import Path

MAX_BYTES = 1024 * 1024


def read_regular_text(path):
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


def parse_dockerfile_instructions(text):
    lines = text.splitlines()
    insts = []
    i = 0
    heredoc_re = re.compile(r"<<(-?)\s*['\"]?([A-Za-z_][A-Za-z0-9_]*)['\"]?")
    while i < len(lines):
        stripped = lines[i].strip()
        if not stripped or stripped.startswith("#"):
            i += 1
            continue
        buf = lines[i]
        i += 1
        while buf.rstrip().endswith("\\") and i < len(lines):
            nxt = lines[i]
            i += 1
            if nxt.lstrip().startswith("#"):
                continue
            buf = buf.rstrip()[:-1] + " " + nxt.lstrip()
        m_hd = heredoc_re.search(buf)
        if m_hd:
            strip_tabs = m_hd.group(1) == "-"
            delim = m_hd.group(2)
            while i < len(lines):
                cand = lines[i].lstrip("\t") if strip_tabs else lines[i]
                i += 1
                if cand.strip() == delim:
                    break
        parts = buf.strip().split(None, 1)
        if parts:
            insts.append((parts[0].upper(), parts[1] if len(parts) > 1 else ""))
    return insts


root = Path(sys.argv[1])
dockerfile = read_regular_text(root / "dockers/hermes.Dockerfile")
lines = dockerfile.splitlines()

# 1. Leading # syntax=...@sha256:<64-hex> parser directive before first instruction
syntax_re = re.compile(r"^#\s*syntax=\S+@sha256:[0-9a-f]{64}$")
syntax_ok = False
for line in lines:
    s = line.strip()
    if not s:
        continue
    if s.startswith("#"):
        if syntax_re.match(s):
            syntax_ok = True
            break
    else:
        break
if not syntax_ok:
    raise AssertionError("missing pinned # syntax=...@sha256:<64-hex> directive")

insts = parse_dockerfile_instructions(dockerfile)
digest_re = re.compile(r"^\S+@sha256:[0-9a-f]{64}$")
secret_var_re = re.compile(
    r"(password|passwd|secret|token|api_?key|private_?key|access_?key|credential)",
    re.IGNORECASE,
)

from_count = 0
stage_users = []
stage_entrypoints = []
stage_cmds = []
stage_healthchecks = []

for kw, rest in insts:
    if kw == "FROM":
        from_count += 1
        stage_users = []
        stage_entrypoints = []
        stage_cmds = []
        stage_healthchecks = []
        tokens = rest.split()
        while tokens and tokens[0].startswith("--"):
            tokens.pop(0)
        if not tokens or not digest_re.match(tokens[0]):
            raise AssertionError(f"FROM image not pinned to @sha256:<64-hex>: {rest!r}")
    elif kw == "ADD":
        raise AssertionError(f"forbidden ADD instruction: {rest!r}")
    elif kw == "USER":
        stage_users.append(rest.strip())
    elif kw == "ENTRYPOINT":
        arr = json.loads(rest.strip())
        if not (isinstance(arr, list) and arr and all(isinstance(x, str) and x for x in arr)):
            raise AssertionError(f"ENTRYPOINT must be a non-empty JSON string array: {rest!r}")
        stage_entrypoints.append(arr)
    elif kw == "CMD":
        arr = json.loads(rest.strip())
        if not (isinstance(arr, list) and arr and all(isinstance(x, str) and x for x in arr)):
            raise AssertionError(f"CMD must be a non-empty JSON string array: {rest!r}")
        stage_cmds.append(arr)
    elif kw == "HEALTHCHECK":
        if rest.strip().upper() != "NONE":
            stage_healthchecks.append(rest.strip())
    elif kw in ("ARG", "ENV"):
        tokens = shlex.split(rest)
        if kw == "ARG":
            var_names = [t.split("=", 1)[0] for t in tokens if t]
        else:
            if tokens and "=" in tokens[0]:
                var_names = [t.split("=", 1)[0] for t in tokens if "=" in t]
            else:
                var_names = [tokens[0]] if tokens else []
        bad_vars = [v for v in var_names if secret_var_re.search(v)]
        if bad_vars:
            raise AssertionError(f"secret-like {kw} variable name(s): {bad_vars}")

if from_count == 0:
    raise AssertionError("no FROM instruction found")
if not stage_users or stage_users[-1] != "1000:1000" or not re.match(r"^[1-9][0-9]*:[1-9][0-9]*$", stage_users[-1]):
    raise AssertionError(f"final USER must be numeric non-root 1000:1000 (got {stage_users[-1] if stage_users else None!r})")
if not stage_entrypoints:
    raise AssertionError("final stage missing JSON array ENTRYPOINT")
if not stage_cmds:
    raise AssertionError("final stage missing JSON array CMD")
if not stage_healthchecks:
    raise AssertionError("final stage missing HEALTHCHECK instruction")
PY
)"; then
    check "Dockerfile static lint (syntax/FROM digests, no ADD, non-root USER, exec ENTRYPOINT/CMD, HEALTHCHECK, no secret ARG/ENV)" "OK"
else
    check "Dockerfile static lint (syntax/FROM digests, no ADD, non-root USER, exec ENTRYPOINT/CMD, HEALTHCHECK, no secret ARG/ENV)" "FAILED (${df_err:-see error})"
fi

if ct_err="$(python3 -I -B - "$ROOT" <<'PY' 2>&1
import errno
import os
import re
import stat
import sys
from pathlib import Path

MAX_BYTES = 1024 * 1024


def read_regular_text(path):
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
launcher = read_regular_text(root / "agent/scripts/bot/hermes-container.sh")
active = "\n".join(
    line for line in launcher.splitlines() if not line.lstrip().startswith("#")
)

required = (
    "--cap-drop ALL",
    "--security-opt no-new-privileges",
    "--read-only",
    "--ipc private",
    "--cgroupns private",
    "--pids-limit 256",
    "--pull never",
    "--network none",
    "enable_icc=false",
    "gateway_mode_ipv4=nat",
    "bind-recursive=disabled",
    "SOURCE_DATE_EPOCH=0",
)
missing = [flag for flag in required if flag not in active]
if missing:
    raise AssertionError(f"missing required container flag(s): {missing}")

forbidden = (
    ("--privileged", re.compile(r"(?:^|\s)--privileged(?:\s|$|=)")),
    ("--pid=host", re.compile(r"(?:^|\s)--pid(?:=|\s+)host(?:\s|$)")),
    ("--network=host", re.compile(r"(?:^|\s)--network(?:=|\s+)host(?:\s|$)")),
    ("--net=host", re.compile(r"(?:^|\s)--net(?:=|\s+)host(?:\s|$)")),
    (
        "docker.sock bind mount",
        re.compile(
            r"(?:(?:-v|--volume)(?:=|\s+)\S*docker\.sock|--mount(?:=|\s+)[^\n]*docker\.sock|source=\S*docker\.sock)"
        ),
    ),
)
found = [name for name, pat in forbidden if pat.search(active)]
if found:
    raise AssertionError(f"forbidden container flag(s) present: {found}")
PY
)"; then
    check "hermes-container.sh security flag invariants" "OK"
else
    check "hermes-container.sh security flag invariants" "FAILED (${ct_err:-see error})"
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
