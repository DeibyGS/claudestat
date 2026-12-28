import { test } from 'node:test'
import assert from 'node:assert/strict'
import { heavyContextSessions } from '../dashboard/src/lib/heavyContext'
import type { LiveSessionRow } from '../dashboard/src/types'

const row = (over: Partial<LiveSessionRow>): LiveSessionRow => ({
  source: 'claude-code', sessionId: 's1', parentId: null, project: '/p/app', branch: null,
  model: 'unknown-model', state: 'working', cost_usd: 0, last_seen_ms: 1_800_000_000_000,
  input_tokens: 0, output_tokens: 0, cache_read: 0, cache_creation: 0, ...over,
})
const ids = (rows: LiveSessionRow[]) => heavyContextSessions(rows).map(h => h.sessionId)

test('heavy context warns from 80% of the model window, not from a token count', () => {
  assert.deepEqual(ids([row({ context_used: 159_999, context_window: 200_000 })]), [])
  assert.deepEqual(ids([row({ context_used: 160_000, context_window: 200_000 })]), ['s1'])
  // 600K of a 1M window is healthy, however many tokens the block consumed
  assert.deepEqual(ids([row({ context_used: 600_000, context_window: 1_000_000, input_tokens: 900_000 })]), [])
})

test('heavy context reports the fullest session of each source', () => {
  const heavy = heavyContextSessions([
    row({ sessionId: 'cc-a', context_used: 170_000, context_window: 200_000 }),
    row({ sessionId: 'cc-b', context_used: 190_000, context_window: 200_000 }),
    row({ sessionId: 'oc', source: 'opencode', context_used: 90_000, context_window: 100_000 }),
  ])
  assert.deepEqual(heavy.map(h => [h.sessionId, h.pct]), [['cc-b', 95], ['oc', 90]])
})

test('heavy context skips sub-agents and unknown windows', () => {
  const full = { context_used: 95_000, context_window: 100_000 }
  assert.deepEqual(ids([
    row({ ...full, sessionId: 'agent-a1', parentId: 'parent' }),
    row({ context_used: 95_000 }),
  ]), [])
})

test('heavy context includes OpenCode sessions without stored events (last_seen_ms 0)', () => {
  assert.deepEqual(ids([row({ source: 'opencode', last_seen_ms: 0, context_used: 95_000, context_window: 100_000 })]), ['s1'])
})

test('heavy context includes a top-level session the cwd heuristic linked to another one', () => {
  assert.deepEqual(ids([row({ parentId: 'earlier-session', context_used: 95_000, context_window: 100_000 })]), ['s1'])
})
