import { createHash } from "node:crypto";
import { buildExtractionPrompt, parseExtraction, isOperationalNoise } from "./prompts.js";
import { hasAssistantReply, latestTurn } from "../utils/messages.js";

export class MemoryExtractor {
  constructor({ llm, options, logger = () => {} }) {
    this.llm = llm;
    this.options = options;
    this.logger = logger;
  }

  async extract({ projectName, messages }) {
    const conversationWindow = (Array.isArray(messages) ? messages : []).slice(-this.options.capture.maxMessages);
    const currentTurn = latestTurn(conversationWindow);
    if (currentTurn.length < 2 || !hasAssistantReply(currentTurn)) return null;

    // Tool messages have already been excluded by normalization. Remove only
    // assistant-only operational reports; user-authored requirements stay intact.
    const relevantMessages = conversationWindow.filter((message) =>
      message.role === "user" || !isOperationalNoise(message.text)
    );
    const numberedMessages = relevantMessages.map((message, index) => ({
      ...message,
      ref: "m" + (index + 1)
    }));

    const emptyPrompt = buildExtractionPrompt({ projectName, messages: [] });
    const contentBudget = this.options.llm.maxInputChars - emptyPrompt.length - 32;
    if (contentBudget <= 0) {
      this.logger("warn", "Memory extraction skipped because llm.maxInputChars is too small", { maxInputChars: this.options.llm.maxInputChars });
      return null;
    }
    const boundedMessages = fitConversationMessages(numberedMessages, contentBudget);
    if (boundedMessages.length < 2 || !hasAssistantReply(boundedMessages)) return null;
    const material = boundedMessages.map((message) => message.text).join("\n");
    if (material.length < this.options.capture.minConversationChars) return null;

    const prompt = buildExtractionPrompt({ projectName, messages: boundedMessages });
    const raw = await this.llm.generate(prompt, { maxOutputTokens: this.options.llm.maxOutputTokens });
    const extraction = parseExtraction(raw, boundedMessages);
    extraction.sourceMap = Object.fromEntries(boundedMessages.map((message) => [message.ref, {
      role: message.role,
      contentHash: createHash("sha256").update(message.text).digest("hex").slice(0, 16)
    }]));
    const hasContent = Boolean(extraction.summary) || extraction.decisions.length > 0
      || extraction.constraints.length > 0 || extraction.discoveries.length > 0
      || extraction.unresolved.length > 0 || extraction.rejectedApproaches.length > 0;
    return hasContent ? extraction : null;
  }
}

// Keep the first user-authored requirements as well as the most recent exchange.
// Messages are individually bounded, so one giant tool-like paragraph cannot
// evict every other turn from the LLM context.
export function fitConversationMessages(messages, budget) {
  const maxBudget = Math.max(0, Number(budget) || 0);
  const marker = "\n[...message truncated...]\n";
  const firstUserIndex = messages.findIndex((message) => message.role === "user");
  const selected = new Map();
  let remaining = maxBudget;

  const add = (index, required = false) => {
    if (selected.has(index) || index < 0) return true;
    const message = messages[index];
    const roleLimit = message.role === "user" ? 2200 : 1400;
    const overhead = message.role.length + 12;
    const available = remaining - overhead;
    if (available < 100) return false;
    const limit = Math.min(roleLimit, available);
    const text = clipMessage(message.text, limit, marker);
    if (!required && text.length < 120) return false;
    selected.set(index, { ...message, text });
    remaining -= text.length + overhead;
    return true;
  };

  // Reserve the oldest user message where possible, then fill backwards from
  // the latest terminal snapshot. This is intentionally bounded, not a transcript dump.
  if (firstUserIndex >= 0) add(firstUserIndex, true);
  for (let index = messages.length - 1; index >= 0; index--) {
    if (!add(index, index === messages.length - 1)) break;
  }

  return [...selected.entries()].sort((a, b) => a[0] - b[0]).map(([, message]) => message);
}

function clipMessage(value, max, marker) {
  const text = String(value || "");
  if (text.length <= max) return text;
  if (max <= marker.length + 40) return text.slice(0, max);
  const headLength = Math.floor((max - marker.length) * 0.62);
  const tailLength = max - marker.length - headLength;
  return text.slice(0, headLength) + marker + text.slice(-tailLength);
}
