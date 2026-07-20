#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "$SCRIPT_DIR/nas-path-defaults.sh" ]]; then
  # shellcheck source=nas-path-defaults.sh
  source "$SCRIPT_DIR/nas-path-defaults.sh"
elif [[ -f "$SCRIPT_DIR/../../scripts/nas-path-defaults.sh" ]]; then
  # shellcheck source=../../scripts/nas-path-defaults.sh
  source "$SCRIPT_DIR/../../scripts/nas-path-defaults.sh"
else
  echo "[turn-install][error] nas-path-defaults.sh not found" >&2
  exit 1
fi

PAYLOAD_ROOT="/payload"
ROOTFS_ARCHIVE="$PAYLOAD_ROOT/rootfs/rootfs.tar"
BUNDLE_ARCHIVE="$PAYLOAD_ROOT/bundles/nas_offline_bundle.tar.gz"
MODEL_PAYLOAD_DIR="$PAYLOAD_ROOT/models"
SYSTEM_MANIFEST="$PAYLOAD_ROOT/manifests/system.json"
MODEL_SHA_MANIFEST="$PAYLOAD_ROOT/manifests/model-files.sha256"

MOUNT_ROOT="/mnt/turn-install"
EFI_MIB=1024
RECOVERY_GIB=4
SYSTEM_GIB=32
MODEL_GIB=80
PERSIST_GIB=16
STATE_GIB=64
STATE_ZFS_ENABLED=0
METADATA_MIB=512
DATA_FSTYPE="ext4"
DRY_RUN=0
CONFIRM=0
INSTALL_BUNDLE_SERVICE=1
INSTALL_BOOTLOADER=1
BOOTLOADER_ID="TURN"
INSTALL_STATE_STARTED=1
INSTALL_STATE_PARTITIONED=2
INSTALL_STATE_FORMATTED=3
INSTALL_STATE_ROOTFS_INSTALLED=4
INSTALL_STATE_MODEL_INSTALLED=5
INSTALL_STATE_BUNDLE_STAGED=6
INSTALL_STATE_BOOTLOADER_INSTALLED=7
INSTALL_STATE_COMPLETE=10
INSTALL_STATE_FAILED=100

usage() {
  cat <<USAGE
usage: $0 --disk <device> [options]

Danger: this initializes the target disk for TURN ISO installation.

Options:
  --disk <device>              Target disk, e.g. /dev/sda or /dev/nvme0n1.
  --efi-mib <MiB>              EFI size (default: 1024).
  --recovery-gib <GiB>         Recovery size (default: 4).
  --system-gib <GiB>           Size for each system slot (default: 32).
  --model-gib <GiB>            Model partition size (default: 80).
  --persist-gib <GiB>          Persist partition size (default: 16).
  --state-gib <GiB>            ZFS state partition size for /var/lib/nas (default: 64).
  --enable-state-zfs           Create nasstate ZFS pool on the reserved state partition.
  --metadata-mib <MiB>         Metadata partition size (default: 512).
  --data-fstype <ext4|xfs>     Data filesystem type (default: ext4).
  --payload-root <path>        ISO payload root (default: /payload).
  --mount-root <path>          Temporary mount root (default: /mnt/turn-install).
  --no-bundle-firstboot        Do not install firstboot offline-bundle service.
  --bootloader-id <id>         UEFI bootloader ID (default: TURN).
  --skip-bootloader            Debug only: do not install target-disk bootloader.
  --dry-run                    Print partition plan only.
  --yes                        Required for destructive installation.
  -h, --help                   Show this help.
USAGE
}

