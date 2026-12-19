import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { StorageProvider } from "./storage-provider.js"

export class FilesystemStorage extends StorageProvider {
  constructor(root) {
    super()
    this.root = path.resolve(root)
  }

  resolve(relativePath = "") {
    const resolved = path.resolve(this.root, relativePath)
    if (resolved !== this.root && !resolved.startsWith(`${this.root}${path.sep}`)) {
      throw new Error(`Memory path escapes storage root: ${relativePath}`)
    }
    return resolved
  }

  async ensure() {
    await fs.mkdir(this.root, { recursive: true })
  }

  async ensureDirectory(relativePath) {
    await fs.mkdir(this.resolve(relativePath), { recursive: true })
  }

  async read(relativePath) {
    try {
      return await fs.readFile(this.resolve(relativePath), "utf8")
    } catch (error) {
      if (error.code === "ENOENT") return null
      throw error
    }
  }

  async write(relativePath, content) {
    const target = this.resolve(relativePath)
    await fs.mkdir(path.dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
    await fs.writeFile(temporary, String(content), { encoding: "utf8", mode: 0o600, flag: "wx" })
    await fs.rename(temporary, target)
    return target
  }

  async list(relativeDirectory = "") {
    const directory = this.resolve(relativeDirectory)
    let entries
    try {
      entries = await fs.readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (error.code === "ENOENT") return []
      throw error
    }
    const results = []
    for (const entry of entries) {
      const relative = path.posix.join(relativeDirectory.split(path.sep).join(path.posix.sep), entry.name)
      if (entry.isDirectory()) results.push(...await this.list(relative))
      else if (entry.isFile()) results.push(relative)
    }
    return results
  }

  async remove(relativePath) {
    try {
      await fs.unlink(this.resolve(relativePath))
      return true
    } catch (error) {
      if (error.code === "ENOENT") return false
      throw error
    }
  }
}
