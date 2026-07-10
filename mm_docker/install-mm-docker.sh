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
DEFAULT_INSTALL_REBUILD_SERVICES="nas-mm-gateway core-meta-module context-gate-module face-pipeline-module face-model-service animal-pipeline-module animal-model-service video-pipeline-module thumbnail-module mm-index-module text-index-module content-search-module memory-index-module doc-ocr-module doc-postprocess-module"
MM_DOCKER_INSTALL_REBUILD_MODE_VALUE="${MM_DOCKER_INSTALL_REBUILD_MODE:-selected}"
MM_DOCKER_INSTALL_REBUILD_SERVICES_VALUE="${MM_DOCKER_INSTALL_REBUILD_SERVICES:-$DEFAULT_INSTALL_REBUILD_SERVICES}"
MM_DOCKER_FORCE_REBUILD_SERVICES_VALUE="${MM_DOCKER_FORCE_REBUILD_SERVICES:-0}"
MM_DOCKER_PRUNE_BUILD_CACHE_VALUE="${MM_DOCKER_PRUNE_BUILD_CACHE:-1}"
MM_DOCKER_PRUNE_BUILD_CACHE_UNTIL_VALUE="${MM_DOCKER_PRUNE_BUILD_CACHE_UNTIL:-720h}"
MM_DOCKER_PULL_BASE_IMAGES_VALUE="${MM_DOCKER_PULL_BASE_IMAGES:-1}"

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
  sudo bash install-mm-docker.sh --install-rebuild-mode keep
  sudo bash install-mm-docker.sh --prune-build-cache-until 168h
USAGE
      exit 0 ;;
    *)
      echo "unknown arg: $1" >&2
      exit 2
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

if [[ -f "$SCRIPT_DIR/nas-path-defaults.sh" ]]; then
  # shellcheck source=nas-path-defaults.sh
  source "$SCRIPT_DIR/nas-path-defaults.sh"
elif [[ -f "$SCRIPT_DIR/../../scripts/nas-path-defaults.sh" ]]; then
  # shellcheck source=../../scripts/nas-path-defaults.sh
  source "$SCRIPT_DIR/../../scripts/nas-path-defaults.sh"
else
  echo "[install-mm-docker][error] nas-path-defaults.sh not found" >&2
  exit 1
fi

SCRIPT_REAL="$(cd "$SCRIPT_DIR" && pwd -P)"
mkdir -p "$STACK_ROOT"
STACK_REAL="$(cd "$STACK_ROOT" && pwd -P)"
CONFIG_STATE_DIR="${NAS_STATE_DIR:-/var/lib/nas}/mm-docker"
CONFIG_STATE_FILE="$CONFIG_STATE_DIR/runtime-config.sha256"
CONFIG_CHANGE_DIR="$STACK_ROOT/.install-config-changed"

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required" >&2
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

strip_common_registry_alias() {
  local image="$1"
  case "$image" in
    docker1.nexusgen.one/dockerhub/library/*) printf '%s\n' "${image#docker1.nexusgen.one/dockerhub/library/}" ;;
    docker.nexusgen.one/dockerhub/library/*) printf '%s\n' "${image#docker.nexusgen.one/dockerhub/library/}" ;;
    docker.m.daocloud.io/library/*) printf '%s\n' "${image#docker.m.daocloud.io/library/}" ;;
    dockerproxy.com/library/*) printf '%s\n' "${image#dockerproxy.com/library/}" ;;
    mirror.baidubce.com/library/*) printf '%s\n' "${image#mirror.baidubce.com/library/}" ;;
    *) return 1 ;;
  esac
}

dockerhub_fallback_image() {
  local image="$1"
  local fallback_prefix="${NAS_DOCKERHUB_FALLBACK_IMAGE_PREFIX:-}"
  local ref repo tag
  [[ -n "$fallback_prefix" ]] || return 1
  case "$image" in
    *://*|/*|*/*/*/*) return 1 ;;
  esac
  ref="$image"
  tag="latest"
  if [[ "${ref##*/}" == *:* ]]; then
    tag="${ref##*:}"
    repo="${ref%:*}"
  else
    repo="$ref"
  fi
  case "$repo" in
    */*) printf '%s/%s:%s\n' "$fallback_prefix" "$repo" "$tag" ;;
    *) printf '%s/library/%s:%s\n' "$fallback_prefix" "$repo" "$tag" ;;
  esac
}

ensure_base_image_tag() {
  local image="$1"
  local alias_image=""
  local fallback_image=""
  if docker image inspect "$image" >/dev/null 2>&1; then
    return 0
  fi
  alias_image="$(strip_common_registry_alias "$image" || true)"
  if [[ -n "$alias_image" ]] && docker image inspect "$alias_image" >/dev/null 2>&1; then
    echo "[install-mm-docker] tag local base image alias: $alias_image -> $image"
    docker tag "$alias_image" "$image"
    return 0
  fi
  if [[ "$MM_DOCKER_PULL_BASE_IMAGES_VALUE" == "1" ]]; then
    echo "[install-mm-docker] pulling base image once: $image"
    if docker pull "$image"; then
      return 0
    fi
    fallback_image="$(dockerhub_fallback_image "$image" || true)"
    if [[ -n "$fallback_image" ]]; then
      echo "[install-mm-docker][warn] primary pull failed for $image; try fallback: $fallback_image" >&2
      if docker pull "$fallback_image"; then
        docker tag "$fallback_image" "$image"
        return 0
      fi
    fi
    echo "[install-mm-docker][error] failed to pull required Docker base image: $image" >&2
    return 1
  fi
  echo "[install-mm-docker][error] required Docker base image is missing locally: $image" >&2
  echo "[install-mm-docker][error] load a bundle image tar first or rerun with MM_DOCKER_PULL_BASE_IMAGES=1 after Docker registry mirrors are configured" >&2
  exit 1
}

ensure_required_base_images() {
  ensure_base_image_tag "${MM_DOCKER_ALPINE_IMAGE:-alpine:3.20}"
  ensure_base_image_tag "${MM_DOCKER_PYTHON_IMAGE:-python:3.11-slim}"
  ensure_base_image_tag "${MM_DOCKER_DEBIAN_IMAGE:-debian:bookworm-slim}"
}

context_sha() {
  local root="$1"
  shift || true
  (
    cd "$root"
    if (( $# > 0 )); then
      for path in "$@"; do
        [[ -e "$path" ]] && find "$path" -type f
      done
    else
      find . -type f
    fi \
      | sed 's#^\./##' \
      | grep -Ev '(^|/)(\.git|node_modules|__pycache__|\.pytest_cache|\.mypy_cache)(/|$)|(^|/)\.DS_Store$|\.pyc$' \
      | LC_ALL=C sort \
      | while IFS= read -r file; do
          printf '%s  %s\n' "$(sha256sum "$file" | awk '{print $1}')" "$file"
        done
  ) | sha256sum | awk '{print $1}'
}

image_context_sha() {
  docker image inspect -f '{{ index .Config.Labels "org.nas.context-sha" }}' "$1" 2>/dev/null || true
}

runtime_config_sha() {
  (
    printf '%s\n' \
      "$STACK_ROOT/docker-compose.yml" \
      "/etc/nas/nas.env" \
      "/etc/systemd/system/nas-mm-docker.service" \
      "/opt/nas-ai-module/config/runtime.env" \
      "/opt/nas-stack/apps/ai-system/config/runtime.env"
    [[ -d "$STACK_ROOT/scripts" ]] && find "$STACK_ROOT/scripts" -type f
    [[ -d "$STACK_ROOT/nas-mm-gateway/configs" ]] && find "$STACK_ROOT/nas-mm-gateway/configs" -type f
    [[ -d "$STACK_ROOT/nas-mm-modules" ]] && find "$STACK_ROOT/nas-mm-modules" -path '*/configs/*' -type f
    [[ -d /var/lib/nas/mm-config ]] && find /var/lib/nas/mm-config -type f
  ) \
    | LC_ALL=C sort -u \
    | while IFS= read -r file; do
        [[ -f "$file" ]] || continue
        case "$file" in
          *.pyc|*/__pycache__/*|*/.DS_Store) continue ;;
        esac
        printf '%s  %s\n' "$(sha256sum "$file" | awk '{print $1}')" "$file"
      done \
    | sha256sum \
    | awk '{print $1}'
}

