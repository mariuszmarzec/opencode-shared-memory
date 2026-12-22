import test from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs/promises"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { FilesystemStorage } from "../src/providers/storage/filesystem-storage.js"
import { SqliteMemoryStore } from "../src/providers/storage/sqlite-memory-store.js"
import { Fts5SearchProvider } from "../src/providers/search/fts5-search.js"
import { MemoryService } from "../src/memory-service.js"
import { resolveOptions } from "../src/config/options.js"
import { resolveProject } from "../src/utils/project.js"
import { createRecord } from "../src/utils/records.js"

const repoRoot = fileURLToPath(new URL("../", import.meta.url))
const opencode = process.env.OPENCODE_BIN || "opencode"
const versionCheck = spawnSync(opencode, ["--version"], { encoding: "utf8", timeout: 15000 })
const cliAvailable = versionCheck.status === 0

const APPROVAL_EVIDENCE = "Explicit user command: proposal_approved"
const REPLAY_EVIDENCE = "Second independent OpenCode process replaying the same approval."
const STALE_EVIDENCE = "Attempt to keep PostgreSQL after the SQLite approval."
const APPROVED_DECISION = "Replace PostgreSQL with SQLite for local persistence"

test("real CLI launcher keeps its host home while OpenCode state stays isolated", () => {
  const isolatedHome = path.join(os.tmpdir(), "shared-memory-launcher-env-test")
  const env = createOpenCodeEnv(isolatedHome, {
    storagePath: path.join(isolatedHome, "memory"),
    sqlitePath: path.join(isolatedHome, "memory.sqlite"),
    mockUrl: "http://127.0.0.1:1",
    captureEnabled: false
  })
  const launcherHome = process.env.HOME || process.env.USERPROFILE || os.homedir()
  assert.equal(env.HOME, launcherHome)
  assert.equal(env.USERPROFILE, process.env.USERPROFILE || launcherHome)
  assert.equal(env.XDG_CONFIG_HOME, path.join(isolatedHome, ".config"))
  assert.equal(env.XDG_DATA_HOME, path.join(isolatedHome, ".local", "share"))
  assert.equal(env.XDG_CACHE_HOME, path.join(isolatedHome, ".cache"))
  assert.equal(env.OPENCODE_CONFIG_DIR, path.join(isolatedHome, ".config", "opencode"))
  assert.equal(env.APPDATA, path.join(isolatedHome, "AppData", "Roaming"))
  assert.equal(env.LOCALAPPDATA, path.join(isolatedHome, "AppData", "Local"))
  assert.notEqual(env.XDG_CONFIG_HOME, path.join(env.HOME, ".config"))
})

