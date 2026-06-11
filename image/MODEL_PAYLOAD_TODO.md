# Large model payload TODO

The current ISO installer copies the model payload directory into the dedicated
model partition mounted at:

```text
/opt/nas/system/nas-ai/models
```

This is enough for small validation payloads, but production model images can be
very large. Do not grow `turn-install-disk.sh` into a model transfer framework.

## Required production design

- Keep the model partition independent from `system_a` and `system_b`.
- Keep model manifests relative to `/opt/nas/system/nas-ai/models`.
- Write a model payload manifest with integer roles and integer status codes.
- Support chunked artifacts, for example:

```text
payload/models/
  manifest.json
  chunks/
    sensenova-u1.gguf.part-0000
    sensenova-u1.gguf.part-0001
```

- Verify each chunk before assembly.
- Verify the final assembled file hash.
- Write progress to `/metadata/model-install-state.json`.
- Keep model install state numeric:

```text
0 READY
1 STARTED
2 COPYING
3 VERIFYING_CHUNKS
4 ASSEMBLING
5 VERIFYING_FINAL
10 COMPLETE
100 FAILED
101 CHUNK_HASH_MISMATCH
102 FINAL_HASH_MISMATCH
103 NOT_ENOUGH_SPACE
```

## Explicit TODO

TODO: replace the simple tar copy in
`build_package/image/installer/turn-install-disk.sh` with a dedicated
`turn-install-model-payload` tool that reads `payload/models/manifest.json`,
streams chunks to `/opt/nas/system/nas-ai/models`, verifies hashes, and records
numeric progress under `/metadata/model-install-state.json`.

