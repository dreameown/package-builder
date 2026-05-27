#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="$ROOT_DIR/build_package"
DEFAULT_NEXUSGEN_DIR="$ROOT_DIR/nexusgen1-rescue-clean"
if [[ ! -d "$DEFAULT_NEXUSGEN_DIR/server" || ! -d "$DEFAULT_NEXUSGEN_DIR/client" ]]; then
  DEFAULT_NEXUSGEN_DIR="$ROOT_DIR/nexusgen1"
fi
NEXUSGEN_DIR="${NEXUSGEN_DIR:-$DEFAULT_NEXUSGEN_DIR}"
OUT_DIR="$BUILD_DIR/output"

ENV_FILE="$BUILD_DIR/urls.env"
SOURCE_PROFILE="${SOURCE_PROFILE:-cn}"
BUNDLE_PROFILE="${BUNDLE_PROFILE:-full}" # deprecated: prefer --profile
CLEAN_BUILD="${CLEAN_BUILD:-1}"          # default: clean before bundling to avoid stale artifacts
PURGE_DOWNLOAD_CACHE="${PURGE_DOWNLOAD_CACHE:-0}" # default: never delete build_package/downloads cache
PACKAGE_GIT_COMMIT="${PACKAGE_GIT_COMMIT:-$(git -C "$NEXUSGEN_DIR" rev-parse --short HEAD 2>/dev/null || git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)}"
PACKAGE_BUILD_TIME="${PACKAGE_BUILD_TIME:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"

usage() {
  cat <<USAGE
usage: $0 [options]

Options:
  --profile <full|dev>          bundle profile (default: full)
  --source-profile <cn|global>  source mirror profile for package/docker builds (default: cn)
  --env-file <path>             override urls env file (default: $BUILD_DIR/urls.env)
  --clean                       clean old build artifacts before bundling (default)
  --no-clean                    skip cleaning step
  --mm-image-download <0|1>     allow building/downloading mm docker images (default: 1)
                                (used when MM_DOCKER_PACKAGE_IMAGES=1)
  --mm-image-force-rebuild <0|1>  force rebuild mm docker images (default: 0)
  -h, --help                    show this help

Environment:
  NEXUSGEN_DIR=<path>            override nexusgen source dir (default: $NEXUSGEN_DIR)

Examples:
  bash prepare_bundle.sh --profile dev
  bash prepare_bundle.sh --profile full --source-profile global
  NEXUSGEN_DIR=../nexusgen1-rescue-clean bash prepare_bundle.sh --profile full
  bash prepare_bundle.sh --profile full --env-file ./urls.env
  bash prepare_bundle.sh --clean
  bash prepare_bundle.sh --no-clean
  bash prepare_bundle.sh --mm-image-download 0
  bash prepare_bundle.sh --mm-image-force-rebuild 1
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      BUNDLE_PROFILE="${2:-}"; shift 2 ;;
    --source-profile)
      SOURCE_PROFILE="${2:-}"; shift 2 ;;
    --env-file)
      ENV_FILE="${2:-}"; shift 2 ;;
    --clean)
      CLEAN_BUILD=1; shift ;;
    --no-clean)
      CLEAN_BUILD=0; shift ;;
    --mm-image-download)
      MM_DOCKER_ALLOW_DOWNLOAD="${2:-}"; shift 2 ;;
    --mm-image-force-rebuild)
      MM_DOCKER_FORCE_REBUILD_IMAGES="${2:-}"; shift 2 ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "[prepare] unknown arg: $1" >&2
      usage
      exit 2
      ;;
  esac
done

case "$BUNDLE_PROFILE" in
  full|dev) ;;
  *)
    echo "[prepare] invalid profile: $BUNDLE_PROFILE (expected: full|dev)" >&2
    exit 2
    ;;
esac

# shellcheck source=scripts/source-profile.sh
source "$BUILD_DIR/scripts/source-profile.sh"
apply_source_profile_defaults

BUNDLE_SUFFIX=""
if [[ "$BUNDLE_PROFILE" != "full" ]]; then
  BUNDLE_SUFFIX="_${BUNDLE_PROFILE}"
fi
if [[ "$SOURCE_PROFILE" != "cn" ]]; then
  BUNDLE_SUFFIX="${BUNDLE_SUFFIX}_${SOURCE_PROFILE}"
fi

BUNDLE_NAME="nas_offline_bundle${BUNDLE_SUFFIX}_$(date +%Y%m%d_%H%M%S)"
BUNDLE_DIR="$OUT_DIR/$BUNDLE_NAME"

# macOS: prevent AppleDouble (._*) files when copying/tarring.
export COPYFILE_DISABLE=1

mkdir -p "$OUT_DIR"
rm -rf "$BUNDLE_DIR"
mkdir -p "$BUNDLE_DIR"/{downloads,bin,apps,scripts,configs,etc_config}
mkdir -p "$BUILD_DIR/downloads"

# Layer 1: committed release pins (no implicit GitHub "latest").
if [[ -f "$BUILD_DIR/urls.pinned.env" ]]; then
  # shellcheck source=/dev/null
  source "$BUILD_DIR/urls.pinned.env"
fi
# Layer 2: urls.env or path from $1 overrides pins.
if [[ -f "$ENV_FILE" ]]; then
  # shellcheck source=/dev/null
  source "$ENV_FILE"
fi

TARGET_OS="${TARGET_OS:-linux}"
TARGET_ARCHS="${TARGET_ARCHS:-amd64 arm64}"
NAS_INDEX_PACKAGE_PY_WORKER_BINS="${NAS_INDEX_PACKAGE_PY_WORKER_BINS:-0}"
NAS_INDEX_SYSTEM_DIR="$ROOT_DIR/server-data-service/nas-index-system"
ENABLE_NAS_INDEX_SYSTEM="${ENABLE_NAS_INDEX_SYSTEM:-auto}"
REQUIRE_WEB_ASSETS="${REQUIRE_WEB_ASSETS:-1}"
MM_TORCH_PRELOAD_WHEELS="${MM_TORCH_PRELOAD_WHEELS:-0}"
MM_TORCH_INDEX_URL="${MM_TORCH_INDEX_URL:-https://download.pytorch.org/whl/cpu}"
MM_TORCH_WHEELHOUSE_DIR="${MM_TORCH_WHEELHOUSE_DIR:-$BUILD_DIR/downloads/torch_wheels}"
MM_TORCH_PACKAGES="${MM_TORCH_PACKAGES:-}"
MM_TORCH_PRELOAD_PYTHON="${MM_TORCH_PRELOAD_PYTHON:-python3}"
MM_DOCKER_PACKAGE_IMAGES="${MM_DOCKER_PACKAGE_IMAGES:-0}"
MM_DOCKER_IMAGE_PLATFORM="${MM_DOCKER_IMAGE_PLATFORM:-linux/amd64}"
MM_DOCKER_ALLOW_DOWNLOAD="${MM_DOCKER_ALLOW_DOWNLOAD:-1}"
MM_DOCKER_FORCE_REBUILD_IMAGES="${MM_DOCKER_FORCE_REBUILD_IMAGES:-0}"
MM_DOCKER_FORCE_REBUILD_ANIMAL_MODEL="${MM_DOCKER_FORCE_REBUILD_ANIMAL_MODEL:-0}"

log() { echo "[prepare] $*"; }
warn() { echo "[prepare][warn] $*" >&2; }

is_nas_index_enabled() {
  case "$ENABLE_NAS_INDEX_SYSTEM" in
    1|true|TRUE|yes|YES|on|ON) return 0 ;;
    0|false|FALSE|no|NO|off|OFF) return 1 ;;
    auto|AUTO|"")
      [[ -d "$NAS_INDEX_SYSTEM_DIR" ]] && return 0
      return 1
      ;;
    *)
      warn "invalid ENABLE_NAS_INDEX_SYSTEM=$ENABLE_NAS_INDEX_SYSTEM, fallback to auto"
      [[ -d "$NAS_INDEX_SYSTEM_DIR" ]] && return 0
      return 1
      ;;
  esac
}

clean_before_bundle() {
  log "clean enabled: removing old bundle outputs and nas-index build caches"
  rm -rf "$OUT_DIR"/nas_offline_bundle* 2>/dev/null || true
  rm -rf "$ROOT_DIR/server-data-service/nas-index-system/dist" 2>/dev/null || true
  rm -rf "$ROOT_DIR/server-data-service/nas-index-system/.venv-nuitka" 2>/dev/null || true
  rm -f "$ROOT_DIR/server-data-service/nas-index-system/bin/content-worker" \
        "$ROOT_DIR/server-data-service/nas-index-system/bin/embedding-worker" \
        "$ROOT_DIR/server-data-service/nas-index-system/bin/thumbnail-worker" 2>/dev/null || true
  if [[ "${PURGE_DOWNLOAD_CACHE}" == "1" ]]; then
    log "PURGE_DOWNLOAD_CACHE=1: removing build_package/downloads/*.tar.gz and model cache files"
    rm -f "$BUILD_DIR/downloads/"*.tar.gz \
          "$BUILD_DIR/downloads/mm-yolo11n.pt" \
          "$BUILD_DIR/downloads/mm-face-cascade.xml" \
          "$BUILD_DIR/downloads/insightface-buffalo_l.zip" 2>/dev/null || true
  else
    log "keeping download cache: $BUILD_DIR/downloads"
  fi
}

if [[ "${CLEAN_BUILD}" == "1" ]]; then
  # Clean build must never reuse old local images.
  MM_DOCKER_FORCE_REBUILD_IMAGES=1
  clean_before_bundle
