# nexusgen-server SQLite Updates

Place versioned NexusGen server SQLite update scripts here.

This module owns the NAS app database tables, including core file/user/chat tables, agent tables, store install/cache tables, gallery tables (`photo_*`), and file trash state (`file_trash`).

Rules:

- Name scripts like `0001-description.sh`.
- Keep each script idempotent.
- Do not update other modules' databases.
- Refresh `../schema.sql` whenever the clean-install schema changes.
- Update `../update-contract.json` only if ownership, paths, or state keys change.
