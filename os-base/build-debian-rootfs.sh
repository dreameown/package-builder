#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_CONFIG="$SCRIPT_DIR/configs/debian-13-trixie-amd64.conf"

usage() {
  cat <<USAGE
usage: $0 --config <path> [options]

Build a Debian rootfs tarball for the TURN installer OS base.

Options:
  --config <path>       Rootfs build config (default: $DEFAULT_CONFIG).
  --out-dir <path>      Override output directory.
  --work-dir <path>     Override work directory.
  --keep-work           Keep rootfs work directory after packaging.
  -h, --help            Show this help.
USAGE
}

CONFIG="$DEFAULT_CONFIG"
OUT_DIR_OVERRIDE=""
WORK_DIR_OVERRIDE=""
KEEP_WORK=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config) CONFIG="${2:-}"; shift 2 ;;
    --out-dir) OUT_DIR_OVERRIDE="${2:-}"; shift 2 ;;
    --work-dir) WORK_DIR_OVERRIDE="${2:-}"; shift 2 ;;
    --keep-work) KEEP_WORK=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[os-base] unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

[[ -f "$CONFIG" ]] || { echo "[os-base] missing config: $CONFIG" >&2; exit 2; }
# shellcheck source=/dev/null
source "$CONFIG"
# shellcheck source=../scripts/nas-path-defaults.sh
source "$SCRIPT_DIR/../scripts/nas-path-defaults.sh"

: "${OS_ID:?missing OS_ID in config}"
: "${OS_VERSION_ID:?missing OS_VERSION_ID in config}"
: "${OS_CODENAME:?missing OS_CODENAME in config}"
: "${OS_ARCH:?missing OS_ARCH in config}"
: "${DEBIAN_MIRROR:?missing DEBIAN_MIRROR in config}"
: "${COMPONENTS:?missing COMPONENTS in config}"
: "${PACKAGE_LIST:?missing PACKAGE_LIST in config}"
: "${OUTPUT_NAME:?missing OUTPUT_NAME in config}"

OUT_DIR="${OUT_DIR_OVERRIDE:-$SCRIPT_DIR/out/$OUTPUT_NAME}"
WORK_DIR="${WORK_DIR_OVERRIDE:-$SCRIPT_DIR/work/$OUTPUT_NAME}"
ROOTFS_DIR="$WORK_DIR/rootfs"
OVERLAY_DIR="$SCRIPT_DIR/overlays/rootfs"
PACKAGE_FILE="$SCRIPT_DIR/configs/$PACKAGE_LIST"
MANIFEST_FILE="$OUT_DIR/rootfs.manifest.json"
ROOTFS_TAR="$OUT_DIR/rootfs.tar.zst"

log() { echo "[os-base] $*"; }
die() { echo "[os-base][error] $*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing command: $1"
}

require_root() {
  [[ "${EUID:-$(id -u)}" -eq 0 ]] || die "please run as root"
}

