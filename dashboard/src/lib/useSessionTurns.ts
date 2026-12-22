import { useEffect, useState } from 'react'

export interface TurnMetric {
  ts: number
  cost_usd?: number | null
  priced?: boolean
  model?: string
  context_used?: number
  input_tokens?: number
  cache_read?: number
  cache_creation?: number
  output_tokens?: number
  thinking_tokens_est?: number
}

export interface CompactionMetric {
  ts: number
  pre_tokens?: number | null
}

export interface TurnTotals {
  lines_added: number | null
  lines_removed: number | null
  api_ms: number | null
  tool_ms: number | null
  thinking_tokens_est: number | null
  /** Distinct paths of successful Edit/MultiEdit/Write; null when the source has no patch data (OC). */
  files_touched?: number | null
  compactions: CompactionMetric[]
}

export interface SessionTurns {
  turns: TurnMetric[]
  totals: TurnTotals
}

/** `undefined` while the first fetch for this session is in flight. */
export type TurnsSnapshot = { data?: SessionTurns; error: boolean } | undefined

/**
 * Polls `/api/sessions/:id/turns` every 5s for the focused session. One fetch feeds
 * both the KPI tiles and the metrics band; a snapshot from a previous session is
 * never returned after the selection changes.
 */
export function useSessionTurns(sessionId?: string): TurnsSnapshot {
  const [snapshot, setSnapshot] = useState<{ sessionId: string; data?: SessionTurns; error: boolean }>()

  useEffect(() => {
    if (!sessionId) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId!)}/turns`, { signal: controller.signal })
        if (!response.ok) throw new Error('Metrics unavailable')
        const data: SessionTurns = await response.json()
        if (!controller.signal.aborted) setSnapshot({ sessionId: sessionId!, data, error: false })
      } catch {
        // Keep the last good data for this session so one failed poll does not blank the tiles
        if (!controller.signal.aborted) setSnapshot(prev => ({ sessionId: sessionId!, data: prev?.sessionId === sessionId ? prev?.data : undefined, error: true }))
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 5000)
      }
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [sessionId])

  return sessionId && snapshot?.sessionId === sessionId ? snapshot : undefined
}
