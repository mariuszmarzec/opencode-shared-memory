# OpenCode Shared Memory documentation

This repository provides a global OpenCode V2 plugin that shares concise,
curated project knowledge across independent sessions and workspaces.

## Canonical documentation

- [Root README](../README.md) — purpose, installation and user-facing behavior.
- [Architecture](architecture.md) — record lifecycle, conflict resolution, capture guarantees and privacy.
- [Configuration](configuration.md) — supported options and per-installation privacy settings.
- [ADR 0001](adr/0001-decision-conflict-lifecycle.md) — decision conflict lifecycle.\n- [ADR 0002](adr/0002-sqlite-memory-store.md) — SQLite + FTS5 storage.\n- [ADR 0003](adr/0003-automatic-capture-and-cross-project-retrieval.md) — bounded multi-turn capture and privacy-aware cross-project retrieval.
- [Tests](../test/) — automated behavior coverage.
- [Real OpenCode CLI E2E](real-opencode-e2e.md) — isolated multi-process runtime verification.

## Design constraints

- Exactly one MemoryStore backend is canonical and writable: Markdown or SQLite. SQLite conflicts/records are stored in canonical tables; Markdown conflicts use versioned JSON beside project/global records.
- Extraction creates proposals only. Acceptance and superseding require explicit user resolution.
- Open conflicts are visible in search results and bounded context warnings.
- Retention applies by category, but accepted and superseded decisions remain permanent.
- FTS5/search indexes and generated Markdown indexes are disposable projections; canonical SQLite records are ordinary rows.
- Graceful shutdown drains queued captures, but the in-memory queue is not crash-durable.
- Manul sessions are read-only by default and do not publish memory unless the
  supported per-installation configuration explicitly changes that boundary.

## Change-sensitive documentation

Update `configuration.md` when a setting, default, retention value, or provider
requirement changes. Update `architecture.md` when storage, extraction,
search, conflict handling, plugin lifecycle, or publishing boundaries change.
Never include real session text, private memories, API keys, or personal data in fixtures/examples.
