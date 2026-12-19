import { parseRecord } from "../utils/records.js"

export async function renderProjectIndex(storage, projectKey, projectName, maxChars = 7000) {
  const files = (await storage.list(`projects/${projectKey}`)).filter((file) => file.endsWith(".md") && !file.endsWith("/INDEX.md"))
  const records = []
  for (const file of files) {
    const content = await storage.read(file)
    const record = content ? parseRecord(content, file) : null
    if (!record || record.visibility !== "shared") continue
    if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) continue
    records.push(record)
  }
  records.sort((a, b) => (b.createdAt?.getTime() || 0) - (a.createdAt?.getTime() || 0))

  const decisions = records.filter((record) => record.type === "decision")
  const conventions = records.filter((record) => ["convention", "architecture", "constraint"].includes(record.type))
  const recent = records.filter((record) => record.type === "session_summary" || record.type === "discovery" || record.type === "unresolved").slice(0, 8)

  const lines = [
    `# Shared project memory: ${projectName}`,
    "",
    "> Generated index. Markdown records in this folder are the source of truth.",
    "> Read the linked record before changing an accepted decision.",
    "",
    `## Accepted decisions (${decisions.filter(r) => r.status === "accepted").length}`),
    ...renderLinks(decisions.filter(r => r.status === "accepted").slice(0, 20)),
    "",
    `## Proposed decisions (${decisions.filter(r) => r.status !== "accepted").length})`,
    ...renderLinks(decisions.filter(r => r.status !== "accepted").slice(0, 10)),
    "",
    "## Project constraints and conventions",
    ...renderLinks(conventions.slice(0, 12)),
    "",
    "## Recent session knowledge",
    ...renderLinks(recent),
    "",
    "## Retrieval instructions",
    "- Use `memory_search` for a topic, component, decision, or rejected approach.",
    "- Use `memory_read` to inspect the full record before implementing conflicting changes.",
    "- `accepted` is authoritative until explicitly superseded; `proposed` is not an approved requirement.",
    "- A PR comment or agent suggestion does not supersede an accepted decision by itself.",
    ""
  ]
  return lines.join("\n").slice(0, maxChars)
}

export async function renderGlobalIndex(storage, maxChars = 3000) {
  const projectFiles = (await storage.list("projects")).filter(file => file.endsWith("/INDEX.md"))
  const projectRows = []
  for (const file of projectFiles) {
    const content = await storage.read(file)
    if (!content) continue
    const title = content.split("\n").find(line => line.startsWith("# "))?.slice(2) || file
    projectRows.push(`- **${title}** — [project index](${file})`)
  }
  const globalRows = []
  const globalFiles = (await storage.list("global")).filter(file => file.endsWith(".md") && !file.endsWith("/INDEX.md"))
  for (const file of globalFiles) {
    const content = await storage.read(file)
    const record = content ? parseRecord(content, file) : null
    if (!record || record.visibility !== "shared") continue
    if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) continue
    globalRows.push(`- **${record.title}** (${record.status}; ${record.type}) — [read](${file})`)
  }
  return [
    "# Shared OpenCode memory",
    "",
    "> Automatically generated. Markdown records are the source of truth.",
    "",
    "## Global decisions and conventions",
    ...(globalRows.length ? globalRows.sort() : ["- No global records yet."]),
    "",
    "## Projects",
    ...(projectRows.length ? projectRows.sort() : ["- No project knowledge has been captured yet."]),
    "",
    "## Rules",
    "- Use project memory only for the current project unless explicitly asked otherwise.",
    "- `accepted` decisions outrank proposals and new unapproved suggestions.",
    "- Private agent sessions are not published, but may read shared project knowledge.",
    ""
  ].join("\n").slice(0, maxChars)
}

function renderLinks(records) {
  if (!records.length) return ["- None."]
  return records.map(record => `- **${record.title}* (${record.status}; ${record.type}) — [read](${record.path})`)
}
