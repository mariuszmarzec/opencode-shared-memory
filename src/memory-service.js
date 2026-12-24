import { createHash } from "node:crypto"
import path from "node:path"
import {
  createRecord, createConflict, parseRecord, parseConflict, serializeRecord,
  temporaryExpiry, normalizeSubjectKey, toRecordPayload, recordRelativePath, RELATIONSHIP_TYPES
} from "./utils/records.js"
import { renderGlobalIndex, renderProjectIndex } from "./context/index-renderer.js"
import { MarkdownMemoryStore } from "./providers/storage/markdown-memory-store.js"
import { extractTaskSignals, scoreTaskSignals, memoryConfidence, confidenceLabel } from "./context/task-signals.js"

export class MemoryService {
  constructor({ storage, store, search, options, logger = () => {} }) {
    this.storage = storage
    this.store = store || new MarkdownMemoryStore(storage)
    this.searchProvider = search
    this.options = options
    this.logger = logger
    this.projectLocks = new Map()
  }

  async initialize() {
    await this.storage.ensure()
    await this.storage.ensureDirectory?.("projects")
    await this.storage.ensureDirectory?.("global")
    return this.storage.withLock("storage-writes", async () => {
      const markerContent = await this.storage.read(".storage-mode.json")
      if (markerContent) {
        let marker
        try { marker = JSON.parse(markerContent) } catch { throw new Error("Shared memory storage mode marker is malformed; refusing to guess the active backend") }
        const expectedPath = this.storeLocation()
        if (marker.provider !== this.store.provider) throw new Error("Shared memory backend changed to " + marker.provider + "; restart OpenCode to load the active store")
        if (marker.storePath && expectedPath && path.resolve(marker.storePath) !== expectedPath) {
          throw new Error("Shared memory database path changed to " + marker.storePath + "; restart OpenCode to load the active store")
        }
        if (!marker.storePath && expectedPath) {
          await this.storage.write(".storage-mode.json", JSON.stringify({ ...marker, storePath: expectedPath, updated_at: new Date().toISOString() }, null, 2) + "\n")
        }
      } else {
        await this.storage.write(".storage-mode.json", JSON.stringify({
          schema_version: 1, provider: this.store.provider, storePath: this.storeLocation(),
          updated_at: new Date().toISOString()
        }, null, 2) + "\n")
      }
      await this.store.initialize()
      await this.searchProvider.initialize?.(this.store)
      await this.cleanupExpiredUnlocked()
      await this.rebuildAllProjectIndexes()
      await this.rebuildGlobalIndex()
    }, { staleAfterMs: 120000, waitMs: 120000 })
  }

  storeLocation() {
    const configuredPath = this.store.provider === "sqlite"
      ? this.store.databasePath
      : (this.options?.storagePath || this.storage.root)
    return configuredPath ? path.resolve(configuredPath) : null
  }

  async close() { await this.store.close?.() }
  async recoverTransactions() { await this.store.recoverTransactions?.() }
  async assertActiveStore() {
    const content = await this.storage.read(".storage-mode.json")
    if (!content) return
    let marker
    try { marker = JSON.parse(content) } catch { throw new Error("Shared memory storage mode marker is malformed") }
    if (marker.provider && marker.provider !== this.store.provider) {
      throw new Error("Shared memory backend switched to " + marker.provider + "; this OpenCode process is using stale " + this.store.provider + " storage. Restart OpenCode.")
    }
    const expectedPath = this.storeLocation()
    if (marker.storePath && expectedPath && path.resolve(marker.storePath) !== expectedPath) {
      throw new Error("Shared memory database path switched to " + marker.storePath + "; this OpenCode process is using stale " + expectedPath + ". Restart OpenCode.")
    }
  }
  async withStorageWriteLock(callback) {
    return this.storage.withLock("storage-writes", async () => {
      await this.assertActiveStore()
      return callback()
    }, { staleAfterMs: 120000, waitMs: 120000 })
  }

