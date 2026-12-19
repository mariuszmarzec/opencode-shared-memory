/** Thin facade so retention policy remains separate from storage implementation. */
export async function runRetention(memoryService, now = new Date()) {
  return memoryService.cleanupExpired(now)
}
