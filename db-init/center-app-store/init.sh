#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

: "${POSTGRES_USER:?missing POSTGRES_USER}"
: "${POSTGRES_PASSWORD:?missing POSTGRES_PASSWORD}"
: "${POSTGRES_HOST:=127.0.0.1}"
: "${POSTGRES_PORT:=5432}"
: "${CENTER_APP_STORE_DATABASE:?missing CENTER_APP_STORE_DATABASE}"

ADMIN_DB_URL="${POSTGRES_ADMIN_DATABASE_URL:-postgres://${POSTGRES_ADMIN_USER:-postgres}@${POSTGRES_HOST}:${POSTGRES_PORT}/postgres}"
APP_DB_URL="${CENTER_APP_STORE_DATABASE_URL:-postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${POSTGRES_HOST}:${POSTGRES_PORT}/${CENTER_APP_STORE_DATABASE}}"

psql "$ADMIN_DB_URL" -v ON_ERROR_STOP=1 \
  -v app_user="$POSTGRES_USER" \
  -v app_password="$POSTGRES_PASSWORD" \
  -v app_db="$CENTER_APP_STORE_DATABASE" <<'SQL'
SELECT format(
  'CREATE ROLE %I LOGIN PASSWORD %L',
  :'app_user',
  :'app_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user')\gexec

SELECT format('ALTER ROLE %I WITH PASSWORD %L', :'app_user', :'app_password')\gexec

SELECT format(
  'CREATE DATABASE %I OWNER %I',
  :'app_db',
  :'app_user'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'app_db')\gexec
SQL

psql "$APP_DB_URL" -v ON_ERROR_STOP=1 -f "$SCRIPT_DIR/schema.sql"
