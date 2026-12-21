import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { runCli, parseOpenCodeConfig } from "../src/cli.js"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { MarkdownMemoryStore } from "../src/providers/storage/markdown-memory-store.js"
import { SqliteMemoryStore } from "../src/providers/storage/sqlite-memory-store.js"
import { createRecord, recordRelativePath, serializeRecord, hashRecord } from "../src/utils/records.js"

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-cli-"))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const storagePath = path.join(root, "memory")
  const configPath = path.join(root, "opencode.jsonc")
  const pluginOptions = {
    storagePath,
    storage: { provider: "markdown" },
    search: { provider: "markdown", maxResults: 9 },
    llm: { providerID: "synthetic-provider", modelID: "synthetic-model" },
    privacy: { excludeAgents: ["manul", "private-agent"], privateMarkerFiles: [".private-memory"] },
    retention: { discoveriesDays: 33 }
  }
  const configSource = `{
  // Preserve user-level options and unrelated plugin registrations.
  "model": "provider/model",
  "provider": { "provider": { "options": { "synthetic": true } } },
  "plugins": [
    { "package": "/opt/opencode-shared-memory", "options": ${JSON.stringify(pluginOptions, null, 6)} },
    { "package": "another-plugin", "options": { "keep": ["every", "value"] } },
  ],
}`
  await fs.writeFile(configPath, configSource)
  const storage = new FilesystemStorage(storagePath)
  const store = new MarkdownMemoryStore(storage)
  await store.initialize()
  const record = createRecord({
    id: "cli-preserved-record", type: "decision", project: "Synthetic project",
    projectKey: "synthetic-project", scope: "project", title: "CLI migration record",
    status: "accepted", visibility: "shared",
    body: "This synthetic record proves the CLI preserves canonical memory.",
    tags: ["synthetic", "migration"],
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-02-01T00:00:00.000Z"),
    metadata: { origin: "cli-test", flag: true, nested: { retained: "yes" } }
  })
  await store.insertRecord(record)
  return { root, storagePath, configPath, configSource, record }
}

function ioCapture() {
  const logs = [], errors = []
  return { logs, errors, io: {
    logs, errors,
    log: (value) => logs.push(String(value)),
    error: (value) => errors.push(String(value))
  } }
}
async function invoke(args, io) {
  const result = await runCli(args, io)
  assert.equal(result, 0, io.errors.join("\n"))
}
function configOptions(configPath) {
  return fs.readFile(configPath, "utf8").then(parseOpenCodeConfig)
}

