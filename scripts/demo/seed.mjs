/**
 * seed.mjs — Builds a throwaway HOME with fictional Claude Code / OpenCode data,
 * so the README screenshots never show real projects, prompts or costs.
 *
 * The data goes through the normal pipeline: transcripts are written as JSONL
 * (and an opencode.db) and the daemon ingests them. Only hook-measured data
 * (tool durations, Stop events) is inserted directly, because hooks cannot be
 * replayed in the past.
 *
 * Usage: scripts/demo/run.sh (seeds, starts a daemon, captures, cleans up)
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

const HOME = path.resolve(process.argv[2] ?? '')
const PORT = Number(process.argv[3] ?? 7447)
if (!process.argv[2]) { console.error('Usage: seed.mjs <demo-home> [port]'); process.exit(1) }
if (fs.existsSync(HOME)) { console.error(`${HOME} already exists — pass a new directory`); process.exit(1) }

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR
const NOW = Date.now()

// Deterministic PRNG (mulberry32): the same seed gives the same "history"
let s = 42
const rnd = () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1))
const pick = a => a[int(0, a.length - 1)]
const uuid = () => 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => int(0, 15).toString(16))
const write = (f, c) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, c) }

const OPUS = 'claude-opus-5-5', SONNET = 'claude-sonnet-5-5', HAIKU = 'claude-haiku-5-5'
const PROJECTS = [
  { name: 'acme-api',       weight: 5, model: OPUS,   branch: 'feat/login-rate-limit', files: ['src/routes/login.ts', 'src/middleware/rate-limit.ts', 'src/db/users.ts', 'tests/login.test.ts'], done: 14, pending: ['Rotate refresh tokens', 'Add audit log endpoint'] },
  { name: 'web-storefront', weight: 4, model: SONNET, branch: 'fix/cart-total',        files: ['app/cart/page.tsx', 'components/PriceTag.tsx', 'lib/currency.ts', 'e2e/cart.spec.ts'], done: 21, pending: ['Checkout empty state'] },
  { name: 'ledger-cli',     weight: 2, model: SONNET, branch: 'feat/csv-import',       files: ['src/import.rs', 'src/parser.rs', 'tests/import.rs'], done: 6, pending: ['CSV dialect detection', 'Release 0.4', 'Man page'] },
  { name: 'docs-site',      weight: 2, model: HAIKU,  branch: 'main',                  files: ['docs/quickstart.md', 'docs/api.md', 'astro.config.mjs'], done: 9, pending: [] },
  { name: 'infra',          weight: 1, model: OPUS,   branch: 'chore/upgrade-node',    files: ['terraform/main.tf', '.github/workflows/deploy.yml'], done: 4, pending: ['Staging parity'] },
]
const PROMPTS = [
  'Find why the test is flaky and fix the root cause', 'Add pagination to the list endpoint',
  'Refactor this module so it is easier to test', 'Review the last commit for edge cases',
  'Write a regression test for the bug we just fixed', 'Update the docs to match the new behaviour',
]
const REPLIES = [
  'Found it: the clock was not frozen, so the window rolled over mid-test.',
  'Done. The change is covered by two new tests and the suite is green.',
  'I traced the call path first; the validation lives in the middleware, not the route.',
]
const dirOf = p => path.join(HOME, 'code', p.name)

function toolCall(p, i) {
  const file = path.join(dirOf(p), p.files[i % p.files.length])
  switch (pick(['Read', 'Read', 'Read', 'Grep', 'Bash', 'Bash', 'Edit', 'Edit', 'Glob', 'Write', 'WebSearch', 'mcp__github__get_issue'])) {
    case 'Read':  return ['Read', { file_path: file }, int(20, 180)]
    case 'Grep':  return ['Grep', { pattern: 'rateLimit', path: dirOf(p) }, int(40, 400)]
    case 'Bash':  return ['Bash', { command: pick(['npm test', 'git diff --stat', 'npm run lint', 'npx tsc --noEmit']), description: 'Run a project check' }, int(900, 14_000)]
    case 'Edit':  return ['Edit', { file_path: file, old_string: 'a', new_string: 'b' }, int(30, 200)]
    case 'Write': return ['Write', { file_path: file, content: 'x' }, int(30, 200)]
    case 'Glob':  return ['Glob', { pattern: 'src/**/*.ts' }, int(20, 90)]
    case 'WebSearch': return ['WebSearch', { query: 'http 429 retry-after semantics' }, int(1500, 5000)]
    default:      return ['mcp__github__get_issue', { number: int(10, 240) }, int(300, 1200)]
  }
}

