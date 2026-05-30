#!/usr/bin/env bash
set -euo pipefail

QDRANT_URL="${QDRANT_URL:-${NAS_QDRANT_URL:-http://127.0.0.1:6333}}"
QDRANT_URL="${QDRANT_URL%/}"
QDRANT_API_KEY="${QDRANT_API_KEY:-${NAS_QDRANT_API_KEY:-}}"
QDRANT_COLLECTION_PREFIX="${QDRANT_COLLECTION_PREFIX:-mmidx}"
MM_INDEX_EMBEDDING_DIM="${MM_INDEX_EMBEDDING_DIM:-${QDRANT_VECTOR_DIM:-1024}}"

curl_args=(-fsS)
if [[ -n "$QDRANT_API_KEY" ]]; then
  curl_args+=(-H "api-key: ${QDRANT_API_KEY}")
fi

request() {
  local method="$1"
  local path="$2"
  local body="${3:-}"
  local status out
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

expect_ok_or_exists() {
  local action="$1"
  local resp="$2"
  local status body
  status="$(printf '%s\n' "$resp" | sed -n '1p')"
  body="$(printf '%s\n' "$resp" | sed '1d')"
  if [[ "$status" =~ ^2 ]] || [[ "$status" == "409" ]]; then
    echo "[mm-index-qdrant] ok: $action"
    return 0
  fi
  if [[ "$status" == "400" ]] && printf '%s' "$body" | grep -Eiq 'already|exists|same|indexed|no changes'; then
    echo "[mm-index-qdrant] already set: $action"
    return 0
  fi
  echo "[mm-index-qdrant] failed: $action status=$status body=$body" >&2
  exit 1
}

collection_body() {
  cat <<JSON
{"vectors":{"size":${MM_INDEX_EMBEDDING_DIM},"distance":"Cosine","on_disk":true},"hnsw_config":{"m":16,"ef_construct":100,"on_disk":true},"optimizers_config":{"default_segment_number":2,"memmap_threshold":20000},"quantization_config":{"scalar":{"type":"int8","quantile":0.99,"always_ram":false}},"on_disk_payload":true}
JSON
}

create_collection() {
  local collection="$1"
  expect_ok_or_exists "collection ${collection}" "$(request PUT "/collections/${collection}" "$(collection_body)")"
}

create_payload_index() {
  local collection="$1"
  local field="$2"
  local schema="$3"
  expect_ok_or_exists "payload index ${collection}.${field}" "$(request PUT "/collections/${collection}/index?wait=true" "{\"field_name\":\"${field}\",\"field_schema\":\"${schema}\"}")"
}

main() {
  for suffix in face object image_global; do
    collection="${QDRANT_COLLECTION_PREFIX}_${suffix}"
    create_collection "$collection"
    create_payload_index "$collection" asset_id keyword
    create_payload_index "$collection" segment_id keyword
    create_payload_index "$collection" embedding_id keyword
    create_payload_index "$collection" owner_user_id keyword
    create_payload_index "$collection" is_public bool
    create_payload_index "$collection" visibility_tokens keyword
    create_payload_index "$collection" acl_epoch integer
    create_payload_index "$collection" collection keyword
    create_payload_index "$collection" model_version keyword
    create_payload_index "$collection" file_path keyword
    create_payload_index "$collection" path keyword
    create_payload_index "$collection" is_image bool
  done
}

main "$@"
