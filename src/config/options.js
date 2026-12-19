import os from "node:os"
import path from "node:path"

const DEFAULTS = Object.freeze({
  enabled: true,
  storagePath: "~/.local/share/opencode/shared-memory",
  storage: { provider: "filesystem" },
  search: { provider: "files", maxResults: 8, maxScanFiles: 5000 },
  llm: {
    provider: "opencode",
    providerID: "",
    modelID: "",
    maxInputChars: 14000,
    maxOutputTokens: 1800,
    timeoutMs: 30000
  },
  retention: {
    sessionSummariesDays: 60,
    discoveriesDays: 60,
    unresolvedDays: 60,
    cleanupIntervalHours: 24
  },
  privacy: {
    excludeAgents: ["manul"],
    excludeDirectoryPatterns: [],
    privateMarkerFiles: [".opencode-shared-memory-private"],
    excludeProjectKeys: [],
    excludeIfParentExcluded: true
  },
  context: {
    maxIndexChars: 4200,
    maxRetrievedChars: 1100,
    autoRetrieveResults: 2,
    injectGlobalIndex: true,
    injectProjectIndex: true
  },
  capture: {
    enabled: true,
    includeFailedExecutions: true,
    minConversationChars: 120,
    maxMessages: 24,
    maxMessageChars: 6000
  }
})

function merge(base, override) {
  const output = { ...base }
  for (const [key, value] of Object.entries(override || {})) {
    if (value && typeof value === "object" && !Array.isArray(value) && base[key] && typeof base[key] === "object") {
      output[key] = merge(base[key], value)
    } else {
      output[key] = value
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
  return options
}

function clamp(value, min, max, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback
}

export { DEFAULTS }
