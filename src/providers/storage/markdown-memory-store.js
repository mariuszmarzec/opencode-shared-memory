import { randomUUID } from "node:crypto"
import { MemoryStore } from "./memory-store.js"
import { parseRecord, serializeRecord, toRecordPayload, recordRelativePath, parseConflict, serializeConflict } from "../../utils/records.js"

export class MarkdownMemoryStore extends MemoryStore {
  constructor(storage) { super(); this.storage = storage; this.provider = "markdown" }
  async initialize() {
    await this.storage.ensure()
    await this.storage.ensureDirectory?.("projects")
    await this.storage.ensureDirectory?.("global")
    await this.recoverTransactions()
    return this.healthCheck()
  }
  async close() {}
  async getRecord(id, { projectKey = null, includeExpired = true } = {}) {
    const rows = await this.listRecords({ projectKey, includeExpired, visibility: null })
    return rows.find((record) => record.id === id) || null
  }
  async listRecords({ projectKey = null, scope = "all", includeExpired = false, visibility = null, type = null, status = null, strict = false } = {}) {
    const roots = scope === "global" ? ["global"] : projectKey
      ? ["projects/" + projectKey, "global"]
      : ["projects", "global"]
    const files = []
    for (const root of roots) files.push(...await this.storage.list(root))
    const seen = new Set(), output = []
    for (const file of files.filter((item) => item.endsWith(".md") && !item.endsWith("/INDEX.md")).sort()) {
      const content = await this.storage.read(file)
      if (!content) continue
      const record = parseRecord(content, file)
      if (!record) { if (strict) throw new Error("Malformed Markdown memory record: " + file); continue }
      if (seen.has(record.id)) throw new Error("Duplicate memory record ID: " + record.id)
      seen.add(record.id)
      if (projectKey && record.projectKey !== "global" && record.projectKey !== projectKey) continue
      if (scope === "global" && record.projectKey !== "global") continue
      if (!includeExpired && record.expiresAt && record.expiresAt <= new Date()) continue
      if (visibility && record.visibility !== visibility) continue
      if (type && record.type !== type) continue
      if (status && record.status !== status) continue
      output.push(record)
    }
    return output
  }
  async insertRecord(record) {
    const payload = toRecordPayload(record)
    if (await this.getRecord(payload.id, { includeExpired: true })) throw new Error("Memory record already exists: " + payload.id)
    return this.writeRecord(payload)
  }
  async updateRecord(record) {
    const payload = toRecordPayload(record)
    const previous = await this.getRecord(payload.id, { includeExpired: true })
    if (!previous) throw new Error("Memory record does not exist: " + payload.id)
    return this.writeRecord(payload, previous)
  }
  async upsertRecord(record) {
    const payload = toRecordPayload(record)
    const previous = await this.getRecord(payload.id, { includeExpired: true })
    if (previous && payload.type === "decision" && ["accepted", "superseded", "rejected"].includes(previous.status)) {
      return { changed: false, record: previous, preserved: true, file: previous.path }
    }
    return this.writeRecord(payload, previous)
  }
  async writeRecord(payload, previous = null) {
    if (previous?.createdAt) payload.created_at = previous.createdAt.toISOString()
    const file = recordRelativePath(payload)
    const old = await this.storage.read(file)
    const next = serializeRecord(payload)
    if (old === next) return { changed: false, record: previous || parseRecord(next, file), file }
    if (previous) payload.updated_at = new Date().toISOString()
    const content = serializeRecord(payload)
    await this.storage.write(file, content)
    return { changed: true, record: parseRecord(content, file), file }
  }
  async deleteRecord(id) {
    const record = await this.getRecord(id, { includeExpired: true })
    if (!record) return false
    return this.storage.remove(record.path)
  }
  async listExpiredRecords(now = new Date()) {
    return (await this.listRecords({ includeExpired: true, visibility: null })).filter((record) => record.expiresAt && record.expiresAt <= now)
  }
  async deleteExpiredRecords(now = new Date()) {
    const expired = await this.listExpiredRecords(now)
    for (const record of expired) await this.storage.remove(record.path)
    return expired.map((record) => record.id)
  }
  async getConflict(id) {
    const rows = await this.listConflicts({ status: null })
    return rows.find((item) => item.id === id) || null
  }
  async listConflicts({ projectKey = null, status = "open", strict = false } = {}) {
    const roots = projectKey ? ["projects/" + projectKey, "global"] : ["projects", "global"]
    const files = []
    for (const root of roots) files.push(...await this.storage.list(root))
    const output = [], seen = new Set()
    for (const file of files.filter((item) => item.endsWith(".json") && item.includes("/conflicts/")).sort()) {
      const content = await this.storage.read(file)
      const item = parseConflict(content)
      if (!item) { if (strict) throw new Error("Malformed decision conflict record: " + file); continue }
      if (seen.has(item.id)) throw new Error("Duplicate decision conflict ID: " + item.id)
      seen.add(item.id)
      if ((projectKey && item.project_key !== "global" && item.project_key !== projectKey) || (status && item.status !== status)) continue
      output.push(item)
    }
    return output.sort((a, b) => a.created_at.localeCompare(b.created_at))
  }
  async upsertConflict(conflict) {
    const file = (conflict.project_key === "global" ? "global" : "projects/" + conflict.project_key) + "/conflicts/" + conflict.id + ".json"
    await this.storage.write(file, serializeConflict(conflict))
    return conflict
  }
  async applyChanges({ upsertRecords = [], deleteRecordIds = [], upsertConflicts = [] } = {}) {
    const operations = []
    for (const record of upsertRecords) {
      const payload = toRecordPayload(record)
      const file = recordRelativePath(payload)
      operations.push({ path: file, content: serializeRecord(payload) })
    }
    for (const id of deleteRecordIds) {
      const record = await this.getRecord(id, { includeExpired: true })
      if (record) operations.push({ path: record.path, delete: true })
    }
    for (const conflict of upsertConflicts) {
      const file = (conflict.project_key === "global" ? "global" : "projects/" + conflict.project_key) + "/conflicts/" + conflict.id + ".json"
      operations.push({ path: file, content: serializeConflict(conflict) })
    }
    const journal = ".transactions/" + randomUUID() + ".json"
    await this.storage.write(journal, JSON.stringify({ schema_version: 1, state: "prepared", operations }))
    for (const operation of operations) {
      if (operation.delete) await this.storage.remove(operation.path)
      else await this.storage.write(operation.path, operation.content)
    }
    await this.storage.remove(journal)
  }
  async recoverTransactions() {
    for (const file of await this.storage.list(".transactions")) {
      if (!file.endsWith(".json")) continue
      const journal = JSON.parse(await this.storage.read(file))
      if (journal.schema_version !== 1 || journal.state !== "prepared" || !Array.isArray(journal.operations)) continue
      for (const operation of journal.operations) {
        if (operation.delete) await this.storage.remove(operation.path)
        else await this.storage.write(operation.path, operation.content)
      }
      await this.storage.remove(file)
    }
  }
  async healthCheck() {
    const records = await this.listRecords({ includeExpired: true, visibility: null })
    return { ok: true, provider: "markdown", recordCount: records.length }
  }
  async withLock(name, callback) {
    return this.storage.withLock ? this.storage.withLock(name, callback) : callback()
  }
}
