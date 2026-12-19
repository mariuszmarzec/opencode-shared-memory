import { sha256, slugify } from "./text.js"

export const TEMPORARY_TYPES = new Set(["session_summary", "discovery", "unresolved"])
// Accepted decisions and project conventions are permanent. Proposed decisions
// are still type=decision, but receive the temporary discovery retention window.
export const PERMANENT_TYPES = new Set(["convention", "architecture"])

export function createRecord({ type, project, projectKey, title, status = "observed", body, tags = [], createdAt = new Date(), expiresAt = null, visibility = "shared", id }) {
  const normalizedTitle = String(title || type || "memory").trim()
  const recordId = id || `${slugify(type)}-${sha256(`${projectKey || "global"}:${normalizedTitle}`).slice(0, 12)}`
  return {
    schema_version: 1,
    id: recordId,
    type,
    project: project || "global",
    project_key: projectKey || "global",
    title: normalizedTitle,
    status,
    visibility,
    created_at: new Date(createdAt).toISOString(),
    expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
    tags: [...new Set((tags || []).map((tag) => String(tag).trim().toLowerCase()).filter(Boolean))].slice(0, 12),
    body: String(body || "").trim()
  }
}

export function serializeRecord(record) {
  const frontmatter = [
    "---",
    `schema_version: ${record.schema_version ?? 1}`,
    `id: ${quote(record.id)}`,
    `type: ${quote(record.type)}`,
    `project: ${quote(record.project)}`,
    `project_key: ${quote(record.project_key)}`,
    `title: ${quote(record.title)}`,
    `status: ${quote(record.status)}`,
    `visibility: ${quote(record.visibility || "shared")}`,
    `created_at: ${record.created_at}`,
    `expires_at: ${record.expires_at || "null"}`,
    `tags: ${JSON.stringify(record.tags || [])}`,
    "---",
    "",
    `# ${record.title}`,
    "",
    record.body,
    ""
  ]
  return frontmatter.join("\n")
}

export function parseRecord(content, filePath = "") {
  const match = String(content || "").match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/)
  if (!match) return null
  const metadata = {}
  for (const line of match[1].split("\n")) {
    const colon = line.indexOf(":")
    if (colon < 1) continue
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    metadata[key] = parseScalar(value)
  }
  const body = match[2].replace(/^# .+\n?/, "").trim()
  if (!metadata.id) return null
  return {
    id: String(metadata.id),
    type: String(metadata.type || "unknown"),
    project: String(metadata.project || "global"),
    projectKey: String(metadata.project_key || "global"),
    title: String(metadata.title || "Untitled"),
    status: String(metadata.status || "observed"),
    visibility: String(metadata.visibility || "shared"),
    createdAt: metadata.created_at ? new Date(metadata.created_at) : null,
    expiresAt: metadata.expires_at && metadata.expires_at !== "null" ? new Date(metadata.expires_at) : null,
    tags: Array.isArray(metadata.tags) ? metadata.tags : [],
    body,
    path: filePath
  }
}

function parseScalar(value) {
  if (value === "null") return null
  if (value === "true") return true
  if (value === "false") return false
  if (value.startsWith("[") || value.startsWith("{") || value.startsWith('"')) {
    try { return JSON.parse(value) } catch { /* use plain string */ }
  }
  if (/^\d+$/.test(value)) return Number(value)
  return value
}

function quote(value) {
  return JSON.stringify(string(value ?? ""))
}

export function recordRelativePath(record) {
  const folder = record.type === "session_summary" ? "sessions"
    : record.type === "decision" ? "decisions"
      : ["convention", "architecture", "constraint"].includes(record.type) ? "conventions"
        : record.type === "discovery" ? "discoveries"
          : record.type === "unresolved" ? "unresolved" : "notes"
  const base = record.project_key === "global" ? "global" : `projects/${record.project_key}`
  return `${base}/${folder}/${record.id}.md`
}

export function temporaryExpiry(type, createdAt, retention) {
  const days = type === "session_summary" ? retention.sessionSummariesDays : type === "discovery" ? retention.discoveriesDays : type === "unresolved" ? retention.unresolvedDays : null
  if (!days || !TEMPORARY_TYPES.has(type)) return null
  return new Date(new Date(createdAt).getTime() + days * 24 * 60 * 60 * 1000)
}
