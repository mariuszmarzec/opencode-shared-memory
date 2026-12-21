# Storage migration, switching and rollback

The active provider is selected in the Shared Memory plugin's options. The default is Markdown. Installing the SQLite-capable version does not migrate records or change an existing user's configuration.

## Commands

Run the CLI from the installed package:

```sh
opencode-shared-memory storage status

opencode-shared-memory storage switch --to sqlite --dry-run
opencode-shared-memory storage switch --to sqlite --apply

opencode-shared-memory storage switch --to markdown --dry-run
opencode-shared-memory storage switch --to markdown --apply
```

When OpenCode has multiple candidate configuration files, provide the exact one:

```sh
opencode-shared-memory storage status --config ~/.config/opencode/opencode.json
opencode-shared-memory storage switch --to sqlite --apply --config ~/.config/opencode/opencode.json
```

`storage rollback --dry-run` and `storage rollback --apply` are aliases for a fresh migration to the other backend. Rollback never restores a pre-switch stale snapshot; it exports the current canonical source so post-switch inserts, updates and deletions are retained.

## What dry-run checks

The preview resolves the active provider and source path, counts canonical records and conflict documents, checks the destination, reports divergent/non-empty targets and shows the deterministic staging path. It does not write storage data or change OpenCode configuration.

A destination containing records or conflicts is not merged or overwritten. It is accepted only when it already contains the exact same complete snapshot as the source, which allows an interrupted activation to finish without re-copying. A divergent target is a hard stop.

## Apply sequence

An applied switch runs under the same cross-process `storage-writes` lock used by the plugin. Plugin initialization and writes use this lock; another active writer prevents the switch from proceeding until the lock is acquired. A process checks both the provider and the canonical store path in the storage mode marker. This also blocks an old SQLite process from resuming writes to a previous database file after a later SQLite activation. Legacy provider-only markers are upgraded with the active path on initialization.

The CLI then:

1. Creates a timestamped backup of the source store and the selected OpenCode config.
2. Inspects the source strictly. Malformed Markdown, duplicate IDs, malformed conflict documents or invalid hashes stop the operation.
3. Migrates into a separate deterministic `.staging` target. A partial target can be resumed only if every existing ID and hash exactly matches the source; unexpected/divergent records are rejected.
4. Preserves IDs, project keys, scope, status, title/body, visibility, tags, metadata, created/updated/expiry timestamps, schema versions and decision/conflict links.
5. Verifies record/conflict counts, IDs and backend-independent canonical hashes. It also checks target health and rebuilds FTS5 or Markdown indexes.
6. Activates the target by renaming the verified staging target and changing only this plugin's storage/search provider/path options. Other plugins, models/providers, privacy and retention options are retained.
7. Leaves the source and backups in place, reports their locations and reminds you to restart/reload OpenCode.

The CLI never kills or restarts an OpenCode process. The running process will stop using stale storage after the mode marker changes, but a restart/reload is required before new sessions can use the newly selected backend.

## Backups

Backups are timestamped siblings of the source store/database and the selected config file, for example:

- `shared-memory.backup-20261221T...`
- `shared-memory.sqlite.backup-20261221T...`
- `opencode.json.backup-20261221T...`

Do not remove the old store or backups until the new mode has been exercised and verified. Backup cleanup is an explicit operator action, not part of migration.

## Recovery after an interrupted switch

The source is never used as the staging target. If migration stops before target activation, the source and config stay active and the staging target is preserved. Rerun the same `switch --to ... --apply` command:

- if the stage is empty, the full import starts;
- if it contains an identical subset of the source, only missing records are imported;
- if it contains a divergent or unexpected record, the retry stops without overwriting it.

If the final target was activated but configuration activation did not complete, the CLI can verify that the final target exactly matches the source and complete the config switch. Inspect the dry-run report and the config before retrying.

## Rollback

Rollback is a fresh, verified migration from the current backend to the other one:

```sh
opencode-shared-memory storage rollback --dry-run
opencode-shared-memory storage rollback --apply
```

This means changes made while SQLite was active are exported to a fresh Markdown store. Likewise, changes made in Markdown after returning from SQLite are imported into a fresh SQLite database on the next switch. The prior source store and backup remain available as recovery points. Never replace the current backend with an old backup if doing so would discard newer writes.

## Search semantics

SQLite uses FTS5 with BM25 ranking. It is lexical full-text retrieval: token overlap and phrase matching, not meaning or synonym understanding. Both providers support optional `type` and `status` filters and enforce project/global scope, shared visibility and expiry. FTS5 is not vector search and has no embedding model. Markdown mode continues to use the existing Markdown lexical search provider.
