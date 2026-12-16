#!/usr/bin/env bash
# Test suite for SSoT model catalog updater (fetch, Pareto optimize, cross-family guard, sync, rollback, Bun loader)
set -euo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
UPDATER="$ROOT/agent/scripts/update-model-catalog.py"

umask 077
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT INT TERM

fail=0
check() {
    local desc="$1" ok="$2"
    if [ "$ok" -eq 1 ]; then
        echo "PASS: $desc"
    else
        echo "FAIL: $desc" >&2
        fail=$((fail + 1))
    fi
}

echo "=== Model Catalog Updater Verification ==="

# 1. Live repo SSoT check
python3 -I "$UPDATER" --check
check "live repo --check passes" 1

# 2. Isolated copy for fixture-driven --fetch + --optimize + --sync.
# The fixture "better" models must out-score the incumbents by more than the hysteresis margin for ANY
# pricing/context the daily live feed may have written into catalog.json (not just the committed values).
TMP_REPO="$WORK/repo"
mkdir -p "$TMP_REPO/agent/models" "$TMP_REPO/agent/scripts" \
    "$TMP_REPO/agent/harnesses/pi" "$TMP_REPO/agent/harnesses/claude" \
    "$TMP_REPO/agent/harnesses/agy" "$TMP_REPO/agent/harnesses/hermes"

cp "$ROOT/agent/models/catalog.json" "$TMP_REPO/agent/models/catalog.json"
cp "$ROOT/agent/models/schema.json" "$TMP_REPO/agent/models/schema.json"
cp "$ROOT/agent/scripts/update-model-catalog.py" "$TMP_REPO/agent/scripts/update-model-catalog.py"
cp "$ROOT/agent/scripts/resolve-model-tier.py" "$TMP_REPO/agent/scripts/resolve-model-tier.py"
for h in pi claude agy hermes; do
    cp "$ROOT/agent/harnesses/$h/model-routing.json" "$TMP_REPO/agent/harnesses/$h/model-routing.json"
done
cp "$ROOT/agent/harnesses/pi/settings.json" "$TMP_REPO/agent/harnesses/pi/settings.json"
cp "$ROOT/agent/harnesses/pi/models.json" "$TMP_REPO/agent/harnesses/pi/models.json"
cp "$ROOT/agent/harnesses/pi/sol-pi.json" "$TMP_REPO/agent/harnesses/pi/sol-pi.json"

FIXTURE_LITELLM="$WORK/litellm.json"
FIXTURE_OR="$WORK/openrouter.json"
FIXTURE_OG="$WORK/opencode_go.json"
FIXTURE_OL="$WORK/ollama.json"
FIXTURE_AG="$WORK/antigravity.json"

cat > "$FIXTURE_LITELLM" <<'JSON'
{
  "openai/gpt-6.5-astra": {
    "input_cost_per_token": 1.0e-7,
    "output_cost_per_token": 4.0e-7,
    "max_input_tokens": 1048576,
    "max_output_tokens": 65536,
    "supports_reasoning": true,
    "eligible_tiers": ["XHigh", "Max"],
    "scores": {"coding": 100.0, "reasoning": 100.0, "speed": 90.0}
  },
  "openai/sora-2-pro": {
    "mode": "video_generation",
    "input_cost_per_token": 0.0,
    "output_cost_per_token": 0.0
  },
  "openai/gpt-unscored-9": {
    "mode": "chat",
    "input_cost_per_token": 1.0e-7,
    "output_cost_per_token": 1.0e-7,
    "max_input_tokens": 1048576
  },
  "anthropic/claude-opus-5-9": {
    "input_cost_per_token": 1.0e-6,
    "output_cost_per_token": 4.0e-6,
    "max_input_tokens": 1000000,
    "max_output_tokens": 65536,
    "supports_reasoning": true,
    "eligible_tiers": ["XHigh"],
    "scores": {"coding": 100.0, "reasoning": 100.0, "speed": 99.0}
  }
}
JSON

echo '{"data": []}' > "$FIXTURE_OR"
cat > "$FIXTURE_OG" <<'JSON'
{
  "data": [
    {
      "id": "deepseek-v4.5-flash",
      "name": "DeepSeek V4.5 Flash (OpenCode Go)",
      "contextWindow": 262144,
      "maxTokens": 32768,
      "reasoning": true,
      "eligible_tiers": ["Low"],
      "scores": {"coding": 92.0, "reasoning": 89.0, "speed": 98.0}
    }
  ]
}
JSON
echo '{"models": []}' > "$FIXTURE_OL"
echo '{"version": 1, "models": []}' > "$FIXTURE_AG"

MODEL_CATALOG_LITELLM_FIXTURE="$FIXTURE_LITELLM" \
MODEL_CATALOG_OPENROUTER_FIXTURE="$FIXTURE_OR" \
MODEL_CATALOG_OPENCODE_GO_FIXTURE="$FIXTURE_OG" \
MODEL_CATALOG_OLLAMA_FIXTURE="$FIXTURE_OL" \
MODEL_CATALOG_ANTIGRAVITY_FIXTURE="$FIXTURE_AG" \
python3 -I "$TMP_REPO/agent/scripts/update-model-catalog.py" --fetch --optimize --report

python3 -I "$TMP_REPO/agent/scripts/update-model-catalog.py" --check
check "fixture update + sync passes --check" 1

python3 -I - "$TMP_REPO" <<'PY'
import json, sys
from pathlib import Path

