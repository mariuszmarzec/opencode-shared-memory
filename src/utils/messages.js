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
