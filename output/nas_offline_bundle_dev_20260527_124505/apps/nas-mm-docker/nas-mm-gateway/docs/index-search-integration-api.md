# Index/Search Integration API

本文档面向外部系统对接 `nas-mm-gateway`、`text-index-module`、`mm-index-module`。

推荐外部系统优先调用 gateway 的 `/v1/*` 接口；只有在明确知道模块地址、网络边界和 action contract 时，才直接调用模块 `/invoke`。

Base URL 示例：

```text
http://127.0.0.1:8100
```

## 精确查询能力

当前索引系统有两类“精确查询”：

1. 索引状态精确查：按 `file_id` 或 `path` 查询某个文件当前索引状态。
2. 搜索精确过滤：在全文/语义/多模态搜索中，用 `exact_filters` 或 gateway `filters` 限定字段等值匹配。

当前没有开放“任意字段直接查索引库并返回文件列表”的通用 SQL 查询接口。外部系统如需精确定位单个文件，应使用 `/v1/index/files/{file_id}` 或 `/v1/index/files?path=...`；如需“只在某个业务字段范围内搜索”，应在搜索请求中传 `exact_filters`。

`exact_filters` 来源于入库时的 `exact_fields`。字段名只支持字母、数字、下划线，字段值做等值匹配。

## Gateway: 健康与模块发现

### GET /healthz

检查 gateway 是否在线。

### GET /v1/modules

列出已注册模块。外部系统可用它确认 `text-index`、`mm-index` 是否启用。

### GET /v1/modules/{id}

查看指定模块详情，包括能力、地址、启用状态。

## Gateway: 索引状态查询

### GET /v1/index/files/{file_id}

按 `file_id` 精确查询索引状态。

示例：

```bash
curl 'http://127.0.0.1:8100/v1/index/files/file-1001'
```

成功响应：

```json
{
  "file": {
    "file_id": "file-1001",
    "path": "/mnt/tank/users/u1/documents/a.pdf",
    "last_event": {},
    "node_states": {}
  }
}
```

未找到时返回 `404`：

```json
{ "error": "file not found" }
```

### GET /v1/index/files?path={path}

按路径查询索引状态。gateway 会先按配置的 `data_root` 解析路径；如果没有直接命中，会尝试用路径后缀做唯一匹配。

示例：

```bash
curl --get 'http://127.0.0.1:8100/v1/index/files' \
  --data-urlencode 'path=users/u1/documents/a.pdf'
```

未找到时返回：

```json
{ "error": "file not found by path" }
```

### GET /v1/index/files?limit={n}

列出最近的索引状态，主要用于诊断和对账。

```bash
curl 'http://127.0.0.1:8100/v1/index/files?limit=50'
```

## Gateway: 聚合搜索

### POST /v1/search/multimodal

推荐的统一搜索接口。gateway 会按已启用模块聚合 `text.search`、`mm.search` 结果，做融合、去重、过滤和分页。

请求字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `query` | string | 文本查询。可为空，但空查询不会调用 text-index。 |
| `limit` | number | 返回条数，默认 20，最大 100。 |
| `offset` | number | 偏移分页。 |
| `cursor` | string | 游标分页。优先用于连续翻页。 |
| `session_id` | string | 搜索会话 ID；相同 query/filter 下可复用短缓存。 |
| `query_vectors` | object | 向量查询，键可包含 `face`、`object`、`image_global`、`text_summary`、`text_chunk`。 |
| `include_explanation` | boolean | 是否返回解释信息。 |
| `mm_candidate_k` | number | 多模态模块候选数。 |
| `text_candidate_k` | number | 文本模块候选数。 |
| `skip_auto_vectorize` | boolean | 为 true 时不自动把 `query` 转向量。 |
| `embedding_base_url` | string | 可覆盖默认 embedding 服务。 |
| `embedding_model` | string | 可覆盖默认 embedding 模型。 |
| `embedding_api_key` | string | 可覆盖默认 embedding key。 |
| `module_ids` | string[] | 只查指定模块。 |
| `requester_user_id` | string | 可见性过滤用户 ID。 |
| `requester_visibility_tokens` | string[] | 可见性 token 集合。用于让搜索命中当前用户通过共享/ACL 可读的路径，通常由上层 server 从 path ACL 解析后传入。 |
| `intent` | string | 搜索意图，影响图像/文本倾向。 |
| `search_mode` | string | `fast` 时只查 text-index 的 SQLite FTS/LIKE 路径，跳过 gateway 自动向量化与 text-index embedding/Qdrant。 |
| `filters` | object | gateway 层过滤，见下方。 |
| `file_types` | string[] | 文件扩展名快捷过滤，如 `["pdf", "jpg"]`。 |

