#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
source "$ROOT/ovms.env"

url="http://127.0.0.1:${AI_OVMS_PORT:-8001}/v3/models"
for _ in $(seq 1 600); do
  if curl -fsS --max-time 2 "$url" | grep -q '"id"'; then
    if [[ -n "${AI_OVMS_WARMUP_COMMAND:-}" ]]; then
      echo "[intel-ovms] running configured warm-up" >&2
      /bin/bash -c "$AI_OVMS_WARMUP_COMMAND"
    fi
    exit 0
  fi
  sleep 2
done
echo "[intel-ovms] OVMS did not become ready within 20 minutes: $url" >&2
exit 1