image_context_matches() {
  local image="$1"
  local expected="$2"
  local actual
  actual="$(image_context_sha "$image")"
  [[ -n "$actual" && "$actual" == "$expected" ]]
}

mark_image_changed() {
  local name="$1"
  [[ -n "${IMAGE_CHANGE_DIR:-}" ]] || return 0
  mkdir -p "$IMAGE_CHANGE_DIR"
  : > "$IMAGE_CHANGE_DIR/$name"
}

build_common_base_image() {
  local name="$1"
  local dockerfile="$2"
  local image="$3"
  shift 3
  local base_dir="$STACK_ROOT/nas-mm-modules/base-images"
  local sha_input image_sha parent_sha
  parent_sha=""
  case "$dockerfile" in
    alpine-ffmpeg.Dockerfile)
      parent_sha="$(image_context_sha "${MM_DOCKER_ALPINE_RUNTIME_BASE_IMAGE:-nas-mm-alpine-runtime-base:local}")"
      ;;
    python-torch-cpu.Dockerfile)
      parent_sha="$(image_context_sha "${MM_DOCKER_PYTHON_CV_BASE_IMAGE:-nas-mm-python-cv-base:local}")"
      ;;
  esac
  sha_input="$(
    {
      context_sha "$base_dir" "$dockerfile"
      printf '%s\n' "$parent_sha"
      printf '%s\n' "$@"
    } | sha256sum | awk '{print $1}'
  )"
  image_sha="$sha_input"
  if [[ "$MM_DOCKER_FORCE_REBUILD_SERVICES_VALUE" != "1" ]] && image_context_matches "$image" "$image_sha"; then
    echo "[install-mm-docker] docker base image unchanged, skip build: $image"
    return 0
  fi
  echo "[install-mm-docker] building docker base image: $image"
  docker build \
    --label "org.nas.context-sha=$image_sha" \
    --label "org.nas.service=$name" \
    "$@" \
    -f "$base_dir/$dockerfile" \
    -t "$image" \
    "$base_dir"
  mark_image_changed "$name"
}

build_common_base_images() {
  build_common_base_image \
    nas-mm-alpine-runtime-base \
    alpine-runtime.Dockerfile \
    "${MM_DOCKER_ALPINE_RUNTIME_BASE_IMAGE:-nas-mm-alpine-runtime-base:local}" \
    --build-arg "BASE_IMAGE=${MM_DOCKER_ALPINE_IMAGE:-alpine:3.20}" \
    --build-arg "ALPINE_MIRROR=${MM_DOCKER_ALPINE_MIRROR:-}"

  build_common_base_image \
    nas-mm-alpine-ffmpeg-base \
    alpine-ffmpeg.Dockerfile \
    "${MM_DOCKER_ALPINE_FFMPEG_BASE_IMAGE:-nas-mm-alpine-ffmpeg-base:local}" \
    --build-arg "BASE_IMAGE=${MM_DOCKER_ALPINE_RUNTIME_BASE_IMAGE:-nas-mm-alpine-runtime-base:local}" \
    --build-arg "ALPINE_MIRROR=${MM_DOCKER_ALPINE_MIRROR:-}"

  build_common_base_image \
    nas-mm-python-cv-base \
    python-cv.Dockerfile \
    "${MM_DOCKER_PYTHON_CV_BASE_IMAGE:-nas-mm-python-cv-base:local}" \
    --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_IMAGE:-python:3.11-slim}" \
    --build-arg "APT_MIRROR=${MM_DOCKER_APT_MIRROR:-}"

  build_common_base_image \
    nas-mm-python-torch-cpu-base \
    python-torch-cpu.Dockerfile \
    "${MM_DOCKER_PYTHON_TORCH_CPU_BASE_IMAGE:-nas-mm-python-torch-cpu-base:local}" \
    --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_CV_BASE_IMAGE:-nas-mm-python-cv-base:local}" \
    --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
    --build-arg "PIP_TORCH_INDEX_URL=${MM_DOCKER_TORCH_INDEX_URL:-https://download.pytorch.org/whl/cpu}"
}

