import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { MemoryService } from "../src/memory-service.js"
import { resolveOptions } from "../src/config/options.js"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { MarkdownMemoryStore } from "../src/providers/storage/markdown-memory-store.js"
import { SqliteMemoryStore } from "../src/providers/storage/sqlite-memory-store.js"
import { MarkdownSearchProvider } from "../src/providers/search/markdown-search.js"
import { Fts5SearchProvider } from "../src/providers/search/fts5-search.js"
import { createRecord } from "../src/utils/records.js"

const project = { key: "synthetic-conflict-project", name: "Synthetic conflict project", directory: "/tmp/synthetic-conflict-project" }

async function setup(t, provider) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-conflict-store-"))
  const options = resolveOptions({
    storagePath: root,
    storage: { provider },
    search: { provider: provider === "sqlite" ? "fts5" : "markdown" }
  })
  const storage = new FilesystemStorage(root)
  const store = provider === "sqlite"
    ? new SqliteMemoryStore(options.storage.sqlitePath)
    : new MarkdownMemoryStore(storage)
  const search = provider === "sqlite"
    ? new Fts5SearchProvider(store)
    : new MarkdownSearchProvider(storage, options.search)
  const service = new MemoryService({ storage, store, search, options })
  await service.initialize()
  t.after(async () => {
    await service.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
  })
  return service
}

async function accepted(service, subjectKey, title, decision) {
  const record = createRecord({
    id: "accepted-" + subjectKey,
    type: "decision", project: project.name, projectKey: project.key,
    title, status: "accepted", subjectKey, body: "## Decision\n" + decision
  })
  await service.store.insertRecord(record)
  return service.read(record.id, project.key)
}
async function propose(service, subjectKey, title, decision) {
  await service.saveExtraction({
    project,
    extraction: { decisions: [{ title, decision, subjectKey }] }
  })
  return (await service.listRecords(project.key)).find((record) => record.title === title)
}
async function detect(service, subjectKey = "database") {
  await service.detectAndPersistConflicts(project.key)
  const conflicts = await service.listConflicts(project.key)
  const match = conflicts.find((item) => item.subject_key === subjectKey)
  assert.ok(match, "expected a conflict for subject " + subjectKey)
  return match
}

for (const provider of ["markdown", "sqlite"]) {
  test(provider + " preserves conflict list/read, keep-existing, approve-replacement and history", async (t) => {
    const service = await setup(t, provider)

    const old = await accepted(service, "database", "Database", "Use PostgreSQL for local persistence")
    const proposal = await propose(service, "database", "Database proposal", "Replace PostgreSQL with SQLite")
    const conflict = await detect(service)
    const listed = await service.listConflicts(project.key)
    assert.equal(listed.length, 1)
    const read = await service.readConflict(conflict.id, project.key)
    assert.equal(read.accepted.id, old.id)
    assert.equal(read.proposed.id, proposal.id)

    const searchHits = await service.search({ query: "PostgreSQL", projectKey: project.key, scope: "project" })
    assert.ok(searchHits.some((hit) => hit.conflicts?.some((item) => item.id === conflict.id)))

    const kept = await service.resolveConflict({
      conflictId: conflict.id, expectedVersion: conflict.version,
      action: "kept_existing", evidence: "Keep the accepted PostgreSQL decision"
    }, project.key)
    assert.equal(kept.resolved, true)
    assert.equal((await service.read(old.id, project.key)).status, "accepted")
    assert.equal((await service.read(proposal.id, project.key)).status, "rejected")
    assert.equal((await service.listConflicts(project.key, { status: null })).find((item) => item.id === conflict.id).status, "resolved")

    const approvedOld = await accepted(service, "cache-backend", "Cache backend", "Use Redis for the shared cache")
    const approvedProposal = await propose(service, "cache-backend", "Cache migration proposal", "Replace Redis with SQLite cache")
    const approvalConflict = await detect(service, "cache-backend")
    const approved = await service.resolveConflict({
      conflictId: approvalConflict.id, expectedVersion: approvalConflict.version,
      action: "proposal_approved", evidence: "Approve the replacement with SQLite"
    }, project.key)
    assert.equal(approved.resolved, true)
    const superseded = await service.read(approvedOld.id, project.key)
    const current = await service.read(approvedProposal.id, project.key)
    assert.equal(superseded.status, "superseded")
    assert.equal(superseded.supersededBy, current.id)
    assert.equal(current.status, "accepted")
    assert.equal(current.supersedes, superseded.id)
    assert.equal(current.approvalEvidence.action, "proposal_approved")

    const stateAfterApproval = await service.readConflict(approvalConflict.id, project.key);
    const replayed = await service.resolveConflict({
      conflictId: approvalConflict.id, expectedVersion: approvalConflict.version,
      action: "proposal_approved", evidence: "Retry the same SQLite replacement approval"
    }, project.key);
    assert.equal(replayed.resolved, true);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.noOp, true);
    assert.equal(replayed.conflict.resolution.evidence, "Approve the replacement with SQLite");
    assert.equal(replayed.conflict.resolution.timestamp, stateAfterApproval.resolution.timestamp);

    const staleDifferentChoice = await service.resolveConflict({
      conflictId: approvalConflict.id, expectedVersion: approvalConflict.version,
      action: "kept_existing", evidence: "Keep PostgreSQL instead of SQLite"
    }, project.key);
    assert.equal(staleDifferentChoice.resolved, false);
    assert.equal(staleDifferentChoice.stale, true);
    assert.equal(staleDifferentChoice.conflict.status, "resolved");
    assert.equal(staleDifferentChoice.conflict.resolution.action, "proposal_approved");
    assert.equal(staleDifferentChoice.conflict.accepted.status, "superseded");
    assert.equal(staleDifferentChoice.conflict.proposed.status, "accepted");

    const stateAfterStaleAttempt = await service.readConflict(approvalConflict.id, project.key);
    assert.equal(stateAfterStaleAttempt.resolution.timestamp, stateAfterApproval.resolution.timestamp);
    assert.equal(stateAfterStaleAttempt.resolution.evidence, stateAfterApproval.resolution.evidence);
    assert.equal(stateAfterStaleAttempt.accepted.status, "superseded");
    assert.equal(stateAfterStaleAttempt.proposed.status, "accepted");

    const dismissedOld = await accepted(service, "search-backend", "Search backend", "Use lexical search for records")
    const dismissedProposal = await propose(service, "search-backend", "Search proposal", "Replace lexical search with another search backend")
    const dismissedConflict = await detect(service, "search-backend")
    const dismissed = await service.resolveConflict({
      conflictId: dismissedConflict.id, expectedVersion: dismissedConflict.version,
      action: "dismissed_false_positive", evidence: "These proposals do not conflict in this project", reason: "Synthetic false positive"
    }, project.key)
    assert.equal(dismissed.resolved, true)
    assert.equal((await service.read(dismissedOld.id, project.key)).status, "accepted")
    assert.equal((await service.read(dismissedProposal.id, project.key)).status, "proposed")
    assert.equal((await service.listConflicts(project.key, { status: null })).find((item) => item.id === dismissedConflict.id).status, "dismissed")
    assert.equal((await service.store.healthCheck()).ok, true)
  })
}
