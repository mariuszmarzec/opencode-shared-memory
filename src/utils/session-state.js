/**
 * Normalize OpenCode session metadata across V2 event payload variations.
 * Current V2 events expose a location reference, while older/generated payloads
 * may wrap the session under `info` or expose `directory` directly.
 */
export function applySessionMetadata(state, payload = {}) {
  const info = payload.info || payload.session || payload
  const location = info.location || payload.location || {}
  const directory = typeof location === "string"
    ? location
    : location.directory || location.cwd || info.directory || payload.directory || payload.cwd

  if (info.projectID || payload.projectID) state.projectID = info.projectID || payload.projectID
  if (info.parentID || payload.parentID) state.parentID = info.parentID || payload.parentID
  if (info.agent || payload.agent) state.agent = info.agent || payload.agent
  if (directory) state.directory = directory
  return state
}
