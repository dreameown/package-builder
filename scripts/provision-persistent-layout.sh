#!/usr/bin/env bash
# Provision persistent NAS layout after base OS installation.
#
# Target contract for this repo:
#   rootfs / rootA / rootB  : replaceable system layer
#   /persist               : SSD persistent NAS state, configs, docker cache
#   /persist/secret        : device secrets, exposed as /secret
#   /persist/nas/etc       : NAS config, exposed as /etc/nas
#   ZFS user data          : managed by zpool/zfs/nas-storaged, not mounted here
#   /data/tank             : default SeaweedFS FUSE/user-data mount path
#   /tank                  : default ZFS pool root for SeaweedFS state
#
# Typical fresh install:
#   sudo bash provision-persistent-layout.sh \
#     --disk /dev/nvme0n1 \
#     --persist-size 80GiB \
#     --yes
#
# Existing partitions:
#   sudo bash provision-persistent-layout.sh \
#     --persist-partition /dev/nvme0n1p4 \
#     --yes
#
# After all engineering software is installed, optional immutable mode:
#   sudo bash provision-persistent-layout.sh --enable-root-readonly --yes

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=nas-path-defaults.sh
source "$SCRIPT_DIR/nas-path-defaults.sh"

SCRIPT_NAME="$(basename "$0")"
MARKER_BEGIN="# BEGIN NAS_PERSISTENT_LAYOUT"
MARKER_END="# END NAS_PERSISTENT_LAYOUT"

DISK=""
PERSIST_PARTITION=""
DATA_PARTITION=""
ZFS_DATA_PARTITION=""
PERSIST_SIZE="80GiB"
CREATE_DATA=0
CREATE_ZFS_DATA=0
YES=0
DRY_RUN=0
FORCE_FORMAT=0
DOCKER_PERSIST=1
ENABLE_ROOT_READONLY=0
USER_DATA_ROOT="/data/tank"
ZFS_POOL_ROOT="/tank"
REQUIRE_USER_DATA_MOUNTED=0

PERSIST_MOUNT="/persist"
DATA_MOUNT="/data"
CANONICAL_TANK="${USER_DATA_ROOT}"

log() { echo "[nas-layout] $*" >&2; }
warn() { echo "[nas-layout][warn] $*" >&2; }
die() { echo "[nas-layout][error] $*" >&2; exit 1; }

usage() {
  cat <<USAGE
usage: sudo bash ${SCRIPT_NAME} [options]

Options:
  --disk DEV                  system SSD with free space at the end; creates missing partitions
  --persist-partition DEV     existing partition for /persist
  --data-partition DEV        legacy ext4 partition for /data; not needed for ZFS user data
  --zfs-data-partition DEV    existing partition reserved for ZFS user data; not formatted or mounted
  --persist-size SIZE         persist partition size when creating it (default: ${PERSIST_SIZE})
  --create-data               legacy: create/use remaining free space as /data ext4
  --create-zfs-data           create remaining free space as a ZFS-reserved data partition only
  --user-data-root PATH       ZFS/SeaweedFS user-data mount path (default: ${USER_DATA_ROOT})
  --zfs-root PATH             ZFS pool root path for SeaweedFS state (default: ${ZFS_POOL_ROOT})
  --require-user-data-mounted fail if --user-data-root is not already mounted
  --force-format              reformat provided partitions even if they already have a filesystem
  --no-docker-persist         do not set Docker data-root to /persist/docker
  --enable-root-readonly      enable late boot remount of / as read-only
  --dry-run                   print destructive actions without executing them
  --yes                       required for partition/format/fstab changes
  -h, --help                  show this help

Fresh OS example:
  sudo bash ${SCRIPT_NAME} --disk /dev/nvme0n1 --persist-size 80GiB --yes

Safe staged flow:
  1. Run this script without --enable-root-readonly.
  2. Create/import ZFS pool and let nas-storaged mount user data at --user-data-root.
  3. Install NAS bundle and engineering software.
  4. Run: sudo bash ${SCRIPT_NAME} --enable-root-readonly --yes
USAGE
}

run() {
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '[dry-run] '
    printf '%q ' "$@"
    printf '\n'
    return 0
  fi
  "$@"
}

