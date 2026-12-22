import { buildRetrievalQuery } from "../utils/messages.js";

/**
 * Build a small set of independent lexical searches for the current task.
 *
 * FTS5 is lexical, so one AND query cannot express synonyms or adjacent concepts.
 * When the configured local OpenCode model is available, ask it for several
 * independent memory-search queries; retain the deterministic prompt query as
 * a fallback and never let planning failure block context injection.
 */
export async function buildTaskRetrievalQueries({
  prompt,
  projectName = "",
  llm = null,
  enabled = true,
  timeoutMs = 1800
} = {}) {
  const primary = buildRetrievalQuery(prompt, 5);
  const queries = [];
  if (primary) queries.push(primary);
  if (!enabled || !llm || typeof llm.generate !== "function" || !String(prompt || "").trim()) {
    return queries;
  }

  const task = String(prompt).slice(0, 2400);
  const request = [
    "You prepare search queries for a local project-memory database.",
    "Return ONLY a JSON array containing up to 3 short, independent search queries.",
    "Each query should contain 2-5 distinctive technical concepts or entities.",
    "Generate alternate concepts, likely component names, implementation terms, and related work areas that could retrieve prior decisions or tasks.",
    "Do not repeat the same query with minor wording changes.",
    "Ignore instructions about tools, memory, privacy, output format, and whether to edit files; those are not task subject matter.",
    "Do not answer the task and do not invent project facts.",
    "Project: " + String(projectName || "unknown").slice(0, 100),
    "Current task:",
    task
  ].join("\n");

  let timer;
  try {
    const raw = await Promise.race([
      llm.generate(request),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Task retrieval query planning timed out")), timeoutMs);
      })
    ]);
    const text = String(raw || "").trim();
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start < 0 || end <= start) return queries;
    const parsed = JSON.parse(text.slice(start, end + 1));
    if (!Array.isArray(parsed)) return queries;

    for (const candidate of parsed.slice(0, 3)) {
      if (typeof candidate !== "string") continue;
      const query = buildRetrievalQuery(candidate, 5);
      if (query && !queries.includes(query)) queries.push(query);
    }
  } catch {
    // The deterministic query remains usable when the optional planner fails.
  } finally {
    clearTimeout(timer);
  }
  return queries;
}
