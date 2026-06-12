#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
INSTALLER_DIR="$SCRIPT_DIR/installer"
FACTORY_DIR="$SCRIPT_DIR/factory"
OUT_DIR="$SCRIPT_DIR/out"
# shellcheck source=../scripts/nas-path-defaults.sh
source "$REPO_ROOT/build_package/scripts/nas-path-defaults.sh"

usage() {
  cat <<USAGE
usage: $0 --rootfs-tar <path> --bundle-tar <path> --boot-files-dir <path> --output <path> [options]

Build a TURN installer ISO payload without changing the existing offline bundle
install mode.

Required:
  --rootfs-tar <path>       Complete Linux rootfs archive for NAS_SYSTEM_A.
  --bundle-tar <path>       Existing nas_offline_bundle_*.tar.gz from build_package/output.
  --boot-files-dir <path>   Bootable live ISO tree files. Must include EFI/BOOT.
  --output <path>           ISO output path.

Optional:
  --model-dir <path>        Model payload root copied under /payload/models.
  --arch <name>             Architecture label for manifest (default: amd64).
  --version <version>       Release version string for manifest (default: dev).
  --work-dir <path>         Build work directory (default: build_package/image/out/work).
  --factory-config <path>   Enable unattended factory restore with explicit target disk config.
  -h, --help                Show this help.
USAGE
}

ROOTFS_TAR=""
BUNDLE_TAR=""
MODEL_DIR=""
BOOT_FILES_DIR=""
OUTPUT=""
ARCH="amd64"
VERSION="dev"
WORK_DIR="$OUT_DIR/work"
FACTORY_CONFIG=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --rootfs-tar) ROOTFS_TAR="${2:-}"; shift 2 ;;
    --bundle-tar) BUNDLE_TAR="${2:-}"; shift 2 ;;
    --model-dir) MODEL_DIR="${2:-}"; shift 2 ;;
    --boot-files-dir) BOOT_FILES_DIR="${2:-}"; shift 2 ;;
    --output) OUTPUT="${2:-}"; shift 2 ;;
    --arch) ARCH="${2:-}"; shift 2 ;;
    --version) VERSION="${2:-}"; shift 2 ;;
    --work-dir) WORK_DIR="${2:-}"; shift 2 ;;
    --factory-config) FACTORY_CONFIG="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[iso-build] unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

[[ -n "$ROOTFS_TAR" && -n "$BUNDLE_TAR" && -n "$BOOT_FILES_DIR" && -n "$OUTPUT" ]] || {
  usage >&2
  exit 2
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "[iso-build] missing command: $1" >&2
    exit 1
  }
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

copy_dir() {
  local src="$1"
  local dst="$2"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --exclude='.DS_Store' --exclude='._*' "$src"/ "$dst"/
  else
    cp -R "$src"/. "$dst"/
  fi
}

require_cmd awk
require_cmd tar
require_cmd xorriso
require_cmd python3

[[ -f "$ROOTFS_TAR" ]] || { echo "[iso-build] rootfs archive not found: $ROOTFS_TAR" >&2; exit 1; }
[[ -f "$BUNDLE_TAR" ]] || { echo "[iso-build] bundle archive not found: $BUNDLE_TAR" >&2; exit 1; }
[[ -d "$BOOT_FILES_DIR" ]] || { echo "[iso-build] boot files dir not found: $BOOT_FILES_DIR" >&2; exit 1; }
[[ -x "$INSTALLER_DIR/turn-install-disk.sh" ]] || { echo "[iso-build] installer missing or not executable: $INSTALLER_DIR/turn-install-disk.sh" >&2; exit 1; }
if [[ -n "$FACTORY_CONFIG" ]]; then
  [[ -f "$FACTORY_CONFIG" ]] || { echo "[iso-build] factory config not found: $FACTORY_CONFIG" >&2; exit 1; }
  [[ -x "$FACTORY_DIR/turn-factory-restore.sh" ]] || { echo "[iso-build] factory restore script missing or not executable: $FACTORY_DIR/turn-factory-restore.sh" >&2; exit 1; }
fi

ISO_TREE="$WORK_DIR/iso-tree"
rm -rf "$ISO_TREE"
mkdir -p "$ISO_TREE/payload/rootfs" "$ISO_TREE/payload/bundles" "$ISO_TREE/payload/models" "$ISO_TREE/payload/manifests" "$ISO_TREE/opt/turn-installer"
copy_dir "$BOOT_FILES_DIR" "$ISO_TREE"

