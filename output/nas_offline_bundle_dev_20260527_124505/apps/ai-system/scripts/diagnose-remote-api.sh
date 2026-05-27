#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${AI_ENV_FILE:-${ROOT}/config/runtime.env}"

if [[ -f "${ENV_FILE}" ]]; then
  # shellcheck source=/dev/null
  set -a
  source "${ENV_FILE}"
  set +a
fi

REMOTE_URL="${AI_REMOTE_CONFIG_URL:-}"
REMOTE_TOKEN="${AI_REMOTE_CONFIG_TOKEN:-}"
LLM_PORT="${AI_LLM_HOST_PORT:-8000}"
EMBED_PORT="${AI_EMBED_HOST_PORT:-7997}"
GATE_LISTEN="${AI_GATEWAY_LISTEN:-:82}"

probe() {
  local name="$1"
  local url="$2"
  shift 2
  echo "=== ${name} (${url}) ==="
  if curl -fsS --connect-timeout 3 --max-time 20 "$@" "${url}"; then
    echo ""
    echo "[ok] ${name}"
  else
    echo ""
    echo "[fail] ${name} (curl exit $?)" >&2
  fi
  echo ""
}

if [[ -n "${REMOTE_URL}" ]]; then
  if [[ -n "${REMOTE_TOKEN}" ]]; then
    probe "AI_REMOTE_CONFIG_URL" "${REMOTE_URL}" -H "Authorization: Bearer ${REMOTE_TOKEN}"
  else
    probe "AI_REMOTE_CONFIG_URL" "${REMOTE_URL}"
  fi
else
  echo "=== AI_REMOTE_CONFIG_URL (unset, skip) ==="
  echo ""
fi

probe "llm-runtime /v1/models" "http://127.0.0.1:${LLM_PORT}/v1/models"
probe "embed-runtime /health" "http://127.0.0.1:${EMBED_PORT}/health"
probe "embed-runtime /v1/models" "http://127.0.0.1:${EMBED_PORT}/v1/models"

gw_host="127.0.0.1"
gw_port="82"
if [[ "${GATE_LISTEN}" == :* ]]; then
  gw_port="${GATE_LISTEN#:}"
elif [[ "${GATE_LISTEN}" == *:* ]]; then
  gw_host="${GATE_LISTEN%:*}"
  gw_port="${GATE_LISTEN##*:}"
  if [[ "${gw_host}" == "0.0.0.0" || "${gw_host}" == "::" ]]; then
    gw_host="127.0.0.1"
  fi
else
  gw_port="${GATE_LISTEN}"
fi

probe "nas-ai-gateway /healthz" "http://${gw_host}:${gw_port}/healthz"
