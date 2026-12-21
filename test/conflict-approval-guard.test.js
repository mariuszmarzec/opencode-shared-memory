import test from "node:test"
import assert from "node:assert/strict"
import { explicitResolutionCommand } from "../src/utils/conflict-approval.js"

const id = "conflict-4fd29a7e"

test("a generic affirmative does not approve any conflict", () => {
  for (const message of ["yes", "go ahead", "do it", "I approve", "sounds good"]) {
    assert.equal(explicitResolutionCommand(message, id, "proposal_approved"), null)
  }
})

test("approval requires an explicit action and exact conflict ID", () => {
  assert.equal(
    explicitResolutionCommand("approve conflict " + id, id, "proposal_approved"),
    "proposal_approved conflict " + id
  )
  assert.equal(
    explicitResolutionCommand("Please accept the conflict " + id + ".", id, "proposal_approved"),
    "proposal_approved conflict " + id
  )
  assert.equal(explicitResolutionCommand("approve conflict other-id", id, "proposal_approved"), null)
  assert.equal(explicitResolutionCommand("keep conflict " + id, id, "proposal_approved"), null)
  assert.equal(explicitResolutionCommand("do not approve conflict " + id, id, "proposal_approved"), null)
})

test("keep-existing and dismiss actions require matching explicit commands", () => {
  assert.equal(
    explicitResolutionCommand("keep conflict " + id, id, "kept_existing"),
    "kept_existing conflict " + id
  )
  assert.equal(
    explicitResolutionCommand("zostaw konflikt " + id, id, "kept_existing"),
    "kept_existing conflict " + id
  )
  assert.equal(
    explicitResolutionCommand("dismiss conflict " + id, id, "dismissed_false_positive"),
    "dismissed_false_positive conflict " + id
  )
  assert.equal(
    explicitResolutionCommand("odrzuć konflikt " + id, id, "dismissed_false_positive"),
    "dismissed_false_positive conflict " + id
  )
})

test("multiple explicit conflict commands in one message are ambiguous", () => {
  assert.equal(
    explicitResolutionCommand("approve conflict " + id + " and keep conflict other-id", id, "proposal_approved"),
    null
  )
})