`filters` 支持：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `ext` | string/string[] | 扩展名等值过滤，`.pdf` 和 `pdf` 均可。 |
| `path_contains` | string/string[] | 路径包含过滤。 |
| `score_min` | number | 最低 `unified_score`。 |
| `is_image` | boolean | 图片类文件。 |
| `is_video` | boolean | 视频类文件。 |
| `is_document` | boolean | 文档类文件。 |
| `is_text` | boolean | 文本类文件。 |
| `has_animal` | boolean | 有动物识别结果。 |
| `has_person` | boolean | 有人物/人脸识别结果。 |
| `is_rag_supported` | boolean | 可用于 RAG 的文件。 |
| `tags_any` | string/string[] | `exact_fields.tags` 至少命中一个。 |

示例：普通文本搜索。

```bash
curl -X POST 'http://127.0.0.1:8100/v1/search/multimodal' \
  -H 'Content-Type: application/json' \
  -d '{
    "query": "Red 1B Tutorial",
    "limit": 20,
    "requester_user_id": "99d816eb-2bea-4610-94cf-f546105dee8e"
  }'
```

示例：只搜索当前用户文档目录中的 PDF/PPTX。

```bash
curl -X POST 'http://127.0.0.1:8100/v1/search/multimodal' \
  -H 'Content-Type: application/json' \
  -d '{
    "query": "tutorial slides",
    "limit": 20,
    "requester_user_id": "99d816eb-2bea-4610-94cf-f546105dee8e",
    "filters": {
      "path_contains": "users/99d816eb-2bea-4610-94cf-f546105dee8e/documents",
      "ext": [".pdf", ".pptx"]
    }
  }'
```

典型响应字段：

```json
{
  "query": "tutorial slides",
  "session_id": "search-session-id",
  "hits": [
    {
      "asset_id": "file-1001",
      "file_id": "file-1001",
      "path": "/mnt/tank/users/u1/documents/a.pptx",
      "name": "a.pptx",
      "unified_score": 0.82,
      "sources": ["text-index"],
      "exact_fields": {}
    }
  ],
  "module_hits": {},
  "module_errors": {},
  "next_cursor": "..."
}
```

## Gateway: 按服务调用搜索

### POST /v1/search/by-service

通过 gateway 调用某个服务能力。适合外部系统想直接使用 `text.search` 或 `mm.search`，但仍希望由 gateway 做模块发现和转发。

请求：

```json
{
  "service": "search",
  "action": "text.search",
  "input": {
    "query": "invoice",
    "limit": 20,
    "mode": "hybrid",
    "requester_user_id": "u1",
    "exact_filters": {
      "project_id": "p-001"
    }
  }
}
```

响应：

```json
{
  "ok": true,
  "service": "search",
  "module_id": "text-index",
  "action": "text.search",
  "schema_version": "1",
  "output": {
    "hits": []
  }
}
```

`action` 可用：

- `text.search`
- `mm.search`

## Gateway: 重新入队和可见性

### POST /v1/index/replay/file/{file_id}

将指定文件重新提交给默认 pipeline。用于修复索引损坏、模型升级后补索引。

```bash
curl -X POST 'http://127.0.0.1:8100/v1/index/replay/file/file-1001'
```

可选 query：

```text
?pipeline_id=default-universal-ingest
```

### POST /v1/index/reconcile/replay

