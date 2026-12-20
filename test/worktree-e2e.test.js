import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { resolveProject } from "../src/utils/project.js"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { MarkdownSearchProvider } from "../src/providers/search/markdown-search.js"
import { MemoryService } from "../src/memory-service.js"
import { createRecord, serializeRecord, parseRecord } from "../src/utils/records.js"
import { resolveOptions } from "../src/config/options.js"

async function git(directory, args) {
  const { spawn } = await import("node:child_process")
  await new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: directory, stdio: "ignore" })
    child.on("error", reject)
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error("git exited " + code)))
  })
}

test("two Git worktrees with the same origin share project key and Markdown memory", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-worktrees-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const bare = path.join(root, "origin.git"), a = path.join(root, "worktree-a"), b = path.join(root, "worktree-b")
  await fs.mkdir(root, { recursive: true })
  await git(root, ["init", "--bare", bare])
  await git(root, ["clone", bare, a])
  await git(a, ["config", "user.email", "test@example.invalid"])
  await git(a, ["config", "user.name", "Test"])
  await fs.writeFile(path.join(a, "README.md"), "fixture")
  await git(a, ["add", "README.md"]); await git(a, ["commit", "-m", "fixture"])
  await git(a, ["push", "-u", "origin", "HEAD"])
  await git(root, ["clone", bare, b])

  const identityA = await resolveProject(a), identityB = await resolveProject(b)
  assert.equal(identityA.key, identityB.key)

  const storageRoot = path.join(root, "isolated-storage")
  const options = resolveOptions({ storagePath: storageRoot })
  const storageA = new FilesystemStorage(storageRoot)
  const serviceA = new MemoryService({ storage: storageA, search: new MarkdownSearchProvider(storageA, options.search), options })
  await serviceA.initialize()
  const record = createRecord({ type: "decision", project: identityA.name, projectKey: identityA.key, title: "Worktree decision", status: "accepted", subjectKey: "worktree-sharing", body: "Share memory across same-origin worktrees" })
  const recordPath = "projects/" + identityA.key + "/decisions/" + record.id + ".md"
  await storageA.write(recordPath, serializeRecord(record))

  const storageB = new FilesystemStorage(storageRoot)
  const serviceB = new MemoryService({ storage: storageB, search: new MarkdownSearchProvider(storageB, options.search), options })
  await serviceB.initialize()
  const found = await serviceB.search({ query: "worktree decision", projectKey: identityB.key, scope: "project" })
  assert.equal(found.some((item) => item.id === record.id), true)
  assert.equal((await serviceB.read(record.id, identityB.key)).status, "accepted")
})

test("different Git remote URLs do not share project memory", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-remotes-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const a = path.join(root, "same-name-a"), b = path.join(root, "same-name-b")
  await fs.mkdir(a); await fs.mkdir(b)
  await git(a, ["init"]); await git(b, ["init"])
  await git(a, ["remote", "add", "origin", "https://github.com/acme/project.git"])
  await git(b, ["remote", "add", "origin", "https://github.com/other/project.git"])
  const identityA = await resolveProject(a), identityB = await resolveProject(b)
  assert.notEqual(identityA.key, identityB.key)
  assert.equal(identityA.name, identityB.name)
})
