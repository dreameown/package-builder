# Build Package Database Init Contract

NAS-side production schema source is owned by each database-owning module, not by this directory. Each module keeps a local `db-init/` directory with:

- `schema.sql`: current clean schema for a fresh database.
- `init.sh`: module-local entrypoint that creates only that module's database or DB file.
- `init-qdrant.sh`: module-local vector-store init when the module owns Qdrant collections.
- `updates/` and `qdrant-updates/`: future versioned upgrade scripts, declared by `update-contract.json`.

This directory keeps the device-level contract and cloud-only legacy schema entries. During packaging, `build_package/scripts/stage-db-init-from-sources.py` reads `update-contract.json`, copies every NAS module's `schema_source_dir` into the bundle's generated `db-init/`, then `validate-db-update-contract.py` validates that generated release artifact.

Runtime services must assume their database has already been initialized by the owning module's init/update scripts before service start. Runtime services validate schema readiness; they do not create tables, alter tables, create indexes, or create Qdrant structure as side effects.

`update-contract.json` is the machine-readable contract consumed by `build_package/prepare_bundle.sh`. The bundle copies it to `configs/db-update-contract.json` so fresh installers and future update-package tooling can discover the exact per-module database and vector-store structure entrypoints that belong in the package. SQLite modules that should be initialized by the installer must declare `clean_db_path`; modules without that field keep ownership of their own init timing until their production path is added to the contract.

Current module entries:

- `center-auth`: Postgres schema from `nas_center/center-auth/src/db/schema.ts`.
- `center-app-store`: Postgres schema from `nas_center/center-app-store/src/db/schema.ts`.
- `nexusgen-server`: `nexusgen1-rescue-clean/server/db-init`.
- `download-manager`: `nas_all_in_one/pkg/downloadmanager/db-init`.
- `file-index`: `nas_all_in_one/pkg/fileindex/db-init`.
- `text-index`: `server-data-service/nas-mm-modules/text-index-module/db-init`.
- `acl`: `nas_all_in_one/pkg/acl/db-init`.
- `memory-index`: `server-data-service/nas-mm-modules/memory-index-module/db-init`.
- `mm-gateway-index-state`: `server-data-service/nas-mm-gateway/internal/indexstate/db-init`.
- `mm-gateway-file-catalog`: `server-data-service/nas-mm-gateway/internal/filecatalog/db-init`.
- `mm-gateway-semantic-attributes`: `server-data-service/nas-mm-gateway/internal/semanticattribute/db-init`.
- `mm-gateway-dead-letters`: `server-data-service/nas-mm-gateway/internal/scheduler/db-init`.
- `mm-index`: `server-data-service/nas-mm-modules/mm-index-module/db-init`.
- `face-pipeline`: `server-data-service/nas-mm-modules/face-pipeline-module/db-init`.
- `animal-pipeline`: `server-data-service/nas-mm-modules/animal-pipeline-module/db-init`.
- `audit`: `server-data-service/nas-data-modules/audit-module/db-init`.
