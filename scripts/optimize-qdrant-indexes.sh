#!/usr/bin/env bash
set -euo pipefail

QDRANT_URL="${QDRANT_URL:-${NAS_QDRANT_URL:-}}"
if [[ -z "$QDRANT_URL" ]]; then
  qdrant_addr="${NAS_QDRANT_HTTP_ADDR:-127.0.0.1:6333}"
  QDRANT_URL="http://${qdrant_addr}"
fi
QDRANT_URL="${QDRANT_URL%/}"
QDRANT_API_KEY="${QDRANT_API_KEY:-${NAS_QDRANT_API_KEY:-}}"
QDRANT_COLLECTION_PREFIX="${QDRANT_COLLECTION_PREFIX:-mmidx}"
QDRANT_INDEX_WAIT_SECONDS="${QDRANT_INDEX_WAIT_SECONDS:-120}"
QDRANT_COLLECTION_WAIT_SECONDS="${QDRANT_COLLECTION_WAIT_SECONDS:-20}"
QDRANT_ENABLE_SQ8="${QDRANT_ENABLE_SQ8:-1}"
QDRANT_SQ8_QUANTILE="${QDRANT_SQ8_QUANTILE:-0.99}"
QDRANT_SQ8_ALWAYS_RAM="${QDRANT_SQ8_ALWAYS_RAM:-true}"
COLLECTION_WAIT_DEADLINE=0

log() { echo "[qdrant-optimize] $*"; }
warn() { echo "[qdrant-optimize][warn] $*" >&2; }

curl_args=(-fsS)
if [[ -n "$QDRANT_API_KEY" ]]; then
  curl_args+=(-H "api-key: ${QDRANT_API_KEY}")
fi

request() {
  local method="$1"
  local path="$2"
  local body="${3:-}"
  local out status
  out="$(mktemp)"
  if [[ -n "$body" ]]; then
    status="$(curl "${curl_args[@]}" -X "$method" -H "Content-Type: application/json" -d "$body" -o "$out" -w "%{http_code}" "${QDRANT_URL}${path}" 2>/dev/null || true)"
  else
    status="$(curl "${curl_args[@]}" -X "$method" -o "$out" -w "%{http_code}" "${QDRANT_URL}${path}" 2>/dev/null || true)"
  fi
  printf '%s\n' "$status"
  cat "$out"
  rm -f "$out"
}

collection_exists() {
  local collection="$1"
  local resp status
  resp="$(request GET "/collections/${collection}")"
  status="$(printf '%s\n' "$resp" | sed -n '1p')"
  [[ "$status" =~ ^2 ]]
}

wait_for_qdrant() {
  local deadline=$((SECONDS + QDRANT_INDEX_WAIT_SECONDS))
  while (( SECONDS <= deadline )); do
    if request GET "/collections" | sed -n '1p' | grep -q '^2'; then
      return 0
    fi
    sleep 2
  done
  warn "qdrant not reachable at ${QDRANT_URL}"
  return 1
}

wait_for_collection() {
  local collection="$1"
  while (( SECONDS <= COLLECTION_WAIT_DEADLINE )); do
    collection_exists "$collection" && return 0
    sleep 2
  done
  return 1
}

create_payload_index() {
  local collection="$1"
  local field="$2"
  local schema="$3"
  local body resp status text
  body="{\"field_name\":\"${field}\",\"field_schema\":\"${schema}\"}"
  resp="$(request PUT "/collections/${collection}/index?wait=true" "$body")"
  status="$(printf '%s\n' "$resp" | sed -n '1p')"
  text="$(printf '%s\n' "$resp" | sed '1d')"
  if [[ "$status" =~ ^2 ]] || [[ "$status" == "409" ]]; then
    log "payload index ok: ${collection}.${field} (${schema})"
    return 0
  fi
  if [[ "$status" == "400" ]] && printf '%s' "$text" | grep -Eiq 'already|exists|same|indexed'; then
    log "payload index already exists: ${collection}.${field} (${schema})"
    return 0
  fi
  warn "payload index failed: ${collection}.${field} status=${status} body=${text}"
  return 0
}

