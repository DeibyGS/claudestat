import { test } from 'node:test'
import assert from 'node:assert/strict'
import { groupLiveSessions, formatAgo } from '../dashboard/src/lib/liveSessions'
import type { LiveSessionRow, SessionState } from '../dashboard/src/types'

function row(sessionId: string, state: SessionState, parentId: string | null = null, last_seen_ms = 0): LiveSessionRow {
  return {
    source: 'claude-code', sessionId, parentId, project: null, branch: null, model: 'm',
    state, cost_usd: 0, last_seen_ms, input_tokens: 0, output_tokens: 0, cache_read: 0, cache_creation: 0,
  }
}

const ids = (items: { row: LiveSessionRow }[]) => items.map(i => i.row.sessionId)

test('S4 a working child pulls its idle parent into Active, keeping tree order and depth', () => {
  const { active, recent } = groupLiveSessions([
    row('parent', 'idle'),
    row('child', 'working', 'parent'),
    row('grandchild', 'idle', 'child'),
  ])
  assert.deepEqual(ids(active), ['parent', 'child', 'grandchild'])
  assert.deepEqual(active.map(i => i.depth), [0, 1, 2])
  assert.deepEqual(recent, [])
})

test('S3 the live count includes only working/waiting sessions, not idle members of an active tree', () => {
  const { liveCount } = groupLiveSessions([
    row('parent', 'idle'),
    row('child', 'working', 'parent'),
    row('done1', 'idle', 'parent'),
    row('done2', 'idle', 'parent'),
    row('other', 'waiting_for_input'),
  ])
  assert.equal(liveCount, 2)
})

test('S4 waiting_for_input counts as Active; idle trees go to Recent, most recent first', () => {
  const { active, recent } = groupLiveSessions([
    row('old', 'idle', null, 100),
    row('waiting', 'waiting_for_input'),
    row('newer', 'idle', null, 500),
  ])
  assert.deepEqual(ids(active), ['waiting'])
  assert.deepEqual(ids(recent), ['newer', 'old'])
})

test('S4 an orphan sub-agent (unknown parent) is listed as a root of its own group', () => {
  const { active, recent } = groupLiveSessions([row('orphan', 'idle', 'gone')])
  assert.deepEqual(active, [])
  assert.deepEqual(recent.map(i => [i.row.sessionId, i.depth]), [['orphan', 0]])
})

test('S4 a parentId cycle lists every member exactly once', () => {
  const { active, recent } = groupLiveSessions([
    row('a', 'idle', 'b'),
    row('b', 'working', 'a'),
  ])
  assert.deepEqual(ids(active).sort(), ['a', 'b'])
  assert.deepEqual(recent, [])
})

test('S10 formatAgo renders a compact English age', () => {
  const now = 10_000_000
  assert.equal(formatAgo(now - 20_000, now), 'just now')
  assert.equal(formatAgo(now - 5 * 60_000, now), '5m ago')
  assert.equal(formatAgo(now - 3 * 3_600_000, now), '3h ago')
  assert.equal(formatAgo(now - 2 * 86_400_000, now), '2d ago')
})
