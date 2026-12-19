/** Future embedding boundary. The MVP never instantiates a local embedding model. */
export class EmbeddingProvider {
  async embed(_texts) {
    throw new Error("EmbeddingProvider.embed() not implemented")
  }
}
