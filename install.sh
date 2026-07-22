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
DB_INIT_DIR="$BUNDLE_ROOT/db-init"

if [[ ! -f "$SCRIPT_DIR/nexusgen-pnpm-contract.sh" ]]; then
  echo "[install][error] missing NexusGen pnpm contract helper: $SCRIPT_DIR/nexusgen-pnpm-contract.sh" >&2
  exit 1
fi
# shellcheck source=scripts/nexusgen-pnpm-contract.sh
source "$SCRIPT_DIR/nexusgen-pnpm-contract.sh"

INSTALL_ROOT="${INSTALL_ROOT:-/opt/nas-stack}"
APP_ROOT="$INSTALL_ROOT/apps"
APP_INSTALLER_ROOT="$INSTALL_ROOT/app-installers"
AI_APP_ROOT="$APP_ROOT/ai-system"
INTEL_OVMS_APP_ROOT="$APP_ROOT/intel-ovms"
MM_DOCKER_APP_ROOT="$APP_ROOT/nas-mm-docker"
AGENT_TOOLS_APP_ROOT="$APP_ROOT/agent-tools-system"
FILE_GATEWAY_APP_ROOT="$APP_ROOT/file-gateway"
PLAYBACK_APP_ROOT="$APP_ROOT/playback-control"
MEDIA_METADATA_APP_ROOT="$APP_ROOT/media-metadata"
OBSERVABILITY_APP_ROOT="$APP_ROOT/observability"
AUDIT_APP_ROOT="$APP_ROOT/audit"
WEB_STATIC_ROOT="${WEB_STATIC_ROOT:-$INSTALL_ROOT/web}"
REMOTE_DISTRIBUTED_APP_INSTALLERS=(
  "sensenova-u1-runtime"
)
DATA_ROOT="${DATA_ROOT:-/data}"
SOURCE_PROFILE="${SOURCE_PROFILE:-cn}"
# Install profile:
# - full: deploy + enable ai-system runtime + gateway + workers
# - dev: cloud AI mode, deploy gateway/workers only (no local ai docker runtime/watchdog)
INSTALL_PROFILE="${INSTALL_PROFILE:-full}" # deprecated: prefer --profile
AI_RUNTIME_BACKEND="${AI_RUNTIME_BACKEND:-llama-vulkan}"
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

# The bundle records the selected local inference runtime so an install does
# not require the caller to repeat the prepare-time --ai-runtime option.
if [[ -f "$CONFIGS_DIR/ai-runtime.env" ]]; then
  # shellcheck source=/dev/null
  source "$CONFIGS_DIR/ai-runtime.env"
fi

usage() {
  cat <<USAGE
usage: $0 [options]

Options:
  --profile <full|dev>          install profile (default: full)
  --ai-runtime <llama-vulkan|intel-ovms>
                                local LLM runtime (default: bundle selection)
  --source-profile <cn|global>  source mirror profile (default: cn)
  -h, --help                    show this help

Docker registry credentials can be injected through environment variables:
  NAS_DOCKER_REGISTRY_HOST           registry host (default: docker1.nexusgen.one)
  NAS_DOCKER_REGISTRY_USERNAME       pull username (default: robot$nas_pull)
  NAS_DOCKER_REGISTRY_PASSWORD       pull password
  NAS_DOCKER_REGISTRY_PASSWORD_FILE  file containing pull password

Examples:
  sudo bash install.sh --profile dev
  sudo bash install.sh --profile full --source-profile global
  sudo bash install.sh --profile full --ai-runtime intel-ovms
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
    --ai-runtime)
      AI_RUNTIME_BACKEND="${2:-}"; shift 2 ;;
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
case "$AI_RUNTIME_BACKEND" in
  llama-vulkan|intel-ovms) ;;
  *)
    echo "[install] invalid AI runtime: $AI_RUNTIME_BACKEND (expected: llama-vulkan|intel-ovms)" >&2
    exit 2
    ;;
esac
if [[ "$INSTALL_PROFILE" == "dev" && "$AI_RUNTIME_BACKEND" != "llama-vulkan" ]]; then
  echo "[install] intel-ovms requires --profile full" >&2
  exit 2
fi

if [[ -f "$SCRIPT_DIR/source-profile.sh" ]]; then
  # shellcheck source=source-profile.sh
  source "$SCRIPT_DIR/source-profile.sh"
else
  # shellcheck source=scripts/source-profile.sh
  source "$BUNDLE_ROOT/scripts/source-profile.sh"
fi
apply_source_profile_defaults
echo "[install] source profile: ${SOURCE_PROFILE}"

if [[ -f "$SCRIPT_DIR/nas-path-defaults.sh" ]]; then
  # shellcheck source=nas-path-defaults.sh
  source "$SCRIPT_DIR/nas-path-defaults.sh"
else
  # shellcheck source=scripts/nas-path-defaults.sh
  source "$BUNDLE_ROOT/scripts/nas-path-defaults.sh"
fi
DB_SCHEMA_STATE_DB="${NAS_STATE_DIR:-/var/lib/nas}/db/schema-state.sqlite"
NAS_DEFAULT_AGENT_RUNTIME_HOME="${NAS_DEFAULT_AGENT_RUNTIME_HOME:-${NAS_DEFAULT_DOCKER_WORKSPACE_ROOT}/intelligent-agent}"
NAS_DEFAULT_AGENT_WORKSPACE_DIR="${NAS_DEFAULT_AGENT_WORKSPACE_DIR:-${NAS_DEFAULT_AGENT_RUNTIME_HOME}/workspaces}"
NAS_DEFAULT_AGENT_ATTACHMENT_DIR="${NAS_DEFAULT_AGENT_ATTACHMENT_DIR:-${NAS_DEFAULT_AGENT_RUNTIME_HOME}/attachments}"
NAS_DEFAULT_AGENT_GENERATED_DIR="${NAS_DEFAULT_AGENT_GENERATED_DIR:-${NAS_DEFAULT_AGENT_RUNTIME_HOME}/generated}"
NAS_DEFAULT_AGENT_TOOLS_HOME="${NAS_DEFAULT_AGENT_TOOLS_HOME:-${NAS_DEFAULT_DOCKER_WORKSPACE_ROOT}/agent-tools-system}"

# Auto-detect profile when --profile not explicitly provided. Intel OVMS is a
# full bare-metal runtime and deliberately has no ai-system compose file.
if [[ "${profile_arg_provided}" -eq 0 ]]; then
  if [[ "$AI_RUNTIME_BACKEND" == "llama-vulkan" && ! -f "$APPS_DIR/ai-system/docker-compose.yml" ]]; then
    if [[ "$INSTALL_PROFILE" != "dev" ]]; then
      echo "[install] auto-detected dev bundle (missing apps/ai-system/docker-compose.yml); forcing --profile dev"
    fi
    INSTALL_PROFILE="dev"
  fi
fi

install_uses_ai_docker_runtime() {
  [[ "$INSTALL_PROFILE" == "full" && "$AI_RUNTIME_BACKEND" == "llama-vulkan" ]]
}

install_uses_ai_ovms_runtime() {
  [[ "$INSTALL_PROFILE" == "full" && "$AI_RUNTIME_BACKEND" == "intel-ovms" ]]
}

# Auto-install docker when it is missing on target host.
# - 1: install docker if `docker` command not found (default)
# - 0: do not attempt docker install (skip)
INSTALL_DOCKER_IF_MISSING="${INSTALL_DOCKER_IF_MISSING:-1}"

log() { echo "[install] $*"; }
warn() { echo "[install][warn] $*" >&2; }

set_config_env_key() {
  local file="$1" key="$2" value="$3" tmp
  tmp="$(mktemp)"
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    sed "s#^${key}=.*#${key}=${value}#" "$file" > "$tmp"
  else
    cat "$file" > "$tmp"
    printf '%s=%s\n' "$key" "$value" >> "$tmp"
  fi
  install -m 0644 "$tmp" "$file"
  rm -f "$tmp"
}

is_mdns_virtual_interface_name() {
  local name="$1"
  case "$name" in
    ""|lo|docker*|br-*|veth*|virbr*|tailscale*|tun*|tap*|wg*|zt*|cni*|flannel*|kube*|utun*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

interface_has_publishable_ipv4() {
  local name="$1"
  local line cidr ip
  while IFS= read -r line; do
    cidr="$(awk '{print $4}' <<<"$line")"
    ip="${cidr%%/*}"
    case "$ip" in
      ""|127.*|169.254.*)
        continue
        ;;
      *)
        return 0
        ;;
    esac
  done < <(ip -o -4 addr show dev "$name" scope global 2>/dev/null || true)
  return 1
}

append_mdns_interface_candidate() {
  local list="$1"
  local name="$2"
  if is_mdns_virtual_interface_name "$name"; then
    printf '%s' "$list"
    return 0
  fi
  if [[ ! -d "/sys/class/net/$name" ]]; then
    printf '%s' "$list"
    return 0
  fi
  if [[ "$(cat "/sys/class/net/$name/operstate" 2>/dev/null || true)" == "down" ]]; then
    printf '%s' "$list"
    return 0
  fi
  if ! interface_has_publishable_ipv4 "$name"; then
    printf '%s' "$list"
    return 0
  fi
  case ",$list," in
    *,"$name",*)
      printf '%s' "$list"
      ;;
    *)
      if [[ -n "$list" ]]; then
        printf '%s,%s' "$list" "$name"
      else
        printf '%s' "$name"
      fi
      ;;
  esac
}

detect_mdns_publish_interfaces() {
  local interfaces="" name
  while IFS= read -r name; do
    [[ -n "${name:-}" ]] || continue
    interfaces="$(append_mdns_interface_candidate "$interfaces" "$name")"
  done < <(ip route show default 2>/dev/null | awk '{ for (i = 1; i <= NF; i++) if ($i == "dev" && i < NF) print $(i + 1) }' || true)

  while IFS= read -r name; do
    interfaces="$(append_mdns_interface_candidate "$interfaces" "$name")"
  done < <(find /sys/class/net -mindepth 1 -maxdepth 1 -printf '%f\n' 2>/dev/null | sort)

  printf '%s' "$interfaces"
}

