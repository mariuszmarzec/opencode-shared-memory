# Post-MVP architecture

## Storage and records

The semantic `MemoryStore` contract separates logical records and conflict state from their physical backend. `MemoryService`, extraction, retention and context rendering use record operations; they do not model SQL as a virtual filesystem.

Two implementations are supported:

- `MarkdownMemoryStore` preserves the established directory layout, record format and legacy schema-v1 parsing. Markdown remains a first-class canonical backend and the portable interchange/backup format.
- `SqliteMemoryStore` stores canonical records and conflict payloads in SQLite tables with a versioned schema. It uses WAL mode, a busy timeout, full synchronous commits, prepared statements and SQLite transactions. Multiple OpenCode processes may share the same database.

The configured `storage.provider` selects exactly one canonical writable backend. Legacy `filesystem` maps to Markdown. SQLite mode is paired with `search.provider: "fts5"`; Markdown mode retains lexical Markdown search. Generated project/global index files are projections, not canonical records.

SQLite FTS5 indexes title, body, tags and subject key. Insert/update/delete triggers maintain the external-content FTS index in the same transaction as the canonical record write. The index is rebuildable and checked during store initialization. Search uses BM25 with deterministic tie-breaks and respects project/global scope, shared visibility and expiry; optional type and status filters are supported. It is lexical retrieval, not semantic/vector search.

Record interchange uses versioned frontmatter metadata. Canonical serialization and hashes are backend-independent, including IDs, scope, project key, status, timestamps, visibility, tags, extensible metadata and decision relations. `INDEX.md` is never imported as a record; it is regenerated from canonical records.

## Decision conflict lifecycle

- Extraction creates proposals only. Neither LLM classifications, agent recommendations, nor implementation activity can change an accepted decision.
- Decisions are matched by normalized subject key. Missing/ambiguous subject keys are not inferred from semantic similarity.
- Project proposals are checked against accepted decisions in that project and inherited global accepted decisions. Conflicts involving a global accepted decision are stored in the proposing project's scope. Unrelated projects do not see those conflicts.
- Deterministic replacement/negation patterns produce `conflict`; uncertain overlap produces `possible_conflict`. Compatible refinements stay independent.
- Conflict IDs derive from accepted/proposal IDs. Reprocessing reuses the pair; dismissed/resolved pairs remain suppressed. Multiple proposals for one subject stay independent.
- `memory.search` attaches open conflict metadata to relevant hits. Context injection adds a bounded warning only when a linked decision is retrieved. `memory.conflicts` lists or reads linked conflicts. `memory.resolve_conflict` requires the exact conflict ID, observed version, explicit action and evidence.
- Resolution actions: `kept_existing`, `proposal_approved`, `dismissed_false_positive`. Superseded decisions remain available for history and never expire automatically.
- Replaying the same action for the same stable conflict ID is an idempotent no-op; the first resolution's evidence and timestamp remain canonical. A different action submitted against a stale version is rejected with the current conflict and linked decision statuses so the user can re-evaluate before approving another outcome.

## Resolution journal

The filesystem is atomic per file, not across multiple files. A shared lock file serializes writes for the relevant scope across plugin processes; an in-process queue additionally serializes calls in one service. Before changing the old decision, new decision and conflict document, resolution writes a prepared after-image journal. Initialization replays prepared journal operations to completion. A crash can expose a partial file set before recovery starts; recovery restores the complete committed after-image set on next initialization. This is not database transaction isolation.

The journal uses ordinary filesystem writes and atomic rename, but does not fsync the files and parent directories. Therefore it does not claim power-loss durability. The prepared journal represents a commit decision: recovery rolls forward, never guesses whether the user meant to undo the decision.

## Capture lifecycle

Terminal events for the same session are serialized in arrival order, not coalesced in a pending map. The fingerprint is marked complete only after an empty extraction result or canonical storage completion. Context, LLM and canonical write failures remain retryable on a later eligible terminal event. Search and index updates are secondary projections; their failure does not invalidate canonical Markdown.

Shutdown aborts event intake, waits for the event subscription loop, then drains tracked capture work with a bounded timeout. In-memory capture work cannot survive SIGKILL, process crashes, OS restart or power loss. No durable outbox is introduced because that would need coordination with the separate Issue #2 storage work.


## Automatic knowledge capture

A terminal execution event snapshots the session context and merges it with recent text events. Tool messages are excluded by message normalization. The extractor receives a bounded multi-turn conversation rather than the isolated last user turn:

- The capture window is limited by `capture.maxMessages`.
- The LLM prompt is limited by `llm.maxInputChars`. The oldest user-authored message is retained where possible alongside the most recent messages; oversized individual messages are clipped.
- Assistant-only operational reports that match the deterministic diagnostic filter are removed before extraction. The prompt also instructs the model to ignore empty retrieval results, Shared Memory diagnostics, tool-operation summaries and progress narration.
- Each retained message gets a short reference, role and one-way hash of its bounded, redacted text. Extracted items may cite those references; only the reference, role and hash are retained as provenance, never the source transcript.
- The model is asked to combine requirements that appear in different turns, distinguish user intent from assistant suggestions and implementation evidence, and keep summaries empty unless a durable status is genuinely useful.

