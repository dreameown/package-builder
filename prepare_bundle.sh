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
  --ai-runtime <llama-vulkan|intel-ovms>
                                local LLM runtime (default: llama-vulkan)
  --source-profile <cn|global>  source mirror profile for package/docker builds (default: cn)
  --env-file <path>             override urls env file (default: $BUILD_DIR/urls.env)
  --clean                       clean old build artifacts before bundling (default)
  --no-clean                    skip cleaning step
  --mm-image-download <0|1>     allow building/downloading mm docker images (default: 1)
                                (used when MM_DOCKER_PACKAGE_IMAGES=1)
  --mm-image-force-rebuild <0|1>  force rebuild mm docker images (default: 0)
  --llm-interaction-log <0|1>   write full LLM prompt/response JSONL on target (default: 0)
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
  bash prepare_bundle.sh --profile dev --llm-interaction-log 1
  bash prepare_bundle.sh --profile full --ai-runtime intel-ovms --source-profile global
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      BUNDLE_PROFILE="${2:-}"; shift 2 ;;
    --source-profile)
      SOURCE_PROFILE="${2:-}"; shift 2 ;;
    --ai-runtime)
      AI_RUNTIME_BACKEND="${2:-}"; shift 2 ;;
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
    --llm-interaction-log)
      NAS_LLM_INTERACTION_LOG_MODE="${2:-}"; shift 2 ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "[prepare] unknown arg: $1" >&2
      usage
      exit 2
      ;;
  esac
done

NAS_LLM_INTERACTION_LOG_MODE="${NAS_LLM_INTERACTION_LOG_MODE:-0}"
case "$NAS_LLM_INTERACTION_LOG_MODE" in
  0|1) ;;
  *)
    echo "[prepare] invalid --llm-interaction-log: $NAS_LLM_INTERACTION_LOG_MODE (expected: 0|1)" >&2
    exit 2
    ;;
esac

case "$BUNDLE_PROFILE" in
  full|dev) ;;
  *)
    echo "[prepare] invalid profile: $BUNDLE_PROFILE (expected: full|dev)" >&2
    exit 2
    ;;
esac

AI_RUNTIME_BACKEND="${AI_RUNTIME_BACKEND:-llama-vulkan}"
case "$AI_RUNTIME_BACKEND" in
  llama-vulkan|intel-ovms) ;;
  *)
    echo "[prepare] invalid --ai-runtime: $AI_RUNTIME_BACKEND (expected: llama-vulkan|intel-ovms)" >&2
    exit 2
    ;;
esac
if [[ "$BUNDLE_PROFILE" == "dev" && "$AI_RUNTIME_BACKEND" != "llama-vulkan" ]]; then
  echo "[prepare] intel-ovms is a full local-runtime profile; use --profile full" >&2
  exit 2
fi

# shellcheck source=scripts/source-profile.sh
source "$BUILD_DIR/scripts/source-profile.sh"
apply_source_profile_defaults
# shellcheck source=scripts/nas-path-defaults.sh
source "$BUILD_DIR/scripts/nas-path-defaults.sh"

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
mkdir -p "$BUNDLE_DIR"/{downloads,bin,apps,scripts,configs,etc_config,db-init}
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
if [[ -n "${QDRANT_URL:-}" ]]; then
  echo "[prepare] QDRANT_URL is reserved for the running Qdrant HTTP endpoint." >&2
  echo "[prepare] Use QDRANT_ARCHIVE_URL for the third-party Qdrant release archive." >&2
  exit 1
fi
apply_source_profile_defaults

TARGET_OS="${TARGET_OS:-linux}"
TARGET_ARCHS="${TARGET_ARCHS:-amd64 arm64}"
NAS_INDEX_PACKAGE_PY_WORKER_BINS="${NAS_INDEX_PACKAGE_PY_WORKER_BINS:-0}"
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
TRANSMISSION_SOURCE_VERSION="${TRANSMISSION_SOURCE_VERSION:-4.1.2}"
TRANSMISSION_SOURCE_ARCHIVE="${TRANSMISSION_SOURCE_ARCHIVE:-transmission-${TRANSMISSION_SOURCE_VERSION}.tar.xz}"

log() { echo "[prepare] $*"; }
warn() { echo "[prepare][warn] $*" >&2; }

assert_no_service_registry_unit_ref() {
  local unit_path="$1"
  local unit_name
  unit_name="$(basename "$unit_path")"
  [[ -f "$unit_path" ]] || { echo "[prepare] required systemd unit missing: $unit_path" >&2; exit 1; }
  if grep -q 'nas-service-registry\.service' "$unit_path"; then
    echo "[prepare] invalid $unit_name: nas-service-registry.service is not a real unit" >&2
    echo "[prepare] depend on nas-root.service, which owns the registry child process" >&2
    exit 1
  fi
}

