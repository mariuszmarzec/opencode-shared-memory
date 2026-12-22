# ADR 0003: Bounded multi-turn capture and privacy-aware cross-project retrieval

- **Status:** Accepted for implementation
- **Date:** 2026-12-22

## Context

The terminal capture pipeline already received a normalized session snapshot, but the extraction prompt explicitly asked the model to extract only from the current user turn. Earlier requirements in the same completed session were consequently treated as reference text and could be lost.

Automatic context injection searched with `scope: "project"`. The search providers already supported an all-project scope, but the context hook never used it. Search results also omitted the source project's identity, so a cross-project excerpt could not be clearly distinguished from a local decision.

Capture was vulnerable to diagnostic noise and duplicate facts. Repeated title variations could create separate generic records, and repeated terminal events only fingerprinted the latest turn.

## Decisions

### Bounded multi-turn extraction

- Analyze a bounded conversation window, not a full unbounded transcript and not only the latest user turn.
- Retain the oldest user-authored message where possible and fill the remaining budget with recent messages. Clip oversized messages under the configured `llm.maxInputChars` budget.
- Exclude tool-role messages through normal message normalization and filter assistant-only operational reports with a deterministic diagnostic gate.
- Instruct the extractor to distinguish user intent from assistant suggestions and implementation evidence. Extraction can only create proposed decisions; it cannot approve, reject or supersede them.
- Give retained messages short references, roles and one-way hashes of bounded, redacted message text. Records may retain those references and hashes as provenance, but never store the transcript.
- Require actionable language for unresolved records and discard extraction output that consists only of operational noise.

### Deduplication and record history

- Decision IDs are based on project key, normalized subject and normalized claim content, not title. A changed claim is a new proposal; an equivalent legacy decision is recognized before a duplicate is written.
- Non-decision knowledge uses an explicit semantic subject key when available. Without one, a conservative body-token similarity threshold is used.
- Identical records are not rewritten. A changed matching non-decision record retains its ID and appends the previous title, body, status and update timestamp to metadata history, bounded to the latest 10 versions.
- Existing terminal decisions are protected. The explicit conflict-resolution command and permission gate remain authoritative.

### Cross-project retrieval

- Automatic context search uses the current user prompt and all-project scope, with a small keyword query and a bounded candidate limit. It injects only the configured top results under the existing character budget.
- Ranking slightly prefers current-project records, then global records, then other projects.
- Results carry the original project name/key, ID, type, status and excerpt. Cross-project entries are marked reference-only.
- Both search providers continue to enforce shared visibility and expiry. Configured `privacy.excludeProjectKeys` are excluded from this path.
- Retrieval does not mutate or copy source records, project keys, statuses, visibility or conflict state. Project memory remains project memory; global memory remains a separate scope.

## Consequences

The plugin can connect related knowledge across projects without duplicating entire project stores or presenting another project's decisions as local commitments. FTS5 and Markdown search remain lexical: relevant terms must overlap, and this decision does not add embeddings or semantic search.

Extraction remains probabilistic at the language-model boundary. Deterministic message bounds, noise filters, source-reference validation, no-op detection, status guards and isolated integration tests limit the consequences of a poor model response. No existing user database is migrated, cleaned or rewritten by this change; new metadata is written only when a new or changed record is captured.

## Verification

The change adds deterministic multi-turn/noise extraction coverage, SQLite deduplication and update-history checks, cross-project search/privacy coverage, and plugin context-hook tests against two distinct project keys for both Markdown and SQLite providers. The repository's existing real OpenCode CLI E2E continues to verify the Bun SQLite driver and fresh-process context loading; any extension of that E2E must be reported separately from the deterministic unit/integration suite.
