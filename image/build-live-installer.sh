#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FACTORY_DIR="$SCRIPT_DIR/factory"
INSTALLER_DIR="$SCRIPT_DIR/installer"
OUT_DIR="$SCRIPT_DIR/out"

usage() {
  cat <<USAGE
usage: $0 [options]

Build a Debian 13 live installer boot tree for TURN factory restore.

This removes the need to hand-provide --boot-files-dir to build-installer-iso.sh.
It uses Debian live-build and apt repositories; it does not require a Debian ISO
file as input.

Options:
  --factory-config <path>       Optional unattended factory config to embed in live rootfs.
  --source-profile <cn|global>  Reserved source profile label (default: global).
  --mirror <url>                Debian mirror (default: http://deb.debian.org/debian).
  --security-mirror <url>       Debian security mirror (default: http://security.debian.org/debian-security).
  --arch <amd64>                Target architecture (default: amd64).
  --output-dir <path>           Output boot files dir (default: build_package/image/out/live-boot-files).
  --work-dir <path>             Work directory (default: build_package/image/out/live-work).
  --keep-work                   Keep live-build work directory after copying output.
  -h, --help                    Show this help.
USAGE
}

FACTORY_CONFIG=""
SOURCE_PROFILE="global"
MIRROR="http://deb.debian.org/debian"
SECURITY_MIRROR="http://security.debian.org/debian-security"
ARCH="amd64"
OUTPUT_DIR="$OUT_DIR/live-boot-files"
WORK_DIR="$OUT_DIR/live-work"
KEEP_WORK=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --factory-config) FACTORY_CONFIG="${2:-}"; shift 2 ;;
    --source-profile) SOURCE_PROFILE="${2:-}"; shift 2 ;;
    --mirror) MIRROR="${2:-}"; shift 2 ;;
    --security-mirror) SECURITY_MIRROR="${2:-}"; shift 2 ;;
    --arch) ARCH="${2:-}"; shift 2 ;;
    --output-dir) OUTPUT_DIR="${2:-}"; shift 2 ;;
    --work-dir) WORK_DIR="${2:-}"; shift 2 ;;
    --keep-work) KEEP_WORK=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[live-build] unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

case "$ARCH" in
  amd64) ;;
  *) echo "[live-build] unsupported arch for first implementation: $ARCH" >&2; exit 2 ;;
esac

case "$SOURCE_PROFILE" in
  cn|global) ;;
  *) echo "[live-build] invalid source profile: $SOURCE_PROFILE" >&2; exit 2 ;;
esac

if [[ -n "$FACTORY_CONFIG" && ! -f "$FACTORY_CONFIG" ]]; then
  echo "[live-build] factory config not found: $FACTORY_CONFIG" >&2
  exit 2
fi

log() { echo "[live-build] $*"; }
die() { echo "[live-build][error] $*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing command: $1"
}

require_root() {
  [[ "${EUID:-$(id -u)}" -eq 0 ]] || die "please run as root"
}

copy_dir() {
  local src="$1"
  local dst="$2"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --exclude='.DS_Store' --exclude='._*' "$src"/ "$dst"/
  else
    cp -R "$src"/. "$dst"/
  fi
}

require_root
require_cmd lb
require_cmd rsync
require_cmd xorriso

[[ -x "$INSTALLER_DIR/turn-install-disk.sh" ]] || die "missing installer: $INSTALLER_DIR/turn-install-disk.sh"
[[ -x "$FACTORY_DIR/turn-factory-restore.sh" ]] || die "missing factory restore script: $FACTORY_DIR/turn-factory-restore.sh"

rm -rf "$WORK_DIR"
mkdir -p "$WORK_DIR" "$OUTPUT_DIR"

pushd "$WORK_DIR" >/dev/null

log "configuring Debian 13 trixie live installer"
lb config \
  --mode debian \
  --distribution trixie \
  --architectures "$ARCH" \
  --archive-areas "main contrib non-free-firmware" \
  --binary-images iso-hybrid \
  --bootloaders grub-efi \
  --debian-installer false \
  --mirror-bootstrap "$MIRROR" \
  --mirror-binary "$MIRROR" \
  --mirror-binary-security "$SECURITY_MIRROR" \
  --firmware-binary true \
  --firmware-chroot true \
  --apt-recommends false \
  --iso-volume "TURN_FACTORY"

mkdir -p config/package-lists config/includes.chroot/opt/turn-installer config/includes.chroot/etc/systemd/system/multi-user.target.wants

cat > config/package-lists/turn-live.list.chroot <<'EOF'
systemd-sysv
dbus
linux-image-amd64
live-boot
grub-efi-amd64
grub-efi-amd64-bin
efibootmgr
gdisk
parted
dosfstools
e2fsprogs
xfsprogs
util-linux
tar
zstd
rsync
python3
jq
curl
ca-certificates
EOF

cp "$INSTALLER_DIR/turn-install-disk.sh" config/includes.chroot/opt/turn-installer/turn-install-disk.sh
cp "$FACTORY_DIR/turn-factory-restore.sh" config/includes.chroot/opt/turn-installer/turn-factory-restore.sh
cp "$FACTORY_DIR/turn-factory-restore.service" config/includes.chroot/etc/systemd/system/turn-factory-restore.service
ln -sf ../turn-factory-restore.service config/includes.chroot/etc/systemd/system/multi-user.target.wants/turn-factory-restore.service

if [[ -n "$FACTORY_CONFIG" ]]; then
  cp "$FACTORY_CONFIG" config/includes.chroot/etc/turn-factory-install.conf
else
  log "no factory config provided; live image will boot without unattended restore"
fi

log "running live-build"
lb build

ISO="$(find "$WORK_DIR" -maxdepth 1 -type f \( -name '*.iso' -o -name 'live-image-*.hybrid.iso' \) | head -n 1)"
[[ -n "$ISO" && -f "$ISO" ]] || die "live-build did not produce an ISO"

log "extracting live boot tree to $OUTPUT_DIR"
rm -rf "$OUTPUT_DIR"
mkdir -p "$OUTPUT_DIR"
xorriso -osirrox on -indev "$ISO" -extract / "$OUTPUT_DIR" >/dev/null

popd >/dev/null

if [[ "$KEEP_WORK" -eq 0 ]]; then
  rm -rf "$WORK_DIR"
fi

log "boot files ready: $OUTPUT_DIR"

