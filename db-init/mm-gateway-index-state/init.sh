#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DB_PATH="${1:-${MM_GATEWAY_INDEX_STATE_DB_PATH:-}}"

if [[ -z "$DB_PATH" ]]; then
  echo "usage: $0 /path/to/mm-gateway-index-state.sqlite3" >&2
  echo "or set MM_GATEWAY_INDEX_STATE_DB_PATH" >&2
  exit 2
fi

mkdir -p "$(dirname "$DB_PATH")"
sqlite3 "$DB_PATH" < "$SCRIPT_DIR/schema.sql"