  async saveExtraction({ project, extraction, createdAt = new Date() }) {
    if (!project?.key) throw new Error("Project identity is required to save memory")
    if (!extraction || typeof extraction !== "object") return { saved: false, files: [], committed: true }
    return this.withStorageWriteLock(() => this.withProjectLock(project.key, () => this.storage.withLock("project-" + project.key, async () => {
      const files = [], indexed = []
      const existing = (await this.store.listRecords({
        projectKey: project.key, scope: "project", includeExpired: false, visibility: "shared"
      })).filter((record) => record.projectKey === project.key)
      const persist = async (record, item = null) => {
        const provenance = sourceProvenance(item, extraction.sourceMap)
        record.metadata = {
          ...(record.metadata || {}),
          ...(item?.subjectKey ? { semantic_key: normalizeSubjectKey(item.subjectKey) } : {}),
          ...(provenance.length ? { provenance: { sourceRefs: provenance } } : {}),
          taskSignals: extractTaskSignals(record.title + " " + record.body + " " + (record.tags || []).join(" ")),
          confidence: provenance.length ? Math.min(0.9, 0.58 + provenance.length * 0.06) : 0.42
        }
        let candidate = record
        const match = findKnowledgeMatch(existing, record, item)
        if (match) {
          if (record.type === "decision") return
          candidate = mergeKnowledgeRecord(match, record)
        }
        const saved = await this.upsertRecord(candidate)
        if (saved.changed) {
          files.push(saved.file || "sqlite:" + saved.record.id)
          indexed.push(saved.record)
          const position = existing.findIndex((item) => item.id === saved.record.id)
          if (position >= 0) existing[position] = saved.record
          else existing.push(saved.record)
        }
      }
      for (const decision of extraction.decisions || []) {
        if (!decision.title || !decision.decision) continue
        const status = "proposed"
        const body = [
          "## Decision\n" + decision.decision,
          decision.rationale ? "## Rationale\n" + decision.rationale : "",
          "## Change policy\nAn accepted decision changes only through explicit memory.resolve_conflict approval."
        ].filter(Boolean).join("\n\n")
        const semanticDecision = normalizeKnowledge(decision.decision)
        const identity = [project.key, normalizeSubjectKey(decision.subjectKey) || "", semanticDecision].join("\n")
        const id = "decision-" + createHash("sha256").update(identity).digest("hex").slice(0, 20)
        const alreadyCaptured = existing.some((record) =>
          record.type === "decision" &&
          normalizeSubjectKey(record.subjectKey) === normalizeSubjectKey(decision.subjectKey) &&
          normalizeKnowledge(decisionText(record.body)) === semanticDecision
        )
        if (alreadyCaptured) continue
        await persist(createRecord({
          id, type: "decision", project: project.name, projectKey: project.key, title: decision.title,
          status, body, tags: decision.tags, subjectKey: decision.subjectKey, createdAt,
          expiresAt: temporaryExpiry("decision", createdAt, this.options.retention, status)
        }), decision)
      }
      for (const item of extraction.constraints || []) if (item.title && item.detail) {
        await persist(createRecord({ type: "constraint", project: project.name, projectKey: project.key, title: item.title, status: "observed", body: item.detail, tags: item.tags, createdAt }), item)
      }
      for (const item of extraction.discoveries || []) if (item.title && item.detail) {
        await persist(createRecord({ type: "discovery", project: project.name, projectKey: project.key, title: item.title, status: "observed", body: item.detail, tags: item.tags, createdAt, expiresAt: temporaryExpiry("discovery", createdAt, this.options.retention) }), item)
      }
      for (const item of extraction.unresolved || []) if (item.title && item.detail && isActionableOpenItem(item.detail)) {
        await persist(createRecord({ type: "unresolved", project: project.name, projectKey: project.key, title: item.title, status: "open", body: item.detail, tags: item.tags, createdAt, expiresAt: temporaryExpiry("unresolved", createdAt, this.options.retention) }), item)
      }
      for (const item of extraction.rejectedApproaches || []) if (item.title && item.detail) {
        await persist(createRecord({ type: "discovery", project: project.name, projectKey: project.key, title: "Rejected approach: " + item.title, status: "rejected", body: item.detail, tags: [...(item.tags || []), "rejected-approach"], createdAt, expiresAt: temporaryExpiry("discovery", createdAt, this.options.retention) }), item)
      }
      if (extraction.summary && !/memory\\.(?:search|read)|no matching shared memory|ftsCount|recordCount|health\\.ok|diagnostic report/i.test(extraction.summary)) {
        const id = "session-" + createHash("sha256").update(project.key + "\n" + normalizeKnowledge(extraction.summary)).digest("hex").slice(0, 20)
        await persist(createRecord({ id, type: "session_summary", project: project.name, projectKey: project.key, title: "Session summary: " + extraction.summary.slice(0, 80), status: "captured", body: extraction.summary.slice(0, 4500), tags: ["session", "summary"], createdAt, expiresAt: temporaryExpiry("session_summary", createdAt, this.options.retention) }))
      }
      if (files.length) await this.safeIndex(indexed, project)
      return { saved: Boolean(files.length), files, records: indexed.length, committed: true, reason: files.length ? undefined : "no-new-or-updated-records" }
    })))
  }