r = Path(sys.argv[1])
pi = json.loads((r / "agent/harnesses/pi/model-routing.json").read_text())
hermes = json.loads((r / "agent/harnesses/hermes/model-routing.json").read_text())
sol = json.loads((r / "agent/harnesses/pi/sol-pi.json").read_text())
settings = json.loads((r / "agent/harnesses/pi/settings.json").read_text())
mods = json.loads((r / "agent/harnesses/pi/models.json").read_text())
cat = json.loads((r / "agent/models/catalog.json").read_text())

assert pi["tiers"]["Low"]["model"] == "opencode-go/deepseek-v4.5-flash", pi["tiers"]["Low"]
assert hermes["tiers"]["Low"]["model"] == "opencode-go/deepseek-v4.5-flash", hermes["tiers"]["Low"]
# Cross-family guard: anthropic/claude-opus-5-9 must NOT hijack XHigh while High is anthropic
assert pi["tiers"]["XHigh"]["model"] == "openai/gpt-6.5-astra", pi["tiers"]["XHigh"]
assert hermes["tiers"]["XHigh"]["model"] == "openai/gpt-6.5-astra", hermes["tiers"]["XHigh"]
# Downstream Pi files must reflect the upgrade
assert sol["evidencePreservingReducerModel"] == "deepseek-v4.5-flash", sol
assert settings["defaultProvider"] == "anthropic" and settings["defaultModel"] == "claude-opus-5-5", settings
assert "npm:@estebanforge/pi-antigravity-bridge@1.16.0" in settings["packages"], settings
assert cat["pi_config"]["modelRoles"]["fast"].startswith("opencode-go/deepseek-v4.5-flash:"), cat["pi_config"]["modelRoles"]
assert cat["pi_config"]["modelRoles"]["review"].startswith("openai/gpt-6.5-astra:"), cat["pi_config"]["modelRoles"]
assert any(m["id"] == "deepseek-v4.5-flash" for m in mods["providers"]["opencode-go"]["models"]), mods

# Feed ingestion guards: no non-chat models, heuristic-only candidates stay out of every tier pool,
# and feed-discovered models are never granted the closed Antigravity (agy) harness.
assert "openai/sora-2-pro" not in cat["models"], "non-chat LiteLLM model was ingested"
un = cat["models"]["openai/gpt-unscored-9"]
assert un["eligible_tiers"] == [] and un["status"] == "candidate", un
for key in ("openai/gpt-6.5-astra", "anthropic/claude-opus-5-9", "openai/gpt-unscored-9"):
    assert "agy" not in cat["models"][key]["harness_support"], key
agy = json.loads((r / "agent/harnesses/agy/model-routing.json").read_text())
assert "sora" not in json.dumps(agy), "sora leaked into agy routing"
PY
check "Pareto optimization promotes better models & preserves cross-family XHigh + syncs all Pi configs" 1

# 2b. Availability guard: a model the harness cannot host must fail validation
python3 -I - "$TMP_REPO" <<'PY'
import importlib.util, json, sys
from pathlib import Path

r = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("upd", r / "agent/scripts/update-model-catalog.py")
upd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upd)

cat = json.loads((r / "agent/models/catalog.json").read_text())
assert upd.validate_harness_models(cat) == [], upd.validate_harness_models(cat)
bad = json.loads(json.dumps(cat))
bad["harnesses"]["agy"]["tiers"]["Low"]["model"] = "sora-2-pro"
bad["harnesses"]["agy"]["tiers"]["High"]["fallbacks"][0]["model"] = "claude-haiku-5-5"
bad["models"]["openai/gpt-6.2-astra"]["harness_support"].append("agy")
errs = "\n".join(upd.validate_harness_models(bad))
assert "sora-2-pro" in errs and "claude-haiku-5-5" in errs and "gpt-6.2-astra" in errs, errs
PY
check "validate_harness_models rejects models a harness cannot host (agy: sora/haiku/openai)" 1

# 2c. agy allowlist subset validation (deterministic offline fixture + opt-in live CLI)
python3 -I - "$ROOT" <<'PY'
import json, re, sys
from pathlib import Path

cat = json.loads((Path(sys.argv[1]) / "agent/models/catalog.json").read_text())
allowlist = set(cat["harness_model_allowlist"]["agy"])

def missing_models(listing: str) -> list[str]:
    live = {
        re.sub(r"-(low|medium|high|xhigh)$", "", line.split()[0])
        for line in listing.splitlines()
        if line.strip() and "\t" in line
    }
    return sorted(allowlist - live)

matching = "\n".join(f"{m}-high\t{m}" for m in sorted(allowlist))
assert missing_models(matching) == [], missing_models(matching)
drifting = "\n".join(f"{m}-high\t{m}" for m in sorted(allowlist)[:-1])
assert len(missing_models(drifting)) == 1
PY
check "agy allowlist subset validator matches complete list and catches drift offline" 1

if [ "${MODEL_CATALOG_LIVE_AGY:-0}" = "1" ] && command -v agy &>/dev/null; then
    if AGY_LIST="$(timeout 30 agy models 2>/dev/null)" && [ -n "$AGY_LIST" ]; then
        python3 -I - "$ROOT" "$AGY_LIST" <<'PY'
import json, re, sys
from pathlib import Path

cat = json.loads((Path(sys.argv[1]) / "agent/models/catalog.json").read_text())
live = {re.sub(r"-(low|medium|high|xhigh)$", "", l.split()[0]) for l in sys.argv[2].splitlines() if l.strip() and "\t" in l}
missing = sorted(set(cat["harness_model_allowlist"]["agy"]) - live)
assert not missing, f"harness_model_allowlist.agy not offered by `agy models`: {missing}"
PY
        check "harness_model_allowlist.agy is a subset of live \`agy models\`" 1
    else
        echo "SKIP: agy models unavailable"
    fi