DISK=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --disk) DISK="${2:-}"; shift 2 ;;
    --efi-mib) EFI_MIB="${2:-}"; shift 2 ;;
    --recovery-gib) RECOVERY_GIB="${2:-}"; shift 2 ;;
    --system-gib) SYSTEM_GIB="${2:-}"; shift 2 ;;
    --model-gib) MODEL_GIB="${2:-}"; shift 2 ;;
    --persist-gib) PERSIST_GIB="${2:-}"; shift 2 ;;
    --state-gib) STATE_GIB="${2:-}"; shift 2 ;;
    --enable-state-zfs) STATE_ZFS_ENABLED=1; shift ;;
    --metadata-mib) METADATA_MIB="${2:-}"; shift 2 ;;
    --data-fstype) DATA_FSTYPE="${2:-}"; shift 2 ;;
    --payload-root)
      PAYLOAD_ROOT="${2:-}"
      ROOTFS_ARCHIVE="$PAYLOAD_ROOT/rootfs/rootfs.tar"
      BUNDLE_ARCHIVE="$PAYLOAD_ROOT/bundles/nas_offline_bundle.tar.gz"
      MODEL_PAYLOAD_DIR="$PAYLOAD_ROOT/models"
      SYSTEM_MANIFEST="$PAYLOAD_ROOT/manifests/system.json"
      MODEL_SHA_MANIFEST="$PAYLOAD_ROOT/manifests/model-files.sha256"
      shift 2 ;;
    --mount-root) MOUNT_ROOT="${2:-}"; shift 2 ;;
    --no-bundle-firstboot) INSTALL_BUNDLE_SERVICE=0; shift ;;
    --bootloader-id) BOOTLOADER_ID="${2:-}"; shift 2 ;;
    --skip-bootloader) INSTALL_BOOTLOADER=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --yes) CONFIRM=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[turn-install] unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

[[ -n "$DISK" ]] || { usage >&2; exit 2; }
case "$DATA_FSTYPE" in
  ext4|xfs) ;;
  *) echo "[turn-install] unsupported data filesystem: $DATA_FSTYPE" >&2; exit 2 ;;
esac
case "$BOOTLOADER_ID" in
  *[!A-Za-z0-9_.-]*|"") echo "[turn-install] invalid bootloader id: $BOOTLOADER_ID" >&2; exit 2 ;;
esac

log() { echo "[turn-install] $*"; }
die() { echo "[turn-install][error] $*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing command: $1"
}

require_root() {
  [[ "${EUID:-$(id -u)}" -eq 0 ]] || die "please run as root"
}

