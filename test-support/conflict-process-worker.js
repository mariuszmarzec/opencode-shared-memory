import readline from "node:readline"
import pluginDefinition from "../src/index.js"

const setupPlugin = pluginDefinition.setup || pluginDefinition.default?.setup
const [storagePath, sqlitePath, workspace] = process.argv.slice(2)
if (!storagePath || !sqlitePath || !workspace) throw new Error("storagePath, sqlitePath and workspace are required")

const tools = new Map()
const hooks = new Map()
let latestUserMessage = null
const ctx = {
  options: {
    storagePath,
    storage: { provider: "sqlite", sqlitePath },
    search: { provider: "fts5", maxResults: 8 },
    context: { injectProjectIndex: true, injectGlobalIndex: false, autoRetrieveResults: 2 },
    privacy: { excludeAgents: [], excludeDirectoryPatterns: [] }
  },
  location: { directory: workspace },
  app: { log: async () => {} },
  session: {
    get: async () => ({ data: { directory: workspace, agent: "builder" } }),
    hook: async (name, callback) => { hooks.set(name, callback); return { dispose() {} } },
    context: async () => latestUserMessage
      ? [{ id: "latest-user-command", type: "user", text: latestUserMessage }]
      : []
  },
  permission: { assert: async () => {} },
  tool: {
    transform: async (callback) => callback({
      namespace() {},
      add(definition) { tools.set(definition.name, definition) }
    })
  },
  event: {
    subscribe: ({ signal }) => ({
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (signal.aborted) return Promise.resolve({ done: true })
            return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ done: true }), { once: true }))
          }
        }
      }
    })
  },
  experimental: { generate: { text: async () => ({ text: "{}" }) } }
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n")
}

let cleanup
try {
  cleanup = await setupPlugin.call(pluginDefinition, ctx)
  send({ ready: true })
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of input) {
    const request = JSON.parse(line)
    try {
      let result
      if (request.op === "read-conflict") {
        const response = await tools.get("conflicts").execute(
          { id: request.conflictId }, { sessionID: "conflict-process-session" }
        )
        result = JSON.parse(response.content)
      } else if (request.op === "resolve") {
        latestUserMessage = typeof request.userMessage === "string" ? request.userMessage : null
        result = await tools.get("resolve_conflict").execute(
          request.input, {
            sessionID: "conflict-process-session",
            agent: "builder",
            messageID: "worker-user-confirmed-tool-message",
            id: "worker-user-confirmed-tool-call"
          }
        )
      } else if (request.op === "context") {
        const event = {
          sessionID: "fresh-session-after-restart",
          messages: [{ role: "user", text: request.prompt || "SQLite" }],
          system: []
        }
        await hooks.get("context")(event)
        result = event.system.map((item) => item.text).join("\n")
      } else if (request.op === "shutdown") {
        await cleanup()
        cleanup = null
        send({ id: request.id, ok: true, result: { closed: true } })
        break
      } else {
        throw new Error("Unsupported operation: " + request.op)
      }
      send({ id: request.id, ok: true, result })
    } catch (error) {
      send({ id: request.id, ok: false, error: error.message || String(error) })
    }
  }
} catch (error) {
  process.stderr.write((error.stack || String(error)) + "\n")
  process.exitCode = 1
} finally {
  if (cleanup) await cleanup().catch((error) => process.stderr.write("Cleanup failed: " + error.message + "\n"))
}
