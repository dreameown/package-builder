#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BASE_COMPOSE="$SCRIPT_DIR/docker-compose.yml"
MAC_COMPOSE="$SCRIPT_DIR/docker-compose.dev-macos.yml"
SOURCE_COMPOSE="$SCRIPT_DIR/docker-compose.dev-macos-source.yml"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/dev-macos.env}"
ACTION="${ACTION:-up}"
DOCKER_CONFIG_FALLBACK_DIR="$SCRIPT_DIR/.docker-dev-no-credhelper"

SERVICES=(
  nas-mm-gateway
  core-meta-module
  context-gate-module
  animal-pipeline-module
  animal-model-service
  thumbnail-module
  mm-index-module
  text-index-module
  memory-index-module
  doc-ocr-module
  doc-postprocess-module
)

SOURCE_MODE=0

usage() {
  cat <<'USAGE'
usage: bash dev-macos-mm-index.sh [options]

Options:
  --action <up|build|down|ps|logs>     default: up
  --env-file <path>                    default: ./dev-macos.env
  --services "<s1 s2 ...>"             optional, default all mm-index services
  -h, --help                           show this help

Examples:
  cp dev-macos.env.example dev-macos.env
  bash dev-macos-mm-index.sh --action build
  bash dev-macos-mm-index.sh --action up
  bash dev-macos-mm-index.sh --action logs --services "mm-index-module"
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --action) ACTION="${2:-}"; shift 2 ;;
    --env-file) ENV_FILE="${2:-}"; shift 2 ;;
    --services)
      # shellcheck disable=SC2206
      SERVICES=( ${2:-} ); shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

if docker compose version >/dev/null 2>&1; then
  COMPOSE_CMD=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE_CMD=(docker-compose)
else
  echo "docker compose is required" >&2
  exit 1
fi

if [[ ! -f "$BASE_COMPOSE" || ! -f "$MAC_COMPOSE" ]]; then
  echo "compose files missing under: $SCRIPT_DIR" >&2
  exit 1
fi

if [[ ! -f "$ENV_FILE" ]]; then
  echo "env file not found: $ENV_FILE" >&2
  echo "tip: cp \"$SCRIPT_DIR/dev-macos.env.example\" \"$SCRIPT_DIR/dev-macos.env\"" >&2
  exit 1
fi

# In some local shells, docker config uses credsStore=desktop but helper binary
# is unavailable (e.g. "docker-credential-desktop" missing in PATH).
# For local dev build/pull of public images, fallback to a minimal docker config.
setup_docker_config_fallback_if_needed() {
  local user_cfg="${HOME}/.docker/config.json"
  local colima_sock="${HOME}/.colima/default/docker.sock"
  if [[ ! -f "$user_cfg" ]]; then
    return 0
  fi
  if ! grep -q '"credsStore"[[:space:]]*:[[:space:]]*"desktop"' "$user_cfg"; then
    return 0
  fi
  if command -v docker-credential-desktop >/dev/null 2>&1; then
    return 0
  fi

  mkdir -p "$DOCKER_CONFIG_FALLBACK_DIR"
  cat > "$DOCKER_CONFIG_FALLBACK_DIR/config.json" <<'EOF'
{
  "auths": {}
}
EOF
  export DOCKER_CONFIG="$DOCKER_CONFIG_FALLBACK_DIR"
  # Fallback config has no contexts metadata. Prefer direct socket endpoint.
  if [[ -S "$colima_sock" ]]; then
    export DOCKER_HOST="unix://$colima_sock"
    unset DOCKER_CONTEXT
  fi
  echo "[dev-macos-mm-index] docker-credential-desktop not found, use fallback DOCKER_CONFIG=$DOCKER_CONFIG"
}

detect_source_mode() {
  if [[ ! -d "$SCRIPT_DIR/nas-mm-modules" && -f "$SOURCE_COMPOSE" ]]; then
    SOURCE_MODE=1
  else
    SOURCE_MODE=0
  fi
}

# shellcheck disable=SC1090
source "$ENV_FILE"
setup_docker_config_fallback_if_needed
detect_source_mode

mkdir -p \
  "${MM_DEV_MNT_DATA:-$SCRIPT_DIR/.dev-data/mnt-data}" \
  "${MM_DEV_VAR_LIB_NAS:-$SCRIPT_DIR/.dev-data/var-lib-nas}" \
  "${MM_DEV_MM_GATEWAY:-$SCRIPT_DIR/.dev-data/var-lib-nas/mm-gateway}" \
  "${MM_DEV_MM_INDEX:-$SCRIPT_DIR/.dev-data/var-lib-nas/mm-index}" \
  "${MM_DEV_VAR_RUN_NAS:-$SCRIPT_DIR/.dev-data/var-run-nas}" \
  "${MM_DEV_DATA_TANK:-$SCRIPT_DIR/.dev-data/data-tank}"