require_root() {
  [[ "${EUID:-$(id -u)}" -eq 0 ]] || die "please run as root"
  [[ "$(uname -s)" == "Linux" ]] || die "this script is intended for Linux target hosts"
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing command: $1"
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --disk) DISK="${2:-}"; shift 2 ;;
      --persist-partition) PERSIST_PARTITION="${2:-}"; shift 2 ;;
      --data-partition) DATA_PARTITION="${2:-}"; shift 2 ;;
      --zfs-data-partition) ZFS_DATA_PARTITION="${2:-}"; shift 2 ;;
      --persist-size) PERSIST_SIZE="${2:-}"; shift 2 ;;
      --create-data) CREATE_DATA=1; shift ;;
      --create-zfs-data) CREATE_ZFS_DATA=1; shift ;;
      --user-data-root) USER_DATA_ROOT="${2:-}"; CANONICAL_TANK="${USER_DATA_ROOT}"; shift 2 ;;
      --zfs-root) ZFS_POOL_ROOT="${2:-}"; shift 2 ;;
      --require-user-data-mounted) REQUIRE_USER_DATA_MOUNTED=1; shift ;;
      --force-format) FORCE_FORMAT=1; shift ;;
      --no-docker-persist) DOCKER_PERSIST=0; shift ;;
      --enable-root-readonly) ENABLE_ROOT_READONLY=1; shift ;;
      --dry-run) DRY_RUN=1; shift ;;
      --yes) YES=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "unknown argument: $1" ;;
    esac
  done
}

confirm_intent() {
  if [[ "$YES" != "1" ]]; then
    die "refusing to change partitions/fstab without --yes; use --dry-run to preview"
  fi
}

