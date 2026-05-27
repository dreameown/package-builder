# thumbnail-module

Image thumbnail module for `nas-mm-gateway`.

## APIs

- `GET /health`
- `GET /capabilities`
- `POST /invoke` with action `image.thumbnail`

## Invoke Input

- `path` (required): source image path on local node
- `max_width` (optional)
- `max_height` (optional)