run_install_time_rebuild() {
  local mode="$MM_DOCKER_INSTALL_REBUILD_MODE_VALUE"
  local services="$MM_DOCKER_INSTALL_REBUILD_SERVICES_VALUE"
  IMAGE_CHANGE_DIR="$STACK_ROOT/.install-images-changed"
  rm -rf "$IMAGE_CHANGE_DIR"
  mkdir -p "$IMAGE_CHANGE_DIR"

  case "$mode" in
    ""|keep)
      echo "[install-mm-docker] install-time rebuild skipped (mode=${mode:-keep})"
      return 0
      ;;
    selected)
      ;;
    all)
      services="$DEFAULT_INSTALL_REBUILD_SERVICES"
      ;;
    *)
      echo "[install-mm-docker] invalid MM_DOCKER_INSTALL_REBUILD_MODE=$mode (expected keep|selected|all)" >&2
      exit 2
      ;;
  esac

  export DOCKER_BUILDKIT="${DOCKER_BUILDKIT:-1}"
  export BUILDX_NO_DEFAULT_ATTESTATIONS="${BUILDX_NO_DEFAULT_ATTESTATIONS:-1}"
  ensure_required_base_images
  build_common_base_images
  if [[ -z "${MM_APP_BUILD_ID:-}" ]]; then
    MM_APP_BUILD_ID="$(date +%Y%m%d%H%M%S)"
  fi
  export MM_APP_BUILD_ID

  local -a service_list
  # shellcheck disable=SC2206
  service_list=( $services )
  service_image_name() {
    case "$1" in
      nas-mm-gateway) echo "nas-mm-gateway:local" ;;
      core-meta-module|context-gate-module|face-pipeline-module|animal-pipeline-module|thumbnail-module|mm-index-module|text-index-module|content-search-module|video-pipeline-module|memory-index-module|doc-ocr-module|doc-postprocess-module)
        echo "$1:local" ;;
      face-model-service) echo "face-model-service:local" ;;
      animal-model-service) echo "animal-model-service:local" ;;
      *) return 1 ;;
    esac
  }

  service_context_dir() {
    case "$1" in
      nas-mm-gateway) echo "$STACK_ROOT/nas-mm-gateway" ;;
      *) echo "$STACK_ROOT/nas-mm-modules/$1" ;;
    esac
  }

  build_install_service_image() {
    local svc="$1"
    local image_name context_dir image_sha base_context_sha common_base_sha
    image_name="$(service_image_name "$svc")" || {
      echo "[install-mm-docker][error] unknown MM docker service '$svc'" >&2
      return 2
    }
    context_dir="$(service_context_dir "$svc")"
    image_sha="$(context_sha "$context_dir")"
    case "$svc" in
      nas-mm-gateway|core-meta-module|face-pipeline-module|animal-pipeline-module|mm-index-module|text-index-module|content-search-module)
        common_base_sha="$(image_context_sha "${MM_DOCKER_ALPINE_RUNTIME_BASE_IMAGE:-nas-mm-alpine-runtime-base:local}")"
        image_sha="$(printf '%s  service\n%s  common-base\n' "$image_sha" "$common_base_sha" | sha256sum | awk '{print $1}')"
        ;;
      context-gate-module|thumbnail-module|video-pipeline-module)
        common_base_sha="$(image_context_sha "${MM_DOCKER_ALPINE_FFMPEG_BASE_IMAGE:-nas-mm-alpine-ffmpeg-base:local}")"
        image_sha="$(printf '%s  service\n%s  common-base\n' "$image_sha" "$common_base_sha" | sha256sum | awk '{print $1}')"
        ;;
      face-model-service)
        base_context_sha="$(context_sha "$STACK_ROOT/nas-mm-modules/face-model-service" Dockerfile.base requirements.txt)"
        common_base_sha="$(image_context_sha "${MM_DOCKER_PYTHON_CV_BASE_IMAGE:-nas-mm-python-cv-base:local}")"
        base_context_sha="$(printf '%s  service-base\n%s  common-base\n' "$base_context_sha" "$common_base_sha" | sha256sum | awk '{print $1}')"
        image_sha="$(printf '%s  service\n%s  base\n' "$image_sha" "$base_context_sha" | sha256sum | awk '{print $1}')"
        ;;
      animal-model-service)
        base_context_sha="$(context_sha "$STACK_ROOT/nas-mm-modules/animal-model-service" Dockerfile.base requirements.txt)"
        common_base_sha="$(image_context_sha "${MM_DOCKER_PYTHON_TORCH_CPU_BASE_IMAGE:-nas-mm-python-torch-cpu-base:local}")"
        base_context_sha="$(printf '%s  service-base\n%s  common-base\n' "$base_context_sha" "$common_base_sha" | sha256sum | awk '{print $1}')"
        image_sha="$(printf '%s  service\n%s  base\n' "$image_sha" "$base_context_sha" | sha256sum | awk '{print $1}')"
        ;;
      doc-ocr-module)
        base_context_sha="$(context_sha "$STACK_ROOT/nas-mm-modules/doc-ocr-module" Dockerfile.base requirements.base.txt requirements.docling.txt)"
        common_base_sha="$(image_context_sha "${MM_DOCKER_PYTHON_TORCH_CPU_BASE_IMAGE:-nas-mm-python-torch-cpu-base:local}")"
        base_context_sha="$(printf '%s  service-base\n%s  common-base\n' "$base_context_sha" "$common_base_sha" | sha256sum | awk '{print $1}')"
        image_sha="$(printf '%s  service\n%s  base\n' "$image_sha" "$base_context_sha" | sha256sum | awk '{print $1}')"
        ;;
    esac
    if [[ "$MM_DOCKER_FORCE_REBUILD_SERVICES_VALUE" != "1" ]] && image_context_matches "$image_name" "$image_sha"; then
      echo "[install-mm-docker] docker image unchanged, skip build: $image_name"
      return 0
    fi
    case "$svc" in
      nas-mm-gateway)
        echo "[install-mm-docker] building docker image: nas-mm-gateway:local"
        docker build \
          --label "org.nas.context-sha=$image_sha" \
          --label "org.nas.service=$svc" \
          --build-arg "BASE_IMAGE=${MM_DOCKER_ALPINE_RUNTIME_BASE_IMAGE:-nas-mm-alpine-runtime-base:local}" \
          --build-arg "APP_BUILD_ID=${MM_APP_BUILD_ID}" \
          -t nas-mm-gateway:local \
          "$STACK_ROOT/nas-mm-gateway"
        : > "$IMAGE_CHANGE_DIR/$svc"
        ;;
      core-meta-module|face-pipeline-module|animal-pipeline-module|mm-index-module|text-index-module|content-search-module)
        echo "[install-mm-docker] building docker image: ${svc}:local"
        docker build \
          --label "org.nas.context-sha=$image_sha" \
          --label "org.nas.service=$svc" \
          --build-arg "BASE_IMAGE=${MM_DOCKER_ALPINE_RUNTIME_BASE_IMAGE:-nas-mm-alpine-runtime-base:local}" \
          -t "${svc}:local" \
          "$STACK_ROOT/nas-mm-modules/$svc"
        : > "$IMAGE_CHANGE_DIR/$svc"
        ;;
      context-gate-module|thumbnail-module|video-pipeline-module)
        echo "[install-mm-docker] building docker image: ${svc}:local"
        docker build \
          --label "org.nas.context-sha=$image_sha" \
          --label "org.nas.service=$svc" \
          --build-arg "BASE_IMAGE=${MM_DOCKER_ALPINE_FFMPEG_BASE_IMAGE:-nas-mm-alpine-ffmpeg-base:local}" \
          -t "${svc}:local" \
          "$STACK_ROOT/nas-mm-modules/$svc"
        : > "$IMAGE_CHANGE_DIR/$svc"
        ;;
      face-model-service)
        local base_image="${MM_DOCKER_FACE_MODEL_BASE_IMAGE:-face-model-service-base:local}"
        local base_sha
        base_sha="$base_context_sha"
        if [[ "$MM_DOCKER_FORCE_REBUILD_SERVICES_VALUE" == "1" ]] || ! image_context_matches "$base_image" "$base_sha"; then
          echo "[install-mm-docker] building docker image: $base_image"
          docker build \
            --label "org.nas.context-sha=$base_sha" \
            --label "org.nas.service=$svc-base" \
            --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_CV_BASE_IMAGE:-nas-mm-python-cv-base:local}" \
            --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
            --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
            -f "$STACK_ROOT/nas-mm-modules/face-model-service/Dockerfile.base" \
            -t "$base_image" \
            "$STACK_ROOT/nas-mm-modules/face-model-service"
        fi
        echo "[install-mm-docker] building docker image: ${svc}:local"
        docker build \
          --label "org.nas.context-sha=$image_sha" \
          --label "org.nas.service=$svc" \
          --build-arg "BASE_IMAGE=$base_image" \
          -t face-model-service:local \
          "$STACK_ROOT/nas-mm-modules/face-model-service"
        : > "$IMAGE_CHANGE_DIR/$svc"
        ;;
      animal-model-service)
        local base_image="${MM_DOCKER_ANIMAL_MODEL_BASE_IMAGE:-animal-model-service-base:local}"
        local base_sha
        base_sha="$base_context_sha"
        if [[ "$MM_DOCKER_FORCE_REBUILD_SERVICES_VALUE" == "1" ]] || ! image_context_matches "$base_image" "$base_sha"; then
          echo "[install-mm-docker] building docker image: $base_image"
          docker build \
            --label "org.nas.context-sha=$base_sha" \
            --label "org.nas.service=$svc-base" \
            --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_TORCH_CPU_BASE_IMAGE:-nas-mm-python-torch-cpu-base:local}" \
            --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
            --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
            -f "$STACK_ROOT/nas-mm-modules/animal-model-service/Dockerfile.base" \
            -t "$base_image" \
            "$STACK_ROOT/nas-mm-modules/animal-model-service"
        fi
        echo "[install-mm-docker] building docker image: ${svc}:local"
        docker build \
          --label "org.nas.context-sha=$image_sha" \
          --label "org.nas.service=$svc" \
          --build-arg "BASE_IMAGE=$base_image" \
          -t animal-model-service:local \
          "$STACK_ROOT/nas-mm-modules/animal-model-service"
        : > "$IMAGE_CHANGE_DIR/$svc"
        ;;
      doc-ocr-module)
        local base_image="${MM_DOCKER_DOC_OCR_BASE_IMAGE:-doc-ocr-module-base:local}"
        local base_sha
        base_sha="$base_context_sha"
        if [[ "$MM_DOCKER_FORCE_REBUILD_SERVICES_VALUE" == "1" ]] || ! image_context_matches "$base_image" "$base_sha"; then
          echo "[install-mm-docker] building docker image: $base_image"
          docker build \
            --label "org.nas.context-sha=$base_sha" \
            --label "org.nas.service=$svc-base" \
            --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_TORCH_CPU_BASE_IMAGE:-nas-mm-python-torch-cpu-base:local}" \
            --build-arg "APT_MIRROR=${MM_DOCKER_APT_MIRROR:-}" \
            --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
            --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
            -f "$STACK_ROOT/nas-mm-modules/doc-ocr-module/Dockerfile.base" \
            -t "$base_image" \
            "$STACK_ROOT/nas-mm-modules/doc-ocr-module"
        fi
        echo "[install-mm-docker] building docker image: ${svc}:local"
        docker build \
          --label "org.nas.context-sha=$image_sha" \
          --label "org.nas.service=$svc" \
          --build-arg "BASE_IMAGE=$base_image" \
          -t doc-ocr-module:local \
          "$STACK_ROOT/nas-mm-modules/doc-ocr-module"
        : > "$IMAGE_CHANGE_DIR/$svc"
        ;;
      doc-postprocess-module)
        echo "[install-mm-docker] building docker image: ${svc}:local"
        docker build \
          --label "org.nas.context-sha=$image_sha" \
          --label "org.nas.service=$svc" \
          --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_IMAGE:-python:3.11-slim}" \
          --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
          --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
          -t doc-postprocess-module:local \
          "$STACK_ROOT/nas-mm-modules/doc-postprocess-module"
        : > "$IMAGE_CHANGE_DIR/$svc"
        ;;
      memory-index-module)
        echo "[install-mm-docker] building docker image: ${svc}:local"
        docker build \
          --label "org.nas.context-sha=$image_sha" \
          --label "org.nas.service=$svc" \
          --build-arg "BASE_IMAGE=${MM_DOCKER_DEBIAN_IMAGE}" \
          -t "${svc}:local" \
          "$STACK_ROOT/nas-mm-modules/$svc"
        : > "$IMAGE_CHANGE_DIR/$svc"
        ;;
      *)
        echo "[install-mm-docker][error] unknown MM docker service '$svc'" >&2
        return 2
        ;;
    esac
  }

  local max_jobs="${MM_DOCKER_INSTALL_BUILD_JOBS:-3}"
  if ! [[ "$max_jobs" =~ ^[0-9]+$ ]] || (( max_jobs < 1 )); then
    max_jobs=1
  fi
  echo "[install-mm-docker] install-time image build jobs: $max_jobs"

  local -a pids=()
  local -a names=()
  local failures=0
  local svc pid idx

  wait_one_build() {
    local idx="$1"
    local pid="${pids[$idx]}"
    local name="${names[$idx]}"
    if ! wait "$pid"; then
      echo "[install-mm-docker][error] docker image build failed: $name" >&2
      failures=$((failures + 1))
    fi
    unset 'pids[$idx]' 'names[$idx]'
    pids=( "${pids[@]}" )
    names=( "${names[@]}" )
  }

  for svc in "${service_list[@]}"; do
    while (( ${#pids[@]} >= max_jobs )); do
      wait_one_build 0
    done
    ( build_install_service_image "$svc" ) &
    pids+=( "$!" )
    names+=( "$svc" )
  done

  while (( ${#pids[@]} > 0 )); do
    wait_one_build 0
  done

  if (( failures > 0 )); then
    echo "[install-mm-docker][error] $failures docker image build(s) failed" >&2
    exit 1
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

mm_docker_stack_running() {
  local required=(
    nas-mm-gateway
    context-gate-module
    core-meta-module
    animal-pipeline-module
    face-pipeline-module
    video-pipeline-module
    thumbnail-module
    mm-index-module
    text-index-module
    content-search-module
    memory-index-module
  )
  local name
  for name in "${required[@]}"; do
    if ! docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null | grep -qx true; then
      return 1
    fi
  done
  return 0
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
  "$STACK_ROOT/nas-mm-modules/animal-model-service/configs/config.example.json:$STACK_ROOT/nas-mm-modules/animal-model-service/configs/config.json" \
  "$STACK_ROOT/nas-mm-modules/face-model-service/configs/config.example.json:$STACK_ROOT/nas-mm-modules/face-model-service/configs/config.json" \
  "$STACK_ROOT/nas-mm-modules/doc-ocr-module/configs/config.example.json:$STACK_ROOT/nas-mm-modules/doc-ocr-module/configs/config.json" \
  "$STACK_ROOT/nas-mm-modules/doc-postprocess-module/configs/config.example.json:$STACK_ROOT/nas-mm-modules/doc-postprocess-module/configs/config.json"; do
  src="${f%%:*}"
  dst="${f##*:}"
  [[ -f "$dst" ]] || cp "$src" "$dst"
done

write_mm_bootstrap_config() {
  local module_key="$1" dst="$2"
  mkdir -p "$(dirname "$dst")"
  cat > "$dst" <<EOF
{
  "config_module": "${module_key}"
}
EOF
  chmod 0644 "$dst" 2>/dev/null || true
}

write_mm_bootstrap_config nas_mm_core_meta "$STACK_ROOT/nas-mm-modules/core-meta-module/configs/config.json"
write_mm_bootstrap_config nas_mm_context_gate "$STACK_ROOT/nas-mm-modules/context-gate-module/configs/config.json"
write_mm_bootstrap_config nas_mm_thumbnail "$STACK_ROOT/nas-mm-modules/thumbnail-module/configs/config.json"
write_mm_bootstrap_config nas_mm_face_pipe "$STACK_ROOT/nas-mm-modules/face-pipeline-module/configs/config.json"
write_mm_bootstrap_config nas_mm_animal_pipe "$STACK_ROOT/nas-mm-modules/animal-pipeline-module/configs/config.json"
write_mm_bootstrap_config nas_mm_video_pipe "$STACK_ROOT/nas-mm-modules/video-pipeline-module/configs/config.json"
write_mm_bootstrap_config nas_mm_index "$STACK_ROOT/nas-mm-modules/mm-index-module/configs/config.json"
write_mm_bootstrap_config nas_mm_text_index "$STACK_ROOT/nas-mm-modules/text-index-module/configs/config.json"
write_mm_bootstrap_config nas_mm_content_search "$STACK_ROOT/nas-mm-modules/content-search-module/configs/config.json"
write_mm_bootstrap_config nas_mm_memory_index "$STACK_ROOT/nas-mm-modules/memory-index-module/configs/config.json"

if [[ -f /etc/nas/nas.env ]]; then
  set -a
  # shellcheck source=/dev/null
  source /etc/nas/nas.env
  set +a
fi

write_mm_runtime_config() {
  local key="$1" dst="$2"
  mkdir -p "$(dirname "$dst")"
  local index_cfg="$STACK_ROOT/nas-mm-gateway/configs/index.module-configs.full.json"
  if ! command -v jq >/dev/null 2>&1; then
    echo "[install-mm-docker][error] jq is required to materialize runtime config from $index_cfg" >&2
    exit 1
  fi
  if [[ ! -f "$index_cfg" ]]; then
    echo "[install-mm-docker][error] module config center file missing: $index_cfg" >&2
    exit 1
  fi
  if ! jq -e ".${key}" "$index_cfg" >/dev/null 2>&1; then
    echo "[install-mm-docker][error] module config center key missing: $key in $index_cfg" >&2
    exit 1
  fi
  jq ".${key}" "$index_cfg" | NAS_RUN_DIR_VALUE="${NAS_RUN_DIR:-/run/nas}" python3 -c '
import json
import os
import sys

run_dir = os.environ.get("NAS_RUN_DIR_VALUE", "").strip()
doc = json.load(sys.stdin)
socket_keys = (
    "listen_unix_socket",
    "socket_path",
    "mm_index_socket",
    "file_gateway_socket",
    "model_service_socket",
    "doc_ocr_socket",
    "face_pipeline_socket",
    "animal_pipeline_socket",
)
for key in socket_keys:
    value = doc.get(key)
    if not isinstance(value, str):
        continue
    value = value.strip()
    if value and run_dir and not os.path.isabs(value):
        value = os.path.join(run_dir, value)
    doc[key] = value
json.dump(doc, sys.stdout, ensure_ascii=False, indent=2)
sys.stdout.write("\n")
' > "$dst"
  chmod 0644 "$dst" 2>/dev/null || true
}

write_mm_runtime_config nas_mm_face_model /var/lib/nas/mm-config/face-model-service.json
write_mm_runtime_config nas_mm_animal_model /var/lib/nas/mm-config/animal-model-service.json
write_mm_runtime_config nas_mm_doc_ocr /var/lib/nas/mm-config/doc-ocr-module.json
write_mm_runtime_config nas_mm_doc_postprocess /var/lib/nas/mm-config/doc-postprocess-module.json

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
NAS_AI_MODEL_ROOT_HOST="${NAS_AI_MODEL_DIR:-${NAS_AI_MODEL_ROOT_HOST:-$NAS_DEFAULT_AI_MODEL_DIR}}"
mkdir -p \
  "$NAS_AI_MODEL_ROOT_HOST/private/face-main/insightface" \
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
    content-search-module:local \
    memory-index-module:local \
    doc-ocr-module:local \
    doc-postprocess-module:local; do
    remote="${IMAGE_PREFIX}/${img}"
    docker pull "$remote" && docker tag "$remote" "$img" || true
  done
fi
EOS
chmod +x "$STACK_ROOT/scripts/load-mm-images.sh"

cat > "$STACK_ROOT/docker-compose.yml" <<'EOF'
x-nas-mm-volumes: &nas-mm-volumes
  - /run/nas:/run/nas
  - /var/lib/nas:/var/lib/nas
  - /data:/data
  - __NAS_AI_MODEL_ROOT_HOST__/private/face-main/insightface:/models/insightface:ro
  - __NAS_AI_MODEL_ROOT_HOST__/private/animal-main:/models/animal:ro

services:
  nas-mm-gateway:
    image: nas-mm-gateway:local
    container_name: nas-mm-gateway
    restart: unless-stopped
    environment:
      NAS_MM_RUNTIME: docker
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  core-meta-module:
    image: core-meta-module:local
    container_name: core-meta-module
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  context-gate-module:
    image: context-gate-module:local
    container_name: context-gate-module
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  thumbnail-module:
    image: thumbnail-module:local
    container_name: thumbnail-module
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  face-pipeline-module:
    image: face-pipeline-module:local
    container_name: face-pipeline-module
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  face-model-service:
    image: face-model-service:local
    container_name: face-model-service
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  animal-pipeline-module:
    image: animal-pipeline-module:local
    container_name: animal-pipeline-module
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  animal-model-service:
    image: animal-model-service:local
    container_name: animal-model-service
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  video-pipeline-module:
    image: video-pipeline-module:local
    container_name: video-pipeline-module
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  mm-index-module:
    image: mm-index-module:local
    container_name: mm-index-module
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  text-index-module:
    image: text-index-module:local
    container_name: text-index-module
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  content-search-module:
    image: content-search-module:local
    container_name: content-search-module
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  memory-index-module:
    image: memory-index-module:local
    container_name: memory-index-module
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  doc-ocr-module:
    image: doc-ocr-module:local
    container_name: doc-ocr-module
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

  doc-postprocess-module:
    image: doc-postprocess-module:local
    container_name: doc-postprocess-module
    restart: unless-stopped
    volumes: *nas-mm-volumes
    networks:
      - nas-internal

networks:
  nas-internal:
    name: nas-internal
EOF
python3 - "$STACK_ROOT/docker-compose.yml" "$NAS_AI_MODEL_ROOT_HOST" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
model_root = sys.argv[2].rstrip("/")
path.write_text(path.read_text(encoding="utf-8").replace("__NAS_AI_MODEL_ROOT_HOST__", model_root), encoding="utf-8")
PY

cat > "$STACK_ROOT/scripts/manage-mm-stack.sh" <<'EOS'
#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-start}"
STACK_ROOT="${2:-/opt/nas-stack/apps/nas-mm-docker}"
AUTO_BUILD_MISSING_OCR="${MM_DOCKER_AUTO_BUILD_MISSING_OCR:-0}"
AUTO_BUILD_MISSING_MODEL_SERVICES="${MM_DOCKER_AUTO_BUILD_MISSING_MODEL_SERVICES:-0}"
BACKGROUND_BUILD_MISSING_HEAVY="${MM_DOCKER_BACKGROUND_BUILD_MISSING_HEAVY:-1}"
REBUILD_IMAGES="${MM_DOCKER_REBUILD_IMAGES:-0}"
REBUILD_MODE="${MM_DOCKER_REBUILD_MODE:-}"
REBUILD_SERVICES="${MM_DOCKER_REBUILD_SERVICES:-core-meta-module context-gate-module face-pipeline-module animal-pipeline-module video-pipeline-module thumbnail-module mm-index-module text-index-module content-search-module memory-index-module}"
DEFERRED_HEAVY_SERVICES=()
START_SERVICES=()

compose_cmd() {
  if docker compose version >/dev/null 2>&1; then
    echo "docker compose"
  elif command -v docker-compose >/dev/null 2>&1; then
    echo "docker-compose"
  else
    echo "docker compose is required" >&2
    return 1
  fi
}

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
    "content-search-module|content-search-module:local"
    "memory-index-module|memory-index-module:local"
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

  echo "[manage-mm-stack][error] required lightweight service images are missing: ${missing[*]}" >&2
  echo "[manage-mm-stack][error] reinstall the bundle or run install-time image rebuild before starting nas-mm-docker" >&2
  return 1
}

ensure_heavy_ocr_images() {
  local missing=()
  local svc image
  local targets=(
    "doc-ocr-module|doc-ocr-module:local"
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

  if [[ "$AUTO_BUILD_MISSING_OCR" != "1" ]]; then
    echo "[manage-mm-stack] defer missing heavy OCR services: ${missing[*]}" >&2
    echo "[manage-mm-stack] preload images/*.tar or set MM_DOCKER_AUTO_BUILD_MISSING_OCR=1 to build in foreground" >&2
    DEFERRED_HEAVY_SERVICES+=( "${missing[@]}" )
    return 0
  fi

  echo "[manage-mm-stack] building missing heavy OCR services in parallel: ${missing[*]}" >&2
  local svc
  for svc in "${missing[@]}"; do
    build_heavy_service_image "$svc"
  done
}

ensure_face_model_base_image() {
  local base_image="${MM_DOCKER_FACE_MODEL_BASE_IMAGE:-face-model-service-base:local}"
  if docker image inspect "$base_image" >/dev/null 2>&1; then
    return 0
  fi
  echo "[manage-mm-stack] building face model base image: $base_image" >&2
  docker build \
    --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_CV_BASE_IMAGE:-nas-mm-python-cv-base:local}" \
    --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
    --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
    -f "$STACK_ROOT/nas-mm-modules/face-model-service/Dockerfile.base" \
    -t "$base_image" \
    "$STACK_ROOT/nas-mm-modules/face-model-service"
}

ensure_animal_model_base_image() {
  local base_image="${MM_DOCKER_ANIMAL_MODEL_BASE_IMAGE:-animal-model-service-base:local}"
  if docker image inspect "$base_image" >/dev/null 2>&1; then
    return 0
  fi
  echo "[manage-mm-stack] building animal model base image: $base_image" >&2
  docker build \
    --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_TORCH_CPU_BASE_IMAGE:-nas-mm-python-torch-cpu-base:local}" \
    --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
    --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
    -f "$STACK_ROOT/nas-mm-modules/animal-model-service/Dockerfile.base" \
    -t "$base_image" \
    "$STACK_ROOT/nas-mm-modules/animal-model-service"
}

ensure_doc_ocr_base_image() {
  local base_image="${MM_DOCKER_DOC_OCR_BASE_IMAGE:-doc-ocr-module-base:local}"
  if docker image inspect "$base_image" >/dev/null 2>&1; then
    return 0
  fi
  echo "[manage-mm-stack] building doc OCR base image: $base_image" >&2
  docker build \
    --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_TORCH_CPU_BASE_IMAGE:-nas-mm-python-torch-cpu-base:local}" \
    --build-arg "APT_MIRROR=${MM_DOCKER_APT_MIRROR:-}" \
    --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
    --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
    -f "$STACK_ROOT/nas-mm-modules/doc-ocr-module/Dockerfile.base" \
    -t "$base_image" \
    "$STACK_ROOT/nas-mm-modules/doc-ocr-module"
}

build_heavy_service_image() {
  local svc="$1"
  case "$svc" in
    face-model-service)
      ensure_face_model_base_image
      docker build \
        --build-arg "BASE_IMAGE=${MM_DOCKER_FACE_MODEL_BASE_IMAGE:-face-model-service-base:local}" \
        -t face-model-service:local \
        "$STACK_ROOT/nas-mm-modules/face-model-service"
      ;;
    animal-model-service)
      ensure_animal_model_base_image
      docker build \
        --build-arg "BASE_IMAGE=${MM_DOCKER_ANIMAL_MODEL_BASE_IMAGE:-animal-model-service-base:local}" \
        -t animal-model-service:local \
        "$STACK_ROOT/nas-mm-modules/animal-model-service"
      ;;
    doc-ocr-module)
      ensure_doc_ocr_base_image
      docker build \
        --build-arg "BASE_IMAGE=${MM_DOCKER_DOC_OCR_BASE_IMAGE:-doc-ocr-module-base:local}" \
        -t doc-ocr-module:local \
        "$STACK_ROOT/nas-mm-modules/doc-ocr-module"
      ;;
    doc-postprocess-module)
      docker build \
        --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_IMAGE:-python:3.11-slim}" \
        -t "${svc}:local" \
        "$STACK_ROOT/nas-mm-modules/$svc"
      ;;
    *)
      echo "[manage-mm-stack][error] unsupported heavy service build target: $svc" >&2
      return 1
      ;;
  esac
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
  local svc
  for svc in "${missing[@]}"; do
    build_heavy_service_image "$svc"
  done
}

