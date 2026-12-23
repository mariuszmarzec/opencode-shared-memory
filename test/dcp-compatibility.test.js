import test from "node:test"
import assert from "node:assert/strict"
import { buildCaptureSnapshot, mergeMessageSnapshots } from "../src/utils/messages.js"

test("durable capture uses canonical session history instead of a DCP-pruned request view", () => {
  const canonicalHistory = [
    { role: "user", text: "Earlier requirement: preserve the legacy import format exactly." },
    { role: "assistant", text: "I will keep the legacy import format unchanged." },
    { role: "user", text: "Implement the importer and run its tests." }
  ]
  // DCP transforms the request projection; this is deliberately not passed to capture.
  const dcpPrunedRequestView = [
    { role: "assistant", text: "[DCP compressed block: earlier tool output summarized]" },
    { role: "user", text: "Implement the importer and run its tests." }
  ]
  const legacyMerge = mergeMessageSnapshots(canonicalHistory, dcpPrunedRequestView, { maxMessages: 3 })
  assert.ok(!legacyMerge.some((message) => message.text.includes("preserve the legacy import format exactly")))
  const captured = buildCaptureSnapshot(canonicalHistory, "The importer tests passed.", { maxMessages: 3, maxMessageChars: 6000 })
  assert.ok(captured.some((message) => message.text.includes("preserve the legacy import format exactly")))
  assert.ok(!captured.some((message) => message.text.includes("DCP compressed block")))
  assert.ok(captured.some((message) => message.text.includes("The importer tests passed.")))
  assert.equal(dcpPrunedRequestView.some((message) => captured.includes(message)), false)
})

test("durable capture keeps canonical older requirements inside the bounded window", () => {
  const canonicalHistory = [
    { role: "user", text: "Critical requirement: use append-only audit records." },
    ...Array.from({ length: 23 }, (_, index) => ({ role: index % 2 === 0 ? "assistant" : "user", text: "Canonical conversation turn " + index }))
  ]
  const captured = buildCaptureSnapshot(canonicalHistory, "Final assistant status.", { maxMessages: 24, maxMessageChars: 6000 })
  assert.ok(captured.some((message) => message.text.includes("append-only audit records")))
  assert.ok(captured.some((message) => message.text.includes("Final assistant status.")))
})
