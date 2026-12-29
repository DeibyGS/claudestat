import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'

process.env.CLAUDESTAT_DB_PATH ??= ':memory:'
process.env.CLAUDESTAT_DATA_DIR ??= os.tmpdir()

import { applyHooks, removeHooks, allHooksInstalled, hookCommand, getHookScript, deployHookScript, refreshDeployedHookScript } from '../src/hooks-config'

// The whole install, with settings.json and its backup on disk, runs in setup-e2e.test.ts

describe('Claude Code hooks', () => {
  test('adds the four hooks once', () => {
    const settings: any = {}
    assert.equal(applyHooks(settings).added.length, 4)
    assert.ok(allHooksInstalled(settings))
    assert.deepEqual(applyHooks(settings), { added: [], updated: [] })
  })

  test('rewrites an outdated command in place', () => {
    const settings: any = { hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'node "/old/home/.claudestat/hooks/event.js" PreToolUse' }] }] } }
    assert.deepEqual(applyHooks(settings).updated, ['PreToolUse'])
    assert.equal(settings.hooks.PreToolUse.length, 1)
    assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, hookCommand('PreToolUse'))
  })

  test('uninstall keeps hooks of other tools, also in a shared entry or under a claudestat path', () => {
    const foreign = { type: 'command', command: 'bash /repos/claudestat/scripts/lint.sh' }
    const settings: any = { hooks: { Stop: [{ hooks: [foreign, { type: 'command', command: hookCommand('Stop') }] }] } }
    assert.equal(removeHooks(settings), 1)
    assert.deepEqual(settings.hooks.Stop, [{ hooks: [foreign] }])
  })

  test('refreshes a stale deployed script and never deploys a missing one', () => {
    fs.rmSync(getHookScript(), { force: true })
    assert.equal(refreshDeployedHookScript(), false)
    assert.ok(!fs.existsSync(getHookScript()))
    deployHookScript()
    fs.writeFileSync(getHookScript(), '// old version')
    assert.equal(refreshDeployedHookScript(), true)
    assert.notEqual(fs.readFileSync(getHookScript(), 'utf8'), '// old version')
  })
})
