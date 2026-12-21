import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { FilesystemStorage } from "./providers/storage/filesystem-storage.js"
import { MarkdownMemoryStore } from "./providers/storage/markdown-memory-store.js"
import { SqliteMemoryStore } from "./providers/storage/sqlite-memory-store.js"
import { snapshotMemoryStore, migrateMemoryStore, compareSnapshots } from "./migration/storage-migration.js"
import { renderGlobalIndex, renderProjectIndex } from "./context/index-renderer.js"
import { MarkdownSearchProvider } from "./providers/search/markdown-search.js"

const PLUGIN_ID = "opencode-shared-memory"

export async function runCli(argv = process.argv.slice(2), io = console) {
  try {
    const args = parseArgs(argv)
    if (args.help || !args.command) { io.log(helpText()); return 0 }
    if (args.command !== "storage") throw new Error("Unknown command: " + args.command)
    if (args.action === "status") return await runStatus(args, io)
    if (args.action === "switch" || args.action === "rollback") return await runSwitch(args, io)
    throw new Error("Unknown storage command: " + args.action)
  } catch (error) {
    io.error("Error: " + error.message)
    return 1
  }
}

async function runStatus(args, io) {
  const resolved = await resolvePluginConfiguration(args.config)
  const { config, configPath, registration } = resolved
  const options = getOptions(registration.entry)
  const provider = normalizeProvider(options.storage?.provider)
  const storagePath = resolvePath(options.storagePath || "~/.local/share/opencode/shared-memory")
  const sqlitePath = resolvePath(options.storage?.sqlitePath || path.join(storagePath, "shared-memory.sqlite"))
  const store = await openStore(provider, { storagePath, sqlitePath, readonly: true })
  try {
    const snapshot = await snapshotMemoryStore(store)
    const health = provider === "sqlite" ? await store.healthCheck() : await store.healthCheck()
    const marker = await readModeMarker(storagePath)
    io.log(JSON.stringify({
      activeBackend: provider,
      searchProvider: options.search?.provider || (provider === "sqlite" ? "fts5" : "markdown"),
      storagePath,
      databasePath: provider === "sqlite" ? sqlitePath : null,
      configurationPath: configPath,
      records: snapshot.records.length,
      conflicts: snapshot.conflicts.length,
      health,
      modeMarker: marker?.provider || "not initialized"
    }, null, 2))
    return 0
  } finally { await store.close?.() }
}

