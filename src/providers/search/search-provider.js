/**
 * SearchProvider contract. Markdown is canonical storage; implementations are
 * rebuildable indexes. The default methods keep file search zero-infrastructure.
 */
export class SearchProvider {
  async initialize(_storage) { /* optional: rebuild a secondary index from canonical Markdown */ }
  async search(_input) { throw new Error("SearchProvider.search() not implemented") }
  async index(_records) { /* optional for pull-based search backends */ }
  async remove(_ids) { /* optional */ }
}

/**
 * Future V2 adapter contracts (intentionally not implemented in the MVP):
 *
 * VectorSearchProvider.search({ query, projectKey, scope, limit })
 * VectorSearchProvider.initialize(storage) -> rebuild from canonical Markdown
 * VectorSearchProvider.index(records) -> upsert metadata + embedding vectors
 * VectorSearchProvider.remove(ids) -> remove expired record IDs from the index
 * EmbeddingProvider from ./embedding-provider.js: embed(texts) -> number[][]
 *
 * Markdown remains the source of truth; a vector index is a rebuildable cache.
 */
