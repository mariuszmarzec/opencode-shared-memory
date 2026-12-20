# Agent instructions

## Project documentation
- Start with [docs/README.md](docs/README.md), then read the relevant
  architecture and configuration guide before changing the plugin.
- Keep plugin lifecycle, OpenCode integration, configuration defaults,
  persistence format, memory categories, retention behavior, and privacy
  boundaries synchronized with implementation.
- Markdown records are the canonical persisted source described by the project;
  do not introduce a database, embedding service, or external dependency
  without an explicit design change.
- Never commit private memory records, session content, credentials, or
  machine-specific OpenCode configuration.

## Soft documentation sync
For every change, check whether users need different configuration, operational
steps, expected behavior, retention semantics, or troubleshooting guidance.
Update affected docs in the same change. A behavior-neutral refactor does not
need a docs edit if existing docs remain accurate; state why in the completion
summary. Avoid duplicating architecture/configuration guides or documenting
unverified behavior.

Before finishing, report tests/verification and documentation paths changed
(or why no update was required).
