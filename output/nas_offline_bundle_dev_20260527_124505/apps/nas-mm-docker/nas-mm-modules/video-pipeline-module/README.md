# video-pipeline-module

Video incremental pipeline module for `nas-mm-gateway`.

## APIs

- `GET /health`
- `GET /capabilities`
- `POST /invoke` with action `video.pipeline.incremental`
- `POST /invoke` with action `video.shots.list`
- `POST /invoke` with action `video.batch.bootstrap`
- `POST /enqueue` (same actions as invoke)

## What it does

- Runs `ffprobe` metadata scraping for video assets.
- For cinema/video-content assets, queries Douban public suggest API and outputs
  operation metadata (`ops_info`) plus text payload for `text-index-module`.
- For self-shot videos, samples frames via `ffmpeg` and dispatches each frame to:
  - `face.pipeline.incremental`
  - `animal.pipeline.incremental`
  Returned segments are merged and emitted as `segments` for `mm.index.upsert`.

## Unified schema mode (service-first)

`/capabilities` reports:

- `schema_version: "mm-module.v1"`
- `module_id`, `module_kind`, `ttl_sec`
- `services[]` mapping (`service -> action -> schemas`)

If `nats_url` is configured, the module sends heartbeat to:

- `nas.mm.modules.heartbeat.video-pipeline-module`

so gateway can auto mount/unmount by heartbeat TTL.
