import React from 'react'
import type { SessionTurns, TurnMetric, TurnsSnapshot } from '../lib/useSessionTurns'
import { apiShare, compactionMarks, linesSummary, thinkingStats, turnCostStats } from '../lib/liveMetrics'
export type { SessionTurns }

const count = (value: number) => value.toLocaleString('en-US')
const signed = (value: number) => `${value < 0 ? '−' : '+'}${count(Math.abs(value))}`
const duration = (ms: number) => ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
const money = (value: number) => `$${value.toFixed(value < 0.1 ? 4 : 2)}`
const clock = (ts: number) => new Date(ts).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })
const turnCost = (turn: TurnMetric) => turn.priced && turn.cost_usd != null ? turn.cost_usd : null

const Icon = ({ d }: { d: string }) => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d={d} /></svg>
)
const ICONS = {
  lines:    'M5 4 1.5 8 5 12M11 4l3.5 4-3.5 4M9.5 2.5l-3 11',
  time:     'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2Zm0 2.5V8l2.5 1.5',
  thinking: 'M6 13.5h4M6.5 11.5h3M8 2a4 4 0 0 0-2.5 7.1c.6.5 1 1.2 1 2h3c0-.8.4-1.5 1-2A4 4 0 0 0 8 2Z',
  compact:  'M2.5 5.5h11M2.5 10.5h11M8 1.5v3l-1.5-1.5M8 1.5l1.5 1.5M8 14.5v-3l-1.5 1.5M8 14.5l1.5-1.5',
  cost:     'M2 12.5 6 8l3 3 5-6.5',
}

function Head({ icon, label, right }: { icon: string; label: string; right?: string }) {
  return <div className="h"><Icon d={icon} />{label}{right && <span className="r">{right}</span>}</div>
}

/** Two-part bar; `firstPct` null hides the visual (no data, not "0%"). */
function Split({ firstPct, first, second, label }: { firstPct: number | null; first: string; second: string; label: string }) {
  if (firstPct === null) return null
  return (
    <div className="cs-split" role="img" aria-label={label}>
      {firstPct > 0 && <i style={{ flex: firstPct, background: first }} />}
      {firstPct < 100 && <i className={second === 'track' ? 'track' : undefined} style={{ flex: 100 - firstPct, background: second === 'track' ? undefined : second }} />}
    </div>
  )
}

/** Cost per turn line; unpriced turns leave a gap instead of a fake $0 point. */
function TurnSparkline({ turns, avg }: { turns: TurnMetric[]; avg: number }) {
  const recent = turns.slice(-40)
  const offset = turns.length - recent.length
  const costs = recent.map(turnCost)
  // avg covers every priced turn, not just the last 40: include it so the rule stays inside the chart
  const max = Math.max(...costs.filter((c): c is number => c !== null), avg, 0.000001)
  const x = (i: number) => 2 + i * 196 / Math.max(1, recent.length - 1)
  const y = (cost: number) => 26 - cost / max * 22
  const lastIndex = costs.length - 1
  return (
    <svg className="cs-chart" viewBox="0 0 200 28" height="28" preserveAspectRatio="none" role="img" aria-label="Cost per turn; gaps are unpriced turns">
      <line className="avg" x1="0" x2="200" y1={y(avg)} y2={y(avg)} strokeDasharray="3 3" />
      {costs.map((cost, i) => {
        const prev = costs[i - 1]
        return (
          <g key={i}>
            <title>{`Turn ${offset + i + 1}: ${cost === null ? '—' : money(cost)}`}</title>
            {cost !== null && prev != null && <path className="line" d={`M${x(i - 1)} ${y(prev)}L${x(i)} ${y(cost)}`} />}
            {/* A priced turn between two gaps has no segment: draw it as a dot so it is not lost */}
            {cost !== null && prev == null && costs[i + 1] == null && i !== lastIndex && <circle className="end" cx={x(i)} cy={y(cost)} r="2" />}
          </g>
        )
      })}
      {costs[lastIndex] != null && <circle className="end" cx={x(lastIndex)} cy={y(costs[lastIndex]!)} r="3" />}
    </svg>
  )
}

