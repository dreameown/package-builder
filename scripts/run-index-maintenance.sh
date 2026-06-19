#!/usr/bin/env bash
set -euo pipefail

TEXT_INDEX_SOCKET="${TEXT_INDEX_SOCKET:-/run/nas/mm/text-index.sock}"
MM_INDEX_SOCKET="${MM_INDEX_SOCKET:-/run/nas/mm/mm-index.sock}"
MEMORY_INDEX_SOCKET="${MEMORY_INDEX_SOCKET:-/run/nas/mm/memory-index.sock}"
FACE_PIPELINE_SOCKET="${FACE_PIPELINE_SOCKET:-/run/nas/mm/face-pipeline.sock}"
ANIMAL_PIPELINE_SOCKET="${ANIMAL_PIPELINE_SOCKET:-/run/nas/mm/animal-pipeline.sock}"
THUMBNAIL_SOCKET="${THUMBNAIL_SOCKET:-/run/nas/mm/thumbnail.sock}"
MM_GATEWAY_SOCKET="/run/nas/mm/gateway.sock"

INDEX_MAINTENANCE_MODE="${INDEX_MAINTENANCE_MODE:-auto}"
SQLITE_WAL_THRESHOLD_BYTES="${SQLITE_WAL_THRESHOLD_BYTES:-268435456}"
SQLITE_RECLAIM_THRESHOLD_BYTES="${SQLITE_RECLAIM_THRESHOLD_BYTES:-209715200}"
SQLITE_FREELIST_RATIO_THRESHOLD="${SQLITE_FREELIST_RATIO_THRESHOLD:-0.20}"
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

sqlite_scalar() {
  local db_path="$1"
  local sql="$2"
  sqlite3 -readonly "$db_path" "$sql" 2>/dev/null || printf '0'
}

sqlite_file_size() {
  local path="$1"
  if [[ -f "$path" ]]; then
    stat -c '%s' "$path" 2>/dev/null || printf '0'
  else
    printf '0'
  fi
}

sqlite_ratio_at_least() {
  local freelist="$1"
  local page_count="$2"
  local threshold="$3"
  awk -v f="$freelist" -v p="$page_count" -v t="$threshold" 'BEGIN { if (p > 0 && (f / p) >= t) exit 0; exit 1 }'
}

maintain_sqlite_file() {
  local label="$1"
  local db_path="$2"
  local mode="${3:-$INDEX_MAINTENANCE_MODE}"

  if [[ -z "$db_path" || ! -f "$db_path" ]]; then
    log "skip: sqlite ${label} missing: ${db_path}"
    return 0
  fi
  if ! command -v sqlite3 >/dev/null 2>&1; then
    log "skip: sqlite3 missing for ${label}"
    return 0
  fi

  local quick_check
  quick_check="$(sqlite3 -readonly "$db_path" 'PRAGMA quick_check;' 2>/dev/null || true)"
  if [[ "$quick_check" != "ok" ]]; then
    log "skip: sqlite ${label} quick_check=${quick_check:-failed}"
    return 0
  fi

  local page_size page_count freelist reclaim_bytes wal_bytes
  page_size="$(sqlite_scalar "$db_path" 'PRAGMA page_size;')"
  page_count="$(sqlite_scalar "$db_path" 'PRAGMA page_count;')"
  freelist="$(sqlite_scalar "$db_path" 'PRAGMA freelist_count;')"
  reclaim_bytes=$(( page_size * freelist ))
  wal_bytes="$(sqlite_file_size "${db_path}-wal")"

  local run_checkpoint=0
  local run_vacuum=0
  case "$mode" in
    auto)
      if (( wal_bytes >= SQLITE_WAL_THRESHOLD_BYTES )); then
        run_checkpoint=1
      fi
      if (( reclaim_bytes >= SQLITE_RECLAIM_THRESHOLD_BYTES )) && sqlite_ratio_at_least "$freelist" "$page_count" "$SQLITE_FREELIST_RATIO_THRESHOLD"; then
        run_vacuum=1
      fi
      ;;
    light)
      run_checkpoint=1
      ;;
    full)
      run_checkpoint=1
      run_vacuum=1
      ;;
    *)
      log "skip: unsupported sqlite maintenance mode=${mode} for ${label}"
      return 0
      ;;
  esac

  if (( run_checkpoint == 0 && run_vacuum == 0 )); then
    log "skip: sqlite ${label} below thresholds db=${db_path} wal=${wal_bytes} reclaim=${reclaim_bytes}"
    return 0
  fi

  log "run: sqlite ${label} db=${db_path} mode=${mode} wal=${wal_bytes} reclaim=${reclaim_bytes}"
  if (( run_checkpoint == 1 )); then
    sqlite3 "$db_path" 'PRAGMA busy_timeout=5000; PRAGMA wal_checkpoint(TRUNCATE);' >/dev/null
  fi
  if (( run_vacuum == 1 )); then
    sqlite3 "$db_path" 'PRAGMA busy_timeout=5000; VACUUM;' >/dev/null
  fi
}

maintenance_input="{\"mode\":\"${INDEX_MAINTENANCE_MODE}\",\"wal_threshold_bytes\":${SQLITE_WAL_THRESHOLD_BYTES},\"reclaim_threshold_bytes\":${SQLITE_RECLAIM_THRESHOLD_BYTES},\"freelist_ratio_threshold\":${SQLITE_FREELIST_RATIO_THRESHOLD}}"

maintain_sqlite_file "nas-main" "${NAS_SQLITE_DB_PATH:-/var/lib/nas/db/nas.db}"
maintain_sqlite_file "nas-metadata" "${NAS_METADATA_DB_PATH:-/var/lib/nas/db/metadata.db}"
maintain_sqlite_file "download-manager" "${DOWNLOAD_MANAGER_DB_PATH:-${NAS_DOWNLOAD_MANAGER_DB_PATH:-/var/lib/nas/download-manager/state.db}}"

invoke_socket "$TEXT_INDEX_SOCKET" "text-index" "text.index.maintenance" "$maintenance_input"
invoke_socket "$MM_INDEX_SOCKET" "mm-index" "mm.index.maintenance" "$maintenance_input"
invoke_socket "$MEMORY_INDEX_SOCKET" "memory-index" "memory.index.maintenance" "$maintenance_input"
invoke_socket "$FACE_PIPELINE_SOCKET" "face-pipeline" "face.profiles.maintenance" "$maintenance_input"
invoke_socket "$ANIMAL_PIPELINE_SOCKET" "animal-pipeline" "animal.profiles.maintenance" "$maintenance_input"
invoke_gateway "/v1/maintenance/sqlite" "$maintenance_input"
invoke_gateway "/v1/index/reconcile/global" "{\"use_saved_checkpoint\":true,\"limit\":200,\"max_batches\":5}"

if [[ "${THUMBNAIL_MAX_AGE_DAYS}" =~ ^[0-9]+$ ]] && (( THUMBNAIL_MAX_AGE_DAYS > 0 )); then
  invoke_socket "$THUMBNAIL_SOCKET" "thumbnail" "image.thumbnail.maintenance" "{\"mode\":\"age\",\"max_age_days\":${THUMBNAIL_MAX_AGE_DAYS}}"
else
  log "skip: thumbnail maintenance disabled by THUMBNAIL_MAX_AGE_DAYS=${THUMBNAIL_MAX_AGE_DAYS}"
fi
