#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DB_PATH="${1:-${MM_INDEX_DB_PATH:-}}"

if [[ -z "$DB_PATH" ]]; then
  echo "usage: $0 /path/to/mm-index.db" >&2
  echo "or set MM_INDEX_DB_PATH" >&2
  exit 2
fi

mkdir -p "$(dirname "$DB_PATH")"
sqlite3 -bail "$DB_PATH" < "$SCRIPT_DIR/schema.sql" >/dev/null