else
    echo "SKIP: live agy models check disabled (set MODEL_CATALOG_LIVE_AGY=1 to verify against live CLI)"
fi

# 3. Rollback atomicity test: invalid output injected -> apply_with_rollback restores everything
python3 -I - "$TMP_REPO" <<'PY'
import importlib.util, json, os, sys
from pathlib import Path
from unittest import mock

r = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("upd", r / "agent/scripts/update-model-catalog.py")
upd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upd)

cat_path = r / "agent/models/catalog.json"
orig_cat = cat_path.read_text()
orig_pi = (r / "agent/harnesses/pi/model-routing.json").read_text()

broken = json.loads(orig_cat)
broken["harnesses"]["pi"]["tiers"]["Low"]["effort"] = "invalid-effort"
outs = upd.build_derived_outputs(r, broken)
ok, msg = upd.apply_with_rollback(r, cat_path, json.dumps(broken, indent=2) + "\n", outs)
assert not ok, "Expected validation failure to trigger rollback"
assert cat_path.read_text() == orig_cat, "catalog.json was not rolled back!"
assert (r / "agent/harnesses/pi/model-routing.json").read_text() == orig_pi, "pi/model-routing.json was not rolled back!"

# Fail-closed schema.json validation rejects additionalProperties / invalid bounds before commit
bad_routing = json.loads(orig_pi)
bad_routing["unexpectedKey"] = True
schema = json.loads((r / "agent/models/schema.json").read_text())
schema_errs = upd.validate_routing_against_schema(bad_routing, schema, "harnesses.pi")
assert any("unexpectedKey" in e for e in schema_errs), schema_errs

# Atomic write failure cleans up .tmp files in target directories
with mock.patch.object(os, "replace", side_effect=OSError("disk replace failure")):
    ok2, msg2 = upd.apply_with_rollback(r, cat_path, orig_cat, upd.build_derived_outputs(r, json.loads(orig_cat)))
    assert not ok2 and "disk replace failure" in msg2
assert list(cat_path.parent.glob("*.tmp")) == [], list(cat_path.parent.glob("*.tmp"))
assert list((r / "agent/harnesses/pi").glob("*.tmp")) == []
PY
check "Rollback atomicity, fail-closed schema.json gate, and atomic .tmp cleanup" 1

# 3b. sol-pi.json upstream shape + pi namespace survive render; settings.json preserves packages/tools
python3 -I -B - "$TMP_REPO" <<'PYEOF'
import importlib.util, json, sys
from pathlib import Path

r = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("upd", r / "agent/scripts/update-model-catalog.py")
upd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upd)

catalog = json.loads((r / "agent/models/catalog.json").read_text())
orig = json.loads((r / "agent/harnesses/pi/sol-pi.json").read_text())
bool_keys = [k for k, v in orig.items() if isinstance(v, bool)]
assert bool_keys, "fixture sol-pi.json must carry top-level mechanism booleans"
assert orig.get("version") == 1, "fixture sol-pi.json must be upstream-shaped (version: 1)"
assert isinstance(orig.get("pi"), dict) and orig["pi"], "fixture sol-pi.json must carry the pi namespace"

out = json.loads(upd.render_sol_pi_json(json.dumps(orig), catalog))
for k in bool_keys + ["version", "pi", "cacheWriteReadRatio"]:
    assert out[k] == orig[k], f"render_sol_pi_json lost or changed {k}"
extra = dict(orig, pi=dict(orig["pi"], futureKnob={"enabled": True}))
out2 = json.loads(upd.render_sol_pi_json(json.dumps(extra), catalog))
assert out2["pi"]["futureKnob"] == {"enabled": True}, "unknown pi-namespace key dropped"

bare_settings = json.dumps({"enableAnalytics": False, "packages": ["npm:@estebanforge/pi-antigravity-bridge@1.16.0"]})
parsed_s = json.loads(upd.render_pi_settings_json(bare_settings, catalog))
assert parsed_s["defaultProvider"] == "anthropic"
assert parsed_s["defaultModel"] == "claude-opus-5-5"
assert parsed_s["packages"] == ["npm:@estebanforge/pi-antigravity-bridge@1.16.0"]
assert upd.render_pi_settings_json(upd.render_pi_settings_json(bare_settings, catalog), catalog) == upd.render_pi_settings_json(bare_settings, catalog)
PYEOF
check "sol-pi.json upstream shape + pi namespace preserved; Pi settings.json rendered idempotently" 1

# 3c. Decimal microdollar precision & models.dev opt-in fixture handling
FIXTURE_MODELS_DEV="$WORK/models_dev.json"
cat > "$FIXTURE_MODELS_DEV" <<'JSON'
{
  "anthropic": {
    "models": {
      "claude-sonnet-5-5": {
        "limit": {"context": 1000000, "output": 64000},
        "cost": {"input": 6.0, "output": 20.0, "cache_read": 0.6, "cache_write": 7.5}
      }
    }
  }
}
JSON

python3 -I - "$TMP_REPO" "$FIXTURE_LITELLM" "$FIXTURE_OR" "$FIXTURE_OG" "$FIXTURE_OL" "$FIXTURE_AG" "$FIXTURE_MODELS_DEV" <<'PY'
import copy, importlib.util, json, os, sys
from pathlib import Path
from unittest import mock

r = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("upd", r / "agent/scripts/update-model-catalog.py")
upd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upd)