configure_avahi_mdns_interfaces() {
  local conf="/etc/avahi/avahi-daemon.conf"
  local interfaces tmp
  if [[ ! -f "$conf" ]]; then
    warn "avahi config not found: $conf"
    return 0
  fi
  interfaces="$(detect_mdns_publish_interfaces)"
  if [[ -z "$interfaces" ]]; then
    warn "no publishable LAN interface found for Avahi; keep existing mDNS interface policy"
    return 0
  fi

  tmp="$(mktemp)"
  awk -v allow="allow-interfaces=${interfaces}" '
    BEGIN { in_server = 0; wrote = 0; seen_server = 0 }
    /^\[server\]$/ {
      if (in_server && !wrote) {
        print allow
        wrote = 1
      }
      print
      in_server = 1
      seen_server = 1
      next
    }
    /^\[/ {
      if (in_server && !wrote) {
        print allow
        wrote = 1
      }
      in_server = 0
      print
      next
    }
    in_server && /^allow-interfaces=/ {
      if (!wrote) {
        print allow
        wrote = 1
      }
      next
    }
    { print }
    END {
      if (!seen_server) {
        print ""
        print "[server]"
        print allow
      } else if (in_server && !wrote) {
        print allow
      }
    }
  ' "$conf" > "$tmp"
  install -m 0644 "$tmp" "$conf"
  rm -f "$tmp"
  log "configured Avahi mDNS interfaces: $interfaces"
}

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
NAS_SECRETS_DIR=/secret
NAS_STATE_DIR=/var/lib/nas
NAS_LOG_DIR=/var/log/nas
NAS_RUN_DIR=/run/nas
NAS_IDENTITY_ROOT=/var/lib/nas/identity
NAS_INIT_ROOT=/var/lib/nas-init
NAS_INSTALL_ROOT=/opt/nas-stack
NAS_STATE_ZFS_ENABLED=0
EOF
  fi

  set_env_key() {
    local key="$1" value="$2" tmp
    tmp="$(mktemp)"
    if grep -q "^${key}=" "$env_file" 2>/dev/null; then
      sed "s#^${key}=.*#${key}=${value}#" "$env_file" > "$tmp"
    else
      cat "$env_file" > "$tmp"
      printf '%s=%s\n' "$key" "$value" >> "$tmp"
    fi
    install -m 0644 "$tmp" "$env_file"
    rm -f "$tmp"
  }

  set_env_key_if_missing() {
    local key="$1" value="$2"
    local current
    current="$(grep -E "^${key}=" "$env_file" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
    if [[ -z "$current" ]]; then
      set_env_key "$key" "$value"
    fi
  }

  set_env_key_if_legacy_value() {
    local key="$1" legacy_value="$2" value="$3"
    local current
    current="$(grep -E "^${key}=" "$env_file" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
    if [[ "$current" == "$legacy_value" ]]; then
      set_env_key "$key" "$value"
    fi
  }

  detect_host_timezone() {
    local tz=""
    if command -v timedatectl >/dev/null 2>&1; then
      tz="$(timedatectl show -p Timezone --value 2>/dev/null | head -n 1 || true)"
    fi
    if [[ -z "$tz" && -L /etc/localtime ]]; then
      local localtime_target
      localtime_target="$(readlink /etc/localtime 2>/dev/null || true)"
      case "$localtime_target" in
        */zoneinfo/*) tz="${localtime_target#*/zoneinfo/}" ;;
      esac
    fi
    if [[ -z "$tz" && -f /etc/timezone ]]; then
      tz="$(head -n 1 /etc/timezone 2>/dev/null || true)"
    fi
    tz="$(printf '%s' "$tz" | tr -d '\r' | xargs)"
    case "$tz" in
      ""|*..*|/*|*[\;\&\|\>\<\`\\]*)
        printf '%s\n' "Asia/Shanghai"
        ;;
      *)
        printf '%s\n' "$tz"
        ;;
    esac
  }

  # Load the current file before converging keys. The installer calls this
  # function before and after copying bundle-provided etc_config; without this
  # reload the second pass can overwrite freshly installed values with stale
  # shell variables from the first pass.
  # shellcheck source=/dev/null
  source "$env_file"

  generate_nas_secret() {
    if command -v openssl >/dev/null 2>&1; then
      openssl rand -hex 32
      return
    fi
    od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
    printf '\n'
  }

  set_env_key NAS_CONFIG_DIR /etc/nas
  set_env_key NAS_SECRETS_DIR /secret
  set_env_key NAS_STATE_DIR /var/lib/nas
  set_env_key NAS_LOG_DIR /var/log/nas
  set_env_key NAS_RUN_DIR /run/nas
  set_env_key NAS_IDENTITY_ROOT /var/lib/nas/identity
  set_env_key NAS_INIT_ROOT /var/lib/nas-init
  set_env_key NAS_INSTALL_ROOT "${INSTALL_ROOT:-/opt/nas-stack}"
  set_env_key_if_missing NAS_STATE_ZFS_ENABLED 0
  set_env_key NAS_WEB_STATIC_ROOT "$WEB_STATIC_ROOT"
  set_env_key NAS_NEXUSGEN_EDGE_PORT_WEB "${NAS_NEXUSGEN_EDGE_PORT_WEB:-3000}"
  set_env_key NAS_WEBDAV_ADDR "${NAS_WEBDAV_ADDR:-:58080}"
  set_env_key NAS_WEBDAV_ROOT "${NAS_WEBDAV_ROOT:-${NAS_DEFAULT_WEED_MOUNT_HOST}/users/file-protocols/webdav}"
  set_env_key NAS_LLM_INTERACTION_LOG_MODE "${NAS_LLM_INTERACTION_LOG_MODE:-0}"
  set_env_key NAS_SQLITE_DB_PATH /var/lib/nas/db/nas.db
  set_env_key NAS_METADATA_DB_PATH /var/lib/nas/db/metadata.db
  set_env_key NAS_SOURCE_PROFILE "$SOURCE_PROFILE"
  set_env_key_if_missing NAS_TIMEZONE "$(detect_host_timezone)"
  set_env_key_if_missing GATEWAY_DEVICE_PROXY_SHARED_SECRET "$(generate_nas_secret)"
  set_env_key NAS_STORAGED_CONFIG_PATH /etc/nas/nas_storaged.json
  set_env_key_if_missing NAS_NATS_URL nats://127.0.0.1:4222
  set_env_key_if_missing NAS_NATS_LISTEN_ADDR 127.0.0.1:4222
  set_env_key_if_missing NAS_NATS_MONITOR_ADDR 127.0.0.1:8222
  set_env_key_if_missing NAS_QDRANT_URL http://127.0.0.1:6333
  set_env_key_if_missing NAS_QDRANT_HTTP_ADDR 127.0.0.1:6333
  set_env_key NAS_WEED_MOUNT_HOST "$NAS_DEFAULT_WEED_MOUNT_HOST"
  set_env_key NAS_AI_MODELS_REL "$NAS_DEFAULT_AI_MODELS_REL"
  set_env_key NAS_AI_WORKSPACE_REL "$NAS_DEFAULT_AI_WORKSPACE_REL"
  set_env_key NAS_AI_MODEL_ROOT_HOST "$NAS_DEFAULT_AI_MODEL_DIR"
  set_env_key NAS_AI_WORKSPACE_ROOT_HOST "$NAS_DEFAULT_AI_WORKSPACE_ROOT"
  set_env_key NAS_AI_MODEL_DIR "$NAS_DEFAULT_AI_MODEL_DIR"
  set_env_key NAS_INDEX_PATH_STRIP_PREFIX "$NAS_DEFAULT_INDEX_PATH_STRIP_PREFIX"
  set_env_key NAS_DOCKER_DATA_DISK_SOURCE "$NAS_DEFAULT_WEED_MOUNT_HOST"
  set_env_key NAS_DOCKER_DATA_DISK_MOUNT_TARGET "$NAS_DEFAULT_WEED_MOUNT_HOST"
  set_env_key NAS_DOCKER_WORKSPACE_ROOT "$NAS_DEFAULT_DOCKER_WORKSPACE_ROOT"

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
  if ! grep -q '^NEXUSGEN_AGENT_HOME=' "$env_file" 2>/dev/null; then
    echo "NEXUSGEN_AGENT_HOME=${NAS_DEFAULT_AGENT_RUNTIME_HOME}" >> "$env_file"
  fi
  if ! grep -q '^NEXUSGEN_AGENT_WORKSPACE_DIR=' "$env_file" 2>/dev/null; then
    echo "NEXUSGEN_AGENT_WORKSPACE_DIR=${NAS_DEFAULT_AGENT_WORKSPACE_DIR}" >> "$env_file"
  fi
  if ! grep -q '^NEXUSGEN_AGENT_ATTACHMENT_DIR=' "$env_file" 2>/dev/null; then
    echo "NEXUSGEN_AGENT_ATTACHMENT_DIR=${NAS_DEFAULT_AGENT_ATTACHMENT_DIR}" >> "$env_file"
  fi
  if ! grep -q '^NEXUSGEN_GENERATED_DIR=' "$env_file" 2>/dev/null; then
    echo "NEXUSGEN_GENERATED_DIR=${NAS_DEFAULT_AGENT_GENERATED_DIR}" >> "$env_file"
  fi
  if ! grep -q '^NAS_WEB_GENERATED_DIR=' "$env_file" 2>/dev/null; then
    echo "NAS_WEB_GENERATED_DIR=${NAS_DEFAULT_AGENT_GENERATED_DIR}" >> "$env_file"
  fi
  if ! grep -q '^PPTX_OUTPUT_DIR=' "$env_file" 2>/dev/null; then
    echo "PPTX_OUTPUT_DIR=${NAS_DEFAULT_AGENT_GENERATED_DIR}" >> "$env_file"
  fi
  if ! grep -q '^DOCX_OUTPUT_DIR=' "$env_file" 2>/dev/null; then
    echo "DOCX_OUTPUT_DIR=${NAS_DEFAULT_AGENT_GENERATED_DIR}" >> "$env_file"
  fi
  if ! grep -q '^EXCEL_OUTPUT_DIR=' "$env_file" 2>/dev/null; then
    echo "EXCEL_OUTPUT_DIR=${NAS_DEFAULT_AGENT_GENERATED_DIR}" >> "$env_file"
  fi
  if ! grep -q '^NAS_WORKSPACE_CLEANUP_MODE=' "$env_file" 2>/dev/null; then
    echo "NAS_WORKSPACE_CLEANUP_MODE=1" >> "$env_file"
  fi
  if ! grep -q '^NAS_WORKSPACE_CLEANUP_TTL_SECONDS=' "$env_file" 2>/dev/null; then
    echo "NAS_WORKSPACE_CLEANUP_TTL_SECONDS=86400" >> "$env_file"
  fi
  if ! grep -q '^AGENT_TOOLS_HOME=' "$env_file" 2>/dev/null; then
    echo "AGENT_TOOLS_HOME=${NAS_DEFAULT_AGENT_TOOLS_HOME}" >> "$env_file"
  fi
  set_env_key_if_legacy_value NEXUSGEN_AGENT_HOME /var/lib/nas/intelligent-agent "$NAS_DEFAULT_AGENT_RUNTIME_HOME"
  set_env_key_if_legacy_value NEXUSGEN_AGENT_WORKSPACE_DIR /var/lib/nas/intelligent-agent/workspaces "$NAS_DEFAULT_AGENT_WORKSPACE_DIR"
  set_env_key_if_legacy_value NEXUSGEN_AGENT_ATTACHMENT_DIR /var/lib/nas/intelligent-agent/attachments "$NAS_DEFAULT_AGENT_ATTACHMENT_DIR"
  set_env_key_if_legacy_value AGENT_TOOLS_HOME /var/lib/nas/agent-tools-system "$NAS_DEFAULT_AGENT_TOOLS_HOME"
  if ! grep -q '^AGENT_TOOLS_SOCKET_PATH=' "$env_file" 2>/dev/null; then
    echo "AGENT_TOOLS_SOCKET_PATH=${NAS_RUN_DIR:-/run/nas}/agent-tools-system/agent.sock" >> "$env_file"
  fi
  if ! grep -q '^AGENT_TOOLS_SERVICE_NAME=' "$env_file" 2>/dev/null; then
    echo "AGENT_TOOLS_SERVICE_NAME=agent-tools" >> "$env_file"
  fi
  if ! grep -q '^CHAT_API_BASE_URL=' "$env_file" 2>/dev/null; then
    echo "CHAT_API_BASE_URL=http+unix://${NAS_RUN_DIR:-/run/nas}/ai-gateway.sock:/v1" >> "$env_file"
  fi
  if ! grep -q '^AI_GATEWAY_UNIX_SOCKET=' "$env_file" 2>/dev/null; then
    echo "AI_GATEWAY_UNIX_SOCKET=${NAS_RUN_DIR:-/run/nas}/ai-gateway.sock" >> "$env_file"
  fi
  if ! grep -q '^NEXUSGEN_AGENT_TRANSPORT=' "$env_file" 2>/dev/null; then
    echo "NEXUSGEN_AGENT_TRANSPORT=socket" >> "$env_file"
  fi
  if ! grep -q '^NEXUSGEN_AGENT_POLICIES_FILE=' "$env_file" 2>/dev/null; then
    echo "NEXUSGEN_AGENT_POLICIES_FILE=${NAS_CONFIG_DIR:-/etc/nas}/agent-policies.json" >> "$env_file"
  fi
  if ! grep -q '^NAS_ZFS_SCRUB_INTERVAL_DAYS=' "$env_file" 2>/dev/null; then
    echo "NAS_ZFS_SCRUB_INTERVAL_DAYS=30" >> "$env_file"
  fi

  # shellcheck disable=SC1090
  source "$env_file"

  if [[ ! -f "${NEXUSGEN_AGENT_POLICIES_FILE:-${NAS_CONFIG_DIR:-/etc/nas}/agent-policies.json}" ]]; then
    cat > "${NEXUSGEN_AGENT_POLICIES_FILE:-${NAS_CONFIG_DIR:-/etc/nas}/agent-policies.json}" <<'EOF'
{
  "chat": {
    "engine": "local-model",
    "maxSteps": 1,
    "maxToolCalls": 0,
    "tools": { "enabled": false },
    "memory": { "mode": "read-light" },
    "skills": { "enabled": false },
    "artifacts": { "enabled": false },
    "prompt": { "profile": "chat" }
  },
  "agent": {
    "engine": "local-agent",
    "maxSteps": 5,
    "maxToolCalls": 12,
    "tools": { "enabled": true },
    "memory": { "mode": "read-write" },
    "skills": { "enabled": true },
    "artifacts": { "enabled": true },
    "prompt": { "profile": "agent" }
  },
  "intelligent": {
    "engine": "local-agent",
    "maxSteps": 8,
    "maxToolCalls": 16,
    "tools": { "enabled": true },
    "memory": { "mode": "full" },
    "skills": { "enabled": true },
    "artifacts": { "enabled": true },
    "prompt": { "profile": "intelligent" }
  }
}
EOF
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
    "${NAS_THUMBNAIL_CACHE_DIR:-${NAS_STATE_DIR}/mm-index/thumbnails}" \
    "${NEXUSGEN_AGENT_HOME:-$NAS_DEFAULT_AGENT_RUNTIME_HOME}" \
    "${NEXUSGEN_AGENT_WORKSPACE_DIR:-$NAS_DEFAULT_AGENT_WORKSPACE_DIR}" \
    "${NEXUSGEN_AGENT_ATTACHMENT_DIR:-$NAS_DEFAULT_AGENT_ATTACHMENT_DIR}" \
    "${NEXUSGEN_GENERATED_DIR:-$NAS_DEFAULT_AGENT_GENERATED_DIR}" \
    "${AGENT_TOOLS_HOME:-$NAS_DEFAULT_AGENT_TOOLS_HOME}" \
    "$(dirname "${AGENT_TOOLS_SOCKET_PATH:-${NAS_RUN_DIR}/agent-tools-system/agent.sock}")" \
    "$(dirname "${AI_GATEWAY_UNIX_SOCKET:-${NAS_RUN_DIR}/ai-gateway.sock}")"

  chmod 0755 "${NAS_CONFIG_DIR}" "${NAS_STATE_DIR}" "${NAS_LOG_DIR}" "${NAS_RUN_DIR}" "${NAS_INIT_ROOT}" || true
  chmod 0700 "${NAS_SECRETS_DIR}" "${NAS_SECRETS_DIR}/certs" "${NAS_SECRETS_DIR}/keys" "${NAS_SECRETS_DIR}/iroh" "${NAS_IDENTITY_ROOT}" || true
}

configure_docker_registry_credentials() {
  local registry="${NAS_DOCKER_REGISTRY_HOST:-docker1.nexusgen.one}"
  local username="${NAS_DOCKER_REGISTRY_USERNAME:-robot\$nas_pull}"
  local password="${NAS_DOCKER_REGISTRY_PASSWORD:-}"
  local password_file="${NAS_DOCKER_REGISTRY_PASSWORD_FILE:-}"
  local secrets_dir="${NAS_SECRETS_DIR:-/secret}"
  local config_dir="${NAS_CONFIG_DIR:-/etc/nas}"
  local credentials_file="${secrets_dir}/docker-registries.json"
  local compatibility_credentials_file="${config_dir}/docker-registries.json"

  registry="$(printf '%s' "${registry}" | tr -d '\r' | xargs)"
  username="$(printf '%s' "${username}" | tr -d '\r' | xargs)"
  if [[ -z "${password}" && -n "${password_file}" && -f "${password_file}" ]]; then
    password="$(head -n 1 "${password_file}" | tr -d '\r\n')"
  fi
  if [[ -z "${registry}" || -z "${username}" || -z "${password}" ]]; then
    if [[ -f "${credentials_file}" ]]; then
      chmod 0600 "${credentials_file}" 2>/dev/null || true
      log "docker registry credentials already present: ${credentials_file}"
      return 0
    fi
    if [[ -f "${compatibility_credentials_file}" ]]; then
      mkdir -p "${secrets_dir}"
      chmod 0700 "${secrets_dir}" 2>/dev/null || true
      cp "${compatibility_credentials_file}" "${credentials_file}"
      chmod 0600 "${credentials_file}" 2>/dev/null || true
      log "docker registry credentials migrated from ${compatibility_credentials_file} to ${credentials_file}"
      return 0
    fi
    log "docker registry credentials not configured; set NAS_DOCKER_REGISTRY_PASSWORD or NAS_DOCKER_REGISTRY_PASSWORD_FILE to create ${credentials_file}"
    return 0
  fi

  mkdir -p "${secrets_dir}"
  chmod 0700 "${secrets_dir}" 2>/dev/null || true
  NAS_DOCKER_REGISTRY_PASSWORD_VALUE="${password}" python3 - "${credentials_file}" "${registry}" "${username}" <<'PY'
import json
import os
import sys
from pathlib import Path

path = Path(sys.argv[1])
host = sys.argv[2].strip()
username = sys.argv[3].strip()
password = os.environ.get("NAS_DOCKER_REGISTRY_PASSWORD_VALUE", "")

data = {}
if path.exists():
    with path.open("r", encoding="utf-8") as handle:
        content = handle.read().strip()
        if content:
            data = json.loads(content)
if not isinstance(data, dict):
    data = {}

registries = data.get("registries")
if not isinstance(registries, list):
    registries = []

next_registries = []
replaced = False
for item in registries:
    if not isinstance(item, dict):
        continue
    if str(item.get("host") or "").strip() == host:
        item = {"host": host, "username": username, "password": password}
        replaced = True
    next_registries.append(item)
if not replaced:
    next_registries.append({"host": host, "username": username, "password": password})

data["registries"] = next_registries
path.parent.mkdir(parents=True, exist_ok=True)
tmp = path.with_suffix(path.suffix + ".tmp")
with tmp.open("w", encoding="utf-8") as handle:
    json.dump(data, handle, indent=2, ensure_ascii=False)
    handle.write("\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
os.chmod(path, 0o600)
PY
  unset NAS_DOCKER_REGISTRY_PASSWORD_VALUE
  log "docker registry credentials written: ${credentials_file} host=${registry}"

  if command -v docker >/dev/null 2>&1; then
    if systemctl is-active --quiet docker.service 2>/dev/null || docker info >/dev/null 2>&1; then
      verify_docker_registry_pull_contract "${registry}" "${username}" "${password}"
      if ! printf '%s\n' "${password}" | docker login "${registry}" -u "${username}" --password-stdin >/dev/null 2>&1; then
        warn "docker login failed for registry ${registry}; credentials file is still written"
      fi
    fi
  fi
}

verify_docker_registry_pull_contract() {
  local registry="$1"
  local username="$2"
  local password="$3"
  [[ -n "${registry}" ]] || return 0

  local -a images=(
    "${MM_DOCKER_ALPINE_IMAGE:-}"
    "${MM_DOCKER_PYTHON_IMAGE:-}"
    "${MM_DOCKER_DEBIAN_IMAGE:-}"
    "${AGENT_TOOLS_SYSTEM_BASE_IMAGE:-}"
  )
  if install_uses_ai_docker_runtime; then
    images+=(
      "${AI_LLM_BUILD_BASE_IMAGE:-}"
      "${AI_EMBED_IMAGE:-}"
    )
  fi
  local image image_payload=""
  local -A checked=()
  for image in "${images[@]}"; do
    [[ -n "${image}" ]] || continue
    [[ "${image}" == "${registry}/"* ]] || continue
    [[ -z "${checked[$image]+x}" ]] || continue
    checked[$image]=1
    image_payload+="${image}"$'\n'
  done
  [[ -n "${image_payload}" ]] || return 0

  NAS_DOCKER_REGISTRY_VERIFY_IMAGES="${image_payload}" \
  NAS_DOCKER_REGISTRY_VERIFY_PASSWORD="${password}" \
    python3 - "${registry}" "${username}" <<'PY'
import base64
import json
import os
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request

registry = sys.argv[1].strip()
username = sys.argv[2].strip()
password = os.environ.get("NAS_DOCKER_REGISTRY_VERIFY_PASSWORD", "")
images = [line.strip() for line in os.environ.get("NAS_DOCKER_REGISTRY_VERIFY_IMAGES", "").splitlines() if line.strip()]
timeout_seconds = 15
ctx = ssl.create_default_context()


def fail(message: str) -> None:
    print(message, file=sys.stderr)
    raise SystemExit(1)


def parse_image(image):
    prefix = registry + "/"
    if not image.startswith(prefix):
        raise ValueError(f"image is not under registry {registry}: {image}")
    ref = image[len(prefix):]
    last_slash = ref.rfind("/")
    last_colon = ref.rfind(":")
    if last_colon > last_slash:
        return ref[:last_colon], ref[last_colon + 1:]
    return ref, "latest"


def request(url, method="GET", headers=None, read_body=True):
    req = urllib.request.Request(url, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout_seconds, context=ctx) as resp:
            return resp.status, dict(resp.headers), resp.read() if read_body else b""
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers), exc.read(800) if read_body else b""
    except Exception as exc:
        fail(f"[install] Docker registry pull contract check failed: {type(exc).__name__}: {exc}")


basic = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
accept = ", ".join([
    "application/vnd.docker.distribution.manifest.v2+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.oci.image.index.v1+json",
])

for image in images:
    try:
        repo, tag = parse_image(image)
    except ValueError as exc:
        fail(f"[install] Docker registry pull contract check failed: {exc}")

    token_url = "https://" + registry + "/service/token?" + urllib.parse.urlencode({
        "service": "harbor-registry",
        "scope": f"repository:{repo}:pull",
    })
    status, _, body = request(token_url, headers={"Authorization": "Basic " + basic})
    if status != 200:
        fail(
            f"[install] Docker registry pull contract failed for {image}: token status={status}. "
            f"Fix Harbor robot permissions or registry token endpoint for {registry}."
        )
    try:
        token = json.loads(body.decode("utf-8")).get("token")
    except Exception as exc:
        fail(f"[install] Docker registry pull contract failed for {image}: invalid token response: {exc}")
    if not token:
        fail(f"[install] Docker registry pull contract failed for {image}: empty token")

    manifest_url = f"https://{registry}/v2/{repo}/manifests/{tag}"
    status, headers, body = request(
        manifest_url,
        method="HEAD",
        headers={"Authorization": "Bearer " + token, "Accept": accept},
        read_body=False,
    )
    if status != 200:
        fail(
            f"[install] Docker registry pull contract failed for {image}: manifest status={status}. "
            f"Fix Harbor repository/tag availability or edge proxy for {registry}."
        )
    digest = headers.get("Docker-Content-Digest") or headers.get("docker-content-digest")
    if not digest:
        fail(f"[install] Docker registry pull contract failed for {image}: manifest digest header missing")
PY
  unset NAS_DOCKER_REGISTRY_VERIFY_IMAGES NAS_DOCKER_REGISTRY_VERIFY_PASSWORD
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

ensure_docker_image_available_with_fallback() {
  local image="$1"
  local fallback_image=""
  [[ -n "$image" ]] || return 0
  command -v docker >/dev/null 2>&1 || return 0
  if docker image inspect "$image" >/dev/null 2>&1; then
    return 0
  fi
  if docker pull "$image"; then
    return 0
  fi
  fallback_image="$(dockerhub_fallback_image "$image" || true)"
  if [[ -n "$fallback_image" ]]; then
    warn "primary Docker pull failed for ${image}; try fallback ${fallback_image}"
    if docker pull "$fallback_image"; then
      docker tag "$fallback_image" "$image"
      return 0
    fi
  fi
  return 1
}

ensure_default_storaged_layout() {
  local cfg_path="${NAS_STORAGED_CONFIG_PATH:-/etc/nas/nas_storaged.json}"
  mkdir -p "$(dirname "$cfg_path")" "$NAS_DEFAULT_WEED_MOUNT_HOST" "$NAS_DEFAULT_AI_MODEL_DIR" "$NAS_DEFAULT_AI_WORKSPACE_ROOT"
  if [[ ! -f "$cfg_path" ]]; then
    cat > "$cfg_path" <<'EOF'
{
  "version": 1,
  "weed_bin": "/usr/local/bin/weed",
  "port_range": { "start": 19000, "end": 29999 },
  "pools": []
}
EOF
  fi
  python3 - "$cfg_path" "$NAS_DEFAULT_WEED_MOUNT_HOST" <<'PY'
import json
import sys

path = sys.argv[1]
mount_dir = sys.argv[2]
with open(path, "r", encoding="utf-8") as f:
    cfg = json.load(f)

cfg["version"] = 1
cfg.setdefault("weed_bin", "/usr/local/bin/weed")
cfg.setdefault("port_range", {"start": 19000, "end": 29999})

pools = cfg.get("pools")
if not isinstance(pools, list):
    pools = []

canonical = {
    "id": "tank",
    "root_dir": "/tank",
    "data_dir": "/tank/seaweedfs",
    "mount_dir": mount_dir,
    "enabled": True,
    "collection": "default",
    "allow_others": True,
    "cache_capacity_mb": 128,
    "volume_max": 64,
    "volume_free_warn": 2,
    "dir_auto_create": True,
    "peers": "none",
    "ports": {"master": 9333, "volume": 18080, "filer": 18888},
}

found = False
cleaned = []
for pool in pools:
    if not isinstance(pool, dict):
        continue
    if pool.get("id") == "tank":
        pool.update(canonical)
        found = True
    cleaned.append(pool)
if not found:
    cleaned.insert(0, canonical)
cfg["pools"] = cleaned

tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(cfg, f, ensure_ascii=False, indent=2)
    f.write("\n")
import os
os.replace(tmp, path)
PY
  chmod 0644 "$cfg_path" || true
}

restart_default_storaged_pool_units() {
  systemctl daemon-reload || true
  if systemctl list-unit-files seaweedfs-tank-mount.service >/dev/null 2>&1; then
    systemctl stop seaweedfs-tank-mount.service || true
  fi
  sleep 1
  if findmnt -rn /data/tank >/dev/null 2>&1; then
    umount /data/tank >/dev/null 2>&1 || umount -l /data/tank >/dev/null 2>&1 || warn "failed to unmount stale /data/tank"
  fi
  if findmnt -rn /mnt/tank >/dev/null 2>&1; then
    umount /mnt/tank >/dev/null 2>&1 || umount -l /mnt/tank >/dev/null 2>&1 || warn "failed to unmount legacy /mnt/tank"
  fi
  mkdir -p "$NAS_DEFAULT_WEED_MOUNT_HOST" || true
  if systemctl list-unit-files seaweedfs-tank-server.service >/dev/null 2>&1; then
    systemctl restart seaweedfs-tank-server.service || warn "restart seaweedfs-tank-server.service failed"
  fi
  if systemctl list-unit-files seaweedfs-tank-mount.service >/dev/null 2>&1; then
    systemctl start seaweedfs-tank-mount.service || warn "start seaweedfs-tank-mount.service failed"
  fi
  mkdir -p "$NAS_DEFAULT_AI_MODEL_DIR" "$NAS_DEFAULT_AI_WORKSPACE_ROOT" "$NAS_DEFAULT_DOCKER_WORKSPACE_ROOT" || true
  if findmnt -rn /mnt/tank >/dev/null 2>&1; then
    umount /mnt/tank >/dev/null 2>&1 || umount -l /mnt/tank >/dev/null 2>&1 || warn "legacy /mnt/tank still mounted"
  fi
}

cleanup_legacy_seaweedfs_execstart_dropins() {
  local pool_id="${1:-tank}"
  local role unit dir dropin
  for role in server mount; do
    unit="seaweedfs-${pool_id}-${role}.service"
    dir="/etc/systemd/system/${unit}.d"
    [[ -d "$dir" ]] || continue
    for dropin in 20-data-dir-var.conf override.conf; do
      rm -f "$dir/$dropin"
    done
    rmdir "$dir" 2>/dev/null || true
  done
  systemctl daemon-reload >/dev/null 2>&1 || true
}

cleanup_legacy_storaged_test_units() {
  command -v systemctl >/dev/null 2>&1 || return 0
  local unit
  while IFS= read -r unit; do
    [[ -n "$unit" ]] || continue
    systemctl disable --now "$unit" >/dev/null 2>&1 || true
    rm -f "/etc/systemd/system/$unit" "/usr/lib/systemd/system/$unit" "/lib/systemd/system/$unit"
  done < <(
    systemctl list-unit-files --no-legend 'seaweedfs-test*.service' 'nas-storaged-test*.service' 2>/dev/null \
      | awk '{print $1}' \
      | sort -u
  )
  systemctl daemon-reload >/dev/null 2>&1 || true
}

cleanup_legacy_openclaw_unit() {
  command -v systemctl >/dev/null 2>&1 || return 0
  local unit="/etc/systemd/system/nas-openclaw.service"
  [[ -f "$unit" ]] || return 0
  if grep -Eq 'WorkingDirectory=.*openclaw|manage-openclaw' "$unit" \
    && ! find "$BUNDLE_ROOT" "$APPS_DIR" -iname '*openclaw*' -print -quit 2>/dev/null | grep -q .; then
    log "disabling stale nas-openclaw.service (not part of this bundle)"
    systemctl disable --now nas-openclaw.service >/dev/null 2>&1 || true
    systemctl reset-failed nas-openclaw.service >/dev/null 2>&1 || true
  fi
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
  src="$BUNDLE_ROOT/scripts/repair-memory-index-schema.sh"
  if [[ -f "$src" ]]; then
    install -m 0755 "$src" /usr/local/sbin/nas-repair-memory-index-schema
    log "installed memory-index schema repair tool: /usr/local/sbin/nas-repair-memory-index-schema"
  fi

  cat > /etc/systemd/system/nas-index-maintenance.service <<'EOF'
[Unit]
Description=NAS index maintenance
After=nas-mm-docker.service nas-infra-qdrant.service
Wants=nas-mm-docker.service nas-infra-qdrant.service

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

install_workspace_cleanup_tools() {
  local src="$BUNDLE_ROOT/scripts/nas-workspace-cleanup.sh"
  if [[ ! -f "$src" ]]; then
    warn "missing workspace cleanup runner: $src"
    return 0
  fi

  install -m 0755 "$src" /usr/local/sbin/nas-workspace-cleanup
  log "installed workspace cleanup runner: /usr/local/sbin/nas-workspace-cleanup"

  cat > /etc/systemd/system/nas-workspace-cleanup.service <<'EOF'
[Unit]
Description=NAS agent workspace cleanup
After=local-fs.target

[Service]
Type=oneshot
EnvironmentFile=-/etc/nas/nas.env
ExecStart=/usr/local/sbin/nas-workspace-cleanup
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
EOF

  cat > /etc/systemd/system/nas-workspace-cleanup.timer <<'EOF'
[Unit]
Description=Run NAS agent workspace cleanup daily

[Timer]
OnCalendar=*-*-* 04:50:00
RandomizedDelaySec=45m
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

install_amdgpu_stability_profile() {
  local src="$BUNDLE_ROOT/scripts/apply-amdgpu-stability.sh"
  if [[ ! -f "$src" ]]; then
    warn "missing AMDGPU stability runner: $src"
    return 0
  fi

  install -m 0755 "$src" /usr/local/sbin/nas-apply-amdgpu-stability
  log "installed AMDGPU stability runner: /usr/local/sbin/nas-apply-amdgpu-stability"
  /usr/local/sbin/nas-apply-amdgpu-stability || warn "AMDGPU stability profile apply failed"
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

assert_no_service_registry_unit_ref() {
  local unit_path="$1"
  local unit_name
  unit_name="$(basename "$unit_path")"
  [[ -f "$unit_path" ]] || { echo "[install] required systemd unit missing: $unit_path" >&2; exit 1; }
  if grep -q 'nas-service-registry\.service' "$unit_path"; then
    echo "[install] invalid $unit_name: nas-service-registry.service is not installed by NAS" >&2
    echo "[install] rebuild the offline bundle; registry-owned modules must depend on nas-root.service" >&2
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
    echo "[$log_prefix] rebuild the offline bundle from the current source before installing" >&2
    exit 1
  fi
}

assert_nas_root_ordered_systemd_unit() {
  local unit_path="$1"
  assert_no_service_registry_unit_ref "$unit_path"
  for key in Requires After; do
    assert_unit_has_dependency "$unit_path" "$key" "nas-root.service" "install"
  done
}

assert_nas_root_bound_systemd_unit() {
  local unit_path="$1"
  assert_nas_root_ordered_systemd_unit "$unit_path"
  for key in BindsTo PartOf; do
    assert_unit_has_dependency "$unit_path" "$key" "nas-root.service" "install"
  done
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
  if command -v pnpm >/dev/null 2>&1; then
    pnpm config set registry "$NPM_REGISTRY" --global
  fi
}

install_base_dependencies() {
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  # python3: required by ai-system/scripts/ai-module-common.sh (compose ps JSON checks; optional remote-config JSON)
  # systemd-sysv (or systemd): required for systemd units/timers.
  # ffmpeg: required by playback-control-module and some MM flows
  # sqlite3: required by db-init and module schema repair scripts.
  apt-get install -y curl wget ca-certificates gnupg lsb-release jq tar xz-utils unzip avahi-daemon avahi-utils build-essential apt-transport-https python3 ffmpeg sqlite3 systemd-sysv || apt-get install -y curl wget ca-certificates gnupg lsb-release jq tar xz-utils unzip avahi-daemon avahi-utils build-essential apt-transport-https python3 ffmpeg sqlite3 systemd

  # Kernel headers are needed for some drivers/filesystems (e.g. ZFS DKMS or vendor drivers).
  # On minimal Debian images, headers package may not exist for the running kernel; do not fail install.
  apt-get install -y "linux-headers-$(uname -r)" || warn "linux headers not installed for $(uname -r); continue"
  apt-get install -y firmware-amd-graphics || warn "firmware-amd-graphics not installed; continue"
}

install_jellyfin_ffmpeg() {
  if [[ -x /usr/lib/jellyfin-ffmpeg/ffmpeg && -x /usr/lib/jellyfin-ffmpeg/ffprobe ]]; then
    log "jellyfin ffmpeg already installed"
    return 0
  fi

  local codename keyring list_file
  codename="$(. /etc/os-release && printf '%s' "${VERSION_CODENAME:-}")"
  if [[ -z "$codename" ]]; then
    echo "[install] cannot determine VERSION_CODENAME for Jellyfin ffmpeg repository" >&2
    exit 1
  fi

  keyring="/etc/apt/keyrings/jellyfin.gpg"
  list_file="/etc/apt/sources.list.d/jellyfin.list"
  install -d -m 0755 /etc/apt/keyrings
  if [[ ! -s "$keyring" ]]; then
    curl -fsSL https://repo.jellyfin.org/jellyfin_team.gpg.key \
      | gpg --dearmor --yes -o "$keyring"
  fi

  cat > "$list_file" <<EOF
deb [arch=$(dpkg --print-architecture) signed-by=${keyring}] https://repo.jellyfin.org/debian ${codename} main
EOF

  apt-get update
  apt-get install -y --no-install-recommends jellyfin-ffmpeg7

  if [[ ! -x /usr/lib/jellyfin-ffmpeg/ffmpeg || ! -x /usr/lib/jellyfin-ffmpeg/ffprobe ]]; then
    echo "[install] jellyfin-ffmpeg7 installed but expected binaries are missing under /usr/lib/jellyfin-ffmpeg" >&2
    exit 1
  fi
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
    systemctl unmask zfs-load-module.service zfs-import-cache.service zfs-mount.service zfs-share.service >/dev/null 2>&1 || true
    systemctl reset-failed zfs-load-module.service zfs-import-cache.service zfs-mount.service zfs-share.service >/dev/null 2>&1 || true
    return 0
  fi

  warn "zfs kernel module not available on this kernel, continue without ZFS"
  # Avoid repeated boot-time noise when module is unavailable, without masking
  # distribution-owned ZFS units. Masking makes optional storage support look
  # like a hard system failure and can survive later kernel/ZFS repairs.
  systemctl disable --now zfs-load-module.service zfs-import-cache.service zfs-mount.service zfs-share.service >/dev/null 2>&1 || true
  systemctl reset-failed zfs-load-module.service zfs-import-cache.service zfs-mount.service zfs-share.service >/dev/null 2>&1 || true
}

cleanup_legacy_nginx_static_81() {
  local avail="/etc/nginx/sites-available/nas-static-81.conf"
  local en="/etc/nginx/sites-enabled/nas-static-81.conf"
  if [[ -e "$avail" || -L "$en" ]]; then
    log "removing legacy nginx static site on port 81"
    rm -f "$en" "$avail"
    if command -v nginx >/dev/null 2>&1 && systemctl is-active --quiet nginx.service 2>/dev/null; then
      nginx -t >/dev/null 2>&1 && systemctl reload nginx.service 2>/dev/null || true
    fi
  fi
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

ensure_pnpm() {
  ensure_cmd npm
  local package_manager pnpm_version
  package_manager="$(node -e 'const p=require(process.argv[1]); process.stdout.write(String(p.packageManager || ""))' "$APPS_DIR/nexusgen-server/package.json")"
  if [[ "$package_manager" != "pnpm@10.30.3" ]]; then
    echo "[install][error] invalid NexusGen server packageManager: ${package_manager:-missing} (expected pnpm@10.30.3)" >&2
    exit 1
  fi
  pnpm_version="${package_manager#pnpm@}"
  if [[ -n "${PNPM_VERSION:-}" && "${PNPM_VERSION:-}" != "$pnpm_version" ]]; then
    echo "[install][error] PNPM_VERSION=${PNPM_VERSION:-} conflicts with bundle packageManager=$package_manager" >&2
    exit 1
  fi
  resolve_nexusgen_pnpm_command \
    "$pnpm_version" \
    "$INSTALL_ROOT/.installer-tools/pnpm-$pnpm_version" \
    "$NPM_REGISTRY"
  log "NexusGen pnpm command ready: $(run_nexusgen_pnpm --version)"
}

ensure_pm2_startup_for_root() {
  # install.sh is expected to run as root. Persist PM2 process list across reboots.
  if ! command -v pm2 >/dev/null 2>&1; then
    warn "pm2 not found; skip pm2 startup registration"
    return 0
  fi

  pm2 startup systemd -u root --hp /root >/dev/null 2>&1 || warn "pm2 startup registration failed"
}

install_pm2_log_management() {
  log "installing PM2 log management"
  install -d -m 0755 /var/log/nas /var/log/nas/pm2

  cat >/etc/logrotate.d/nas-pm2 <<'EOF'
/var/log/nas/pm2/*.log {
  daily
  size 100M
  rotate 14
  missingok
  notifempty
  compress
  delaycompress
  copytruncate
  create 0640 root root
}
EOF
  chmod 0644 /etc/logrotate.d/nas-pm2

  cat >/etc/systemd/system/nas-pm2-logs.service <<'EOF'
[Unit]
Description=NAS PM2 application log journal bridge
After=pm2-root.service

[Service]
Type=simple
ExecStart=/bin/sh -lc 'install -d -m 0755 /var/log/nas/pm2; touch /var/log/nas/pm2/nas-backend-out.log /var/log/nas/pm2/nas-backend-error.log /var/log/nas/pm2/nexusgen-edge-proxy-out.log /var/log/nas/pm2/nexusgen-edge-proxy-error.log; exec /usr/bin/tail -n 0 -F /var/log/nas/pm2/nas-backend-out.log /var/log/nas/pm2/nas-backend-error.log /var/log/nas/pm2/nexusgen-edge-proxy-out.log /var/log/nas/pm2/nexusgen-edge-proxy-error.log'
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 /etc/systemd/system/nas-pm2-logs.service
  systemctl daemon-reload || warn "systemd daemon-reload failed after PM2 log service install"
  systemctl enable nas-pm2-logs.service >/dev/null 2>&1 || warn "enable nas-pm2-logs.service failed"
  systemctl restart nas-pm2-logs.service >/dev/null 2>&1 || warn "restart nas-pm2-logs.service failed"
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
    systemctl enable --now docker.service >/dev/null 2>&1 || systemctl restart docker.service >/dev/null 2>&1 || true
    if ! docker compose version >/dev/null 2>&1 && ! command -v docker-compose >/dev/null 2>&1; then
      log "docker compose not found; installing compose plugin"
      apt-get update >/dev/null 2>&1 || true
      apt-get install -y docker-compose-plugin >/dev/null 2>&1 || apt-get install -y docker-compose >/dev/null 2>&1 || true
    fi
    return 0
  fi

  case "${INSTALL_DOCKER_IF_MISSING}" in
    0|false|no)
      warn "docker not found; INSTALL_DOCKER_IF_MISSING=${INSTALL_DOCKER_IF_MISSING} so skip docker install"
      return 0
      ;;
  esac

  log "docker not found; installing docker (best-effort)"
  install_docker || {
    echo "[install] docker install failed; intelligent agent runtime requires docker" >&2
    exit 1
  }
  # Configure registry mirrors only when docker exists.
  if command -v docker >/dev/null 2>&1; then
    setup_docker_mirror_cn || true
    systemctl enable --now docker.service >/dev/null 2>&1 || systemctl restart docker.service >/dev/null 2>&1 || true
  else
    echo "[install] docker command still missing after install" >&2
    exit 1
  fi
}

validate_bundle_layout() {
  local arch
  arch="$(arch_to_go "$(uname -m)")"
  must_exist "$APPS_DIR/nexusgen-server/dist"
  if ! validate_nexusgen_server_pnpm_contract "$APPS_DIR/nexusgen-server"; then
    echo "[install][error] invalid NexusGen server pnpm/OpenClaw bundle contract" >&2
    exit 1
  fi
  must_exist "$APPS_DIR/edge-proxy/dist"
  must_exist "$APPS_DIR/edge-proxy/package.json"
  must_exist "$APPS_DIR/edge-proxy/package-lock.json"
  must_exist "$BUNDLE_ROOT/scripts/nas-error-log-wrapper.py"
  must_exist "$BUNDLE_ROOT/scripts/install-download-gateway.sh"
  must_exist "$DOWNLOADS_DIR/transmission-4.1.2.tar.xz"
  # Optional: static web assets (nexusgen client) served by nexusgen-server from NAS_WEB_STATIC_ROOT.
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
  if install_uses_ai_ovms_runtime; then
    must_exist "$APPS_DIR/intel-ovms/install-intel-ovms.sh"
    must_exist "$APPS_DIR/intel-ovms/run-ovms.sh"
    must_exist "$APPS_DIR/intel-ovms/wait-ovms.sh"
    must_exist "$APPS_DIR/intel-ovms/warmup-ovms.sh"
    must_exist "$APPS_DIR/intel-ovms/ovms-openai-proxy.py"
    must_exist "$APPS_DIR/intel-ovms/ovms.env"
    must_exist "$APPS_DIR/intel-ovms/systemd/nas-ai-ovms.service"
    must_exist "$APPS_DIR/intel-ovms/systemd/nas-ai-ovms-proxy.service"
    must_exist "$APPS_DIR/intel-ovms/genai-npu-shim.py"
    must_exist "$APPS_DIR/intel-ovms/run-genai-npu.sh"
    must_exist "$APPS_DIR/intel-ovms/install-genai-npu.sh"
    must_exist "$APPS_DIR/intel-ovms/systemd/nas-ai-genai-npu.service"
    must_exist "$APPS_DIR/intel-ovms/artifacts/ovms_ubuntu24_2026.2.1_python_off.tar.gz"
    must_exist "$APPS_DIR/intel-ovms/artifacts/linux-npu-driver-v1.33.0-ubuntu2404.tar.gz"
  fi

  # nas-mm runtime is Docker + Unix sockets. The compose stack must not publish ports.
  must_exist "$APPS_DIR/nas-mm-docker/install-mm-docker.sh"

  # intelligent agent sidecar is Docker-first and socket-only.
  must_exist "$APPS_DIR/agent-tools-system/docker-compose.yml"
  must_exist "$APPS_DIR/agent-tools-system/Dockerfile"
  must_exist "$APPS_DIR/agent-tools-system/package.json"
  must_exist "$APPS_DIR/agent-tools-system/package-lock.json"
  must_exist "$APPS_DIR/agent-tools-system/dist/index.js"

  must_exist "$APPS_DIR/file-gateway/bin"
  must_exist "$APPS_DIR/file-gateway/config/config.json"
  must_exist "$APPS_DIR/file-gateway/deploy/systemd/nas-file-gateway.service"
  must_exist "$APPS_DIR/playback-control/bin"
  must_exist "$APPS_DIR/playback-control/config/config.json"
  must_exist "$APPS_DIR/playback-control/deploy/systemd/nas-playback-control.service"
  assert_nas_root_bound_systemd_unit "$APPS_DIR/playback-control/deploy/systemd/nas-playback-control.service"
  must_exist "$APPS_DIR/media-metadata/bin"
  must_exist "$APPS_DIR/media-metadata/config/config.json"
  must_exist "$APPS_DIR/media-metadata/deploy/systemd/nas-media-metadata.service"
  assert_nas_root_ordered_systemd_unit "$APPS_DIR/media-metadata/deploy/systemd/nas-media-metadata.service"
  must_exist "$APPS_DIR/observability/bin"
  must_exist "$APPS_DIR/observability/config/config.json"
  must_exist "$APPS_DIR/observability/deploy/systemd/nas-observability.service"
  assert_nas_root_ordered_systemd_unit "$APPS_DIR/observability/deploy/systemd/nas-observability.service"
  must_exist "$APPS_DIR/audit/bin"
  must_exist "$APPS_DIR/audit/config/config.json"
  must_exist "$APPS_DIR/audit/deploy/systemd/nas-audit.service"
  assert_nas_root_ordered_systemd_unit "$APPS_DIR/audit/deploy/systemd/nas-audit.service"

  must_exist "$BIN_DIR/nas-root-linux-$arch"
  must_exist "$BIN_DIR/nas-user-linux-$arch"
  must_exist "$BIN_DIR/nas-client-agent-linux-$arch"
}

install_bundled_binaries() {
  local arch
  arch="$(arch_to_go "$(uname -m)")"

  if [[ -x "$BIN_DIR/iroh" ]]; then
    install -m 0755 "$BIN_DIR/iroh" /usr/local/bin/iroh
  else
    warn "iroh binary missing in bundle/bin/iroh"
  fi

  if [[ -x "$BIN_DIR/nas-client-agent-linux-$arch" ]]; then
    install -m 0755 "$BIN_DIR/nas-client-agent-linux-$arch" /usr/local/bin/nas-client-agent
  elif [[ -x "$BIN_DIR/nas-client-agent" ]]; then
    install -m 0755 "$BIN_DIR/nas-client-agent" /usr/local/bin/nas-client-agent
  else
    echo "[install] required nas-client-agent binary missing in bundle/bin/nas-client-agent-linux-$arch" >&2
    exit 1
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
      iroh|nas-client-agent|nas-client-agent-linux-*|"nas-root-linux-$arch"|"nas-user-linux-$arch")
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

deploy_node_apps() {
  log "deploying PM2 node apps"
  ensure_pnpm
  local app
  for app in edge-proxy nexusgen-server; do
    local src="$APPS_DIR/$app"
    local dst="$APP_ROOT/$app"
    if [[ ! -d "$src" ]]; then
      echo "[install][error] required node app missing: $src" >&2
      exit 1
    fi
    mkdir -p "$dst"

    rm -rf "$dst/dist" "$dst/patches"
    [[ "$app" != "edge-proxy" ]] || rm -rf "$dst/config"
    rm -f \
      "$dst/package.json" \
      "$dst/package-lock.json" \
      "$dst/pnpm-lock.yaml" \
      "$dst/pnpm-workspace.yaml" \
      "$dst/.node-app-input.sha256" \
      "$dst/pm2.config.cjs" \
      "$dst/runtime-bootstrap.cjs"
    cp -R "$src/." "$dst/"

    (
      cd "$dst"
      if [[ "$app" == "nexusgen-server" ]]; then
        run_nexusgen_pnpm install --prod --frozen-lockfile --prefer-offline --registry "$NPM_REGISTRY"
      else
        npm ci --omit=dev --prefer-offline --registry "$NPM_REGISTRY" --no-audit --no-fund
      fi
      if node -e "require.resolve('better-sqlite3')" >/dev/null 2>&1; then
        run_nexusgen_pnpm rebuild better-sqlite3
        node -e "require('better-sqlite3'); console.log('[install] better-sqlite3 native binding ok')"
      fi
    )
  done
}

deploy_nexusgen_client_web() {
  local src="$APPS_DIR/nexusgen-client/dist-local"
  if [[ ! -d "$src" ]]; then
    echo "[install][error] nexusgen client web assets missing: $src" >&2
    exit 1
  fi
  log "deploying nexusgen client web assets to $WEB_STATIC_ROOT"
  mkdir -p "$WEB_STATIC_ROOT"
  find "$WEB_STATIC_ROOT" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  cp -R "$src/." "$WEB_STATIC_ROOT/"
}

install_bundled_ai_model_artifacts() {
  local src="$APPS_DIR/ai-system/models"
  local dst="${NAS_AI_MODEL_DIR:-${NAS_AI_MODEL_ROOT_HOST:-$NAS_DEFAULT_AI_MODEL_DIR}}"
  mkdir -p "$dst"
  if [[ -d "$src" ]]; then
    log "installing bundled AI model artifacts"
    cp -R "$src/." "$dst/"
  fi
}

install_agent_tools_system_once() {
  local src="$APPS_DIR/agent-tools-system"
  local agent_tools_base_image="${AGENT_TOOLS_SYSTEM_BASE_IMAGE:-node:20-bookworm-slim}"
  if [[ ! -d "$src" ]]; then
    echo "[install][error] agent-tools-system bundle dir missing: $src" >&2
    exit 1
  fi
  log "deploying agent-tools-system Docker sidecar"
  rm -rf "$AGENT_TOOLS_APP_ROOT"
  mkdir -p "$AGENT_TOOLS_APP_ROOT"
  cp -R "$src/." "$AGENT_TOOLS_APP_ROOT/"

  cat > "$AGENT_TOOLS_APP_ROOT/runtime.env" <<EOF
NAS_SERVICE_REGISTRY_SOCKET=${NAS_SERVICE_REGISTRY_SOCKET:-${NAS_RUN_DIR:-/run/nas}/service-registry.sock}
AGENT_TOOLS_SERVICE_NAME=${AGENT_TOOLS_SERVICE_NAME:-agent-tools}
AGENT_TOOLS_SOCKET_PATH=${AGENT_TOOLS_SOCKET_PATH:-${NAS_RUN_DIR:-/run/nas}/agent-tools-system/agent.sock}
AGENT_TOOLS_HOME=${AGENT_TOOLS_HOME:-$NAS_DEFAULT_AGENT_TOOLS_HOME}
NEXUSGEN_FILE_GATEWAY_BASE_URL=${NEXUSGEN_FILE_GATEWAY_BASE_URL:-http+unix://${NAS_RUN_DIR:-/run/nas}/file-gateway.sock:/api/fs}
EOF

  cat > /etc/systemd/system/nas-agent-tools-system.service <<EOF
[Unit]
Description=NexusGen Agent Tools System (Docker)
After=network-online.target docker.service nas-root.service nas-file-gateway.service
Wants=network-online.target docker.service nas-root.service nas-file-gateway.service

[Service]
Type=oneshot
RemainAfterExit=yes
EnvironmentFile=-/etc/nas/nas.env
WorkingDirectory=$AGENT_TOOLS_APP_ROOT
ExecStart=/usr/bin/docker compose --env-file $AGENT_TOOLS_APP_ROOT/runtime.env -f $AGENT_TOOLS_APP_ROOT/docker-compose.yml up -d
ExecStop=/usr/bin/docker compose --env-file $AGENT_TOOLS_APP_ROOT/runtime.env -f $AGENT_TOOLS_APP_ROOT/docker-compose.yml down
TimeoutStartSec=120
TimeoutStopSec=45

[Install]
WantedBy=multi-user.target
EOF

  ensure_docker_image_available_with_fallback "$agent_tools_base_image" || {
    echo "[install][error] agent-tools base image unavailable: ${agent_tools_base_image}" >&2
    exit 1
  }
  ( cd "$AGENT_TOOLS_APP_ROOT" && docker build --build-arg "BASE_IMAGE=$agent_tools_base_image" -t nexusgen/agent-tools-system:latest . )
  systemctl daemon-reload
  systemctl enable nas-agent-tools-system.service
}

install_download_gateway_runtime() {
  local script="$BUNDLE_ROOT/scripts/install-download-gateway.sh"
  local gateway_base_image="${NAS_INFRA_BASE_IMAGE:-${MM_DOCKER_DEBIAN_IMAGE:-debian:bookworm-slim}}"
  local gateway_debian_mirror="${NAS_INFRA_DEBIAN_MIRROR:-${DEBIAN_APT_MIRROR:-}}"
  local gateway_debian_security_mirror="${NAS_INFRA_DEBIAN_SECURITY_MIRROR:-${DEBIAN_SECURITY_MIRROR:-}}"
  gateway_debian_mirror="${gateway_debian_mirror/#https:\/\//http://}"
  gateway_debian_security_mirror="${gateway_debian_security_mirror/#https:\/\//http://}"
  if [[ ! -f "$script" ]]; then
    echo "[install][error] download gateway installer missing: $script" >&2
    exit 1
  fi
  chmod +x "$script" 2>/dev/null || true
  log "installing download gateway runtimes"
  ensure_docker_image_available_with_fallback "$gateway_base_image" || {
    echo "[install][error] download gateway base image unavailable: ${gateway_base_image}" >&2
    exit 1
  }
  bash "$script" \
    --bundle-root "$BUNDLE_ROOT" \
    --install-root "$INSTALL_ROOT" \
    --db-path "${NAS_SQLITE_DB_PATH:-/var/lib/nas/db/nas.db}" \
    --staging-path "${NAS_STATE_DIR:-/var/lib/nas}/download-gateway/engine-staging" \
    --state-path "$INSTALL_ROOT/apps/download-gateway/state/transmission" \
    --base-image "$gateway_base_image" \
    --debian-apt-mirror "$gateway_debian_mirror" \
    --debian-security-mirror "$gateway_debian_security_mirror"
}

cleanup_legacy_docker_containers() {
  command -v docker >/dev/null 2>&1 || return 0
  local names=(
    nas-ai-gateway
    nas-ai-worker-cpu
    nas-ai-worker-gpu
    nas-ai-runtime
    nas-ai-llm-runtime
    nas-ai-embed-runtime
  )
  local existing=()
  local name
  for name in "${names[@]}"; do
    if docker ps -aq --filter "name=^/${name}$" | grep -q .; then
      existing+=( "$name" )
    fi
  done
  if (( ${#existing[@]} > 0 )); then
    docker rm -f "${existing[@]}" >/dev/null 2>&1 || true
  fi
}

cleanup_orphaned_mm_docker_containers() {
  command -v docker >/dev/null 2>&1 || return 0
  local names=(
    nas-mm-gateway
    core-meta-module
    context-gate-module
    thumbnail-module
    mm-index-module
    text-index-module
    memory-index-module
    face-pipeline-module
    face-model-service
    animal-pipeline-module
    animal-model-service
    video-pipeline-module
    doc-ocr-module
    doc-postprocess-module
  )
  local name service_id container_id
  for name in "${names[@]}"; do
    container_id="$(docker ps -aq --filter "name=^/${name}$" | head -n1 || true)"
    [[ -n "$container_id" ]] || continue
    service_id="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.service" }}' "$container_id" 2>/dev/null || true)"
    if [[ -z "$service_id" || "$service_id" == "<no value>" ]]; then
      docker rm -f "$container_id" >/dev/null 2>&1 || true
    fi
  done
}

deploy_ai_module() {
  # Before replacing on-disk files, make sure old runtime containers are gone.
  # Otherwise an older compose project may keep running with stale device/env options.
  cleanup_ai_runtime() {
    local old_root="$1"
    local project="${AI_COMPOSE_PROJECT_NAME:-nas-ai-system}"

    # Stop systemd unit first (it calls start/stop scripts).
    if command -v systemctl >/dev/null 2>&1; then
      systemctl disable --now nas-ai-module.service nas-ai-runtime.service nas-ai-runtime-watchdog.timer \
        nas-ai-ovms-proxy.service nas-ai-ovms.service nas-ai-gateway.service \
        nas-ai-worker-cpu.service nas-ai-worker-gpu.service nas-ai-worker-npu.service >/dev/null 2>&1 || true
      rm -f /etc/systemd/system/nas-ai-worker-npu.service \
        /etc/systemd/system/nas-ai-ovms.service \
        /etc/systemd/system/nas-ai-ovms-proxy.service 2>/dev/null || true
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

  if install_uses_ai_docker_runtime || install_uses_ai_ovms_runtime; then
    cleanup_ai_runtime "$AI_APP_ROOT"
  fi

  rm -rf "$AI_APP_ROOT"
  mkdir -p "$AI_APP_ROOT"
  cp -R "$APPS_DIR/ai-system/." "$AI_APP_ROOT/"
  if [[ -f "$AI_APP_ROOT/config/runtime.env" ]]; then
    sed -i \
      -e "s|^AI_LLM_BUILD_BASE_IMAGE=.*|AI_LLM_BUILD_BASE_IMAGE=${AI_LLM_BUILD_BASE_IMAGE}|" \
      -e "s|^AI_LLM_BUILD_APT_MIRROR=.*|AI_LLM_BUILD_APT_MIRROR=${AI_LLM_BUILD_APT_MIRROR}|" \
      -e "s|^AI_EMBED_IMAGE=.*|AI_EMBED_IMAGE=${AI_EMBED_IMAGE}|" \
      -e "s|^NAS_DOCKERHUB_FALLBACK_IMAGE_PREFIX=.*|NAS_DOCKERHUB_FALLBACK_IMAGE_PREFIX=${NAS_DOCKERHUB_FALLBACK_IMAGE_PREFIX}|" \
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
  AI_INSTALL_ROOT="$AI_APP_ROOT" \
    AI_ENABLE_DOCKER_RUNTIME="$ai_docker_runtime" \
    AI_INSTALL_SYSTEMD_START_MODE=defer \
    "$AI_APP_ROOT/scripts/install-systemd.sh"
}

deploy_intel_ovms_runtime() {
  install_uses_ai_ovms_runtime || return 0
  log "deploying bare-metal Intel OVMS runtime"
  local previous_model_kind=""
  local previous_model_source=""
  local previous_model_repository=""
  local previous_model_root=""
  local preserve_previous_model_source="0"
  if [[ -f "$INTEL_OVMS_APP_ROOT/ovms.env" ]]; then
    previous_model_kind="$(awk -F= '$1 == "AI_OVMS_MODEL_SOURCE_KIND" { print substr($0, index($0, "=") + 1) }' "$INTEL_OVMS_APP_ROOT/ovms.env" | tail -n1)"
    previous_model_source="$(awk -F= '$1 == "AI_OVMS_MODEL_SOURCE" { print substr($0, index($0, "=") + 1) }' "$INTEL_OVMS_APP_ROOT/ovms.env" | tail -n1)"
    previous_model_repository="$(awk -F= '$1 == "AI_OVMS_MODEL_REPOSITORY_PATH" { print substr($0, index($0, "=") + 1) }' "$INTEL_OVMS_APP_ROOT/ovms.env" | tail -n1)"
    previous_model_root="${previous_model_repository:-${NAS_AI_MODEL_DIR:-${NAS_AI_MODEL_ROOT_HOST:-$NAS_DEFAULT_AI_MODEL_DIR}}}"
    if [[ "$previous_model_kind" == "local" && -n "$previous_model_source" && -e "$previous_model_root/$previous_model_source" ]]; then
      preserve_previous_model_source="1"
    fi
  fi
  systemctl disable --now nas-ai-runtime.service nas-ai-runtime-watchdog.timer >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/nas-ai-runtime.service \
    /etc/systemd/system/nas-ai-runtime-watchdog.service \
    /etc/systemd/system/nas-ai-runtime-watchdog.timer
  rm -rf "$INTEL_OVMS_APP_ROOT"
  mkdir -p "$INTEL_OVMS_APP_ROOT"
  cp -R "$APPS_DIR/intel-ovms/." "$INTEL_OVMS_APP_ROOT/"
  sed -i "s|^AI_OVMS_INSTALL_ROOT=.*|AI_OVMS_INSTALL_ROOT=$INSTALL_ROOT/third_party/ovms|" "$INTEL_OVMS_APP_ROOT/ovms.env"
  if [[ "$preserve_previous_model_source" == "1" ]]; then
    log "preserving valid existing OVMS model source: $previous_model_root/$previous_model_source"
    sed -i \
      -e "s|^AI_OVMS_MODEL_SOURCE_KIND=.*|AI_OVMS_MODEL_SOURCE_KIND=$previous_model_kind|" \
      -e "s|^AI_OVMS_MODEL_SOURCE=.*|AI_OVMS_MODEL_SOURCE=$previous_model_source|" \
      -e "s|^AI_OVMS_MODEL_REPOSITORY_PATH=.*|AI_OVMS_MODEL_REPOSITORY_PATH=$previous_model_repository|" \
      "$INTEL_OVMS_APP_ROOT/ovms.env"
  fi
  sed -i "s|/opt/nas-stack/apps/intel-ovms|$INTEL_OVMS_APP_ROOT|g" "$INTEL_OVMS_APP_ROOT/systemd/"*.service
  chmod +x "$INTEL_OVMS_APP_ROOT/install-intel-ovms.sh" \
    "$INTEL_OVMS_APP_ROOT/run-ovms.sh" "$INTEL_OVMS_APP_ROOT/wait-ovms.sh" \
    "$INTEL_OVMS_APP_ROOT/warmup-ovms.sh" \
    "$INTEL_OVMS_APP_ROOT/ovms-openai-proxy.py" \
    "$INTEL_OVMS_APP_ROOT/install-genai-npu.sh" \
    "$INTEL_OVMS_APP_ROOT/run-genai-npu.sh" \
    "$INTEL_OVMS_APP_ROOT/genai-npu-shim.py"

  # The existing gateway/worker contract remains OpenAI /v1. The local proxy
  # owns port 8000 and translates those requests to native OVMS /v3.
  sed -i \
    -e 's|^AI_LLM_RUNTIME_BACKEND=.*|AI_LLM_RUNTIME_BACKEND=intel-ovms|' \
    -e 's|^AI_UPSTREAM_CHAT_BASE_URL=.*|AI_UPSTREAM_CHAT_BASE_URL=http://127.0.0.1:8000|' \
    "$AI_APP_ROOT/config/runtime.env"

  # 集成 GPU 与系统共享内存，OVMS 使用单并发以避免长上下文同时扩张 KV cache。
  # 超时从内到外递增：OVMS 上游 < worker 任务 < gateway < Nexus/OpenClaw。
  # shellcheck source=/dev/null
  source "$INTEL_OVMS_APP_ROOT/ovms.env"
  set_config_env_key "$AI_APP_ROOT/config/runtime.env" AI_WORKER_GPU_CONCURRENCY \
    "${AI_OVMS_WORKER_GPU_CONCURRENCY:-1}"
  set_config_env_key "$AI_APP_ROOT/config/runtime.env" AI_GATEWAY_CHAT_MAX_INFLIGHT \
    "${AI_OVMS_GATEWAY_CHAT_MAX_INFLIGHT:-1}"
  set_config_env_key "$AI_APP_ROOT/config/runtime.env" AI_UPSTREAM_CHAT_TIMEOUT_S \
    "${AI_OVMS_UPSTREAM_CHAT_TIMEOUT_S:-420}"
  set_config_env_key "$AI_APP_ROOT/config/runtime.env" AI_WORKER_TASK_TIMEOUT_S \
    "${AI_OVMS_WORKER_TASK_TIMEOUT_S:-450}"
  set_config_env_key "$AI_APP_ROOT/config/runtime.env" AI_GATEWAY_REQUEST_TIMEOUT_S \
    "${AI_OVMS_GATEWAY_REQUEST_TIMEOUT_S:-480}"
  set_config_env_key "$AI_APP_ROOT/config/runtime.env" AI_NATS_MAX_DELIVER \
    "${AI_OVMS_NATS_MAX_DELIVER:-2}"
  set_config_env_key /etc/nas/nas.env LOCAL_CHAT_TIMEOUT_MS \
    "${AI_OVMS_LOCAL_CHAT_TIMEOUT_MS:-510000}"
  set_config_env_key /etc/nas/nas.env AI_AGENT_RUN_TIMEOUT_MS \
    "${AI_OVMS_AGENT_RUN_TIMEOUT_MS:-900000}"
  set_config_env_key /etc/nas/nas.env AI_AGENT_FINALIZATION_RESERVE_MS \
    "${AI_OVMS_AGENT_FINALIZATION_RESERVE_MS:-120000}"
  set_config_env_key /etc/nas/nas.env AI_OPENCLAW_TOOL_RESULT_CONTEXT_MAX_CHARS \
    "${AI_OVMS_OPENCLAW_TOOL_RESULT_CONTEXT_MAX_CHARS:-24000}"

  # Workers run on the host for this profile, so their readiness checks must
  # use the host model repository rather than the Docker-only /models path.
  local host_model_root="${NAS_AI_MODEL_DIR:-${NAS_AI_MODEL_ROOT_HOST:-$NAS_DEFAULT_AI_MODEL_DIR}}"
  if grep -q '^AI_MODEL_ROOT=' "$AI_APP_ROOT/config/runtime.env"; then
    sed -i "s|^AI_MODEL_ROOT=.*|AI_MODEL_ROOT=$host_model_root|" "$AI_APP_ROOT/config/runtime.env"
  else
    printf '\nAI_MODEL_ROOT=%s\n' "$host_model_root" >> "$AI_APP_ROOT/config/runtime.env"
  fi

  AI_OVMS_INSTALL_ROOT="$INSTALL_ROOT/third_party/ovms" \
    "$INTEL_OVMS_APP_ROOT/install-intel-ovms.sh"
}

cleanup_remote_distributed_app_installers() {
  local installer_id target
  mkdir -p "$APP_INSTALLER_ROOT"
  for installer_id in "${REMOTE_DISTRIBUTED_APP_INSTALLERS[@]}"; do
    [[ -n "$installer_id" ]] || continue
    case "$installer_id" in
      */*|*..*|"."|"")
        warn "skip invalid remote-distributed installer id: $installer_id"
        continue
        ;;
    esac
    target="$APP_INSTALLER_ROOT/$installer_id"
    if [[ -d "$target" ]]; then
      log "removing legacy local app installer now distributed by app-store package: $installer_id"
      rm -rf "$target"
    fi
  done
}