test("storage CLI status, dry-run, Markdown -> SQLite -> Markdown -> SQLite and config preservation", { timeout: 60000 }, async (t) => {
  const fx = await fixture(t)
  const configArg = ["--config", fx.configPath]
  const before = await fs.readFile(fx.configPath, "utf8")

  const statusBefore = ioCapture()
  await invoke(["storage", "status", ...configArg], statusBefore.io)
  const initialStatus = JSON.parse(statusBefore.logs[0])
  assert.equal(initialStatus.activeBackend, "markdown")
  assert.equal(initialStatus.records, 1)
  assert.equal(initialStatus.health.ok, true)

  const preview = ioCapture()
  await invoke(["storage", "switch", "--to", "sqlite", "--dry-run", ...configArg], preview.io)
  const dryRun = JSON.parse(preview.logs[0])
  assert.equal(dryRun.mode, "dry-run")
  assert.equal(dryRun.plan.records, 1)
  assert.equal(dryRun.plan.canApply, true)
  assert.equal(await fs.readFile(fx.configPath, "utf8"), before)
  assert.equal(await fs.stat(path.join(fx.storagePath, "shared-memory.sqlite")).then(() => true, () => false), false)

  const toSqlite = ioCapture()
  await invoke(["storage", "switch", "--to", "sqlite", "--apply", ...configArg], toSqlite.io)
  assert.ok(toSqlite.logs.some((line) => line.includes("restart/reload")))
  const afterSqlite = await configOptions(fx.configPath)
  const activeOptions = afterSqlite.plugins[0].options
  assert.equal(activeOptions.storage.provider, "sqlite")
  assert.equal(activeOptions.search.provider, "fts5")
  assert.equal(activeOptions.storage.sqlitePath, path.join(fx.storagePath, "shared-memory.sqlite"))
  const sqliteStatus = ioCapture()
  await invoke(["storage", "status", ...configArg], sqliteStatus.io)
  const statusReport = JSON.parse(sqliteStatus.logs[0])
  assert.equal(statusReport.activeBackend, "sqlite")
  assert.equal(statusReport.databasePath, activeOptions.storage.sqlitePath)
  assert.equal(statusReport.records, 1)
  assert.equal(statusReport.health.ok, true)
  const backupCountBeforeNoOp = (await fs.readdir(fx.root)).filter((name) => name.startsWith("memory.backup-")).length
  const noOpSwitch = ioCapture()
  await invoke(["storage", "switch", "--to", "sqlite", "--apply", ...configArg], noOpSwitch.io)
  assert.ok(noOpSwitch.logs.some((line) => line.includes("Backend is already active: sqlite")))
  assert.equal((await fs.readdir(fx.root)).filter((name) => name.startsWith("memory.backup-")).length, backupCountBeforeNoOp)
  assert.deepEqual(activeOptions.privacy, fxConfigPrivacy())
  assert.deepEqual(activeOptions.retention, { discoveriesDays: 33 })
  assert.equal(afterSqlite.model, "provider/model")
  assert.deepEqual(afterSqlite.provider, { provider: { options: { synthetic: true } } })
  assert.deepEqual(afterSqlite.plugins[1], { package: "another-plugin", options: { keep: ["every", "value"] } })
  assert.ok((await fs.readdir(fx.root)).some((name) => name.startsWith("memory.backup-")))
  assert.ok((await fs.readdir(fx.root)).some((name) => name.startsWith("opencode.jsonc.backup-")))

  const sqlite = new SqliteMemoryStore(activeOptions.storage.sqlitePath)
  await sqlite.initialize()
  let sqliteRecord = await sqlite.getRecord(fx.record.id, { includeExpired: true })
  assert.equal(hashRecord(sqliteRecord), hashRecord(fx.record))
  await sqlite.updateRecord({
    ...sqliteRecord, title: "Updated from SQLite before rollback",
    body: "The reverse CLI migration must carry the current SQLite content."
  })
  await sqlite.insertRecord(createRecord({
    id: "cli-created-in-sqlite", type: "constraint", project: "Synthetic project",
    projectKey: "synthetic-project", title: "Added in SQLite",
    body: "A new canonical record created after the forward switch."
  }))
  await sqlite.deleteRecord("cli-preserved-record")
  await sqlite.close()

  const untouchedSource = new MarkdownMemoryStore(new FilesystemStorage(fx.storagePath))
  await untouchedSource.initialize()
  assert.equal(hashRecord(await untouchedSource.getRecord(fx.record.id, { includeExpired: true })), hashRecord(fx.record))
  await untouchedSource.close()

  const previewBack = ioCapture()
  await invoke(["storage", "switch", "--to", "markdown", "--dry-run", ...configArg], previewBack.io)
  const backPlan = JSON.parse(previewBack.logs[0])
  assert.equal(backPlan.plan.source, "sqlite")
  assert.equal(backPlan.plan.records, 1)
  assert.equal(backPlan.plan.canApply, true)

  const toMarkdown = ioCapture()
  await invoke(["storage", "switch", "--to", "markdown", "--apply", ...configArg], toMarkdown.io)
  const afterMarkdown = await configOptions(fx.configPath)
  const markdownOptions = afterMarkdown.plugins[0].options
  assert.equal(markdownOptions.storage.provider, "markdown")
  assert.equal(markdownOptions.search.provider, "markdown")
  assert.notEqual(markdownOptions.storagePath, fx.storagePath)
  assert.ok(markdownOptions.storage.sqlitePath.includes(".next-"))
  assert.deepEqual(markdownOptions.privacy, fxConfigPrivacy())
  assert.deepEqual(afterMarkdown.plugins[1], { package: "another-plugin", options: { keep: ["every", "value"] } })

  const exported = new MarkdownMemoryStore(new FilesystemStorage(markdownOptions.storagePath))
  await exported.initialize()
  assert.equal(await exported.getRecord(fx.record.id, { includeExpired: true }), null)
  const added = await exported.getRecord("cli-created-in-sqlite", { includeExpired: true })
  assert.ok(added)
  assert.equal(added.title, "Added in SQLite")
  await exported.close()

  const toSqliteAgain = ioCapture()
  await invoke(["storage", "switch", "--to", "sqlite", "--apply", ...configArg], toSqliteAgain.io)
  const finalConfig = await configOptions(fx.configPath)
  assert.equal(finalConfig.plugins[0].options.storage.provider, "sqlite")
  assert.equal(finalConfig.plugins[0].options.search.provider, "fts5")
  const finalStore = new SqliteMemoryStore(finalConfig.plugins[0].options.storage.sqlitePath, { readonly: true })
  await finalStore.initialize()
  assert.ok(await finalStore.getRecord("cli-created-in-sqlite", { includeExpired: true }))
  assert.equal((await finalStore.healthCheck()).ok, true)
  await finalStore.close()
})

