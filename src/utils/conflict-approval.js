const VERBS = {
  proposal_approved: "approve|accept|zatwierdzam|zatwierdź|zaakceptuj",
  kept_existing: "keep|retain|leave|zostaw|zostawiam|utrzymaj",
  dismissed_false_positive: "dismiss|reject|ignore|odrzuć|odrzucam|zignoruj"
}

const ANY_COMMAND = /(?:approve|accept|keep|retain|leave|dismiss|reject|ignore|zatwierdzam|zatwierdź|zaakceptuj|zostaw|zostawiam|utrzymaj|odrzuć|odrzucam|zignoruj)\s+(?:(?:the|ten)\s+)?(?:conflict|konflikt)\s+([a-z0-9]+(?:[._-][a-z0-9]+)*)/giu

export function explicitResolutionCommand(message, conflictId, action) {
  if (typeof message !== "string" || !conflictId || !VERBS[action]) return null

  const text = message.trim()
  const mentions = [...text.matchAll(ANY_COMMAND)]
  if (mentions.length !== 1 || mentions[0][1].toLowerCase() !== String(conflictId).toLowerCase()) return null

  const id = escapeRegExp(String(conflictId))
  const pattern = new RegExp(
    "^\\s*(?:(?:please|proszę)\\s+)?" +
      "(?:" + VERBS[action] + ")\\s+(?:(?:the|ten)\\s+)?(?:conflict|konflikt)\\s+" +
      id + "(?:\\s|[.,!?;:]|$)",
    "iu"
  )
  const match = text.match(pattern)
  if (!match) return null

  const verb = match[0].trim().split(/\\s+/u)[0].toLowerCase()
  return action + " conflict " + conflictId + " (user command: " + verb + ")"
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
