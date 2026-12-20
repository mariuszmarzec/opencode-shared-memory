import { SearchProvider } from "./search-provider.js"
import { parseRecord } from "../../utils/records.js"
import { normalizeWhitespace } from "../../utils/text.js"

export class MarkdownSearchProvider extends SearchProvider {
  constructor(storage, options = {}) {
    super()
    this.storage = storage
    this.maxScanFiles = options.maxScanFiles ?? 5000
  }

  async search({ query, projectKey, scope = "project", limit = 8 }) {
    const queryTerms = tokenize(query)
    if (!queryTerms.length) return []

    const files = await this.storage.list("projects")
    const globalFiles = scope === "all" || scope === "global" ? await this.storage.list("global") : []
    const relevantFiles = [
      ...files.filter((file) => file.endsWith(".md") && (scope !== "project" || file.startsWith(`projects/${projectKey}/`))),
      ...globalFiles.filter((file) => file.endsWith(".md"))
    ].slice(0, this.maxScanFiles)

    const results = []
    for (const file of relevantFiles) {
      if (file.endsWith("/INDEX.md") || file === "INDEX.md") continue
      const content = await this.storage.read(file)
      if (!content) continue
      const record = parseRecord(content, file)
      if (!record) continue
      if (record.visibility !== "shared") continue
      if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) continue
      if (scope === "project" && record.projectKey && record.projectKey !== projectKey) continue
      if (scope === "global" && record.projectKey !== "global") continue

      const title = record.title || file.split("/").at(-1).replace(/\.md$/, "")
      const haystack = normalizeWhitespace(`${title} ${record.type || ""} ${(record.tags || []).join(" ")} ${record.body}`)
      const terms = tokenize(haystack)
      let score = scoreTerms(queryTerms, terms, haystack.toLowerCase(), query.toLowerCase())
      if (score <= 0) continue
      if (record.status === "accepted") score += 1.5
      results.push({ id: record.id, title, type: record.type, status: record.status, path: file, score, excerpt: makeExcerpt(record.body, queryTerms) })
    }
    return results.sort((a, b) => b.score - a.score).slice(0, limit)
  }
}

function tokenize(value) {
  return normalizeWhitespace(value).toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((part) => part.length > 1)
}

function scoreTerms(queryTerms, terms, haystack, exactQuery) {
  const counts = new Map()
  for (const term of terms) counts.set(term, (counts.get(term) || 0) + 1)
  let score = 0
  for (const term of queryTerms) {
    const count = counts.get(term) || 0
    if (count) score += 1 + Math.log1p(count)
  }
  if (exactQuery.length > 2 && haystack.includes(exactQuery)) score += 4
  return score
}

function makeExcerpt(body, queryTerms) {
  const text = normalizeWhitespace(body)
  const lower = text.toLowerCase()
  const positions = queryTerms.map((term) => lower.indexOf(term)).filter((position) => position >= 0)
  const start = Math.max(0, (positions.length ? Math.min(...positions) : 0) - 100)
  return `${start ? "…" : ""}${text.slice(start, start + 300)}${start + 300 < text.length ? "…" : ""}`
}
