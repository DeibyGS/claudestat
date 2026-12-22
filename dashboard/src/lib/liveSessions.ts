import type { LiveSessionRow } from '../types'

export interface LiveSessionItem {
  row:   LiveSessionRow
  depth: number
}

export interface LiveSessionGroups {
  active:    LiveSessionItem[]
  recent:    LiveSessionItem[]
  liveCount: number   // working/waiting sessions only — not idle members pulled along
}

const isLive = (r: LiveSessionRow) => r.state === 'working' || r.state === 'waiting_for_input'

/**
 * Splits live sessions into Active / Recent by whole trees: a sub-agent follows its
 * parent's group, and one live member (e.g. a working child) pulls its whole tree
 * into Active. An orphan (parent not in `rows`) is a root; members of a parentId
 * cycle become roots in input order, so every row appears exactly once.
 * Active keeps input order (stable while polling); Recent is most recent first.
 */
export function groupLiveSessions(rows: LiveSessionRow[]): LiveSessionGroups {
  const byId = new Map(rows.map(r => [r.sessionId, r]))
  const children = new Map<string, LiveSessionRow[]>()
  for (const r of rows) {
    if (!r.parentId || !byId.has(r.parentId)) continue
    const list = children.get(r.parentId) ?? []
    list.push(r)
    children.set(r.parentId, list)
  }

  const visited = new Set<string>()
  function collect(r: LiveSessionRow, depth: number, out: LiveSessionItem[]) {
    if (visited.has(r.sessionId)) return
    visited.add(r.sessionId)
    out.push({ row: r, depth })
    for (const c of children.get(r.sessionId) ?? []) collect(c, depth + 1, out)
  }

  const trees: LiveSessionItem[][] = []
  const roots = rows.filter(r => !r.parentId || !byId.has(r.parentId))
  // Second pass picks up rows only reachable through a cycle (no real root).
  for (const r of [...roots, ...rows]) {
    if (visited.has(r.sessionId)) continue
    const tree: LiveSessionItem[] = []
    collect(r, 0, tree)
    trees.push(tree)
  }

  const lastSeen = (t: LiveSessionItem[]) => Math.max(...t.map(i => i.row.last_seen_ms))
  const active = trees.filter(t => t.some(i => isLive(i.row)))
  const recent = trees.filter(t => !t.some(i => isLive(i.row))).sort((a, b) => lastSeen(b) - lastSeen(a))
  return { active: active.flat(), recent: recent.flat(), liveCount: rows.filter(isLive).length }
}

export function formatAgo(ts: number, now: number = Date.now()): string {
  const min = Math.floor((now - ts) / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min}m ago`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}
