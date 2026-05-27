# AI / 多模态模块对接接口说明

本文面向需要与 NAS 多模态网关及后台 AI 能力集成的第三方系统，说明 **HTTP 路径、请求体约定、典型调用方式**。部署侧监听地址（TCP 端口或 Unix Socket）、超时与鉴权由运维配置决定；下文用占位符表示。

---

## 1. 对接路径选择

| 方式 | 适用场景 | 说明 |
|------|-----------|------|
| **A. 经 `nas-mm-gateway`（推荐）** | 检索、流水线、统一编排 | 使用 `/v1/search/*`、`/v1/pipelines/*`、`/events` 等；网关负责路由到各模块。 |
| **B. 直连模块 HTTP** | 仅文档 OCR、仅需 `/invoke` | 例如 `doc-ocr-module` 暴露 TCP（默认 `19122`），需与网关 **`DOC_OCR_ALLOWED_PATH_PREFIXES`** 一致的可读路径策略。 |
| **C. Unix Socket 模块** | 与网关同机、需低延迟 | 如 `context-gate-module`、`memory-index-module`、`face-pipeline-module`；一般由网关或 NexusGen server 调用，外部系统通常 **不直接连**。 |

**内容类型**：除非另有说明，请求/响应均为 **`Content-Type: application/json; charset=utf-8`**。

---

## 2. 模块通用调用约定（`/invoke`）

所有支持同步调用的模块（HTTP 或 Unix 抽象为 `http://unix`）均实现：

- **`POST /invoke`** — 同步执行  
- **`POST /enqueue`** — 可选，异步入队（若模块实现）  
- **`GET /health`** 或 **`GET /healthz`** — 存活探测（名称因模块略有差异）  
- **`GET /capabilities`** — 返回支持的 `action` 列表（推荐集成前先拉取）

### 2.1 请求体

```json
{
  "action": "<模块定义的 action 字符串>",
  "input": { }
}
```

流水线调度时，网关还会在 `input` 中注入 `run_id`、`node_id`、`pipeline_id` 以及节点映射后的业务字段（如 `file.path`）；**直连调用**时只需传业务模块文档里要求的字段。

### 2.2 响应体（模块侧）

```json
{
  "ok": true,
  "output": { },
  "error": "",
  "partial": false,
  "task_id": ""
}
```

- 成功时 **`ok` 为 `true`**，主要结果在 **`output`**。  
- 失败时 **`ok` 为 `false`**，`error` 为可读原因；HTTP 状态码可能仍为 200（以模块实现为准），集成方应以 **`ok`** 为准。

网关 Go 侧类型见：`nas-mm-gateway/internal/modules/client.go` 中的 `InvokeRequest` / `InvokeResponse`。

---

## 3. 网关 HTTP API（聚合检索与编排）

默认可由 **`project.default.json`** 配置监听，例如 Unix Socket：`/run/nas/mm/gateway.sock`（相对 `NAS_RUN_DIR`）。以下路径相对于网关 Base URL。

### 3.1 健康与配置

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/healthz` | 网关存活 |
| GET | `/v1/config/info` | 运行时信息 |
| GET | `/v1/config/modules/{module}` | 合并后的模块配置（如 `nas_mm_text_index`） |

### 3.2 模块注册表（运维/调试）

| 方法 | 路径 |
|------|------|
| GET | `/v1/modules` |
| GET | `/v1/modules/{id}` |
| POST | `/v1/modules` |
| DELETE | `/v1/modules/{id}` |
| POST | `/v1/modules/{id}/activate` |
| POST | `/v1/modules/{id}/deactivate` |
| POST | `/v1/modules/{id}/refresh` |
| POST | `/v1/modules/{id}/warmup` | Body: `action`、`input`，可选 `activate_after` |

### 3.3 服务发现（按 service 名查找可调 action）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/v1/services` | 返回按 `service` 分组的 `{ module_id, kind, action, ... }` |
| POST | `/v1/search/by-service` | Body 见下 |

**`POST /v1/search/by-service` 请求示例：**

```json
{
  "service": "search",
  "action": "",
  "input": {
    "query": "关键词",
    "limit": 20,
    "offset": 0
  }
}
```

- `service` 必填；`action` 可空，由网关 **`ResolveServiceAction`** 解析到具体模块（如 `mm.search` / `text.search`）。  
- 成功响应：`ok`、`module_id`、`action`、`schema_version`、`output`（即目标模块返回的 `output`）。

### 3.4 多模态检索（含向量扩展与融合）

| 方法 | 路径 |
|------|------|
| POST | `/v1/search/multimodal` |

**请求体（节选，完整字段以服务端为准）：**

