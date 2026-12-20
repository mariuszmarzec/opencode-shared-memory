import test from "node:test"
import assert from "node:assert/strict"
import { resolveOptions } from "../src/config/options.js"
import { temporaryExpiry } from "../src/utils/records.js"

test("default memory lifetime is 60 days for all temporary categories", () => {
  const options = resolveOptions()
  assert.deepEqual(options.retention, {
    sessionSummariesDays: 60,
    discoveriesDays: 60,
    unresolvedDays: 60,
    proposedDecisionsDays: 60,
    cleanupIntervalHours: 24
  })
})

test("retention values are independently configurable", () => {
  const options = resolveOptions({
    retention: {
      sessionSummariesDays: 7,
      discoveriesDays: 30,
      unresolvedDays: 14,
      proposedDecisionsDays: 90,
      cleanupIntervalHours: 6
    }
  })
  const created = new Date("2026-12-01T00:00:00Z")
  assert.equal(temporaryExpiry("session_summary", created, options.retention).toISOString(), "2026-12-08T00:00:00.000Z")
  assert.equal(temporaryExpiry("discovery", created, options.retention).toISOString(), "2026-12-31T00:00:00.000Z")
  assert.equal(temporaryExpiry("unresolved", created, options.retention).toISOString(), "2026-12-15T00:00:00.000Z")
  assert.equal(temporaryExpiry("decision", created, options.retention, "proposed").toISOString(), "2027-03-01T00:00:00.000Z")
})

test("zero, null and never disable expiry; invalid values use defaults", () => {
  const options = resolveOptions({
    retention: { discoveriesDays: 0, unresolvedDays: null, proposedDecisionsDays: "never", sessionSummariesDays: "invalid" }
  })
  assert.equal(options.retention.discoveriesDays, 0)
  assert.equal(options.retention.unresolvedDays, 0)
  assert.equal(options.retention.proposedDecisionsDays, 0)
  assert.equal(options.retention.sessionSummariesDays, 60)
})

test("accepted decisions and durable constraints never expire", () => {
  const date = new Date("2026-12-01T00:00:00Z")
  const retention = { proposedDecisionsDays: 2, discoveriesDays: 2 }
  assert.equal(temporaryExpiry("decision", date, retention, "accepted"), null)
  assert.equal(temporaryExpiry("constraint", date, retention), null)
  assert.equal(temporaryExpiry("convention", date, retention), null)
})
