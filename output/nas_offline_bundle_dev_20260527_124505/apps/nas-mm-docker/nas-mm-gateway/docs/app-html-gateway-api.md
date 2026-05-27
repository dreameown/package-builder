## nas-mm-gateway 对外 API（面向 App / HTML Gateway）

本文 **只描述 `nas-mm-gateway` 这一层对外暴露的 HTTP API**。调用方不需要了解内部模块、pipeline 编排与下游服务细节。

### Base URL

- 默认：`http://127.0.0.1:8100`

### 目录

1. [通用约定](#通用约定)
2. [健康与配置](#健康与配置)
3. [模块注册表（管理台可用）](#模块注册表管理台可用)
4. [Pipeline / Runs](#pipeline--runs)
5. [Dead letters](#dead-letters)
6. [异步任务完成回调（内部/模块回调）](#异步任务完成回调内部模块回调)
7. [索引状态（Index State）](#索引状态index-state)
8. [检索（Search）](#检索search)
9. [动物档案（Animals）](#动物档案animals)
10. [事件接入（Events）](#事件接入events)
11. [未对外暴露 / 规划中接口](#未对外暴露--规划中接口)

## 通用约定

### Content-Type

- 请求体为 JSON 的接口：`Content-Type: application/json`

### 错误返回

网关层失败时通常返回：

```json
{ "error": "..." }
```

注意：成功响应 **不统一** 包 `{ok:true}`；不同接口会直接返回对象或 `{ok:true,...}`。

## 健康与配置

### `GET /healthz`

用途：检查网关存活。

响应（200）：

```json
{ "ok": true, "service": "nas-mm-gateway" }
```

### `GET /v1/config/info`

用途：返回当前生效配置（便于前端/运维展示）。

响应（200）：

```json
{
  "service_name": "nas-mm-gateway",
  "listen_addr": "127.0.0.1:8100",
  "paths": {},
  "scheduler": {},
  "modules": []
}
```

## 模块注册表（管理台可用）

这组接口用于查看/管理网关“模块注册表”。一般 **只有管理台/运维工具** 需要，普通 App 用户通常不需要调用。

### `GET /v1/modules`

响应（200）：

```json
{
  "modules": [
    {
      "id": "mm-index-module",
      "kind": "index",
      "base_url": "http://127.0.0.1:19120",
      "enabled": true,
      "schema_version": "mm-module.v1",
      "services": [
        {
          "service": "search",
          "action": "mm.search",
          "input_schema": "mm.search.input.v1",
          "output_schema": "mm.search.output.v1"
        }
      ],
      "auto_discovered": true,
      "last_seen_at": 1714290000
    }
  ]
}
```

### `POST /v1/modules`

用途：新增/更新模块配置（Upsert）。

请求体：

```json
{ "id": "mm-index-module", "kind": "index", "base_url": "http://127.0.0.1:19120", "timeout_ms": 30000, "enabled": true }
```

成功（200）：直接返回 `Module` 对象。

失败（400）：

```json
{ "error": "..." }
```

### `GET /v1/modules/{id}`

成功（200）：返回 `Module`。

失败（404）：

```json
{ "error": "module not found" }
```

### `DELETE /v1/modules/{id}`

成功（200）：返回被删除的 `Module`。

### `POST /v1/modules/{id}/activate`

成功（200）：返回更新后的 `Module`。

### `POST /v1/modules/{id}/deactivate`

成功（200）：返回更新后的 `Module`。

### `POST /v1/modules/{id}/refresh`

成功（200）：返回更新后的 `Module`。

### `POST /v1/modules/{id}/warmup`

用途：模块挂载前做慢速批处理（如历史数据预热/迁移），可选 warmup 成功后自动 activate。

请求体：

```json
{
  "action": "plant.batch.bootstrap",
  "input": {
    "mode": "slow",
    "batch_size": 100
  },
  "activate_after": true
}
```

成功（200）：

```json
{
  "ok": true,
  "module_id": "plant-pipeline-module",
  "action": "plant.batch.bootstrap",
  "activated": true,
  "warmup_output": {
    "processed": 2300
  }
}
```

### `GET /v1/services`

用途：列出当前可用 service 及其后端模块映射（由模块 schema 自动上报）。

成功（200）：

```json
{
  "services": {
    "search": [
      {
        "module_id": "mm-index-module",
        "kind": "index",
        "action": "mm.search",
        "input_schema": "mm.search.input.v1",
        "output_schema": "mm.search.output.v1"
      }
    ]
  }
}
```

### `POST /v1/search/by-service`

用途：最外层 gateway 先按 `service` 找模块，再调用该模块对应 action。

请求体：

```json
{
  "service": "search",
  "action": "mm.search",
  "input": {
    "query_vectors": {},
    "limit": 20
  }
}
```

## Pipeline / Runs

### 当前仓库可见的 pipeline 文件

- `default-universal-ingest`
- `default-document-rag`
- `default-image`
- `default-seaweed-reconcile`
- `template-hybrid-ingest-and-scan`

默认 ingest pipeline 为：

- `default-universal-ingest`

### 1. 查询 pipeline 列表

#### `GET /v1/pipelines`

返回：

```json
{
  "pipelines": [
    "default-universal-ingest",
    "default-document-rag",
    "default-image"
  ]
}
```

### 2. 查询 run 列表

#### `GET /v1/pipelines/runs`

返回：

```json
{
  "runs": [
    {
      "id": "run-001",
      "pipeline_id": "default-universal-ingest",
      "status": "running",
      "input": {},
      "tasks": {},
      "created_at": 1714290000,
      "updated_at": 1714290010
    }
  ]
}
```

`Run` 结构：

- `id`
- `pipeline_id`
- `status`
- `input`
- `tasks`
- `created_at`
- `updated_at`

`tasks` 中每个任务为 `Task`：

- `node_id`
- `status`
- `not_before_unix`
- `started_at_unix`
- `finished_at_unix`
- `concurrency_key`
- `attempts`
- `max_attempts`
- `timeout_ms`
- `deadline_extensions`
- `last_backoff_ms`
- `output`
- `skip_reason`
- `error`

### 3. 创建 run

#### `POST /v1/pipelines/runs`

请求体：

```json
{
  "pipeline_id": "default-universal-ingest",
  "input": {
    "file": {
      "id": "file-123",
      "path": "/data/tank/demo/a.jpg"
    },
    "event": {
      "op": "upsert",
      "source": "api",
      "ts": 1714290000
    }
  },
  "scheduled_at_unix": 0
}
```

成功：直接返回 `Run` 对象。

失败：

```json
{ "error": "..." }
```

### 4. 查询单个 run

#### `GET /v1/pipelines/runs/{run_id}`

成功：直接返回 `Run` 对象。

失败：

```json
{ "error": "run not found" }
```

### 5. 死信队列

#### `GET /v1/pipelines/dead-letters`

返回：

```json
{
  "dead_letters": [
    {
      "id": "dlq-001",
      "run_id": "run-001",
      "pipeline_id": "default-universal-ingest",
      "node_id": "animal-pipeline",
      "module_id": "animal-pipeline-module",
      "action": "animal.pipeline.incremental",
      "final_status": "failed",
      "reason": "retry_exhausted",
      "attempts": 2,
      "max_attempts": 2,
      "first_seen_at_unix": 1714290000,
      "last_attempt_at_unix": 1714290060,
      "input_snapshot": {},
      "last_error": "..."
    }
  ]
}
```

#### `POST /v1/pipelines/dead-letters/{dead_letter_id}/requeue`

返回：

```json
{
  "ok": true,
  "run": {}
}
```

### 6. 异步任务完成回调

#### `POST /v1/pipelines/tasks/complete`

请求体：

```json
{
  "run_id": "run-001",
  "node_id": "animal-pipeline",
  "success": true,
  "output": {},
  "error": ""
}
```

成功：

```json
{ "ok": true }
```

失败：

```json
{ "error": "invalid json" }
```

## Dead letters

### `GET /v1/pipelines/dead-letters`

响应（200）：

```json
{ "dead_letters": [ { "id": "dlq-001", "run_id": "run-001", "node_id": "animal-pipeline", "reason": "retry_exhausted" } ] }
```

### `POST /v1/pipelines/dead-letters/{dead_letter_id}/requeue`

响应（200）：

```json
{ "ok": true, "run": {} }
```

失败（400）：

```json
{ "error": "dead-letter id required" }
```

## 异步任务完成回调（内部/模块回调）

该接口通常由下游任务/异步 worker 调用，用于通知网关某个 run 的某个 node 已完成。

### `POST /v1/pipelines/tasks/complete`

请求体：

```json
{ "run_id": "run-001", "node_id": "animal-pipeline", "success": true, "output": {}, "error": "" }
```

响应（200）：

```json
{ "ok": true }
```

失败（400）：

```json
{ "error": "invalid json" }
```

## 索引状态（Index State）

这组接口是“索引运行态状态”，不是直接检索结果。

### `FileState` 结构

- `file_id`
- `path`
- `ext`
- `mime`
- `last_event`
- `last_event_at_unix`
- `run_ids`
- `node_states`
- `updated_at_unix`
- `attributes`

其中 `last_event` 为：

```json
{
  "file_id": "file-123",
  "path": "/data/tank/demo/a.jpg",
  "ext": ".jpg",
  "mime": "image/jpeg",
  "op": "upsert",
  "source": "api",
  "ts": 1714290000
}
```

其中 `node_states` 的 value 结构为：

```json
{
  "node_id": "animal-pipeline",
  "status": "done",
  "attempts": 1,
  "error": "",
  "skip_reason": "",
  "started_at_unix": 1714290001,
  "finished_at_unix": 1714290020,
  "output": {},
  "updated_at_unix": 1714290020
}
```

### 1. 列表 / 按 path 查询

#### `GET /v1/index/files`

查询参数：

- `path`：按路径查单文件
- `limit`：列表条数，默认 200

按 `path` 查询成功：

```json
{
  "file": {}
}
```

按列表查询成功：

```json
{
  "files": [
    {}
  ]
}
```

失败：

```json
{ "error": "index state disabled" }
```

或：

```json
{ "error": "file not found by path" }
```

### 2. 按 file_id 查询

#### `GET /v1/index/files/{file_id}`

成功：

```json
{
  "file": {}
}
```

失败：

```json
{ "error": "file not found" }
```

### 3. 单文件重放

#### `POST /v1/index/replay/file/{file_id}`

查询参数：

- `pipeline_id`：可选，不传则用默认 pipeline

成功：

```json
{
  "ok": true,
  "replayed_file_id": "file-123",
  "pipeline_id": "default-universal-ingest"
}
```

### 4. 失败节点批量重放

#### `POST /v1/index/reconcile/replay`

查询参数：

- `pipeline_id`：可选
- `limit`：默认 200

成功：

```json
{
  "ok": true,
  "pipeline_id": "default-universal-ingest",
  "checked": 120,
  "replayed": 5,
  "errors": 1
}
```

## 检索（Search）

### `POST /v1/search/multimodal`

这是前端最重要的聚合检索接口。

请求体：

```json
{
  "query": "猫在白色背景里戴蓝帽子",
  "intent": "semantic",
  "limit": 20,
  "requester_user_id": "69676eaf-32f9-4855-ad01-b8cb8313f099",
  "requester_visibility_tokens": [
    "u:69676eaf-32f9-4855-ad01-b8cb8313f099",
    "public",
    "p:users/alice/documents/project-a"
  ],
  "file_types": ["jpg", "png"],
  "filters": {
    "is_image": true,
    "has_animal": true,
    "path_contains": "/documents/",
    "tags_any": ["cat", "pet"],
    "score_min": 0.01
  },
  "query_vectors": {
    "face": [],
    "object": [],
    "image_global": []
  },
  "include_explanation": true
}
```

字段说明：

- `query`: 文本查询，可为空
- `intent`: 可选，`semantic | identity | hybrid`（默认 `hybrid`）
- `limit`: 默认 20，最大 100
- `requester_user_id`: 可见性过滤使用，匹配公开内容和当前用户 owned 内容
- `requester_visibility_tokens`: 可选，当前用户可读的可见性 token。用于搜索共享/ACL 授权目录；NexusGen server 会从 path ACL / share grant 自动解析并透传，直接调用 gateway 的外部系统需要自行传入
- `query_vectors`: 传给 `mm-index-module` 的向量集合（可省略；若为空壳也会尝试自动向量化）
- `file_types`: 可选，文件后缀过滤（如 `jpg/png/pdf`）
- `filters`: 可选，多条件筛选，支持：
  - `ext`、`path_contains`、`score_min`、`tags_any`
  - `is_image`、`is_video`、`is_document`、`is_text`、`has_animal`、`has_person`、`is_rag_supported`
- `include_explanation`: 当前只会返回 `explanation_skipped`

成功响应：

```json
{
  "ok": true,
  "query": "猫在白色背景里戴蓝帽子",
  "intent": "semantic",
  "auto_vectorized": true,
  "query_expansions": ["猫在白色背景里戴蓝帽子", "猫在白色背景里戴蓝帽子"],
  "filters": {
    "ext": [".jpg", ".png"],
    "is_image": true,
    "has_animal": true
  },
  "queried_modules": ["mm-index-module", "text-index-module"],
  "unified_hits": [
    {
      "asset_id": "G9KbD8kaYAEgNud.jpg",
      "name": "calico cat in blue hat",
      "path": "/data/tank/users/.../G9KbD8kaYAEgNud.jpg",
      "best_score": 0.63,
      "support_count": 1,
      "unified_score": 0.74,
      "from_mm": false,
      "from_text": true,
      "id_type": "asset_id",
      "from_modules": ["text-index-module"],
      "rank_reason": { "intent": "semantic", "support_count": 1 }
    }
  ],
  "unified_total": 1,
  "unified_count": 1,
  "unified_next_cursor": "",
  "explanation_skipped": "raganything removed"
}
```

返回字段说明：

- `auto_vectorized`: 是否由网关自动完成文本向量化
- `query_expansions`: 查询扩展（用于语义增强）
- `filters`: 网关实际生效的筛选条件（归一化后）
- `queried_modules`: 本次并行调用的模块集合
- `unified_hits`: 多模态 + 文本统一排序结果
- `unified_total/unified_count/unified_next_cursor`: 分页相关字段

失败：

```json
{ "error": "all search modules failed", "module_errors": { "mm-index-module": "..." } }
```

或：

```json
{ "error": "no enabled search module" }
```

## 动物档案（Animals）

这组接口由网关代理到 `animal-pipeline-module`，适合前端直接调用。

注意：网关这里返回的是模块 `output` 内容本身，不再包一层 `ok/output`。

### 1. 动物档案列表

#### `GET /v1/animals/profiles`

查询参数：

- `limit`：默认 50，最大 200
- `offset`：默认 0

成功：

```json
{
  "profiles": [
    {
      "animal_id": "animal-000001",
      "label": "dog",
      "primary_avatar": "animal-000001/7f1d.jpg",
      "avatars": ["animal-000001/7f1d.jpg"],
      "observation_count": 12,
      "embedding_count": 12,
      "updated_at": "2026-04-28T09:40:00Z",
      "last_asset_id": "file-123",
      "last_path": "/data/tank/users/a.jpg"
    }
  ],
  "count": 1,
  "total": 123,
  "limit": 50,
  "offset": 0,
  "has_more": true
}
```

### 2. 动物档案详情

#### `GET /v1/animals/profiles/{animal_id}`

成功：

```json
{
  "profile": {
    "animal_id": "animal-000001",
    "label": "dog",
    "primary_avatar": "animal-000001/7f1d.jpg",
    "avatars": ["animal-000001/7f1d.jpg"],
    "embedding": [0.1, 0.2, 0.3],
    "embedding_count": 12,
    "observation_count": 12,
    "created_at": "2026-04-28T09:30:00Z",
    "updated_at": "2026-04-28T09:40:00Z",
    "last_asset_id": "file-123",
    "last_path": "/data/tank/users/a.jpg",
    "members": [
      {
        "file_id": "file-123",
        "path": "/data/tank/users/a.jpg",
        "segment_id": "7f1d",
        "avatar_path": "animal-000001/7f1d.jpg",
        "label": "dog",
        "confidence": 0.97,
        "bbox": { "x": 10, "y": 20, "w": 300, "h": 240 },
        "seen_at": "2026-04-28T09:40:00Z"
      }
    ]
  }
}
```

### 3. 动物时间线

#### `GET /v1/animals/timeline/{animal_id}`

查询参数：

- `limit`
- `offset`

成功：

```json
{
  "animal_id": "animal-000001",
  "timeline": [
    {
      "file_id": "file-123",
      "path": "/data/tank/users/a.jpg",
      "segment_id": "7f1d",
      "avatar_path": "animal-000001/7f1d.jpg",
      "label": "dog",
      "confidence": 0.97,
      "bbox": { "x": 10, "y": 20, "w": 300, "h": 240 },
      "seen_at": "2026-04-28T09:40:00Z"
    }
  ],
  "count": 1,
  "total": 236,
  "limit": 50,
  "offset": 0,
  "has_more": true
}
```

### 4. 重建动物档案

#### `POST /v1/animals/rebuild`

成功：

```json
{
  "profiles": 123,
  "mode": "state_reindex"
}
```

## 事件接入（Events）

用于把文件变化事件送入网关，再由网关触发 pipeline。

### 1. 提交事件

#### `POST /events`

支持三类 payload：

- 单个标准事件对象
- 标准事件数组
- SeaweedFS webhook payload

标准事件对象：

```json
{
  "file_id": "file-123",
  "path": "/data/tank/demo/a.jpg",
  "ext": ".jpg",
  "mime": "image/jpeg",
  "op": "upsert",
  "source": "api",
  "ts": 1714290000
}
```

字段说明：

- `op`: `upsert | delete`
- `source`: `api | watcher | scan | seaweedfs`
- `ts`: Unix 秒时间戳

成功：

```json
{
  "ok": true,
  "received": 10,
  "accepted": 8,
  "dropped": 2,
  "published": 8,
  "backend": "jetstream",
  "queue": {
    "depth": 0,
    "capacity": 4096,
    "workers": 2,
    "enqueued": 8,
    "processed": 8,
    "failed": 0
  }
}
```

失败示例：

```json
{ "error": "invalid events payload: ..." }
```

```json
{
  "error": "event queue full",
  "received": 100,
  "published": 60,
  "queue_stats": {}
}
```

### 2. 查询内存队列状态

#### `GET /events/queue`

成功：

```json
{
  "ok": true,
  "queue": {
    "depth": 0,
    "capacity": 4096,
    "workers": 2,
    "enqueued": 8,
    "processed": 8,
    "failed": 0
  }
}
```

失败：

```json
{ "error": "ingest queue not configured" }
```

## 未对外暴露 / 规划中接口

### Face 相关 HTTP API（规划中）

旧文档/规划里有：

- `GET /v1/faces/profiles`
- `GET /v1/faces/profiles/{face_id}`
- `GET /v1/faces/timeline/{face_id}`
- `POST /v1/faces/rebuild`

但当前网关路由未注册这些路径，所以对外不可用。
