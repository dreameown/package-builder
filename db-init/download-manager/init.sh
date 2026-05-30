#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DB_PATH="${1:-${DOWNLOAD_MANAGER_DB_PATH:-}}"

if [[ -z "$DB_PATH" ]]; then
  echo "usage: $0 /path/to/download-manager.sqlite3" >&2
  echo "or set DOWNLOAD_MANAGER_DB_PATH" >&2
  exit 2
fi

mkdir -p "$(dirname "$DB_PATH")"
sqlite3 "$DB_PATH" < "$SCRIPT_DIR/schema.sql"
