/** Tracks asynchronous work and drains it within a bounded shutdown budget. */
export function createTaskTracker() {
  const pending = new Set()
  function track(input) {
    const task = Promise.resolve(input)
    pending.add(task)
    task.then(() => pending.delete(task), () => pending.delete(task))
    return task
  }
  async function drain({ timeoutMs = 12000 } = {}) {
    const deadline = Date.now() + timeoutMs
    while (pending.size > 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { drained: false, pending: pending.size }
      let timer
      const settled = Promise.allSettled([...pending])
      const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(false), remaining) })
      const completed = await Promise.race([settled.then(() => true), timedOut])
      clearTimeout(timer)
      if (!completed) return { drained: false, pending: pending.size }
    }
    return { drained: true, pending: 0 }
  }
  return { track, drain, get pendingCount() { return pending.size } }
}