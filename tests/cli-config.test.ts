import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'

// Runs the real CLI: the option handling lives inside the command action.
describe('claudestat config', () => {
  let home: string
  before(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-cli-config-')) })
  after(() => { fs.rmSync(home, { recursive: true, force: true }) })

  const run = (...args: string[]) => {
    const file = path.join(home, 'config.json')
    fs.rmSync(file, { force: true })
    const r = spawnSync(process.execPath, ['--no-warnings', '--require', 'tsx/cjs', path.join(__dirname, '..', 'src', 'index.ts'), 'config', ...args], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDESTAT_DATA_DIR: home },
      encoding: 'utf8',
    })
    assert.equal(r.status, 0, r.stderr)
    return { cfg: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null, stderr: r.stderr }
  }

  test('loop, alias and webhook options are saved without --log-level', () => {
    const { cfg } = run('--loop-threshold', '7', '--loop-window', '120', '--alias', '/tmp/repo=Repo', '--webhook', 'https://example.com/hook')
    assert.ok(cfg, 'config.json should have been written')
    assert.equal(cfg.loopThreshold, 7)
    assert.equal(cfg.loopWindowSecs, 120)
    assert.deepEqual(cfg.projectAliases, { '/tmp/repo': 'Repo' })
    assert.equal(cfg.webhookUrl, 'https://example.com/hook')
  })

  test('--plan accepts the plans the config file does', () => {
    assert.equal(run('--plan', 'team').cfg?.plan, 'team')
    assert.equal(run('--plan', 'enterprise').cfg?.plan, 'enterprise')
    const bad = run('--plan', 'ultra')
    assert.equal(bad.cfg, null)
    assert.match(bad.stderr, /plan must be/)
  })

  test('--webhook rejects a value the daemon could not call', () => {
    const bad = run('--webhook', 'hooks.example.com/x')
    assert.equal(bad.cfg, null)
    assert.match(bad.stderr, /webhook must be/)
  })
})
