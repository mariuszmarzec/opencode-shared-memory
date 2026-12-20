# OpenCode Shared Memory

A global OpenCode V2 plugin that shares concise, curated project knowledge across independent sessions and workspaces.

## MVP

- Markdown files are the canonical source of truth.
- A configured OpenCode model extracts decisions, constraints, discoveries and short session summaries.
- No local model, Ollama, embeddings or vector database is required.
- File-based lexical search is the default.
- memory.search and memory.read expose full records when needed.
- Memory lifetime is configurable per category; temporary records default to 60 days.
- Accepted decisions, constraints, conventions and architecture records do not expire.
- Manul sessions can read shared knowledge but are excluded from publishing by default.

## Installation

\`\`\`sh
npm install
npm test
\`\`\`

Register the absolute repository path as a global OpenCode plugin and configure exact LLM provider/model IDs from your OpenCode installation. See docs/configuration.md for the full options.

## Memory lifetime

The plugin accepts independent day limits in the retention object:

\`\`\`json
{
  "retention": {
    "sessionSummariesDays": 60,
    "discoveriesDays": 30,
    "unresolvedDays": 14,
    "proposedDecisionsDays": 90,
    "cleanupIntervalHours": 12
  }
}
\`\`\`

For any Days field, 0, null, or "never" disables automatic expiry. Changes apply retroactively to surviving records, based on their original creation date. Accepted decisions and durable constraints/conventions remain permanent.

See docs/architecture.md, docs/configuration.md, and issue #1.
