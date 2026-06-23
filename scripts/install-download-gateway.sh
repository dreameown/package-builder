#!/usr/bin/env bash
set -euo pipefail

TRANSMISSION_VERSION="4.1.2"
TRANSMISSION_ARCHIVE="transmission-${TRANSMISSION_VERSION}.tar.xz"
TRANSMISSION_SHA256="4c6070bdfae264a629cb2b0f1eaf567cb9c6208f9218aa446c0aee883eb0f1fc"

DOWNLOAD_GATEWAY_APP_ID="download-gateway"
TRANSMISSION_COMPONENT_ID="transmission"
ARIA2_COMPONENT_ID="aria2"
TRANSMISSION_IMAGE="nexusgen/download-gateway-transmission:${TRANSMISSION_VERSION}"
ARIA2_IMAGE="nexusgen/download-gateway-aria2:bookworm"
TRANSMISSION_CONTAINER="nexus_system_download-gateway_transmission"
ARIA2_CONTAINER="nexus_system_download-gateway_aria2"
TRANSMISSION_RPC_PORT="9091"
ARIA2_RPC_PORT="6800"
TRANSMISSION_DOWNLOAD_MOUNT="/downloads"
ARIA2_DOWNLOAD_MOUNT="/downloads"
STORE_INSTALL_ID="system-download-gateway"
STORE_TYPE_DOCKER=1
STORE_STATUS_RUNNING=2
STORE_LIFECYCLE_ALWAYS_ON=2

BUNDLE_ROOT=""
INSTALL_ROOT="/opt/nas-stack"
DB_PATH=""
STAGING_PATH=""
STATE_PATH=""
BASE_IMAGE="debian:bookworm-slim"
DEBIAN_APT_MIRROR_VALUE=""
DEBIAN_SECURITY_MIRROR_VALUE=""
CONFIG_FILE=""

usage() {
  cat <<USAGE
usage: $0 --bundle-root <path> [options]

Options:
  --bundle-root <path>    offline bundle root containing downloads/
  --install-root <path>   NAS install root (default: /opt/nas-stack)
  --db-path <path>        NAS SQLite database path
  --staging-path <path>   host download engine staging path
  --state-path <path>     host Transmission config/state path
  --base-image <image>             Docker base image (default: debian:bookworm-slim)
  --debian-image <image>           Alias for --base-image
  --debian-apt-mirror <url>        Debian apt mirror URL for Docker build
  --debian-security-mirror <url>   Debian security mirror URL for Docker build
  --apt-mirror <host>              Deprecated alias for --debian-apt-mirror host
  -h, --help              show this help
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundle-root)
      BUNDLE_ROOT="${2:-}"; shift 2 ;;
    --install-root)
      INSTALL_ROOT="${2:-}"; shift 2 ;;
    --db-path)
      DB_PATH="${2:-}"; shift 2 ;;
    --staging-path)
      STAGING_PATH="${2:-}"; shift 2 ;;
    --state-path)
      STATE_PATH="${2:-}"; shift 2 ;;
    --base-image|--debian-image)
      BASE_IMAGE="${2:-}"; shift 2 ;;
    --debian-apt-mirror)
      DEBIAN_APT_MIRROR_VALUE="${2:-}"; shift 2 ;;
    --debian-security-mirror)
      DEBIAN_SECURITY_MIRROR_VALUE="${2:-}"; shift 2 ;;
    --apt-mirror)
      if [[ -n "${2:-}" ]]; then
        DEBIAN_APT_MIRROR_VALUE="http://${2}/debian"
      fi
      shift 2 ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "[download-gateway] unknown arg: $1" >&2
      usage
      exit 2
      ;;
  esac
done

log() { echo "[download-gateway] $*"; }
die() { echo "[download-gateway][error] $*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing command: $1"
}

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  else
    shasum -a 256 "$file" | awk '{print $1}'
  fi
}

verify_archive() {
  local archive="$1"
  [[ -s "$archive" ]] || die "missing bundled Transmission archive: $archive"
  local got
  got="$(sha256_file "$archive")"
  [[ "$got" == "$TRANSMISSION_SHA256" ]] || die "sha256 mismatch for $archive expected=$TRANSMISSION_SHA256 got=$got"
}