async function runSwitch(args, io) {
  const resolved = await resolvePluginConfiguration(args.config)
  const { config, configPath, registration } = resolved
  const options = getOptions(registration.entry)
  const sourceProvider = normalizeProvider(options.storage?.provider)
  const targetProvider = args.to || (args.action === "rollback" ? (sourceProvider === "sqlite" ? "markdown" : "sqlite") : null)
  if (!["markdown", "sqlite"].includes(targetProvider)) throw new Error("Specify --to sqlite or --to markdown")
  if (targetProvider === sourceProvider) {
    io.log("Backend is already active: " + sourceProvider + ". No migration performed.")
    return 0
  }
  const storagePath = resolvePath(options.storagePath || "~/.local/share/opencode/shared-memory")
  const sourceSqlitePath = resolvePath(options.storage?.sqlitePath || path.join(storagePath, "shared-memory.sqlite"))
  const stamp = timestamp()
  const targetSqlitePath = targetProvider === "sqlite"
    ? resolvePath(args.sqlitePath || options.storage?.sqlitePath || path.join(storagePath, "shared-memory.sqlite"))
    : null
  const targetMarkdownPath = targetProvider === "markdown"
    ? (args.markdownPath ? resolvePath(args.markdownPath) : await uniquePath(storagePath + ".markdown"))
    : null

  const lockStorage = new FilesystemStorage(storagePath)
  return lockStorage.withLock("storage-writes", async () => {
    await assertModeMarker(storagePath, sourceProvider, sourceProvider === "sqlite" ? sourceSqlitePath : storagePath)
    await assertNoPendingTransactions(storagePath)
    const sourceStore = await openStore(sourceProvider, {
      storagePath, sqlitePath: sourceSqlitePath, readonly: sourceProvider === "sqlite"
    })
    let targetStore = null
    try {
      const sourceSnapshot = await snapshotMemoryStore(sourceStore)
      const targetPath = targetProvider === "sqlite" ? targetSqlitePath : targetMarkdownPath
      const targetExists = await exists(targetPath)
      let targetSnapshot = { records: [], conflicts: [] }
      if (targetExists) {
        targetStore = await openStore(targetProvider, {
          storagePath: targetMarkdownPath, sqlitePath: targetSqlitePath, readonly: true
        })
        targetSnapshot = await snapshotMemoryStore(targetStore)
      }
      const destinationComparison = targetExists
        ? compareSnapshots(sourceSnapshot, targetSnapshot)
        : { ok: false, differences: ["destination does not exist"] }
      const targetAlreadyMigrated = targetExists && destinationComparison.ok
      const conflicts = []
      if ((targetSnapshot.records.length || targetSnapshot.conflicts.length) && !targetAlreadyMigrated) {
        conflicts.push("target already contains data that does not exactly match the source")
      }
      if (targetProvider === "markdown" && targetExists && !targetAlreadyMigrated) {
        conflicts.push("Markdown target path already exists; choose a fresh --markdown-path rather than replacing an existing directory")
      }
      const plan = {
        source: sourceProvider,
        destination: targetProvider,
        sourcePath: sourceProvider === "sqlite" ? sourceSqlitePath : storagePath,
        destinationPath: targetPath,
        records: sourceSnapshot.records.length,
        conflicts: sourceSnapshot.conflicts.length,
        existingDestinationRecords: targetSnapshot.records.length,
        existingDestinationConflicts: targetSnapshot.conflicts.length,
        targetAlreadyMigrated,
        stagingPath: targetPath + ".staging",
        stagingExists: await exists(targetPath + ".staging"),
        canApply: conflicts.length === 0,
        conflicts
      }
      io.log(JSON.stringify({ plan, mode: args.apply ? "apply" : "dry-run" }, null, 2))
      if (!args.apply) return 0
      if (conflicts.length) throw new Error(conflicts.join("; ") + ". Migration stopped without changing the source.")
      await targetStore?.close?.()
      targetStore = null
      await applySwitch({
        config, configPath, registration, sourceProvider, targetProvider,
        storagePath, sourceSqlitePath, targetSqlitePath, targetMarkdownPath,
        sourceStore, sourceSnapshot, targetAlreadyMigrated, io
      })
      return 0
    } finally {
      await targetStore?.close?.()
      await sourceStore.close?.()
    }
  }, { staleAfterMs: 120000, waitMs: 30000 })
}