  async upsertRecord(record) {
    await this.assertActiveStore()
    const payload = toRecordPayload(record)
    const previous = await this.store.getRecord(payload.id, { includeExpired: true })
    if (previous && payload.type === "decision" && ["accepted", "superseded", "rejected"].includes(previous.status)) {
      return { changed: false, record: previous, preserved: true, file: previous.path }
    }
    if (previous && recordsEquivalent(previous, payload)) {
      return { changed: false, record: previous, preserved: true, file: previous.path }
    }
    return this.store.upsertRecord(payload)
  }

  async listRecords(key) {
    await this.assertActiveStore()
    return this.store.listRecords({
      projectKey: key || null, scope: key ? "project" : "all",
      visibility: "shared", includeExpired: false
    })
  }

  async listConflicts(key, { status = "open" } = {}) {
    await this.assertActiveStore()
    return this.store.listConflicts({ projectKey: key || null, status })
  }

  async detectAndPersistConflicts(key) {
    return this.withStorageWriteLock(() => this.withProjectLock(key, () => this.storage.withLock("project-" + key, async () => {
      const records = await this.listRecords(key)
      const accepted = records.filter((record) => record.type === "decision" && record.status === "accepted" && record.subjectKey)
      const proposals = records.filter((record) => record.type === "decision" && record.status === "proposed" && record.subjectKey)
      const all = await this.listConflicts(key, { status: null })
      const output = []
      for (const proposal of proposals) {
        for (const decision of accepted.filter((item) => item.subjectKey === proposal.subjectKey && (item.projectKey === proposal.projectKey || item.projectKey === "global"))) {
          const result = classifyDecisionPair(decision, proposal)
          if (result.kind === "compatible") continue
          const id = "conflict-" + createHash("sha256").update(decision.id + ":" + proposal.id).digest("hex").slice(0, 16)
          const previous = all.find((item) => item.id === id)
          if (previous?.status === "dismissed" || previous?.status === "resolved") continue
          if (previous) { output.push(previous); continue }
          const conflict = createConflict({
            id, classification: result.kind, acceptedDecisionId: decision.id, proposedDecisionId: proposal.id,
            projectKey: decision.projectKey === "global" ? key : key,
            scope: decision.projectKey === "global" ? "project_with_global" : "project",
            subjectKey: proposal.subjectKey, explanation: result.explanation
          })
          await this.store.upsertConflict(conflict)
          output.push(conflict)
        }
      }
      return output
    })))
  }