# Decimal conversion avoids float multiplication drift
assert upd._price_per_token_to_per_1m(3e-7) == 0.3
assert upd._price_per_token_to_per_1m("1.1e-6") == 1.1
assert upd._price_per_token_to_per_1m("1.4e-8") == 0.014
assert upd._price_per_token_to_per_1m(True) is None
assert upd._price_per_token_to_per_1m(-0.1) is None

base_cat = json.loads((r / "agent/models/catalog.json").read_text())
base_env = {
    "MODEL_CATALOG_LITELLM_FIXTURE": sys.argv[2],
    "MODEL_CATALOG_OPENROUTER_FIXTURE": sys.argv[3],
    "MODEL_CATALOG_OPENCODE_GO_FIXTURE": sys.argv[4],
    "MODEL_CATALOG_OLLAMA_FIXTURE": sys.argv[5],
    "MODEL_CATALOG_ANTIGRAVITY_FIXTURE": sys.argv[6],
}

# Without models_dev_url or MODEL_CATALOG_MODELS_DEV_FIXTURE: models.dev is never queried
with mock.patch.dict(os.environ, base_env, clear=False):
    os.environ.pop("MODEL_CATALOG_MODELS_DEV_FIXTURE", None)
    cat_no_md = copy.deepcopy(base_cat)
    cat_no_md["update_sources"].pop("models_dev_url", None)
    notes_no_md = upd.fetch_and_merge(cat_no_md)
    assert not any(n.startswith("models.dev:") for n in notes_no_md), notes_no_md

# With MODEL_CATALOG_MODELS_DEV_FIXTURE: ingests context window & reports >20% price drift
with mock.patch.dict(os.environ, {**base_env, "MODEL_CATALOG_MODELS_DEV_FIXTURE": sys.argv[7]}, clear=False):
    cat_md = copy.deepcopy(base_cat)
    notes_md = upd.fetch_and_merge(cat_md)
    assert any(n.startswith("models.dev: fixture:") for n in notes_md), notes_md
    assert any("price-drift anthropic/claude-sonnet-5-5" in n for n in notes_md), notes_md
    assert cat_md["models"]["anthropic/claude-sonnet-5-5"]["context_window"] >= 1000000
PY
check "Decimal pricing precision & opt-in models.dev fixture handling" 1

# 3d. Retired/past-sunset rejection, lifecycle ingestion, and optimizer pruning
python3 -I - "$ROOT" "$TMP_REPO" "$WORK" <<'PY'
import copy, importlib.util, json, os, sys
from pathlib import Path
from unittest import mock

root = Path(sys.argv[1])
tmp_repo = Path(sys.argv[2])
work = Path(sys.argv[3])

spec = importlib.util.spec_from_file_location("upd", tmp_repo / "agent/scripts/update-model-catalog.py")
upd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upd)

base_cat = json.loads((root / "agent/models/catalog.json").read_text(encoding="utf-8"))

# Future sunset_at (2099-01-01) remains active and passes validation
cat_future = copy.deepcopy(base_cat)
cat_future["models"]["anthropic/claude-sonnet-5-5"]["sunset_at"] = "2099-01-01"
assert upd.validate_harness_models(cat_future) == [], upd.validate_harness_models(cat_future)

# Retired/deprecated/past-sunset models in primary, fallback, sub_route, and modelRoles must fail validation
cat_bad = copy.deepcopy(base_cat)
cat_bad["models"]["openai/gpt-6.2-astra"]["status"] = "retired"
cat_bad["models"]["openai/gpt-6.2-sol"]["status"] = "deprecated"
cat_bad["models"]["antigravity-cli/gemini-4-hydrogen"]["sunset_at"] = "2020-01-01"
cat_bad["models"]["typesafe/jev"]["expiration_date"] = "2020-02-02"
cat_bad["models"]["opencode-go/qwen4-max"]["deprecation_date"] = "2020-03-03"
errs = upd.validate_harness_models(cat_bad)
assert any("harnesses.pi.XHigh" in e and "openai/gpt-6.2-astra" in e for e in errs), errs
assert any("fallback" in e and "openai/gpt-6.2-sol" in e for e in errs), errs
assert any("sub_route.web_research" in e and "antigravity-cli/gemini-4-hydrogen" in e for e in errs), errs
assert any("pi_config.modelRoles.judge" in e and "typesafe/jev" in e for e in errs), errs
assert any("opencode-go/qwen4-max" in e for e in errs), errs

# fetch_and_merge ingests lifecycle dates/statuses and skips past-sunset LiteLLM candidates & fallback_generalizations
life_dir = work / "lifecycle"
life_dir.mkdir(parents=True, exist_ok=True)
f_litellm = life_dir / "litellm.json"
f_or = life_dir / "openrouter.json"
f_og = life_dir / "opencode_go.json"
f_ol = life_dir / "ollama.json"
f_ag = life_dir / "antigravity.json"
f_md = life_dir / "models_dev.json"

f_litellm.write_text(json.dumps({
    "fallback_generalizations": {"chat": ["openai/gpt-6.2-astra"]},
    "anthropic/claude-retired-past": {
        "mode": "chat",
        "input_cost_per_token": 1.0e-6,
        "output_cost_per_token": 2.0e-6,
        "max_input_tokens": 200000,
        "deprecation_date": "2020-01-01",
    },
    "anthropic/claude-haiku-5-5": {
        "deprecation_date": "2020-06-01",
        "successor_model": "anthropic/claude-haiku-6-0",
    },
}), encoding="utf-8")
f_or.write_text(json.dumps({
    "data": [
        {"id": "openai/gpt-6.2-sol", "expiration_date": "2020-07-01"},
    ],
}), encoding="utf-8")
f_og.write_text('{"data": []}\n', encoding="utf-8")
f_ol.write_text('{"models": []}\n', encoding="utf-8")
f_ag.write_text('{"version": 1, "models": []}\n', encoding="utf-8")
f_md.write_text(json.dumps({
    "anthropic": {
        "models": {
            "claude-sonnet-5-5": {
                "sunset_at": "2099-01-01",
            },
        },
    },
}), encoding="utf-8")

