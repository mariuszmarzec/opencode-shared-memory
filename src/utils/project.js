import fs from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import { slugify } from "./text.js"

export async function resolveProject(directory, fallbackProjectID = "unknown") {
  const cwd = path.resolve(directory || process.cwd())
  const gitRoot = await findGitRoot(cwd)
  const root = gitRoot || cwd
  const remote = gitRoot ? await readOriginRemote(gitRoot) : null
  const identity = remote || `${fallbackProjectID}:${root}`
  const name = remote ? remote.split(/[/:]/).filter(Boolean).at(-1).replace(/\.git$/i, "") : path.basename(root) || "project"
  const key = `${slugify(name)}-${createHash("sha256").update(identity).digest("hex").slice(0, 8)}`
  return { key, name, directory: root, isGit: Boolean(gitRoot) }
}

async function findGitRoot(start) {
  let current = start
  while (true) {
    try {
      await fs.access(path.join(current, ".git"))
      return current
    } catch { /* continue upwards */ }
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

async function readOriginRemote(root) {
  let gitDir = path.join(root, ".git")
  try {
    const stat = await fs.stat(gitDir)
    if (stat.isFile()) {
      const pointer = await fs.readFile(gitDir, "utf8")
      const match = pointer.match(/^gitdir:\s*(.+)$/m)
      if (match) {
        gitDir = path.resolve(root, match[1].trim())
        try {
          const common = await fs.readFile(path.join(gitDir, "commondir"), "utf8")
          gitDir = path.resolve(gitDir, common>