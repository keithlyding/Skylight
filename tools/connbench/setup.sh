#!/usr/bin/env bash
# Connection bench: a real Home Assistant with this integration, onboarded and ready on 127.0.0.1:8123.
# Needs a venv with Home Assistant installed (the same one the pytest suite uses) and this repo checked out.
#   HA_VENV=/path/to/venv tools/connbench/setup.sh
# Then: node tools/connbench/bench.mjs <scenario>   (CHROMIUM_PATH optional)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
CFG="${BENCH_CONFIG:-$HERE/ha-config}"
PY="${HA_VENV:?set HA_VENV to a venv with Home Assistant}/bin/python"
"$PY" - <<'PY'
import importlib, sys
missing = [m for m in ("homeassistant", "hassil", "mutagen", "haffmpeg") if importlib.util.find_spec(m) is None]
if missing: sys.exit(f"missing in HA_VENV: {' '.join(missing)} (pip install homeassistant hassil mutagen ha-ffmpeg)")
PY
mkdir -p "$CFG/custom_components"
ln -sfn "$REPO/custom_components/skylight" "$CFG/custom_components/skylight"
cat > "$CFG/configuration.yaml" <<'YAML'
homeassistant:
  name: Bench
  latitude: 41.6
  longitude: -93.6
  time_zone: America/Chicago
  unit_system: us_customary
  auth_providers:
    - type: trusted_networks
      trusted_networks: [127.0.0.1/32, "::1"]
      allow_bypass_login: true
    - type: homeassistant
http:
  server_host: 127.0.0.1
  server_port: 8123
frontend:
config:
logger:
  default: warning
YAML
pkill -f "hass -c $CFG" 2>/dev/null || true
nohup "${HA_VENV}/bin/hass" -c "$CFG" > "$CFG/hass.log" 2>&1 &
for i in $(seq 1 120); do curl -fs -o /dev/null http://127.0.0.1:8123/api/onboarding && break; sleep 1; done
if curl -s http://127.0.0.1:8123/api/onboarding | grep -q '"step":"user","done":false'; then
  CID="http://127.0.0.1:8123/"
  code=$(curl -fs -X POST http://127.0.0.1:8123/api/onboarding/users -H 'content-type: application/json' \
    -d "{\"client_id\":\"$CID\",\"name\":\"Bench\",\"username\":\"bench\",\"password\":\"bench-local-only\",\"language\":\"en\"}" | "$PY" -c "import sys,json;print(json.load(sys.stdin)['auth_code'])")
  tok=$(curl -fs -X POST http://127.0.0.1:8123/auth/token -d "grant_type=authorization_code&code=$code&client_id=$CID" | "$PY" -c "import sys,json;print(json.load(sys.stdin)['access_token'])")
  for step in core_config analytics; do curl -fs -o /dev/null -X POST "http://127.0.0.1:8123/api/onboarding/$step" -H "authorization: Bearer $tok"; done
  curl -fs -o /dev/null -X POST http://127.0.0.1:8123/api/onboarding/integration -H "authorization: Bearer $tok" -H 'content-type: application/json' -d "{\"client_id\":\"$CID\",\"redirect_uri\":\"$CID\"}"
  fid=$(curl -fs -X POST http://127.0.0.1:8123/api/config/config_entries/flow -H "authorization: Bearer $tok" -H 'content-type: application/json' -d '{"handler":"skylight"}' | "$PY" -c "import sys,json;print(json.load(sys.stdin)['flow_id'])")
  curl -fs -o /dev/null -X POST "http://127.0.0.1:8123/api/config/config_entries/flow/$fid" -H "authorization: Bearer $tok" -H 'content-type: application/json' -d '{}'
  echo "onboarded and the integration added"
fi
for i in $(seq 1 60); do curl -fs -o /dev/null http://127.0.0.1:8123/skylight_static/skylight-panel.js && { echo "ready: http://127.0.0.1:8123/skylight"; exit 0; }; sleep 1; done
echo "the panel is not served; see $CFG/hass.log" >&2; exit 1