part_path() {
  local disk="$1"
  local index="$2"
  if [[ "$disk" == *nvme* || "$disk" == *mmcblk* ]]; then
    printf '%sp%s\n' "$disk" "$index"
  else
    printf '%s%s\n' "$disk" "$index"
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

verify_payload_file() {
  local file="$1"
  local expected="$2"
  [[ -f "$file" ]] || die "missing payload file: $file"
  local got
  got="$(sha256_of "$file")"
  [[ "$got" == "$expected" ]] || die "sha256 mismatch for $file"
}

json_value() {
  local key="$1"
  local file="$2"
  python3 - "$key" "$file" <<'PY'
import json
import sys
key = sys.argv[1].split(".")
path = sys.argv[2]
with open(path, "r", encoding="utf-8") as f:
    data = json.load(f)
cur = data
for part in key:
    cur = cur[part]
print(cur)
PY
}

mount_partition() {
  local dev="$1"
  local target="$2"
  mkdir -p "$target"
  mount "$dev" "$target"
}

uuid_of() {
  blkid -s UUID -o value "$1"
}

append_fstab() {
  local root="$1"
  local uuid="$2"
  local mountpoint="$3"
  local fstype="$4"
  local options="$5"
  mkdir -p "$root/etc"
  printf 'UUID=%s %s %s %s 0 2\n' "$uuid" "$mountpoint" "$fstype" "$options" >> "$root/etc/fstab"
}

create_state_zfs_pool() {
  local root="$1"
  local dev="$2"
  local pool="${NAS_DEFAULT_STATE_ZFS_POOL_NAME:-nasstate}"
  mkdir -p "$root/var/lib/nas" "$root/etc/zfs"
  if zpool list -H -o name "$pool" >/dev/null 2>&1; then
    die "state ZFS pool already exists in installer environment: $pool"
  fi
  log "creating state ZFS pool ${pool} on ${dev} -> /var/lib/nas"
  zpool create -f \
    -R "$root" \
    -o ashift=12 \
    -o cachefile="$root/etc/zfs/zpool.cache" \
    -O mountpoint=/var/lib/nas \
    -O compression=lz4 \
    -O atime=off \
    -O xattr=sa \
    -O acltype=posixacl \
    "$pool" "$dev"
  zpool set autotrim=on "$pool" >/dev/null 2>&1 || true
  mkdir -p "$root/var/lib/nas"/{db,identity,mm-index,text-index,memory-index,workspaces,apps,app-installers,edge-proxy.d}
}

export_state_zfs_pool() {
  [[ "$STATE_ZFS_ENABLED" -eq 1 ]] || return 0
  local pool="${NAS_DEFAULT_STATE_ZFS_POOL_NAME:-nasstate}"
  if zpool list -H -o name "$pool" >/dev/null 2>&1; then
    log "exporting state ZFS pool ${pool}"
    zpool export "$pool"
  fi
}

write_install_state() {
  local state="$1"
  local detail_code="${2:-0}"
  local metadata_root="$MOUNT_ROOT/metadata"
  [[ -d "$metadata_root" ]] || return 0
  cat > "$metadata_root/install-state.json" <<JSON
{
  "schema_version": 1,
  "install_state": ${state},
  "detail_code": ${detail_code},
  "active_slot": 1,
  "system_a_label": "NAS_SYSTEM_A",
  "system_b_label": "NAS_SYSTEM_B",
  "model_mount": "$NAS_DEFAULT_AI_MODEL_DIR",
  "state_mount": "/var/lib/nas",
  "state_zfs_enabled": ${STATE_ZFS_ENABLED},
  "state_pool": "$NAS_DEFAULT_STATE_ZFS_POOL_NAME",
  "state_role": 2,
  "data_mount": "$NAS_DEFAULT_WEED_MOUNT_HOST",
  "data_role": 1,
  "seaweedfs_root": "$NAS_DEFAULT_SEAWEEDFS_ROOT",
  "persist_mount": "/persist"
}
JSON
}

on_error() {
  local exit_code="$?"
  write_install_state "$INSTALL_STATE_FAILED" "$exit_code" || true
  exit "$exit_code"
}

mount_chroot_runtime() {
  local root="$1"
  mkdir -p "$root/dev" "$root/dev/pts" "$root/proc" "$root/sys"
  mount --bind /dev "$root/dev"
  mount -t devpts devpts "$root/dev/pts"
  mount -t proc proc "$root/proc"
  mount -t sysfs sysfs "$root/sys"
}

install_bootloader() {
  local root="$1"
  local grub_target
  case "$(uname -m)" in
    x86_64|amd64) grub_target="x86_64-efi" ;;
    aarch64|arm64) grub_target="arm64-efi" ;;
    *) die "unsupported bootloader architecture: $(uname -m)" ;;
  esac
  [[ -d /sys/firmware/efi ]] || die "UEFI firmware not detected; factory restore currently supports UEFI boot only"
  mount_chroot_runtime "$root"
  chroot "$root" /bin/bash -lc "
    set -euo pipefail
    command -v grub-install >/dev/null 2>&1 || { echo 'grub-install not found in rootfs' >&2; exit 1; }
    if command -v update-grub >/dev/null 2>&1; then
      grub_config_cmd='update-grub'
    elif command -v grub-mkconfig >/dev/null 2>&1; then
      grub_config_cmd='grub-mkconfig -o /boot/grub/grub.cfg'
    else
      echo 'update-grub/grub-mkconfig not found in rootfs' >&2
      exit 1
    fi
    mkdir -p /boot/efi
    grub-install --target=${grub_target} --efi-directory=/boot/efi --bootloader-id=${BOOTLOADER_ID} --recheck
    grub-install --target=${grub_target} --efi-directory=/boot/efi --bootloader-id=${BOOTLOADER_ID} --removable --recheck
    eval \"\$grub_config_cmd\"
  "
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

install_firstboot_bundle_service() {
  local root="$1"
  mkdir -p "$root/etc/systemd/system/multi-user.target.wants"
  cat > "$root/etc/systemd/system/nas-offline-bundle-firstboot.service" <<'UNIT'
[Unit]
Description=Install TURN offline bundle on first boot
After=network-online.target local-fs.target
Wants=network-online.target
ConditionPathExists=/opt/nas-stack/offline-bundle/scripts/install.sh
ConditionPathExists=!/var/lib/nas-init/offline-bundle-installed

[Service]
Type=oneshot
ExecStart=/bin/bash /opt/nas-stack/offline-bundle/scripts/install.sh --profile full
ExecStartPost=/usr/bin/mkdir -p /var/lib/nas-init
ExecStartPost=/usr/bin/touch /var/lib/nas-init/offline-bundle-installed
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
UNIT
  ln -sf ../nas-offline-bundle-firstboot.service "$root/etc/systemd/system/multi-user.target.wants/nas-offline-bundle-firstboot.service"
}

