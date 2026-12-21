# ADR 0002: SQLite + FTS5 as an optional MemoryStore backend

- **Status:** Accepted for implementation
- **Date:** 2026-12-21
- **Issue:** [#2 — SQLite + FTS5 storage with bidirectional Markdown migration](https://github.com/mariuszmarzec/opencode-shared-memory/issues/2)

## Context

The original persistence boundary exposes filesystem operations (`ensureDirectory`, `read`, `write`, `list`, `remove`). The memory service, conflict lifecycle and context renderer consequently depend on Markdown paths and parsing. This interface cannot represent relational queries or SQL transactions without pretending that a database is a filesystem.

Memory records are structured data with stable IDs, project/scope, status, visibility, tags, timestamps, expiry, extensible metadata and decision relations. Markdown also exists as a human-readable backup/interchange format and must remain compatible.

The package currently supports Node >=20 with Node 20 and 22 in CI. Node's built-in `node:sqlite` is unavailable on Node 20, so it cannot be the shared driver without changing the project's runtime support.

## Decisions

### Semantic persistence boundary

Introduce `MemoryStore` as a domain-oriented interface for record and conflict CRUD/listing, expiry, transaction changes, initialization, health checks and close lifecycle.

- `MarkdownMemoryStore` adapts existing filesystem storage and existing Markdown record files. It remains a supported first-class backend.
- `SqliteMemoryStore` stores canonical records and conflicts in relational tables and does not emulate paths or directory listing.
- `MemoryService`, conflict resolution and context rendering use records from the store. Generated Markdown `INDEX.md` files remain derived context projections.

### SQLite Node binding

Pin `better-sqlite3@12.9.0` exactly.

The pinned release line is selected to retain Node 20 and 22 support. The current major release line requires a newer Node version, and Node's built-in SQLite module is not present in Node 20. The pinned package metadata declares Node `20.x || 22.x || 23.x || 24.x || 25.x`, so it preserves the repository's Node 20 minimum and Node 20/22 test matrix. It is MIT-licensed and has two runtime dependencies (`bindings` and `prebuild-install`). Its install script first obtains a platform prebuild and falls back to `node-gyp rebuild`; a fallback build therefore needs the platform's native compiler toolchain. This native package is larger than a pure JavaScript adapter, but keeps SQLite embedded in the plugin with no database daemon or remote service. A platform-specific unpacked-size figure is not used as a decision criterion.

The binding exposes a synchronous API with prepared statements, transactions and explicit close semantics. This is appropriate for the plugin's short local CRUD/search transactions; large data movement remains in the standalone CLI and isn't performed in the session event loop. Independent-process tests exercise concurrent startup and writes with WAL and busy-lock retry. The native build is installed selectively in CI after `npm ci --ignore-scripts`; CI tests Node 20 and 22 on Ubuntu, macOS and Windows. The upstream project continues publishing newer major releases, but the newer v13 line raises the Node minimum to 22; upgrading from the pinned v12 line must therefore be an explicit runtime-compatibility decision, not an automatic dependency refresh.

At initialization the adapter runs `SELECT sqlite_version()` and performs an actual FTS5 virtual-table create, insert and MATCH query. SQLite mode fails with an actionable diagnostic if the runtime lacks FTS5; it does not fall back to `LIKE`.

References:
- [Node.js SQLite API](https://nodejs.org/api/sqlite.html)
- [better-sqlite3](https://github.com/WiseLibs/better-sqlite3)
- [SQLite FTS5](https://www.sqlite.org/fts5.html)

### Canonical schema and FTS5

SQLite stores canonical rows in `records` and `conflicts`, with a version table for schema migrations. Record columns include stable ID, project key/name, scope, type, status, title/body, visibility, tags, subject key, metadata, record payload, canonical hash, created/updated/expiry timestamps and schema/record versions.

Indexes cover project/scope, status, type and expiry. Conflict rows retain accepted/proposed decision IDs and subject keys for relation preservation.

`records_fts` is an external-content FTS5 projection over title, body, tags and subject key. Insert/update/delete triggers update FTS in the same SQLite transaction as canonical records. BM25 ranking uses deterministic tie-breaks. Rebuild and integrity-check operations repair/verify the projection from canonical rows.

The database uses WAL, foreign-key enforcement, a configured busy timeout and `synchronous=FULL`. SQLite transactions cover multi-record conflict resolution. Canonical data never lives only in FTS.

FTS5 is lexical retrieval; it does not provide semantic or vector search and does not infer synonyms.

### Provider and search configuration

`storage.provider` selects `markdown` or `sqlite`. The legacy `filesystem` value maps to Markdown. `search.provider` remains a separate setting: Markdown uses `markdown`, SQLite uses `fts5`. Selecting SQLite with the default search value normalizes to FTS5; mismatched explicit combinations fail validation.

Existing installations remain in Markdown mode until the user applies an explicit switch. No live storage is migrated on plugin initialization or development.

### Markdown interchange and canonical hashes

Markdown metadata is versioned and supports old schema-v1 records. Canonical serialization and SHA-256 hashes are storage-independent and include the fields that affect record meaning, including relation/approval metadata.

Migration ignores generated `INDEX.md` projections, preserves conflict documents separately, and rebuilds destination indexes. A Markdown → SQLite → Markdown round trip must reproduce each logical record hash.

### Switching, locking and rollback

The `opencode-shared-memory storage` CLI provides status, dry-run, apply and rollback. It resolves a unique plugin registration/configuration or requires `--config` to remove ambiguity.

Apply acquires the shared storage-write lock used by plugin writers, snapshots the source/config, migrates to a staging target, verifies IDs/counts/hashes/health, rebuilds projections, atomically activates the target and updates only this plugin's provider/path settings. Existing divergent targets are never overwritten. Identical partial staging data can be resumed safely.

A storage-mode marker records both the provider and canonical store path. A process that remains open across activation refuses operations if either value differs, including when a later SQLite activation uses a different database file. Legacy provider-only markers are upgraded on initialization. Restart/reload is still required for new sessions. The prior store and backups remain available. Rollback is a fresh migration in the opposite direction so writes made after switching are not discarded.

No implicit dual-write is implemented. Exactly one provider is canonical and writable.

## Consequences

- Existing Markdown installations remain compatible and are never silently migrated.
- Users can repeatedly switch between Markdown and SQLite without losing current records or relations.
- SQLite adds a native Node dependency, but preserves the current Node 20/22 matrix with a pinned binding and explicit install/test steps.
- FTS5 improves lexical full-text ranking but is not semantic retrieval.
- Generated Markdown indexes are rebuildable projections, not the canonical record store in SQLite mode.
