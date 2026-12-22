import test from "node:test";
import assert from "node:assert/strict";
import { buildTaskRetrievalQueries } from "../src/context/task-retrieval.js";

test("task retrieval keeps the deterministic query and adds independent related-work queries", async () => {
  const calls = [];
  const queries = await buildTaskRetrievalQueries({
    prompt: "Improve SQLite cache invalidation for the session index.",
    projectName: "shared-memory",
    llm: {
      async generate(prompt) {
        calls.push(prompt);
        return JSON.stringify([
          "database cache eviction lifecycle",
          "session index invalidation",
          "database cache eviction lifecycle"
        ]);
      }
    }
  });

  assert.equal(calls.length, 1);
  assert.match(calls[0], /shared-memory/);
  assert.deepEqual(queries, [
    "improve sqlite cache invalidation session",
    "database cache eviction lifecycle",
    "session index invalidation"
  ]);
});

test("task retrieval falls back to lexical prompt terms when no planner is configured", async () => {
  const queries = await buildTaskRetrievalQueries({
    prompt: "Refactor the payment retry scheduler",
    enabled: true
  });
  assert.deepEqual(queries, ["refactor payment retry scheduler"]);
});

test("task retrieval can be disabled and does not call the planner", async () => {
  let calls = 0;
  const queries = await buildTaskRetrievalQueries({
    prompt: "Improve database indexing",
    enabled: false,
    llm: { async generate() { calls++; return '["database index"]'; } }
  });
  assert.deepEqual(queries, ["improve database indexing"]);
  assert.equal(calls, 0);
});

test("malformed planner output and planner failures preserve the deterministic query", async () => {
  const malformed = await buildTaskRetrievalQueries({
    prompt: "Fix the background worker queue",
    llm: { async generate() { return "not-json"; } }
  });
  const failed = await buildTaskRetrievalQueries({
    prompt: "Fix the background worker queue",
    llm: { async generate() { throw new Error("provider unavailable"); } }
  });
  assert.deepEqual(malformed, ["fix background worker queue"]);
  assert.deepEqual(failed, ["fix background worker queue"]);
});

test("task retrieval enforces a short planning timeout", async () => {
  const queries = await buildTaskRetrievalQueries({
    prompt: "Fix the event dispatcher",
    timeoutMs: 5,
    llm: { generate() { return new Promise(() => {}); } }
  });
  assert.deepEqual(queries, ["fix event dispatcher"]);
});
