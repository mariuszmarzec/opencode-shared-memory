import test from "node:test";
import assert from "node:assert/strict";
import { extractTaskSignals, scoreTaskSignals, memoryConfidence, confidenceLabel } from "../src/context/task-signals.js";
import { createRecord, toRecordPayload, serializeRecord, parseRecord } from "../src/utils/records.js";

test("task identity extracts file paths and code symbols", () => {
  const signals = extractTaskSignals("Update src/context/task-retrieval.js and TaskRetrievalPlanner; preserve sqlite_memory_store.");
  assert.ok(signals.paths.includes("src/context/task-retrieval.js"));
  assert.ok(signals.symbols.includes("taskretrievalplanner"));
  assert.ok(signals.symbols.includes("sqlite_memory_store"));
});

test("matching paths and symbols add a bounded ranking score", () => {
  const score = scoreTaskSignals({ paths: ["src/index.js"], symbols: ["memoryservice", "sqlite"] }, { paths: ["src/index.js"], symbols: ["memoryservice"] });
  assert.equal(score.matchedPaths.length, 1);
  assert.equal(score.matchedSymbols.length, 1);
  assert.ok(score.score > 0 && score.score <= 1);
});

test("confidence uses provenance and labels uncertain records conservatively", () => {
  assert.equal(memoryConfidence({ metadata: { confidence: 0.2 } }), 0.2);
  assert.equal(memoryConfidence({ type: "decision", status: "accepted", metadata: { confidence: 0.2 } }), 0.8);
  assert.equal(confidenceLabel(0.2), "low");
  assert.equal(memoryConfidence({ metadata: { provenance: { sourceRefs: ["m1", "m2"] } } }), 0.7);
});

test("relationship metadata is validated, deduplicated and survives record serialization", () => {
  const record = createRecord({ type: "discovery", project: "demo", projectKey: "demo", title: "Known implementation", body: "Implementation detail", metadata: { relationships: [
    { type: "implements", targetId: "decision-123", evidence: "Implemented by this commit" },
    { type: "implements", targetId: "decision-123" },
    { type: "invalid", targetId: "bad-link" },
    { type: "depends_on", targetId: "../escape" }
  ] } });
  const payload = toRecordPayload(record);
  assert.equal(payload.metadata.relationships.length, 1);
  const parsed = parseRecord(serializeRecord(payload));
  assert.equal(parsed.metadata.relationships[0].type, "implements");
  assert.equal(parsed.metadata.relationships[0].targetId, "decision-123");
});