  async linkRecords({ sourceId, targetId, type, evidence }, projectKey) {
    if (!RELATIONSHIP_TYPES.has(type)) throw new Error("Unsupported memory relationship type");
    if (!evidence || String(evidence).trim().length < 8) throw new Error("Relationship evidence is required");
    if (!sourceId || !targetId || sourceId === targetId) throw new Error("Two distinct memory record IDs are required");
    return this.withStorageWriteLock(() => this.withProjectLock(projectKey || "global", async () => {
      const source = await this.read(sourceId, projectKey), target = await this.read(targetId, projectKey);
      if (!source || !target) throw new Error("Both linked records must be visible in the current memory scope");
      if (["supersedes", "contradicts"].includes(type) && (source.type !== "decision" || target.type !== "decision")) throw new Error(type + " relationships require two decision records");
      if (type === "supersedes") {
        if (source.status !== "accepted") throw new Error("The superseding decision must already be accepted");
        if (source.subjectKey !== target.subjectKey) throw new Error("Superseding decisions must share the same subject key");
        if (target.status === "superseded" && target.supersededBy === sourceId) return { linked: true, replayed: true };
        if (target.status !== "accepted") throw new Error("Only an accepted decision can be explicitly superseded");
      }
      const now = new Date().toISOString();
      const relationships = [...(source.metadata?.relationships || [])];
      const sourceHasLink = relationships.some((item) => item.type === type && item.targetId === targetId);
      const updates = [];
      if (!sourceHasLink) {
        relationships.push({ type, targetId, evidence: String(evidence).slice(0, 240), createdAt: now });
        updates.push({ ...source, metadata: { ...(source.metadata || {}), relationships }, updatedAt: now });
      }
      if (type === "contradicts") {
        // Contradiction is symmetric: whichever side is retrieved must carry an explicit warning.
        const targetRelationships = [...(target.metadata?.relationships || [])];
        const targetHasLink = targetRelationships.some((item) => item.type === "contradicts" && item.targetId === sourceId);
        if (!targetHasLink) {
          targetRelationships.push({ type: "contradicts", targetId: sourceId, evidence: String(evidence).slice(0, 240), createdAt: now });
          updates.push({ ...target, metadata: { ...(target.metadata || {}), relationships: targetRelationships }, updatedAt: now });
        }
      }
      if (type === "supersedes") {
        const updatedSource = updates.find((item) => item.id === sourceId);
        if (!updatedSource) updates.push({ ...source, supersedes: targetId, updatedAt: now });
        else updatedSource.supersedes = targetId;
        updates.push({ ...target, status: "superseded", supersededBy: sourceId, expiresAt: null, updatedAt: now });
      }
      if (!updates.length) return { linked: true, replayed: true };
      await this.store.applyChanges({ upsertRecords: updates });
      await this.safeIndex(updates, { key: source.projectKey, name: source.project });
      return { linked: true, replayed: false };
    }));
  }

  async read(id, key = null) {
    await this.assertActiveStore()
    if (!/^[a-z0-9][a-z0-9._-]{1,159}$/i.test(String(id || ""))) throw new Error("Invalid memory record ID")
    const record = await this.store.getRecord(id, { projectKey: key, includeExpired: false })
    if (!record || record.visibility !== "shared") return null
    return { ...record, content: record.content || serializeRecord(toRecordPayload(record)) }
  }

  async readConflict(id, key) {
    await this.assertActiveStore()
    const conflict = await this.store.getConflict(id)
    if (!conflict || (key && conflict.project_key !== "global" && conflict.project_key !== key)) return null
    return {
      ...conflict,
      accepted: await this.read(conflict.accepted_decision_id, key),
      proposed: await this.read(conflict.proposed_decision_id, key)
    }
  }

