import { parseRecord } from "../utils/records.js"

export async function renderProjectIndex(storage, projectKey, projectName, maxChars = 7000, now = new Date()) {
  const files = (await storage.list("projects/" + projectKey)).filter((f) => f.endsWith(".md") && !f.endsWith("/INDEX.md"))
  const records = []
  for (const file of files) {
    const record = parseRecord(await storage.read(file), file)
    if (!record || record.visibility !== "shared" || (record.expiresAt && record.expiresAt <= now)) continue
    records.push(record)
  }
  records.sort((a, b) => (b.createdAt?.getTime() || 0) - (a.createdAt?.getTime() || 0))
  const decisions = records.filter((r) => r.type === "decision")
  const accepted = decisions.filter((r) => r.status === "accepted")
  const proposed = decisions.filter((r) => r.status === "proposed")
  const conflicts = await readOpenConflicts(storage, "projects/" + projectKey)
  return [
    "# Shared project memory: " + projectName, "",
    "> Generated index. Markdown records are canonical.",
    "> Accepted decisions remain authoritative until explicitly superseded.", "",
    "## Accepted decisions (" + accepted.length + ")", ...renderLinks(accepted.slice(0, 20)), "",
    "## Proposed decisions (" + proposed.length + ")", ...renderLinks(proposed.slice(0, 10)), "",
    "## Open decision conflicts (" + conflicts.length + ")",
    ...(conflicts.length ? conflicts.slice(0, 8).map(renderConflict) : ["- None."]), "",
    "## Project constraints and conventions",
    ...renderLinks(records.filter((r) => ["convention", "architecture", "constraint"].includes(r.type)).slice(0, 12)), "",
    "## Recent session knowledge",
    ...renderLinks(records.filter((r) => ["session_summary", "discovery", "unresolved"].includes(r.type)).slice(0, 8)), "",
    "## Retrieval instructions",
    "- Use memory.search and memory.read for full records.",
    "- Use memory.conflicts to inspect open conflict pairs.",
    "- Use memory.resolve_conflict only after explicit user resolution.", ""
  ].join("\n").slice(0, maxChars)
}

export async function renderGlobalIndex(storage, maxChars = 3000, now = new Date()) {
  const projectFiles = (await storage.list("projects")).filter((f) => f.endsWith("/INDEX.md"))
  const projectRows = []
  for (const file of projectFiles) {
    const content = await storage.read(file)
    if (!content) continue
    const title = content.split("\n").find((line) => line.startsWith("# "))?.slice(2) || file
    projectRows.push("- **" + title + "** — [project index](" + file + ")")
  }
  const globalRows = []
  for (const file of (await storage.list("global")).filter((f) => f.endsWith(".md") && !f.endsWith("/INDEX.md"))) {
    const record = parseRecord(await storage.read(file), file)
    if (!record || record.visibility !== "shared" || (record.expiresAt && record.expiresAt <= now)) continue
    globalRows.push("- **" + record.title + "** (" + record.status + "; " + record.type + ") — [read](" + file + ")")
  }
  const conflicts = await readOpenConflicts(storage, "global")
  return [
    "# Shared OpenCode memory", "", "> Automatically generated; Markdown records are canonical.", "",
    "## Global decisions and conventions", ...(globalRows.length ? globalRows.sort() : ["- No global records yet."]), "",
    "## Open global conflicts", ...(conflicts.length ? conflicts.map(renderConflict) : ["- None."]), "",
    "## Projects", ...(projectRows.length ? projectRows.sort() : ["- No project knowledge has been captured yet."]), ""
  ].join("\n").slice(0, maxChars)
}
async function readOpenConflicts(storage, root) {
  const output = []
  for (const file of (await storage.list(root)).filter((f) => f.endsWith(".json") && f.includes("/conflicts/"))) {
    try { const item = JSON.parse(await storage.read(file)); if (item?.type === "decision_conflict" && item.status === "open") output.push(item) }
    catch { /* malformed conflict omitted from projection */ }
  }
  return output.sort((a, b) => a.created_at.localeCompare(b.created_at))
}
function renderConflict(item) {
  return "- **" + item.classification + "** `" + item.id + "`: accepted `" + item.accepted_decision_id + "` vs proposal `" + item.proposed_decision_id + "` — " + item.explanation
}
function renderLinks(records) {
  return records.length ? records.map((r) => "- **" + r.title + "** (" + r.status + "; " + r.type + ") — [read](" + r.path + ")") : ["- None."]
}