start_available_services() {
  START_SERVICES=(
    nas-mm-gateway
    context-gate-module
    core-meta-module
    animal-pipeline-module
    face-pipeline-module
    video-pipeline-module
    thumbnail-module
    mm-index-module
    text-index-module
    content-search-module
    memory-index-module
  )
  local deferred=()
  local item svc image
  local heavy_targets=(
    "animal-model-service|animal-model-service:local"
    "face-model-service|face-model-service:local"
    "doc-ocr-module|doc-ocr-module:local"
    "doc-postprocess-module|doc-postprocess-module:local"
  )

  for item in "${heavy_targets[@]}"; do
    svc="${item%%|*}"
    image="${item##*|}"
    if docker image inspect "$image" >/dev/null 2>&1; then
      START_SERVICES+=( "$svc" )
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
}

verify_started_services() {
  if (( ${#START_SERVICES[@]} == 0 )); then
    echo "[manage-mm-stack][error] no Docker services selected for start" >&2
    return 1
  fi

  local service deadline running failed=()
  deadline=$((SECONDS + ${MM_DOCKER_START_VERIFY_WAIT_S:-30}))
  while :; do
    failed=()
    for service in "${START_SERVICES[@]}"; do
      running="$(docker inspect -f '{{.State.Running}}' "$service" 2>/dev/null || true)"
      if [[ "$running" != "true" ]]; then
        failed+=( "$service" )
      fi
    done
    if (( ${#failed[@]} == 0 )); then
      echo "[manage-mm-stack] verified running Docker services: ${START_SERVICES[*]}"
      return 0
    fi
    (( SECONDS >= deadline )) && break
    sleep 1
  done

  echo "[manage-mm-stack][error] Docker services failed to stay running: ${failed[*]}" >&2
  echo "[manage-mm-stack][error] docker compose status:" >&2
  local_compose="$(compose_cmd)"
  $local_compose -f "$STACK_ROOT/docker-compose.yml" ps >&2 || true
  for service in "${failed[@]}"; do
    echo "[manage-mm-stack][error] recent logs for $service:" >&2
    docker logs --tail 80 "$service" >&2 || true
  done
  return 1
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
        export DOCKER_BUILDKIT="${DOCKER_BUILDKIT:-1}"
        export BUILDX_NO_DEFAULT_ATTESTATIONS="${BUILDX_NO_DEFAULT_ATTESTATIONS:-1}"
        echo "[manage-mm-stack] $(date -Is) background heavy build start: '"$services"'"
        build_service() {
          local svc="$1"
          case "$svc" in
            face-model-service)
              base_image="${MM_DOCKER_FACE_MODEL_BASE_IMAGE:-face-model-service-base:local}"
              if ! docker image inspect "$base_image" >/dev/null 2>&1; then
                docker build \
                  --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_CV_BASE_IMAGE:-nas-mm-python-cv-base:local}" \
                  --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
                  --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
                  -f "'"$STACK_ROOT"'/nas-mm-modules/face-model-service/Dockerfile.base" \
                  -t "$base_image" \
                  "'"$STACK_ROOT"'/nas-mm-modules/face-model-service"
              fi
              docker build --build-arg "BASE_IMAGE=$base_image" -t face-model-service:local "'"$STACK_ROOT"'/nas-mm-modules/face-model-service"
              ;;
            animal-model-service)
              base_image="${MM_DOCKER_ANIMAL_MODEL_BASE_IMAGE:-animal-model-service-base:local}"
              if ! docker image inspect "$base_image" >/dev/null 2>&1; then
                docker build \
                  --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_TORCH_CPU_BASE_IMAGE:-nas-mm-python-torch-cpu-base:local}" \
                  --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
                  --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
                  -f "'"$STACK_ROOT"'/nas-mm-modules/animal-model-service/Dockerfile.base" \
                  -t "$base_image" \
                  "'"$STACK_ROOT"'/nas-mm-modules/animal-model-service"
              fi
              docker build --build-arg "BASE_IMAGE=$base_image" -t animal-model-service:local "'"$STACK_ROOT"'/nas-mm-modules/animal-model-service"
              ;;
            doc-ocr-module)
              base_image="${MM_DOCKER_DOC_OCR_BASE_IMAGE:-doc-ocr-module-base:local}"
              if ! docker image inspect "$base_image" >/dev/null 2>&1; then
                docker build \
                  --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_TORCH_CPU_BASE_IMAGE:-nas-mm-python-torch-cpu-base:local}" \
                  --build-arg "APT_MIRROR=${MM_DOCKER_APT_MIRROR:-}" \
                  --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
                  --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
                  -f "'"$STACK_ROOT"'/nas-mm-modules/doc-ocr-module/Dockerfile.base" \
                  -t "$base_image" \
                  "'"$STACK_ROOT"'/nas-mm-modules/doc-ocr-module"
              fi
              docker build --build-arg "BASE_IMAGE=$base_image" -t doc-ocr-module:local "'"$STACK_ROOT"'/nas-mm-modules/doc-ocr-module"
              ;;
            doc-postprocess-module)
              docker build \
                --build-arg "BASE_IMAGE=${MM_DOCKER_PYTHON_IMAGE:-python:3.11-slim}" \
                -t "${svc}:local" \
                "'"$STACK_ROOT"'/nas-mm-modules/$svc"
              ;;
          esac
        }
        for svc in '"$services"'; do
          build_service "$svc"
        done

        echo "[manage-mm-stack] $(date -Is) background heavy build done: '"$services"'"
      ' >/dev/null
    return 0
  fi

  echo "[manage-mm-stack] systemd-run not found; building heavy services in foreground" >&2
  {
    echo "[manage-mm-stack] $(date -Is) foreground heavy build start: $services"
    local svc
    for svc in $services; do
      build_heavy_service_image "$svc"
    done

    echo "[manage-mm-stack] $(date -Is) foreground heavy build done: $services"
  } >>"$log_file" 2>&1
}

