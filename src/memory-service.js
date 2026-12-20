import { randomUUID, createHash } from "node:crypto"
import {
  createRecord, createConflict, parseRecord, parseConflict, recordRelativePath,
  serializeRecord, serializeConflict, temporaryExpiry, normalizeSubjectKey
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
    await this.recoverTransactions()
    await this.searchProvider.initialize?.(this.storage)
    await this.cleanupExpired()
    await this.rebuildAllProjectIndexes()
    await this.rebuildGlobalIndex()
  }

  async saveExtraction({ project, extraction, createdAt = new Date() }) {
    if (!project?.key) throw new Error("Project identity is required to save memory")
    if (!extraction || typeof extraction !== "object") return { saved: false, files: [] }
    return this.withProjectLock(project.key, async () => {
      const files = [], indexedRecords = []
      const persist = async (record) => {
        const result = await this.upsertRecord(record)
        if (result.changed) { files.push(result.file); indexedRecords.push(result.record) }
        return result
      }

      for (const decision of extraction.decisions || []) {
        if (!decision.title || !decision.decision) continue
        const status = "proposed" // extraction can never accept a decision; explicit resolution is separate
        const body = [
          "## Decision\n" + decision.decision,
          decision.rationale ? "## Rationale\n" + decision.rationale : "",
          "## Change policy\nAn accepted decision changes only through explicit memory.resolve_conflict approval."
        ].filter(Boolean).join("\n\n")
        const proposalKey = createHash("sha256").update([
          project.key, normalizeSubjectKey(decision.subjectKey) || "", decision.title.trim().toLowerCase(),
          decision.decision.trim().toLowerCase()
        ].join("\n")).digest("hex").slice(0, 20)
        const record = createRecord({
          id: "decision-" + proposalKey, type: "decision", project: project.name,
          projectKey: project.key, title: decision.title, status, body,
          tags: decision.tags, subjectKey: decision.subjectKey, createdAt,
          expiresAt: temporaryExpiry("decision", createdAt, this.options.retention, status)
        })
        await persist(record)
      }

      for (const constraint of extraction.constraints || []) {
        if (!constraint.title || !constraint.detail) continue
        await persist(createRecord({ type: "constraint", project: project.name, projectKey: project.key,
          title: constraint.title, status: "observed", body: constraint.detail, tags: constraint.tags, createdAt }))
      }
      for (const discovery of extraction.discoveries || []) {
        if (!discovery.title || !discovery.detail) continue
        await persist(createRecord({ type: "discovery", project: project.name, projectKey: project.key,
          title: discovery.title, status: "observed", body: discovery.detail, tags: discovery.tags, createdAt,
          expiresAt: temporaryExpiry("discovery", createdAt, this.options.retention) }))
      }
      for (const unresolved of extraction.unresolved || []) {
        if (!unresolved.title || !unresolved.detail) continue
        await persist(createRecord({ type: "unresolved", project: project.name, projectKey: project.key,
          title: unresolved.title, status: "open", body: unresolved.detail, tags: unresolved.tags, createdAt,
          expiresAt: temporaryExpiry("unresolved", createdAt, this.options.retention) }))
      }
      for (const rejected of extraction.rejectedApproaches || []) {
        if (!rejected.title || !rejected.detail) continue
        await persist(createRecord({ type: "discovery", project: project.name, projectKey: project.key,
          title: "Rejected approach: " + rejected.title, status: "rejected", body: rejected.detail,
          tags: [...(rejected.tags || []), "rejected-approach"], createdAt,
          expiresAt: temporaryExpiry("discovery", createdAt, this.options.retention) }))
      }
      if (extraction.summary) {
        const summaryHash = createHash("sha256").update(project.key + "\n" + extraction.summary).digest("hex").slice(0, 20)
        await persist(createRecord({ id: "session-" + summaryHash, type: "session_summary",
          project: project.name, projectKey: project.key,
          title: "Session summary: " + String(extraction.summary).slice(0, 80),
          status: "captured", body: String(extraction.summary).slice(0, 4500),
          tags: ["session", "summary"], createdAt,
          expiresAt: temporaryExpiry("session_summary", createdAt, this.options.retention) }))
      }

      if (!files.length) return { saved: false, files: [], reason: "no-new-or-updated-records", committed: true }
      await this.safeIndex(indexedRecords, project)
      return { saved: true, files, records: indexedRecords.length, committed: true }
    })
  }

  async upsertRecord(record) {
    const file = recordRelativePath(record)
    const existingContent = await this.storage.read(file)
    if (existingContent) {
      const previous = parseRecord(existingContent, file)
      if (record.type === "decision" && previous?.status === "accepted") {
        // An extraction with the same identity cannot mutate accepted state or content.
        return { changed: false, file, record: previous, preservedAccepted: true }
      }
      if (previous?.status === "superseded" && record.type === "decision") {
        return { changed: false, file, record: previous, preservedSuperseded: true }
      }
      if (previous?.createdAt) record.created_at = previous.createdAt.toISOString()
      const next = serializeRecord(record)
      if (next === existingContent) return { changed: false, file, record: previous }
      await this.storage.write(file, next)
      return { changed: true, file, record: parseRecord(next, file) }
    }
    const next = serializeRecord(record)
    await this.storage.write(file, next)
    return { changed: true, file, record: parseRecord(next, file) }
  }

  async detectAndPersistConflicts(projectKey) {
    const records = await this.listRecords(projectKey)
    const accepted = records.filter((r) => r.type === "decision" && r.status === "accepted" && r.subjectKey)
    const proposals = records.filter((r) => r.type === "decision" && r.status === "proposed" && r.subjectKey)
    const changed = []
    const allConflicts = await this.listConflicts(projectKey)
    for (const proposal of proposals) {
      const candidates = accepted.filter((decision) => decision.subjectKey === proposal.subjectKey
        && (decision.projectKey === proposal.projectKey || decision.projectKey === "global"))
      for (const decision of candidates) {
        const classification = classifyDecisionPair(decision, proposal)
        if (classification.kind === "compatible") continue
        const id = "conflict-" + createHash("sha256").update(decision.id + ":" + proposal.id).digest("hex").slice(0, 16)
        const previous = allConflicts.find((item) => item.id === id)
        if (previous?.status === "dismissed") continue
        const conflict = createConflict({
          id, status: previous?.status || "open", classification: classification.kind,
          acceptedDecisionId: decision.id, proposedDecisionId: proposal.id,
          projectKey, scope: decision.projectKey === "global" ? "global" : "project",
          subjectKey: proposal.subjectKey, explanation: classification.explanation,
          createdAt: previous?.created_at || new Date(), updatedAt: new Date(),
          version: previous?.version || 1
        })
        const path = conflictPath(projectKey, id)
        const content = serializeConflict(conflict)
        if (content !== await this.storage.read(path)) {
          await this.storage.write(path, content)
          changed.push(conflict)
        }
      }
    }
    return changed
  }

  async listRecords(projectKey) {
    const roots = projectKey ? ["projects/" + projectKey, "global"] : ["projects", "global"]
    const records = []
    for (const root of roots) for (const file of await this.storage.list(root)) {
      if (!file.endsWith(".md") || file.endsWith("/INDEX.md")) continue
      const record = parseRecord(await this.storage.read(file), file)
      if (!record || record.visibility !== "shared") continue
      if (projectKey && record.projectKey !== "global" && record.projectKey !== projectKey) continue
      if (record.expiresAt && record.expiresAt <= new Date()) continue
      records.push(record)
    }
    return records
  }

  async listConflicts(projectKey, { status = "open" } = {}) {
    const roots = projectKey ? ["projects/" + projectKey, "global"] : ["projects", "global"]
    const conflicts = []
    for (const root of roots) for (const file of await this.storage.list(root)) {
      if (!file.endsWith(".json") || !file.includes("/conflicts/")) continue
      const conflict = parseConflict(await this.storage.read(file))
      if (!conflict || (projectKey && conflict.project_key !== "global" && conflict.project_key !== projectKey)) continue
      if (status && conflict.status !== status) continue
      conflicts.push(conflict)
    }
    return conflicts.sort((a, b) => a.created_at.localeCompare(b.created_at))
  }

  async readConflict(id, projectKey) {
    const conflicts = await this.listConflicts(projectKey, { status: null })
    const conflict = conflicts.find((item) => item.id === id)
    if (!conflict) return null
    const accepted = await this.read(conflict.accepted_decision_id, projectKey)
    const proposed = await this.read(conflict.proposed_decision_id, projectKey)
    return { ...conflict, accepted, proposed }
  }

  async resolveConflict({ conflictId, action, expectedVersion, evidence, reason }, projectKey) {
    const validActions = new Set(["kept_existing", "proposal_approved", "dismissed_false_positive"])
    if (!validActions.has(action)) throw new Error("Unsupported conflict resolution action")
    if (!evidence || String(evidence).trim().length < 8) throw new Error("Explicit user resolution evidence is required")
    return this.withProjectLock(projectKey, async () => {
      const current = await this.readConflict(conflictId, projectKey)
      if (!current) throw new Error("Conflict not found")
      if (current.status !== "open" || current.version !== Number(expectedVersion)) {
        return { resolved: false, stale: true, conflict: current }
      }
      const now = new Date().toISOString()
      const conflict = createConflict({
        ...conflictInput(current), status: action === "dismissed_false_positive" ? "dismissed" : "resolved",
        updatedAt: now, resolvedAt: now, version: current.version + 1,
        dismissalReason: reason || null,
        resolution: { action, timestamp: now, evidence }
      })
      const operations = []
      const accepted = current.accepted
      const proposed = current.proposed
      if (!accepted || !proposed) throw new Error("Conflict links are incomplete")
      if (action === "kept_existing") {
        operations.push({ path: proposed.path, content: serializeRecord(toRawRecord(proposed, { status: "rejected" })) })
      } else if (action === "proposal_approved") {
        const oldRecord = toRawRecord(accepted, { status: "superseded", supersededBy: proposed.id })
        const newRecord = toRawRecord(proposed, { status: "accepted", supersedes: accepted.id,
          approvalEvidence: { action, targetId: conflictId, timestamp: now, rationale: evidence } })
        operations.push({ path: accepted.path, content: serializeRecord(oldRecord) })
        operations.push({ path: proposed.path, content: serializeRecord(newRecord) })
      }
      operations.push({ path: conflictPath(projectKey, conflictId), content: serializeConflict(conflict) })
      await this.applyJournaledOperations(projectKey, operations)
      await this.safeIndex(operations.filter((x) => x.path.endsWith(".md")).map((x) => x.path), { key: projectKey, name: current.accepted.project })
      return { resolved: true, conflict }
    })
  }

  async applyJournaledOperations(projectKey, operations) {
    const journalId = randomUUID()
    const journalPath = ".transactions/" + journalId + ".json"
    const journal = { schema_version: 1, project_key: projectKey, state: "prepared", operations }
    await this.storage.write(journalPath, JSON.stringify(journal))
    for (const operation of operations) await this.storage.write(operation.path, operation.content)
    await this.storage.remove(journalPath)
  }

  async recoverTransactions() {
    for (const file of await this.storage.list(".transactions")) {
      if (!file.endsWith(".json")) continue
      try {
        const journal = JSON.parse(await this.storage.read(file))
        if (journal.schema_version !== 1 || journal.state !== "prepared" || !Array.isArray(journal.operations)) continue
        for (const op of journal.operations) await this.storage.write(op.path, op.content)
        await this.storage.remove(file)
      } catch (error) {
        this.logger("error", "Could not recover a prepared memory journal", { file, message: error.message })
        throw error
      }
    }
  }

  async safeIndex(recordsOrPaths, project) {
    try {
      const records = typeof recordsOrPaths[0] === "string"
        ? await Promise.all(recordsOrPaths.filter((p) => p.endsWith(".md")).map(async (p) => parseRecord(await this.storage.read(p), p)))
        : recordsOrPaths
      if (records.length) await this.searchProvider.index?.(records.filter(Boolean))
    } catch (error) {
      this.logger("warn", "Secondary search index update failed; canonical Markdown remains committed", { message: error.message })
    }
    try { await this.rebuildProjectIndex(project.key, project.name) }
    catch (error) { this.logger("warn", "Project index projection failed", { message: error.message }) }
    try { await this.rebuildGlobalIndex() }
    catch (error) { this.logger("warn", "Global index projection failed", { message: error.message }) }
  }

  async search({ query, projectKey, scope = "project", limit } = {}) {
    await this.detectAndPersistConflicts(projectKey)
    const results = await this.searchProvider.search({ query, projectKey, scope, limit: limit || this.options.search.maxResults })
    const conflicts = await this.listConflicts(projectKey)
    for (const result of results) {
      const linked = conflicts.filter((c) => c.status === "open" &&
        (c.accepted_decision_id === result.id || c.proposed_decision_id === result.id))
      if (linked.length) result.conflicts = linked.map((c) => ({
        id: c.id, status: c.status, classification: c.classification,
        acceptedDecisionId: c.accepted_decision_id, proposedDecisionId: c.proposed_decision_id,
        explanation: c.explanation, subjectKey: c.subject_key, version: c.version
      }))
    }
    return results
  }

  async read(id, projectKey = null) {
    const safeId = String(id || "")
    if (!/^[a-z0-9][a-z0-9._-]{1,159}$/i.test(safeId)) throw new Error("Invalid memory record ID")
    const roots = projectKey ? ["projects/" + projectKey, "global"] : ["projects", "global"]
    for (const root of roots) for (const file of await this.storage.list(root)) {
      if (!file.endsWith("/" + safeId + ".md") && file !== safeId + ".md") continue
      const content = await this.storage.read(file)
      const record = content ? parseRecord(content, file) : null
      if (!record || record.visibility !== "shared") continue
      if (projectKey && record.projectKey !== "global" && record.projectKey !== projectKey) continue
      if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) continue
      return { ...record, content }
    }
    return null
  }

  async readProjectIndex(projectKey) { return this.storage.read("projects/" + projectKey + "/INDEX.md") }

  async cleanupExpired(now = new Date()) {
    const files = [...await this.storage.list("projects"), ...await this.storage.list("global")]
    const removed = [], rescheduled = [], changedProjects = new Map()
    for (const file of files) {
      if (!file.endsWith(".md") || file.endsWith("/INDEX.md") || file === "INDEX.md") continue
      const content = await this.storage.read(file), previous = content ? parseRecord(content, file) : null
      if (!previous) continue
      const createdAt = previous.createdAt || now
      const expiresAt = temporaryExpiry(previous.type, createdAt, this.options.retention, previous.status)
      if (expiresAt && expiresAt.getTime() <= now.getTime()) {
        await this.storage.remove(file); removed.push({ id: previous.id, path: file, projectKey: previous.projectKey })
        if (previous.projectKey !== "global") changedProjects.set(previous.projectKey, previous.project)
        continue
      }
      const canonical = createRecord({
        id: previous.id, type: previous.type, project: previous.project, projectKey: previous.projectKey,
        title: previous.title, status: previous.status, visibility: previous.visibility,
        body: previous.body, tags: previous.tags, subjectKey: previous.subjectKey,
        supersedes: previous.supersedes, supersededBy: previous.supersededBy,
        approvalEvidence: previous.approvalEvidence, createdAt, expiresAt
      })
      const next = serializeRecord(canonical)
      if (next !== content) {
        await this.storage.write(file, next); rescheduled.push(file)
        if (previous.projectKey !== "global") changedProjects.set(previous.projectKey, previous.project)
      }
    }
    if (removed.length || rescheduled.length) {
      for (const [key, name] of changedProjects) {
        try { await this.rebuildProjectIndex(key, name) } catch (error) { this.logger("warn", "Project index refresh failed", { message: error.message }) }
      }
      try { await this.searchProvider.remove?.(removed.map((item) => item.id)) } catch (error) {
        this.logger("warn", "Expired records removed from Markdown but not secondary index", { message: error.message })
      }
      try { await this.rebuildGlobalIndex() } catch (error) { this.logger("warn", "Global index refresh failed", { message: error.message }) }
    }
    return { removed, rescheduled }
  }

  async rebuildProjectIndex(projectKey, projectName = projectKey) {
    const content = await renderProjectIndex(this.storage, projectKey, projectName, this.options.context.maxIndexChars)
    await this.storage.write("projects/" + projectKey + "/INDEX.md", content)
    return content
  }
  async rebuildAllProjectIndexes() {
    const projects = new Map()
    for (const file of await this.storage.list("projects")) {
      if (!file.endsWith(".md") || file.endsWith("/INDEX.md")) continue
      const record = parseRecord(await this.storage.read(file), file)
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
    try { return await fn() }
    finally { release(); if (this.projectLocks.get(key) === queued) this.projectLocks.delete(key) }
  }
}

