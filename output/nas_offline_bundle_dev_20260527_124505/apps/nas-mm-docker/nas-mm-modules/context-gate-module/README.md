# context-gate-module

LLM-backed context extraction module for `nas-mm-gateway`.

## APIs

- `GET /health`
- `GET /capabilities`
- `POST /invoke` with action `context.extract.full`

## Config

Copy `configs/config.example.json` to `configs/config.json` and edit values.

No environment variable is required.

## Vision mode

- `llm_vision_enabled`: when true, image files are sent to LLM as base64 `image_url`.
- `llm_vision_max_image_mb`: max image payload size sent to LLM.
- `llm_vision_max_edge`: resize longest edge before upload (default 1024).
- `llm_vision_jpeg_quality`: JPEG quality for compressed upload (default 75).

`context.extract.full` now also returns `main_info`:

- `primary_subject`
- `scene`
- `objects`
- `summary`

