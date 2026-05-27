#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "please run as root: sudo bash install.sh" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DOWNLOADS_DIR="$BUNDLE_ROOT/downloads"
APPS_DIR="$BUNDLE_ROOT/apps"
BIN_DIR="$BUNDLE_ROOT/bin"
ETC_CONFIG_DIR="$BUNDLE_ROOT/etc_config"
CONFIGS_DIR="$BUNDLE_ROOT/configs"

INSTALL_ROOT="${INSTALL_ROOT:-/opt/nas-stack}"
APP_ROOT="$INSTALL_ROOT/apps"
AI_APP_ROOT="$APP_ROOT/ai-system"
MM_DOCKER_APP_ROOT="$APP_ROOT/nas-mm-docker"
FILE_GATEWAY_APP_ROOT="$APP_ROOT/file-gateway"
PLAYBACK_APP_ROOT="$APP_ROOT/playback-control"
DATA_ROOT="${DATA_ROOT:-/data}"
SOURCE_PROFILE="${SOURCE_PROFILE:-cn}"
# Install profile:
# - full: deploy + enable ai-system runtime + gateway + workers
# - dev: cloud AI mode, deploy gateway/workers only (no local ai docker runtime/watchdog)
INSTALL_PROFILE="${INSTALL_PROFILE:-full}" # deprecated: prefer --profile
case "$INSTALL_PROFILE" in
  full|dev) ;;
  *)
    echo "[install] invalid INSTALL_PROFILE=$INSTALL_PROFILE (expected: full|dev)" >&2
    exit 2
    ;;
esac

# If user does not pass --profile, auto-detect based on bundle contents.
# Dev bundle intentionally does not ship ai-system/docker-compose.yml.
profile_arg_provided=0

if [[ -f "$CONFIGS_DIR/source-profile.env" ]]; then
  # shellcheck source=/dev/null
  source "$CONFIGS_DIR/source-profile.env"
fi

# Optional bundle-provided URL pins (for model auto-download in install stage).
if [[ -f "$CONFIGS_DIR/urls.env" ]]; then
  # shellcheck source=/dev/null
  source "$CONFIGS_DIR/urls.env"
fi

usage() {
  cat <<USAGE
usage: $0 [options]

Options:
  --profile <full|dev>          install profile (default: full)
  --source-profile <cn|global>  source mirror profile (default: cn)
  -h, --help                    show this help

Examples:
  sudo bash install.sh --profile dev
  sudo bash install.sh --profile full --source-profile global
USAGE
}

# Parse args early (before bundle validation).
while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      profile_arg_provided=1
      INSTALL_PROFILE="${2:-}"; shift 2 ;;
    --source-profile)
      SOURCE_PROFILE="${2:-}"; shift 2 ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "[install] unknown arg: $1" >&2
      usage
      exit 2
      ;;
  esac
done

case "$INSTALL_PROFILE" in
  full|dev) ;;
  *)
    echo "[install] invalid profile: $INSTALL_PROFILE (expected: full|dev)" >&2
    exit 2
    ;;
esac

if [[ -f "$SCRIPT_DIR/source-profile.sh" ]]; then
  # shellcheck source=source-profile.sh
  source "$SCRIPT_DIR/source-profile.sh"
else
  # shellcheck source=scripts/source-profile.sh
  source "$BUNDLE_ROOT/scripts/source-profile.sh"
fi
apply_source_profile_defaults
echo "[install] source profile: ${SOURCE_PROFILE}"

# Auto-detect profile when --profile not explicitly provided.
# This prevents dev bundles from accidentally installing as full (docker required).
if [[ "${profile_arg_provided}" -eq 0 ]]; then
  if [[ ! -f "$APPS_DIR/ai-system/docker-compose.yml" ]]; then
    if [[ "$INSTALL_PROFILE" != "dev" ]]; then
      echo "[install] auto-detected dev bundle (missing apps/ai-system/docker-compose.yml); forcing --profile dev"
    fi
    INSTALL_PROFILE="dev"
  fi
fi

install_uses_ai_docker_runtime() {
  [[ "$INSTALL_PROFILE" == "full" ]]
}

# Auto-install docker when it is missing on target host.
# - 1: install docker if `docker` command not found (default)
# - 0: do not attempt docker install (skip)
INSTALL_DOCKER_IF_MISSING="${INSTALL_DOCKER_IF_MISSING:-1}"

log() { echo "[install] $*"; }
warn() { echo "[install][warn] $*" >&2; }

# Optional ZFS datasets + /tank dirs (see scripts/init-tank-zfs-layout.sh). Safe before storage wizard:
# script skips mkdir on rootfs unless /tank is already a mountpoint or ZFS pool is present.
init_tank_layout_best_effort() {
  local s="$SCRIPT_DIR/init-tank-zfs-layout.sh"
  [[ -f "$s" ]] || return 0
  chmod +x "$s" 2>/dev/null || true
  INIT_TANK_ZPOOL="${INIT_TANK_ZPOOL:-tank}" INIT_TANK_SKIP_ZFS="${INIT_TANK_SKIP_ZFS:-0}" \
    bash "$s" || warn "init-tank-zfs-layout.sh failed (non-fatal)"
}

# ---- Installer temp/cache hygiene (avoid small /tmp tmpfs) ----
# pip/urllib3/PEP517 builds write to temp dir; default /tmp may be tmpfs and too small.
# We keep a fixed, on-disk temp dir (auto-cleaned) and a fixed pip cache (persisted).
INSTALLER_TMP_ROOT="${INSTALLER_TMP_ROOT:-/var/tmp/nas-installer}"
INSTALLER_TMPDIR="${INSTALLER_TMPDIR:-${INSTALLER_TMP_ROOT}/tmp}"
INSTALLER_PIP_CACHE_DIR="${INSTALLER_PIP_CACHE_DIR:-/var/cache/nas/pip}"
INSTALLER_PIP_RETRIES="${INSTALLER_PIP_RETRIES:-20}"
INSTALLER_PIP_TIMEOUT_S="${INSTALLER_PIP_TIMEOUT_S:-300}"
MM_TORCH_INDEX_URL="${MM_TORCH_INDEX_URL:-https://download.pytorch.org/whl/cpu}"
MM_TORCH_PACKAGES="${MM_TORCH_PACKAGES:-torch torchvision}"
NAS_INDEX_REQUIRE_PY_WORKER_BINS="${NAS_INDEX_REQUIRE_PY_WORKER_BINS:-auto}" # auto|0|1

setup_installer_tmp_and_cache() {
  mkdir -p "${INSTALLER_TMPDIR}" "${INSTALLER_PIP_CACHE_DIR}"
  chmod 1777 "${INSTALLER_TMPDIR}" 2>/dev/null || true
  export TMPDIR="${INSTALLER_TMPDIR}"
  export PIP_CACHE_DIR="${INSTALLER_PIP_CACHE_DIR}"
  trap 'rm -rf "${INSTALLER_TMPDIR}" 2>/dev/null || true' EXIT
}

sha256_verify_optional() {
  local file="$1"
  local expected="${2:-}"
  if [[ -z "$expected" || ! -f "$file" ]]; then
    return 0
  fi
  local got
  got="$(shasum -a 256 "$file" | awk '{print $1}')"
  if [[ "$got" != "$expected" ]]; then
    warn "sha256 mismatch: $file expected=$expected got=$got"
    return 1
  fi
  return 0
}

ensure_nas_env_and_dirs() {
  local env_file="/etc/nas/nas.env"
  mkdir -p /etc/nas
  if [[ ! -f "$env_file" ]]; then
    cat > "$env_file" <<'EOF'
NAS_CONFIG_DIR=/etc/nas
NAS_SECRETS_DIR=/var/lib/nas/secrets
NAS_STATE_DIR=/var/lib/nas
NAS_LOG_DIR=/var/log/nas
NAS_RUN_DIR=/run/nas
NAS_IDENTITY_ROOT=/var/lib/nas/identity
NAS_INIT_ROOT=/var/lib/nas-init
NAS_INSTALL_ROOT=/opt/nas-stack
EOF
  fi

  # shellcheck disable=SC1090
  source "$env_file"

  # Ensure NAS_INSTALL_ROOT exists for systemd units; keep user overrides.
  if ! grep -q '^NAS_INSTALL_ROOT=' "$env_file" 2>/dev/null; then
    echo "NAS_INSTALL_ROOT=${INSTALL_ROOT:-/opt/nas-stack}" >> "$env_file"
    # shellcheck disable=SC1090
    source "$env_file"
  fi

  if ! grep -q '^NAS_THUMBNAIL_CACHE_DIR=' "$env_file" 2>/dev/null; then
    echo "NAS_THUMBNAIL_CACHE_DIR=${NAS_STATE_DIR:-/var/lib/nas}/mm-index/thumbnails" >> "$env_file"
    # shellcheck disable=SC1090
    source "$env_file"
  fi

  if ! grep -q '^NAS_SEAWEEDFS_VACUUM_THRESHOLD=' "$env_file" 2>/dev/null; then
    echo "NAS_SEAWEEDFS_VACUUM_THRESHOLD=0.30" >> "$env_file"
  fi
  if ! grep -q '^NAS_ZFS_SCRUB_INTERVAL_DAYS=' "$env_file" 2>/dev/null; then
    echo "NAS_ZFS_SCRUB_INTERVAL_DAYS=30" >> "$env_file"
  fi

  mkdir -p \
    "${NAS_CONFIG_DIR}" \
    "${NAS_SECRETS_DIR}" \
    "${NAS_SECRETS_DIR}/certs" \
    "${NAS_SECRETS_DIR}/keys" \
    "${NAS_SECRETS_DIR}/iroh" \
    "${NAS_STATE_DIR}" \
    "${NAS_LOG_DIR}" \
    "${NAS_RUN_DIR}" \
    "${NAS_IDENTITY_ROOT}" \
    "${NAS_INIT_ROOT}" \
    "${NAS_THUMBNAIL_CACHE_DIR:-${NAS_STATE_DIR}/mm-index/thumbnails}"

  chmod 0755 "${NAS_CONFIG_DIR}" "${NAS_STATE_DIR}" "${NAS_LOG_DIR}" "${NAS_RUN_DIR}" "${NAS_INIT_ROOT}" || true
  chmod 0700 "${NAS_SECRETS_DIR}" "${NAS_SECRETS_DIR}/certs" "${NAS_SECRETS_DIR}/keys" "${NAS_SECRETS_DIR}/iroh" "${NAS_IDENTITY_ROOT}" || true
}

install_error_log_wrapper() {
  local src="$BUNDLE_ROOT/scripts/nas-error-log-wrapper.py"
  local dst="/usr/local/bin/nas-error-log-wrapper"
  if [[ ! -f "$src" ]]; then
    warn "missing nas error log wrapper: $src"
    return 0
  fi
  install -m 0755 "$src" "$dst"
  log "installed NAS error log wrapper: $dst"
}