fi
# clean_before_bundle may remove current $BUNDLE_DIR (it clears old bundles),
# so always recreate the working bundle dirs after clean step.
mkdir -p "$BUNDLE_DIR"/{downloads,bin,apps,scripts,configs,etc_config}
mkdir -p "$BUILD_DIR/downloads"
log "bundle git commit: ${PACKAGE_GIT_COMMIT}"
log "bundle build time: ${PACKAGE_BUILD_TIME}"
log "source profile: ${SOURCE_PROFILE}"
printf 'SOURCE_PROFILE=%q\n' "$SOURCE_PROFILE" > "$BUNDLE_DIR/configs/source-profile.env"

# Cross-compile from macOS: bundle must target Linux (never darwin).
if [[ "$(uname -s)" == Darwin ]]; then
  if [[ "$TARGET_OS" != linux ]]; then
    echo "[prepare] On macOS, TARGET_OS must be linux for NAS bundles (got: $TARGET_OS)" >&2
    exit 1
  fi
  log "host is macOS: building Linux binaries (GOOS=linux, TARGET_ARCHS=$TARGET_ARCHS)"
fi

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || { echo "missing command: $1" >&2; exit 1; }
}

ensure_go_module_decl() {
  local project_dir="$1"
  local default_module="$2"
  local gomod_file="$project_dir/go.mod"
  [[ -f "$gomod_file" ]] || {
    echo "[prepare] missing go.mod: $gomod_file" >&2
    exit 1
  }
  if ! awk '/^[[:space:]]*module[[:space:]]+/ { found=1; exit 0 } END { exit(found ? 0 : 1) }' "$gomod_file"; then
    warn "go.mod missing module declaration in $project_dir, auto-fixing to '$default_module'"
    (
      cd "$project_dir"
      go mod edit -module="$default_module"
    )
  fi
}

safe_copy() {
  local src="$1"
  local dst="$2"
  if [[ -e "$src" ]]; then
    if command -v rsync >/dev/null 2>&1; then
      # rsync gives us robust excludes on macOS (avoid .DS_Store / AppleDouble).
      # Do not use --delete: bundle bin/ is merged from nas_all_in_one/dist plus
      # build_package/bin; --delete would wipe the Go binaries when copying the latter.
      rsync -a \
        --exclude='.DS_Store' \
        --exclude='._*' \
        "$src" "$dst"
    else
      cp -R "$src" "$dst"
    fi
  else
    warn "skip missing path: $src"
  fi
}

write_kv_line() {
  local file="$1"
  local key="$2"
  local value="$3"
  local escaped
  escaped="$(printf '%s' "$value" | sed 's/[\/&]/\\&/g')"
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    sed -i.bak "s/^${key}=.*/${key}=${escaped}/" "$file"
    rm -f "${file}.bak"
  else
    printf '%s=%s\n' "$key" "$value" >> "$file"
  fi
}

quote_env_value() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  printf '"%s"' "$value"
}

write_nas_env_config() {
  local src="$ROOT_DIR/deploy/systemd/nas.env"
  local dst_dir="$BUNDLE_DIR/etc_config/nas"
  local dst="$dst_dir/nas.env"
  mkdir -p "$dst_dir"
  if [[ -f "$src" ]]; then
    cp "$src" "$dst"
  else
    : > "$dst"
  fi

  write_kv_line "$dst" "NAS_CENTER_AUTH_URL" "${NAS_CENTER_AUTH_URL:-https://mixer.nexusgen.net/auth}"
  write_kv_line "$dst" "NAS_AUTHD_CLOUD_V2_WORKER" "${NAS_AUTHD_CLOUD_V2_WORKER:-1}"
  write_kv_line "$dst" "NAS_AUTHD_CENTER_AUTH_URL" "${NAS_AUTHD_CENTER_AUTH_URL:-${NAS_CENTER_AUTH_URL:-https://mixer.nexusgen.net/auth}}"
  write_kv_line "$dst" "NAS_AUTHD_V2_WEBAUTHN_RP_ID" "${NAS_AUTHD_V2_WEBAUTHN_RP_ID:-nas-fe.nexusgen.net}"
  write_kv_line "$dst" "NAS_AUTHD_V2_WEBAUTHN_RP_NAME" "$(quote_env_value "${NAS_AUTHD_V2_WEBAUTHN_RP_NAME:-NexusGen NAS}")"
  write_kv_line "$dst" "NAS_AUTHD_V2_WEBAUTHN_ORIGIN" "${NAS_AUTHD_V2_WEBAUTHN_ORIGIN:-https://nas-fe.nexusgen.net}"
  write_kv_line "$dst" "NAS_AUTHD_LAN_ADMIN_TOKEN" "${NAS_AUTHD_LAN_ADMIN_TOKEN:-}"
}

mm_platform_to_go() {
  local platform="$1"
  local os="${platform%%/*}"
  local arch="${platform##*/}"
  local goarch
  case "$arch" in
    amd64|x86_64) goarch="amd64" ;;
    arm64|aarch64) goarch="arm64" ;;
    *) goarch="$arch" ;;
  esac
  echo "${os}|${goarch}"
}

build_mm_runtime_binaries() {
  local mm_root="$1"
  local platform="$2"
  local os_arch goos goarch
  os_arch="$(mm_platform_to_go "$platform")"
  goos="${os_arch%%|*}"
  goarch="${os_arch##*|}"

  log "build nas-mm runtime binaries for ${goos}/${goarch}"

  mkdir -p "$mm_root/nas-mm-gateway/bin"
  (
    cd "$mm_root/nas-mm-gateway"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" \
      -o "bin/nas-mm-gateway" ./cmd/gateway
  )
  chmod +x "$mm_root/nas-mm-gateway/bin/nas-mm-gateway"

  mkdir -p "$mm_root/nas-mm-modules/context-gate-module/bin"
  (
    cd "$mm_root/nas-mm-modules/context-gate-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" \
      -o "bin/context-gate-module" ./cmd/context-gate
  )
  chmod +x "$mm_root/nas-mm-modules/context-gate-module/bin/context-gate-module"

  mkdir -p "$mm_root/nas-mm-modules/core-meta-module/bin"
  (
    cd "$mm_root/nas-mm-modules/core-meta-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" \
      -o "bin/core-meta-module" ./cmd/core-meta
  )
  chmod +x "$mm_root/nas-mm-modules/core-meta-module/bin/core-meta-module"

  mkdir -p "$mm_root/nas-mm-modules/thumbnail-module/bin"
  (
    cd "$mm_root/nas-mm-modules/thumbnail-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" \
      -o "bin/thumbnail-module" ./cmd/thumbnail
  )
  chmod +x "$mm_root/nas-mm-modules/thumbnail-module/bin/thumbnail-module"

  mkdir -p "$mm_root/nas-mm-modules/animal-pipeline-module/bin"
  (
    cd "$mm_root/nas-mm-modules/animal-pipeline-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" \
      -o "bin/animal-pipeline-module" ./cmd/animal-pipeline
  )
  chmod +x "$mm_root/nas-mm-modules/animal-pipeline-module/bin/animal-pipeline-module"

  mkdir -p "$mm_root/nas-mm-modules/video-pipeline-module/bin"
  (
    cd "$mm_root/nas-mm-modules/video-pipeline-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" \
      -o "bin/video-pipeline-module" ./cmd/video-pipeline
  )
  chmod +x "$mm_root/nas-mm-modules/video-pipeline-module/bin/video-pipeline-module"

  mkdir -p "$mm_root/nas-mm-modules/face-pipeline-module/bin"
  (
    cd "$mm_root/nas-mm-modules/face-pipeline-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" \
      -o "bin/face-pipeline-module" ./cmd/face-pipeline
  )
  chmod +x "$mm_root/nas-mm-modules/face-pipeline-module/bin/face-pipeline-module"

  mkdir -p "$mm_root/nas-mm-modules/text-index-module/bin"
  (
    cd "$mm_root/nas-mm-modules/text-index-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" \
      -o "bin/text-index-module" ./cmd/text-index
  )
  chmod +x "$mm_root/nas-mm-modules/text-index-module/bin/text-index-module"

  mkdir -p "$mm_root/nas-mm-modules/mm-index-module/bin"
  (
    cd "$mm_root/nas-mm-modules/mm-index-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" \
      -o "bin/mm-index-module" ./cmd/mm-index
  )
  chmod +x "$mm_root/nas-mm-modules/mm-index-module/bin/mm-index-module"

  mkdir -p "$mm_root/nas-mm-modules/memory-index-module/bin"
  (
    cd "$mm_root/nas-mm-modules/memory-index-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" \
      -o "bin/memory-index-module" ./cmd/memory-index
  )
  chmod +x "$mm_root/nas-mm-modules/memory-index-module/bin/memory-index-module"

}

