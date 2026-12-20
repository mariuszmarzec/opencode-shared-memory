import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { SqliteMemoryStore } from "../src/providers/storage/sqlite-memory-store.js"

const storeModule = new URL("../src/providers/storage/sqlite-memory-store.js", import.meta.url).href
const recordsModule = new URL("../src/utils/records.js", import.meta.url).href

test("independent Node processes concurrently initialize, read and write the same SQLite database", { timeout: 60000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-concurrency-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const databasePath = path.join(root, "concurrent.sqlite")
  const script = `
    import { SqliteMemoryStore } from ${JSON.stringify(storeModule)}
    import { createRecord } from ${JSON.stringify(recordsModule)}
    const databasePath = process.argv[1]
    const worker = process.argv[2]
    const store = new SqliteMemoryStore(databasePath, { busyTimeout: 15000 })
    await store.initialize()
    for (let index = 0; index < 20; index++) {
      const record = createRecord({
        id: worker + "-" + index,
        type: "discovery",
        project: "Concurrent project",
        projectKey: "concurrent-project",
        title: "Concurrent FTS token " + worker + " " + index,
        body: "Concurrent process writes a searchable concurrency token to the shared SQLite database.",
        tags: ["concurrency", worker],
        createdAt: new Date("2026-12-20T00:00:00.000Z")
      })
      await store.insertRecord(record)
      if (index % 4 === 0) {
        const hits = await store.searchRecords({ query: "concurrency token", projectKey: "concurrent-project", scope: "project", limit: 50 })
        if (!Array.isArray(hits)) throw new Error("Concurrent FTS query did not return an array")
      }
    }
    await store.close()
  `
  const runWorker = (id) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, databasePath, id], { windowsHide: true })
    let stdout = "", stderr = ""
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.once("error", reject)
    child.once("close", (code) => code === 0 ? resolve(stdout) : reject(new Error("worker " + id + " exited " + code + ": " + stderr)))
  })
  await Promise.all([runWorker("worker-a"), runWorker("worker-b")])
  const store = new SqliteMemoryStore(databasePath, { busyTimeout: 15000 })
  await store.initialize()
  const records = await store.listRecords({ projectKey: "concurrent-project", includeExpired: true, visibility: null })
  assert.equal(records.length, 40)
  const hits = await store.searchRecords({ query: "concurrency token", projectKey: "concurrent-project", scope: "project", limit: 50 })
  assert.equal(hits.length, 40)
  assert.equal((await store.healthCheck()).ok, true)
  await store.close()
})
