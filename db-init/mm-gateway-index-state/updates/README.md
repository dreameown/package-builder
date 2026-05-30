# mm-gateway-index-state SQLite Updates

Place versioned NAS MM gateway index-state SQLite update scripts here.

This module owns `file_states`.

Rules:

- Name scripts like `0001-description.sh`.
- Keep each script idempotent.
- Do not update other modules' databases.
- Refresh `../schema.sql` whenever the clean-install schema changes.