const events = []   // rows a hook would have written
function transcript({ id, project, model, start = 0, end, prompts, sub, ctx = int(18_000, 30_000) }) {
  const cwd = dirOf(project), lines = [], firstEvent = events.length
  let t = start
  const base = () => ({ sessionId: id, cwd, gitBranch: project.branch, timestamp: t, isSidechain: !!sub })
  events.push({ id, type: 'SessionStart', ts: start, cwd })
  for (const { text, tools, reply } of prompts) {
    lines.push({ ...base(), type: 'user', message: { role: 'user', content: text } })
    const call = content => {
      const grow = int(700, 2600)
      const msg = { id: `msg_${uuid().replace(/-/g, '').slice(0, 20)}`, role: 'assistant', model, content,
        stop_reason: content.some(c => c.type === 'tool_use') ? 'tool_use' : 'end_turn',
        usage: { input_tokens: int(3, 40), output_tokens: int(220, 1500), cache_read_input_tokens: ctx, cache_creation_input_tokens: grow } }
      ctx += grow
      lines.push({ ...base(), type: 'assistant', message: msg })
    }
    for (const [name, input, ms] of tools) {
      t += int(2_000, 9_000)
      const tid = `toolu_${uuid().replace(/-/g, '').slice(0, 22)}`
      const content = [{ type: 'tool_use', id: tid, name, input }]
      if (rnd() < 0.3) content.unshift({ type: 'thinking', thinking: 'x'.repeat(int(400, 2400)) })
      call(content)
      events.push({ id, type: 'Done', tool: name, input: JSON.stringify(input), ts: t, ms, ext: tid, cwd, resp: 'ok' })
      t += ms
      const edits = name === 'Edit' || name === 'Write'
      lines.push({ ...base(), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: 'ok' }] },
        ...(edits && { toolUseResult: { type: 'update', structuredPatch: [{ lines: [...Array(int(3, 28)).fill('+ line'), ...Array(int(0, 9)).fill('- line')] }] } }) })
    }
    if (reply) {
      t += int(2_000, 8_000)
      call([{ type: 'text', text: reply }])
      events.push({ id, type: 'Stop', input: reply, ts: t + 200, cwd })
      t += int(1, 5) * MIN
    }
  }
  // Live sessions are given by their end, so the last call always looks recent
  const shift = end ? end - Math.max(...lines.map(l => l.timestamp)) : 0
  for (const e of events.slice(firstEvent)) e.ts += shift
  for (const l of lines) l.timestamp = new Date(l.timestamp + shift).toISOString()
  t += shift
  const enc = cwd.replace(/[/\\:]/g, '-')
  const file = path.join(HOME, '.claude/projects', enc, sub ? `${sub}/subagents/${id}.jsonl` : `${id}.jsonl`)
  write(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
  fs.utimesSync(file, new Date(t), new Date(t))
}

