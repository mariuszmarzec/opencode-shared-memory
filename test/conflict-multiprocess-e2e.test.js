import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { SqliteMemoryStore } from "../src/providers/storage/sqlite-memory-store.js"
import { Fts5SearchProvider } from "../src/providers/search/fts5-search.js"
import { MemoryService } from "../src/memory-service.js"
import { resolveOptions } from "../src/config/options.js"
import { resolveProject } from "../src/utils/project.js"
import { createRecord } from "../src/utils/records.js"

const workerPath = fileURLToPath(new URL("../test-support/conflict-process-worker.js", import.meta.url))

async function git(directory, args) {
  await new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: directory, stdio: "ignore" })
    child.on("error", reject)
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error("git exited " + code + ": " + args.join(" "))))
  })
}

function withTimeout(promise, timeoutMs, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs) })
  ]).finally(() => clearTimeout(timer))
}

function startPluginProcess(storagePath, sqlitePath, workspace) {
  const child = spawn(process.execPath, [workerPath, storagePath, sqlitePath, workspace], {
    stdio: ["pipe", "pipe", "pipe"]
  })
  const messages = []
  const waiters = []
  let stderr = ""
  let exited = false
  let exitInfo = null
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => { stderr += chunk })
  child.on("exit", (code, signal) => {
    exited = true
    exitInfo = { code, signal }
    while (waiters.length) waiters.shift()(new Error("Plugin process exited unexpectedly: " + JSON.stringify(exitInfo) + "\n" + stderr))
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on("line", (line) => {
    let value
    try { value = JSON.parse(line) }
    catch (error) { stderr += "Invalid worker output: " + line + "\n"; return }
    const waiter = waiters.shift()
    if (waiter) waiter(value)
    else messages.push(value)
  })
  const next = () => {
    if (messages.length) return Promise.resolve(messages.shift())
    if (exited) return Promise.reject(new Error("Plugin process exited: " + JSON.stringify(exitInfo) + "\n" + stderr))
    return new Promise((resolve, reject) => waiters.push((value) => value instanceof Error ? reject(value) : resolve(value)))
  }
  let sequence = 0
  return {
    child,
    stderr: () => stderr,
    async ready() {
      const message = await withTimeout(next(), 30000, "Plugin process did not finish setup")
      assert.equal(message.ready, true, "plugin setup failed: " + stderr)
    },
    async command(command) {
      const id = ++sequence
      const response = next()
      child.stdin.write(JSON.stringify({ id, ...command }) + "\n")
      const message = await withTimeout(response, 30000, "Plugin process command timed out: " + command.op)
      assert.equal(message.id, id)
      if (!message.ok) throw new Error("Plugin process command failed: " + message.error)
      return message.result
    },
    async stop() {
      if (exited) return
      try { await this.command({ op: "shutdown" }) } catch {}
      child.stdin.end()
      if (!exited) await withTimeout(new Promise((resolve) => child.once("exit", resolve)), 10000, "Plugin process did not stop")
    }
  }
}

test("independent plugin processes reject stale choices, replay identical approval, and inject the committed decision after restart", { timeout: 90000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-conflict-processes-"))
  const processes = []
  t.after(async () => {
    await Promise.all(processes.map((process) => process.stop()))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
  })

  const bare = path.join(root, "origin.git")
  const checkout = path.join(root, "checkout")
  const worktreeA = path.join(root, "worktree-a")
  const worktreeB = path.join(root, "worktree-b")
  await git(root, ["init", "--bare", bare])
  await git(root, ["clone", bare, checkout])
  await git(checkout, ["config", "user.email", "test@example.invalid"])
  await git(checkout, ["config", "user.name", "Shared Memory Test"])
  await fs.writeFile(path.join(checkout, "README.md"), "fixture")
  await git(checkout, ["add", "README.md"])
  await git(checkout, ["commit", "-m", "fixture"])
  await git(checkout, ["push", "-u", "origin", "HEAD"])
  await git(checkout, ["branch", "conflict-process-a"])
  await git(checkout, ["branch", "conflict-process-b"])
  await git(checkout, ["worktree", "add", worktreeA, "conflict-process-a"])
  await git(checkout, ["worktree", "add", worktreeB, "conflict-process-b"])

  const identityA = await resolveProject(worktreeA)
  const identityB = await resolveProject(worktreeB)
  assert.equal(identityA.key, identityB.key, "same-origin worktrees must share one project key")

  const storagePath = path.join(root, "shared-memory")
  const sqlitePath = path.join(root, "shared-memory.sqlite")
  const options = resolveOptions({
    storagePath,
    storage: { provider: "sqlite", sqlitePath },
    search: { provider: "fts5" }
  })
  const storage = new FilesystemStorage(storagePath)
  const store = new SqliteMemoryStore(sqlitePath)
  const service = new MemoryService({
    storage, store, search: new Fts5SearchProvider(store), options
  })
  await service.initialize()
  const accepted = createRecord({
    id: "accepted-process-database",
    type: "decision", project: identityA.name, projectKey: identityA.key,
    title: "Local database", status: "accepted", subjectKey: "local-persistence",
    body: "## Decision\nUse PostgreSQL for local persistence"
  })
  await store.insertRecord(accepted)
  await service.saveExtraction({
    project: identityA,
    extraction: { decisions: [{
      title: "Local database replacement",
      decision: "Replace PostgreSQL with SQLite for local persistence",
      subjectKey: "local-persistence"
    }] }
  })
  await service.detectAndPersistConflicts(identityA.key)
  const conflicts = await service.listConflicts(identityA.key)
  assert.equal(conflicts.length, 1, "fixture must produce one pending conflict")
  const pending = conflicts[0]
  await service.close()

  // B observes and retains the original conflict version in its long-lived process.
  const processB = startPluginProcess(storagePath, sqlitePath, worktreeB)
  processes.push(processB)
  await processB.ready()
  const observed = await processB.command({ op: "read-conflict", conflictId: pending.id })
  assert.equal(observed.status, "open")
  assert.equal(observed.version, pending.version)
  assert.equal(observed.accepted.status, "accepted")
  assert.equal(observed.proposed.status, "proposed")

  // A independently approves the proposal through the production plugin tool.
  const processA = startPluginProcess(storagePath, sqlitePath, worktreeA)
  processes.push(processA)
  await processA.ready()
  const approval = await processA.command({
    op: "resolve",
    input: {
      conflictId: pending.id, expectedVersion: observed.version,
      action: "proposal_approved", evidence: "Approve SQLite as the local persistence replacement"
    }
  })
  assert.match(approval.content, /Conflict resolved: proposal_approved/)

  // B first repeats exactly A's outcome. It must not write new evidence or timestamps.
  const replay = await processB.command({
    op: "resolve",
    input: {
      conflictId: pending.id, expectedVersion: observed.version,
      action: "proposal_approved", evidence: "Retry the same SQLite approval from process B"
    }
  })
  assert.match(replay.content, /Idempotent replay; no changes were written/)

  // A different choice made against B's stale version must be rejected with the new state.
  const staleChoice = await processB.command({
    op: "resolve",
    input: {
      conflictId: pending.id, expectedVersion: observed.version,
      action: "kept_existing", evidence: "Keep PostgreSQL rather than SQLite"
    }
  })
  assert.match(staleChoice.content, /no mutation was performed/i)
  assert.match(staleChoice.content, /proposal_approved/)
  assert.match(staleChoice.content, /superseded/)
  assert.match(staleChoice.content, /accepted/)

  await processB.stop()
  await processA.stop()

  // A fresh plugin process models a new OpenCode session after restart and invokes
  // the real context hook against the committed canonical SQLite store.
  const freshProcess = startPluginProcess(storagePath, sqlitePath, worktreeB)
  processes.push(freshProcess)
  await freshProcess.ready()
  const context = await freshProcess.command({ op: "context", prompt: "SQLite" })
  assert.match(context, /Replace PostgreSQL with SQLite for local persistence/)
  assert.match(context, /Local database replacement/)
  assert.doesNotMatch(context, /accepted-process-database/)
  await freshProcess.stop()

  // Verify the canonical state after all three independent plugin lifetimes.
  const verificationStore = new SqliteMemoryStore(sqlitePath, { readonly: true })
  await verificationStore.initialize()
  try {
    assert.equal((await verificationStore.getRecord(accepted.id)).status, "superseded")
    const current = (await verificationStore.listRecords({ projectKey: identityA.key }))
      .find((record) => record.title === "Local database replacement")
    assert.equal(current.status, "accepted")
    const resolved = await verificationStore.getConflict(pending.id)
    assert.equal(resolved.status, "resolved")
    assert.equal(resolved.resolution.action, "proposal_approved")
  } finally {
    await verificationStore.close()
  }
})
