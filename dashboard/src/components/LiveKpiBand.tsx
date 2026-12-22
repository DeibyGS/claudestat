import React from 'react'
import type { BlockCost } from '../types'
import type { TurnMetric } from '../lib/useSessionTurns'
import { fmtTok } from './shared'
import {
  blockTag, burnRatePerHour, cacheHitDeltaPts, cacheHitPct, cacheSavingsUsd, cacheTag,
  contextRunway, contextTag, deltaPct, efficiencyTag, type Tone,
} from '../lib/liveKpis'

const SPARK_COLUMNS = 8

const usd = (v: number) => `$${v < 10 ? v.toFixed(2) : v.toFixed(1)}`

const Icon = ({ d }: { d: string }) => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d={d} /></svg>
)
const ICONS = {
  context: 'M8 2 2 5l6 3 6-3-6-3Zm-6 6 6 3 6-3M2 11l6 3 6-3',
  block:   'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2Zm0 2.5V8l2.5 1.5',
  session: 'M10.5 5.5c-.4-.9-1.3-1.5-2.5-1.5-1.5 0-2.5.8-2.5 2s1 1.6 2.5 2 2.5.8 2.5 2-1 2-2.5 2c-1.2 0-2.1-.6-2.5-1.5M8 2.5V4M8 12v1.5',
  cache:   'M9 1.5 3.5 9H8l-1 5.5L12.5 7H8l1-5.5Z',
}

function Tag({ tone, label }: { tone: Tone; label: string }) {
  return <span className={`cs-tag${tone === 'flat' ? '' : ` ${tone}`}`}>{label}</span>
}

/** ▲/▼ glyph plus colour so direction never relies on colour alone; `higherIsBad` picks the tone. */
function Delta({ value, unit, higherIsBad }: { value: number | null; unit: string; higherIsBad: boolean }) {
  if (value === null) return <span className="cs-delta flat">—</span>
  const rounded = Math.round(value)
  if (rounded === 0) return <span className="cs-delta flat">= 0{unit}</span>
  const tone = (rounded > 0) === higherIsBad ? 'bad' : 'good'
  return <span className={`cs-delta ${tone}`}>{rounded > 0 ? '▲' : '▼'} {Math.abs(rounded)}{unit}</span>
}

function BlockSparkline({ costs }: { costs: number[] }) {
  const recent = costs.slice(-SPARK_COLUMNS)
  const max = Math.max(...recent, 0.000001)
  return (
    <svg className="cs-chart cs-kpi-spark" width="72" height="24" viewBox="0 0 72 24" role="img" aria-label="Cost of the latest blocks of this session">
      {recent.map((c, i) => {
        const h = Math.max(2, c / max * 22)
        return <rect key={i} className={`bar${i === recent.length - 1 ? ' cur' : ''}`} x={i * 9} y={24 - h} width="6" height={h} rx="2"><title>{usd(c)}</title></rect>
      })}
    </svg>
  )
}

export interface LiveKpiBandProps {
  turns?:         TurnMetric[]
  contextUsed?:   number
  contextWindow?: number
  blockCosts:     BlockCost[]   // already filtered to the focused session
  costUsd?:       number
  efficiency?:    number        // 0–100; negative = not computed for this source
  startedAt:      number
  now:            number
}

