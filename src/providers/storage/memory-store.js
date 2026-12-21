/**
 * Semantic persistence boundary for canonical memory records and decision conflicts.
 * Implementations store domain records directly; SQL adapters must not emulate files.
 */
export class MemoryStore {
  async initialize() { throw new Error("MemoryStore.initialize() not implemented") }
  async close() {}
  async recoverTransactions() {}
  async getRecord(_id, _filters = {}) { throw new Error("MemoryStore.getRecord() not implemented") }
  async listRecords(_filters = {}) { throw new Error("MemoryStore.listRecords() not implemented") }
  async insertRecord(_record) { throw new Error("MemoryStore.insertRecord() not implemented") }
  async updateRecord(_record) { throw new Error("MemoryStore.updateRecord() not implemented") }
  async upsertRecord(_record) { throw new Error("MemoryStore.upsertRecord() not implemented") }
  async deleteRecord(_id) { throw new Error("MemoryStore.deleteRecord() not implemented") }
  async listExpiredRecords(_now = new Date()) { throw new Error("MemoryStore.listExpiredRecords() not implemented") }
  async deleteExpiredRecords(_now = new Date()) { throw new Error("MemoryStore.deleteExpiredRecords() not implemented") }
  async getConflict(_id) { throw new Error("MemoryStore.getConflict() not implemented") }
  async listConflicts(_filters = {}) { throw new Error("MemoryStore.listConflicts() not implemented") }
  async upsertConflict(_conflict) { throw new Error("MemoryStore.upsertConflict() not implemented") }
  async applyChanges(_changes) { throw new Error("MemoryStore.applyChanges() not implemented") }
  async transaction(callback) {
    if (typeof callback !== "function") throw new TypeError("transaction callback is required")
    const changes = { upsertRecords: [], deleteRecordIds: [], upsertConflicts: [] }
    const tx = {
      insertRecord: (record) => { changes.upsertRecords.push(record); return record },
      updateRecord: (record) => { changes.upsertRecords.push(record); return record },
      upsertRecord: (record) => { changes.upsertRecords.push(record); return record },
      deleteRecord: (id) => { changes.deleteRecordIds.push(id); return id },
      upsertConflict: (conflict) => { changes.upsertConflicts.push(conflict); return conflict }
    }
    const result = await callback(tx)
    await this.applyChanges(changes)
    return result
  }
  async healthCheck() { throw new Error("MemoryStore.healthCheck() not implemented") }
}
