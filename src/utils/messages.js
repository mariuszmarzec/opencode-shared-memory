import { redactSecrets, truncate } from "./text.js"

export function normalizeMessages(rawMessages, options = {}) {
  const maxMessages = options.maxMessages ?? 24
  const maxMessageChars = options.maxMessageChars ?? 6000
  const messages = Array.isArray(rawMessages) ? rawMessages : rawMessages?.data || rawMessages?.messages || []
  const output = []
  for (const message of messages) {
    const role = message.role || message.info?.role || message.type
    if (role !== "user" && role !== "assistant") continue
    const text = extractText(message)
    if (!text.trim()) continue
    output.push({ role, text: truncate(redactSecrets(text), maxMessageChars) })
  }
  return output.slice(-maxMessages)
}

export function mergeMessageSnapshots(primary, supplements, options = {}) {
  const maxMessages = options.maxMessages ?? 24
  const maxMessageChars = options.maxMessageChars ?? 6000
  const output = []
  const seen = new Set()
  for (const message of [...(Array.isArray(primary) ? primary : []), ...(Array.isArray(supplements) ? supplements : [])]) {
    if (!message || (message.role !== "user" && message.role !== "assistant")) continue
    const text = truncate(redactSecrets(String(message.text || "")), maxMessageChars)
    if (!text.trim()) continue
    const key = `${message.role}:${text}`
    if (seen.has(key)) continue
    seen.add(key)
    output.push({ role: message.role, text })
  }
  return output.slice(-maxMessages)
}

// Durable capture uses the canonical session API snapshot. Assistant text
// events supplement content not yet reflected there; request-context views
// from other plugins are intentionally excluded because they may be pruned.
export function buildCaptureSnapshot(canonicalContext, assistantText, options = {}) {
  const maxMessages = options.maxMessages ?? 24
  const canonical = normalizeMessages(canonicalContext, { ...options, maxMessages })
  const supplement = typeof assistantText === "string" && assistantText.trim()
    ? normalizeMessages([{ role: "assistant", text: assistantText }], options)
    : []
  // Allow the supplement into the candidate set before enforcing the window,
  // then retain the earliest user message from canonical history.
  const combined = mergeMessageSnapshots(canonical, supplement, { ...options, maxMessages: maxMessages + 1 })
  if (combined.length <= maxMessages) return combined
  const firstUserIndex = combined.findIndex((message) => message.role === "user")
  const tailStart = combined.length - maxMessages
  if (firstUserIndex < 0 || firstUserIndex >= tailStart) return combined.slice(-maxMessages)
  return [combined[firstUserIndex], ...combined.slice(-(maxMessages - 1))]
}

export function extractText(message) {
  if (typeof message?.content === "string") return message.content
  if (typeof message?.text === "string") return message.text
  const parts = message?.parts || message?.content || []
  if (!Array.isArray(parts)) return ""
  return parts.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n")
}

export function latestTurn(messages) {
  let lastUserIndex = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") { lastUserIndex = i; break }
  }
  return lastUserIndex >= 0 ? messages.slice(lastUserIndex) : []
}

export function hasAssistantReply(messages) {
  return messages.some((message) => message.role === "assistant" && message.text.trim().length > 0)
}

export function conversationFingerprint(messages) {
  return messages.map((message) => `${message.role}:${message.text}`).join("\n---\n")
}


const RETRIEVAL_STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "but", "to", "for", "of", "in", "on", "at", "by", "with", "from",
  "as", "is", "are", "was", "were", "be", "been", "being", "this", "that", "these", "those", "it",
  "its", "i", "we", "you", "he", "she", "they", "how", "what", "where", "when", "why", "which",
  "should", "could", "would", "do", "does", "did", "can", "will", "please", "help", "me", "my",
  "our", "your", "their", "about", "into", "after", "before", "during", "then", "than", "have",
  "has", "had", "jak", "co", "czy", "gdzie", "kiedy", "dlaczego", "który", "która", "które",
  "oraz", "albo", "ale", "dla", "do", "na", "nad", "pod", "przez", "przy", "jest", "są", "był",
  "była", "będzie", "ten", "ta", "to", "te", "tego", "tej", "tych", "się", "mam", "mamy",
  "może", "proszę", "zrób", "zrob", "zróbmy", "configure", "another", "project", "memory",
  "shared", "related", "find",
  // Polish and English question glue / instruction wording.
  "jakie", "wymaganie", "wymagania", "dotyczy", "dotyczą", "dotycza", "obsługi", "obslugi",
  "zostały", "zostaly", "ustalone", "ustalono", "innym", "innymi", "innego", "projekcie",
  "projektu", "podaj", "konkretnie", "obsługiwane", "obslugiwane", "operacje", "operacji",
  "nazwę", "nazwe", "źródłowego", "zrodlowego", "wywołuj", "wywoluj", "żadnych", "zadnych",
  "narzędzi", "narzedzi", "pamięci", "pamieci", "korzystaj", "wyłącznie", "wylacznie",
  "wiedzy", "automatycznie", "dostarczonej", "kontekście", "kontekscie", "sesji",
  "zapisuj", "niczego", "zmieniaj", "plików", "plikow", "wywołania", "wywolania",
  "without", "calling", "invoke", "using", "tools", "tool", "context", "session",
  "automatically", "provided", "specific", "details", "operations", "name", "source",
  "another", "different", "established", "requirements"
]);

function isOperationalRetrievalClause(value) {
  const clause = String(value || "").toLowerCase();
  return /\b(?:nie|don't|do not|never|avoid)\s+(?:wywołuj|wywoluj|używaj|uzywaj|korzystaj|zapisuj|zmieniaj|edytuj|call|invoke|use|run|save|write|modify|change|edit)\b/u.test(clause) ||
    /\b(?:korzystaj|use)\s+(?:wyłącznie|wylacznie|only)\b/u.test(clause);
}

export function hasCrossProjectIntent(value) {
  return /\b(?:another|other|different|cross[\s-]?project)\s+(?:project|repo|repository)\b|\b(?:inny|innym|innego|inne|innymi)\s+(?:projek\w*|repozytor\w*)\b|\bz\s+innego\s+projek\w*\b/iu.test(String(value || ""));
}

// FTS5 ANDs query terms. Extract the actual question before selecting terms:
// tool restrictions, privacy instructions and "do not write files" clauses
// must never consume the small lexical query budget.
export function buildRetrievalQuery(value, maxTerms = 5) {
  const source = String(value || "");
  const clauses = source.split(/(?<=[.!?])\s+|\r?\n+/u).filter((clause) => clause.trim());
  const meaningful = clauses.filter((clause) => !isOperationalRetrievalClause(clause));
  const questions = meaningful.filter((clause) => clause.includes("?"));
  const retrievalText = (questions.length ? questions : meaningful).join(" ");
  const tokens = retrievalText.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const selected = [];
  const seen = new Set();
  for (const token of tokens) {
    if (token.length < 3 || RETRIEVAL_STOP_WORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    selected.push(token);
    if (selected.length >= Math.max(1, Number(maxTerms) || 5)) break;
  }
  return selected.join(" ");
}
