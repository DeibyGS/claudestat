import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shortenToolName, foldFeedEvents, isErrorEvent, summarizeInput } from '../dashboard/src/lib/liveFeed'
import type { TraceEvent } from '../dashboard/src/types'

test('S8 shortens mcp__<server>__<tool> to a short server namespace and the tool', () => {
  assert.deepEqual(shortenToolName('mcp__claude-in-chrome__computer'), { ns: 'chrome', tool: 'computer' })
  assert.deepEqual(shortenToolName('mcp__plugin_engram_engram__mem_save'), { ns: 'engram', tool: 'mem_save' })
  assert.deepEqual(shortenToolName('mcp__claude_ai_Supabase__execute_sql'), { ns: 'Supabase', tool: 'execute_sql' })
  assert.deepEqual(shortenToolName('mcp__github__create_issue'), { ns: 'github', tool: 'create_issue' })
  assert.deepEqual(shortenToolName('Bash'), { ns: null, tool: 'Bash' })
})

function ev(tool_name: string, ts: number, session_id = 's1', extra: Partial<TraceEvent> = {}): TraceEvent {
  return { type: 'Done', tool_name, ts, session_id, ...extra }
}

test('S8 folds consecutive same-tool events of one session into one line with a count', () => {
  const rows = foldFeedEvents([
    ev('Read', 50, 's1', { tool_input: 'a.ts', duration_ms: 100 }),
    ev('Read', 40, 's1', { tool_input: 'b.ts', duration_ms: 200 }),
    ev('Read', 30, 's2', { tool_input: 'c.ts' }),
    ev('Bash', 20, 's1'),
    ev('Read', 10, 's1'),
  ])
  assert.deepEqual(rows.map(r => [r.event.tool_name, r.event.session_id, r.count]), [
    ['Read', 's1', 2], ['Read', 's2', 1], ['Bash', 's1', 1], ['Read', 's1', 1],
  ])
  // The newest event leads; inputs are listed newest first and durations add up.
  assert.equal(rows[0].event.ts, 50)
  assert.deepEqual(rows[0].inputs, ['a.ts', 'b.ts'])
  assert.equal(rows[0].duration_ms, 300)
})

test('S8 an error never folds into a successful run, and is flagged', () => {
  const rows = foldFeedEvents([
    ev('Bash', 30, 's1', { tool_output: 'ok' }),
    ev('Bash', 20, 's1', { tool_output: 'error: TS2322' }),
    ev('Bash', 10, 's1', { tool_output: 'ok' }),
  ])
  assert.deepEqual(rows.map(r => [r.count, r.error]), [[1, false], [1, true], [1, false]])
})

test('S8 events without a session_id fold by source tag (OpenCode), never when both are missing', () => {
  const untagged = foldFeedEvents([
    { type: 'Done', tool_name: 'Bash', ts: 2 },
    { type: 'Done', tool_name: 'Bash', ts: 1 },
  ])
  assert.deepEqual(untagged.map(r => r.count), [1, 1])
  const oc = foldFeedEvents([
    { type: 'Done', tool_name: 'Read', ts: 3, _src: 'oc' },
    { type: 'Done', tool_name: 'Read', ts: 2, _src: 'oc' },
    { type: 'Done', tool_name: 'Read', ts: 1, _src: 'cc' },
  ] as (TraceEvent & { _src: string })[])
  assert.deepEqual(oc.map(r => r.count), [2, 1])
})

test('S8 error detection ignores a passing "0 failed" summary', () => {
  assert.equal(isErrorEvent(ev('Bash', 1, 's1', { tool_output: 'tests 12 · pass 12 · 0 failed' })), false)
  assert.equal(isErrorEvent(ev('Bash', 1, 's1', { tool_output: '2 failed' })), true)
  assert.equal(isErrorEvent(ev('Read', 1, 's1', { tool_output: 'ENOENT: no such file' })), true)
  assert.equal(isErrorEvent(ev('Read', 1)), false)
  // Claude Code rows from /api/session-events carry the output as tool_response.
  assert.equal(isErrorEvent(ev('Bash', 1, 's1', { tool_response: 'error: TS2322' })), true)
})

test('S8 summarizes a JSON tool input to its main field so the line stays readable', () => {
  assert.equal(summarizeInput('{"command":"npx tsc","description":"Typecheck"}'), 'npx tsc')
  assert.equal(summarizeInput('{"file_path":"/repo/src/a.ts","old_string":"x"}'), '/repo/src/a.ts')
  assert.equal(summarizeInput('{"url":"http://localhost:7337/"}'), 'http://localhost:7337/')
  assert.equal(summarizeInput('{"tabId":7}'), '{"tabId":7}')
  assert.equal(summarizeInput('plain text'), 'plain text')
})

test('feed shows a Skill call by its name and args, not raw JSON', () => {
  assert.equal(summarizeInput('{"skill":"code-review","args":"medium"}'), 'code-review medium')
  assert.equal(summarizeInput('{"skill":"checkpoint"}'), 'checkpoint')
})
