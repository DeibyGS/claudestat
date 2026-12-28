import type { LiveSessionRow } from '../types'

const HEAVY_CONTEXT_PCT = 80

export interface HeavyContext {
  source:    string
  sessionId: string
  project:   string | null
  used:      number
  window:    number
  pct:       number
}

/**
 * The fullest session of each source whose context fills at least 80% of its model's
 * window. Measured against the window rather than a fixed token count, because the
 * tokens a block consumes say nothing about how close the session is to compacting.
 * Sub-agents are skipped: the user cannot run /checkpoint inside them. They are told by
 * id, because parentId can also be a cwd guess on a top-level session. `rows` already
 * leaves out stale sessions (server cutoff); last_seen_ms is 0 for sessions without
 * stored events, so it must not be used to filter here.
 */
export function heavyContextSessions(rows: LiveSessionRow[]): HeavyContext[] {
  const bySource = new Map<string, HeavyContext>()
  for (const r of rows) {
    if (r.sessionId.startsWith('agent-')) continue
    if (!r.context_used || !r.context_window) continue
    const pct = r.context_used / r.context_window * 100
    if (pct < HEAVY_CONTEXT_PCT || pct <= (bySource.get(r.source)?.pct ?? 0)) continue
    bySource.set(r.source, {
      source: r.source, sessionId: r.sessionId, project: r.project,
      used: r.context_used, window: r.context_window, pct,
    })
  }
  return [...bySource.values()]
}
