# Architecture

## Boundaries

```text
OpenCode V2 plugin
├── lifecycle
│   ├── terminal events -> ordered per-session capture queue
│   ├── context hook -> bounded project/global indexes and request-relevant search hits
│   └── task tracker -> bounded graceful-shutdown drain
├── extraction
│   ├── conservative MemoryExtractor
│   └── subject-key proposals (never auto-accepted)
├── providers
│   ├── LLM: OpenCodeLLMProvider
│   ├── storage: FilesystemStorage (canonical Markdown + conflict JSON + journals)
│   └── search: MarkdownSearchProvider (disposable lexical projection)
└── projections
    ├── global INDEX.md
    └── project INDEX.md
```

## Canonical records and decisions

1. Markdown records are canonical; generated indexes and lexical search are disposable projections.
2. Existing schema-v1 Markdown records remain readable. New decisions may carry `subject_key`, `supersedes`, `superseded_by`, and minimal `approval_evidence`.
3. Extraction always creates `proposed` decisions. Neither LLM output nor implementation activity can accept or supersede a decision.
4. Accepted decisions remain unchanged until an explicit `memory.resolve_conflict` action. Superseded records remain readable and do not expire automatically.
5. Subject keys identify the decision topic, not its value. Missing subject keys are not inferred from similarity and do not produce automatic conflicts.
6. Project decisions are compared within their project. A project may also surface a global accepted decision as inherited context. Global decisions are not compared against unrelated project-only decisions.

## Conflict lifecycle

Conflict JSON documents are schema version 1 and live under the same storage root as records. They link accepted and proposed decision IDs, subject/scope, classification, concise explanation, timestamps, version, and minimal resolution evidence. They never contain conversation transcripts, source session IDs, credentials, or orchestration data.

Classifications are `conflict` (explicit replacement/negation patterns) and `possible_conflict` (same subject with substantial but uncertain overlap). Additive or clearly distinct proposals remain compatible. Classification is deterministic and advisory; it never resolves the conflict. Duplicate proposal IDs and accepted/proposed ID pairs are stable, so repeated extraction reuses records and conflicts. Dismissed and resolved conflict-pair records suppress repeat alerts.

Agents use:
- `memory.search`: returns matching records plus open conflict metadata for linked hits.
- `memory.conflicts`: lists conflicts or reads a conflict and both linked records.
- `memory.resolve_conflict`: requires conflict ID, observed version, explicit action, and evidence. Actions: `kept_existing`, `proposal_approved`, `dismissed_false_positive`.

Context injection only adds warnings attached to retrieved records. The accepted record remains authoritative while a conflict is open. A general “yes” does not call the resolver; a tool invocation must identify the exact conflict and action.

## Resolution consistency

Filesystem writes are atomic per file, not inherently multi-file atomic. Resolution takes a shared project lock and rechecks the conflict's open status/version before staging an after-image journal in `.transactions/`. It writes the old decision, new decision, and conflict record, then removes the journal. Initialization rolls a prepared journal forward idempotently. Readers can observe an intermediate file set during a process crash before recovery; the journal guarantees roll-forward on next initialization, not instantaneous multi-file isolation. A stale/conflicting resolution must be re-read instead of blindly retried.

## Capture guarantees and limitations

Terminal events for the same session are queued in arrival order; they are not coalesced by a pending map. The fingerprint is marked complete only after extraction returns a successful empty result or canonical storage reports a completed commit. Context, LLM and canonical storage errors propagate to the queued capture task, so the fingerprint remains retryable on a later eligible terminal event. Search/index failures are logged separately and do not reverse a successful Markdown write.

Shutdown stops event intake, waits for the event subscription loop to finish, then drains tracked jobs with a bounded timeout. This protects graceful teardown but is not durable across SIGKILL, process crashes, OS restart or power loss. No outbox or second database is introduced; durable recovery is outside this issue and must be coordinated with Issue #2.

## Search and projections

The Markdown search provider scans canonical Markdown and includes subject keys in lexical matching. Conflict metadata is joined by the memory service for linked hits; conflict JSON is not independently ranked as a memory record. Project/global indexes include concise references to open conflicts. Search and index failures cannot invalidate committed canonical records.

## Git identity and privacy

Project keys are derived from normalized Git `origin` remote URLs, including worktrees whose `.git` file points to shared Git metadata. Different normalized origins have different keys. Non-Git directories use absolute directory paths.

The default Manul privacy behavior remains unchanged: Manul sessions can read but are excluded from publishing by default. Per-installation overrides remain supported. No full transcript or source session identifier is persisted.
