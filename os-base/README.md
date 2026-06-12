# TURN Debian 13 OS base

This directory builds the operating-system base layer for the TURN installer.
It is additive and does not change the existing offline bundle flow.

Debian 13 is `trixie`.

## Output

```text
build_package/os-base/out/debian-13-trixie-amd64/rootfs.tar.zst
build_package/os-base/out/debian-13-trixie-amd64/rootfs.manifest.json
```

The resulting `rootfs.tar.zst` is the input for:

```bash
build_package/image/build-installer-iso.sh --rootfs-tar ...
```

## Build

Run on a Linux builder with root privileges:

```bash
cd /Users/zhiguo/Documents/nas/TURN
sudo bash build_package/os-base/build-debian-rootfs.sh \
  --config build_package/os-base/configs/debian-13-trixie-amd64.conf
```

The script uses `debootstrap` to create a minimal Debian 13 rootfs, installs the
package set from `configs/packages.base`, applies `overlays/rootfs`, locks the
root password, and writes a reproducible manifest.

## Export an already configured Debian system

If you manually install Debian 13, tune it, and want to turn that machine into a
factory rootfs, run:

```bash
sudo bash build_package/os-base/export-installed-system.sh \
  --output build_package/os-base/out/exported-system/rootfs.tar.zst
```

The exporter keeps useful OS/runtime files and excludes device-specific state,
secrets, user data, model payloads, docker cache, logs, and volatile mounts.

## Provision partitions after a plain Debian install

After installing Debian on `system_a`, create the remaining partitions with your
partitioning tool, then run:

```bash
sudo bash build_package/os-base/provision-installed-debian-layout.sh \
  --model-part /dev/nvme0n1p5 \
  --persist-part /dev/nvme0n1p6 \
  --data-part /dev/nvme0n1p7 \
  --metadata-part /dev/nvme0n1p8 \
  --recovery-part /dev/nvme0n1p2 \
  --efi-part /dev/nvme0n1p1 \
  --root-part /dev/nvme0n1p3 \
  --yes
```

This writes the `/opt` model mount, `/data/tank` SeaweedFS data root, `/persist`
bind mounts, `/metadata`, and `/etc/nas/nas.env`.

## Contract

- The OS base contains only system/runtime dependencies.
- NAS business services remain in the offline bundle.
- Local model assets remain on the dedicated model partition mounted at the
  `NAS_AI_MODEL_DIR` value seeded from `build_package/scripts/nas-path-defaults.sh`.
- User-initialized SeaweedFS data remains on `NAS_DATA` mounted at `/data/tank`.