deploy_nas_mm_docker_stack() {
  local src="$APPS_DIR/nas-mm-docker"
  log "deploying nas-mm-docker stack"
  cleanup_orphaned_mm_docker_containers
  if [[ ! -d "$src" ]]; then
    echo "[install][error] nas-mm-docker bundle dir not found: $src" >&2
    exit 1
  fi
  rm -rf "$MM_DOCKER_APP_ROOT"
  mkdir -p "$MM_DOCKER_APP_ROOT"
  cp -R "$src/." "$MM_DOCKER_APP_ROOT/"
  chmod +x "$MM_DOCKER_APP_ROOT/install-mm-docker.sh" 2>/dev/null || true
  if [[ -x "$MM_DOCKER_APP_ROOT/install-mm-docker.sh" ]]; then
    local default_mm_rebuild="0"
    local default_mm_rebuild_mode="keep"
    local default_mm_rebuild_services="nas-mm-gateway core-meta-module context-gate-module face-pipeline-module face-model-service animal-pipeline-module animal-model-service video-pipeline-module thumbnail-module mm-index-module text-index-module content-search-module memory-index-module doc-ocr-module doc-postprocess-module"
    local default_mm_install_rebuild_mode="selected"
    local default_mm_install_rebuild_services="$default_mm_rebuild_services"
    MM_DOCKER_AUTO_BUILD_MISSING_MODEL_SERVICES="${MM_DOCKER_AUTO_BUILD_MISSING_MODEL_SERVICES:-0}" \
    MM_DOCKER_AUTO_BUILD_MISSING_OCR="${MM_DOCKER_AUTO_BUILD_MISSING_OCR:-0}" \
    MM_DOCKER_INSTALL_REBUILD_MODE="${MM_DOCKER_INSTALL_REBUILD_MODE:-$default_mm_install_rebuild_mode}" \
    MM_DOCKER_INSTALL_REBUILD_SERVICES="${MM_DOCKER_INSTALL_REBUILD_SERVICES:-$default_mm_install_rebuild_services}" \
    MM_DOCKER_REBUILD_IMAGES="${MM_DOCKER_REBUILD_IMAGES:-$default_mm_rebuild}" \
    MM_DOCKER_REBUILD_MODE="${MM_DOCKER_REBUILD_MODE:-$default_mm_rebuild_mode}" \
    MM_DOCKER_REBUILD_SERVICES="${MM_DOCKER_REBUILD_SERVICES:-$default_mm_rebuild_services}" \
    MM_DOCKER_SERVICE_START_MODE=defer \
    "$MM_DOCKER_APP_ROOT/install-mm-docker.sh" --stack-root "$MM_DOCKER_APP_ROOT"
  else
    echo "[install][error] install-mm-docker.sh missing under $MM_DOCKER_APP_ROOT" >&2
    exit 1
  fi
}

