## doc-ocr-module

Document parsing + image OCR module for `nas-mm-gateway`.

### Goals

- Use **MinerU / Docling / PaddleOCR** to extract as much content as possible (including tables/charts as OCR blocks).
- Persist **rich outputs** to artifact files (JSON/markdown/blocks) so downstream LLM can analyze them.
- Emit a bounded `index_text` that is safe for FTS/embedding (doesn't get dominated by huge tables/raw dumps).
- For **Excel**, prefer structured extraction (cell grid / formulas / merged ranges / embedded image anchors) for maximum accuracy.

### File access (logical path + file-gateway)

Ingest 侧应传 **`file.path` 形式的逻辑路径**（如 `documents/a.pdf`），并带 **`owner_user_id`**（与 file-gateway `X-NAS-User-Id` 一致）。  
若 `path` 为逻辑路径，doc-ocr 会通过 **`GET /v1/files/download`** 从 file-gateway 拉取字节，落到 **`DOC_OCR_ARTIFACT_ROOT/fg_download/...`** 再解析，**不要求** doc-ocr 容器挂载用户数据盘。

环境变量（与 text-index 对齐即可）：

- **`FILE_GATEWAY_SOCKET`**：Unix socket 绝对路径（优先）
- **`FILE_GATEWAY_BASE_URL`**：仅 HTTP 时使用（可选）
- **`FILE_GATEWAY_TIMEOUT_MS`**：默认 `120000`
- 可选 **`storage_bucket`** 放在 invoke `input` 里，对应 header `X-NAS-Storage-Bucket`

仍支持 **`path` 为宿主机绝对路径** 且落在 **`DOC_OCR_ALLOWED_PATH_PREFIXES`** 下的直连读取（如内嵌图导出路径）。

### APIs

- `GET /health`
- `GET /capabilities`
- `POST /invoke` actions:
  - `dococr.extract` (auto detect: document/text/image)
  - `dococr.raw_extract`（结构化原始输出）

