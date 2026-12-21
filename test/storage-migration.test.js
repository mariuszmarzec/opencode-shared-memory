import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { MarkdownMemoryStore } from "../src/providers/storage/markdown-memory-store.js"
import { SqliteMemoryStore } from "../src/providers/storage/sqlite-memory-store.js"
import { createRecord, createConflict, recordRelativePath, serializeRecord } from "../src/utils/records.js"
import { snapshotMemoryStore, migrateMemoryStore } from "../src/migration/storage-migration.js"

async function tempDir(t, prefix) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return root
}

test("Markdown -> SQLite -> Markdown -> SQLite preserves canonical fields and conflict relations", async (t) => {
  const root = await tempDir(t, "shared-memory-roundtrip-")
  const markdownRoot = path.join(root, "markdown")
  const storage = new FilesystemStorage(markdownRoot)
  const markdown = new MarkdownMemoryStore(storage)
  await markdown.initialize()
  const records = [
    createRecord({
      id: "decision-stable-storage", type: "decision", project: "Project A", projectKey: "project-a",
      scope: "project", title: "Stable storage", status: "accepted", visibility: "shared",
      body: "Use durable storage for project memory.", tags: ["database", "decision"],
      subjectKey: "storage-backend", supersedes: "decision-legacy", supersededBy: "decision-next",
      approvalEvidence: { action: "approved", targetId: "conflict-1", timestamp: "2026-12-20T10:00:00.000Z", rationale: "Approved by user" },
      metadata: { origin: "synthetic-fixture", nested: { retained: true, version: 3 } },
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-12-20T10:00:00.000Z")
    }),
    createRecord({
      id: "decision-proposed-2", type: "decision", project: "Project A", projectKey: "project-a",
      scope: "project", title: "Proposed storage change", status: "proposed", visibility: "shared",
      body: "Propose a new SQLite backend after validation.", tags: ["database"],
      subjectKey: "storage-backend", supersedes: null,
      createdAt: new Date("2026-01-15T00:00:00.000Z"),
      updatedAt: new Date("2026-01-16T00:00:00.000Z")
    }),
    createRecord({
      id: "private-fixture-record", type: "discovery", project: "Project A", projectKey: "project-a",
      title: "Private fixture", status: "observed", visibility: "private", scope: "project",
      body: "Private records must also survive migration.", tags: ["private"],
      createdAt: new Date("2026-02-01T00:00:00.000Z"),
      updatedAt: new Date("2026-03-01T00:00:00.000Z"),
      expiresAt: new Date("2026-04-01T00:00:00.000Z"),
      metadata: { fixture: true }
    }),
    createRecord({
      id: "global-architecture-record", type: "architecture", project: "global", projectKey: "global",
      scope: "global", title: "Global architecture", status: "observed", visibility: "shared",
      body: "Global context is preserved independently.", tags: ["global"],
      createdAt: new Date("2026-03-01T00:00:00.000Z"),
      updatedAt: new Date("2026-03-02T00:00:00.000Z")
    })
  ]
  for (const record of records) await storage.write(recordRelativePath(record), serializeRecord(record))
  const conflict = createConflict({
    id: "conflict-roundtrip-1", classification: "conflict",
    acceptedDecisionId: records[0].id, proposedDecisionId: "decision-proposed-2",
    projectKey: "project-a", scope: "project", subjectKey: "storage-backend",
    explanation: "Synthetic linked records used to verify relation identity.",
    status: "resolved", createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-11T00:00:00.000Z", resolvedAt: "2026-12-11T00:00:00.000Z",
    resolution: { action: "proposal_approved", evidence: "Approved in synthetic test" }, version: 2
  })
  await markdown.upsertConflict(conflict)

  const sqlitePath = path.join(root, "first.sqlite")
  const sqlite = new SqliteMemoryStore(sqlitePath)
  await sqlite.initialize()
  const dryRun = await migrateMemoryStore(markdown, sqlite, { dryRun: true })
  assert.equal(dryRun.applied, false)
  assert.equal(dryRun.plan.sourceRecords, 4)
  assert.equal((await sqlite.healthCheck()).recordCount, 0)
  const firstMigration = await migrateMemoryStore(markdown, sqlite)
  assert.equal(firstMigration.verified, true)
  assert.equal(firstMigration.plan.sourceConflicts, 1)
  assert.deepEqual((await snapshotMemoryStore(markdown)).records.map((item) => item.hash).sort(), (await snapshotMemoryStore(sqlite)).records.map((item) => item.hash).sort())

  const original = await sqlite.getRecord("decision-stable-storage", { includeExpired: true })
  await sqlite.updateRecord({
    ...original, title: "Stable storage updated", body: "Updated from SQLite before exporting back.",
    updatedAt: new Date("2026-12-21T00:00:00.000Z"),
    metadata: { ...original.metadata, updatedInSqlite: true }
  })
  await sqlite.insertRecord(createRecord({
    id: "sqlite-only-record", type: "constraint", project: "Project A", projectKey: "project-a",
    title: "SQLite-only constraint", status: "observed", body: "This appears after the first migration.",
    createdAt: new Date("2026-12-21T01:00:00.000Z")
  }))
  assert.equal(await sqlite.deleteRecord("private-fixture-record"), true)
  await sqlite.rebuildFtsIndex()

  const exportedRoot = path.join(root, "markdown-export")
  const exported = new MarkdownMemoryStore(new FilesystemStorage(exportedRoot))
  await exported.initialize()
  const reverse = await migrateMemoryStore(sqlite, exported)
  assert.equal(reverse.verified, true)
  assert.equal(reverse.plan.sourceRecords, 4)
  assert.equal(await exported.getRecord("private-fixture-record", { includeExpired: true }), null)
  const updated = await exported.getRecord("decision-stable-storage", { includeExpired: true })
  assert.equal(updated.title, "Stable storage updated")
  assert.equal(updated.metadata.updatedInSqlite, true)
  assert.ok(await exported.getRecord("sqlite-only-record", { includeExpired: true }))
  assert.equal((await exported.getConflict("conflict-roundtrip-1")).status, "resolved")

  const secondSqlite = new SqliteMemoryStore(path.join(root, "second.sqlite"))
  await secondSqlite.initialize()
  const forwardAgain = await migrateMemoryStore(exported, secondSqlite)
  assert.equal(forwardAgain.verified, true)
  const expected = await snapshotMemoryStore(exported)
  const actual = await snapshotMemoryStore(secondSqlite)
  assert.deepEqual(actual.records.map((item) => item.hash).sort(), expected.records.map((item) => item.hash).sort())
  assert.deepEqual(actual.conflicts.map((item) => item.hash).sort(), expected.conflicts.map((item) => item.hash).sort())

  await assert.rejects(migrateMemoryStore(exported, secondSqlite), /not empty/)
  await Promise.all([sqlite.close(), secondSqlite.close()])
})

