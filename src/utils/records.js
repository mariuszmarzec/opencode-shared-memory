import { sha256, slugify } from "./text.js"

export const TEMPORARY_TYPES = new Set(["session_summary", "discovery", "unresolved"])
export const PERMANENT_TYPES = new Set(["constraint", "convention", "architecture"])

export function createRecord({
  type, project, projectKey, title, status = "observed", body, tags = [],
  createdAt = new Date(), expiresAt = null, visibility = "shared", id
}) {
  const normalizedTitle = String(title || type || "memory").trim()
  const recordId = id || slugify(type) + "-" + sha256((projectKey || "global") + ":" + normalizedTitle).slice(0, 12)
  return {
    schema_version: 1, id: recordId, type,
    project: project || "global", project_key: projectKey || "global",
    title: normalizedTitle, status, visibility,
    created_at: new Date(createdAt).toISOString(),
    expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
    tags: [...new Set((tags || []).map((tag) => String(tag).trim().toLowerCase()).filter(Boolean))].slice(0, 12),
    body: String(body || "").trim()
  }
}

export function serializeRecord(record) {
  return [
    "---",
    "schema_version: " + (record.schema_version ?? 1),
    "id: " + quote(record.id),
    "type: " + quote(record.type),
    "project: " + quote(record.project),
    "project_key: " + quote(record.project_key),
    "title: " + quote(record.title),
    "status: " + quote(record.status),
    "visibility: " + quote(record.visibility || "shared"),
    "created_at: " + record.created_at,
    "expires_at: " + (record.expires_at || "null"),
    "tags: " + JSON.stringify(record.tags || []),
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
    project: String(metadata.project || "global"),
    projectKey: String(metadata.project_key || "global"),
    title: String(metadata.title || "Untitled"),
    status: String(metadata.status || "observed"),
    visibility: String(metadata.visibility || "shared"),
    createdAt: createdAt && Number.isFinite(createdAt.getTime()) ? createdAt : null,
    expiresAt: expiresAt && Number.isFinite(expiresAt.getTime()) ? expiresAt : null,
    tags: Array.isArray(metadata.tags) ? metadata.tags : [],
    body, path: filePath
  }
}

function parseScalar(value) {
  if (value === "null") return null
  if (value === "true") return true
  if (value === "false") return false
  if (value.startsWith("[") || value.startsWith("{") || value.startsWith('"')) {
    try { return JSON.parse(value) } catch { /* keep plain text */ }
  }
  if (/^\\d+$/.test(value)) return Number(value)
  return value
}

function quote(value) {
  return JSON.stringify(String(value ?? ""))
}

export function recordRelativePath(record) {
  const type = record.type
  const folder = type === "session_summary" ? "sessions"
    : type === "decision" ? "decisions"
      : ["convention", "architecture", "constraint"].includes(type) ? "conventions"
        : type === "discovery" ? "discoveries"
          : type === "unresolved" ? "unresolved" : "notes"
  const base = record.project_key === "global" ? "global" : "projects/" + record.project_key
  return base + "/" + folder + "/" + record.id + ".md"
}

/**
 * Expiry is calculated from the original creation date and current config.
 * 0/null/"never" disables expiry. Accepted decisions and durable rules are permanent.
 */
export function temporaryExpiry(type, createdAt, retention = {}, status = "proposed") {
  if (type === "decision" && status === "accepted") return null
  if (PERMANENT_TYPES.has(type)) return null
  const key = type === "session_summary" ? "sessionSummariesDays"
    : type === "discovery" ? "discoveriesDays"
      : type === "unresolved" ? "unresolvedDays"
        : type === "decision" ? "proposedDecisionsDays" : null
  if (!key || (!TEMPORARY_TYPES.has(type) && type !== "decision")) return null
  const rawDays = retention[key]
  const days = rawDays === null || rawDays === undefined ? 0 : Number(rawDays)
  if (!Number.isFinite(days) || days <= 0) return null
  const created = new Date(createdAt)
  if (!Number.isFinite(created.getTime())) throw new TypeError("createdAt must be a valid date")
  return new Date(created.getTime() + days * 86400000)
}
