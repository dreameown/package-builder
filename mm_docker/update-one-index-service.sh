#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STACK_ROOT="$SCRIPT_DIR"
COMPOSE_FILE="$STACK_ROOT/docker-compose.yml"
SERVICE=""
REBUILD_IMAGES=""
APP_BUILD_ID=""

declare -a ALLOWED_SERVICES=(
  "nas-mm-gateway"
  "context-gate-module"
  "core-meta-module"
  "face-pipeline-module"
  "animal-pipeline-module"
  "video-pipeline-module"
  "animal-model-service"
  "face-model-service"
  "thumbnail-module"
  "mm-index-module"
  "text-index-module"
  "memory-index-module"
  "doc-ocr-module"
  "doc-postprocess-module"
)

usage() {
  cat <<'USAGE'
usage: bash update-one-index-service.sh --service <name> --rebuild-images <0|1> [options]

Options:
  --service <name>              required, one index module service name
  --rebuild-images <0|1>        required, rebuild image before restart
  --app-build-id <id>           optional app build id for image rebuild
  --stack-root <path>           folder containing docker-compose.yml
  --compose-file <path>         override compose file path
  -h, --help                    show this help

Examples:
  bash update-one-index-service.sh --service nas-mm-gateway --rebuild-images 1
  bash update-one-index-service.sh --service mm-index-module --rebuild-images 0
USAGE
}

is_valid_service() {
  local svc="$1"
  local x
  for x in "${ALLOWED_SERVICES[@]}"; do
    if [[ "$x" == "$svc" ]]; then
      return 0
    fi
  done
  return 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --service) SERVICE="${2:-}"; shift 2 ;;
    --rebuild-images) REBUILD_IMAGES="${2:-}"; shift 2 ;;
    --app-build-id) APP_BUILD_ID="${2:-}"; shift 2 ;;
    --stack-root) STACK_ROOT="${2:-}"; shift 2 ;;
    --compose-file) COMPOSE_FILE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

if [[ -z "$SERVICE" ]]; then
  echo "--service is required" >&2
  usage
  exit 2
fi

if [[ -z "$REBUILD_IMAGES" ]]; then
  echo "--rebuild-images is required" >&2
  usage
  exit 2
fi

if ! is_valid_service "$SERVICE"; then
  echo "invalid service: $SERVICE" >&2
  echo "allowed services: ${ALLOWED_SERVICES[*]}" >&2
  exit 2
fi

if [[ "$REBUILD_IMAGES" != "0" && "$REBUILD_IMAGES" != "1" ]]; then
  echo "--rebuild-images must be 0 or 1" >&2
  exit 2
fi

if [[ ! -f "$COMPOSE_FILE" ]]; then
  echo "compose file not found: $COMPOSE_FILE" >&2
  exit 1
fi

if docker compose version >/dev/null 2>&1; then
  COMPOSE_CMD=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE_CMD=(docker-compose)
else
  echo "docker compose is required" >&2
  exit 1
fi

log() { echo "[update-one-index-service] $*"; }

run_compose() {
  "${COMPOSE_CMD[@]}" -f "$COMPOSE_FILE" "$@"
}

if [[ "$REBUILD_IMAGES" == "1" ]]; then
  export DOCKER_BUILDKIT=1
  export COMPOSE_DOCKER_CLI_BUILD=1
  if [[ -z "$APP_BUILD_ID" ]]; then
    APP_BUILD_ID="$(date +%Y%m%d%H%M%S)"
  fi
  export MM_APP_BUILD_ID="$APP_BUILD_ID"
  log "DOCKER_BUILDKIT=$DOCKER_BUILDKIT COMPOSE_DOCKER_CLI_BUILD=$COMPOSE_DOCKER_CLI_BUILD"
  log "MM_APP_BUILD_ID=$MM_APP_BUILD_ID"
  log "building image for service: $SERVICE"
  run_compose build "$SERVICE"
else
  log "skip image rebuild (REBUILD_IMAGES=$REBUILD_IMAGES)"
fi

log "rolling restart service: $SERVICE"
run_compose up -d --no-build --force-recreate "$SERVICE"
log "done."
