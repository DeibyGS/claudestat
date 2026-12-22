import { test } from 'node:test'
import assert from 'node:assert/strict'
import { layoutSpans } from '../dashboard/src/lib/stepTree'
import type { TraceEvent } from '../dashboard/src/types'

function ev(type: string, tool_name: string, ts: number, extra: Partial<TraceEvent> = {}): TraceEvent {
  return { type, tool_name, ts, ...extra }
}

test('S5 places each finished step on the block timeline from its duration', () => {
  const spans = layoutSpans([
    ev('Done', 'Read', 1_000, { duration_ms: 1_000, tool_input: 'a' }),   // 0 → 1s
    ev('Done', 'Bash', 4_000, { duration_ms: 2_000, tool_input: 'b' }),   // 2s → 4s
  ], { start: 0, end: 4_000, now: 9_999, done: true })
  assert.deepEqual(spans.map(s => [s.tool, s.left, s.width, s.timed]), [
    ['Read', 0, 25, true],
    ['Bash', 50, 50, true],
  ])
})

test('S5 pairs a PreToolUse with its Done (by tool_use_id) and uses it as the start', () => {
  const spans = layoutSpans([
    ev('PreToolUse', 'Grep', 1_000, { tool_use_id: 'x' }),
    ev('PreToolUse', 'Glob', 1_500, { tool_use_id: 'y' }),
    ev('Done', 'Glob', 2_000, { tool_use_id: 'y' }),
    ev('Done', 'Grep', 3_000, { tool_use_id: 'x' }),
  ], { start: 0, end: 4_000, now: 4_000, done: true })
  assert.deepEqual(spans.map(s => [s.start, s.end, s.timed]), [[1_500, 2_000, true], [1_000, 3_000, true]])
})

test('S5 an unpaired PreToolUse in a running block is a running span up to now', () => {
  const spans = layoutSpans([
    ev('Done', 'Read', 1_000, { duration_ms: 500 }),
    ev('PreToolUse', 'Write', 2_000),
  ], { start: 0, now: 4_000, done: false })
  const last = spans.at(-1)!
  assert.equal(last.running, true)
  assert.deepEqual([last.left, last.width], [50, 50])
})

test('S5 a step without timing is a tick at its end, not a guessed bar', () => {
  const [s] = layoutSpans([ev('Done', 'Bash', 2_000)], { start: 0, end: 4_000, now: 4_000, done: true })
  assert.deepEqual([s.timed, s.left, s.width], [false, 50, 0])
})

test('S5 marks errors, agents and skill children', () => {
  const spans = layoutSpans([
    ev('Done', 'Skill', 1_000, { tool_input: '{"skill":"git"}' }),
    ev('Done', 'Bash', 2_000, { skill_parent: 'git', tool_response: 'Error: exit code 1' }),
    ev('Done', 'Agent', 3_000),
  ], { start: 0, end: 3_000, now: 3_000, done: true })
  assert.deepEqual(spans.map(s => [s.tool, s.depth, s.error, s.agent]), [
    ['Skill', 0, false, false],
    ['Bash', 1, true, false],
    ['Agent', 0, false, true],
  ])
})

test('S5 folds consecutive same-tool steps into one row with a count', () => {
  const spans = layoutSpans([
    ev('Done', 'Read', 1_000, { duration_ms: 500 }),
    ev('Done', 'Read', 2_000, { duration_ms: 500 }),
    ev('Done', 'Read', 3_000, { duration_ms: 500, tool_response: 'Error: ENOENT' }),
    ev('Done', 'Bash', 4_000, { duration_ms: 500 }),
  ], { start: 0, end: 4_000, now: 4_000, done: true })
  assert.deepEqual(spans.map(s => [s.tool, s.count, s.start, s.end, s.error]), [
    ['Read', 2, 500, 2_000, false],
    ['Read', 1, 2_500, 3_000, true],   // an error never folds, so it stays visible
    ['Bash', 1, 3_500, 4_000, false],
  ])
  assert.equal(spans[0].event.ts, 2_000)   // the folded row opens its latest call
})

test('S5 an id-less PreToolUse does not take the Done of another identified call', () => {
  const spans = layoutSpans([
    ev('PreToolUse', 'Read', 1_000),
    ev('PreToolUse', 'Read', 1_500, { tool_use_id: 'b' }),
    ev('Done', 'Read', 2_000, { tool_use_id: 'b', tool_response: 'Error: x' }),
  ], { start: 0, now: 4_000, done: false })
  assert.deepEqual(spans.map(s => [s.start, s.end, s.running]), [[1_000, 4_000, true], [1_500, 2_000, false]])
})

test('S5 a block with no tool calls yields no spans', () => {
  assert.deepEqual(layoutSpans([{ type: 'Done', ts: 1 }], { now: 2, done: true }), [])
})