case "$ACTION" in
  start)
    "$STACK_ROOT/scripts/load-mm-images.sh" "$STACK_ROOT" || true
    ensure_lightweight_images
    ensure_heavy_ocr_images
    ensure_model_service_images
    start_available_services
    local_compose="$(compose_cmd)"
    cd "$STACK_ROOT"
    $local_compose -f "$STACK_ROOT/docker-compose.yml" up -d "${START_SERVICES[@]}"
    verify_started_services
    build_deferred_heavy_services_background
    ;;
  stop)
    local_compose="$(compose_cmd)"
    cd "$STACK_ROOT"
    $local_compose -f "$STACK_ROOT/docker-compose.yml" down --remove-orphans || true
    ;;
  *)
    echo "usage: $0 <start|stop> [stack_root]" >&2
    exit 2
    ;;
esac
EOS
chmod +x "$STACK_ROOT/scripts/manage-mm-stack.sh"

cat > /etc/systemd/system/nas-mm-docker.service <<'EOF'
[Unit]
Description=NAS MM Docker Stack
After=docker.service nas-root.service nas-infra-nats.service nas-infra-qdrant.service nas-ai-gateway.service
Wants=docker.service nas-root.service nas-infra-nats.service nas-infra-qdrant.service nas-ai-gateway.service

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=__STACK_ROOT__
EnvironmentFile=-/etc/nas/nas.env
EnvironmentFile=-/opt/nas-ai-module/config/runtime.env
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
Environment="MM_DOCKER_REBUILD_SERVICES=__MM_DOCKER_REBUILD_SERVICES_VALUE__"
# MM runtime runs in Docker containers. Containers share /run/nas for Unix
# domain sockets and do not publish any TCP ports.
ExecStartPre=/bin/bash -lc 'sock="${AI_GATEWAY_UNIX_SOCKET:-${NAS_RUN_DIR:-/run/nas}/ai-gateway.sock}"; for i in $(seq 1 120); do [[ -S "$sock" ]] && exit 0; sleep 1; done; echo "AI gateway socket not ready: $sock" >&2; exit 1'
ExecStart=__STACK_ROOT__/scripts/manage-mm-stack.sh start __STACK_ROOT__
ExecStop=__STACK_ROOT__/scripts/manage-mm-stack.sh stop __STACK_ROOT__
StandardOutput=journal
StandardError=journal
TimeoutStartSec=0

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/nas-mm-gateway.service <<'EOF'
[Unit]
Description=NAS MM Gateway (UDS orchestrator)
After=nas-root.service nas-infra-nats.service nas-infra-qdrant.service network-online.target
Wants=nas-root.service nas-infra-nats.service nas-infra-qdrant.service network-online.target

