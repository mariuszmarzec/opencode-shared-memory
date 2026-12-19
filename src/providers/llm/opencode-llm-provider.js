import { MemoryLLMProvider } from "./llm-provider.js"

export class OpenCodeLLMProvider extends MemoryLLMProvider {
  constructor(ctx, options) {
    super()
    this.ctx = ctx
    this.options = options
  }

  async generate(prompt, options = {}) {
    const { providerID, modelID, maxOutputTokens, timeoutMs } = this.options
    if (!providerID || !modelID) {
      throw new Error("Memory LLM is not configured. Set llm.providerID and llm.modelID in the plugin options.")
    }

    const generate = this.ctx.experimental?.generate?.text || this.ctx.generate?.text
    if (typeof generate !== "function") {
      throw new Error("This OpenCode build does not expose experimental.generate.text or generate.text")
    }

    let timeout
    try {
      const result = await Promise.race([
        generate.call(this.ctx.experimental?.generate ? this.ctx.experimental.generate : this.ctx.generate, {
          model: { providerID, id: modelID },
          prompt,
          options: { maxTokens: maxOutputTokens, temperature: 0.1 }
        }),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error(`Memory LLM timed out after ${timeoutMs}ms`)), timeoutMs)
        })
      ])
      return result?.text ?? ""
    } finally {
      clearTimeout(timeout)
    }
  }
}