扫描索引状态，将失败文件重新提交。

```bash
curl -X POST 'http://127.0.0.1:8100/v1/index/reconcile/replay?limit=200'
```

### POST /v1/index/policy/visibility

更新索引可见性。gateway 会同步到相关索引模块。

请求：

```json
{
  "file_id": "file-1001",
  "owner_user_id": "u1",
  "is_public": false
}
```

## Text Index Module

模块直接接口：

- `GET /health`
- `GET /capabilities`
- `POST /invoke`

`/capabilities` 返回：

- `text.index.upsert`
- `text.index.delete`
- `text.search`
- `text.index.update_visibility`
- `text.diagnostics`

直接调用 envelope：

```json
{
  "action": "text.search",
  "input": {}
}
```

响应 envelope：

```json
{
  "ok": true,
  "output": {}
}
```

### text.search

全文 + 语义搜索。

请求字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `query` | string | 查询文本。为空时返回空结果。 |
| `limit` | number | 默认 20，最大 100。 |
| `offset` | number | 偏移。 |
| `mode` | string | `hybrid`、`text`、`vector`，默认 `hybrid`。 |
| `requester_user_id` | string | 可见性过滤。 |
| `exact_filters` | object | 对 `exact_fields` 做等值过滤。 |
| `intent` | string | 查询意图。 |
| `fts_only` | boolean | 只跑 SQLite FTS，不跑 Qdrant/embedding。 |
| `query_vectors` | object | 可传 `text_summary`、`text_chunk` 向量。 |

示例：精确过滤项目 ID。

```bash
curl -X POST 'http://text-index-module/invoke' \
  -H 'Content-Type: application/json' \
  -d '{
    "action": "text.search",
    "input": {
      "query": "contract",
      "limit": 20,
      "mode": "hybrid",
      "requester_user_id": "u1",
      "exact_filters": {
        "project_id": "p-001",
        "doc_type": "contract"
      }
    }
  }'
```

响应 `output` 典型字段：

| 字段 | 说明 |
| --- | --- |
| `ok` | 模块内部成功标记。 |
| `q` | 查询文本。 |
| `mode` | 实际搜索模式。 |
| `limit` / `offset` | 分页参数。 |
| `total` / `count` | 总数与本次返回数。 |
| `hits` | 命中文件列表。 |
| `fts_total` | FTS 命中数量。 |
| `vec_count` | 向量命中数量。 |
| `fused_total` | 融合后数量。 |
| `timing_ms` | 耗时信息。 |

hit 典型字段：

| 字段 | 说明 |
| --- | --- |
| `file_id` | 文件 ID。 |
| `path` | 文件路径。 |
| `name` | 文件名。 |
| `score` | 模块分数。 |
| `vector_kind` | `text_summary` 或 `text_chunk`。 |
| `from_text` | 是否来自 FTS/LIKE。 |
| `from_vector` | 是否来自向量。 |
| `image_refs` | 文本关联图片引用。 |
| `ops_meta` | 入库时的操作元数据。 |
| `exact_fields` | 入库时的精确字段。 |

### text.index.upsert

写入或更新文本索引。

常用请求字段：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `file_id` / `asset_id` | string | 是 | 文件 ID。 |
| `path` | string | 是 | 文件路径。 |
| `name` | string | 否 | 文件名。 |
| `content_text` | string | 否 | 待索引正文。 |
| `content_text_merge` | string | 否 | 补充正文。 |
| `owner_user_id` | string | 否 | 所属用户。 |
| `storage_bucket` | string | 否 | 存储 bucket。 |
| `is_public` | boolean | 否 | 是否公开。 |
| `image_refs` | array | 否 | 关联图片。 |
| `ops_meta` | object | 否 | 搜索可见的元数据。 |
| `exact_fields` | object | 否 | 可用于 `exact_filters` 的精确字段。 |

如果 `content_text` 为空，模块会保证至少把文件名、路径、扩展名写入索引；对于 `.txt`、`.md`、`.log`，还会尝试经 file-gateway 读取文本内容。