cp "$ROOTFS_TAR" "$ISO_TREE/payload/rootfs/rootfs.tar"
cp "$BUNDLE_TAR" "$ISO_TREE/payload/bundles/nas_offline_bundle.tar.gz"
cp "$INSTALLER_DIR/turn-install-disk.sh" "$ISO_TREE/opt/turn-installer/turn-install-disk.sh"
cp "$REPO_ROOT/build_package/scripts/nas-path-defaults.sh" "$ISO_TREE/opt/turn-installer/nas-path-defaults.sh"

FACTORY_ENABLED=0
if [[ -n "$FACTORY_CONFIG" ]]; then
  FACTORY_ENABLED=1
  mkdir -p "$ISO_TREE/etc/systemd/system/multi-user.target.wants"
  cp "$FACTORY_CONFIG" "$ISO_TREE/etc/turn-factory-install.conf"
  cp "$FACTORY_DIR/turn-factory-restore.sh" "$ISO_TREE/opt/turn-installer/turn-factory-restore.sh"
  cp "$FACTORY_DIR/turn-factory-restore.service" "$ISO_TREE/etc/systemd/system/turn-factory-restore.service"
  ln -sf ../turn-factory-restore.service "$ISO_TREE/etc/systemd/system/multi-user.target.wants/turn-factory-restore.service"
fi

MODEL_PRESENT=0
if [[ -n "$MODEL_DIR" ]]; then
  [[ -d "$MODEL_DIR" ]] || { echo "[iso-build] model dir not found: $MODEL_DIR" >&2; exit 1; }
  MODEL_PRESENT=1
  copy_dir "$MODEL_DIR" "$ISO_TREE/payload/models"
fi

ROOTFS_SHA="$(sha256_of "$ISO_TREE/payload/rootfs/rootfs.tar")"
BUNDLE_SHA="$(sha256_of "$ISO_TREE/payload/bundles/nas_offline_bundle.tar.gz")"
MODEL_MANIFEST="$ISO_TREE/payload/manifests/model-files.sha256"
if [[ "$MODEL_PRESENT" -eq 1 ]]; then
  python3 - "$ISO_TREE/payload/models" "$MODEL_MANIFEST" <<'PY'
import hashlib
import pathlib
import sys

root = pathlib.Path(sys.argv[1])
out = pathlib.Path(sys.argv[2])
rows = []
for path in root.rglob("*"):
    if not path.is_file():
        continue
    if path.name == ".DS_Store" or path.name.startswith("._"):
        continue
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    rel = path.relative_to(root).as_posix()
    rows.append((rel, digest))
rows.sort(key=lambda item: item[0])
out.write_text("".join(f"{digest}  {rel}\n" for rel, digest in rows), encoding="utf-8")
PY
else
  : > "$MODEL_MANIFEST"
fi
MODEL_MANIFEST_SHA="$(sha256_of "$MODEL_MANIFEST")"

cat > "$ISO_TREE/payload/manifests/system.json" <<JSON
{
  "schema_version": 1,
  "version": "${VERSION}",
  "arch": "${ARCH}",
  "status_type": "int",
  "paths": {
    "model_mount": "$NAS_DEFAULT_AI_MODEL_DIR",
    "data_mount": "$NAS_DEFAULT_WEED_MOUNT_HOST",
    "seaweedfs_root": "$NAS_DEFAULT_SEAWEEDFS_ROOT",
    "persist_mount": "/persist"
  },
  "factory_restore": {
    "enabled": ${FACTORY_ENABLED},
    "config_path": "/etc/turn-factory-install.conf"
  },
  "payloads": {
    "rootfs": {
      "path": "/payload/rootfs/rootfs.tar",
      "sha256": "${ROOTFS_SHA}"
    },
    "offline_bundle": {
      "path": "/payload/bundles/nas_offline_bundle.tar.gz",
      "sha256": "${BUNDLE_SHA}"
    },
    "model_files": {
      "present": ${MODEL_PRESENT},
      "manifest_path": "/payload/manifests/model-files.sha256",
      "manifest_sha256": "${MODEL_MANIFEST_SHA}"
    }
  }
}
JSON

mkdir -p "$(dirname "$OUTPUT")"
xorriso \
  -as mkisofs \
  -iso-level 3 \
  -full-iso9660-filenames \
  -volid "TURN_INSTALLER" \
  -eltorito-alt-boot \
  -e EFI/BOOT/BOOTX64.EFI \
  -no-emul-boot \
  -isohybrid-gpt-basdat \
  -output "$OUTPUT" \
  "$ISO_TREE"

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$OUTPUT" > "$OUTPUT.sha256"
else
  shasum -a 256 "$OUTPUT" > "$OUTPUT.sha256"
fi

echo "[iso-build] ready: $OUTPUT"
echo "[iso-build] checksum: $OUTPUT.sha256"
