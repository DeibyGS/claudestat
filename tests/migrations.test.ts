/**
 * migrations.test.ts — schema upgrades on real database files.
 * db.ts migrates when it is imported, so every start is its own process.
 */

import { test, describe, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'child_process'
import { DatabaseSync } from 'node:sqlite'
import fs from 'fs'
import os from 'os'
import path from 'path'

const ROOT = path.join(__dirname, '..')

describe('schema migrations', () => {
  let dir: string
  let dbPath: string
  let template: string

  /** Imports db.ts on `file`, as every claudestat process does. */
  function start(file = dbPath): Promise<{ code: number | null; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--no-warnings', '--require', 'tsx/cjs', '-e', `require('./src/db.ts')`], {
        cwd: ROOT,
        env: { ...process.env, CLAUDESTAT_DB_PATH: file, CLAUDESTAT_DATA_DIR: dir },
      })
      let stderr = ''
      child.stderr.on('data', d => { stderr += d })
      child.on('error', reject)
      child.on('close', code => resolve({ code, stderr }))
    })
  }

  function withDb<T>(fn: (db: DatabaseSync) => T, file = dbPath): T {
    const db = new DatabaseSync(file)
    try { return fn(db) } finally { db.close() }
  }

  const version = () => withDb(db => Number((db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as any).value))
  const schema = (file: string) => withDb(db => {
    const objects = db.prepare(`SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all() as any[]
    // column order depends on the upgrade path, so compare names only
    return objects.map(o => [o.type, o.name, (db.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY name`).all(o.name) as any[]).map(c => c.name)])
  }, file)

  /** What a v33 that stopped after its first column leaves behind. */
  function breakV33(stampedVersion: number) {
    withDb(db => {
      db.exec(`DROP INDEX idx_assistant_turns_ts; DROP TABLE compactions`)
      for (const c of ['files_touched', 'input_tokens', 'output_tokens', 'cache_read', 'cache_creation', 'priced',
        'lines_added', 'lines_removed', 'api_ms', 'tool_ms', 'thinking_tokens_est']) {
        db.exec(`ALTER TABLE assistant_turns DROP COLUMN ${c}`)
      }
      db.prepare(`UPDATE meta SET value = ? WHERE key = 'schema_version'`).run(String(stampedVersion))
      db.exec(`INSERT INTO sessions (id, started_at) VALUES ('s1', 1);
               INSERT INTO assistant_turns (session_id, turn_index, cost_usd) VALUES ('s1', 0, 0.5)`)
    })
  }

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudestat-migrations-'))
    template = path.join(dir, 'template.db')
    const r = await start(template)
    assert.equal(r.code, 0, r.stderr)
  })
  after(() => fs.rmSync(dir, { recursive: true, force: true }))

  let n = 0
  beforeEach(() => {
    dbPath = path.join(dir, `case-${n++}.db`)
    fs.copyFileSync(template, dbPath)
  })

  for (const stamped of [32, 34]) {
    test(`a half-applied v33 stamped as v${stamped} is completed and keeps its rows`, async () => {
      breakV33(stamped)
      const r = await start()
      assert.equal(r.code, 0, r.stderr)
      assert.deepEqual(schema(dbPath), schema(template))
      assert.equal(withDb(db => (db.prepare(`SELECT cost_usd FROM assistant_turns`).get() as any).cost_usd), 0.5)
    })
  }

  test('a failing migration changes nothing, says which one, and the next start finishes it', async () => {
    breakV33(32)
    // CREATE TABLE compactions cannot run while an index holds that name
    withDb(db => db.exec(`CREATE INDEX compactions ON sessions(cwd)`))
    withDb(db => db.exec(`DROP INDEX idx_events_tool`))
    const before = schema(dbPath)

    const failed = await start()
    assert.notEqual(failed.code, 0)
    assert.match(failed.stderr, /migration 33 failed.*not changed/i)
    assert.equal(version(), 32)
    assert.deepEqual(schema(dbPath), before)

    withDb(db => db.exec(`DROP INDEX compactions`))
    const r = await start()
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(schema(dbPath), schema(template))
  })

  test('duplicate external ids do not block the repair and no event is lost', async () => {
    withDb(db => db.exec(`
      DROP INDEX idx_events_ext;
      UPDATE meta SET value = '34' WHERE key = 'schema_version';
      INSERT INTO sessions (id, started_at) VALUES ('s1', 1);
      INSERT INTO events (session_id, type, ts, external_id) VALUES ('s1', 'Done', 1, 'x'), ('s1', 'Done', 2, 'x'), ('s1', 'Done', 3, 'y')`))
    const r = await start()
    assert.equal(r.code, 0, r.stderr)
    const ids = withDb(db => (db.prepare(`SELECT external_id FROM events ORDER BY id`).all() as any[]).map(e => e.external_id))
    assert.deepEqual(ids, ['x', null, 'y'])
    assert.deepEqual(schema(dbPath), schema(template))
  })

  test('processes starting together all start, on an old and on a new database', async () => {
    breakV33(32)
    for (const file of [dbPath, path.join(dir, 'new.db')]) {
      const results = await Promise.all(Array.from({ length: 4 }, () => start(file)))
      for (const r of results) assert.equal(r.code, 0, r.stderr)
      assert.deepEqual(schema(file), schema(template))
    }
  })

  test('a database without project_path is complete after one start', async () => {
    withDb(db => db.exec(`
      DROP VIEW billable_sessions;
      DROP INDEX idx_sessions_project;
      ALTER TABLE sessions DROP COLUMN project_path;
      UPDATE meta SET value = '34' WHERE key = 'schema_version'`))
    const r = await start()
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(schema(dbPath), schema(template))
  })

  test('a database from a newer claudestat is left as it is', async () => {
    withDb(db => db.exec(`DROP INDEX idx_events_tool; UPDATE meta SET value = '999' WHERE key = 'schema_version'`))
    const before = schema(dbPath)
    const r = await start()
    assert.equal(r.code, 0, r.stderr)
    assert.equal(version(), 999)
    assert.deepEqual(schema(dbPath), before)
  })
})