write_nas_env_for_iso() {
  local root="$1"
  nas_default_write_env_file "$root/etc/nas/nas.env"
}

require_root
for cmd in awk blkid find mount partprobe sgdisk tar umount; do
  require_cmd "$cmd"
done
if [[ "$STATE_ZFS_ENABLED" -eq 1 ]]; then
  require_cmd zfs
  require_cmd zpool
fi
require_cmd mkfs.vfat
require_cmd mkfs.ext4
if [[ "$DATA_FSTYPE" == "xfs" ]]; then
  require_cmd mkfs.xfs
fi
require_cmd python3
trap on_error ERR

[[ -b "$DISK" ]] || die "target disk does not exist: $DISK"
[[ -f "$SYSTEM_MANIFEST" ]] || die "missing system manifest: $SYSTEM_MANIFEST"

ROOTFS_SHA="$(json_value payloads.rootfs.sha256 "$SYSTEM_MANIFEST")"
BUNDLE_SHA="$(json_value payloads.offline_bundle.sha256 "$SYSTEM_MANIFEST")"
MODEL_MANIFEST_SHA="$(json_value payloads.model_files.manifest_sha256 "$SYSTEM_MANIFEST")"
verify_payload_file "$ROOTFS_ARCHIVE" "$ROOTFS_SHA"
verify_payload_file "$BUNDLE_ARCHIVE" "$BUNDLE_SHA"
verify_payload_file "$MODEL_SHA_MANIFEST" "$MODEL_MANIFEST_SHA"

log "disk: $DISK"
log "layout: EFI=${EFI_MIB}MiB RECOVERY=${RECOVERY_GIB}GiB SYSTEM=${SYSTEM_GIB}GiB MODEL=${MODEL_GIB}GiB PERSIST=${PERSIST_GIB}GiB STATE=${STATE_GIB}GiB STATE_ZFS=${STATE_ZFS_ENABLED} METADATA=${METADATA_MIB}MiB DATA=remaining"

if [[ "$DRY_RUN" -eq 1 ]]; then
  exit 0
fi

[[ "$CONFIRM" -eq 1 ]] || die "refusing to wipe disk without --yes"

p1="$(part_path "$DISK" 1)"
p2="$(part_path "$DISK" 2)"
p3="$(part_path "$DISK" 3)"
p4="$(part_path "$DISK" 4)"
p5="$(part_path "$DISK" 5)"
p6="$(part_path "$DISK" 6)"
p7="$(part_path "$DISK" 7)"
p8="$(part_path "$DISK" 8)"
p9="$(part_path "$DISK" 9)"

log "unmounting existing mountpoints on target disk"
while IFS= read -r mp; do
  [[ -n "$mp" ]] || continue
  umount -R "$mp" >/dev/null 2>&1 || umount "$mp" >/dev/null 2>&1 || true
done < <(lsblk -nr -o MOUNTPOINT "$DISK" 2>/dev/null | awk 'NF{print}')

log "creating GPT partition table"
sgdisk --zap-all "$DISK"
sgdisk \
  -n "1:1MiB:+${EFI_MIB}MiB"       -t "1:EF00" -c "1:NAS_EFI" \
  -n "2:0:+${RECOVERY_GIB}GiB"     -t "2:8300" -c "2:NAS_RECOVERY" \
  -n "3:0:+${SYSTEM_GIB}GiB"       -t "3:8300" -c "3:NAS_SYSTEM_A" \
  -n "4:0:+${SYSTEM_GIB}GiB"       -t "4:8300" -c "4:NAS_SYSTEM_B" \
  -n "5:0:+${MODEL_GIB}GiB"        -t "5:8300" -c "5:NAS_MODEL" \
  -n "6:0:+${PERSIST_GIB}GiB"      -t "6:8300" -c "6:NAS_PERSIST" \
  -n "7:0:+${STATE_GIB}GiB"        -t "7:BF01" -c "7:nexusgen-state" \
  -n "8:-${METADATA_MIB}MiB:0"     -t "8:8300" -c "8:NAS_METADATA" \
  -n "9:0:0"                       -t "9:8300" -c "9:NAS_DATA" \
  "$DISK"
