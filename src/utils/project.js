import fs from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import { slugify } from "./text.js"

export async function resolveProject(directory) {
  const cwd = path.resolve(directory || process.cwd())
  const gitRoot = await findGitRoot(cwd)
  const root = gitRoot || cwd
  const remote = gitRoot ? await readOriginRemote(gitRoot) : null
  // Non-git directories are identified by their absolute path. Including a
  // per-session project ID here would fragment the same directory's memory
  // across independent sessions.
  const identity = remote || root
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
          gitDir = path.resolve(gitDir, common.trim())
        } catch { /* ordinary .git file */ }
      }
    }
    const config = await fs.readFile(path.join(gitDir, "config"), "utf8")
    const remoteSection = config.match(/\[remote "origin"\]([\s\S]*?)(?=\n\[|$)/)
    const url = remoteSection?.[1]?.match(/^\s*url\s*=\s*(.+)$/m)?.[1]?.trim()
    if (!url) return null
    return normalizeRemote(url)
  } catch {
    return null
  }
}

function normalizeRemote(remote) {
  let value = remote.trim().replace(/\.git$/i, "")
  value = value.replace(/^git@([^:]+):/, "$1/")
  value = value.replace(/^ssh:\/\//, "").replace(/^https?:\/\//, "")
  value = value.replace(/^[^/@]+:[^/@]+@/, "")
  return value.toLowerCase()
}