copy_dir() {
  local src="$1"
  local dst="$2"
  [[ -d "$src" ]] || return 0
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --exclude='.DS_Store' --exclude='._*' "$src"/ "$dst"/
  else
    cp -R "$src"/. "$dst"/
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

read_packages() {
  awk '
    /^[[:space:]]*#/ { next }
    NF == 0 { next }
    { print $1 }
  ' "$PACKAGE_FILE" | paste -sd, -
}

write_sources() {
  local root="$1"
  local apt_components
  apt_components="${COMPONENTS//,/ }"
  mkdir -p "$root/etc/apt/sources.list.d"
  cat > "$root/etc/apt/sources.list" <<EOF
deb $DEBIAN_MIRROR $OS_CODENAME $apt_components
deb $DEBIAN_MIRROR ${OS_CODENAME}-updates $apt_components
deb $SECURITY_MIRROR ${OS_CODENAME}-security $apt_components
EOF
}

configure_base_files() {
  local root="$1"
  local model_dir
  model_dir="$(nas_default_path_under_root "$root" "$NAS_DEFAULT_AI_MODEL_DIR")"
  echo "$HOSTNAME" > "$root/etc/hostname"
  cat > "$root/etc/hosts" <<EOF
127.0.0.1 localhost
127.0.1.1 $HOSTNAME
::1 localhost ip6-localhost ip6-loopback
EOF
  cat > "$root/etc/os-release.turn" <<EOF
TURN_OS_BASE=1
TURN_OS_ID=$OS_ID
TURN_OS_VERSION_ID=$OS_VERSION_ID
TURN_OS_CODENAME=$OS_CODENAME
TURN_OS_ARCH=$OS_ARCH
EOF
  mkdir -p "$root/etc/nas" "$model_dir" "$(nas_default_path_under_root "$root" "$NAS_DEFAULT_WEED_MOUNT_HOST")" "$root/persist" "$root/metadata" "$root/recovery"
}

lock_root_password() {
  local root="$1"
  local shadow="$root/etc/shadow"
  [[ -f "$shadow" ]] || return 0
  local tmp
  tmp="$(mktemp)"
  awk -F: 'BEGIN{OFS=FS} $1=="root" {$2="!"} {print}' "$shadow" > "$tmp"
  install -m 0600 "$tmp" "$shadow"
  rm -f "$tmp"
}

cleanup_mounts() {
  if mountpoint -q "$ROOTFS_DIR/dev/pts" 2>/dev/null; then umount "$ROOTFS_DIR/dev/pts" || true; fi
  if mountpoint -q "$ROOTFS_DIR/dev" 2>/dev/null; then umount "$ROOTFS_DIR/dev" || true; fi
  if mountpoint -q "$ROOTFS_DIR/proc" 2>/dev/null; then umount "$ROOTFS_DIR/proc" || true; fi
  if mountpoint -q "$ROOTFS_DIR/sys" 2>/dev/null; then umount "$ROOTFS_DIR/sys" || true; fi
}

mount_chroot_filesystems() {
  mount --bind /dev "$ROOTFS_DIR/dev"
  mount -t devpts devpts "$ROOTFS_DIR/dev/pts"
  mount -t proc proc "$ROOTFS_DIR/proc"
  mount -t sysfs sysfs "$ROOTFS_DIR/sys"
}

write_manifest() {
  local rootfs_sha="$1"
  mkdir -p "$OUT_DIR"
  cat > "$MANIFEST_FILE" <<JSON
{
  "schema_version": 1,
  "os_id": "$OS_ID",
  "os_version_id": "$OS_VERSION_ID",
  "os_codename": "$OS_CODENAME",
  "arch": "$OS_ARCH",
  "rootfs": {
    "path": "rootfs.tar.zst",
    "sha256": "$rootfs_sha"
  },
  "model_mount": "$NAS_DEFAULT_AI_MODEL_DIR",
  "data_mount": "$NAS_DEFAULT_WEED_MOUNT_HOST",
  "seaweedfs_root": "$NAS_DEFAULT_SEAWEEDFS_ROOT"
}
JSON
}

require_root
require_cmd awk
require_cmd chroot
require_cmd debootstrap
require_cmd mount
require_cmd tar
require_cmd zstd
[[ -f "$PACKAGE_FILE" ]] || die "missing package list: $PACKAGE_FILE"

trap cleanup_mounts EXIT

log "config: $CONFIG"
log "building Debian $OS_VERSION_ID ($OS_CODENAME) for $OS_ARCH"
rm -rf "$ROOTFS_DIR"
mkdir -p "$ROOTFS_DIR" "$OUT_DIR"

log "running debootstrap"
debootstrap \
  --arch="$OS_ARCH" \
  --components="$COMPONENTS" \
  --variant=minbase \
  "$OS_CODENAME" \
  "$ROOTFS_DIR" \
  "$DEBIAN_MIRROR"

write_sources "$ROOTFS_DIR"
configure_base_files "$ROOTFS_DIR"
copy_dir "$OVERLAY_DIR" "$ROOTFS_DIR"
nas_default_write_env_file "$ROOTFS_DIR/etc/nas/nas.env"
mkdir -p "$ROOTFS_DIR/etc/systemd/system/multi-user.target.wants"
ln -sf ../nas-root-password-locked.service "$ROOTFS_DIR/etc/systemd/system/multi-user.target.wants/nas-root-password-locked.service"

log "installing package set"
mount_chroot_filesystems
chroot "$ROOTFS_DIR" /usr/bin/apt-get update
PACKAGES="$(read_packages)"
chroot "$ROOTFS_DIR" /usr/bin/env DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get install -y --no-install-recommends ${PACKAGES//,/ }
chroot "$ROOTFS_DIR" /usr/bin/apt-get clean
rm -rf "$ROOTFS_DIR/var/lib/apt/lists/"*
cleanup_mounts

lock_root_password "$ROOTFS_DIR"

log "creating rootfs archive"
rm -f "$ROOTFS_TAR"
tar --numeric-owner --xattrs --acls -C "$ROOTFS_DIR" -cpf - . | zstd -T0 -19 -o "$ROOTFS_TAR"
ROOTFS_SHA="$(sha256_of "$ROOTFS_TAR")"
write_manifest "$ROOTFS_SHA"

if [[ "$KEEP_WORK" -eq 0 ]]; then
  rm -rf "$WORK_DIR"
fi

log "rootfs ready: $ROOTFS_TAR"
log "manifest ready: $MANIFEST_FILE"
