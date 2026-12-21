/**
 * SearchProvider contract. Search implementations query canonical MemoryStore
 * data or maintain a rebuildable index derived from those records.
 */
export class SearchProvider {
  async initialize(_store) { /* optional: verify or rebuild a secondary index from canonical records */ }
  async search(_input) { throw new Error("SearchProvider.search() not implemented") }
  async index(_records) { /* optional for pull-based search backends */ }
  async remove(_ids) { /* optional */ }
}

/**
 * Future V2 adapter contracts (intentionally not implemented in the MVP):
 *
 * VectorSearchProvider.search({ query, projectKey, scope, limit })
 * VectorSearchProvider.initialize(store) -> rebuild from canonical records
 * VectorSearchProvider.index(records) -> upsert metadata + embedding vectors
 * VectorSearchProvider.remove(ids) -> remove expired record IDs from the index
 * EmbeddingProvider from ./embedding-provider.js: embed(texts) -> number[][]
 *
 * Markdown and SQLite remain canonical stores; a vector index is a rebuildable cache.
 */
