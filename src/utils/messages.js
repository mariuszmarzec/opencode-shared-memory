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
  "shared", "related", "find"
]);

// FTS5 intentionally ANDs query terms. Keep automatic prompts focused on a
// small set of meaningful nouns/identifiers rather than natural-language glue.
export function buildRetrievalQuery(value, maxTerms = 5) {
  const tokens = String(value || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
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