test("real OpenCode CLI loads the plugin and resolves a shared SQLite conflict across independent servers", {
  timeout: 300000,
  skip: cliAvailable ? false : "Install OpenCode V2 CLI or set OPENCODE_BIN to run the real-CLI integration test."
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-real-opencode-"))
  const servers = []
  let mock

  t.after(async () => {
    await Promise.all(servers.map(stopServer))
    await mock?.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })

  const version = (versionCheck.stdout || versionCheck.stderr || "").trim()
  assert.match(version, /(?:opencode|v)?\s*2\./i, "the E2E must use OpenCode V2, got: " + version)

  const worktrees = await createSameOriginWorktrees(root)
  const identityA = await resolveProject(worktrees.a)
  const identityB = await resolveProject(worktrees.b)
  assert.equal(identityA.isGit, true)
  assert.equal(identityB.isGit, true)
  assert.equal(identityA.key, identityB.key, "two linked worktrees with the same origin must use one project key")

  const storagePath = path.join(root, "shared-memory-files")
  const sqlitePath = path.join(root, "shared-memory.sqlite")
  const pending = await seedConflict({ storagePath, sqlitePath, project: identityA })
  assert.equal(pending.status, "open")
  assert.equal(pending.version, 1)

  mock = await startMockOpenAIProvider()
  const common = {
    storagePath,
    sqlitePath,
    mockUrl: mock.url
  }

  // These are separate long-lived OpenCode server processes. Each loads the real
  // plugin in its own worktree/config/data directory while sharing the same store.
  const serverB = await startOpenCodeServer("process-b", worktrees.b, root, common)
  servers.push(serverB)
  const serverA = await startOpenCodeServer("process-a", worktrees.a, root, common)
  servers.push(serverA)

  // B reads and retains the original conflict version before A changes it.
  const readResult = await runOpenCode(serverB, worktrees.b,
    "SM_E2E:READ:" + pending.id + ":" + pending.version + " SQLite")
  expectOutput(readResult, "READ_OK", serverLogs(serverB))
  assert.ok(mock.requests.some((request) =>
    request.marker?.kind === "READ" &&
    request.toolNames.some((name) => /(^|[_.])conflicts$/.test(name))
  ), "the real OpenCode request must contain the plugin's memory.conflicts tool")
  assert.ok(mock.completed.some((item) =>
    item.kind === "READ" && typeof item.toolOutput === "string" &&
    item.toolOutput.includes(pending.id) &&
    item.toolOutput.includes('"version": 1') && item.toolOutput.includes('"status": "open"')
  ), "OpenCode must execute memory.conflicts and return the pending conflict to the model")

  // A approves the proposal using the tool registered by the real plugin.
  const approvalResult = await runOpenCode(serverA, worktrees.a,
    "approve conflict " + pending.id + "\nSM_E2E:APPROVE:" + pending.id + ":" + pending.version)
  expectOutput(approvalResult, "APPROVE_OK")
  assert.ok(mock.requests.some((request) =>
    request.marker?.kind === "APPROVE" &&
    request.toolNames.some((name) => /resolve_conflict$/.test(name))
  ), "the real OpenCode request must contain memory.resolve_conflict")

  const beforeReplay = await readConflictSnapshot(sqlitePath, pending.id)
  assert.equal(beforeReplay.conflict.status, "resolved")
  assert.equal(beforeReplay.conflict.resolution.action, "proposal_approved")
  assert.equal(beforeReplay.conflict.resolution.evidence, APPROVAL_EVIDENCE)
  const firstResolutionTimestamp = beforeReplay.conflict.resolution.timestamp

  // B is still the same OpenCode server process that observed version 1.
  // An exact replay is safe and must not replace the first audit evidence.
  const replayResult = await runOpenCode(serverB, worktrees.b,
    "approve conflict " + pending.id + "\nSM_E2E:REPLAY:" + pending.id + ":" + pending.version)
  expectOutput(replayResult, "REPLAY_OK")
  assert.ok(mock.completed.some((item) =>
    item.kind === "REPLAY" && typeof item.toolOutput === "string" &&
    /Idempotent replay; no changes were written/.test(item.toolOutput)
  ), "the second OpenCode process must receive the idempotent-replay result")

  const afterReplay = await readConflictSnapshot(sqlitePath, pending.id)
  assert.equal(afterReplay.conflict.resolution.timestamp, firstResolutionTimestamp,
    "an identical replay must preserve the original resolution timestamp")
  assert.equal(afterReplay.conflict.resolution.evidence, APPROVAL_EVIDENCE,
    "an identical replay must preserve the original approval evidence")

  // A different decision from B's stale observation must be rejected.
  const staleResult = await runOpenCode(serverB, worktrees.b,
    "keep conflict " + pending.id + "\nSM_E2E:STALE:" + pending.id + ":" + pending.version)
  expectOutput(staleResult, "STALE_REJECTED")
  assert.ok(mock.completed.some((item) =>
    item.kind === "STALE" && typeof item.toolOutput === "string" &&
    /no mutation was performed/i.test(item.toolOutput) &&
    /proposal_approved/.test(item.toolOutput)
  ), "a different stale action must be rejected with the committed outcome")

  const finalState = await readConflictSnapshot(sqlitePath, pending.id)
  assert.equal(finalState.conflict.status, "resolved")
  assert.equal(finalState.conflict.resolution.action, "proposal_approved")
  assert.equal(finalState.conflict.resolution.timestamp, firstResolutionTimestamp)
  assert.equal(finalState.conflict.resolution.evidence, APPROVAL_EVIDENCE)
  assert.equal(finalState.accepted.status, "superseded")
  assert.equal(finalState.proposed.status, "accepted")
  assert.equal(finalState.proposed.body.includes(APPROVED_DECISION), true)
  assert.equal(finalState.proposed.approvalEvidence.action, "proposal_approved")
  assert.equal(finalState.proposed.approvalEvidence.targetId, pending.id)

  // Shut down both servers. A third, fresh server must load the plugin again
  // and inject the committed decision through its actual context hook.
  await stopServer(serverA)
  await stopServer(serverB)

  const serverC = await startOpenCodeServer("process-c-after-restart", worktrees.b, root, common)
  servers.push(serverC)
  const contextResult = await runOpenCode(serverC, worktrees.b,
    "SQLite")
  expectOutput(contextResult, "CONTEXT_OK")
  assert.ok(mock.requests.some((request) =>
    request.marker?.kind === "VERIFY_CONTEXT" &&
    request.systemText.includes(APPROVED_DECISION)
  ), "the fresh OpenCode process must receive the accepted decision through the plugin context hook")

  // The provider must have observed real plugin tool definitions from both
  // independently-running OpenCode servers, not just one test host.
  const readRequest = mock.requests.find((request) =>
    request.marker?.kind === "READ" &&
    request.toolNames.some((name) => /(^|[_.])conflicts$/.test(name))
  )
  const approveRequest = mock.requests.find((request) =>
    request.marker?.kind === "APPROVE" &&
    request.toolNames.some((name) => /resolve_conflict$/.test(name))
  )
  assert.ok(readRequest?.toolNames.length > 0)
  assert.ok(approveRequest?.toolNames.length > 0)
})


