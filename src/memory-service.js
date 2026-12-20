import { randomUUID } from "node:crypto"
import {
  createRecord, parseRecord, recordRelativePath, serializeRecord, temporaryExpiry
} from "./utils/records.js"
import { renderGlobalIndex, renderProjectIndex } from "./context/index-renderer.js"

export class MemoryService {
  constructor({ storage, search, options, logger = () => {} }) {
    this.storage = storage
    this.searchProvider = search
    this.options = options
    this.logger = logger
    this.projectLocks = new Map()
  }

  async initialize() {
    await this.storage.ensure()
    await this.storage.ensureDirectory?.("projects")
    await this.storage.ensureDirectory?.("global")
    await this.searchProvider.initialize?.(this.storage)
    await this.cleanupExpired()
    await this.rebuildAllProjectIndexes()
    await this.rebuildGlobalIndex()
  }

  async saveExtraction({ project, extraction, createdAt = new Date() }) {
    if (!project?.key) throw new Error("Project identity is required to save memory")
    if (!extraction || typeof extraction !== "object") return { saved: false, files: [] }

    return this.withProjectLock(project.key, async () => {
      const files = []
      const indexedRecords = []
      const persist = async (record) => {
        const result = await this.upsertRecord(record)
        if (result.changed) {
          files.push(result.file)
          indexedRecords.push(result.record)
        }
        return result
      }

      for (const decision of extraction.decisions || []) {
        if (!decision.title || !decision.decision) continue
        const status = decision.status === "accepted" ? "accepted" : "proposed"
        const record = createRecord({
          type: "decision", project: project.name, projectKey: project.key,
          title: decision.title, status,
          body: [
            "## Decision\n" + decision.decision,
            decision.rationale ? "## Rationale\n" + decision.rationale : "",
            decision.userApprovalEvidence ? "## User approval evidence\n> " + decision.userApprovalEvidence : "",
            "## Change policy\nAn accepted decision must not be superseded by an agent suggestion or PR comment alone. A new explicit decision is required."
          ].filter(Boolean).join("\n\n"),
          tags: decision.tags, createdAt,
          expiresAt: temporaryExpiry("decision", createdAt, this.options.retention, status)
        })
        await persist(record)
      }

      for (const constraint of extraction.constraints || []) {
        if (!constraint.title || !constraint.detail) continue
        await persist(createRecord({
          type: "constraint", project: project.name, projectKey: project.key,
          title: constraint.title, status: "observed", body: constraint.detail,
          tags: constraint.tags, createdAt
        }))
      }

      for (const discovery of extraction.discoveries || []) {
        if (!discovery.title || !discovery.detail) continue
        await persist(createRecord({
          type: "discovery", project: project.name, projectKey: project.key,
          title: discovery.title, status: "observed", body: discovery.detail,
          tags: discovery.tags, createdAt,
          expiresAt: temporaryExpiry("discovery", createdAt, this.options.retention)
        }))
      }

      for (const unresolved of extraction.unresolved || []) {
        if (!unresolved.title || !unresolved.detail) continue
        await persist(createRecord({
          type: "unresolved", project: project.name, projectKey: project.key,
          title: unresolved.title, status: "open", body: unresolved.detail,
          tags: unresolved.tags, createdAt,
          expiresAt: temporaryExpiry("unresolved", createdAt, this.options.retention)
        }))
      }

      for (const rejected of extraction.rejectedApproaches || []) {
        if (!rejected.title || !rejected.detail) continue
        await persist(createRecord({
          type: "discovery", project: project.name, projectKey: project.key,
          title: "Rejected approach: " + rejected.title, status: "rejected",
          body: rejected.detail, tags: [...(rejected.tags || []), "rejected-approach"],
          createdAt, expiresAt: temporaryExpiry("discovery", createdAt, this.options.retention)
        }))
      }

      if (extraction.summary) {
        await persist(createRecord({
          id: "session-" + randomUUID(),
          type: "session_summary", project: project.name, projectKey: project.key,
          title: "Session summary: " + String(extraction.summary).slice(0, 80),
          status: "captured", body: String(extraction.summary).slice(0, 4500),
          tags: ["session", "summary"], createdAt,
          expiresAt: temporaryExpiry("session_summary", createdAt, this.options.retention)
        }))
      }

      if (!files.length) return { saved: false, files: [], reason: "no-new-or-updated-records" }

      try {
        await this.searchProvider.index?.(indexedRecords)
      } catch (error) {
        this.logger("warn", "Secondary search index update failed; Markdown remains canonical", {
          message: error.message, records: indexedRecords.length
        })
      }
      await this.rebuildProjectIndex(project.key, project.name)
      await this.rebuildGlobalIndex()
      return { saved: true, files, records: indexedRecords.length }
    })
  }