validate_inputs() {
  need_cmd findmnt
  need_cmd lsblk
  need_cmd blkid
  need_cmd awk
  need_cmd sed
  need_cmd rsync
  need_cmd mount
  need_cmd umount

  if [[ -n "$DISK" ]]; then
    need_cmd parted
    need_cmd partprobe
    [[ -b "$DISK" || "$DRY_RUN" == "1" ]] || die "--disk is not a block device: $DISK"
  fi

  if [[ -n "$PERSIST_PARTITION" && ! -b "$PERSIST_PARTITION" && "$DRY_RUN" != "1" ]]; then
    die "--persist-partition is not a block device: $PERSIST_PARTITION"
  fi
  if [[ -n "$DATA_PARTITION" && ! -b "$DATA_PARTITION" && "$DRY_RUN" != "1" ]]; then
    die "--data-partition is not a block device: $DATA_PARTITION"
  fi
  if [[ -n "$ZFS_DATA_PARTITION" && ! -b "$ZFS_DATA_PARTITION" && "$DRY_RUN" != "1" ]]; then
    die "--zfs-data-partition is not a block device: $ZFS_DATA_PARTITION"
  fi
  if [[ "$CREATE_DATA" == "1" && "$CREATE_ZFS_DATA" == "1" ]]; then
    die "use only one of --create-data or --create-zfs-data"
  fi

  if [[ -z "$PERSIST_PARTITION" && -z "$DISK" && "$ENABLE_ROOT_READONLY" != "1" ]]; then
    die "provide --persist-partition or --disk"
  fi
  if [[ "$CREATE_DATA" == "1" && -z "$DISK" && -z "$DATA_PARTITION" ]]; then
    die "--create-data needs --disk, unless --data-partition is provided"
  fi
  if [[ "$CREATE_ZFS_DATA" == "1" && -z "$DISK" && -z "$ZFS_DATA_PARTITION" ]]; then
    die "--create-zfs-data needs --disk, unless --zfs-data-partition is provided"
  fi
  [[ "$USER_DATA_ROOT" == /* ]] || die "--user-data-root must be an absolute path"
  [[ "$ZFS_POOL_ROOT" == /* ]] || die "--zfs-root must be an absolute path"
}

size_to_mib() {
  local raw="$1"
  awk -v s="$raw" '
    BEGIN {
      gsub(/[[:space:]]/, "", s)
      n=s
      unit="MiB"
      if (s ~ /[A-Za-z]+$/) {
        unit=s
        sub(/^[0-9.]+/, "", unit)
        n=s
        sub(/[A-Za-z]+$/, "", n)
      }
      if (unit == "MiB" || unit == "M" || unit == "MB") print int(n)
      else if (unit == "GiB" || unit == "G" || unit == "GB") print int(n * 1024)
      else if (unit == "TiB" || unit == "T" || unit == "TB") print int(n * 1024 * 1024)
      else print int(n)
    }'
}

largest_free_region_mib() {
  local disk="$1"
  parted -s -m "$disk" unit MiB print free |
    awk -F: '
      /free/ {
        start=$2; end=$3; size=$4
        gsub("MiB", "", start); gsub("MiB", "", end); gsub("MiB", "", size)
        if (size > best) { best=size; best_start=start; best_end=end }
      }
      END {
        if (best > 0) printf "%.0f %.0f %.0f\n", best_start, best_end, best
      }'
}

partition_list() {
  local disk="$1"
  lsblk -nrpo NAME "$disk" | tail -n +2 | sort
}

new_partition_from_diff() {
  local before="$1" after="$2"
  comm -13 <(printf '%s\n' "$before") <(printf '%s\n' "$after") | tail -n1
}

create_partition() {
  local disk="$1" name="$2" start_mib="$3" end_mib="$4" fs_type="${5:-ext4}"
  local before after part
  if [[ "$DRY_RUN" == "1" ]]; then
    log "would create partition ${name}: ${disk} ${start_mib}MiB..${end_mib}MiB"
    echo "/dev/dry-run-${name}"
    return 0
  fi
  before="$(partition_list "$disk" || true)"
  log "creating partition ${name}: ${disk} ${start_mib}MiB..${end_mib}MiB"
  if [[ -n "$fs_type" ]]; then
    run parted -s "$disk" mkpart "$name" "$fs_type" "${start_mib}MiB" "${end_mib}MiB"
  else
    run parted -s "$disk" mkpart "$name" "${start_mib}MiB" "${end_mib}MiB"
  fi
  run partprobe "$disk" || true
  sleep 2
  after="$(partition_list "$disk" || true)"
  part="$(new_partition_from_diff "$before" "$after")"
  [[ -n "$part" ]] || die "could not detect new partition for $name"
  echo "$part"
}

create_missing_partitions() {
  [[ -n "$DISK" ]] || return 0
  if [[ -n "$PERSIST_PARTITION" &&
        ( "$CREATE_DATA" != "1" || -n "$DATA_PARTITION" ) &&
        ( "$CREATE_ZFS_DATA" != "1" || -n "$ZFS_DATA_PARTITION" ) ]]; then
    return 0
  fi

  local region start end free persist_mib persist_end data_start data_end
  region="$(largest_free_region_mib "$DISK")"
  [[ -n "$region" ]] || die "no free region found on $DISK; create partitions manually and pass --persist-partition/--data-partition"
  read -r start end free <<<"$region"
  start=$((start + 1))

  persist_mib="$(size_to_mib "$PERSIST_SIZE")"

  if [[ -z "$PERSIST_PARTITION" ]]; then
    [[ "$persist_mib" -ge 1024 ]] || die "--persist-size is too small: $PERSIST_SIZE"
    [[ "$free" -gt "$persist_mib" ]] || die "free space ${free}MiB is smaller than persist size ${persist_mib}MiB"
    persist_end=$((start + persist_mib))
    PERSIST_PARTITION="$(create_partition "$DISK" nas-persist "$start" "$persist_end" ext4)"
    start="$persist_end"
  fi

  if [[ "$CREATE_DATA" == "1" && -z "$DATA_PARTITION" ]]; then
    data_start="$start"
    data_end="$end"
    [[ $((data_end - data_start)) -ge 1024 ]] || die "remaining data space is too small"
    DATA_PARTITION="$(create_partition "$DISK" nas-data "$data_start" "$data_end" ext4)"
  fi

  if [[ "$CREATE_ZFS_DATA" == "1" && -z "$ZFS_DATA_PARTITION" ]]; then
    data_start="$start"
    data_end="$end"
    [[ $((data_end - data_start)) -ge 1024 ]] || die "remaining ZFS data space is too small"
    ZFS_DATA_PARTITION="$(create_partition "$DISK" nas-zfs-data "$data_start" "$data_end" "")"
  fi
}

fs_type() {
  blkid -o value -s TYPE "$1" 2>/dev/null || true
}

uuid_of() {
  if [[ "$DRY_RUN" == "1" && "$1" == /dev/dry-run-* ]]; then
    echo "dry-run-${1##*/}"
    return 0
  fi
  blkid -o value -s UUID "$1" 2>/dev/null || true
}

ensure_ext4() {
  local dev="$1" label="$2"
  local typ
  typ="$(fs_type "$dev")"
  if [[ -n "$typ" && "$FORCE_FORMAT" != "1" ]]; then
    [[ "$typ" == "ext4" ]] || die "$dev has filesystem $typ; use --force-format to replace it with ext4"
    log "$dev already has ext4; keeping existing data"
    return 0
  fi
  log "formatting $dev as ext4 label=$label"
  run mkfs.ext4 -F -L "$label" "$dev"
}

backup_fstab_once() {
  if [[ ! -f /etc/fstab.nas-layout.bak ]]; then
    run cp -a /etc/fstab /etc/fstab.nas-layout.bak
    log "backed up /etc/fstab to /etc/fstab.nas-layout.bak"
  fi
}

replace_fstab_block() {
  local block="$1"
  backup_fstab_once
  local tmp
  tmp="$(mktemp)"
  sed "/^${MARKER_BEGIN}$/,/^${MARKER_END}$/d" /etc/fstab > "$tmp"
  {
    cat "$tmp"
    printf '\n%s\n' "$MARKER_BEGIN"
    printf '%s\n' "$block"
    printf '%s\n' "$MARKER_END"
  } > "${tmp}.new"
  run install -m 0644 "${tmp}.new" /etc/fstab
  rm -f "$tmp" "${tmp}.new"
}

stop_write_heavy_services() {
  if ! command -v systemctl >/dev/null 2>&1; then
    return 0
  fi
  local units=(
    nas-mm-docker.service
    nas-file-gateway.service
    nas-playback-control.service
    nas-agent-tools-system.service
    nas-ai-runtime.service
    nas-ai-gateway.service
    nas-ai-worker-cpu.service
    nas-ai-worker-gpu.service
    nas-index-system.service
    nas-root.service
    nas-user.service
    nas-infra-qdrant.service
    nas-infra-nats.service
    docker.service
  )
  local u
  for u in "${units[@]}"; do
    systemctl stop "$u" >/dev/null 2>&1 || true
  done
}

copy_if_real_dir() {
  local src="$1" dst="$2"
  [[ -d "$src" ]] || return 0
  if findmnt -R "$src" >/dev/null 2>&1; then
    warn "skip migrating $src because it is already a mount point"
    return 0
  fi
  run mkdir -p "$dst"
  log "syncing existing $src -> $dst"
  run rsync -aHAX --numeric-ids "$src"/ "$dst"/
}

path_is_on_non_root_mount() {
  local path="$1"
  local probe="$path"
  while [[ ! -e "$probe" && "$probe" != "/" ]]; do
    probe="$(dirname "$probe")"
  done
  local target
  target="$(findmnt -n -o TARGET --target "$probe" 2>/dev/null | head -n1 || true)"
  [[ -n "$target" && "$target" != "/" ]]
}

mount_base_partitions() {
  local persist_uuid data_uuid fstab_block
  persist_uuid="$(uuid_of "$PERSIST_PARTITION")"
  [[ -n "$persist_uuid" ]] || die "cannot read UUID from $PERSIST_PARTITION"

  fstab_block="UUID=${persist_uuid} ${PERSIST_MOUNT} ext4 defaults,noatime 0 2"
  if [[ -n "$DATA_PARTITION" ]]; then
    data_uuid="$(uuid_of "$DATA_PARTITION")"
    [[ -n "$data_uuid" ]] || die "cannot read UUID from $DATA_PARTITION"
    fstab_block="${fstab_block}
UUID=${data_uuid} ${DATA_MOUNT} ext4 defaults,noatime 0 2"
  fi

  run mkdir -p "$PERSIST_MOUNT"
  [[ -z "$DATA_PARTITION" ]] || run mkdir -p "$DATA_MOUNT"
  replace_fstab_block "$fstab_block"
  run mount -a
  findmnt "$PERSIST_MOUNT" >/dev/null || die "/persist is not mounted"
  if [[ -n "$DATA_PARTITION" ]]; then
    findmnt "$DATA_MOUNT" >/dev/null || die "/data is not mounted"
  fi
}

prepare_persist_tree() {
  run mkdir -p \
    /persist/nas/var-lib \
    /persist/nas/etc \
    /persist/nas/log \
    /persist/nas/init \
    /persist/secret \
    /persist/nats \
    /persist/seaweedfs \
    /persist/cache/var-cache-nas \
    /persist/tmp/var-tmp-nas-installer \
    /persist/docker \
    /persist/backup/pre-layout

  copy_if_real_dir /var/lib/nas /persist/nas/var-lib
 copy_if_real_dir /etc/nas /persist/nas/etc
 copy_if_real_dir /secret /persist/secret
 copy_if_real_dir /var/log/nas /persist/nas/log
  copy_if_real_dir /var/lib/nas-init /persist/nas/init
  copy_if_real_dir /var/lib/nats /persist/nats
  copy_if_real_dir /var/lib/seaweedfs /persist/seaweedfs
  copy_if_real_dir /var/cache/nas /persist/cache/var-cache-nas
}

prepare_data_tree() {
  if [[ -n "$DATA_PARTITION" ]]; then
    run mkdir -p \
      "${CANONICAL_TANK}/users" \
      "${CANONICAL_TANK}/system/nas-ai/models" \
      "${CANONICAL_TANK}/system/nas-ai/workspace/cpu" \
      "${CANONICAL_TANK}/system/nas-ai/workspace/gpu"
    return 0
  fi

  if path_is_on_non_root_mount "$CANONICAL_TANK"; then
    run mkdir -p \
      "${CANONICAL_TANK}/users" \
      "${CANONICAL_TANK}/system/nas-ai/models" \
      "${CANONICAL_TANK}/system/nas-ai/workspace/cpu" \
      "${CANONICAL_TANK}/system/nas-ai/workspace/gpu"
  elif [[ "$REQUIRE_USER_DATA_MOUNTED" == "1" ]]; then
    die "user data root is not on a mounted ZFS/FUSE path: $CANONICAL_TANK"
  else
    warn "skip creating user/model dirs: $CANONICAL_TANK is not mounted yet"
  fi
}

append_bind_mounts() {
  local block persist_uuid data_uuid
  persist_uuid="$(uuid_of "$PERSIST_PARTITION")"
  block="UUID=${persist_uuid} ${PERSIST_MOUNT} ext4 defaults,noatime 0 2
/persist/nas/var-lib /var/lib/nas none bind,x-systemd.requires-mounts-for=/persist 0 0
/persist/nas/etc /etc/nas none bind,x-systemd.requires-mounts-for=/persist 0 0
/persist/nas/log /var/log/nas none bind,x-systemd.requires-mounts-for=/persist 0 0
/persist/nas/init /var/lib/nas-init none bind,x-systemd.requires-mounts-for=/persist 0 0
/persist/secret /secret none bind,x-systemd.requires-mounts-for=/persist 0 0
/persist/nats /var/lib/nats none bind,x-systemd.requires-mounts-for=/persist 0 0
/persist/seaweedfs /var/lib/seaweedfs none bind,x-systemd.requires-mounts-for=/persist 0 0
/persist/cache/var-cache-nas /var/cache/nas none bind,x-systemd.requires-mounts-for=/persist 0 0"

  if [[ -n "$DATA_PARTITION" ]]; then
    data_uuid="$(uuid_of "$DATA_PARTITION")"
    block="${block}
UUID=${data_uuid} ${DATA_MOUNT} ext4 defaults,noatime 0 2"
  fi

  run mkdir -p /var/lib/nas /etc/nas /var/log/nas /var/lib/nas-init /secret /var/lib/nats /var/lib/seaweedfs /var/cache/nas
  replace_fstab_block "$block"
  run mount -a
}

write_nas_env_defaults() {
  run mkdir -p /etc/nas
  if [[ ! -f /etc/nas/nas.env ]]; then
    run install -m 0644 /dev/null /etc/nas/nas.env
  fi
  local tmp
  tmp="$(mktemp)"
  cp /etc/nas/nas.env "$tmp"
  ensure_env_key() {
    local key="$1" value="$2"
    if grep -q "^${key}=" "$tmp"; then
      sed -i "s#^${key}=.*#${key}=${value}#" "$tmp"
    else
      printf '%s=%s\n' "$key" "$value" >> "$tmp"
    fi
  }
  ensure_env_key NAS_CONFIG_DIR /etc/nas
  ensure_env_key NAS_SECRETS_DIR /secret
  ensure_env_key NAS_STATE_DIR /var/lib/nas
  ensure_env_key NAS_LOG_DIR /var/log/nas
  ensure_env_key NAS_RUN_DIR /run/nas
  ensure_env_key NAS_IDENTITY_ROOT /var/lib/nas/identity
  ensure_env_key NAS_INIT_ROOT /var/lib/nas-init
  ensure_env_key NAS_SQLITE_DB_PATH /var/lib/nas/db/nas.db
  ensure_env_key NAS_METADATA_DB_PATH /var/lib/nas/db/metadata.db
  ensure_env_key NAS_THUMBNAIL_CACHE_DIR /var/lib/nas/mm-index/thumbnails
  ensure_env_key NAS_WEED_MOUNT_HOST "$CANONICAL_TANK"
  ensure_env_key NAS_AI_MODELS_REL "$NAS_DEFAULT_AI_MODELS_REL"
  ensure_env_key NAS_AI_WORKSPACE_REL "$NAS_DEFAULT_AI_WORKSPACE_REL"
  ensure_env_key NAS_AI_MODEL_ROOT_HOST "$NAS_DEFAULT_AI_MODEL_DIR"
  ensure_env_key NAS_AI_WORKSPACE_ROOT_HOST "$NAS_DEFAULT_AI_WORKSPACE_ROOT"
  ensure_env_key NAS_AI_MODEL_DIR "$NAS_DEFAULT_AI_MODEL_DIR"
  ensure_env_key DATA_ROOT "$ZFS_POOL_ROOT"
  ensure_env_key NAS_INDEX_PATH_STRIP_PREFIX "$CANONICAL_TANK"
  ensure_env_key NAS_DOCKER_DATA_DISK_SOURCE "$CANONICAL_TANK"
  ensure_env_key NAS_DOCKER_DATA_DISK_MOUNT_TARGET "$CANONICAL_TANK"
  ensure_env_key NAS_DOCKER_WORKSPACE_ROOT "${CANONICAL_TANK}/nas-workspaces"
  run install -m 0644 "$tmp" /etc/nas/nas.env
  rm -f "$tmp"
}

configure_docker_persist() {
  [[ "$DOCKER_PERSIST" == "1" ]] || return 0
  run mkdir -p /etc/docker /persist/docker
  if [[ -f /etc/docker/daemon.json && ! -f /etc/docker/daemon.json.nas-layout.bak ]]; then
    run cp -a /etc/docker/daemon.json /etc/docker/daemon.json.nas-layout.bak
  fi

  if command -v jq >/dev/null 2>&1 && [[ -f /etc/docker/daemon.json ]]; then
    local tmp
    tmp="$(mktemp)"
    jq '."data-root"="/persist/docker" | ."log-driver"=(."log-driver" // "local")' /etc/docker/daemon.json > "$tmp"
    run install -m 0644 "$tmp" /etc/docker/daemon.json
    rm -f "$tmp"
  else
    cat >/tmp/nas-daemon.json.$$ <<'EOF'
{
  "data-root": "/persist/docker",
  "log-driver": "local"
}
EOF
    run install -m 0644 /tmp/nas-daemon.json.$$ /etc/docker/daemon.json
    rm -f /tmp/nas-daemon.json.$$
  fi
}

install_root_readonly_helpers() {
  cat >/tmp/nas-layout-lock-root.$$ <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
mount -o remount,ro /
findmnt -no OPTIONS /
EOF
  cat >/tmp/nas-layout-unlock-root.$$ <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
mount -o remount,rw /
findmnt -no OPTIONS /
EOF
  run install -m 0755 /tmp/nas-layout-lock-root.$$ /usr/local/sbin/nas-layout-lock-root
  run install -m 0755 /tmp/nas-layout-unlock-root.$$ /usr/local/sbin/nas-layout-unlock-root
  rm -f /tmp/nas-layout-lock-root.$$ /tmp/nas-layout-unlock-root.$$

  cat >/tmp/nas-remount-root-ro.service.$$ <<'EOF'
[Unit]
Description=Remount root filesystem read-only after NAS writable mounts are ready
DefaultDependencies=no
After=local-fs.target docker.service
Wants=local-fs.target
ConditionPathIsMountPoint=/persist

[Service]
Type=oneshot
ExecStart=/bin/mount -o remount,ro /
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF
  run install -m 0644 /tmp/nas-remount-root-ro.service.$$ /etc/systemd/system/nas-remount-root-ro.service
  rm -f /tmp/nas-remount-root-ro.service.$$
  if [[ "$ENABLE_ROOT_READONLY" == "1" ]] && command -v systemctl >/dev/null 2>&1; then
    run systemctl daemon-reload
    run systemctl enable nas-remount-root-ro.service
  fi
}

verify_layout() {
  log "verifying mounts"
  findmnt /persist >/dev/null || die "missing /persist mount"
  findmnt /var/lib/nas >/dev/null || die "missing /var/lib/nas bind mount"
  findmnt /etc/nas >/dev/null || die "missing /etc/nas bind mount"
  findmnt /secret >/dev/null || die "missing /secret bind mount"
  if [[ -n "$DATA_PARTITION" ]]; then
    findmnt /data >/dev/null || die "missing /data mount"
  fi
  [[ -w /var/lib/nas ]] || die "/var/lib/nas is not writable"
  [[ -w /etc/nas ]] || die "/etc/nas is not writable"
  [[ -w /secret ]] || die "/secret is not writable"
  if [[ -n "$DATA_PARTITION" ]]; then
    [[ -w "${CANONICAL_TANK}/users" ]] || die "${CANONICAL_TANK}/users is not writable"
  elif [[ "$REQUIRE_USER_DATA_MOUNTED" == "1" ]]; then
    path_is_on_non_root_mount "$CANONICAL_TANK" || die "$CANONICAL_TANK is not on a mounted user-data filesystem"
  fi
}

print_summary() {
  cat <<SUMMARY

[nas-layout] done

Authoritative writable paths:
  /persist/nas/var-lib  -> /var/lib/nas
  /persist/nas/etc      -> /etc/nas
  /persist/nas/log      -> /var/log/nas
  /persist/secret       -> /secret
  /persist/docker       -> Docker data-root
  ${CANONICAL_TANK}/users      -> user files (ZFS/SeaweedFS managed)
  ${CANONICAL_TANK}/system     -> user-persistent models/workspaces

ZFS/user-data notes:
  ZFS pool root:      ${ZFS_POOL_ROOT}
  User data mount:    ${CANONICAL_TANK}
  This script does not mount ZFS user data; zpool/zfs/nas-storaged owns it.
  ZFS data partition: ${ZFS_DATA_PARTITION:-not created by this run}

Next:
  1. Install the NAS/offline bundle and engineering software.
  2. Reboot once and confirm: findmnt /persist /var/lib/nas /etc/nas /secret
  3. Optional immutable root after software install:
     sudo bash ${SCRIPT_NAME} --enable-root-readonly --yes
     Unlock temporarily with: sudo nas-layout-unlock-root
     Lock again with:       sudo nas-layout-lock-root
SUMMARY
}

main() {
  parse_args "$@"
  require_root
  validate_inputs
  confirm_intent

  if [[ "$ENABLE_ROOT_READONLY" != "1" || -n "$PERSIST_PARTITION" || -n "$DISK" ]]; then
    create_missing_partitions
    [[ -n "$PERSIST_PARTITION" ]] && ensure_ext4 "$PERSIST_PARTITION" NAS_PERSIST
    [[ -n "$DATA_PARTITION" ]] && ensure_ext4 "$DATA_PARTITION" NAS_DATA

    stop_write_heavy_services
    mount_base_partitions
    prepare_persist_tree
    prepare_data_tree
    append_bind_mounts
    write_nas_env_defaults
    configure_docker_persist
    install_root_readonly_helpers
    verify_layout
  else
    install_root_readonly_helpers
  fi

  if command -v systemctl >/dev/null 2>&1; then
    run systemctl daemon-reload
  fi
  print_summary
}

main "$@"