test("real OpenCode CLI automatically captures Project A knowledge into Bun SQLite and injects it in fresh Project B", {
  timeout: 300000,
  skip: cliAvailable ? false : "Install OpenCode V2 CLI or set OPENCODE_BIN to run the real-CLI integration test."
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-memory-cross-project-cli-"))
  const servers = []
  let mock
  t.after(async () => {
    await Promise.all(servers.map(stopServer))
    await mock?.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })

  const projectA = path.join(root, "project-a-importer")
  const projectB = path.join(root, "project-b-importer")
  await fs.mkdir(projectA, { recursive: true })
  await fs.mkdir(projectB, { recursive: true })
  const identityA = await resolveProject(projectA)
  const identityB = await resolveProject(projectB)
  assert.notEqual(identityA.key, identityB.key, "the test requires two genuinely distinct project keys")

  const storagePath = path.join(root, "shared-memory-files")
  const sqlitePath = path.join(root, "shared-memory.sqlite")
  const expectedSourceRecord = createRecord({
    type: "constraint", project: identityA.name, projectKey: identityA.key,
    title: "Importer cross-project contract", status: "observed",
    body: "Importer batch size is 37. The checkpoint file is amber-orbit.checkpoint. Source input files are read-only and checkpoint writes use atomic replacement.",
    tags: ["importer", "cross-project-e2e"]
  })
  mock = await startMockOpenAIProvider({
    sourceProjectKey: identityA.key,
    sourceProjectName: identityA.name,
    sourceRecordId: expectedSourceRecord.id
  })
  const common = { storagePath, sqlitePath, mockUrl: mock.url, captureEnabled: true }

  const sourceServer = await startOpenCodeServer("project-a-source", projectA, root, common)
  servers.push(sourceServer)
  const capturePrompt = [
    "Importer task requirements: preserve batch size 37, use checkpoint filename amber-orbit.checkpoint,",
    "never modify source input files, and write checkpoint updates with atomic replacement.",
    "This deterministic integration scenario verifies that completed work is captured automatically.",
    "SM_E2E:CAPTURE_SOURCE"
  ].join(" ")
  const sourceResult = await runOpenCode(sourceServer, projectA, capturePrompt)
  expectOutput(sourceResult, "CAPTURE_RUN_COMPLETED", serverLogs(sourceServer))
  await stopServer(sourceServer)
  assert.ok(mock.completed.some((item) => item.kind === "MEMORY_EXTRACTION"),
    "terminal capture must invoke the configured deterministic extraction model")

  const captured = await waitForCapturedRecord(sqlitePath, identityA.key, expectedSourceRecord.id)
  assert.equal(captured.status, "observed")
  assert.match(captured.body, /batch size (?:is )?37/)
  assert.match(captured.body, /amber-orbit\.checkpoint/)
  assert.ok(captured.metadata.provenance?.sourceRefs?.length,
    "captured record must retain source-message role provenance")
  assert.ok(captured.metadata.provenance.sourceRefs[0].contentHash,
    "source provenance must include a one-way hash, not the transcript text")

  // Start a completely fresh OpenCode process in a different project directory.
  const targetServer = await startOpenCodeServer("project-b-target", projectB, root, {
    ...common,
    captureEnabled: false
  })
  servers.push(targetServer)
  const targetResult = await runOpenCode(targetServer, projectB,
    "batch size 37 checkpoint importer\nSM_E2E:VERIFY_CROSS_PROJECT")
  expectOutput(targetResult, "CROSS_PROJECT_CONTEXT_OK", serverLogs(targetServer))
  const verification = mock.completed.find((item) => item.kind === "VERIFY_CROSS_PROJECT" && item.ok)
  assert.ok(verification?.ok, "fresh Project B process must receive Project A's sourced record")
  assert.ok(verification.context.includes("project_key=" + identityA.key))
  assert.ok(verification.context.includes("id=" + expectedSourceRecord.id))
  assert.ok(verification.context.includes("source=cross-project"))
})

