#!/usr/bin/env bash
set -euo pipefail

CONFIG="/etc/turn-factory-install.conf"
INSTALLER="/opt/turn-installer/turn-install-disk.sh"
STATE_FILE="/run/turn-factory-restore-state.json"
RESTORE_STATE_STARTED=1
RESTORE_STATE_RUNNING=2
RESTORE_STATE_COMPLETE=10
RESTORE_STATE_FAILED=100

usage() {
  cat <<USAGE
usage: $0 [--config <path>]

Run TURN factory unattended restore. The config must explicitly define
TARGET_DISK_BY_ID or TARGET_DISK.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config) CONFIG="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[factory-restore] unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

log() { echo "[factory-restore] $*"; }
die() { echo "[factory-restore][error] $*" >&2; exit 1; }

write_restore_state() {
  local state="$1"
  local detail_code="${2:-0}"
  local target="${3:-}"
  local restore_id="${FACTORY_RESTORE_ID:-0}"
  mkdir -p "$(dirname "$STATE_FILE")"
  cat > "$STATE_FILE" <<JSON
{
  "schema_version": 1,
  "restore_state": ${state},
  "detail_code": ${detail_code},
  "factory_restore_id": ${restore_id},
  "target_disk": "${target}"
}
JSON
}

on_error() {
  local exit_code="$?"
  write_restore_state "$RESTORE_STATE_FAILED" "$exit_code" "${TARGET:-}" || true
  exit "$exit_code"
}

trap on_error ERR

[[ "${EUID:-$(id -u)}" -eq 0 ]] || die "please run as root"
[[ -f "$CONFIG" ]] || die "missing factory config: $CONFIG"
[[ -x "$INSTALLER" ]] || die "missing installer: $INSTALLER"

# shellcheck source=/dev/null
source "$CONFIG"
case "${FACTORY_RESTORE_ID:-0}" in
  ''|*[!0-9]*) die "FACTORY_RESTORE_ID must be an integer when set" ;;
esac
write_restore_state "$RESTORE_STATE_STARTED"

TARGET=""
if [[ -n "${TARGET_DISK_BY_ID:-}" ]]; then
  [[ -e "$TARGET_DISK_BY_ID" ]] || die "TARGET_DISK_BY_ID does not exist: $TARGET_DISK_BY_ID"
  TARGET="$(readlink -f "$TARGET_DISK_BY_ID")"
elif [[ -n "${TARGET_DISK:-}" ]]; then
  TARGET="$TARGET_DISK"
else
  die "factory config must set TARGET_DISK_BY_ID or TARGET_DISK"
fi

[[ -b "$TARGET" ]] || die "target is not a block device: $TARGET"

case "$TARGET" in
  /dev/sd*|/dev/vd*|/dev/xvd*|/dev/nvme*n*|/dev/mmcblk*) ;;
  *) die "target path is not an allowed disk device: $TARGET" ;;
esac

args=(
  --disk "$TARGET"
  --efi-mib "${EFI_MIB:-1024}"
  --recovery-gib "${RECOVERY_GIB:-4}"
  --system-gib "${SYSTEM_GIB:-32}"
  --model-gib "${MODEL_GIB:-80}"
  --persist-gib "${PERSIST_GIB:-16}"
  --state-gib "${STATE_GIB:-64}"
  --metadata-mib "${METADATA_MIB:-512}"
  --data-fstype "${DATA_FSTYPE:-ext4}"
  --bootloader-id "${BOOTLOADER_ID:-TURN}"
  --yes
)
if [[ "${STATE_ZFS_ENABLED:-0}" == "1" ]]; then
  args+=(--enable-state-zfs)
fi
if [[ "${SKIP_BOOTLOADER:-0}" == "1" ]]; then
  args+=(--skip-bootloader)
fi

log "restoring target disk: $TARGET"
write_restore_state "$RESTORE_STATE_RUNNING" 0 "$TARGET"
"$INSTALLER" "${args[@]}"
log "restore complete"
write_restore_state "$RESTORE_STATE_COMPLETE" 0 "$TARGET"

if [[ "${REBOOT_AFTER_INSTALL:-0}" == "1" ]]; then
  log "rebooting"
  systemctl reboot
fi