install_index_maintenance_tools() {
  local src
  src="$BUNDLE_ROOT/scripts/optimize-qdrant-indexes.sh"
  if [[ -f "$src" ]]; then
    install -m 0755 "$src" /usr/local/sbin/nas-optimize-qdrant-indexes
    log "installed Qdrant optimizer: /usr/local/sbin/nas-optimize-qdrant-indexes"
  fi

  src="$BUNDLE_ROOT/scripts/compare-index-disk-usage.sh"
  if [[ -f "$src" ]]; then
    install -m 0755 "$src" /usr/local/sbin/nas-compare-index-disk-usage
    log "installed index usage comparator: /usr/local/sbin/nas-compare-index-disk-usage"
  fi

  src="$BUNDLE_ROOT/scripts/run-index-maintenance.sh"
  if [[ -f "$src" ]]; then
    install -m 0755 "$src" /usr/local/sbin/nas-run-index-maintenance
    log "installed index maintenance runner: /usr/local/sbin/nas-run-index-maintenance"
  fi

  cat > /etc/systemd/system/nas-index-maintenance.service <<'EOF'
[Unit]
Description=NAS index maintenance
After=nas-mm-docker.service qdrant.service
Wants=nas-mm-docker.service qdrant.service

[Service]
Type=oneshot
EnvironmentFile=-/etc/nas/nas.env
ExecStart=/usr/local/sbin/nas-run-index-maintenance
EOF

  cat > /etc/systemd/system/nas-index-maintenance.timer <<'EOF'
[Unit]
Description=Run NAS index maintenance daily

[Timer]
OnCalendar=*-*-* 03:35:00
RandomizedDelaySec=45m
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

install_system_snapshot_tools() {
  local src="$BUNDLE_ROOT/scripts/nas-system-snapshot.sh"
  if [[ ! -f "$src" ]]; then
    warn "missing system snapshot sampler: $src"
    return 0
  fi

  install -m 0755 "$src" /usr/local/sbin/nas-system-snapshot
  log "installed system snapshot sampler: /usr/local/sbin/nas-system-snapshot"

  cat > /etc/systemd/system/nas-system-snapshot.service <<'EOF'
[Unit]
Description=NAS system diagnostic snapshot
After=network-online.target docker.service

[Service]
Type=oneshot
EnvironmentFile=-/etc/nas/nas.env
ExecStart=/usr/local/sbin/nas-system-snapshot
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
EOF

  cat > /etc/systemd/system/nas-system-snapshot.timer <<'EOF'
[Unit]
Description=Sample NAS system diagnostics every 5 minutes

[Timer]
OnBootSec=5m
OnUnitActiveSec=5m
AccuracySec=30s
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

install_storage_maintenance_tools() {
  local src="$BUNDLE_ROOT/scripts/nas-storage-maintenance.sh"
  if [[ ! -f "$src" ]]; then
    warn "missing storage maintenance runner: $src"
    return 0
  fi

  install -m 0755 "$src" /usr/local/sbin/nas-storage-maintenance
  log "installed storage maintenance runner: /usr/local/sbin/nas-storage-maintenance"

  cat > /etc/systemd/system/nas-storage-maintenance.service <<'EOF'
[Unit]
Description=NAS SeaweedFS and ZFS storage maintenance
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
EnvironmentFile=-/etc/nas/nas.env
ExecStart=/usr/local/sbin/nas-storage-maintenance run
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
EOF

  cat > /etc/systemd/system/nas-storage-maintenance.timer <<'EOF'
[Unit]
Description=Run NAS storage maintenance weekly

[Timer]
OnCalendar=Sun *-*-* 04:20:00
RandomizedDelaySec=2h
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

wrap_systemd_execstart_for_error_logs() {
  local unit="$1"
  local module="$2"
  [[ -f "$unit" ]] || return 0
  if grep -q '/usr/local/bin/nas-error-log-wrapper' "$unit"; then
    return 0
  fi
  local tmp
  tmp="$(mktemp)"
  awk -v module="$module" '
    /^ExecStart=/ {
      cmd = substr($0, length("ExecStart=") + 1)
      print "ExecStart=/usr/local/bin/nas-error-log-wrapper --module " module " -- " cmd
      next
    }
    { print }
  ' "$unit" > "$tmp"
  install -m 0644 "$tmp" "$unit"
  rm -f "$tmp"
}

arch_to_go() {
  case "$1" in
    x86_64|amd64) echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) echo "$1" ;;
  esac
}

ensure_cmd() {
  command -v "$1" >/dev/null 2>&1 || { echo "missing command: $1" >&2; exit 1; }
}

must_exist() {
  local path="$1"
  [[ -e "$path" ]] || { echo "required path not found: $path" >&2; exit 1; }
}

setup_apt_mirror_cn() {
  local codename id
  if [[ "$SOURCE_PROFILE" != "cn" ]]; then
    log "source profile=$SOURCE_PROFILE: keep system apt sources"
    return 0
  fi
  codename="$(. /etc/os-release && echo "${VERSION_CODENAME:-}")"
  id="$(. /etc/os-release && echo "${ID:-}")"
  if [[ -z "$codename" ]]; then
    warn "cannot detect VERSION_CODENAME, skip apt mirror setup"
    return 0
  fi

  if [[ -f /etc/apt/sources.list ]]; then
    cp /etc/apt/sources.list "/etc/apt/sources.list.bak.$(date +%s)"
  fi

  case "$id" in
    ubuntu)
      cat > /etc/apt/sources.list <<EOF
deb ${UBUNTU_APT_MIRROR}/ $codename main restricted universe multiverse
deb ${UBUNTU_APT_MIRROR}/ $codename-updates main restricted universe multiverse
deb ${UBUNTU_APT_MIRROR}/ $codename-backports main restricted universe multiverse
deb ${UBUNTU_APT_MIRROR}/ $codename-security main restricted universe multiverse
EOF
      ;;
    debian)
      # Debian codenames (e.g. trixie) live under debian/ + debian-security, not ubuntu/.
      cat > /etc/apt/sources.list <<EOF
deb ${DEBIAN_APT_MIRROR} $codename main contrib non-free non-free-firmware
deb ${DEBIAN_SECURITY_MIRROR} $codename-security main
deb ${DEBIAN_APT_MIRROR} $codename-updates main
EOF
      ;;
    *)
      warn "distro id=$id is not ubuntu/debian; skip rewriting /etc/apt/sources.list (use existing mirrors)"
      return 0
      ;;
  esac
}

setup_docker_mirror_cn() {
  if [[ "${ENABLE_DOCKER_REGISTRY_MIRRORS}" != "1" ]]; then
    log "docker registry mirrors disabled (source profile=$SOURCE_PROFILE)"
    return 0
  fi
  local mirror json_items=""
  mkdir -p /etc/docker
  for mirror in ${DOCKER_REGISTRY_MIRRORS}; do
    if [[ -n "$json_items" ]]; then
      json_items+=","
    fi
    json_items+="
    \"${mirror}\""
  done
  cat > /etc/docker/daemon.json <<EOF
{
  "log-driver": "local",
  "log-opts": {
    "max-size": "20m",
    "max-file": "5"
  },
  "registry-mirrors": [${json_items}
  ]
}
EOF
}

setup_npm_mirror_cn() {
  npm config set registry "$NPM_REGISTRY" --global
}

install_base_dependencies() {
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  # python3: required by ai-system/scripts/ai-module-common.sh (compose ps JSON checks; optional remote-config JSON)
  # systemd-sysv (or systemd): required for systemd units/timers.
  # ffmpeg: required by playback-control-module and some MM flows
  apt-get install -y curl wget ca-certificates gnupg lsb-release jq tar xz-utils unzip avahi-daemon avahi-utils build-essential apt-transport-https python3 ffmpeg systemd-sysv || apt-get install -y curl wget ca-certificates gnupg lsb-release jq tar xz-utils unzip avahi-daemon avahi-utils build-essential apt-transport-https python3 ffmpeg systemd

  # Kernel headers are needed for some drivers/filesystems (e.g. ZFS DKMS or vendor drivers).
  # On minimal Debian images, headers package may not exist for the running kernel; do not fail install.
  apt-get install -y "linux-headers-$(uname -r)" || warn "linux headers not installed for $(uname -r); continue"
}

install_zfs_optional() {
  # ZFS is kernel-module dependent. On custom kernels (or unsupported distros),
  # zfsutils may install but zfs module/service can still fail at boot.
  if ! apt-get install -y zfsutils-linux; then
    warn "zfsutils-linux install failed, continue without ZFS"
    return 0
  fi

  if modprobe zfs >/dev/null 2>&1; then
    log "zfs kernel module loaded"
    return 0
  fi

  warn "zfs kernel module not available on this kernel, continue without ZFS"
  # Avoid repeated boot-time noise when module is unavailable.
  systemctl disable zfs-load-module.service zfs-import-cache.service zfs-mount.service zfs-share.service >/dev/null 2>&1 || true
  systemctl mask zfs-load-module.service zfs-import-cache.service zfs-mount.service zfs-share.service >/dev/null 2>&1 || true
}

# Nginx: static site on port 81 -> /var/www/html. Separate site file (not default); default site disabled.
# Idempotent: apt install, rewrite site file, symlink -sf, rm -f default enable symlink only.
install_nginx_static_81() {
  log "installing nginx (port 81 -> /var/www/html)"
  export DEBIAN_FRONTEND=noninteractive
  apt-get install -y nginx

  mkdir -p /var/www/html
  chmod 0755 /var/www/html 2>/dev/null || true

  local avail="/etc/nginx/sites-available/nas-static-81.conf"
  local en="/etc/nginx/sites-enabled/nas-static-81.conf"
  local def_en="/etc/nginx/sites-enabled/default"

  rm -f "$def_en"

  cat > "$avail" <<'EOF'
server {
    listen 81 default_server;
    listen [::]:81 default_server;
    root /var/www/html;
    index index.html index.htm;
    server_name _;

    location /api/ {
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_pass http://127.0.0.1:8080;
    }

    location = /index.html {
        add_header Cache-Control "no-store, no-cache, must-revalidate, proxy-revalidate" always;
        add_header Pragma "no-cache" always;
        add_header Expires "0" always;
    }

    location = /sw.js {
        add_header Cache-Control "no-store, no-cache, must-revalidate, proxy-revalidate" always;
        add_header Pragma "no-cache" always;
        add_header Expires "0" always;
    }

    location = /manifest.webmanifest {
        add_header Cache-Control "no-cache" always;
    }

    location /assets/ {
        add_header Cache-Control "public, max-age=31536000, immutable" always;
        try_files $uri =404;
    }

    location / {
        add_header Cache-Control "no-store, no-cache, must-revalidate, proxy-revalidate" always;
        try_files $uri $uri/ /index.html;
    }
}
EOF

  ln -sf "$avail" "$en"

  nginx -t
  systemctl enable nginx.service
  systemctl restart nginx.service
}

install_node_latest() {
  if command -v node >/dev/null 2>&1; then
    log "node already installed: $(node -v)"
    return 0
  fi
  wget -qO- https://deb.nodesource.com/setup_current.x | bash -
  apt-get install -y nodejs
}

ensure_pm2() {
  if command -v pm2 >/dev/null 2>&1; then
    log "pm2 already installed: $(pm2 -v 2>/dev/null || echo ok)"
    return 0
  fi

  ensure_cmd npm
  log "pm2 not found; installing via npm+n (n lts) then pm2"

  # As requested:
  #   npm install n
  #   n lts
  #   npm install pm2
  #
  # Use global installs so pm2 is available system-wide.
  npm install -g n --registry "$NPM_REGISTRY" --no-audit --no-fund || npm install -g n --no-audit --no-fund
  /usr/local/bin/n lts || n lts

  # Ensure new node/npm (from n) is found in current shell.
  hash -r 2>/dev/null || true

  npm install -g pm2 --registry "$NPM_REGISTRY" --no-audit --no-fund || npm install -g pm2 --no-audit --no-fund

  if ! command -v pm2 >/dev/null 2>&1; then
    warn "pm2 install finished but command still not found; you may need to relogin or ensure /usr/local/bin is in PATH"
    return 0
  fi
  log "pm2 installed: $(pm2 -v 2>/dev/null || echo ok)"
}

ensure_pm2_startup_for_root() {
  # install.sh is expected to run as root. Persist PM2 process list across reboots.
  if ! command -v pm2 >/dev/null 2>&1; then
    warn "pm2 not found; skip pm2 startup registration"
    return 0
  fi

  pm2 startup systemd -u root --hp /root >/dev/null 2>&1 || warn "pm2 startup registration failed"
}

extract_optional_package_bin() {
  local package_name="$1"
  local tar_file="$2"
  local target_bin_name="$3"
  local pattern="$4"
  if [[ ! -f "$tar_file" ]]; then
    warn "skip $package_name (archive not found)"
    return 0
  fi
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  tar -xf "$tar_file" -C "$tmp_dir"
  local src
  src="$(tar -tf "$tar_file" | awk -v p="$pattern" -F/ '$NF==p {print; exit 0}')"
  if [[ -n "$src" ]]; then
    tar -xf "$tar_file" -C "$tmp_dir" "$src"
    src="$tmp_dir/$src"
  fi
  if [[ -z "$src" ]]; then
    warn "cannot find binary '$pattern' inside $package_name"
    rm -rf "$tmp_dir"
    return 0
  fi
  install -m 0755 "$src" "/usr/local/bin/$target_bin_name"
  rm -rf "$tmp_dir"
}

