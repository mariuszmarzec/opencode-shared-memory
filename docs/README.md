# OpenCode Shared Memory documentation

This repository provides a global OpenCode V2 plugin that shares concise,
curated project knowledge across independent sessions and workspaces.

## Canonical documentation

- [Root README](../README.md) — purpose, MVP behavior, installation and retention overview.
- [Architecture](architecture.md) — plugin components and data flow.
- [Configuration](configuration.md) — supported configuration options and setup.
- [Package manifest](../package.json) — package scripts and dependency declarations.
- [Tests](../test/) — automated behavior coverage.
- [Source](../src/) — plugin implementation.

## Design constraints

- Markdown files are the canonical source of truth for stored memories.
- File-based lexical search is the default; do not assume embeddings or a vector database.
- Retention differs by record category. Accepted decisions and durable constraints
  are intended to remain permanent according to the current project contract.
- Manul sessions are read-only by default and do not publish memory unless the
  supported configuration explicitly changes that boundary.

## Change-sensitive documentation

Update `configuration.md` when a setting, default, retention value, or provider
requirement changes. Update `architecture.md` when storage, extraction,
search, plugin lifecycle, or publishing boundaries change. Update the root
README for installation or user-facing behavior changes. Never include real
session text, private memories, API keys, or personal data in fixtures/examples.
