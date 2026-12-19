/** LLM provider contract. Keep extraction independent from OpenCode's SDK. */
export class MemoryLLMProvider {
  async generate(_prompt, _options = {}) {
    throw new Error("MemoryLLMProvider.generate() not implemented")
  }
}