async function applySwitch(input) {
  const {
    config, configPath, registration, sourceProvider, targetProvider,
    storagePath, sourceSqlitePath, targetSqlitePath, targetMarkdownPath,
    sourceStore, sourceSnapshot, targetAlreadyMigrated = false, io
  } = input
  const stamp = timestamp()
  const sourceBackup = sourceProvider === "markdown"
    ? await uniquePath(storagePath + ".backup-" + stamp)
    : await uniquePath(sourceSqlitePath + ".backup-" + stamp)
  const configBackup = await uniquePath(configPath + ".backup-" + stamp)
  const targetPath = targetProvider === "sqlite" ? targetSqlitePath : targetMarkdownPath
  const stagingPath = targetPath + ".staging"
  let stagingStore = null

  const configContents = await fs.readFile(configPath)
  await fs.copyFile(configPath, configBackup)
  if (!(await fs.readFile(configBackup)).equals(configContents)) {
    throw new Error("OpenCode configuration backup verification failed")
  }
  if (sourceProvider === "markdown") {
    await copyDirectoryWithoutLocks(storagePath, sourceBackup)
  } else {
    await sourceStore.backup(sourceBackup)
  }

  const backupStore = await openStore(sourceProvider, {
    storagePath: sourceProvider === "markdown" ? sourceBackup : storagePath,
    sqlitePath: sourceProvider === "sqlite" ? sourceBackup : sourceSqlitePath,
    readonly: sourceProvider === "sqlite"
  })
  try {
    const backupSnapshot = await snapshotMemoryStore(backupStore)
    const backupComparison = compareSnapshots(sourceSnapshot, backupSnapshot)
    if (!backupComparison.ok) {
      throw new Error("Source backup verification failed: " + backupComparison.differences.slice(0, 20).join("; "))
    }
    const backupHealth = await backupStore.healthCheck()
    if (!backupHealth.ok) throw new Error("Source backup health check failed")
  } finally {
    await backupStore.close?.()
  }

  try {
    if (targetAlreadyMigrated) {
      const existingTarget = await openStore(targetProvider, {
        storagePath: targetMarkdownPath, sqlitePath: targetSqlitePath,
        readonly: targetProvider === "sqlite"
      })
      try {
        const targetSnapshot = await snapshotMemoryStore(existingTarget)
        const comparison = compareSnapshots(sourceSnapshot, targetSnapshot)
        if (!comparison.ok) throw new Error("Existing target verification failed: " + comparison.differences.slice(0, 20).join("; "))
        const health = await existingTarget.healthCheck()
        if (!health.ok) throw new Error("Existing target health check failed")
        const searchVerification = await verifySearchPath(targetProvider, targetPath, existingTarget, sourceSnapshot)
        if (!searchVerification.ok) throw new Error("Existing target search verification failed")
        io.log("Target search verification: " + JSON.stringify(searchVerification))
      } finally {
        await existingTarget.close?.()
      }
    }
    if (!targetAlreadyMigrated) {
      if (targetProvider === "sqlite") {
        stagingStore = new SqliteMemoryStore(stagingPath)
        await stagingStore.initialize()
      } else {
        const stagingStorage = new FilesystemStorage(stagingPath)
        stagingStore = new MarkdownMemoryStore(stagingStorage)
        await stagingStore.initialize()
      }
      const migration = await migrateMemoryStore(sourceStore, stagingStore, { resume: true })
      if (!migration.verified) throw new Error("Migration did not pass hash verification")
      if (targetProvider === "markdown") await renderMarkdownIndexes(stagingStore, stagingPath)
      const searchVerification = await verifySearchPath(targetProvider, stagingPath, stagingStore, sourceSnapshot)
      if (targetProvider === "sqlite") stagingStore.db.pragma("wal_checkpoint(TRUNCATE)")
      io.log("Target search verification: " + JSON.stringify(searchVerification))
      await stagingStore.close()
      stagingStore = null

      if (targetProvider === "sqlite") {
        if (await exists(targetSqlitePath)) {
          const emptyBackup = await uniquePath(targetSqlitePath + ".empty-backup-" + stamp)
          await fs.rename(targetSqlitePath, emptyBackup)
        }
        await fs.rename(stagingPath, targetSqlitePath)
      } else {
        if (await exists(targetMarkdownPath)) throw new Error("Markdown destination appeared during migration; refusing to overwrite it")
        await fs.rename(stagingPath, targetMarkdownPath)
      }
    }

    const pluginOptions = registration.entry.options ||= {}
    pluginOptions.storage ||= {}
    pluginOptions.search ||= {}
    pluginOptions.storage.provider = targetProvider
    pluginOptions.search.provider = targetProvider === "sqlite" ? "fts5" : "markdown"
    if (targetProvider === "sqlite") {
      pluginOptions.storage.sqlitePath = targetSqlitePath
    } else {
      pluginOptions.storagePath = targetMarkdownPath
      pluginOptions.storage.sqlitePath = await uniquePath(sourceSqlitePath + ".next-" + stamp)
    }

    try {
      await writeModeMarker(storagePath, targetProvider, targetProvider === "sqlite" ? targetSqlitePath : targetMarkdownPath)
      if (targetProvider === "markdown") await writeModeMarker(targetMarkdownPath, targetProvider, targetMarkdownPath)
      await writeJsonFileAtomically(configPath, config)
    } catch (error) {
      await writeModeMarker(storagePath, sourceProvider, sourceProvider === "sqlite" ? sourceSqlitePath : storagePath)
      if (targetProvider === "markdown") await fs.rm(path.join(targetMarkdownPath, ".storage-mode.json"), { force: true })
      throw error
    }

    io.log("Migration verified and activated.")
    io.log("Source backup: " + sourceBackup)
    io.log("Configuration backup: " + configBackup)
    io.log("OpenCode restart/reload is required before new sessions use " + targetProvider + ".")
  } catch (error) {
    // Preserve staging data after failures so a verified retry can resume safely.
    throw error
  } finally {
    await stagingStore?.close?.()
  }
}

