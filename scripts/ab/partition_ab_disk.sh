#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=ab-common.sh
source "$SCRIPT_DIR/ab-common.sh"

usage() {
  cat <<USAGE
usage: $0 --disk <device> [options]

Danger: this will WIPE the disk partition table.

Layout (GPT):
  1) EFI      (FAT32)   default 1024MiB
  2) ROOT_A   (ext4)    default 20GiB
  3) ROOT_B   (ext4)    default 20GiB
  4) STATE    (ZFS)     default 64GiB, PARTLABEL=nexusgen-state
  5) DATA     (ext4)    rest of disk

Options:
  --disk <device>        target disk (e.g. /dev/sda, /dev/nvme0n1)
  --efi-mib <MiB>        EFI size in MiB (default: 1024)
  --root-gib <GiB>       each root slot size in GiB (default: 20)
  --state-gib <GiB>      ZFS state partition size for /var/lib/nas (default: 64)
  --enable-state-zfs     Create nasstate ZFS pool on the reserved state partition
  --data-fstype <type>   data fs type (ext4|xfs) (default: ext4)
  --dry-run              print actions only

Required env to proceed (unless --dry-run):
  AB_YES_I_UNDERSTAND=1
USAGE
}

DISK=""
EFI_MIB="${EFI_MIB:-1024}"
ROOT_GIB="${ROOT_GIB:-20}"
STATE_GIB="${STATE_GIB:-64}"
STATE_ZFS_ENABLED="${STATE_ZFS_ENABLED:-0}"
DATA_FSTYPE="${DATA_FSTYPE:-ext4}"
STATE_ZFS_POOL="${STATE_ZFS_POOL:-nasstate}"
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --disk) DISK="${2:-}"; shift 2 ;;
    --efi-mib) EFI_MIB="${2:-}"; shift 2 ;;
    --root-gib) ROOT_GIB="${2:-}"; shift 2 ;;
    --state-gib) STATE_GIB="${2:-}"; shift 2 ;;
    --enable-state-zfs) STATE_ZFS_ENABLED=1; shift ;;
    --data-fstype) DATA_FSTYPE="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown arg: $1" ;;
  esac
done

[[ -n "$DISK" ]] || { usage; exit 2; }
blockdev_exists "$DISK" || die "disk not found: $DISK"

case "$DATA_FSTYPE" in
  ext4|xfs) ;;
  *) die "unsupported --data-fstype: $DATA_FSTYPE (ext4|xfs)" ;;
esac

require_root
require_cmd sgdisk
require_cmd partprobe
require_cmd lsblk
require_cmd mkfs.vfat
require_cmd mkfs.ext4
if [[ "$STATE_ZFS_ENABLED" == "1" ]]; then
  require_cmd zpool
fi
if [[ "$DATA_FSTYPE" == "xfs" ]]; then
  require_cmd mkfs.xfs
fi

if [[ "$DRY_RUN" != "1" ]]; then
  confirm_dangerous "about to wipe and repartition $DISK"
fi

p1="$(dev_part "$DISK" 1)"
p2="$(dev_part "$DISK" 2)"
p3="$(dev_part "$DISK" 3)"
p4="$(dev_part "$DISK" 4)"
p5="$(dev_part "$DISK" 5)"

log "disk: $DISK"
log "EFI:  ${EFI_MIB}MiB"
log "ROOT: ${ROOT_GIB}GiB per slot"
log "STATE: ${STATE_GIB}GiB ZFS enabled=${STATE_ZFS_ENABLED} pool=${STATE_ZFS_POOL}"
log "DATA fstype: $DATA_FSTYPE"

if [[ "$DRY_RUN" == "1" ]]; then
  if [[ "$STATE_ZFS_ENABLED" == "1" ]]; then
    log "[dry-run] would run sgdisk, zpool create, and mkfs on: $p1 $p2 $p3 $p4 $p5"
  else
    log "[dry-run] would run sgdisk and mkfs on: $p1 $p2 $p3 $p5; reserved state partition left unformatted: $p4"
  fi
  exit 0
fi

# Try to unmount anything on that disk (best-effort).
for mp in $(lsblk -nr -o MOUNTPOINT "$DISK" 2>/dev/null | awk 'NF{print}'); do
  warn "unmounting $mp (best-effort)"
  umount -R "$mp" >/dev/null 2>&1 || umount "$mp" >/dev/null 2>&1 || true
done

log "zapping existing GPT/MBR (sgdisk --zap-all)"
sgdisk --zap-all "$DISK"

log "creating GPT partitions"
# Partition boundaries:
# - EFI: +EFI_MIB
# - ROOT_A: +ROOT_GIB
# - ROOT_B: +ROOT_GIB
# - STATE: +STATE_GIB
# - DATA: rest
sgdisk \
  -n "1:1MiB:+${EFI_MIB}MiB" -t "1:EF00" -c "1:NAS_EFI" \
  -n "2:0:+${ROOT_GIB}GiB" -t "2:8300" -c "2:NAS_ROOT_A" \
  -n "3:0:+${ROOT_GIB}GiB" -t "3:8300" -c "3:NAS_ROOT_B" \
  -n "4:0:+${STATE_GIB}GiB" -t "4:BF01" -c "4:nexusgen-state" \
  -n "5:0:0"             -t "5:8300" -c "5:NAS_DATA" \
  "$DISK"

partprobe "$DISK" || true
sleep 1

blockdev_exists "$p1" || die "partition not found after sgdisk: $p1"
blockdev_exists "$p2" || die "partition not found after sgdisk: $p2"
blockdev_exists "$p3" || die "partition not found after sgdisk: $p3"
blockdev_exists "$p4" || die "partition not found after sgdisk: $p4"
blockdev_exists "$p5" || die "partition not found after sgdisk: $p5"

log "format EFI (FAT32) -> $p1"
mkfs.vfat -F 32 -n NAS_EFI "$p1"

log "format ROOT_A (ext4) -> $p2"
mkfs.ext4 -F -L NAS_ROOT_A "$p2"

log "format ROOT_B (ext4) -> $p3"
mkfs.ext4 -F -L NAS_ROOT_B "$p3"

if [[ "$STATE_ZFS_ENABLED" == "1" ]]; then
  log "create STATE ZFS pool ${STATE_ZFS_POOL} -> $p4"
  zpool create -f -N \
    -o ashift=12 \
    -O mountpoint=/var/lib/nas \
    -O compression=lz4 \
    -O atime=off \
    -O xattr=sa \
    -O acltype=posixacl \
    "$STATE_ZFS_POOL" "$p4"
  zpool set autotrim=on "$STATE_ZFS_POOL" >/dev/null 2>&1 || true
  zpool export "$STATE_ZFS_POOL"
else
  log "STATE ZFS disabled; reserved partition left unformatted: $p4"
fi

log "format DATA ($DATA_FSTYPE) -> $p5"
if [[ "$DATA_FSTYPE" == "ext4" ]]; then
  mkfs.ext4 -F -L NAS_DATA "$p5"
else
  mkfs.xfs -f -L NAS_DATA "$p5"
fi

log "done. partitions:"
lsblk -o NAME,SIZE,FSTYPE,LABEL,PARTLABEL,MOUNTPOINT "$DISK"