// ── Projects on disk (git repo + HANDOFF.md so the Projects view has progress) ──
for (const p of PROJECTS) {
  const d = dirOf(p)
  for (const f of p.files) write(path.join(d, f), '// demo\n')
  write(path.join(d, 'package.json'), JSON.stringify({ name: p.name }))
  write(path.join(d, 'HANDOFF.md'), `# ${p.name}\n\n## Completed\n${'- [x] Done\n'.repeat(p.done)}\n## Pending Tasks\n${p.pending.map(x => `- [ ] ${x}\n`).join('')}`)
  const old = new Date(NOW - 120 * DAY)   // "last seen" must come from the sessions, not from this file
  fs.utimesSync(path.join(d, 'HANDOFF.md'), old, old)
  const git = (...a) => execFileSync('git', ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: d, stdio: 'ignore' })
  git('init', '-b', p.branch); git('add', '.'); git('commit', '-m', 'Initial commit')
}

// ── A small ~/.claude for the System view ──
for (const [n, d] of [['code-reviewer', 'Reviews a diff for correctness bugs'], ['test-writer', 'Writes the minimal test set for a change'], ['explorer', 'Read-only codebase search']])
  write(path.join(HOME, '.claude/agents', `${n}.md`), `---\nname: ${n}\ndescription: ${d}\nmodel: sonnet\n---\n\n${d}.\n`)
for (const n of ['commit', 'release', 'review']) write(path.join(HOME, '.claude/commands', `${n}.md`), `---\ndescription: ${n} workflow\n---\n\nRun the ${n} workflow.\n`)
write(path.join(HOME, '.claude/CLAUDE.md'), '# Global instructions\n\n- Prefer small, tested changes.\n'.repeat(12))
const hook = e => [{ matcher: '', hooks: [{ type: 'command', command: `node ~/.claudestat/hooks/event.js ${e}` }] }]
write(path.join(HOME, '.claude/settings.json'), JSON.stringify({ model: 'opus', hooks: Object.fromEntries(['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'].map(e => [e, hook(e)])) }, null, 2))

// ── History: denser in the last weeks, quieter on weekends ──
const weighted = PROJECTS.flatMap(p => Array(p.weight).fill(p))
for (let d = 300; d >= 1; d--) {
  const day = new Date(NOW - d * DAY)
  const weekend = [0, 6].includes(day.getDay())
  let n = d > 200 ? int(0, 1) : d > 60 ? int(0, 2) : int(1, 4)
  if (weekend) n = rnd() < 0.3 ? 1 : 0
  for (let k = 0; k < n; k++) {
    const project = pick(weighted)
    day.setHours(9 + k * 3, int(0, 50), int(0, 59))
    transcript({ id: uuid(), project, model: rnd() < 0.75 ? project.model : pick([OPUS, SONNET, HAIKU]), start: day.getTime(),
      prompts: Array.from({ length: int(3, 7) }, () => ({ text: pick(PROMPTS), reply: pick(REPLIES), tools: Array.from({ length: int(3, 9) }, (_, i) => toolCall(project, i)) })) })
  }
}

// Two sessions earlier in the current 5h cycle
for (const [p, ago] of [[PROJECTS[3], 135], [PROJECTS[0], 85]])
  transcript({ id: uuid(), project: p, model: p.model, start: NOW - ago * MIN,
    prompts: Array.from({ length: 5 }, () => ({ text: pick(PROMPTS), reply: pick(REPLIES), tools: Array.from({ length: 8 }, (_, i) => toolCall(p, i)) })) })

