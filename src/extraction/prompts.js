export function buildExtractionPrompt({ projectName, messages }) {
  const lastUserIndex = findLastUserIndex(messages)
  const priorContext = lastUserIndex > 0 ? messages.slice(0, lastUserIndex) : []
  const currentTurn = lastUserIndex >= 0 ? messages.slice(lastUserIndex) : messages
  const render = (items) => items.map((message) => `${message.role.toUpperCase()}: ${message.text}`).join("\n\n")
  return `You are a conservative project-memory extraction component. Extract durable project knowledge from the CURRENT USER TURN only. Do not solve the user's task and do not infer decisions that were not made.

Project: ${projectName}

Return exactly one JSON object with this schema:
{
  "summary": "one short paragraph, or empty string when no useful project knowledge exists",
  "decisions": [{"title":"...","decision":"...","rationale":"...","status":"accepted|proposed","userApprovalEvidence":"exact short quote from a USER message proving explicit acceptance, or empty string","tags":["..."]}],
  "constraints": [{"title":"...","detail":"...","tags":["..."]}],
  "discoveries": [{"title":"...","detail":"...","tags":["..."]}],
  "unresolved": [{"title":"...","detail":"...","tags":["..."]}],
  "rejectedApproaches": [{"title":"...","detail":"...","tags":["..."]}]
}

Rules:
- Only extract NEW information from the CURRENT USER TURN that is relevant to future work in this project.
- Prior context is supplied only to resolve references, understand a proposal, and connect an explicit approval to the proposal it confirms. Do not re-extract old decisions, constraints, or discoveries merely because they appear in prior context.
- A decision is accepted ONLY when the user explicitly confirms it in the CURRENT USER TURN. An agent proposal or implementation is not proof of user approval. Without exact user approval evidence in the current turn, mark it proposed.
- Never promote an agent's own proposal to accepted.
- Do not include private operational details about which agent performed work, how a background agent was started, internal orchestration, credentials, personal information, or raw conversation history.
- Do not copy secrets. Omit anything that looks like a token, password, key, private URL, or credential.
- Prefer concise facts and rationale, not transcript-like summaries.
- Avoid duplicates and generic statements. Empty arrays are preferred over speculation.
- Maximum 5 items per array. Maximum 400 characters per item field.
- Return valid JSON only, without Markdown fences.

Prior context (reference only; do not extract new records from this section):
${render(priorContext) || "(none)"}

Current user turn (the only section from which new records may be extracted):
${render(currentTurn)}`
}

export function parseExtraction(raw, conversationMessages = []) {
  const text = String(raw || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start < 0 || end <= start) throw new Error("Memory extraction did not return a JSON object")
  const parsed = JSON.parse(text.slice(start, end + 1))
  const messages = Array.isArray(conversationMessages) ? conversationMessages : []
  const decisions = (Array.isArray(parsed.decisions) ? parsed.decisions : []).slice(0, 5).map((item) => {
    const evidence = String(item.userApprovalEvidence || "").trim()
    const isExplicitlyApproved = evidence.length >= 2
      && hasDecisionApprovalEvidence(messages, evidence, `${item.title || ""} ${item.decision || ""}`)
    return {
      title: bounded(item.title, 120),
      decision: bounded(item.decision, 500),
      rationale: bounded(item.rationale, 500),
      status: isExplicitlyApproved && item.status === "accepted" ? "accepted" : "proposed",
      userApprovalEvidence: isExplicitlyApproved ? evidence : "",
      tags: cleanTags(item.tags)
    }
  }).filter((item) => item.title && item.decision)

  return {
    summary: bounded(parsed.summary, 800),
    decisions,
    constraints: cleanItems(parsed.constraints, "detail"),
    discoveries: cleanItems(parsed.discoveries, "detail"),
    unresolved: cleanItems(parsed.unresolved, "detail"),
    rejectedApproaches: cleanItems(parsed.rejectedApproaches, "detail")
  }
}

const APPROVAL_EVIDENCE = /\b(?:yes|approved?|agree(?:d)?|go ahead|go with`let(?:'s| us) do|i accept|we will use|choose|select|tak|zgoda|zatwierdzam|akceptuj[eę]|klep(?:nij|nięte|nię|ię)?|robimy|róbmy|zróbmy|wybieram|bierzemy|idziemy w|może być)\b/i

function hasDecisionApprovalEvidence(messages, evidence, target) {
  const normalizedEvidence = evidence.toLowerCase()
  const currentTurnStart = findLastUserIndex(messages)
  for (let index = Math.max(0, currentTurnStart); index < messages.length; index++) {
    const message = messages[index]
    if (message.role !== "user" || !String(message.text || "").toLowerCase().includes(normalizedEvidence)) continue
    if (!APPROVAL_EVIDENCE.test(evidence)) continue

    let previousAssistant = ""
    for (let previous = index - 1; previous >= 0; previous--) {
      if (messages[previous].role === "assistant") {
        previousAssistant = messages[previous].text || ""
        break
      }
    }
    const approvalContext = `${message.text || ""} ${previousAssistant}`.toLowerCase()
    if (decisionAnchors(target).some((anchor) => approvalContext.includes(anchor))) return true
  }
  return false
}

function decisionAnchors(value) {
  const words = String(value || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || []
  const anchors = new Set(words.filter((word) => word.length >= 6))
  for (let index = 0; index < words.length - 1; index++) {
    const phrase = `${words[index]} ${words[index + 1]}`
    if (phrase.length >= 5) anchors.add(phrase)
  }
  return [...anchors]
}

function cleanItems(items, detailKey) {
  return (Array.isArray(items) ? items : []).slice(0, 5).map((item) => ({
    title: bounded(item.title, 120),
    detail: bounded(item[detailKey], 500),
    tags: cleanTags(item.tags)
  })).filter((item) => item.title && item.detail)
}

function cleanTags(tags) {
  return [...new Set((Array.isArray(tags) ? tags : []).map((tag) => bounded(tag, 30).toLowerCase()).filter(Boolean))].slice(0, 8)
}

function bounded(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : ""
}

function findLastUserIndex(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === "user") return index
  }
  return -1
}