[Service]
Type=simple
WorkingDirectory=__STACK_ROOT__/nas-mm-gateway
EnvironmentFile=-/etc/nas/nas.env
ExecStartPre=/bin/mkdir -p /run/nas/mm /var/lib/nas/mm-gateway
ExecStartPre=__STACK_ROOT__/scripts/wait-nas-config-socket.sh /run/nas/nas-config.sock 120
ExecStartPre=/bin/bash -lc '__STACK_ROOT__/scripts/wait-tcp-port.sh "${NAS_NATS_LISTEN_ADDR:-127.0.0.1:4222}" 120'
ExecStartPre=/bin/bash -lc '__STACK_ROOT__/scripts/wait-tcp-port.sh "${NAS_QDRANT_HTTP_ADDR:-127.0.0.1:6333}" 120'
ExecStart=__STACK_ROOT__/nas-mm-gateway/bin/nas-mm-gateway -bootstrap __STACK_ROOT__/nas-mm-gateway/configs/bootstrap.json
Restart=always
RestartSec=3
StandardOutput=journal
StandardError=journal
TimeoutStartSec=180

[Install]
WantedBy=nas-stack.target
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
    /etc/systemd/system/nas-mm-docker.service \
  /etc/systemd/system/nas-mm-gateway.service

write_mm_module_service() {
  local unit="$1" desc="$2" rel_dir="$3" bin="$4" extra_after="${5:-nas-mm-gateway.service}"
  local workdir="${STACK_ROOT}/${rel_dir}"
  cat > "/etc/systemd/system/${unit}" <<EOF
[Unit]
Description=${desc}
After=${extra_after}
Wants=${extra_after}

[Service]
Type=simple
WorkingDirectory=${workdir}
EnvironmentFile=-/etc/nas/nas.env
ExecStartPre=/bin/mkdir -p /run/nas/mm
ExecStart=${workdir}/bin/${bin} -config ${workdir}/configs/config.json
Restart=always
RestartSec=3
StandardOutput=journal
StandardError=journal
TimeoutStartSec=120

[Install]
WantedBy=nas-stack.target
EOF
}

