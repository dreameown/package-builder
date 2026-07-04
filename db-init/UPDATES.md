# NAS Database Update Contract

NAS-side modules keep fresh-install schema init and future versioned update entrypoints in their own `db-init/` source directories. The build package stages those module-owned sources into the release artifact.

## Fresh Install

For a new NAS image or first boot, installers run the owning module's clean init scripts declared in `update-contract.json`:

- SQLite: `<module>/init.sh <db-path>`
- Qdrant: `<module>/init-qdrant.sh`

Services must start after these scripts succeed. Services do not create or alter production schema at runtime.

## Version Upgrade

When a future release changes a table, payload index, vector dimension, Qdrant collection option, or other database structure:

1. Update the module's local `db-init/schema.sql`.
2. Add a module-owned versioned update script under the module's local `db-init/updates/` path declared by `update-contract.json`.
4. For Qdrant structure changes, add the script under the module's `qdrant_updates_dir`.
5. Bump the module schema version recorded by the upgrade tooling.
6. Let `build_package/prepare_bundle.sh` package the contract and all update scripts into the offline/update bundle.

Update scripts are scoped to one module only. Do not create root-level scripts that know every module's private schema.

Recommended names:

- SQLite: `<module>/updates/NNNN-description.sh`
- Qdrant: `<module>/qdrant-updates/NNNN-description.sh`

Update scripts must be idempotent where the backing store supports it. If an incompatible data rewrite is required, the module update script owns backup, validation, and failure behavior for that module only.