deploy_index_runtime() {
  log "deploying Dockerized index runtime (nas-mm-docker)"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl disable --now nas-index-system.service >/dev/null 2>&1 || true
  fi
  deploy_nas_mm_docker_stack
}

verify_nas_mm_docker_stack() {
  local unit="nas-mm-docker.service"
  local container sock sock_label label

  if ! systemctl is-active --quiet "$unit"; then
    echo "$unit is not active after install" >&2
    echo "check: systemctl status $unit --no-pager && journalctl -u $unit -n 200 --no-pager" >&2
    return 1
  fi

  local checks=(
    "thumbnail-module|/run/nas/mm/thumbnail.sock|thumbnail"
    "memory-index-module|/run/nas/mm/memory-index.sock|memory-index"
  )
  local check
  for check in "${checks[@]}"; do
    container="${check%%|*}"
    sock_label="${check#*|}"
    sock="${sock_label%%|*}"
    label="${sock_label##*|}"
    if ! docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null | grep -q '^true$'; then
      echo "docker container $container is not running after install" >&2
      echo "check: docker ps -a && journalctl -u nas-mm-docker -n 200 --no-pager" >&2
      return 1
    fi
    if [[ ! -S "$sock" ]]; then
      echo "$sock is not present after install" >&2
      echo "check: docker logs $container && journalctl -u $unit -n 200 --no-pager" >&2
      return 1
    fi
    if command -v curl >/dev/null 2>&1; then
      local i ok=0
      for i in $(seq 1 30); do
        if curl --max-time 3 --silent --fail --unix-socket "$sock" http://localhost/health >/dev/null 2>&1; then
          ok=1
          break
        fi
        sleep 1
      done
      if [[ "$ok" != "1" ]]; then
        echo "$label UDS health check failed: $sock" >&2
        echo "check: docker logs $container && journalctl -u $unit -n 200 --no-pager" >&2
        return 1
      fi
    fi
    log "verified nas-mm Docker UDS service: $label"
  done
}