ensure_mm_docker_images_cached() {
  local mm_root="$1"
  local compose_file="$mm_root/docker-compose.yml"
  local cache_dir="$BUILD_DIR/downloads/mm_docker_images"
  local bundle_images_dir="$mm_root/images"
  local need_build=0
  local need_docker=0
  local docker_ready=0
  local force_rebuild="${MM_DOCKER_FORCE_REBUILD_IMAGES:-0}"
  local force_rebuild_animal_model="${MM_DOCKER_FORCE_REBUILD_ANIMAL_MODEL:-0}"
  local image_os_arch
  local item service image tar_name tar_path
  local missing_services=()
  local blocked_services=()
  local targets=(
    "nas-mm-gateway|nas-mm-gateway:local"
    "context-gate-module|context-gate-module:local"
    "core-meta-module|core-meta-module:local"
    "animal-pipeline-module|animal-pipeline-module:local"
    "animal-model-service|animal-model-service:local"
    "thumbnail-module|thumbnail-module:local"
    "video-pipeline-module|video-pipeline-module:local"
    "face-pipeline-module|face-pipeline-module:local"
    "face-model-service|face-model-service:local"
    "mm-index-module|mm-index-module:local"
    "text-index-module|text-index-module:local"
    "memory-index-module|memory-index-module:local"
    "doc-ocr-module|doc-ocr-module:local"
    "doc-postprocess-module|doc-postprocess-module:local"
  )

  thumbnail_image_has_video_support() {
    local image="$1"
    docker image inspect "$image" >/dev/null 2>&1 || return 1
    docker run --rm --entrypoint sh "$image" -lc '
      command -v ffmpeg >/dev/null &&
      strings /opt/thumbnail-module/thumbnail-module | grep -Eq "decode video frame|owner_user_id is required for video"
    ' >/dev/null 2>&1
  }

  if [[ "${MM_DOCKER_PACKAGE_IMAGES}" != "1" ]]; then
    log "skip nas-mm docker image packaging (MM_DOCKER_PACKAGE_IMAGES=${MM_DOCKER_PACKAGE_IMAGES})"
    return 0
  fi

  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    docker_ready=1
  fi

  mkdir -p "$cache_dir" "$bundle_images_dir"

  for item in "${targets[@]}"; do
    service="${item%%|*}"
    image="${item##*|}"
    tar_name="${image//[:\/]/_}.tar"
    tar_path="$cache_dir/$tar_name"

    if [[ "$force_rebuild" == "1" ]]; then
      if [[ "$service" == "animal-model-service" && "$force_rebuild_animal_model" != "1" ]]; then
        if [[ "$docker_ready" == "1" ]] && docker image inspect "$image" >/dev/null 2>&1; then
          image_os_arch="$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image" 2>/dev/null || true)"
          if [[ "$image_os_arch" == "$MM_DOCKER_IMAGE_PLATFORM" ]]; then
            log "skip force rebuild for heavy image: $image ($image_os_arch)"
            continue
          fi
        fi
      fi
      need_build=1
      need_docker=1
      missing_services+=( "$service" )
      continue
    fi

    if [[ "$docker_ready" == "1" ]] && docker image inspect "$image" >/dev/null 2>&1; then
      image_os_arch="$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image" 2>/dev/null || true)"
      if [[ "$image_os_arch" == "$MM_DOCKER_IMAGE_PLATFORM" ]]; then
        if [[ "$service" == "thumbnail-module" ]] && ! thumbnail_image_has_video_support "$image"; then
          warn "local image $image lacks ffmpeg or video thumbnail support, will rebuild"
          if [[ "${MM_DOCKER_ALLOW_DOWNLOAD}" != "1" ]]; then
            blocked_services+=( "$service" )
          else
            need_build=1
            need_docker=1
            missing_services+=( "$service" )
          fi
          continue
        fi
        log "reuse local image: $image ($image_os_arch)"
        continue
      fi
      warn "local image arch mismatch for $image: $image_os_arch (need $MM_DOCKER_IMAGE_PLATFORM), will rebuild/cache-load"
    fi

    if [[ -s "$tar_path" ]]; then
      if [[ "$docker_ready" == "1" ]]; then
        log "load cached image tar: $tar_path"
        docker load -i "$tar_path" >/dev/null
        if docker image inspect "$image" >/dev/null 2>&1; then
          image_os_arch="$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image" 2>/dev/null || true)"
          if [[ "$image_os_arch" == "$MM_DOCKER_IMAGE_PLATFORM" ]]; then
            if [[ "$service" == "thumbnail-module" ]] && ! thumbnail_image_has_video_support "$image"; then
              warn "cached image $image lacks ffmpeg or video thumbnail support, will rebuild"
              if [[ "${MM_DOCKER_ALLOW_DOWNLOAD}" != "1" ]]; then
                blocked_services+=( "$service" )
              else
                need_build=1
                need_docker=1
                missing_services+=( "$service" )
              fi
              continue
            fi
            continue
          fi
          warn "cached image arch mismatch for $image: $image_os_arch (need $MM_DOCKER_IMAGE_PLATFORM), will rebuild"
        fi
      else
        continue
      fi
      warn "cached tar did not provide usable image $image, will rebuild $service"
    fi

    if [[ "${MM_DOCKER_ALLOW_DOWNLOAD}" != "1" ]]; then
      blocked_services+=( "$service" )
      continue
    fi

    need_build=1
    need_docker=1
    missing_services+=( "$service" )
  done

  if (( ${#blocked_services[@]} > 0 )); then
    echo "[prepare] mm image download/build is disabled (MM_DOCKER_ALLOW_DOWNLOAD=${MM_DOCKER_ALLOW_DOWNLOAD})" >&2
    echo "[prepare] missing images without local/cache for services: ${blocked_services[*]}" >&2
    echo "[prepare] fix options:" >&2
    echo "  1) set --mm-image-download 1 (or MM_DOCKER_ALLOW_DOWNLOAD=1)" >&2
    echo "  2) pre-seed cache tar files under $cache_dir" >&2
    echo "  3) disable image packaging: MM_DOCKER_PACKAGE_IMAGES=0" >&2
    exit 1
  fi

  if [[ "$need_docker" == "1" && "$docker_ready" != "1" ]]; then
    echo "[prepare] docker is required to build missing mm images for platform ${MM_DOCKER_IMAGE_PLATFORM}" >&2
    echo "[prepare] fix options:" >&2
    echo "  1) start/install docker and rerun prepare_bundle.sh" >&2
    echo "  2) pre-seed cache tar files under $cache_dir" >&2
    echo "  3) disable image packaging: MM_DOCKER_PACKAGE_IMAGES=0" >&2
    exit 1
  fi

  if [[ "$need_build" == "1" ]]; then
    if [[ " ${missing_services[*]} " == *" face-model-service "* ]]; then
      local face_base="${MM_DOCKER_FACE_MODEL_BASE_IMAGE:-face-model-service-base:local}"
      if ! docker image inspect "$face_base" >/dev/null 2>&1; then
        log "building face model base image: $face_base"
        docker build \
          --build-arg "APT_MIRROR=${MM_DOCKER_APT_MIRROR:-}" \
          --build-arg "PIP_INDEX_URL=${MM_DOCKER_PIP_INDEX_URL:-https://pypi.org/simple}" \
          --build-arg "PIP_EXTRA_INDEX_URL=${MM_DOCKER_PIP_EXTRA_INDEX_URL:-}" \
          -f "$mm_root/nas-mm-modules/face-model-service/Dockerfile.base" \
          -t "$face_base" \
          "$mm_root/nas-mm-modules/face-model-service"
      fi
    fi
    log "building nas-mm docker images for missing services: ${missing_services[*]} (platform=$MM_DOCKER_IMAGE_PLATFORM)"
    (
      cd "$mm_root"
      DOCKER_DEFAULT_PLATFORM="$MM_DOCKER_IMAGE_PLATFORM" docker compose -f "$compose_file" build "${missing_services[@]}"
    )
  fi

  for item in "${targets[@]}"; do
    image="${item##*|}"
    tar_name="${image//[:\/]/_}.tar"
    tar_path="$cache_dir/$tar_name"
    docker image inspect "$image" >/dev/null 2>&1 || {
      echo "[prepare] expected image missing after prepare: $image" >&2
      exit 1
    }
    image_os_arch="$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image" 2>/dev/null || true)"
    if [[ "$image_os_arch" != "$MM_DOCKER_IMAGE_PLATFORM" ]]; then
      echo "[prepare] image platform mismatch: $image is $image_os_arch, expected $MM_DOCKER_IMAGE_PLATFORM" >&2
      exit 1
    fi
    log "cache/save image: $image -> $tar_path"
    docker save -o "$tar_path" "$image"
  done

  rm -rf "$bundle_images_dir"
  mkdir -p "$bundle_images_dir"
  safe_copy "$cache_dir/." "$bundle_images_dir/"
}

# Required bundle artifacts: fail the build instead of producing an incomplete offline bundle.
require_copy() {
  local src="$1"
  local dst="$2"
  [[ -e "$src" ]] || { echo "[prepare] required path missing: $src" >&2; exit 1; }
  if command -v rsync >/dev/null 2>&1; then
    rsync -a \
      --exclude='.DS_Store' \
      --exclude='._*' \
      "$src" "$dst"
  else
    cp -R "$src" "$dst"
  fi
}

patch_ai_systemd_for_dev() {
  local dir="$1"
  python3 - "$dir" <<'PY'
import pathlib
import re
import sys

base = pathlib.Path(sys.argv[1])

def patch_text(path, fn):
    t = path.read_text(encoding="utf-8")
    path.write_text(fn(t), encoding="utf-8")

for name in ("nas-ai-gateway.service", "nas-ai-worker-cpu.service", "nas-ai-worker-gpu.service"):
    p = base / name
    if not p.exists():
        continue
    def _service(text):
        text = re.sub(r"^After=.*$", "After=network-online.target", text, flags=re.M)
        text = re.sub(r"^Wants=.*$", "Wants=network-online.target", text, flags=re.M)
        text = re.sub(r"^ExecStartPre=.*\n?", "", text, flags=re.M)
        return text
    patch_text(p, _service)

target = base / "nas-ai-stack.target"
if target.exists():
    def _target(text):
        text = re.sub(
            r"^Wants=.*$",
            "Wants=nas-ai-gateway.service nas-ai-worker-cpu.service nas-ai-worker-gpu.service",
            text,
            flags=re.M,
        )
        text = re.sub(r"^After=.*$", "After=network-online.target", text, flags=re.M)
        return text
    patch_text(target, _target)
PY
}

github_latest_asset_url() {
  local repo="$1"
  local pattern="$2"
  local api="https://api.github.com/repos/${repo}/releases/latest"
  curl -fsSL "$api" | awk -v p="$pattern" -F '"' '
    /browser_download_url/ {
      url=$4
      if (url ~ p) { print url; exit 0 }
    }'
}

download_with_optional_sha() {
  local name="$1"
  local url="$2"
  local out="$3"
  local expected_sha="${4:-}"
  if [[ -z "$url" ]]; then
    warn "skip $name (URL empty)"
    return 0
  fi
  log "downloading $name"
  curl -fL "$url" -o "$out"
  if [[ -n "$expected_sha" ]]; then
    local got
    got="$(shasum -a 256 "$out" | awk '{print $1}')"
    if [[ "$got" != "$expected_sha" ]]; then
      echo "sha256 mismatch for $name: expected=$expected_sha got=$got" >&2
      exit 1
    fi
  fi
}

# Prefer build_package/downloads/<name>.tar.gz so repeated prepare_bundle runs need no network.
copy_local_or_download() {
  local name="$1"
  local url="$2"
  local out="$3"
  local expected_sha="${4:-}"
  local local_src="$BUILD_DIR/downloads/${name}.tar.gz"
  if [[ -s "$local_src" ]]; then
    log "using local $name ($local_src, no download)"
    cp "$local_src" "$out"
    if [[ -n "$expected_sha" ]]; then
      local got
      got="$(shasum -a 256 "$out" | awk '{print $1}')"
      if [[ "$got" != "$expected_sha" ]]; then
        echo "sha256 mismatch for local $name: expected=$expected_sha got=$got" >&2
        exit 1
      fi
    fi
    return 0
  fi
  if [[ -z "$url" ]]; then
    echo "[prepare] required archive missing and URL is empty: $name" >&2
    echo "[prepare] expected local cache: $local_src" >&2
    echo "[prepare] fix: set ${name^^}_URL in urls.env or run build_package/stage_third_party.sh first" >&2
    exit 1
  fi
  download_with_optional_sha "$name" "$url" "$local_src" "$expected_sha"
  if [[ ! -s "$local_src" ]]; then
    echo "[prepare] download did not produce required archive: $local_src" >&2
    exit 1
  fi
  log "cached $name to $local_src"
  cp "$local_src" "$out"
}

# Generic file version used by optional model artifacts.
copy_local_or_download_file() {
  local cache_name="$1"
  local url="$2"
  local out="$3"
  local expected_sha="${4:-}"
  local local_src="$BUILD_DIR/downloads/${cache_name}"
  if [[ -s "$local_src" ]]; then
    log "using local $cache_name ($local_src, no download)"
    cp "$local_src" "$out"
    if [[ -n "$expected_sha" ]]; then
      local got
      got="$(shasum -a 256 "$out" | awk '{print $1}')"
      if [[ "$got" != "$expected_sha" ]]; then
        echo "sha256 mismatch for local $cache_name: expected=$expected_sha got=$got" >&2
        exit 1
      fi
    fi
    return 0
  fi
  download_with_optional_sha "$cache_name" "$url" "$local_src" "$expected_sha"
  [[ -s "$local_src" ]] || return 0
  log "cached $cache_name to $local_src"
  cp "$local_src" "$out"
}

validate_ai_runtime_bundle() {
  local src_dockerfile="$ROOT_DIR/server-data-service/ai-system/Dockerfile.llm-vulkan"
  local bundled_dockerfile="$BUNDLE_DIR/apps/ai-system/Dockerfile.llm-vulkan"
  local bundled_source="$BUNDLE_DIR/apps/ai-system/llama.cpp-source.tar.gz"

  [[ -f "$bundled_dockerfile" ]] || {
    echo "[prepare] bundled AI Dockerfile missing: $bundled_dockerfile" >&2
    exit 1
  }
  [[ -s "$bundled_source" ]] || {
    echo "[prepare] bundled llama.cpp source archive missing: $bundled_source" >&2
    exit 1
  }

  local src_hash bundled_hash
  src_hash="$(shasum -a 256 "$src_dockerfile" | awk '{print $1}')"
  bundled_hash="$(shasum -a 256 "$bundled_dockerfile" | awk '{print $1}')"
  if [[ "$src_hash" != "$bundled_hash" ]]; then
    echo "[prepare] AI Dockerfile hash mismatch after copy" >&2
    echo "[prepare] source : $src_hash  $src_dockerfile" >&2
    echo "[prepare] bundled: $bundled_hash  $bundled_dockerfile" >&2
    exit 1
  fi

  grep -q 'spirv-headers' "$bundled_dockerfile" || {
    echo "[prepare] invalid AI Dockerfile: missing spirv-headers" >&2
    exit 1
  }
  grep -q 'SPIRV-HeadersConfig.cmake' "$bundled_dockerfile" || {
    echo "[prepare] invalid AI Dockerfile: missing SPIRV-HeadersConfig.cmake check" >&2
    exit 1
  }
  grep -q 'GGML_VULKAN=ON' "$bundled_dockerfile" || {
    echo "[prepare] invalid AI Dockerfile: missing GGML_VULKAN=ON" >&2
    exit 1
  }
  grep -q 'BUILD_SHARED_LIBS=ON' "$bundled_dockerfile" || {
    echo "[prepare] invalid AI Dockerfile: llama.cpp Vulkan runtime must build shared backend libraries" >&2
    exit 1
  }
  grep -q 'GGML_BACKEND_DL=ON' "$bundled_dockerfile" || {
    echo "[prepare] invalid AI Dockerfile: llama.cpp Vulkan runtime must enable dynamic backend loading" >&2
    exit 1
  }
  grep -q "name '\\*.so\\*'" "$bundled_dockerfile" || {
    echo "[prepare] invalid AI Dockerfile: missing shared library copy into runtime image" >&2
    exit 1
  }
  grep -q 'libggml-vulkan' "$bundled_dockerfile" || {
    echo "[prepare] invalid AI Dockerfile: missing build-time Vulkan backend artifact check" >&2
    exit 1
  }
  grep -q 'COPY llama.cpp-source.tar.gz' "$bundled_dockerfile" || {
    echo "[prepare] invalid AI Dockerfile: missing bundled llama.cpp source COPY" >&2
    exit 1
  }
  grep -q 'LLAMA_BUILD_UI=OFF' "$bundled_dockerfile" || {
    echo "[prepare] invalid AI Dockerfile: embedded llama.cpp UI must be disabled" >&2
    exit 1
  }
  if grep -q 'git clone' "$bundled_dockerfile"; then
    echo "[prepare] invalid AI Dockerfile: target-side git clone is not allowed" >&2
    exit 1
  fi
  if grep -q 'https://mirrors.aliyun.com/ubuntu' "$bundled_dockerfile"; then
    echo "[prepare] invalid AI Dockerfile: hard-coded https apt mirror is not allowed" >&2
    exit 1
  fi

  mkdir -p "$BUNDLE_DIR/.manifest"
  {
    echo "AI_DOCKERFILE_SHA256=$bundled_hash"
    echo "AI_LLAMA_CPP_SOURCE_SHA256=$(shasum -a 256 "$bundled_source" | awk '{print $1}')"
    echo "PACKAGE_GIT_COMMIT=$PACKAGE_GIT_COMMIT"
    echo "PACKAGE_BUILD_TIME=$PACKAGE_BUILD_TIME"
  } > "$BUNDLE_DIR/.manifest/ai-runtime.env"
  log "validated ai runtime bundle Dockerfile sha256=$bundled_hash"
}

resolve_mm_torch_packages_for_python() {
  local py_bin="$1"
  local py_ver major minor
  py_ver="$("$py_bin" -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")' 2>/dev/null || true)"
  major="${py_ver%%.*}"
  minor="${py_ver#*.}"

  if [[ -n "${MM_TORCH_PACKAGES}" ]]; then
    echo "${MM_TORCH_PACKAGES}"
    return 0
  fi

  if [[ "$major" == "3" ]]; then
    case "$minor" in
      10|11)
        echo "torch==2.2.2+cpu torchvision==0.17.2+cpu"
        return 0
        ;;
      12)
        echo "torch==2.4.1+cpu torchvision==0.19.1+cpu"
        return 0
        ;;
      13)
        echo "torch==2.11.0+cpu torchvision==0.26.0+cpu"
        return 0
        ;;
    esac
  fi

  echo "[prepare] unsupported Python ${py_ver} for torch wheel preload; set MM_TORCH_PACKAGES explicitly" >&2
  return 2
}

