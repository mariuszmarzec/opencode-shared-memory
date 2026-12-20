import { sha256, slugify } from "./text.js"

export const TEMPORARY_TYPES = new Set(["session_summary", "discovery", "unresolved"])
export const PERMANENT_TYPES = new Set(["constraint", "convention", "architecture"])

export function normalizeSubjectKey(value) {
  const subject = String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80)
  return subject.length >= 2 ? subject : null
}

export function createRecord({
  type, project, projectKey, title, status = "observed", body, tags = [],
  createdAt = new Date(), expiresAt = null, visibility = "shared", id,
  subjectKey = null, supersedes = null, supersededBy = null, approvalEvidence = null
}) {
  const normalizedTitle = String(title || type || "memory").trim()
  const stableIdentity = [projectKey || "global", type, normalizedTitle].join(":")
  const recordId = id || slugify(type) + "-" + sha256(stableIdentity).slice(0, 12)
  return {
    schema_version: 2, id: recordId, type,
    project: project || "global", project_key: projectKey || "global",
    title: normalizedTitle, status, visibility,
    created_at: new Date(createdAt).toISOString(),
    expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
    tags: [...new Set((tags || []).map((tag) => String(tag).trim().toLowerCase()).filter(Boolean))].slice(0, 12),
    ...(type === "decision" ? {
      subject_key: normalizeSubjectKey(subjectKey),
      supersedes: supersedes || null,
      superseded_by: supersededBy || null,
      approval_evidence: approvalEvidence ? sanitizeApprovalEvidence(approvalEvidence) : null
    } : {}),
    body: String(body || "").trim()
  }
}

export function createConflict(input) {
  const id = input.id || "conflict-" + sha256([input.acceptedDecisionId, input.proposedDecisionId].join(":")).slice(0, 16)
  return {
    schema_version: 1, id, type: "decision_conflict",
    status: input.status || "open",
    classification: input.classification === "conflict" ? "conflict" : "possible_conflict",
    accepted_decision_id: input.acceptedDecisionId,
    proposed_decision_id: input.proposedDecisionId,
    project_key: input.projectKey || "global", scope: input.scope || "project",
    subject_key: normalizeSubjectKey(input.subjectKey),
    explanation: String(input.explanation || "").slice(0, 500),
    created_at: new Date(input.createdAt || Date.now()).toISOString(),
    updated_at: new Date(input.updatedAt || input.createdAt || Date.now()).toISOString(),
    resolved_at: input.resolvedAt ? new Date(input.resolvedAt).toISOString() : null,
    resolution: input.resolution ? sanitizeResolution(input.resolution) : null,
    dismissal_reason: input.dismissalReason ? String(input.dismissalReason).slice(0, 300) : null,
    version: Math.max(1, Number(input.version) || 1)
  }
}

export function serializeConflict(conflict) { return JSON.stringify(conflict, null, 2) + "\n" }
export function parseConflict(content) {
  try {
    const value = JSON.parse(String(content || ""))
    if (value?.schema_version !== 1 || value.type !== "decision_conflict" || !value.id) return null
    return createConflict({
      id: value.id, status: value.status, classification: value.classification,
      acceptedDecisionId: value.accepted_decision_id, proposedDecisionId: value.proposed_decision_id,
      projectKey: value.project_key, scope: value.scope, subjectKey: value.subject_key,
      explanation: value.explanation, createdAt: value.created_at, updatedAt: value.updated_at,
      resolvedAt: value.resolved_at, resolution: value.resolution,
      version: value.version, dismissalReason: value.dismissal_reason
    })
  } catch { return null }
}

export function serializeRecord(record) {
  return [
    "---", "schema_version: " + (record.schema_version ?? 1),
    "id: " + quote(record.id), "type: " + quote(record.type),
    "project: " + quote(record.project), "project_key: " + quote(record.project_key),
    "title: " + quote(record.title), "status: " + quote(record.status),
    "visibility: " + quote(record.visibility || "shared"),
    "created_at: " + record.created_at, "expires_at: " + (record.expires_at || "null"),
    "tags: " + JSON.stringify(record.tags || []),
    ...(record.subject_key ? ["subject_key: " + quote(record.subject_key)] : []),
    ...(record.supersedes ? ["supersedes: " + quote(record.supersedes)] : []),
    ...(record.superseded_by ? ["superseded_by: " + quote(record.superseded_by)] : []),
    ...(record.approval_evidence ? ["approval_evidence: " + JSON.stringify(record.approval_evidence)] : []),
    "---", "", "# " + record.title, "", record.body, ""
  ].join("\n")
}

