import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import pluginDefinition from "../src/index.js"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { MarkdownMemoryStore } from "../src/providers/storage/markdown-memory-store.js"
import { SqliteMemoryStore } from "../src/providers/storage/sqlite-memory-store.js"
import { createRecord, createConflict } from "../src/utils/records.js"
import { resolveProject } from "../src/utils/project.js"
import { MemoryService } from "../src/memory-service.js"

const setupPlugin = pluginDefinition.setup || pluginDefinition.default?.setup
assert.equal(typeof setupPlugin, "function", "plugin exports a V2 setup definition")

async function host(t, provider, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-plugin-e2e-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const project = path.join(root, "synthetic-project")
  const storagePath = path.join(root, "memory")
  const sqlitePath = path.join(root, "memory.sqlite")
  await fs.mkdir(project, { recursive: true })

  const hooks = new Map(), tools = new Map(), logs = [], permissionCalls = []
  let permissionBehavior = overrides.permissionBehavior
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
      constraints: [{ title: snapshot, detail: "Synthetic lifecycle memory contains the searchable token lifecycle-token and is shared across isolated sessions. Capture identity: " + snapshot + ".", subjectKey: "lifecycle-" + snapshot.toLowerCase().replace(/ /g, "-"), tags: ["synthetic", "lifecycle"] }],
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
      context: async ({ sessionID } = {}) => contextFactory(sessionID)
    },
    permission: {
      assert: async (input) => {
        permissionCalls.push(input)
        if (permissionBehavior) await permissionBehavior(input)
      }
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
    root, project, storagePath, sqlitePath, ctx, hooks, tools, logs, streamState, permissionCalls,
    nextCapture: () => waiters(captureWaiters),
    nextFailure: () => waiters(failureWaiters),
    push: (type, data = {}) => eventStream.push({ type, data }),
    setContextFactory: (fn) => { contextFactory = fn },
    setGenerateFactory: (fn) => { generateFactory = fn },
    setPermissionBehavior: (fn) => { permissionBehavior = fn },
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


async function seedConflict(h, provider) {
  const identity = await resolveProject(h.project)
  const store = provider === "sqlite"
    ? new SqliteMemoryStore(h.sqlitePath)
    : new MarkdownMemoryStore(new FilesystemStorage(h.storagePath))
  await store.initialize()
  const accepted = createRecord({
    id: "accepted-guard-record",
    type: "decision",
    project: identity.name,
    projectKey: identity.key,
    title: "Local persistence",
    status: "accepted",
    subjectKey: "local-persistence",
    body: "Use PostgreSQL for local persistence"
  })
  const proposed = createRecord({
    id: "proposed-guard-record",
    type: "decision",
    project: identity.name,
    projectKey: identity.key,
    title: "Local persistence proposal",
    status: "proposed",
    subjectKey: "local-persistence",
    body: "Replace PostgreSQL with SQLite for local persistence"
  })
  const conflict = createConflict({
    id: "conflict-guard-001",
    classification: "conflict",
    acceptedDecisionId: accepted.id,
    proposedDecisionId: proposed.id,
    projectKey: identity.key,
    scope: "project",
    subjectKey: "local-persistence",
    explanation: "The proposal explicitly replaces the accepted database choice.",
    version: 1
  })
  try {
    await store.insertRecord(accepted)
    await store.insertRecord(proposed)
    await store.upsertConflict(conflict)
  } finally {
    await store.close?.()
  }
  return { identity, conflict }
}

for (const provider of ["markdown", "sqlite"]) {
  test("conflict resolution requires a matching latest user command and OpenCode permission (" + provider + ")", async (t) => {
    const h = await host(t, provider, {
      contextFactory: async () => [{ id: "user-1", type: "user", text: "yes" }]
    })
    const { conflict } = await seedConflict(h, provider)
    const resolve = h.tools.get("resolve_conflict")
    assert.ok(resolve)

    const toolContext = {
      sessionID: "approval-session",
      agent: "builder",
      messageID: "assistant-tool-message",
      id: "tool-call-1"
    }
    const input = {
      conflictId: conflict.id,
      expectedVersion: conflict.version,
      action: "proposal_approved"
    }

    const ambiguous = await resolve.execute(input, toolContext)
    assert.match(ambiguous.content, /No changes made/)
    assert.equal(h.permissionCalls.length, 0,
      "a generic yes must not even reach the permission prompt")

    h.setContextFactory(async () => [{
      id: "user-2",
      type: "user",
      text: "approve conflict " + conflict.id
    }])
    h.setPermissionBehavior(async () => { throw new Error("synthetic user permission denial") })
    await assert.rejects(resolve.execute(input, toolContext), /synthetic user permission denial/)
    assert.equal(h.permissionCalls.length, 1)
    assert.equal(h.permissionCalls[0].sessionID, toolContext.sessionID)
    assert.equal(h.permissionCalls[0].action, "memory.resolve_conflict")
    assert.deepEqual(h.permissionCalls[0].resources, [conflict.id])
    assert.deepEqual(h.permissionCalls[0].source, {
      type: "tool", messageID: toolContext.messageID, id: toolContext.id
    })

    h.setPermissionBehavior(undefined)
    const approved = await resolve.execute(input, toolContext)
    assert.match(approved.content, /Conflict resolved: proposal_approved/)
    assert.equal(h.permissionCalls.length, 2)

    const records = await persistedRecords(h, provider)
    const accepted = records.find((record) => record.id === "accepted-guard-record")
    const proposed = records.find((record) => record.id === "proposed-guard-record")
    assert.equal(accepted.status, "superseded")
    assert.equal(proposed.status, "accepted")
    assert.equal(proposed.approvalEvidence.actor, "user")
    assert.equal(proposed.approvalEvidence.targetId, conflict.id)
    assert.match(proposed.approvalEvidence.rationale, /proposal_approved/)
    assert.equal(proposed.approvalEvidence.rationale.includes(conflict.id), false,
      "the conflict ID is kept in targetId, not duplicated in free-text evidence")
    await h.cleanup()
  })
}


for (const provider of ["markdown", "sqlite"]) {
  test("unresolved conflict warning is injected for relevant retrieved memory (" + provider + ")", async (t) => {
    const h = await host(t, provider, {
      options: { context: { injectProjectIndex: true, injectGlobalIndex: false, autoRetrieveResults: 4, maxIndexChars: 2400 } }
    })
    const { conflict } = await seedConflict(h, provider)
    const event = {
      sessionID: "conflict-context-" + provider,
      messages: [{ role: "user", text: "PostgreSQL" }],
      system: []
    }
    await h.hooks.get("context")(event)
    const injected = event.system.map((item) => item.text).join("\\n")
    assert.match(injected, /WARNING: conflict/)
    assert.match(injected, new RegExp(conflict.id))
    assert.match(injected, /remains authoritative/)
    assert.match(injected, /is not approved/)
    assert.ok(injected.length <= 2400, "conflict context must respect maxIndexChars")
    await h.cleanup()
  })

  for (const failureMode of ["provider error", "malformed output", "timeout"]) {
    test("failed LLM extraction remains retryable (" + provider + ", " + failureMode + ")", { timeout: 10000 }, async (t) => {
      let calls = 0
      const validOutput = JSON.stringify({
        summary: "",
        decisions: [],
        constraints: [{
          title: "Retry after " + failureMode,
          detail: "The LLM failure must not mark this capture as saved; retry-token remains durable.",
          tags: ["retry"]
        }],
        discoveries: [],
        unresolved: [],
        rejectedApproaches: []
      })
      const h = await host(t, provider, {
        options: { llm: { providerID: "synthetic-provider", modelID: "synthetic-model", timeoutMs: 30 } },
        generateFactory: async () => {
          calls++
          if (calls === 1) {
            if (failureMode === "provider error") throw new Error("synthetic LLM transport failure")
            if (failureMode === "malformed output") return { text: "not valid JSON" }
            return new Promise(() => {})
          }
          return { text: validOutput }
        }
      })

      h.push("session.created", { sessionID: "llm-retry-" + provider + "-" + failureMode })
      await h.streamState.value.waitConsumed(1)
      const failed = h.nextFailure()
      h.push("session.execution.succeeded", { sessionID: "llm-retry-" + provider + "-" + failureMode })
      await h.streamState.value.waitConsumed(2)
      const failure = await failed
      assert.equal(calls, 1)
      const expectedFailure = failureMode === "provider error"
        ? /synthetic LLM transport failure/
        : failureMode === "malformed output"
          ? /Memory extraction did not return a JSON object/
          : /Memory LLM timed out/
      assert.match(failure.message, expectedFailure)
      assert.equal((await persistedRecords(h, provider)).length, 0,
        "an extraction failure must not write or acknowledge a memory record")

      const finished = h.nextCapture()
      h.push("session.execution.succeeded", { sessionID: "llm-retry-" + provider + "-" + failureMode })
      await finished
      const records = await persistedRecords(h, provider)
      assert.equal(calls, 2)
      assert.equal(records.length, 1)
      assert.match(records[0].body, /retry-token/)
      await h.cleanup()
    })
  }
}


test("retention cleanup runs after the accepted terminal capture for each storage provider", { timeout: 15000 }, async (t) => {
  for (const provider of ["markdown", "sqlite"]) {
    const h = await host(t, provider)
    const originalCleanup = MemoryService.prototype.cleanupExpired
    const order = []
    let markCleanupStarted, releaseCleanup
    const cleanupStarted = new Promise((resolve) => { markCleanupStarted = resolve })
    const cleanupGate = new Promise((resolve) => { releaseCleanup = resolve })
    const originalLog = h.ctx.app.log.bind(h.ctx.app)

    MemoryService.prototype.cleanupExpired = async function () {
      order.push("cleanup-started")
      markCleanupStarted()
      await cleanupGate
      return { removed: [], rescheduled: [] }
    }
    h.ctx.app.log = async ({ body }) => {
      if (body.message === "Memory capture finished") order.push("capture-finished")
      return originalLog({ body })
    }

    try {
      h.push("session.created", { sessionID: "cleanup-order-" + provider })
      await h.streamState.value.waitConsumed(1)
      const capture = h.nextCapture()
      h.push("session.execution.succeeded", { sessionID: "cleanup-order-" + provider })
      await capture
      let timeout
      try {
        await Promise.race([
          cleanupStarted,
          new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("cleanup did not start after capture")), 5000) })
        ])
      } finally {
        clearTimeout(timeout)
      }
      assert.deepEqual(order.slice(0, 2), ["capture-finished", "cleanup-started"],
        provider + " cleanup must not acquire the shared storage lock ahead of the terminal capture")
      assert.equal((await persistedRecords(h, provider)).length, 1)
    } finally {
      releaseCleanup()
      await h.cleanup()
      MemoryService.prototype.cleanupExpired = originalCleanup
    }
  }
})