// ── Live now: one main session with a sub-agent, one second Claude Code session, one OpenCode ──
const [api, web, ledger] = PROJECTS
const f = (p, i) => path.join(dirOf(p), p.files[i])
const liveId = uuid()
transcript({ id: liveId, project: api, model: OPUS, end: NOW, ctx: 40_000, prompts: [
  { text: 'Where do we validate login attempts today?', reply: 'Validation lives in `src/routes/login.ts`; nothing limits repeated attempts yet.', tools: [
    ['Grep', { pattern: 'login', path: dirOf(api) }, 210], ['Read', { file_path: f(api, 0) }, 60], ['Read', { file_path: f(api, 2) }, 48]] },
  { text: 'Add rate limiting to /login: 5 attempts per minute per IP', reply: 'Added a sliding-window limiter and wired it to `/login`. It returns 429 with a `Retry-After` header.', tools: [
    ['Agent', { description: 'Find existing middleware', subagent_type: 'explorer', prompt: 'List the middleware already in use' }, 41_000],
    ['Write', { file_path: f(api, 1), content: 'export const rateLimit = …' }, 90], ['Edit', { file_path: f(api, 0), old_string: 'router.post(', new_string: 'router.post(rateLimit, ' }, 70],
    ['Bash', { command: 'npx tsc --noEmit', description: 'Type-check the project' }, 6200]] },
  { text: 'Make the limit configurable per route', reply: 'The limiter now takes `{ max, windowMs }`, with the login values as defaults.', tools: [
    ['Read', { file_path: f(api, 1) }, 44], ['Edit', { file_path: f(api, 1), old_string: 'max = 5', new_string: '{ max = 5 }' }, 72], ['Edit', { file_path: f(api, 0), old_string: 'rateLimit', new_string: 'rateLimit({ max: 5 })' }, 68], ['Bash', { command: 'npx tsc --noEmit', description: 'Type-check the project' }, 5900]] },
  { text: 'Check the 429 response against the HTTP spec', reply: '`Retry-After` accepts seconds, so the header is valid as sent.', tools: [
    ['WebSearch', { query: 'http 429 retry-after semantics' }, 2600], ['Read', { file_path: f(api, 0) }, 51]] },
  { text: 'Now cover it with tests and run the suite', tools: [
    ['Read', { file_path: f(api, 3) }, 55], ['Edit', { file_path: f(api, 3), old_string: '})', new_string: 'test(…)' }, 80],
    ['Bash', { command: 'npm test -- login', description: 'Run the login tests' }, 8400], ['Edit', { file_path: f(api, 1), old_string: '60', new_string: '60_000' }, 66],
    ['Bash', { command: 'npm test', description: 'Run the full suite' }, 12_300]] },
] })
const spawn = events.find(e => e.id === liveId && e.tool === 'Agent')
transcript({ id: `agent-${uuid().slice(0, 13)}`, project: api, model: HAIKU, end: spawn.ts + spawn.ms, sub: liveId, ctx: 9_000, prompts: [
  { text: 'List the middleware already in use', reply: 'Three middlewares: auth, cors and request-id.', tools: [['Glob', { pattern: 'src/middleware/*.ts' }, 30], ['Read', { file_path: f(api, 1) }, 40]] }] })
transcript({ id: uuid(), project: web, model: SONNET, end: NOW - 3 * MIN, ctx: 52_000, prompts: [
  { text: 'Cart total is off by one cent with discounts', reply: 'Rounding happened per line. It now rounds once, on the total.', tools: [
    ['Grep', { pattern: 'toFixed', path: dirOf(web) }, 190], ['Read', { file_path: f(web, 2) }, 52], ['Edit', { file_path: f(web, 2), old_string: 'a', new_string: 'b' }, 75], ['Bash', { command: 'npx playwright test cart', description: 'Run the cart e2e test' }, 11_800]] }] })