write_dockerfile() {
  local dockerfile="$1"
  cat > "$dockerfile" <<'EOF'
ARG BASE_IMAGE=debian:bookworm-slim
FROM ${BASE_IMAGE} AS build

ARG DEBIAN_APT_MIRROR=
ARG DEBIAN_SECURITY_MIRROR=
RUN if [ -n "$DEBIAN_APT_MIRROR" ]; then \
      if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        sed -i "s|http://deb.debian.org/debian|$DEBIAN_APT_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
      fi; \
      if [ -f /etc/apt/sources.list ]; then \
        sed -i "s|http://deb.debian.org/debian|$DEBIAN_APT_MIRROR|g" /etc/apt/sources.list; \
      fi; \
    fi \
 && if [ -n "$DEBIAN_SECURITY_MIRROR" ]; then \
      if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        sed -i "s|http://security.debian.org/debian-security|$DEBIAN_SECURITY_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
      fi; \
      if [ -f /etc/apt/sources.list ]; then \
        sed -i "s|http://security.debian.org/debian-security|$DEBIAN_SECURITY_MIRROR|g" /etc/apt/sources.list; \
      fi; \
    fi \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
      cmake \
      libcurl4-openssl-dev \
      libpsl-dev \
      libssl-dev \
      ninja-build \
      pkg-config \
      xz-utils \
 && rm -rf /var/lib/apt/lists/*

COPY transmission-source.tar.xz /tmp/transmission-source.tar.xz
RUN mkdir -p /src/transmission \
 && tar -xf /tmp/transmission-source.tar.xz -C /src/transmission --strip-components=1 \
 && cmake -S /src/transmission -B /build -G Ninja \
      -DCMAKE_BUILD_TYPE=Release \
      -DENABLE_CLI=OFF \
      -DENABLE_DAEMON=ON \
      -DENABLE_GTK=OFF \
      -DENABLE_MAC=OFF \
      -DENABLE_QT=OFF \
      -DENABLE_TESTS=OFF \
      -DENABLE_UTILS=OFF \
      -DENABLE_UTP=ON \
      -DINSTALL_DOC=OFF \
      -DINSTALL_LIB=OFF \
      -DINSTALL_WEB=ON \
      -DENABLE_NLS=OFF \
      -DREBUILD_WEB=OFF \
      -DRUN_CLANG_TIDY=OFF \
      -DUSE_SYSTEM_B64=OFF \
      -DUSE_SYSTEM_DEFLATE=OFF \
      -DUSE_SYSTEM_DHT=OFF \
      -DUSE_SYSTEM_EVENT2=OFF \
      -DUSE_SYSTEM_MINIUPNPC=OFF \
      -DUSE_SYSTEM_NATPMP=OFF \
      -DUSE_SYSTEM_PSL=ON \
      -DUSE_SYSTEM_UTP=OFF \
      -DWITH_APPINDICATOR=OFF \
      -DWITH_CRYPTO=openssl \
      -DWITH_INOTIFY=ON \
      -DWITH_KQUEUE=OFF \
      -DWITH_SYSTEMD=OFF \
 && cmake --build /build --target transmission-daemon \
 && cmake --install /build --prefix /opt/transmission

FROM ${BASE_IMAGE}
ARG DEBIAN_APT_MIRROR=
ARG DEBIAN_SECURITY_MIRROR=
RUN if [ -n "$DEBIAN_APT_MIRROR" ]; then \
      if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        sed -i "s|http://deb.debian.org/debian|$DEBIAN_APT_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
      fi; \
      if [ -f /etc/apt/sources.list ]; then \
        sed -i "s|http://deb.debian.org/debian|$DEBIAN_APT_MIRROR|g" /etc/apt/sources.list; \
      fi; \
    fi \
 && if [ -n "$DEBIAN_SECURITY_MIRROR" ]; then \
      if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        sed -i "s|http://security.debian.org/debian-security|$DEBIAN_SECURITY_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
      fi; \
      if [ -f /etc/apt/sources.list ]; then \
        sed -i "s|http://security.debian.org/debian-security|$DEBIAN_SECURITY_MIRROR|g" /etc/apt/sources.list; \
      fi; \
    fi \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates libcurl4 openssl \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /config /downloads

COPY --from=build /opt/transmission /usr/local
ENTRYPOINT ["transmission-daemon"]
CMD ["--foreground", "--config-dir", "/config"]
EOF
}

write_aria2_dockerfile() {
  local dockerfile="$1"
  cat > "$dockerfile" <<'EOF'
ARG BASE_IMAGE=debian:bookworm-slim
FROM ${BASE_IMAGE}

ARG DEBIAN_APT_MIRROR=
ARG DEBIAN_SECURITY_MIRROR=
RUN if [ -n "$DEBIAN_APT_MIRROR" ]; then \
      if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        sed -i "s|http://deb.debian.org/debian|$DEBIAN_APT_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
      fi; \
      if [ -f /etc/apt/sources.list ]; then \
        sed -i "s|http://deb.debian.org/debian|$DEBIAN_APT_MIRROR|g" /etc/apt/sources.list; \
      fi; \
    fi \
 && if [ -n "$DEBIAN_SECURITY_MIRROR" ]; then \
      if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        sed -i "s|http://security.debian.org/debian-security|$DEBIAN_SECURITY_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
      fi; \
      if [ -f /etc/apt/sources.list ]; then \
        sed -i "s|http://security.debian.org/debian-security|$DEBIAN_SECURITY_MIRROR|g" /etc/apt/sources.list; \
      fi; \
    fi \
 && apt-get update \
 && apt-get install -y --no-install-recommends aria2 ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /config /downloads

ENTRYPOINT ["aria2c"]
CMD ["--enable-rpc=true", "--rpc-listen-all=true", "--rpc-listen-port=6800", "--rpc-allow-origin-all=true", "--dir=/downloads", "--continue=true", "--input-file=/config/aria2.session", "--save-session=/config/aria2.session", "--save-session-interval=30", "--auto-save-interval=30", "--max-concurrent-downloads=5", "--max-connection-per-server=8", "--split=8", "--file-allocation=none", "--daemon=false"]
EOF
}

build_transmission_image() {
  local archive="$1"
  local app_root="$INSTALL_ROOT/apps/download-gateway"
  local build_dir="$app_root/build/transmission"
  mkdir -p "$build_dir"
  cp "$archive" "$build_dir/transmission-source.tar.xz"
  write_dockerfile "$build_dir/Dockerfile"

  log "building Transmission Docker image from bundled source"
  DOCKER_BUILDKIT=1 docker build \
    --build-arg "BASE_IMAGE=$BASE_IMAGE" \
    --build-arg "DEBIAN_APT_MIRROR=$DEBIAN_APT_MIRROR_VALUE" \
    --build-arg "DEBIAN_SECURITY_MIRROR=$DEBIAN_SECURITY_MIRROR_VALUE" \
    -t "$TRANSMISSION_IMAGE" \
    "$build_dir"
}

build_aria2_image() {
  local app_root="$INSTALL_ROOT/apps/download-gateway"
  local build_dir="$app_root/build/aria2"
  mkdir -p "$build_dir"
  write_aria2_dockerfile "$build_dir/Dockerfile"

  log "building aria2 Docker image from Debian package"
  DOCKER_BUILDKIT=1 docker build \
    --build-arg "BASE_IMAGE=$BASE_IMAGE" \
    --build-arg "DEBIAN_APT_MIRROR=$DEBIAN_APT_MIRROR_VALUE" \
    --build-arg "DEBIAN_SECURITY_MIRROR=$DEBIAN_SECURITY_MIRROR_VALUE" \
    -t "$ARIA2_IMAGE" \
    "$build_dir"
}

write_transmission_settings() {
  local state_path="$1"
  mkdir -p "$state_path"
  jq -n \
    --arg downloadDir "$TRANSMISSION_DOWNLOAD_MOUNT" \
    --arg incompleteDir "$TRANSMISSION_DOWNLOAD_MOUNT/.incomplete" \
    --arg rpcBindAddress "0.0.0.0" \
    --arg rpcHostWhitelist "" \
    --argjson rpcPort "$TRANSMISSION_RPC_PORT" \
    '{
      "download-dir": $downloadDir,
      "incomplete-dir": $incompleteDir,
      "incomplete-dir-enabled": true,
      "rpc-enabled": true,
      "rpc-bind-address": $rpcBindAddress,
      "rpc-port": $rpcPort,
      "rpc-whitelist-enabled": false,
      "rpc-authentication-required": false,
      "rpc-host-whitelist-enabled": false,
      "rpc-host-whitelist": $rpcHostWhitelist,
      "start-added-torrents": true,
      "trash-original-torrent-files": false
    }' > "$state_path/settings.json"
}

start_transmission_container() {
  local staging_path="$1"
  local state_path="$2"

  mkdir -p "$staging_path" "$state_path"
  write_transmission_settings "$state_path"
  docker rm -f "$TRANSMISSION_CONTAINER" >/dev/null 2>&1 || true
  log "starting Transmission container"
  local timezone_args=()
  [[ -e /etc/localtime ]] && timezone_args+=(-v "/etc/localtime:/etc/localtime:ro")
  [[ -e /etc/timezone ]] && timezone_args+=(-v "/etc/timezone:/etc/timezone:ro")

  docker run -d \
    --name "$TRANSMISSION_CONTAINER" \
    --restart unless-stopped \
    --label "com.nexusgen.store.app_id=$DOWNLOAD_GATEWAY_APP_ID" \
    --label "com.nexusgen.store.component_id=$TRANSMISSION_COMPONENT_ID" \
    --label "com.nexusgen.store.type=docker" \
    --label "com.nexusgen.store.data_access=user_download_staging" \
    --label "com.nexusgen.store.staging=$staging_path" \
    --label "com.nexusgen.store.web_port=$TRANSMISSION_RPC_PORT" \
    "${timezone_args[@]}" \
    -v "$state_path:/config" \
    -v "$staging_path:$TRANSMISSION_DOWNLOAD_MOUNT" \
    "$TRANSMISSION_IMAGE" >/dev/null
}

start_aria2_container() {
  local staging_path="$1"
  local transmission_state_path="$2"
  local state_root
  state_root="$(dirname "$transmission_state_path")"
  local aria2_state_path="$state_root/aria2"

  mkdir -p "$staging_path" "$aria2_state_path"
  touch "$aria2_state_path/aria2.session"
  docker rm -f "$ARIA2_CONTAINER" >/dev/null 2>&1 || true
  log "starting aria2 container"
  local timezone_args=()
  [[ -e /etc/localtime ]] && timezone_args+=(-v "/etc/localtime:/etc/localtime:ro")
  [[ -e /etc/timezone ]] && timezone_args+=(-v "/etc/timezone:/etc/timezone:ro")

  docker run -d \
    --name "$ARIA2_CONTAINER" \
    --restart unless-stopped \
    --label "com.nexusgen.store.app_id=$DOWNLOAD_GATEWAY_APP_ID" \
    --label "com.nexusgen.store.component_id=$ARIA2_COMPONENT_ID" \
    --label "com.nexusgen.store.type=docker" \
    --label "com.nexusgen.store.data_access=user_download_staging" \
    --label "com.nexusgen.store.staging=$staging_path" \
    --label "com.nexusgen.store.web_port=$ARIA2_RPC_PORT" \
    "${timezone_args[@]}" \
    -v "$aria2_state_path:/config" \
    -v "$staging_path:$ARIA2_DOWNLOAD_MOUNT" \
    "$ARIA2_IMAGE" >/dev/null
}

wait_container_running() {
  local container="$1"
  local deadline=$((SECONDS + 20))
  local state
  while (( SECONDS <= deadline )); do
    state="$(docker inspect -f '{{.State.Running}} {{.State.Restarting}} {{.State.ExitCode}}' "$container" 2>/dev/null || true)"
    if [[ "$state" == "true false 0" ]]; then
      return 0
    fi
    if [[ "$state" == "false false "* ]]; then
      break
    fi
    sleep 1
  done
  docker logs --tail 80 "$container" >&2 || true
  die "container did not reach running state: $container"
}

container_id() {
  local container="$1"
  docker inspect -f '{{.Id}}' "$container" | cut -c1-12
}

register_store_install() {
  local db_path="$1"
  local transmission_container="$2"
  local aria2_container="$3"
  local staging_path="$4"
  local config_file="$5"
  mkdir -p "$(dirname "$db_path")"

  jq -n \
    --arg transmissionComponentId "$TRANSMISSION_COMPONENT_ID" \
    --arg transmissionImage "$TRANSMISSION_IMAGE" \
    --arg transmissionContainerId "$transmission_container" \
    --arg transmissionContainerName "$TRANSMISSION_CONTAINER" \
    --arg aria2ComponentId "$ARIA2_COMPONENT_ID" \
    --arg aria2Image "$ARIA2_IMAGE" \
    --arg aria2ContainerId "$aria2_container" \
    --arg aria2ContainerName "$ARIA2_CONTAINER" \
    --arg stagingPath "$staging_path" \
    --arg transmissionDownloadMountPath "$TRANSMISSION_DOWNLOAD_MOUNT" \
    --arg aria2DownloadMountPath "$ARIA2_DOWNLOAD_MOUNT" \
    --argjson transmissionWebPort "$TRANSMISSION_RPC_PORT" \
    --argjson aria2WebPort "$ARIA2_RPC_PORT" \
    '{
      appSurfaceMode: 2,
      downloadGateway: {
        transmission: {},
        aria2: {}
      },
      storeAppDefinition: {
        id: "download-gateway",
        name: "Download Gateway",
        description: "System download engine for BT and HTTP downloads.",
        type: "docker",
        category: "download",
        icon: "download",
        version: "4.1.2",
        size: "Transmission + aria2 runtime",
        isOfficial: true,
        appSurfaceMode: 2,
        component: {
          id: "transmission",
          surfaceMode: 2
        },
        components: [
          {
            id: "transmission",
            surfaceMode: 2
          },
          {
            id: "aria2",
            surfaceMode: 2
          }
        ]
      },
      installedComponents: [
        {
          id: $transmissionComponentId,
          name: "Transmission",
          displayName: "Transmission",
          image: $transmissionImage,
          containerId: $transmissionContainerId,
          containerName: $transmissionContainerName,
          webPort: $transmissionWebPort,
          stagingPath: $stagingPath,
          downloadMountPath: $transmissionDownloadMountPath
        },
        {
          id: $aria2ComponentId,
          name: "aria2",
          displayName: "aria2",
          image: $aria2Image,
          containerId: $aria2ContainerId,
          containerName: $aria2ContainerName,
          webPort: $aria2WebPort,
          stagingPath: $stagingPath,
          downloadMountPath: $aria2DownloadMountPath
        }
      ]
    }' > "$config_file"

  python3 - \
    "$db_path" \
    "$transmission_container" \
    "$config_file" \
    "$STORE_INSTALL_ID" \
    "$DOWNLOAD_GATEWAY_APP_ID" \
    "$STORE_TYPE_DOCKER" \
    "$STORE_STATUS_RUNNING" \
    "$STORE_LIFECYCLE_ALWAYS_ON" <<'PY'
import sqlite3
import sys

(
    db_path,
    container_id,
    config_path,
    install_id,
    app_id,
    store_type,
    store_status,
    lifecycle_policy,
) = sys.argv[1:9]
with open(config_path, "r", encoding="utf-8") as fh:
    config = fh.read()

conn = sqlite3.connect(db_path)
try:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS store_installed (
          id TEXT PRIMARY KEY,
          app_id TEXT NOT NULL,
          type INTEGER NOT NULL,
          status INTEGER DEFAULT 0,
          config TEXT DEFAULT '{}',
          container_id TEXT,
          installed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          user_id TEXT,
          access_status INTEGER DEFAULT 0,
          access_error TEXT,
          lifecycle_policy INTEGER NOT NULL DEFAULT 1
        )
        """
    )
    conn.execute(
        """
        INSERT INTO store_installed (
          id, app_id, type, status, config, container_id, user_id, lifecycle_policy, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP
        )
        ON CONFLICT(id) DO UPDATE SET
          app_id = excluded.app_id,
          type = excluded.type,
          status = excluded.status,
          config = excluded.config,
          container_id = excluded.container_id,
          user_id = excluded.user_id,
          lifecycle_policy = excluded.lifecycle_policy,
          updated_at = CURRENT_TIMESTAMP
        """,
        (
            install_id,
            app_id,
            int(store_type),
            int(store_status),
            config,
            container_id,
            "system",
            int(lifecycle_policy),
        ),
    )
    conn.commit()
finally:
    conn.close()
PY
}

main() {
  [[ -n "$BUNDLE_ROOT" ]] || die "--bundle-root is required"
  [[ -n "$DB_PATH" ]] || die "--db-path is required"
  [[ -n "$STAGING_PATH" ]] || die "--staging-path is required"
  [[ -n "$STATE_PATH" ]] || die "--state-path is required"
  [[ -n "$BASE_IMAGE" ]] || die "--base-image is required"
  [[ -d "$BUNDLE_ROOT" ]] || die "bundle root not found: $BUNDLE_ROOT"

  require_cmd docker
  require_cmd jq
  require_cmd python3
  require_cmd tar

  local archive="$BUNDLE_ROOT/downloads/$TRANSMISSION_ARCHIVE"
  verify_archive "$archive"

  CONFIG_FILE="$(mktemp)"
  trap '[[ -z "$CONFIG_FILE" ]] || rm -f "$CONFIG_FILE"' EXIT

  build_transmission_image "$archive"
  build_aria2_image
  start_transmission_container "$STAGING_PATH" "$STATE_PATH"
  start_aria2_container "$STAGING_PATH" "$STATE_PATH"
  wait_container_running "$TRANSMISSION_CONTAINER"
  wait_container_running "$ARIA2_CONTAINER"
  register_store_install \
    "$DB_PATH" \
    "$(container_id "$TRANSMISSION_CONTAINER")" \
    "$(container_id "$ARIA2_CONTAINER")" \
    "$STAGING_PATH" \
    "$CONFIG_FILE"

  log "registered $DOWNLOAD_GATEWAY_APP_ID components in $DB_PATH"
}

main "$@"
