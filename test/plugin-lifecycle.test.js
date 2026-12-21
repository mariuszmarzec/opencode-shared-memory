import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import pluginDefinition from "../src/index.js"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { MarkdownMemoryStore } from "../src/providers/storage/markdown-memory-store.js"
import { SqliteMemoryStore } from "../src/providers/storage/sqlite-memory-store.js"

const setupPlugin = pluginDefinition.setup || pluginDefinition.default?.setup
assert.equal(typeof setupPlugin, "function", "plugin exports a V2 setup definition")

async function host(t, provider, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-plugin-e2e-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const project = path.join(root, "synthetic-project")
  const storagePath = path.join(root, "memory")
  const sqlitePath = path.join(root, "memory.sqlite")
  await fs.mkdir(project, { recursive: true })

  const hooks = new Map(), tools = new Map(), logs = []
  const captureWaiters = [], failureWaiters = []
  const waiters = (queue) => new Promise((resolve) => queue.push(resolve))
  const streamState = { value: null, types: [] }
  const contextMessages = [
    { role: "user", text: "For this synthetic lifecycle integration test, preserve the project constraint about the shared memory store and keep the searchable token stable across separate OpenCode sessions." },
    { role: "assistant", text: "The test host records a deterministic constraint. It must remain available to a second independent tool invocation and context injection." }
  ]
  const outputForPrompt = (prompt) => {
    const snapshot = /second snapshot/i.test(prompt) ? "Second snapshot" : /third snapshot/i.test(prompt) ? "Third snapshot" : /first snapshot/i.test(prompt) ? "First snapshot" : "Plugin lifecycle record"
    return JSON.stringify({
      summary: "",
      decisions: [],
      constraints: [{ title: snapshot, detail: "Synthetic lifecycle memory contains the searchable token lifecycle-token and is shared across isolated sessions.", tags: ["synthetic", "lifecycle"] }],
      discoveries: [], unresolved: [], rejectedApproaches: []
    })
  }
  let contextFactory = overrides.contextFactory || (async () => contextMessages)
  let generateFactory = overrides.generateFactory || (async (prompt) => ({ text: outputForPrompt(prompt) }))
  const eventStream = createEventStream()
  const ctx = {
    options: {
      storagePath,
      storage: provider === "sqlite"
        ? { provider: "sqlite", sqlitePath }
        : { provider: "markdown" },
      search: { provider: provider === "sqlite" ? "fts5" : "markdown", maxResults: 8, maxScanFiles: 5000 },
      llm: { providerID: "synthetic-provider", modelID: "synthetic-model", timeoutMs: 5000 },
      capture: { minConversationChars: 80 },
      ...overrides.options
    },
    location: { directory: project },
    app: {
      log: async ({ body }) => {
        logs.push(body)
        if (body.message === "Memory capture finished") captureWaiters.shift()?.(body)
        if (body.level === "error") failureWaiters.shift()?.(body)
      }
    },
    session: {
      get: async () => ({ data: { directory: project, agent: "builder" } }),
      hook: async (name, callback) => { hooks.set(name, callback); return { dispose() {} } },
      context: async () => contextFactory()
    },
    tool: {
      transform: async (callback) => callback({
        namespace() {},
        add(definition) { tools.set(definition.name, definition) }
      })
    },
    event: {
      subscribe: ({ signal, types }) => {
        streamState.types = types
        streamState.value = eventStream
        signal.addEventListener("abort", () => eventStream.close(), { once: true })
        return eventStream
      }
    },
    experimental: {
      generate: {
        text: async ({ prompt }) => generateFactory(prompt)
      }
    }
  }
  const cleanup = await setupPlugin.call(pluginDefinition, ctx)
  return {
    root, project, storagePath, sqlitePath, ctx, hooks, tools, logs, streamState,
    nextCapture: () => waiters(captureWaiters),
    nextFailure: () => waiters(failureWaiters),
    push: (type, data = {}) => eventStream.push({ type, data }),
    setContextFactory: (fn) => { contextFactory = fn },
    setGenerateFactory: (fn) => { generateFactory = fn },
    cleanup
  }
}

function createEventStream() {
  let queue = [], waiters = [], closed = false, consumed = 0, consumedWaiters = []
  const notifyConsumed = () => {
    for (const waiter of [...consumedWaiters]) {
      if (consumed >= waiter.count) {
        consumedWaiters = consumedWaiters.filter((item) => item !== waiter)
        waiter.resolve()
      }
    }
  }
  return {
    push(value) {
      if (closed) return
      const waiter = waiters.shift()
      if (waiter) { consumed++; waiter({ value, done: false }); notifyConsumed() }
      else queue.push(value)
    },
    waitConsumed(count) {
      if (consumed >= count) return Promise.resolve()
      return new Promise((resolve) => consumedWaiters.push({ count, resolve }))
    },
    get isClosed() { return closed },
    close() {
      closed = true
      for (const waiter of waiters.splice(0)) waiter({ done: true })
    },
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          if (queue.length) {
            consumed++
            const value = queue.shift()
            notifyConsumed()
            return Promise.resolve({ value, done: false })
          }
          if (closed) return Promise.resolve({ done: true })
          return new Promise((resolve) => waiters.push(resolve))
        }
      }
    }
  }
}

