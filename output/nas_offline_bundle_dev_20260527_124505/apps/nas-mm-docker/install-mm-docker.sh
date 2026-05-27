#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "please run as root" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STACK_ROOT="/opt/nas-stack/apps/nas-mm-docker"
SOURCE_PROFILE="${SOURCE_PROFILE:-cn}"
MM_DOCKER_ALLOW_PULL_VALUE="${MM_DOCKER_ALLOW_PULL:-0}"
MM_DOCKER_IMAGE_PREFIX_VALUE="${MM_DOCKER_IMAGE_PREFIX:-}"
# Runtime/systemd defaults: keep boot and service restart fast. Install-time
# rebuild is controlled separately below.
MM_DOCKER_REBUILD_IMAGES_VALUE="${MM_DOCKER_REBUILD_IMAGES:-0}"
MM_DOCKER_REBUILD_MODE_VALUE="${MM_DOCKER_REBUILD_MODE:-}"
MM_DOCKER_REBUILD_SERVICES_VALUE="${MM_DOCKER_REBUILD_SERVICES:-}"
DEFAULT_INSTALL_REBUILD_SERVICES="nas-mm-gateway core-meta-module context-gate-module face-pipeline-module animal-pipeline-module video-pipeline-module thumbnail-module mm-index-module text-index-module memory-index-module doc-postprocess-module"
MM_DOCKER_INSTALL_REBUILD_MODE_VALUE="${MM_DOCKER_INSTALL_REBUILD_MODE:-selected}"
MM_DOCKER_INSTALL_REBUILD_SERVICES_VALUE="${MM_DOCKER_INSTALL_REBUILD_SERVICES:-$DEFAULT_INSTALL_REBUILD_SERVICES}"
MM_DOCKER_PRUNE_BUILD_CACHE_VALUE="${MM_DOCKER_PRUNE_BUILD_CACHE:-1}"
MM_DOCKER_PRUNE_BUILD_CACHE_UNTIL_VALUE="${MM_DOCKER_PRUNE_BUILD_CACHE_UNTIL:-720h}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --stack-root)
      STACK_ROOT="${2:-}"; shift 2 ;;
    --allow-online-pull)
      MM_DOCKER_ALLOW_PULL_VALUE="${2:-}"; shift 2 ;;
    --image-prefix)
      MM_DOCKER_IMAGE_PREFIX_VALUE="${2:-}"; shift 2 ;;
    --rebuild-images)
      MM_DOCKER_REBUILD_IMAGES_VALUE="${2:-}"; shift 2 ;;
    --install-rebuild-mode)
      MM_DOCKER_INSTALL_REBUILD_MODE_VALUE="${2:-}"; shift 2 ;;
    --install-rebuild-services)
      MM_DOCKER_INSTALL_REBUILD_SERVICES_VALUE="${2:-}"; shift 2 ;;
    --prune-build-cache)
      MM_DOCKER_PRUNE_BUILD_CACHE_VALUE="${2:-}"; shift 2 ;;
    --prune-build-cache-until)
      MM_DOCKER_PRUNE_BUILD_CACHE_UNTIL_VALUE="${2:-}"; shift 2 ;;
    --source-profile)
      SOURCE_PROFILE="${2:-}"; shift 2 ;;
    -h|--help)
      cat <<USAGE
usage: $0 [--stack-root <path>] [--allow-online-pull <0|1>] [--image-prefix <registry/prefix>] [--rebuild-images <0|1>] [--install-rebuild-mode <keep|selected|all>] [--install-rebuild-services "<services>"] [--prune-build-cache <0|1>] [--prune-build-cache-until <duration>] [--source-profile <cn|global>]

Examples:
  sudo bash install-mm-docker.sh
  sudo bash install-mm-docker.sh --source-profile global
  sudo bash install-mm-docker.sh --allow-online-pull 1 --image-prefix registry.cn-hangzhou.aliyuncs.com/your-namespace
  sudo bash install-mm-docker.sh --rebuild-images 0
  sudo bash install-mm-docker.sh --install-rebuild-mode selected
  sudo bash install-mm-docker.sh --prune-build-cache-until 168h
USAGE
      exit 0 ;;
    *)
      # Backward compatible: first positional arg means stack root.
      if [[ "$STACK_ROOT" == "/opt/nas-stack/apps/nas-mm-docker" ]]; then
        STACK_ROOT="$1"; shift
      else
        echo "unknown arg: $1" >&2
        exit 2
      fi
      ;;
  esac
