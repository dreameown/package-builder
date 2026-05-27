#!/usr/bin/env bash
set -euo pipefail

NAS_STATE_DIR="${NAS_STATE_DIR:-/var/lib/nas}"
TEXT_DB="${TEXT_INDEX_DB:-${NAS_STATE_DIR}/text-index/text-index.db}"
MM_DB="${MM_INDEX_DB:-${NAS_STATE_DIR}/mm-index/mm-index.db}"
QDRANT_STORAGE_DIR="${QDRANT_STORAGE_DIR:-${NAS_STATE_DIR}/qdrant}"
QDRANT_URL="${QDRANT_URL:-${NAS_QDRANT_URL:-}}"
if [[ -z "$QDRANT_URL" ]]; then
  QDRANT_URL="http://${NAS_QDRANT_HTTP_ADDR:-127.0.0.1:6333}"
fi
QDRANT_URL="${QDRANT_URL%/}"
QDRANT_API_KEY="${QDRANT_API_KEY:-${NAS_QDRANT_API_KEY:-}}"
QDRANT_COLLECTION_PREFIX="${QDRANT_COLLECTION_PREFIX:-mmidx}"
USER_DATA_ROOTS="${USER_DATA_ROOTS:-/data/tank /tank /mnt/data}"

hr_size() {
  local path="$1"
  if [[ -e "$path" ]]; then
    du -sh "$path" 2>/dev/null | awk '{print $1}'
  else
    printf 'missing'
  fi
}

sum_db_size() {
  local db="$1"
  local total=0 f
  for f in "$db" "$db-wal" "$db-shm"; do
    if [[ -f "$f" ]]; then
      total=$((total + $(wc -c < "$f")))
    fi
  done
  python3 - "$total" <<'PY'
import sys
n=int(sys.argv[1])
units=["B","KiB","MiB","GiB","TiB"]
i=0
while n >= 1024 and i < len(units)-1:
    n /= 1024
    i += 1
print(f"{n:.1f}{units[i]}" if i else f"{n}{units[i]}")
PY
}

sqlite_value() {
  local db="$1"
  local sql="$2"
  if [[ ! -f "$db" ]] || ! command -v sqlite3 >/dev/null 2>&1; then
    printf 'n/a'
    return 0
  fi
  sqlite3 -readonly "$db" "$sql" 2>/dev/null || printf 'n/a'
}

print_row() {
  printf '| %-22s | %-12s | %-14s | %-44s |\n' "$1" "$2" "$3" "$4"
}

curl_qdrant() {
  local path="$1"
  local args=(-fsS)
  if [[ -n "$QDRANT_API_KEY" ]]; then
    args+=(-H "api-key: ${QDRANT_API_KEY}")
  fi
  curl "${args[@]}" "${QDRANT_URL}${path}" 2>/dev/null || true
}

qdrant_count() {
  local collection="$1"
  curl_qdrant "/collections/${collection}" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(int(d.get("result",{}).get("points_count") or d.get("result",{}).get("vectors_count") or 0))' 2>/dev/null || printf 'n/a'
}

text_metrics() {
  local files segments fts_rows content_bytes segment_bytes fts_bytes
  files="$(sqlite_value "$TEXT_DB" "SELECT COUNT(*) FROM files;")"
  segments="$(sqlite_value "$TEXT_DB" "SELECT COUNT(*) FROM file_text_segments;")"
  fts_rows="$(sqlite_value "$TEXT_DB" "SELECT COUNT(*) FROM file_texts_fts;")"
  content_bytes="$(sqlite_value "$TEXT_DB" "SELECT COALESCE(SUM(LENGTH(content_text)),0) FROM file_texts;")"
  segment_bytes="$(sqlite_value "$TEXT_DB" "SELECT COALESCE(SUM(LENGTH(content_text)),0) FROM file_text_segments;")"
  fts_bytes="$(sqlite_value "$TEXT_DB" "SELECT COALESCE(SUM(LENGTH(content_text)),0) FROM file_texts_fts;")"
  print_row "text sqlite" "$(sum_db_size "$TEXT_DB")" "${files} files" "segments=${segments}, fts_rows=${fts_rows}"
  print_row "text stored bytes" "-" "-" "file_texts=${content_bytes}, segments=${segment_bytes}, fts=${fts_bytes}"
}

mm_metrics() {
  local assets segments embeddings vector_bytes
  assets="$(sqlite_value "$MM_DB" "SELECT COUNT(*) FROM assets;")"
  segments="$(sqlite_value "$MM_DB" "SELECT COUNT(*) FROM segments;")"
  embeddings="$(sqlite_value "$MM_DB" "SELECT COUNT(*) FROM embeddings;")"
  vector_bytes="$(sqlite_value "$MM_DB" "SELECT COALESCE(SUM(LENGTH(vector_json)),0) FROM embeddings;")"
  print_row "mm sqlite" "$(sum_db_size "$MM_DB")" "${assets} assets" "segments=${segments}, embeddings=${embeddings}"
  print_row "mm vector_json" "-" "${vector_bytes} bytes" "qdrant mode should trend near empty vectors"
}

qdrant_metrics() {
  local prefix="$QDRANT_COLLECTION_PREFIX"
  print_row "qdrant storage" "$(hr_size "$QDRANT_STORAGE_DIR")" "-" "$QDRANT_STORAGE_DIR"
  for c in "${prefix}_face" "${prefix}_object" "${prefix}_image_global" "${prefix}_text_summary" "${prefix}_text_chunk"; do
    print_row "qdrant ${c}" "-" "$(qdrant_count "$c") points" "$QDRANT_URL"
  done
}

data_metrics() {
  local root
  for root in $USER_DATA_ROOTS; do
    [[ -e "$root" ]] || continue
    print_row "user data" "$(hr_size "$root")" "-" "$root"
  done
}

cat <<EOF
NAS index disk usage comparison
Generated: $(date '+%Y-%m-%d %H:%M:%S %z')

| Area                   | Size         | Count          | Detail                                       |
|------------------------|--------------|----------------|----------------------------------------------|
EOF
text_metrics
mm_metrics
qdrant_metrics
data_metrics
