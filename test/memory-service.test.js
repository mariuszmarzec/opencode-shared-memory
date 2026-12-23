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
import { buildTaskRetrievalQueries } from "../src/context/task-retrieval.js"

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

test("explicit supersedes relationship updates accepted decision lifecycle atomically", async (t) => {
  const { service } = await createService(t);
  const oldDecision = createRecord({
    type: "decision", project: project.name, projectKey: project.key,
    title: "Original cache policy", status: "accepted", subjectKey: "cache-policy",
    body: "## Decision\nUse the in-memory cache."
  });
  const newDecision = createRecord({
    type: "decision", project: project.name, projectKey: project.key,
    title: "Replacement cache policy", status: "accepted", subjectKey: "cache-policy",
    body: "## Decision\nUse the SQLite cache."
  });
  await service.store.insertRecord(oldDecision);
  await service.store.insertRecord(newDecision);

  const linked = await service.linkRecords({
    sourceId: newDecision.id, targetId: oldDecision.id, type: "supersedes",
    evidence: "User explicitly approved the replacement."
  }, project.key);
  assert.equal(linked.linked, true);
  const current = await service.read(newDecision.id, project.key);
  const previous = await service.read(oldDecision.id, project.key);
  assert.equal(current.status, "accepted");
  assert.equal(current.supersedes, oldDecision.id);
  assert.ok(current.metadata.relationships.some((item) => item.type === "supersedes" && item.targetId === oldDecision.id));
  assert.equal(previous.status, "superseded");
  assert.equal(previous.supersededBy, newDecision.id);

  const replay = await service.linkRecords({
    sourceId: newDecision.id, targetId: oldDecision.id, type: "supersedes",
    evidence: "User explicitly approved the replacement."
  }, project.key);
  assert.equal(replay.replayed, true);
});

test("relationship links reject unsupported targets and insufficient evidence", async (t) => {
  const { service } = await createService(t);
  const a = createRecord({ type: "discovery", project: project.name, projectKey: project.key, title: "A", body: "A detail." });
  const b = createRecord({ type: "discovery", project: project.name, projectKey: project.key, title: "B", body: "B detail." });
  await service.store.insertRecord(a);
  await service.store.insertRecord(b);
  await assert.rejects(() => service.linkRecords({
    sourceId: a.id, targetId: b.id, type: "contradicts", evidence: "Evidence"
  }, project.key), /two decision records/);
  await assert.rejects(() => service.linkRecords({
    sourceId: a.id, targetId: b.id, type: "implements", evidence: "short"
  }, project.key), /evidence is required/);
});

test("task identity ranking boosts matching paths without excluding cross-project memory", async (t) => {
  const { service } = await createService(t);
  const local = createRecord({
    type: "discovery", id: "local-cache-record", project: project.name, projectKey: project.key,
    title: "Cache worker implementation", body: "Cache worker implementation detail.",
    metadata: { taskSignals: { paths: ["src/cache/worker.js"], symbols: ["cacheservice"] }, confidence: 0.2 }
  });
  const related = createRecord({
    type: "discovery", project: "Other project", projectKey: "other-project",
    title: "Cache worker implementation", body: "Cache worker implementation detail.",
    metadata: { taskSignals: { paths: ["src/cache/worker.js"], symbols: ["cacheservice"] }, confidence: 0.8 }
  });
  const unrelated = createRecord({
    type: "discovery", id: "unrelated-cache-record", project: project.name, projectKey: project.key,
    title: "Cache worker implementation", body: "Cache worker implementation detail.",
    metadata: { taskSignals: { paths: ["src/other/worker.js"], symbols: ["otherworker"] }, confidence: 0.8 }
  });
  await service.store.insertRecord(local);
  await service.store.insertRecord(related);
  await service.store.insertRecord(unrelated);

  const hits = await service.search({
    query: "cache worker implementation", projectKey: project.key, scope: "all", limit: 10,
    taskSignals: { paths: ["src/cache/worker.js"], symbols: ["cacheservice"] }
  });
  assert.ok(hits.some((hit) => hit.id === related.id), "shared cross-project knowledge remains eligible");
  assert.ok(hits.findIndex((hit) => hit.id === local.id) < hits.findIndex((hit) => hit.id === unrelated.id));
  assert.equal(hits.find((hit) => hit.id === local.id).confidenceLabel, "low");
  assert.equal(hits.find((hit) => hit.id === related.id).confidenceLabel, "high");
});

