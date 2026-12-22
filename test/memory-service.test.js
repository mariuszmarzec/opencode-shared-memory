import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { MarkdownSearchProvider } from "../src/providers/search/markdown-search.js"
import { MemoryService } from "../src/memory-service.js"
import { createRecord, serializeRecord, parseRecord } from "../src/utils/records.js"
import { resolveOptions } from "../src/config/options.js"

const project = { key: "sample-project", name: "Sample project", directory: "/tmp/sample-project" }

async function createService(t, retention) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-shared-memory-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const options = resolveOptions({ storagePath: root, retention })
  const storage = new FilesystemStorage(root)
  const search = new MarkdownSearchProvider(storage, options.search)
  const service = new MemoryService({ storage, search, options })
  await service.initialize()
  return { service, storage, options }
}

async function listRecords(service) {
  const files = await service.storage.list("projects/" + project.key)
  const records = []
  for (const file of files) {
    if (!file.endsWith(".md") || file.endsWith("/INDEX.md")) continue
    const content = await service.storage.read(file)
    const record = content ? parseRecord(content, file) : null
    if (record) records.push(record)
  }
  return records
}

async function readByTitle(service, title) {
  const record = (await listRecords(service)).find((item) => item.title === title)
  return record ? service.read(record.id, project.key) : null
}

async function seedAcceptedDecision(service, title, decision, createdAt) {
  const record = createRecord({
    type: "decision", project: project.name, projectKey: project.key,
    title, status: "accepted", body: "## Decision\n" + decision, createdAt
  })
  const file = "projects/" + project.key + "/decisions/" + record.id + ".md"
  await service.storage.write(file, serializeRecord(record))
  return record
}

test("saveExtraction assigns independent expiries while accepted decisions remain permanent", async (t) => {
  const { service } = await createService(t, {
    sessionSummariesDays: 7, discoveriesDays: 30,
    unresolvedDays: 14, proposedDecisionsDays: 90
  })
  const createdAt = new Date("2026-12-20T00:00:00Z")
  await seedAcceptedDecision(service, "Accepted rule", "Use stable IDs.", createdAt)
  const result = await service.saveExtraction({
    project, createdAt,
    extraction: {
      summary: "Completed a sample implementation.",
      decisions: [{ title: "Proposed rule", decision: "Try a cache.", status: "accepted", userApprovalEvidence: "Yes, use cache." }],
      constraints: [{ title: "Compatibility", detail: "Keep Node 20 support." }],
      discoveries: [{ title: "Cache observation", detail: "A cache reduces repeated reads." }],
      unresolved: [{ title: "Open question", detail: "Which provider should be used?" }]
    }
  })

  assert.equal(result.saved, true)
  const accepted = await readByTitle(service, "Accepted rule")
  assert.equal(accepted.status, "accepted")
  assert.equal(accepted.expiresAt, null)

  const proposed = await readByTitle(service, "Proposed rule")
  assert.equal(proposed.status, "proposed")
  assert.equal(proposed.expiresAt.toISOString(), "2027-03-20T00:00:00.000Z")
  const discovery = await readByTitle(service, "Cache observation")
  assert.equal(discovery.expiresAt.toISOString(), "2027-01-19T00:00:00.000Z")
  const unresolved = await readByTitle(service, "Open question")
  assert.equal(unresolved, null, "an unanswered question is not an actionable unresolved project item")
  const constraint = await readByTitle(service, "Compatibility")
  assert.equal(constraint.expiresAt, null)
  const summary = (await listRecords(service)).find((record) => record.type === "session_summary")
  assert.equal(summary.expiresAt.toISOString(), "2026-12-27T00:00:00.000Z")
})
 
test("shorter retention retroactively expires existing records on startup", async (t) => {
  const first = await createService(t, { discoveriesDays: 60 })
  await first.service.saveExtraction({
    project, createdAt: new Date("2026-11-01T00:00:00Z"),
    extraction: { discoveries: [{ title: "Old discovery", detail: "This should now expire." }] }
  })
  assert.ok(await readByTitle(first.service, "Old discovery"))

  const shorter = resolveOptions({
    storagePath: first.options.storagePath, retention: { discoveriesDays: 7 }
  })
  const storage = new FilesystemStorage(first.options.storagePath)
  const service = new MemoryService({
    storage, search: new MarkdownSearchProvider(storage, shorter.search), options: shorter
  })
  await service.initialize()
  assert.equal(await readByTitle(service, "Old discovery"), null)
})

test("never expiry setting clears a previously persisted expires_at value", async (t) => {
  const first = await createService(t, { discoveriesDays: 5 })
  await first.service.saveExtraction({
    project, createdAt: new Date("2026-12-20T00:00:00Z"),
    extraction: { discoveries: [{ title: "Retained discovery", detail: "Expiry can be disabled." }] }
  })

  const never = resolveOptions({
    storagePath: first.options.storagePath, retention: { discoveriesDays: 0 }
  })
  const storage = new FilesystemStorage(first.options.storagePath)
  const service = new MemoryService({
    storage, search: new MarkdownSearchProvider(storage, never.search), options: never
  })
  await service.initialize()
  const record = await readByTitle(service, "Retained discovery")
  assert.ok(record)
  assert.equal(record.expiresAt, null)
})