```json
{
  "query": "用户文本查询",
  "limit": 20,
  "offset": 0,
  "session_id": "",
  "cursor": "",
  "query_vectors": {
    "object": [0.01, 0.02],
    "image_global": [],
    "face": [],
    "text_summary": [],
    "text_chunk": []
  },
  "include_explanation": false,
  "skip_auto_vectorize": false,
  "embedding_base_url": "",
  "embedding_model": "",
  "embedding_api_key": "",
  "module_ids": [],
  "requester_user_id": "",
  "requester_visibility_tokens": [],
  "intent": "",
  "filters": {},
  "file_types": []
}
```

**说明要点：**

- `requester_user_id` 用于公开内容和 requester owned 内容过滤。
- `requester_visibility_tokens` 用于共享/ACL 授权内容过滤；直接调用 gateway 时，调用方需要把当前用户可读 path ACL / share grant 转为 `p:<path-prefix>` token 后传入。NexusGen server 的 `/api/fs/search` 会自动解析并透传。

- 若未传 `query_vectors` 且未 `skip_auto_vectorize`，网关可能使用配置的 **Embedding HTTP API** 将 `query` 自动向量化并填入多路向量键。  
- `embedding_*` 可在请求中覆盖网关默认（默认来自合并配置中的 `embeddings_base_url` / `embeddings_model` / `ai_gateway_api_key` 等）。  
- 响应包含多模态候选、融合结果及可选解释字段（见网关实现 `handleMultimodalSearch`）。