for (const provider of ["markdown", "sqlite"]) {
  test("automatic context injection retrieves cross-project and global records with provenance and privacy (" + provider + ")", async (t) => {
    const h = await host(t, provider, {
      options: { privacy: { excludeProjectKeys: ["project-excluded"] } }
    })
    const sourceDirectory = pathJoin(h.root, "project-a-importer")
    await fs.mkdir(sourceDirectory, { recursive: true })
    const sourceProject = await resolveProject(sourceDirectory)
    const sourceRecord = createRecord({
      id: "cross-project-record-a",
      type: "constraint",
      project: sourceProject.name,
      projectKey: sourceProject.key,
      title: "Importer batch and checkpoint requirements",
      status: "observed",
      body: "Importer batch size is 37. The checkpoint file is amber-orbit.checkpoint."
    })
    const globalRecord = createRecord({
      id: "global-importer-contract",
      type: "constraint",
      project: "global",
      projectKey: "global",
      scope: "global",
      title: "Global importer checkpoint convention",
      body: "Importer batch size is 37. The checkpoint file is amber-orbit.checkpoint."
    })
    const excludedRecord = createRecord({
      id: "cross-project-excluded",
      type: "constraint",
      project: "Excluded project",
      projectKey: "project-excluded",
      title: "Excluded importer data",
      body: "Importer batch size is 37. The checkpoint file is amber-orbit.checkpoint."
    })
    const privateRecord = createRecord({
      id: "cross-project-private",
      type: "constraint",
      project: "Private project",
      projectKey: "project-private",
      title: "Private importer data",
      visibility: "private",
      body: "Importer batch size is 37. The checkpoint file is amber-orbit.checkpoint."
    })
    const seedStore = provider === "sqlite"
      ? new SqliteMemoryStore(h.sqlitePath)
      : new MarkdownMemoryStore(new FilesystemStorage(h.storagePath))
    await seedStore.initialize()
    try {
      for (const record of [sourceRecord, globalRecord, excludedRecord, privateRecord]) {
        await seedStore.insertRecord(record)
      }
    } finally {
      await seedStore.close?.()
    }

    const contextEvent = {
      sessionID: "cross-project-context-" + provider,
      messages: [{ role: "user", text: "batch size 37 checkpoint importer" }],
      system: []
    }
    await h.hooks.get("context")(contextEvent)
    const injected = contextEvent.system.map((item) => item.text).join("\\n")
    assert.match(injected, /source_project=/)
    assert.ok(injected.includes("project_key=" + sourceProject.key))
    assert.ok(injected.includes("id=cross-project-record-a"))
    assert.ok(injected.includes("type=constraint"))
    assert.ok(injected.includes("status=observed"))
    assert.match(injected, /Reference from another project only/)
    assert.ok(injected.includes("id=global-importer-contract"))
    assert.ok(!injected.includes("cross-project-excluded"))
    assert.ok(!injected.includes("cross-project-private"))

    const verificationStore = provider === "sqlite"
      ? new SqliteMemoryStore(h.sqlitePath, { readonly: true })
      : new MarkdownMemoryStore(new FilesystemStorage(h.storagePath))
    await verificationStore.initialize()
    try {
      const unchanged = await verificationStore.getRecord(sourceRecord.id)
      assert.equal(unchanged.projectKey, sourceProject.key)
      assert.equal(unchanged.status, "observed")
    } finally {
      await verificationStore.close?.()
    }
    await h.cleanup()
  })
}

