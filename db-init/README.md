# Build Package Database Init

Production schema initialization is owned here. Each database-owning module has an independent directory with:

- `schema.sql`: current clean schema for a fresh database.
- `init.sh`: module-local entrypoint that creates only that module's database or DB file.
- `init-qdrant.sh`: module-local vector-store init when the module owns Qdrant collections.
- `updates/` and `qdrant-updates/`: future versioned upgrade scripts, declared by `update-contract.json`.

This replaces scattered startup/init scripts and root-level one-shot migrations. Runtime services should assume their database has already been initialized by the owning script before the service starts.

`update-contract.json` is the machine-readable contract consumed by `build_package/prepare_bundle.sh`. The bundle copies it to `configs/db-update-contract.json` so fresh installers and future update-package tooling can discover the exact per-module database and vector-store structure entrypoints that belong in the package. SQLite modules that should be initialized by the installer must declare `clean_db_path`; modules without that field keep ownership of their own init timing until their production path is added to the contract.

Current module entries:

- `center-auth`: Postgres schema from `nas_center/center-auth/src/db/schema.ts`.
- `center-app-store`: Postgres schema from `nas_center/center-app-store/src/db/schema.ts`.
- `nexusgen-server`: SQLite schema from `nexusgen1-rescue-clean/server/src/database/db.ts` plus module-local photo, trash, and skill tables.
- `download-manager`: SQLite schema from `nas_all_in_one/pkg/downloadmanager`.
- `file-index`: SQLite schema from `nas_all_in_one/pkg/fileindex`.
- `text-index`: SQLite schema from `server-data-service/nas-mm-modules/text-index-module`; `init-qdrant.sh` creates `text_summary` and `text_chunk` vector collections plus payload indexes.
- `acl`: SQLite schema from `nas_all_in_one/pkg/acl`.
- `memory-index`: SQLite schema from `server-data-service/nas-mm-modules/memory-index-module`.
- `mm-gateway-index-state`: SQLite schema from `server-data-service/nas-mm-gateway/internal/indexstate`.
- `mm-index`: SQLite schema from `server-data-service/nas-mm-modules/mm-index-module`; `init-qdrant.sh` creates `face`, `object`, and `image_global` vector collections plus payload indexes.
- `face-pipeline`: SQLite schema from `server-data-service/nas-mm-modules/face-pipeline-module`.
- `animal-pipeline`: SQLite schema from `server-data-service/nas-mm-modules/animal-pipeline-module`.
