import path from "node:path"

export function isPrivateSession({ agent, directory, projectKey, parentPrivate = false }, privacy = {}) {
  if (parentPrivate && privacy.excludeIfParentExcluded !== false) return true
  if ((privacy.excludeAgents || []).some((name) => String(agent || "").toLowerCase() === String(name).toLowerCase())) return true
  if ((privacy.excludeProjectKeys || []).includes(projectKey)) return true
  const normalized = path.resolve(directory || ".").replace(/\\/g, "/")
  return (privacy.excludeDirectoryPatterns || []).some((pattern) => globMatch(normalized, pattern))
}

function globMatch(value, pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "§§").replace(/\*/g, "[^/]*").replace(/§§/g, ".*")
  return new RegExp(`^${escaped}$`, "i").test(value)
}