apply_scalar_quantization() {
  local collection="$1"
  local body resp status text
  [[ "$QDRANT_ENABLE_SQ8" == "1" ]] || return 0
  body="{\"quantization_config\":{\"scalar\":{\"type\":\"int8\",\"quantile\":${QDRANT_SQ8_QUANTILE},\"always_ram\":${QDRANT_SQ8_ALWAYS_RAM}}}}"
  resp="$(request PATCH "/collections/${collection}" "$body")"
  status="$(printf '%s\n' "$resp" | sed -n '1p')"
  text="$(printf '%s\n' "$resp" | sed '1d')"
  if [[ "$status" =~ ^2 ]]; then
    log "SQ8 quantization ok: ${collection}"
    return 0
  fi
  if [[ "$status" == "400" ]] && printf '%s' "$text" | grep -Eiq 'already|exists|same|no changes'; then
    log "SQ8 quantization already set: ${collection}"
    return 0
  fi
  warn "SQ8 quantization failed: ${collection} status=${status} body=${text}"
  return 0
}

optimize_collection() {
  local collection="$1"
  shift
  if ! wait_for_collection "$collection"; then
    warn "collection not found, skip: ${collection}"
    return 0
  fi
  apply_scalar_quantization "$collection"
  while (($#)); do
    create_payload_index "$collection" "${1%%:*}" "${1##*:}"
    shift
  done
}

main() {
  if ! wait_for_qdrant; then
    exit 0
  fi

  local prefix="$QDRANT_COLLECTION_PREFIX"
  COLLECTION_WAIT_DEADLINE=$((SECONDS + QDRANT_COLLECTION_WAIT_SECONDS))
  local visibility_fields=(
    "owner_user_id:keyword"
    "is_public:bool"
  )

  optimize_collection "${prefix}_face" \
    "${visibility_fields[@]}" \
    "visibility_tokens:keyword" \
    "acl_epoch:integer" \
    "asset_id:keyword" \
    "segment_id:keyword" \
    "embedding_id:keyword" \
    "collection:keyword" \
    "model_version:keyword" \
    "file_path:keyword" \
    "path:keyword" \
    "is_image:bool"

  optimize_collection "${prefix}_object" \
    "${visibility_fields[@]}" \
    "visibility_tokens:keyword" \
    "acl_epoch:integer" \
    "asset_id:keyword" \
    "segment_id:keyword" \
    "embedding_id:keyword" \
    "collection:keyword" \
    "model_version:keyword" \
    "file_path:keyword" \
    "path:keyword" \
    "is_image:bool"

  optimize_collection "${prefix}_image_global" \
    "${visibility_fields[@]}" \
    "visibility_tokens:keyword" \
    "acl_epoch:integer" \
    "asset_id:keyword" \
    "segment_id:keyword" \
    "embedding_id:keyword" \
    "collection:keyword" \
    "model_version:keyword" \
    "file_path:keyword" \
    "path:keyword" \
    "is_image:bool"

  optimize_collection "${prefix}_text_summary" \
    "${visibility_fields[@]}" \
    "file_id:keyword" \
    "path:keyword" \
    "name:keyword" \
    "visibility_tokens:keyword" \
    "acl_epoch:integer" \
    "vector_kind:keyword" \
    "index_tier:keyword" \
    "deep_index_available:bool"

  optimize_collection "${prefix}_text_chunk" \
    "${visibility_fields[@]}" \
    "file_id:keyword" \
    "path:keyword" \
    "name:keyword" \
    "visibility_tokens:keyword" \
    "acl_epoch:integer" \
    "vector_kind:keyword" \
    "index_tier:keyword" \
    "deep_index_available:bool"
}

main "$@"
