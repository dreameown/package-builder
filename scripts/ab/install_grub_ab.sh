#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=ab-common.sh
source "$SCRIPT_DIR/ab-common.sh"

usage() {
  cat <<USAGE
usage: $0 --disk <device> --slot <A|B> [options]

Installs GRUB (UEFI) into the disk EFI partition and generates menu entries for slot A/B.
This should be run after installing rootfs to at least one slot.

Requirements:
  - UEFI boot (recommended). Script currently targets UEFI (grub-install --target=x86_64-efi or arm64-efi).
  - Partitions created by partition_ab_disk.sh
  - Root partitions contain /boot (or /boot under /) and can generate grub.cfg

Options:
  --disk <device>        e.g. /dev/sda, /dev/nvme0n1
  --slot <A|B>           slot to chroot into for installing grub + generating config (active)
  --mount <path>         mount root under (default: /mnt/nas-rootfs)
  --arch <amd64|arm64>   force arch (default: auto from uname -m)
  --dry-run              print actions only

Required env to proceed (unless --dry-run):
  AB_YES_I_UNDERSTAND=1
USAGE
}

DISK=""
SLOT=""
MNT="${MNT:-/mnt/nas-rootfs}"
ARCH="${ARCH:-}"
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --disk) DISK="${2:-}"; shift 2 ;;
    --slot) SLOT="${2:-}"; shift 2 ;;
    --mount) MNT="${2:-}"; shift 2 ;;
    --arch) ARCH="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown arg: $1" ;;
  esac
done

[[ -n "$DISK" && -n "$SLOT" ]] || { usage; exit 2; }
blockdev_exists "$DISK" || die "disk not found: $DISK"

case "$SLOT" in
  A|a) SLOT="A" ;;
  B|b) SLOT="B" ;;
  *) die "invalid --slot: $SLOT (A|B)" ;;
esac

require_root
require_cmd mount
require_cmd umount
require_cmd blkid
require_cmd lsblk

if [[ "$DRY_RUN" != "1" ]]; then
  confirm_dangerous "about to install/update GRUB on disk $DISK (UEFI)"
fi

if ! is_uefi; then
  die "UEFI not detected (/sys/firmware/efi missing). This script currently supports UEFI GRUB only."
fi

host_arch="$(uname -m)"
if [[ -z "$ARCH" ]]; then
  case "$host_arch" in
    x86_64|amd64) ARCH="amd64" ;;
    aarch64|arm64) ARCH="arm64" ;;
    *) die "unsupported host arch: $host_arch (use --arch)" ;;
  esac
fi

case "$ARCH" in
  amd64) grub_target="x86_64-efi" ;;
  arm64) grub_target="arm64-efi" ;;
  *) die "invalid --arch: $ARCH (amd64|arm64)" ;;
esac

p1="$(dev_part "$DISK" 1)"
p2="$(dev_part "$DISK" 2)"
p3="$(dev_part "$DISK" 3)"
root_part="$p2"
if [[ "$SLOT" == "B" ]]; then
  root_part="$p3"
fi

blockdev_exists "$p1" || die "EFI partition missing: $p1"
blockdev_exists "$root_part" || die "root partition missing: $root_part"

if [[ "$DRY_RUN" == "1" ]]; then
  log "[dry-run] would mount $root_part -> $MNT, mount EFI, chroot, grub-install ($grub_target), grub-mkconfig"
  exit 0
fi

ensure_dir "$MNT"
ensure_dir "$MNT/boot/efi"

if mountpoint_is_mounted "$MNT"; then
  die "mountpoint already mounted: $MNT"
fi

log "mount root partition for slot $SLOT"
mount "$root_part" "$MNT"
trap 'umount -R "$MNT" >/dev/null 2>&1 || umount "$MNT" >/dev/null 2>&1 || true' EXIT

log "mount EFI partition"
mount "$p1" "$MNT/boot/efi"

# Bind mounts for chroot.
for d in /dev /proc /sys; do
  ensure_dir "$MNT$d"
  mount --bind "$d" "$MNT$d"
done

log "installing grub inside chroot (target=$grub_target)"
chroot "$MNT" /bin/bash -lc "
  set -euo pipefail
  command -v grub-install >/dev/null 2>&1 || { echo 'grub-install not found in rootfs; install grub-efi package first' >&2; exit 1; }
  command -v grub-mkconfig >/dev/null 2>&1 || command -v update-grub >/dev/null 2>&1 || { echo 'grub-mkconfig/update-grub not found' >&2; exit 1; }

  mkdir -p /boot/efi
  grub-install --target=${grub_target} --efi-directory=/boot/efi --bootloader-id=NAS --recheck

  if command -v grub-mkconfig >/dev/null 2>&1; then
    grub-mkconfig -o /boot/grub/grub.cfg
  else
    update-grub
  fi
"

log "done: grub installed/updated for slot $SLOT"