preload_mm_torch_wheels() {
  local py_bin="${MM_TORCH_PRELOAD_PYTHON}"
  command -v "$py_bin" >/dev/null 2>&1 || {
    echo "[prepare] missing python runtime for torch preload: $py_bin" >&2
    exit 1
  }
  local mm_torch_specs
  mm_torch_specs="$(resolve_mm_torch_packages_for_python "$py_bin")" || exit 1
  # shellcheck disable=SC2206
  local mm_torch_packages=( ${mm_torch_specs} )
  mkdir -p "${MM_TORCH_WHEELHOUSE_DIR}"
  log "preloading torch wheels (${mm_torch_specs}) using $py_bin"
  "$py_bin" -m pip download \
    --dest "${MM_TORCH_WHEELHOUSE_DIR}" \
    --index-url "${MM_TORCH_INDEX_URL}" \
    --only-binary=:all: \
    --prefer-binary \
    "${mm_torch_packages[@]}"
  compgen -G "${MM_TORCH_WHEELHOUSE_DIR}/torch-*.whl" >/dev/null || {
    echo "[prepare] torch wheel preload incomplete: missing torch wheel in ${MM_TORCH_WHEELHOUSE_DIR}" >&2
    exit 1
  }
  compgen -G "${MM_TORCH_WHEELHOUSE_DIR}/torchvision-*.whl" >/dev/null || {
    echo "[prepare] torch wheel preload incomplete: missing torchvision wheel in ${MM_TORCH_WHEELHOUSE_DIR}" >&2
    exit 1
  }
}

