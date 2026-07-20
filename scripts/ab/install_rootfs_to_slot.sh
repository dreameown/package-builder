#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=ab-common.sh
source "$SCRIPT_DIR/ab-common.sh"

usage() {
  cat <<USAGE
usage: $0 --disk <device> --slot <A|B> --rootfs-tar <path> [options]

Installs an OS root filesystem tarball into the selected slot partition.

Assumptions:
  - Disk already partitioned by partition_ab_disk.sh:
      p1=EFI, p2=ROOT_A, p3=ROOT_B, p4=STATE_ZFS, p5=DATA
  - Rootfs tarball contains a complete Linux rootfs (/, /etc, /usr, /boot, ...)
  - Slot filesystem is ext4

Options:
  --disk <device>        e.g. /dev/sda, /dev/nvme0n1
  --slot <A|B>           target slot
  --rootfs-tar <path>    rootfs tar.gz (or tar) to extract
  --mount <path>         mount root under (default: /mnt/nas-rootfs)
  --dry-run              print actions only

Required env to proceed (unless --dry-run):
  AB_YES_I_UNDERSTAND=1
USAGE
}

DISK=""
SLOT=""
ROOTFS_TAR=""
MNT="${MNT:-/mnt/nas-rootfs}"
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --disk) DISK="${2:-}"; shift 2 ;;
    --slot) SLOT="${2:-}"; shift 2 ;;
    --rootfs-tar) ROOTFS_TAR="${2:-}"; shift 2 ;;
    --mount) MNT="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown arg: $1" ;;
  esac
done

[[ -n "$DISK" && -n "$SLOT" && -n "$ROOTFS_TAR" ]] || { usage; exit 2; }
blockdev_exists "$DISK" || die "disk not found: $DISK"
[[ -f "$ROOTFS_TAR" ]] || die "rootfs tar not found: $ROOTFS_TAR"

case "$SLOT" in
  A|a) SLOT="A" ;;
  B|b) SLOT="B" ;;
  *) die "invalid --slot: $SLOT (A|B)" ;;
esac

require_root
require_cmd tar
require_cmd mount
require_cmd umount
require_cmd lsblk

if [[ "$DRY_RUN" != "1" ]]; then
  confirm_dangerous "about to overwrite rootfs contents for slot $SLOT on $DISK"
fi

p1="$(dev_part "$DISK" 1)"
p2="$(dev_part "$DISK" 2)"
p3="$(dev_part "$DISK" 3)"
root_part="$p2"
if [[ "$SLOT" == "B" ]]; then
  root_part="$p3"
fi

blockdev_exists "$p1" || die "EFI partition missing: $p1"
blockdev_exists "$root_part" || die "root partition missing: $root_part"

log "disk=$DISK slot=$SLOT root_part=$root_part efi_part=$p1"

if [[ "$DRY_RUN" == "1" ]]; then
  log "[dry-run] would mount $root_part -> $MNT and extract $ROOTFS_TAR"
  exit 0
fi

ensure_dir "$MNT"
ensure_dir "$MNT/boot/efi"

if mountpoint_is_mounted "$MNT"; then
  die "mountpoint already mounted: $MNT"
fi

log "mount root partition"
mount "$root_part" "$MNT"
trap 'umount -R "$MNT" >/dev/null 2>&1 || umount "$MNT" >/dev/null 2>&1 || true' EXIT

log "mount EFI partition"
mount "$p1" "$MNT/boot/efi"

log "clearing existing rootfs content (except mount points)"
shopt -s dotglob
rm -rf "$MNT"/* 2>/dev/null || true
shopt -u dotglob

log "extracting rootfs tarball"
tar -xpf "$ROOTFS_TAR" -C "$MNT"

log "ensuring /boot/efi exists"
ensure_dir "$MNT/boot/efi"

log "done: installed rootfs to slot $SLOT"