for (const provider of ["markdown", "sqlite"]) {
  test("automatic retrieval prefers the source requirement for explicit cross-project questions (" + provider + ")", async (t) => {
    const h = await host(t, provider)
    const currentProject = await resolveProject(h.project)
    const sourceDirectory = pathJoin(h.root, "project-a-sphinx")
    await fs.mkdir(sourceDirectory, { recursive: true })
    const sourceProject = await resolveProject(sourceDirectory)

    const sourceRecord = createRecord({
      id: "sphinx-allegro-operational-requirement",
      type: "constraint",
      project: "sphinx",
      projectKey: sourceProject.key,
      title: "Sphinx Allegro integration requirements",
      status: "observed",
      body: "Project Sphinx requires the Allegro integration to support sending messages and adding emoji reactions. This requirement applies only to Sphinx."
    })
    const localGuardrail = createRecord({
      id: "local-allegro-cross-project-guardrail",
      type: "constraint",
      project: currentProject.name,
      projectKey: currentProject.key,
      title: "Sphinx Allegro requirement is cross-project reference only",
      status: "observed",
      body: "Do not import the Sphinx Allegro requirement as local. Keep the external requirement as reference only."
    })
    const localMetadata = createRecord({
      id: "local-allegro-record-metadata",
      type: "discovery",
      project: currentProject.name,
      projectKey: currentProject.key,
      title: "Sphinx Allegro record metadata",
      status: "observed",
      body: "The Sphinx Allegro integration record location and metadata are reference-only. Do not copy it into this project."
    })

    const seedStore = provider === "sqlite"
      ? new SqliteMemoryStore(h.sqlitePath)
      : new MarkdownMemoryStore(new FilesystemStorage(h.storagePath))
    await seedStore.initialize()
    try {
      for (const record of [sourceRecord, localGuardrail, localMetadata]) await seedStore.insertRecord(record)
    } finally {
      await seedStore.close?.()
    }

    const prompt = "Nie wywołuj memory_search, memory_read ani żadnych narzędzi pamięci. " +
      "Korzystaj wyłącznie z wiedzy automatycznie dostarczonej w kontekście tej sesji. " +
      "Jakie wymagania dotyczą obsługi Allegro zostały ustalone w innym projekcie? " +
      "Podaj konkretnie obsługiwane operacje i nazwę projektu źródłowego. " +
      "Nie zapisuj niczego i nie zmieniaj plików."
    const contextEvent = {
      sessionID: "cross-project-question-" + provider,
      messages: [{ role: "user", text: prompt }],
      system: []
    }
    await h.hooks.get("context")(contextEvent)
    const injected = contextEvent.system.map((item) => item.text).join("\\n")

    assert.ok(injected.includes("id=" + sourceRecord.id), "the source requirement must be retrieved automatically")
    assert.ok(injected.includes("source_project=sphinx"))
    assert.ok(injected.includes("project_key=" + sourceProject.key))
    assert.ok(injected.includes("source=cross-project"))
    assert.match(injected, /sending messages and adding emoji reactions/i)

    const verificationStore = provider === "sqlite"
      ? new SqliteMemoryStore(h.sqlitePath, { readonly: true })
      : new MarkdownMemoryStore(new FilesystemStorage(h.storagePath))
    await verificationStore.initialize()
    try {
      const sourceAfter = await verificationStore.getRecord(sourceRecord.id)
      assert.equal(sourceAfter.projectKey, sourceProject.key)
      assert.equal(sourceAfter.status, "observed")
      const localAfter = await verificationStore.getRecord(localGuardrail.id)
      assert.equal(localAfter.projectKey, currentProject.key)
      assert.equal(await verificationStore.getRecord("missing-imported-sphinx-record"), null)
    } finally {
      await verificationStore.close?.()
    }
    await h.cleanup()
  })
}

function pathJoin(...parts) {
  return parts.join("/").replace(/\\/g, "/")
}
