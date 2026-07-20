## AB Scripts

These scripts implement a conservative A/B root filesystem workflow:

- **Disk layout**: EFI + ROOT_A + ROOT_B + STATE_ZFS + DATA (DATA is shared by A/B)
- **Docker images**: handled by existing offline bundle build; MM images are exported as `*.tar` inside the bundle when enabled
- **Boot switching**: via GRUB `grubenv` (`saved_entry` + custom variables)
- **Success marking**: after booting B and verifying services, run `ab_mark_success.sh`
- **Disk expansion**: `grow_data_partition.sh` grows DATA partition + filesystem

### Files

- `partition_ab_disk.sh`: wipe disk and create EFI/ROOT_A/ROOT_B/STATE_ZFS/DATA partitions + format
- `install_rootfs_to_slot.sh`: extract a rootfs tarball into ROOT_A or ROOT_B
- `install_grub_ab.sh`: install GRUB (UEFI) and generate `grub.cfg` in selected slot
- `ab_set_active_slot.sh`: set next boot slot via `grub-editenv`
- `ab_mark_success.sh`: mark current slot OK and (soft) isolate the other slot
- `grow_data_partition.sh`: extend DATA partition to use remaining disk space

### Safety

Most scripts require:

`AB_YES_I_UNDERSTAND=1`

to avoid accidental data loss.
