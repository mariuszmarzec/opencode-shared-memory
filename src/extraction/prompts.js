export function buildExtractionPrompt({ projectName, messages }) {
  const lastUserIndex = findLastUserIndex(messages)
  const priorContext = lastUserIndex > 0 ? messages.slice(0, lastUserIndex) : []
  const currentTurn = lastUserIndex >= 0 ? messages.slice(lastUserIndex) : messages
  const render = (items) => items.map((message) => `${message.role.toUpperCase()}: ${message.text}`).join("\n\n")
  return `You are a conservative project-memory extraction component. Extract durable project knowledge from the CURRENT USER TURN only.

Project: ${projectName}

Return exactly one JSON object with this schema:
{
  "summary": "one short paragraph or empty string",
  "decisions": [{"title":"...","decision":"...","subjectKey":"stable kebab-case subject identity or empty string","rationale":"...","tags":["..."]}],
  "constraints": [{"title":"...","detail":"...","tags":["..."]}],
  "discoveries": [{"title":"...","detail":"...","tags":["..."]}],
  "unresolved": [{"title":"...","detail":"...","tags":["..."]}],
  "rejectedApproaches": [{"title":"...","detail":"...","tags":["..."]}]
}

Rules:
- Extract only new knowledge from the CURRENT USER TURN. Prior context only resolves references.
- Every decision is a proposal. Extraction is never authority to accept or supersede an existing decision.
- Add a subjectKey only when the topic is explicit and stable; it is not the decision value. Use lowercase kebab-case.
- Do not infer conflicts from semantic similarity. Runtime detection uses exact subject identity and conservative checks.
- Do not include orchestration, agents' private operations, credentials, personal information or transcript text.
- Omit secrets and private URLs. Prefer concise, future-useful facts.
- Maximum 5 items per array and 400 characters per item field. Return valid JSON only.

Prior context (reference only):
${render(priorContext) || "(none)"}

Current user turn:
${render(currentTurn)}`
}

export function parseExtraction(raw, conversationMessages = []) {
  const text = String(raw || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")
  const start = text.indexOf("{"), end = text.lastIndexOf("}")
  if (start < 0 || end <= start) throw new Error("Memory extraction did not return a JSON object")
  const parsed = JSON.parse(text.slice(start, end + 1))
  return {
    summary: bounded(parsed.summary, 800),
    decisions: (Array.isArray(parsed.decisions) ? parsed.decisions : []).slice(0, 5).map((item) => ({
      title: bounded(item.title, 120), decision: bounded(item.decision, 500),
      rationale: bounded(item.rationale, 500), subjectKey: bounded(item.subjectKey, 80),
      status: "proposed", userApprovalEvidence: "", tags: cleanTags(item.tags)
    })).filter((item) => item.title && item.decision),
    constraints: cleanItems(parsed.constraints, "detail"),
    discoveries: cleanItems(parsed.discoveries, "detail"),
    unresolved: cleanItems(parsed.unresolved, "detail"),
    rejectedApproaches: cleanItems(parsed.rejectedApproaches, "detail")
  }
}
function cleanItems(items, key) {
  return (Array.isArray(items) ? items : []).slice(0, 5).map((item) => ({
    title: bounded(item.title, 120), detail: bounded(item[key], 500), tags: cleanTags(item.tags)
  })).filter((item) => item.title && item.detail)
}
function cleanTags(tags) {
  return [...new Set((Array.isArray(tags) ? tags : []).map((tag) => bounded(tag, 30).toLowerCase()).filter(Boolean))].slice(0, 8)
}
function bounded(value, max) { return typeof value === "string" ? value.trim().slice(0, max) : "" }
function findLastUserIndex(messages) {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === "user") return i
  return -1
}