Decisions remain proposals regardless of LLM output or implementation success. Existing explicit conflict resolution remains the only route to accepted/superseded decisions. An unanswered question is not itself unresolved work: unresolved items must describe an actionable project task, blocker or follow-up. Empty/noise-only extraction does not write a placeholder record.

Capture deduplication is project-local. Decision identity is based on normalized subject and claim content rather than title, so a title variation does not create another copy. A materially different claim creates a distinct proposed record. For other knowledge, an explicit semantic subject key is preferred; otherwise a high body-token overlap threshold is used conservatively. Unchanged records are not rewritten. A changed matching non-decision record keeps its ID and appends the previous title/body/status to a bounded history (latest 10 versions). Accepted, rejected and superseded decisions are not overwritten. Repeated terminal events are fingerprinted against the full bounded message snapshot and the canonical store provides a second idempotency boundary.

## Automatic cross-project retrieval

The context hook searches against the current user prompt using a small set of meaningful terms and `scope: "all"`. It does not load or copy the database. The search provider returns a bounded ranked candidate set (at most four times `context.autoRetrieveResults`, capped at 30); the hook selects only the configured number of results and applies `context.maxRetrievedChars`.

Local project hits receive a small ranking preference, followed by global and then other-project records. Every injected record includes its source project name, original `project_key`, ID, type and status. A cross-project excerpt is explicitly labelled as reference material, not as a decision or requirement of the current project. Reading a record never changes its original project key, status, visibility or conflict lifecycle.

Both Markdown and SQLite search enforce shared visibility and expiry. `privacy.excludeProjectKeys` additionally removes configured projects from automatic search. Private records, expired records and excluded projects are never returned by this path. Global records remain distinct from project records and are not created by promoting project knowledge. Retrieval is lexical: FTS5 does not infer synonyms or semantic equivalence, so the current prompt must contain matching terms.


## Proactive task-aware retrieval

The context hook keeps the deterministic lexical query derived from the current user task, then optionally asks the already-configured OpenCode memory model for up to three independent related-work queries. Independent queries are important because FTS5 ANDs terms and cannot infer synonyms or semantic equivalence. Results are merged by record ID, deduplicated and ranked using the existing relevance score plus the current-project/global/cross-project preference. The deterministic query remains available if the model is not configured, times out, returns malformed output or fails.

Query planning is cached per session and exact user prompt, so repeated context-hook invocations during one turn do not repeat the model call. If the visible conversation later introduces new file paths or code symbols, the hook may perform one additional deterministic, targeted search for those newly surfaced signals; it does not repeat this follow-up on every tool step. The planner is bounded to 1.8 seconds and a short prompt; it never answers the task or changes memory. It only proposes search terms. Existing visibility, expiry, project exclusions, conflict warnings and context-size limits remain authoritative. Set `context.taskAwareRetrieval: false` to disable model-assisted expansion while retaining deterministic retrieval.

This is task-aware lexical retrieval, not vector search. It improves discovery of indirectly related prior work by generating multiple related search expressions, but it does not guarantee discovery when the model cannot infer useful concepts from the task description.

### DCP interoperability and capture isolation

DCP V2 participates in the request pipeline through `context`/`compaction` hooks and `experimental.chat.messages.transform`. Its pruning/compression view is an LLM-request projection; DCP documents that session history itself is not modified. Shared Memory must not treat a plugin-transformed request view as durable source data.

At terminal capture, Shared Memory reads `ctx.session.context({ sessionID })`, normalizes that canonical persisted session history, and only supplements it with assistant text events that may not yet be reflected in the snapshot. It deliberately does not merge `state.lastMessages`, because those messages originate from the `context` hook and may have been pruned, summarized, or otherwise transformed by another plugin. This prevents a DCP request projection from replacing earlier user requirements or displacing them from the bounded capture window.

The Shared Memory `context` hook independently appends retrieval results to `event.system`. DCP's V2 context hook transforms `event.messages` and rebuilds `event.system`; whichever hook runs first, the Shared Memory system block remains part of the request. This is additive integration, not shared ownership of message history.

Compatibility rule: never add DCP-specific message parsing or rely on DCP's private state format for durable capture. Keep the canonical OpenCode session API as the persistence boundary. The DCP integration regression test models a pruned request view and verifies that capture still uses canonical history.

### Optional DCP tool-output protection

OpenCode converts the `memory` namespace tool IDs to `memory_search`, `memory_read`, `memory_link`, `memory_conflicts` and `memory_resolve_conflict` (namespace dots become underscores). DCP matches protected tool names with exact names or glob patterns. To keep explicit memory-tool results available to the model after pruning/compression, add the following entries to the existing `~/.config/opencode/dcp.jsonc`; merge them into the existing arrays rather than replacing unrelated settings:

```jsonc
{
  "commands": { "protectedTools": ["memory_*"] },
  "compress": { "protectedTools": ["memory_*"] },
  "strategies": {
    "deduplication": { "protectedTools": ["memory_*"] },
    "purgeErrors": { "protectedTools": ["memory_*"] }
  }
}
```