partprobe "$DISK" || true
sleep 1
write_install_state "$INSTALL_STATE_PARTITIONED"

for p in "$p1" "$p2" "$p3" "$p4" "$p5" "$p6" "$p7" "$p8" "$p9"; do
  [[ -b "$p" ]] || die "partition not found after partitioning: $p"
done

log "formatting partitions"
mkfs.vfat -F 32 -n NAS_EFI "$p1"
mkfs.ext4 -F -L NAS_RECOVERY "$p2"
mkfs.ext4 -F -L NAS_SYSTEM_A "$p3"
mkfs.ext4 -F -L NAS_SYSTEM_B "$p4"
mkfs.ext4 -F -L NAS_MODEL "$p5"
mkfs.ext4 -F -L NAS_PERSIST "$p6"
if [[ "$DATA_FSTYPE" == "ext4" ]]; then
  mkfs.ext4 -F -L NAS_DATA "$p9"
else
  mkfs.xfs -f -L NAS_DATA "$p9"
fi
mkfs.ext4 -F -L NAS_METADATA "$p8"
write_install_state "$INSTALL_STATE_FORMATTED"

rm -rf "$MOUNT_ROOT"
mkdir -p "$MOUNT_ROOT"/{system_a,system_b,recovery,model,persist,data,metadata}
trap 'export_state_zfs_pool >/dev/null 2>&1 || true; umount -R "$MOUNT_ROOT" >/dev/null 2>&1 || true' EXIT

mount_partition "$p3" "$MOUNT_ROOT/system_a"
mkdir -p "$MOUNT_ROOT/system_a/boot/efi"
mount_partition "$p1" "$MOUNT_ROOT/system_a/boot/efi"
mount_partition "$p2" "$MOUNT_ROOT/recovery"
mount_partition "$p4" "$MOUNT_ROOT/system_b"
mount_partition "$p5" "$MOUNT_ROOT/model"
mount_partition "$p6" "$MOUNT_ROOT/persist"
mount_partition "$p9" "$MOUNT_ROOT/data"
mount_partition "$p8" "$MOUNT_ROOT/metadata"

log "installing rootfs into system A"
tar -xpf "$ROOTFS_ARCHIVE" -C "$MOUNT_ROOT/system_a"
mkdir -p \
  "$MOUNT_ROOT/system_a/boot/efi" \
  "$MOUNT_ROOT/system_a/recovery" \
  "$MOUNT_ROOT/system_a/persist" \
  "$MOUNT_ROOT/system_a/metadata" \
  "$(nas_default_path_under_root "$MOUNT_ROOT/system_a" "$NAS_DEFAULT_AI_WORKSPACE_ROOT")" \
  "$(nas_default_path_under_root "$MOUNT_ROOT/system_a" "$NAS_DEFAULT_AI_MODEL_DIR")"
write_install_state "$INSTALL_STATE_ROOTFS_INSTALLED"

if [[ "$STATE_ZFS_ENABLED" -eq 1 ]]; then
  create_state_zfs_pool "$MOUNT_ROOT/system_a" "$p7"
else
  mkdir -p "$MOUNT_ROOT/system_a/var/lib/nas"/{db,identity,mm-index,text-index,memory-index,workspaces,apps,app-installers,edge-proxy.d}
fi

log "preparing data root for user-initialized SeaweedFS"
data_dirs=(
  "$(nas_default_path_under_data_mount "$MOUNT_ROOT/data" "$NAS_DEFAULT_SEAWEEDFS_ROOT/master")" \
  "$(nas_default_path_under_data_mount "$MOUNT_ROOT/data" "$NAS_DEFAULT_SEAWEEDFS_ROOT/filer")" \
  "$(nas_default_path_under_data_mount "$MOUNT_ROOT/data" "$NAS_DEFAULT_SEAWEEDFS_ROOT/vol")" \
  "$(nas_default_path_under_data_mount "$MOUNT_ROOT/data" "$NAS_DEFAULT_AI_WORKSPACE_ROOT")"
)
if workspace_data_dir="$(nas_default_path_under_data_mount "$MOUNT_ROOT/data" "$NAS_DEFAULT_DOCKER_WORKSPACE_ROOT")"; then
  data_dirs+=("$workspace_data_dir")