run_compose() {
  local -a compose_files=(
    -f "$BASE_COMPOSE"
    -f "$MAC_COMPOSE"
  )
  # In source workspace, build contexts live under ../../server-data-service.
  # In offline bundle, contexts are already copied under ./nas-mm-gateway and ./nas-mm-modules.
  if [[ ! -d "$SCRIPT_DIR/nas-mm-modules" && -f "$SOURCE_COMPOSE" ]]; then
    SOURCE_MODE=1
    compose_files+=( -f "$SOURCE_COMPOSE" )
  fi
  "${COMPOSE_CMD[@]}" \
    --env-file "$ENV_FILE" \
    "${compose_files[@]}" \
    "$@"
}

build_source_go_binaries_if_needed() {
  if [[ "$SOURCE_MODE" != "1" ]]; then
    return 0
  fi
  if ! command -v go >/dev/null 2>&1; then
    echo "[dev-macos-mm-index] go is required in source mode" >&2
    exit 1
  fi
  # Some environments default GOPROXY to goproxy.io which may be flaky.
  # Keep this local to the dev script (do not touch global Go env).
  if [[ -z "${GOPROXY:-}" ]]; then
    export GOPROXY="https://proxy.golang.org,direct"
  fi

  local project_root mm_gateway mm_modules goos goarch platform
  project_root="$(cd "$SCRIPT_DIR/../.." && pwd)"
  mm_gateway="$project_root/server-data-service/nas-mm-gateway"
  mm_modules="$project_root/server-data-service/nas-mm-modules"
  platform="${MM_DOCKER_DEV_PLATFORM:-linux/arm64/v8}"
  goos="${platform%%/*}"
  goarch="${platform#*/}"
  goarch="${goarch%%/*}"
  case "$goarch" in
    aarch64) goarch="arm64" ;;
    x86_64) goarch="amd64" ;;
  esac

  echo "[dev-macos-mm-index] source mode: build Go binaries for ${goos}/${goarch}"

  mkdir -p "$mm_gateway/bin"
  (cd "$mm_gateway" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath -ldflags="-s -w" -o "bin/nas-mm-gateway" ./cmd/gateway)

  mkdir -p "$mm_modules/context-gate-module/bin"
  (cd "$mm_modules/context-gate-module" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath -ldflags="-s -w" -o "bin/context-gate-module" ./cmd/context-gate)

  mkdir -p "$mm_modules/core-meta-module/bin"
  (cd "$mm_modules/core-meta-module" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath -ldflags="-s -w" -o "bin/core-meta-module" ./cmd/core-meta)

  mkdir -p "$mm_modules/thumbnail-module/bin"
  (cd "$mm_modules/thumbnail-module" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath -ldflags="-s -w" -o "bin/thumbnail-module" ./cmd/thumbnail)

  mkdir -p "$mm_modules/animal-pipeline-module/bin"
  (cd "$mm_modules/animal-pipeline-module" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath -ldflags="-s -w" -o "bin/animal-pipeline-module" ./cmd/animal-pipeline)

  mkdir -p "$mm_modules/mm-index-module/bin"
  (cd "$mm_modules/mm-index-module" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath -ldflags="-s -w" -o "bin/mm-index-module" ./cmd/mm-index)

  mkdir -p "$mm_modules/text-index-module/bin"
  (cd "$mm_modules/text-index-module" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath -ldflags="-s -w" -o "bin/text-index-module" ./cmd/text-index)

  mkdir -p "$mm_modules/memory-index-module/bin"
  (cd "$mm_modules/memory-index-module" && GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath -ldflags="-s -w" -o "bin/memory-index-module" ./cmd/memory-index)
}

build_services() {
  # Some Docker Desktop setups do not have buildx plugin; fallback to classic builder.
  build_source_go_binaries_if_needed
  if docker buildx version >/dev/null 2>&1; then
    run_compose build --parallel "${SERVICES[@]}"
  else
    echo "[dev-macos-mm-index] buildx not found, fallback to classic docker build"
    DOCKER_BUILDKIT=0 COMPOSE_DOCKER_CLI_BUILD=0 run_compose build "${SERVICES[@]}"
  fi
}

case "$ACTION" in
  build)
    build_services
    ;;
  up)
    build_services
    run_compose up -d --force-recreate "${SERVICES[@]}"
    ;;
  down)
    run_compose down
    ;;
  ps)
    run_compose ps
    ;;
  logs)
    run_compose logs -f "${SERVICES[@]}"
    ;;
  *)
    echo "invalid --action: $ACTION (expected up|build|down|ps|logs)" >&2
    exit 2
    ;;
esac
