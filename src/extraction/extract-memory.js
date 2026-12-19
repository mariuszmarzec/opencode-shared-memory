import { buildExtractionPrompt, parseExtraction } from "./prompts.js"
import { hasAssistantReply, latestTurn } from "../utils/messages.js"

export class MemoryExtractor {
  constructor({ llm, options, logger = () => {} }) {
    this.llm = llm
    this.options = options
    this.logger = logger
  }

  async extract({ projectName, messages }) {
    const conversationWindow = (Array.isArray(messages) ? messages : []).slice(-this.options.capture.maxMessages)
    const currentTurn = latestTurn(conversationWindow)
    if (currentTurn.length < 2 || !hasAssistantReply(currentTurn)) return null

    const emptyPrompt = buildExtractionPrompt({ projectName, messages: [] })
    const contentBudget = this.options.llm.maxInputChars - emptyPrompt.length - 32
    if (contentBudget <= 0) {
      this.logger("warn", "Memory extraction skipped because llm.maxInputChars is too small for the extraction instructions", { maxInputChars: this.options.llm.maxInputChars, instructionChars: emptyPrompt.length })
      return null
    }

    const boundedMessages = fitRecentMessages(conversationWindow, contentBudget)
    if (boundedMessages.length < 2 || !hasAssistantReply(boundedMessages)) return null
    const material = boundedMessages.map((message) => message.text).join("\n")
    if (material.length < this.options.capture.minConversationChars) return null

    const prompt = buildExtractionPrompt({ projectName, messages: boundedMessages })
    const raw = await this.llm.generate(prompt, { maxOutputTokens: this.options.llm.maxOutputTokens })
    const extraction = parseExtraction(raw, boundedMessages)
    const hasContent = Boolean(extraction.summary)
      || extraction.decisions.length > 0
      || extraction.constraints.length > 0
      || extraction.discoveries.length > 0
      || extraction.unresolved.length > 0
      || extraction.rejectedApproaches.length > 0
    return hasContent ? extraction : null
  }
}

/** Keep the newest user/assistant messages when the configured prompt budget is hit. */
function fitRecentMessages(messages, budget) {
  const selected = []
  let remaining = budget
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    const overhead = message.role.length + 8
    const available = remaining - overhead
    if (available <= 0) break
    if (message.text.length <= available) {
      selected.push(message)
      remaining -= message.text.length + overhead
      continue
    }
    if (selected.length === 0) {
      selected.push({ ...message, text: message.text.slice(-available) })
    }
    break
  }
  return selected.reverse()
}
