# file-index SQLite Updates

Place versioned file-index SQLite update scripts here.

This module owns `file_index_entries`.

Rules:

- Name scripts like `0001-description.sh`.
- Keep each script idempotent.
- Do not update other modules' databases.
- Refresh `../schema.sql` whenever the clean-install schema changes.