async function persistedRecords(harness, provider) {
  if (provider === "sqlite") {
    const store = new SqliteMemoryStore(harness.sqlitePath, { readonly: true })
    await store.initialize()
    try { return await store.listRecords({ includeExpired: true, visibility: null }) }
    finally { await store.close() }
  }
  const store = new MarkdownMemoryStore(new FilesystemStorage(harness.storagePath))
  await store.initialize()
  try { return await store.listRecords({ includeExpired: true, visibility: null }) }
  finally { await store.close() }
}

for (const provider of ["markdown", "sqlite"]) {
  test("real OpenCode plugin setup, tools, context hook, event capture and teardown (" + provider + ")", async (t) => {
    const h = await host(t, provider)
    assert.ok(h.streamState.types.includes("session.execution.succeeded"))
    assert.ok(h.hooks.has("context"))
    for (const name of ["search", "read", "conflicts", "resolve_conflict"]) assert.ok(h.tools.has(name))

    h.push("session.created", { sessionID: "synthetic-session" })
    const finished = h.nextCapture()
    h.push("session.execution.succeeded", { sessionID: "synthetic-session" })
    await finished

    const search = await h.tools.get("search").execute(
      { query: "lifecycle-token", scope: "project" }, { sessionID: "synthetic-session" }
    )
    assert.match(search.content, /Plugin lifecycle record/)
    const id = search.content.match(/id: ([a-z0-9._-]+)/i)?.[1]
    assert.ok(id)
    const read = await h.tools.get("read").execute(
      { id }, { sessionID: "synthetic-session" }
    )
    assert.match(read.content, /lifecycle-token/)

    const contextEvent = { sessionID: "synthetic-session", messages: [
      { role: "user", text: "Find the lifecycle-token memory record for this project." }
    ], system: [] }
    await h.hooks.get("context")(contextEvent)
    assert.match(contextEvent.system.map((item) => item.text).join("\n"), /Plugin lifecycle record/)
    assert.equal((await persistedRecords(h, provider)).length, 1)

    await h.cleanup()
    assert.equal(h.streamState.value.isClosed, true)
  })

  test("plugin retries session context failures without losing a capture (" + provider + ")", { timeout: 10000 }, async (t) => {
    let calls = 0, markContextStarted
    const contextStarted = new Promise((resolve) => { markContextStarted = resolve })
    const h = await host(t, provider, {
      contextFactory: async () => {
        calls++
        if (calls === 1) { markContextStarted(); throw new Error("synthetic session-context rejection") }
        return [
          { role: "user", text: "Please retain the synthetic lifecycle-token constraint after the first context request fails." },
          { role: "assistant", text: "The retry should write one canonical record, not mark the first failed attempt as complete." }
        ]
      }
    })
    h.push("session.created", { sessionID: "retry-session" })
    const failed = h.nextFailure()
    h.push("session.execution.succeeded", { sessionID: "retry-session" })
    await h.streamState.value.waitConsumed(2)
    await contextStarted
    const failure = await failed
    assert.match(failure.message, /synthetic session-context rejection/)
    assert.equal(calls, 1)
    const finished = h.nextCapture()
    h.push("session.execution.succeeded", { sessionID: "retry-session" })
    await finished
    const records = await persistedRecords(h, provider)
    assert.equal(records.length, 1)
    assert.match(records[0].body, /lifecycle-token/)
    await h.cleanup()
  })
}

test("two terminal events are serialized without coalescing; shutdown drains pending capture", { timeout: 30000 }, async (t) => {
  for (const provider of ["markdown", "sqlite"]) {
    let contextCalls = 0, releaseFirst, releaseThird, markFirst, markThird
    const firstStarted = new Promise((resolve) => { markFirst = resolve })
    const thirdStarted = new Promise((resolve) => { markThird = resolve })
    const firstGate = new Promise((resolve) => { releaseFirst = resolve })
    const thirdGate = new Promise((resolve) => { releaseThird = resolve })
    const h = await host(t, provider, {
      contextFactory: async () => {
        contextCalls++
        const sequence = contextCalls
        if (sequence === 1) { markFirst(); await firstGate }
        if (sequence === 3) { markThird(); await thirdGate }
        const label = sequence === 1 ? "first snapshot" : sequence === 2 ? "second snapshot" : "third snapshot"
        return [
          { role: "user", text: "Capture " + label + " with lifecycle-token in its unique synthetic context." },
          { role: "assistant", text: "The plugin must serialize this " + label + " without replacing any previous event." }
        ]
      }
    })
    h.push("session.created", { sessionID: "parallel-session-" + provider })
    const captureOne = h.nextCapture(), captureTwo = h.nextCapture()
    h.push("session.execution.succeeded", { sessionID: "parallel-session-" + provider })
    await firstStarted
    h.push("session.execution.succeeded", { sessionID: "parallel-session-" + provider })
    await h.streamState.value.waitConsumed(3)
    releaseFirst()
    await Promise.all([captureOne, captureTwo])
    const captureThree = h.nextCapture()
    h.push("session.execution.succeeded", { sessionID: "parallel-session-" + provider })
    await thirdStarted
    const shutdown = h.cleanup()
    releaseThird()
    await Promise.all([captureThree, shutdown])
    const records = await persistedRecords(h, provider)
    const titles = new Set(records.map((record) => record.title))
    assert.ok(titles.has("First snapshot"), provider + " retained first terminal event")
    assert.ok(titles.has("Second snapshot"), provider + " retained second terminal event")
    assert.ok(titles.has("Third snapshot"), provider + " drained pending shutdown capture")
    assert.equal(contextCalls, 3)
  }
})