install_docker() {
  local codename arch keyring docker_mirror id
  codename="$(. /etc/os-release && echo "${VERSION_CODENAME:-}")"
  id="$(. /etc/os-release && echo "${ID:-}")"
  arch="$(dpkg --print-architecture)"
  keyring="/etc/apt/keyrings/docker.asc"
  docker_mirror="${DOCKER_APT_MIRROR:-}"
  if [[ -z "$docker_mirror" ]]; then
    case "$id" in
      debian) docker_mirror="$DOCKER_APT_MIRROR_DEBIAN" ;;
      ubuntu) docker_mirror="$DOCKER_APT_MIRROR_UBUNTU" ;;
      *) docker_mirror="$DOCKER_APT_MIRROR_UBUNTU" ;;
    esac
  fi
  if [[ -z "$codename" ]]; then
    warn "cannot detect VERSION_CODENAME, fallback to distro docker.io"
    apt-get install -y docker.io docker-compose-plugin || apt-get install -y docker.io
    systemctl enable docker.service 2>/dev/null || true
    return 0
  fi
  mkdir -p /etc/apt/keyrings

  log "install docker from apt repo ($docker_mirror)"
  wget -qO "$keyring" "${docker_mirror}/gpg"
  chmod a+r "$keyring"
  cat > /etc/apt/sources.list.d/docker.list <<EOF
deb [arch=${arch} signed-by=${keyring}] ${docker_mirror} ${codename} stable
EOF

  if apt-get update && apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin; then
    systemctl enable docker.service 2>/dev/null || true
    return 0
  fi

  warn "docker-ce install failed, fallback to distro docker.io"
  rm -f /etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker.io docker-compose-plugin || apt-get install -y docker.io
  systemctl enable docker.service 2>/dev/null || true
}

ensure_docker_if_missing() {
  # Some modules (AI runtime / app-center docker apps) require docker at runtime.
  # Install docker proactively when missing to reduce "first use" failures.
  if command -v docker >/dev/null 2>&1; then
    log "docker already installed: $(docker --version 2>/dev/null || echo ok)"
    # Ensure daemon uses CN registry mirrors (best-effort).
    setup_docker_mirror_cn || true
    return 0
  fi

  case "${INSTALL_DOCKER_IF_MISSING}" in
    0|false|no)
      warn "docker not found; INSTALL_DOCKER_IF_MISSING=${INSTALL_DOCKER_IF_MISSING} so skip docker install"
      return 0
      ;;
  esac

  log "docker not found; installing docker (best-effort)"
  install_docker || warn "docker install failed (best-effort); continue"
  # Configure registry mirrors only when docker exists.
  if command -v docker >/dev/null 2>&1; then
    setup_docker_mirror_cn || true
  fi
}

validate_bundle_layout() {
  local arch
  arch="$(arch_to_go "$(uname -m)")"
  must_exist "$APPS_DIR/nexusgen-server/dist"
  must_exist "$APPS_DIR/nexusgen-server/package.json"
  must_exist "$APPS_DIR/edge-proxy/dist"
  must_exist "$APPS_DIR/edge-proxy/package.json"
  must_exist "$BUNDLE_ROOT/scripts/nas-error-log-wrapper.py"
  # Optional: static web assets (nexusgen client) for /var/www/html
  # Do not require it to exist in every bundle.

  # ai-system binaries are shipped per-arch; we will materialize
  # bin/gateway and bin/worker during deploy_ai_module().
  must_exist "$APPS_DIR/ai-system/bin/gateway-linux-$arch"
  must_exist "$APPS_DIR/ai-system/bin/worker-linux-$arch"
  must_exist "$APPS_DIR/ai-system/config/runtime.env"
  must_exist "$APPS_DIR/ai-system/scripts/ai-module-common.sh"
  must_exist "$APPS_DIR/ai-system/scripts/start-ai-module.sh"
  must_exist "$APPS_DIR/ai-system/scripts/install-systemd.sh"
  must_exist "$APPS_DIR/ai-system/deploy/systemd/nas-ai-gateway.service"
  must_exist "$APPS_DIR/ai-system/deploy/systemd/nas-ai-worker-cpu.service"
  must_exist "$APPS_DIR/ai-system/deploy/systemd/nas-ai-worker-gpu.service"
  must_exist "$APPS_DIR/ai-system/deploy/systemd/nas-ai-stack.target"
  if install_uses_ai_docker_runtime; then
    must_exist "$APPS_DIR/ai-system/docker-compose.yml"
    must_exist "$APPS_DIR/ai-system/docker-compose.build.yml"
    must_exist "$APPS_DIR/ai-system/Dockerfile.llm-vulkan"
    must_exist "$APPS_DIR/ai-system/llama.cpp-source.tar.gz"
    if grep -q 'https://mirrors.aliyun.com/ubuntu' "$APPS_DIR/ai-system/Dockerfile.llm-vulkan"; then
      echo "[install] stale AI Dockerfile.llm-vulkan detected: hard-coded https apt mirror is not allowed" >&2
      echo "[install] rebuild the offline bundle from the current source before installing" >&2
      exit 1
    fi
    if grep -q 'git clone' "$APPS_DIR/ai-system/Dockerfile.llm-vulkan"; then
      echo "[install] stale AI Dockerfile.llm-vulkan detected: target-side git clone is not allowed" >&2
      echo "[install] rebuild the offline bundle so llama.cpp-source.tar.gz is bundled" >&2
      exit 1
    fi
    if ! grep -q 'LLAMA_BUILD_UI=OFF' "$APPS_DIR/ai-system/Dockerfile.llm-vulkan"; then
      echo "[install] invalid AI Dockerfile.llm-vulkan: embedded llama.cpp UI must be disabled" >&2
      echo "[install] rebuild the offline bundle from the current source before installing" >&2
      exit 1
    fi
    if ! grep -q 'GGML_VULKAN=ON' "$APPS_DIR/ai-system/Dockerfile.llm-vulkan"; then
      echo "[install] invalid AI Dockerfile.llm-vulkan: missing GGML_VULKAN=ON" >&2
      echo "[install] rebuild the offline bundle from the current source before installing" >&2
      exit 1
    fi
    if ! grep -q 'BUILD_SHARED_LIBS=ON' "$APPS_DIR/ai-system/Dockerfile.llm-vulkan"; then
      echo "[install] invalid AI Dockerfile.llm-vulkan: llama.cpp Vulkan runtime must build shared backend libraries" >&2
      echo "[install] rebuild the offline bundle from the current source before installing" >&2
      exit 1
    fi
    if ! grep -q 'GGML_BACKEND_DL=ON' "$APPS_DIR/ai-system/Dockerfile.llm-vulkan"; then
      echo "[install] invalid AI Dockerfile.llm-vulkan: llama.cpp Vulkan runtime must enable dynamic backend loading" >&2
      echo "[install] rebuild the offline bundle from the current source before installing" >&2
      exit 1
    fi
    if ! grep -q "name '\\*.so\\*'" "$APPS_DIR/ai-system/Dockerfile.llm-vulkan"; then
      echo "[install] invalid AI Dockerfile.llm-vulkan: missing shared library copy into runtime image" >&2
      echo "[install] rebuild the offline bundle from the current source before installing" >&2
      exit 1
    fi
    if ! grep -q 'libggml-vulkan' "$APPS_DIR/ai-system/Dockerfile.llm-vulkan"; then
      echo "[install] invalid AI Dockerfile.llm-vulkan: missing build-time Vulkan backend artifact check" >&2
      echo "[install] rebuild the offline bundle from the current source before installing" >&2
      exit 1
    fi
    if ! grep -q 'ARG APT_MIRROR=' "$APPS_DIR/ai-system/Dockerfile.llm-vulkan"; then
      echo "[install] invalid AI Dockerfile.llm-vulkan: missing ARG APT_MIRROR" >&2
      echo "[install] rebuild the offline bundle from the current source before installing" >&2
      exit 1
    fi
    must_exist "$APPS_DIR/ai-system/scripts/start-ai-runtime.sh"
    must_exist "$APPS_DIR/ai-system/scripts/ai-runtime-watchdog.sh"
    must_exist "$APPS_DIR/ai-system/deploy/systemd/nas-ai-runtime.service"
    must_exist "$APPS_DIR/ai-system/deploy/systemd/nas-ai-runtime-watchdog.service"
    must_exist "$APPS_DIR/ai-system/deploy/systemd/nas-ai-runtime-watchdog.timer"
  fi

  # nas-mm docker stack (index core + multimodal modules)
  must_exist "$APPS_DIR/nas-mm-docker/docker-compose.yml"
  must_exist "$APPS_DIR/nas-mm-docker/install-mm-docker.sh"

  must_exist "$APPS_DIR/file-gateway/bin"
  must_exist "$APPS_DIR/file-gateway/config/config.json"
  must_exist "$APPS_DIR/file-gateway/deploy/systemd/nas-file-gateway.service"
  must_exist "$APPS_DIR/playback-control/bin"
  must_exist "$APPS_DIR/playback-control/config/config.json"
  must_exist "$APPS_DIR/playback-control/deploy/systemd/nas-playback-control.service"

  must_exist "$BIN_DIR/nas-root-linux-$arch"
  must_exist "$BIN_DIR/nas-user-linux-$arch"
}

