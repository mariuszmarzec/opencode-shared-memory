import { SearchProvider } from "./search-provider.js"

export class Fts5SearchProvider extends SearchProvider {
  constructor(store) { super(); this.store = store }
  async initialize() {
    const result = await this.store.healthCheck()
    if (!result.ok || !result.fts5) throw new Error("SQLite FTS5 health check failed")
  }
  async search(input) { return this.store.searchRecords(input) }
  async index() { /* SQLite triggers maintain FTS5 in the same transaction as records. */ }
  async remove() { /* SQLite delete triggers remove FTS5 rows transactionally. */ }
}
