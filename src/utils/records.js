import { sha256, slugify } from "./text.js"

export const TEMPORARY_TYPES = new Set(["session_summary", "discovery", "unresolved"])
export const PERMANENT_TYPES = new Set(["constraint", "convention", "architecture"])

export const RELATIONSHIP_TYPES = new Set(["depends_on", "supersedes", "implements", "contradicts"]);
export function normalizeRelationships(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.slice(0, 40).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const type = String(item.type || ""), targetId = String(item.targetId || item.target_id || "");
    if (!RELATIONSHIP_TYPES.has(type) || !/^[a-z0-9][a-z0-9._-]{1,159}$/i.test(targetId)) return [];
    const key = type + ":" + targetId; if (seen.has(key)) return []; seen.add(key);
    return [{ type, targetId, ...(item.evidence ? { evidence: String(item.evidence).slice(0, 240) } : {}), createdAt: item.createdAt || item.created_at || new Date().toISOString() }];
  });
}

export function normalizeSubjectKey(value) {
  const subject = String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80)
  return subject.length >= 2 ? subject : null
}

export function createRecord({ type, project, projectKey, title, status = "observed", body, tags = [], createdAt = new Date(), updatedAt = createdAt, expiresAt = null, visibility = "shared", scope, id, subjectKey = null, supersedes = null, supersededBy = null, approvalEvidence = null, metadata = {}, recordVersion = 1 }) {
  const normalizedTitle = String(title || type || "memory").trim()
  const recordId = id || slugify(type) + "-" + sha256([projectKey || "global", type, normalizedTitle].join(":")).slice(0, 12)
  const key = projectKey || "global"
  return {
    schema_version: 2, record_version: recordVersion, id: recordId, type,
    project: project || "global", project_key: key, scope: scope || (key === "global" ? "global" : "project"),
    title: normalizedTitle, status, visibility,
    created_at: new Date(createdAt).toISOString(),
    updated_at: new Date(updatedAt || createdAt).toISOString(),
    expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
    tags: [...new Set((tags || []).map((tag) => String(tag).trim().toLowerCase()).filter(Boolean))].slice(0, 12),
    metadata: cloneObject(metadata),
    ...(type === "decision" ? { subject_key: normalizeSubjectKey(subjectKey), supersedes: supersedes || null, superseded_by: supersededBy || null, approval_evidence: approvalEvidence ? sanitizeApprovalEvidence(approvalEvidence) : null } : {}),
    body: String(body || "").trim()
  }
}

export function toRecordPayload(record, changes = {}) {
  const source = { ...(record || {}), ...changes }
  const createdAt = source.createdAt ?? source.created_at ?? new Date()
  const updatedAt = source.updatedAt ?? source.updated_at ?? createdAt
  const expiresAt = source.expiresAt ?? source.expires_at ?? null
  return {
    schema_version: Number(source.schemaVersion ?? source.schema_version ?? 2),
    record_version: Number(source.recordVersion ?? source.record_version ?? 1),
    id: String(source.id || ""),
    type: String(source.type || "unknown"),
    project: String(source.project || "global"),
    project_key: String(source.projectKey ?? source.project_key ?? "global"),
    scope: String(source.scope || ((source.projectKey ?? source.project_key) === "global" ? "global" : "project")),
    title: String(source.title || "Untitled"),
    status: String(source.status || "observed"),
    visibility: String(source.visibility || "shared"),
    created_at: createdAt instanceof Date ? createdAt.toISOString() : new Date(createdAt).toISOString(),
    updated_at: updatedAt instanceof Date ? updatedAt.toISOString() : new Date(updatedAt).toISOString(),
    expires_at: expiresAt ? (expiresAt instanceof Date ? expiresAt.toISOString() : new Date(expiresAt).toISOString()) : null,
    tags: Array.isArray(source.tags) ? [...source.tags] : [],
    metadata: { ...cloneObject(source.metadata), ...(Array.isArray(source.metadata?.relationships) ? { relationships: normalizeRelationships(source.metadata.relationships) } : {}) },
    ...(source.subjectKey || source.subject_key ? { subject_key: normalizeSubjectKey(source.subjectKey ?? source.subject_key) } : {}),
    ...(source.supersedes ? { supersedes: source.supersedes } : {}),
    ...(source.supersededBy || source.superseded_by ? { superseded_by: source.supersededBy ?? source.superseded_by } : {}),
    ...(source.approvalEvidence || source.approval_evidence ? { approval_evidence: source.approvalEvidence ?? source.approval_evidence } : {}),
    body: String(source.body || "")
  }
}