test("malformed Markdown and duplicate record IDs fail closed during migration inspection", async (t) => {
  const root = await tempDir(t, "shared-memory-malformed-")
  const storage = new FilesystemStorage(root)
  const markdown = new MarkdownMemoryStore(storage)
  await markdown.initialize()
  await storage.write("projects/p/notes/broken.md", "not a record")
  await assert.rejects(snapshotMemoryStore(markdown), /Malformed Markdown memory record/)
  await storage.remove("projects/p/notes/broken.md")
  const record = createRecord({ id: "duplicate-id", type: "constraint", project: "P", projectKey: "p", title: "A", body: "One" })
  await storage.write("projects/p/notes/a.md", serializeRecord(record))
  const duplicate = createRecord({ id: "duplicate-id", type: "constraint", project: "Q", projectKey: "q", title: "B", body: "Two" })
  await storage.write("projects/q/notes/b.md", serializeRecord(duplicate))
  await assert.rejects(snapshotMemoryStore(markdown), /Duplicate memory record ID/)
})

test("migration resumes an identical partial target, is idempotent and rejects later divergence", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-resume-"))
  const source = new MarkdownMemoryStore(new FilesystemStorage(path.join(root, "source")))
  const target = new SqliteMemoryStore(path.join(root, "target.sqlite"))
  t.after(async () => {
    await Promise.all([source.close(), target.close()])
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })
  await source.initialize()
  await target.initialize()

  const records = ["one", "two", "three"].map((suffix) => createRecord({
    id: "resume-" + suffix, type: "constraint", project: "Resume project",
    projectKey: "resume-project", title: "Resumable record " + suffix,
    body: "A distinct record for verifying idempotent migration recovery.",
    metadata: { sequence: suffix }
  }))
  for (const record of records) await source.insertRecord(record)
  await target.insertRecord(records[0])

  const resumed = await migrateMemoryStore(source, target, { resume: true })
  assert.equal(resumed.verified, true)
  assert.equal(resumed.plan.resumed, true)
  assert.equal(resumed.plan.pendingRecords, 2)
  assert.equal((await target.listRecords({ includeExpired: true, visibility: null })).length, 3)

  const repeated = await migrateMemoryStore(source, target, { resume: true })
  assert.equal(repeated.verified, true)
  assert.equal(repeated.applied, false)
  assert.equal(repeated.alreadyApplied, true)
  assert.equal(repeated.plan.pendingRecords, 0)

  const divergent = await target.getRecord(records[1].id, { includeExpired: true })
  await target.updateRecord({ ...divergent, title: "Unexpected divergent title" })
  await assert.rejects(migrateMemoryStore(source, target, { resume: true }), /divergent target record resume-two/)
  assert.equal((await source.getRecord(records[1].id, { includeExpired: true })).title, records[1].title)
})

test("migration detects a non-empty target without mutating either store", async (t) => {
  const root = await tempDir(t, "shared-memory-divergent-")
  const source = new MarkdownMemoryStore(new FilesystemStorage(path.join(root, "source")))
  const target = new MarkdownMemoryStore(new FilesystemStorage(path.join(root, "target")))
  await source.initialize()
  await target.initialize()
  const sourceRecord = createRecord({ id: "source-record", type: "constraint", project: "P", projectKey: "p", title: "Source", body: "Source data" })
  const targetRecord = createRecord({ id: "target-record", type: "constraint", project: "P", projectKey: "p", title: "Target", body: "Target data" })
  await source.insertRecord(sourceRecord)
  await target.insertRecord(targetRecord)
  await assert.rejects(migrateMemoryStore(source, target), /not empty/)
  assert.equal((await source.listRecords({ includeExpired: true, visibility: null })).length, 1)
  assert.equal((await target.listRecords({ includeExpired: true, visibility: null })).length, 1)
})