cat_life = copy.deepcopy(base_cat)
cat_life["update_sources"]["cache_dir"] = str(life_dir / "cache")
env_life = {
    "MODEL_CATALOG_LITELLM_FIXTURE": str(f_litellm),
    "MODEL_CATALOG_OPENROUTER_FIXTURE": str(f_or),
    "MODEL_CATALOG_OPENCODE_GO_FIXTURE": str(f_og),
    "MODEL_CATALOG_OLLAMA_FIXTURE": str(f_ol),
    "MODEL_CATALOG_ANTIGRAVITY_FIXTURE": str(f_ag),
    "MODEL_CATALOG_MODELS_DEV_FIXTURE": str(f_md),
}
with mock.patch.dict(os.environ, env_life, clear=False):
    os.environ.pop("MODEL_CATALOG_OFFLINE", None)
    upd.fetch_and_merge(cat_life)

assert "fallback_generalizations" not in cat_life["models"]
assert "anthropic/claude-retired-past" not in cat_life["models"]
assert cat_life["models"]["anthropic/claude-haiku-5-5"].get("deprecation_date") == "2020-06-01", cat_life["models"]["anthropic/claude-haiku-5-5"]
assert cat_life["models"]["anthropic/claude-haiku-5-5"].get("status") in ("deprecated", "retired"), cat_life["models"]["anthropic/claude-haiku-5-5"]
assert cat_life["models"]["openai/gpt-6.2-sol"].get("expiration_date") == "2020-07-01", cat_life["models"]["openai/gpt-6.2-sol"]
assert cat_life["models"]["openai/gpt-6.2-sol"].get("status") in ("deprecated", "retired"), cat_life["models"]["openai/gpt-6.2-sol"]
assert cat_life["models"]["anthropic/claude-sonnet-5-5"].get("sunset_at") == "2099-01-01", cat_life["models"]["anthropic/claude-sonnet-5-5"]
assert cat_life["models"]["anthropic/claude-sonnet-5-5"].get("status") == "active", cat_life["models"]["anthropic/claude-sonnet-5-5"]

# optimize_catalog switches off retired primary without demoting it into fallbacks[0] and prunes retired fallbacks
cat_opt = copy.deepcopy(base_cat)
cat_opt["models"]["opencode-go/deepseek-v4.1-flash"]["status"] = "retired"
cat_opt["models"]["ollama/gpt-oss-20b"]["sunset_at"] = "2020-01-01"
cat_opt["models"]["openai/gpt-6.2-sol"]["status"] = "deprecated"
upd.optimize_catalog(cat_opt)

pi_low = cat_opt["harnesses"]["pi"]["tiers"]["Low"]
assert pi_low["model"] != "opencode-go/deepseek-v4.1-flash", pi_low
low_fbs = [fb.get("model") for fb in pi_low.get("fallbacks") or []]
assert "opencode-go/deepseek-v4.1-flash" not in low_fbs, low_fbs
assert "ollama/gpt-oss-20b" not in low_fbs, low_fbs
high_fbs = [fb.get("model") for fb in cat_opt["harnesses"]["pi"]["tiers"]["High"].get("fallbacks") or []]
assert "openai/gpt-6.2-sol" not in high_fbs, high_fbs
PY
check "Retired/past-sunset rejection, lifecycle ingestion, and optimizer pruning" 1

# 3e. Strict JSON negative-GWT: NaN, Infinity, -Infinity, duplicate keys, lone UTF-16 surrogates
python3 -I - "$TMP_REPO" <<'PY'
import importlib.util, sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("upd", Path(sys.argv[1]) / "agent/scripts/update-model-catalog.py")
upd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upd)

bad_payloads = [
    '{"a": NaN}',
    '{"a": Infinity}',
    '{"a": -Infinity}',
    '{"a": 1, "a": 2}',
    '{"a": "\\uD800"}',
    '{"\\uD800": "v"}',
    '{"a": "\\uDFFF"}',
]
for raw in bad_payloads:
    try:
        upd._strict_json_loads(raw)
        raise AssertionError(f"expected ValueError for {raw!r}")
    except ValueError:
        pass

assert upd._strict_json_loads('{"ok": true, "pair": "\\uD83D\\uDE00"}')["ok"] is True
PY
check "_strict_json_loads rejects NaN/Infinity/-Infinity/duplicate keys/lone UTF-16 surrogates" 1

# 3f. by_tail non-shadowing, cross-vendor guard, context_window ratchet guard, and truncated live feed guard
python3 -I - "$ROOT" "$TMP_REPO" "$WORK" <<'PY'
import copy, importlib.util, io, json, os, socket, sys, urllib.request
from pathlib import Path
from unittest import mock

root = Path(sys.argv[1])
tmp_repo = Path(sys.argv[2])
work = Path(sys.argv[3])

spec = importlib.util.spec_from_file_location("upd", tmp_repo / "agent/scripts/update-model-catalog.py")
upd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upd)

