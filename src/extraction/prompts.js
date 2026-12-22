export function buildExtractionPrompt({ projectName, messages }) {
  const render = (items) => items.map((message, index) =>
    "[" + (message.ref || "m" + (index + 1)) + "] " + message.role.toUpperCase() + ": " + message.text
  ).join("\n\n");
  return `You are a conservative project-memory extraction component. Extract durable project knowledge from the FULL BOUNDED CONVERSATION, not just the final user turn.

Project: ${projectName}

Return exactly one JSON object with this schema:
{
  "summary": "one concise durable status paragraph or empty string",
  "decisions": [{"title":"...","decision":"...","subjectKey":"stable kebab-case subject identity or empty string","rationale":"...","sourceRefs":["m1"],"tags":["..."]}],
  "constraints": [{"title":"...","detail":"...","subjectKey":"stable kebab-case identity or empty string","sourceRefs":["m1"],"tags":["..."]}],
  "discoveries": [{"title":"...","detail":"...","subjectKey":"stable kebab-case identity or empty string","sourceRefs":["m1"],"tags":["..."]}],
  "unresolved": [{"title":"...","detail":"...","subjectKey":"stable kebab-case identity or empty string","sourceRefs":["m1"],"tags":["..."]}],
  "rejectedApproaches": [{"title":"...","detail":"...","subjectKey":"stable kebab-case identity or empty string","sourceRefs":["m1"],"tags":["..."]}]
}

Rules:
- Consider all conversation turns shown below. Combine requirements introduced in different turns when they describe one coherent project fact.
- Later messages may clarify or replace earlier statements. Preserve the latest supported meaning, but do not erase a distinct earlier requirement.
- A user statement is evidence of user intent. Assistant reasoning, suggestions and implementation output are not user approval.
- Agent implementation results may support a discovery or constraint, but never turn an implementation into an accepted decision.
- Every extracted decision is a proposal. Never emit accepted, rejected or superseded status; runtime lifecycle owns those states.
- Do not infer a decision from silence, a generic acknowledgement, an agent recommendation, code changes or successful tests.
- Ignore memory.search/memory.read reports, empty search results, retrieval misses, Shared Memory diagnostics, tool-operation summaries, orchestration, temporary progress notes and repeated summaries of those operations.
- Do not record that information is missing from memory as a discovery.
- Only create unresolved items for an actual in-scope open project task, blocker or explicitly tracked follow-up. A question the agent cannot answer is not an unresolved project item.
- Discoveries must be concrete findings supported by the conversation, not hypotheses or guesses. Mark uncertainty explicitly in the detail.
- Keep requirements, constraints and architectural knowledge concise and independently useful. Do not copy transcripts or narrate the session.
- The summary should normally be empty. Use it only when a concise status is durable and materially useful to a future session; never summarize searches, diagnostics or the transcript.
- Provide sourceRefs using only the message IDs shown below. Cite the messages that actually support each item; do not invent IDs.
- Add subjectKey when the concept has a stable identity that can be reused across sessions. Use lowercase kebab-case.
- Do not infer conflicts from semantic similarity. Runtime detection uses exact subject identity and conservative checks.
- Do not include credentials, personal information, secrets or private URLs.
- Maximum 5 items per array and 400 characters per item field. Return valid JSON only.

Full bounded conversation, oldest first:
${render(messages) || "(none)"}`;
}

export function parseExtraction(raw, conversationMessages = []) {
  const text = String(raw || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Memory extraction did not return a JSON object");
  const parsed = JSON.parse(text.slice(start, end + 1));
  const knownRefs = new Set((Array.isArray(conversationMessages) ? conversationMessages : []).map((message) => message.ref).filter(Boolean));
  const cleanSources = (value) => [...new Set((Array.isArray(value) ? value : [])
    .filter((ref) => typeof ref === "string" && knownRefs.has(ref)))].slice(0, 8);
  const decisions = (Array.isArray(parsed.decisions) ? parsed.decisions : []).slice(0, 5).map((item) => ({
    title: bounded(item.title, 120), decision: bounded(item.decision, 500),
    rationale: bounded(item.rationale, 500), subjectKey: bounded(item.subjectKey, 80),
    status: "proposed", userApprovalEvidence: "", sourceRefs: cleanSources(item.sourceRefs), tags: cleanTags(item.tags)
  })).filter((item) => item.title && item.decision && !isOperationalNoise(item.title + " " + item.decision));
  return {
    summary: isOperationalNoise(parsed.summary) ? "" : bounded(parsed.summary, 800),
    decisions,
    constraints: cleanItems(parsed.constraints, "detail", cleanSources, false),
    discoveries: cleanItems(parsed.discoveries, "detail", cleanSources, false),
    unresolved: cleanItems(parsed.unresolved, "detail", cleanSources, true),
    rejectedApproaches: cleanItems(parsed.rejectedApproaches, "detail", cleanSources, false)
  };
}

function cleanItems(items, key, cleanSources, requireActionable) {
  return (Array.isArray(items) ? items : []).slice(0, 5).map((item) => ({
    title: bounded(item.title, 120), detail: bounded(item[key], 500),
    subjectKey: bounded(item.subjectKey, 80), sourceRefs: cleanSources(item.sourceRefs), tags: cleanTags(item.tags)
  })).filter((item) => item.title && item.detail &&
    !isOperationalNoise(item.title + " " + item.detail) &&
    (!requireActionable || isActionableUnresolved(item.detail)));
}

export function isOperationalNoise(value) {
  const text = String(value || "");
  return /memory\.(?:search|read|conflicts)\b|no (?:matching )?(?:shared memory )?(?:records|results|matches)(?: were)? found|(?:returned|found)\s+(?:zero|no|0)\s+(?:records|results|matches)|ftsCount|recordCount|health\.ok|shared memory (?:diagnostic|health|status)(?: report)?|memory capture (?:finished|failed)|search (?:returned|found) (?:no|zero|0) results/i.test(text);
}

function isActionableUnresolved(value) {
  return /\b(?:blocker|blocked|pending|todo|follow[- ]?up|remaining|still needs? to|must still|awaiting|not yet (?:implemented|resolved|tested)|open project task|requires? implementation|implement|add|build|finish|complete|fix|verify)\b/i.test(String(value || "")) ||
    /(?:do zrobienia|pozostało|pozostaje|nadal (?:trzeba|wymaga)|oczekuje na|blokuje|zablokowane)/i.test(String(value || ""));
}

function cleanTags(tags) {
  return [...new Set((Array.isArray(tags) ? tags : []).map((tag) => bounded(tag, 30).toLowerCase()).filter(Boolean))].slice(0, 8);
}
function bounded(value, max) { return typeof value === "string" ? value.trim().slice(0, max) : "" }