// ── OpenCode v2 database ──
const ocFile = path.join(HOME, '.local/share/opencode/opencode.db')
fs.mkdirSync(path.dirname(ocFile), { recursive: true })
const oc = new DatabaseSync(ocFile)
oc.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, model TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_busy INTEGER, time_idle INTEGER);
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);`)
function ocSession(project, start, text, tools, live) {
  const id = `ses_${uuid().replace(/-/g, '').slice(0, 20)}`, rows = [[{ time: { created: start }, text }, 'user', start]]
  const tot = { cost: 0, input: 0, output: 0, read: 0, write: 0 }
  let t = start, ctx = 14_000
  for (const [name, input, ms] of tools) {
    t += int(3_000, 9_000)
    const u = { input: int(400, 1800), output: int(200, 900), read: ctx, write: 0 }; ctx += int(1500, 4000)
    const cost = (u.input * 0.28 + u.output * 0.42 + u.read * 0.028) / 1e6 * 6
    tot.cost += cost; for (const k of ['input', 'output', 'read']) tot[k] += u[k]
    rows.push([{ time: { created: t, completed: t + ms }, cost, content: [{ type: 'tool', id: `call_${rows.length}`, name, state: { status: 'completed', input, content: [{ type: 'text', text: 'ok' }] }, time: { created: t, ran: t, completed: t + ms } }], tokens: { input: u.input, output: u.output, reasoning: 0, cache: { read: u.read, write: 0 } } }, 'assistant', t])
    t += ms
  }
  oc.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?)').run(id, dirOf(project), JSON.stringify({ id: 'deepseek-v4-flash', providerID: 'opencode' }), tot.cost, tot.input, tot.output, tot.read, 0, start, t, live ? t : start, live ? start : t)
  rows.forEach(([data, type, ts], i) => oc.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run(`${id}_m${i}`, id, type, i, ts, JSON.stringify(data)))
}
const ocTools = p => Array.from({ length: int(8, 24) }, (_, i) => [pick(['read', 'edit', 'bash', 'grep']), { filePath: path.join(dirOf(p), p.files[i % p.files.length]) }, int(60, 5000)])
for (let d = 6; d >= 1; d--) ocSession(pick([ledger, web]), NOW - d * DAY + int(0, 4) * HOUR, pick(PROMPTS), ocTools(ledger))
ocSession(ledger, NOW - 2 * MIN, 'Import transactions from a CSV file', ocTools(ledger).slice(0, 9), true)
oc.close()

// ── claudestat's own state ──
write(path.join(HOME, '.claudestat/config.json'), JSON.stringify({ port: PORT, plan: 'max5', alertsEnabled: false }, null, 2))
// Far-future ts: keeps this demo quota "fresh", so the daemon never calls the usage API
write(path.join(HOME, '.claudestat/api-cache.json'), JSON.stringify({ cyclePct: 41, weeklyPctAll: 28, cycleResetAt: NOW + 2.6 * HOUR, ts: NOW + DAY }))
// Stubs shadow the real binaries: no keychain read, no desktop notifications, no GitHub calls
for (const bin of ['security', 'osascript', 'gh']) { write(path.join(HOME, 'bin', bin), '#!/bin/sh\nexit 1\n'); fs.chmodSync(path.join(HOME, 'bin', bin), 0o755) }

// Importing the compiled db module creates the schema at the current version
const dbFile = path.join(HOME, '.claudestat/events.db')
process.env.CLAUDESTAT_DB_PATH = dbFile
process.env.CLAUDESTAT_DATA_DIR = path.join(HOME, '.claudestat')
createRequire(import.meta.url)('../../dist/db.js')
const db = new DatabaseSync(dbFile)
db.exec('BEGIN')
const insS = db.prepare(`INSERT OR IGNORE INTO sessions (id, cwd, started_at, last_event_at, source) VALUES (?,?,?,?,'claude-code')`)
const insE = db.prepare(`INSERT INTO events (session_id, type, tool_name, tool_input, tool_response, ts, cwd, duration_ms, source, external_id) VALUES (?,?,?,?,?,?,?,?,'claude-code',?)`)
for (const e of events) {
  insS.run(e.id, e.cwd, e.ts, e.ts)
  insE.run(e.id, e.type, e.tool ?? null, e.input ?? null, e.resp ?? null, e.ts, e.cwd, e.ms ?? null, e.ext ?? null)
}
db.exec('COMMIT'); db.close()
console.log(`${liveId} ${dirOf(api)}`)   // run.sh needs them to simulate a running call