base_cat = json.loads((root / "agent/models/catalog.json").read_text(encoding="utf-8"))
gdir = work / "feed_guards"
gdir.mkdir(parents=True, exist_ok=True)
empty_litellm = gdir / "empty_litellm.json"
empty_og = gdir / "empty_og.json"
empty_ol = gdir / "empty_ol.json"
empty_ag = gdir / "empty_ag.json"
empty_litellm.write_text("{}\n", encoding="utf-8")
empty_og.write_text('{"data": []}\n', encoding="utf-8")
empty_ol.write_text('{"models": []}\n', encoding="utf-8")
empty_ag.write_text('{"version": 1, "models": []}\n', encoding="utf-8")

# 1. OpenRouter by_tail hits direct/host entries (never shadowed by opencode-go/* or antigravity-cli/*)
or_collision = gdir / "or_collision.json"
or_collision.write_text(json.dumps({
    "data": [
        {"id": "anthropic/claude-haiku-5-5", "context_length": 1500000},
        {"id": "anthropic/claude-sonnet-5-5", "context_length": 1600000},
        {"id": "google/gemini-4-argon", "context_length": 1700000},
    ],
}), encoding="utf-8")

cat_or = copy.deepcopy(base_cat)
cat_or["update_sources"]["cache_dir"] = str(gdir / "cache_or")
cat_or["update_sources"].pop("models_dev_url", None)
with mock.patch.dict(os.environ, {
    "MODEL_CATALOG_LITELLM_FIXTURE": str(empty_litellm),
    "MODEL_CATALOG_OPENROUTER_FIXTURE": str(or_collision),
    "MODEL_CATALOG_OPENCODE_GO_FIXTURE": str(empty_og),
    "MODEL_CATALOG_OLLAMA_FIXTURE": str(empty_ol),
    "MODEL_CATALOG_ANTIGRAVITY_FIXTURE": str(empty_ag),
}, clear=False):
    os.environ.pop("MODEL_CATALOG_OFFLINE", None)
    os.environ.pop("MODEL_CATALOG_MODELS_DEV_FIXTURE", None)
    upd.fetch_and_merge(cat_or)

assert cat_or["models"]["anthropic/claude-haiku-5-5"]["context_window"] == 1500000
assert cat_or["models"]["opencode-go/claude-haiku-5-5"]["context_window"] == base_cat["models"]["opencode-go/claude-haiku-5-5"]["context_window"]
assert cat_or["models"]["anthropic/claude-sonnet-5-5"]["context_window"] == 1600000
assert cat_or["models"]["antigravity-cli/claude-sonnet-5-5"]["context_window"] == base_cat["models"]["antigravity-cli/claude-sonnet-5-5"]["context_window"]
assert cat_or["models"]["antigravity-cli/gemini-4-argon"]["context_window"] == 1700000
assert cat_or["models"]["opencode-go/gemini-4-argon"]["context_window"] == base_cat["models"]["opencode-go/gemini-4-argon"]["context_window"]

# 2. Cross-vendor google/claude-sonnet-5-5 must not mutate anthropic/claude-sonnet-5-5
or_xvendor = gdir / "or_xvendor.json"
or_xvendor.write_text(json.dumps({
    "data": [
        {
            "id": "google/claude-sonnet-5-5",
            "context_length": 1800000,
            "pricing": {"prompt": "9e-6", "completion": "3e-5"},
        },
    ],
}), encoding="utf-8")

cat_xv = copy.deepcopy(base_cat)
cat_xv["update_sources"]["cache_dir"] = str(gdir / "cache_xv")
cat_xv["update_sources"].pop("models_dev_url", None)
with mock.patch.dict(os.environ, {
    "MODEL_CATALOG_LITELLM_FIXTURE": str(empty_litellm),
    "MODEL_CATALOG_OPENROUTER_FIXTURE": str(or_xvendor),
    "MODEL_CATALOG_OPENCODE_GO_FIXTURE": str(empty_og),
    "MODEL_CATALOG_OLLAMA_FIXTURE": str(empty_ol),
    "MODEL_CATALOG_ANTIGRAVITY_FIXTURE": str(empty_ag),
}, clear=False):
    os.environ.pop("MODEL_CATALOG_OFFLINE", None)
    os.environ.pop("MODEL_CATALOG_MODELS_DEV_FIXTURE", None)
    upd.fetch_and_merge(cat_xv)

assert cat_xv["models"]["anthropic/claude-sonnet-5-5"] == base_cat["models"]["anthropic/claude-sonnet-5-5"]

# 3. Implausible context_window (999_999_999 / >10x jump) does not ratchet
v_abs, n_abs = upd._safe_merge_context_window(200000, 999_999_999)
assert v_abs == 200000 and n_abs is not None, (v_abs, n_abs)
v_jmp, n_jmp = upd._safe_merge_context_window(200000, 2_500_000)
assert v_jmp == 200000 and n_jmp is not None, (v_jmp, n_jmp)
v_ok, n_ok = upd._safe_merge_context_window(200000, 1_000_000)
assert v_ok == 1_000_000 and n_ok is None, (v_ok, n_ok)

ll_bad_ctx = gdir / "ll_bad_ctx.json"
ll_bad_ctx.write_text(json.dumps({
    "openai/gpt-6.2-sol": {"max_input_tokens": 999_999_999},
}), encoding="utf-8")
or_bad_ctx = gdir / "or_bad_ctx.json"
or_bad_ctx.write_text(json.dumps({
    "data": [{"id": "openai/gpt-6.2-astra", "context_length": 1_500_000}],
}), encoding="utf-8")

