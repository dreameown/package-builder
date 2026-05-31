#!/usr/bin/env bash
set -euo pipefail

QDRANT_URL="${QDRANT_URL:-${NAS_QDRANT_URL:-http://127.0.0.1:6333}}"
QDRANT_URL="${QDRANT_URL%/}"
QDRANT_API_KEY="${QDRANT_API_KEY:-${NAS_QDRANT_API_KEY:-}}"
QDRANT_COLLECTION_PREFIX="${QDRANT_COLLECTION_PREFIX:-mmidx}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MM_INDEX_CONFIG_FILE="${MM_INDEX_CONFIG_FILE:-}"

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

collection_dim() {
  local collection="$1"
  python3 - "$SCRIPT_DIR" "$MM_INDEX_CONFIG_FILE" "$collection" <<'PY'
import json
import sys
from pathlib import Path

script_dir = Path(sys.argv[1])
explicit_config = sys.argv[2].strip()
collection = sys.argv[3]
candidates = []
if explicit_config:
    candidates.append(Path(explicit_config))
candidates.extend([
    script_dir.parents[1] / "apps/nas-mm-docker/nas-mm-modules/mm-index-module/configs/config.json",
    script_dir.parents[2] / "server-data-service/nas-mm-modules/mm-index-module/configs/config.json",
])
config_path = next((p for p in candidates if p.exists()), None)
if config_path is None:
    searched = ", ".join(str(p) for p in candidates)
    raise SystemExit(f"mm-index config not found; searched: {searched}")
try:
    data = json.loads(config_path.read_text(encoding="utf-8"))
except Exception as exc:
    raise SystemExit(f"failed to read mm-index config {config_path}: {exc}")
dims = data.get("collection_embedding_dims")
if not isinstance(dims, dict):
    raise SystemExit(f"mm-index config missing collection_embedding_dims: {config_path}")
value = dims.get(collection)
if not isinstance(value, int) or value <= 0:
    raise SystemExit(f"mm-index collection dim missing/invalid: {collection}")
print(value)
PY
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
  local dim="$1"
  cat <<JSON
{"vectors":{"size":${dim},"distance":"Cosine","on_disk":true},"hnsw_config":{"m":16,"ef_construct":100,"on_disk":true},"optimizers_config":{"default_segment_number":2,"memmap_threshold":20000},"quantization_config":{"scalar":{"type":"int8","quantile":0.99,"always_ram":false}},"on_disk_payload":true}
JSON
}

create_collection() {
  local collection="$1"
  local dim="$2"
  ensure_collection_dim "$collection" "$dim"
  expect_ok_or_exists "collection ${collection}" "$(request PUT "/collections/${collection}" "$(collection_body "$dim")")"
}

collection_vector_size() {
  local collection="$1"
  local resp status body
  resp="$(request GET "/collections/${collection}")"
  status="$(printf '%s\n' "$resp" | sed -n '1p')"
  body="$(printf '%s\n' "$resp" | sed '1d')"
  if [[ ! "$status" =~ ^2 ]]; then
    return 0
  fi
  python3 - "$body" <<'PY'
import json, sys
body = sys.argv[1]
try:
    data = json.loads(body)
    vectors = data.get("result", {}).get("config", {}).get("params", {}).get("vectors", {})
    if isinstance(vectors, dict) and "size" in vectors:
        print(int(vectors["size"]))
except Exception:
    pass
PY
}

ensure_collection_dim() {
  local collection="$1"
  local want="$2"
  local got
  got="$(collection_vector_size "$collection" || true)"
  if [[ -z "$got" || "$got" == "$want" ]]; then
    return 0
  fi
  echo "[mm-index-qdrant] collection ${collection} dim=${got}, recreate with dim=${want}"
  expect_ok_or_exists "drop mismatched collection ${collection}" "$(request DELETE "/collections/${collection}?wait=true")"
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
    dim="$(collection_dim "$suffix")"
    create_collection "$collection" "$dim"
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
