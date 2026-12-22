import { test } from 'node:test'
import assert from 'node:assert/strict'
import { costsByBlock, mergeSessionBlockCosts, mergeInitBlockCosts } from '../dashboard/src/lib/blockCosts'

const block = (index: number, firstTs: number | undefined, endTs?: number) =>
  ({ index, tools: firstTs === undefined ? [] : [{ ts: firstTs }], endTs })
const cost = (totalUsd: number, ts: { startTs?: number; endTs?: number }) =>
  ({ inputUsd: totalUsd, outputUsd: 0, totalUsd, inputTokens: 10, outputTokens: 1, ...ts })
const usd = (m: Map<number, { totalUsd: number }>, i: number) => m.get(i)?.totalUsd

test('T5d truncated events: costs land on their own prompt, not on block #1 by position', () => {
  // Backend history has 3 prompts; the SSE init only kept the events of the last two
  const prompts = [{ index: 1, ts: 100 }, { index: 2, ts: 200 }, { index: 3, ts: 300 }]
  const blocks  = [block(1, 210, 250), block(2, 310, 350)]
  const costs   = [cost(1, { startTs: 100 }), cost(2, { startTs: 200 }), cost(3, { startTs: 300 })]
  const m = costsByBlock(blocks, costs, prompts)
  assert.equal(usd(m, 1), 2)
  assert.equal(usd(m, 2), 3)
  assert.equal(m.size, 2)   // the prompt-1 cost has no visible block → left out
})

test('T5d a dropped $0 block does not shift later costs', () => {
  const prompts = [{ index: 1, ts: 100 }, { index: 2, ts: 200 }, { index: 3, ts: 300 }]
  const blocks  = [block(1, 110, 150), block(2, 210, 250), block(3, 310, 350)]
  // Backend filtered prompt 2 out (cost 0): only prompts 1 and 3 have entries
  const m = costsByBlock(blocks, [cost(1, { startTs: 100 }), cost(3, { startTs: 300 })], prompts)
  assert.equal(usd(m, 1), 1)
  assert.equal(m.get(2), undefined)
  assert.equal(usd(m, 3), 3)
})

test('T5d OpenCode steps of one turn are summed into that turn, even after its Stop', () => {
  const prompts = [{ index: 1, ts: 100 }, { index: 2, ts: 200 }]
  const blocks  = [block(1, 110, 150), block(2, 210, 250)]
  // Final text step of turn 1 is stamped after the synthetic Stop (150) but before prompt 2
  const steps = [cost(0.5, { startTs: 120 }), cost(0.25, { startTs: 160 }), cost(1, { startTs: 220 })]
  const m = costsByBlock(blocks, steps, prompts)
  assert.equal(usd(m, 1), 0.75)
  assert.equal(usd(m, 2), 1)
})

test('T5d live CC entry anchored by endTs; tokens and cache add, context keeps the latest', () => {
  const prompts = [{ index: 1, ts: 100 }]
  const m = costsByBlock([block(1, 110)], [
    { ...cost(1, { endTs: 120 }), cacheRead: 5, context_used: 40 },
    { ...cost(2, { endTs: 130 }), cacheRead: 7, context_used: 60 },
  ], prompts)
  const b = m.get(1)!
  assert.equal(b.totalUsd, 3)
  assert.equal(b.inputTokens, 20)
  assert.equal(b.cacheRead, 12)
  assert.equal(b.context_used, 60)
})

test('T5d blocks split under one prompt: the entry goes to the block that had started', () => {
  const prompts = [{ index: 1, ts: 100 }]
  const blocks  = [block(1, 110, 150), block(2, 160, 200)]
  const m = costsByBlock(blocks, [cost(1, { startTs: 100 }), cost(2, { endTs: 170 })], prompts)
  assert.equal(usd(m, 1), 1)   // prompt ts precedes both → first block
  assert.equal(usd(m, 2), 2)
})

test('T5d edge: entries without timestamps are ignored; no prompts falls back to Stop windows', () => {
  const blocks = [block(1, 110, 150), block(2, 160, 200)]
  const m = costsByBlock(blocks, [cost(9, {}), cost(1, { endTs: 140 }), cost(2, { endTs: 170 })], [])
  assert.equal(usd(m, 1), 1)
  assert.equal(usd(m, 2), 2)
})

test('T5d review: a text-only block gets the cost of its own prompt', () => {
  const prompts = [{ index: 1, ts: 100 }, { index: 2, ts: 200 }]
  const blocks  = [block(1, 110, 150), block(2, undefined, 260)]
  const m = costsByBlock(blocks, [cost(1, { startTs: 100 }), cost(2, { startTs: 200 })], prompts)
  assert.equal(usd(m, 1), 1)
  assert.equal(usd(m, 2), 2)
  // A session whose first block is text-only still gets its cost
  const first = costsByBlock([block(1, undefined, 60)], [cost(3, { startTs: 50 })], [{ index: 1, ts: 50 }])
  assert.equal(usd(first, 1), 3)
})

test('T5d review: OpenCode chat-only turn (prompt index 0, no block) is not added to the previous block', () => {
  const prompts = [{ index: 1, ts: 100 }, { index: 0, ts: 200 }, { index: 2, ts: 300 }]
  const blocks  = [block(1, 110, 150), block(2, 310, 350)]
  const m = costsByBlock(blocks, [cost(1, { startTs: 120 }), cost(5, { startTs: 220 }), cost(2, { startTs: 320 })], prompts)
  assert.equal(usd(m, 1), 1)
  assert.equal(usd(m, 2), 2)
})

// Gap after T5d: SSE init only carries the latest CC/OC session's history, so a
// session picked later in Live fetches its own and merges it in.
test('mergeSessionBlockCosts replaces that session history and keeps other sessions', () => {
  const all = [
    { ...cost(1, { startTs: 100 }), sessionId: 'a' },
    { ...cost(9, { startTs: 100 }), sessionId: 'b' },
  ]
  const fetched = [cost(1, { startTs: 100 }), cost(2, { startTs: 200 })]
  const out = mergeSessionBlockCosts(all, 'a', fetched)
  assert.deepEqual(out.filter(c => c.sessionId === 'a').map(c => c.totalUsd), [1, 2])
  assert.deepEqual(out.filter(c => c.sessionId === 'b').map(c => c.totalUsd), [9])
})

test('mergeSessionBlockCosts does not double-count a CC live entry already in the history', () => {
  // CC live block_cost entries carry only endTs; the fresh history already has that block
  const all = [{ ...cost(2, { endTs: 250 }), sessionId: 'a' }]
  const fetched = [cost(1, { startTs: 100, endTs: 150 }), cost(2, { startTs: 200, endTs: 250 })]
  const out = mergeSessionBlockCosts(all, 'a', fetched)
  assert.deepEqual(out.map(c => c.totalUsd), [1, 2])
})

test('mergeInitBlockCosts keeps sessions the SSE init does not carry', () => {
  // Focused (non-latest) session 'old' must survive a reconnect's init
  const prev = [{ ...cost(5, { startTs: 1 }), sessionId: 'old' }, { ...cost(1, { startTs: 1 }), sessionId: 'latest' }]
  const init = [{ ...cost(1, { startTs: 1 }), sessionId: 'latest' }, { ...cost(2, { startTs: 2 }), sessionId: 'latest' }]
  const out = mergeInitBlockCosts(prev, init)
  assert.deepEqual(out.filter(c => c.sessionId === 'old').map(c => c.totalUsd), [5])
  assert.deepEqual(out.filter(c => c.sessionId === 'latest').map(c => c.totalUsd), [1, 2])
})
