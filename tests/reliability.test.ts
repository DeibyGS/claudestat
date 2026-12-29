import { test, describe, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import express from 'express'

process.env.CLAUDESTAT_DB_PATH ??= ':memory:'
process.env.CLAUDESTAT_DATA_DIR ??= os.tmpdir()

import { evaluateKillSwitch, updatePauseSignal, readPauseSignal, resumeFromPause } from '../src/kill-switch'
import { localOnly } from '../src/middleware/local-only'
import { makePlist, makeUnit } from '../src/service'
import { calcCost } from '../src/pricing'
import { weeklyDaysLeft } from '../src/quota-tracker'
import { readConfig, validateConfig, writeConfig } from '../src/config'
import { onCostUpdate } from '../src/routes/events'
import { getClaudestatDir, getPauseSignalFile } from '../src/paths'
import { dbOps } from '../src/db'

const HOUR = 3_600_000

describe('kill switch', () => {
  const now   = Date.now()
  const cfg   = { killSwitchEnabled: true, killSwitchThreshold: 95 }
  // `real` is the last API reading of this cycle; null when the API never answered
  const quota = (cyclePct: number, real: number | null = cyclePct) => ({ cyclePct, cycleReal: real === null ? null : { pct: real, resetAt: now + HOUR }, cycleResetAt: now + HOUR })
  const clean = () => {
    fs.rmSync(getPauseSignalFile(), { force: true })
    fs.rmSync(path.join(getClaudestatDir(), 'pause.resumed'), { force: true })
  }
  beforeEach(clean)
  after(clean)

  test('blocks on API data and expires with the cycle', () => {
    assert.equal(updatePauseSignal(cfg, quota(96), now).blocked, true)
    assert.equal(readPauseSignal()?.expiresAt, now + HOUR)
  })

  test('an estimate warns but does not block', () => {
    const state = evaluateKillSwitch(cfg, quota(100, null), now)
    assert.equal(state.blocked, false)
    assert.match(state.reason!, /estimated/)
  })

  test('losing the API keeps a real block, whatever the estimate says', () => {
    assert.equal(evaluateKillSwitch(cfg, quota(10, 96), now).blocked, true)
    assert.deepEqual(evaluateKillSwitch(cfg, quota(100, 41), now), { ...evaluateKillSwitch(cfg, quota(100, null), now), blocked: false, estimated: true })
    assert.equal(updatePauseSignal(cfg, quota(10, null), now).blocked, false)
    assert.equal(readPauseSignal(), null)
  })

  test('a real block keeps the API reset time when the current one is only a guess', () => {
    updatePauseSignal(cfg, { ...quota(10, 96), cycleResetAt: now + 4 * HOUR }, now)
    assert.equal(readPauseSignal()?.expiresAt, now + HOUR)
  })

  test('resume holds until the cycle resets', () => {
    updatePauseSignal(cfg, quota(96), now)
    assert.equal(resumeFromPause(now), true)
    assert.equal(updatePauseSignal(cfg, quota(97), now + 60_000).blocked, false)
    assert.equal(readPauseSignal(), null)
    assert.equal(updatePauseSignal(cfg, { ...quota(97), cycleReal: { pct: 97, resetAt: now + 6 * HOUR } }, now + 2 * HOUR).blocked, true)
  })

  test('resuming from an estimate also covers the real cycle', () => {
    updatePauseSignal(cfg, { cyclePct: 100, cycleReal: null, cycleResetAt: now + 60_000 }, now)
    resumeFromPause(now)
    const later = { cyclePct: 97, cycleReal: { pct: 97, resetAt: now + 4 * HOUR }, cycleResetAt: now + 4 * HOUR }
    assert.equal(evaluateKillSwitch(cfg, later, now + 3 * 60_000).blocked, false)
  })

  test('turning it off removes the signal', () => {
    updatePauseSignal(cfg, quota(96), now)
    updatePauseSignal({ ...cfg, killSwitchEnabled: false }, quota(96), now)
    assert.equal(readPauseSignal(), null)
  })
})

describe('local API guard', () => {
  const app = express()
  app.use(localOnly)
  app.all('*', (_req, res) => { res.json({ ok: true }) })
  const server = http.createServer(app)
  before((_, done) => { server.listen(0, '127.0.0.1', () => done()) })
  after((_, done) => { server.close(() => done()) })

  const status = (method: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: (server.address() as any).port, method, path: '/shutdown', headers }, res => {
      res.resume(); resolve(res.statusCode!)
    }).on('error', reject).end()
  })

  test('allows the CLI, the hooks and the dashboard', async () => {
    assert.equal(await status('POST', {}), 200)
    assert.equal(await status('POST', { host: 'localhost:7337', origin: 'http://localhost:7337', 'sec-fetch-site': 'same-origin' }), 200)
    assert.equal(await status('GET', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }), 200)
  })

  test('rejects DNS rebinding, foreign origins and cross-site subrequests', async () => {
    assert.equal(await status('GET', { host: 'evil.example:7337' }), 403)
    assert.equal(await status('POST', { origin: 'https://evil.example' }), 403)
    assert.equal(await status('POST', { origin: 'null' }), 403)
    assert.equal(await status('POST', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }), 403)
    assert.equal(await status('GET', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }), 403)
    assert.equal(await status('GET', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }), 403)
  })
})