示例：

```json
{
  "action": "text.index.upsert",
  "input": {
    "file_id": "file-1001",
    "path": "/mnt/tank/users/u1/documents/a.pdf",
    "name": "a.pdf",
    "content_text": "contract body ...",
    "owner_user_id": "u1",
    "is_public": false,
    "exact_fields": {
      "project_id": "p-001",
      "doc_type": "contract",
      "tags": ["legal", "2026"]
    }
  }
}
```

### text.index.delete

删除文本索引。

```json
{
  "action": "text.index.delete",
  "input": {
    "file_id": "file-1001"
  }
}
```

### text.index.update_visibility

更新文本索引可见性。

```json
{
  "action": "text.index.update_visibility",
  "input": {
    "file_id": "file-1001",
    "owner_user_id": "u1",
    "is_public": false
  }
}
```

### text.diagnostics

返回 SQLite/Qdrant/embedding 配置与计数诊断。

```json
{
  "action": "text.diagnostics",
  "input": {}
}
```

## MM Index Module

模块直接接口：

- `GET /health`
- `GET /metrics`
- `GET /capabilities`
- `POST /invoke`

`/capabilities` 返回：

- `mm.index.upsert`
- `mm.index.delete`
- `mm.index.gc`
- `mm.search`
- `mm.cluster.rebuild`
- `mm.index.update_visibility`
- `mm.diagnostics`

### mm.search

向量搜索，按 `face`、`object`、`image_global` 三类 collection 检索。

请求字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `query_vectors` | object | 向量集合，键支持 `face`、`object`、`image_global`。 |
| `limit` | number | 默认 50，最大 200。 |
| `requester_user_id` | string | 可见性过滤。 |
| `ground_truth_asset_ids` | string[] | 可选，返回 recall 诊断用。 |

示例：

```json
{
  "action": "mm.search",
  "input": {
    "limit": 50,
    "requester_user_id": "u1",
    "query_vectors": {
      "image_global": [0.01, 0.02, 0.03]
    }
  }
}
```

响应：

```json
{
  "ok": true,
  "output": {
    "hits": [
      {
        "embedding_id": "emb-1",
        "segment_id": "seg-1",
        "asset_id": "file-1001",
        "modality": "image_global",
        "score": 0.91,
        "model_version": "..."
      }
    ],
    "recall": {}
  }
}
```

注意：`mm.search` 当前只做向量相似检索和可见性过滤，不支持 `exact_filters`。如果外部系统需要文件类型、路径、标签等过滤，应调用 gateway `/v1/search/multimodal`，由 gateway 在融合后统一过滤。

### mm.index.upsert

写入多模态向量索引。

常用请求字段：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `asset_id` / `file_id` | string | 是 | 文件 ID。 |
| `path` | string | 否 | 文件路径。 |
| `owner_user_id` | string | 否 | 所属用户。 |
| `is_public` | boolean | 否 | 是否公开。 |
| `tenant_id` | string | 否 | 租户 ID。 |
| `user_id` | string | 否 | 操作用户。 |
| `segments` | array | 是 | 分段和 embedding。 |

`segments[].embeddings[].collection` 支持：

- `face`
- `object`
- `image_global`

示例：

```json
{
  "action": "mm.index.upsert",
  "input": {
    "asset_id": "file-1001",
    "path": "/mnt/tank/users/u1/photos/a.jpg",
    "owner_user_id": "u1",
    "is_public": false,
    "segments": [
      {
        "segment_id": "seg-1",
        "modality": "image",
        "embeddings": [
          {
            "collection": "image_global",
            "embedding_id": "emb-1",
            "vector": [0.01, 0.02, 0.03],
            "model_version": "clip-v1"
          }
        ]
      }
    ]
  }
}
```

### mm.index.delete

删除多模态索引。

```json
{
  "action": "mm.index.delete",
  "input": {
    "asset_id": "file-1001"
  }
}
```

可选 `collections` 限定删除集合。

### mm.index.update_visibility

更新多模态索引可见性。