require_cmd curl
require_cmd tar
require_cmd npm
require_cmd go
require_cmd "${MM_TORCH_PRELOAD_PYTHON}"
[[ -d "$NEXUSGEN_DIR/server" ]] || { echo "missing nexusgen server dir: $NEXUSGEN_DIR/server" >&2; exit 1; }
[[ -d "$NEXUSGEN_DIR/edge-proxy" ]] || { echo "missing nexusgen edge-proxy dir: $NEXUSGEN_DIR/edge-proxy" >&2; exit 1; }

log "run mm config preflight checks"
python3 "$BUILD_DIR/scripts/check_mm_config_preflight.py"

export npm_config_update_notifier=false
export npm_config_audit=false
export npm_config_fund=false

npm_install_and_build() {
  local dir="$1"
  (
    cd "$dir"
    if [[ -f package-lock.json ]]; then
      # npm ci is preferred but can be flaky on some environments; fallback to npm install.
      if ! npm ci --no-audit --no-fund; then
        echo "[prepare][warn] npm ci failed in $dir, fallback to npm install" >&2
        npm install --no-audit --no-fund
      fi
    else
      npm install --no-audit --no-fund
    fi
    npm run build
  )
}

log "build nas_all_in_one binaries"
log "force clean nas_all_in_one/dist before rebuild"
rm -rf "$ROOT_DIR/nas_all_in_one/dist"
for arch in $TARGET_ARCHS; do
  # nas_all_in_one is an independent Go module; disable parent go.work
  # to avoid "module not in workspace" failures.
  (cd "$ROOT_DIR/nas_all_in_one" && GOWORK=off ./build.sh --os "$TARGET_OS" --arch "$arch")
done
safe_copy "$ROOT_DIR/nas_all_in_one/dist/." "$BUNDLE_DIR/bin/"

log "copy extra local binaries from build_package/bin and build_package/bins"
safe_copy "$BUILD_DIR/bin/." "$BUNDLE_DIR/bin/"
safe_copy "$BUILD_DIR/bins/." "$BUNDLE_DIR/bin/"

for arch in $TARGET_ARCHS; do
  [[ -x "$BUNDLE_DIR/bin/nas-root-linux-$arch" ]] || {
    echo "bundle bin missing nas-root-linux-$arch (check nas_all_in_one build and safe_copy order)" >&2
    exit 1
  }
  [[ -x "$BUNDLE_DIR/bin/nas-user-linux-$arch" ]] || {
    echo "bundle bin missing nas-user-linux-$arch (check nas_all_in_one build and safe_copy order)" >&2
    exit 1
  }
done

log "build nexusgen server"
log "force clean nexusgen server dist before rebuild"
rm -rf "$NEXUSGEN_DIR/server/dist"
npm_install_and_build "$NEXUSGEN_DIR/server"
node --check "$NEXUSGEN_DIR/server/dist/index.js"
mkdir -p "$BUNDLE_DIR/apps/nexusgen-server"
safe_copy "$NEXUSGEN_DIR/server/dist" "$BUNDLE_DIR/apps/nexusgen-server/"
safe_copy "$NEXUSGEN_DIR/server/package.json" "$BUNDLE_DIR/apps/nexusgen-server/"
safe_copy "$NEXUSGEN_DIR/server/package-lock.json" "$BUNDLE_DIR/apps/nexusgen-server/"
safe_copy "$NEXUSGEN_DIR/server/pm2.config.cjs" "$BUNDLE_DIR/apps/nexusgen-server/"
safe_copy "$NEXUSGEN_DIR/server/runtime-bootstrap.cjs" "$BUNDLE_DIR/apps/nexusgen-server/"

log "build edge-proxy"
log "force clean edge-proxy dist before rebuild"
rm -rf "$NEXUSGEN_DIR/edge-proxy/dist"
npm_install_and_build "$NEXUSGEN_DIR/edge-proxy"
mkdir -p "$BUNDLE_DIR/apps/edge-proxy"
safe_copy "$NEXUSGEN_DIR/edge-proxy/dist" "$BUNDLE_DIR/apps/edge-proxy/"
safe_copy "$NEXUSGEN_DIR/edge-proxy/config" "$BUNDLE_DIR/apps/edge-proxy/"
safe_copy "$NEXUSGEN_DIR/edge-proxy/package.json" "$BUNDLE_DIR/apps/edge-proxy/"
safe_copy "$NEXUSGEN_DIR/edge-proxy/package-lock.json" "$BUNDLE_DIR/apps/edge-proxy/"
safe_copy "$NEXUSGEN_DIR/edge-proxy/pm2.config.cjs" "$BUNDLE_DIR/apps/edge-proxy/"
safe_copy "$NEXUSGEN_DIR/edge-proxy/runtime-bootstrap.cjs" "$BUNDLE_DIR/apps/edge-proxy/"

log "build nexusgen client (static web assets)"
if [[ -d "$NEXUSGEN_DIR/client" && -f "$NEXUSGEN_DIR/client/package.json" ]]; then
  log "force clean nexusgen client dist-local before rebuild"
  rm -rf "$NEXUSGEN_DIR/client/dist-local"
  npm_install_and_build "$NEXUSGEN_DIR/client"
  if [[ -d "$NEXUSGEN_DIR/client/dist-local" ]]; then
    mkdir -p "$BUNDLE_DIR/apps/nexusgen-client"
    safe_copy "$NEXUSGEN_DIR/client/dist-local" "$BUNDLE_DIR/apps/nexusgen-client/"
  else
    if [[ "${REQUIRE_WEB_ASSETS}" == "1" ]]; then
      echo "[prepare] nexusgen client build finished but dist-local not found: $NEXUSGEN_DIR/client/dist-local" >&2
      echo "[prepare] failing bundle build because REQUIRE_WEB_ASSETS=1" >&2
      exit 1
    fi
    warn "nexusgen client build finished but dist-local not found: $NEXUSGEN_DIR/client/dist-local"
  fi
else
  if [[ "${REQUIRE_WEB_ASSETS}" == "1" ]]; then
    echo "[prepare] nexusgen client build skipped (missing $NEXUSGEN_DIR/client/package.json)" >&2
    echo "[prepare] failing bundle build because REQUIRE_WEB_ASSETS=1" >&2
    exit 1
  fi
  warn "skip nexusgen client build (missing $NEXUSGEN_DIR/client/package.json)"
fi

log "build ai-system"
log "force overwrite ai-system binaries in bundle"
mkdir -p "$BUNDLE_DIR/apps/ai-system/bin" "$BUNDLE_DIR/apps/ai-system/config" "$BUNDLE_DIR/apps/ai-system/scripts" "$BUNDLE_DIR/apps/ai-system/deploy/systemd" "$BUNDLE_DIR/apps/ai-system/run"
rm -f "$BUNDLE_DIR/apps/ai-system/bin/"gateway-* "$BUNDLE_DIR/apps/ai-system/bin/"worker-*
ensure_go_module_decl "$ROOT_DIR/server-data-service/ai-system" "nas-ai-system"
(
  cd "$ROOT_DIR/server-data-service/ai-system"
  # Build per-arch Linux binaries. The installer will pick the right one
  # and create bin/gateway + bin/worker for existing scripts/service.
  for arch in $TARGET_ARCHS; do
    log "build ai-system binaries for $TARGET_OS/$arch"
    GOWORK=off CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$arch" \
      go build -trimpath -ldflags="-s -w" -o "$BUNDLE_DIR/apps/ai-system/bin/gateway-$TARGET_OS-$arch" ./cmd/gateway
    GOWORK=off CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$arch" \
      go build -trimpath -ldflags="-s -w" -o "$BUNDLE_DIR/apps/ai-system/bin/worker-$TARGET_OS-$arch" ./cmd/worker
  done
)
require_copy "$ROOT_DIR/server-data-service/ai-system/MODEL_RUNTIME.md" "$BUNDLE_DIR/apps/ai-system/"
require_copy "$ROOT_DIR/server-data-service/ai-system/scripts/ai-module-common.sh" "$BUNDLE_DIR/apps/ai-system/scripts/"
require_copy "$ROOT_DIR/server-data-service/ai-system/scripts/start-ai-module.sh" "$BUNDLE_DIR/apps/ai-system/scripts/"
require_copy "$ROOT_DIR/server-data-service/ai-system/scripts/stop-ai-module.sh" "$BUNDLE_DIR/apps/ai-system/scripts/"
require_copy "$ROOT_DIR/server-data-service/ai-system/scripts/install-systemd.sh" "$BUNDLE_DIR/apps/ai-system/scripts/"
require_copy "$ROOT_DIR/server-data-service/ai-system/scripts/diagnose-remote-api.sh" "$BUNDLE_DIR/apps/ai-system/scripts/"
chmod +x "$BUNDLE_DIR/apps/ai-system/scripts/start-ai-module.sh" "$BUNDLE_DIR/apps/ai-system/scripts/stop-ai-module.sh" "$BUNDLE_DIR/apps/ai-system/scripts/install-systemd.sh" "$BUNDLE_DIR/apps/ai-system/scripts/diagnose-remote-api.sh"

