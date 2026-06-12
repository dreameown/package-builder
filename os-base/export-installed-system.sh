#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="$SCRIPT_DIR/out/exported-system"
# shellcheck source=../scripts/nas-path-defaults.sh
source "$SCRIPT_DIR/../scripts/nas-path-defaults.sh"
OUTPUT=""
ROOT="/"
MANIFEST=""
KEEP_MACHINE_ID=0

usage() {
  cat <<USAGE
usage: $0 --output <rootfs.tar.zst> [options]

Export the current installed Debian/TURN system into a clean rootfs archive.

The default export keeps OS files, installed packages, systemd units, TURN
runtime files, and configuration templates. It excludes device identity,
secrets, user data, model payloads, docker cache, logs, and volatile files.

Options:
  --output <path>        Output rootfs tar.zst.
  --root <path>          Root directory to export (default: /).
  --manifest <path>      Manifest path (default: <output>.manifest.json).
  --keep-machine-id      Preserve /etc/machine-id. Default clears it for clones.
  -h, --help             Show this help.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --output) OUTPUT="${2:-}"; shift 2 ;;
    --root) ROOT="${2:-}"; shift 2 ;;
    --manifest) MANIFEST="${2:-}"; shift 2 ;;
    --keep-machine-id) KEEP_MACHINE_ID=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[export-system] unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

[[ -n "$OUTPUT" ]] || { usage >&2; exit 2; }
[[ -d "$ROOT" ]] || { echo "[export-system] root does not exist: $ROOT" >&2; exit 2; }

if [[ -z "$MANIFEST" ]]; then
  MANIFEST="${OUTPUT}.manifest.json"
fi

log() { echo "[export-system] $*"; }
die() { echo "[export-system][error] $*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing command: $1"
}

require_root() {
  [[ "${EUID:-$(id -u)}" -eq 0 ]] || die "please run as root"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

require_root
require_cmd awk
require_cmd tar
require_cmd zstd

mkdir -p "$(dirname "$OUTPUT")" "$(dirname "$MANIFEST")"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
EXCLUDES_FILE="$TMP_DIR/excludes.txt"
TRANSFORM_FILE="$TMP_DIR/transform.sed"

cat > "$EXCLUDES_FILE" <<'EOF'
./dev/*
./proc/*
./sys/*
./run/*
./tmp/*
./mnt/*
./media/*
./lost+found
./var/tmp/*
./var/cache/apt/archives/*
./var/lib/apt/lists/*
./var/log/*
./var/crash/*
./swapfile
./data/tank/*
./persist/*
./metadata/*
./recovery/*
./secret/*
./var/lib/nas/*
./var/lib/docker/*
./var/lib/containerd/*
./opt/nas-stack/offline-bundle/*
./root/.bash_history
./home/*/.bash_history
EOF
printf './%s/*\n' "${NAS_DEFAULT_AI_MODEL_DIR#/}" >> "$EXCLUDES_FILE"

if [[ "$KEEP_MACHINE_ID" -eq 0 ]]; then
  cat >> "$EXCLUDES_FILE" <<'EOF'
./etc/machine-id
./var/lib/dbus/machine-id
EOF
fi

cat > "$TRANSFORM_FILE" <<'EOF'
s#^\./##
EOF

log "exporting root=$ROOT"
log "output=$OUTPUT"

rm -f "$OUTPUT" "$MANIFEST"
(
  cd "$ROOT"
  tar \
    --numeric-owner \
    --xattrs \
    --acls \
    --one-file-system \
    --exclude-from="$EXCLUDES_FILE" \
    --transform="s#^\./##" \
    -cpf - .
) | zstd -T0 -19 -o "$OUTPUT"

ROOTFS_SHA="$(sha256_of "$OUTPUT")"
PACKAGE_COUNT=0
if [[ -x "$ROOT/usr/bin/dpkg-query" ]]; then
  PACKAGE_COUNT="$(chroot "$ROOT" /usr/bin/dpkg-query -W -f='${binary:Package}\n' 2>/dev/null | wc -l | awk '{print $1}')"
elif command -v dpkg-query >/dev/null 2>&1 && [[ "$ROOT" == "/" ]]; then
  PACKAGE_COUNT="$(dpkg-query -W -f='${binary:Package}\n' 2>/dev/null | wc -l | awk '{print $1}')"
fi

cat > "$MANIFEST" <<JSON
{
  "schema_version": 1,
  "export_type": 1,
  "rootfs": {
    "path": "$(basename "$OUTPUT")",
    "sha256": "$ROOTFS_SHA"
  },
  "excluded_state": {
    "device_identity": true,
    "secrets": true,
    "user_data": true,
    "model_payload": true,
    "docker_cache": true,
    "logs": true,
    "machine_id_preserved": $([[ "$KEEP_MACHINE_ID" -eq 1 ]] && echo true || echo false)
  },
  "package_count": $PACKAGE_COUNT,
  "model_mount": "$NAS_DEFAULT_AI_MODEL_DIR",
  "data_mount": "$NAS_DEFAULT_WEED_MOUNT_HOST",
  "seaweedfs_root": "$NAS_DEFAULT_SEAWEEDFS_ROOT"
}
JSON

log "rootfs ready: $OUTPUT"
log "manifest ready: $MANIFEST"
