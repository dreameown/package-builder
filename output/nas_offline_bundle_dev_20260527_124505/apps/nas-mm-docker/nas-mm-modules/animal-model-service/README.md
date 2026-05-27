# animal-model-service

Dedicated model container for animal detection and embedding generation.

## APIs

- `GET /health`
- `GET /capabilities`
- `POST /invoke` with action `animal.model.detect_embed`

## Notes

- Intended to isolate detector / re-id model dependencies from
  `animal-pipeline-module`.
- Current implementation supports YOLO when `ANIMAL_YOLO_MODEL` is available,
  with a deterministic fallback crop embedding path so the full pipeline
  remains runnable before a production animal re-id model is dropped in.
- Embedding is lazy and configured by the caller (`animal-pipeline-module`)
  through module config:
  - `embedding_backend=simple` keeps the low-cost histogram fallback.
  - `embedding_backend=dinov2|siglip|clip|transformers` loads the configured
    transformer model only on the first animal embedding request.
  - `embedding_model` may point to a local Hugging Face model directory or
    model id. Defaults are `facebook/dinov2-small`,
    `google/siglip-base-patch16-224`, or `openai/clip-vit-base-patch32`.
  - `embedding_local_files_only=true` prevents runtime downloads.
  - If transformer loading fails, the service falls back to `simple` unless
    `embedding_strict=true`.