cat_ctx = copy.deepcopy(base_cat)
cat_ctx["update_sources"]["cache_dir"] = str(gdir / "cache_ctx")
cat_ctx["update_sources"].pop("models_dev_url", None)
cat_ctx["models"]["openai/gpt-6.2-sol"]["context_window"] = 100000
cat_ctx["models"]["openai/gpt-6.2-astra"]["context_window"] = 100000
with mock.patch.dict(os.environ, {
    "MODEL_CATALOG_LITELLM_FIXTURE": str(ll_bad_ctx),
    "MODEL_CATALOG_OPENROUTER_FIXTURE": str(or_bad_ctx),
    "MODEL_CATALOG_OPENCODE_GO_FIXTURE": str(empty_og),
    "MODEL_CATALOG_OLLAMA_FIXTURE": str(empty_ol),
    "MODEL_CATALOG_ANTIGRAVITY_FIXTURE": str(empty_ag),
}, clear=False):
    os.environ.pop("MODEL_CATALOG_OFFLINE", None)
    os.environ.pop("MODEL_CATALOG_MODELS_DEV_FIXTURE", None)
    notes_ctx = upd.fetch_and_merge(cat_ctx)

assert cat_ctx["models"]["openai/gpt-6.2-sol"]["context_window"] == 100000
assert cat_ctx["models"]["openai/gpt-6.2-astra"]["context_window"] == 100000
assert any("context-guard" in n for n in notes_ctx), notes_ctx

# 4. Truncated live feed (< min_entries) preserves existing cache byte-for-byte
assert upd._is_feed_truncated(5, min_count=20)[0] is True
assert upd._is_feed_truncated(25, min_count=20)[0] is False

trunc_cache = gdir / "trunc_cache"
trunc_cache.mkdir(parents=True, exist_ok=True)
ll_cache_path = trunc_cache / "litellm_prices.json"
or_cache_path = trunc_cache / "openrouter_models.json"
orig_ll_bytes = (json.dumps({f"openai/m-{i}": {"max_input_tokens": 128000} for i in range(25)}) + "\n").encode("utf-8")
orig_or_bytes = (json.dumps({"data": [{"id": f"openai/m-{i}"} for i in range(25)]}) + "\n").encode("utf-8")
ll_cache_path.write_bytes(orig_ll_bytes)
or_cache_path.write_bytes(orig_or_bytes)

class FakeResp(io.BytesIO):
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False

def fake_public_addrinfo(host, port, *args, **kwargs):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", int(port or 443)))]

def fake_truncated_urlopen(req, timeout=5.0):
    if "openrouter" in req.full_url:
        return FakeResp(b'{"data": [{"id": "openai/only-one"}]}')
    return FakeResp(b'{"openai/only-one": {"input_cost_per_token": 1e-6}}')

cat_trunc = copy.deepcopy(base_cat)
cat_trunc["update_sources"]["cache_dir"] = str(trunc_cache)
cat_trunc["update_sources"].pop("models_dev_url", None)
with mock.patch.dict(os.environ, {
    "MODEL_CATALOG_OPENCODE_GO_FIXTURE": str(empty_og),
    "MODEL_CATALOG_OLLAMA_FIXTURE": str(empty_ol),
    "MODEL_CATALOG_ANTIGRAVITY_FIXTURE": str(empty_ag),
}, clear=False), \
     mock.patch.object(socket, "getaddrinfo", side_effect=fake_public_addrinfo), \
     mock.patch.object(urllib.request, "urlopen", side_effect=fake_truncated_urlopen):
    for var in ("MODEL_CATALOG_LITELLM_FIXTURE", "MODEL_CATALOG_OPENROUTER_FIXTURE", "MODEL_CATALOG_OFFLINE", "MODEL_CATALOG_MODELS_DEV_FIXTURE"):
        os.environ.pop(var, None)
    notes_trunc = upd.fetch_and_merge(cat_trunc)

assert ll_cache_path.read_bytes() == orig_ll_bytes, "truncated LiteLLM payload overwrote existing cache"
assert or_cache_path.read_bytes() == orig_or_bytes, "truncated OpenRouter payload overwrote existing cache"
assert any(n.startswith("litellm: cache:") for n in notes_trunc), notes_trunc
assert any(n.startswith("openrouter: cache:") for n in notes_trunc), notes_trunc
PY
check "by_tail non-shadowing, cross-vendor isolation, context_window guard, and truncated live feed cache preservation" 1

# 3g. Atomic write fault injection: ENOSPC on os.fsync, EXDEV on os.replace, symlink target (ELOOP)
python3 -I - "$TMP_REPO" "$WORK" <<'PY'
import errno, importlib.util, os, sys
from pathlib import Path
from unittest import mock

spec = importlib.util.spec_from_file_location("upd", Path(sys.argv[1]) / "agent/scripts/update-model-catalog.py")
upd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upd)

fdir = Path(sys.argv[2]) / "atomic_faults"
fdir.mkdir(parents=True, exist_ok=True)
target = fdir / "catalog.json"
orig = '{"orig": 1}\n'
target.write_text(orig, encoding="utf-8")

def tmp_orphans():
    return [p for p in fdir.iterdir() if p.name.endswith(".tmp")]

# ENOSPC on os.fsync
with mock.patch.object(os, "fsync", side_effect=OSError(errno.ENOSPC, "No space left on device")):
    try:
        upd._atomic_write_text(target, '{"new": 2}\n')
        raise AssertionError("expected ENOSPC OSError")
    except OSError as exc:
        assert exc.errno == errno.ENOSPC, exc
assert target.read_text(encoding="utf-8") == orig
assert tmp_orphans() == [], tmp_orphans()

