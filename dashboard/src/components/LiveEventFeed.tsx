import type { TraceEvent } from '../types'
import { foldFeedEvents, shortenToolName } from '../lib/liveFeed'
import { basename } from './shared'

export type FeedEvent = TraceEvent & { _src: 'cc' | 'oc' }

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}

function fmtDuration(ms: number): string {
  if (!ms) return ''
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`
}

interface Props {
  events:    FeedEvent[]   // newest first
  // SSE events carry no cwd, so the project comes from the live session rows.
  projects?: Map<string, string | null>
  limit?:    number
}

export function LiveEventFeed({ events, projects, limit = 40 }: Props) {
  // Fold first so the limit counts visible lines, not raw events.
  const rows = foldFeedEvents(events.filter(e => e.tool_name)).slice(0, limit)

  return (
    <section className="cs-card" aria-label="Events">
      <div className="cs-card-h"><h2>Events</h2><span className="r">all sessions · live</span></div>
      <div className="cs-card-b flush cs-feed">
        {rows.length === 0 ? (
          <div className="cs-slist-empty" style={{ padding: '10px 14px' }}>No recent activity</div>
        ) : rows.map(({ event: e, count, inputs, duration_ms, error }, i) => {
          const { ns, tool } = shortenToolName(e.tool_name ?? '')
          const project = basename(e.cwd ?? (e.session_id ? projects?.get(e.session_id) : null))
          return (
            <div className={`cs-ev${error ? ' err' : ''}`} key={`${e._src}-${e.session_id ?? ''}-${e.ts}-${e.tool_name}-${i}`} title={e.tool_name}>
              <span className="ts">{fmtTime(e.ts)}</span>
              <span className={`cs-src ${e._src}`}>{e._src.toUpperCase()}</span>
              <span className="tool">
                {ns && <span className="ns">{ns} ›</span>}
                <span>{tool}</span>
                {count > 1 && <span className="x">×{count}</span>}
              </span>
              <span className="in">
                {project && <span className="p">{project} · </span>}
                {inputs.join(' · ')}
              </span>
              <span className="du">{fmtDuration(duration_ms)}</span>
            </div>
          )
        })}
      </div>
    </section>
  )
}
