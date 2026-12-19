import { randomUUID } from "node:crypto"
import { createRecord, parseRecord, recordRelativePath, serializeRecord, temporaryExpiry } from "./utils/records.js"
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
    await this.rebuildGlobalIndex()
  }

  async saveExtraction({ project, extraction, createdAt = new Date() }) {
    if (!project?.key) throw new Error("Project identity is required to save memory")
    return this.withProjectLock(project.key, async () => {
      const writes = []
      const indexedRecords = []
      const summaryParts = []
      if (extraction.summary) summaryParts.push(extraction.summary)

      for (const decision of extraction.decisions || []) {
        const record = createRecord({
          type: "decision",
          project: project.name,
          projectKey: project.key,
          title: decision.title,
          status: decision.status === "accepted" ? "accepted" : "proposed",
          body: [
            `## Decision\n${decision.decision}`,
            decision.rationale ? `## Rationale\n${decision.rationale}` : "",
            decision.userApprovalEvidence ? `## User approval evidence\n> ${decision.userApprovalEvidence}` : "",
            "## Change policy\nAn accepted decision must not be superseded by an agent suggestion or PR comment alone. A new explicit decision is required."
          ].filter(Boolean).join("\n\n"),
          tags: decision.tags,
          createdAt,
          expiresAt: decision.status === "accepted" ? null : temporaryExpiry("discovery", createdAt, this.options.retention)
        })
        const file = recordRelativePath(record)
        const existing = await this.storage.read(file)
        if (existing) {
          const previous = parseRecord(existing, file)