describe('login service files', () => {
  const self = { command: '/opt/node & co/node', args: ['/opt/claudestat', 'start'] }

  test('the plist has one string per argument, escaped, and runs at login', () => {
    const plist = makePlist(self)
    const args  = plist.match(/<array>([\s\S]*?)<\/array>/)![1].match(/<string>.*?<\/string>/g)
    assert.deepEqual(args, ['<string>/opt/node &amp; co/node</string>', '<string>/opt/claudestat</string>', '<string>start</string>'])
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/)
  })

  test('the systemd unit quotes each argument', () => {
    assert.match(makeUnit(self), /^ExecStart="\/opt\/node & co\/node" "\/opt\/claudestat" "start"$/m)
  })
})

describe('cost, quota pace and retention', () => {
  test('1-hour cache writes cost 2x input, 5-minute writes 1.25x', () => {
    const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 1_000_000 }
    assert.equal(calcCost('claude-opus-5-6', usage), 5)
    assert.equal(calcCost('claude-opus-5-6', { ...usage, cache_creation: { ephemeral_1h_input_tokens: 1_000_000 } }), 8)
    assert.equal(calcCost('claude-opus-5-6', { ...usage, cache_creation: { ephemeral_5m_input_tokens: 500_000, ephemeral_1h_input_tokens: 500_000 } }), 6.5)
  })

  test('days left follows the pace of the week and stops at the reset', () => {
    const now = Date.now(), day = 24 * HOUR
    assert.equal(weeklyDaysLeft(50, now + 5 * day, now), 2)   // 50% in 2 days → 2 more
    assert.equal(weeklyDaysLeft(10, now + 5 * day, now), 5)   // slow pace → capped at the reset
    assert.equal(weeklyDaysLeft(0, now + 5 * day, now), null)
    assert.equal(weeklyDaysLeft(105, now + 5 * day, now), 0)
  })

  test('retention deletes old events and turns but keeps the session and its totals', () => {
    const id = 'retention-session', old = Date.now() - 100 * 24 * HOUR
    dbOps.upsertSession({ id, started_at: old, last_event_at: old, source: 'claude-code' })
    const kept = Date.now()
    dbOps.insertEvent({ session_id: id, type: 'Stop', ts: old })
    dbOps.insertEvent({ session_id: id, type: 'Stop', ts: kept })
    dbOps.purgeDetailBefore(Date.now() - 90 * 24 * HOUR)
    assert.deepEqual(dbOps.getSessionEvents(id).map(e => e.ts), [kept])
    assert.ok(dbOps.getSession(id))
  })

  test('a call without PostToolUse closes when its result reaches the JSONL', () => {
    const id = 'failed-call-session', ts = Date.now()
    dbOps.upsertSession({ id, started_at: ts, last_event_at: ts, source: 'claude-code' })
    dbOps.insertEvent({ session_id: id, type: 'PreToolUse', tool_name: 'Bash', ts, external_id: 'toolu_failed' })
    assert.equal(dbOps.closeFinishedCalls([{ id: 'toolu_failed', ts: ts + 50 }, { id: 'toolu_unknown', ts }]).length, 1)
    const [event] = dbOps.getSessionEvents(id)
    assert.equal(event.type, 'Done')
    assert.equal(event.duration_ms, 50)
  })

  test('re-reading a purged session keeps its loops and efficiency', () => {
    const id = 'purged-session', old = Date.now() - 100 * 24 * HOUR
    const cost = { cost_usd: 1, input_tokens: 1, output_tokens: 1, cache_read: 0, cache_creation: 0, context_used: 0, context_window: 0 } as any
    dbOps.upsertSession({ id, started_at: old, last_event_at: old, source: 'claude-code' })
    dbOps.updateSessionCost(id, cost, 45, 7)
    const original = readConfig()
    writeConfig({ ...original, retentionDays: 90 })
    try { onCostUpdate(id, cost) } finally { writeConfig(original) }
    assert.equal(dbOps.getSession(id)!.loops_detected, 7)
    assert.equal(dbOps.getSession(id)!.efficiency_score, 45)
  })

  test('a session older than the cutoff but still in use counts its new loops', () => {
    const id = 'resumed-session', now = Date.now(), old = now - 100 * 24 * HOUR
    const cost = { cost_usd: 1, input_tokens: 1, output_tokens: 1, cache_read: 0, cache_creation: 0, context_used: 0, context_window: 0 } as any
    dbOps.upsertSession({ id, started_at: old, last_event_at: now, source: 'claude-code' })
    dbOps.updateSessionCost(id, cost, 100, 0)
    for (let i = 0; i < 12; i++) dbOps.insertEvent({ session_id: id, type: 'Done', tool_name: 'Bash', tool_input: '{"command":"npm test"}', ts: now - 12_000 + i * 1000 })
    const original = readConfig()
    writeConfig({ ...original, retentionDays: 90 })
    try { onCostUpdate(id, cost) } finally { writeConfig(original) }
    assert.ok(dbOps.getSession(id)!.loops_detected! > 0)
  })

  test('retentionDays accepts whole days only', () => {
    assert.equal(validateConfig({ retentionDays: 0 }), null)
    assert.equal(validateConfig({ retentionDays: 90 }), null)
    assert.match(validateConfig({ retentionDays: -1 })!, /retentionDays/)
    assert.match(validateConfig({ retentionDays: 1.5 })!, /retentionDays/)
  })
})
