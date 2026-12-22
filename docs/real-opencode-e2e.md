# Real OpenCode CLI E2E

The test/real-opencode-cli.test.js test launches the actual OpenCode V2 CLI. It is intentionally separate from the V2 host-harness tests: this test starts independent opencode serve processes and drives them with opencode run --server.

## What it verifies

- Two real OpenCode server processes load the local plugin from separate Git worktrees with the same Git origin.
- Both plugin instances use one isolated SQLite database.
- Process B reads an open conflict before process A resolves it.
- Process A invokes the registered memory.resolve_conflict tool after the latest user message explicitly says `approve conflict <id>` and OpenCode's permission assertion allows that exact conflict.
- Process B replays the same stale action; the plugin returns an idempotent no-op.
- Process B submits a different, explicitly named action from the stale version; the plugin rejects it and returns the committed state.
- The first resolution timestamp and approval evidence remain unchanged after replay.
- After both servers stop, a fresh OpenCode server loads the plugin and receives the accepted decision through the real context hook.

The model provider is a local, deterministic OpenAI-compatible HTTP server implemented inside the test. It returns scripted tool calls based on test prompts. It does not call an external model, require an API key, or incur model charges. OpenCode itself still performs plugin loading, tool registration, tool execution, session orchestration, and context-hook dispatch. Because OpenCode V2 executes plugins in Bun, the same run also exercises the plugin's `bun:sqlite` driver rather than the Node-only `better-sqlite3` adapter.

## Run locally

Install OpenCode V2 CLI and the repository dependencies, then run npm ci followed by npm test. The test writes a private temporary opencode.json under its isolated XDG config directory; it does not rely on OPENCODE_CONFIG_CONTENT, which is not consumed by current V2 CLI builds.

When OpenCode is not installed, the real-CLI test is reported as skipped; the remaining test suite still runs. To select a non-default binary, set OPENCODE_BIN to its absolute path before running npm test.

## CI

.github/workflows/real-opencode-e2e.yml installs the pinned @opencode/cli@2.6.6 release and runs the full test suite on Ubuntu with Node 22. The ordinary cross-platform test matrix does not install OpenCode and therefore skips only this CLI-specific test.

## Isolation and cleanup

The test creates temporary Git repositories and linked worktrees, per-process config/data/cache directories (`XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `OPENCODE_CONFIG_DIR`, `APPDATA` and `LOCALAPPDATA`), plugin storage and SQLite files. It deliberately preserves the inherited `HOME`/`USERPROFILE` so launcher shims (including Caracal's `opencode` launcher) can locate the real CLI when they resolve it relative to the user's home. OpenCode configuration, data, cache and test memory are redirected to temporary directories. The test does not read or modify the developer's OpenCode configuration, credentials or memory store. OpenCode servers are terminated and the temporary root is removed when the test ends.

The test has no external inference dependency. Its tool calls are scripted by the local provider, so it verifies runtime integration and storage behavior—not model reasoning or the ability of a model to infer when a conflict should be resolved. Conflict writes are gated by the latest real user message and the OpenCode permission UI; the test does not treat the mock model's evidence field as user approval.

The existing V2 host-harness and cross-process tests remain useful lower-level tests and are not replaced by this test.