async function waitForCapturedRecord(sqlitePath, projectKey, recordId) {
  const deadline = Date.now() + 45000
  let lastError = "record not written yet"
  while (Date.now() < deadline) {
    let store
    try {
      store = new SqliteMemoryStore(sqlitePath, { readonly: true })
      await store.initialize()
      const records = await store.listRecords({
        projectKey, scope: "project", includeExpired: true, visibility: "shared"
      })
      const record = records.find((item) => item.id === recordId && item.projectKey === projectKey)
      await store.close()
      store = null
      if (record) return record
    } catch (error) {
      lastError = error.message
      await store?.close().catch(() => {})
    }
    await sleep(250)
  }
  throw new Error("Automatic capture did not persist the expected record: " + lastError)
}

async function createSameOriginWorktrees(root) {
  const bare = path.join(root, "origin.git")
  const seed = path.join(root, "seed")
  const a = path.join(root, "worktree-a")
  const b = path.join(root, "worktree-b")
  await fs.mkdir(root, { recursive: true })
  await git(root, ["init", "--bare", bare])
  await git(root, ["clone", bare, seed])
  await git(seed, ["config", "user.email", "real-opencode-e2e@example.invalid"])
  await git(seed, ["config", "user.name", "Real OpenCode E2E"])
  await git(seed, ["checkout", "-b", "main"])
  await fs.writeFile(path.join(seed, "README.md"), "isolated real OpenCode E2E fixture\n")
  await git(seed, ["add", "README.md"])
  await git(seed, ["commit", "-m", "Create isolated E2E fixture"])
  await git(seed, ["push", "-u", "origin", "main"])
  await git(seed, ["worktree", "add", "-b", "e2e-process-a", a, "main"])
  await git(seed, ["worktree", "add", "-b", "e2e-process-b", b, "main"])
  return { a, b }
}