  async resolveConflict({ conflictId, action, expectedVersion, evidence, reason }, key) {
    if (!["kept_existing", "proposal_approved", "dismissed_false_positive"].includes(action)) throw new Error("Unsupported conflict resolution action")
    if (!evidence || String(evidence).trim().length < 8) throw new Error("Explicit user resolution evidence is required")
    const initial = await this.readConflict(conflictId, key)
    if (!initial) throw new Error("Conflict not found")
    const lockKey = initial.project_key
    return this.withStorageWriteLock(() => this.withProjectLock(lockKey, () => this.storage.withLock("project-" + lockKey, async () => {
      const conflict = await this.readConflict(conflictId, key)
      if (!conflict) throw new Error("Conflict not found")
      if (conflict.status !== "open" || conflict.version !== Number(expectedVersion)) {
        // A repeated request for the exact same conflict outcome is safe: the
        // conflict ID binds the original accepted/proposed record pair, and the
        // action binds the requested outcome. Preserve the first audit evidence.
        if (conflict.status !== "open" && conflict.resolution?.action === action) {
          return { resolved: true, replayed: true, noOp: true, conflict }
        }
        // A different action based on an old read must see the committed state
        // and obtain fresh user approval before attempting another resolution.
        return { resolved: false, stale: true, conflict }
      }
      const accepted = conflict.accepted, proposed = conflict.proposed
      if (!accepted || !proposed) throw new Error("Conflict linked records are unavailable")
      const now = new Date().toISOString()
      const resolved = createConflict({
        id: conflict.id, classification: conflict.classification, acceptedDecisionId: conflict.accepted_decision_id,
        proposedDecisionId: conflict.proposed_decision_id, projectKey: conflict.project_key, scope: conflict.scope,
        subjectKey: conflict.subject_key, explanation: conflict.explanation,
        status: action === "dismissed_false_positive" ? "dismissed" : "resolved",
        createdAt: conflict.created_at, updatedAt: now, resolvedAt: now, version: conflict.version + 1,
        dismissalReason: reason || null, resolution: { action, timestamp: now, evidence }
      })
      const updates = []
      if (action === "kept_existing") updates.push(updateRecordObject(proposed, { status: "rejected", updatedAt: now }))
      if (action === "proposal_approved") {
        const peers = (await this.listRecords(key)).filter((record) => record.type === "decision" && record.status === "accepted" && record.subjectKey === accepted.subjectKey && record.id !== accepted.id)
        if (peers.length) return { resolved: false, stale: true, conflict }
        updates.push(
          updateRecordObject(accepted, { status: "superseded", supersededBy: proposed.id, expiresAt: null, updatedAt: now }),
          updateRecordObject(proposed, {
            status: "accepted", supersedes: accepted.id, expiresAt: null, updatedAt: now,
            metadata: {
              ...(proposed.metadata || {}),
              relationships: [...(proposed.metadata?.relationships || []), {
                type: "supersedes", targetId: accepted.id, evidence: String(evidence).slice(0, 240), createdAt: now
              }]
            },
            approvalEvidence: { action, targetId: conflictId, actor: "user", timestamp: now, rationale: evidence }
          })
        )
      }
      await this.store.applyChanges({ upsertRecords: updates, upsertConflicts: [resolved] })
      await this.safeIndex(updates, { key, name: accepted.project })
      return { resolved: true, conflict: resolved }
    })))
  }

  async safeIndex(records, project) {
    try { if (records.length) await this.searchProvider.index?.(records) }
    catch (error) { this.logger("warn", "Search index update failed; canonical memory committed", { message: error.message }) }
    try { await this.rebuildProjectIndex(project.key, project.name) }
    catch (error) { this.logger("warn", "Project index projection failed", { message: error.message }) }
    try { await this.rebuildGlobalIndex() }
    catch (error) { this.logger("warn", "Global index projection failed", { message: error.message }) }
  }

