import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'

process.env.CLAUDESTAT_DB_PATH ??= ':memory:'
process.env.CLAUDESTAT_DATA_DIR ??= os.tmpdir()

import { applyHooks, removeHooks, allHooksInstalled, hookCommand, getHookScript, deployHookScript, refreshDeployedHookScript, hookRunnersExist } from '../src/hooks-config'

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
    assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, hookCommand('PreToolUse').command)
  })

  test('recognises hooks installed under another data dir', () => {
    const settings: any = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "/tmp/claudestat-demo/hooks/event.js" Stop' }] }] } }
    assert.equal(removeHooks(settings), 1)
  })

  test('recognises our command after a user adapted it', () => {
    for (const command of ['nodejs "/home/u/.claudestat/hooks/event.js" Stop', '/usr/bin/node-22 /home/u/.claudestat/hooks/event.js Stop', 'TZ=UTC node "/home/u/.claudestat/hooks/event.js" Stop 2>/dev/null', '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\.claudestat\\hooks\\event.js" Stop']) {
      const settings: any = { hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }
      assert.equal(removeHooks(settings), 1, command)
    }
  })

  test('a binary hook is ours, is reported when the binary is gone, and npm replaces it', () => {
    const hook = { type: 'command', command: '/gone/claudestat', args: ['hook', '/home/u/.claudestat/hooks/event.js', 'Stop'] }
    const settings: any = { hooks: { Stop: [{ hooks: [hook] }] } }
    assert.equal(hookRunnersExist(settings), false)
    assert.deepEqual(applyHooks(settings).updated, ['Stop'])
    assert.deepEqual(settings.hooks.Stop, [{ hooks: [{ type: 'command', ...hookCommand('Stop') }] }])
    assert.equal(hookRunnersExist(settings), true)
  })

  test('other commands on the same file are not ours', () => {
    for (const command of ['eslint /x/claudestat/hooks/event.js', 'node /x/claudestat/hooks/event.js.bak Stop', 'node /x/claudestat/hooks/event.js --check']) {
      const settings: any = { hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }
      assert.equal(removeHooks(settings), 0, command)
    }
  })

  test('uninstall keeps hooks of other tools, also in a shared entry or under a claudestat path', () => {
    const foreign = { type: 'command', command: 'bash /repos/claudestat/scripts/lint.sh' }
    const settings: any = { hooks: { Stop: [{ hooks: [foreign, { type: 'command', ...hookCommand('Stop') }] }] } }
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
