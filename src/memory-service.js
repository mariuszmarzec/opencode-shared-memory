  async cleanupExpired(now = new Date()) {
    const files = [...await this.storage.list("projects"), ...await this.storage.list("global")]
    const removed = []
    const changedProjects = new Map()
    const rescheduled = []

    for (const file of files) {
      if (!file.endsWith(".md") || file.endsWith("/INDEX.md")) continue
      const content = await this.storage.read(file)
      const previous = content ? parseRecord(content, file) : null
      if (!previous) continue
      const createdAt = previous.createdAt || now
      const expiresAt = temporaryExpiry(previous.type, createdAt, this.options.retention, previous.status)

      if (expiresAt && expiresAt.getTime() <= now.getTime()) {
        await this.storage.remove(file)
        removed.push(previous.id)
        if (previous.projectKey !== "global") changedProjects.set(previous.projectKey, previous.project)
        continue
      }

      const canonical = createRecord({
        id: previous.id, type: previous.type, project: previous.project,
        projectKey: previous.projectKey, title: previous.title, status: previous.status,
        visibility: previous.visibility, body: previous.body, tags: previous.tags,
        subjectKey: previous.subjectKey, supersedes: previous.supersedes,
        supersededBy: previous.supersededBy, approvalEvidence: previous.approvalEvidence,
        createdAt, expiresAt
      })
      const next = serializeRecord(canonical)
      if (next !== content) {
        await this.storage.write(file, next)
        rescheduled.push(file)
        if (previous.projectKey !== "global") changedProjects.set(previous.projectKey, previous.project)
      }
    }

    try {
      if (removed.length) await this.searchProvider.remove?.(removed)
    } catch (error) {
      this.logger("warn", "Expired records removed from Markdown but not secondary index", { message: error.message, count: removed.length })
    }
    for (const [key, name] of changedProjects) {
      try { await this.rebuildProjectIndex(key, name) }
      catch (error) { this.logger("warn", "Project index rebuild failed", { message: error.message, project: key }) }
    }
    try { await this.rebuildGlobalIndex() }
    catch (error) { this.logger("warn", "Global index rebuild failed", { message: error.message }) }
    return { removed, rescheduled }
  }