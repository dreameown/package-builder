# TURN factory restore mode

Factory restore mode is for device manufacturers. It provides a Ghost-like
unattended restore flow:

```text
boot ISO -> read explicit factory target config -> wipe target disk -> restore TURN system
```

It is additive and does not change the manual offline bundle install mode.

## Safety contract

Factory restore is destructive. It must not guess the target disk by default.

The ISO must include:

```text
/etc/turn-factory-install.conf
```

with one explicit target:

```bash
TARGET_DISK_BY_ID=/dev/disk/by-id/nvme-SAMSUNG_MZVL2512HCJQ-00B00_...
```

or:

```bash
TARGET_DISK=/dev/nvme0n1
```

`TARGET_DISK_BY_ID` is preferred for OEM lines because `/dev/nvme0n1` can move
when extra disks or USB devices are present.

## Optional sizing overrides

```bash
EFI_MIB=1024
RECOVERY_GIB=4
SYSTEM_GIB=32
MODEL_GIB=80
PERSIST_GIB=16
METADATA_MIB=512
DATA_FSTYPE=ext4
```

## Auto reboot

```bash
REBOOT_AFTER_INSTALL=1
```

## Factory status

The live environment writes numeric restore progress to:

```text
/run/turn-factory-restore-state.json
```

The target disk metadata partition receives:

```text
/metadata/install-state.json
```

Status values are numeric. `10` means complete; `100` means failed.

## Live ISO integration

`build-installer-iso.sh --factory-config <file>` copies the config into the ISO
and installs:

```text
/etc/systemd/system/turn-factory-restore.service
/opt/turn-installer/turn-factory-restore.sh
```

When the live environment boots with systemd, the restore service runs once.
