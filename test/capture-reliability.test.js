import test from "node:test"
import assert from "node:assert/strict"
import { createTaskTracker } from "../src/lifecycle/task-tracker.js"

test("task tracker drains outstanding work before shutdown", async () => {
  const tracker = createTaskTracker()
  let release
  const work = new Promise((resolve) => { release = resolve })
  tracker.track(work)
  const drain = tracker.drain({ timeoutMs: 200 })
  release()
  assert.equal((await drain).drained, true)
})

test("task tracker shutdown wait is bounded", async () => {
  const tracker = createTaskTracker()
  tracker.track(new Promise(() => {}))
  const result = await tracker.drain({ timeoutMs: 15 })
  assert.equal(result.drained, false)
  assert.equal(result.pending, 1)
})

test("terminal event jobs can be serialized without coalescing a later event", async () => {
  const tracker = createTaskTracker()
  const snapshots = []
  let unblock
  const gate = new Promise((resolve) => { unblock = resolve })
  let tail = Promise.resolve()
  const enqueue = (value) => {
    const next = tail.catch(() => {}).then(async () => {
      snapshots.push(value)
      if (value === "A") await gate
    })
    tail = next
    tracker.track(next)
    return next
  }
  const first = enqueue("A")
  const second = enqueue("B")
  unblock()
  await Promise.all([first, second])
  assert.deepEqual(snapshots, ["A", "B"])
  assert.equal((await tracker.drain()).drained, true)
})