/** KpiBand (S6): context, current block, session and cache hit tiles. */
export function LiveKpiBand({ turns = [], contextUsed, contextWindow, blockCosts, costUsd, efficiency, startedAt, now }: LiveKpiBandProps) {
  // ── Context ──
  const ctxPct = contextUsed != null && contextWindow ? Math.min(100, contextUsed / contextWindow * 100) : null
  const ctxTag = ctxPct === null ? null : contextTag(ctxPct)
  const runway = contextWindow ? contextRunway(turns, contextWindow) : null
  const runwayText = runway === null ? '—'
    : ctxPct !== null && ctxPct >= 75 ? `≈ ${runway} turns to compaction` : `≈ ${runway} turns left`

  // ── Current block ──
  const blockUsd = blockCosts.map(b => b.totalUsd)
  const current = blockUsd.at(-1)
  const blockDelta = current === undefined ? null : deltaPct(current, blockUsd)

  // ── Session ──
  // Rate up to the last turn, so idle time after it does not dilute the burn rate
  const lastTs = turns.at(-1)?.ts ?? now
  const perHour = costUsd == null ? null : burnRatePerHour(costUsd, startedAt, lastTs)
  const effKnown = efficiency != null && efficiency >= 0
  const effTag = effKnown ? efficiencyTag(efficiency) : null

  // ── Cache hit (session aggregate) ──
  const sum = (k: 'input_tokens' | 'cache_read' | 'cache_creation') => turns.reduce((s, t) => s + (t[k] ?? 0), 0)
  const hit = cacheHitPct({ input_tokens: sum('input_tokens'), cache_read: sum('cache_read'), cache_creation: sum('cache_creation') })
  const hitTag = hit === null ? null : cacheTag(hit)
  const saved = cacheSavingsUsd(turns)

  return (
    <section className="cs-kpis" aria-label="Session KPIs">
      <div className={`cs-kpi${ctxTag && ctxTag.tone !== 'ok' ? ` ${ctxTag.tone}` : ''}`}>
        <div className="h"><Icon d={ICONS.context} /><span>Context</span>{ctxTag && <Tag {...ctxTag} />}</div>
        <span className="v">{ctxPct === null ? '—' : <>{Math.round(ctxPct)}<small>%</small></>}</span>
        <div className="cs-meter">
          {ctxPct !== null && <i className={ctxTag?.tone === 'ok' ? '' : ctxTag?.tone} style={{ width: `${ctxPct}%` }} />}
          <span className="tick" style={{ left: '75%' }} /><span className="tick" style={{ left: '90%' }} />
        </div>
        <div className="row">
          <span className="cs-num">{contextUsed != null && contextWindow ? `${fmtTok(contextUsed)} / ${fmtTok(contextWindow)}` : '—'}</span>
          <span>{runwayText}</span>
        </div>
      </div>

      <div className="cs-kpi">
        <div className="h"><Icon d={ICONS.block} /><span>Current block</span>{blockDelta !== null && <Tag {...blockTag(blockDelta)} />}</div>
        <span className="v">{current === undefined ? '—' : usd(current)}</span>
        <div className="row">
          <span><Delta value={blockDelta} unit="%" higherIsBad /> vs avg</span>
          {blockUsd.length > 0 && <BlockSparkline costs={blockUsd} />}
        </div>
      </div>

      <div className="cs-kpi">
        <div className="h"><Icon d={ICONS.session} /><span>Session</span>{effTag && <Tag {...effTag} />}</div>
        <span className="v">{costUsd == null ? '—' : usd(costUsd)}</span>
        <div className="row">
          <span className="cs-num">{perHour === null ? '—' : `${usd(perHour)}/h`}</span>
          <span className="cs-kpi-eff">efficiency <b className="cs-delta flat">{effKnown ? Math.round(efficiency) : '—'}</b></span>
        </div>
        {effKnown && <div className="cs-meter thin"><i className="muted" style={{ width: `${efficiency}%` }} /></div>}
      </div>

      <div className="cs-kpi">
        <div className="h"><Icon d={ICONS.cache} /><span>Cache hit</span>{hitTag && <Tag {...hitTag} />}</div>
        <span className="v">{hit === null ? '—' : <>{Math.round(hit)}<small>%</small></>}</span>
        <div className="row">
          <span>{saved === null ? '—' : `${usd(saved)} saved`}</span>
          <span title="Last turn vs session average"><Delta value={cacheHitDeltaPts(turns)} unit=" pts" higherIsBad={false} /></span>
        </div>
      </div>
    </section>
  )
}
