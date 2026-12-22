import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { MetricCards, type SessionTurns } from '../dashboard/src/components/LiveMetricCards'

const dashboardRequire = createRequire(`${__dirname}/../dashboard/package.json`)
const { createElement } = dashboardRequire('react')
const { renderToStaticMarkup } = dashboardRequire('react-dom/server')

const data: SessionTurns = {
  turns: [
    { ts: 1000, cost_usd: 0.01, priced: true, model: 'claude-opus-5-5', output_tokens: 168 },
    { ts: 2000, cost_usd: null, priced: false },
    { ts: 3000, cost_usd: 0.03, priced: true },
  ],
  totals: {
    lines_added: 12, lines_removed: 3, api_ms: 2000, tool_ms: 6000,
    thinking_tokens_est: 42, files_touched: 4,
    compactions: [{ ts: 2500, pre_tokens: 9000 }, { ts: 1500, pre_tokens: 5000 }],
  },
}

test('S7 metrics band renders lines, files, API share, thinking share, compactions and turn cost stats', () => {
  const html = renderToStaticMarkup(createElement(MetricCards, { data, now: 5000 }))
  for (const value of ['+12', '−3', 'net +9', '>4<', '25%', '2.0s', '6.0s', '≈42', '25%</b> of output', '9,000', '$0.0300', '$0.0200', '#3', '1 unpriced']) {
    assert.ok(html.includes(value), `missing ${value}`)
  }
  assert.ok(html.includes('Turn 2: —'))
  // turn 1 is priced but isolated by the unpriced turn 2: it still gets a dot, plus the end dot
  assert.equal((html.match(/<circle /g) ?? []).length, 2)
  // one dot per compaction plus the "now" marker
  assert.equal((html.match(/<i[^>]*left:/g) ?? []).length, 3)
  assert.ok(/<i class="now"/.test(html))
})

test('S7 edge: metrics without a source render "—" and no visual, never invented values', () => {
  const empty = renderToStaticMarkup(createElement(MetricCards, {}))
  assert.ok(!empty.includes('$0.0000'))
  assert.ok(!empty.includes('≈0'))
  assert.ok(!empty.includes('cs-split'))
  assert.ok(!empty.includes('cs-tl'))
  // OpenCode: no patch data → lines and files "—", no split bar; real reasoning tokens → no "≈"
  const html = renderToStaticMarkup(createElement(MetricCards, {
    estimatedThinking: false,
    data: { turns: [{ ts: 1, cost_usd: 99, priced: false }], totals: {
      lines_added: null, lines_removed: null, api_ms: 0, tool_ms: 0,
      thinking_tokens_est: 7, files_touched: null, compactions: [],
    } },
  }))
  assert.ok(!html.includes('cs-split'))
  assert.ok(html.includes('>7 <small>tok'))
  assert.ok(!html.includes('≈'))
  assert.ok(html.includes('Turn 1: —') === false)  // no priced turn → no sparkline at all
  assert.ok(!html.includes('$99'))
  assert.ok(!html.includes('NaN'))
})
