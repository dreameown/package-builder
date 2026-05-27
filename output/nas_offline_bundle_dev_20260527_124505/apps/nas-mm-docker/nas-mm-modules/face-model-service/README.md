# face-model-service

InsightFace-based model service for face detection and embedding.

## APIs

- `GET /health`
- `GET /capabilities`
- `POST /invoke` with action `face.model.detect_embed`

## Image strategy

- `Dockerfile.base` installs heavy immutable dependencies once (InsightFace + onnxruntime).
- `Dockerfile` only ships business code, so daily rebuilds stay fast.

## InsightFace model files

Runtime must not depend on downloading from GitHub. The service reads models from:

- `INSIGHTFACE_ROOT` (default in docker compose: `/models/insightface`)
- `FACE_MODEL_NAME` (default: `buffalo_l`)

For `buffalo_l`, pre-seed the host directory mounted to `/models/insightface`:

```text
<NAS_AI_MODEL_ROOT_HOST>/private/face-main/insightface/models/buffalo_l/
```

That directory should contain the extracted InsightFace model files from `buffalo_l.zip`.
`GET /health` reports `model.model_dir_exists` and `model.last_error` for quick diagnosis.

With default deployment values this resolves to:

```text
/opt/nas/system/nas-ai/models/private/face-main/insightface/models/buffalo_l/
```

Deleting Docker images does not delete this model directory. Deleting the container
also keeps it, because it is bind-mounted from the host. Only files downloaded into
the container's internal `/root/.insightface` layer are disposable.
