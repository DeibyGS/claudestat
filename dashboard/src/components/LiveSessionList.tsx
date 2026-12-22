import type { CSSProperties } from 'react'
import type { LiveSessionRow } from '../types'
import { groupLiveSessions, formatAgo, type LiveSessionItem } from '../lib/liveSessions'
import { basename, fmtCost } from './shared'

const SRC_LABEL: Record<string, string> = { 'claude-code': 'CC', opencode: 'OC' }
// Design system `.cs-dot` / state labels use the short `waiting` modifier.
const STATE_CLASS: Record<string, string> = { working: 'working', waiting_for_input: 'waiting', idle: 'idle' }
const STATE_LABEL: Record<string, string> = { working: 'Working', waiting_for_input: 'Waiting for input', idle: 'Idle' }

interface RowProps {
  item:     LiveSessionItem
  recent:   boolean
  pressed:  boolean
  onSelect: (sessionId: string) => void
}

function SessionRow({ item: { row, depth }, recent, pressed, onSelect }: RowProps) {
  const pct = row.context_used && row.context_window
    ? Math.min(100, Math.round(row.context_used / row.context_window * 100))
    : null
  const isChild = depth > 0
  const srcClass = isChild ? 'sub' : row.source === 'opencode' ? 'oc' : 'cc'
  const srcLabel = isChild ? 'SUB' : SRC_LABEL[row.source] ?? row.source.slice(0, 2).toUpperCase()
  const name = basename(row.project) || row.sessionId.slice(0, 8)
  // --depth drives the indent in app.css so nested sub-agents keep a tree guide at any depth.
  const style = isChild ? { '--depth': depth } as CSSProperties : undefined
  return (
    <button
      type="button"
      className={`cs-srow${isChild ? ' child' : ''}${recent ? ' idle' : ''}`}
      style={style}
      aria-pressed={pressed}
      onClick={() => onSelect(row.sessionId)}
      title={row.project ?? row.sessionId}
    >
      <span className={`cs-src ${srcClass}`}>{srcLabel}</span>
      <span className="cs-name">{name}</span>
      {recent
        ? <span className="cs-ago">{formatAgo(row.last_seen_ms)}</span>
        : <span className={`cs-dot ${STATE_CLASS[row.state] ?? 'idle'}`} title={STATE_LABEL[row.state] ?? row.state} />}
      <span className="cs-meta">
        <span>{pct !== null ? `${pct}%` : '—'}</span>
        {pct !== null && (
          <span className="cs-meter thin"><i className={pct > 75 ? 'warn' : 'muted'} style={{ width: `${pct}%` }} /></span>
        )}
        <span>{fmtCost(row.cost_usd)}</span>
        {(row.loops_detected ?? 0) > 0 && <span className="cs-alert-mark" title="Possible loop">⚠</span>}
      </span>
    </button>
  )
}

interface Props {
  rows:     LiveSessionRow[]
  active:   string
  onSelect: (sessionId: string) => void
}

export function LiveSessionList({ rows, active, onSelect }: Props) {
  const groups = groupLiveSessions(rows)
  const renderRows = (items: LiveSessionItem[], recent: boolean) => items.map(item => (
    <SessionRow key={item.row.sessionId} item={item} recent={recent} pressed={item.row.sessionId === active} onSelect={onSelect} />
  ))

  return (
    <aside className="cs-slist" aria-label="Sessions">
      {rows.length === 0 ? (
        <div className="cs-empty">
          <b>No sessions yet</b>
          <span>Start one with <code>claude</code> or <code>opencode</code></span>
        </div>
      ) : (
        <>
          <section className="cs-sgroup" aria-label="Active">
            <p className="cs-label">Active <span className="cs-count">{groups.active.length}</span></p>
            {groups.active.length === 0
              ? <div className="cs-slist-empty">No active sessions</div>
              : renderRows(groups.active, false)}
          </section>
          {groups.recent.length > 0 && (
            // Folded unless nothing is active (S4); dimmed via `.cs-srow.idle`.
            <details className="cs-sgroup" open={groups.active.length === 0}>
              <summary className="cs-label">Recent · {groups.recent.length}</summary>
              {renderRows(groups.recent, true)}
            </details>
          )}
        </>
      )}
    </aside>
  )
}