fi
mkdir -p "${data_dirs[@]}"

log "installing model payload"
if [[ -d "$MODEL_PAYLOAD_DIR" ]]; then
  (
    cd "$MODEL_PAYLOAD_DIR"
    tar -cpf - .
  ) | tar -xpf - -C "$MOUNT_ROOT/model"
fi
write_install_state "$INSTALL_STATE_MODEL_INSTALLED"

log "staging offline bundle"
mkdir -p "$MOUNT_ROOT/system_a/opt/nas-stack/offline-bundle"
tar -xpf "$BUNDLE_ARCHIVE" -C "$MOUNT_ROOT/system_a/opt/nas-stack/offline-bundle" --strip-components=1
write_install_state "$INSTALL_STATE_BUNDLE_STAGED"

log "preparing persist directories"
mkdir -p \
  "$MOUNT_ROOT/persist/nas/etc" \
  "$MOUNT_ROOT/persist/nas/var-lib" \
  "$MOUNT_ROOT/persist/secret" \
  "$MOUNT_ROOT/persist/docker" \
  "$MOUNT_ROOT/persist/nas-init"

NAS_DEFAULT_STATE_ZFS_ENABLED="$STATE_ZFS_ENABLED" write_nas_env_for_iso "$MOUNT_ROOT/system_a"
cp "$MOUNT_ROOT/system_a/etc/nas/nas.env" "$MOUNT_ROOT/persist/nas/etc/nas.env"

log "writing fstab"
cat > "$MOUNT_ROOT/system_a/etc/fstab" <<EOF
UUID=$(uuid_of "$p3") / ext4 defaults,noatime 0 1
EOF
append_fstab "$MOUNT_ROOT/system_a" "$(uuid_of "$p1")" /boot/efi vfat "umask=0077"
append_fstab "$MOUNT_ROOT/system_a" "$(uuid_of "$p2")" /recovery ext4 "defaults,noatime"
append_fstab "$MOUNT_ROOT/system_a" "$(uuid_of "$p6")" /persist ext4 "defaults,noatime"
append_fstab "$MOUNT_ROOT/system_a" "$(uuid_of "$p9")" "$NAS_DEFAULT_WEED_MOUNT_HOST" "$DATA_FSTYPE" "defaults,noatime"
append_fstab "$MOUNT_ROOT/system_a" "$(uuid_of "$p5")" "$NAS_DEFAULT_AI_MODEL_DIR" ext4 "defaults,noatime,ro"
append_fstab "$MOUNT_ROOT/system_a" "$(uuid_of "$p8")" /metadata ext4 "defaults,noatime"
printf '/persist/nas/etc /etc/nas none bind 0 0\n' >> "$MOUNT_ROOT/system_a/etc/fstab"
if [[ "$STATE_ZFS_ENABLED" -ne 1 ]]; then
  printf '/persist/nas/var-lib /var/lib/nas none bind 0 0\n' >> "$MOUNT_ROOT/system_a/etc/fstab"
fi
printf '/persist/secret /secret none bind 0 0\n' >> "$MOUNT_ROOT/system_a/etc/fstab"

if [[ "$INSTALL_BUNDLE_SERVICE" -eq 1 ]]; then
  install_firstboot_bundle_service "$MOUNT_ROOT/system_a"
fi

lock_root_password "$MOUNT_ROOT/system_a"

if [[ "$INSTALL_BOOTLOADER" -eq 1 ]]; then
  log "installing target bootloader"
  install_bootloader "$MOUNT_ROOT/system_a"
  write_install_state "$INSTALL_STATE_BOOTLOADER_INSTALLED"
fi

log "writing install metadata"
write_install_state "$INSTALL_STATE_COMPLETE"
cp "$SYSTEM_MANIFEST" "$MOUNT_ROOT/metadata/system-manifest.json"
cp "$MODEL_SHA_MANIFEST" "$MOUNT_ROOT/metadata/model-files.sha256"

export_state_zfs_pool

log "installation complete"
log "target root: $MOUNT_ROOT/system_a"
