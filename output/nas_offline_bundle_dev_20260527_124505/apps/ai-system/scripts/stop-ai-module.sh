#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${AI_ENV_FILE:-${ROOT}/config/runtime.env}"
COMPOSE_FILE="${AI_COMPOSE_FILE:-${ROOT}/docker-compose.yml}"
COMPOSE_PROJECT="${AI_COMPOSE_PROJECT_NAME:-nas-ai-system}"

compose_down_runtime() {
  if ! command -v docker >/dev/null 2>&1; then
    echo "[ai-module] docker not installed; skip compose down" >&2
    return 0
  fi
  if [[ ! -f "${COMPOSE_FILE}" ]]; then
    echo "[ai-module] missing compose file: ${COMPOSE_FILE}" >&2
    return 0
  fi
  local -a dc=( -p "${COMPOSE_PROJECT}" --profile runtime -f "${COMPOSE_FILE}" )
  if [[ -f "${ENV_FILE}" ]]; then
    dc+=( --env-file "${ENV_FILE}" )
  fi
  echo "[ai-module] docker compose down (runtime profile)"
  docker compose "${dc[@]}" down --remove-orphans 2>/dev/null || true
  if [[ "${COMPOSE_PROJECT}" != "ai-system" ]]; then
    echo "[ai-module] docker compose down legacy runtime project: ai-system"
    local -a legacy_dc=( -p ai-system --profile runtime -f "${COMPOSE_FILE}" )
    if [[ -f "${ENV_FILE}" ]]; then
      legacy_dc+=( --env-file "${ENV_FILE}" )
    fi
    docker compose "${legacy_dc[@]}" down --remove-orphans 2>/dev/null || true
  fi
  docker rm -f ai-system-llm-runtime-1 nas-easyocr-http >/dev/null 2>&1 || true
}

if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
  systemctl stop nas-ai-runtime-watchdog.timer 2>/dev/null || true
  systemctl stop nas-ai-stack.target 2>/dev/null || true
  systemctl stop nas-ai-gateway.service nas-ai-worker-cpu.service nas-ai-worker-gpu.service nas-ai-runtime.service 2>/dev/null || true
  systemctl disable --now nas-easyocr-http.service easyocr-http.service nas-easyocr.service 2>/dev/null || true
  rm -f /etc/systemd/system/nas-easyocr-http.service /etc/systemd/system/easyocr-http.service /etc/systemd/system/nas-easyocr.service 2>/dev/null || true
else
  echo "[ai-module] systemd not active; stopping Docker runtime only (gateway/worker processes unchanged)" >&2
  compose_down_runtime
fi

if command -v docker >/dev/null 2>&1; then
  docker rm -f ai-system-llm-runtime-1 nas-easyocr-http >/dev/null 2>&1 || true
fi

echo "[ai-module] stop-ai-module.sh completed"
