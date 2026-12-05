#!/usr/bin/env bash
# Hermes Agent + Oh My Hermes (OMH) Harness Validation
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -P "$SCRIPT_DIR/../../.." && pwd)"
# shellcheck source=../../../agent/scripts/harness-check-lib.sh
source "$ROOT/agent/scripts/harness-check-lib.sh"

echo "=== Hermes Agent + Oh My Hermes (OMH) Harness Validation ==="
echo

PROFILES=(chief researcher swe perf sec-reviewer ops)
py_out="$(python3 - "$SCRIPT_DIR" "${PROFILES[@]}" <<'PY'
import json
import sys
from pathlib import Path

try:
    import yaml
except ImportError:
    yaml = None

root = Path(sys.argv[1])
profiles = sys.argv[2:]


def emit(sec, status, desc):
    print(f"{sec}|{status}|{desc}")


def check_soul(path):
    if not path.is_file():
        return False
    txt = path.read_text(encoding="utf-8")
    return (
        "Test · verified" in txt
        and "agent/security-rules.json" in txt
        and "agent/write-scope-rules.json" in txt
    )


base_cfg = None
try:
    assert yaml is not None
    with open(root / "config.yaml", encoding="utf-8") as fp:
        data = yaml.safe_load(fp)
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
    with open(root / "omh" / "category-maestro.json", encoding="utf-8") as fp:
        d = json.load(fp)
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
    with open(root / "model-routing.json", encoding="utf-8") as fp:
        json.load(fp)
    emit("base", "OK", "model-routing.json valid JSON")
except Exception:
    emit("base", "INVALID", "model-routing.json valid JSON")

profile_cfgs = {}
for prof in profiles:
    pdir = root / "profiles" / prof
    try:
        assert yaml is not None
        with open(pdir / "profile.yaml", encoding="utf-8") as fp:
            pdata = yaml.safe_load(fp)
        assert isinstance(pdata, dict) and pdata.get("name") == prof
        emit("prof", "OK", f"profile[{prof}]: profile.yaml valid YAML")
    except Exception:
        emit("prof", "INVALID", f"profile[{prof}]: profile.yaml valid YAML")

    pcfg = None
    try:
        assert yaml is not None
        with open(pdir / "config.yaml", encoding="utf-8") as fp:
            cdata = yaml.safe_load(fp)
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
)"

echo "[ Base Configuration Files ]"
while IFS='|' read -r sec status desc; do
    if [[ "$sec" == "base" ]]; then
        check "$desc" "$status"
    fi
done <<< "$py_out"

if python3 "$ROOT/agent/scripts/resolve-model-tier.py" --check hermes > /dev/null 2>&1; then
    check "resolve-model-tier.py --check hermes" "OK"
else
    check "resolve-model-tier.py --check hermes" "FAILED"
fi

echo
echo "[ 6 Bot Profiles & OMH Store Isolation ]"
while IFS='|' read -r sec status desc; do
    if [[ "$sec" == "prof" ]]; then
        check "$desc" "$status"
    fi
done <<< "$py_out"

echo
echo "[ Nov 2026 Model Alignment (No Retired Models) ]"
if python3 -c '
import re, sys
from pathlib import Path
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
    txt = f.read_text(encoding="utf-8")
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
if [[ -f "$SERVICE_FILE" ]] && python3 -c '
import configparser, sys
cp = configparser.ConfigParser(interpolation=None)
cp.read(sys.argv[1], encoding="utf-8")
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
if [[ -x "$CRON_INSTALL" ]] && [[ -f "$ROOT/agent/harnesses/hermes/cron/jobs.json" ]] \
    && HERMES_HOME="$(mktemp -u)" bash "$CRON_INSTALL" --dry-run >/dev/null 2>&1; then
    check "cron/jobs.json valid + installer dry-run (make hermes/cron/install registers it)" "OK"
else
    check "cron/jobs.json valid + installer dry-run" "INVALID (see agent/scripts/bot/hermes-cron-install.sh --dry-run)"
fi

echo
echo "[ Dedicated Hermes container (static; no Docker or Landlock needed) ]"
if python3 -c '
import re, subprocess, sys
from pathlib import Path
root = Path(sys.argv[1])
launcher_path = root / "agent/scripts/bot/hermes-container.sh"
launcher = launcher_path.read_text(encoding="utf-8")
entry = (root / "agent/scripts/bot/hermes-container-entrypoint.py").read_text(encoding="utf-8")
dockerfile = (root / "dockers/hermes.Dockerfile").read_text(encoding="utf-8")
install = (root / "Makefile.d/install.mk").read_text(encoding="utf-8")
subprocess.run(["bash", "-n", str(launcher_path)], check=True)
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
if python3 -c '
import sys
from pathlib import Path
root = Path(sys.argv[1])
service = Path(sys.argv[2])
files = [f for f in root.rglob("*") if f.is_file()] + [service]
bad = []
for f in files:
    for idx, line in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
        if line.endswith((" ", "\t")):
            bad.append(f"{f}:{idx}")
assert not bad, f"trailing whitespace: {bad}"
' "$SCRIPT_DIR" "$SERVICE_FILE" 2>/dev/null; then
    check "zero trailing whitespace in Hermes & systemd files" "OK"
else
    check "zero trailing whitespace in Hermes & systemd files" "TRAILING WHITESPACE FOUND"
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
