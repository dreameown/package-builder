#!/usr/bin/env bash
set -euo pipefail

TEXT_INDEX_SOCKET="${TEXT_INDEX_SOCKET:-/run/nas/mm/text-index.sock}"
FACE_PIPELINE_SOCKET="${FACE_PIPELINE_SOCKET:-/run/nas/mm/face-pipeline.sock}"
ANIMAL_PIPELINE_SOCKET="${ANIMAL_PIPELINE_SOCKET:-/run/nas/mm/animal-pipeline.sock}"
THUMBNAIL_SOCKET="${THUMBNAIL_SOCKET:-/run/nas/mm/thumbnail.sock}"
MM_GATEWAY_SOCKET="/run/nas/mm/gateway.sock"

INDEX_MAINTENANCE_MODE="${INDEX_MAINTENANCE_MODE:-auto}"
THUMBNAIL_MAX_AGE_DAYS="${THUMBNAIL_MAX_AGE_DAYS:-30}"

log() { echo "[index-maintenance] $*"; }

if ! command -v curl >/dev/null 2>&1; then
  echo "[index-maintenance][error] curl is required" >&2
  exit 1
fi

invoke_socket() {
  local socket="$1"
  local host="$2"
  local action="$3"
  local input_json="$4"

  if [[ ! -S "$socket" ]]; then
    log "skip: socket not ready: $socket"
    return 0
  fi

  local payload
  payload="$(mktemp)"
  cat > "$payload" <<JSON
{
  "action": "${action}",
  "input": ${input_json}
}
JSON

  log "run: ${action} via ${socket}"
  local status=0
  curl -fsS \
    --unix-socket "$socket" \
    -H 'Content-Type: application/json' \
    --data-binary "@$payload" \
    "http://${host}/invoke" || status=$?
  echo
  rm -f "$payload"
  return "$status"
}

invoke_gateway() {
  local path="$1"
  local input_json="$2"

  if [[ ! -S "$MM_GATEWAY_SOCKET" ]]; then
    log "skip: socket not ready: $MM_GATEWAY_SOCKET"
    return 0
  fi

  local payload
  payload="$(mktemp)"
  cat > "$payload" <<JSON
${input_json}
JSON

  log "run: ${path} via ${MM_GATEWAY_SOCKET}"
  local status=0
  curl -fsS \
    --unix-socket "$MM_GATEWAY_SOCKET" \
    -H 'Content-Type: application/json' \
    --data-binary "@$payload" \
    "http://nas-mm-gateway${path}" || status=$?
  echo
  rm -f "$payload"
  return "$status"
}

maintenance_input="{\"mode\":\"${INDEX_MAINTENANCE_MODE}\"}"
invoke_socket "$TEXT_INDEX_SOCKET" "text-index" "text.index.maintenance" "$maintenance_input"
invoke_socket "$FACE_PIPELINE_SOCKET" "face-pipeline" "face.profiles.maintenance" "$maintenance_input"
invoke_socket "$ANIMAL_PIPELINE_SOCKET" "animal-pipeline" "animal.profiles.maintenance" "$maintenance_input"
invoke_gateway "/v1/index/reconcile/global" "{\"use_saved_checkpoint\":true,\"limit\":200,\"max_batches\":5}"

if [[ "${THUMBNAIL_MAX_AGE_DAYS}" =~ ^[0-9]+$ ]] && (( THUMBNAIL_MAX_AGE_DAYS > 0 )); then
  invoke_socket "$THUMBNAIL_SOCKET" "thumbnail" "image.thumbnail.maintenance" "{\"mode\":\"age\",\"max_age_days\":${THUMBNAIL_MAX_AGE_DAYS}}"
else
  log "skip: thumbnail maintenance disabled by THUMBNAIL_MAX_AGE_DAYS=${THUMBNAIL_MAX_AGE_DAYS}"
fi
