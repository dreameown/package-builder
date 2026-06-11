#!/usr/bin/env bash
set -euo pipefail

MODEL_PART=""
PERSIST_PART=""
DATA_PART=""
METADATA_PART=""
RECOVERY_PART=""
ROOT_PART=""
EFI_PART=""
DATA_FSTYPE="ext4"
DRY_RUN=0
CONFIRM=0

usage() {
  cat <<USAGE
usage: $0 --model-part <dev> --persist-part <dev> --data-part <dev> --metadata-part <dev> [options]

Provision TURN mount layout on an already installed Debian system.

This script does not create partitions and does not guess disks. It formats and
mounts the explicitly provided partitions, writes /etc/fstab, prepares bind
mounts, and creates the stable model/data/persist directories.

Required:
  --model-part <dev>       Dedicated model partition -> /opt/nas/system/nas-ai/models
  --persist-part <dev>     Persist partition -> /persist
  --data-part <dev>        User SeaweedFS data root -> /data/tank
  --metadata-part <dev>    Metadata partition -> /metadata

Optional:
  --recovery-part <dev>    Recovery partition -> /recovery
  --efi-part <dev>         EFI partition -> /boot/efi
  --root-part <dev>        Root partition UUID for fstab /
  --data-fstype <ext4|xfs> Data filesystem type (default: ext4)
  --dry-run                Print actions without writing.
  --yes                    Required because provided partitions are formatted.
  -h, --help               Show this help.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --model-part) MODEL_PART="${2:-}"; shift 2 ;;
    --persist-part) PERSIST_PART="${2:-}"; shift 2 ;;
    --data-part) DATA_PART="${2:-}"; shift 2 ;;
    --metadata-part) METADATA_PART="${2:-}"; shift 2 ;;
    --recovery-part) RECOVERY_PART="${2:-}"; shift 2 ;;
    --efi-part) EFI_PART="${2:-}"; shift 2 ;;
    --root-part) ROOT_PART="${2:-}"; shift 2 ;;
    --data-fstype) DATA_FSTYPE="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --yes) CONFIRM=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[provision-layout] unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

[[ -n "$MODEL_PART" && -n "$PERSIST_PART" && -n "$DATA_PART" && -n "$METADATA_PART" ]] || {
  usage >&2
  exit 2
}
case "$DATA_FSTYPE" in
  ext4|xfs) ;;
  *) echo "[provision-layout] unsupported data filesystem: $DATA_FSTYPE" >&2; exit 2 ;;
esac

log() { echo "[provision-layout] $*"; }
die() { echo "[provision-layout][error] $*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing command: $1"
}

run() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[provision-layout][dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

require_root() {
  [[ "${EUID:-$(id -u)}" -eq 0 ]] || die "please run as root"
}

ensure_block() {
  local dev="$1"
  [[ -b "$dev" ]] || die "not a block device: $dev"
}

uuid_of() {
  blkid -s UUID -o value "$1"
}

format_ext4() {
  local dev="$1" label="$2"
  run mkfs.ext4 -F -L "$label" "$dev"
}

format_data() {
  local dev="$1"
  if [[ "$DATA_FSTYPE" == "ext4" ]]; then
    run mkfs.ext4 -F -L NAS_DATA "$dev"
  else
    run mkfs.xfs -f -L NAS_DATA "$dev"
  fi
}

mount_dev() {
  local dev="$1" target="$2"
  run mkdir -p "$target"
  if [[ "$DRY_RUN" -eq 0 ]]; then
    mountpoint -q "$target" || run mount "$dev" "$target"
  else
    run mount "$dev" "$target"
  fi
}

append_fstab_line() {
  local line="$1"
  local fstab="/etc/fstab"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] fstab += $line"
    return 0
  fi
  grep -Fqx "$line" "$fstab" 2>/dev/null || printf '%s\n' "$line" >> "$fstab"
}

write_nas_env() {
  local env_file="/etc/nas/nas.env"
  run mkdir -p /etc/nas
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] write $env_file"
    return 0
  fi
  cat > "$env_file" <<'EOF'
NAS_CONFIG_DIR=/etc/nas
NAS_SECRETS_DIR=/secret
NAS_STATE_DIR=/var/lib/nas
NAS_LOG_DIR=/var/log/nas
NAS_RUN_DIR=/run/nas
NAS_IDENTITY_ROOT=/var/lib/nas/identity
NAS_INIT_ROOT=/var/lib/nas-init
NAS_INSTALL_ROOT=/opt/nas-stack
NAS_WEED_MOUNT_HOST=/data/tank
NAS_AI_MODELS_REL=system/nas-ai/models
NAS_AI_WORKSPACE_REL=system/nas-ai/workspace
NAS_AI_MODEL_ROOT_HOST=/opt/nas/system/nas-ai/models
NAS_AI_WORKSPACE_ROOT_HOST=/data/tank/system/nas-ai/workspace
NAS_AI_MODEL_DIR=/opt/nas/system/nas-ai/models
NAS_AI_WORKSPACE_ROOT=/data/tank/system/nas-ai/workspace
NAS_INDEX_PATH_STRIP_PREFIX=/data/tank
NAS_DOCKER_DATA_DISK_SOURCE=/data/tank
NAS_DOCKER_DATA_DISK_MOUNT_TARGET=/data/tank
NAS_DOCKER_WORKSPACE_ROOT=/data/tank/nas-workspaces
EOF
}

