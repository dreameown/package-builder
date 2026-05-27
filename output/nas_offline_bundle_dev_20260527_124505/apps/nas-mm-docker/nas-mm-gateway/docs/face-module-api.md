# Face Module API

This document is the face-recognition counterpart to `animal-module-api.md`.

It is written so an external team can implement a face stack with the same
gateway/module conventions already used by the animal side.

## Architecture split

Recommended split:

- `face-model-service`
  - Owns face detection, alignment, face embedding model runtime
  - Returns detections and face embeddings only
- `face-pipeline-module`
  - Owns identity/profile aggregation, avatar cropping, state persistence
  - Talks to `face-model-service`
- `nas-mm-gateway`
  - Owns top-level HTTP API and pipeline orchestration

## 1) Module registration

Gateway registration example:

```json
{
  "id": "face-pipeline-module",
  "kind": "face",
  "base_url": "http://127.0.0.1:19114",
  "timeout_ms": 60000,
  "enabled": true
}
```

Service-first registration (recommended):

```json
{
  "id": "face-pipeline-module",
  "kind": "face",
  "base_url": "http://127.0.0.1:19114",
  "timeout_ms": 60000,
  "enabled": true,
  "schema_version": "mm-module.v1",
  "services": [
    {
      "service": "face",
      "action": "face.pipeline.incremental",
      "input_schema": "mm.pipeline.incremental.v1",
      "output_schema": "mm.pipeline.output.v1"
    },
    {
      "service": "face",
      "action": "face.profiles.list",
      "input_schema": "mm.profiles.list.v1",
      "output_schema": "mm.profiles.list.output.v1"
    }
  ]
}
```

For auto join/remove, module should publish heartbeat to NATS subject
`nas.mm.modules.heartbeat.face-pipeline-module` with `ttl_seconds` and
the same `services` payload.

## 2) Pipeline trigger

Input mapping into `face.pipeline.incremental`:

```json
{
  "file_id": "file-123",
  "path": "/data/tank/users/a.jpg",
  "context": {
    "has_person": true
  }
}
```

### NexusGen photo API integration

The Flutter photo gallery uses NexusGen server REST endpoints, not the raw
module API:

| Method | Path | Description |
|---|---|---|
| GET | `/api/photos/faces/profiles?limit=50&offset=0` | List visible face profiles for the authenticated user. |
| GET | `/api/photos/faces/profiles/{face_id}` | Get one visible face profile. |
| GET | `/api/photos/faces/profiles/{face_id}/timeline?limit=50&offset=0` | List visible photo refs for a face. |
| POST | `/api/photos/faces/sample` | Run `face.pipeline.incremental` for one logical image path. |
| POST | `/api/photos/faces/rebuild` | Rebuild face profiles. |
| PATCH | `/api/photos/faces/profiles/{face_id}` | Rename a profile; body accepts `displayName` or `display_name`. |
| POST | `/api/photos/faces/merge` | Merge profiles; body accepts `source_face_id` and `target_face_id`. |

All routes require the normal NexusGen auth token. `nexusgen-server` injects
`owner_user_id` from the authenticated user and calls `face-pipeline-module`
through `/run/nas/mm/face-pipeline.sock` or the configured module URL.

Direct module smoke test:

```bash
curl -sS --unix-socket /run/nas/mm/face-pipeline.sock \
  http://localhost/invoke \
  -H 'Content-Type: application/json' \
  -d '{"action":"face.profiles.list","input":{"owner_user_id":"<user_id>","limit":20,"offset":0}}'
```

Timeline smoke test:

```bash
curl -sS --unix-socket /run/nas/mm/face-pipeline.sock \
  http://localhost/invoke \
  -H 'Content-Type: application/json' \
  -d '{"action":"face.profiles.timeline","input":{"owner_user_id":"<user_id>","face_id":"face-000001","limit":20,"offset":0}}'
```

The expected response contains `profiles` or `timeline`, plus `count`, `total`,
`limit`, `offset`, and `has_more`. Timeline rows include `file_id`, `path`,
`segment_id`, `avatar_path`, `confidence`, `bbox`, and `seen_at`.

## 3) `face-model-service` HTTP contract

### `GET /health`

```json
{ "ok": true, "service": "face-model-service" }
```

### `GET /capabilities`

```json
{
  "ok": true,
  "capabilities": ["face.model.detect_embed"]
}
```

### `POST /invoke`

Request:

```json
{
  "action": "face.model.detect_embed",
  "input": {
    "file_id": "file-123",
    "path": "/data/tank/users/a.jpg"
  }
}
```

Success response:

