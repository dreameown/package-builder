# text-index SQLite Updates

Place versioned text-index SQLite update scripts here.

This module owns text index tables such as `files`, `file_visibility_tokens`, `file_texts`, `file_text_segments`, and `file_texts_fts`.

Rules:

- Name scripts like `0001-description.sh`.
- Keep each script idempotent.
- Do not update other modules' databases.
- Refresh `../schema.sql` whenever the clean-install schema changes.
- Put Qdrant collection and payload-index changes in `../qdrant-updates/`.
