import type { TraceEvent } from '../types'

export interface ToolLabel {
  ns:   string | null
  tool: string
}

// Host/plugin prefixes that add nothing to the server name in a one-line feed.
const SERVER_PREFIXES = [/^claude-in-/, /^claude_ai_/, /^plugin_/]

/**
 * `mcp__<server>__<tool>` → `{ ns: <short server>, tool }`. Strips host prefixes and
 * collapses a doubled plugin name (`engram_engram` → `engram`). Other names pass through.
 */
export function shortenToolName(name: string): ToolLabel {
  const m = /^mcp__(.+?)__(.+)$/.exec(name)
  if (!m) return { ns: null, tool: name }
  let server = m[1]
  for (const re of SERVER_PREFIXES) server = server.replace(re, '')
  const halves = server.split('_')
  if (halves.length === 2 && halves[0] === halves[1]) server = halves[0]
  return { ns: server || m[1], tool: m[2] }
}

// Mirrors src/intelligence.ts ERROR_PATTERN, but "failed" only counts with a non-zero
// count so a passing test summary ("0 failed") is not painted as an error.
const ERROR_PATTERN = /error:|ENOENT|EACCES|EPERM|permission denied|No such file|(?:^|[^\d])[1-9]\d* failed/i

export function isErrorEvent(e: TraceEvent): boolean {
  const out = e.tool_output ?? e.tool_response
  return out != null && ERROR_PATTERN.test(out)
}

// OpenCode events have no session_id (the feed shows one OC session), so the
// source tag stands in; an event with neither never folds.
function foldKey(e: TraceEvent): string | undefined {
  return e.session_id ?? (e as { _src?: string })._src
}

export interface FeedRow<E extends TraceEvent = TraceEvent> {
  event:       E          // newest event of the run
  count:       number
  inputs:      string[]   // newest first
  duration_ms: number
  error:       boolean
}

/**
 * Folds consecutive events (input already sorted newest first) with the same tool,
 * session and error status into one row, so bursts like 4× screenshot read as one line.
 */
export function foldFeedEvents<E extends TraceEvent>(events: E[]): FeedRow<E>[] {
  const rows: FeedRow<E>[] = []
  for (const e of events) {
    const error = isErrorEvent(e)
    const last = rows[rows.length - 1]
    const raw = e.tool_input ?? e.text_preview
    const input = raw ? summarizeInput(raw) : raw
    const key = foldKey(e)
    if (last && key && last.event.tool_name === e.tool_name && foldKey(last.event) === key && last.error === error) {
      last.count++
      if (input) last.inputs.push(input)
      last.duration_ms += e.duration_ms ?? 0
      continue
    }
    rows.push({ event: e, count: 1, inputs: input ? [input] : [], duration_ms: e.duration_ms ?? 0, error })
  }
  return rows
}

// Fields that best describe a call in one line, in priority order.
const INPUT_KEYS = ['command', 'file_path', 'path', 'url', 'pattern', 'query', 'prompt', 'description', 'action', 'text']

/** A JSON tool input → its most descriptive string field; anything else passes through. */
export function summarizeInput(input: string): string {
  if (!input.startsWith('{')) return input
  try {
    const obj = JSON.parse(input) as Record<string, unknown>
    // Skill calls: name plus its args, e.g. "code-review medium"
    if (typeof obj.skill === 'string' && obj.skill) {
      return typeof obj.args === 'string' && obj.args ? `${obj.skill} ${obj.args}` : obj.skill
    }
    for (const k of INPUT_KEYS) {
      if (typeof obj[k] === 'string' && obj[k]) return obj[k] as string
    }
  } catch {}
  return input
}
