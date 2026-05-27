# text-index-module config scope

This module follows the shared layering rules in:
- `server-data-service/nas-mm-modules/CONFIG_LAYERING.md`

## Keep only text-index specific keys

Current module-level keys:

- `config_module`
- `db_path`
- `qdrant_collection_prefix`
- `embeddings_model`
- `chunk_chars`
- `chunk_overlap_chars`
- `max_chunks`
- `max_read_bytes`
- `max_content_text_bytes`
- `max_aggregated_text_bytes`
- `max_fts_blob_bytes`
- `deep_index_max_read_bytes`
- `deep_index_max_text_bytes`
- `deep_index_max_chunks`
- `semantic_mode`
- `vector_summary_max_points`
- `vector_chunk_max_points`
- `fts_candidate_k`
- `vector_summary_candidate_k`
- `vector_chunk_candidate_k`

Shared keys (for example `listen_unix_socket`, `request_timeout_ms`,
`gateway_config_url`, `qdrant_url`, `file_gateway_*`) should be configured in
index gateway config layers (`nas_mm_common` + module) unless there is a deliberate
non-empty module override.

## Index tiers

`semantic_mode=summary_and_chunks` no longer means every upsert writes chunk vectors.
The default tier is `base` (FTS + `text_summary`). Chunk vectors are written only
for `deep` tier inputs:

- `text.index.deepen`
- `deep_index=true` or `index_depth=deep`
- `index_tier=deep`
- explicit importance flags (`important`, `favorite`, `starred`, `pinned`)
- `index_priority_score >= 60`
- long document files under important paths such as `/docs/`, `/notes/`,
  `/projects/`, `/contracts/`, `/knowledge/`, `/kb/`, or `/work/`

## Maintenance

`text.index.maintenance` supports:

- `mode=auto`: run only when WAL or reclaimable-space thresholds are met
- `mode=light`: checkpoint WAL
- `mode=full`: checkpoint WAL, optimize FTS, and run SQLite `VACUUM`

Install bundles enable a daily `nas-text-index-maintenance.timer`; the timer is
only a cadence source, while the module decides whether work is needed.
