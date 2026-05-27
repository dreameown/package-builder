# nas-mm-gateway External API

Base URL example: `http://127.0.0.1:8100`

## Health and config

- `GET /healthz`
- `GET /v1/config/info`
- `GET /v1/config/modules/{module}`

## Module registry APIs

- `GET /v1/modules`
- `GET /v1/modules/{id}`
- `POST /v1/modules`
- `POST /v1/modules/{id}/activate`
- `POST /v1/modules/{id}/deactivate`
- `POST /v1/modules/{id}/refresh`
- `DELETE /v1/modules/{id}`

### Module config endpoint

`GET /v1/config/modules/{module}` returns merged config managed by index gateway
(`nas_mm_common + {module}`), for example `module=nas_mm_text_index`.

## Pipeline/run APIs

- `GET /v1/pipelines`
- `GET /v1/pipelines/runs`
- `GET /v1/pipelines/runs/{run_id}`
- `POST /v1/pipelines/runs`

### Create run example

Request:

```json
{
  "pipeline_id": "default-universal-ingest",
  "input": {
    "file": {
      "id": "f-1001",
      "path": "/mnt/data/a.pdf"
    },
    "event": {
      "op": "upsert",
      "ts": "2026-04-24T01:20:00Z"
    }
  }
}
```

## Event ingest APIs

- `POST /events`
- `GET /events/queue`

## Multimodal search API

- `POST /v1/search/multimodal`

## Animal APIs

- `GET /v1/animals/profiles`
- `GET /v1/animals/profiles/{animal_id}`
- `GET /v1/animals/timeline/{animal_id}`
- `POST /v1/animals/rebuild`

## Face APIs (planned contract)

- `GET /v1/faces/profiles`
- `GET /v1/faces/profiles/{face_id}`
- `GET /v1/faces/timeline/{face_id}`
- `DELETE /v1/faces/profiles/{face_id}`
- `POST /v1/faces/rebuild`
- `POST /v1/faces/rename`
- `POST /v1/faces/observations/remove`
- `DELETE /v1/faces/observations?file_id=...&segment_id=...`
- `POST /v1/faces/observations/move`

Example request:

```json
{
  "query": "find the same dog",
  "limit": 20,
  "requester_user_id": "bob",
  "requester_visibility_tokens": [
    "u:bob",
    "public",
    "p:users/alice/documents/project-a"
  ],
  "query_vectors": {
    "face": [],
    "object": [0.12, 0.44, 0.31],
    "image_global": [0.09, 0.32, 0.77]
  },
  "include_explanation": true
}
```

Example response includes:

- `raw_hits`: modality-level hits from `mm-index-module`
- `fused_hits`: gateway-side fusion/rerank/dedupe by `asset_id`
- `explanation`: optional `raganything-module` semantic completion

Visibility:

- `requester_user_id` matches public content and content owned by the requester.
- `requester_visibility_tokens` is required for shared-directory recall when calling the gateway directly. Pass path ACL / share-grant tokens such as `p:users/alice/documents/project-a`; NexusGen server computes these automatically for `/api/fs/search`.

`POST /events` accepts:

- normalized event object
- event array
- SeaweedFS webhook JSON payload (mapped into normalized events)

## Normalized event shape

```json
{
  "id": "evt-001",
  "source": "seaweedfs",
  "op": "upsert",
  "path": "/mnt/data/a.jpg",
  "mime": "image/jpeg",
  "ext": ".jpg",
  "size_bytes": 1234,
  "ts": "2026-04-24T01:20:00Z"
}
```

## API response convention

Success:

```json
{ "ok": true, "data": {} }
```

Failure:

```json
{ "ok": false, "error": "reason" }
```

Note: actual response payload fields may include additional run/task metadata per endpoint.
