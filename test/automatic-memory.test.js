import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { MemoryExtractor } from "../src/extraction/extract-memory.js"
import { buildRetrievalQuery, hasCrossProjectIntent } from "../src/utils/messages.js"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { SqliteMemoryStore } from "../src/providers/storage/sqlite-memory-store.js"
import { Fts5SearchProvider } from "../src/providers/search/fts5-search.js"
import { MemoryService } from "../src/memory-service.js"
import { resolveOptions } from "../src/config/options.js"
import { createRecord } from "../src/utils/records.js"

test("automatic retrieval ignores tool and side-effect instructions and extracts the actual question", () => {
  const prompt = "Nie wywołuj memory_search, memory_read ani żadnych narzędzi pamięci. " +
    "Korzystaj wyłącznie z wiedzy automatycznie dostarczonej w kontekście tej sesji. " +
    "Jakie wymagania dotyczą obsługi Allegro zostały ustalone w innym projekcie? " +
    "Podaj konkretnie obsługiwane operacje i nazwę projektu źródłowego. " +
    "Nie zapisuj niczego i nie zmieniaj plików."

  assert.equal(buildRetrievalQuery(prompt), "allegro")
  assert.equal(hasCrossProjectIntent(prompt), true)
})

test("multi-turn extraction preserves earlier requirements and filters retrieval diagnostics", async () => {
  const response = {
    summary: "",
    decisions: [{
      title: "Importer batch policy",
      decision: "Use batch size 37 for each importer run.",
      subjectKey: "importer-batch-size",
      sourceRefs: ["m1", "m3"]
    }],
    constraints: [{
      title: "Source files are read-only",
      detail: "The importer must read source files without modifying them.",
      subjectKey: "importer-source-files",
      sourceRefs: ["m3"]
    }],
    discoveries: [{
      title: "Atomic checkpoint persistence",
      detail: "Checkpoint writes must use a temporary file followed by an atomic rename.",
      subjectKey: "importer-checkpoint-write",
      sourceRefs: ["m4"]
    }],
    unresolved: [
      { title: "Unknown answer", detail: "Which provider should be used?", sourceRefs: ["m5"] },
      { title: "CLI verification", detail: "Real OpenCode CLI cross-project verification remains pending.", sourceRefs: ["m5"] }
    ],
    rejectedApproaches: []
  }
  let capturedPrompt = ""
  const extractor = new MemoryExtractor({
    llm: { generate: async (prompt) => { capturedPrompt = prompt; return JSON.stringify(response) } },
    options: resolveOptions({ llm: { maxInputChars: 14000 }, capture: { minConversationChars: 80 } })
  })
  const messages = [
    { role: "user", text: "FIRST REQUIREMENT: importer batch size must be 37." },
    { role: "assistant", text: "I will preserve the initial batch-size requirement." },
    { role: "user", text: "SECOND REQUIREMENT: checkpoint filename is amber-orbit.checkpoint; source files are read-only." },
    { role: "assistant", text: "Use atomic checkpoint writes after flushing the temporary file." },
    { role: "user", text: "Implement the importer with those requirements and verify it." },
    { role: "assistant", text: "memory.search returned zero results; no matching shared memory records found." },
    { role: "assistant", text: "Shared Memory diagnostic report: ftsCount=226, health.ok=true." },
    { role: "assistant", text: "Implementation completed and regression tests passed." }
  ]

  const extraction = await extractor.extract({ projectName: "Importer", messages })
  assert.ok(capturedPrompt.includes("FIRST REQUIREMENT"))
  assert.ok(capturedPrompt.includes("SECOND REQUIREMENT"))
  assert.ok(capturedPrompt.includes("amber-orbit.checkpoint"))
  assert.ok(capturedPrompt.includes("read-only"))
  assert.ok(!capturedPrompt.includes("ftsCount=226"))
  assert.ok(!capturedPrompt.includes("no matching shared memory records"))
  assert.equal(extraction.decisions.length, 1)
  assert.equal(extraction.constraints.length, 1)
  assert.equal(extraction.discoveries.length, 1)
  assert.equal(extraction.unresolved.length, 1)
  assert.match(extraction.unresolved[0].detail, /pending/)
  assert.deepEqual(extraction.decisions[0].sourceRefs, ["m1", "m3"])
  assert.equal(extraction.decisions[0].status, "proposed")
  assert.equal(extraction.sourceMap.m1.role, "user")
  assert.equal(extraction.sourceMap.m4.role, "assistant")
})

async function createSqliteService(t, privacy = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-automatic-"))
  const storagePath = path.join(root, "files")
  const sqlitePath = path.join(root, "memory.sqlite")
  const options = resolveOptions({
    storagePath,
    storage: { provider: "sqlite", sqlitePath },
    search: { provider: "fts5" },
    privacy,
    retention: {
      sessionSummariesDays: 0, discoveriesDays: 0, unresolvedDays: 0, proposedDecisionsDays: 0
    }
  })
  const storage = new FilesystemStorage(storagePath)
  const store = new SqliteMemoryStore(sqlitePath)
  const service = new MemoryService({
    storage, store, search: new Fts5SearchProvider(store), options
  })
  await service.initialize()
  t.after(async () => {
    await service.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })
  return { service, store, root }
}

