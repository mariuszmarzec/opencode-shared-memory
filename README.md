# OpenCode Shared Memory

A global OpenCode V2 plugin that shares concise, curated project knowledge across independent sessions and workspaces.

## Storage modes

Shared Memory supports two canonical storage backends:

- **Markdown** — human-readable files, portable backups and the default for existing installations.
- **SQLite + FTS5** — a local relational database with atomic record updates, structured filters and ranked lexical full-text search.

Only one backend is active and writable at a time. SQLite is opt-in; installing or updating the plugin does not migrate or change an existing user's storage. Markdown remains a first-class backend and the bidirectional interchange format.

FTS5 is lexical full-text search, not vector or semantic search. It does not infer synonyms or equivalent meaning. No embeddings, Ollama, Caracal, Chroma, remote database or MCP service is required.

## Installation

Clone the repository, run `npm install` in its directory, and register that absolute directory path in the global OpenCode configuration. For a new installation, choose one storage mode.

### Option A: Markdown (default)

Human-readable files, easy inspection and portable backups:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-shared-memory",
      "options": {
        "storage": { "provider": "markdown" },
        "search": { "provider": "markdown" },
        "storagePath": "~/.local/share/opencode/shared-memory"
      }
    }
  ]
}
```

### Option B: SQLite + FTS5

A single local database with transactional writes and indexed lexical full-text search:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-shared-memory",
      "options": {
        "storage": {
          "provider": "sqlite",
          "sqlitePath": "~/.local/share/opencode/shared-memory.sqlite"
        },
        "search": { "provider": "fts5" }
      }
    }
  ]
}
```

SQLite and FTS5 are a matched pair. If SQLite is selected without an explicit search provider, the plugin selects FTS5 automatically. Do not select FTS5 with Markdown storage.

These are plugin-only examples. Merge the declaration into the existing OpenCode config; do not replace unrelated plugins, providers, models or settings. Configure the exact LLM provider/model IDs required by your installation as described in [configuration](docs/configuration.md).

### Requirement for installation agents

For a **new** installation, ask the user before writing configuration:

> Which storage backend do you want for OpenCode Shared Memory?
> 1. Markdown — human-readable files; default and easiest to inspect.
> 2. SQLite + FTS5 — one local database with transactional writes and indexed lexical search.

Do not silently choose a backend. If the user has no preference, recommend Markdown and wait for confirmation.

For an **existing** installation, inspect and preserve its current backend. A routine plugin update must not switch or migrate storage and should not ask the user to choose again. If the user explicitly requests a backend change, explain the migration and use the guarded storage CLI workflow below.

### Optional DCP integration hardening (ask the user)

Shared Memory works without DCP and **does not require any DCP configuration changes**. If DCP is not installed or enabled, skip this section.

When both plugins are used together, protecting Shared Memory's tools from DCP pruning/compression is a recommended hardening step. It is optional: the durable capture path reads canonical OpenCode session history, so Shared Memory does not depend on DCP preserving the model's request-context view.

**Installation-agent requirement:** after configuring Shared Memory, check whether DCP is installed/enabled. If it is, explicitly offer this optional hardening step and ask the user whether they want you to apply it. Do not silently edit DCP configuration, and do not treat declining as an installation failure. Suggested prompt:

> Shared Memory works without changing DCP. I found DCP enabled, so I can optionally protect Shared Memory tool calls from DCP pruning and compression. Would you like me to add this protection to your DCP configuration?

If the user agrees:

1. Inspect the existing DCP configuration at `~/.config/opencode/dcp.jsonc` (or the actual config path used by that installation). Do not assume the file or its current contents.
2. Merge the `memory_*` entries into the existing arrays below. Preserve all existing settings and protected-tool entries; do not replace the file or overwrite unrelated configuration.
3. If a section or array is absent, add only the required section/array. If the configuration uses a different valid structure or cannot be safely edited, explain the proposed change and ask before proceeding.
4. Show the user what changed, then ask them to restart/reload OpenCode if required by their setup.

