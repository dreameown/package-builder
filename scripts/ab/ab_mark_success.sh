#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=ab-common.sh
source "$SCRIPT_DIR/ab-common.sh"

usage() {
  cat <<USAGE
usage: $0 --current-slot <A|B> [options]

Marks the currently booted slot as successful and (optionally) isolates the other slot.
This is intended to be executed AFTER verifying that slot B booted successfully.

What it does:
  - Writes grubenv variables so next boot prefers current slot
  - Optionally prevents accidental boot to the other slot by changing its fstab handling

Options:
  --current-slot <A|B>     slot you are currently running from
  --isolate-other <0|1>    default: 1
  --grubenv <path>         grubenv path (default auto)
USAGE
}

CUR=""
ISOLATE_OTHER="${ISOLATE_OTHER:-1}"
GRUBENV="${GRUBENV:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --current-slot) CUR="${2:-}"; shift 2 ;;
    --isolate-other) ISOLATE_OTHER="${2:-}"; shift 2 ;;
    --grubenv) GRUBENV="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown arg: $1" ;;
  esac
done

[[ -n "$CUR" ]] || { usage; exit 2; }
case "$CUR" in
  A|a) CUR="A" ;;
  B|b) CUR="B" ;;
  *) die "invalid --current-slot: $CUR (A|B)" ;;
esac

require_root
require_cmd grub-editenv

other="A"
if [[ "$CUR" == "A" ]]; then other="B"; fi

if [[ -z "$GRUBENV" ]]; then
  if [[ -f /boot/grub/grubenv ]]; then
    GRUBENV="/boot/grub/grubenv"
  elif [[ -f /boot/grub2/grubenv ]]; then
    GRUBENV="/boot/grub2/grubenv"
  else
    die "cannot find grubenv (try --grubenv)"
  fi
fi

[[ -f "$GRUBENV" ]] || die "grubenv not found: $GRUBENV"

entry="NAS Slot ${CUR}"
log "marking slot $CUR as successful; prefer boot entry '$entry'"
grub-editenv "$GRUBENV" set "saved_entry=$entry"
grub-editenv "$GRUBENV" set "nas_ab_active_slot=$CUR"
grub-editenv "$GRUBENV" set "nas_ab_slot_${CUR}_ok=1"

if [[ "$ISOLATE_OTHER" == "1" ]]; then
  # "Isolation" in a conservative sense:
  # - mark other slot as not-ok so tooling can refuse switching back automatically
  # - do not delete data or partitions automatically
  grub-editenv "$GRUBENV" set "nas_ab_slot_${other}_ok=0"
  log "isolated other slot ($other) by marking it not-ok in grubenv (no destructive actions)"
fi

log "done"