  async search({ query, projectKey, scope = "project", limit, type = null, status = null, excludeProjectKeys = [], taskSignals = null } = {}) {
    await this.assertActiveStore()
    await this.detectAndPersistConflicts(projectKey)
    const excludedProjects = [...new Set([
      ...(this.options.privacy?.excludeProjectKeys || []),
      ...(Array.isArray(excludeProjectKeys) ? excludeProjectKeys : [])
    ])]
    const hits = await this.searchProvider.search({
      query, projectKey, scope, limit: limit || this.options.search.maxResults, type, status,
      excludeProjectKeys: excludedProjects
    })
    for (const hit of hits) {
      const record = await this.store.getRecord(hit.id, { includeExpired: false });
      if (!record || record.visibility !== "shared") continue;
      const confidence = memoryConfidence(record);
      hit.confidence = confidence;
      hit.confidenceLabel = confidenceLabel(confidence);
      hit.provenance = record.metadata?.provenance || null;
      hit.relationships = record.metadata?.relationships || [];
      hit.relationshipWarnings = [];
      if (record.status === "superseded") {
        hit.relationshipWarnings.push("SUPERSEDED: this record is no longer current; superseded by " + (record.supersededBy || "a newer decision") + ". Do not implement it as the active decision.");
      }
      if (record.status === "rejected") {
        hit.relationshipWarnings.push("REJECTED: this proposal was not approved and must not be treated as a project decision.");
      }
      for (const relationship of hit.relationships) {
        if (relationship.type === "contradicts") {
          hit.relationshipWarnings.push("CONTRADICTS: inspect related decision " + relationship.targetId + " before implementing; this link does not establish which side is authoritative.");
        }
      }
      if (taskSignals) {
        const signalMatch = scoreTaskSignals(taskSignals, record.metadata?.taskSignals || extractTaskSignals(record.title + " " + record.body));
        hit.signalScore = signalMatch.score;
        hit.matchedPaths = signalMatch.matchedPaths;
        hit.matchedSymbols = signalMatch.matchedSymbols;
        const createdAt = record.createdAt instanceof Date ? record.createdAt.getTime() : new Date(record.createdAt || 0).getTime();
        const ageDays = Number.isFinite(createdAt) && createdAt > 0 ? Math.max(0, (Date.now() - createdAt) / 86400000) : Infinity;
        const recencyScore = Number.isFinite(ageDays) ? 0.25 * Math.exp(-ageDays / 180) : 0;
        const typeScore = record.type === "decision" && record.status === "accepted" ? 0.2
          : ["architecture", "constraint", "convention"].includes(record.type) ? 0.12 : 0;
        hit.recencyScore = recencyScore;
        hit.typeScore = typeScore;
        hit.score = (Number(hit.score) || 0) + signalMatch.score * 2.5 + recencyScore + typeScore - (confidence < 0.5 ? 0.5 : 0);
      }
    }
    if (taskSignals) hits.sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)));
    const conflicts = await this.listConflicts(projectKey)
    for (const hit of hits) {
      const links = conflicts.filter((item) => item.status === "open" && (item.accepted_decision_id === hit.id || item.proposed_decision_id === hit.id))
      if (links.length) hit.conflicts = links.map((item) => ({
        id: item.id, status: item.status, classification: item.classification,
        acceptedDecisionId: item.accepted_decision_id, proposedDecisionId: item.proposed_decision_id,
        explanation: item.explanation, subjectKey: item.subject_key, version: item.version
      }))
    }
    return hits
  }

  async readProjectIndex(key) { await this.assertActiveStore(); return this.storage.read("projects/" + key + "/INDEX.md") }

  async cleanupExpired(now = new Date()) {
    return this.withStorageWriteLock(async () => this.cleanupExpiredUnlocked(now))
  }

  async cleanupExpiredUnlocked(now = new Date()) {
    const records = await this.store.listRecords({ includeExpired: true, visibility: null })
    const removed = [], changed = new Map(), rescheduled = []
    for (const record of records) {
      const createdAt = record.createdAt || now
      const expiresAt = temporaryExpiry(record.type, createdAt, this.options.retention, record.status)
      if (expiresAt && expiresAt <= now) {
        await this.store.deleteRecord(record.id)
        removed.push(record.id)
        if (record.projectKey !== "global") changed.set(record.projectKey, record.project)
        continue
      }
      const payload = toRecordPayload(record, { expiresAt })
      const next = serializeRecord(payload)
      const old = record.content || serializeRecord(record)
      if (next !== old) {
        const saved = await this.store.upsertRecord(payload)
        if (saved.changed) rescheduled.push(record.id)
        if (record.projectKey !== "global") changed.set(record.projectKey, record.project)
      }
    }
    try { if (removed.length) await this.searchProvider.remove?.(removed) }
    catch (error) { this.logger("warn", "Search removal failed", { message: error.message }) }
    for (const [key, name] of changed) {
      try { await this.rebuildProjectIndex(key, name) }
      catch (error) { this.logger("warn", "Project index rebuild failed", { message: error.message }) }
    }
    try { await this.rebuildGlobalIndex() }
    catch (error) { this.logger("warn", "Global index rebuild failed", { message: error.message }) }
    return { removed, rescheduled }
  }

  async rebuildProjectIndex(key, name = key) {
    const records = await this.store.listRecords({ projectKey: key, scope: "project", visibility: "shared" })
    const conflicts = await this.store.listConflicts({ projectKey: key, status: "open" })
    const content = await renderProjectIndex(this.storage, key, name, this.options.context.maxIndexChars, new Date(), records, conflicts)
    await this.storage.write("projects/" + key + "/INDEX.md", content)
    return content
  }

  async rebuildAllProjectIndexes() {
    const records = await this.store.listRecords({ includeExpired: false, visibility: "shared" })
    const projects = new Map()
    for (const record of records) if (record.projectKey !== "global") projects.set(record.projectKey, record.project)
    for (const [key, name] of projects) await this.rebuildProjectIndex(key, name)
  }

  async rebuildGlobalIndex() {
    const records = await this.store.listRecords({ scope: "global", includeExpired: false, visibility: "shared" })
    const conflicts = await this.store.listConflicts({ projectKey: "global", status: "open" })
    const content = await renderGlobalIndex(this.storage, 3000, new Date(), records, conflicts)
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
    finally {
      release()
      if (this.projectLocks.get(key) === queued) this.projectLocks.delete(key)
    }
  }
}

