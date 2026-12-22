import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  contextRunway, deltaPct, cacheSavingsUsd, cacheHitDeltaPts, burnRatePerHour,
} from '../dashboard/src/lib/liveKpis'

const ctx = (...used: number[]) => used.map(context_used => ({ context_used }))

test('S6 runway divides the free window by the average context growth of the last 10 turns', () => {
  // 11 turns growing 4K each: the last 10 diffs average 4K; 200K − 84K = 116K → 29 turns
  const turns = ctx(...Array.from({ length: 11 }, (_, i) => 44_000 + i * 4_000))
  assert.equal(contextRunway(turns, 200_000), 29)
})

test('S6 runway ignores the drop of a compaction when averaging growth', () => {
  // +10K, −90K (compaction), +10K, +10K → average of the growth diffs = 10K
  assert.equal(contextRunway(ctx(90_000, 100_000, 10_000, 20_000, 30_000), 100_000), 7)
})

test('S6 edge: fewer than 3 turns renders runway and deltas as unknown', () => {
  assert.equal(contextRunway(ctx(10_000, 20_000), 200_000), null)
  assert.equal(deltaPct(5, [1, 2]), null)
  assert.equal(cacheHitDeltaPts([
    { input_tokens: 10, cache_read: 90, cache_creation: 0 },
    { input_tokens: 10, cache_read: 90, cache_creation: 0 },
  ]), null)
})

test('S6 block delta compares the current value with the session average in percent', () => {
  // average of [1, 2, 3, 6] = 3 → 6 is +100%, 1.5 is −50%
  assert.equal(deltaPct(6, [1, 2, 3, 6]), 100)
  assert.equal(deltaPct(1.5, [1, 2, 3, 6]), -50)
})

test('S6 cache hit delta is the last turn hit rate minus the session hit rate, in points', () => {
  const turns = [
    { input_tokens: 50, cache_read: 50, cache_creation: 0 },   // 50%
    { input_tokens: 50, cache_read: 50, cache_creation: 0 },   // 50%
    { input_tokens: 10, cache_read: 90, cache_creation: 0 },   // 90%
  ]
  // session = 190 / 300 = 63.3% → 90 − 63.3 = 26.7 pts
  assert.equal(Math.round(cacheHitDeltaPts(turns)! * 10) / 10, 26.7)
})

test('S6 savings price each turn cache reads at (input − cache read) of its own model', () => {
  // Opus 5.5: 4 − 0.20 = 3.80 $/M · Sonnet 4.6: 3 − 0.30 = 2.70 $/M
  const saved = cacheSavingsUsd([
    { model: 'claude-opus-5-5', cache_read: 1_000_000 },
    { model: 'claude-sonnet-4-6', cache_read: 1_000_000 },
  ])
  assert.equal(Math.round(saved! * 100) / 100, 6.5)
})

test('S6 edge: an unpriced model gives unknown savings instead of $0', () => {
  assert.equal(cacheSavingsUsd([{ model: 'gpt-free', cache_read: 500_000 }]), null)
  assert.equal(cacheSavingsUsd([{ cache_read: 500_000 }]), null)
})

test('S6 burn rate is cost per hour of elapsed time, unknown under a minute', () => {
  assert.equal(burnRatePerHour(3, 0, 30 * 60_000), 6)
  assert.equal(burnRatePerHour(3, 0, 30_000), null)
})