async function seedConflict({ storagePath, sqlitePath, project }) {
  const options = resolveOptions({
    storagePath,
    storage: { provider: "sqlite", sqlitePath },
    search: { provider: "fts5" },
    retention: { proposedDecisionsDays: 0 }
  })
  const storage = new FilesystemStorage(storagePath)
  const store = new SqliteMemoryStore(sqlitePath)
  const service = new MemoryService({
    storage,
    store,
    search: new Fts5SearchProvider(store),
    options
  })

  await service.initialize()
  try {
    const accepted = createRecord({
      id: "accepted-real-opencode-e2e",
      type: "decision",
      project: project.name,
      projectKey: project.key,
      title: "Local database",
      status: "accepted",
      subjectKey: "local-persistence",
      body: "## Decision\nUse PostgreSQL for local persistence"
    })
    await store.insertRecord(accepted)
    await service.saveExtraction({
      project,
      extraction: {
        decisions: [{
          title: "Local database replacement",
          decision: APPROVED_DECISION,
          subjectKey: "local-persistence"
        }]
      }
    })
    await service.detectAndPersistConflicts(project.key)
    const conflicts = await service.listConflicts(project.key)
    assert.equal(conflicts.length, 1, "the fixture must produce exactly one open conflict")
    return conflicts[0]
  } finally {
    await service.close()
  }
}

async function readConflictSnapshot(sqlitePath, conflictId) {
  const store = new SqliteMemoryStore(sqlitePath, { readonly: true })
  await store.initialize()
  try {
    const conflict = await store.getConflict(conflictId)
    assert.ok(conflict, "conflict must remain in the canonical SQLite store")
    const accepted = await store.getRecord(conflict.accepted_decision_id)
    const proposed = await store.getRecord(conflict.proposed_decision_id)
    return { conflict, accepted, proposed }
  } finally {
    await store.close()
  }
}

async function startOpenCodeServer(name, cwd, root, common) {
  const port = await freePort()
  const home = path.join(root, "homes", name)
  const env = createOpenCodeEnv(home, common)
  const configDir = path.join(home, ".config", "opencode")
  await fs.mkdir(configDir, { recursive: true })
  await fs.writeFile(path.join(configDir, "opencode.json"), env.OPENCODE_E2E_CONFIG, { mode: 0o600 })
  delete env.OPENCODE_E2E_CONFIG
  const child = spawn(opencode, ["--print-logs", "--log-level", "debug", "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"]
  })
  const server = {
    name,
    cwd,
    env,
    port,
    url: "http://127.0.0.1:" + port,
    child,
    stdout: "",
    stderr: "",
    stopped: false
  }
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => { server.stdout = (server.stdout + chunk).slice(-60000) })
  child.stderr.on("data", (chunk) => { server.stderr = (server.stderr + chunk).slice(-60000) })

  try {
    await waitForServer(server)
    return server
  } catch (error) {
    child.kill("SIGTERM")
    await sleep(500)
    if (child.exitCode === null) child.kill("SIGKILL")
    throw error
  }
}

function createOpenCodeEnv(home, common) {
  // Keep the host home visible to launcher shims (for example ~/.caracal/bin/opencode)
  // that locate the real CLI relative to HOME. All OpenCode state still goes to
  // per-test XDG/APPDATA directories below.
  const launcherHome = process.env.HOME || process.env.USERPROFILE || os.homedir()
  const launcherUserProfile = process.env.USERPROFILE || launcherHome
  const config = {
    "$schema": "https://opencode.ai/config.json",
    model: "e2e/mock",
    plugins: [{
      package: repoRoot,
      options: {
        storagePath: common.storagePath,
        storage: { provider: "sqlite", sqlitePath: common.sqlitePath },
        search: { provider: "fts5" },
        capture: { enabled: Boolean(common.captureEnabled) },
        llm: common.captureEnabled
          ? { providerID: "e2e", modelID: "mock" }
          : { providerID: "", modelID: "" },
        privacy: {
          excludeAgents: [],
          excludeDirectoryPatterns: [],
          privateMarkerFiles: []
        },
        context: {
          injectProjectIndex: true,
          injectGlobalIndex: false,
          autoRetrieveResults: 4,
          maxIndexChars: 6000,
          maxRetrievedChars: 3000
        }
      }
    }],
    providers: {
      e2e: {
        name: "Local deterministic E2E provider",
        package: "@opencode/ai/providers/openai-compatible",
        env: ["E2E_MOCK_OPENAI_API_KEY"],
        settings: { baseURL: common.mockUrl },
        models: {
          mock: {
            name: "Deterministic tool-call test model",
            modelID: "mock-model",
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: 65536, output: 8192 }
          }
        }
      }
    }
  }

  return {
    ...process.env,
    HOME: launcherHome,
    USERPROFILE: launcherUserProfile,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    OPENCODE_CONFIG_DIR: path.join(home, ".config", "opencode"),
    OPENCODE_E2E_CONFIG: JSON.stringify(config, null, 2),
    OPENCODE_PASSWORD: "shared-memory-real-cli-e2e-password",
    E2E_MOCK_OPENAI_API_KEY: "local-only-not-a-secret",
    NO_COLOR: "1"
  }
}

