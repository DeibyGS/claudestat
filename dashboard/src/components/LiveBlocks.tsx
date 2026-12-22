import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { BlockCost, CostInfo, SessionState, SubAgentSession, TraceEvent } from '../types'
import { groupBlocks, blockDuration, fmtUsd, fmtTok, type Block, type SessionPromptItem } from './TracePanel/utils'
import { BlockDetailPanel } from './TracePanel/BlockDetailPanel'

const DAGView = lazy(() => import('./DAGView').then(m => ({ default: m.DAGView })))

// Prompt that opened a block: the latest prompt sent at or before its first tool.
function promptFor(block: Block, prompts: SessionPromptItem[]): SessionPromptItem | undefined {
  const start = block.tools[0]?.ts
  if (!start) return prompts.find(p => p.index === block.index)
  let best: SessionPromptItem | undefined
  for (const p of prompts) if (p.ts <= start && (!best || p.ts > best.ts)) best = p
  return best
}

function toActorLabel(model?: string): string {
  if (!model) return 'Claude'
  const seg = model.split(/[-/]/)[0].toLowerCase()
  return seg === 'claude' ? 'Claude' : seg.charAt(0).toUpperCase() + seg.slice(1)
}

const blockUsd = (bc?: BlockCost) => bc ? bc.inputUsd + bc.outputUsd : 0

// ─── Cost per block chart ─────────────────────────────────────────────────────

const W = 380, BASE = 90, TOP = 8

function BlockChart({ blocks, blockCosts, selected, onSelect }: {
  blocks: Block[]; blockCosts: BlockCost[]; selected: number; onSelect: (i: number) => void
}) {
  const costs = blocks.map(b => blockUsd(blockCosts[b.index - 1]))
  const priced = costs.filter(c => c > 0)
  if (priced.length === 0) return <div className="cs-slist-empty">No priced blocks yet</div>
  const max = Math.max(...priced)
  const avg = priced.reduce((a, c) => a + c, 0) / priced.length
  const slot = W / blocks.length
  const barW = Math.max(2, Math.min(24, slot * 0.6))
  const y = (c: number) => BASE - (c / max) * (BASE - TOP)
  const cur = costs[blocks.findIndex(b => b.index === selected)] ?? 0
  return (
    <svg className="cs-chart" viewBox={`0 0 ${W} 110`} role="img"
      aria-label={`Cost per block: ${blocks.length} blocks, selected ${fmtUsd(cur)}, average ${fmtUsd(avg)}`}>
      <line className="grid" x1="0" x2={W} y1={BASE} y2={BASE} />
      {blocks.map((b, i) => {
        const bc = blockCosts[b.index - 1]
        const h = costs[i] > 0 ? Math.max(2, BASE - y(costs[i])) : 2
        return (
          <rect key={b.index} className={`bar${b.index === selected ? ' cur' : ''}`}
            x={i * slot + (slot - barW) / 2} y={BASE - h} width={barW} height={h} rx={Math.min(4, barW / 2)}
            style={{ cursor: 'pointer' }} onClick={() => onSelect(b.index)}>
            <title>{`#${b.index} · ${costs[i] > 0 ? fmtUsd(costs[i]) : 'no data'}${bc ? ` · in ${fmtTok(bc.inputTokens)} · out ${fmtTok(bc.outputTokens)}` : ''}`}</title>
          </rect>
        )
      })}
      <line className="avg" x1="0" x2={W} y1={y(avg)} y2={y(avg)} />
      <text className="axis" x="4" y="106">#{blocks[0].index}</text>
      <text className="axis" x={W - 2} y="106" textAnchor="end">selected {fmtUsd(cur)}</text>
      <text className="axis" x={W - 2} y={y(avg) - 4} textAnchor="end">avg {fmtUsd(avg)}</text>
    </svg>
  )
}

// ─── Attention | Cost per block, then the Blocks card ────────────────────────

interface Props {
  attention:         ReactNode
  events:            TraceEvent[]
  startedAt:         number
  blockCosts:        BlockCost[]
  prompts:           SessionPromptItem[]
  cost?:             CostInfo
  sessionState:      SessionState
  subAgentSessions:  SubAgentSession[]
  cliLabel:          string
}