  async upsertRecord(record) {
    const file = recordRelativePath(record)
    const existingContent = await this.storage.read(file)
    if (existingContent) {
      const previous = parseRecord(existingContent, file)
      if (previous?.type === "decision" && previous.status === "accepted" && record.status !== "accepted") {
        return { changed: false, file, record: previous, preservedAccepted: true }
      }
      if (previous?.createdAt) {
        record.created_at = previous.createdAt.toISOString()
        record.expires_at = temporaryExpiry(
          record.type, previous.createdAt, this.options.retention, record.status
        )?.toISOString() || null
      }
      if (previous?.status === "accepted" && record.type === "decision") {
        record.status = "accepted"
        record.expires_at = null
      }
      const nextContent = serializeRecord(record)
      if (nextContent === existingContent) return { changed: false, file, record: previous }
      await this.storage.write(file, nextContent)
      return { changed: true, file, record: parseRecord(nextContent, file) }
    }
    const nextContent = serializeRecord(record)
    await this.storage.write(file, nextContent)
    return { changed: true, file, record: parseRecord(nextContent, file) }
  }

  async search({ query, projectKey, scope = "project", limit } = {}) {
    return this.searchProvider.search({
      query, projectKey, scope,
      limit: limit || this.options.search.maxResults
    })
  }

  async read(id, projectKey = null) {
    const safeId = String(id || "")
    if (!/^[a-z0-9][a-z0-9._-]{1,159}$/i.test(safeId)) {
      throw new Error("Invalid memory record ID")
    }
    const roots = projectKey ? ["projects/" + projectKey, "global"] : ["projects", "global"]
    for (const root of roots) {
      const files = await this.storage.list(root)
      const file = files.find((candidate) => candidate.endsWith("/" + safeId + ".md") || candidate === safeId + ".md")
      if (!file) continue
      const content = await this.storage.read(file)
      const record = content ? parseRecord(content, file) : null
      if (!record || record.visibility !== "shared") continue
      if (projectKey && record.projectKey !== "global" && record.projectKey !== projectKey) continue
      if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) continue
      return { ...record, content }
    }
    return null
  }

  async readProjectIndex(projectKey) {
    return this.storage.read("projects/" + projectKey + "/INDEX.md")
  }

  async cleanupExpired(now = new Date()) {
    const files = [
      ...await this.storage.list("projects"),
      ...await this.storage.list("global")
    ]
    const removed = []
    const rescheduled = []
    const changedProjects = new Map()

    for (const file of files) {
      if (!file.endsWith(".md") || file.endsWith("/INDEX.md") || file === "INDEX.md") continue
      const content = await this.storage.read(file)
      const previous = content ? parseRecord(content, file) : null
      if (!previous) continue
      const createdAt = previous.createdAt || now
      const expiresAt = temporaryExpiry(previous.type, createdAt, this.options.retention, previous.status)

      if (expiresAt && expiresAt.getTime() <= now.getTime()) {
        await this.storage.remove(file)
        removed.push({ id: previous.id, path: file, projectKey: previous.projectKey })
        if (previous.projectKey !== "global") changedProjects.set(previous.projectKey, previous.project)
        continue
      }

      // Recalculate all surviving records so retention changes apply retroactively.
      const canonical = createRecord({
        id: previous.id, type: previous.type, project: previous.project,
        projectKey: previous.projectKey, title: previous.title, status: previous.status,
        visibility: previous.visibility, body: previous.body, tags: previous.tags,
        createdAt, expiresAt
      })
      const canonicalContent = serializeRecord(canonical)
      if (canonicalContent !== content) {
        await this.storage.write(file, canonicalContent)
        rescheduled.push(file)
        if (previous.projectKey !== "global") changedProjects.set(previous.projectKey, previous.project)
      }
    }

    if (removed.length || rescheduled.length) {
      for (const [projectKey, projectName] of changedProjects) {
        await this.rebuildProjectIndex(projectKey, projectName)
      }
      try {
        await this.searchProvider.remove?.(removed.map((item) => item.id))
      } catch (error) {
        this.logger("warn", "Expired records removed from Markdown but not secondary index", {
          message: error.message, count: removed.length
        })
      }
      await this.rebuildGlobalIndex()
    }
    return { removed, rescheduled }
  }

  async rebuildProjectIndex(projectKey, projectName = projectKey) {
    const content = await renderProjectIndex(
      this.storage, projectKey, projectName, this.options.context.maxIndexChars
    )
    await this.storage.write("projects/" + projectKey + "/INDEX.md", content)
    return content
  }

  async rebuildAllProjectIndexes() {
    const files = await this.storage.list("projects")
    const projects = new Map()
    for (const file of files) {
      if (!file.endsWith(".md") || file.endsWith("/INDEX.md")) continue
      const content = await this.storage.read(file)
      const record = content ? parseRecord(content, file) : null
      if (record && record.projectKey !== "global") projects.set(record.projectKey, record.project)
    }
    for (const [key, name] of projects) await this.rebuildProjectIndex(key, name)
  }

  async rebuildGlobalIndex() {
    const content = await renderGlobalIndex(this.storage, 3000)
    await this.storage.write("INDEX.md", content)
    return content
  }

  async withProjectLock(key, fn) {
    const previous = this.projectLocks.get(key) || Promise.resolve()
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const queued = previous.then(() => gate)
    this.projectLocks.set(key, queued)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this.projectLocks.get(key) === queued) this.projectLocks.delete(key)
    }
  }
}
