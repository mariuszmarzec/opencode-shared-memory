import { hashRecord, toRecordPayload, parseConflict } from "../utils/records.js"

export async function snapshotMemoryStore(store) {
  const records = await store.listRecords({
    includeExpired: true, visibility: null, scope: "all", strict: true
  })
  const recordById = new Map()
  for (const record of records) {
    if (!record?.id) throw new Error("Encountered a memory record without an ID")
    if (recordById.has(record.id)) throw new Error("Duplicate memory record ID: " + record.id)
    recordById.set(record.id, { record, hash: hashRecord(record) })
  }
  const conflicts = await store.listConflicts({ status: null, strict: true })
  const conflictById = new Map()
  for (const conflict of conflicts) {
    const parsed = parseConflict(conflict)
    if (!parsed) throw new Error("Malformed decision conflict record")
    if (conflictById.has(parsed.id)) throw new Error("Duplicate decision conflict ID: " + parsed.id)
    conflictById.set(parsed.id, { conflict: parsed, hash: hashJson(parsed) })
  }
  return { records: [...recordById.values()], conflicts: [...conflictById.values()] }
}

export function compareSnapshots(source, destination) {
  const differences = []
  if (source.records.length !== destination.records.length) {
    differences.push("record count differs: source " + source.records.length + ", destination " + destination.records.length)
  }
  const destinationRecords = new Map(destination.records.map((item) => [item.record.id, item]))
  for (const item of source.records) {
    const actual = destinationRecords.get(item.record.id)
    if (!actual) differences.push("missing record " + item.record.id)
    else if (actual.hash !== item.hash) differences.push("record hash mismatch for " + item.record.id)
  }
  const sourceConflicts = new Map(source.conflicts.map((item) => [item.conflict.id, item]))
  const destinationConflicts = new Map(destination.conflicts.map((item) => [item.conflict.id, item]))
  if (source.conflicts.length !== destination.conflicts.length) {
    differences.push("conflict count differs: source " + source.conflicts.length + ", destination " + destination.conflicts.length)
  }
  for (const [id, item] of sourceConflicts) {
    const actual = destinationConflicts.get(id)
    if (!actual) differences.push("missing conflict " + id)
    else if (actual.hash !== item.hash) differences.push("conflict payload mismatch for " + id)
  }
  for (const id of destinationRecords.keys()) if (!source.records.some((item) => item.record.id === id)) differences.push("unexpected destination record " + id)
  for (const id of destinationConflicts.keys()) if (!sourceConflicts.has(id)) differences.push("unexpected destination conflict " + id)
  return { ok: differences.length === 0, differences }
}

export async function migrateMemoryStore(sourceStore, targetStore, { dryRun = false, resume = false } = {}) {
  const source = await snapshotMemoryStore(sourceStore)
  const destinationBefore = await snapshotMemoryStore(targetStore)
  const sourceRecords = new Map(source.records.map((item) => [item.record.id, item]))
  const sourceConflicts = new Map(source.conflicts.map((item) => [item.conflict.id, item]))
  const destinationCompatibility = compareCompatibleSubset(sourceRecords, sourceConflicts, destinationBefore)
  const hasTargetData = destinationBefore.records.length > 0 || destinationBefore.conflicts.length > 0
  if (hasTargetData && !resume) {
    throw new Error("Migration target is not empty (" + destinationBefore.records.length + " records, " + destinationBefore.conflicts.length + " conflicts); refusing to overwrite or merge")
  }
  if (hasTargetData && !destinationCompatibility.ok) {
    throw new Error("Migration target contains divergent data: " + destinationCompatibility.differences.slice(0, 20).join("; "))
  }
  const existingRecordIds = new Set(destinationBefore.records.map((item) => item.record.id))
  const existingConflictIds = new Set(destinationBefore.conflicts.map((item) => item.conflict.id))
  const missingRecords = source.records.filter((item) => !existingRecordIds.has(item.record.id))
  const missingConflicts = source.conflicts.filter((item) => !existingConflictIds.has(item.conflict.id))
  const plan = {
    sourceRecords: source.records.length,
    sourceConflicts: source.conflicts.length,
    targetRecords: destinationBefore.records.length,
    targetConflicts: destinationBefore.conflicts.length,
    pendingRecords: missingRecords.length,
    pendingConflicts: missingConflicts.length,
    resumed: Boolean(resume && hasTargetData),
    recordIds: source.records.map((item) => item.record.id),
    conflictIds: source.conflicts.map((item) => item.conflict.id)
  }
  if (dryRun) return { applied: false, verified: null, plan }
  if (missingRecords.length || missingConflicts.length) {
    await targetStore.applyChanges({
      upsertRecords: missingRecords.map((item) => toRecordPayload(item.record)),
      upsertConflicts: missingConflicts.map((item) => item.conflict)
    })
  }
  if (typeof targetStore.rebuildFtsIndex === "function") targetStore.rebuildFtsIndex()
  const destination = await snapshotMemoryStore(targetStore)
  const verification = compareSnapshots(source, destination)
  if (!verification.ok) {
    const detail = verification.differences.slice(0, 20).join("; ")
    throw new Error("Migration verification failed: " + detail)
  }
  const health = await targetStore.healthCheck()
  if (!health.ok) throw new Error("Migration target health check failed")
  return { applied: Boolean(missingRecords.length || missingConflicts.length), verified: true, alreadyApplied: !missingRecords.length && !missingConflicts.length, plan, health }
}

function compareCompatibleSubset(sourceRecords, sourceConflicts, destination) {
  const differences = []
  for (const item of destination.records) {
    const expected = sourceRecords.get(item.record.id)
    if (!expected) differences.push("unexpected target record " + item.record.id)
    else if (expected.hash !== item.hash) differences.push("divergent target record " + item.record.id)
  }
  for (const item of destination.conflicts) {
    const expected = sourceConflicts.get(item.conflict.id)
    if (!expected) differences.push("unexpected target conflict " + item.conflict.id)
    else if (expected.hash !== item.hash) differences.push("divergent target conflict " + item.conflict.id)
  }
  return { ok: differences.length === 0, differences }
}

function hashJson(value) {
  return JSON.stringify(sortObject(value))
}
function sortObject(value) {
  if (Array.isArray(value)) return value.map(sortObject)
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortObject(value[key])]))
  }
  return value
}
