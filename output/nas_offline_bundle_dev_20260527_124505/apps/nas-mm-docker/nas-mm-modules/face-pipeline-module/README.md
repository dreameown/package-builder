# face-pipeline-module

Face incremental pipeline module for `nas-mm-gateway`.

## APIs

- `GET /health`
- `GET /capabilities`
- `POST /invoke` with actions:
  - `face.pipeline.incremental`
  - `face.profiles.list`
  - `face.profiles.get`
  - `face.profiles.timeline`
  - `face.profiles.delete`
  - `face.profiles.rebuild`
  - `face.profiles.rename`
  - `face.profiles.merge`
  - `face.observations.delete`
  - `face.observations.remove_from_cluster`
  - `face.observations.move_to_profile`

## Notes

- Detection and embedding are delegated to `face-model-service` (InsightFace runtime).
- This module maintains profile/cluster state and applies human-in-the-loop updates:
  - manual rename (`face.profiles.rename`)
  - merge two profiles (`face.profiles.merge`)
  - remove one observation from cluster (`face.observations.remove_from_cluster`)