export function MetricCards({ data, now = Date.now(), estimatedThinking = true }: {
  data?: SessionTurns; now?: number
  /** CC thinking is a chars/4 estimate ("≈"); OC reports real reasoning tokens. */
  estimatedThinking?: boolean
}) {
  const totals = data?.totals
  const turns = data?.turns ?? []
  const lines = linesSummary(totals?.lines_added, totals?.lines_removed)
  const api = turns.length ? totals?.api_ms : null
  const tool = turns.length ? totals?.tool_ms : null
  const apiPct = apiShare(api, tool)
  const thinking = thinkingStats(turns, totals?.thinking_tokens_est)
  const approx = estimatedThinking ? '≈' : ''
  const compactions = totals?.compactions ?? []
  const latest = compactions.reduce<typeof compactions[number] | undefined>((m, c) => !m || c.ts > m.ts ? c : m, undefined)
  const startMs = turns[0]?.ts
  const marks = startMs ? compactionMarks(compactions, startMs, now) : []
  const cost = turnCostStats(turns)

  return (
    <div className="cs-metrics">
      <div className="cs-metric">
        <Head icon={ICONS.lines} label="Lines" right={lines ? `net ${signed(lines.net)}` : undefined} />
        <div className="v">
          {lines ? <><span className="add">+{count(lines.added)}</span> <span className="del">−{count(lines.removed)}</span></> : '—'}
        </div>
        <Split firstPct={lines?.addedPct ?? null} first="var(--ok)" second="var(--crit)" label={`${lines?.addedPct ?? 0}% added`} />
        <div className="s"><span>files touched</span><b>{totals?.files_touched == null ? '—' : count(totals.files_touched)}</b></div>
      </div>

      <div className="cs-metric">
        <Head icon={ICONS.time} label="API vs tools" />
        <div className="v">{apiPct === null ? '—' : <>{apiPct}% <small>API</small></>}</div>
        <Split firstPct={apiPct} first="var(--accent)" second="var(--sub)" label={`API ${apiPct}%, tools ${100 - (apiPct ?? 0)}%`} />
        <div className="s">
          <span><i className="cs-key" style={{ background: 'var(--accent)' }} />API <b>{api == null ? '—' : duration(api)}</b></span>
          <span><i className="cs-key" style={{ background: 'var(--sub)' }} />Tools <b>{tool == null ? '—' : duration(tool)}</b></span>
        </div>
      </div>

      <div className="cs-metric">
        <Head icon={ICONS.thinking} label="Thinking" />
        <div className="v">{thinking.tokens === null ? '—' : <>{approx}{count(thinking.tokens)} <small>tok</small></>}</div>
        <Split firstPct={thinking.sharePct} first="var(--accent)" second="track" label={`${thinking.sharePct ?? 0}% of output tokens`} />
        <div className="s">
          <span><b>{thinking.sharePct === null ? '—' : thinking.sharePct === 0 && thinking.tokens ? '<1%' : `${thinking.sharePct}%`}</b> of output</span>
          <b>{thinking.costUsd === null ? '—' : `${approx}${money(thinking.costUsd)}`}</b>
        </div>
      </div>

      <div className="cs-metric">
        <Head icon={ICONS.compact} label="Compactions" />
        <div className="v">{totals ? count(compactions.length) : '—'}</div>
        {startMs && (
          <div className="cs-tl" role="img" aria-label={`${compactions.length} compactions since session start`}>
            {marks.map(m => <i key={m.ts} style={{ left: `${m.pct}%` }} title={clock(m.ts)} />)}
            <i className="now" style={{ left: '100%' }} />
          </div>
        )}
        <div className="s">
          <span>last <b>{latest ? clock(latest.ts) : '—'}</b></span>
          <span><b>{latest?.pre_tokens == null ? '—' : count(latest.pre_tokens)}</b> pre-tokens</span>
        </div>
      </div>

      <div className="cs-metric">
        <Head icon={ICONS.cost} label="Cost per turn" right={cost?.unpriced ? `${count(cost.unpriced)} unpriced` : undefined} />
        <div className="v">{cost ? money(cost.last) : '—'}</div>
        {cost && <TurnSparkline turns={turns} avg={cost.avg} />}
        <div className="s">
          <span>avg <b>{cost ? money(cost.avg) : '—'}</b></span>
          <span>max <b>{cost ? `${money(cost.max)} · #${cost.maxTurn}` : '—'}</b></span>
        </div>
      </div>
    </div>
  )
}

export function LiveMetricCards({ snapshot: current, estimatedThinking }: { snapshot: TurnsSnapshot; estimatedThinking?: boolean }) {
  return (
    <section className="cs-live-metrics" aria-label="Session metrics" aria-busy={!current}>
      {(!current || current.error) && (
        <div className="cs-metric-status" role="status">{current?.error ? 'Metrics unavailable · retrying…' : 'Loading metrics…'}</div>
      )}
      <MetricCards data={current?.data} estimatedThinking={estimatedThinking} />
    </section>
  )
}