if [[ "$BUNDLE_PROFILE" == "dev" ]]; then
  log "prepare ai-system for dev profile (cloud upstream only; stack target patched to drop local runtime)"
  require_copy "$ROOT_DIR/server-data-service/ai-system/config/routing.remote-dev.json" "$BUNDLE_DIR/apps/ai-system/config/routing.json"
  require_copy "$ROOT_DIR/server-data-service/ai-system/config/runtime.remote-dev.env" "$BUNDLE_DIR/apps/ai-system/config/runtime.env"
  require_copy "$ROOT_DIR/server-data-service/ai-system/deploy/systemd/nas-ai-gateway.service" "$BUNDLE_DIR/apps/ai-system/deploy/systemd/"
  require_copy "$ROOT_DIR/server-data-service/ai-system/deploy/systemd/nas-ai-worker-cpu.service" "$BUNDLE_DIR/apps/ai-system/deploy/systemd/"
  require_copy "$ROOT_DIR/server-data-service/ai-system/deploy/systemd/nas-ai-worker-gpu.service" "$BUNDLE_DIR/apps/ai-system/deploy/systemd/"
  require_copy "$ROOT_DIR/server-data-service/ai-system/deploy/systemd/nas-ai-stack.target" "$BUNDLE_DIR/apps/ai-system/deploy/systemd/"
  # install-systemd.sh / full-stack installs still expect these templates under deploy/systemd/
  # (dev patch removes runtime from stack Wants; units may remain disabled/unused).
  require_copy "$ROOT_DIR/server-data-service/ai-system/deploy/systemd/nas-ai-runtime.service" "$BUNDLE_DIR/apps/ai-system/deploy/systemd/"
  require_copy "$ROOT_DIR/server-data-service/ai-system/deploy/systemd/nas-ai-runtime-watchdog.service" "$BUNDLE_DIR/apps/ai-system/deploy/systemd/"
  require_copy "$ROOT_DIR/server-data-service/ai-system/deploy/systemd/nas-ai-runtime-watchdog.timer" "$BUNDLE_DIR/apps/ai-system/deploy/systemd/"
  patch_ai_systemd_for_dev "$BUNDLE_DIR/apps/ai-system/deploy/systemd"
else
  (set -a; source "$ROOT_DIR/server-data-service/ai-system/config/runtime.env"; set +a)
  require_copy "$ROOT_DIR/server-data-service/ai-system/config/routing.json" "$BUNDLE_DIR/apps/ai-system/config/"
  require_copy "$ROOT_DIR/server-data-service/ai-system/config/runtime.env" "$BUNDLE_DIR/apps/ai-system/config/"
  require_copy "$ROOT_DIR/server-data-service/ai-system/docker-compose.yml" "$BUNDLE_DIR/apps/ai-system/"
  require_copy "$ROOT_DIR/server-data-service/ai-system/docker-compose.build.yml" "$BUNDLE_DIR/apps/ai-system/"
  require_copy "$ROOT_DIR/server-data-service/ai-system/Dockerfile.llm-vulkan" "$BUNDLE_DIR/apps/ai-system/"
  copy_local_or_download_file "llama.cpp-source.tar.gz" "${LLAMA_CPP_SOURCE_URL:-}" "$BUNDLE_DIR/apps/ai-system/llama.cpp-source.tar.gz" "${LLAMA_CPP_SOURCE_SHA256:-}"
  if [[ ! -s "$BUNDLE_DIR/apps/ai-system/llama.cpp-source.tar.gz" ]]; then
    echo "[prepare] required llama.cpp source archive missing: llama.cpp-source.tar.gz" >&2
    echo "[prepare] expected local cache: $BUILD_DIR/downloads/llama.cpp-source.tar.gz" >&2
    echo "[prepare] fix: place the archive in build_package/downloads/ or set LLAMA_CPP_SOURCE_URL in urls.env" >&2
    exit 1
  fi
  require_copy "$ROOT_DIR/server-data-service/ai-system/scripts/start-ai-runtime.sh" "$BUNDLE_DIR/apps/ai-system/scripts/"
  require_copy "$ROOT_DIR/server-data-service/ai-system/scripts/ai-runtime-watchdog.sh" "$BUNDLE_DIR/apps/ai-system/scripts/"
  require_copy "$ROOT_DIR/server-data-service/ai-system/deploy/systemd" "$BUNDLE_DIR/apps/ai-system/deploy/"
  chmod +x "$BUNDLE_DIR/apps/ai-system/scripts/start-ai-runtime.sh" "$BUNDLE_DIR/apps/ai-system/scripts/ai-runtime-watchdog.sh"
  validate_ai_runtime_bundle
fi

if is_nas_index_enabled; then
log "build nas-index-system"
log "build nas-index-system binaries (Go + Python workers)"
mkdir -p "$BUNDLE_DIR/apps/nas-index-system/bin" \
         "$BUNDLE_DIR/apps/nas-index-system/config" \
         "$BUNDLE_DIR/apps/nas-index-system/scripts" \
         "$BUNDLE_DIR/apps/nas-index-system/deploy/systemd" \
         "$BUNDLE_DIR/apps/nas-index-system/python" \
         "$BUNDLE_DIR/apps/nas-index-system/data"
ensure_go_module_decl "$NAS_INDEX_SYSTEM_DIR" "nas-index-system"

 # 构建 Go 二进制文件（index-service, metadata-worker, all-workers）
(
  cd "$NAS_INDEX_SYSTEM_DIR"
  NAS_INDEX_LDFLAGS="-s -w -X nas-index-system/internal/buildinfo.Version=${BUNDLE_NAME} -X nas-index-system/internal/buildinfo.Commit=${PACKAGE_GIT_COMMIT} -X nas-index-system/internal/buildinfo.BuildTime=${PACKAGE_BUILD_TIME}"
  for arch in $TARGET_ARCHS; do
    log "build nas-index-system Go binaries for $TARGET_OS/$arch"

      # index-service (HTTP API 服务)
      GOWORK=off CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$arch" \
        go build -trimpath -ldflags="${NAS_INDEX_LDFLAGS}" -o "$BUNDLE_DIR/apps/nas-index-system/bin/index-service-$TARGET_OS-$arch" ./cmd/index-service

      # metadata-worker (元数据提取)
      GOWORK=off CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$arch" \
        go build -trimpath -ldflags="${NAS_INDEX_LDFLAGS}" -o "$BUNDLE_DIR/apps/nas-index-system/bin/metadata-worker-$TARGET_OS-$arch" ./cmd/metadata-worker

      # all-workers (统一启动器)
      GOWORK=off CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$arch" \
        go build -trimpath -ldflags="${NAS_INDEX_LDFLAGS}" -o "$BUNDLE_DIR/apps/nas-index-system/bin/all-workers-$TARGET_OS-$arch" ./cmd/all-workers

      # http-event-producer (HTTP 事件接收)
      GOWORK=off CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$arch" \
        go build -trimpath -ldflags="${NAS_INDEX_LDFLAGS}" -o "$BUNDLE_DIR/apps/nas-index-system/bin/http-event-producer-$TARGET_OS-$arch" ./cmd/http-event-producer

      # jetstream-event-consumer (NATS JetStream 消费者)
      GOWORK=off CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$arch" \
        go build -trimpath -ldflags="${NAS_INDEX_LDFLAGS}" -o "$BUNDLE_DIR/apps/nas-index-system/bin/jetstream-event-consumer-$TARGET_OS-$arch" ./cmd/jetstream-event-consumer

      # seaweedfs-hourly-reconcile (SeaweedFS 对账)
      GOWORK=off CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$arch" \
        go build -trimpath -ldflags="${NAS_INDEX_LDFLAGS}" -o "$BUNDLE_DIR/apps/nas-index-system/bin/seaweedfs-hourly-reconcile-$TARGET_OS-$arch" ./cmd/seaweedfs-hourly-reconcile
  done
)

# 复制 Python workers 源码（运行时需安装依赖）
safe_copy "$NAS_INDEX_SYSTEM_DIR/python/" "$BUNDLE_DIR/apps/nas-index-system/python/"
safe_copy "$NAS_INDEX_SYSTEM_DIR/scripts/build-python-worker-bins.sh" "$BUNDLE_DIR/apps/nas-index-system/scripts/"
safe_copy "$NAS_INDEX_SYSTEM_DIR/scripts/run-python-worker.sh" "$BUNDLE_DIR/apps/nas-index-system/scripts/"
safe_copy "$NAS_INDEX_SYSTEM_DIR/scripts/setup-python-runtime.sh" "$BUNDLE_DIR/apps/nas-index-system/scripts/"
safe_copy "$NAS_INDEX_SYSTEM_DIR/scripts/manage-worker.sh" "$BUNDLE_DIR/apps/nas-index-system/scripts/"
safe_copy "$NAS_INDEX_SYSTEM_DIR/scripts/manage.sh" "$BUNDLE_DIR/apps/nas-index-system/scripts/"
safe_copy "$NAS_INDEX_SYSTEM_DIR/scripts/run-prod.sh" "$BUNDLE_DIR/apps/nas-index-system/scripts/"
safe_copy "$NAS_INDEX_SYSTEM_DIR/scripts/stop-prod.sh" "$BUNDLE_DIR/apps/nas-index-system/scripts/"
if [[ "${NAS_INDEX_PACKAGE_LEGACY_OCR:-0}" =~ ^(1|true|yes|on|True|TRUE)$ ]]; then
  safe_copy "$NAS_INDEX_SYSTEM_DIR/scripts/run-paddle-ocr-docker.sh" "$BUNDLE_DIR/apps/nas-index-system/scripts/"
  # OCR sidecar Docker build context is mandatory for run-paddle-ocr-docker.sh.
  # Fail fast if missing, instead of silently producing an incomplete bundle.
  require_copy "$NAS_INDEX_SYSTEM_DIR/docker/" "$BUNDLE_DIR/apps/nas-index-system/docker/"
