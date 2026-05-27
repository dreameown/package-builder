# nas-mm-gateway

A new multimodal gateway/control-plane project under `server-data-service`.

## Rules (strict)

- No environment variable reads in project code.
- All runtime variables come from:
  1. bootstrap config file (`-bootstrap`)
  2. project default config file
  3. nas_all_in_one config center (unix socket module config)

## Project layout

- `cmd/gateway`: HTTP entrypoint (health/config endpoints for now)
- `internal/bootstrap`: config bootstrap and merge logic
- `internal/config`: typed config structures
- `internal/configcenter`: unix socket config-center client
- `internal/modules`: module registry persistence + health/capabilities + state machine
- `internal/scheduler`: DAG scheduler skeleton with parallel/serial controls
- `internal/httpapi`: API handlers
- `configs`: bootstrap and default project configs

## Run

1. Copy bootstrap file:

```bash
cp ./configs/bootstrap.example.json ./configs/bootstrap.json
```

2. Start:

```bash
go run ./cmd/gateway -bootstrap ./configs/bootstrap.json
```

## Next steps

- Add module registry storage and CRUD APIs.
- Add pipeline schema and scheduler runtime.
- Add capability APIs (`/v1/capabilities/faces/avatars`, `/v1/capabilities/videos/h264`, etc).

## Current APIs (skeleton)

- `GET /v1/modules`
- `POST /v1/modules`
- `POST /v1/modules/{id}/activate`
- `POST /v1/modules/{id}/deactivate`
- `POST /v1/modules/{id}/refresh`
- `GET /v1/modules/{id}`
- `DELETE /v1/modules/{id}`
- `GET /v1/pipelines`
- `GET /v1/pipelines/runs`
- `POST /v1/pipelines/runs`
- `GET /v1/pipelines/runs/{run_id}`
- `POST /events` (core ingest event entry, queue mode)
- `GET /events/queue` (queue depth/stats)
- `POST /v1/search/multimodal` (parallel retrieval + fusion + dedupe + optional RAG explanation)

## Common commands (copy/paste)

Use these commands to quickly validate the gateway and search behavior.

### 0) Set shell variables

```bash
BASE="http://127.0.0.1:8100"
REQ_UID="69676eaf-32f9-4855-ad01-b8cb8313f099"
```

### 1) Health and basic checks

```bash
curl -sS "$BASE/healthz" | jq
curl -sS "$BASE/v1/modules" | jq
curl -sS "$BASE/v1/pipelines" | jq
```

### 2) Create an ingest event (upsert)

```bash
curl -sS "$BASE/events" \
  -H 'Content-Type: application/json' \
  -d '{
    "event": {
      "op": "upsert",
      "source": "manual",
      "file_id": "demo.jpg",
      "ts": 1777000000
    },
    "file": {
      "id": "demo.jpg",
      "path": "/data/tank/users/demo/demo.jpg",
      "ext": ".jpg",
      "mime": "image/jpeg",
      "size_bytes": 12345
    }
  }' | jq
```

### 3) Query: multimodal (default hybrid)

```bash
curl -sS "$BASE/v1/search/multimodal" \
  -H 'Content-Type: application/json' \
  -d "{
    \"query\": \"cat\",
    \"limit\": 20,
    \"requester_user_id\": \"$REQ_UID\",
    \"include_explanation\": true
  }" | jq
```

Notes:
- If `query_vectors` is omitted, gateway may auto-vectorize query text.
- If you pass `query_vectors` as empty arrays, gateway now treats it as empty and still attempts auto-vectorize.

### 4) Query with intent control

```bash
# semantic: favor cross-language/cross-modal semantics
curl -sS "$BASE/v1/search/multimodal" -H 'Content-Type: application/json' -d "{
  \"query\":\"猫在白色背景里戴蓝帽子\",
  \"intent\":\"semantic\",
  \"limit\":20,
  \"requester_user_id\":\"$REQ_UID\"
}" | jq

# identity: favor same-entity retrieval (e.g. same animal/person)
curl -sS "$BASE/v1/search/multimodal" -H 'Content-Type: application/json' -d "{
  \"query\":\"same cat\",
  \"intent\":\"identity\",
  \"limit\":20,
  \"requester_user_id\":\"$REQ_UID\"
}" | jq
```

