# Video Module API

This document defines the video-module contract under the same unified
service-first schema used by animal and face modules.

## 1) Module descriptor

```json
{
  "id": "video-pipeline-module",
  "kind": "video",
  "base_url": "http://127.0.0.1:19130",
  "timeout_ms": 120000,
  "enabled": true,
  "schema_version": "mm-module.v1",
  "services": [
    {
      "service": "video",
      "action": "video.pipeline.incremental",
      "input_schema": "mm.pipeline.incremental.v1",
      "output_schema": "mm.pipeline.output.v1"
    },
    {
      "service": "video",
      "action": "video.shots.list",
      "input_schema": "mm.video.shots.list.v1",
      "output_schema": "mm.video.shots.list.output.v1"
    },
    {
      "service": "video",
      "action": "video.batch.bootstrap",
      "input_schema": "mm.bootstrap.input.v1",
      "output_schema": "mm.bootstrap.output.v1"
    }
  ]
}
```

## 2) Discovery and lifecycle

- Module sends heartbeat to `nas.mm.modules.heartbeat.video-pipeline-module`
- Heartbeat payload includes `module_id/module_kind/base_url/ttl_seconds/services`
- Gateway auto mounts on heartbeat and auto removes when heartbeat TTL expires

## 3) HTTP contract

- `GET /health`
- `GET /capabilities` (must return `schema_version`, `services`, `ttl_sec`)
- `POST /invoke`
- `POST /enqueue` (optional for heavy tasks)

## 4) Warmup before activation

Recommended action:

- `video.batch.bootstrap`

Example request:

```json
{
  "action": "video.batch.bootstrap",
  "input": {
    "mode": "slow",
    "chunk_size": 100,
    "delay_ms": 300
  }
}
```

This action is called by gateway `POST /v1/modules/{id}/warmup` before
module activation, so existing data can be processed in slow batches without
impacting current online pipelines.

## 5) Runtime branching contract

Gateway routes video files by `context-gate` booleans:

- `is_cinema_video=true`: call `video.pipeline.incremental`, scrape Douban public
  suggest API metadata, and emit `text_index_payload` for `text.index.upsert`.
- `is_selfshot_video=true`: call `video.pipeline.incremental`, sample frames by
  interval, and invoke face/animal pipelines to build `segments` for
  `mm.index.upsert`.

## 6) `video.pipeline.incremental` output (extended)

In addition to the standard pipeline output:

- `media_meta`: ffprobe metadata (`duration_sec/width/height/video_codec/...`)
- `ops_info`: optional Douban operation metadata for cinema assets
- `text_index_payload.content_text`: optional text payload for text index
- `frame_summary`: frame sampling and downstream call counters