else
  log "skip legacy nas-index Paddle OCR sidecar; doc OCR is provided by nas-mm-docker/doc-ocr-module"
fi
safe_copy "$ROOT_DIR/server-data-service/nas-index-system/scripts/pip-mirror.sh" "$BUNDLE_DIR/apps/nas-index-system/scripts/"
safe_copy "$ROOT_DIR/server-data-service/nas-index-system/scripts/send_event.sh" "$BUNDLE_DIR/apps/nas-index-system/scripts/"
chmod +x "$BUNDLE_DIR/apps/nas-index-system/scripts/"*.sh

# Build Python worker standalone binaries on build host and copy into bundle.
# Nuitka onefile builds are host-platform binaries (not cross-compiled), so we
# only emit artifacts for host arch when it is included in TARGET_ARCHS.
if [[ "${NAS_INDEX_PACKAGE_PY_WORKER_BINS}" == "1" ]]; then
  host_arch="$(uname -m)"
  case "$host_arch" in
    x86_64|amd64) host_go_arch="amd64" ;;
    aarch64|arm64) host_go_arch="arm64" ;;
    *) host_go_arch="$host_arch" ;;
  esac
  if echo " ${TARGET_ARCHS} " | grep -q " ${host_go_arch} "; then
    if [[ "$(uname -s)" == "Linux" ]]; then
      log "build nas-index-system Python worker binaries for linux/${host_go_arch}"
      tmp_py_bin_dir="$(mktemp -d)"
      (
        cd "$NAS_INDEX_SYSTEM_DIR"
        ./scripts/build-python-worker-bins.sh --workers all --bin-dir "$tmp_py_bin_dir"
      )
      for w in content-worker embedding-worker thumbnail-worker; do
        if [[ -x "$tmp_py_bin_dir/$w" ]]; then
          cp "$tmp_py_bin_dir/$w" "$BUNDLE_DIR/apps/nas-index-system/bin/${w}-linux-${host_go_arch}"
        else
          echo "[prepare] missing python worker binary: $tmp_py_bin_dir/$w" >&2
          exit 1
        fi
      done
      rm -rf "$tmp_py_bin_dir"
    else
      warn "skip python worker binary build on non-Linux host ($(uname -s)); target will fallback to venv"
    fi
  else
    warn "skip python worker binary build: host arch ${host_go_arch} not in TARGET_ARCHS='${TARGET_ARCHS}'"
  fi
fi

# 复制配置文件
safe_copy "$NAS_INDEX_SYSTEM_DIR/config/" "$BUNDLE_DIR/apps/nas-index-system/config/"

# 复制部署文件（systemd unit templates）
# Required: bundle must include nas-index-system systemd units.
require_copy "$NAS_INDEX_SYSTEM_DIR/deploy/systemd" "$BUNDLE_DIR/apps/nas-index-system/deploy/"
if [[ ! "${NAS_INDEX_PACKAGE_LEGACY_OCR:-0}" =~ ^(1|true|yes|on|True|TRUE)$ ]]; then
  rm -f "$BUNDLE_DIR/apps/nas-index-system/deploy/systemd/nas-index-ocr.service"
fi

# 复制 README 和说明文档
if [[ -f "$NAS_INDEX_SYSTEM_DIR/README.md" ]]; then
  safe_copy "$NAS_INDEX_SYSTEM_DIR/README.md" "$BUNDLE_DIR/apps/nas-index-system/"
fi

if [[ -f "$ROOT_DIR/server-data-service/SERVER_DATA_SERVICE_NOTES.md" ]]; then
  safe_copy "$ROOT_DIR/server-data-service/SERVER_DATA_SERVICE_NOTES.md" "$BUNDLE_DIR/apps/nas-index-system/"
fi
else
  warn "skip nas-index-system packaging (dir not found: $NAS_INDEX_SYSTEM_DIR)"
fi

log "prepare nas-mm docker stack"
mkdir -p "$BUNDLE_DIR/apps/nas-mm-docker"
require_copy "$BUILD_DIR/mm_docker/docker-compose.yml" "$BUNDLE_DIR/apps/nas-mm-docker/"
require_copy "$BUILD_DIR/mm_docker/install-mm-docker.sh" "$BUNDLE_DIR/apps/nas-mm-docker/"
require_copy "$BUILD_DIR/mm_docker/install-mm-index.sh" "$BUNDLE_DIR/apps/nas-mm-docker/"
require_copy "$BUILD_DIR/mm_docker/rebuild-mm-images.sh" "$BUNDLE_DIR/apps/nas-mm-docker/"
require_copy "$BUILD_DIR/mm_docker/update-one-index-service.sh" "$BUNDLE_DIR/apps/nas-mm-docker/"
require_copy "$BUILD_DIR/scripts/source-profile.sh" "$BUNDLE_DIR/apps/nas-mm-docker/"
chmod +x "$BUNDLE_DIR/apps/nas-mm-docker/install-mm-docker.sh"
chmod +x "$BUNDLE_DIR/apps/nas-mm-docker/install-mm-index.sh"
chmod +x "$BUNDLE_DIR/apps/nas-mm-docker/rebuild-mm-images.sh"
chmod +x "$BUNDLE_DIR/apps/nas-mm-docker/update-one-index-service.sh"
chmod +x "$BUNDLE_DIR/apps/nas-mm-docker/source-profile.sh"
require_copy "$BUILD_DIR/scripts/source-profile.sh" "$BUNDLE_DIR/scripts/source-profile.sh"
chmod +x "$BUNDLE_DIR/scripts/source-profile.sh"

# Expose frequently used mm-index ops at top-level scripts to avoid path confusion.
require_copy "$BUILD_DIR/mm_docker/install-mm-index.sh" "$BUNDLE_DIR/scripts/install-mm-index.sh"
require_copy "$BUILD_DIR/mm_docker/rebuild-mm-images.sh" "$BUNDLE_DIR/scripts/rebuild-mm-images.sh"
require_copy "$BUILD_DIR/mm_docker/update-one-index-service.sh" "$BUNDLE_DIR/scripts/update-one-index-service.sh"
chmod +x "$BUNDLE_DIR/scripts/install-mm-index.sh" \
         "$BUNDLE_DIR/scripts/rebuild-mm-images.sh" \
         "$BUNDLE_DIR/scripts/update-one-index-service.sh"

# Copy nas-mm-gateway and mm modules as docker build contexts.
require_copy "$ROOT_DIR/server-data-service/nas-mm-gateway" "$BUNDLE_DIR/apps/nas-mm-docker/"
mkdir -p "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/context-gate-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/core-meta-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/gateway-config-common" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
# Shared Go module (nas-mm-gateway + text-index-module go.mod replace ../querynorm).
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/querynorm" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/animal-pipeline-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/animal-model-service" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/thumbnail-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/video-pipeline-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/face-pipeline-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/face-model-service" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/mm-index-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/text-index-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/memory-index-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/doc-ocr-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/doc-postprocess-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
build_mm_runtime_binaries "$BUNDLE_DIR/apps/nas-mm-docker" "$MM_DOCKER_IMAGE_PLATFORM"
ensure_mm_docker_images_cached "$BUNDLE_DIR/apps/nas-mm-docker"

log "build file-gateway-module (system service, no docker)"
mkdir -p "$BUNDLE_DIR/apps/file-gateway/bin" \
         "$BUNDLE_DIR/apps/file-gateway/config" \
         "$BUNDLE_DIR/apps/file-gateway/deploy/systemd"
(
  cd "$ROOT_DIR/server-data-service/file-gateway-module"
  for arch in $TARGET_ARCHS; do
    log "build file-gateway-module for $TARGET_OS/$arch"
    GOWORK=off CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$arch" \
      go build -trimpath -ldflags="-s -w" \
      -o "$BUNDLE_DIR/apps/file-gateway/bin/file-gateway-$TARGET_OS-$arch" ./cmd/file-gateway
  done
)
require_copy "$ROOT_DIR/server-data-service/file-gateway-module/configs/config.json" "$BUNDLE_DIR/apps/file-gateway/config/"
require_copy "$ROOT_DIR/server-data-service/file-gateway-module/configs/config.example.json" "$BUNDLE_DIR/apps/file-gateway/config/"
require_copy "$ROOT_DIR/server-data-service/file-gateway-module/deploy/systemd/nas-file-gateway.service" "$BUNDLE_DIR/apps/file-gateway/deploy/systemd/"

log "build playback-control-module (system service, no docker)"
mkdir -p "$BUNDLE_DIR/apps/playback-control/bin" \
         "$BUNDLE_DIR/apps/playback-control/config" \
         "$BUNDLE_DIR/apps/playback-control/deploy/systemd"
(
  cd "$ROOT_DIR/server-data-service/playback-control-module"
  for arch in $TARGET_ARCHS; do
    log "build playback-control-module for $TARGET_OS/$arch"
    GOWORK=off CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$arch" \
      go build -trimpath -ldflags="-s -w" \
      -o "$BUNDLE_DIR/apps/playback-control/bin/playback-control-$TARGET_OS-$arch" ./cmd/playback-control
  done
)
require_copy "$ROOT_DIR/server-data-service/playback-control-module/configs/config.json" "$BUNDLE_DIR/apps/playback-control/config/"
require_copy "$ROOT_DIR/server-data-service/playback-control-module/configs/config.example.json" "$BUNDLE_DIR/apps/playback-control/config/"
require_copy "$ROOT_DIR/server-data-service/playback-control-module/deploy/systemd/nas-playback-control.service" "$BUNDLE_DIR/apps/playback-control/deploy/systemd/"

