import type { TraceEvent } from '../types'
import { isErrorEvent } from './liveFeed'

// One row of the step tree (cs-span): a tool call, or a run of the same tool folded.
export interface StepSpan {
  event:   TraceEvent   // latest call of the row (opens in the detail modal)
  tool:    string
  count:   number
  depth:   number       // 1 = called inside a skill
  start:   number       // ms
  end:     number
  timed:   boolean      // start known (duration_ms or a paired PreToolUse)
  running: boolean
  error:   boolean
  agent:   boolean
  left:    number       // % of the block timeline
  width:   number
}

interface Opts {
  start?: number    // block start (the prompt); defaults to the first step
  end?:   number    // block end (Stop); defaults to now while running, else the last step
  now:    number
  done:   boolean   // block has a Stop
}

// PreToolUse/Done pairs: by tool_use_id, else the next unmatched Done of the same tool.
function pairPres(tools: TraceEvent[]): Map<TraceEvent, TraceEvent> {
  const startOf = new Map<TraceEvent, TraceEvent>()   // Done → its PreToolUse
  const taken = new Set<TraceEvent>()
  // Ids some PreToolUse owns: an id-less pre must not steal another call's Done.
  const preIds = new Set(tools.filter(t => t.type === 'PreToolUse' && t.tool_use_id).map(t => t.tool_use_id))
  const matches = (pre: TraceEvent, d: TraceEvent) => pre.tool_use_id && d.tool_use_id
    ? d.tool_use_id === pre.tool_use_id
    : !(d.tool_use_id && preIds.has(d.tool_use_id))
  tools.forEach((pre, i) => {
    if (pre.type !== 'PreToolUse') return
    const done = tools.slice(i + 1).find(d =>
      d.type === 'Done' && !taken.has(d) && d.tool_name === pre.tool_name && matches(pre, d))
    if (done) { taken.add(done); startOf.set(done, pre) }
  })
  return startOf
}

export function layoutSpans(tools: TraceEvent[], opts: Opts): StepSpan[] {
  const startOf = pairPres(tools)
  const paired = new Set(startOf.values())
  const rows: Omit<StepSpan, 'left' | 'width'>[] = []

  for (const e of tools) {
    if (!e.tool_name || paired.has(e)) continue
    const base = {
      event: e, tool: e.tool_name, count: 1, depth: e.skill_parent ? 1 : 0,
      error: isErrorEvent(e), agent: e.tool_name === 'Agent',
    }
    if (e.type === 'PreToolUse') {
      // Unpaired: still running, or the block ended without its result.
      const running = !opts.done
      rows.push({ ...base, start: e.ts, end: running ? opts.now : e.ts, timed: running, running })
      continue
    }
    if (e.type !== 'Done') continue
    const pre = startOf.get(e)
    const start = e.duration_ms ? e.ts - e.duration_ms : pre?.ts ?? e.ts
    const row = { ...base, start, end: e.ts, timed: !!e.duration_ms || !!pre, running: false }

    // Fold a run of the same tool; errors, agents and skills stay on their own row.
    const prev = rows.at(-1)
    const foldable = (r: typeof row) => !r.error && !r.running && !r.agent && r.tool !== 'Skill'
    if (prev && prev.tool === row.tool && prev.depth === row.depth && foldable(prev) && foldable(row)) {
      prev.count++
      prev.event = e
      prev.start = Math.min(prev.start, row.start)
      prev.end = Math.max(prev.end, row.end)
      prev.timed = prev.timed && row.timed
      continue
    }
    rows.push(row)
  }

  if (rows.length === 0) return []
  const t0 = opts.start ?? Math.min(...rows.map(r => r.start))
  const t1 = opts.end ?? (opts.done ? Math.max(...rows.map(r => r.end)) : opts.now)
  const span = Math.max(t1 - t0, 1)
  const pct = (ms: number) => Math.min(100, Math.max(0, (ms - t0) / span * 100))
  return rows.map(r => {
    const left = pct(r.start)
    return { ...r, left, width: Math.max(0, pct(r.end) - left) }
  })
}
