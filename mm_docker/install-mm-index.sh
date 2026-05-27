#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "please run as root" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STACK_ROOT="${STACK_ROOT:-/opt/nas-stack/apps/nas-mm-docker}"
REBUILD_MODE="${MM_INDEX_REBUILD_MODE:-selected}"
SERVICES="${MM_INDEX_SERVICES:-nas-mm-gateway core-meta-module context-gate-module face-pipeline-module animal-pipeline-module video-pipeline-module thumbnail-module mm-index-module text-index-module memory-index-module doc-postprocess-module}"

usage() {
  cat <<'USAGE'
usage: sudo bash install-mm-index.sh [options]

Options:
  --stack-root <path>       install/update nas-mm-docker stack here
  --mode <keep|selected|all>
                            image rebuild mode; default selected
  --services "<services>"   services to rebuild when mode=selected
  -h, --help                show this help

Environment:
  STACK_ROOT                default /opt/nas-stack/apps/nas-mm-docker
  MM_INDEX_REBUILD_MODE     default selected
  MM_INDEX_SERVICES         default mm gateway/index/pipeline services
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --stack-root) STACK_ROOT="${2:-}"; shift 2 ;;
    --mode) REBUILD_MODE="${2:-}"; shift 2 ;;
    --services) SERVICES="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

if [[ -z "$STACK_ROOT" ]]; then
  echo "--stack-root must not be empty" >&2
  exit 2
fi

if docker compose version >/dev/null 2>&1; then
  COMPOSE_CMD=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE_CMD=(docker-compose)
else
  echo "docker compose is required" >&2
  exit 1
fi

find_source_stack() {
  local candidate
  for candidate in \
    "$SCRIPT_DIR/../apps/nas-mm-docker" \
    "$SCRIPT_DIR" \
    "$(pwd)/apps/nas-mm-docker"; do
    if [[ -f "$candidate/docker-compose.yml" && -d "$candidate/nas-mm-gateway" && -d "$candidate/nas-mm-modules" ]]; then
      cd "$candidate" && pwd -P
      return 0
    fi
  done
  return 1
}

SOURCE_STACK="$(find_source_stack)" || {
  echo "cannot find apps/nas-mm-docker next to this installer" >&2
  exit 1
}

mkdir -p "$STACK_ROOT"
SOURCE_REAL="$(cd "$SOURCE_STACK" && pwd -P)"
STACK_REAL="$(cd "$STACK_ROOT" && pwd -P)"

if [[ "$SOURCE_REAL" != "$STACK_REAL" ]]; then
  echo "[install-mm-index] sync stack: $SOURCE_REAL -> $STACK_ROOT"
  cp -R "$SOURCE_REAL/." "$STACK_ROOT/"
fi

chmod +x "$STACK_ROOT"/install-mm-docker.sh \
  "$STACK_ROOT"/rebuild-mm-images.sh \
  "$STACK_ROOT"/update-one-index-service.sh 2>/dev/null || true

if [[ -d "$STACK_ROOT/images" ]]; then
  shopt -s nullglob
  image_tars=( "$STACK_ROOT"/images/*.tar )
  shopt -u nullglob
  for tarfile in "${image_tars[@]:-}"; do
    [[ -f "$tarfile" ]] || continue
    echo "[install-mm-index] docker load: $tarfile"
    docker load -i "$tarfile" || echo "[install-mm-index][warn] docker load failed: $tarfile" >&2
  done
fi

if [[ "$REBUILD_MODE" == "selected" && -z "$SERVICES" ]]; then
  echo "--mode selected requires --services" >&2
  exit 2
fi

echo "[install-mm-index] rebuild mode: $REBUILD_MODE"
if [[ "$REBUILD_MODE" == "selected" ]]; then
  echo "[install-mm-index] services: $SERVICES"
  "$STACK_ROOT/rebuild-mm-images.sh" \
    --stack-root "$STACK_ROOT" \
    --compose-file "$STACK_ROOT/docker-compose.yml" \
    --mode selected \
    --services "$SERVICES" \
    --action up
else
  "$STACK_ROOT/rebuild-mm-images.sh" \
    --stack-root "$STACK_ROOT" \
    --compose-file "$STACK_ROOT/docker-compose.yml" \
    --mode "$REBUILD_MODE" \
    --action up
fi

echo "[install-mm-index] done"