test("storage CLI refuses ambiguous plugin registrations and preserves source/config", { timeout: 30000 }, async (t) => {
  const fx = await fixture(t)
  const config = await configOptions(fx.configPath)
  config.plugins.push({ package: "/other/opencode-shared-memory", options: {} })
  await fs.writeFile(fx.configPath, JSON.stringify(config, null, 2))
  const before = await fs.readFile(fx.configPath, "utf8")
  const output = ioCapture()
  const result = await runCli(["storage", "switch", "--to", "sqlite", "--apply", "--config", fx.configPath], output.io)
  assert.equal(result, 1)
  assert.match(output.errors.join("\n"), /Multiple OpenCode Shared Memory registrations/)
  assert.equal(await fs.readFile(fx.configPath, "utf8"), before)
  const markdown = new MarkdownMemoryStore(new FilesystemStorage(fx.storagePath))
  await markdown.initialize()
  assert.ok(await markdown.getRecord(fx.record.id, { includeExpired: true }))
  await markdown.close()
})

function fxConfigPrivacy() {
  return { excludeAgents: ["manul", "private-agent"], privateMarkerFiles: [".private-memory"] }
}

test("storage CLI refuses a stale same-provider store path", async (t) => {
  const fx = await fixture(t)
  const storage = new FilesystemStorage(fx.storagePath)
  await storage.write(".storage-mode.json", JSON.stringify({
    schema_version: 1, provider: "markdown",
    storePath: path.join(fx.root, "different-markdown-store")
  }))
  const before = await fs.readFile(fx.configPath, "utf8")
  const output = ioCapture()
  const result = await runCli(["storage", "switch", "--to", "sqlite", "--dry-run", "--config", fx.configPath], output.io)
  assert.equal(result, 1)
  assert.match(output.errors.join("\n"), /Storage mode marker points to/)
  assert.equal(await fs.readFile(fx.configPath, "utf8"), before)
})

test("storage CLI verifies an already-migrated target before activating it", { timeout: 30000 }, async (t) => {
  const fx = await fixture(t)
  const options = await configOptions(fx.configPath)
  const sqlitePath = path.join(fx.root, "already-migrated.sqlite")
  options.plugins[0].options.storage.sqlitePath = sqlitePath
  await fs.writeFile(fx.configPath, JSON.stringify(options, null, 2))

  const target = new SqliteMemoryStore(sqlitePath)
  await target.initialize()
  await target.insertRecord(fx.record)
  await target.close()

  const configArg = ["--config", fx.configPath]
  const preview = ioCapture()
  await invoke(["storage", "switch", "--to", "sqlite", "--dry-run", ...configArg], preview.io)
  const plan = JSON.parse(preview.logs[0]).plan
  assert.equal(plan.targetAlreadyMigrated, true)
  assert.equal(plan.canApply, true)

  const apply = ioCapture()
  await invoke(["storage", "switch", "--to", "sqlite", "--apply", ...configArg], apply.io)
  assert.ok(apply.logs.some((line) => line.includes("Target search verification:")))
  const finalOptions = await configOptions(fx.configPath)
  assert.equal(finalOptions.plugins[0].options.storage.provider, "sqlite")
  assert.equal(finalOptions.plugins[0].options.storage.sqlitePath, sqlitePath)
  const active = new SqliteMemoryStore(sqlitePath, { readonly: true })
  await active.initialize()
  assert.ok(await active.getRecord(fx.record.id, { includeExpired: true }))
  await active.close()
})
