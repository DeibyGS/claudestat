import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  linesSummary, apiShare, thinkingStats, compactionMarks, turnCostStats,
} from '../dashboard/src/lib/liveMetrics'

test('S7 lines summary gives net and the added share; unknown source stays null', () => {
  assert.deepEqual(linesSummary(30, 10), { added: 30, removed: 10, net: 20, addedPct: 75 })
  assert.equal(linesSummary(null, null), null)
  // nothing changed yet is known, not missing
  assert.deepEqual(linesSummary(0, 0), { added: 0, removed: 0, net: 0, addedPct: null })
})

test('S7 API share is the API part of API + tool time; no time → null', () => {
  assert.equal(apiShare(2000, 6000), 25)
  assert.equal(apiShare(0, 0), null)
  assert.equal(apiShare(null, 10), null)
})

test('S7 thinking share is over output tokens and its cost uses each turn\'s output price', () => {
  const stats = thinkingStats([
    // claude-opus-5-5 output = $20/M → 1000 thinking tokens = $0.02
    { model: 'claude-opus-5-5', output_tokens: 3000, thinking_tokens_est: 1000 },
    { model: 'claude-opus-5-5', output_tokens: 1000 },
  ], 1000)
  assert.equal(stats.tokens, 1000)
  assert.equal(stats.sharePct, 25)
  assert.ok(Math.abs(stats.costUsd! - 0.02) < 1e-9)
})

test('S7 edge: thinking without source or price renders unknown, never $0', () => {
  assert.deepEqual(thinkingStats([], null), { tokens: null, sharePct: null, costUsd: null })
  const unpriced = thinkingStats([{ model: 'mystery-model', output_tokens: 100, thinking_tokens_est: 50 }], 50)
  assert.equal(unpriced.costUsd, null)
  assert.equal(unpriced.sharePct, 50)
})

test('S7 compaction marks place each compaction on the start→now timeline, clamped', () => {
  const marks = compactionMarks([{ ts: 1500, pre_tokens: 9000 }, { ts: 500 }], 1000, 3000)
  assert.deepEqual(marks.map(m => m.pct), [25, 0])
  assert.deepEqual(compactionMarks([{ ts: 10 }], 100, 100), [])
})

test('S7 turn cost stats skip unpriced turns and report the max turn number (1-based)', () => {
  const stats = turnCostStats([
    { ts: 1, cost_usd: 0.1, priced: true },
    { ts: 2, cost_usd: 9, priced: false },
    { ts: 3, cost_usd: 0.5, priced: true },
    { ts: 4, cost_usd: 0.3, priced: true },
  ])
  assert.ok(stats)
  assert.equal(stats.last, 0.3)
  assert.ok(Math.abs(stats.avg - 0.3) < 1e-9)
  assert.equal(stats.max, 0.5)
  assert.equal(stats.maxTurn, 3)
  assert.equal(stats.unpriced, 1)
  assert.equal(turnCostStats([{ ts: 1, cost_usd: null, priced: false }]), null)
})
