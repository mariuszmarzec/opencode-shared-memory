import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { MarkdownMemoryStore } from "../src/providers/storage/markdown-memory-store.js"
import { SqliteMemoryStore } from "../src/providers/storage/sqlite-memory-store.js"
import { createRecord, createConflict } from "../src/utils/records.js"
import { MemoryService } from "../src/memory-service.js"

async function withStore(t, provider) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-contract-"))
  const store = provider === "sqlite"
    ? new SqliteMemoryStore(path.join(root, "store.sqlite"))
    : new MarkdownMemoryStore(new FilesystemStorage(path.join(root, "markdown")))
  await store.initialize()
  t.after(async () => {
    await store.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
  })
  return store
}

for (const provider of ["markdown", "sqlite"]) {
  test(provider + " MemoryStore contract: CRUD, filters, expiry, conflicts and transactions", async (t) => {
    const store = await withStore(t, provider)
    const createdAt = new Date("2026-01-01T00:00:00.000Z")
    const record = createRecord({
      id: "contract-decision", type: "decision", project: "Project A", projectKey: "project-a",
      scope: "project", title: "Accepted decision", status: "accepted", visibility: "shared",
      body: "A stable and testable decision.", tags: ["contract", "database"],
      subjectKey: "database", createdAt, updatedAt: new Date("2026-01-02T00:00:00.000Z"),
      metadata: { fixture: "contract", nested: { retained: true } }
    })
    await store.insertRecord(record)
    assert.equal((await store.getRecord(record.id)).status, "accepted")
    await assert.rejects(store.insertRecord(record), /already exists/)

    const global = createRecord({
      id: "contract-global", type: "constraint", project: "global", projectKey: "global",
      scope: "global", title: "Global constraint", status: "observed", body: "Shared rule."
    })
    const expired = createRecord({
      id: "contract-expired", type: "discovery", project: "Project A", projectKey: "project-a",
      title: "Expired", status: "observed", body: "Expired fixture.",
      createdAt: new Date("2026-01-01T00:00:00.000Z"), expiresAt: new Date("2026-01-02T00:00:00.000Z")
    })
    const privateRecord = createRecord({
      id: "contract-private", type: "discovery", project: "Project A", projectKey: "project-a",
      title: "Private", status: "observed", visibility: "private", body: "Private fixture."
    })
    await store.insertRecord(global)
    await store.insertRecord(expired)
    await store.insertRecord(privateRecord)

    const projectRows = await store.listRecords({ projectKey: "project-a", scope: "project", includeExpired: true, visibility: null })
    assert.deepEqual(new Set(projectRows.map((row) => row.id)), new Set([record.id, global.id, expired.id, privateRecord.id]))
    assert.equal((await store.listRecords({ projectKey: "project-a", status: "accepted", includeExpired: true, visibility: null })).length, 1)
    assert.equal((await store.listRecords({ projectKey: "project-a", visibility: "private", includeExpired: true })).length, 1)
    assert.deepEqual(
      (await store.listRecords({ scope: "global", includeExpired: true, visibility: null })).map((row) => row.id),
      [global.id]
    )

    const changed = {
      ...record, title: "Updated accepted decision", body: "Updated transaction-safe content.",
      updatedAt: new Date("2026-02-01T00:00:00.000Z"),
      metadata: { fixture: "contract", nested: { retained: true }, changed: true }
    }
    await store.updateRecord(changed)
    const updated = await store.getRecord(record.id)
    assert.equal(updated.createdAt.toISOString(), createdAt.toISOString())
    assert.equal(updated.title, changed.title)
    assert.equal(updated.metadata.changed, true)

    const conflict = createConflict({
      id: "contract-conflict", acceptedDecisionId: record.id, proposedDecisionId: "contract-proposal",
      projectKey: "project-a", subjectKey: "database", explanation: "Synthetic contract conflict"
    })
    await store.upsertConflict(conflict)
    assert.equal((await store.getConflict(conflict.id)).accepted_decision_id, record.id)
    assert.equal((await store.listConflicts({ projectKey: "project-a" })).length, 1)

    const txRecord = createRecord({
      id: "contract-transaction", type: "constraint", project: "Project A", projectKey: "project-a",
      title: "Transactional constraint", body: "Added with a conflict update."
    })
    const txConflict = createConflict({
      id: "contract-transaction-conflict", acceptedDecisionId: record.id,
      proposedDecisionId: txRecord.id, projectKey: "project-a", subjectKey: "database",
      explanation: "Created in the same store transaction."
    })
    await store.transaction(async (tx) => {
      tx.insertRecord(txRecord)
      tx.upsertConflict(txConflict)
    })
    assert.ok(await store.getRecord(txRecord.id))
    assert.ok(await store.getConflict(txConflict.id))

    const expiredRows = await store.listExpiredRecords(new Date("2026-01-03T00:00:00.000Z"))
    assert.deepEqual(expiredRows.map((row) => row.id), [expired.id])
    assert.deepEqual(await store.deleteExpiredRecords(new Date("2026-01-03T00:00:00.000Z")), [expired.id])
    assert.equal(await store.getRecord(expired.id), null)
    assert.equal(await store.deleteRecord(privateRecord.id), true)
    assert.equal(await store.getRecord(privateRecord.id), null)
    assert.equal((await store.healthCheck()).ok, true)
  })
}


test("stale SQLite process refuses writes when the active provider uses another database path", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-mode-marker-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const storage = new FilesystemStorage(root)
  await storage.ensure()
  const oldDatabasePath = path.join(root, "memory-old.sqlite")
  const newDatabasePath = path.join(root, "memory-new.sqlite")
  const memory = new MemoryService({
    storage,
    store: { provider: "sqlite", databasePath: oldDatabasePath },
    options: { storagePath: root }
  })

  await storage.write(".storage-mode.json", JSON.stringify({ schema_version: 1, provider: "sqlite" }))
  await assert.doesNotReject(memory.assertActiveStore(), "legacy provider-only markers remain readable")

  await storage.write(".storage-mode.json", JSON.stringify({
    schema_version: 1, provider: "sqlite", storePath: newDatabasePath
  }))
  await assert.rejects(memory.assertActiveStore(), /database path switched/)
})
