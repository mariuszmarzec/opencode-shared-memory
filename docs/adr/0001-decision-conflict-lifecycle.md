# ADR 0001: Decision conflict lifecycle and capture guarantees

- Status: Accepted for Issue #3 implementation
- Date: 2026-12-20

## Decision identity and scope

Every new extracted decision carries a normalized `subject_key` (lowercase kebab-case, 2–80 characters). It identifies the topic, never the decision value. Missing/invalid keys remain ordinary proposals and are not compared semantically. Project records are compared only inside their project key. Global records are compared with global records; a project proposal also considers a global accepted decision as inherited context, but a project accepted decision takes precedence for that project. A global proposal never conflicts with a project-only decision.

## Lifecycle

Decision record statuses are `proposed`, `accepted`, `rejected`, and `superseded`. Existing Markdown records without subject metadata remain readable and unchanged. Conflict documents use schema version 1 and statuses `open`, `resolved`, `dismissed`; classifications are `conflict` or `possible_conflict`. They link stable accepted/proposed record IDs and contain the project key, scope, subject key, short explanation, timestamps, optional classifier metadata, resolution action and minimal user approval metadata. They never contain transcripts, source session identifiers or credentials.

A deterministic classifier first compares normalized subject keys and explicit negation / replacement / incompatible value patterns. A same-subject pair with no reliable deterministic conclusion is a possible conflict. No LLM verdict can mutate decision status. Duplicate extraction is idempotent by content-derived proposal ID; the same accepted/proposal pair reuses one conflict. A dismissed pair is suppressed until the proposal content changes. Multiple proposals each receive their own record and conflict.

## Resolution and atomicity

Only a dedicated explicit user-facing memory resolution tool may resolve a conflict. Actions: `kept_existing` rejects the proposal; `proposal_approved` supersedes the old accepted record and accepts the proposal; `dismissed_false_positive` dismisses only the conflict. Short affirmations are never interpreted by capture as a conflict-resolution action. The tool requires the conflict ID and explicit action.

Filesystem writes are atomic per file, not transactional across files. Resolution therefore uses a per-project lock plus an on-disk write-ahead journal under `.transactions/<transaction-id>.json`: stage the complete before/after content for both decisions and conflict, persist the journal atomically, write records, then mark/remove the journal. Initialization recovers journals idempotently by applying the committed after-images. A version/state precondition on the conflict prevents stale resolutions. The lock protects this process instance; a lock-file lease is needed to coordinate multiple plugin processes. Until that is present, multi-process CAS is not claimed.

## Search and context

Superseded and rejected records remain readable for audit/history but are excluded from active-decision context. Search can return history with explicit status and includes linked open conflict metadata for an accepted decision or proposal. The context hook injects only warnings for conflicts attached to retrieved hits, bounded by the existing context character budget. The accepted record remains authoritative while a conflict is open.

## Capture guarantees

The task tracker drains all tasks it has observed during graceful teardown, with a bounded wait. Same-session terminal events are serialized in a per-session queue rather than coalesced. Fingerprints are marked complete only after a canonical record write or an explicit successful no-op extraction; extraction/context/storage failures remain retryable. Canonical Markdown write success is not undone by a search-index failure. Context/index projection failures are logged separately.

No durable outbox is introduced in this issue: this implementation promises graceful shutdown draining and retry on a subsequent eligible terminal event in the same process, not recovery after SIGKILL, process crash, OS restart or power loss. A durable queue would require a durable event payload and coordinated storage lifecycle; that belongs with Issue #2 rather than adding an independent database or duplicating its work.

## Git identity

Project keys continue to derive from normalized `origin` remote URLs, including worktrees whose `.git` file points to a shared common directory. A different normalized remote has a different project key even when checkout directory names match.