async function waitForServer(server) {
  const deadline = Date.now() + 45000
  let lastError = "server did not respond"
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) {
      throw new Error("OpenCode server " + server.name + " exited early.\n" + serverLogs(server))
    }
    try {
      const response = await fetch(server.url + "/api/session", { signal: AbortSignal.timeout(2000) })
      if (response.status < 500) return
      lastError = "HTTP " + response.status
    } catch (error) {
      lastError = error.message
    }
    await sleep(250)
  }
  throw new Error("Timed out waiting for OpenCode server " + server.name + ": " + lastError + "\n" + serverLogs(server))
}

async function runOpenCode(server, cwd, prompt) {
  const result = await runCommand(opencode, [
    "--print-logs", "--log-level", "debug",
    "run",
    "--server", server.url,
    "--model", "e2e/mock",
    "--auto",
    prompt
  ], {
    cwd,
    env: server.env,
    timeoutMs: 90000
  })
  if (result.code !== 0) {
    throw new Error("OpenCode run failed for " + server.name + " (exit " + result.code + ").\nSTDOUT:\n" +
      result.stdout + "\nSTDERR:\n" + result.stderr + "\nSERVER:\n" + serverLogs(server))
  }
  return result
}

function expectOutput(result, expected, diagnostics = "") {
  assert.ok((result.stdout + "\n" + result.stderr).includes(expected),
    "OpenCode did not print " + expected + ".\nSTDOUT:\n" + result.stdout +
    "\nSTDERR:\n" + result.stderr + "\nSERVER DIAGNOSTICS:\n" + diagnostics)
}

