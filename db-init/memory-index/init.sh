#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DB_PATH="${1:-${MEMORY_INDEX_DB_PATH:-}}"

if [[ -z "$DB_PATH" ]]; then
  echo "usage: $0 /path/to/memory-index.sqlite3" >&2
  echo "or set MEMORY_INDEX_DB_PATH" >&2
  exit 2
fi

mkdir -p "$(dirname "$DB_PATH")"
sqlite3 "$DB_PATH" < "$SCRIPT_DIR/schema.sql"

if [[ -d "$SCRIPT_DIR/updates" ]]; then
  while IFS= read -r update_sql; do
    sqlite3 "$DB_PATH" < "$update_sql"
  done < <(find "$SCRIPT_DIR/updates" -maxdepth 1 -type f -name '*.sql' | sort)
fi