async function verifySearchPath(provider, root, store, snapshot) {
  const now = new Date()
  const candidates = snapshot.records
    .map((item) => item.record)
    .filter((record) => record.visibility === "shared" && (!record.expiresAt || record.expiresAt > now))
  const search = provider === "sqlite"
    ? { search: (input) => store.searchRecords(input) }
    : new MarkdownSearchProvider(new FilesystemStorage(root), { maxScanFiles: Math.max(5000, snapshot.records.length + 100) })
  const samples = []
  let attempted = 0

  for (const record of candidates) {
    const searchable = [record.title, record.body, ...(record.tags || [])].filter(Boolean).join(" ")
    const terms = searchable.match(/[\p{L}\p{N}]{3,}/gu) || []
    const query = terms.sort((a, b) => b.length - a.length)[0]
    if (!query) continue
    attempted++
    const hits = await search.search({
      query, projectKey: record.projectKey,
      scope: record.projectKey === "global" ? "global" : "project",
      type: record.type, status: record.status, limit: 50
    })
    if (!hits.some((hit) => hit.id === record.id)) {
      throw new Error("Target search verification failed for record " + record.id)
    }
    samples.push({ recordId: record.id, query })
    if (samples.length >= 3) break
  }

  return { ok: attempted === 0 || samples.length > 0, attempted, sampleCount: samples.length, samples }
}

async function renderMarkdownIndexes(store, root) {
  const storage = new FilesystemStorage(root)
  const records = await store.listRecords({ includeExpired: false, visibility: "shared" })
  const projects = new Map()
  for (const record of records) if (record.projectKey !== "global") projects.set(record.projectKey, record.project)
  for (const [key, name] of projects) {
    const projectRecords = records.filter((record) => record.projectKey === key || record.projectKey === "global")
    const conflicts = await store.listConflicts({ projectKey: key, status: "open" })
    const index = await renderProjectIndex(storage, key, name, 4200, new Date(), projectRecords, conflicts)
    await storage.write("projects/" + key + "/INDEX.md", index)
  }
  const globalRecords = records.filter((record) => record.projectKey === "global")
  const globalConflicts = await store.listConflicts({ projectKey: "global", status: "open" })
  const index = await renderGlobalIndex(storage, 3000, new Date(), globalRecords, globalConflicts)
  await storage.write("INDEX.md", index)
}

async function openStore(provider, { storagePath, sqlitePath, readonly = false }) {
  if (provider === "sqlite") {
    const store = new SqliteMemoryStore(sqlitePath, { readonly })
    await store.initialize()
    return store
  }
  return new MarkdownMemoryStore(new FilesystemStorage(storagePath))
}

