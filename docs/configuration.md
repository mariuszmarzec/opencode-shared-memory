# Configuration

Add these options to the options object of the global plugin declaration in ~/.config/opencode/opencode.json or opencode.jsonc:

\`\`\`jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-shared-memory",
      "options": {
        "storagePath": "~/.local/share/opencode/shared-memory",
        "llm": {
          "providerID": "YOUR_PROVIDER_ID",
          "modelID": "YOUR_CHEAP_MODEL_ID"
        },
        "retention": {
          "sessionSummariesDays": 30,
          "discoveriesDays": 180,
          "unresolvedDays": 30,
          "proposedDecisionsDays": 90,
          "cleanupIntervalHours": 12
        },
        "privacy": {
          "excludeAgents": ["manul"],
          "excludeDirectoryPatterns": ["/absolute/path/to/manul-workspaces/**"],
          "privateMarkerFiles": [".opencode-shared-memory-private"],
          "excludeProjectKeys": []
        },
        "context": {
          "autoRetrieveResults": 2,
          "taskAwareRetrieval": true,
          "maxRetrievedChars": 1100
        }
      }
    }
  ]
}
\`\`\`

## Project identity

Each project's memory lives under `projects/<project-key>/` in the storage root. The key is stable across independent sessions:

- In a git repository it is derived from the normalized `origin` remote URL, so every checkout of the same repository shares one key.
- In a non-git directory it is derived from the directory's absolute path.

The key deliberately does not include OpenCode's per-session project ID; including it would fragment one directory's memory into a different key for each session.


## Automatic capture and context retrieval

After an eligible terminal execution event, the plugin analyzes the bounded multi-turn session context. `capture.maxMessages` limits the message window and `llm.maxInputChars` bounds the prompt. The oldest user message is retained where possible alongside recent turns. Assistant-only diagnostic reports are filtered, and the extractor is instructed not to treat memory-search misses, tool summaries or implementation activity as user-approved decisions.

Extraction stores concise knowledge with message-role provenance, not full transcripts. All extracted decisions remain `proposed` until the user resolves the exact conflict. Unresolved records are limited to actionable tasks and blockers. Repeated or unchanged knowledge is deduplicated; a changed non-decision record keeps its ID and a bounded edit history.

Automatic context retrieval searches the current prompt across the current project, explicitly shared records in other projects and global memory. By default, task-aware retrieval also asks the configured OpenCode memory model for up to three independent related-work search queries. These are cached per session and exact user prompt; planning is bounded to 1.8 seconds and falls back to the deterministic lexical query on any failure. If the agent later surfaces new file paths or code symbols, one additional deterministic targeted search may run during that turn. Set `context.taskAwareRetrieval` to `false` to disable model-assisted expansion. Only the top `context.autoRetrieveResults` matches are injected, within `context.maxRetrievedChars`. Cross-project excerpts always show their original source project and are labelled reference-only. Search respects shared visibility, expiry and `privacy.excludeProjectKeys`; excluded projects are not automatically retrieved. FTS5 and Markdown search are lexical, not semantic/vector search. When task paths or code symbols are present, exact path/symbol overlap adds a bounded ranking signal without excluding cross-project records. Automatically injected hits include a confidence label and source provenance where available; low-confidence matches are not presented as confirmed decisions.


## Memory lifetime

Temporary memory categories have separate configurable lifetimes, in days. Defaults favor keeping useful discoveries while pruning short-lived session context and stale blockers:

| Option | Applies to | Default |
|---|---|---:|
| retention.sessionSummariesDays | Summaries of completed sessions | 30 |
| retention.discoveriesDays | Discoveries and rejected approaches | 180 |
| retention.unresolvedDays | Open questions and unresolved work | 30 |
| retention.proposedDecisionsDays | Decisions not explicitly accepted by the user | 90 |
| retention.cleanupIntervalHours | Maximum interval between cleanup checks | 12 |

SQLite has no practical need for an application-level hard size cap for this workload; keep durable knowledge, expire temporary records by category, and monitor database size/health with `opencode-shared-memory storage status`. Set a Days value to a positive integer to choose the lifetime. Set it to 0, null, or "never" to disable automatic expiry for that category.

Changes apply retroactively to records that still exist. At startup and during cleanup, the plugin recalculates expires_at from each record's original created_at using the current configuration. Shortening retention can delete older records at the next cleanup; extending retention can preserve records that have not yet been removed.

Accepted decisions never expire. Project constraints, conventions and architecture records are durable and do not expire. Proposed decisions use proposedDecisionsDays, not discoveriesDays.

Cleanup runs on plugin startup and is checked after terminal session events. It runs no more frequently than the configured cleanupIntervalHours.

## Model configuration

Use the exact provider and model IDs exposed by your OpenCode installation, not friendly display labels unless OpenCode reports the same ID.

## Manul privacy

The plugin default is `privacy.excludeAgents: ["manul"]`: Manul sessions can read shared memory but do not publish their own context by default. Per-installation configuration is merged over the defaults; arrays replace the default array. To add exclusions while keeping Manul private, include `"manul"` alongside the additional agent IDs. To intentionally override the default and allow Manul publishing, set `privacy.excludeAgents` to an explicit list that omits it.

To exclude a generic agent that runs Manul tasks:

- add its OpenCode agent ID to privacy.excludeAgents; or
- configure a glob for Manul's dedicated workspace directories; or
- place .opencode-shared-memory-private in each Manul workspace root.

To allow Manul (or any other agent) to publish shared memory, set `privacy.excludeAgents` and `privacy.excludeDirectoryPatterns` to empty lists in your own plugin options. Read access is unaffected either way: excluded sessions can still receive shared knowledge and use the read-only memory tools.


## Storage provider

The default remains Markdown, including for installations that already use the legacy `storage.provider: "filesystem"` value. No existing store is migrated automatically.

Markdown mode:

```json
{
  "storage": { "provider": "markdown" },
  "search": { "provider": "markdown" }
}
```

SQLite + FTS5 mode:

```json
{
  "storage": {
    "provider": "sqlite",
    "sqlitePath": "~/.local/share/opencode/shared-memory.sqlite"
  },
  "search": { "provider": "fts5" }
}
```

When SQLite is selected without an explicit search provider, the plugin selects FTS5. SQLite and FTS5 are a matched configuration; selecting FTS5 with Markdown storage is rejected. The legacy `filesystem` storage provider and `files` search provider are normalized to Markdown so existing configurations remain compatible.

The SQLite database stores canonical records in ordinary tables. Its FTS5 virtual table is a derived, transactionally maintained projection that can be rebuilt from canonical records. FTS5 uses lexical token matching and BM25 relevance ranking; it does not understand synonyms or semantic equivalence and is not vector search.

Use `opencode-shared-memory storage status` to inspect the effective backend, database/store path, counts and health. See [storage migration](storage-migration.md) before changing providers. Changing the active provider requires a restart/reload of OpenCode; the CLI does not restart running sessions.

Do not set `storage.provider` or `search.provider` manually when switching an existing installation. Use the CLI so that the store is backed up, migrated, verified and the matching plugin configuration is changed as one guarded operation.


## Explicit memory relationships

The permission-gated `memory.link` tool can record directed `depends_on`, `implements` and `contradicts` relationships between accessible records. A `supersedes` link requires two accepted decisions with the same subject key and atomically marks the target as superseded. It cannot accept a proposal; proposal approval continues to use the explicit conflict-resolution flow. Accepted decisions receive a confidence floor of 0.8 because they have explicit user approval.
