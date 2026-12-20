import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createRecord, serializeRecord, parseRecord } from "../src/utils/records.js"
import { classifyDecisionPair, MemoryService } from "../src/memory-service.js"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { MarkdownSearchProvider } from "../src/providers/search/markdown-search.js"
import { resolveOptions } from "../src/config/options.js"

const project = { key: "shared-project", name: "shared-project", directory: "/tmp/shared-project" }
async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-issue3-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const options = resolveOptions({ storagePath: root })
  const storage = new FilesystemStorage(root)
  const service = new MemoryService({ storage, search: new MarkdownSearchProvider(storage, options.search), options })
  await service.initialize()
  return { service, storage }
}
async function accepted(service, subjectKey, title, decision) {
  const r = createRecord({ type: "decision", project: project.name, projectKey: project.key, title, status: "accepted", subjectKey, body: "## Decision\n" + decision })
  const file = "projects/" + project.key + "/decisions/" + r.id + ".md"
  await service.storage.write(file, serializeRecord(r))
  return { ...r, path: file, projectKey: project.key, createdAt: new Date(r.created_at), expiresAt: null }
}
async function propose(service, subjectKey, title, decision) {
  await service.saveExtraction({ project, extraction: { decisions: [{ title, decision, subjectKey }] } })
  return (await service.listRecords(project.key)).find((r) => r.title === title)
}

test("accepted and proposed decision records round-trip with subject metadata", () => {
  const r = createRecord({ type: "decision", project: "P", projectKey: "p", title: "Persistence", status: "accepted", subjectKey: "Local Persistence", supersedes: "old-record", body: "Use SQLDelight" })
  const parsed = parseRecord(serializeRecord(r))
  assert.equal(parsed.subjectKey, "local-persistence")
  assert.equal(parsed.supersedes, "old-record")
})

test("legacy Markdown records without subject metadata remain readable", () => {
  const legacy = [
    "---", "schema_version: 1", "id: legacy-001", 'type: "decision"', 'project: "P"',
    'project_key: "p"', 'title: "Legacy"', 'status: "accepted"', 'visibility: "shared"',
    "created_at: 2026-01-01T00:00:00.000Z", "expires_at: null", "tags: []", "---", "",
    "# Legacy", "", "Use SQL", ""
  ].join("\n")
  assert.equal(parseRecord(legacy).status, "accepted")
  assert.equal(parseRecord(legacy).subjectKey, null)
})

test("hard contradiction requires replacement wording", () => {
  const r = classifyDecisionPair(
    { body: "## Decision\nUse SQLDelight for local persistence" },
    { body: "## Decision\nReplace SQLDelight with DataStore" }
  )
  assert.equal(r.kind, "conflict")
})

test("compatible extension does not become a conflict", () => {
  const r = classifyDecisionPair(
    { body: "## Decision\nUse Ktor for backend HTTP" },
    { body: "## Decision\nAdd Ktor client retries" }
  )
  assert.equal(r.kind, "compatible")
})

test("uncertain same-subject overlap is surfaced as possible conflict", () => {
  const r = classifyDecisionPair(
    { body: "Minimum Android SDK version is 30 for every module" },
    { body: "Minimum Android SDK version is 34 for every module" }
  )
  assert.equal(r.kind, "possible_conflict")
})

test("same-subject different provider evaluation is not hard contradiction", () => {
  const r = classifyDecisionPair(
    { body: "Use provider alpha for embeddings" },
    { body: "Evaluate provider beta in an embeddings benchmark" }
  )
  assert.notEqual(r.kind, "conflict")
})

test("duplicate extraction is idempotent and multiple proposals retain their own conflict", async (t) => {
  const { service } = await setup(t)
  const active = await accepted(service, "local-persistence", "Local persistence", "Use SQLDelight for local persistence")
  await propose(service, "local-persistence", "Option B", "Replace SQLDelight with DataStore")
  await propose(service, "local-persistence", "Option C", "Switch local persistence from SQLDelight to Room")
  await service.detectAndPersistConflicts(project.key)
  await service.detectAndPersistConflicts(project.key)
  const conflicts = await service.listConflicts(project.key)
  assert.equal(conflicts.length, 2)
  assert.equal(new Set(conflicts.map((c) => c.proposed_decision_id)).size, 2)
  assert.equal((await service.read(active.id, project.key)).status, "accepted")
})

test("extraction cannot overwrite accepted decision content", async (t) => {
  const { service } = await setup(t)
  const active = await accepted(service, "database", "Database", "Use PostgreSQL")
  await service.saveExtraction({ project, extraction: { decisions: [{ title: "Database", decision: "Use SQLite", subjectKey: "database", status: "accepted" }] } })
  assert.match((await service.read(active.id, project.key)).body, /Use PostgreSQL/)
})

test("new extraction never accepts based on ambiguous model evidence", async (t) => {
  const { service } = await setup(t)
  await service.saveExtraction({ project, extraction: { decisions: [{ title: "Database", decision: "Use SQLite", subjectKey: "database", status: "accepted" }] } })
  assert.equal((await service.listRecords(project.key))[0].status, "proposed")
})

test("explicit replacement supersedes old record and preserves history", async (t) => {
  const { service } = await setup(t)
  const old = await accepted(service, "database", "Database", "Use PostgreSQL")
  const proposed = await propose(service, "database", "Database proposal", "Replace PostgreSQL with SQLite")
  await service.detectAndPersistConflicts(project.key)
  const conflict = (await service.listConflicts(project.key))[0]
  const result = await service.resolveConflict({ conflictId: conflict.id, expectedVersion: conflict.version, action: "proposal_approved", evidence: "I explicitly approve this replacement" }, project.key)
  assert.equal(result.resolved, true)
  assert.equal((await service.read(old.id, project.key)).status, "superseded")
  assert.equal((await service.read(proposed.id, project.key)).status, "accepted")
  assert.equal((await service.listConflicts(project.key, { status: null }))[0].status, "resolved")
})

test("concurrent stale conflict resolution permits one winner", async (t) => {
  const { service } = await setup(t)
  await accepted(service, "database", "Database", "Use PostgreSQL")
  await propose(service, "database", "Database proposal", "Replace PostgreSQL with SQLite")
  await service.detectAndPersistConflicts(project.key)
  const c = (await service.listConflicts(project.key))[0]
  const outcomes = await Promise.allSettled(["kept_existing", "proposal_approved"].map((action) =>
    service.resolveConflict({ conflictId: c.id, expectedVersion: c.version, action, evidence: "User explicitly selects this outcome" }, project.key)
  ))
  assert.equal(outcomes.filter((x) => x.status === "fulfilled" && x.value.resolved).length, 1)
})

test("secondary index failure does not invalidate canonical commit", async (t) => {
  const { service } = await setup(t)
  service.searchProvider.index = async () => { throw new Error("index down") }
  const result = await service.saveExtraction({ project, extraction: { constraints: [{ title: "Rule", detail: "Keep API stable" }] } })
  assert.equal(result.committed, true)
  assert.equal((await service.listRecords(project.key)).length, 1)
})