# EXDEV on os.replace
with mock.patch.object(os, "replace", side_effect=OSError(errno.EXDEV, "Invalid cross-device link")):
    try:
        upd._atomic_write_text(target, '{"new": 3}\n')
        raise AssertionError("expected EXDEV OSError")
    except OSError as exc:
        assert exc.errno == errno.EXDEV, exc
assert target.read_text(encoding="utf-8") == orig
assert tmp_orphans() == [], tmp_orphans()

# Symlink target (ELOOP)
real_target = fdir / "real.json"
real_target.write_text('{"real": 1}\n', encoding="utf-8")
link_target = fdir / "link.json"
link_target.symlink_to(real_target)
try:
    upd._atomic_write_text(link_target, '{"overwrite": true}\n')
    raise AssertionError("expected ELOOP OSError")
except OSError as exc:
    assert exc.errno == errno.ELOOP, exc
assert link_target.is_symlink()
assert real_target.read_text(encoding="utf-8") == '{"real": 1}\n'
assert tmp_orphans() == [], tmp_orphans()
PY
check "Atomic write fault injection (ENOSPC/EXDEV/ELOOP) preserves original with zero .tmp orphans" 1

# 4. Bun dynamic catalog loader + BigInt pricing ledger unit tests
if command -v bun &>/dev/null; then
    (cd "$ROOT/agent/harnesses/pi/extensions" && bun test lib/model-catalog.test.ts)
    check "Pi lib/model-catalog.test.ts passes under bun test" 1
    # shellcheck disable=SC2016
    (cd "$ROOT/agent/harnesses/pi/extensions" && bun -e '
      import {
        USD_NANODOLLARS,
        parseRatePer1MTokensNano,
        ratesPer1MToNano,
        computeTurnCostNano,
        PricingLedger,
        normalizeTurnUsage,
        formatUsdFromNano,
        formatGenAiUsageAttributes,
        evaluateCacheInvalidationBreakEven,
      } from "./lib/sol-pi-pricing-core";
      import assert from "node:assert/strict";

      assert.equal(USD_NANODOLLARS, 1_000_000_000n);
      assert.equal(parseRatePer1MTokensNano("0.014"), 14_000_000n);
      assert.equal(parseRatePer1MTokensNano("1.5e-2"), 15_000_000n);
      assert.equal(parseRatePer1MTokensNano(3), 3_000_000_000n);

      const rates = ratesPer1MToNano({
        inputPer1m: 4,
        outputPer1m: 20,
        cacheReadPer1m: 0.2,
        cacheWritePer1m: 5,
        cacheWrite1hPer1m: 8,
        longContextThreshold: 200_000,
        longContextInputMultiplier: 2,
        longContextOutputMultiplier: 1.5,
        longContextCacheReadMultiplier: 2,
        longContextCacheWriteMultiplier: 2,
      });

      const normInc = normalizeTurnUsage(
        { promptTokens: 1000, completionTokens: 200, cacheReadTokens: 700, cacheWriteTokens: 100 },
        "inclusive",
      );
      assert.equal(normInc.uncachedInputTokens, 200);
      assert.equal(normInc.totalContextTokens, 1000);

      const ledger = new PricingLedger();
      const t1 = ledger.recordTurn(
        {
          input: 100_000,
          output: 10_000,
          cacheRead: 50_000,
          cache_creation: { ephemeral_5m_input_tokens: 20_000, ephemeral_1h_input_tokens: 10_000 },
        },
        rates,
      );
      assert.equal(t1.longContextApplied, false);
      assert.equal(t1.inputNano, 400_000_000n);
      assert.equal(t1.outputNano, 200_000_000n);
      assert.equal(t1.cacheReadNano, 10_000_000n);
      assert.equal(t1.cacheWrite5mNano, 100_000_000n);
      assert.equal(t1.cacheWrite1hNano, 80_000_000n);
      assert.equal(t1.totalNano, 790_000_000n);
      assert.equal(formatUsdFromNano(t1.totalNano), "$0.790000");

      const t2 = ledger.recordTurn({ input: 250_000, output: 1_000, cacheRead: 0, cacheWrite: 0 }, rates);
      assert.equal(t2.longContextApplied, true);
      assert.equal(t2.inputNano, 2_000_000_000n);
      assert.equal(t2.outputNano, 30_000_000n);

      const snap = ledger.snapshot();
      assert.equal(snap.turnCount, 2);
      assert.equal(snap.longContextTurns, 1);
      assert.equal(snap.totalNano, 2_820_000_000n);

      const otel = formatGenAiUsageAttributes(
        { input: 10, output: 5, cacheRead: 20, cache_creation: { ephemeral_5m_input_tokens: 7, ephemeral_1h_input_tokens: 3 } },
        { conversationId: "c1", model: "claude-opus-5-5", provider: "anthropic" },
      );
      assert.equal(otel["gen_ai.usage.cache_read.input_tokens"], 20);
      assert.equal(otel["gen_ai.usage.cache_creation.input_tokens"], 10);
      assert.equal(otel["gen_ai.usage.cache_creation.ephemeral_1h_input_tokens"], 3);

      const be = evaluateCacheInvalidationBreakEven({ writeMultiplier: 1.25, readMultiplier: 0.1, expectedRemainingVisits: 1 });
      assert.equal(be.worthInvalidatingCache, false);
    ')
    check "sol-pi-pricing-core.ts BigInt ledger, OTel attrs, and break-even helpers pass" 1
else
    echo "SKIP: bun not found for model-catalog.test.ts"
fi

if [ "$fail" -gt 0 ]; then
    echo "test-model-catalog-update: $fail failure(s)" >&2
    exit 1
fi
echo
echo "test-model-catalog-update: 全テストPASS"
exit 0
