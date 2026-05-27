# memory-index-module

`memory-index-module` is the graph-memory overlay for NAS multimodal indexing.

It keeps a compact semantic map over files, images, documents, and chat-derived
records without storing full raw content. The module is intentionally conservative:
large blobs stay in object storage / file-gateway, full chunks stay in text/mm
indexes, and this module stores only artifact metadata, short episodes, claims,
topics, processing decisions, and delete tombstones.

## Actions

- `memory.index.upsert`: record or refresh an artifact episode.
- `memory.index.delete`: logical purge for trash/delete events; creates a tombstone.
- `memory.index.gc`: physically removes tombstoned rows after the grace window.
- `memory.chat.upsert`: records a chat memory episode using the same policy gate.
- `memory.chat.summarize`: summarizes recent chat messages through the local
  OpenAI-compatible AI gateway, then stores useful summaries, facts, and topics.
- `memory.index.attach_index`: links an artifact to text/mm index outputs.
- `memory.search`: independent graph-memory recall over summaries, topics, facts,
  and index links.
- `memory.overview`: returns topic/artifact/fact overview for UI and API layers.
- `memory.diagnostics`: basic counts and config visibility.

## Configuration

Configuration is file-first and module-config hydrated. The local config file names
the config module, usually `nas_mm_memory_index`. Runtime values are then fetched
through `nas-mm-gateway` / `nas-config`; no environment variables are required.

The default backend is `sqlite`. `graphiti_base_url` is reserved for a later
Graphiti/Zep adapter while keeping the local policy, tombstone, and overview
tables stable.

`llm_chat_url` is intentionally empty in module defaults. At runtime
`nas-mm-gateway` injects it from nasallinone `NAS_AI_GATEWAY_URL`, appending
`/chat/completions`, so the AI service path is owned by the root config instead
of being hard-coded in this module.

## API usage

The module is normally called through its Unix socket:

```bash
curl -sS --unix-socket /run/nas/mm/memory-index.sock \
  http://localhost/invoke \
  -H 'Content-Type: application/json' \
  -d '{"action":"memory.diagnostics","input":{}}'
```

`listen_unix_socket` must resolve to the host-mounted NAS run directory. In the
Docker stack this should be `/run/nas/mm/memory-index.sock`; if a relative value
such as `mm/memory-index.sock` is used, make sure it resolves under
`/run/nas`, otherwise `nexusgen-server` cannot reach the module from the host.

### Write chat memory

```json
{
  "action": "memory.chat.upsert",
  "input": {
    "artifact_id": "chat-session-001",
    "conversation_id": "session-001",
    "owner_user_id": "<user_id>",
    "visibility": "private",
    "title": "Preference memory",
    "text": "用户偏好使用中文沟通，并关注视频播放、Face 和 Zep 记忆集成。",
    "summary": "用户偏好中文，关注视频播放、Face 和记忆集成。",
    "topics": ["Zep", "memory", "Face"],
    "facts": [
      {
        "subject": "user",
        "predicate": "prefers_language",
        "object": "中文",
        "fact_text": "用户偏好使用中文沟通",
        "confidence": 0.93
      }
    ]
  }
}
```

Success returns `processed: true`, `artifact_id`, `episode_id`, normalized
`topics`, and the active backend (`sqlite` today; Graphiti/Zep adapter later).

### Search memory

```json
{
  "action": "memory.search",
  "input": {
    "owner_user_id": "<user_id>",
    "query": "中文",
    "limit": 5,
    "offset": 0
  }
}
```

The search layer recalls over summaries, topics, facts, and index-link metadata.
It is substring based in SQLite mode, so short terms such as `中文`, `Face`, or a
single topic are better smoke-test queries than a long multi-token sentence.

### Persistence checks

The SQLite database is stored at `/var/lib/nas/memory-index/memory-index.db`.
For a low-level verification:

```bash
sqlite3 /var/lib/nas/memory-index/memory-index.db \
  "select artifact_id, source_type, title, summary from artifacts limit 5;"
```