```json
{
  "ok": true,
  "output": {
    "file_id": "file-123",
    "path": "/data/tank/users/a.jpg",
    "detected": 2,
    "model_service": "face-model-service",
    "model_version": "face-embed-v1",
    "segments": [
      {
        "segment_id": "face-7f1d...",
        "modality": "face",
        "frame_index": 0,
        "bbox": { "x": 10, "y": 20, "w": 160, "h": 160 },
        "attributes": {
          "confidence": 0.99,
          "source": "face-model-service",
          "quality_score": 0.93,
          "yaw": 2.5,
          "pitch": -1.2,
          "roll": 0.3
        },
        "embeddings": [
          {
            "collection": "face",
            "model_version": "face-embed-v1",
            "score_hint": 0.99,
            "vector": [0.11, 0.43, 0.82]
          },
          {
            "collection": "image_global",
            "model_version": "face-global-v1",
            "score_hint": 0.5,
            "vector": [0.09, 0.32, 0.77]
          }
        ]
      }
    ]
  }
}
```

Notes:

- `collection: "face"` is the identity embedding.
- `modality` should be `"face"` or keep downstream-compatible value agreed by the index side.
- `bbox` uses absolute pixel coordinates.

## 4) `face-pipeline-module` HTTP contract

### Supported actions

- `face.pipeline.incremental`
- `face.profiles.list`
- `face.profiles.get`
- `face.profiles.timeline`
- `face.observations.delete`
- `face.profiles.delete`
- `face.profiles.rebuild`
- `face.profiles.rename`
- `face.observations.remove_from_cluster`
- `face.observations.move_to_profile`

### `face.pipeline.incremental`

Request:

```json
{
  "action": "face.pipeline.incremental",
  "input": {
    "file_id": "file-123",
    "path": "/data/tank/users/a.jpg",
    "context": {
      "has_person": true
    }
  }
}
```

Success response:

```json
{
  "ok": true,
  "output": {
    "file_id": "file-123",
    "path": "/data/tank/users/a.jpg",
    "detected": 2,
    "face_ids": ["face-000001", "face-000002"],
    "pipeline": "face.pipeline.incremental",
    "model_ver": "face-embed-v1",
    "model_service": "face-model-service",
    "segments": [
      {
        "segment_id": "face-7f1d...",
        "modality": "face",
        "frame_index": 0,
        "bbox": { "x": 10, "y": 20, "w": 160, "h": 160 },
        "attributes": {
          "confidence": 0.99,
          "source": "face-model-service",
          "face_id": "face-000001",
          "avatar_path": "face-000001/face-7f1d....jpg",
          "profile_observations": 42
        },
        "embeddings": [
          {
            "collection": "face",
            "model_version": "face-embed-v1",
            "score_hint": 0.99,
            "vector": [0.11, 0.43, 0.82]
          }
        ]
      }
    ]
  }
}
```

### `face.profiles.list`

Request:

```json
{
  "action": "face.profiles.list",
  "input": {
    "limit": 50,
    "offset": 0
  }
}
```

Response:

```json
{
  "ok": true,
  "output": {
    "count": 2,
    "total": 300,
    "limit": 50,
    "offset": 0,
    "has_more": true,
    "profiles": [
      {
        "face_id": "face-000001",
        "primary_avatar": "face-000001/face-7f1d....jpg",
        "avatars": ["face-000001/face-7f1d....jpg"],
        "observation_count": 42,
        "embedding_count": 42,
        "updated_at": "2026-04-28T09:40:00Z",
        "last_asset_id": "file-123",
        "last_path": "/data/tank/users/a.jpg"
      }
    ]
  }
}
```

### `face.profiles.get`

Request:

```json
{
  "action": "face.profiles.get",
  "input": {
    "face_id": "face-000001"
  }
}
```

### `face.profiles.timeline`

Request:

```json
{
  "action": "face.profiles.timeline",
  "input": {
    "face_id": "face-000001",
    "limit": 50,
    "offset": 0
  }
}
```

Response:

```json
{
  "ok": true,
  "output": {
    "face_id": "face-000001",
    "count": 2,
    "total": 236,
    "limit": 50,
    "offset": 0,
    "has_more": true,
    "timeline": [
      {
        "file_id": "file-123",
        "path": "/data/tank/users/a.jpg",
        "segment_id": "face-7f1d...",
        "avatar_path": "face-000001/face-7f1d....jpg",
        "confidence": 0.99,
        "bbox": { "x": 10, "y": 20, "w": 160, "h": 160 },
        "seen_at": "2026-04-28T09:40:00Z"
      }
    ]
  }
}
```

### `face.observations.delete`

Used when a single source file or a single face observation should be removed from
identity aggregation state.

Request:

```json
{
  "action": "face.observations.delete",
  "input": {
    "file_id": "file-123",
    "segment_id": "face-7f1d..."
  }
}
```

Response:

