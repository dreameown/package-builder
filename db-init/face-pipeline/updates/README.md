# face-pipeline SQLite Updates

Place versioned face-pipeline SQLite update scripts here.

This module owns face profile state, face member observations, hidden refs, manual exclusions, and rename history.

Rules:

- Name scripts like `0001-description.sh`.
- Keep each script idempotent.
- Do not update other modules' databases.
- Refresh `../schema.sql` whenever the clean-install schema changes.
