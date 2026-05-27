#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="$ROOT_DIR/build_package"
OUT_DIR="$BUILD_DIR/output"
TS="$(date +%Y%m%d_%H%M%S)"
BUNDLE_NAME="nas_mm_index_bundle_${TS}"
BUNDLE_DIR="$OUT_DIR/$BUNDLE_NAME"

usage() {
  cat <<USAGE
usage: $0

Build an independent mm-index reinstall bundle.
Output:
  build_package/output/${BUNDLE_NAME}.tar.gz
USAGE
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

log() { echo "[package-mm-index] $*"; }

platform_to_goarch() {
  local arch="$1"
  case "$arch" in
    x86_64|amd64) echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) echo "$arch" ;;
  esac
}

build_mm_runtime_binaries() {
  local mm_root="$1"
  local goos="${2:-linux}"
  local goarch="${3:-amd64}"
  log "build mm runtime binaries for ${goos}/${goarch}"

  mkdir -p "$mm_root/nas-mm-gateway/bin"
  (
    cd "$mm_root/nas-mm-gateway"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" -o "bin/nas-mm-gateway" ./cmd/gateway
  )
  chmod +x "$mm_root/nas-mm-gateway/bin/nas-mm-gateway"

  mkdir -p "$mm_root/nas-mm-modules/context-gate-module/bin"
  (
    cd "$mm_root/nas-mm-modules/context-gate-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" -o "bin/context-gate-module" ./cmd/context-gate
  )
  chmod +x "$mm_root/nas-mm-modules/context-gate-module/bin/context-gate-module"

  mkdir -p "$mm_root/nas-mm-modules/core-meta-module/bin"
  (
    cd "$mm_root/nas-mm-modules/core-meta-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" -o "bin/core-meta-module" ./cmd/core-meta
  )
  chmod +x "$mm_root/nas-mm-modules/core-meta-module/bin/core-meta-module"

  mkdir -p "$mm_root/nas-mm-modules/thumbnail-module/bin"
  (
    cd "$mm_root/nas-mm-modules/thumbnail-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" -o "bin/thumbnail-module" ./cmd/thumbnail
  )
  chmod +x "$mm_root/nas-mm-modules/thumbnail-module/bin/thumbnail-module"

  mkdir -p "$mm_root/nas-mm-modules/animal-pipeline-module/bin"
  (
    cd "$mm_root/nas-mm-modules/animal-pipeline-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" -o "bin/animal-pipeline-module" ./cmd/animal-pipeline
  )
  chmod +x "$mm_root/nas-mm-modules/animal-pipeline-module/bin/animal-pipeline-module"

  mkdir -p "$mm_root/nas-mm-modules/face-pipeline-module/bin"
  (
    cd "$mm_root/nas-mm-modules/face-pipeline-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" -o "bin/face-pipeline-module" ./cmd/face-pipeline
  )
  chmod +x "$mm_root/nas-mm-modules/face-pipeline-module/bin/face-pipeline-module"

  mkdir -p "$mm_root/nas-mm-modules/mm-index-module/bin"
  (
    cd "$mm_root/nas-mm-modules/mm-index-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" -o "bin/mm-index-module" ./cmd/mm-index
  )
  chmod +x "$mm_root/nas-mm-modules/mm-index-module/bin/mm-index-module"

  mkdir -p "$mm_root/nas-mm-modules/text-index-module/bin"
  (
    cd "$mm_root/nas-mm-modules/text-index-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" -o "bin/text-index-module" ./cmd/text-index
  )
  chmod +x "$mm_root/nas-mm-modules/text-index-module/bin/text-index-module"

  mkdir -p "$mm_root/nas-mm-modules/memory-index-module/bin"
  (
    cd "$mm_root/nas-mm-modules/memory-index-module"
    GOWORK=off CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" -o "bin/memory-index-module" ./cmd/memory-index
  )
  chmod +x "$mm_root/nas-mm-modules/memory-index-module/bin/memory-index-module"
}

mkdir -p "$OUT_DIR"
rm -rf "$BUNDLE_DIR"
mkdir -p "$BUNDLE_DIR/apps/nas-mm-docker" "$BUNDLE_DIR/scripts"

require_dir() {
  [[ -d "$1" ]] || { echo "required directory missing: $1" >&2; exit 1; }
}