async function resolvePluginConfiguration(explicitPath) {
  const configPath = await resolveConfigPath(explicitPath)
  const original = await fs.readFile(configPath, "utf8")
  const config = parseOpenCodeConfig(original)
  const arrays = ["plugins", "plugin"].filter((key) => Array.isArray(config[key]))
  const matches = []
  for (const key of arrays) {
    config[key].forEach((entry, index) => {
      const packageName = typeof entry === "string" ? entry : entry?.package
      if (isSharedMemoryPackage(packageName)) matches.push({ key, index, entry })
    })
  }
  if (matches.length !== 1) {
    throw new Error(matches.length
      ? "Multiple OpenCode Shared Memory registrations found. Keep one registration or make the config unambiguous."
      : "OpenCode Shared Memory plugin registration was not found in " + configPath)
  }
  const registration = matches[0]
  if (!registration.entry || typeof registration.entry !== "object" || Array.isArray(registration.entry)) {
    throw new Error("The matching plugin registration must be an object with an options field")
  }
  if (!registration.entry.options || typeof registration.entry.options !== "object") registration.entry.options = {}
  return { config, configPath, registration }
}

async function resolveConfigPath(explicitPath) {
  if (explicitPath) {
    const candidate = resolvePath(explicitPath)
    await fs.access(candidate)
    return candidate
  }
  if (process.env.OPENCODE_CONFIG) {
    const candidate = resolvePath(process.env.OPENCODE_CONFIG)
    await fs.access(candidate)
    return candidate
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
  const candidates = [
    path.join(configHome, "opencode", "opencode.json"),
    path.join(configHome, "opencode", "opencode.jsonc"),
    path.join(os.homedir(), ".opencode", "opencode.json"),
    path.join(os.homedir(), ".opencode", "opencode.jsonc")
  ]
  const found = []
  for (const candidate of candidates) if (await exists(candidate)) found.push(candidate)
  if (found.length !== 1) {
    throw new Error(found.length
      ? "Multiple OpenCode configuration files found. Specify exactly one with --config."
      : "OpenCode configuration not found. Specify it with --config.")
  }
  return found[0]
}

function getOptions(entry) {
  const options = entry.options || {}
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("Plugin options must be an object")
  return options
}
function normalizeProvider(provider) {
  if (!provider || provider === "filesystem" || provider === "files") return "markdown"
  if (provider === "markdown" || provider === "sqlite") return provider
  throw new Error("Unsupported configured storage provider: " + provider)
}
function resolvePath(value) {
  const expanded = String(value || "").replace(/^~(?=$|[\\/])/, os.homedir())
  return path.resolve(expanded)
}
function isSharedMemoryPackage(value) {
  if (typeof value !== "string") return false
  const normalized = value.replace(/^file:\/\//, "").replace(/[?#].*$/, "").replace(/\\/g, "/")
  return normalized === PLUGIN_ID || normalized.endsWith("/" + PLUGIN_ID) || normalized === PLUGIN_ID + "@0.1.0"
}

async function assertModeMarker(storagePath, expectedProvider, expectedStorePath) {
  const marker = await readModeMarker(storagePath)
  if (marker?.provider && marker.provider !== expectedProvider) {
    throw new Error("Storage mode marker says " + marker.provider + " but OpenCode config selects " + expectedProvider + "; refusing to migrate a stale store")
  }
  if (marker?.storePath && expectedStorePath && path.resolve(marker.storePath) !== path.resolve(expectedStorePath)) {
    throw new Error("Storage mode marker points to " + marker.storePath + " but OpenCode config selects " + expectedStorePath + "; refusing to migrate a stale store")
  }
}
async function readModeMarker(storagePath) {
  const content = await new FilesystemStorage(storagePath).read(".storage-mode.json")
  if (!content) return null
  try { return JSON.parse(content) } catch { throw new Error("Storage mode marker is malformed") }
}
async function writeModeMarker(storagePath, provider, storePath) {
  const storage = new FilesystemStorage(storagePath)
  await storage.write(".storage-mode.json", JSON.stringify({
    schema_version: 1, provider,
    storePath: storePath ? path.resolve(storePath) : null,
    updated_at: new Date().toISOString()
  }, null, 2) + "\n")
}
async function assertNoPendingTransactions(storagePath) {
  const files = await new FilesystemStorage(storagePath).list(".transactions")
  const pending = files.filter((file) => file.endsWith(".json"))
  if (pending.length) throw new Error("Pending Markdown transaction journal found; restart OpenCode to recover it before switching")
}
async function copyDirectoryWithoutLocks(source, destination) {
  if (!(await exists(source))) return
  await fs.cp(source, destination, {
    recursive: true,
    errorOnExist: true,
    force: false,
    filter: async (item) => !item.split(path.sep).includes(".locks")
  })
}
async function writeJsonFileAtomically(file, value) {
  const stat = await fs.stat(file)
  const temp = file + "." + process.pid + ".tmp"
  await fs.writeFile(temp, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", mode: stat.mode & 0o777, flag: "wx" })
  await fs.rename(temp, file)
}
async function uniquePath(candidate) {
  let result = candidate, suffix = 1
  while (await exists(result)) result = candidate + "-" + suffix++
  return result
}
async function exists(file) {
  try { await fs.access(file); return true } catch (error) { if (error.code === "ENOENT") return false; throw error }
}
function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")
}
function parseArgs(argv) {
  const args = { command: argv[0], action: argv[1], to: null, config: null, dryRun: false, apply: false }
  for (let index = 2; index < argv.length; index++) {
    const value = argv[index]
    if (value === "--dry-run") args.dryRun = true
    else if (value === "--apply") args.apply = true
    else if (value === "--to") args.to = argv[++index]
    else if (value === "--config") args.config = argv[++index]
    else if (value === "--sqlite-path") args.sqlitePath = argv[++index]
    else if (value === "--markdown-path") args.markdownPath = argv[++index]
    else if (value === "--help" || value === "-h") args.help = true
    else throw new Error("Unknown option: " + value)
  }
  if (args.dryRun && args.apply) throw new Error("Choose either --dry-run or --apply")
  return args
}
function stripJsonComments(input) {
  let output = "", state = "normal", escaped = false
  for (let index = 0; index < input.length; index++) {
    const char = input[index], next = input[index + 1]
    if (state === "string") {
      output += char
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') state = "normal"
    } else if (state === "line") {
      if (char === "\n") { output += "\n"; state = "normal" } else output += " "
    } else if (state === "block") {
      if (char === "*" && next === "/") { output += "  "; index++; state = "normal" }
      else output += char === "\n" ? "\n" : " "
    } else if (char === '"') { output += char; state = "string" }
    else if (char === "/" && next === "/") { output += "  "; index++; state = "line" }
    else if (char === "/" && next === "*") { output += "  "; index++; state = "block" }
    else output += char
  }
  return output
}
function removeTrailingCommas(input) {
  let output = "", inString = false, escaped = false
  for (let index = 0; index < input.length; index++) {
    const char = input[index]
    if (inString) {
      output += char
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
    } else if (char === '"') { output += char; inString = true }
    else if (char === ",") {
      let lookahead = index + 1
      while (/\s/.test(input[lookahead] || "")) lookahead++
      if (input[lookahead] !== "}" && input[lookahead] !== "]") output += char
    } else output += char
  }
  return output
}

function helpText() {
  return [
    "OpenCode Shared Memory storage commands",
    "  opencode-shared-memory storage status [--config <path>]",
    "  opencode-shared-memory storage switch --to sqlite|markdown --dry-run [--config <path>]",
    "  opencode-shared-memory storage switch --to sqlite|markdown --apply [--config <path>]",
    "  opencode-shared-memory storage rollback --dry-run|--apply [--config <path>]",
    "",
    "FTS5 is lexical full-text search, not semantic/vector search. Switching requires restarting OpenCode."
  ].join("\n")
}

export function parseOpenCodeConfig(source) {
  return JSON.parse(removeTrailingCommas(stripJsonComments(source)))
}
