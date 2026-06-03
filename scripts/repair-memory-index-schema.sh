#!/usr/bin/env bash
set -euo pipefail

SCRIPT_NAME="$(basename "$0")"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DEFAULT_DB_PATH="/var/lib/nas/memory-index/memory-index.db"
DEFAULT_UPDATES_DIR="$BUNDLE_ROOT/db-init/memory-index/updates"

DB_PATH="$DEFAULT_DB_PATH"
UPDATES_DIR="$DEFAULT_UPDATES_DIR"
RESTART_SERVICE=1
SERVICE_NAME="nas-mm-memory-index.service"
BACKUP_DIR=""

usage() {
  cat <<USAGE
usage: sudo bash ${SCRIPT_NAME} [options]

Options:
  --db <path>             memory-index SQLite path (default: ${DEFAULT_DB_PATH})
  --updates-dir <path>    update SQL directory (default: ${DEFAULT_UPDATES_DIR})
  --backup-dir <path>     backup directory (default: <db-dir>/backups)
  --service <name>        systemd service to restart (default: ${SERVICE_NAME})
  --no-restart            do not restart service after repair
  -h, --help              show this help

Example:
  sudo bash ${SCRIPT_NAME}
  sudo bash ${SCRIPT_NAME} --db /var/lib/nas/memory-index/memory-index.db
USAGE
}

die() {
  echo "[memory-index-repair][error] $*" >&2
  exit 1
}

log() {
  echo "[memory-index-repair] $*"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --db)
      [[ -n "${2:-}" ]] || die "--db requires a non-empty path"
      DB_PATH="$2"
      shift 2
      ;;
    --updates-dir)
      [[ -n "${2:-}" ]] || die "--updates-dir requires a non-empty path"
      UPDATES_DIR="$2"
      shift 2
      ;;
    --backup-dir)
      [[ -n "${2:-}" ]] || die "--backup-dir requires a non-empty path"
      BACKUP_DIR="$2"
      shift 2
      ;;
    --service)
      [[ -n "${2:-}" ]] || die "--service requires a non-empty name"
      SERVICE_NAME="$2"
      shift 2
      ;;
    --no-restart)
      RESTART_SERVICE=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

[[ "${EUID:-$(id -u)}" -eq 0 ]] || die "please run as root: sudo bash ${SCRIPT_NAME}"
command -v sqlite3 >/dev/null 2>&1 || die "missing command: sqlite3"

[[ -f "$DB_PATH" ]] || die "database not found: $DB_PATH"
[[ -d "$UPDATES_DIR" ]] || die "updates dir not found: $UPDATES_DIR"

BACKUP_DIR="${BACKUP_DIR:-$(dirname "$DB_PATH")/backups}"
mkdir -p "$BACKUP_DIR"
backup_path="$BACKUP_DIR/memory-index.$(date +%Y%m%d-%H%M%S).db"

log "database: $DB_PATH"
log "updates: $UPDATES_DIR"
log "backup: $backup_path"

sqlite3 "$DB_PATH" ".backup '$backup_path'"

mapfile -t updates < <(find "$UPDATES_DIR" -maxdepth 1 -type f -name '*.sql' | sort)
if [[ "${#updates[@]}" -eq 0 ]]; then
  die "no update sql files found: $UPDATES_DIR"
fi

for update_sql in "${updates[@]}"; do
  log "apply: $(basename "$update_sql")"
  sqlite3 "$DB_PATH" < "$update_sql"
done

for table_name in user_memories memory_vectors; do
  exists="$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='${table_name}';")"
  [[ "$exists" == "1" ]] || die "table still missing after repair: $table_name"
done

log "schema repaired"

if [[ "$RESTART_SERVICE" -eq 1 ]]; then
  if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files "$SERVICE_NAME" >/dev/null 2>&1; then
    log "restart service: $SERVICE_NAME"
    systemctl restart "$SERVICE_NAME"
  else
    log "skip restart: systemd service not found: $SERVICE_NAME"
  fi
fi

log "done"
