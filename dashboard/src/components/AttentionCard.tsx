import type { LoopAlert, ErrorPersistenceAlert, SessionState } from '../types'
import { fmtDuration } from './shared'

interface Props {
  loops:            LoopAlert[]
  errorPersistence?: ErrorPersistenceAlert[]
  sessionState:     SessionState
  waitingSinceMs?:  number
}

export function AttentionCard({ loops, errorPersistence = [], sessionState, waitingSinceMs }: Props) {
  const rows: { level: 'warn' | 'crit' | 'ok'; title: string; detail: string }[] = []

  for (const loop of loops) {
    rows.push({
      level: 'warn',
      title: `Possible loop: ${loop.toolName} ×${loop.count}`,
      detail: 'The same tool keeps repeating with the same input without progress.',
    })
  }
  for (const err of errorPersistence) {
    rows.push({
      level: 'crit',
      title: `Persistent errors: ${err.toolName} ×${err.count}`,
      detail: err.error,
    })
  }
  if (sessionState === 'waiting_for_input' && waitingSinceMs) {
    rows.push({
      level: 'warn',
      title: `Waiting for your reply for ${fmtDuration(waitingSinceMs)}`,
      detail: 'The session will not move until you answer.',
    })
  }

  return (
    <section className="cs-card" aria-label="Attention">
      <div className="cs-card-h"><h2>Attention</h2>{rows.length > 0 && <span className="r">{rows.length} {rows.length === 1 ? 'alert' : 'alerts'}</span>}</div>
      <div className="cs-card-b cs-alerts">
        {rows.length === 0 ? (
          <div className="cs-alert ok">
            <span className="ic">✓</span>
            <p><b>All clear</b><span className="d">No loops or waits.</span></p>
          </div>
        ) : rows.map((r, i) => (
          <div key={i} className={`cs-alert ${r.level}`}>
            <span className="ic">{r.level === 'crit' ? '✕' : '⚠'}</span>
            <p><b>{r.title}</b><span className="d">{r.detail}</span></p>
          </div>
        ))}
      </div>
    </section>
  )
}
