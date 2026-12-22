import { useState } from 'react'
import type { TraceEvent } from '../types'
import { detail, fmtMs, type Block } from './TracePanel/utils'
import { DetailModal } from './TracePanel/DetailModal'
import { layoutSpans, type StepSpan } from '../lib/stepTree'
import { shortenToolName } from '../lib/liveFeed'

// Step tree of one block (live-polish S5): one cs-span per tool call on a shared
// timeline. There is no per-call cost, so the tree drops the design's cost column.

function barClass(s: StepSpan): string | undefined {
  if (s.error) return 'err'
  if (s.running) return 'run'
  if (s.agent) return 'agent'
}

function SpanRow({ s, onOpen }: { s: StepSpan; onOpen: (e: TraceEvent) => void }) {
  const { ns, tool } = shortenToolName(s.tool)
  const det = detail(s.event.tool_name, s.event.tool_input)
  const text = s.count > 1 ? `×${s.count}${det ? ` · last ${det}` : ''}` : det
  const dur = s.timed && !s.running ? fmtMs(s.end - s.start) || '0ms' : '—'
  const open = s.event.type === 'Done'
  return (
    <div className={`cs-span${s.error ? ' error' : ''}${s.running ? ' running' : ''}`}
      role={open ? 'button' : undefined} tabIndex={open ? 0 : undefined}
      title={open ? 'Show input and output' : 'In progress…'}
      onClick={open ? () => onOpen(s.event) : undefined}
      onKeyDown={open ? e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(s.event) } } : undefined}>
      <span className="nm">
        {s.depth > 0 && <span className="guide">└</span>}
        <b>{ns ? `${ns} › ${tool}` : tool}</b>
        {text && <span className="t">{text}</span>}
      </span>
      <span className="bar"><i className={barClass(s)} style={{ left: `${s.left}%`, width: `${s.width}%` }} /></span>
      <span className="d">{dur}</span>
    </div>
  )
}

export function StepTree({ block, promptTs }: { block: Block; promptTs?: number }) {
  const [selected, setSelected] = useState<TraceEvent | null>(null)
  // Cheap enough to redo per render; events re-poll every few seconds, which advances running spans.
  const spans = layoutSpans(block.tools, { start: promptTs, end: block.endTs, now: Date.now(), done: block.hasStop })

  if (spans.length === 0) return <div className="cs-slist-empty">No tool calls in this block</div>
  return (
    <div className="cs-tree-nc">
      <div className="cs-tree-head"><span>Step</span><span>Timeline</span><span>Duration</span></div>
      <div className="cs-tree">
        {spans.map((s, i) => <SpanRow key={i} s={s} onOpen={setSelected} />)}
      </div>
      {selected && <DetailModal ev={selected} onClose={() => setSelected(null)} />}
    </div>
  )
}
