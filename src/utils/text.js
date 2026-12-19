export function slugify(value) {
  return String(value || "project")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "project"
}

export function sha256(value) {
  // Node's built-in crypto keeps the MVP dependency-free.
  return createHash("sha256").update(String(value)).digest("hex")
}

import { createHash } from "node:crypto"

export function redactSecrets(value) {
  return String(value || "")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_API_KEY]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/gi, "Bearer [REDACTED]")
    .replace(/((?:api[ _-]?key|access[ _-]?token|password|passwd|secret)\s*[:=]\s*)([^\s,;]+)/gi, "$1[REDACTED]")
}

export function truncate(value, maxLength) {
  const text = String(value || "")
  if (text.length <= maxLength) return text
  return `${text.slice(0, Math.max(0, maxLength - 18))}\n[TRUNCATED]`
}

export function normalizeWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim()
}