### 5) Query with advanced filters (frontend high-level search)

```bash
curl -sS "$BASE/v1/search/multimodal" \
  -H 'Content-Type: application/json' \
  -d "{
    \"query\": \"cat\",
    \"intent\": \"hybrid\",
    \"limit\": 20,
    \"requester_user_id\": \"$REQ_UID\",
    \"file_types\": [\"jpg\", \"png\"],
    \"filters\": {
      \"is_image\": true,
      \"has_animal\": true,
      \"path_contains\": \"/documents/\",
      \"tags_any\": [\"cat\", \"pet\"],
      \"score_min\": 0.01
    }
  }" | jq
```

Supported filter keys:
- `ext` (array/string, normalized as `.jpg`)
- `path_contains` (array/string)
- `score_min` (number)
- `tags_any` (array/string)
- booleans: `is_image`, `is_video`, `is_document`, `is_text`, `has_animal`, `has_person`, `is_rag_supported`

### 6) Visibility update (critical for "indexed but not searchable")

```bash
curl -sS "$BASE/v1/index/policy/visibility" \
  -H 'Content-Type: application/json' \
  -d "{
    \"file_id\": \"demo.jpg\",
    \"owner_user_id\": \"$REQ_UID\",
    \"is_public\": true
  }" | jq
```

### 7) Inspect a pipeline run

```bash
curl -sS "$BASE/v1/pipelines/runs?limit=5" | jq
curl -sS "$BASE/v1/pipelines/runs/<run_id>" | jq
```

## Module invoke contract (scheduler runtime)

Scheduler will call module endpoint:

- `POST {module.base_url}/invoke`
- `POST {module.base_url}/enqueue` (fire-and-forget nodes)

Request:

```json
{
  "action": "face.crop",
  "input": {
    "run_id": "run-...",
    "node_id": "face-crop",
    "pipeline_id": "default-image",
    "input": {}
  }
}
```

### Async nodes (enqueue delivery)

If a node sets:

```json
"delivery": "enqueue"
```

Scheduler will call `POST /enqueue` and mark the node as `done` once it is successfully enqueued.
The task output will contain `{ "enqueued": true, "task_id": "..." }` when returned by module.

### Node input mapping (configurable)

Each node can define `input_mapping` to build node-level module input:

- `from: run_input` reads from run input by dot path
- `from: task_output` reads from upstream task output (`task` + `path`)
- `from: const` writes literal value
- `from: runtime` reads runtime fields (`run_id`, `node_id`, `pipeline_id`)

Example:

```json
"input_mapping": [
  { "to": "file_id", "from": "run_input", "path": "file.id" },
  { "to": "mime", "from": "task_output", "task": "ingest-core-meta", "path": "mime" },
  { "to": "source", "from": "const", "value": "scheduled_reconcile" },
  { "to": "run_id", "from": "runtime", "path": "run_id" }
]
```

### Custom scheduler templates

- `configs/pipelines/default-image.json`: baseline realtime/delayed/scheduled example
- `configs/pipelines/default-universal-ingest.json`: universal file ingest (doc/text/image in one)
- `configs/pipelines/default-document-rag.json`: document/text ingest via RAG-Anything
- `configs/pipelines/default-seaweed-reconcile.json`: scheduled scan + diff + reprocess
- `configs/pipelines/template-hybrid-ingest-and-scan.json`:
  - realtime async ingest tasks
  - delayed enrichment tasks
  - scheduled incremental scan/reconcile tasks
  - serial scan lane via `concurrency_key: scan_global`

### In-memory logic gate (`when`)

Nodes can define `when` for branch gating without extra model calls.
Supported operators: `all`, `any`, `not`, `eq`, `exists`.

Example:

```json
"when": {
  "eq": {
    "left": { "from": "task_output", "task": "context-gate", "path": "has_person" },
    "right": { "from": "const", "value": true }
  }
}
```

## Event ingest queue mode

- `/events` accepts:
  - standard event object/array
  - SeaweedFS webhook JSON payload (mapped to upsert/delete events)
- events are validated and enqueued first (async), then queue workers submit runs to the default ingest pipeline.
- configure via `project.ingest`:
  - `max_bytes`
  - `max_events`
  - `queue_capacity`
  - `queue_workers`
  - `default_pipeline_id`