export function classifyDecisionPair(accepted, proposal) {
  const a = normalizeClaim(accepted.body), b = normalizeClaim(proposal.body)
  if (a === b) return { kind: "compatible", explanation: "The normalized claims are identical." }
  const replacePattern = /\\b(?:replace|switch|migrate|use|adopt|stop using|zamiast|zastąp|przejdź na|używaj)\\b/i
  const negation = /\\b(?:not|never|instead|rather than|stop|do not|don't|no longer|nie|zamiast|nigdy|przestań)\\b/i
  const acceptedTokens = new Set(a.match(/[\\p{L}\\p{N}]+/gu) || [])
  const proposedTokens = new Set(b.match(/[\\p{L}\\p{N}]+/gu) || [])
  const overlap = [...acceptedTokens].filter((word) => proposedTokens.has(word) && word.length > 3).length
  const ratio = overlap / Math.max(1, Math.min(acceptedTokens.size, proposedTokens.size))
  if (negation.test(b) || (replacePattern.test(b) && ratio >= 0.25)) {
    return { kind: "conflict", explanation: "The proposal contains explicit replacement or negation language for the same decision subject." }
  }
  if (ratio >= 0.45 && acceptedTokens.size > 2 && proposedTokens.size > 2) {
    return { kind: "possible_conflict", explanation: "The subject matches and the claims overlap substantially, but incompatibility is not deterministic." }
  }
  return { kind: "compatible", explanation: "The proposal appears additive or materially distinct." }
}
function normalizeClaim(value) { return String(value || "").toLowerCase().replace(/^## (decision|rationale)[\\s\\S]*?\\n/gm, "").replace(/[^\\p{L}\\p{N}]+/gu, " ").trim() }
function conflictPath(projectKey, id) { return (projectKey === "global" ? "global" : "projects/" + projectKey) + "/conflicts/" + id + ".json" }
function toRawRecord(record, changes = {}) {
  const raw = {
    schema_version: 2, id: record.id, type: record.type, project: record.project, project_key: record.projectKey,
    title: record.title, status: changes.status || record.status, visibility: record.visibility,
    created_at: record.createdAt?.toISOString() || new Date().toISOString(),
    expires_at: changes.status === "accepted" ? null : record.expiresAt?.toISOString() || null,
    tags: record.tags, subject_key: record.subjectKey,
    supersedes: changes.supersedes || record.supersedes, superseded_by: changes.supersededBy || record.supersededBy,
    approval_evidence: changes.approvalEvidence || record.approvalEvidence, body: record.body
  }
  return raw
}
function conflictInput(conflict) {
  return { id: conflict.id, status: conflict.status, classification: conflict.classification,
    acceptedDecisionId: conflict.accepted_decision_id, proposedDecisionId: conflict.proposed_decision_id,
    projectKey: conflict.project_key, scope: conflict.scope, subjectKey: conflict.subject_key,
    explanation: conflict.explanation, createdAt: conflict.created_at, updatedAt: conflict.updated_at,
    resolvedAt: conflict.resolved_at, resolution: conflict.resolution, version: conflict.version,
    dismissalReason: conflict.dismissal_reason }
}
