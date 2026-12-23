import os from "node:os"
import path from "node:path"

const DEFAULTS = Object.freeze({
  enabled: true,
  storagePath: "~/.local/share/opencode/shared-memory",
  storage: { provider: "filesystem" },
  search: { provider: "files", maxResults: 8, maxScanFiles: 5000 },
  llm: {
    provider: "opencode", providerID: "", modelID: "",
    maxInputChars: 14000, maxOutputTokens: 1800, timeoutMs: 30000
  },
  retention: {
    sessionSummariesDays: 30,
    discoveriesDays: 180,
    unresolvedDays: 30,
    proposedDecisionsDays: 90,
    cleanupIntervalHours: 12
  },
  privacy: {
    excludeAgents: ["manul"], excludeDirectoryPatterns: [],
    privateMarkerFiles: [".opencode-shared-memory-private"],
    excludeProjectKeys: [], excludeIfParentExcluded: true
  },
  context: {
    maxIndexChars: 4200, maxRetrievedChars: 1100, autoRetrieveResults: 2,
    taskAwareRetrieval: true,
    injectGlobalIndex: true, injectProjectIndex: true
  },
  capture: {
    enabled: true, includeFailedExecutions: true, minConversationChars: 120,
    maxMessages: 24, maxMessageChars: 6000
  }
})

function clone(value) {
  if (Array.isArray(value)) return value.map(clone)
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]))
  }
  return value
}

function merge(base, override) {
  const output = clone(base)
  for (const [key, value] of Object.entries(override || {})) {
    if (value && typeof value === "object" && !Array.isArray(value) &&
        output[key] && typeof output[key] === "object" && !Array.isArray(output[key])) {
      output[key] = merge(output[key], value)
    } else {
      output[key] = Array.isArray(value) ? [...value] : value
    }
  }
  return output
}

export function expandHome(input) {
  if (typeof input !== "string") return input
  if (input === "~") return os.homedir()
  if (/^~[\\/]/.test(input)) return path.join(os.homedir(), input.slice(2))
  return input
}

export function resolveOptions(input = {}) {
  const options = merge(DEFAULTS, input)
  options.storagePath = path.resolve(expandHome(options.storagePath))
  const storageProvider = options.storage?.provider || "filesystem"
  options.storage.provider = storageProvider === "filesystem" ? "markdown" : storageProvider
  if (!["markdown", "sqlite"].includes(options.storage.provider)) throw new TypeError("storage.provider must be markdown or sqlite")
  if (options.storage.provider === "sqlite") {
    options.storage.sqlitePath = path.resolve(expandHome(options.storage.sqlitePath || path.join(options.storagePath, "shared-memory.sqlite")))
    if (options.search.provider === "files" || options.search.provider === "markdown") options.search.provider = "fts5"
    if (options.search.provider !== "fts5") throw new TypeError("SQLite storage requires search.provider = fts5")
  } else {
    if (options.search.provider === "files") options.search.provider = "markdown"
    if (options.search.provider === "fts5") throw new TypeError("search.provider = fts5 requires storage.provider = sqlite")
  }
  options.search.maxResults = clamp(options.search.maxResults, 1, 50, 8)
  options.search.maxScanFiles = clamp(options.search.maxScanFiles, 100, 50000, 5000)
  options.llm.maxInputChars = clamp(options.llm.maxInputChars, 2500, 50000, 14000)
  options.llm.maxOutputTokens = clamp(options.llm.maxOutputTokens, 200, 8000, 1800)
  options.llm.timeoutMs = clamp(options.llm.timeoutMs, 1000, 120000, 30000)
  options.context.maxIndexChars = clamp(options.context.maxIndexChars, 500, 30000, 4200)
  options.context.maxRetrievedChars = clamp(options.context.maxRetrievedChars, 200, 10000, 1100)
  options.context.autoRetrieveResults = clamp(options.context.autoRetrieveResults, 0, 10, 2)
  options.capture.maxMessages = clamp(options.capture.maxMessages, 2, 100, 24)
  options.capture.maxMessageChars = clamp(options.capture.maxMessageChars, 300, 20000, 6000)

  if (!options.retention || typeof options.retention !== "object" || Array.isArray(options.retention)) {
    options.retention = clone(DEFAULTS.retention)
  }
  // 0, null and "never" mean that the category does not expire automatically.
  for (const key of ["sessionSummariesDays", "discoveriesDays", "unresolvedDays", "proposedDecisionsDays"]) {
    options.retention[key] = normalizeRetentionDays(options.retention[key], DEFAULTS.retention[key])
  }
  options.retention.cleanupIntervalHours = clamp(options.retention.cleanupIntervalHours, 1, 720, 24)
  return options
}

function normalizeRetentionDays(value, fallback) {
  if (value === 0 || value === "0" || value === null || value === "never") return 0
  return Math.floor(clamp(value, 1, 36500, fallback))
}

function clamp(value, min, max, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback
}

export { DEFAULTS }