```json
{
  "ok": true,
  "output": {
    "deleted_observations": 1,
    "affected_profiles": ["face-000001"],
    "deleted_empty_profiles": 0
  }
}
```

### `face.profiles.delete`

Used for manual operator deletion of an aggregated face profile.

Request:

```json
{
  "action": "face.profiles.delete",
  "input": {
    "face_id": "face-000001",
    "purge_avatars": true
  }
}
```

Response:

```json
{
  "ok": true,
  "output": {
    "face_id": "face-000001",
    "deleted": true,
    "deleted_observations": 42,
    "purge_avatars": true
  }
}
```

### `face.profiles.rebuild`

Used to rebuild profile ordering / cached state metadata.

### `face.profiles.rename`

Request:

```json
{
  "action": "face.profiles.rename",
  "input": {
    "face_id": "face-000001",
    "display_name": "Alice"
  }
}
```

### `face.profiles.merge`

Merge two face profiles into one profile. All observations from `source_face_id`
are moved into `target_face_id`, segment ownership is rewritten to the target,
and the source profile is deleted.

Request:

```json
{
  "action": "face.profiles.merge",
  "input": {
    "source_face_id": "face-000001",
    "target_face_id": "face-000002"
  }
}
```

Response:

```json
{
  "source_face_id": "face-000001",
  "target_face_id": "face-000002",
  "merged": true,
  "moved_members": 12,
  "target_observations": 28
}
```

### `face.observations.remove_from_cluster`

Request:

```json
{
  "action": "face.observations.remove_from_cluster",
  "input": {
    "segment_id": "face-7f1d..."
  }
}
```

### `face.observations.move_to_profile`

Request:

```json
{
  "action": "face.observations.move_to_profile",
  "input": {
    "segment_id": "face-7f1d...",
    "target_face_id": "face-000002"
  }
}
```

## 5) Gateway top-level HTTP API

- `GET /v1/faces/profiles?limit=50&offset=0`
- `GET /v1/faces/profiles/{face_id}`
- `GET /v1/faces/timeline/{face_id}?limit=50&offset=0`
- `DELETE /v1/faces/profiles/{face_id}`
- `DELETE /v1/faces/observations?file_id=file-123`
- `DELETE /v1/faces/observations?file_id=file-123&segment_id=face-7f1d...`
- `POST /v1/faces/rebuild`
- `POST /v1/faces/rename`
- `POST /v1/faces/merge`
- `POST /v1/faces/observations/remove`
- `POST /v1/faces/observations/move`

## 6) Async / queue contract

### Pattern A: `POST /enqueue`

```json
{
  "action": "face.pipeline.incremental",
  "input": {
    "run_id": "run-001",
    "node_id": "face-pipeline",
    "pipeline_id": "default-universal-ingest",
    "file_id": "file-123",
    "path": "/data/tank/users/a.jpg"
  }
}
```

Immediate response:

```json
{
  "ok": true,
  "task_id": "faceq-1777",
  "output": {
    "enqueued": true,
    "task_id": "faceq-1777",
    "status": "queued"
  }
}
```

Completion payload:

```json
{
  "run_id": "run-001",
  "node_id": "face-pipeline",
  "success": true,
  "output": {
    "file_id": "file-123",
    "segments": []
  },
  "error": ""
}
```

### Pattern B: direct queue worker

Recommended logical task payload:

```json
{
  "request_id": "req-001",
  "run_id": "run-001",
  "node_id": "face-pipeline",
  "action": "face.pipeline.incremental",
  "input": {
    "file_id": "file-123",
    "path": "/data/tank/users/a.jpg"
  }
}
```

Recommended completion payload:

```json
{
  "request_id": "req-001",
  "run_id": "run-001",
  "node_id": "face-pipeline",
  "success": true,
  "output": {
    "file_id": "file-123",
    "segments": []
  },
  "error": ""
}
```

## 7) Deletion and reconciliation rules

There are two deletion layers.

### Layer A: index deletion

When a source file is deleted, gateway/pipeline should continue calling:

```json
{
  "action": "mm.index.delete",
  "input": {
    "asset_id": "file-123",
    "collections": ["face", "image_global"]
  }
}
```

### Layer B: profile-state deletion

The face module must also remove aggregation state for the same file, otherwise
avatar/profile timelines can remain stale.

Recommended sequence on file delete:

1. `mm.index.delete` for `face` / `image_global`
2. `face.observations.delete` with `file_id`
3. If a face profile becomes empty, delete that profile state and avatars

## 8) Compatibility rules

- keep `segments[*].embeddings[*].collection == "face"` for face identity embedding
- keep `bbox`
- keep `attributes.confidence`
- let `face-pipeline-module` own `face_id` assignment and avatar selection
