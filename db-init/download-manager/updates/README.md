# download-manager SQLite Updates

Place versioned download-manager SQLite update scripts here.

This module owns `dm_jobs` and `dm_tenant_usage`.

Rules:

- Name scripts like `0001-description.sh`.
- Keep each script idempotent.
- Do not update other modules' databases.
- Refresh `../schema.sql` whenever the clean-install schema changes.
