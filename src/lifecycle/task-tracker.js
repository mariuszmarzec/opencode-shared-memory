/**
 * Tracks asynchronous work started from event callbacks. OpenCode may tear down
 * a short-lived server process immediately after session.execution.succeeded;
 * draining this tracker from the plugin cleanup hook gives pending captures a
 * chance to finish before the plugin is unloaded.
 */
export function createTaskTracker() {
  const pending = new Set()

  function track(input) {
    const task = Promise.resolve(input)
    pending.add(task)
    // Attach both handlers immediately so a task rejection is observed even if
    // its original caller only drains the tracker during shutdown.
    task.then(
      () => pending.delete(task),
      () => pending.delete(task)
    )
    return task
  }

  async function drain() {
    while (pending.size > 0) {
      await Promise.allSettled([...pending])
    }
  }

  return {
    track,
    drain,
    get pendingCount() {
      return pending.size
    }
  }
}