test("capture deduplicates by stable subject/content and keeps change history without promoting decisions", async (t) => {
  const { service } = await createSqliteService(t)
  const project = { key: "importer-project-a", name: "Importer A" }

  const first = {
    decisions: [{
      title: "Batch-size decision",
      decision: "Use batch size 37 for importer runs.",
      subjectKey: "importer-batch-size",
      sourceRefs: ["m1"]
    }],
    constraints: [{
      title: "Checkpoint contract",
      detail: "The importer writes checkpoint data to amber-orbit.checkpoint.",
      subjectKey: "importer-checkpoint",
      sourceRefs: ["m2"]
    }],
    sourceMap: { m1: "user", m2: "user" }
  }
  await service.saveExtraction({ project, extraction: first })
  let records = await service.listRecords(project.key)
  assert.equal(records.filter((record) => record.type === "decision").length, 1)
  assert.equal(records.find((record) => record.type === "decision").status, "proposed")
  assert.equal(records.filter((record) => record.type === "constraint").length, 1)

  const sameKnowledgeDifferentTitle = {
    decisions: [{
      title: "Importer batch configuration",
      decision: "Use batch size 37 for importer runs.",
      subjectKey: "importer-batch-size",
      sourceRefs: ["m1"]
    }],
    constraints: [{
      title: "Checkpoint file naming",
      detail: "The importer writes checkpoint data to amber-orbit.checkpoint.",
      subjectKey: "importer-checkpoint",
      sourceRefs: ["m2"]
    }],
    sourceMap: { m1: "user", m2: "user" }
  }
  const duplicate = await service.saveExtraction({ project, extraction: sameKnowledgeDifferentTitle })
  assert.equal(duplicate.saved, false)
  records = await service.listRecords(project.key)
  assert.equal(records.filter((record) => record.type === "decision").length, 1)
  assert.equal(records.filter((record) => record.type === "constraint").length, 1)

  const update = {
    constraints: [{
      title: "Checkpoint persistence requirements",
      detail: "The importer writes checkpoint data to amber-orbit.checkpoint using an atomic replace.",
      subjectKey: "importer-checkpoint",
      sourceRefs: ["m3"]
    }],
    decisions: [{
      title: "Batch-size update",
      decision: "Use batch size 41 for importer runs.",
      subjectKey: "importer-batch-size",
      sourceRefs: ["m3"]
    }],
    sourceMap: { m3: "user" }
  }
  await service.saveExtraction({ project, extraction: update })
  records = await service.listRecords(project.key)
  const constraint = records.find((record) => record.type === "constraint")
  assert.equal(records.filter((record) => record.type === "constraint").length, 1)
  assert.match(constraint.body, /atomic replace/)
  assert.equal(constraint.metadata.history.length, 1)
  assert.equal(records.filter((record) => record.type === "decision").length, 2)
  assert.ok(records.filter((record) => record.type === "decision").every((record) => record.status === "proposed"))
})

test("cross-project search returns bounded shared records with source identity and privacy filters", async (t) => {
  const excludedKey = "project-excluded"
  const { service, store } = await createSqliteService(t, { excludeProjectKeys: [excludedKey] })
  const projectA = { key: "project-a-importer", name: "Importer Alpha" }
  const projectB = { key: "project-b-importer", name: "Importer Beta" }
  const sharedBody = "Importer batch size is 37. The checkpoint file is amber-orbit.checkpoint."
  await store.insertRecord(createRecord({
    type: "constraint", project: projectA.name, projectKey: projectA.key,
    title: "Importer checkpoint requirements", body: sharedBody, status: "observed"
  }))
  await store.insertRecord(createRecord({
    type: "constraint", project: "Private importer", projectKey: "private-project",
    title: "Private importer data", body: sharedBody, visibility: "private"
  }))
  await store.insertRecord(createRecord({
    type: "constraint", project: "Excluded importer", projectKey: excludedKey,
    title: "Excluded importer data", body: sharedBody
  }))
  await store.insertRecord(createRecord({
    type: "constraint", project: "Expired importer", projectKey: "expired-project",
    title: "Expired importer data", body: sharedBody, expiresAt: new Date("2020-01-01T00:00:00Z")
  }))
  await store.insertRecord(createRecord({
    type: "constraint", project: "global", projectKey: "global", scope: "global",
    title: "Global importer convention",
    body: sharedBody
  }))

  const hits = await service.search({
    query: "importer batch size 37 checkpoint amber orbit",
    projectKey: projectB.key,
    scope: "all",
    limit: 10
  })
  const byId = new Map(hits.map((hit) => [hit.id, hit]))
  const source = hits.find((hit) => hit.projectKey === projectA.key)
  assert.ok(source)
  assert.equal(source.project, projectA.name)
  assert.equal(source.type, "constraint")
  assert.equal(source.status, "observed")
  assert.ok(hits.some((hit) => hit.projectKey === "global"))
  assert.equal(hits.some((hit) => hit.projectKey === "private-project"), false)
  assert.equal(hits.some((hit) => hit.projectKey === excludedKey), false)
  assert.equal(hits.some((hit) => hit.projectKey === "expired-project"), false)
  assert.ok(byId.has(source.id))
})
