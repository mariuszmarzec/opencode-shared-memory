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
import { createRecord } from "../src/utils/records.js"

for (const provider of ["markdown", "sqlite"]) {
  test(provider + " search filters preserve project, status, type, visibility and expiry", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-search-contract-"))
    const storagePath = path.join(root, "markdown")
    const storage = new FilesystemStorage(storagePath)
    const store = provider === "sqlite"
      ? new SqliteMemoryStore(path.join(root, "memory.sqlite"))
      : new MarkdownMemoryStore(storage)
    await store.initialize()
    const search = provider === "sqlite"
      ? new Fts5SearchProvider(store)
      : new MarkdownSearchProvider(storage)
    await search.initialize?.(store)
    t.after(async () => {
      await store.close()
      await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    })

    const records = [
      createRecord({ id: "accepted-auth", type: "decision", project: "A", projectKey: "project-a", title: "Authentication token policy", status: "accepted", body: "Store the authentication token safely." }),
      createRecord({ id: "proposed-auth", type: "decision", project: "A", projectKey: "project-a", title: "Authentication token proposal", status: "proposed", body: "Cache the authentication token in memory." }),
      createRecord({ id: "constraint-auth", type: "constraint", project: "A", projectKey: "project-a", title: "Authentication token constraint", status: "observed", body: "Never log an authentication token." }),
      createRecord({ id: "global-auth", type: "constraint", project: "global", projectKey: "global", scope: "global", title: "Global authentication token rule", status: "observed", body: "Authentication token values are sensitive." }),
      createRecord({ id: "other-project-auth", type: "decision", project: "B", projectKey: "project-b", title: "Authentication token elsewhere", status: "accepted", body: "Another project's authentication token." }),
      createRecord({ id: "private-auth", type: "decision", project: "A", projectKey: "project-a", title: "Private authentication token", status: "accepted", visibility: "private", body: "Private authentication token note." }),
      createRecord({ id: "expired-auth", type: "decision", project: "A", projectKey: "project-a", title: "Expired authentication token", status: "accepted", body: "Expired authentication token note.", expiresAt: new Date("2020-01-01T00:00:00.000Z") })
    ]
    for (const record of records) await store.insertRecord(record)

    const projectHits = await search.search({ query: "authentication token", projectKey: "project-a", scope: "project", limit: 20 })
    const projectIds = new Set(projectHits.map((hit) => hit.id))
    for (const id of ["accepted-auth", "proposed-auth", "constraint-auth", "global-auth"]) assert.ok(projectIds.has(id), id)
    for (const id of ["other-project-auth", "private-auth", "expired-auth"]) assert.equal(projectIds.has(id), false, id)

    const acceptedHits = await search.search({ query: "authentication token", projectKey: "project-a", scope: "project", status: "accepted", limit: 20 })
    assert.deepEqual(new Set(acceptedHits.map((hit) => hit.id)), new Set(["accepted-auth"]))

    const constraintHits = await search.search({ query: "authentication token", projectKey: "project-a", scope: "project", type: "constraint", limit: 20 })
    assert.deepEqual(new Set(constraintHits.map((hit) => hit.id)), new Set(["constraint-auth", "global-auth"]))

    const allHits = await search.search({ query: "authentication token", projectKey: "project-a", scope: "all", limit: 20 })
    assert.ok(allHits.some((hit) => hit.id === "other-project-auth"))
    assert.equal(allHits.some((hit) => hit.id === "private-auth"), false)
    assert.equal(allHits.some((hit) => hit.id === "expired-auth"), false)
  })
}