async function startMockOpenAIProvider(expected = {}) {
  const observations = { requests: [], completed: [] }
  let callNumber = 0

  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || !/\/chat\/completions$/.test(req.url || "")) {
      res.writeHead(404).end("not found")
      return
    }

    try {
      const body = await readJson(req)
      const messages = Array.isArray(body.messages) ? body.messages : []
      const prompt = [...messages].reverse().find((item) => item.role === "user")
      const userText = flattenContent(prompt?.content)
      const marker = parseMarker(userText)
      const toolNames = (body.tools || []).map(toolName).filter(Boolean)
      const systemText = messages
        .filter((item) => item.role === "system" || item.role === "developer")
        .map((item) => flattenContent(item.content))
        .join("\n")
      const toolMessages = messages
        .filter((item) => item.role === "tool" || item.role === "function")
      const requestInfo = {
        marker,
        userText,
        toolNames,
        systemText,
        toolOutput: toolMessages.map((item) => flattenContent(item.content)).join("\n")
      }
      observations.requests.push(requestInfo)

      const fullRequestText = messages.map((item) => flattenContent(item.content)).join("\\n")
      if (fullRequestText.includes("You are a conservative project-memory extraction component.")) {
        observations.completed.push({ kind: "MEMORY_EXTRACTION", prompt: userText })
        const extraction = {
          summary: "",
          decisions: [],
          constraints: [{
            title: "Importer cross-project contract",
            detail: "Importer batch size is 37. The checkpoint file is amber-orbit.checkpoint. Source input files are read-only and checkpoint writes use atomic replacement.",
            subjectKey: "importer-cross-project-contract",
            sourceRefs: ["m1"],
            tags: ["importer", "cross-project-e2e"]
          }],
          discoveries: [],
          unresolved: [],
          rejectedApproaches: []
        }
        sendCompletion(res, body, JSON.stringify(extraction))
        return
      }

      if (marker?.kind === "CAPTURE_SOURCE") {
        observations.completed.push({ kind: marker.kind })
        sendCompletion(res, body, "CAPTURE_RUN_COMPLETED")
        return
      }

      if (marker?.kind === "VERIFY_CROSS_PROJECT") {
        const ok = systemText.includes("source_project=" + expected.sourceProjectName) &&
          systemText.includes("project_key=" + expected.sourceProjectKey) &&
          systemText.includes("id=" + expected.sourceRecordId) &&
          systemText.includes("type=constraint") && systemText.includes("status=observed") &&
          systemText.includes("batch size is 37") && systemText.includes("amber-orbit.checkpoint") &&
          systemText.includes("source=cross-project")
        observations.completed.push({ kind: marker.kind, context: systemText, ok })
        sendCompletion(res, body, ok ? "CROSS_PROJECT_CONTEXT_OK" : "CROSS_PROJECT_CONTEXT_MISSING")
        return
      }

      if (!marker) {
        sendCompletion(res, body, "UNRECOGNIZED_E2E_PROMPT")
        return
      }

      if (marker.kind === "VERIFY_CONTEXT") {
        const ok = systemText.includes(APPROVED_DECISION)
        observations.completed.push({ kind: marker.kind, context: systemText, ok })
        sendCompletion(res, body, ok ? "CONTEXT_OK" : "CONTEXT_MISSING")
        return
      }

      if (toolMessages.length > 0) {
        const output = requestInfo.toolOutput
        let result = "TOOL_RESULT_NOT_RECOGNIZED"
        if (marker.kind === "READ") {
          const ok = output.includes(marker.conflictId) &&
            /"version"\s*:\s*1/.test(output) && /"status"\s*:\s*"open"/.test(output)
          result = ok ? "READ_OK" : "READ_FAILED"
        } else if (marker.kind === "APPROVE") {
          result = output.includes("Conflict resolved: proposal_approved") ? "APPROVE_OK" : "APPROVE_FAILED"
        } else if (marker.kind === "REPLAY") {
          result = output.includes("Idempotent replay; no changes were written") ? "REPLAY_OK" : "REPLAY_FAILED"
        } else if (marker.kind === "STALE") {
          result = /no mutation was performed/i.test(output) &&
            output.includes("proposal_approved") && output.includes("superseded") && output.includes("accepted")
            ? "STALE_REJECTED" : "STALE_NOT_REJECTED"
        }
        observations.completed.push({ kind: marker.kind, toolOutput: output, result })
        sendCompletion(res, body, result)
        return
      }

      const selectedTool = marker.kind === "READ"
        ? toolNames.find((name) => /(^|[_.])conflicts$/.test(name))
        : toolNames.find((name) => /resolve_conflict$/.test(name))

      if (!selectedTool) {
        observations.completed.push({ kind: marker.kind, missingTool: true, toolNames })
        sendCompletion(res, body, "MISSING_PLUGIN_TOOL:" + marker.kind)
        return
      }

      let args
      if (marker.kind === "READ") {
        args = { id: marker.conflictId }
      } else {
        const action = marker.kind === "STALE" ? "kept_existing" : "proposal_approved"
        const evidence = marker.kind === "APPROVE" ? APPROVAL_EVIDENCE
          : marker.kind === "REPLAY" ? REPLAY_EVIDENCE : STALE_EVIDENCE
        args = {
          conflictId: marker.conflictId,
          expectedVersion: marker.version,
          action,
          evidence
        }
      }

      callNumber++
      observations.completed.push({ kind: marker.kind, invokedTool: selectedTool, args })
      sendToolCall(res, body, selectedTool, args, "call_" + callNumber)
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: error.message || String(error) } }))
    }
  })

  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  const url = "http://127.0.0.1:" + address.port + "/v1"
  return {
    url,
    requests: observations.requests,
    completed: observations.completed,
    async close() {
      if (!server.listening) return
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

function parseMarker(text) {
  if (String(text || "").trim() === "SQLite") return { kind: "VERIFY_CONTEXT", conflictId: "SQLite", version: null }
  if (String(text || "").includes("SM_E2E:CAPTURE_SOURCE")) return { kind: "CAPTURE_SOURCE", conflictId: "", version: null }
  if (String(text || "").includes("SM_E2E:VERIFY_CROSS_PROJECT")) return { kind: "VERIFY_CROSS_PROJECT", conflictId: "", version: null }
  const match = String(text || "").match(/SM_E2E:(READ|APPROVE|REPLAY|STALE|VERIFY_CONTEXT):([a-z0-9._-]+)(?::(\d+))?/i)
  if (!match) return null
  return {
    kind: match[1].toUpperCase(),
    conflictId: match[2],
    version: match[3] ? Number(match[3]) : null
  }
}

function toolName(tool) {
  return tool?.function?.name || tool?.name || ""
}

function flattenContent(value) {
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map(flattenContent).join("\n")
  if (value && typeof value === "object") {
    if (typeof value.text === "string") return value.text
    return JSON.stringify(value)
  }
  return String(value ?? "")
}

function sendToolCall(res, request, name, args, callId) {
  const toolCalls = [{
    index: 0,
    id: callId,
    type: "function",
    function: { name, arguments: JSON.stringify(args) }
  }]
  if (request.stream === false) {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({
      id: "chatcmpl-e2e",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: "mock-model",
      choices: [{ index: 0, message: { role: "assistant", tool_calls: toolCalls }, finish_reason: "tool_calls" }]
    }))
    return
  }
  writeSse(res, request, { role: "assistant", tool_calls: toolCalls }, null)
  writeSse(res, request, {}, "tool_calls")
  res.write("data: [DONE]\n\n")
  res.end()
}

function sendCompletion(res, request, content) {
  if (request.stream === false) {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({
      id: "chatcmpl-e2e",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: "mock-model",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }]
    }))
    return
  }
  writeSse(res, request, { role: "assistant", content }, null)
  writeSse(res, request, {}, "stop")
  res.write("data: [DONE]\n\n")
  res.end()
}

