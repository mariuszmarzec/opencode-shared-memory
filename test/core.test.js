import test from "node:test";
import assert from "node:assert/strict";
import { createRecord, serializeRecord, parseRecord, temporaryExpiry } from "../src/utils/records.js";
import { normalizeMessages, latestTurn, hasAssistantReply } from "../src/utils/messages.js";
import { isPrivateSession } from "../src/utils/privacy.js";
import { resolveOptions } from "../src/config/options.js";

test("records round-trip through canonical Markdown", () => {
  const record = createRecord({
    type: "decision", project: "Sphinx", projectKey: "sphinx-123",
    title: "Use the thread composer", status: "accepted",
    body: "Replies must use the exact thread composer."
  });
  const parsed = parseRecord(serializeRecord(record));
  assert.equal(parsed.id, record.id);
  assert.equal(parsed.status, "accepted");
  assert.match(parsed.body, /exact thread composer/);
});

test("accepted decisions have no automatic expiry", () => {
  const expiry = temporaryExpiry("decision", new Date("2026-12-19T00:00:00Z"), {
    sessionSummariesDays: 60, discoveriesDays: 60, unresolvedDays: 60
  });
  assert.equal(expiry, null);
});

test("temporary discoveries expire after configured retention", () => {
  const expiry = temporaryExpiry("discovery", new Date("2026-12-19T00:00:00Z"), {
    sessionSummariesDays: 60, discoveriesDays: 60, unresolvedDays: 60
  });
  assert.equal(expiry.toISOString(), "2027-02-17T00:00:00.000Z");
});

test("message normalization ignores tool and non-text parts", () => {
  const messages = normalizeMessages([
    { role: "user", parts: [{ type: "text", text: "Choose approach A" }, { type: "tool", text: "ignore" }] },
    { role: "assistant", parts: [{ type: "text", text: "A is safer" }] }
  ]);
  assert.equal(messages.length, 2);
  assert.match(messages[0].text, /Choose approach A/);
  assert.doesNotMatch(messages[0].text, /ignore/);
});

test("latest turn keeps the last user message and assistant answer", () => {
  const messages = [
    { role: "user", text: "Old question" },
    { role: "assistant", text: "Old answer" },
    { role: "user", text: "New question" },
    { role: "assistant", text: "New answer" }
  ];
  const turn = latestTurn(messages);
  assert.equal(turn.length, 2);
  assert.equal(turn[0].text, "New question");
  assert.equal(hasAssistantReply(turn), true);
});

test("Manul agent is excluded from publishing but not read access", () => {
  assert.equal(isPrivateSession({ agent: "manul", directory: "/work/sphinx", projectKey: "sphinx" }, {
    excludeAgents: ["manul"], excludeDirectoryPatterns: [], excludeProjectKeys: []
  }), true);
  assert.equal(isPrivateSession({ agent: "build", directory: "/work/sphinx", projectKey: "sphinx" }, {
    excludeAgents: ["manul"], excludeDirectoryPatterns: [], excludeProjectKeys: []
  }), false);
});


test("Manul privacy default is preserved and per-installation overrides are respected", () => {
  const defaults = resolveOptions({})
  assert.deepEqual(defaults.privacy.excludeAgents, ["manul"])
  assert.equal(isPrivateSession({ agent: "manul", directory: "/work/sphinx", projectKey: "sphinx" }, defaults.privacy), true)

  const overridden = resolveOptions({ privacy: { excludeAgents: ["builder"] } })
  assert.deepEqual(overridden.privacy.excludeAgents, ["builder"])
  assert.equal(isPrivateSession({ agent: "manul", directory: "/work/sphinx", projectKey: "sphinx" }, overridden.privacy), false)
  assert.equal(isPrivateSession({ agent: "builder", directory: "/work/sphinx", projectKey: "sphinx" }, overridden.privacy), true)
})
