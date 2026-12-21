# ADR 0001: Decision conflict lifecycle and capture guarantees

- Status: Accepted for Issue #3 implementation
- Date: 2026-12-20

## Decision identity and scope

Every new extracted decision carries a normalized `subject_key` (lowercase kebab-case, 2–80 characters). It identifies the topic, never the decision value. Missing/invalid keys remain ordinary proposals and are not compared semantically. Project records are compared only inside their project key. A project proposal may be compared with a global accepted decision as inherited context; global proposals never conflict with a project-only decision. A project-specific accepted decision takes precedence within that project.

## Lifecycle

Decision statuses are `proposed`, `accepted`, `rejected`, and `superseded`. Existing Markdown records without subject metadata remain readable and unchanged. Conflict JSON documents use schema version 1 and statuses `open`, `resolved`, `dismissed`; classifications are `conflict` or `possible_conflict`. They link stable accepted/proposed record IDs and contain the project key, scope, subject key, short explanation, timestamps, version, resolution action and minimal user evidence. They never contain transcripts, source session identifiers or credentials.

Extraction always yields proposals. Deterministic replacement/negation checks detect strong conflicts; substantial same-subject overlap without deterministic incompatibility is a possible conflict. No LLM verdict can mutate decision status. Duplicate extraction is idempotent by content-derived proposal ID; the same accepted/proposal pair reuses one conflict. Dismissed/resolved pairs remain suppressed. Multiple proposals against one accepted decision have distinct IDs and conflicts.

## Resolution and atomicity

Only the explicit `memory.resolve_conflict` tool can resolve a conflict. Actions: `kept_existing` rejects the proposal; `proposal_approved` supersedes the old accepted record and accepts the proposal; `dismissed_false_positive` dismisses only the conflict. The plugin reads the latest actual user message from the active OpenCode session and accepts only an explicit, action-specific command naming exactly one conflict ID: `approve conflict <id>`, `keep conflict <id>`, or `dismiss conflict <id>` (Polish equivalents are also accepted). Generic affirmations (`yes`, `go ahead`, `do it`), model-provided evidence strings, agent statements and ambiguous/multiple conflict references are rejected before any write. The plugin then calls OpenCode `permission.assert` with action `memory.resolve_conflict` and the exact conflict ID as the resource; a user denial propagates and prevents mutation. Audit evidence is derived from the validated user command, never from a model-supplied free-text field. The tool also requires the observed conflict version, and stale resolution is rejected.

Filesystem writes are atomic per file, not inherently multi-file atomic. Project writes and conflict resolution use a shared filesystem lock (`.locks/`) plus an in-process queue. Resolution rechecks the conflict open status/version under the lock, writes a prepared after-image journal under `.transactions/`, applies both decision records and the conflict record, then removes the journal. Initialization rolls prepared journals forward idempotently. Readers can observe a partially applied set during a process crash until next initialization; this is not instantaneous multi-file isolation or a database transaction. Stale resolution must be re-read, never blindly retried.

An exact replay for the same stable conflict ID and committed action is an idempotent no-op. It preserves the original resolution timestamp and approval evidence. A different action submitted from a stale observation returns the current conflict plus both linked record states and performs no mutation; the user must re-evaluate and explicitly approve any new outcome. This compares the persisted outcome, not free-text evidence.

## Search and context

An unresolved conflict is attached to relevant `memory.search` hits for both linked records. Bounded context injection adds warnings only for retrieved hits; the accepted decision remains authoritative. `memory.conflicts` lists or reads conflicts and linked records. Superseded records remain readable for history and do not expire automatically.

## Capture guarantees

Same-session terminal events are serialized in arrival order. The capture fingerprint is marked completed only after successful empty extraction or canonical storage completion. Context, LLM and canonical storage failures leave the fingerprint retryable on a later eligible terminal event. Search/index failures are best effort and do not invalidate a committed Markdown write. Retention cleanup is scheduled only after the accepted terminal capture for that event settles, so housekeeping cannot acquire the shared storage lock ahead of the capture. Shutdown aborts event intake, waits for the event loop to end, then drains observed capture and cleanup tasks with a bounded timeout.

No durable outbox is introduced. The guarantee is graceful-shutdown draining and retry on a subsequent eligible event in the same process, not recovery after SIGKILL, process crash, OS restart or power loss. A durable queue must be coordinated with Issue #2 and is not implemented here.

## Git identity

Project keys are derived from normalized `origin` remote URLs, including true Git worktrees whose `.git` file points to shared Git metadata. Two worktrees with the same origin share a project key; different origins remain isolated.
