import type { LiveSessionRow, SessionState } from '../types'
import { shortModel } from './shared'

const STATE_LABEL: Record<SessionState, string> = { working: 'Working', waiting_for_input: 'Waiting', idle: 'Idle' }
// Design system `.cs-state` uses the short `waiting` modifier.
const STATE_CLASS: Record<SessionState, string> = { working: 'working', waiting_for_input: 'waiting', idle: 'idle' }

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
}

interface Props {
  row?:         LiveSessionRow
  sessionState: SessionState
  model?:       string
  startedAt?:   number
}

export function LiveFocusHeader({ row, sessionState, model, startedAt }: Props) {
  if (!row) return null
  const name = (row.project ?? '').replace(/\/+$/, '').split('/').pop() || row.sessionId.slice(0, 8)
  return (
    <div className="cs-fhead">
      <span className={`cs-src ${row.source === 'opencode' ? 'oc' : 'cc'}`}>
        {row.source === 'opencode' ? 'OC' : 'CC'}
      </span>
      <h1>{name}</h1>
      <span className={`cs-state ${STATE_CLASS[sessionState]}`}>{STATE_LABEL[sessionState]}</span>
      <span className="cs-spacer" />
      {model && <span className="cs-chip">{shortModel(model)}</span>}
      {row.branch && <span className="cs-chip">⎇ {row.branch}</span>}
      {startedAt && <span className="cs-chip">since {fmtTime(startedAt)}</span>}
    </div>
  )
}