require_root
for cmd in blkid mount mkfs.ext4; do
  require_cmd "$cmd"
done
if [[ "$DATA_FSTYPE" == "xfs" ]]; then
  require_cmd mkfs.xfs
fi

for dev in "$MODEL_PART" "$PERSIST_PART" "$DATA_PART" "$METADATA_PART"; do
  ensure_block "$dev"
done
[[ -z "$RECOVERY_PART" ]] || ensure_block "$RECOVERY_PART"
[[ -z "$EFI_PART" ]] || ensure_block "$EFI_PART"
[[ -z "$ROOT_PART" ]] || ensure_block "$ROOT_PART"

if [[ "$DRY_RUN" -eq 0 && "$CONFIRM" -ne 1 ]]; then
  die "refusing to format partitions without --yes"
fi

log "formatting TURN partitions"
format_ext4 "$MODEL_PART" NAS_MODEL
format_ext4 "$PERSIST_PART" NAS_PERSIST
format_data "$DATA_PART"
format_ext4 "$METADATA_PART" NAS_METADATA
[[ -z "$RECOVERY_PART" ]] || format_ext4 "$RECOVERY_PART" NAS_RECOVERY

log "mounting TURN partitions"
mount_dev "$DATA_PART" /data/tank
mount_dev "$MODEL_PART" /opt/nas/system/nas-ai/models
mount_dev "$PERSIST_PART" /persist
mount_dev "$METADATA_PART" /metadata
[[ -z "$RECOVERY_PART" ]] || mount_dev "$RECOVERY_PART" /recovery
[[ -z "$EFI_PART" ]] || mount_dev "$EFI_PART" /boot/efi

log "creating stable directory layout"
run mkdir -p \
  /data/tank/seaweedfs/master \
  /data/tank/seaweedfs/filer \
  /data/tank/seaweedfs/vol \
  /data/tank/system/nas-ai/workspace \
  /data/tank/nas-workspaces \
  /persist/nas/etc \
  /persist/nas/var-lib \
  /persist/secret \
  /persist/docker \
  /persist/nas-init \
  /etc/nas \
  /var/lib/nas \
  /secret

write_nas_env
if [[ "$DRY_RUN" -eq 0 ]]; then
  cp /etc/nas/nas.env /persist/nas/etc/nas.env
fi

log "writing fstab"
if [[ -n "$ROOT_PART" ]]; then
  append_fstab_line "UUID=$(uuid_of "$ROOT_PART") / ext4 defaults,noatime 0 1"
fi
if [[ -n "$EFI_PART" ]]; then
  append_fstab_line "UUID=$(uuid_of "$EFI_PART") /boot/efi vfat umask=0077 0 2"
fi
if [[ -n "$RECOVERY_PART" ]]; then
  append_fstab_line "UUID=$(uuid_of "$RECOVERY_PART") /recovery ext4 defaults,noatime 0 2"
fi
append_fstab_line "UUID=$(uuid_of "$DATA_PART") /data/tank $DATA_FSTYPE defaults,noatime 0 2"
append_fstab_line "UUID=$(uuid_of "$MODEL_PART") /opt/nas/system/nas-ai/models ext4 defaults,noatime,ro 0 2"
append_fstab_line "UUID=$(uuid_of "$PERSIST_PART") /persist ext4 defaults,noatime 0 2"
append_fstab_line "UUID=$(uuid_of "$METADATA_PART") /metadata ext4 defaults,noatime 0 2"
append_fstab_line "/persist/nas/etc /etc/nas none bind 0 0"
append_fstab_line "/persist/nas/var-lib /var/lib/nas none bind 0 0"
append_fstab_line "/persist/secret /secret none bind 0 0"

if [[ "$DRY_RUN" -eq 0 ]]; then
  log "applying bind mounts"
  mountpoint -q /etc/nas || mount --bind /persist/nas/etc /etc/nas
  mountpoint -q /var/lib/nas || mount --bind /persist/nas/var-lib /var/lib/nas
  mountpoint -q /secret || mount --bind /persist/secret /secret
fi

log "layout provisioned"