done

if [[ -f "$SCRIPT_DIR/source-profile.sh" ]]; then
  # shellcheck source=source-profile.sh
  source "$SCRIPT_DIR/source-profile.sh"
elif [[ -f "$SCRIPT_DIR/../../scripts/source-profile.sh" ]]; then
  # shellcheck source=../../scripts/source-profile.sh
  source "$SCRIPT_DIR/../../scripts/source-profile.sh"
fi
if declare -F apply_source_profile_defaults >/dev/null 2>&1; then
  apply_source_profile_defaults
else
  echo "[install-mm-docker][warn] source-profile.sh not found; using existing environment defaults" >&2
fi
echo "[install-mm-docker] source profile: ${SOURCE_PROFILE}"

SCRIPT_REAL="$(cd "$SCRIPT_DIR" && pwd -P)"
mkdir -p "$STACK_ROOT"
STACK_REAL="$(cd "$STACK_ROOT" && pwd -P)"

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required" >&2
  exit 1
fi

if docker compose version >/dev/null 2>&1; then
  COMPOSE_CMD="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE_CMD="docker-compose"
else
  echo "docker compose plugin is required" >&2
  exit 1
fi

# Try to load prebuilt images (offline bundle).
# Convention: place one or more tar files under $STACK_ROOT/images/*.tar
# Parallelism: MAX_PARALLEL_DOCKER_LOAD (default 3); set to 1 for strictly sequential load.
load_offline_images_best_effort() {
  local images_dir="${STACK_ROOT}/images"
  [[ -d "$images_dir" ]] || return 0

  shopt -s nullglob
  local tars=( "$images_dir"/*.tar )
  shopt -u nullglob

  (( ${#tars[@]} > 0 )) || return 0

  echo "[install-mm-docker] found offline image tar(s) under: $images_dir"
  local max_load_jobs="${MAX_PARALLEL_DOCKER_LOAD:-3}"
  (( max_load_jobs >= 1 )) || max_load_jobs=1
  local -a pids=()
  local tarfile
  for tarfile in "${tars[@]}"; do
    while (( ${#pids[@]} >= max_load_jobs )); do
      wait "${pids[0]}" || true
      pids=( "${pids[@]:1}" )
    done
    echo "[install-mm-docker] docker load: $tarfile"
    ( docker load -i "$tarfile" || echo "[install-mm-docker][warn] docker load failed: $tarfile" >&2 ) &
    pids+=($!)
  done
  for pid in "${pids[@]}"; do wait "$pid" || true; done
}

run_install_time_rebuild() {
  local mode="$MM_DOCKER_INSTALL_REBUILD_MODE_VALUE"
  local services="$MM_DOCKER_INSTALL_REBUILD_SERVICES_VALUE"

  case "$mode" in
    ""|keep)
      echo "[install-mm-docker] install-time rebuild skipped (mode=${mode:-keep})"
      return 0
      ;;
    selected)
      if [[ -z "$services" ]]; then
        echo "[install-mm-docker] MM_DOCKER_INSTALL_REBUILD_SERVICES is required when install rebuild mode is selected" >&2
        exit 2
      fi
      echo "[install-mm-docker] install-time rebuild selected images: $services"
      ;;
    all)
      echo "[install-mm-docker] install-time rebuild all images"
      ;;
    *)
      echo "[install-mm-docker] invalid MM_DOCKER_INSTALL_REBUILD_MODE=$mode (expected keep|selected|all)" >&2
      exit 2
      ;;
  esac

  export DOCKER_BUILDKIT="${DOCKER_BUILDKIT:-1}"
  export COMPOSE_DOCKER_CLI_BUILD="${COMPOSE_DOCKER_CLI_BUILD:-1}"
  if [[ -z "${MM_APP_BUILD_ID:-}" ]]; then
    MM_APP_BUILD_ID="$(date +%Y%m%d%H%M%S)"
  fi
  export MM_APP_BUILD_ID

  if [[ "$mode" == "selected" ]]; then
    eval "$COMPOSE_CMD -f \"$STACK_ROOT/docker-compose.yml\" build --parallel $services"
  else
    eval "$COMPOSE_CMD -f \"$STACK_ROOT/docker-compose.yml\" build --parallel"
  fi
}

prune_old_build_cache_best_effort() {
  if [[ "$MM_DOCKER_PRUNE_BUILD_CACHE_VALUE" != "1" ]]; then
    echo "[install-mm-docker] docker build cache prune skipped"
    return 0
  fi
  if ! docker builder prune --help >/dev/null 2>&1; then
    echo "[install-mm-docker][warn] docker builder prune is unavailable; skipping build cache prune" >&2
    return 0
  fi

  local until="$MM_DOCKER_PRUNE_BUILD_CACHE_UNTIL_VALUE"
  echo "[install-mm-docker] pruning docker build cache older than $until"
  docker builder prune --force --filter "until=$until" \
    || echo "[install-mm-docker][warn] docker build cache prune failed (non-fatal)" >&2
}

# Build-time Go proxy settings for module images.
GOPROXY_VALUE="${GOPROXY:-https://proxy.golang.org,direct}"
GOSUMDB_VALUE="${GOSUMDB:-sum.golang.org}"

# Only copy files when source and target are different directories.
if [[ "$SCRIPT_REAL" != "$STACK_REAL" ]]; then
  cp -R "$SCRIPT_DIR/." "$STACK_ROOT/"
fi
chmod +x "$STACK_ROOT/install-mm-docker.sh"

# Ensure runtime configs exist.
for f in \
  "$STACK_ROOT/nas-mm-gateway/configs/bootstrap.example.json:$STACK_ROOT/nas-mm-gateway/configs/bootstrap.json" \
  "$STACK_ROOT/nas-mm-modules/context-gate-module/configs/config.example.json:$STACK_ROOT/nas-mm-modules/context-gate-module/configs/config.json" \
  "$STACK_ROOT/nas-mm-modules/core-meta-module/configs/config.example.json:$STACK_ROOT/nas-mm-modules/core-meta-module/configs/config.json" \
  "$STACK_ROOT/nas-mm-modules/animal-pipeline-module/configs/config.example.json:$STACK_ROOT/nas-mm-modules/animal-pipeline-module/configs/config.json" \
  "$STACK_ROOT/nas-mm-modules/thumbnail-module/configs/config.example.json:$STACK_ROOT/nas-mm-modules/thumbnail-module/configs/config.json" \
  "$STACK_ROOT/nas-mm-modules/text-index-module/configs/config.example.json:$STACK_ROOT/nas-mm-modules/text-index-module/configs/config.json" \
  "$STACK_ROOT/nas-mm-modules/memory-index-module/configs/config.example.json:$STACK_ROOT/nas-mm-modules/memory-index-module/configs/config.json"; do
  src="${f%%:*}"
  dst="${f##*:}"
  [[ -f "$dst" ]] || cp "$src" "$dst"
done

BOOTSTRAP_JSON="$STACK_ROOT/nas-mm-gateway/configs/bootstrap.json"
if [[ -f "$BOOTSTRAP_JSON" ]]; then
  # Keep gateway bootstrap socket path unified to /run/nas.
  sed -i 's#/var/run/nas/nas-config.sock#/run/nas/nas-config.sock#g' "$BOOTSTRAP_JSON" || true
fi

if [[ -f /opt/nas-stack/apps/ai-system/config/runtime.env ]]; then
  set -a
  # shellcheck source=/dev/null
  source /opt/nas-stack/apps/ai-system/config/runtime.env
  set +a
fi
NAS_AI_MODEL_ROOT_HOST="${NAS_AI_MODEL_ROOT_HOST:-/opt/nas/system/nas-ai/models}"
mkdir -p \
  "$NAS_AI_MODEL_ROOT_HOST/private/animal-main" \
  "$NAS_AI_MODEL_ROOT_HOST/private/animal-main/.hf/transformers"

load_offline_images_best_effort
run_install_time_rebuild
prune_old_build_cache_best_effort

mkdir -p "$STACK_ROOT/scripts"
cat > "$STACK_ROOT/scripts/wait-nas-config-socket.sh" <<'EOS'
#!/usr/bin/env bash
set -euo pipefail

# Unified nas-config socket path.
PRIMARY="${1:-/run/nas/nas-config.sock}"
MAX_WAIT_S="${2:-120}"

run_dir="${NAS_RUN_DIR:-/run/nas}"
candidates=( "$PRIMARY" "$run_dir/nas-config.sock" )

socket_ready() {
  local p
  for p in "${candidates[@]}"; do
    [[ -n "$p" && -S "$p" ]] && return 0
  done
  return 1
}

for i in $(seq 1 "$MAX_WAIT_S"); do
  socket_ready && exit 0
  sleep 1
done

echo "nas config socket not ready after ${MAX_WAIT_S}s (tried: ${candidates[*]})" >&2
exit 1
EOS
chmod +x "$STACK_ROOT/scripts/wait-nas-config-socket.sh"

cat > "$STACK_ROOT/scripts/wait-tcp-port.sh" <<'EOS'
#!/usr/bin/env bash
set -euo pipefail

ADDR="${1:-127.0.0.1:4222}"
MAX_WAIT_S="${2:-120}"

host="${ADDR%:*}"
port="${ADDR##*:}"
if [[ "$ADDR" == "$port" ]]; then
  host="127.0.0.1"
fi

for _ in $(seq 1 "$MAX_WAIT_S"); do
  if command -v nc >/dev/null 2>&1; then
    nc -z "$host" "$port" >/dev/null 2>&1 && exit 0
  else
    bash -c ":</dev/tcp/${host}/${port}" >/dev/null 2>&1 && exit 0
  fi
  sleep 1
done

echo "tcp port not ready after ${MAX_WAIT_S}s: ${host}:${port}" >&2
exit 1
EOS
chmod +x "$STACK_ROOT/scripts/wait-tcp-port.sh"

cat > "$STACK_ROOT/scripts/load-mm-images.sh" <<'EOS'
#!/usr/bin/env bash
set -euo pipefail

STACK_ROOT="${1:-/opt/nas-stack/apps/nas-mm-docker}"
ALLOW_PULL="${MM_DOCKER_ALLOW_PULL:-0}"
IMAGE_PREFIX="${MM_DOCKER_IMAGE_PREFIX:-}"
MAX_PARALLEL_DOCKER_LOAD="${MAX_PARALLEL_DOCKER_LOAD:-3}"

shopt -s nullglob
_tar_list=( "$STACK_ROOT"/images/*.tar )
shopt -u nullglob

max_jobs="$MAX_PARALLEL_DOCKER_LOAD"
[[ "$max_jobs" =~ ^[0-9]+$ ]] && (( max_jobs >= 1 )) || max_jobs=3
pids=()
for t in "${_tar_list[@]}"; do
  [[ -f "$t" ]] || continue
  while (( ${#pids[@]} >= max_jobs )); do
    wait "${pids[0]}" || true
    pids=( "${pids[@]:1}" )
  done
  echo "[load-mm-images] docker load: $t"
  ( docker load -i "$t" || echo "[load-mm-images][warn] docker load failed: $t" >&2 ) &
  pids+=($!)
done
for pid in "${pids[@]}"; do wait "$pid" || true; done

if [[ "$ALLOW_PULL" == "1" && -n "$IMAGE_PREFIX" ]]; then
  for img in \
    nas-mm-gateway:local \
    context-gate-module:local \
    core-meta-module:local \
    animal-pipeline-module:local \
    face-pipeline-module:local \
    video-pipeline-module:local \
    animal-model-service:local \
    face-model-service:local \
    thumbnail-module:local \
    mm-index-module:local \
    text-index-module:local \
    memory-index-module:local \
    doc-ocr-module:local \
    doc-postprocess-module:local; do
    remote="${IMAGE_PREFIX}/${img}"
    docker pull "$remote" && docker tag "$remote" "$img" || true
  done
fi
EOS
chmod +x "$STACK_ROOT/scripts/load-mm-images.sh"

cat > "$STACK_ROOT/scripts/manage-mm-stack.sh" <<'EOS'
#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-start}"
STACK_ROOT="${2:-/opt/nas-stack/apps/nas-mm-docker}"
COMPOSE_CMD="${3:-docker compose}"
AUTO_BUILD_MISSING_OCR="${MM_DOCKER_AUTO_BUILD_MISSING_OCR:-0}"
AUTO_BUILD_MISSING_MODEL_SERVICES="${MM_DOCKER_AUTO_BUILD_MISSING_MODEL_SERVICES:-0}"
BACKGROUND_BUILD_MISSING_HEAVY="${MM_DOCKER_BACKGROUND_BUILD_MISSING_HEAVY:-1}"
REBUILD_IMAGES="${MM_DOCKER_REBUILD_IMAGES:-0}"
REBUILD_MODE="${MM_DOCKER_REBUILD_MODE:-}"
REBUILD_SERVICES="${MM_DOCKER_REBUILD_SERVICES:-nas-mm-gateway core-meta-module context-gate-module face-pipeline-module animal-pipeline-module video-pipeline-module thumbnail-module mm-index-module text-index-module memory-index-module doc-postprocess-module}"
DEFERRED_HEAVY_SERVICES=()

if [[ -f /opt/nas-stack/apps/ai-system/config/runtime.env ]]; then
  set -a
  # shellcheck source=/dev/null
  source /opt/nas-stack/apps/ai-system/config/runtime.env
  set +a
fi

ensure_lightweight_images() {
  local missing=()
  local svc image
  local targets=(
    "nas-mm-gateway|nas-mm-gateway:local"
    "context-gate-module|context-gate-module:local"
    "core-meta-module|core-meta-module:local"
    "animal-pipeline-module|animal-pipeline-module:local"
    "face-pipeline-module|face-pipeline-module:local"
    "video-pipeline-module|video-pipeline-module:local"
    "thumbnail-module|thumbnail-module:local"
    "mm-index-module|mm-index-module:local"
    "text-index-module|text-index-module:local"
    "memory-index-module|memory-index-module:local"
    "doc-postprocess-module|doc-postprocess-module:local"
  )
  for item in "${targets[@]}"; do
    svc="${item%%|*}"
    image="${item##*|}"
    if ! docker image inspect "$image" >/dev/null 2>&1; then
      missing+=( "$svc" )
    fi
  done

  if (( ${#missing[@]} == 0 )); then
    return 0
  fi

  echo "[manage-mm-stack] building missing lightweight service images: ${missing[*]}" >&2
  eval "$COMPOSE_CMD -f \"$STACK_ROOT/docker-compose.yml\" build --parallel ${missing[*]}"
}

ensure_heavy_ocr_images() {
  local missing=()
  local svc image
  local targets=(
    "doc-ocr-module|doc-ocr-module:local"
  )
  for item in "${targets[@]}"; do
    svc="${item%%|*}"
    image="${item##*|}"
    if ! docker image inspect "$image" >/dev/null 2>&1; then
      missing+=( "$svc" )
    fi
  done

  if (( ${#missing[@]} == 0 )); then
    return 0
  fi

  if [[ "$AUTO_BUILD_MISSING_OCR" != "1" ]]; then
    echo "[manage-mm-stack] defer missing heavy OCR services: ${missing[*]}" >&2
    echo "[manage-mm-stack] preload images/*.tar or set MM_DOCKER_AUTO_BUILD_MISSING_OCR=1 to build in foreground" >&2
    DEFERRED_HEAVY_SERVICES+=( "${missing[@]}" )
    return 0
  fi

  echo "[manage-mm-stack] building missing heavy OCR services in parallel: ${missing[*]}" >&2
  eval "$COMPOSE_CMD -f \"$STACK_ROOT/docker-compose.yml\" build --parallel ${missing[*]}"
}

ensure_face_model_base_image() {
  local base_image="${MM_DOCKER_FACE_MODEL_BASE_IMAGE:-face-model-service-base:local}"
  if docker image inspect "$base_image" >/dev/null 2>&1; then
    return 0
  fi
  echo "[manage-mm-stack] building face model base image: $base_image" >&2
  docker build \
    --build-arg "APT_MIRROR=${MM_DOCKER_APT_MIRROR:-}" \
    --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
    --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
    -f "$STACK_ROOT/nas-mm-modules/face-model-service/Dockerfile.base" \
    -t "$base_image" \
    "$STACK_ROOT/nas-mm-modules/face-model-service"
}

ensure_model_service_images() {
  local missing=()
  local svc image
  local targets=(
    "animal-model-service|animal-model-service:local"
    "face-model-service|face-model-service:local"
  )
  for item in "${targets[@]}"; do
    svc="${item%%|*}"
    image="${item##*|}"
    if ! docker image inspect "$image" >/dev/null 2>&1; then
      missing+=( "$svc" )
    fi
  done

  if (( ${#missing[@]} == 0 )); then
    return 0
  fi

  if [[ "$AUTO_BUILD_MISSING_MODEL_SERVICES" != "1" ]]; then
    echo "[manage-mm-stack] defer missing heavy model services: ${missing[*]}" >&2
    echo "[manage-mm-stack] preload images/*.tar or set MM_DOCKER_AUTO_BUILD_MISSING_MODEL_SERVICES=1 to build in foreground" >&2
    DEFERRED_HEAVY_SERVICES+=( "${missing[@]}" )
    return 0
  fi

  if [[ " ${missing[*]} " == *" face-model-service "* ]]; then
    ensure_face_model_base_image
  fi

  echo "[manage-mm-stack] building missing model-service images in parallel: ${missing[*]}" >&2
  eval "$COMPOSE_CMD -f \"$STACK_ROOT/docker-compose.yml\" build --parallel ${missing[*]}"
}

start_available_services() {
  local services=(
    context-gate-module
    core-meta-module
    animal-pipeline-module
    face-pipeline-module
    video-pipeline-module
    thumbnail-module
    mm-index-module
    text-index-module
    memory-index-module
    doc-postprocess-module
  )
  local deferred=()
  local item svc image
  local heavy_targets=(
    "animal-model-service|animal-model-service:local"
    "face-model-service|face-model-service:local"
    "doc-ocr-module|doc-ocr-module:local"
  )

  for item in "${heavy_targets[@]}"; do
    svc="${item%%|*}"
    image="${item##*|}"
    if docker image inspect "$image" >/dev/null 2>&1; then
      services+=( "$svc" )
    else
      deferred+=( "$svc" )
    fi
  done

  if (( ${#deferred[@]} > 0 )); then
    echo "[manage-mm-stack] heavy services deferred until images are available: ${deferred[*]}" >&2
  fi
  if (( ${#DEFERRED_HEAVY_SERVICES[@]} > 0 )); then
    echo "[manage-mm-stack] deferred heavy services recorded: ${DEFERRED_HEAVY_SERVICES[*]}" >&2
  fi

  eval "$COMPOSE_CMD -f \"$STACK_ROOT/docker-compose.yml\" up -d --no-build --force-recreate --remove-orphans ${services[*]}"
  eval "$COMPOSE_CMD -f \"$STACK_ROOT/docker-compose.yml\" up -d --no-build --no-deps --force-recreate nas-mm-gateway"
}

build_deferred_heavy_services_background() {
  if (( ${#DEFERRED_HEAVY_SERVICES[@]} == 0 )); then
    return 0
  fi
  if [[ "$BACKGROUND_BUILD_MISSING_HEAVY" != "1" ]]; then
    echo "[manage-mm-stack] background heavy build disabled; deferred: ${DEFERRED_HEAVY_SERVICES[*]}" >&2
    return 0
  fi

  local log_dir="$STACK_ROOT/logs"
  local log_file="$log_dir/build-heavy-services.log"
  local services="${DEFERRED_HEAVY_SERVICES[*]}"
  local unit_name="nas-mm-docker-heavy-build-$(date +%s)"
  mkdir -p "$log_dir"
  echo "[manage-mm-stack] building missing heavy services slowly: $services (log: $log_file)" >&2

  if command -v systemd-run >/dev/null 2>&1; then
    systemd-run \
      --unit="$unit_name" \
      --collect \
      --description="NAS MM heavy image build" \
      --property=WorkingDirectory="$STACK_ROOT" \
      --property=StandardOutput=append:"$log_file" \
      --property=StandardError=append:"$log_file" \
      /bin/bash -lc '
        set -euo pipefail
        echo "[manage-mm-stack] $(date -Is) background heavy build start: '"$services"'"
        if [[ " '"$services"' " == *" face-model-service "* ]]; then
          base_image="${MM_DOCKER_FACE_MODEL_BASE_IMAGE:-face-model-service-base:local}"
          if ! docker image inspect "$base_image" >/dev/null 2>&1; then
            docker build \
              --build-arg "APT_MIRROR=${MM_DOCKER_APT_MIRROR:-}" \
              --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
              --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
              -f "'"$STACK_ROOT"'/nas-mm-modules/face-model-service/Dockerfile.base" \
              -t "$base_image" \
              "'"$STACK_ROOT"'/nas-mm-modules/face-model-service"
          fi
        fi
        '"$COMPOSE_CMD"' -f "'"$STACK_ROOT"'/docker-compose.yml" build --parallel '"$services"'
        '"$COMPOSE_CMD"' -f "'"$STACK_ROOT"'/docker-compose.yml" up -d --no-build --force-recreate '"$services"'
        echo "[manage-mm-stack] $(date -Is) background heavy build done: '"$services"'"
      ' >/dev/null
    return 0
  fi

  echo "[manage-mm-stack] systemd-run not found; building heavy services in foreground" >&2
  {
    echo "[manage-mm-stack] $(date -Is) foreground heavy build start: $services"
    if [[ " $services " == *" face-model-service "* ]]; then
      ensure_face_model_base_image
    fi
    eval "$COMPOSE_CMD -f \"$STACK_ROOT/docker-compose.yml\" build --parallel $services"
    eval "$COMPOSE_CMD -f \"$STACK_ROOT/docker-compose.yml\" up -d --no-build --force-recreate $services"
    echo "[manage-mm-stack] $(date -Is) foreground heavy build done: $services"
  } >>"$log_file" 2>&1
}

case "$ACTION" in
  start)
    if [[ -n "$REBUILD_MODE" && "$REBUILD_MODE" != "keep" ]]; then
      if [[ "$REBUILD_MODE" == "selected" ]]; then
        echo "[manage-mm-stack] rebuilding selected service images before start: $REBUILD_SERVICES" >&2
        eval "$COMPOSE_CMD -f \"$STACK_ROOT/docker-compose.yml\" build --parallel $REBUILD_SERVICES"
      elif [[ "$REBUILD_MODE" == "all" ]]; then
        echo "[manage-mm-stack] rebuilding all service images in parallel before start" >&2
        ensure_face_model_base_image
        eval "$COMPOSE_CMD -f \"$STACK_ROOT/docker-compose.yml\" build --parallel"
      else
        echo "[manage-mm-stack] invalid MM_DOCKER_REBUILD_MODE=$REBUILD_MODE (expected keep|selected|all)" >&2
        exit 2
      fi
    elif [[ "$REBUILD_IMAGES" == "1" ]]; then
      echo "[manage-mm-stack] rebuilding all service images in parallel before start" >&2
      ensure_face_model_base_image
      eval "$COMPOSE_CMD -f \"$STACK_ROOT/docker-compose.yml\" build --parallel"
    else
      ensure_lightweight_images
      ensure_model_service_images
      ensure_heavy_ocr_images
    fi
    # Offline bundles use mutable local tags (for example face-pipeline-module:local).
    # After docker load updates a tag, existing containers still point at the old
    # image ID unless compose recreates them. Missing heavy services are built
    # slowly after the lightweight stack is already up.
    start_available_services
    build_deferred_heavy_services_background
    ;;
  stop)
    eval "$COMPOSE_CMD -f \"$STACK_ROOT/docker-compose.yml\" down"
    ;;
  *)
    echo "usage: $0 <start|stop> [stack_root] [compose_cmd]" >&2
    exit 2
    ;;
esac
EOS
chmod +x "$STACK_ROOT/scripts/manage-mm-stack.sh"

cat > /etc/systemd/system/nas-mm-docker.service <<'EOF'
[Unit]
Description=NAS MM Docker Stack
After=nas-root.service nats.service qdrant.service network-online.target docker.service
Wants=nas-root.service nats.service qdrant.service network-online.target docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=__STACK_ROOT__
EnvironmentFile=-/etc/nas/nas.env
Environment=SOURCE_PROFILE=__SOURCE_PROFILE__
Environment=GOPROXY=__GOPROXY_VALUE__
Environment=GOSUMDB=__GOSUMDB_VALUE__
Environment=MM_DOCKER_ALPINE_IMAGE=__MM_DOCKER_ALPINE_IMAGE__
Environment=MM_DOCKER_PYTHON_IMAGE=__MM_DOCKER_PYTHON_IMAGE__
Environment=MM_DOCKER_DEBIAN_IMAGE=__MM_DOCKER_DEBIAN_IMAGE__
Environment=MM_DOCKER_APT_MIRROR=__MM_DOCKER_APT_MIRROR__
Environment=MM_DOCKER_ALPINE_MIRROR=__MM_DOCKER_ALPINE_MIRROR__
Environment=MM_DOCKER_PIP_INDEX_URL=__MM_DOCKER_PIP_INDEX_URL__
Environment=MM_DOCKER_TORCH_INDEX_URL=__MM_DOCKER_TORCH_INDEX_URL__
Environment=MM_DOCKER_ALLOW_PULL=__MM_DOCKER_ALLOW_PULL_VALUE__
Environment=MM_DOCKER_IMAGE_PREFIX=__MM_DOCKER_IMAGE_PREFIX_VALUE__
Environment=MM_DOCKER_REBUILD_IMAGES=__MM_DOCKER_REBUILD_IMAGES_VALUE__
Environment=MM_DOCKER_REBUILD_MODE=__MM_DOCKER_REBUILD_MODE_VALUE__
Environment=MM_DOCKER_REBUILD_SERVICES=__MM_DOCKER_REBUILD_SERVICES_VALUE__
# Best-effort: load prebuilt images on every start (offline bundle).
# Optional online mode: pull prebuilt images from MM_DOCKER_IMAGE_PREFIX and tag to local names.
ExecStartPre=__STACK_ROOT__/scripts/wait-nas-config-socket.sh /run/nas/nas-config.sock 120
ExecStartPre=/bin/bash -lc '__STACK_ROOT__/scripts/wait-tcp-port.sh "${NAS_NATS_LISTEN_ADDR:-127.0.0.1:4222}" 120'
ExecStartPre=/bin/bash -lc '__STACK_ROOT__/scripts/wait-tcp-port.sh "${NAS_QDRANT_HTTP_ADDR:-127.0.0.1:6333}" 120'
ExecStartPre=__STACK_ROOT__/scripts/load-mm-images.sh __STACK_ROOT__
ExecStart=__STACK_ROOT__/scripts/manage-mm-stack.sh start __STACK_ROOT__ "__COMPOSE_CMD__"
ExecStop=__STACK_ROOT__/scripts/manage-mm-stack.sh stop __STACK_ROOT__ "__COMPOSE_CMD__"
StandardOutput=journal
StandardError=journal
TimeoutStartSec=0

[Install]
WantedBy=multi-user.target
EOF

sed -i \
  -e "s|__STACK_ROOT__|${STACK_ROOT}|g" \
  -e "s|__SOURCE_PROFILE__|${SOURCE_PROFILE}|g" \
  -e "s|__GOPROXY_VALUE__|${GOPROXY_VALUE}|g" \
  -e "s|__GOSUMDB_VALUE__|${GOSUMDB_VALUE}|g" \
  -e "s|__MM_DOCKER_ALPINE_IMAGE__|${MM_DOCKER_ALPINE_IMAGE}|g" \
  -e "s|__MM_DOCKER_PYTHON_IMAGE__|${MM_DOCKER_PYTHON_IMAGE}|g" \
  -e "s|__MM_DOCKER_DEBIAN_IMAGE__|${MM_DOCKER_DEBIAN_IMAGE}|g" \
  -e "s|__MM_DOCKER_APT_MIRROR__|${MM_DOCKER_APT_MIRROR}|g" \
  -e "s|__MM_DOCKER_ALPINE_MIRROR__|${MM_DOCKER_ALPINE_MIRROR}|g" \
  -e "s|__MM_DOCKER_PIP_INDEX_URL__|${MM_DOCKER_PIP_INDEX_URL}|g" \
  -e "s|__MM_DOCKER_TORCH_INDEX_URL__|${MM_DOCKER_TORCH_INDEX_URL}|g" \
  -e "s|__MM_DOCKER_ALLOW_PULL_VALUE__|${MM_DOCKER_ALLOW_PULL_VALUE}|g" \
  -e "s|__MM_DOCKER_IMAGE_PREFIX_VALUE__|${MM_DOCKER_IMAGE_PREFIX_VALUE}|g" \
  -e "s|__MM_DOCKER_REBUILD_IMAGES_VALUE__|${MM_DOCKER_REBUILD_IMAGES_VALUE}|g" \
  -e "s|__MM_DOCKER_REBUILD_MODE_VALUE__|${MM_DOCKER_REBUILD_MODE_VALUE}|g" \
  -e "s|__MM_DOCKER_REBUILD_SERVICES_VALUE__|${MM_DOCKER_REBUILD_SERVICES_VALUE}|g" \
  -e "s|__COMPOSE_CMD__|${COMPOSE_CMD}|g" \
  /etc/systemd/system/nas-mm-docker.service

systemctl daemon-reload
systemctl unmask nas-mm-docker.service >/dev/null 2>&1 || true
systemctl enable nas-mm-docker.service
# Bundle install runs this before install_systemd_services may have run; nas-root/socket may not exist yet.
# Do not fail the installer — stack start is deferred to install.sh start_services / reboot.
if systemctl is-active --quiet nas-root.service 2>/dev/null; then
  systemctl restart nas-mm-docker.service || echo "[install-mm-docker][warn] nas-mm-docker restart failed (fix nas-root/socket then: systemctl start nas-mm-docker.service)" >&2
else
  echo "[install-mm-docker] nas-root not active yet; nas-mm-docker enabled only — start after nas-root (e.g. systemctl start nas-stack.target)"
fi

echo "[install-mm-docker] nas-mm-docker.service installed"