### 3.5 流水线与入库事件

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/v1/pipelines` | 流水线 ID 列表 |
| GET | `/v1/pipelines/runs` | 运行列表（查询参数以实现为准） |
| GET | `/v1/pipelines/runs/{run_id}` | 单次运行 DAG 状态 |
| POST | `/v1/pipelines/runs` | 提交运行 |
| GET | `/v1/index/files` | 按路径等查询索引状态 |
| POST | `/events` | 文件变更 / 入库事件入口 |

**创建运行示例：**

```json
{
  "pipeline_id": "default-universal-ingest",
  "input": {
    "file": {
      "id": "f-1001",
      "path": "/mnt/data/users/a/doc.pdf"
    },
    "event": {
      "op": "upsert",
      "ts": "2026-04-24T01:20:00Z"
    }
  }
}
```

**规范化事件（`/events`）** 形状可参考同目录下的 [`external-api.md`](./external-api.md)。

### 3.6 人脸 / 宠物等业务 REST

网关还挂载 **`/v1/faces/*`**、`/v1/animals/*`** 等资源型接口，用于档案、时间线、重建索引等；方法与路径以当前仓库 `internal/httpapi/handlers.go` 注册为准。

NexusGen App 当前使用的 Face REST 在 `nexusgen-server` 下：

| 方法 | 路径 |
|------|------|
| GET | `/api/photos/faces/profiles?limit=50&offset=0` |
| GET | `/api/photos/faces/profiles/{face_id}` |
| GET | `/api/photos/faces/profiles/{face_id}/timeline?limit=50&offset=0` |
| POST | `/api/photos/faces/sample` |
| POST | `/api/photos/faces/rebuild` |
| PATCH | `/api/photos/faces/profiles/{face_id}` |
| POST | `/api/photos/faces/merge` |

更多字段与模块直连示例见 [`face-module-api.md`](./face-module-api.md)。

### 3.7 播放控制（Flutter / edge-proxy）

Flutter 本地模式通过 edge-proxy 按 `x-nas-service` 选择模块：

```bash
curl -sS -X POST "http://<nas>/api/invoke" \
  -H 'Content-Type: application/json' \
  -H 'x-nas-service: playback-control' \
  -H 'Authorization: Bearer <jwt>' \
  -d '{"action":"video.playback.prepare","input":{"path":"users/<user_id>/documents/movie.mp4","client":{"kind":"native","supports_hls":true,"containers":["mp4","mpegts"],"video_codecs":["h264","hevc"],"audio_codecs":["aac","mp3"],"max_height":2160}}}'
```

前端不传 `owner_user_id`。edge-proxy / NexusGen server 验证 JWT 后注入
`X-NAS-User-Id` / `X-NAS-Storage-Bucket`，播放模块只把它们作为内部
file-gateway scope 使用；当 scope 来自 header 时，返回给播放器的 URL 不包含
user/bucket query 参数。

成功响应中 `output.stream_url` / `output.sources[].url` 应指向可由客户端访问
的 `http://<nas>/direct?...`、`/remux?...`、`/hls/master.m3u8?...` 或
`/stream?...`。用 `curl -r 0-4095 "<stream_url>"` 可验证 direct-play 是否返回
`206 video/mp4`。

### 3.8 Zep / graph memory

当前 `memory-index-module` 以 SQLite 后端提供 Zep/graph-memory 兼容语义层；
后续 Graphiti/Zep adapter 会复用相同 action contract。模块必须监听在宿主可见
的 `/run/nas/mm/memory-index.sock`，否则 `nexusgen-server` 的
`graphMemoryClient` 无法访问。

写入记忆：

```bash
curl -sS --unix-socket /run/nas/mm/memory-index.sock \
  http://localhost/invoke \
  -H 'Content-Type: application/json' \
  -d '{"action":"memory.chat.upsert","input":{"artifact_id":"chat-session-001","conversation_id":"session-001","owner_user_id":"<user_id>","visibility":"private","title":"Preference memory","text":"用户偏好使用中文沟通，并关注视频播放、Face 和 Zep 记忆集成。","summary":"用户偏好中文，关注视频播放、Face 和记忆集成。","topics":["Zep","memory","Face"],"facts":[{"subject":"user","predicate":"prefers_language","object":"中文","fact_text":"用户偏好使用中文沟通","confidence":0.93}]}}'
```

检索记忆：

```bash
curl -sS --unix-socket /run/nas/mm/memory-index.sock \
  http://localhost/invoke \
  -H 'Content-Type: application/json' \
  -d '{"action":"memory.search","input":{"owner_user_id":"<user_id>","query":"中文","limit":5,"offset":0}}'
```

SQLite 模式检索是 summaries/topics/facts/index-links 上的 substring recall；
集成冒烟测试优先使用短关键词。

---

## 4. 文档 OCR 模块（`doc-ocr-module`）

适用于：**直连** 或与流水线中的 **`dococr.extract` / `dococr.raw_extract`** 对应。

- **Base URL**：部署配置（示例 `http://127.0.0.1:19122`）。  
- **路径**：`POST /invoke`（与第 2 节相同外壳）。

**Actions：**

| action | 说明 |
|--------|------|
| `dococr.extract` | 抽取并走网关用的后处理结果（含 `index_text` 等聚合字段，具体见模块返回） |
| `dococr.raw_extract` | 原始抽取：`text`、`markdown`、`spreadsheet`、`image_refs`、`artifacts`、`meta` 等 |

**输入（常见字段）：**

```json
{
  "action": "dococr.raw_extract",
  "input": {
    "path": "/绝对路径/文件.pdf",
    "file_id": "可选，稳定业务 ID",
    "engine": "auto"
  }
}
```

- **`path` 必须为宿主机/容器内可读绝对路径**，且落在环境变量 **`DOC_OCR_ALLOWED_PATH_PREFIXES`** 允许的前缀下（逗号分隔）。  

**侧车探测：**

- `GET /health`  
- `GET /capabilities` → 返回 `dococr.extract`、`dococr.raw_extract` 等  

---

## 5. 文档后处理模块（`doc-postprocess-module`）

- **默认端口**：`19126`（`DOC_POSTPROCESS_BIND`）。  
- **`POST /invoke`**，`action`：**`doc.postprocess`**  
- 输入一般为上游 doc-ocr 的产出结构（`text`、`markdown`、`path`、`image_refs`、`meta`、`artifacts` 等），输出含 **`index_text`**。  

（嵌图 OCR 回填若开启，模块可能对 `doc-ocr-module` 再发 HTTP，部署时需保证 **postprocess 能访问 doc-ocr 的 base_url**。）

---

## 6. 上下文理解模块（`context-gate-module`）

- 通常为 **Unix Socket**，不对外网暴露。  
- Action：**`context.extract.full`**（见模块 `/capabilities`）。  
- 第三方若需同类能力，建议通过 **网关流水线** 触发，或由运维提供侧车代理，而不是直连 Socket。

---

## 7. Unix Socket 调用示例（网关）

若网关仅监听 Unix Socket（例如 `/run/nas/mm/gateway.sock`）：

```bash
curl -sS --unix-socket "/run/nas/mm/gateway.sock" \
  -H 'Content-Type: application/json' \
  -d '{"query":"测试","limit":10}' \
  "http://localhost/v1/search/multimodal"
```

---

## 8. 版本与兼容

- 模块可上报 **`schema_version`**（见模块注册信息），网关转发检索结果时也会带上。  
- 新增字段一般为 **加法兼容**；对接方应忽略未知字段。  

---

## 9. 相关文档

- [`external-api.md`](./external-api.md) — 网关外部 API 索引  
- [`app-html-gateway-api.md`](./app-html-gateway-api.md) — App/HTML 相关接口（若启用）  
- 仓库根目录 `nas-mm-gateway/README.md` — 运行与调试示例命令  

---

## 10. 联系方式（填写）

| 项目 | 内容 |
|------|------|
| 对接技术支持 |  |
| 测试环境 Base URL / Socket |  |
| Embedding 服务条款 |  |