assert_unit_has_dependency() {
  local unit_path="$1"
  local key="$2"
  local service_name="$3"
  local log_prefix="$4"
  local unit_name line item found
  unit_name="$(basename "$unit_path")"
  line="$(grep -E "^${key}=" "$unit_path" | head -n 1 || true)"
  found=0
  for item in ${line#*=}; do
    if [[ "$item" == "$service_name" ]]; then
      found=1
      break
    fi
  done
  if [[ "$found" != "1" ]]; then
    echo "[$log_prefix] invalid $unit_name: missing $key=... $service_name" >&2
    exit 1
  fi
}

assert_nas_root_ordered_systemd_unit() {
  local unit_path="$1"
  assert_no_service_registry_unit_ref "$unit_path"
  for key in Requires After; do
    assert_unit_has_dependency "$unit_path" "$key" "nas-root.service" "prepare"
  done
}

assert_nas_root_bound_systemd_unit() {
  local unit_path="$1"
  assert_nas_root_ordered_systemd_unit "$unit_path"
  for key in BindsTo PartOf; do
    assert_unit_has_dependency "$unit_path" "$key" "nas-root.service" "prepare"
  done
}

clean_before_bundle() {
  log "clean enabled: removing old bundle outputs"
  rm -rf "$OUT_DIR"/nas_offline_bundle* 2>/dev/null || true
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
mkdir -p "$BUNDLE_DIR"/{downloads,bin,apps,scripts,configs,etc_config,db-init}
mkdir -p "$BUILD_DIR/downloads"
log "bundle git commit: ${PACKAGE_GIT_COMMIT}"
log "bundle build time: ${PACKAGE_BUILD_TIME}"
log "source profile: ${SOURCE_PROFILE}"
log "AI runtime: ${AI_RUNTIME_BACKEND}"
printf 'SOURCE_PROFILE=%q\n' "$SOURCE_PROFILE" > "$BUNDLE_DIR/configs/source-profile.env"
printf 'AI_RUNTIME_BACKEND=%q\n' "$AI_RUNTIME_BACKEND" > "$BUNDLE_DIR/configs/ai-runtime.env"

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
  local center_auth_url="${NAS_CENTER_AUTH_URL:-https://mixer.nexusgen.net/auth}"
  mkdir -p "$dst_dir"
  if [[ -f "$src" ]]; then
    cp "$src" "$dst"
  else
    : > "$dst"
  fi

  write_kv_line "$dst" "NAS_CENTER_AUTH_URL" "$center_auth_url"
  write_kv_line "$dst" "NAS_AUTHD_CLOUD_V2_WORKER" "${NAS_AUTHD_CLOUD_V2_WORKER:-1}"
  write_kv_line "$dst" "NAS_AUTHD_CENTER_AUTH_URL" "${NAS_AUTHD_CENTER_AUTH_URL:-$center_auth_url}"
  write_kv_line "$dst" "NAS_AUTHD_V2_WEBAUTHN_RP_ID" "${NAS_AUTHD_V2_WEBAUTHN_RP_ID:-nas-fe.nexusgen.net}"
  write_kv_line "$dst" "NAS_AUTHD_V2_WEBAUTHN_RP_NAME" "$(quote_env_value "${NAS_AUTHD_V2_WEBAUTHN_RP_NAME:-NexusGen NAS}")"
  write_kv_line "$dst" "NAS_AUTHD_V2_WEBAUTHN_ORIGIN" "${NAS_AUTHD_V2_WEBAUTHN_ORIGIN:-https://nas-fe.nexusgen.net}"
  write_kv_line "$dst" "NAS_AUTHD_LAN_ADMIN_TOKEN" "${NAS_AUTHD_LAN_ADMIN_TOKEN:-}"
  write_kv_line "$dst" "NAS_DEBUG_SEARCH_TIMING" "${NAS_DEBUG_SEARCH_TIMING:-1}"
  write_kv_line "$dst" "NAS_LLM_INTERACTION_LOG_MODE" "${NAS_LLM_INTERACTION_LOG_MODE:-0}"
  write_kv_line "$dst" "NAS_CONFIG_DIR" "/etc/nas"
  write_kv_line "$dst" "NAS_SECRETS_DIR" "/secret"
  write_kv_line "$dst" "NAS_STATE_DIR" "/var/lib/nas"
  write_kv_line "$dst" "NAS_LOG_DIR" "/var/log/nas"
  write_kv_line "$dst" "NAS_RUN_DIR" "/run/nas"
  write_kv_line "$dst" "NAS_IDENTITY_ROOT" "/var/lib/nas/identity"
  write_kv_line "$dst" "NAS_INIT_ROOT" "/var/lib/nas-init"
  write_kv_line "$dst" "NAS_STORAGED_CONFIG_PATH" "/etc/nas/nas_storaged.json"
  write_kv_line "$dst" "NAS_WEED_MOUNT_HOST" "$NAS_DEFAULT_WEED_MOUNT_HOST"
  write_kv_line "$dst" "NAS_AI_MODELS_REL" "$NAS_DEFAULT_AI_MODELS_REL"
  write_kv_line "$dst" "NAS_AI_WORKSPACE_REL" "$NAS_DEFAULT_AI_WORKSPACE_REL"
  write_kv_line "$dst" "NAS_AI_MODEL_ROOT_HOST" "$NAS_DEFAULT_AI_MODEL_DIR"
  write_kv_line "$dst" "NAS_AI_WORKSPACE_ROOT_HOST" "$NAS_DEFAULT_AI_WORKSPACE_ROOT"
  write_kv_line "$dst" "NAS_AI_MODEL_DIR" "$NAS_DEFAULT_AI_MODEL_DIR"
  write_kv_line "$dst" "NAS_INDEX_PATH_STRIP_PREFIX" "$NAS_DEFAULT_INDEX_PATH_STRIP_PREFIX"
  write_kv_line "$dst" "NAS_DOCKER_DATA_DISK_SOURCE" "$NAS_DEFAULT_WEED_MOUNT_HOST"
  write_kv_line "$dst" "NAS_DOCKER_DATA_DISK_MOUNT_TARGET" "$NAS_DEFAULT_WEED_MOUNT_HOST"
  write_kv_line "$dst" "NAS_DOCKER_WORKSPACE_ROOT" "$NAS_DEFAULT_DOCKER_WORKSPACE_ROOT"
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

  mkdir -p "$mm_root/nas-mm-modules/content-search-module/bin"
  (
    cd "$mm_root/nas-mm-modules/content-search-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" \
      -o "bin/content-search-module" ./cmd/content-search
  )
  chmod +x "$mm_root/nas-mm-modules/content-search-module/bin/content-search-module"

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
  log "skip prebuilt nas-mm docker image tar packaging; install.sh builds socket-only Docker images on target"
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

write_bootstrap_config() {
  local module_key="$1"
  local dst="$2"
  mkdir -p "$(dirname "$dst")"
  cat > "$dst" <<EOF
{
  "config_module": "${module_key}"
}
EOF
  chmod 0644 "$dst" 2>/dev/null || true
}

prune_bundle_generated_artifacts() {
  local bundle_root="$1"
  local mm_modules_root="$bundle_root/apps/nas-mm-docker/nas-mm-modules"

  log "prune generated artifacts that are not part of runtime contract"

  if [[ -d "$mm_modules_root" ]]; then
    # MM module Dockerfiles and systemd units execute bin/<module-name>. Root-level
    # executables are stale local build outputs copied with the source contexts.
    find "$mm_modules_root" \
      -mindepth 2 \
      -maxdepth 2 \
      -type f \
      -perm -111 \
      ! -path '*/bin/*' \
      -delete
  fi

  find "$bundle_root" \
    \( -name '.DS_Store' -o -name '._*' \) \
    -delete >/dev/null 2>&1 || true

  find "$bundle_root" \
    -type d \
    \( -name '__pycache__' -o -name '.pytest_cache' \) \
    -prune \
    -exec rm -rf {} + >/dev/null 2>&1 || true

  # Module source trees are included as Docker build contexts. Test sources do
  # not belong to the runtime contract and need to be removed before archiving.
  find "$bundle_root/apps" \
    -type f \
    \( -name '*_test.go' -o -name '*.test.*' -o -name '*.spec.*' \) \
    -delete

  find "$bundle_root/apps" \
    -type d \
    \( -name 'test' -o -name 'tests' -o -name '__tests__' \) \
    -prune \
    -exec rm -rf {} +

  # Markdown is source documentation only; runtime components do not consume it.
  find "$bundle_root/apps" \
    -type f \
    -iname '*.md' \
    -delete

  find "$bundle_root/apps" \
    -path '*/dist/*' \
    -type f \
    \( -name '*.js.map' -o -name '*.d.ts' -o -name '*.d.ts.map' \) \
    -delete >/dev/null 2>&1 || true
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
    local url_var="${name^^}_URL"
    if [[ "$name" == "qdrant" ]]; then
      url_var="QDRANT_ARCHIVE_URL"
    fi
    echo "[prepare] required archive missing and URL is empty: $name" >&2
    echo "[prepare] expected local cache: $local_src" >&2
    echo "[prepare] fix: set ${url_var} in urls.env or run build_package/stage_third_party.sh first" >&2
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

log "run Docker/MM TCP contract guard"
NEXUSGEN_DIR="$NEXUSGEN_DIR" bash "$BUILD_DIR/scripts/check_no_docker_tcp_contracts.sh"

log "run config source contract guard"
bash "$BUILD_DIR/scripts/check_config_source_contracts.sh"

log "run NexusGen pnpm bundle contract guard"
NEXUSGEN_DIR="$NEXUSGEN_DIR" bash "$BUILD_DIR/scripts/check_nexusgen_pnpm_bundle_contract.sh"

export npm_config_update_notifier=false
export npm_config_audit=false
export npm_config_fund=false

npm_install_and_build() {
  local dir="$1"
  (
    cd "$dir"
    if [[ -f package-lock.json ]]; then
      npm ci --no-audit --no-fund
    else
      echo "[prepare] required node lockfile missing: $dir/package-lock.json" >&2
      exit 1
    fi
    npm run build
  )
}

NEXUSGEN_SERVER_PNPM_VERSION="10.30.3"

run_nexusgen_server_pnpm() {
  local dir="$1"
  shift
  local package_manager
  package_manager="$(node -e 'const p=require(process.argv[1]); process.stdout.write(String(p.packageManager || ""))' "$dir/package.json")"
  if [[ "$package_manager" != "pnpm@$NEXUSGEN_SERVER_PNPM_VERSION" ]]; then
    echo "[prepare] invalid NexusGen server packageManager: ${package_manager:-missing} (expected pnpm@$NEXUSGEN_SERVER_PNPM_VERSION)" >&2
    exit 1
  fi

  (
    cd "$dir"
    if command -v corepack >/dev/null 2>&1; then
      if [[ "$(corepack pnpm --version)" != "$NEXUSGEN_SERVER_PNPM_VERSION" ]]; then
        echo "[prepare] corepack did not resolve pnpm@$NEXUSGEN_SERVER_PNPM_VERSION from packageManager" >&2
        exit 1
      fi
      corepack pnpm "$@"
    else
      command -v pnpm >/dev/null 2>&1 || {
        echo "[prepare] corepack is unavailable and pnpm is not installed" >&2
        exit 1
      }
      if [[ "$(pnpm --version)" != "$NEXUSGEN_SERVER_PNPM_VERSION" ]]; then
        echo "[prepare] pnpm version mismatch: $(pnpm --version) (expected $NEXUSGEN_SERVER_PNPM_VERSION)" >&2
        exit 1
      fi
      pnpm "$@"
    fi
  )
}

pnpm_install_and_build_nexusgen_server() {
  local dir="$1"
  [[ -f "$dir/pnpm-lock.yaml" ]] || {
    echo "[prepare] required NexusGen server lockfile missing: $dir/pnpm-lock.yaml" >&2
    exit 1
  }
  [[ -f "$dir/pnpm-workspace.yaml" ]] || {
    echo "[prepare] required NexusGen server workspace policy missing: $dir/pnpm-workspace.yaml" >&2
    exit 1
  }
  [[ -f "$dir/patches/openclaw@2026.6.10.patch" ]] || {
    echo "[prepare] required OpenClaw patch missing: $dir/patches/openclaw@2026.6.10.patch" >&2
    exit 1
  }
  run_nexusgen_server_pnpm "$dir" install --frozen-lockfile --prefer-offline
  run_nexusgen_server_pnpm "$dir" run build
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

resolve_nas_client_agent_bin() {
  local arch="$1"
  local candidate
  for candidate in \
    "${NAS_CLIENT_AGENT_BIN:-}" \
    "$BUILD_DIR/bin/nas-client-agent-$TARGET_OS-$arch" \
    "$BUILD_DIR/bins/nas-client-agent-$TARGET_OS-$arch" \
    "$BUILD_DIR/bin/nas-client-agent" \
    "$BUILD_DIR/bins/nas-client-agent"; do
    [[ -n "$candidate" && -x "$candidate" ]] || continue
    echo "$candidate"
    return 0
  done
  return 1
}

log "prepare nas-client-agent binary"
for arch in $TARGET_ARCHS; do
  client_agent_src=""
  if ! client_agent_src="$(resolve_nas_client_agent_bin "$arch")"; then
    client_agent_src=""
  fi
  if [[ -z "$client_agent_src" ]]; then
    echo "[prepare] missing required nas-client-agent for $TARGET_OS/$arch" >&2
    echo "[prepare] copy it into build_package/bin/nas-client-agent-$TARGET_OS-$arch or set NAS_CLIENT_AGENT_BIN=/path/to/nas-client-agent" >&2
    exit 1
  fi
  install -m 0755 "$client_agent_src" "$BUNDLE_DIR/bin/nas-client-agent-$TARGET_OS-$arch"
done
arch_primary="$(echo "$TARGET_ARCHS" | awk '{print $1}')"
ln -sfn "nas-client-agent-$TARGET_OS-$arch_primary" "$BUNDLE_DIR/bin/nas-client-agent"

for arch in $TARGET_ARCHS; do
  [[ -x "$BUNDLE_DIR/bin/nas-root-linux-$arch" ]] || {
    echo "bundle bin missing nas-root-linux-$arch (check nas_all_in_one build and safe_copy order)" >&2
    exit 1
  }
  [[ -x "$BUNDLE_DIR/bin/nas-user-linux-$arch" ]] || {
    echo "bundle bin missing nas-user-linux-$arch (check nas_all_in_one build and safe_copy order)" >&2
    exit 1
  }
  [[ -x "$BUNDLE_DIR/bin/nas-client-agent-linux-$arch" ]] || {
    echo "bundle bin missing nas-client-agent-linux-$arch" >&2
    exit 1
  }
done

log "build nexusgen server"
log "force clean nexusgen server dist before rebuild"
rm -rf "$NEXUSGEN_DIR/server/dist"
pnpm_install_and_build_nexusgen_server "$NEXUSGEN_DIR/server"
node --check "$NEXUSGEN_DIR/server/dist/index.js"
[[ -f "$NEXUSGEN_DIR/server/dist/agent/core/runPolicy.js" ]] || {
  echo "[prepare] missing agent policy runtime in server dist: server/dist/agent/core/runPolicy.js" >&2
  exit 1
}
mkdir -p "$BUNDLE_DIR/apps/nexusgen-server"
safe_copy "$NEXUSGEN_DIR/server/dist" "$BUNDLE_DIR/apps/nexusgen-server/"
require_copy "$NEXUSGEN_DIR/server/package.json" "$BUNDLE_DIR/apps/nexusgen-server/"
require_copy "$NEXUSGEN_DIR/server/pnpm-lock.yaml" "$BUNDLE_DIR/apps/nexusgen-server/"
require_copy "$NEXUSGEN_DIR/server/pnpm-workspace.yaml" "$BUNDLE_DIR/apps/nexusgen-server/"
mkdir -p "$BUNDLE_DIR/apps/nexusgen-server/patches"
require_copy \
  "$NEXUSGEN_DIR/server/patches/openclaw@2026.6.10.patch" \
  "$BUNDLE_DIR/apps/nexusgen-server/patches/"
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
require_copy "$NEXUSGEN_DIR/edge-proxy/package-lock.json" "$BUNDLE_DIR/apps/edge-proxy/"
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
  require_copy "$ROOT_DIR/server-data-service/ai-system/deploy/systemd" "$BUNDLE_DIR/apps/ai-system/deploy/"
  if [[ "$AI_RUNTIME_BACKEND" == "llama-vulkan" ]]; then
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
    chmod +x "$BUNDLE_DIR/apps/ai-system/scripts/start-ai-runtime.sh" "$BUNDLE_DIR/apps/ai-system/scripts/ai-runtime-watchdog.sh"
    validate_ai_runtime_bundle
  else
    log "prepare bare-metal Intel OVMS runtime"
    require_copy "$BUILD_DIR/intel-ovms" "$BUNDLE_DIR/apps/"
    chmod +x "$BUNDLE_DIR/apps/intel-ovms/install-intel-ovms.sh" "$BUNDLE_DIR/apps/intel-ovms/run-ovms.sh" "$BUNDLE_DIR/apps/intel-ovms/wait-ovms.sh" "$BUNDLE_DIR/apps/intel-ovms/warmup-ovms.sh" "$BUNDLE_DIR/apps/intel-ovms/ovms-openai-proxy.py"
    # NPU lightweight-chat lane (openvino_genai shim)
    chmod +x "$BUNDLE_DIR/apps/intel-ovms/install-genai-npu.sh" "$BUNDLE_DIR/apps/intel-ovms/run-genai-npu.sh" "$BUNDLE_DIR/apps/intel-ovms/genai-npu-shim.py"
    mkdir -p "$BUNDLE_DIR/apps/intel-ovms/artifacts"
    copy_local_or_download_file "ovms_ubuntu24_2026.2.1_python_off.tar.gz" "${OVMS_ARCHIVE_URL:-}" "$BUNDLE_DIR/apps/intel-ovms/artifacts/ovms_ubuntu24_2026.2.1_python_off.tar.gz" "${OVMS_ARCHIVE_SHA256:-}"
    copy_local_or_download_file "linux-npu-driver-v1.33.0-ubuntu2404.tar.gz" "${INTEL_NPU_DRIVER_ARCHIVE_URL:-}" "$BUNDLE_DIR/apps/intel-ovms/artifacts/linux-npu-driver-v1.33.0-ubuntu2404.tar.gz" "${INTEL_NPU_DRIVER_ARCHIVE_SHA256:-}"
  fi
fi

log "prepare agent-tools-system docker runtime contract"
mkdir -p "$BUNDLE_DIR/apps/agent-tools-system"
require_copy "$BUILD_DIR/agent-tools-system/docker-compose.yml" "$BUNDLE_DIR/apps/agent-tools-system/"
require_copy "$BUILD_DIR/agent-tools-system/Dockerfile" "$BUNDLE_DIR/apps/agent-tools-system/"
if [[ -d "$NEXUSGEN_DIR/agent-tools-system" ]]; then
  log "build agent tools sidecar docker runtime"
  npm_install_and_build "$NEXUSGEN_DIR/agent-tools-system"
  require_copy "$NEXUSGEN_DIR/agent-tools-system/package.json" "$BUNDLE_DIR/apps/agent-tools-system/"
  require_copy "$NEXUSGEN_DIR/agent-tools-system/package-lock.json" "$BUNDLE_DIR/apps/agent-tools-system/"
  require_copy "$NEXUSGEN_DIR/agent-tools-system/dist" "$BUNDLE_DIR/apps/agent-tools-system/"
else
  warn "agent-tools-system source missing under $NEXUSGEN_DIR; agent-tools-system docker image cannot be built from bundle"
fi

log "skip legacy nas-index-system host runtime packaging; index runtime is MM Docker/UDS only"

log "skip sensenova-u1 runtime installer packaging; app-store distributes installerPackageUrl"

log "prepare nas-mm docker stack"
mkdir -p "$BUNDLE_DIR/apps/nas-mm-docker"
require_copy "$BUILD_DIR/mm_docker/install-mm-docker.sh" "$BUNDLE_DIR/apps/nas-mm-docker/"
require_copy "$BUILD_DIR/scripts/source-profile.sh" "$BUNDLE_DIR/apps/nas-mm-docker/"
require_copy "$BUILD_DIR/scripts/nas-path-defaults.sh" "$BUNDLE_DIR/apps/nas-mm-docker/"
chmod +x "$BUNDLE_DIR/apps/nas-mm-docker/install-mm-docker.sh"
chmod +x "$BUNDLE_DIR/apps/nas-mm-docker/source-profile.sh"
chmod +x "$BUNDLE_DIR/apps/nas-mm-docker/nas-path-defaults.sh"
require_copy "$BUILD_DIR/scripts/source-profile.sh" "$BUNDLE_DIR/scripts/source-profile.sh"
require_copy "$BUILD_DIR/scripts/nas-path-defaults.sh" "$BUNDLE_DIR/scripts/nas-path-defaults.sh"
require_copy "$BUILD_DIR/scripts/nexusgen-pnpm-contract.sh" "$BUNDLE_DIR/scripts/nexusgen-pnpm-contract.sh"
require_copy "$BUILD_DIR/scripts/stage-db-init-from-sources.py" "$BUNDLE_DIR/scripts/stage-db-init-from-sources.py"
require_copy "$BUILD_DIR/scripts/resolve-mm-module-config.py" "$BUNDLE_DIR/scripts/resolve-mm-module-config.py"
chmod +x "$BUNDLE_DIR/scripts/source-profile.sh"
chmod +x "$BUNDLE_DIR/scripts/resolve-mm-module-config.py"
python3 "$BUILD_DIR/scripts/stage-db-init-from-sources.py" \
  "$BUILD_DIR/db-init/update-contract.json" "$ROOT_DIR" "$BUNDLE_DIR/db-init" \
  --module-source "nexusgen-server=$NEXUSGEN_DIR/server/db-init"
find "$BUNDLE_DIR/db-init" -type f -name '*.sh' -exec chmod +x {} \;
python3 "$BUILD_DIR/scripts/validate-db-update-contract.py" "$BUNDLE_DIR/db-init" \
  --repo-root "$ROOT_DIR" --nexusgen-server-src "$NEXUSGEN_DIR/server/src"
require_copy "$BUNDLE_DIR/db-init/update-contract.json" "$BUNDLE_DIR/configs/db-update-contract.json"

# Copy nas-mm-gateway and mm modules as Docker build contexts. Runtime is
# containerized and communicates through Unix sockets; no container ports are published.
require_copy "$ROOT_DIR/server-data-service/nas-mm-gateway" "$BUNDLE_DIR/apps/nas-mm-docker/"
mkdir -p "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/context-gate-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/core-meta-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/base-images" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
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
require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/content-search-module" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"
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
write_bootstrap_config "nas_file_gateway" "$BUNDLE_DIR/apps/file-gateway/config/config.json"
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
write_bootstrap_config "nas_playback_control" "$BUNDLE_DIR/apps/playback-control/config/config.json"
require_copy "$ROOT_DIR/server-data-service/playback-control-module/configs/config.example.json" "$BUNDLE_DIR/apps/playback-control/config/"
require_copy "$ROOT_DIR/server-data-service/playback-control-module/deploy/systemd/nas-playback-control.service" "$BUNDLE_DIR/apps/playback-control/deploy/systemd/"
assert_nas_root_bound_systemd_unit "$BUNDLE_DIR/apps/playback-control/deploy/systemd/nas-playback-control.service"

log "build media-metadata-module (system service, no docker)"
mkdir -p "$BUNDLE_DIR/apps/media-metadata/bin" \
         "$BUNDLE_DIR/apps/media-metadata/config" \
         "$BUNDLE_DIR/apps/media-metadata/deploy/systemd"
(
  cd "$ROOT_DIR/server-data-service/nas-data-modules/media-metadata-module"
  for arch in $TARGET_ARCHS; do
    log "build media-metadata-module for $TARGET_OS/$arch"
    GOWORK=off CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$arch" \
      go build -trimpath -ldflags="-s -w" \
      -o "$BUNDLE_DIR/apps/media-metadata/bin/media-metadata-$TARGET_OS-$arch" ./cmd/media-metadata
  done
)
write_bootstrap_config "nas_media_metadata" "$BUNDLE_DIR/apps/media-metadata/config/config.json"
require_copy "$ROOT_DIR/server-data-service/nas-data-modules/media-metadata-module/configs/config.example.json" "$BUNDLE_DIR/apps/media-metadata/config/"
require_copy "$ROOT_DIR/server-data-service/nas-data-modules/media-metadata-module/deploy/systemd/nas-media-metadata.service" "$BUNDLE_DIR/apps/media-metadata/deploy/systemd/"
assert_nas_root_ordered_systemd_unit "$BUNDLE_DIR/apps/media-metadata/deploy/systemd/nas-media-metadata.service"

log "build observability-module (system service, no docker)"
mkdir -p "$BUNDLE_DIR/apps/observability/bin" \
         "$BUNDLE_DIR/apps/observability/config" \
         "$BUNDLE_DIR/apps/observability/deploy/systemd"
(
  cd "$ROOT_DIR/server-data-service/nas-data-modules/observability-module"
  for arch in $TARGET_ARCHS; do
    log "build observability-module for $TARGET_OS/$arch"
    GOWORK=off CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$arch" \
      go build -trimpath -ldflags="-s -w" \
      -o "$BUNDLE_DIR/apps/observability/bin/observability-$TARGET_OS-$arch" ./cmd/observability
  done
)
write_bootstrap_config "nas_observability" "$BUNDLE_DIR/apps/observability/config/config.json"
require_copy "$ROOT_DIR/server-data-service/nas-data-modules/observability-module/configs/config.example.json" "$BUNDLE_DIR/apps/observability/config/"
require_copy "$ROOT_DIR/server-data-service/nas-data-modules/observability-module/deploy/systemd/nas-observability.service" "$BUNDLE_DIR/apps/observability/deploy/systemd/"
assert_nas_root_ordered_systemd_unit "$BUNDLE_DIR/apps/observability/deploy/systemd/nas-observability.service"

log "build audit-module (system service, no docker)"
mkdir -p "$BUNDLE_DIR/apps/audit/bin" \
         "$BUNDLE_DIR/apps/audit/config" \
         "$BUNDLE_DIR/apps/audit/deploy/systemd"
(
  cd "$ROOT_DIR/server-data-service/nas-data-modules/audit-module"
  for arch in $TARGET_ARCHS; do
    log "build audit-module for $TARGET_OS/$arch"
    GOWORK=off CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$arch" \
      go build -trimpath -ldflags="-s -w" \
      -o "$BUNDLE_DIR/apps/audit/bin/audit-$TARGET_OS-$arch" ./cmd/audit
  done
)
write_bootstrap_config "nas_audit" "$BUNDLE_DIR/apps/audit/config/config.json"
require_copy "$ROOT_DIR/server-data-service/nas-data-modules/audit-module/configs/config.example.json" "$BUNDLE_DIR/apps/audit/config/"
require_copy "$ROOT_DIR/server-data-service/nas-data-modules/audit-module/deploy/systemd/nas-audit.service" "$BUNDLE_DIR/apps/audit/deploy/systemd/"
assert_nas_root_ordered_systemd_unit "$BUNDLE_DIR/apps/audit/deploy/systemd/nas-audit.service"

if [[ -n "${IROH_BIN_PATH:-}" && -x "${IROH_BIN_PATH:-}" ]]; then
  log "copy iroh binary from $IROH_BIN_PATH"
  cp "$IROH_BIN_PATH" "$BUNDLE_DIR/bin/iroh"
else
  warn "IROH_BIN_PATH not set or not executable, you can add bin/iroh manually"
fi

arch_primary="$(echo "$TARGET_ARCHS" | awk '{print $1}')"
if [[ "${USE_GITHUB_LATEST:-}" == "1" ]]; then
  SEAWEEDFS_URL="${SEAWEEDFS_URL:-$(github_latest_asset_url "seaweedfs/seaweedfs" "linux_${arch_primary}\\.tar\\.gz$" || true)}"
  QDRANT_ARCHIVE_URL="${QDRANT_ARCHIVE_URL:-$(github_latest_asset_url "qdrant/qdrant" "x86_64-unknown-linux-gnu\\.tar\\.gz$" || true)}"
  NATS_URL="${NATS_URL:-$(github_latest_asset_url "nats-io/nats-server" "linux-${arch_primary}\\.tar\\.gz$" || true)}"
  FRPC_URL="${FRPC_URL:-$(github_latest_asset_url "fatedier/frp" "linux_${arch_primary}\\.tar\\.gz$" || true)}"
fi

copy_local_or_download "seaweedfs" "$SEAWEEDFS_URL" "$BUNDLE_DIR/downloads/seaweedfs.tar.gz" "${SEAWEEDFS_SHA256:-}"
copy_local_or_download "qdrant" "$QDRANT_ARCHIVE_URL" "$BUNDLE_DIR/downloads/qdrant.tar.gz" "${QDRANT_SHA256:-}"
copy_local_or_download "nats" "$NATS_URL" "$BUNDLE_DIR/downloads/nats.tar.gz" "${NATS_SHA256:-}"
copy_local_or_download "frpc" "$FRPC_URL" "$BUNDLE_DIR/downloads/frpc.tar.gz" "${FRPC_SHA256:-}"
copy_local_or_download_file "$TRANSMISSION_SOURCE_ARCHIVE" "${TRANSMISSION_SOURCE_URL:-}" "$BUNDLE_DIR/downloads/$TRANSMISSION_SOURCE_ARCHIVE" "${TRANSMISSION_SOURCE_SHA256:-}"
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
if [[ -f "$BUILD_DIR/scripts/install-download-gateway.sh" ]]; then
  cp "$BUILD_DIR/scripts/install-download-gateway.sh" "$BUNDLE_DIR/scripts/install-download-gateway.sh"
  chmod +x "$BUNDLE_DIR/scripts/install-download-gateway.sh"
fi
if [[ -f "$BUILD_DIR/scripts/nas-system-snapshot.sh" ]]; then
  cp "$BUILD_DIR/scripts/nas-system-snapshot.sh" "$BUNDLE_DIR/scripts/nas-system-snapshot.sh"
  chmod +x "$BUNDLE_DIR/scripts/nas-system-snapshot.sh"
fi
if [[ -f "$BUILD_DIR/scripts/nas-storage-maintenance.sh" ]]; then
  cp "$BUILD_DIR/scripts/nas-storage-maintenance.sh" "$BUNDLE_DIR/scripts/nas-storage-maintenance.sh"
  chmod +x "$BUNDLE_DIR/scripts/nas-storage-maintenance.sh"
fi
if [[ -f "$BUILD_DIR/scripts/nas-workspace-cleanup.sh" ]]; then
  cp "$BUILD_DIR/scripts/nas-workspace-cleanup.sh" "$BUNDLE_DIR/scripts/nas-workspace-cleanup.sh"
  chmod +x "$BUNDLE_DIR/scripts/nas-workspace-cleanup.sh"
fi
if [[ -f "$BUILD_DIR/scripts/apply-amdgpu-stability.sh" ]]; then
  cp "$BUILD_DIR/scripts/apply-amdgpu-stability.sh" "$BUNDLE_DIR/scripts/apply-amdgpu-stability.sh"
  chmod +x "$BUNDLE_DIR/scripts/apply-amdgpu-stability.sh"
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
if [[ -f "$BUILD_DIR/scripts/check_config_source_contracts.sh" ]]; then
  cp "$BUILD_DIR/scripts/check_config_source_contracts.sh" "$BUNDLE_DIR/scripts/check_config_source_contracts.sh"
  chmod +x "$BUNDLE_DIR/scripts/check_config_source_contracts.sh"
fi
if [[ -f "$BUILD_DIR/scripts/run-index-maintenance.sh" ]]; then
  cp "$BUILD_DIR/scripts/run-index-maintenance.sh" "$BUNDLE_DIR/scripts/run-index-maintenance.sh"
  chmod +x "$BUNDLE_DIR/scripts/run-index-maintenance.sh"
fi
for file_protocol_script in \
  install-file-protocols-stack.sh \
  uninstall-file-protocols-stack.sh \
  test-file-protocols-stack.sh \
  backup_nas_state.sh \
  restore_nas_state.sh; do
  if [[ -f "$ROOT_DIR/nas_all_in_one/scripts/$file_protocol_script" ]]; then
    cp "$ROOT_DIR/nas_all_in_one/scripts/$file_protocol_script" "$BUNDLE_DIR/scripts/$file_protocol_script"
    chmod +x "$BUNDLE_DIR/scripts/$file_protocol_script"
  else
    warn "skip missing file protocols script: $file_protocol_script"
  fi
done

log "copy /etc template configs"
safe_copy "$BUILD_DIR/etc_config/." "$BUNDLE_DIR/etc_config/"
write_nas_env_config

if [[ -f "$ENV_FILE" ]]; then
  cp "$ENV_FILE" "$BUNDLE_DIR/configs/urls.env"
fi

log "write bundle manifest"
manifest_file="$BUNDLE_DIR/configs/bundle-manifest.txt"
{
  echo "bundle_name=${BUNDLE_NAME}"
  echo "bundle_profile=${BUNDLE_PROFILE}"
  echo "bundle_commit=${PACKAGE_GIT_COMMIT}"
  echo "bundle_build_time=${PACKAGE_BUILD_TIME}"
  echo "nexusgen_server_package_manager=pnpm@${NEXUSGEN_SERVER_PNPM_VERSION}"
  echo "nexusgen_server_lockfile=pnpm-lock.yaml"
  echo "nexusgen_server_openclaw_patch=patches/openclaw@2026.6.10.patch"
} > "$manifest_file"

cat > "$BUNDLE_DIR/README.md" <<'EOF'
# NAS Offline Bundle

1. Upload this bundle directory (or tar.gz) to target machine.
2. On target machine:
   - `cd scripts`
   - `sudo bash install.sh`

Third-party archives were vendored at bundle build time (see repo `build_package/urls.pinned.env` and `downloads/` staging).
EOF

# Final cleanup in bundle dir.
prune_bundle_generated_artifacts "$BUNDLE_DIR"

# Archive with excludes (GNU tar and bsdtar compatible). On macOS, suppress
# extended attributes so Linux extraction does not emit LIBARCHIVE.xattr noise.
if [[ "$(uname -s)" == "Darwin" ]]; then
  tar --no-xattrs -C "$OUT_DIR" -czf "$OUT_DIR/${BUNDLE_NAME}.tar.gz" \
    --exclude='.DS_Store' \
    --exclude='._*' \
    "$BUNDLE_NAME"
else
  tar -C "$OUT_DIR" -czf "$OUT_DIR/${BUNDLE_NAME}.tar.gz" \
    --exclude='.DS_Store' \
    --exclude='._*' \
    "$BUNDLE_NAME"
fi
log "bundle ready: $OUT_DIR/${BUNDLE_NAME}.tar.gz"
