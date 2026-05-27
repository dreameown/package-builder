# mm-index-module

Unified multimodal index module for NAS edge deployment.

## Goals

- Keep one metadata graph: `asset -> segment -> embedding -> cluster`
- Maintain independent vector collections by modality:
  - `face`
  - `object`
  - `image_global`
- Provide retrieval and background clustering entrypoints.
- Storage backend is fixed to **qdrant-only** (no local backend).

## APIs

- `GET /health`
- `GET /metrics`
- `GET /capabilities`
- `POST /invoke`
  - `mm.index.upsert`
  - `mm.index.delete`
  - `mm.index.gc`
  - `mm.search`
  - `mm.cluster.rebuild`

## Config

Copy `configs/config.example.json` to `configs/config.json`.

Key fields:

- `storage_backend`: must be `qdrant` (any other value fails fast at startup)
- `qdrant_url`: e.g. `http://127.0.0.1:6333`
- `qdrant_collection_prefix`: default `mmidx`
- `embedding_dim`: vector dimension for collection creation
- `soft_delete_grace_seconds`: grace window before physical cleanup
- `audit_log_path`: JSONL audit log output path

Service startup fails fast if Qdrant init/check fails.

## Data lifecycle

- `mm.index.delete` performs **soft delete marker + immediate logical purge** from active index.
- `mm.index.gc` purges assets remaining in soft-delete tombstone beyond grace window.
- All upsert/delete/gc operations append an audit JSON line record.

## Upsert schema validation

`mm.index.upsert` now validates:

- `asset_id` (or `file_id`) required
- `segments` must be non-empty array
- each segment must include `segment_id`, `modality`, non-empty `embeddings`
- each embedding requires valid `collection` in `{face, object, image_global}`
- embedding `vector` must be non-empty and match configured `embedding_dim`

