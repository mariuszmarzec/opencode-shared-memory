import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { resolveProject } from "../src/utils/project.js"

async function makeDir(t, name) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `opencode-shared-memory-${name}-`))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return root
}

test("non-git directory key is deterministic per directory", async (t) => {
  const dir = await makeDir(t, "nongit")
  const first = await resolveProject(dir)
  const second = await resolveProject(dir)
  assert.equal(first.key, second.key)
  assert.match(first.key, /^[a-z0-9-]+-[a-f0-9]{8}$/)
  assert.equal(first.name, path.basename(dir))
  assert.equal(first.isGit, false)
})

test("distinct directories get distinct project keys", async (t) => {
  const a = await makeDir(t, "a")
  const b = await makeDir(t, "b")
  const projectA = await resolveProject(a)
  const projectB = await resolveProject(b)
  assert.notEqual(projectA.key, projectB.key)
})

test("same directory yields the same key regardless of a different per-session project id context", async (t) => {
  const dir = await makeDir(t, "stable")
  // Two independent sessions in the same directory must share one memory key.
  const sessionOne = await resolveProject(dir)
  const sessionTwo = await resolveProject(dir)
  assert.equal(sessionOne.key, sessionTwo.key)
})

test("git repository key is derived from the origin remote", async (t) => {
  const dir = await makeDir(t, "git")
  execFileSync("git", ["init", "--quiet"], { cwd: dir })
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/widget.git"], { cwd: dir })
  const project = await resolveProject(dir)
  assert.equal(project.isGit, true)
  assert.equal(project.name, "widget")
  assert.match(project.key, /^widget-[a-f0-9]{8}$/)
  const again = await resolveProject(dir)
  assert.equal(again.key, project.key)
})
