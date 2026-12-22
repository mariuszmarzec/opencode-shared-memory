import fs from "node:fs/promises"
import path from "node:path"
import { MemoryStore } from "./memory-store.js"
import { parseRecord, serializeRecord, toRecordPayload, hashRecord, parseConflict } from "../../utils/records.js"

const SCHEMA_VERSION = 1

export class SqliteMemoryStore extends MemoryStore {
  constructor(databasePath, { busyTimeout = 5000, readonly = false } = {}) {
    super()
    if (!databasePath) throw new TypeError("sqlitePath is required")
    this.databasePath = path.resolve(databasePath)
    this.busyTimeout = Math.max(100, Number(busyTimeout) || 5000)
    this.readonly = Boolean(readonly)
    this.provider = "sqlite"
    this.db = null
    this.isOpen = false
    this.runtime = "node"
  }
  async initialize() {
    // OpenCode's server runs plugins in Bun, where better-sqlite3's Node-API
    // native addon cannot be loaded. Use Bun's built-in SQLite driver there,
    // while retaining better-sqlite3 for Node-based CLI and test consumers.
    const isBunRuntime = typeof Bun !== "undefined"
    const Database = isBunRuntime
      ? (await import("bun:sqlite")).Database
      : (await import("better-sqlite3")).default
    this.runtime = isBunRuntime ? "bun" : "node"

    if (this.readonly) {
      this.db = new Database(this.databasePath, this.runtime === "bun"
        ? { readonly: true, create: false, strict: true }
        : { readonly: true, fileMustExist: true, timeout: this.busyTimeout })
      this.isOpen = true
      this.setPragma("busy_timeout = " + this.busyTimeout)
      const requiredTables = ["schema_migrations", "records", "records_fts", "conflicts"]
      const tables = new Set(this.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all().map((row) => row.name))
      for (const table of requiredTables) if (!tables.has(table)) throw new Error("SQLite memory database is missing required table: " + table)
      return this.verifyFts5()
    }
    await fs.mkdir(path.dirname(this.databasePath), { recursive: true })
    this.db = new Database(this.databasePath, this.runtime === "bun"
      ? { create: true, strict: true }
      : { timeout: this.busyTimeout })
    this.isOpen = true
    this.setPragma("foreign_keys = ON")
    this.setPragma("busy_timeout = " + this.busyTimeout)
    await this.withBusyRetry(() => this.setPragma("journal_mode = WAL"))
    this.setPragma("synchronous = FULL")
    await this.withBusyRetry(() => this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS records (
        rowid INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        project_key TEXT NOT NULL,
        project_name TEXT NOT NULL,
        scope TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        visibility TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        tags_text TEXT NOT NULL,
        subject_key TEXT,
        metadata_json TEXT NOT NULL,
        record_json TEXT NOT NULL,
        record_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT,
        schema_version INTEGER NOT NULL,
        record_version INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS records_project_scope_idx ON records(project_key, scope);
      CREATE INDEX IF NOT EXISTS records_status_idx ON records(status);
      CREATE INDEX IF NOT EXISTS records_type_idx ON records(type);
      CREATE INDEX IF NOT EXISTS records_expiry_idx ON records(expires_at);
      CREATE INDEX IF NOT EXISTS records_visibility_idx ON records(visibility);
      CREATE TABLE IF NOT EXISTS conflicts (
        id TEXT PRIMARY KEY,
        project_key TEXT NOT NULL,
        status TEXT NOT NULL,
        accepted_decision_id TEXT NOT NULL,
        proposed_decision_id TEXT NOT NULL,
        subject_key TEXT,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS conflicts_project_status_idx ON conflicts(project_key, status);
      CREATE INDEX IF NOT EXISTS conflicts_accepted_idx ON conflicts(accepted_decision_id);
      CREATE INDEX IF NOT EXISTS conflicts_proposed_idx ON conflicts(proposed_decision_id);
    `))
    await this.withBusyRetry(() => this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(
        title, body, tags_text, subject_key,
        content='records', content_rowid='rowid'
      );
      CREATE TRIGGER IF NOT EXISTS records_ai AFTER INSERT ON records BEGIN
        INSERT INTO records_fts(rowid, title, body, tags_text, subject_key)
        VALUES (new.rowid, new.title, new.body, new.tags_text, coalesce(new.subject_key, ''));
      END;
      CREATE TRIGGER IF NOT EXISTS records_ad AFTER DELETE ON records BEGIN
        INSERT INTO records_fts(records_fts, rowid, title, body, tags_text, subject_key)
        VALUES ('delete', old.rowid, old.title, old.body, old.tags_text, coalesce(old.subject_key, ''));
      END;
      CREATE TRIGGER IF NOT EXISTS records_au AFTER UPDATE ON records BEGIN
        INSERT INTO records_fts(records_fts, rowid, title, body, tags_text, subject_key)
        VALUES ('delete', old.rowid, old.title, old.body, old.tags_text, coalesce(old.subject_key, ''));
        INSERT INTO records_fts(rowid, title, body, tags_text, subject_key)
        VALUES (new.rowid, new.title, new.body, new.tags_text, coalesce(new.subject_key, ''));
      END;
    `))
    const version = this.db.prepare("SELECT coalesce(max(version), 0) AS version FROM schema_migrations").get().version
    if (version > SCHEMA_VERSION) throw new Error("SQLite memory schema is newer than this plugin supports")
    if (version < SCHEMA_VERSION) {
      await this.withBusyRetry(() => this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(SCHEMA_VERSION, new Date().toISOString()))
    }
    const appliedVersion = this.db.prepare("SELECT coalesce(max(version), 0) AS version FROM schema_migrations").get().version
    if (appliedVersion < SCHEMA_VERSION) throw new Error("SQLite memory schema migration did not complete")
    return this.verifyFts5()
  }
  async withBusyRetry(operation) {
    const deadline = Date.now() + this.busyTimeout
    let delay = 10
    while (true) {
      try { return operation() }
      catch (error) {
        if (!["SQLITE_BUSY", "SQLITE_LOCKED"].includes(error?.code)) throw error
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          throw new Error("SQLite remained busy while initializing the memory store after " + this.busyTimeout + "ms. Close competing OpenCode processes or increase storage.busyTimeout. " + error.message, { cause: error })
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)))
        delay = Math.min(delay * 2, 100)
      }
    }
  }
  setPragma(value) {
    if (this.runtime === "bun") this.db.run("PRAGMA " + value)
    else this.db.pragma(value)
  }
  async verifyFts5() {
    const sqliteVersion = this.db.prepare("SELECT sqlite_version() AS version").get().version
    try {
      this.db.exec("CREATE VIRTUAL TABLE temp.shared_memory_fts5_probe USING fts5(value)")
      this.db.exec("INSERT INTO temp.shared_memory_fts5_probe(value) VALUES ('fts5 available')")
      const probe = this.db.prepare("SELECT value FROM temp.shared_memory_fts5_probe WHERE shared_memory_fts5_probe MATCH 'available'").get()
      this.db.exec("DROP TABLE temp.shared_memory_fts5_probe")
      if (!probe) throw new Error("FTS5 probe returned no rows")
    } catch (error) {
      throw new Error("SQLite FTS5 is unavailable in this runtime. Check the active SQLite driver build. " + error.message)
    }
    if (!this.readonly) this.rebuildFtsIndex()
    return this.healthCheck({ sqliteVersion })
  }
  async close() {
    if (this.db && this.isOpen) this.db.close()
    this.db = null
    this.isOpen = false
  }
  ensureOpen() { if (!this.db || !this.isOpen) throw new Error("SQLite memory store is not open") }
  mapRow(row) {
    if (!row) return null
    const payload = JSON.parse(row.record_json)
    const record = parseRecord(serializeRecord(payload))
    return { ...record, path: null, content: serializeRecord(payload) }
  }
  async getRecord(id, { projectKey = null, includeExpired = true } = {}) {
    this.ensureOpen()
    const row = this.db.prepare("SELECT * FROM records WHERE id = ?").get(id)
    const record = this.mapRow(row)
    if (!record || (projectKey && record.projectKey !== "global" && record.projectKey !== projectKey)) return null
    if (!includeExpired && record.expiresAt && record.expiresAt <= new Date()) return null
    return record
  }
  async listRecords({ projectKey = null, scope = "all", includeExpired = false, visibility = null, type = null, status = null } = {}) {
    this.ensureOpen()
    const where = [], params = []
    if (scope === "global") where.push("project_key = 'global'")
    else if (projectKey) { where.push("(project_key = ? OR project_key = 'global')"); params.push(projectKey) }
    if (!includeExpired) where.push("(expires_at IS NULL OR expires_at > ?)")
    if (!includeExpired) params.push(new Date().toISOString())
    if (visibility) { where.push("visibility = ?"); params.push(visibility) }
    if (type) { where.push("type = ?"); params.push(type) }
    if (status) { where.push("status = ?"); params.push(status) }
    const sql = "SELECT * FROM records" + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY project_key, created_at, id"
    return this.db.prepare(sql).all(...params).map((row) => this.mapRow(row))
  }
  upsertRecordSync(record) {
    const payload = toRecordPayload(record)
    const existing = this.db.prepare("SELECT record_json FROM records WHERE id = ?").get(payload.id)
    if (existing) {
      const previous = JSON.parse(existing.record_json)
      payload.created_at = previous.created_at
      payload.updated_at = new Date().toISOString()
    }
    const record_json = serializeRecord(payload)
    const values = [
      payload.id, payload.project_key, payload.project, payload.scope, payload.type, payload.status,
      payload.title, payload.body, payload.visibility, JSON.stringify(payload.tags), payload.tags.join(" "),
      payload.subject_key || null, JSON.stringify(payload.metadata || {}), JSON.stringify(payload),
      hashRecord(payload), payload.created_at, payload.updated_at, payload.expires_at,
      payload.schema_version, payload.record_version
    ]
    this.db.prepare(`
      INSERT INTO records(id, project_key, project_name, scope, type, status, title, body, visibility,
        tags_json, tags_text, subject_key, metadata_json, record_json, record_hash, created_at, updated_at,
        expires_at, schema_version, record_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_key=excluded.project_key, project_name=excluded.project_name, scope=excluded.scope,
        type=excluded.type, status=excluded.status, title=excluded.title, body=excluded.body,
        visibility=excluded.visibility, tags_json=excluded.tags_json, tags_text=excluded.tags_text,
        subject_key=excluded.subject_key, metadata_json=excluded.metadata_json, record_json=excluded.record_json,
        record_hash=excluded.record_hash, updated_at=excluded.updated_at, expires_at=excluded.expires_at,
        schema_version=excluded.schema_version, record_version=excluded.record_version
    `).run(...values)
    return { changed: true, record: parseRecord(record_json) }
  }
  async insertRecord(record) {
    this.ensureOpen()
    const id = toRecordPayload(record).id
    if (this.db.prepare("SELECT 1 FROM records WHERE id = ?").get(id)) throw new Error("Memory record already exists: " + id)
    return this.upsertRecordSync(record)
  }
  async updateRecord(record) {
    this.ensureOpen()
    const id = toRecordPayload(record).id
    if (!this.db.prepare("SELECT 1 FROM records WHERE id = ?").get(id)) throw new Error("Memory record does not exist: " + id)
    return this.upsertRecordSync(record)
  }
  async upsertRecord(record) { this.ensureOpen(); return this.upsertRecordSync(record) }
  async deleteRecord(id) { this.ensureOpen(); return this.db.prepare("DELETE FROM records WHERE id = ?").run(id).changes > 0 }
  async listExpiredRecords(now = new Date()) {
    this.ensureOpen()
    return this.db.prepare("SELECT * FROM records WHERE expires_at IS NOT NULL AND expires_at <= ? ORDER BY id").all(now.toISOString()).map((row) => this.mapRow(row))
  }
  async deleteExpiredRecords(now = new Date()) {
    this.ensureOpen()
    const ids = this.db.prepare("SELECT id FROM records WHERE expires_at IS NOT NULL AND expires_at <= ? ORDER BY id").all(now.toISOString()).map((row) => row.id)
    if (ids.length) this.db.prepare("DELETE FROM records WHERE expires_at IS NOT NULL AND expires_at <= ?").run(now.toISOString())
    return ids
  }
  async getConflict(id) {
    this.ensureOpen()
    const row = this.db.prepare("SELECT payload_json FROM conflicts WHERE id = ?").get(id)
    return row ? parseConflict(row.payload_json) : null
  }
  async listConflicts({ projectKey = null, status = "open", strict = false } = {}) {
    this.ensureOpen()
    const where = [], params = []
    if (projectKey) { where.push("(project_key = ? OR project_key = 'global')"); params.push(projectKey) }
    if (status) { where.push("status = ?"); params.push(status) }
    const sql = "SELECT payload_json FROM conflicts" + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY created_at, id"
    return this.db.prepare(sql).all(...params).map((row) => {
      const conflict = parseConflict(row.payload_json)
      if (!conflict && strict) throw new Error("Malformed decision conflict payload in SQLite")
      return conflict
    }).filter(Boolean)
  }
  upsertConflictSync(conflict) {
    const value = typeof conflict === "string" ? parseConflict(conflict) : parseConflict(conflict)
    if (!value) throw new Error("Invalid decision conflict payload")
    this.db.prepare(`
      INSERT INTO conflicts(id, project_key, status, accepted_decision_id, proposed_decision_id, subject_key, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET project_key=excluded.project_key, status=excluded.status,
        accepted_decision_id=excluded.accepted_decision_id, proposed_decision_id=excluded.proposed_decision_id,
        subject_key=excluded.subject_key, payload_json=excluded.payload_json, updated_at=excluded.updated_at
    `).run(value.id, value.project_key, value.status, value.accepted_decision_id, value.proposed_decision_id,
      value.subject_key, JSON.stringify(value), value.created_at, value.updated_at)
    return value
  }
  async upsertConflict(conflict) { this.ensureOpen(); return this.upsertConflictSync(conflict) }
  async applyChanges({ upsertRecords = [], deleteRecordIds = [], upsertConflicts = [] } = {}) {
    this.ensureOpen()
    const commit = this.db.transaction(() => {
      for (const id of deleteRecordIds) this.db.prepare("DELETE FROM records WHERE id = ?").run(id)
      for (const record of upsertRecords) this.upsertRecordSync(record)
      for (const conflict of upsertConflicts) this.upsertConflictSync(conflict)
    })
    commit()
  }
  rebuildFtsIndex() {
    this.ensureOpen()
    this.db.prepare("INSERT INTO records_fts(records_fts) VALUES ('rebuild')").run()
    this.db.prepare("INSERT INTO records_fts(records_fts, rank) VALUES ('integrity-check', 1)").run()
  }
  async searchRecords({ query, projectKey, scope = "project", limit = 8, type = null, status = null, excludeProjectKeys = [] } = {}) {
    this.ensureOpen()
    const terms = String(query || "").toLowerCase().match(/[\p{L}\p{N}_-]+/gu) || []
    if (!terms.length) return []
    const match = [...new Set(terms)].map((term) => '"' + term.replace(/"/g, '""') + '"').join(" AND ")
    const where = ["records_fts MATCH ?", "r.visibility = 'shared'", "(r.expires_at IS NULL OR r.expires_at > ?)"]
    const params = [match, new Date().toISOString()]
    if (scope === "global") where.push("r.project_key = 'global'")
    else if (scope === "project") { where.push("(r.project_key = ? OR r.project_key = 'global')"); params.push(projectKey) }
    else if (scope !== "all") throw new Error("Unsupported search scope: " + scope)
    if (excludeProjectKeys.length) { where.push("r.project_key NOT IN (" + excludeProjectKeys.map(() => "?").join(",") + ")"); params.push(...excludeProjectKeys) }
    if (type) { where.push("r.type = ?"); params.push(type) }
    if (status) { where.push("r.status = ?"); params.push(status) }
    const rows = this.db.prepare(`
      SELECT r.id, r.title, r.type, r.status, r.project_key, r.record_json,
        bm25(records_fts, 5.0, 1.0, 1.5, 2.0) AS lexical_rank,
        snippet(records_fts, 1, '', '', ' … ', 22) AS excerpt
      FROM records_fts JOIN records r ON r.rowid = records_fts.rowid
      WHERE ${where.join(" AND ")}
      ORDER BY lexical_rank ASC, CASE WHEN r.project_key = ? THEN 0 WHEN r.project_key = 'global' THEN 1 ELSE 2 END,
        CASE r.status WHEN 'accepted' THEN 0 ELSE 1 END, r.updated_at DESC, r.id ASC
      LIMIT ?
    `).all(...params, projectKey || "", Math.max(1, Math.min(50, Number(limit) || 8)))
    return rows.map((row) => {
      const record = this.mapRow({ record_json: row.record_json })
      return { id: row.id, title: row.title, type: row.type, status: row.status,
        project: record.project, projectKey: record.projectKey, scope: record.scope, visibility: record.visibility,
        createdAt: record.createdAt, updatedAt: record.updatedAt, expiresAt: record.expiresAt,
        path: "sqlite:" + row.id, score: -row.lexical_rank + (row.status === "accepted" ? 1.5 : 0),
        excerpt: row.excerpt || record.body.slice(0, 300) }
    })
  }
  async healthCheck({ sqliteVersion = null } = {}) {
    this.ensureOpen()
    const version = sqliteVersion || this.db.prepare("SELECT sqlite_version() AS version").get().version
    const recordCount = this.db.prepare("SELECT count(*) AS count FROM records").get().count
    const ftsCount = this.db.prepare("SELECT count(*) AS count FROM records_fts").get().count
    if (!this.readonly) this.db.prepare("INSERT INTO records_fts(records_fts, rank) VALUES ('integrity-check', 1)").run()
    return { ok: recordCount === ftsCount, provider: "sqlite", sqliteVersion: version, recordCount, ftsCount, fts5: true, databasePath: this.databasePath }
  }
  async backup(destinationPath) {
    this.ensureOpen()
    await fs.mkdir(path.dirname(path.resolve(destinationPath)), { recursive: true })
    const target = path.resolve(destinationPath)
    if (this.runtime === "bun") {
      await fs.writeFile(target, this.db.serialize())
    } else {
      await this.db.backup(target)
    }
    return target
  }
}