```json
{
  "action": "mm.index.update_visibility",
  "input": {
    "asset_id": "file-1001",
    "owner_user_id": "u1",
    "is_public": false
  }
}
```

### mm.index.gc

清理软删除资产。

```json
{
  "action": "mm.index.gc",
  "input": {
    "grace_seconds": 3600
  }
}
```

### mm.cluster.rebuild

重建聚类。

```json
{
  "action": "mm.cluster.rebuild",
  "input": {}
}
```

### mm.diagnostics

返回多模态索引诊断。

```json
{
  "action": "mm.diagnostics",
  "input": {}
}
```

## 可见性规则

搜索接口会按 `requester_user_id` 和 `requester_visibility_tokens` 做可见性过滤：

- 传入 `requester_user_id`：可见 `is_public=true` 或 `owner_user_id=requester_user_id` 的内容。
- 传入 `requester_visibility_tokens`：额外可见索引 payload 中 `visibility_tokens` 与请求 token 有交集的内容。共享目录搜索依赖这一点。
- 不传 `requester_user_id`：只返回公开内容，部分 text-index 语义索引也允许 `owner_user_id=""` 的历史公开数据。

文件入索引时会自动写入 `u:<owner_user_id>`、`public`（公开文件）以及路径前缀 token（如 `p:users/alice/documents/project-a`）。代表登录用户查询时，上层系统应根据该用户可读的 path ACL / share grant 生成同样格式的 `p:<path-prefix>` token，并和 `requester_user_id` 一起传给 gateway。NexusGen server 的 `/api/fs/search` 会自动完成这一步；外部系统如果直接调用 gateway，需要自己传入 `requester_visibility_tokens`，否则只能搜索公开内容和本人 owned 内容。

## 缓存与实时性

gateway 的 `/v1/search/multimodal` 有短搜索会话缓存，用于同一 `session_id` 下的翻页和重复查询。

相关环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `NAS_MM_SEARCH_SESSION_TTL_MS` | 空 | 毫秒级缓存时长。优先级高。 |
| `NAS_MM_SEARCH_SESSION_TTL_SECONDS` | 空 | 秒级缓存时长。 |

未配置时默认约 30 秒。gateway 收到上传/索引事件或 pipeline task complete 后会清理搜索缓存，所以新上传文件正常不需要重启服务即可参与搜索。

如果只改了模块内部索引数据，但没有经过 gateway 事件流，可以等待 TTL 过期，或换一个新的 `session_id` 直接测试。

## 搜索质量调优相关变量

| 变量 | 说明 |
| --- | --- |
| `NAS_MM_SEARCH_DEFAULT_SCORE_MIN` | gateway 默认最低分，未设置时不启用全局硬过滤。 |
| `NAS_MM_SEARCH_SINGLE_SOURCE_RELATIVE_FLOOR` | 单来源非强文本命中的相对分数下限。 |
| `NAS_MM_SEARCH_SINGLE_SOURCE_ABSOLUTE_FLOOR` | 单来源非强文本命中的绝对分数下限。 |
| `NAS_MM_SEARCH_TEXT_FALLBACK_FUSE_BOOST` | text-index LIKE/contains fallback 的融合加分。 |
| `NAS_MM_GATEWAY_PASS_QUERY_VECTORS_TO_TEXT_INDEX` | 为 `1` 时把 gateway 自动生成的 query vector 传给 text-index。 |

## 对接建议

- 只做应用搜索：用 `POST /v1/search/multimodal`。
- 查某文件是否已被索引：用 `GET /v1/index/files/{file_id}`。
- 按路径排查 404/索引错位：用 `GET /v1/index/files?path=...`。
- 需要业务字段精确过滤：入库时写 `exact_fields`，搜索时传 `exact_filters` 或 gateway `filters`。
- 需要重新修复单个文件索引：用 `POST /v1/index/replay/file/{file_id}`。
- 不建议外部系统直接访问 text-index/mm-index 的数据库或 Qdrant collection；通过 gateway 或模块 `/invoke` 保持 contract 稳定。
