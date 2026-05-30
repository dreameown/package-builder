# animal-pipeline SQLite Updates

Place versioned animal-pipeline SQLite update scripts here.

This module owns animal profile state and animal member observations.

Rules:

- Name scripts like `0001-description.sh`.
- Keep each script idempotent.
- Do not update other modules' databases.
- Refresh `../schema.sql` whenever the clean-install schema changes.
