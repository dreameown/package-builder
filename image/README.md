# TURN installer ISO layer

This directory is an additive ISO/image layer. It does not replace or modify the
existing `build_package/prepare_bundle.sh` and `build_package/install.sh`
offline-bundle flow.

## Authoritative model path for ISO installs

The ISO path contract uses the existing package default model root:

```text
NAS_WEED_MOUNT_HOST=/data/tank
NAS_AI_MODELS_REL=system/nas-ai/models
NAS_AI_MODEL_ROOT_HOST=$NAS_DEFAULT_AI_MODEL_DIR
NAS_AI_MODEL_DIR=$NAS_DEFAULT_AI_MODEL_DIR
```

The model partition is mounted directly at:

```text
NAS_AI_MODEL_DIR
```

Model requirement manifests keep their relative paths under that root. For
SenseNova-U1 this means:

```text
${NAS_AI_MODEL_DIR}/system/sensenova-u1/
```

This keeps the heavy model assets out of `system_a` and `system_b` while
preserving the path expected by the current package/runtime scripts.

## Build an installer ISO

Prepare the existing offline bundle first, or pass an already built bundle:

```bash
cd /Users/zhiguo/Documents/nas/TURN/build_package
bash prepare_bundle.sh --profile full --source-profile cn
```

Then build the ISO payload:

```bash
cd /Users/zhiguo/Documents/nas/TURN
bash build_package/image/build-live-installer.sh \
  --factory-config /tmp/turn-factory-install.conf \
  --output-dir build_package/image/out/live-boot-files

bash build_package/image/build-installer-iso.sh \
  --rootfs-tar /path/to/rootfs.tar.zst \
  --bundle-tar build_package/output/nas_offline_bundle_*.tar.gz \
  --model-dir /path/to/model-payload-root \
  --boot-files-dir build_package/image/out/live-boot-files \
  --output build_package/image/out/turn-installer-amd64.iso
```

For OEM factory restore, provide an explicit target disk config:

```bash
cp build_package/image/factory/turn-factory-install.example.conf /tmp/turn-factory-install.conf
# edit TARGET_DISK_BY_ID in /tmp/turn-factory-install.conf

bash build_package/image/build-installer-iso.sh \
  --rootfs-tar /path/to/rootfs.tar.zst \
  --bundle-tar build_package/output/nas_offline_bundle_*.tar.gz \
  --model-dir /path/to/model-payload-root \
  --boot-files-dir build_package/image/out/live-boot-files \
  --factory-config /tmp/turn-factory-install.conf \
  --output build_package/image/out/turn-factory-restore-amd64.iso
```

`build-live-installer.sh` creates the bootable live installer files, such as
`EFI/BOOT/BOOTX64.EFI`, kernel, initrd, live rootfs, and bootloader config. It
uses Debian repositories through `live-build`; it does not require a Debian ISO
file as input. `build-installer-iso.sh` then adds the TURN rootfs, bundle, model
payload, and manifests.

Factory autoinstall files are copied into the ISO tree. The live environment
must include them in the booted root filesystem, either because the ISO tree is
the live root or because the live image build overlays `/etc` and
`/opt/turn-installer` from this payload.

The target disk installer now installs the UEFI bootloader by default. Factory
restore writes numeric progress to:

```text
/run/turn-factory-restore-state.json
/metadata/install-state.json
```

Large model payload handling is intentionally tracked separately in
`MODEL_PAYLOAD_TODO.md` so model streaming, chunk verification, and progress
reporting can be implemented as a dedicated tool instead of growing the disk
installer script.

Inside the live installer, run:

```bash
sudo /opt/turn-installer/turn-install-disk.sh --disk /dev/nvme0n1
```

## Target disk layout

```text
1 NAS_EFI       FAT32  /boot/efi
2 NAS_RECOVERY  ext4   /recovery
3 NAS_SYSTEM_A  ext4   /
4 NAS_SYSTEM_B  ext4   inactive A/B slot
5 NAS_MODEL     ext4   NAS_AI_MODEL_DIR
6 NAS_PERSIST   ext4   /persist
7 nexusgen-state       reserved     optional nasstate pool for index/db/app state
8 NAS_METADATA  ext4   /metadata
9 NAS_DATA      ext4   /data/tank    reserved for user-initialized SeaweedFS data
```

`NAS_DATA` is intentionally kept as the large user-data root. The installer only
formats and mounts it, then pre-creates stable directories for first-boot/user
setup:

```text
/data/tank/seaweedfs/master
/data/tank/seaweedfs/filer
/data/tank/seaweedfs/vol
NAS_AI_WORKSPACE_ROOT
/var/lib/nas/workspaces
```

SeaweedFS itself should still be initialized by the user setup/storage wizard,
not silently started by the ISO installer.