print_nas_mm_docker_diagnostics() {
  local unit="nas-mm-docker.service"
  local compose_file="$MM_DOCKER_APP_ROOT/docker-compose.yml"
  local containers=(
    nas-mm-gateway
    thumbnail-module
    memory-index-module
  )
  local container

  echo "[install][diag] systemd status for $unit" >&2
  systemctl status "$unit" --no-pager -n 80 >&2 || true
  echo "[install][diag] recent journal for $unit" >&2
  journalctl -u "$unit" -n 160 --no-pager >&2 || true

  if [[ -f "$compose_file" ]]; then
    echo "[install][diag] docker compose status for nas-mm-docker" >&2
    docker compose -p nas-mm-docker -f "$compose_file" ps >&2 || true
  fi

  echo "[install][diag] selected nas-mm containers" >&2
  docker ps -a \
    --filter name=nas-mm-gateway \
    --filter name=thumbnail-module \
    --filter name=memory-index-module >&2 || true

  for container in "${containers[@]}"; do
    echo "[install][diag] recent logs for $container" >&2
    docker logs --tail 80 "$container" >&2 || true
  done
}

restart_systemd_unit_bounded() {
  local unit="$1"
  local timeout_s="$2"

  if command -v timeout >/dev/null 2>&1; then
    timeout "${timeout_s}s" systemctl restart "$unit"
    return $?
  fi

  systemctl restart "$unit"
}