function updateRecordObject(record, changes) {
  return {
    ...record, ...changes,
    metadata: record.metadata || {},
    createdAt: record.createdAt || new Date(),
    updatedAt: changes.updatedAt || new Date()
  }
}

export function classifyDecisionPair(a, b) {
  const x = normalize(a.body), y = normalize(b.body)
  if (x === y) return { kind: "compatible", explanation: "The normalized claims are identical." }
  if (/\b(?:replace|switch|migrate|instead of|stop using|zamiast|zastąp|przejdź na|wycofaj)\b/i.test(y) || /\b(?:not|never|instead|rather than|stop|do not|don't|no longer|nie|zamiast|nigdy|przestań)\b/i.test(y)) {
    return { kind: "conflict", explanation: "Explicit replacement or negation language targets the same decision subject." }
  }
  const aTokens = new Set(x.match(/[\p{L}\p{N}]+/gu) || [])
  const bTokens = new Set(y.match(/[\p{L}\p{N}]+/gu) || [])
  const ratio = [...aTokens].filter((word) => bTokens.has(word) && word.length > 3).length / Math.max(1, Math.min(aTokens.size, bTokens.size))
  if (ratio >= 0.45 && aTokens.size > 2 && bTokens.size > 2) return { kind: "possible_conflict", explanation: "Same subject and substantial claim overlap; contradiction is uncertain and requires user review." }
  return { kind: "compatible", explanation: "The proposal appears additive or materially distinct." }
}
function normalize(value) { return String(value || "").toLowerCase().replace(/^## (decision|rationale)[\s\S]*?\n/gm, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim() }


function sourceProvenance(item, sourceMap = {}) {
  return [...new Set((Array.isArray(item?.sourceRefs) ? item.sourceRefs : [])
    .filter((ref) => typeof ref === "string" && ref.length <= 12))]
    .slice(0, 8)
    .map((ref) => {
      const source = sourceMap[ref];
      return {
        ref,
        role: typeof source === "string" ? source : source?.role || "unknown",
        ...(source?.contentHash ? { contentHash: source.contentHash } : {})
      };
    });
}

function normalizeKnowledge(value) {
  return String(value || "").toLowerCase().normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

function decisionText(body) {
  const match = String(body || "").match(/^## Decision\s*\n([\s\S]*?)(?=\n\n## |$)/);
  return match ? match[1] : body;
}

function knowledgeTokens(value) {
  return new Set(normalizeKnowledge(value).split(" ").filter((word) => word.length > 2));
}

function tokenSimilarity(left, right) {
  const a = knowledgeTokens(left), b = knowledgeTokens(right);
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

function findKnowledgeMatch(records, candidate, item) {
  const candidateProjectKey = candidate.projectKey || candidate.project_key;
  const candidates = records.filter((record) =>
    record.projectKey === candidateProjectKey && record.type === candidate.type &&
    record.visibility === "shared" &&
    !(record.type === "decision" && ["accepted", "superseded", "rejected"].includes(record.status))
  );
  const subjectKey = normalizeSubjectKey(item?.subjectKey);
  if (candidate.type === "decision") {
    const decision = normalizeKnowledge(decisionText(candidate.body));
    return candidates.find((record) =>
      normalizeSubjectKey(record.subjectKey) === subjectKey &&
      normalizeKnowledge(decisionText(record.body)) === decision
    ) || null;
  }
  if (subjectKey) {
    // An explicit semantic key is the caller's identity boundary. Do not
    // merge a differently keyed fact merely because its prose is similar.
    return candidates.find((record) =>
      normalizeSubjectKey(record.subjectKey || record.metadata?.semantic_key) === subjectKey
    ) || null;
  }
  // Body similarity is only a fallback when no stable subject identity exists.
  return candidates.find((record) => tokenSimilarity(record.body, candidate.body) >= 0.82) || null;
}

function mergeKnowledgeRecord(previous, incoming) {
  const previousMetadata = previous.metadata || {};
  const incomingMetadata = incoming.metadata || {};
  const previousSources = previousMetadata.provenance?.sourceRefs || [];
  const incomingSources = incomingMetadata.provenance?.sourceRefs || [];
  const sources = [...new Map([...previousSources, ...incomingSources]
    .map((source) => [source.ref + ":" + source.role, source])).values()].slice(-16);
  if (recordsEquivalent(previous, incoming)) {
    return { ...previous, metadata: { ...previousMetadata, provenance: { sourceRefs: sources } } };
  }
  const history = [...(Array.isArray(previousMetadata.history) ? previousMetadata.history : []), {
    title: previous.title, body: previous.body, status: previous.status,
    updatedAt: previous.updatedAt instanceof Date ? previous.updatedAt.toISOString() : previous.updatedAt
  }].slice(-10);
  return {
    ...incoming, id: previous.id,
    createdAt: previous.createdAt || incoming.createdAt,
    updatedAt: new Date(),
    metadata: {
      ...previousMetadata, ...incomingMetadata, history,
      provenance: { sourceRefs: sources }
    }
  };
}

function recordsEquivalent(previous, incoming) {
  const left = toRecordPayload(previous), right = toRecordPayload(incoming);
  return left.type === right.type && left.status === right.status &&
    left.visibility === right.visibility && left.expires_at === right.expires_at && normalizeKnowledge(left.body) === normalizeKnowledge(right.body) &&
    JSON.stringify([...left.tags].sort()) === JSON.stringify([...right.tags].sort());
}

function isActionableOpenItem(value) {
  return /\b(?:blocker|blocked|pending|todo|follow[- ]?up|remaining|still needs? to|must still|awaiting|not yet (?:implemented|resolved|tested)|open project task|requires? implementation)\b/i.test(String(value || "")) ||
    /(?:do zrobienia|pozostało|pozostaje|nadal (?:trzeba|wymaga)|oczekuje na|blokuje|zablokowane)/i.test(String(value || ""));
}