Example of the resulting DCP settings (illustrative; merge these entries into the user's existing file rather than copying this as a replacement):

```jsonc
{
  "commands": {
    "protectedTools": ["memory_*"]
  },
  "compress": {
    "protectedTools": ["memory_*"]
  },
  "strategies": {
    "deduplication": {
      "protectedTools": ["memory_*"]
    },
    "purgeErrors": {
      "protectedTools": ["memory_*"]
    }
  }
}
```

The `memory_*` glob covers OpenCode's flattened tool names, including `memory_search`, `memory_read`, `memory_link`, `memory_conflicts` and `memory_resolve_conflict`. It protects them in DCP's command pruning, compression, deduplication and error-purging strategies. Do not add this configuration to Shared Memory's own plugin options; it belongs to DCP's configuration.

## Storage CLI

The package exposes `opencode-shared-memory`:

```sh
# Inspect the currently configured backend and verify its store
opencode-shared-memory storage status

# Preview a migration without writing files or changing configuration
opencode-shared-memory storage switch --to sqlite --dry-run

# Migrate, verify hashes, back up source/config and activate SQLite
opencode-shared-memory storage switch --to sqlite --apply

# Export the current SQLite state into a fresh Markdown store
opencode-shared-memory storage switch --to markdown --dry-run
opencode-shared-memory storage switch --to markdown --apply
```

Use `--config /absolute/path/to/opencode.json` when more than one OpenCode configuration candidate exists or auto-discovery is ambiguous. A migration refuses a non-empty divergent destination. The source store and timestamped backups are retained. The CLI does not stop or restart OpenCode: restart/reload it after a successful switch.

See [storage migration and rollback](docs/storage-migration.md) for safety behavior, staging, verification, backups and recovery.

## Memory lifecycle

- After eligible terminal events, a configured OpenCode model extracts durable knowledge from a bounded multi-turn conversation; operational search/diagnostic noise is filtered.
- Extraction creates proposals only. Accepted decisions change only after explicit conflict resolution.
- Repeated knowledge is deduplicated; changed non-decision facts retain stable IDs and bounded history with message-role provenance.
- The context hook automatically retrieves a few relevant shared records from the current project, other projects and global memory, with source project and decision status clearly labelled.
- Durable capture reads canonical session history through OpenCode's session API, not a transformed request-context view from another plugin.
- DCP can prune or compress messages sent to the model without making that pruned view the source of truth for Shared Memory. Assistant text events only supplement content not yet reflected in the canonical snapshot.
- `memory.search`, `memory.read`, `memory.link` and conflict tools expose full records and evidence-backed relationships when needed.
- Task-aware retrieval uses file-path and code-symbol identity signals, confidence and provenance, and can perform one bounded follow-up search when the agent surfaces new files/components during the turn.
- Memory lifetime is configurable per category; temporary records use the retention defaults below.
- Accepted decisions, constraints, conventions and architecture records do not expire.
- Manul sessions can read shared knowledge but are excluded from publishing by default.

## Memory lifetime

The plugin accepts independent day limits in the retention object:

```json
{
  "retention": {
    "sessionSummariesDays": 30,
    "discoveriesDays": 180,
    "unresolvedDays": 30,
    "proposedDecisionsDays": 90,
    "cleanupIntervalHours": 12
  }
}
```

For any Days field, 0, null, or "never" disables automatic expiry. Changes apply retroactively to surviving records, based on their original creation date. Accepted decisions and durable constraints/conventions remain permanent.

SQLite has no practical need for an application-level hard size cap for this workload; expire temporary records by category and monitor database size/health with `opencode-shared-memory storage status`.

See [architecture](docs/architecture.md), [configuration](docs/configuration.md), [storage migration](docs/storage-migration.md), and [Issue #2](https://github.com/mariuszmarzec/opencode-shared-memory/issues/2).
