# OpenCode Shared Memory

A global OpenCode V2 plugin that shares concise, curated project knowledge across independent sessions and workspaces.

## MVP

- Markdown files are the canonical source of truth.
- A configured OpenCode model extracts decisions, constraints, discoveries and short session summaries.
- No local model, Ollama, embeddings or vector database is required.
- File-based lexical search is the default.
- Every session receives a bounded global/project index and a small set of relevant search results.
- `memory.search` and `memory.read` tools expose full records when needed.
- Temporary summaries, discoveries and unresolved items expire after 60 days; accepted decisions and conventions do not.
- Accepted decisions cannot be downgraded by a later proposed extraction.
- Manul sessions can read shared knowledge but are excluded from publishing by default. Exclusion propagates to child sessions.

## Install

Install dependencies in this repository:

```sh
npm install
npm test
```

Register the absolute repository path as a global plugin in `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    "/absolute/path/to/opencode-shared-memory"
  ]
}
```

Configure the cheap model using the exact provider and model IDs exposed by your OpenCode installation:

```json
{
  "plugin": [
    {
      "package": "/absolute/path/to/opencode-shared-memory",
      "options": {
        "llm": {
          "providerID": "YOUR_PROVIDER_ID",
          "modelID": "YOUR_CHEAP_MODEL_ID"
        }
      }
    }
  ]
}
```

The exact config shape for local plugin paths can vary across OpenCode V2 builds; use the supported plugin declaration for your installed version. Do not copy the placeholder model IDs.

## Storage

Default path: `~/.local/share/opencode/shared-memory`.

- `INDEX.md` is the generated global index.
- `projects/<project-key>/INDEX.md` is the generated project index.
- Markdown records are stored in typed subdirectories.
- No source session ID or full transcript is persisted.

## Privacy

Capture exclusion and read access are separate. A session excluded from publishing still receives shared context and may call the read-only memory tools. The default `manul` agent is excluded from capture. Add workspace path globs or a `.opencode-shared-memory-private` marker for setups where Manul runs under a generic agent name.

Do not place secrets in memory. Treat the shared directory as project data available to all OpenCode sessions using this plugin.

## Extensibility

The storage, search, LLM and embedding boundaries are separate. Markdown remains canonical. A future vector provider can rebuild its disposable index from Markdown and may be disabled without data migration.

See [architecture](docs/architecture.md), [configuration](docs/configuration.md), and [the tracking issue](https://github.com/mariuszmarzec/opencode-shared-memory/issues/1).