export function canonicalRecord(record) { return stableStringify(toRecordPayload(record)) }
export function hashRecord(record) { return sha256(canonicalRecord(record)) }

export function createConflict(input) {
  return { schema_version: 1, id: input.id, type: "decision_conflict", status: input.status || "open",
    classification: input.classification === "conflict" ? "conflict" : "possible_conflict",
    accepted_decision_id: input.acceptedDecisionId, proposed_decision_id: input.proposedDecisionId,
    project_key: input.projectKey || "global", scope: input.scope || "project", subject_key: normalizeSubjectKey(input.subjectKey),
    explanation: String(input.explanation || "").slice(0, 500),
    created_at: new Date(input.createdAt || Date.now()).toISOString(), updated_at: new Date(input.updatedAt || input.createdAt || Date.now()).toISOString(),
    resolved_at: input.resolvedAt ? new Date(input.resolvedAt).toISOString() : null, resolution: input.resolution ? sanitizeResolution(input.resolution) : null,
    dismissal_reason: input.dismissalReason ? String(input.dismissalReason).slice(0, 300) : null, version: Math.max(1, Number(input.version) || 1) }
}
export function serializeConflict(conflict) { return JSON.stringify(conflict, null, 2) + "\n" }
export function parseConflict(content) {
  try { const v = typeof content === "string" ? JSON.parse(content) : content; if (v?.schema_version !== 1 || v.type !== "decision_conflict" || !v.id) return null;
    return createConflict({ id: v.id, status: v.status, classification: v.classification, acceptedDecisionId: v.accepted_decision_id, proposedDecisionId: v.proposed_decision_id, projectKey: v.project_key, scope: v.scope, subjectKey: v.subject_key, explanation: v.explanation, createdAt: v.created_at, updatedAt: v.updated_at, resolvedAt: v.resolved_at, resolution: v.resolution, version: v.version, dismissalReason: v.dismissal_reason })
  } catch { return null }
}
export function serializeRecord(record) {
  const r = toRecordPayload(record)
  return ["---", "schema_version: " + r.schema_version, "record_version: " + r.record_version, "id: " + quote(r.id), "type: " + quote(r.type),
    "project: " + quote(r.project), "project_key: " + quote(r.project_key), "scope: " + quote(r.scope), "title: " + quote(r.title), "status: " + quote(r.status),
    "visibility: " + quote(r.visibility), "created_at: " + r.created_at, "updated_at: " + r.updated_at, "expires_at: " + (r.expires_at || "null"),
    "tags: " + JSON.stringify(r.tags || []), "metadata: " + JSON.stringify(r.metadata || {}),
    ...(r.subject_key ? ["subject_key: " + quote(r.subject_key)] : []),
    ...(r.supersedes ? ["supersedes: " + quote(r.supersedes)] : []), ...(r.superseded_by ? ["superseded_by: " + quote(r.superseded_by)] : []),
    ...(r.approval_evidence ? ["approval_evidence: " + JSON.stringify(r.approval_evidence)] : []), "---", "", "# " + r.title, "", r.body, ""].join("\n")
}
export function parseRecord(content, filePath = "") {
  const match = String(content || "").match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/)
  if (!match) return null
  const metadata = {}
  for (const line of match[1].split("\n")) {
    const colon = line.indexOf(":")
    if (colon > 0) {
      const key = line.slice(0, colon).trim()
      if (Object.hasOwn(metadata, key)) return null
      metadata[key] = parseScalar(line.slice(colon + 1).trim())
    }
  }
  const body = match[2].replace(/^# .+\n?/, "").trim()
  if (!metadata.id) return null
  const createdAt = metadata.created_at ? new Date(metadata.created_at) : null
  const updatedAt = metadata.updated_at ? new Date(metadata.updated_at) : createdAt
  const expiresAt = metadata.expires_at && metadata.expires_at !== "null" ? new Date(metadata.expires_at) : null
  if (createdAt && !Number.isFinite(createdAt.getTime())) return null
  if (updatedAt && !Number.isFinite(updatedAt.getTime())) return null
  if (metadata.expires_at && metadata.expires_at !== "null" && (!expiresAt || !Number.isFinite(expiresAt.getTime()))) return null
  if (metadata.tags !== undefined && (!Array.isArray(metadata.tags) || metadata.tags.some((tag) => typeof tag !== "string"))) return null
  if (metadata.metadata !== undefined && (!metadata.metadata || typeof metadata.metadata !== "object" || Array.isArray(metadata.metadata))) return null
  if (metadata.approval_evidence !== undefined && (!metadata.approval_evidence || typeof metadata.approval_evidence !== "object" || Array.isArray(metadata.approval_evidence))) return null
  const schemaVersion = Number(metadata.schema_version || 1)
  const recordVersion = Number(metadata.record_version || 1)
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1 || !Number.isInteger(recordVersion) || recordVersion < 1) return null
  return {
    id: String(metadata.id), type: String(metadata.type || "unknown"), project: String(metadata.project || "global"),
    projectKey: String(metadata.project_key || "global"), scope: String(metadata.scope || (metadata.project_key === "global" ? "global" : "project")),
    title: String(metadata.title || "Untitled"), status: String(metadata.status || "observed"),
    visibility: String(metadata.visibility || "shared"), createdAt,
    updatedAt, expiresAt,
    schemaVersion, recordVersion,
    tags: Array.isArray(metadata.tags) ? metadata.tags : [], metadata: { ...cloneObject(metadata.metadata), ...(Array.isArray(metadata.metadata?.relationships) ? { relationships: normalizeRelationships(metadata.metadata.relationships) } : {}) },
    subjectKey: normalizeSubjectKey(metadata.subject_key), supersedes: metadata.supersedes || null,
    supersededBy: metadata.superseded_by || null, approvalEvidence: metadata.approval_evidence || null,
    body, path: filePath, content: String(content || "")
  }
}
function parseScalar(value) {
  if (value === "null") return null; if (value === "true") return true; if (value === "false") return false
  if (value.startsWith("[") || value.startsWith("{") || value.startsWith('"')) { try { return JSON.parse(value) } catch { /* scalar */ } }
  if (/^\d+$/.test(value)) return Number(value); return value
}
function quote(value) { return JSON.stringify(String(value ?? "")) }
function cloneObject(value) { return value && typeof value === "object" && !Array.isArray(value) ? structuredClone(value) : {} }
function stableStringify(value) {
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]"
  if (value && typeof value === "object") return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + stableStringify(value[key])).join(",") + "}"
  return JSON.stringify(value)
}
function sanitizeApprovalEvidence(value) { return { action: String(value.action || "approved").slice(0, 40), targetId: String(value.targetId || "").slice(0, 180), actor: "user", timestamp: value.timestamp || new Date().toISOString(), rationale: String(value.rationale || "").replace(/https?:\/\/\S+|\b[A-Za-z0-9_-]{24,}\b/g, "[redacted]").slice(0, 240) } }
function sanitizeResolution(value) { return { action: String(value.action || "").slice(0, 40), actor: "user", timestamp: value.timestamp || new Date().toISOString(), evidence: String(value.evidence || "").replace(/https?:\/\/\S+|\b[A-Za-z0-9_-]{24,}\b/g, "[redacted]").slice(0, 240) } }
export function recordRelativePath(record) {
  const key = record.project_key ?? record.projectKey ?? "global"
  const folder = record.type === "session_summary" ? "sessions" : record.type === "decision" ? "decisions" : ["convention", "architecture", "constraint"].includes(record.type) ? "conventions" : record.type === "discovery" ? "discoveries" : record.type === "unresolved" ? "unresolved" : record.type === "decision_conflict" ? "conflicts" : "notes"
  const base = key === "global" ? "global" : "projects/" + key
  return base + "/" + folder + "/" + record.id + (record.type === "decision_conflict" ? ".json" : ".md")
}
export function temporaryExpiry(type, createdAt, retention = {}, status = "proposed") {
  if (type === "decision" && ["accepted", "superseded"].includes(status)) return null
  if (PERMANENT_TYPES.has(type)) return null
  const key = type === "session_summary" ? "sessionSummariesDays" : type === "discovery" ? "discoveriesDays" : type === "unresolved" ? "unresolvedDays" : type === "decision" ? "proposedDecisionsDays" : null
  if (!key || (!TEMPORARY_TYPES.has(type) && type !== "decision")) return null
  const days = Number(retention[key] ?? 0); if (!Number.isFinite(days) || days <= 0) return null
  const created = new Date(createdAt); if (!Number.isFinite(created.getTime())) throw new TypeError("createdAt must be a valid date")
  return new Date(created.getTime() + days * 86400000)
}
