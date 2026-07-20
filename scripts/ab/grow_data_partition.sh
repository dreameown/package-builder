#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=ab-common.sh
source "$SCRIPT_DIR/ab-common.sh"

usage() {
  cat <<USAGE
usage: $0 --disk <device> [options]

Expands the DATA partition (partition 5) to fill remaining disk space and grows filesystem.
This supports ext4 and xfs on the DATA partition.

Options:
  --disk <device>        target disk (e.g. /dev/sda, /dev/nvme0n1)
  --mountpoint <path>    where data is mounted (default: /data)
  --dry-run              print actions only

Required env to proceed (unless --dry-run):
  AB_YES_I_UNDERSTAND=1
USAGE
}

DISK=""
MP="${MP:-/data}"
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --disk) DISK="${2:-}"; shift 2 ;;
    --mountpoint) MP="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown arg: $1" ;;
  esac
done

[[ -n "$DISK" ]] || { usage; exit 2; }
blockdev_exists "$DISK" || die "disk not found: $DISK"

require_root
require_cmd sgdisk
require_cmd partprobe
require_cmd lsblk
require_cmd blkid
require_cmd growpart || warn "growpart not found; will use sgdisk --move-second-header and -e (best-effort)"

if [[ "$DRY_RUN" != "1" ]]; then
  confirm_dangerous "about to grow DATA partition on $DISK"
fi

p5="$(dev_part "$DISK" 5)"
blockdev_exists "$p5" || die "DATA partition not found: $p5"

fst="$(fstype_of "$p5")"
[[ -n "$fst" ]] || die "cannot detect filesystem type on $p5"

log "DATA partition: $p5 (fstype=$fst)"

if [[ "$DRY_RUN" == "1" ]]; then
  log "[dry-run] would resize partition 5 and grow filesystem ($fst)"
  exit 0
fi

if command -v growpart >/dev/null 2>&1; then
  log "growing partition with growpart"
  growpart "$DISK" 5
else
  warn "growpart not available; attempting sgdisk recovery + resize (best-effort)"
  # -e: relocate backup GPT table to end of disk
  sgdisk -e "$DISK" || true
  # Resize partition 5 to end: sgdisk -d 5 -n 5:start:0 requires knowing start.
  # We avoid destructive edits; user should install cloud-guest-utils (growpart) if this fails.
  die "install growpart (cloud-guest-utils) for safe online resize"
fi

partprobe "$DISK" || true
sleep 1

if [[ ! -d "$MP" ]]; then
  warn "mountpoint does not exist: $MP (continuing; filesystem will be resized on device)"
fi

case "$fst" in
  ext4)
    require_cmd resize2fs
    log "growing ext4 filesystem"
    resize2fs "$p5"
    ;;
  xfs)
    require_cmd xfs_growfs
    if mountpoint_is_mounted "$MP"; then
      log "growing xfs filesystem on mountpoint $MP"
      xfs_growfs "$MP"
    else
      die "xfs must be mounted to grow; mount $p5 to $MP then rerun"
    fi
    ;;
  *)
    die "unsupported DATA filesystem type: $fst (supported: ext4, xfs)"
    ;;
esac

log "done"