write_mm_module_service nas-mm-core-meta.service "NAS MM Core Meta Module (UDS)" "nas-mm-modules/core-meta-module" core-meta-module
write_mm_module_service nas-mm-context-gate.service "NAS MM Context Gate Module (UDS)" "nas-mm-modules/context-gate-module" context-gate-module
write_mm_module_service nas-mm-thumbnail.service "NAS MM Thumbnail Module (UDS)" "nas-mm-modules/thumbnail-module" thumbnail-module
write_mm_module_service nas-mm-face-pipeline.service "NAS MM Face Pipeline Module (UDS)" "nas-mm-modules/face-pipeline-module" face-pipeline-module
write_mm_module_service nas-mm-animal-pipeline.service "NAS MM Animal Pipeline Module (UDS)" "nas-mm-modules/animal-pipeline-module" animal-pipeline-module
write_mm_module_service nas-mm-video-pipeline.service "NAS MM Video Pipeline Module (UDS)" "nas-mm-modules/video-pipeline-module" video-pipeline-module
write_mm_module_service nas-mm-index.service "NAS MM Index Module (UDS)" "nas-mm-modules/mm-index-module" mm-index-module
write_mm_module_service nas-mm-text-index.service "NAS MM Text Index Module (UDS)" "nas-mm-modules/text-index-module" text-index-module
write_mm_module_service nas-mm-content-search.service "NAS MM Content Search Module (UDS)" "nas-mm-modules/content-search-module" content-search-module
write_mm_module_service nas-mm-memory-index.service "NAS MM Memory Index Module (UDS)" "nas-mm-modules/memory-index-module" memory-index-module

