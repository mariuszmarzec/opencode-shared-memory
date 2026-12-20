# Post-MVP architecture

## Storage and records

Markdown files are the canonical record store. Existing schema-v1 records remain readable. New decisions may have optional normalized `subject_key`, `supersedes`, `superseded_by`, and minimal `approval_evidence` metadata. Decision records and conflict JSON documents share the configured storage root. No SQLite/database migration is part of this issue.

## Decision conflict lifecycle

- Extraction creates proposals only. Neither LLM classifications, agent recommendations, nor implementation activity can change an accepted decision.
- Decisions are matched by normalized subject key. Missing/ambiguous subject keys are not inferred from semantic similarity.
- Project proposals are checked against accepted decisions in that project and inherited global accepted decisions. Conflicts involving a global accepted decision are stored in the proposing project's scope. Unrelated projects do not see those conflicts.
- Deterministic replacement/negation patterns produce `conflict`; uncertain overlap produces `possible_conflict`. Compatible refinements stay independent.
- Conflict IDs derive from accepted/proposal IDs. Reprocessing reuses the pair; dismissed/resolved pairs remain suppressed. Multiple proposals for one subject stay independent.
- `memory.search` attaches open conflict metadata to relevant hits. Context injection adds a bounded warning only when a linked decision is retrieved. `memory.conflicts` lists or reads linked conflicts. `memory.resolve_conflict` requires the exact conflict ID, observed version, explicit action and evidence.
- Resolution actions: `kept_existing`, `proposal_approved`, `dismissed_false_positive`. Superseded decisions remain available for history and never expire automatically.

## Resolution journal

The filesystem is atomic per file, not across multiple files. A shared lock file serializes writes for the relevant scope across plugin processes; an in-process queue additionally serializes calls in one service. Before changing the old decision, new decision and conflict document, resolution writes a prepared after-image journal. Initialization replays prepared journal operations to completion. A crash can expose a partial file set before recovery starts; recovery restores the complete committed after-image set on next initialization. This is not database transaction isolation.

The journal uses ordinary filesystem writes and atomic rename, but does not fsync the files and parent directories. Therefore it does not claim power-loss durability. The prepared journal represents a commit decision: recovery rolls forward, never guesses whether the user meant to undo the decision.

## Capture lifecycle

Terminal events for the same session are serialized in arrival order, not coalesced in a pending map. The fingerprint is marked complete only after an empty extraction result or canonical storage completion. Context, LLM and canonical write failures remain retryable on a later eligible terminal event. Search and index updates are secondary projections; their failure does not invalidate canonical Markdown.

Shutdown aborts event intake, waits for the event subscription loop, then drains tracked capture work with a bounded timeout. In-memory capture work cannot survive SIGKILL, process crashes, OS restart or power loss. No durable outbox is introduced because that would need coordination with the separate Issue #2 storage work.

## Project identity

Git projects use normalized `origin` remote URLs for project keys, including Git worktrees. Two independent worktrees with the same origin share a key; different remote URLs remain isolated. Non-Git folders use their absolute path.

## Privacy

The plugin default remains read-only publishing for Manul: it can read but does not publish by default. Per-installation privacy overrides remain supported. Transcripts, session IDs, API keys and private orchestration data are not stored in shared memory.
