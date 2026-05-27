#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=ab-common.sh
source "$SCRIPT_DIR/ab-common.sh"

usage() {
  cat <<USAGE
usage: $0 --slot <A|B> [options]

Sets the active boot slot for GRUB by updating grubenv saved_entry.
This assumes your GRUB menu entries are named 'NAS Slot A' / 'NAS Slot B',
or you pass explicit --entry.

Options:
  --slot <A|B>             target slot
  --entry <menuentry>      override menuentry name
  --grubenv <path>         grubenv path (default auto: /boot/grub/grubenv, /boot/grub2/grubenv)

Notes:
  - This is meant to be run from the currently booted system (A or B).
  - It does not modify grub.cfg; it only updates grubenv variables.
USAGE
}

SLOT=""
ENTRY=""
GRUBENV="${GRUBENV:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --slot) SLOT="${2:-}"; shift 2 ;;
    --entry) ENTRY="${2:-}"; shift 2 ;;
    --grubenv) GRUBENV="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown arg: $1" ;;
  esac
done

[[ -n "$SLOT" ]] || { usage; exit 2; }

case "$SLOT" in
  A|a) SLOT="A" ;;
  B|b) SLOT="B" ;;
  *) die "invalid --slot: $SLOT (A|B)" ;;
esac

require_root
require_cmd grub-editenv

if [[ -z "$ENTRY" ]]; then
  if [[ "$SLOT" == "A" ]]; then
    ENTRY="NAS Slot A"
  else
    ENTRY="NAS Slot B"
  fi
fi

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

log "setting grubenv saved_entry='$ENTRY' (slot=$SLOT) using $GRUBENV"
grub-editenv "$GRUBENV" set "saved_entry=$ENTRY"
grub-editenv "$GRUBENV" set "nas_ab_active_slot=$SLOT"

log "done"