runtime_config_previous_sha="$(cat "$CONFIG_STATE_FILE" 2>/dev/null || true)"
runtime_config_current_sha="$(runtime_config_sha)"
runtime_config_changed=0
rm -rf "$CONFIG_CHANGE_DIR"
mkdir -p "$CONFIG_CHANGE_DIR"
if [[ -z "$runtime_config_previous_sha" || "$runtime_config_previous_sha" != "$runtime_config_current_sha" ]]; then
  runtime_config_changed=1
  : > "$CONFIG_CHANGE_DIR/runtime-config"
fi

systemctl daemon-reload
systemctl disable --now \
  nas-mm-gateway.service \
  nas-mm-core-meta.service \
  nas-mm-context-gate.service \
  nas-mm-thumbnail.service \
  nas-mm-face-pipeline.service \
  nas-mm-animal-pipeline.service \
  nas-mm-video-pipeline.service \
  nas-mm-index.service \
  nas-mm-text-index.service \
  nas-mm-memory-index.service >/dev/null 2>&1 || true
systemctl unmask nas-mm-docker.service >/dev/null 2>&1 || true
systemctl enable nas-mm-docker.service
MM_DOCKER_SERVICE_START_MODE="${MM_DOCKER_SERVICE_START_MODE:-now}"
case "$MM_DOCKER_SERVICE_START_MODE" in
  now|defer) ;;
  *)
    echo "[install-mm-docker][error] invalid MM_DOCKER_SERVICE_START_MODE=${MM_DOCKER_SERVICE_START_MODE} (expected: now|defer)" >&2
    exit 2
    ;;
esac
if [[ "$MM_DOCKER_SERVICE_START_MODE" == "defer" ]]; then
  echo "[install-mm-docker] nas-mm-docker.service installed and enabled; service start deferred"
  echo "[install-mm-docker] nas-mm-docker.service installed"
  exit 0
fi
# Bundle install runs this before install_systemd_services may have run; nas-root/socket may not exist yet.
# Restart only when image or runtime config fingerprints changed; otherwise keep hot containers running.
if systemctl is-active --quiet nas-root.service 2>/dev/null; then
  service_apply_ok=0
  if find "${IMAGE_CHANGE_DIR:-$STACK_ROOT/.install-images-changed}" -type f -print -quit 2>/dev/null | grep -q .; then
    changed_services="$(find "${IMAGE_CHANGE_DIR:-$STACK_ROOT/.install-images-changed}" -type f -printf '%f ' 2>/dev/null || true)"
    echo "[install-mm-docker] image changes detected, restarting nas-mm-docker: ${changed_services:-unknown}"
    systemctl restart nas-mm-docker.service && service_apply_ok=1 \
      || echo "[install-mm-docker][warn] nas-mm-docker restart failed (fix nas-root/socket then: systemctl restart nas-mm-docker.service)" >&2
  elif [[ "$runtime_config_changed" == "1" ]]; then
    echo "[install-mm-docker] runtime config changed, restarting nas-mm-docker"
    systemctl restart nas-mm-docker.service && service_apply_ok=1 \
      || echo "[install-mm-docker][warn] nas-mm-docker restart failed (fix nas-root/socket then: systemctl restart nas-mm-docker.service)" >&2
  elif systemctl is-active --quiet nas-mm-docker.service 2>/dev/null; then
    if mm_docker_stack_running; then
      echo "[install-mm-docker] no MM image/config changes detected; keeping nas-mm-docker running"
      service_apply_ok=1
    else
      echo "[install-mm-docker] nas-mm-docker.service is active but containers are missing; restarting nas-mm-docker"
      systemctl restart nas-mm-docker.service && service_apply_ok=1 \
        || echo "[install-mm-docker][warn] nas-mm-docker restart failed (fix nas-root/socket then: systemctl restart nas-mm-docker.service)" >&2
    fi
  else
    echo "[install-mm-docker] no MM image/config changes detected; starting nas-mm-docker"
    systemctl start nas-mm-docker.service && service_apply_ok=1 \
      || echo "[install-mm-docker][warn] nas-mm-docker start failed (fix nas-root/socket then: systemctl start nas-mm-docker.service)" >&2
  fi
  if [[ "$service_apply_ok" == "1" ]]; then
    mkdir -p "$CONFIG_STATE_DIR"
    printf '%s\n' "$runtime_config_current_sha" > "$CONFIG_STATE_FILE"
  fi
else
  echo "[install-mm-docker] nas-root not active yet; nas-mm-docker enabled only — start after nas-root (e.g. systemctl start nas-stack.target)"
fi

echo "[install-mm-docker] nas-mm-docker.service installed"
