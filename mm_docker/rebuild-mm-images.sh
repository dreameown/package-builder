#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STACK_ROOT="${STACK_ROOT:-$SCRIPT_DIR}"
COMPOSE_FILE="${COMPOSE_FILE:-$STACK_ROOT/docker-compose.yml}"
SOURCE_PROFILE="${SOURCE_PROFILE:-cn}"

# rebuild mode:
# - keep: do not build any image, directly up --no-build
# - all: build all services, then up --no-build
# - selected: build only selected services, then up --no-build
MODE="${MODE:-keep}"
SELECTED_SERVICES="${SELECTED_SERVICES:-}"
ACTION="${ACTION:-up}"

usage() {
  cat <<'USAGE'
usage: bash rebuild-mm-images.sh [options]

Options:
  --action <up|build|down|ps>         default: up
  --mode <keep|all|selected>          image handling mode (default: keep)
  --services "<svc1 svc2 ...>"        services to rebuild when --mode selected
  --source-profile <cn|global>        source mirror profile (default: cn)
  --stack-root <path>                 folder containing docker-compose.yml
  --compose-file <path>               override compose file path
  -h, --help                          show this help

Examples:
  # 1) Keep current local images, just recreate containers
  bash rebuild-mm-images.sh --mode keep

  # 2) Rebuild all images
  bash rebuild-mm-images.sh --mode all

  # 3) Rebuild only some images
  bash rebuild-mm-images.sh --mode selected --services "mm-index-module text-index-module"

  # 4) Build only (do not up)
  bash rebuild-mm-images.sh --action build --mode selected --services "nas-mm-gateway"
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --action) ACTION="${2:-}"; shift 2 ;;
    --mode) MODE="${2:-}"; shift 2 ;;
    --services) SELECTED_SERVICES="${2:-}"; shift 2 ;;
    --source-profile) SOURCE_PROFILE="${2:-}"; shift 2 ;;
    --stack-root) STACK_ROOT="${2:-}"; shift 2 ;;
    --compose-file) COMPOSE_FILE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

if [[ -f "$SCRIPT_DIR/source-profile.sh" ]]; then
  # shellcheck source=source-profile.sh
  source "$SCRIPT_DIR/source-profile.sh"
elif [[ -f "$SCRIPT_DIR/../apps/nas-mm-docker/source-profile.sh" ]]; then
  # shellcheck source=../apps/nas-mm-docker/source-profile.sh
  source "$SCRIPT_DIR/../apps/nas-mm-docker/source-profile.sh"
fi
if declare -F apply_source_profile_defaults >/dev/null 2>&1; then
  apply_source_profile_defaults
else
  echo "[mm-images][warn] source-profile.sh not found; using existing environment defaults" >&2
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

declare -a ALL_SERVICES=(
  "nas-mm-gateway"
  "context-gate-module"
  "core-meta-module"
  "face-pipeline-module"
  "animal-pipeline-module"
  "video-pipeline-module"
  "face-model-service"
  "animal-model-service"
  "thumbnail-module"
  "mm-index-module"
  "text-index-module"
  "memory-index-module"
  "doc-ocr-module"
  "doc-postprocess-module"
)

is_valid_service() {
  local s="$1"
  local x
  for x in "${ALL_SERVICES[@]}"; do
    [[ "$x" == "$s" ]] && return 0
  done
  return 1
}

parse_selected_services() {
  local raw="$1"
  local out=()
  local item
  # shellcheck disable=SC2206
  local split=( $raw )
  for item in "${split[@]}"; do
    if ! is_valid_service "$item"; then
      echo "invalid service: $item" >&2
      echo "allowed services: ${ALL_SERVICES[*]}" >&2
      exit 2
    fi
    out+=( "$item" )
  done
  if (( ${#out[@]} == 0 )); then
    echo "--mode selected requires --services" >&2
    exit 2
  fi
  printf '%s\n' "${out[@]}"
}

run_compose() {
  "${COMPOSE_CMD[@]}" -f "$COMPOSE_FILE" "$@"
}

build_face_model_base_if_needed() {
  local need=0
  case "$MODE" in
    all) need=1 ;;
    selected)
      if [[ " ${SELECTED_SERVICES} " == *" face-model-service "* ]]; then
        need=1
      fi
      ;;
  esac
  if [[ "$need" != "1" ]]; then
    return
  fi
  local base_image="${MM_DOCKER_FACE_MODEL_BASE_IMAGE:-face-model-service-base:local}"
  echo "[mm-images] building face model base image: ${base_image}"
  docker build \
    --build-arg "APT_MIRROR=${MM_DOCKER_APT_MIRROR:-}" \
    --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
    --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
    -f "${STACK_ROOT}/nas-mm-modules/face-model-service/Dockerfile.base" \
    -t "${base_image}" \
    "${STACK_ROOT}/nas-mm-modules/face-model-service"
}

run_build_by_mode() {
  export DOCKER_BUILDKIT="${DOCKER_BUILDKIT:-1}"
  export COMPOSE_DOCKER_CLI_BUILD="${COMPOSE_DOCKER_CLI_BUILD:-1}"

  if [[ -z "${MM_APP_BUILD_ID:-}" ]]; then
    MM_APP_BUILD_ID="$(date +%Y%m%d%H%M%S)"
  fi
  export MM_APP_BUILD_ID
  echo "[mm-images] MM_APP_BUILD_ID=${MM_APP_BUILD_ID}"
  echo "[mm-images] SOURCE_PROFILE=${SOURCE_PROFILE}"
  echo "[mm-images] DOCKER_BUILDKIT=${DOCKER_BUILDKIT} COMPOSE_DOCKER_CLI_BUILD=${COMPOSE_DOCKER_CLI_BUILD}"
  build_face_model_base_if_needed

  case "$MODE" in
    keep)
      echo "[mm-images] mode=keep: skip image build"
      ;;
    all)
      echo "[mm-images] mode=all: rebuilding all services"
      run_compose build --parallel "${ALL_SERVICES[@]}"
      ;;
    selected)
      mapfile -t services < <(parse_selected_services "$SELECTED_SERVICES")
      echo "[mm-images] mode=selected: rebuilding ${services[*]}"
      run_compose build --parallel "${services[@]}"
      ;;
    *)
      echo "invalid --mode: $MODE (expected keep|all|selected)" >&2
      exit 2
      ;;
  esac
}

case "$ACTION" in
  build)
    run_build_by_mode
    ;;
  up)
    run_build_by_mode
    run_compose up -d --no-build --force-recreate --remove-orphans
    ;;
  down)
    run_compose down
    ;;
  ps)
    run_compose ps
    ;;
  *)
    echo "invalid --action: $ACTION (expected up|build|down|ps)" >&2
    exit 2
    ;;
esac