test("independent task queries retrieve earlier work without shared prompt wording", async (t) => {
  const { service } = await createService(t);
  const priorWork = createRecord({
    type: "discovery", id: "session-cache-eviction-discovery",
    project: project.name, projectKey: project.key,
    title: "Stale session entry eviction", body: "Cache eviction for stale session entries happens after the index commit."
  });
  await service.store.insertRecord(priorWork);

  const queries = await buildTaskRetrievalQueries({
    prompt: "Improve database cache invalidation for the session index.",
    projectName: project.name,
    llm: { async generate() { return JSON.stringify(["cache eviction stale session entries"]); } }
  });
  assert.notEqual(queries[0], queries[1]);
  const hits = await service.search({ query: queries[1], projectKey: project.key, scope: "all" });
  assert.ok(hits.some((hit) => hit.id === priorWork.id));
});

test("contradicts links are reciprocal and visible as warnings from either search result", async (t) => {
  const { service } = await createService(t);
  const a = createRecord({
    type: "decision", project: project.name, projectKey: project.key,
    title: "Cache invalidation is synchronous", status: "accepted", subjectKey: "cache-invalidation-sync",
    body: "## Decision\\nCache invalidation completes synchronously."
  });
  const b = createRecord({
    type: "decision", project: project.name, projectKey: project.key,
    title: "Cache invalidation is asynchronous", status: "accepted", subjectKey: "cache-invalidation-async",
    body: "## Decision\\nCache invalidation completes asynchronously."
  });
  await service.store.insertRecord(a);
  await service.store.insertRecord(b);
  const linked = await service.linkRecords({
    sourceId: a.id, targetId: b.id, type: "contradicts",
    evidence: "These two accepted cache behaviors cannot both hold."
  }, project.key);
  assert.equal(linked.linked, true);
  assert.ok((await service.read(a.id, project.key)).metadata.relationships.some((item) => item.type === "contradicts" && item.targetId === b.id));
  assert.ok((await service.read(b.id, project.key)).metadata.relationships.some((item) => item.type === "contradicts" && item.targetId === a.id));
  const hits = await service.search({ query: "Cache invalidation", projectKey: project.key, scope: "project", limit: 10 });
  for (const id of [a.id, b.id]) {
    const hit = hits.find((item) => item.id === id);
    assert.ok(hit, "both contradictory decisions remain discoverable for review");
    assert.ok(hit.relationshipWarnings.some((warning) => warning.includes("CONTRADICTS")));
  }
});

test("superseded decisions are explicitly warned against in search results", async (t) => {
  const { service } = await createService(t);
  const previous = createRecord({
    type: "decision", project: project.name, projectKey: project.key,
    title: "Old session cache policy", status: "accepted", subjectKey: "session-cache",
    body: "## Decision\\nUse the old session cache."
  });
  const current = createRecord({
    type: "decision", project: project.name, projectKey: project.key,
    title: "Current session cache policy", status: "accepted", subjectKey: "session-cache",
    body: "## Decision\\nUse the new session cache."
  });
  await service.store.insertRecord(previous);
  await service.store.insertRecord(current);
  await service.linkRecords({
    sourceId: current.id, targetId: previous.id, type: "supersedes",
    evidence: "The user approved replacing the previous cache policy."
  }, project.key);
  const hits = await service.search({ query: "Old session cache policy", projectKey: project.key, scope: "project" });
  const stale = hits.find((item) => item.id === previous.id);
  assert.ok(stale);
  assert.ok(stale.relationshipWarnings.some((warning) => warning.includes("SUPERSEDED")));
});