export function parseRecord(content, filePath = "") {
  const match = String(content || "").match(/^---\\s*\\n([\\s\\S]*?)\\n---\\s*\\n([\\s\\S]*)$/)
  if (!match) return null
  const metadata = {}
  for (const line of match[1].split("\n")) {
    const colon = line.indexOf(":")
    if (colon < 1) continue
    metadata[line.slice(0, colon).trim()] = parseScalar(line.slice(colon + 1).trim())
  }
  const body = match[2].replace(/^# .+\\n?/, "").trim()
  if (!metadata.id) return null
  const createdAt = metadata.created_at ? new Date(metadata.created_at) : null
  const expiresAt = metadata.expires_at && metadata.expires_at !== "null" ? new Date(metadata.expires_at) : null
  return {
    id: String(metadata.id), type: String(metadata.type || "unknown"),
    project: String(metadata.project || "global"), projectKey: String(metadata.project_key || "global"),
    title: String(metadata.title || "Untitled"), status: String(metadata.status || "observed"),
    visibility: String(metadata.visibility || "shared"),
    createdAt: createdAt && Number.isFinite(createdAt.getTime()) ? createdAt : null,
    expiresAt: expiresAt && Number.isFinite(expiresAt.getTime()) ? expiresAt : null,
    tags: Array.isArray(metadata.tags) ? metadata.tags : [],
    subjectKey: normalizeSubjectKey(metadata.subject_key),
    supersedes: metadata.supersedes || null, supersededBy: metadata.superseded_by || null,
    approvalEvidence: metadata.approval_evidence || null, body, path: filePath
  }
}

function parseScalar(value) {
  if (value === "null") return null
  if (value === "true") return true
  if (value === "false") return false
  if (value.startsWith("[") || value.startsWith("{") || value.startsWith('"')) {
    try { return JSON.parse(value) } catch { /* preserve scalar */ }
  }
  if (/^\\d+$/.test(value)) return Number(value)
  return value
}
function quote(value) { return JSON.stringify(String(value ?? "")) }
function sanitizeApprovalEvidence(value) {
  return {
    action: String(value.action || "approved").slice(0, 40),
    targetId: String(value.targetId || "").slice(0, 180), actor: "user",
    timestamp: value.timestamp || new Date().toISOString(),
    rationale: String(value.rationale || "").replace(/https?:\\/\\/\\S+|\\b[A-Za-z0-9_-]{24,}\\b/g, "[redacted]").slice(0, 240)
  }
}
function sanitizeResolution(value) {
  return { action: String(value.action || "").slice(0, 40), actor: "user",
    timestamp: value.timestamp || new Date().toISOString(),
    evidence: String(value.evidence || "").replace(/https?:\\/\\/\\S+|\\b[A-Za-z0-9_-]{24,}\\b/g, "[redacted]").slice(0, 240) }
}

export function recordRelativePath(record) {
  const folder = record.type === "session_summary" ? "sessions"
    : record.type === "decision" ? "decisions"
      : ["convention", "architecture", "constraint"].includes(record.type) ? "conventions"
        : record.type === "discovery" ? "discoveries"
          : record.type === "unresolved" ? "unresolved" : record.type === "decision_conflict" ? "conflicts" : "notes"
  const base = record.project_key === "global" ? "global" : "projects/" + record.project_key
  return base + "/" + folder + "/" + record.id + (record.type === "decision_conflict" ? ".json" : ".md")
}

export function temporaryExpiry(type, createdAt, retention = {}, status = "proposed") {
  if (type === "decision" && status === "accepted") return null
  if (PERMANENT_TYPES.has(type)) return null
  const key = type === "session_summary" ? "sessionSummariesDays"
    : type === "discovery" ? "discoveriesDays" : type === "unresolved" ? "unresolvedDays"
      : type === "decision" ? "proposedDecisionsDays" : null
  if (!key || (!TEMPORARY_TYPES.has(type) && type !== "decision")) return null
  const days = Number(retention[key] ?? 0)
  if (!Number.isFinite(days) || days <= 0) return null
  const created = new Date(createdAt)
  if (!Number.isFinite(created.getTime())) throw new TypeError("createdAt must be a valid date")
  return new Date(created.getTime() + days * 86400000)
}