export function LiveBlocks({ attention, events, startedAt, blockCosts, prompts, cost, sessionState, subAgentSessions, cliLabel }: Props) {
  const blocks = useMemo(() => groupBlocks(events), [events])
  const listRef = useRef<HTMLDivElement>(null)
  const [pinned, setPinned] = useState<number | null>(null)   // null = follow the latest block
  const [view, setView] = useState<'steps' | 'flow'>('steps')

  const agentCount = useMemo(() => events.filter(e => e.type === 'PreToolUse' && e.tool_name === 'Agent').length, [events])
  useEffect(() => { if (agentCount === 0) setView('steps') }, [agentCount])

  const lastIdx = blocks.at(-1)?.index ?? 1
  const selectedIdx = pinned ?? lastIdx
  const selected = blocks.find(b => b.index === selectedIdx) ?? blocks.at(-1)

  useEffect(() => {
    if (pinned === null) listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' })
  }, [blocks.length, pinned])

  const select = useCallback((i: number) => setPinned(i === lastIdx ? null : i), [lastIdx])
  const total = blocks.reduce((a, b) => a + blockUsd(blockCosts[b.index - 1]), 0)
  const actorLabel = toActorLabel(cost?.model)

  return (
    <>
      <div className="cs-grid2">
        {attention}
        <section className="cs-card" aria-label="Cost per block">
          <div className="cs-card-h"><h2>Cost per block</h2><span className="r">this session</span></div>
          <div className="cs-card-b">
            <BlockChart blocks={blocks} blockCosts={blockCosts} selected={selectedIdx} onSelect={select} />
          </div>
        </section>
      </div>

      <section className="cs-card" aria-label="Blocks">
        <div className="cs-card-h">
          <h2>Blocks</h2>
          <span className="r">{blocks.length} {blocks.length === 1 ? 'block' : 'blocks'}{total > 0 ? ` · ${fmtUsd(total)}` : ''}</span>
          {agentCount > 0 && (
            <div className="cs-seg" role="group" aria-label="View">
              <button type="button" aria-pressed={view === 'steps'} onClick={() => setView('steps')}>Steps</button>
              <button type="button" aria-pressed={view === 'flow'} onClick={() => setView('flow')}>Flow ({agentCount})</button>
            </div>
          )}
        </div>
        {blocks.length === 0 ? (
          <div className="cs-empty">
            <b>{cost ? 'Waiting for the next message…' : 'Waiting for activity…'}</b>
            <span>{cost ? `${cliLabel} is ready` : `Open ${cliLabel} and start working`}</span>
          </div>
        ) : (
          <div className="cs-blocks">
            <div className="cs-blist" ref={listRef}>
              {blocks.map((b, i) => {
                const running = !b.hasStop && i === blocks.length - 1
                const usd = blockUsd(blockCosts[b.index - 1])
                const title = promptFor(b, prompts)?.text || b.textPreview || `Block ${b.index}`
                return (
                  <button key={b.index} type="button" className={`cs-bitem${running ? ' running' : ''}`}
                    aria-pressed={b.index === selectedIdx} onClick={() => select(b.index)} title={title}>
                    <span className="n">#{b.index}{running ? ' ●' : ''}</span>
                    <span className="t">{title}</span>
                    <span className="c">{usd > 0 ? fmtUsd(usd) : '—'}</span>
                    <span className="m">{b.tools.length} tools · {running ? 'running' : blockDuration(b)}</span>
                  </button>
                )
              })}
            </div>
            {/* Step tree keeps the legacy BlockDetailPanel (height: 100%, own scroll) until
                live-polish T5 (c2) restyles it, so the pane gets a fixed height. */}
            <div className="cs-bdetail" style={{ padding: 0, height: 520 }}>
              {view === 'flow' ? (
                <div style={{ height: '100%' }}>
                  <Suspense fallback={<div className="cs-slist-empty">Loading…</div>}>
                    <DAGView cost={cost} subAgentSessions={subAgentSessions} sessionState={sessionState} events={events} cliLabel={cliLabel} />
                  </Suspense>
                </div>
              ) : selected && (
                <BlockDetailPanel
                  key={selected.index}
                  block={selected}
                  startedAt={startedAt}
                  blockCost={blockCosts[selected.index - 1]}
                  sessionModel={cost?.model}
                  prompt={promptFor(selected, prompts)?.text}
                  defaultActorLabel={actorLabel}
                />
              )}
            </div>
          </div>
        )}
      </section>
    </>
  )
}
