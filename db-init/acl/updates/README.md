# acl SQLite Updates

Place versioned ACL SQLite update scripts here.

This module owns ACL principals, groups, path rules, file effective ACL state, and `file_policy`.

Rules:

- Name scripts like `0001-description.sh`.
- Keep each script idempotent.
- Do not update other modules' databases.
- Refresh `../schema.sql` whenever the clean-install schema changes.
