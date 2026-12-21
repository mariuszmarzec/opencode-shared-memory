import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { MarkdownSearchProvider } from "../src/providers/search/markdown-search.js"
import { MemoryService } from "../src/memory-service.js"
import { createRecord, serializeRecord, parseConflict, serializeConflict, createConflict } from "../src/utils/records.js"
import { resolveOptions } from "../src/config/options.js"

const project = { key: "fault-project", name: "Fault project" }
async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-faults-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const options = resolveOptions({ storagePath: root })
  const storage = new FilesystemStorage(root)
  const search = new MarkdownSearchProvider(storage, options.search)
  const service = new MemoryService({ storage, search, options })
  await service.initialize()
  return { root, storage, search, service, options }
}

test("canonical storage failure is not acknowledged and the same extraction can retry", async (t) => {
  const { service, storage } = await setup(t)
  const original = storage.write.bind(storage)
  let failOnce = true
  storage.write = async (file, content) => {
    if (failOnce && file.includes("/decisions/")) { failOnce = false; throw new Error("simulated atomic write failure") }
    return original(file, content)
  }
  const extraction = { decisions: [{ title: "Retry decision", decision: "Use stable IDs", subjectKey: "stable-ids" }] }
  await assert.rejects(service.saveExtraction({ project, extraction }), /simulated atomic write failure/)
  assert.equal((await service.listRecords(project.key)).length, 0)
  const retried = await service.saveExtraction({ project, extraction })
  assert.equal(retried.committed, true)
  assert.equal((await service.listRecords(project.key)).length, 1)
})

test("search index failure is secondary to canonical Markdown write", async (t) => {
  const { service } = await setup(t)
  service.searchProvider.index = async () => { throw new Error("simulated index failure") }
  const result = await service.saveExtraction({ project, extraction: { discoveries: [{ title: "Canonical", detail: "Stored in Markdown" }] } })
  assert.equal(result.committed, true)
  assert.equal((await service.listRecords(project.key)).length, 1)
})

test("prepared multi-record journal rolls forward every after-image", async (t) => {
  const { service, storage } = await setup(t)
  const old = createRecord({ type: "decision", project: project.name, projectKey: project.key, title: "Old", status: "superseded", body: "Old commitment" })
  const next = createRecord({ type: "decision", project: project.name, projectKey: project.key, title: "New", status: "accepted", supersedes: old.id, body: "New commitment" })
  const conflict = createConflict({ id: "conflict-journal-fixture", acceptedDecisionId: old.id, proposedDecisionId: next.id, projectKey: project.key, subjectKey: "journal-fixture", status: "resolved", resolution: { action: "proposal_approved", evidence: "Approved replacement" } })
  const paths = [
    { path: "projects/" + project.key + "/decisions/" + old.id + ".md", content: serializeRecord(old) },
    { path: "projects/" + project.key + "/decisions/" + next.id + ".md", content: serializeRecord(next) },
    { path: "projects/" + project.key + "/conflicts/" + conflict.id + ".json", content: serializeConflict(conflict) }
  ]
  await storage.write(".transactions/simulated.json", JSON.stringify({ schema_version: 1, state: "prepared", project_key: project.key, conflict_id: conflict.id, operations: paths }))
  await service.recoverTransactions()
  for (const item of paths) assert.equal(await storage.read(item.path), item.content)
  assert.equal(await storage.read(".transactions/simulated.json"), null)
})

test("project proposal conflicts with global accepted decision and resolves in project scope", async (t) => {
  const { service, storage } = await setup(t)
  const accepted = createRecord({ type: "decision", project: "global", projectKey: "global", title: "Persistence", status: "accepted", subjectKey: "local-persistence", body: "Use SQLDelight for local persistence" })
  await storage.write("global/decisions/" + accepted.id + ".md", serializeRecord(accepted))
  const proposal = { title: "Persistence alternative", decision: "Replace SQLDelight with DataStore", subjectKey: "local-persistence" }
  await service.saveExtraction({ project, extraction: { decisions: [proposal] } })
  const proposed = (await service.listRecords(project.key)).find((r) => r.title === proposal.title)
  await service.detectAndPersistConflicts(project.key)
  const conflict = (await service.listConflicts(project.key))[0]
  assert.equal(conflict.project_key, project.key)
  const result = await service.resolveConflict({ conflictId: conflict.id, expectedVersion: conflict.version, action: "kept_existing", evidence: "User explicitly keeps current" }, project.key)
  assert.equal(result.resolved, true)
  assert.equal(parseConflict(await storage.read("projects/" + project.key + "/conflicts/" + conflict.id + ".json")).status, "resolved")
  assert.equal((await service.read(proposed.id, project.key)).status, "rejected")
})

test("global accepted decision is not leaked into a different project scope", async (t) => {
  const { service, storage } = await setup(t)
  const global = createRecord({ type: "decision", project: "global", projectKey: "global", title: "Auth provider", status: "accepted", subjectKey: "authentication-provider", body: "Use provider alpha" })
  await storage.write("global/decisions/" + global.id + ".md", serializeRecord(global))
  const other = { key: "other-project", name: "Other project" }
  await service.saveExtraction({ project: other, extraction: { decisions: [{ title: "Auth proposal", decision: "Use provider beta", subjectKey: "authentication-provider" }] } })
  await service.detectAndPersistConflicts(other.key)
  assert.equal((await service.listConflicts(other.key)).length, 0)
})


test("atomic rename failure preserves canonical memory, removes temp files and remains retryable", async (t) => {
  const { service, storage } = await setup(t)
  await service.saveExtraction({
    project,
    extraction: { discoveries: [{ title: "Existing canonical record", detail: "This must survive a failed rename." }] }
  })
  const before = (await service.listRecords(project.key)).find((record) => record.title === "Existing canonical record")
  const originalRename = fs.rename
  let failOnce = true
  fs.rename = async (source, target) => {
    if (failOnce && String(target).split(path.sep).join("/").includes("/decisions/")) {
      failOnce = false
      throw new Error("simulated atomic rename failure")
    }
    return originalRename(source, target)
  }

  const extraction = {
    decisions: [{
      title: "Retry after atomic rename",
      decision: "Use a canonical replace-on-rename write",
      subjectKey: "atomic-rename"
    }]
  }
  try {
    await assert.rejects(service.saveExtraction({ project, extraction }), /simulated atomic rename failure/)
  } finally {
    fs.rename = originalRename
  }

  const afterFailure = await service.listRecords(project.key)
  assert.equal(afterFailure.length, 1)
  assert.equal(afterFailure[0].id, before.id)
  assert.equal(await storage.read(before.path), before.content)
  const filesAfterFailure = await storage.list("projects/" + project.key)
  assert.equal(filesAfterFailure.some((file) => file.endsWith(".tmp")), false,
    "failed atomic rename must remove its temporary file")

  const retried = await service.saveExtraction({ project, extraction })
  assert.equal(retried.committed, true)
  const afterRetry = await service.listRecords(project.key)
  assert.equal(afterRetry.length, 2)
  assert.ok(afterRetry.some((record) => record.title === "Retry after atomic rename"))
})