install_bundled_binaries() {
  local arch
  arch="$(arch_to_go "$(uname -m)")"

  if [[ -x "$BIN_DIR/iroh" ]]; then
    install -m 0755 "$BIN_DIR/iroh" /usr/local/bin/iroh
  else
    warn "iroh binary missing in bundle/bin/iroh"
  fi

  if [[ -x "$BIN_DIR/nas-client-agent" ]]; then
    install -m 0755 "$BIN_DIR/nas-client-agent" /usr/local/bin/nas-client-agent
  else
    warn "nas-client-agent binary missing in bundle/bin/nas-client-agent"
  fi

  if [[ -x "$BIN_DIR/nas-root-linux-$arch" ]]; then
    install -m 0755 "$BIN_DIR/nas-root-linux-$arch" /usr/local/bin/nas-root
  else
    warn "missing nas-root-linux-$arch"
  fi
  if [[ -x "$BIN_DIR/nas-user-linux-$arch" ]]; then
    install -m 0755 "$BIN_DIR/nas-user-linux-$arch" /usr/local/bin/nas-user
  else
    warn "missing nas-user-linux-$arch"
  fi

  extract_optional_package_bin "seaweedfs" "$DOWNLOADS_DIR/seaweedfs.tar.gz" "weed" "weed"
  extract_optional_package_bin "qdrant" "$DOWNLOADS_DIR/qdrant.tar.gz" "qdrant" "qdrant"
  extract_optional_package_bin "nats" "$DOWNLOADS_DIR/nats.tar.gz" "nats-server" "nats-server"
  extract_optional_package_bin "frpc" "$DOWNLOADS_DIR/frpc.tar.gz" "frpc" "frpc"

  # Install all extra Linux binaries shipped in bundle/bin into /usr/local/bin.
  # Skip files we already handled above and obvious non-target artifacts.
  local f bn
  shopt -s nullglob
  for f in "$BIN_DIR"/*; do
    [[ -f "$f" ]] || continue
    [[ -x "$f" ]] || continue
    bn="$(basename "$f")"

    case "$bn" in
      iroh|nas-client-agent|"nas-root-linux-$arch"|"nas-user-linux-$arch")
        continue
        ;;
      *.exe|*-windows-*|*-darwin-*)
        continue
        ;;
      *-linux-*)
        [[ "$bn" == *"-linux-$arch" ]] || continue
        ;;
    esac

    install -m 0755 "$f" "/usr/local/bin/$bn"
  done
  shopt -u nullglob
}

install_nas_index_system_wrapper() {
  local arch
  arch="$(arch_to_go "$(uname -m)")"

  # 创建 nas-index-system 启动器脚本（符号链接到 apps 目录的 manage.sh）
  local index_app_root="${APP_ROOT}/nas-index-system"
  local wrapper_script="/usr/local/bin/nas-index-system"

  if [[ -f "$index_app_root/scripts/manage.sh" ]]; then
    cat > "$wrapper_script" <<EOF
#!/usr/bin/env bash
# Wrapper for nas-index-system service
exec "$index_app_root/scripts/manage.sh" "\$@"
EOF
    chmod +x "$wrapper_script"
    log "installed nas-index-system wrapper script at $wrapper_script"
  else
    warn "nas-index-system manage.sh not found, skipping wrapper install"
  fi
}

install_etc_configs() {
  if [[ ! -d "$ETC_CONFIG_DIR" ]]; then
    warn "etc_config dir not found in bundle, skip copying /etc configs"
    return 0
  fi

  log "installing etc_config into /etc"
  # Copy bundle/etc_config/<subdir>/* -> /etc/<subdir>/*
  # Keep it simple: overwrite files with same names.
  shopt -s nullglob
  local d base
  for d in "$ETC_CONFIG_DIR"/*; do
    [[ -d "$d" ]] || continue
    base="$(basename "$d")"
    mkdir -p "/etc/$base"
    cp -R "$d/"* "/etc/$base/" 2>/dev/null || true
  done
  shopt -u nullglob
}

install_python_deps_for_nas_index_system() {
  log "installing Python dependencies for nas-index-system workers"
  local index_app_root="$INDEX_APP_ROOT"
  local venv_dir="$index_app_root/venv"
  local requirements_file="$index_app_root/python/requirements.txt"

  if [[ ! -f "$requirements_file" ]]; then
    warn "nas-index-system requirements.txt not found, skip Python deps install"
    return 0
  fi

  ensure_cmd python3

  log "creating Python virtualenv for nas-index-system at $venv_dir"
  if ! python3 -m venv "$venv_dir" 2>/dev/null; then
    warn "venv creation failed, attempting to install python3-venv package"
    if command -v apt-get >/dev/null 2>&1; then
      apt-get update && apt-get install -y python3-venv || warn "failed to install python3-venv via apt-get"
    fi
    # Retry venv creation after installing python3-venv
    python3 -m venv "$venv_dir" || {
      warn "venv creation still failing, trying --without-pip"
      python3 -m venv --without-pip "$venv_dir" || true
    }
  fi

  local pip_cmd=""
  if [[ -x "$venv_dir/bin/pip" ]]; then
    pip_cmd="$venv_dir/bin/pip"
  elif [[ -x "$venv_dir/bin/pip3" ]]; then
    pip_cmd="$venv_dir/bin/pip3"
  else
    # Try to bootstrap pip using ensurepip module
    warn "pip not found in venv, bootstrapping with ensurepip"
    "$venv_dir/bin/python3" -m ensurepip --default-pip || true
    if [[ -x "$venv_dir/bin/pip" ]]; then
      pip_cmd="$venv_dir/bin/pip"
    elif [[ -x "$venv_dir/bin/pip3" ]]; then
      pip_cmd="$venv_dir/bin/pip3"
    else
      # Last resort: download get-pip.py
      warn "ensurepip failed, downloading get-pip.py via wget"
      if command -v wget >/dev/null 2>&1; then
        wget -qO "${TMPDIR:-/tmp}/get-pip.py" https://bootstrap.pypa.io/get-pip.py
      else
        warn "wget not available, cannot bootstrap pip"
      fi
      if [[ -f "${TMPDIR:-/tmp}/get-pip.py" ]]; then
        "$venv_dir/bin/python3" "${TMPDIR:-/tmp}/get-pip.py" || warn "get-pip.py bootstrap failed"
        rm -f "${TMPDIR:-/tmp}/get-pip.py"
      fi
      if [[ -x "$venv_dir/bin/pip" ]]; then
        pip_cmd="$venv_dir/bin/pip"
      elif [[ -x "$venv_dir/bin/pip3" ]]; then
        pip_cmd="$venv_dir/bin/pip3"
      else
        echo "Failed to set up pip in virtualenv, cannot install Python dependencies" >&2
        return 1
      fi
    fi
  fi

  log "installing Python dependencies using $pip_cmd"
  TMPDIR="${TMPDIR:-${INSTALLER_TMPDIR}}" \
    PIP_CACHE_DIR="${PIP_CACHE_DIR:-${INSTALLER_PIP_CACHE_DIR}}" \
    PIP_INDEX_URL="${PIP_INDEX_URL}" \
    PIP_TRUSTED_HOST="${PIP_TRUSTED_HOST}" \
    PIP_DEFAULT_TIMEOUT="${INSTALLER_PIP_TIMEOUT_S}" \
    "$pip_cmd" install --retries "${INSTALLER_PIP_RETRIES}" --timeout "${INSTALLER_PIP_TIMEOUT_S}" -r "$requirements_file" || warn "pip install failed for nas-index-system"

  log "nas-index-system Python dependencies installed"
}

install_mm_detector_deps_for_nas_index_system() {
  log "installing multimodal detector dependencies for nas-index-system"
  local index_app_root="$INDEX_APP_ROOT"
  local venv_dir="$index_app_root/venv"
  local pip_cmd=""
  local py_cmd=""
  local model_dir="$index_app_root/models"
  local yolo_model="$model_dir/yolo11n.pt"
  local face_model="$model_dir/haarcascade_frontalface_default.xml"

  apt-get install -y libgl1 libglib2.0-0 ffmpeg pkg-config python3-dev || warn "install system multimedia deps failed"

  if [[ -x "$venv_dir/bin/pip" ]]; then
    pip_cmd="$venv_dir/bin/pip"
  elif [[ -x "$venv_dir/bin/pip3" ]]; then
    pip_cmd="$venv_dir/bin/pip3"
  else
    warn "pip missing in nas-index-system venv, skip MM python deps"
    return 0
  fi
  if [[ -x "$venv_dir/bin/python3" ]]; then
    py_cmd="$venv_dir/bin/python3"
  elif [[ -x "$venv_dir/bin/python" ]]; then
    py_cmd="$venv_dir/bin/python"
  else
    warn "python missing in nas-index-system venv, skip MM python deps"
    return 0
  fi

  # Official CPU-only mode (requested): install torch/torchvision from torch CPU index first.
  if [[ "${MM_SKIP_TORCH_PREINSTALL:-0}" != "1" ]]; then
    # shellcheck disable=SC2206
    local mm_torch_packages=( ${MM_TORCH_PACKAGES} )
    TMPDIR="${TMPDIR:-${INSTALLER_TMPDIR}}" \
      PIP_CACHE_DIR="${PIP_CACHE_DIR:-${INSTALLER_PIP_CACHE_DIR}}" \
      PIP_DEFAULT_TIMEOUT="${INSTALLER_PIP_TIMEOUT_S}" \
      "$pip_cmd" install --retries "${INSTALLER_PIP_RETRIES}" --timeout "${INSTALLER_PIP_TIMEOUT_S}" \
        --index-url "${MM_TORCH_INDEX_URL}" \
        "${mm_torch_packages[@]}" || warn "cpu torch preinstall failed (MM_TORCH_PACKAGES=${MM_TORCH_PACKAGES})"
  fi

  # Then install YOLO stack from PyPI mirror.
  TMPDIR="${TMPDIR:-${INSTALLER_TMPDIR}}" \
    PIP_CACHE_DIR="${PIP_CACHE_DIR:-${INSTALLER_PIP_CACHE_DIR}}" \
    PIP_INDEX_URL="${PIP_INDEX_URL}" \
    PIP_TRUSTED_HOST="${PIP_TRUSTED_HOST}" \
    PIP_DEFAULT_TIMEOUT="${INSTALLER_PIP_TIMEOUT_S}" \
    "$pip_cmd" install --retries "${INSTALLER_PIP_RETRIES}" --timeout "${INSTALLER_PIP_TIMEOUT_S}" \
      --prefer-binary \
      --only-binary=:all: \
      ultralytics opencv-python-headless || warn "install ultralytics/opencv failed"

  mkdir -p "$model_dir"

  # Prefer bundled model artifacts, fallback to network auto-download.
  if [[ -f "$DOWNLOADS_DIR/mm-yolo11n.pt" ]]; then
    cp -f "$DOWNLOADS_DIR/mm-yolo11n.pt" "$yolo_model"
  elif [[ -n "${MM_YOLO_WEIGHTS_URL:-}" ]]; then
    wget -qO "$yolo_model" "$MM_YOLO_WEIGHTS_URL" || warn "download yolo model failed: $MM_YOLO_WEIGHTS_URL"
  else
    warn "MM_YOLO_WEIGHTS_URL empty; yolo model not downloaded"
  fi
  sha256_verify_optional "$yolo_model" "${MM_YOLO_WEIGHTS_SHA256:-}" || true

  if [[ -f "$DOWNLOADS_DIR/mm-face-cascade.xml" ]]; then
    cp -f "$DOWNLOADS_DIR/mm-face-cascade.xml" "$face_model"
  elif [[ -n "${MM_FACE_CASCADE_URL:-}" ]]; then
    wget -qO "$face_model" "$MM_FACE_CASCADE_URL" || warn "download face cascade failed: $MM_FACE_CASCADE_URL"
  else
    warn "MM_FACE_CASCADE_URL empty; face cascade not downloaded"
  fi
  sha256_verify_optional "$face_model" "${MM_FACE_CASCADE_SHA256:-}" || true

  # Warm up YOLO weights cache best-effort to avoid first-request latency spikes.
  if [[ -f "$yolo_model" ]]; then
    "$py_cmd" - <<PY || true
from ultralytics import YOLO
YOLO(r"$yolo_model")
print("yolo model ready")
PY
  fi

  log "multimodal detector dependencies installed (best-effort)"
}

install_bundled_ai_model_artifacts() {
  if ! install_uses_ai_docker_runtime; then
    log "dev profile: skip bundled local AI model artifacts"
    return 0
  fi

  if [[ -f "$AI_APP_ROOT/config/runtime.env" ]]; then
    # shellcheck source=/dev/null
    source "$AI_APP_ROOT/config/runtime.env"
  fi

  local host_mount_root="${NAS_WEED_MOUNT_HOST:-/opt/nas}"
  local models_rel="${NAS_AI_MODELS_REL:-system/nas-ai/models}"
  local models_host_dir="${NAS_AI_MODEL_ROOT_HOST:-${host_mount_root}/${models_rel}}"
  local face_zip="$DOWNLOADS_DIR/insightface-buffalo_l.zip"
  local face_root="$models_host_dir/private/face-main/insightface"
  local face_models_dir="$face_root/models"
  local face_model_dir="$face_models_dir/buffalo_l"

  if [[ ! -f "$face_zip" ]]; then
    warn "InsightFace buffalo_l bundle missing; face-model-service may try GitHub on first use: $face_zip"
    return 0
  fi

  if ! sha256_verify_optional "$face_zip" "${INSIGHTFACE_BUFFALO_L_SHA256:-}"; then
    warn "skip InsightFace buffalo_l install due to checksum mismatch"
    return 0
  fi

  mkdir -p "$face_models_dir"
  if [[ -d "$face_model_dir" ]] && find "$face_model_dir" -maxdepth 1 -type f -name '*.onnx' -print -quit | grep -q .; then
    log "InsightFace buffalo_l already installed: $face_model_dir"
    return 0
  fi

  if ! command -v unzip >/dev/null 2>&1; then
    warn "unzip missing; cannot expand $face_zip"
    return 0
  fi

  log "installing InsightFace buffalo_l model to $face_model_dir"
  local staging tmp_dir source_dir first_onnx
  staging="$(mktemp -d "$face_models_dir/.buffalo_l.unpack.XXXXXX")"
  tmp_dir="${face_model_dir}.tmp.$$"
  rm -rf "$tmp_dir"

  if ! unzip -q "$face_zip" -d "$staging"; then
    warn "failed to unzip InsightFace buffalo_l archive: $face_zip"
    rm -rf "$staging" "$tmp_dir"
    return 0
  fi

  source_dir="$staging/buffalo_l"
  if [[ ! -d "$source_dir" ]]; then
    first_onnx="$(find "$staging" -type f -name '*.onnx' -print -quit || true)"
    if [[ -n "$first_onnx" ]]; then
      source_dir="$(dirname "$first_onnx")"
    fi
  fi
  if [[ ! -d "$source_dir" ]]; then
    warn "InsightFace archive has no buffalo_l model directory: $face_zip"
    rm -rf "$staging" "$tmp_dir"
    return 0
  fi

  mkdir -p "$tmp_dir"
  cp -R "$source_dir/." "$tmp_dir/"
  if ! find "$tmp_dir" -maxdepth 1 -type f -name '*.onnx' -print -quit | grep -q .; then
    warn "InsightFace archive unpacked but no ONNX files found: $face_zip"
    rm -rf "$staging" "$tmp_dir"
    return 0
  fi

  rm -rf "$face_model_dir"
  mv "$tmp_dir" "$face_model_dir"
  rm -rf "$staging"
  chmod -R a+rX "$face_root" 2>/dev/null || true
  log "InsightFace buffalo_l model installed"
}

cleanup_legacy_storaged_test_units() {
  if ! command -v systemctl >/dev/null 2>&1; then
    return 0
  fi
  systemctl disable --now \
    seaweedfs-test.target \
    seaweedfs-test-server.service \
    seaweedfs-test-mount.service >/dev/null 2>&1 || true
  rm -f \
    /etc/systemd/system/seaweedfs-test.target \
    /etc/systemd/system/seaweedfs-test-server.service \
    /etc/systemd/system/seaweedfs-test-mount.service
}

deploy_node_apps() {
  stop_pm2_node_apps_best_effort() {
    if command -v pm2 >/dev/null 2>&1; then
      pm2 delete nexusgen >/dev/null 2>&1 || true
      pm2 delete nexusgen-server >/dev/null 2>&1 || true
      pm2 delete nas-backend >/dev/null 2>&1 || true
      pm2 delete nexusgen-edge-proxy >/dev/null 2>&1 || true
    fi
  }

  install_node_deps_for_app() {
    local app_root="$1"
    local app_dist="$app_root/dist"
    if [[ -f "$app_dist/package-lock.json" ]]; then
      (cd "$app_dist" && npm ci --omit=dev --registry "$NPM_REGISTRY")
    elif [[ -f "$app_root/package-lock.json" ]]; then
      cp "$app_root/package-lock.json" "$app_dist/package-lock.json"
      (cd "$app_dist" && npm ci --omit=dev --registry "$NPM_REGISTRY")
    else
      (cd "$app_dist" && npm install --omit=dev --registry "$NPM_REGISTRY")
    fi
  }

  verify_node_app_runtime() {
    local name="$1"
    local app_dist="$2"
    local env_file="$app_dist/.env.runtime"
    local log_file
    log_file="$(mktemp)"

    (cd "$app_dist" && node --check index.js) || {
      warn "$name node syntax check failed"
      return 1
    }
    while IFS= read -r js_file; do
      (cd "$app_dist" && node --check "$js_file") || {
        warn "$name node syntax check failed: $app_dist/$js_file"
        return 1
      }
    done < <(cd "$app_dist" && find . -path './node_modules' -prune -o -type f -name '*.js' -print)

    if command -v timeout >/dev/null 2>&1; then
      set +e
      (
        cd "$app_dist" || exit 1
        set -a
        [[ -f "$env_file" ]] && . "$env_file"
        set +a
        entry="index.js"
        [[ -f runtime-bootstrap.cjs ]] && entry="runtime-bootstrap.cjs"
        timeout 8s node --trace-uncaught --trace-warnings --enable-source-maps "$entry"
      ) >"$log_file" 2>&1
      local rc=$?
      set -e
      if [[ "$rc" -ne 0 && "$rc" -ne 124 ]]; then
        if grep -E "Unexpected token 'import'|Cannot find module|ERR_MODULE|SyntaxError" "$log_file" >/dev/null 2>&1; then
          cat "$log_file" >&2
          rm -f "$log_file"
          return 1
        fi
        warn "$name smoke run exited non-zero (likely dependency service not ready); first lines:"
        sed -n '1,40p' "$log_file" >&2 || true
      fi
    fi
    rm -f "$log_file"
  }

  # During upgrades, the old Node process may still have its cwd under APP_ROOT.
  # If we delete that directory while the process is running, later calls to
  # process.cwd() can throw uv_cwd ENOENT. Stop services before replacing files.
  if command -v systemctl >/dev/null 2>&1; then
    systemctl stop edge-proxy.service nexusgen-server.service >/dev/null 2>&1 || true
  fi
  stop_pm2_node_apps_best_effort

  mkdir -p "$APP_ROOT"
  rm -rf "$APP_ROOT/nexusgen-server" "$APP_ROOT/edge-proxy"
  mkdir -p "$APP_ROOT/nexusgen-server" "$APP_ROOT/edge-proxy"

  # Deploy runtime-only files under dist to avoid carrying build-time extras.
  cp -R "$APPS_DIR/nexusgen-server/dist" "$APP_ROOT/nexusgen-server/"
  cp -R "$APPS_DIR/edge-proxy/dist" "$APP_ROOT/edge-proxy/"
  if [[ ! -f "$APP_ROOT/nexusgen-server/dist/package.json" ]]; then
    cp "$APPS_DIR/nexusgen-server/package.json" "$APP_ROOT/nexusgen-server/dist/package.json"
  fi
  if [[ ! -f "$APP_ROOT/edge-proxy/dist/package.json" ]]; then
    cp "$APPS_DIR/edge-proxy/package.json" "$APP_ROOT/edge-proxy/dist/package.json"
  fi
  if [[ -f "$APPS_DIR/nexusgen-server/runtime-bootstrap.cjs" ]]; then
    cp "$APPS_DIR/nexusgen-server/runtime-bootstrap.cjs" "$APP_ROOT/nexusgen-server/dist/runtime-bootstrap.cjs"
  fi
  if [[ -f "$APPS_DIR/edge-proxy/runtime-bootstrap.cjs" ]]; then
    cp "$APPS_DIR/edge-proxy/runtime-bootstrap.cjs" "$APP_ROOT/edge-proxy/dist/runtime-bootstrap.cjs"
  fi
  node -e 'for (const f of process.argv.slice(1)) { const fs=require("fs"); const p=JSON.parse(fs.readFileSync(f,"utf8")); p.main="index.js"; p.type="commonjs"; p.scripts={start:"node index.js"}; fs.writeFileSync(f, JSON.stringify(p,null,2)+"\n"); }' \
    "$APP_ROOT/nexusgen-server/dist/package.json" \
    "$APP_ROOT/edge-proxy/dist/package.json"
  [[ -f "$APPS_DIR/nexusgen-server/package-lock.json" ]] && cp "$APPS_DIR/nexusgen-server/package-lock.json" "$APP_ROOT/nexusgen-server/dist/package-lock.json"
  [[ -f "$APPS_DIR/edge-proxy/package-lock.json" ]] && cp "$APPS_DIR/edge-proxy/package-lock.json" "$APP_ROOT/edge-proxy/dist/package-lock.json"

  cat > "$APP_ROOT/nexusgen-server/dist/.env.runtime" <<'EOF'
NODE_ENV=production
PORT=3000
TMPDIR=/var/tmp
TMP=/var/tmp
TEMP=/var/tmp
NAS_SERVICE_REGISTRY_SOCKET=/var/run/nas/service-registry.sock
EOF

  cat > "$APP_ROOT/edge-proxy/dist/.env.runtime" <<'EOF'
NODE_ENV=production
PORT=80
USER_ID_HEADER=x-nas-user-id
SERVICE_HEADER=x-nas-service
DEVICE_ID_HEADER=x-nas-device-id
SERVICE_PORT_HEADER=x-nas-service-port
HOST_SPLIT_ENABLED=true
BASE_DOMAIN=
NAS_SERVICE_REGISTRY_SOCKET=/var/run/nas/service-registry.sock
ROUTE_CACHE_MS=1500
UPSTREAM_TIMEOUT_MS=60000
NAS_EDGE_PROXY_CONFIG_D=/var/lib/nas/edge-proxy.d
NAS_EDGE_PROXY_CONFIG_D_SCAN_MS=10000
EOF

  # Keep edge-proxy config available for dist runtime.
  if [[ -d "$APPS_DIR/edge-proxy/config" ]]; then
    cp -R "$APPS_DIR/edge-proxy/config" "$APP_ROOT/edge-proxy/"
    mkdir -p "$APP_ROOT/edge-proxy/dist/config"
    cp -R "$APPS_DIR/edge-proxy/config/." "$APP_ROOT/edge-proxy/dist/config/"
  fi

  install_node_deps_for_app "$APP_ROOT/nexusgen-server"
  install_node_deps_for_app "$APP_ROOT/edge-proxy"
  verify_node_app_runtime "nexusgen-server" "$APP_ROOT/nexusgen-server/dist"
  verify_node_app_runtime "edge-proxy" "$APP_ROOT/edge-proxy/dist"
}

deploy_nexusgen_client_web() {
  # Deploy static web client assets (if shipped) to nginx default docroot.
  # Bundle layout: apps/nexusgen-client/dist-local/*
  local src="$APPS_DIR/nexusgen-client/dist-local"
  local dst="${WEB_ROOT:-/var/www/html}"

  if [[ ! -d "$src" ]]; then
    warn "nexusgen client web assets not found in bundle, skip: $src"
    return 0
  fi

  log "deploying nexusgen client web assets to $dst"
  mkdir -p "$dst"

  # Copy new files first and keep old hashed assets briefly. Safari can keep an
  # older app shell after an upgrade; deleting old chunks immediately can turn
  # that shell into a blank page.
  if command -v rsync >/dev/null 2>&1; then
    rsync -a "$src/" "$dst/"
  else
    cp -R "$src/." "$dst/"
  fi
  find "$dst/assets" -type f -mtime +14 -delete 2>/dev/null || true

  chmod -R a+rX "$dst" 2>/dev/null || true
}

cleanup_legacy_docker_containers() {
  if command -v systemctl >/dev/null 2>&1; then
    systemctl disable --now nas-easyocr-http.service easyocr-http.service nas-easyocr.service >/dev/null 2>&1 || true
    while IFS= read -r unit_file; do
      local unit_name
      unit_name="$(basename "$unit_file")"
      systemctl disable --now "$unit_name" >/dev/null 2>&1 || true
      rm -f "$unit_file" 2>/dev/null || true
    done < <(grep -RIlE 'nas-easyocr-http|easyocr' /etc/systemd/system /lib/systemd/system 2>/dev/null || true)
    rm -f /etc/systemd/system/nas-easyocr-http.service /etc/systemd/system/easyocr-http.service /etc/systemd/system/nas-easyocr.service 2>/dev/null || true
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi

  while IFS= read -r cron_file; do
    sed -i '/nas-easyocr-http/d;/easyocr/d' "$cron_file" 2>/dev/null || true
  done < <(find /etc/cron.d /etc/cron.daily /etc/cron.hourly /etc/cron.weekly /etc/cron.monthly /var/spool/cron -type f 2>/dev/null || true)

  if ! command -v docker >/dev/null 2>&1; then
    return 0
  fi

  # Historical one-off containers from older packages. They are no longer part
  # of the current compose stacks and must not be restarted by install/upgrade.
  docker update --restart=no nas-easyocr-http ai-system-llm-runtime-1 >/dev/null 2>&1 || true
  docker rm -f nas-easyocr-http ai-system-llm-runtime-1 >/dev/null 2>&1 || true

  # Also remove old compose-project containers left by previous AI runtime names.
  docker rm -f $(docker ps -aq --filter "label=com.docker.compose.project=ai-system") >/dev/null 2>&1 || true

  if docker ps -a --format '{{.Names}}' | grep -qx 'nas-easyocr-http'; then
    warn "nas-easyocr-http was recreated during cleanup; inspect follows"
    docker inspect nas-easyocr-http --format 'Name={{.Name}} Image={{.Config.Image}} Restart={{.HostConfig.RestartPolicy.Name}} Labels={{json .Config.Labels}}' >&2 2>/dev/null || true
    docker update --restart=no nas-easyocr-http >/dev/null 2>&1 || true
    docker rm -f nas-easyocr-http >/dev/null 2>&1 || true
  fi
}

deploy_ai_module() {
  # Before replacing on-disk files, make sure old runtime containers are gone.
  # Otherwise an older compose project may keep running with stale device/env options.
  cleanup_ai_runtime() {
    local old_root="$1"
    local project="${AI_COMPOSE_PROJECT_NAME:-nas-ai-system}"

    # Stop systemd unit first (it calls start/stop scripts).
    if command -v systemctl >/dev/null 2>&1; then
      systemctl disable --now nas-ai-module.service nas-ai-runtime.service nas-ai-gateway.service \
        nas-ai-worker-cpu.service nas-ai-worker-gpu.service nas-ai-worker-npu.service >/dev/null 2>&1 || true
      rm -f /etc/systemd/system/nas-ai-worker-npu.service 2>/dev/null || true
    fi

    # Best-effort: bring down compose runtime if old files exist.
    if [[ -f "$old_root/docker-compose.yml" && -f "$old_root/config/runtime.env" ]]; then
      docker compose -p "$project" --profile runtime \
        --env-file "$old_root/config/runtime.env" \
        -f "$old_root/docker-compose.yml" down --remove-orphans >/dev/null 2>&1 || true
      docker compose -p ai-system --profile runtime \
        --env-file "$old_root/config/runtime.env" \
        -f "$old_root/docker-compose.yml" down --remove-orphans >/dev/null 2>&1 || true
    fi

    # Extra hard cleanup: remove any leftover containers by name prefix.
    docker rm -f $(docker ps -aq --filter "name=^/${project}-") >/dev/null 2>&1 || true
    cleanup_legacy_docker_containers
  }

  if install_uses_ai_docker_runtime; then
    cleanup_ai_runtime "$AI_APP_ROOT"
  fi

  rm -rf "$AI_APP_ROOT"
  mkdir -p "$AI_APP_ROOT"
  cp -R "$APPS_DIR/ai-system/." "$AI_APP_ROOT/"
  if [[ -f "$AI_APP_ROOT/config/runtime.env" ]]; then
    sed -i \
      -e "s|^AI_LLM_BUILD_BASE_IMAGE=.*|AI_LLM_BUILD_BASE_IMAGE=${AI_LLM_BUILD_BASE_IMAGE}|" \
      -e "s|^AI_LLM_BUILD_APT_MIRROR=.*|AI_LLM_BUILD_APT_MIRROR=${AI_LLM_BUILD_APT_MIRROR}|" \
      "$AI_APP_ROOT/config/runtime.env"
  fi
  chmod +x "$AI_APP_ROOT/scripts/start-ai-module.sh" "$AI_APP_ROOT/scripts/stop-ai-module.sh" "$AI_APP_ROOT/scripts/install-systemd.sh"
  if [[ -f "$AI_APP_ROOT/scripts/diagnose-remote-api.sh" ]]; then
    chmod +x "$AI_APP_ROOT/scripts/diagnose-remote-api.sh" || true
  fi
  if install_uses_ai_docker_runtime; then
    chmod +x "$AI_APP_ROOT/scripts/start-ai-runtime.sh" "$AI_APP_ROOT/scripts/ai-runtime-watchdog.sh"
  fi

  # Materialize arch-specific binaries for existing runtime scripts.
  local arch
  arch="$(arch_to_go "$(uname -m)")"
  local gw_src wk_src
  gw_src="$AI_APP_ROOT/bin/gateway-linux-$arch"
  wk_src="$AI_APP_ROOT/bin/worker-linux-$arch"
  if [[ ! -x "$gw_src" || ! -x "$wk_src" ]]; then
    echo "ai-system binaries for linux-$arch not found or not executable: $gw_src $wk_src" >&2
    exit 1
  fi
  ln -sf "$(basename "$gw_src")" "$AI_APP_ROOT/bin/gateway"
  ln -sf "$(basename "$wk_src")" "$AI_APP_ROOT/bin/worker"
  chmod +x "$AI_APP_ROOT/bin/gateway" "$AI_APP_ROOT/bin/worker" || true

  local ai_docker_runtime="0"
  if install_uses_ai_docker_runtime; then
    ai_docker_runtime="1"
  fi
  AI_INSTALL_ROOT="$AI_APP_ROOT" AI_ENABLE_DOCKER_RUNTIME="$ai_docker_runtime" "$AI_APP_ROOT/scripts/install-systemd.sh"
}

deploy_nas_index_system() {
  log "deploying nas-index-system"

  # 1. 停止旧服务
  cleanup_nas_index_system() {
    if command -v systemctl >/dev/null 2>&1; then
      systemctl disable --now nas-index-system.service >/dev/null 2>&1 || true
    fi
  }
  cleanup_nas_index_system

  # 2. 部署文件
  rm -rf "$INDEX_APP_ROOT"
  mkdir -p "$INDEX_APP_ROOT"
  cp -R "$APPS_DIR/nas-index-system/." "$INDEX_APP_ROOT/"
  chmod +x "$INDEX_APP_ROOT/scripts/"*.sh

  # 3. 创建数据目录
  local index_data_dir="${NAS_INDEX_DATA_DIR:-/var/lib/nas/index-system}"
  mkdir -p "$index_data_dir"

  # 3.1 安装配置文件到 /etc/nas/index-system（run-prod.sh 默认读取这里）
  local index_conf_dir="${NAS_CONFIG_DIR:-/etc/nas}/index-system"
  mkdir -p "$index_conf_dir"
  if [[ -d "$INDEX_APP_ROOT/config" ]]; then
    cp -R "$INDEX_APP_ROOT/config/." "$index_conf_dir/"
    log "installed nas-index-system config to $index_conf_dir"
  else
    warn "nas-index-system config dir missing under app root: $INDEX_APP_ROOT/config"
  fi
  # Ensure runtime.conf exists for scripts/manage.sh -> run-prod.sh path.
  if [[ -f "$index_conf_dir/runtime.conf.example" && ! -f "$index_conf_dir/runtime.conf" ]]; then
    cp "$index_conf_dir/runtime.conf.example" "$index_conf_dir/runtime.conf"
    log "created default runtime.conf from runtime.conf.example"
  fi

  # 4. 为当前架构创建符号链接
  local arch
  arch="$(arch_to_go "$(uname -m)")"
  local gw_src wk_src idx_src ingest_src cons_src recon_src
  gw_src="$INDEX_APP_ROOT/bin/index-service-linux-$arch"
  wk_src="$INDEX_APP_ROOT/bin/metadata-worker-linux-$arch"
  idx_src="$INDEX_APP_ROOT/bin/all-workers-linux-$arch"
  ingest_src="$INDEX_APP_ROOT/bin/http-event-producer-linux-$arch"
  cons_src="$INDEX_APP_ROOT/bin/jetstream-event-consumer-linux-$arch"
  recon_src="$INDEX_APP_ROOT/bin/seaweedfs-hourly-reconcile-linux-$arch"

  if [[ ! -x "$gw_src" || ! -x "$wk_src" || ! -x "$idx_src" || ! -x "$ingest_src" || ! -x "$cons_src" || ! -x "$recon_src" ]]; then
    echo "nas-index-system binaries for linux-$arch not found or not executable" >&2
    echo "  index-service: $gw_src" >&2
    echo "  metadata-worker: $wk_src" >&2
    echo "  all-workers: $idx_src" >&2
    echo "  http-event-producer: $ingest_src" >&2
    echo "  jetstream-event-consumer: $cons_src" >&2
    echo "  seaweedfs-hourly-reconcile: $recon_src" >&2
    exit 1
  fi

  ln -sf "$(basename "$gw_src")" "$INDEX_APP_ROOT/bin/index-service"
  ln -sf "$(basename "$wk_src")" "$INDEX_APP_ROOT/bin/metadata-worker"
  ln -sf "$(basename "$idx_src")" "$INDEX_APP_ROOT/bin/all-workers"
  ln -sf "$(basename "$ingest_src")" "$INDEX_APP_ROOT/bin/http-event-producer"
  ln -sf "$(basename "$cons_src")" "$INDEX_APP_ROOT/bin/jetstream-event-consumer"
  ln -sf "$(basename "$recon_src")" "$INDEX_APP_ROOT/bin/seaweedfs-hourly-reconcile"
  chmod +x "$INDEX_APP_ROOT/bin/index-service" "$INDEX_APP_ROOT/bin/metadata-worker" "$INDEX_APP_ROOT/bin/all-workers" \
    "$INDEX_APP_ROOT/bin/http-event-producer" "$INDEX_APP_ROOT/bin/jetstream-event-consumer" "$INDEX_APP_ROOT/bin/seaweedfs-hourly-reconcile" || true

  # Link Python worker binaries when bundled (preferred release mode: no target pip install).
  local py_content_src py_embed_src py_thumb_src has_py_worker_bins
  has_py_worker_bins=0
  py_content_src="$INDEX_APP_ROOT/bin/content-worker-linux-$arch"
  py_embed_src="$INDEX_APP_ROOT/bin/embedding-worker-linux-$arch"
  py_thumb_src="$INDEX_APP_ROOT/bin/thumbnail-worker-linux-$arch"
  if [[ -x "$py_content_src" && -x "$py_embed_src" && -x "$py_thumb_src" ]]; then
    ln -sf "$(basename "$py_content_src")" "$INDEX_APP_ROOT/bin/content-worker"
    ln -sf "$(basename "$py_embed_src")" "$INDEX_APP_ROOT/bin/embedding-worker"
    ln -sf "$(basename "$py_thumb_src")" "$INDEX_APP_ROOT/bin/thumbnail-worker"
    chmod +x "$INDEX_APP_ROOT/bin/content-worker" "$INDEX_APP_ROOT/bin/embedding-worker" "$INDEX_APP_ROOT/bin/thumbnail-worker" || true
    has_py_worker_bins=1
    log "nas-index-system Python worker binaries linked for linux-$arch"
  fi

  # 6. 设置系统环境变量（如果尚未设置）
  if [[ ! -f /etc/nas/nas.env ]] || ! grep -q "^NAS_INDEX_DB_PATH=" /etc/nas/nas.env; then
    mkdir -p /etc/nas
    cat >> /etc/nas/nas.env <<'EOF'

# nas-index-system configuration
NAS_INDEX_DB_PATH=/var/lib/nas/index-system/index.db
NAS_INDEX_DATA_DIR=/var/lib/nas/index-system
EOF
  fi
  # Ensure nas-index-system can resolve config from nas_all_in_one config center.
  if ! grep -q "^NAS_CONFIG_SOCKET=" /etc/nas/nas.env 2>/dev/null; then
    echo "NAS_CONFIG_SOCKET=/run/nas/nas-config.sock" >> /etc/nas/nas.env
  fi
  if ! grep -q "^NAS_INDEX_CONFIG_MODULE=" /etc/nas/nas.env 2>/dev/null; then
    echo "NAS_INDEX_CONFIG_MODULE=nas_index_system" >> /etc/nas/nas.env
  fi
  if ! grep -q "^NAS_NATS_LISTEN_ADDR=" /etc/nas/nas.env 2>/dev/null; then
    echo "NAS_NATS_LISTEN_ADDR=127.0.0.1:4222" >> /etc/nas/nas.env
  fi
  if ! grep -q "^NAS_NATS_MONITOR_ADDR=" /etc/nas/nas.env 2>/dev/null; then
    echo "NAS_NATS_MONITOR_ADDR=127.0.0.1:8222" >> /etc/nas/nas.env
  fi
  if ! grep -q "^NAS_QDRANT_URL=" /etc/nas/nas.env 2>/dev/null; then
    echo "NAS_QDRANT_URL=http://127.0.0.1:6333" >> /etc/nas/nas.env
  fi
  if ! grep -q "^NAS_QDRANT_HTTP_ADDR=" /etc/nas/nas.env 2>/dev/null; then
    echo "NAS_QDRANT_HTTP_ADDR=127.0.0.1:6333" >> /etc/nas/nas.env
  fi

  # 7. 安装 systemd 服务
  if [[ -d "$INDEX_APP_ROOT/deploy/systemd" ]]; then
    # Install nas-index related units. Legacy nas-index-ocr.service is skipped
    # by default because document OCR is provided by nas-mm-docker/doc-ocr-module.
    shopt -s nullglob
    local idx_units=( "$INDEX_APP_ROOT/deploy/systemd/"*.service )
    shopt -u nullglob
    if (( ${#idx_units[@]} == 0 )); then
      warn "nas-index-system systemd dir exists but no .service files: $INDEX_APP_ROOT/deploy/systemd"
    else
      local idx_units_to_install=()
      for unit_path in "${idx_units[@]}"; do
        unit_name="$(basename "$unit_path")"
        if [[ "$unit_name" == "nas-index-ocr.service" && ! "${NAS_INDEX_ENABLE_LEGACY_OCR:-0}" =~ ^(1|true|yes|on|True|TRUE)$ ]]; then
          systemctl disable --now nas-index-ocr.service >/dev/null 2>&1 || true
          rm -f /etc/systemd/system/nas-index-ocr.service 2>/dev/null || true
          log "skip legacy nas-index-ocr.service; doc OCR is provided by nas-mm-docker/doc-ocr-module"
          continue
        fi
        idx_units_to_install+=( "$unit_path" )
      done
      if (( ${#idx_units_to_install[@]} > 0 )); then
        cp -f "${idx_units_to_install[@]}" /etc/systemd/system/
      fi
      for unit_path in "${idx_units[@]}"; do
        unit_name="$(basename "$unit_path")"
        if [[ "$unit_name" == "nas-index-ocr.service" && ! "${NAS_INDEX_ENABLE_LEGACY_OCR:-0}" =~ ^(1|true|yes|on|True|TRUE)$ ]]; then
          continue
        fi
        wrap_systemd_execstart_for_error_logs "/etc/systemd/system/$unit_name" "${unit_name%.service}"
      done
      systemctl daemon-reload
      if [[ -f /etc/systemd/system/nas-index-system.service ]]; then
        systemctl enable nas-index-system.service || true
        log "nas-index-system systemd service installed and enabled"
      else
        warn "nas-index-system.service missing after copy"
      fi
    fi
  else
    warn "nas-index-system systemd dir not found: $INDEX_APP_ROOT/deploy/systemd"
  fi

  # 8. 安装 Python 依赖（venv）仅用于非二进制兜底模式。
  # Default behavior for release bundles: skip pip installs when worker bins exist.
  local install_py_fallback
  install_py_fallback="${NAS_INDEX_INSTALL_PY_FALLBACK:-auto}" # auto|0|1
  if [[ "${install_py_fallback}" == "1" || ( "${install_py_fallback}" == "auto" && "${has_py_worker_bins}" != "1" ) ]]; then
    install_python_deps_for_nas_index_system
    install_mm_detector_deps_for_nas_index_system
  else
    log "skip nas-index-system Python dependency install (worker binary mode)"
  fi

  # 9. Re-install wrapper after app files are in place.
  # install_nas_index_system_wrapper() is also called earlier in main(), but on
  # first install the target manage.sh does not exist yet, so wrapper creation
  # can be skipped. Ensure /usr/local/bin/nas-index-system is always present.
  install_nas_index_system_wrapper

  log "nas-index-system deployed successfully"
}

deploy_nas_mm_docker_stack() {
  local src="$APPS_DIR/nas-mm-docker"
  if [[ ! -d "$src" ]]; then
    warn "nas-mm-docker bundle dir not found, skip mm docker stack deploy"
    return 0
  fi
  log "deploying nas-mm-docker stack"
  cleanup_legacy_docker_containers
  rm -rf "$MM_DOCKER_APP_ROOT"
  mkdir -p "$MM_DOCKER_APP_ROOT"
  cp -R "$src/." "$MM_DOCKER_APP_ROOT/"
  chmod +x "$MM_DOCKER_APP_ROOT/install-mm-docker.sh" 2>/dev/null || true
  if [[ -x "$MM_DOCKER_APP_ROOT/install-mm-docker.sh" ]]; then
    local default_mm_rebuild="0"
    local default_mm_rebuild_mode="keep"
    local default_mm_rebuild_services="nas-mm-gateway core-meta-module context-gate-module face-pipeline-module animal-pipeline-module video-pipeline-module thumbnail-module mm-index-module text-index-module memory-index-module doc-postprocess-module"
    local default_mm_install_rebuild_mode="selected"
    local default_mm_install_rebuild_services="$default_mm_rebuild_services"
    MM_DOCKER_AUTO_BUILD_MISSING_MODEL_SERVICES="${MM_DOCKER_AUTO_BUILD_MISSING_MODEL_SERVICES:-0}" \
    MM_DOCKER_AUTO_BUILD_MISSING_OCR="${MM_DOCKER_AUTO_BUILD_MISSING_OCR:-0}" \
    MM_DOCKER_INSTALL_REBUILD_MODE="${MM_DOCKER_INSTALL_REBUILD_MODE:-$default_mm_install_rebuild_mode}" \
    MM_DOCKER_INSTALL_REBUILD_SERVICES="${MM_DOCKER_INSTALL_REBUILD_SERVICES:-$default_mm_install_rebuild_services}" \
    MM_DOCKER_REBUILD_IMAGES="${MM_DOCKER_REBUILD_IMAGES:-$default_mm_rebuild}" \
    MM_DOCKER_REBUILD_MODE="${MM_DOCKER_REBUILD_MODE:-$default_mm_rebuild_mode}" \
    MM_DOCKER_REBUILD_SERVICES="${MM_DOCKER_REBUILD_SERVICES:-$default_mm_rebuild_services}" \
    "$MM_DOCKER_APP_ROOT/install-mm-docker.sh" "$MM_DOCKER_APP_ROOT"
  else
    warn "install-mm-docker.sh missing under $MM_DOCKER_APP_ROOT"
  fi
}

verify_nas_mm_docker_stack() {
  if ! command -v docker >/dev/null 2>&1; then
    warn "docker not found; skip nas-mm-docker verification"
    return 0
  fi

  local i verify_out
  for i in $(seq 1 30); do
    if docker ps --format '{{.Names}}' | grep -qx 'thumbnail-module'; then
      break
    fi
    sleep 2
  done
  if ! docker ps --format '{{.Names}}' | grep -qx 'thumbnail-module'; then
    echo "thumbnail-module container is not running after install" >&2
    echo "check: docker ps -a --filter name=thumbnail-module && docker logs --tail 200 thumbnail-module" >&2
    return 1
  fi

  run_thumbnail_verify() {
    docker exec thumbnail-module sh -lc '
    command -v ffmpeg >/dev/null
    strings /opt/thumbnail-module/thumbnail-module | grep -Eq "decode video frame|owner_user_id is required for video"
    '
  }

  if verify_out="$(run_thumbnail_verify 2>&1)"; then
    log "verified thumbnail-module supports video thumbnails"
    return 0
  fi

  if grep -Eq 'OCI runtime exec failed|broken pipe|unable to start container process' <<<"$verify_out"; then
    warn "thumbnail-module docker exec failed, retrying once after container restart"
    echo "$verify_out" >&2
    docker restart thumbnail-module >/dev/null 2>&1 || true
    sleep 3
    if verify_out="$(run_thumbnail_verify 2>&1)"; then
      log "verified thumbnail-module supports video thumbnails"
      return 0
    fi
    echo "thumbnail-module verification failed: docker exec is failing on this host" >&2
    echo "$verify_out" >&2
    echo "check: systemctl status docker --no-pager && docker logs --tail 200 thumbnail-module" >&2
    return 1
  fi

  warn "thumbnail-module image lacks ffmpeg or video thumbnail code; rebuilding thumbnail-module once"
  echo "$verify_out" >&2
  if [[ -f "$MM_DOCKER_APP_ROOT/docker-compose.yml" ]]; then
    local compose_cmd
    if docker compose version >/dev/null 2>&1; then
      compose_cmd="docker compose"
    elif command -v docker-compose >/dev/null 2>&1; then
      compose_cmd="docker-compose"
    else
      compose_cmd=""
    fi
    (
      cd "$MM_DOCKER_APP_ROOT"
      [[ -n "$compose_cmd" ]] || exit 1
      $compose_cmd -f docker-compose.yml build thumbnail-module
      $compose_cmd -f docker-compose.yml up -d --no-deps --force-recreate thumbnail-module
    ) || true
    sleep 3
    if verify_out="$(run_thumbnail_verify 2>&1)"; then
      log "verified thumbnail-module supports video thumbnails"
      return 0
    fi
  fi

  echo "thumbnail-module verification failed: container lacks ffmpeg or video thumbnail code" >&2
  echo "$verify_out" >&2
  echo "check: docker logs --tail 200 thumbnail-module" >&2
  return 1
}

deploy_file_gateway_module() {
  local src="$APPS_DIR/file-gateway"
  if [[ ! -d "$src" ]]; then
    warn "file-gateway bundle dir not found, skip deploy"
    return 0
  fi
  log "deploying file-gateway module"
  rm -rf "$FILE_GATEWAY_APP_ROOT"
  mkdir -p "$FILE_GATEWAY_APP_ROOT"
  cp -R "$src/." "$FILE_GATEWAY_APP_ROOT/"

  local arch
  arch="$(arch_to_go "$(uname -m)")"
  local bin_src="$FILE_GATEWAY_APP_ROOT/bin/file-gateway-linux-$arch"
  if [[ ! -x "$bin_src" ]]; then
    echo "file-gateway binary for linux-$arch not found: $bin_src" >&2
    exit 1
  fi
  ln -sf "$(basename "$bin_src")" "$FILE_GATEWAY_APP_ROOT/bin/file-gateway"
  chmod +x "$FILE_GATEWAY_APP_ROOT/bin/file-gateway" || true

  local fg_conf_dir="${NAS_CONFIG_DIR:-/etc/nas}/file-gateway"
  mkdir -p "$fg_conf_dir"
  cp -f "$FILE_GATEWAY_APP_ROOT/config/config.json" "$fg_conf_dir/config.json"
  chmod 0644 "$fg_conf_dir/config.json" 2>/dev/null || true

  cp -f "$FILE_GATEWAY_APP_ROOT/deploy/systemd/nas-file-gateway.service" /etc/systemd/system/
  systemctl daemon-reload
  systemctl enable nas-file-gateway.service || true
}

deploy_playback_control_module() {
  local src="$APPS_DIR/playback-control"
  if [[ ! -d "$src" ]]; then
    warn "playback-control bundle dir not found, skip deploy"
    return 0
  fi
  log "deploying playback-control module"
  rm -rf "$PLAYBACK_APP_ROOT"
  mkdir -p "$PLAYBACK_APP_ROOT"
  cp -R "$src/." "$PLAYBACK_APP_ROOT/"

  local arch
  arch="$(arch_to_go "$(uname -m)")"
  local bin_src="$PLAYBACK_APP_ROOT/bin/playback-control-linux-$arch"
  if [[ ! -x "$bin_src" ]]; then
    echo "playback-control binary for linux-$arch not found: $bin_src" >&2
    exit 1
  fi
  ln -sf "$(basename "$bin_src")" "$PLAYBACK_APP_ROOT/bin/playback-control"
  chmod +x "$PLAYBACK_APP_ROOT/bin/playback-control" || true

  local pb_conf_dir="${NAS_CONFIG_DIR:-/etc/nas}/playback-control"
  mkdir -p "$pb_conf_dir"
  cp -f "$PLAYBACK_APP_ROOT/config/config.json" "$pb_conf_dir/config.json"
  chmod 0644 "$pb_conf_dir/config.json" 2>/dev/null || true

  cp -f "$PLAYBACK_APP_ROOT/deploy/systemd/nas-playback-control.service" /etc/systemd/system/
  systemctl daemon-reload
  systemctl enable nas-playback-control.service || true
}

install_systemd_services() {
  cat > /usr/local/sbin/nas-start-nats <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

listen="${NAS_NATS_LISTEN_ADDR:-127.0.0.1:4222}"
mon="${NAS_NATS_MONITOR_ADDR:-127.0.0.1:8222}"

host="${listen%:*}"
port="${listen##*:}"
mhost="${mon%:*}"
mport="${mon##*:}"

if [[ "$listen" == "$port" ]]; then
  host="127.0.0.1"
fi
if [[ "$mon" == "$mport" ]]; then
  mhost="127.0.0.1"
fi

if [[ -z "$port" || "$port" == "$listen" ]]; then
  port="4222"
fi
if [[ -z "$mport" || "$mport" == "$mon" ]]; then
  mport="8222"
fi

mkdir -p /var/lib/nats
exec /usr/local/bin/nats-server -js -sd /var/lib/nats -a "$host" -p "$port" -m "$mport"
EOF
  chmod +x /usr/local/sbin/nas-start-nats

  cat > /usr/local/sbin/nas-start-qdrant <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

http="${NAS_QDRANT_HTTP_ADDR:-127.0.0.1:6333}"
host="${http%:*}"
port="${http##*:}"

if [[ "$http" == "$port" ]]; then
  host="127.0.0.1"
fi
if [[ -z "$port" || "$port" == "$http" ]]; then
  port="6333"
fi

export QDRANT__STORAGE__STORAGE_PATH="${QDRANT__STORAGE__STORAGE_PATH:-/var/lib/nas/qdrant}"
export QDRANT__SERVICE__HOST="$host"
export QDRANT__SERVICE__HTTP_PORT="$port"

mkdir -p "$QDRANT__STORAGE__STORAGE_PATH"
exec /usr/local/bin/qdrant
EOF
  chmod +x /usr/local/sbin/nas-start-qdrant

  cat > /etc/systemd/system/nas-root.service <<'EOF'
[Unit]
Description=NAS Root Service
After=network.target

[Service]
Type=simple
EnvironmentFile=-/etc/nas/nas.env
ExecStartPre=/bin/bash -lc 'mkdir -p "${NAS_CONFIG_DIR:-/etc/nas}" "${NAS_SECRETS_DIR:-/var/lib/nas/secrets}" "${NAS_STATE_DIR:-/var/lib/nas}" "${NAS_LOG_DIR:-/var/log/nas}" "${NAS_RUN_DIR:-/run/nas}" "${NAS_IDENTITY_ROOT:-/var/lib/nas/identity}" "${NAS_INIT_ROOT:-/var/lib/nas-init}"'
ExecStart=/usr/local/bin/nas-root
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

  cat > /etc/systemd/system/nas-user.service <<'EOF'
[Unit]
Description=NAS User Service
After=network.target nas-root.service
Requires=nas-root.service

[Service]
Type=simple
EnvironmentFile=-/etc/nas/nas.env
# Wait until nas-root exposes its config socket before starting nas-user.
ExecStartPre=/bin/bash -lc 'for i in $(seq 1 60); do [[ -S "${NAS_RUN_DIR:-/run/nas}/nas-config.sock" ]] && exit 0; sleep 1; done; echo "nas-root config socket not ready: ${NAS_RUN_DIR:-/run/nas}/nas-config.sock" >&2; exit 1'
ExecStart=/usr/local/bin/nas-user
Restart=always
RestartSec=3
TimeoutStartSec=75

[Install]
WantedBy=multi-user.target
EOF

  cat > /etc/systemd/system/nats.service <<'EOF'
[Unit]
Description=NATS Server
After=network.target

[Service]
Type=simple
EnvironmentFile=-/etc/nas/nas.env
ExecStart=/usr/local/sbin/nas-start-nats
StandardOutput=journal
StandardError=journal
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

  # Do not mkdir under /tank here: before ZFS/storage wizard /tank may be unmounted; mkdir would
  # create dirs on rootfs and block later mount. Use scripts/init-tank-zfs-layout.sh after /tank is ready.
  mkdir -p /var/lib/nats /var/lib/nas/qdrant /var/lib/seaweedfs /etc/frp

  cat > /etc/systemd/system/qdrant.service <<'EOF'
[Unit]
Description=Qdrant Vector DB
After=network.target

[Service]
Type=simple
EnvironmentFile=-/etc/nas/nas.env
Environment=QDRANT__STORAGE__STORAGE_PATH=/var/lib/nas/qdrant
ExecStart=/usr/local/sbin/nas-start-qdrant
StandardOutput=journal
StandardError=journal
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

  cat > /etc/systemd/system/frpc.service <<'EOF'
[Unit]
Description=FRP Client (frpc)
After=network-online.target
Wants=network-online.target
ConditionPathExists=/usr/local/bin/frpc
ConditionPathExistsGlob=/etc/frp/frpc.*

[Service]
Type=simple
# Prefer toml, fallback to ini.
ExecStart=/bin/bash -lc 'cfg=""; [[ -f /etc/frp/frpc.toml ]] && cfg=/etc/frp/frpc.toml; [[ -z "$cfg" && -f /etc/frp/frpc.ini ]] && cfg=/etc/frp/frpc.ini; if [[ -z "$cfg" ]]; then echo "frpc config missing: /etc/frp/frpc.toml or /etc/frp/frpc.ini" >&2; exit 1; fi; exec /usr/local/bin/frpc -c "$cfg"'
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

  cat > /etc/systemd/system/nas-stack.target <<'EOF'
[Unit]
Description=NAS Full Application Stack
Wants=nas-root.service nas-user.service nats.service qdrant.service frpc.service nas-mm-docker.service nas-file-gateway.service nas-playback-control.service
After=nas-root.service nas-user.service nats.service qdrant.service frpc.service nas-mm-docker.service nas-file-gateway.service nas-playback-control.service
AllowIsolate=yes

[Install]
WantedBy=multi-user.target
EOF

  cat > /usr/local/bin/nas-stackctl <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "please run as root: sudo nas-stackctl <start|stop|restart|status>" >&2
  exit 1
fi

action="${1:-status}"
services=(
  nas-root.service
  nas-user.service
  nats.service
  qdrant.service
  nas-mm-docker.service
)

case "$action" in
  start|stop|restart|status)
    systemctl "$action" "${services[@]}" || true
    ;;
  *)
    echo "usage: nas-stackctl <start|stop|restart|status>" >&2
    exit 1
    ;;
esac
EOF
  chmod +x /usr/local/bin/nas-stackctl

  systemctl daemon-reload
  systemctl enable nas-root.service nas-user.service
  systemctl enable avahi-daemon
  systemctl enable nas-stack.target

  [[ -x /usr/local/bin/nats-server ]] && systemctl enable nats.service || true
  [[ -x /usr/local/bin/qdrant ]] && systemctl enable qdrant.service || true
  [[ -x /usr/local/bin/frpc ]] && systemctl enable frpc.service || true

  [[ -f /etc/systemd/system/nas-mm-docker.service ]] && systemctl enable nas-mm-docker.service || true
  [[ -f /etc/systemd/system/nas-file-gateway.service ]] && systemctl enable nas-file-gateway.service || true
  [[ -f /etc/systemd/system/nas-playback-control.service ]] && systemctl enable nas-playback-control.service || true
  [[ -f /etc/systemd/system/nas-index-maintenance.timer ]] && systemctl enable nas-index-maintenance.timer || true
  [[ -f /etc/systemd/system/nas-system-snapshot.timer ]] && systemctl enable nas-system-snapshot.timer || true
  [[ -f /etc/systemd/system/nas-storage-maintenance.timer ]] && systemctl enable nas-storage-maintenance.timer || true

  # AI systemd units are installed by apps/ai-system/scripts/install-systemd.sh during deploy_ai_module().
  # Keep nas-stack target minimal here; enable AI units explicitly when present.
  if install_uses_ai_docker_runtime; then
    systemctl enable nas-ai-runtime.service nas-ai-gateway.service nas-ai-worker-cpu.service nas-ai-worker-gpu.service >/dev/null 2>&1 || true
    systemctl enable nas-ai-runtime-watchdog.timer >/dev/null 2>&1 || true
  else
    systemctl enable nas-ai-gateway.service nas-ai-worker-cpu.service nas-ai-worker-gpu.service >/dev/null 2>&1 || true
  fi
}

install_safe_shutdown_guard() {
  local guard_src=""
  local candidate
  for candidate in \
    "$SCRIPT_DIR/nas-safe-shutdown.sh" \
    "$BUNDLE_ROOT/scripts/nas-safe-shutdown.sh"
  do
    if [[ -f "$candidate" ]]; then
      guard_src="$candidate"
      break
    fi
  done

  if [[ ! -f "$guard_src" ]]; then
    warn "nas-safe-shutdown.sh not found, skip shutdown guard install"
    return 0
  fi

  install -m 0755 "$guard_src" /usr/local/sbin/nas-safe-shutdown

  cat > /etc/systemd/system/nas-safe-shutdown.service <<'EOF'
[Unit]
Description=NAS Safe Shutdown Guard
Documentation=man:systemd.special(7)
DefaultDependencies=no
After=nas-file-gateway.service nas-playback-control.service nas-user.service nas-mm-docker.service nas-index-system.service nas-ai-worker-gpu.service nas-ai-worker-cpu.service nas-ai-gateway.service nas-ai-runtime.service qdrant.service nats.service nas-root.service docker.service
Before=shutdown.target reboot.target halt.target kexec.target
Conflicts=shutdown.target reboot.target halt.target kexec.target

[Service]
Type=oneshot
RemainAfterExit=yes
EnvironmentFile=-/etc/nas/nas.env
ExecStart=/bin/true
ExecStop=/usr/local/sbin/nas-safe-shutdown
TimeoutStopSec=600

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable nas-safe-shutdown.service
}

start_services() {
  if install_uses_ai_docker_runtime; then
    systemctl enable docker.service 2>/dev/null || true
    systemctl enable docker.socket 2>/dev/null || true
    systemctl enable containerd.service 2>/dev/null || true
    systemctl restart containerd.service >/dev/null 2>&1 || true
    systemctl restart docker || true
    local i
    for i in $(seq 1 120); do
      docker info >/dev/null 2>&1 && break
      sleep 1
    done
    if ! docker info >/dev/null 2>&1; then
      warn "docker still not ready after 120s; nas-stack start may be delayed"
    fi
  fi
  systemctl restart avahi-daemon || true
  systemctl restart nas-stack.target || true
  systemctl restart nas-mm-docker.service
}

optimize_qdrant_after_install() {
  if [[ ! -x /usr/local/sbin/nas-optimize-qdrant-indexes ]]; then
    return 0
  fi
  log "optimizing Qdrant collections after install"
  QDRANT_INDEX_WAIT_SECONDS="${QDRANT_INDEX_WAIT_SECONDS:-120}" \
  QDRANT_COLLECTION_WAIT_SECONDS="${QDRANT_COLLECTION_WAIT_SECONDS:-180}" \
    /usr/local/sbin/nas-optimize-qdrant-indexes || warn "Qdrant optimization failed (non-fatal)"
}

restart_core_services_strict() {
  # After upgrading binaries, we MUST restart nas-root/nas-user so nas-authd (child) and
  # other root agents reload the new code. Avoid silently swallowing failures here.
  log "restarting core services (nas-root, nas-user)"
  systemctl daemon-reload
  systemctl restart nas-root.service
  systemctl restart nas-user.service
}

start_pm2_node_apps_best_effort() {
  # Node apps (edge-proxy / nexusgen-server) must be controlled by pm2 only.
  # Avoid systemd unit "fallback" to prevent port conflicts and restart loops.
  if ! command -v pm2 >/dev/null 2>&1; then
    warn "pm2 not found on target; skip starting edge-proxy/nas-backend via pm2"
    return 0
  fi

  # IMPORTANT: do NOT let runtime Node processes inherit installer TMPDIR.
  # The installer sets TMPDIR to a temp folder under /var/tmp/nas-installer and
  # removes it on exit; if pm2 inherits that TMPDIR, later uploads can fail with
  # ENOENT when writing/reading temp files.
  mkdir -p /var/tmp
  export TMPDIR="/var/tmp"
  export TMP="/var/tmp"
  export TEMP="/var/tmp"
  export NODE_OPTIONS="--trace-uncaught --trace-warnings --enable-source-maps ${NODE_OPTIONS:-}"

  local edgePm2Config="$APP_ROOT/edge-proxy/dist/pm2.config.cjs"
  local serverPm2Config="$APP_ROOT/nexusgen-server/dist/pm2.config.cjs"
  local edgeAppName="nexusgen-edge-proxy"
  local serverAppName="nas-backend"

  # Remove stale pm2 entries that may still point to deleted paths from previous upgrades.
  pm2 delete nexusgen >/dev/null 2>&1 || true
  pm2 delete nexusgen-server >/dev/null 2>&1 || true
  pm2 delete "$edgeAppName" >/dev/null 2>&1 || true
  pm2 delete "$serverAppName" >/dev/null 2>&1 || true

  if [[ -f "$edgePm2Config" ]]; then
    pm2 start "$edgePm2Config" --env production --update-env >/dev/null 2>&1 || warn "pm2 start failed: $edgePm2Config"
  else
    warn "missing pm2 config: $edgePm2Config"
  fi

  if [[ -f "$serverPm2Config" ]]; then
    pm2 start "$serverPm2Config" --env production --update-env >/dev/null 2>&1 || warn "pm2 start failed: $serverPm2Config"
  else
    warn "missing pm2 config: $serverPm2Config"
  fi

  pm2 save --force >/dev/null 2>&1 || warn "pm2 save failed"
}

main() {
  ensure_cmd apt-get
  ensure_cmd tar
  ensure_cmd wget

  setup_installer_tmp_and_cache

  validate_bundle_layout
  setup_apt_mirror_cn
  install_base_dependencies
  install_zfs_optional
  install_nginx_static_81
  install_node_latest
  ensure_docker_if_missing
  if ! install_uses_ai_docker_runtime; then
    log "dev profile: ai runtime container disabled (docker may still be installed for other features)"
  fi
  setup_npm_mirror_cn
  ensure_pm2
  ensure_pm2_startup_for_root

  mkdir -p "$DATA_ROOT" "$INSTALL_ROOT"
  ensure_nas_env_and_dirs
  install_error_log_wrapper
  install_index_maintenance_tools
  install_system_snapshot_tools
  install_storage_maintenance_tools
  init_tank_layout_best_effort
  install_bundled_binaries
  install_etc_configs
  cleanup_legacy_storaged_test_units
  deploy_node_apps
  deploy_nexusgen_client_web
  deploy_ai_module
  install_bundled_ai_model_artifacts
  # Install core systemd units before MM deploy scripts so nas-root.service exists and
  # nas-mm-docker.service can safely reference it; MM install no longer hard-restarts before nas-root is up.
  install_systemd_services
  install_safe_shutdown_guard
  deploy_nas_mm_docker_stack
  deploy_file_gateway_module
  deploy_playback_control_module
  restart_core_services_strict
  start_services
  verify_nas_mm_docker_stack
  optimize_qdrant_after_install
  start_pm2_node_apps_best_effort

  log "done"
  log "service status: sudo nas-stackctl status"
}

main "$@"