`compress.protectedTools` appends protected tool outputs to compression summaries; the strategy and command lists protect those outputs from their respective pruning paths. This is optional operational configuration, not a Shared Memory runtime dependency. Shared Memory does not edit DCP's configuration automatically.

## Project identity

Git projects use normalized `origin` remote URLs for project keys, including Git worktrees. Two independent worktrees with the same origin share a key; different remote URLs remain isolated. Non-Git folders use their absolute path.

## Privacy

The plugin default remains read-only publishing for Manul: it can read but does not publish by default. Per-installation privacy overrides remain supported. Transcripts, session IDs, API keys and private orchestration data are not stored in shared memory.


## Provider switching and migration

The `opencode-shared-memory storage` CLI reports active mode and health, previews a switch, and applies explicit Markdown/SQLite migration. Switching is guarded by a shared storage-write lock used by plugin operations. The plugin also checks a mode marker so a process left running across a provider switch refuses stale-store reads/writes; the user must restart/reload OpenCode.

The switch flow backs up the source store and config, migrates into a deterministic staging target, verifies record and conflict hashes, rebuilds derived indexes, activates the target and updates only the Shared Memory plugin's storage/search options. Existing non-empty divergent targets are refused; partial identical staging targets can be resumed. Source stores and timestamped backups are retained. Rollback is a fresh migration in the opposite direction, not restoration of a stale pre-switch copy. See [storage migration](storage-migration.md).

## SQLite driver decision

`SqliteMemoryStore` selects its driver from the active JavaScript runtime while keeping one SQL schema and one store contract:

- OpenCode V2 runs plugins in Bun, so the plugin uses Bun's built-in `bun:sqlite` driver. This avoids loading a Node-API native addon inside Bun.
- Node-based CLI commands, scripts and tests use the pinned `better-sqlite3@12.9.0` dependency. The package retains Node `>=20`; this release preserves the existing Node 20/22 matrix.
- Both drivers execute the same canonical record, conflict, WAL, transaction and FTS5 operations. The real OpenCode CLI E2E verifies the Bun path; the existing Node test matrix verifies the better-sqlite3 path.

Because `better-sqlite3` is a native binding, Node CI installs dependencies with scripts disabled, then explicitly rebuilds only `better-sqlite3` and verifies the FTS5 extension on Ubuntu, macOS and Windows. Both runtime paths execute a real temporary FTS5 virtual-table create/insert/query probe and fail with an actionable diagnostic if FTS5 is unavailable.

References: [Bun SQLite API](https://bun.sh/docs/runtime/sqlite), [Node.js SQLite API](https://nodejs.org/api/sqlite.html), [better-sqlite3 releases](https://github.com/WiseLibs/better-sqlite3/releases), [SQLite FTS5](https://www.sqlite.org/fts5.html), [SQLite transactions](https://www.sqlite.org/lang_transaction.html).


### Task identity signals, confidence and provenance

Automatic retrieval supplements lexical relevance with exact file-path and code-symbol overlap. Capture stores bounded path/symbol signals derived from each memory record; the current task derives the same signals from the user request and visible conversation text. Signals are ranking hints, never hard filters, so global and cross-project knowledge remains eligible. Automatically injected hits expose a confidence label and provenance where available. Confidence is not proof: records without extraction source references receive a conservative low score, while accepted decisions retain their explicit decision lifecycle authority. An accepted decision has a confidence floor of 0.8 because its status records explicit user approval, regardless of the extraction confidence that preceded approval.

Task-aware ranking layers bounded signals onto lexical relevance: exact path/symbol overlap, project identity, recency, memory type and explicit relationships. Recency decays exponentially with a 180-day time constant (maximum contribution 0.25); accepted decisions receive +0.2 and durable architecture/constraint/convention records +0.12. Records below 0.5 confidence receive a -0.5 adjustment. A relationship contributes +0.2 (capped at +0.4) only when its target is already independently present in the retrieved candidate set. These values affect ordering only: they never exclude global/cross-project records or widen the candidate set. Provenance is surfaced as source role/reference metadata alongside confidence in both automatic injection and manual search output.

Memory records may carry a bounded `metadata.relationships` list. Supported directed relationship types are `depends_on`, `supersedes`, `implements` and `contradicts`; malformed, duplicate and unsupported links are discarded during record normalization. Relationship metadata remains part of the canonical record payload and survives both Markdown and SQLite storage.


The permission-gated `memory.link` tool creates evidence-backed directed relationships. `depends_on`, `implements` and `contradicts` add metadata edges; `supersedes` requires two accepted decisions with the same subject key and atomically marks the target as superseded while recording the reverse pointer. It cannot accept a proposal; proposals still require the explicit conflict-resolution flow. Accepted decisions receive a minimum confidence score of 0.8 because their status records explicit user approval.


Contradictions are symmetric and recorded on both decisions so search from either side surfaces the same warning. Manual `memory.search` and automatic context injection both show relationship warnings. A contradicted decision remains discoverable for comparison, but an explicit link does not determine which side is authoritative. Superseded and rejected records also carry direct warnings in search output; they must not be used as current approved decisions.
