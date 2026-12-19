# Architecture

## Boundaries

```text
OpenCode V2 plugin
├── lifecycle
│   ├── session.created event -> in-memory session metadata
│   ├── context hook -> inject bounded indexes and retain recent message context in memory
│   ├── session.text.ended -> collect assistant text transiently
│   └── execution terminal event -> enqueue extraction for a bounded recent window
├── extraction
│   ├── MemoryExtractor
│   ├── prompt/schema parser
│   ├── accepted-decision evidence guard
├── providers
│   ├── LLM: MemoryLLMProvider -> OpenCodeLLMProvider
│   ├── storage: StorageProvider -> FilesystemStorage
│   └── search: SearchProvider -> MarkdownSearchProvider
├── context
│   ├── global INDEX.md
│   └── project INDEX.md
└── retention
    └── remove only records with an elapsed expires_at
```

## Deliberate invariants

1. Markdown records are canonical. Generated indexes are disposable projections.
2. No full transcript is written to shared memory.
3. Source session IDs are never serialized to the storage layer.
4. A private session can read shared knowledge but cannot publish its own context.
5. A private parent propagates private-write status to its child sessions.
6. `accepted` decisions are never automatically downgraded by a `proposed` extraction.
7. Temporary record types have `expires_at`; accepted decisions and conventions do not.
8. The search provider never owns the canonical record data.
9. LLM/provider errors do not block normal coding sessions; they are logged and capture is skipped.
10. Tool and reasoning messages are not passed to extraction; only user and assistant text parts are considered.

## Provider contracts

### LLN

`MemoryLLMProvider.generate(prompt, options) -> string`

MVP adapter: `OpenCodeLLMProvider`, using `ctx.experimental.generate.text` with a configured provider/model. It does not create a session or change the source transcript.

### Storage

`StorageProvider`: `ensure`, `ensureDirectory`, `read`, `write`, `list`, `remove`.

MVP adapter: `FilesystemStorage`, atomic writes, path traversal protection, restrictive file mode.

### Search

`SearchProvider`: `initialize(storage)`, `search`, `index`, `remove`.

MVP adapter: `MarkdownSearchProvider`, lexical scoring with no database. Future vector adapters can rebuild from canonical Markdown at startup, receive record upserts, and remove expired IDs. Their index is a disposable cache; it must never become the only copy of knowledge. The `EmbeddingProvider` interface is separate and optional.

## Privacy model

Capture exclusion is intentionally different from read access. `excludeAgents`, directory globs, project keys, and marker files prevent writing. They do not prevent index injection or read-only memory tools. This lets Manul retrieve developer decisions without publishing its own activity into the shared store.

## Session lifecycle

- `session.created` caches project location, agent, and parent ID in memory only.
- `session.hook("context")` injects the current index and a small set of lexical matches for the latest user prompt before model dispatch.
- `session.execution.succeeded`, `session.execution.failed`, and `session.execution.interrupted` are completion signals. Do not use `session.idle` as the sole trigger.
- At execution start, transient assistant-text buffers reset. `session.text.ended` collects assistant text fragments in memory only. At completion, `ctx.session.context({ sessionID })` provides persisted conversation history. Because some OpenCode builds can omit the just-finished assistant response at the execution-complete boundary, the plugin always merges that snapshot with the latest context-hook messages and full-value `session.text.ended` events, de-duplicating identical messages before applying the 24-message bound. The extractor treats messages before the latest user message as reference-only context and extracts new knowledge solely from the latest user turn and its assistant response. This supports short approvals such as “go ahead” without repeatedly re-saving earlier decisions. The window is never persisted.
- `ctx.session.get({ sessionID })` hydrates the actual session's agent, parent session and workspace location. `ctx.location` is only the plugin instance's loading location and is not assumed to describe every observed session.
- The parser downgrades a decision to `proposed` unless a quoted user approval phrase appears in a user message and is tied to that decision by its wording or the immediately preceding assistant proposal.
- The storage service persists structured records and regenerates indexes.

The use of `ctx.session.context` and event subscriptions must be regression-tested against supported OpenCode V2 versions. If the SDK changes, adapt only the lifecycle/LLM boundary.
