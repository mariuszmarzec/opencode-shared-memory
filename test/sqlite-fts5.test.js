import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { SqliteMemoryStore } from "../src/providers/storage/sqlite-memory-store.js"
import { createRecord } from "../src/utils/records.js"

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-fts5-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const store = new SqliteMemoryStore(path.join(root, "memory.sqlite"), { busyTimeout: 8000 })
  const health = await store.initialize()
  assert.equal(health.fts5, true)
  assert.match(health.sqliteVersion, /^\d+\.\d+/)
  return store
}

test("FTS5 searches title and body with BM25 ranking and project/global scope filters", async (t) => {
  const store = await setup(t)
  const rows = [
    createRecord({ id: "accepted-auth", type: "decision", project: "A", projectKey: "project-a", title: "Authentication token persistence", status: "accepted", body: "Store the authentication token in SQLite with durable session identity." }),
    createRecord({ id: "proposal-auth", type: "decision", project: "A", projectKey: "project-a", title: "Redis authentication cache", status: "proposed", body: "Use Redis to cache authentication sessions and reduce database reads." }),
    createRecord({ id: "other-project-auth", type: "discovery", project: "B", projectKey: "project-b", title: "Authentication cache", status: "observed", body: "A separate project uses an authentication token cache." }),
    createRecord({ id: "global-auth", type: "constraint", project: "global", projectKey: "global", title: "Shared authentication rule", status: "observed", body: "Authentication token must not be logged." }),
    createRecord({ id: "private-auth", type: "discovery", project: "A", projectKey: "project-a", title: "Private authentication note", status: "observed", visibility: "private", body: "Private authentication token phrase." }),
    createRecord({ id: "expired-auth", type: "discovery", project: "A", projectKey: "project-a", title: "Expired authentication note", status: "observed", body: "Expired authentication session token phrase.", expiresAt: new Date("2020-01-01T00:00:00Z") })
  ]
  await store.applyChanges({ upsertRecords: rows })
  const hits = await store.searchRecords({ query: "authentication token", projectKey: "project-a", scope: "project", limit: 10 })
  const ids = hits.map((hit) => hit.id)
  assert.ok(ids.includes("accepted-auth"))
  assert.ok(ids.includes("global-auth"))
  assert.equal(ids.includes("other-project-auth"), false)
  assert.equal(ids.includes("private-auth"), false)
  assert.equal(ids.includes("expired-auth"), false)
  assert.equal(ids.includes("proposal-auth"), false)
  assert.equal(hits[0].id, "accepted-auth")
  assert.equal(typeof hits[0].score, "number")
  assert.ok(hits[0].excerpt.length > 0)

  const global = await store.searchRecords({ query: "authentication token", projectKey: "project-a", scope: "global", limit: 10 })
  assert.deepEqual(global.map((hit) => hit.id), ["global-auth"])
  const all = await store.searchRecords({ query: "authentication token", projectKey: "project-a", scope: "all", limit: 10 })
  assert.ok(all.some((hit) => hit.id === "other-project-auth"))
  assert.equal(all.some((hit) => hit.id === "private-auth"), false)
  assert.equal(all.some((hit) => hit.id === "expired-auth"), false)
  await store.close()
})

test("FTS5 insert/update/delete triggers remain consistent and rebuildable", async (t) => {
  const store = await setup(t)
  const record = createRecord({
    id: "fts-update-record", type: "constraint", project: "A", projectKey: "project-a",
    title: "Original unique phrase", body: "The original lexical index entry is searchable."
  })
  await store.insertRecord(record)
  assert.equal((await store.searchRecords({ query: "original unique phrase", projectKey: "project-a" })).length, 1)
  await store.updateRecord({
    ...record, title: "Revised unique phrase", body: "The updated body indexes a replacement keyword."
  })
  assert.equal((await store.searchRecords({ query: "original unique phrase", projectKey: "project-a" })).length, 0)
  assert.equal((await store.searchRecords({ query: "replacement keyword", projectKey: "project-a" })).length, 1)
  assert.equal(await store.deleteRecord(record.id), true)
  assert.equal((await store.searchRecords({ query: "replacement keyword", projectKey: "project-a" })).length, 0)
  store.rebuildFtsIndex()
  const health = await store.healthCheck()
  assert.equal(health.ok, true)
  assert.equal(health.recordCount, 0)
  await store.close()
})
