# mm-index Qdrant Updates

Place versioned mm-index Qdrant update scripts here.

This module owns the multimodal vector collections declared in `../update-contract.json`: `mmidx_face`, `mmidx_object`, and `mmidx_image_global`.

Rules:

- Name scripts like `0001-description.sh`.
- Keep each script idempotent.
- Only touch this module's Qdrant collections.
- Use this directory for collection options, vector dimensions, quantization, HNSW/optimizer settings, payload indexes, payload rewrites, collection rename/copy, and filter-field changes.
- Refresh `../init-qdrant.sh` whenever clean vector-store initialization changes.
