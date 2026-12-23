import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { MarkdownMemoryStore } from "../src/providers/storage/markdown-memory-store.js"
import { SqliteMemoryStore } from "../src/providers/storage/sqlite-memory-store.js"
import { MarkdownSearchProvider } from "../src/providers/search/markdown-search.js"
import { Fts5SearchProvider } from "../src/providers/search/fts5-search.js"
import { MemoryService } from "../src/memory-service.js"
import { createRecord } from "../src/utils/records.js"
import { resolveOptions } from "../src/config/options.js"

const project = { key: "relationship-project", name: "Relationship project" };

async function createService(t, provider) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-relationships-"));
  const storage = new FilesystemStorage(root);
  const options = resolveOptions({ storagePath: root });
  const store = provider === "sqlite"
    ? new SqliteMemoryStore(path.join(root, "memory.sqlite"))
    : new MarkdownMemoryStore(storage);
  const search = provider === "sqlite"
    ? new Fts5SearchProvider(store)
    : new MarkdownSearchProvider(storage, options.search);
  const service = new MemoryService({ storage, store, search, options });
  await service.initialize();
  t.after(async () => {
    await service.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  return service;
}

for (const provider of ["markdown", "sqlite"]) {
  test(provider + " preserves reciprocal contradictions and stale-decision warnings", async (t) => {
    const service = await createService(t, provider);
    const synchronous = createRecord({
      id: "synchronous-cache-decision", type: "decision", project: project.name, projectKey: project.key,
      title: "Cache invalidation is synchronous", status: "accepted", subjectKey: "cache-invalidation-sync",
      body: "## Decision\\nCache invalidation completes synchronously."
    });
    const asynchronous = createRecord({
      id: "asynchronous-cache-decision", type: "decision", project: project.name, projectKey: project.key,
      title: "Cache invalidation is asynchronous", status: "accepted", subjectKey: "cache-invalidation-async",
      body: "## Decision\\nCache invalidation completes asynchronously."
    });
    await service.store.insertRecord(synchronous);
    await service.store.insertRecord(asynchronous);

    const contradiction = await service.linkRecords({
      sourceId: synchronous.id, targetId: asynchronous.id, type: "contradicts",
      evidence: "These two accepted cache behaviors cannot both hold."
    }, project.key);
    assert.equal(contradiction.linked, true);
    assert.ok((await service.read(synchronous.id, project.key)).metadata.relationships.some((item) => item.type === "contradicts" && item.targetId === asynchronous.id));
    assert.ok((await service.read(asynchronous.id, project.key)).metadata.relationships.some((item) => item.type === "contradicts" && item.targetId === synchronous.id));

    const contradictionHits = await service.search({
      query: "Cache invalidation", projectKey: project.key, scope: "project", limit: 10
    });
    for (const id of [synchronous.id, asynchronous.id]) {
      const hit = contradictionHits.find((item) => item.id === id);
      assert.ok(hit, "both contradictory decisions remain discoverable");
      assert.ok(hit.relationshipWarnings.some((warning) => warning.includes("CONTRADICTS")));
    }

    const oldDecision = createRecord({
      id: "old-session-cache-decision", type: "decision", project: project.name, projectKey: project.key,
      title: "Legacy session cache eviction policy", status: "accepted", subjectKey: "session-cache-policy",
      body: "## Decision\\nUse the legacy session cache eviction policy."
    });
    const currentDecision = createRecord({
      id: "current-session-cache-decision", type: "decision", project: project.name, projectKey: project.key,
      title: "Current session cache eviction policy", status: "accepted", subjectKey: "session-cache-policy",
      body: "## Decision\\nUse the current session cache eviction policy."
    });
    await service.store.insertRecord(oldDecision);
    await service.store.insertRecord(currentDecision);

    const supersession = await service.linkRecords({
      sourceId: currentDecision.id, targetId: oldDecision.id, type: "supersedes",
      evidence: "The user approved replacing the previous cache policy."
    }, project.key);
    assert.equal(supersession.linked, true);
    assert.equal((await service.read(oldDecision.id, project.key)).status, "superseded");
    assert.equal((await service.read(oldDecision.id, project.key)).supersededBy, currentDecision.id);
    assert.equal((await service.read(currentDecision.id, project.key)).supersedes, oldDecision.id);

    const staleHits = await service.search({
      query: "Legacy session cache eviction policy", projectKey: project.key, scope: "project", limit: 10
    });
    const stale = staleHits.find((item) => item.id === oldDecision.id);
    assert.ok(stale, "superseded records remain searchable for historical context");
    assert.ok(stale.relationshipWarnings.some((warning) => warning.includes("SUPERSEDED")));

    const replay = await service.linkRecords({
      sourceId: currentDecision.id, targetId: oldDecision.id, type: "supersedes",
      evidence: "The user approved replacing the previous cache policy."
    }, project.key);
    assert.equal(replay.replayed, true, "repeated supersession is idempotent");
    assert.equal((await service.store.healthCheck()).ok, true);
  });
}