function writeSse(res, request, delta, finishReason) {
  if (!res.headersSent) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive"
    })
  }
  res.write("data: " + JSON.stringify({
    id: "chatcmpl-e2e",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: request.model || "mock-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }]
  }) + "\n\n")
}

async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString("utf8")
  return raw ? JSON.parse(raw) : {}
}

async function git(cwd, args) {
  await runCommand("git", args, { cwd, timeoutMs: 30000 })
}

async function freePort() {
  const server = net.createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function runCommand(command, args, { cwd, env = process.env, timeoutMs = 30000 } = {}) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  let stdout = "", stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-60000) })
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-60000) })

  const exit = new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (code, signal) => resolve({ code, signal }))
  })
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs)
  try {
    const result = await exit
    if (result.code !== 0) {
      throw new Error(command + " " + args.join(" ") + " exited " + result.code +
        (result.signal ? " (" + result.signal + ")" : "") + "\nSTDOUT:\n" + stdout + "\nSTDERR:\n" + stderr)
    }
    return { ...result, stdout, stderr }
  } finally {
    clearTimeout(timer)
  }
}

async function stopServer(server) {
  if (!server || server.stopped) return
  server.stopped = true
  if (server.child.exitCode !== null || server.child.signalCode !== null) return
  server.child.kill("SIGTERM")
  const exited = new Promise((resolve) => server.child.once("close", resolve))
  const timeout = setTimeout(() => server.child.kill("SIGKILL"), 8000)
  try { await Promise.race([exited, sleep(9000)]) }
  finally { clearTimeout(timeout) }
}

function serverLogs(server) {
  return "stdout:\n" + server.stdout + "\nstderr:\n" + server.stderr
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
