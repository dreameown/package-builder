# mm-index SQLite Updates

Place versioned multimodal index SQLite update scripts here.

This module owns local multimodal index metadata tables such as `assets`, `segments`, `embeddings`, `cluster_members`, and `deleted_assets`.

Rules:

- Name scripts like `0001-description.sh`.
- Keep each script idempotent.
- Do not update other modules' databases.
- Refresh `../schema.sql` whenever the clean-install schema changes.
- Put Qdrant collection and payload-index changes in `../qdrant-updates/`.