verify_or_recover_nas_mm_docker_stack() {
  if verify_nas_mm_docker_stack; then
    return 0
  fi

  warn "nas-mm Docker stack verification failed; collecting diagnostics before one bounded restart"
  print_nas_mm_docker_diagnostics
  if ! restart_systemd_unit_bounded nas-mm-docker.service 180; then
    warn "nas-mm-docker.service restart failed or timed out"
    print_nas_mm_docker_diagnostics
    return 1
  fi
  if verify_nas_mm_docker_stack; then
    return 0
  fi
  warn "nas-mm Docker stack verification still failed after restart"
  print_nas_mm_docker_diagnostics
  return 1
}

repair_memory_index_schema_after_mm_deploy() {
  local repair_script="$BUNDLE_ROOT/scripts/repair-memory-index-schema.sh"
  local db_path="${MEMORY_INDEX_DB_PATH:-/var/lib/nas/memory-index/memory-index.db}"
  if [[ ! -f "$repair_script" ]]; then
    warn "memory-index schema repair script missing; skip"
    return 0
  fi
  if [[ ! -f "$db_path" ]]; then
    log "memory-index database not found; skip schema repair: $db_path"
    return 0
  fi
  log "repairing memory-index SQLite schema if needed"
  bash "$repair_script" --db "$db_path" --service nas-mm-docker.service || warn "memory-index schema repair failed"
}

sqlite_user_table_count() {
  local db_path="$1"
  sqlite3 "$db_path" "SELECT COUNT(*) FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%';"
}

sqlite_db_is_valid() {
  local db_path="$1"
  sqlite3 "$db_path" "PRAGMA quick_check;" >/dev/null
}

ensure_sqlite_schema_state_db() {
  mkdir -p "$(dirname "$DB_SCHEMA_STATE_DB")"
  sqlite3 "$DB_SCHEMA_STATE_DB" <<'SQL'
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS db_schema_updates (
  module TEXT NOT NULL,
  update_file TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (module, update_file)
);
SQL
}

file_sha256() {
  local file_path="$1"
  sha256sum "$file_path" | awk '{print $1}'
}

sqlite_schema_update_is_applied() {
  local module="$1" update_file="$2" checksum="$3"
  local existing_checksum
  existing_checksum="$(sqlite3 "$DB_SCHEMA_STATE_DB" \
    "SELECT checksum FROM db_schema_updates WHERE module = $(sqlite_quote "$module") AND update_file = $(sqlite_quote "$update_file") LIMIT 1;")"
  if [[ -z "$existing_checksum" ]]; then
    return 1
  fi
  if [[ "$existing_checksum" != "$checksum" ]]; then
    echo "[install][error] db-init ${module}: update checksum changed after being applied: ${update_file}" >&2
    exit 1
  fi
  return 0
}

sqlite_quote() {
  local value="$1"
  printf "'%s'" "${value//\'/\'\'}"
}

record_sqlite_schema_update_applied() {
  local module="$1" update_file="$2" checksum="$3"
  sqlite3 "$DB_SCHEMA_STATE_DB" \
    "INSERT OR REPLACE INTO db_schema_updates (module, update_file, checksum, applied_at) VALUES ($(sqlite_quote "$module"), $(sqlite_quote "$update_file"), $(sqlite_quote "$checksum"), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));"
}

run_sqlite_schema_update_file() {
  local module="$1" db_path="$2" update_path="$3"
  case "$update_path" in
    *.sql)
      sqlite3 "$db_path" "PRAGMA busy_timeout=30000;"
      sqlite3 "$db_path" < "$update_path"
      ;;
    *.sh)
      if [[ ! -x "$update_path" ]]; then
        chmod +x "$update_path"
      fi
      "$update_path" "$db_path"
      ;;
    *)
      echo "[install][error] db-init ${module}: unsupported update file: $update_path" >&2
      exit 1
      ;;
  esac
}

mark_sqlite_module_updates_applied() {
  local module="$1" updates_rel="$2"
  local updates_path="$DB_INIT_DIR/$updates_rel"
  local update_path update_file checksum
  [[ -d "$updates_path" ]] || return 0
  ensure_sqlite_schema_state_db
  while IFS= read -r update_path; do
    update_file="$(basename "$update_path")"
    checksum="$(file_sha256 "$update_path")"
    record_sqlite_schema_update_applied "$module" "$update_file" "$checksum"
  done < <(find "$updates_path" -maxdepth 1 -type f \( -name '*.sql' -o -name '*.sh' \) | sort)
}

run_sqlite_module_updates() {
  local module="$1" updates_rel="$2" db_path="$3"
  local updates_path="$DB_INIT_DIR/$updates_rel"
  local update_path update_file checksum

  if [[ -z "$updates_rel" || "$updates_rel" == "null" ]]; then
    log "db-init ${module}: updates_dir not declared; skip SQLite updates"
    return 0
  fi
  if [[ -z "$db_path" || "$db_path" == "null" ]]; then
    log "db-init ${module}: clean_db_path not declared; skip SQLite updates"
    return 0
  fi
  if [[ ! -d "$updates_path" ]]; then
    echo "[install][error] db-init ${module}: updates_dir missing: $updates_rel" >&2
    exit 1
  fi
  if [[ ! -f "$db_path" ]]; then
    echo "[install][error] db-init ${module}: database missing before updates: $db_path" >&2
    exit 1
  fi
  if ! sqlite_db_is_valid "$db_path" 2>/dev/null; then
    echo "[install][error] db-init ${module}: database is not valid SQLite before updates: $db_path" >&2
    exit 1
  fi

  ensure_sqlite_schema_state_db
  while IFS= read -r update_path; do
    update_file="$(basename "$update_path")"
    checksum="$(file_sha256 "$update_path")"
    if sqlite_schema_update_is_applied "$module" "$update_file" "$checksum"; then
      log "db-init ${module}: update already applied: ${update_file}"
      continue
    fi
    log "db-init ${module}: applying update ${update_file}"
    run_sqlite_schema_update_file "$module" "$db_path" "$update_path"
    record_sqlite_schema_update_applied "$module" "$update_file" "$checksum"
  done < <(find "$updates_path" -maxdepth 1 -type f \( -name '*.sql' -o -name '*.sh' \) | sort)
}

assert_sqlite_contract_schema() {
  local contract="$1" module="$2" db_path="$3" clean_schema_rel="$4"
  local clean_schema_path="$DB_INIT_DIR/$clean_schema_rel"

  if [[ -z "$db_path" || "$db_path" == "null" ]]; then
    return 0
  fi
  if [[ ! -f "$db_path" ]]; then
    echo "[install][error] db-init ${module}: database missing before schema assertion: $db_path" >&2
    exit 1
  fi
  if [[ ! -f "$clean_schema_path" ]]; then
    echo "[install][error] db-init ${module}: clean schema missing before schema assertion: $clean_schema_rel" >&2
    exit 1
  fi

  python3 - "$db_path" "$clean_schema_path" "$contract" "$module" <<'PY'
import json
import sqlite3
import sys
import tempfile

db_path, clean_schema_path, contract_path, module_name = sys.argv[1:5]


def fail(message: str) -> None:
    print(f"[install][error] db-init {module_name}: {message}", file=sys.stderr)
    raise SystemExit(1)


def quote_identifier(identifier: str) -> str:
    return '"' + identifier.replace('"', '""') + '"'


def user_tables(conn: sqlite3.Connection) -> list[str]:
    rows = conn.execute(
        """
        SELECT name
        FROM sqlite_master
        WHERE type IN ('table', 'view')
          AND name NOT LIKE 'sqlite_%'
        ORDER BY name
        """
    ).fetchall()
    return [str(row[0]) for row in rows]


def table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    rows = conn.execute(f"PRAGMA table_info({quote_identifier(table)})").fetchall()
    return {str(row[1]) for row in rows}


with tempfile.NamedTemporaryFile(prefix=f"{module_name}-clean-", suffix=".sqlite3") as tmp:
    clean = sqlite3.connect(tmp.name)
    actual = sqlite3.connect(db_path)
    try:
        clean.executescript(open(clean_schema_path, "r", encoding="utf-8").read())
        clean_tables = user_tables(clean)
        actual_tables = set(user_tables(actual))
        missing_tables = [table for table in clean_tables if table not in actual_tables]
        if missing_tables:
            fail("required SQLite table missing: " + ", ".join(missing_tables[:20]))
        for table in clean_tables:
            clean_columns = table_columns(clean, table)
            actual_columns = table_columns(actual, table)
            missing_columns = sorted(clean_columns - actual_columns)
            if missing_columns:
                fail(f"required SQLite columns missing: {table}.{', '.join(missing_columns)}")

        contract = json.load(open(contract_path, "r", encoding="utf-8"))
        module = next((item for item in contract.get("nas_modules", []) if item.get("module") == module_name), None)
        required = (((module or {}).get("sqlite_schema_assertions") or {}).get("required_columns") or {})
        for table, columns in required.items():
            actual_columns = table_columns(actual, str(table))
            if not actual_columns:
                fail(f"required SQLite table missing: {table}")
            missing_columns = [str(column) for column in columns if str(column) not in actual_columns]
            if missing_columns:
                fail(f"required SQLite columns missing: {table}.{', '.join(missing_columns)}")
    finally:
        actual.close()
        clean.close()
PY
}

run_sqlite_clean_init_for_empty_db() {
  local module="$1" init_rel="$2" db_path="$3"
  local init_path="$DB_INIT_DIR/$init_rel"
  local backup_path table_count
  DB_INIT_DID_CLEAN_INIT=0

  if [[ -z "$db_path" || "$db_path" == "null" ]]; then
    log "db-init ${module}: clean_db_path not declared; skip clean SQLite init"
    return 0
  fi
  if [[ ! -x "$init_path" ]]; then
    echo "[install][error] db-init ${module}: clean init script missing or not executable: $init_rel" >&2
    exit 1
  fi

  mkdir -p "$(dirname "$db_path")"
  if [[ -f "$db_path" && -s "$db_path" ]]; then
    if sqlite_db_is_valid "$db_path" 2>/dev/null; then
      table_count="$(sqlite_user_table_count "$db_path")"
      if [[ "$table_count" != "0" ]]; then
        log "db-init ${module}: SQLite already has ${table_count} user table(s); applying idempotent baseline schema"
        "$init_path" "$db_path"
        return 0
      fi
    else
      backup_path="${db_path}.invalid.$(date +%Y%m%d%H%M%S)"
      warn "db-init ${module}: existing file is not a SQLite database; moving it to ${backup_path}"
      mv "$db_path" "$backup_path"
    fi
  fi

  log "db-init ${module}: initializing SQLite schema at ${db_path}"
  "$init_path" "$db_path"
  DB_INIT_DID_CLEAN_INIT=1
}

