/**
 * StorageProvider is the persistence boundary. Markdown files remain the
 * canonical source of truth; future SQL/object-store adapters can implement
 * the same operations without changing extraction or retrieval.
 */
export class StorageProvider {
  async ensure() { throw new Error("StorageProvider.ensure() not implemented") }
  async ensureDirectory(_relativePath) { throw new Error("StorageProvider.ensureDirectory() not implemented") }
  async read(_relativePath) { throw new Error("StorageProvider.read() not implemented") }
  async write(_relativePath, _content) { throw new Error("StorageProvider.write() not implemented") }
  async list(_relativeDirectory) { throw new Error("StorageProvider.list() not implemented") }
  async remove(_relativePath) { throw new Error("StorageProvider.remove() not implemented") }
}
