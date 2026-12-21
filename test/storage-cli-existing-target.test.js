
test("storage CLI verifies an already-migrated target before activating it", { timeout: 30000 }, async (t) => {
  const fx = await fixture(t)
  const options = await configOptions(fx.configPath)
  const sqlitePath = path.join(fx.root, "already-migrated.sqlite")
  options.plugins[0].options.storage.sqlitePath = sqlitePath
  await fs.writeFile(fx.configPath, JSON.stringify(options, null, 2))

  const target = new SqliteMemoryStore(sqlitePath)
  await target.initialize()
  await target.insertRecord(fx.record)
  await target.close()

  const configArg = ["--config", fx.configPath]
  const preview = ioCapture()
  await invoke(["storage", "switch", "--to", "sqlite", "--dry-run", ...configArg], preview.io)
  const plan = JSON.parse(preview.logs[0]).plan
  assert.equal(plan.targetAlreadyMigrated, true)
  assert.equal(plan.canApply, true)

  const apply = ioCapture()
  await invoke(["storage", "switch", "--to", "sqlite", "--apply", ...configArg], apply.io)
  assert.ok(apply.logs.some((line) => line.includes("Target search verification:")))
  const finalOptions = await configOptions(fx.configPath)
  assert.equal(finalOptions.plugins[0].options.storage.provider, "sqlite")
  assert.equal(finalOptions.plugins[0].options.storage.sqlitePath, sqlitePath)
  const active = new SqliteMemoryStore(sqlitePath, { readonly: true })
  await active.initialize()
  assert.ok(await active.getRecord(fx.record.id, { includeExpired: true }))
  await active.close()
})