run_sqlite_db_init_before_services() {
  local contract="$DB_INIT_DIR/update-contract.json"
  if [[ ! -f "$contract" ]]; then
    warn "db update contract missing; skip SQLite clean init"
    return 0
  fi

  local module init_rel db_path updates_rel clean_schema_rel
  while IFS=$'\t' read -r module init_rel db_path updates_rel clean_schema_rel; do
    run_sqlite_clean_init_for_empty_db "$module" "$init_rel" "$db_path"
    if [[ "${DB_INIT_DID_CLEAN_INIT:-0}" == "1" ]]; then
      mark_sqlite_module_updates_applied "$module" "$updates_rel"
    else
      run_sqlite_module_updates "$module" "$updates_rel" "$db_path"
    fi
    assert_sqlite_contract_schema "$contract" "$module" "$db_path" "$clean_schema_rel"
  done < <(
    jq -r '
      .nas_modules[]
      | select((.datastores // []) | index("sqlite"))
      | [.module, .clean_init, (.clean_db_path // ""), (.updates_dir // ""), .clean_schema]
      | @tsv
    ' "$contract"
  )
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

  assert_nas_root_bound_systemd_unit "$PLAYBACK_APP_ROOT/deploy/systemd/nas-playback-control.service"
  install -m 0644 "$PLAYBACK_APP_ROOT/deploy/systemd/nas-playback-control.service" /etc/systemd/system/nas-playback-control.service
  systemctl daemon-reload
  systemctl enable nas-playback-control.service || true
}

deploy_media_metadata_module() {
  local src="$APPS_DIR/media-metadata"
  if [[ ! -d "$src" ]]; then
    warn "media-metadata bundle dir not found, skip deploy"
    return 0
  fi
  log "deploying media-metadata module"
  rm -rf "$MEDIA_METADATA_APP_ROOT"
  mkdir -p "$MEDIA_METADATA_APP_ROOT"
  cp -R "$src/." "$MEDIA_METADATA_APP_ROOT/"

  local arch
  arch="$(arch_to_go "$(uname -m)")"
  local bin_src="$MEDIA_METADATA_APP_ROOT/bin/media-metadata-linux-$arch"
  if [[ ! -x "$bin_src" ]]; then
    echo "media-metadata binary for linux-$arch not found: $bin_src" >&2
    exit 1
  fi
  ln -sf "$(basename "$bin_src")" "$MEDIA_METADATA_APP_ROOT/bin/media-metadata"
  chmod +x "$MEDIA_METADATA_APP_ROOT/bin/media-metadata" || true

  local mm_conf_dir="${NAS_CONFIG_DIR:-/etc/nas}/media-metadata"
  mkdir -p "$mm_conf_dir"
  cp -f "$MEDIA_METADATA_APP_ROOT/config/config.json" "$mm_conf_dir/config.json"
  chmod 0644 "$mm_conf_dir/config.json" 2>/dev/null || true

  assert_nas_root_ordered_systemd_unit "$MEDIA_METADATA_APP_ROOT/deploy/systemd/nas-media-metadata.service"
  install -m 0644 "$MEDIA_METADATA_APP_ROOT/deploy/systemd/nas-media-metadata.service" /etc/systemd/system/nas-media-metadata.service
  systemctl daemon-reload
  systemctl enable nas-media-metadata.service || true
}

deploy_observability_module() {
  local src="$APPS_DIR/observability"
  if [[ ! -d "$src" ]]; then
    warn "observability bundle dir not found, skip deploy"
    return 0
  fi
  log "deploying observability module"
  rm -rf "$OBSERVABILITY_APP_ROOT"
  mkdir -p "$OBSERVABILITY_APP_ROOT"
  cp -R "$src/." "$OBSERVABILITY_APP_ROOT/"

  local arch
  arch="$(arch_to_go "$(uname -m)")"
  local bin_src="$OBSERVABILITY_APP_ROOT/bin/observability-linux-$arch"
  if [[ ! -x "$bin_src" ]]; then
    echo "observability binary for linux-$arch not found: $bin_src" >&2
    exit 1
  fi
  ln -sf "$(basename "$bin_src")" "$OBSERVABILITY_APP_ROOT/bin/observability"
  chmod +x "$OBSERVABILITY_APP_ROOT/bin/observability" || true

  local obs_conf_dir="${NAS_CONFIG_DIR:-/etc/nas}/observability"
  mkdir -p "$obs_conf_dir"
  cp -f "$OBSERVABILITY_APP_ROOT/config/config.json" "$obs_conf_dir/config.json"
  chmod 0644 "$obs_conf_dir/config.json" 2>/dev/null || true

  assert_nas_root_ordered_systemd_unit "$OBSERVABILITY_APP_ROOT/deploy/systemd/nas-observability.service"
  install -m 0644 "$OBSERVABILITY_APP_ROOT/deploy/systemd/nas-observability.service" /etc/systemd/system/nas-observability.service
  systemctl daemon-reload
  systemctl enable nas-observability.service || true
}

deploy_audit_module() {
  local src="$APPS_DIR/audit"
  if [[ ! -d "$src" ]]; then
    warn "audit bundle dir not found, skip deploy"
    return 0
  fi
  log "deploying audit module"
  rm -rf "$AUDIT_APP_ROOT"
  mkdir -p "$AUDIT_APP_ROOT"
  cp -R "$src/." "$AUDIT_APP_ROOT/"

  local arch
  arch="$(arch_to_go "$(uname -m)")"
  local bin_src="$AUDIT_APP_ROOT/bin/audit-linux-$arch"
  if [[ ! -x "$bin_src" ]]; then
    echo "audit binary for linux-$arch not found: $bin_src" >&2
    exit 1
  fi
  ln -sf "$(basename "$bin_src")" "$AUDIT_APP_ROOT/bin/audit"
  chmod +x "$AUDIT_APP_ROOT/bin/audit" || true

  local audit_conf_dir="${NAS_CONFIG_DIR:-/etc/nas}/audit"
  mkdir -p "$audit_conf_dir"
  cp -f "$AUDIT_APP_ROOT/config/config.json" "$audit_conf_dir/config.json"
  chmod 0644 "$audit_conf_dir/config.json" 2>/dev/null || true

  assert_nas_root_ordered_systemd_unit "$AUDIT_APP_ROOT/deploy/systemd/nas-audit.service"
  install -m 0644 "$AUDIT_APP_ROOT/deploy/systemd/nas-audit.service" /etc/systemd/system/nas-audit.service
  systemctl daemon-reload
  systemctl enable nas-audit.service || true
}

install_systemd_services() {
  local infra_root="$APP_ROOT/nas-infra"
  local infra_build_root="$infra_root/build"
  local infra_bin_root="$infra_root/bin"
  local infra_nats_image="${NAS_INFRA_NATS_IMAGE:-nas-infra-nats:local}"
  local infra_qdrant_image="${NAS_INFRA_QDRANT_IMAGE:-nas-infra-qdrant:local}"
  mkdir -p "$infra_root" "$infra_bin_root" "$infra_build_root/nats" "$infra_build_root/qdrant"

  if [[ -f "$BUNDLE_ROOT/scripts/disable-host-nats-qdrant-autostart.sh" ]]; then
    install -m 0755 "$BUNDLE_ROOT/scripts/disable-host-nats-qdrant-autostart.sh" /usr/local/sbin/nas-disable-host-infra-autostart
    /usr/local/sbin/nas-disable-host-infra-autostart || true
  else
    systemctl disable --now nats.service qdrant.service >/dev/null 2>&1 || true
  fi

  install_infra_binary_from_tar() {
    local name="$1"
    local tarball="$2"
    local binary_name="$3"
    local dst="$4"
    local tmp found
    if [[ ! -f "$tarball" ]]; then
      warn "missing ${name} runtime archive: $tarball"
      return 1
    fi
    tmp="$(mktemp -d)"
    tar -xzf "$tarball" -C "$tmp"
    found="$(find "$tmp" -type f -name "$binary_name" | head -n 1 || true)"
    if [[ -z "$found" ]]; then
      rm -rf "$tmp"
      warn "missing ${binary_name} inside ${tarball}"
      return 1
    fi
    install -m 0755 "$found" "$dst"
    rm -rf "$tmp"
  }

  install_infra_binary_from_tar "NATS" "$DOWNLOADS_DIR/nats.tar.gz" "nats-server" "$infra_bin_root/nats-server"
  install_infra_binary_from_tar "Qdrant" "$DOWNLOADS_DIR/qdrant.tar.gz" "qdrant" "$infra_bin_root/qdrant"

  cp -f "$infra_bin_root/nats-server" "$infra_build_root/nats/nats-server"
  cp -f "$infra_bin_root/qdrant" "$infra_build_root/qdrant/qdrant"
  chmod 0755 "$infra_build_root/nats/nats-server" "$infra_build_root/qdrant/qdrant"

  cat > "$infra_build_root/nats/Dockerfile" <<'EOF'
FROM scratch
COPY nats-server /usr/local/bin/nats-server
ENTRYPOINT ["/usr/local/bin/nats-server"]
EOF

  cat > "$infra_build_root/qdrant/Dockerfile" <<'EOF'
FROM scratch
COPY qdrant /usr/local/bin/qdrant
ENTRYPOINT ["/usr/local/bin/qdrant"]
EOF

  cat > /usr/local/sbin/nas-build-infra-images <<EOF
#!/usr/bin/env bash
set -euo pipefail

infra_root="${infra_root}"
infra_build_root="\${infra_root}/build"
infra_nats_image="${infra_nats_image}"
infra_qdrant_image="${infra_qdrant_image}"
rebuild="\${NAS_INFRA_REBUILD_IMAGES:-0}"

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required for NAS infra images" >&2
  exit 1
fi

build_if_missing() {
  local image="\$1"
  local context="\$2"
  shift 2
  if [[ "\$rebuild" != "1" ]] && docker image inspect "\$image" >/dev/null 2>&1; then
    echo "[nas-infra] docker image exists, skip build: \$image"
    return 0
  fi
  echo "[nas-infra] building docker image: \$image"
  DOCKER_BUILDKIT="\${DOCKER_BUILDKIT:-1}" BUILDX_NO_DEFAULT_ATTESTATIONS="\${BUILDX_NO_DEFAULT_ATTESTATIONS:-1}" docker build "\$@" -t "\$image" "\$context"
}

failures=0
build_if_missing "\$infra_nats_image" "\$infra_build_root/nats" &
pid_nats=\$!
build_if_missing "\$infra_qdrant_image" "\$infra_build_root/qdrant" &
pid_qdrant=\$!

wait "\$pid_nats" || failures=\$((failures + 1))
wait "\$pid_qdrant" || failures=\$((failures + 1))
if (( failures > 0 )); then
  echo "[nas-infra] image build failed: failures=\$failures" >&2
  exit 1
fi
EOF
  chmod +x /usr/local/sbin/nas-build-infra-images
  /usr/local/sbin/nas-build-infra-images

  cat > "$infra_root/docker-compose.yml" <<'EOF'
services:
  nats:
    image: __NAS_INFRA_NATS_IMAGE__
    pull_policy: never
    container_name: nas-nats
    restart: unless-stopped
    command: ["-js", "-sd", "/data", "-a", "0.0.0.0", "-p", "4222", "-m", "8222"]
    # Host-side services such as nas-ai-gateway still use local NATS.
    # Bind only to loopback so NATS is not exposed on the LAN.
    ports:
      - "127.0.0.1:4222:4222"
      - "127.0.0.1:8222:8222"
    volumes:
      - /var/lib/nats:/data
    networks:
      - nas-internal

  qdrant:
    image: __NAS_INFRA_QDRANT_IMAGE__
    pull_policy: never
    container_name: nas-qdrant
    restart: unless-stopped
    environment:
      QDRANT__STORAGE__STORAGE_PATH: /qdrant/storage
      QDRANT__SERVICE__HOST: 0.0.0.0
      QDRANT__SERVICE__HTTP_PORT: "6333"
    # Host-side services and install-time db-init scripts use local Qdrant.
    # Keep it bound to loopback so it is not exposed on the LAN.
    ports:
      - "${NAS_QDRANT_HTTP_ADDR:-127.0.0.1:6333}:6333"
    volumes:
      - /var/lib/nas/qdrant:/qdrant/storage
      - /etc/nas:/etc/nas:ro
    networks:
      - nas-internal

networks:
  nas-internal:
    name: nas-internal
EOF
  sed -i \
    -e "s|__NAS_INFRA_NATS_IMAGE__|${infra_nats_image}|g" \
    -e "s|__NAS_INFRA_QDRANT_IMAGE__|${infra_qdrant_image}|g" \
    "$infra_root/docker-compose.yml"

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
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  echo "docker compose is required for global NATS runtime" >&2
  exit 1
fi
/usr/local/sbin/nas-build-infra-images
exec docker compose -f /opt/nas-stack/apps/nas-infra/docker-compose.yml up -d nats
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
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  echo "docker compose is required for global Qdrant runtime" >&2
  exit 1
fi
/usr/local/sbin/nas-build-infra-images
exec docker compose -f /opt/nas-stack/apps/nas-infra/docker-compose.yml up -d qdrant
EOF
  chmod +x /usr/local/sbin/nas-start-qdrant

  cat > /etc/systemd/system/nas-root.service <<'EOF'
[Unit]
Description=NAS Root Service
After=network.target

[Service]
Type=simple
EnvironmentFile=-/etc/nas/nas.env
ExecStartPre=/bin/bash -lc 'mkdir -p "${NAS_CONFIG_DIR:-/etc/nas}" "${NAS_SECRETS_DIR:-/secret}" "${NAS_STATE_DIR:-/var/lib/nas}" "${NAS_LOG_DIR:-/var/log/nas}" "${NAS_RUN_DIR:-/run/nas}" "${NAS_IDENTITY_ROOT:-/var/lib/nas/identity}" "${NAS_INIT_ROOT:-/var/lib/nas-init}"'
ExecStart=/usr/local/bin/nas-root
Restart=always
RestartSec=3
TimeoutStartSec=45
TimeoutStopSec=30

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
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
EOF

  cat > /etc/systemd/system/nas-webdavd.service <<'EOF'
[Unit]
Description=NAS WebDAV Service
After=network-online.target nas-root.service
Wants=network-online.target
Requires=nas-root.service

[Service]
Type=simple
EnvironmentFile=-/etc/nas/nas.env
ExecStartPre=/bin/bash -lc 'for i in $(seq 1 60); do [[ -S "${NAS_AUTHD_SOCKET:-${NAS_RUN_DIR:-/run/nas}/nas-authd.sock}" ]] && exit 0; sleep 1; done; echo "nas-authd socket not ready: ${NAS_AUTHD_SOCKET:-${NAS_RUN_DIR:-/run/nas}/nas-authd.sock}" >&2; exit 1'
ExecStart=/usr/local/bin/nas-root webdavd
Restart=always
RestartSec=3
TimeoutStartSec=75
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
EOF

  cat > /etc/systemd/system/nas-mdns-agent.service <<'EOF'
[Unit]
Description=NAS mDNS Host Publisher
After=network-online.target avahi-daemon.service
Wants=network-online.target avahi-daemon.service

[Service]
Type=simple
EnvironmentFile=-/etc/nas/nas.env
ExecStart=/usr/local/bin/nas-user mdns-agent
Restart=on-failure
RestartSec=3
TimeoutStartSec=30
TimeoutStopSec=15

[Install]
WantedBy=multi-user.target
EOF

  cat > /etc/systemd/system/nas-infra-nats.service <<'EOF'
[Unit]
Description=NAS Infra NATS Server (Docker)
After=docker.service network-online.target
Wants=docker.service network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
EnvironmentFile=-/etc/nas/nas.env
ExecStart=/usr/local/sbin/nas-start-nats
ExecStop=/usr/bin/docker compose -f /opt/nas-stack/apps/nas-infra/docker-compose.yml stop nats
StandardOutput=journal
StandardError=journal
TimeoutStartSec=0

[Install]
WantedBy=multi-user.target
EOF

  # Do not mkdir under /tank here: before ZFS/storage wizard /tank may be unmounted; mkdir would
  # create dirs on rootfs and block later mount. Use scripts/init-tank-zfs-layout.sh after /tank is ready.
  mkdir -p /var/lib/nats /var/lib/nas/qdrant /var/lib/seaweedfs /etc/frp

  cat > /etc/systemd/system/nas-infra-qdrant.service <<'EOF'
[Unit]
Description=NAS Infra Qdrant Vector DB (Docker)
After=docker.service network-online.target
Wants=docker.service network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
EnvironmentFile=-/etc/nas/nas.env
Environment=QDRANT__STORAGE__STORAGE_PATH=/var/lib/nas/qdrant
ExecStart=/usr/local/sbin/nas-start-qdrant
ExecStop=/usr/bin/docker compose -f /opt/nas-stack/apps/nas-infra/docker-compose.yml stop qdrant
StandardOutput=journal
StandardError=journal
TimeoutStartSec=0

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
Wants=nas-root.service nas-user.service nas-webdavd.service nas-mdns-agent.service nas-infra-nats.service nas-infra-qdrant.service frpc.service nas-mm-docker.service nas-file-gateway.service nas-playback-control.service nas-media-metadata.service nas-observability.service nas-audit.service
After=nas-root.service nas-user.service nas-webdavd.service nas-mdns-agent.service nas-infra-nats.service nas-infra-qdrant.service frpc.service nas-mm-docker.service nas-file-gateway.service nas-playback-control.service nas-media-metadata.service nas-observability.service nas-audit.service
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
  nas-webdavd.service
  nas-mdns-agent.service
  nas-infra-nats.service
  nas-infra-qdrant.service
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
  systemctl enable nas-root.service nas-user.service nas-webdavd.service nas-mdns-agent.service
  systemctl enable avahi-daemon
  systemctl enable nas-stack.target

  systemctl enable nas-infra-nats.service nas-infra-qdrant.service || true
  [[ -x /usr/local/bin/frpc ]] && systemctl enable frpc.service || true

  [[ -f /etc/systemd/system/nas-mm-docker.service ]] && systemctl enable nas-mm-docker.service || true
  [[ -f /etc/systemd/system/nas-file-gateway.service ]] && systemctl enable nas-file-gateway.service || true
  [[ -f /etc/systemd/system/nas-playback-control.service ]] && systemctl enable nas-playback-control.service || true
  [[ -f /etc/systemd/system/nas-media-metadata.service ]] && systemctl enable nas-media-metadata.service || true
  [[ -f /etc/systemd/system/nas-observability.service ]] && systemctl enable nas-observability.service || true
  [[ -f /etc/systemd/system/nas-audit.service ]] && systemctl enable nas-audit.service || true
  [[ -f /etc/systemd/system/nas-index-maintenance.timer ]] && systemctl enable nas-index-maintenance.timer || true
  [[ -f /etc/systemd/system/nas-system-snapshot.timer ]] && systemctl enable nas-system-snapshot.timer || true
  [[ -f /etc/systemd/system/nas-storage-maintenance.timer ]] && systemctl enable nas-storage-maintenance.timer || true
  [[ -f /etc/systemd/system/nas-workspace-cleanup.timer ]] && systemctl enable nas-workspace-cleanup.timer || true

  # AI systemd units are installed by apps/ai-system/scripts/install-systemd.sh during deploy_ai_module().
  # Keep nas-stack target minimal here; enable AI units explicitly when present.
  if install_uses_ai_docker_runtime; then
    systemctl enable nas-ai-runtime.service nas-ai-gateway.service nas-ai-worker-cpu.service nas-ai-worker-gpu.service >/dev/null 2>&1 || true
    systemctl enable nas-ai-runtime-watchdog.timer >/dev/null 2>&1 || true
  elif install_uses_ai_ovms_runtime; then
    systemctl enable nas-ai-ovms.service nas-ai-ovms-proxy.service nas-ai-gateway.service nas-ai-worker-cpu.service nas-ai-worker-gpu.service >/dev/null 2>&1 || true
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
After=nas-file-gateway.service nas-playback-control.service nas-media-metadata.service nas-observability.service nas-audit.service nas-user.service nas-mm-docker.service nas-ai-worker-gpu.service nas-ai-worker-cpu.service nas-ai-gateway.service nas-ai-runtime.service nas-ai-ovms-proxy.service nas-ai-ovms.service nas-infra-qdrant.service nas-infra-nats.service nas-root.service docker.service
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

  install -d -m 0755 /etc/systemd/system/nas-safe-shutdown.service.d
  cat > /etc/systemd/system/nas-safe-shutdown.service.d/10-fast-stop.conf <<'EOF'
[Service]
Environment=NAS_SHUTDOWN_UNIT_TIMEOUT_S=15
TimeoutStopSec=90
EOF

  systemctl daemon-reload
  systemctl enable nas-safe-shutdown.service
}

start_services() {
  if install_uses_ai_docker_runtime || [[ -f /etc/systemd/system/nas-mm-docker.service ]]; then
    systemctl enable docker.service 2>/dev/null || true
    systemctl enable docker.socket 2>/dev/null || true
    systemctl enable containerd.service 2>/dev/null || true
    systemctl start containerd.service >/dev/null 2>&1 || true
    systemctl start docker || true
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
  systemctl restart nas-mdns-agent.service || systemctl start nas-mdns-agent.service || true
  systemctl start nas-file-gateway.service nas-playback-control.service nas-media-metadata.service nas-observability.service nas-audit.service || true
  systemctl start nas-infra-nats.service nas-infra-qdrant.service || true
  systemctl start nas-agent-tools-system.service || true
  if install_uses_ai_docker_runtime; then
    systemctl restart nas-ai-runtime.service || systemctl start nas-ai-runtime.service || true
  elif install_uses_ai_ovms_runtime; then
    systemctl restart nas-ai-ovms.service || systemctl start nas-ai-ovms.service || true
    systemctl restart nas-ai-ovms-proxy.service || systemctl start nas-ai-ovms-proxy.service || true
  fi
  systemctl restart nas-ai-gateway.service nas-ai-worker-cpu.service nas-ai-worker-gpu.service \
    || systemctl start nas-ai-gateway.service nas-ai-worker-cpu.service nas-ai-worker-gpu.service \
    || true
  local ai_gateway_sock="${AI_GATEWAY_UNIX_SOCKET:-${NAS_RUN_DIR:-/run/nas}/ai-gateway.sock}"
  local ai_wait_i
  for ai_wait_i in $(seq 1 120); do
    [[ -S "$ai_gateway_sock" ]] && break
    sleep 1
  done
  if [[ ! -S "$ai_gateway_sock" ]]; then
    warn "AI gateway socket not ready after 120s: $ai_gateway_sock"
    journalctl -u nas-ai-gateway.service -n 120 --no-pager || true
  fi
  # nas-mm-docker.service is Type=oneshot + RemainAfterExit. A plain `start`
  # is a no-op when systemd still thinks it is active, even if Docker containers
  # were removed during an upgrade. Force ExecStart to run after dependency
  # restarts so the compose stack is reconciled.
  systemctl restart nas-mm-docker.service
  systemctl start nas-stack.target || true
}

install_file_protocols_stack_best_effort() {
  local script="$SCRIPT_DIR/install-file-protocols-stack.sh"
  if [[ ! -f "$script" ]]; then
    warn "file protocols stack installer not found in bundle; skip"
    return 0
  fi

  chmod +x "$script" 2>/dev/null || true
  log "installing file protocols stack (idempotent, keep existing configs/data)"
  NAS_OFFLINE_DIR="$BUNDLE_ROOT" bash "$script" || warn "file protocols stack install failed (non-fatal)"
}

optimize_qdrant_after_install() {
  if [[ ! -x /usr/local/sbin/nas-optimize-qdrant-indexes ]]; then
    return 0
  fi
  log "optimizing Qdrant collections after install"
  QDRANT_URL="$(qdrant_install_url)" \
  QDRANT_INDEX_WAIT_SECONDS="${QDRANT_INDEX_WAIT_SECONDS:-120}" \
  QDRANT_COLLECTION_WAIT_SECONDS="${QDRANT_COLLECTION_WAIT_SECONDS:-180}" \
    /usr/local/sbin/nas-optimize-qdrant-indexes || warn "Qdrant optimization failed (non-fatal)"
}

qdrant_install_url() {
  if [[ -n "${NAS_QDRANT_URL:-}" ]]; then
    printf '%s\n' "${NAS_QDRANT_URL%/}"
    return 0
  fi
  local qdrant_addr="${NAS_QDRANT_HTTP_ADDR:-127.0.0.1:6333}"
  printf 'http://%s\n' "$qdrant_addr"
}

wait_for_qdrant_after_start() {
  local qdrant_url="$1"
  local deadline=$((SECONDS + ${QDRANT_INIT_WAIT_SECONDS:-120}))
  local curl_args=(-fsS --max-time 3)
  if [[ -n "${NAS_QDRANT_API_KEY:-}" ]]; then
    curl_args+=(-H "api-key: ${NAS_QDRANT_API_KEY}")
  fi
  while (( SECONDS <= deadline )); do
    if curl "${curl_args[@]}" "${qdrant_url}/collections" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

qdrant_collection_exists() {
  local qdrant_url="$1"
  local collection="$2"
  local curl_args=(-fsS --max-time 5)
  if [[ -n "${NAS_QDRANT_API_KEY:-}" ]]; then
    curl_args+=(-H "api-key: ${NAS_QDRANT_API_KEY}")
  fi
  curl "${curl_args[@]}" "${qdrant_url}/collections/${collection}" >/dev/null 2>&1
}

run_qdrant_db_init_after_start() {
  if [[ ! -d "$DB_INIT_DIR" ]]; then
    return 0
  fi

  if [[ -f /etc/nas/nas.env ]]; then
    set -a
    # shellcheck source=/dev/null
    source /etc/nas/nas.env || true
    set +a
  fi

  local qdrant_url prefix missing=0
  qdrant_url="$(qdrant_install_url)"
  prefix="${QDRANT_COLLECTION_PREFIX:-mmidx}"

  if ! wait_for_qdrant_after_start "$qdrant_url"; then
    warn "Qdrant not reachable at ${qdrant_url}; skip Qdrant collection init"
    return 0
  fi

  local collection
  for collection in \
    "${prefix}_face" \
    "${prefix}_object" \
    "${prefix}_image_global" \
    "${prefix}_text_summary" \
    "${prefix}_text_chunk"; do
    if ! qdrant_collection_exists "$qdrant_url" "$collection"; then
      missing=1
      break
    fi
  done

  if [[ "$missing" != "1" ]]; then
    log "Qdrant collections already exist; skip clean init"
    return 0
  fi

  log "initializing missing Qdrant collections"
  local mm_config="$MM_DOCKER_APP_ROOT/nas-mm-modules/mm-index-module/configs/config.json"
  local mm_config_center="$MM_DOCKER_APP_ROOT/nas-mm-gateway/configs/index.module-configs.full.json"
  local mm_config_resolver="$BUNDLE_ROOT/scripts/resolve-mm-module-config.py"
  if [[ -x "$DB_INIT_DIR/mm-index/init-qdrant.sh" ]]; then
    if [[ -f "$mm_config" ]]; then
      QDRANT_URL="$qdrant_url" \
        QDRANT_COLLECTION_PREFIX="$prefix" \
        MM_INDEX_CONFIG_FILE="$mm_config" \
        MM_MODULE_CONFIG_CENTER_FILE="$mm_config_center" \
        MM_MODULE_CONFIG_RESOLVER="$mm_config_resolver" \
        "$DB_INIT_DIR/mm-index/init-qdrant.sh"
    else
      warn "mm-index config missing at ${mm_config}; skip mm-index Qdrant init"
    fi
  fi
  if [[ -x "$DB_INIT_DIR/text-index/init-qdrant.sh" ]]; then
    QDRANT_URL="$qdrant_url" \
      QDRANT_COLLECTION_PREFIX="$prefix" \
      "$DB_INIT_DIR/text-index/init-qdrant.sh"
  fi
}

restart_core_services_strict() {
  # After upgrading binaries, we MUST restart nas-root/nas-user so nas-authd (child) and
  # other root agents reload the new code. Avoid silently swallowing failures here.
  log "restarting core services (nas-root, nas-user)"
  systemctl daemon-reload
  restart_unit_with_diagnostics() {
    local unit="$1"
    log "restarting $unit"
    if systemctl restart "$unit"; then
      log "$unit restarted"
      return 0
    fi
    local rc=$?
    warn "$unit restart failed (rc=$rc)"
    systemctl status "$unit" --no-pager -l || true
    journalctl -u "$unit" -n 120 --no-pager || true
    return "$rc"
  }
  restart_unit_with_diagnostics nas-root.service
  restart_unit_with_diagnostics nas-user.service
  restart_unit_with_diagnostics nas-webdavd.service
  restart_unit_with_diagnostics nas-mdns-agent.service
}

start_pm2_node_apps_best_effort() {
  # Node apps (edge-proxy / nexusgen-server) must be controlled by pm2 only.
  # Avoid systemd unit "fallback" to prevent port conflicts and restart loops.
  if ! command -v pm2 >/dev/null 2>&1; then
    warn "pm2 not found on target; cannot start edge-proxy/nas-backend"
    return 1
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
  if [[ -f /etc/nas/nas.env ]]; then
    set -a
    # shellcheck source=/dev/null
    . /etc/nas/nas.env
    set +a
  fi

  local edgePm2Config="$APP_ROOT/edge-proxy/dist/pm2.config.cjs"
  local serverPm2Config="$APP_ROOT/nexusgen-server/dist/pm2.config.cjs"
  local edgeAppName="nexusgen-edge-proxy"
  local serverAppName="nas-backend"

  if [[ ! -f "$edgePm2Config" ]]; then
    warn "missing pm2 config: $edgePm2Config"
    return 1
  fi
  if [[ ! -f "$serverPm2Config" ]]; then
    warn "missing pm2 config: $serverPm2Config"
    return 1
  fi

  # Remove legacy names that may still point to deleted paths from older packages.
  # Keep current app names and use startOrReload so an interrupted later phase does
  # not leave PM2 empty.
  pm2 delete nexusgen >/dev/null 2>&1 || true
  pm2 delete nexusgen-server >/dev/null 2>&1 || true

  pm2 startOrReload "$edgePm2Config" --env production --update-env \
    || pm2 start "$edgePm2Config" --env production --update-env \
    || warn "pm2 start/reload failed: $edgePm2Config"
  pm2 startOrReload "$serverPm2Config" --env production --update-env \
    || pm2 start "$serverPm2Config" --env production --update-env \
    || warn "pm2 start/reload failed: $serverPm2Config"

  local i
  for i in $(seq 1 30); do
    if pm2 jlist | node -e '
const fs = require("fs");
const apps = JSON.parse(fs.readFileSync(0, "utf8"));
const required = new Set(["nexusgen-edge-proxy", "nas-backend"]);
for (const app of apps) {
  if (required.has(app.name) && app.pm2_env && app.pm2_env.status === "online") {
    required.delete(app.name);
  }
}
if (required.size) {
  process.exit(1);
}
' >/dev/null 2>&1; then
      pm2 save --force >/dev/null 2>&1 || warn "pm2 save failed"
      return 0
    fi
    sleep 1
  done

  warn "pm2 apps not online after start/reload"
  pm2 list || true
  pm2 logs "$edgeAppName" --lines 30 --nostream || true
  pm2 logs "$serverAppName" --lines 30 --nostream || true
  pm2 save --force >/dev/null 2>&1 || true
  return 1
}

main() {
  ensure_cmd apt-get
  ensure_cmd tar
  ensure_cmd wget

  setup_installer_tmp_and_cache

  validate_bundle_layout
  setup_apt_mirror_cn
  install_base_dependencies
  configure_avahi_mdns_interfaces
  install_jellyfin_ffmpeg
  install_zfs_optional
  cleanup_legacy_nginx_static_81
  install_node_latest
  ensure_docker_if_missing
  if ! install_uses_ai_docker_runtime; then
    if install_uses_ai_ovms_runtime; then
      log "Intel OVMS profile: llama.cpp runtime container disabled (Docker remains available for other features)"
    else
      log "dev profile: local AI runtime disabled (Docker may still be installed for other features)"
    fi
  fi
  setup_npm_mirror_cn
  ensure_pm2
  ensure_pm2_startup_for_root
  install_pm2_log_management

  mkdir -p "$DATA_ROOT" "$INSTALL_ROOT"
  ensure_nas_env_and_dirs
  configure_docker_registry_credentials
  ensure_default_storaged_layout
  install_error_log_wrapper
  install_index_maintenance_tools
  install_system_snapshot_tools
  install_storage_maintenance_tools
  install_workspace_cleanup_tools
  install_amdgpu_stability_profile
  init_tank_layout_best_effort
  install_bundled_binaries
  install_etc_configs
  ensure_nas_env_and_dirs
  configure_docker_registry_credentials
  ensure_default_storaged_layout
  cleanup_legacy_storaged_test_units
  cleanup_legacy_seaweedfs_execstart_dropins tank
  cleanup_legacy_openclaw_unit
  deploy_node_apps
  deploy_nexusgen_client_web
  deploy_ai_module
  deploy_intel_ovms_runtime
  cleanup_remote_distributed_app_installers
  install_bundled_ai_model_artifacts
  run_sqlite_db_init_before_services
  # Install core systemd units before MM deploy scripts so nas-root.service exists and
  # nas-mm-docker.service can safely reference it; MM install no longer hard-restarts before nas-root is up.
  install_systemd_services
  install_agent_tools_system_once
  install_download_gateway_runtime
  install_safe_shutdown_guard
  deploy_index_runtime
  repair_memory_index_schema_after_mm_deploy
  deploy_file_gateway_module
  deploy_playback_control_module
  deploy_media_metadata_module
  deploy_observability_module
  deploy_audit_module
  restart_core_services_strict
  restart_default_storaged_pool_units
  start_services
  install_file_protocols_stack_best_effort
  run_qdrant_db_init_after_start
  optimize_qdrant_after_install
  start_pm2_node_apps_best_effort || warn "pm2 node apps are not fully online after final retry"
  verify_or_recover_nas_mm_docker_stack || warn "nas-mm Docker stack verification failed after install"

  log "done"
  log "service status: sudo nas-stackctl status"
}

main "$@"
