# memory-index SQLite Updates

Place versioned memory-index SQLite update scripts here.

This module owns memory index tables such as `artifacts`, `episodes`, `facts`, `index_links`, `topics`, `processing_decisions`, and `tombstones`.

Rules:

- Name scripts like `0001-description.sh`.
- Keep each script idempotent.
- Do not update other modules' databases.
- Refresh `../schema.sql` whenever the clean-install schema changes.
