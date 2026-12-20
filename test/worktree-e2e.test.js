import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { resolveProject } from "../src/utils/project.js"
import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { MarkdownSearchProvider } from "../src/providers/search/markdown-search.js"
import { MemoryService } from "../src/memory-service.js"
import { createRecord, serializeRecord } from "../src/utils/records.js"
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
  const bare = path.join(root, "origin.git")
  const checkout = path.join(root, "checkout")
  const a = path.join(root, "worktree-a")
  const b = path.join(root, "worktree-b")
  await git(root, ["init", "--bare", bare])
  await git(root, ["clone", bare, checkout])
  await git(checkout, ["config", "user.email", "test@example.invalid"])
  await git(checkout, ["config", "user.name", "Test"])
  await fs.writeFile(path.join(checkout, "README.md"), "fixture")
  await git(checkout, ["add", "README.md"])
  await git(checkout, ["commit", "-m", "fixture"])
  await git(checkout, ["push", "-u", "origin", "HEAD"])
  await git(checkout, ["branch", "memory-test-a"])
  await git(checkout, ["branch", "memory-test-b"])
  await git(checkout, ["worktree", "add", a, "memory-test-a"])
  await git(checkout, ["worktree", "add", b, "memory-test-b"])

  const identityA = await resolveProject(a)
  const identityB = await resolveProject(b)
  assert.equal(identityA.isGit, true)
  assert.equal(identityB.isGit, true)
  assert.equal(identityA.key, identityB.key)

  const storageRoot = path.join(root, "isolated-storage")
  const options = resolveOptions({ storagePath: storageRoot })
  const storageA = new FilesystemStorage(storageRoot)
  const serviceA = new MemoryService({ storage: storageA, search: new MarkdownSearchProvider(storageA, options.search), options })
  await serviceA.initialize()
  const record = createRecord({
    type: "decision", project: identityA.name, projectKey: identityA.key,
    title: "Worktree decision", status: "accepted", subjectKey: "worktree-sharing",
    body: "Share memory across same-origin worktrees"
  })
  await storageA.write("projects/" + identityA.key + "/decisions/" + record.id + ".md", serializeRecord(record))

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
  await fs.mkdir(a)
  await fs.mkdir(b)
  await git(a, ["init"])
  await git(b, ["init"])
  await git(a, ["remote", "add", "origin", "https://github.com/acme/project.git"])
  await git(b, ["remote", "add", "origin", "https://github.com/other/project.git"])
  const identityA = await resolveProject(a)
  const identityB = await resolveProject(b)
  assert.notEqual(identityA.key, identityB.key)
  assert.equal(identityA.name, identityB.name)
})