require_file() {
  [[ -f "$1" ]] || { echo "required file missing: $1" >&2; exit 1; }
}

SRC_GATEWAY="$ROOT_DIR/server-data-service/nas-mm-gateway"
SRC_MODULES="$ROOT_DIR/server-data-service/nas-mm-modules"
SRC_MM_DOCKER="$BUILD_DIR/mm_docker"

require_dir "$SRC_GATEWAY"
require_dir "$SRC_MODULES"
require_file "$SRC_MM_DOCKER/docker-compose.yml"
require_file "$SRC_MM_DOCKER/install-mm-docker.sh"
require_file "$SRC_MM_DOCKER/install-mm-index.sh"
require_file "$SRC_MM_DOCKER/rebuild-mm-images.sh"
require_file "$SRC_MM_DOCKER/update-one-index-service.sh"

log "copy compose and installers"
cp "$SRC_MM_DOCKER/docker-compose.yml" "$BUNDLE_DIR/apps/nas-mm-docker/"
cp "$SRC_MM_DOCKER/install-mm-docker.sh" "$BUNDLE_DIR/apps/nas-mm-docker/"
cp "$SRC_MM_DOCKER/rebuild-mm-images.sh" "$BUNDLE_DIR/apps/nas-mm-docker/"
cp "$SRC_MM_DOCKER/update-one-index-service.sh" "$BUNDLE_DIR/apps/nas-mm-docker/"
cp "$SRC_MM_DOCKER/install-mm-index.sh" "$BUNDLE_DIR/scripts/install-mm-index.sh"
if [[ -f "$BUILD_DIR/scripts/run-index-maintenance.sh" ]]; then
  cp "$BUILD_DIR/scripts/run-index-maintenance.sh" "$BUNDLE_DIR/scripts/run-index-maintenance.sh"
  chmod +x "$BUNDLE_DIR/scripts/run-index-maintenance.sh"
fi
chmod +x "$BUNDLE_DIR/scripts/install-mm-index.sh"
chmod +x "$BUNDLE_DIR/apps/nas-mm-docker/rebuild-mm-images.sh"
chmod +x "$BUNDLE_DIR/apps/nas-mm-docker/update-one-index-service.sh"

log "copy nas-mm gateway/modules sources"
cp -R "$SRC_GATEWAY" "$BUNDLE_DIR/apps/nas-mm-docker/"
cp -R "$SRC_MODULES" "$BUNDLE_DIR/apps/nas-mm-docker/"

if ! command -v go >/dev/null 2>&1; then
  echo "missing command: go" >&2
  exit 1
fi
host_arch="$(uname -m)"
goarch="$(platform_to_goarch "$host_arch")"
build_mm_runtime_binaries "$BUNDLE_DIR/apps/nas-mm-docker" "linux" "$goarch"

# Optional: include prebuilt local docker image archives.
if [[ -d "$BUILD_DIR/downloads/mm_docker_images" ]]; then
  log "copy cached docker image tars"
  mkdir -p "$BUNDLE_DIR/apps/nas-mm-docker/images"
  cp -R "$BUILD_DIR/downloads/mm_docker_images/." "$BUNDLE_DIR/apps/nas-mm-docker/images/" || true
fi

cat > "$BUNDLE_DIR/README.md" <<'EOF'
# NAS MM Index Reinstall Bundle

This bundle updates/reinstalls mm index-related services only:
- nas-mm-gateway
- core-meta-module
- context-gate-module
- face-pipeline-module
- animal-pipeline-module
- video-pipeline-module
- animal-model-service
- face-model-service
- thumbnail-module
- mm-index-module
- text-index-module
- memory-index-module
- doc-ocr-module
- doc-postprocess-module

It keeps unrelated services online.
By default it uses existing loaded images and does not rebuild images. Pass
`--mode selected` or `--mode all` to `scripts/install-mm-index.sh` when an
image rebuild is explicitly required.

Install:
1) Extract bundle on target host
2) Run:
   sudo bash scripts/install-mm-index.sh

Single service update (optional):
  bash apps/nas-mm-docker/update-one-index-service.sh --service nas-mm-gateway
EOF

tar -C "$OUT_DIR" -czf "$OUT_DIR/${BUNDLE_NAME}.tar.gz" "$BUNDLE_NAME"
log "bundle ready: $OUT_DIR/${BUNDLE_NAME}.tar.gz"