if [[ -n "${IROH_BIN_PATH:-}" && -x "${IROH_BIN_PATH:-}" ]]; then
  log "copy iroh binary from $IROH_BIN_PATH"
  cp "$IROH_BIN_PATH" "$BUNDLE_DIR/bin/iroh"
else
  warn "IROH_BIN_PATH not set or not executable, you can add bin/iroh manually"
fi

arch_primary="$(echo "$TARGET_ARCHS" | awk '{print $1}')"
if [[ "${USE_GITHUB_LATEST:-}" == "1" ]]; then
  SEAWEEDFS_URL="${SEAWEEDFS_URL:-$(github_latest_asset_url "seaweedfs/seaweedfs" "linux_${arch_primary}\\.tar\\.gz$" || true)}"
  QDRANT_URL="${QDRANT_URL:-$(github_latest_asset_url "qdrant/qdrant" "x86_64-unknown-linux-gnu\\.tar\\.gz$" || true)}"
  NATS_URL="${NATS_URL:-$(github_latest_asset_url "nats-io/nats-server" "linux-${arch_primary}\\.tar\\.gz$" || true)}"
  FRPC_URL="${FRPC_URL:-$(github_latest_asset_url "fatedier/frp" "linux_${arch_primary}\\.tar\\.gz$" || true)}"
fi

copy_local_or_download "seaweedfs" "$SEAWEEDFS_URL" "$BUNDLE_DIR/downloads/seaweedfs.tar.gz" "${SEAWEEDFS_SHA256:-}"
copy_local_or_download "qdrant" "$QDRANT_URL" "$BUNDLE_DIR/downloads/qdrant.tar.gz" "${QDRANT_SHA256:-}"
copy_local_or_download "nats" "$NATS_URL" "$BUNDLE_DIR/downloads/nats.tar.gz" "${NATS_SHA256:-}"
copy_local_or_download "frpc" "$FRPC_URL" "$BUNDLE_DIR/downloads/frpc.tar.gz" "${FRPC_SHA256:-}"
copy_local_or_download_file "mm-yolo11n.pt" "${MM_YOLO_WEIGHTS_URL:-}" "$BUNDLE_DIR/downloads/mm-yolo11n.pt" "${MM_YOLO_WEIGHTS_SHA256:-}"
copy_local_or_download_file "mm-face-cascade.xml" "${MM_FACE_CASCADE_URL:-}" "$BUNDLE_DIR/downloads/mm-face-cascade.xml" "${MM_FACE_CASCADE_SHA256:-}"
copy_local_or_download_file "insightface-buffalo_l.zip" "${INSIGHTFACE_BUFFALO_L_URL:-}" "$BUNDLE_DIR/downloads/insightface-buffalo_l.zip" "${INSIGHTFACE_BUFFALO_L_SHA256:-}"
if [[ "${MM_TORCH_PRELOAD_WHEELS}" == "1" ]]; then
  preload_mm_torch_wheels
  mkdir -p "$BUNDLE_DIR/downloads/torch_wheels"
  safe_copy "${MM_TORCH_WHEELHOUSE_DIR}/" "$BUNDLE_DIR/downloads/torch_wheels/"
else
  log "skip torch wheel preload (MM_TORCH_PRELOAD_WHEELS=${MM_TORCH_PRELOAD_WHEELS})"
fi

cp "$BUILD_DIR/install.sh" "$BUNDLE_DIR/scripts/install.sh"
chmod +x "$BUNDLE_DIR/scripts/install.sh"
if [[ -f "$BUILD_DIR/scripts/init-tank-zfs-layout.sh" ]]; then
  cp "$BUILD_DIR/scripts/init-tank-zfs-layout.sh" "$BUNDLE_DIR/scripts/init-tank-zfs-layout.sh"
  chmod +x "$BUNDLE_DIR/scripts/init-tank-zfs-layout.sh"
fi
if [[ -f "$BUILD_DIR/scripts/nas-safe-shutdown.sh" ]]; then
  cp "$BUILD_DIR/scripts/nas-safe-shutdown.sh" "$BUNDLE_DIR/scripts/nas-safe-shutdown.sh"
  chmod +x "$BUNDLE_DIR/scripts/nas-safe-shutdown.sh"
fi
if [[ -f "$BUILD_DIR/scripts/nas-error-log-wrapper.py" ]]; then
  cp "$BUILD_DIR/scripts/nas-error-log-wrapper.py" "$BUNDLE_DIR/scripts/nas-error-log-wrapper.py"
  chmod +x "$BUNDLE_DIR/scripts/nas-error-log-wrapper.py"
fi
if [[ -f "$BUILD_DIR/scripts/nas-system-snapshot.sh" ]]; then
  cp "$BUILD_DIR/scripts/nas-system-snapshot.sh" "$BUNDLE_DIR/scripts/nas-system-snapshot.sh"
  chmod +x "$BUNDLE_DIR/scripts/nas-system-snapshot.sh"
fi
if [[ -f "$BUILD_DIR/scripts/nas-storage-maintenance.sh" ]]; then
  cp "$BUILD_DIR/scripts/nas-storage-maintenance.sh" "$BUNDLE_DIR/scripts/nas-storage-maintenance.sh"
  chmod +x "$BUNDLE_DIR/scripts/nas-storage-maintenance.sh"
fi
if [[ -f "$BUILD_DIR/scripts/install-safe-shutdown-guard.sh" ]]; then
  cp "$BUILD_DIR/scripts/install-safe-shutdown-guard.sh" "$BUNDLE_DIR/scripts/install-safe-shutdown-guard.sh"
  chmod +x "$BUNDLE_DIR/scripts/install-safe-shutdown-guard.sh"
fi
if [[ -f "$BUILD_DIR/scripts/repair-nats-service.sh" ]]; then
  cp "$BUILD_DIR/scripts/repair-nats-service.sh" "$BUNDLE_DIR/scripts/repair-nats-service.sh"
  chmod +x "$BUNDLE_DIR/scripts/repair-nats-service.sh"
fi
if [[ -f "$BUILD_DIR/scripts/repair-qdrant-service.sh" ]]; then
  cp "$BUILD_DIR/scripts/repair-qdrant-service.sh" "$BUNDLE_DIR/scripts/repair-qdrant-service.sh"
  chmod +x "$BUNDLE_DIR/scripts/repair-qdrant-service.sh"
fi
if [[ -f "$BUILD_DIR/scripts/optimize-qdrant-indexes.sh" ]]; then
  cp "$BUILD_DIR/scripts/optimize-qdrant-indexes.sh" "$BUNDLE_DIR/scripts/optimize-qdrant-indexes.sh"
  chmod +x "$BUNDLE_DIR/scripts/optimize-qdrant-indexes.sh"
fi
if [[ -f "$BUILD_DIR/scripts/compare-index-disk-usage.sh" ]]; then
  cp "$BUILD_DIR/scripts/compare-index-disk-usage.sh" "$BUNDLE_DIR/scripts/compare-index-disk-usage.sh"
  chmod +x "$BUNDLE_DIR/scripts/compare-index-disk-usage.sh"
fi
if [[ -f "$BUILD_DIR/scripts/run-index-maintenance.sh" ]]; then
  cp "$BUILD_DIR/scripts/run-index-maintenance.sh" "$BUNDLE_DIR/scripts/run-index-maintenance.sh"
  chmod +x "$BUNDLE_DIR/scripts/run-index-maintenance.sh"
fi

log "copy /etc template configs"
safe_copy "$BUILD_DIR/etc_config/." "$BUNDLE_DIR/etc_config/"
write_nas_env_config

if [[ -f "$ENV_FILE" ]]; then
  cp "$ENV_FILE" "$BUNDLE_DIR/configs/urls.env"
fi

log "write bundle manifest (nas-index-system)"
manifest_file="$BUNDLE_DIR/configs/bundle-manifest.txt"
{
  echo "bundle_name=${BUNDLE_NAME}"
  echo "bundle_profile=${BUNDLE_PROFILE}"
  echo "bundle_commit=${PACKAGE_GIT_COMMIT}"
  echo "bundle_build_time=${PACKAGE_BUILD_TIME}"
  echo ""
  for f in "$BUNDLE_DIR/apps/nas-index-system/bin/"*-linux-*; do
    [[ -f "$f" ]] || continue
    rel="${f#"$BUNDLE_DIR/"}"
    sha="$(shasum -a 256 "$f" | awk '{print $1}')"
    echo "sha256 ${sha} ${rel}"
  done
} > "$manifest_file"

cat > "$BUNDLE_DIR/README.md" <<'EOF'
# NAS Offline Bundle

1. Upload this bundle directory (or tar.gz) to target machine.
2. On target machine:
   - `cd scripts`
   - `sudo bash install.sh`

Third-party archives were vendored at bundle build time (see repo `build_package/urls.pinned.env` and `downloads/` staging).
EOF

# Final cleanup in bundle dir (best-effort).
if command -v find >/dev/null 2>&1; then
  find "$BUNDLE_DIR" -name '.DS_Store' -delete >/dev/null 2>&1 || true
  find "$BUNDLE_DIR" -name '._*' -delete >/dev/null 2>&1 || true
fi

# Archive with excludes (GNU tar and bsdtar compatible).
tar -C "$OUT_DIR" -czf "$OUT_DIR/${BUNDLE_NAME}.tar.gz" \
  --exclude='.DS_Store' \
  --exclude='._*' \
  "$BUNDLE_NAME"
log "bundle ready: $OUT_DIR/${BUNDLE_NAME}.tar.gz"
