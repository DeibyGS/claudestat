/**
 * db.ts — Capa de acceso a SQLite (node:sqlite)
 *
 * Por qué node:sqlite sobre better-sqlite3:
 * - Integrado en Node 22.13+, sin compilación nativa
 * - Cross-platform sin configuración extra
 * - API síncrona igual de rápida para uso local
 *
 * El warning "ExperimentalWarning" se suprime en index.ts.
 */

import { DatabaseSync } from 'node:sqlite'
import path from 'path'
import fs from 'fs'
import { getClaudestatDir } from './paths'
import { CYCLE_MS } from './quota-tracker'
import { retentionCutoff } from './config'

export const CLAUDESTAT_DIR = getClaudestatDir()
const DB_PATH = process.env.CLAUDESTAT_DB_PATH ?? path.join(CLAUDESTAT_DIR, 'events.db')

fs.mkdirSync(CLAUDESTAT_DIR, { recursive: true })

const db = new DatabaseSync(DB_PATH)
const BUSY_TIMEOUT_MS    = 5_000
const UPGRADE_TIMEOUT_MS = 60_000  // another process may be upgrading a large database

db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`)
enableWal()

/** SQLite does not apply busy_timeout to the switch to WAL, so processes that
 *  create the database at the same time have to retry it themselves. */
function enableWal() {
  const deadline = Date.now() + BUSY_TIMEOUT_MS
  for (;;) {
    try {
      db.prepare('PRAGMA journal_mode=WAL').get()
      return
    } catch (err) {
      if (!/database is locked/i.test((err as Error).message) || Date.now() > deadline) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)  // synchronous 20 ms sleep
    }
  }
}

// ─── Tool response size cap ────────────────────────────────────────────────────

export const TOOL_RESPONSE_MAX_BYTES = 8192

export function capToolResponse(raw: string): string {
  if (Buffer.byteLength(raw, 'utf8') <= TOOL_RESPONSE_MAX_BYTES) return raw
  const buf = Buffer.from(raw, 'utf8').subarray(0, TOOL_RESPONSE_MAX_BYTES)
  return buf.toString('utf8') + `…[truncated: ${raw.length} chars]`
}

// ─── Base tables (idempotent — safe on every start) ───────────────────────────

// meta must exist before runMigrations reads schema_version
db.exec(`
  CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )
`)

db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    id                     TEXT    PRIMARY KEY,
    cwd                    TEXT,
    project_path           TEXT,
    started_at             INTEGER NOT NULL,
    last_event_at          INTEGER,
    total_cost_usd         REAL    DEFAULT 0,
    total_input_tokens     INTEGER DEFAULT 0,
    total_output_tokens    INTEGER DEFAULT 0,
    total_cache_read       INTEGER DEFAULT 0,
    total_cache_creation   INTEGER DEFAULT 0,
    efficiency_score       INTEGER DEFAULT 100,
    loops_detected         INTEGER DEFAULT 0,
    ai_summary             TEXT
  );

  CREATE TABLE IF NOT EXISTS events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id    TEXT    NOT NULL,
    type          TEXT    NOT NULL,
    tool_name     TEXT,
    tool_input    TEXT,
    tool_response TEXT,
    ts            INTEGER NOT NULL,
    cwd           TEXT,
    duration_ms   INTEGER,
    FOREIGN KEY (session_id) REFERENCES sessions(id)
  );
`)

// ─── Schema migrations ─────────────────────────────────────────────────────────
// Tracked by meta.schema_version. All pending migrations run in one transaction:
// they all land or none does. Up to v35 every statement must be safe to run again
// (see REPAIR_VERSION); later migrations run exactly once.
// Statements are split on ";", so no literal or SQL comment may contain one.

/**
 * Read model for cost aggregates: every session row, plus billable_cost_usd = 0
 * for a Claude Code sub-agent (`agent-*`, parent taken from its JSONL path)
 * whose parent's cost-state already covers it — no double count. Top-level
 * sessions keep their cost even if the cwd heuristic linked them to a parent.
 * Tokens and counts are untouched: sub-agent usage is real, only its $ is shared.
 */
const BILLABLE_SESSIONS_VIEW = `
  CREATE VIEW IF NOT EXISTS billable_sessions AS
  SELECT s.*,
         CASE WHEN s.id LIKE 'agent-%' AND p.cost_source = 'cost-state' THEN 0
              ELSE s.total_cost_usd END AS billable_cost_usd
  FROM sessions s
  LEFT JOIN sessions p ON p.id = s.parent_session_id
`

const MIGRATIONS: Array<{ version: number; sql: string }> = [
  { version: 1, sql: `ALTER TABLE sessions ADD COLUMN project_path TEXT` },
  { version: 2, sql: `ALTER TABLE sessions ADD COLUMN ai_summary TEXT` },
  { version: 3, sql: `CREATE TABLE IF NOT EXISTS weekly_reports (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    date            TEXT    NOT NULL UNIQUE,
    report_markdown TEXT    NOT NULL,
    created_at      TEXT    DEFAULT (datetime('now'))
  )` },
  { version: 4, sql: `ALTER TABLE sessions ADD COLUMN dominant_model TEXT` },
  { version: 5, sql: `ALTER TABLE events ADD COLUMN skill_parent TEXT` },
  { version: 6, sql: `ALTER TABLE sessions ADD COLUMN parent_session_id TEXT` },
  { version: 7, sql: `ALTER TABLE sessions ADD COLUMN source TEXT DEFAULT 'claude-code'` },
  { version: 8,  sql: `ALTER TABLE events ADD COLUMN source TEXT DEFAULT 'claude-code'` },
  { version: 9,  sql: `ALTER TABLE sessions ADD COLUMN exact_retries INTEGER DEFAULT 0` },
  { version: 10, sql: `ALTER TABLE sessions ADD COLUMN error_rate REAL DEFAULT 0` },
  { version: 11, sql: `ALTER TABLE sessions ADD COLUMN file_churn_score REAL DEFAULT 0` },
  { version: 12, sql: `ALTER TABLE sessions ADD COLUMN seq_cycle_count INTEGER DEFAULT 0` },
  { version: 13, sql: `ALTER TABLE sessions ADD COLUMN avg_output_chars INTEGER DEFAULT 0` },
  { version: 14, sql: `ALTER TABLE sessions ADD COLUMN error_block_count INTEGER DEFAULT 0` },
  { version: 15, sql: `CREATE TABLE IF NOT EXISTS assistant_turns (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id   TEXT    NOT NULL,
    turn_index   INTEGER NOT NULL,
    ts           INTEGER,
    text_preview TEXT,
    tool_calls   TEXT,
    error_count  INTEGER DEFAULT 0,
    output_chars INTEGER DEFAULT 0,
    UNIQUE(session_id, turn_index) ON CONFLICT REPLACE
  )` },
  { version: 16, sql: `ALTER TABLE sessions ADD COLUMN semantic_loop_count INTEGER DEFAULT 0` },
  { version: 17, sql: `ALTER TABLE assistant_turns ADD COLUMN context_used INTEGER DEFAULT 0` },
  { version: 18, sql: `
    CREATE TABLE IF NOT EXISTS file_intents (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      tool           TEXT    NOT NULL,
      session_id     TEXT    NOT NULL,
      task_desc      TEXT,
      status         TEXT    NOT NULL DEFAULT 'active',
      acquired_at    INTEGER NOT NULL,
      released_at    INTEGER,
      last_heartbeat INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_intents_status ON file_intents(status);
  ` },
  { version: 19, sql: `
    CREATE TABLE IF NOT EXISTS file_intent_files (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      intent_id    INTEGER NOT NULL REFERENCES file_intents(id) ON DELETE CASCADE,
      file_path    TEXT    NOT NULL,
      operation    TEXT    NOT NULL DEFAULT 'write',
      line_start   INTEGER,
      line_end     INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_intent_files_path ON file_intent_files(file_path);
  ` },
  { version: 20, sql: `ALTER TABLE events ADD COLUMN external_id TEXT` },
  // The UPDATE only matters in a repair: without the index, duplicates could get
  // in. The first event keeps the id; the others stay, without one.
  { version: 21, sql: `
    UPDATE events SET external_id = NULL
    WHERE external_id IS NOT NULL
      AND id NOT IN (SELECT MIN(id) FROM events WHERE external_id IS NOT NULL GROUP BY session_id, external_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_events_ext ON events(session_id, external_id) WHERE external_id IS NOT NULL
  ` },
  { version: 22, sql: `ALTER TABLE sessions ADD COLUMN context_used INTEGER DEFAULT 0` },
  { version: 23, sql: `ALTER TABLE sessions ADD COLUMN context_window INTEGER DEFAULT 0` },
  { version: 24, sql: `
    CREATE TABLE IF NOT EXISTS orchestration_runs (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      run_key       TEXT    NOT NULL UNIQUE,
      project_path  TEXT    NOT NULL,
      project_name  TEXT,
      goal          TEXT,
      status        TEXT    NOT NULL DEFAULT 'active',
      total_cycles  INTEGER DEFAULT 0,
      started_at    TEXT    NOT NULL,
      ended_at      TEXT,
      metrics_json  TEXT,
      snapshot_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_orch_runs_project ON orchestration_runs(project_path);
  ` },
  { version: 25, sql: `
    CREATE TABLE IF NOT EXISTS orch_cycle_traces (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      run_key     TEXT    NOT NULL,
      cycle_index INTEGER NOT NULL,
      trace_json  TEXT    NOT NULL DEFAULT '{}',
      frozen_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE(run_key, cycle_index) ON CONFLICT REPLACE
    );
  ` },
  { version: 26, sql: `
    ALTER TABLE assistant_turns ADD COLUMN model         TEXT;
    ALTER TABLE assistant_turns ADD COLUMN effort         TEXT;
    ALTER TABLE assistant_turns ADD COLUMN stop_reason    TEXT;
    ALTER TABLE assistant_turns ADD COLUMN stop_sequence  TEXT
  ` },
  // 'cost-state' when total_cost_usd is Claude Code's own session total (which
  // already includes its sub-agents), 'computed' when summed from usage lines.
  { version: 27, sql: `ALTER TABLE sessions ADD COLUMN cost_source TEXT` },
  { version: 28, sql: BILLABLE_SESSIONS_VIEW },
  // OpenCode: 'subscription' | 'api' | 'free', plus what the same tokens would
  // cost at the provider's API price (NULL when the catalog has no price).
  { version: 29, sql: `
    ALTER TABLE sessions ADD COLUMN billing TEXT;
    ALTER TABLE sessions ADD COLUMN api_equivalent_usd REAL
  ` },
  // v28's view also zeroed top-level sessions mislinked by the cwd heuristic
  { version: 30, sql: `DROP VIEW IF EXISTS billable_sessions; ${BILLABLE_SESSIONS_VIEW}` },
  // CC branch from the JSONL `gitBranch`; external_id lookups without session_id
  // (a tool_use id is global: a sub-agent's call may reach the hook under its parent)
  { version: 31, sql: `
    ALTER TABLE sessions ADD COLUMN git_branch TEXT;
    CREATE INDEX IF NOT EXISTS idx_events_external ON events(external_id) WHERE external_id IS NOT NULL;
    DROP VIEW IF EXISTS billable_sessions; ${BILLABLE_SESSIONS_VIEW}
  ` },
  // OpenCode provider label from session_v2.model.providerID (e.g. "ChatGPT", "OpenCode Go/Zen")
  { version: 32, sql: `
    ALTER TABLE sessions ADD COLUMN provider TEXT;
    DROP VIEW IF EXISTS billable_sessions; ${BILLABLE_SESSIONS_VIEW}
  ` },
  // live-tab-v2 S1-S5: per-turn cost/usage, lines changed, API vs tool time,
  // thinking estimate, and session compactions (CC compact_boundary / OC parts).
  { version: 33, sql: `
    ALTER TABLE assistant_turns ADD COLUMN cost_usd            REAL;
    ALTER TABLE assistant_turns ADD COLUMN input_tokens        INTEGER;
    ALTER TABLE assistant_turns ADD COLUMN output_tokens       INTEGER;
    ALTER TABLE assistant_turns ADD COLUMN cache_read          INTEGER;
    ALTER TABLE assistant_turns ADD COLUMN cache_creation      INTEGER;
    ALTER TABLE assistant_turns ADD COLUMN priced              INTEGER DEFAULT 0;
    ALTER TABLE assistant_turns ADD COLUMN lines_added         INTEGER DEFAULT 0;
    ALTER TABLE assistant_turns ADD COLUMN lines_removed       INTEGER DEFAULT 0;
    ALTER TABLE assistant_turns ADD COLUMN api_ms              INTEGER DEFAULT 0;
    ALTER TABLE assistant_turns ADD COLUMN tool_ms             INTEGER DEFAULT 0;
    ALTER TABLE assistant_turns ADD COLUMN thinking_tokens_est INTEGER;
    CREATE INDEX IF NOT EXISTS idx_assistant_turns_ts ON assistant_turns(ts);
    CREATE TABLE IF NOT EXISTS compactions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT    NOT NULL,
      ts         INTEGER NOT NULL,
      trigger    TEXT,
      pre_tokens INTEGER,
      UNIQUE(session_id, ts) ON CONFLICT REPLACE
    );
    CREATE INDEX IF NOT EXISTS idx_compactions_session ON compactions(session_id);
  ` },
  // live-polish S7: JSON array of paths edited by successful Edit/MultiEdit/Write;
  // NULL when the source has no patch data (OpenCode).
  { version: 34, sql: `ALTER TABLE assistant_turns ADD COLUMN files_touched TEXT` },
  // The repair pass (see REPAIR_VERSION). These indexes speed up getRecentSessions;
  // they come last because an old database gets project_path from v1.
  { version: 35, sql: `
    CREATE INDEX IF NOT EXISTS idx_events_session_type ON events(session_id, type);
    CREATE INDEX IF NOT EXISTS idx_events_tool         ON events(session_id, tool_name);
    CREATE INDEX IF NOT EXISTS idx_sessions_started    ON sessions(started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_project    ON sessions(project_path)
  ` },
]

/**
 * Up to v34 a failed migration was still recorded as done, so a database stamped
 * with an older version may lack any piece. Those replay every migration once.
 */
const REPAIR_VERSION = 35
const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version

function schemaVersion(): number {
  const row = db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as { value: string } | undefined
  return row ? parseInt(row.value, 10) || 0 : 0
}

/** Runs each statement on its own, so an existing column does not skip the rest. */
function applyMigration(sql: string) {
  for (const statement of sql.split(';')) {
    if (!statement.trim()) continue
    try {
      db.exec(statement)
    } catch (err) {
      // SQLite undoes only the failed statement; the transaction goes on
      if (!/duplicate column name/i.test((err as Error).message)) throw err
    }
  }
}

function runMigrations() {
  if (schemaVersion() >= LATEST_VERSION) return

  let step = 'start'
  db.exec(`PRAGMA busy_timeout=${UPGRADE_TIMEOUT_MS}`)
  try {
    // IMMEDIATE takes the write lock now, so processes starting together queue up
    db.exec('BEGIN IMMEDIATE')
    const current = schemaVersion()  // again: another process may have just migrated
    const done    = current < REPAIR_VERSION ? 0 : current
    if (current < LATEST_VERSION) {
      for (const m of MIGRATIONS) {
        if (m.version <= done) continue
        step = `migration ${m.version}`
        applyMigration(m.sql)
      }
      step = 'commit'
      db.prepare(`INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(LATEST_VERSION))
    }
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* BEGIN failed, or SQLite already rolled back */ }
    throw new Error(`claudestat could not upgrade its database: ${step} failed (${(err as Error).message}). Your data was not changed. Database: ${DB_PATH}`)
  } finally {
    db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`)
  }
}

runMigrations()  // must run before stmts — some queries reference migrated columns

// ─── Interfaces ───────────────────────────────────────────────────────────────

export interface SessionRow {
  id: string
  cwd?: string
  project_path?: string
  started_at: number
  last_event_at?: number
  total_cost_usd?: number
  total_input_tokens?: number
  total_output_tokens?: number
  total_cache_read?: number
  total_cache_creation?: number
  efficiency_score?: number
  loops_detected?: number
  ai_summary?: string
  dominant_model?: string
  parent_session_id?: string
  git_branch?: string | null
  billing?: BillingKind | null
  api_equivalent_usd?: number | null
  provider?: string | null
  /** Only on rows read from billable_sessions: 0 when the parent's cost-state covers this session. Use for sums. */
  billable_cost_usd?: number

  source?: string
  exact_retries?: number
  error_rate?: number
  file_churn_score?: number
  seq_cycle_count?: number
  avg_output_chars?: number
  error_block_count?: number
  semantic_loop_count?: number
  context_used?: number
  context_window?: number
}

export interface AssistantTurnRow {
  turn_index: number
  ts?: number
  text_preview?: string
  tool_calls?: string[]
  error_count: number
  output_chars: number
  context_used: number
  model?: string
  effort?: string
  stop_reason?: string
  stop_sequence?: string
  /** S1: null/priced=0 when the model has no price in the #94 table — never a $0 or estimated cost. */
  cost_usd?: number | null
  input_tokens?: number
  output_tokens?: number
  cache_read?: number
  cache_creation?: number
  priced?: boolean
  /** S2: from successful Edit/MultiEdit/Write only; 0 on a failed edit. null when the source (e.g. OC) has no patch data at all — see S6. */
  lines_added?: number | null
  lines_removed?: number | null
  /** S3: ms, clamped to >=0; missing timestamps contribute 0. */
  api_ms?: number
  tool_ms?: number
  /** S4: ceil(chars/4) of non-empty `thinking` blocks; undefined when none/redacted (render "—"). */
  thinking_tokens_est?: number
  /** live-polish S7: paths of successful Edit/MultiEdit/Write; undefined when the source has no patch data (OC). */
  files_touched?: string[]
}

export interface CompactionRow {
  ts: number
  trigger?: string
  pre_tokens?: number
}

export interface EventRow {
  id?: number
  session_id: string
  type: string
  tool_name?: string
  tool_input?: string
  tool_response?: string
  ts: number
  cwd?: string
  duration_ms?: number
  skill_parent?: string
  source?: string
  external_id?: string   // CC tool_use id / OC part id — dedup key across hook and JSONL
}

/** A tool_use block read from a Claude Code JSONL (S6 fallback when hooks are off). */
export interface JsonlToolUse {
  id:    string
  name:  string
  input: string   // JSON of tool_use.input
  ts:    number
}

export interface BlockCostEntry {
  inputUsd:      number
  outputUsd:     number
  totalUsd:      number
  inputTokens:   number
  outputTokens:  number
  cacheRead?:    number
  cacheCreate?:  number
  context_used?:   number
  context_window?: number
  apiEquivalentUsd?: number | null  // OpenCode: API price of this step's tokens (null = not in catalog)
  // Time anchors (ms) that let the dashboard match a cost to its block by time, not position
  startTs?: number  // CC history: prompt that opened the block · OC: step start
  endTs?:   number  // last API call counted in the entry
}

/** 'subscription' = provider reported $0; 'api' = provider reported a cost; 'free' = $0 model. */
export type BillingKind = 'subscription' | 'api' | 'free'

export interface CostUpdate {
  input_tokens: number
  output_tokens: number
  cache_read: number
  cache_creation: number
  cost_usd: number
  context_used: number    // tokens del último request (≈ contexto activo actual)
  context_window: number  // tamaño máximo del modelo (ej: 200000)
  lastEntry?: BlockCostEntry  // costo desglosado del último request (para block_cost SSE)
  lastModel?: string          // modelo del último request (para mostrar en header)
  firstTs?: number            // timestamp ms del primer mensaje assistant (para detectar sub-agentes)
  lastTs?: number             // timestamp ms del último mensaje assistant (para last_event_at de sub-agentes)
  parentSessionId?: string    // CC sub-agent: parent id taken from <parentId>/subagents/agent-*.jsonl
  costSource?: 'cost-state' | 'computed'  // where cost_usd came from (cost-state already includes sub-agents)
  billing?: BillingKind              // OpenCode only (see BillingKind)
  apiEquivalentUsd?: number | null   // OpenCode: same tokens at the catalog API price (null = unknown)
  provider?: string                  // OpenCode: provider label (see ocProviderLabel)
  ocState?: 'working' | 'idle'       // OpenCode: from session_v2.time_busy/time_idle
  cwd?: string                       // CC: latest `cwd` seen in the JSONL
  gitBranch?: string                 // CC: latest `gitBranch` in the JSONL · OC: `git` on the session directory
  toolResults?: { id: string; ts: number }[]   // CC: tool_result blocks new since the previous poll
  toolUses?: JsonlToolUse[]          // CC: tool_use blocks new since the previous poll
}

export interface BillingBlock {
  block_start:    number
  block_end:      number
  sessions:       number
  total_cost_usd: number
  total_tokens:   number
  is_current:     boolean
}

export interface DailyActivity {
  date:         string
  cost_usd:     number
  total_tokens: number
  tool_calls:   number
}

export interface DailySummary {
  today_cost: number
  today_sessions: number
  today_tokens: number
  today_top_tool: string
  today_top_tool_pct: number
  vs_yesterday_cost_pct: number | null
  vs_yesterday_sessions_delta: number | null
  vs_7d_avg_cost_pct: number | null
  weekly_pace_cost: number
}

export interface OrchRunRow {
  id:            number
  run_key:       string
  project_path:  string
  project_name:  string | null
  goal:          string | null
  status:        string
  total_cycles:  number
  started_at:    string
  ended_at:      string | null
  metrics_json:  string | null
  snapshot_json: string | null
}

// ─── Prepared statements (se compilan una vez al iniciar) ─────────────────────

const stmts = {
  upsertSession: db.prepare(`
    INSERT INTO sessions (id, cwd, started_at, last_event_at, source)
    VALUES (?, ?, ?, ?, COALESCE(?, 'claude-code'))
    ON CONFLICT(id) DO UPDATE SET
      last_event_at = excluded.last_event_at,
      source = COALESCE(excluded.source, source)
  `),

  insertSessionIfAbsent: db.prepare(`
    INSERT OR IGNORE INTO sessions (id, cwd, started_at, last_event_at, source)
    VALUES (?, ?, ?, ?, COALESCE(?, 'claude-code'))
  `),

  updateSessionCost: db.prepare(`
    UPDATE sessions SET
      total_cost_usd       = ?,
      total_input_tokens   = ?,
      total_output_tokens  = ?,
      total_cache_read     = ?,
      total_cache_creation = ?,
      efficiency_score     = ?,
      loops_detected       = ?,
      dominant_model       = ?,
      exact_retries        = ?,
      error_rate           = ?,
      file_churn_score     = ?,
      seq_cycle_count      = ?,
      context_used         = ?,
      context_window       = ?,
      cost_source          = COALESCE(?, cost_source)
    WHERE id = ?
  `),

  purgeEvents: db.prepare(`DELETE FROM events WHERE ts < ?`),
  purgeTurns:  db.prepare(`DELETE FROM assistant_turns WHERE ts < ?`),

  // A row whose external_id (CC tool_use id) is already stored is skipped
  insertEvent: db.prepare(`
    INSERT INTO events (session_id, type, tool_name, tool_input, ts, cwd, skill_parent, source, external_id)
    SELECT @session_id, @type, @tool_name, @tool_input, @ts, @cwd, @skill_parent, COALESCE(@source, 'claude-code'), @external_id
    WHERE @external_id IS NULL OR NOT EXISTS (SELECT 1 FROM events WHERE external_id = @external_id)
  `),

  // JSONL fallback: skip ids already stored, and legacy hook rows (no id) for the
  // same tool within the window in this session or its parent
  insertJsonlToolEvent: db.prepare(`
    INSERT INTO events (session_id, type, tool_name, tool_input, ts, external_id, source)
    SELECT @sid, 'Done', @name, @input, @ts, @id, 'claude-code'
    WHERE NOT EXISTS (SELECT 1 FROM events WHERE external_id = @id)
      AND NOT EXISTS (
        SELECT 1 FROM events
        WHERE session_id IN (@sid, @parent) AND tool_name = @name AND external_id IS NULL
          AND ts BETWEEN @ts - @window AND @ts + @window
      )
  `),

  // Hook Pre arriving after the JSONL row: keep the context only the hook knows
  fillEventContext: db.prepare(`
    UPDATE events SET skill_parent = COALESCE(skill_parent, @skill_parent), cwd = COALESCE(cwd, @cwd)
    WHERE external_id = @external_id
  `),

  closeOpenPre: db.prepare(`
    UPDATE events SET type = 'Done', duration_ms = MAX(0, @ts - ts)
    WHERE external_id = @id AND type = 'PreToolUse'
    RETURNING session_id, tool_name, tool_input
  `),

  pairPostByExternalId: db.prepare(`
    UPDATE events SET type = 'Done', tool_response = ?, duration_ms = MAX(0, ? - ts)
    WHERE external_id = ? AND tool_response IS NULL
    RETURNING id
  `),

  updateSessionLocation: db.prepare(`
    UPDATE sessions SET
      cwd          = COALESCE(cwd, @cwd),
      project_path = COALESCE(project_path, @cwd),
      git_branch   = COALESCE(@branch, git_branch)
    WHERE id = @id
  `),

  // OC part ids are globally unique: when a chained session gets its own row, its
  // parts move there from the chain's master instead of being copied
  moveOcEvent: db.prepare(`
    UPDATE OR IGNORE events SET session_id = @session_id
    WHERE external_id = @external_id AND session_id <> @session_id AND source = 'opencode'
  `),
  insertOcEvent: db.prepare(`
    INSERT OR IGNORE INTO events (session_id, type, tool_name, ts, duration_ms, external_id, source)
    SELECT @session_id, 'Done', @tool_name, @ts, @duration_ms, @external_id, 'opencode'
    WHERE NOT EXISTS (SELECT 1 FROM events WHERE external_id = @external_id)
  `),

  pairPost: db.prepare(`
    UPDATE events SET type = 'Done', tool_response = ?, duration_ms = ?
    WHERE id = (
      SELECT id FROM events
      WHERE session_id = ? AND type = 'PreToolUse' AND tool_name = ? AND tool_response IS NULL
      ORDER BY ts DESC LIMIT 1
    )
  `),

  getSessionEvents: db.prepare(`
    SELECT * FROM events WHERE session_id = ? ORDER BY ts ASC
  `),

  getLatestSession: db.prepare(`
    SELECT * FROM sessions ORDER BY last_event_at DESC LIMIT 1
  `),
  getLatestClaudeSession: db.prepare(`
    SELECT * FROM sessions
    WHERE source IS NULL OR source = 'claude-code'
    ORDER BY last_event_at DESC LIMIT 1
  `),
  getLatestOpencodeSession: db.prepare(`
    SELECT * FROM sessions
    WHERE source = 'opencode'
    ORDER BY last_event_at DESC LIMIT 1
  `),

  getAllSessions: db.prepare(`
    SELECT * FROM billable_sessions ORDER BY started_at DESC LIMIT 500
  `),

  getSessionEventsRecent: db.prepare(`
    SELECT * FROM events WHERE session_id = ? ORDER BY ts DESC LIMIT ?
  `),

  getSession: db.prepare(`
    SELECT * FROM sessions WHERE id = ?
  `),

  updateSessionProject: db.prepare(`
    UPDATE sessions SET project_path = ? WHERE id = ?
  `),

  touchSession: db.prepare(`
    UPDATE sessions SET last_event_at = ? WHERE id = ? AND last_event_at < ?
  `),

  lastRealEventTime: db.prepare(`
    SELECT session_id, MAX(ts) as last_real_ts
    FROM events
    GROUP BY session_id
  `),

  getRecentSessions: db.prepare(`
    SELECT s.*, s.ai_summary,
      (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id AND e.type = 'Done') as done_count,
      (SELECT json_group_array(tool_name) FROM (
        SELECT tool_name FROM events WHERE session_id = s.id AND type = 'Done' AND tool_name IS NOT NULL
        GROUP BY tool_name ORDER BY COUNT(*) DESC LIMIT 3
      )) as top_tools_csv,
      (SELECT COUNT(*) FROM events WHERE session_id = s.id AND tool_name = 'Agent') as agent_count,
      (SELECT COUNT(*) FROM events WHERE session_id = s.id AND tool_name = 'Skill')  as skill_count
    FROM billable_sessions s
    WHERE s.started_at >= ?
      AND s.id NOT LIKE 'test-%'
    ORDER BY s.started_at DESC
  `),

  updateSessionSummary: db.prepare(`
    UPDATE sessions SET ai_summary = ? WHERE id = ?
  `),

  updateSessionParent: db.prepare(`
    UPDATE sessions SET parent_session_id = ? WHERE id = ? AND parent_session_id IS NULL
  `),

  updateSessionBilling: db.prepare(`
    UPDATE sessions SET billing = ?, api_equivalent_usd = ?, provider = COALESCE(?, provider) WHERE id = ?
  `),

  // Path-derived link is authoritative: overrides a heuristic guess
  setSessionParent: db.prepare(`
    UPDATE sessions SET parent_session_id = ? WHERE id = ?
  `),

  getChildSessions: db.prepare(`
    SELECT id, dominant_model, total_cost_usd, started_at
    FROM sessions WHERE parent_session_id = ? ORDER BY started_at ASC
  `),

  getProjectAggregates: db.prepare(`
    SELECT
      project_path,
      COUNT(*) as session_count,
      COALESCE(SUM(billable_cost_usd),    0) as total_cost_usd,
      COALESCE(SUM(total_input_tokens),0) as total_input_tokens,
      COALESCE(SUM(total_output_tokens),0) as total_output_tokens,
      COALESCE(SUM(total_cache_read),0)    as total_cache_read,
      MAX(last_event_at) as last_active,
      AVG(CASE WHEN efficiency_score > 0 THEN efficiency_score END) as avg_efficiency
    FROM billable_sessions
    WHERE project_path IS NOT NULL
    GROUP BY project_path
    ORDER BY last_active DESC
  `),

  // Tool usage counts for a specific project — used by pattern analyzer
  getProjectToolCounts: db.prepare(`
    SELECT e.tool_name, COUNT(*) as count
    FROM events e
    JOIN sessions s ON e.session_id = s.id
    WHERE s.project_path = ? AND e.type = 'Done' AND e.tool_name IS NOT NULL
    GROUP BY e.tool_name
    ORDER BY count DESC
  `),

  getProjectCliHours: db.prepare(`
    SELECT project_path, COALESCE(source, 'claude-code') as source,
      SUM(last_event_at - started_at) as total_ms
    FROM sessions
    WHERE project_path IS NOT NULL AND last_event_at IS NOT NULL
    GROUP BY project_path, COALESCE(source, 'claude-code')
  `),

  // Session-level aggregates for pattern analysis (cache, loops, cost, efficiency)
  getProjectSessionStats: db.prepare(`
    SELECT
      COUNT(*)                                         as session_count,
      AVG(total_cache_read)                            as avg_cache_read,
      AVG(total_input_tokens + total_cache_read)       as avg_total_input,
      AVG(loops_detected)                              as avg_loops,
      AVG(total_cost_usd)                              as avg_cost_usd,
      AVG(CASE WHEN efficiency_score > 0 THEN efficiency_score END) as avg_efficiency
    FROM sessions
    WHERE project_path = ?
  `),

  getProjectStatsBySource: db.prepare(`
    SELECT
      COALESCE(source, 'claude-code')                                                   as source,
      COUNT(*)                                                                           as session_count,
      COALESCE(SUM(billable_cost_usd), 0)                                                  as total_cost_usd,
      COALESCE(SUM(total_input_tokens + total_output_tokens + total_cache_read), 0)     as total_tokens,
      AVG(CASE WHEN efficiency_score > 0 THEN efficiency_score END)                     as avg_efficiency,
      AVG(loops_detected)                                                               as avg_loops,
      MAX(last_event_at)                                                                as last_active,
      (SELECT s2.dominant_model
       FROM sessions s2
       WHERE COALESCE(s2.source, 'claude-code') = COALESCE(billable_sessions.source, 'claude-code')
         AND s2.project_path = billable_sessions.project_path
         AND s2.dominant_model IS NOT NULL
       GROUP BY s2.dominant_model
       ORDER BY COUNT(*) DESC LIMIT 1)                                                  as dominant_model
    FROM billable_sessions
    WHERE project_path = ?
    GROUP BY COALESCE(source, 'claude-code')
  `),

  getProjectRecentExtremes: db.prepare(`
    SELECT
      COUNT(CASE WHEN loops_detected >= 5 THEN 1 END) as heavy_loop_sessions,
      COUNT(*)                                         as recent_sessions,
      MAX(total_cost_usd)                              as max_session_cost
    FROM sessions
    WHERE project_path = ?
      AND started_at > (strftime('%s', 'now') - 2592000) * 1000
  `),

  insertWeeklyReport: db.prepare(`
    INSERT INTO weekly_reports (date, report_markdown)
    VALUES (?, ?)
    ON CONFLICT(date) DO UPDATE SET report_markdown = excluded.report_markdown, created_at = datetime('now')
  `),

  listWeeklyReports: db.prepare(`
    SELECT id, date, substr(report_markdown, 1, 200) as preview, created_at
    FROM weekly_reports
    ORDER BY date DESC
    LIMIT 52
  `),

  getWeeklyReportByDate: db.prepare(`
    SELECT id, date, report_markdown, created_at FROM weekly_reports WHERE date = ?
  `),

  deleteWeeklyReport: db.prepare(`
    DELETE FROM weekly_reports WHERE date = ?
  `),

  // Coste oculto: dinero estimado perdido en loops en los últimos N días
  // Fórmula: cost × (loops / done_count)  — fracción de tool calls que fueron desperdicio
  // Ejemplo: 5 loops / 88 tools × $6.49 = $0.37  (mucho más realista que usar efficiency_score)
  getHiddenCostStats: db.prepare(`
    SELECT
      COALESCE(SUM(CASE
        WHEN s.loops_detected > 0
        THEN s.billable_cost_usd * CAST(s.loops_detected AS REAL) / MAX(1.0,
          (SELECT CAST(COUNT(*) AS REAL) FROM events e WHERE e.session_id = s.id AND e.type = 'Done')
        )
        ELSE 0.0
      END), 0) AS loop_waste_usd,
      COALESCE(SUM(s.billable_cost_usd), 0)                           AS total_cost_usd,
      COUNT(CASE WHEN s.loops_detected > 0 THEN 1 END)             AS loop_sessions,
      COALESCE(SUM(s.loops_detected), 0)                           AS total_loops,
      COUNT(*)                                                      AS total_sessions
    FROM billable_sessions s
    WHERE s.started_at >= ?
  `),

  getModeDistribution: db.prepare(`
    SELECT s.id, COUNT(e.id) as agent_count
    FROM sessions s
    LEFT JOIN events e ON e.session_id = s.id AND e.tool_name = 'Agent'
    WHERE s.started_at > ?
    GROUP BY s.id
  `),

  getQuotaStats: db.prepare(`
    SELECT (total_input_tokens + total_output_tokens + total_cache_read) as total_tokens, total_cost_usd
    FROM sessions
    WHERE started_at > ? AND total_cost_usd > 0
    ORDER BY total_tokens ASC
  `),

  analyticsDaily: db.prepare(`
    SELECT
      date(started_at / 1000, 'unixepoch', 'localtime')          AS date,
      COALESCE(source, 'claude-code')                             AS source,
      COUNT(*)                                                     AS sessions,
      COALESCE(SUM(billable_cost_usd),       0)                      AS cost,
      COALESCE(SUM(total_input_tokens),   0)                      AS input_tokens,
      COALESCE(SUM(total_output_tokens),  0)                      AS output_tokens,
      COALESCE(SUM(total_cache_read),     0)                      AS cache_read,
      COALESCE(SUM(loops_detected),       0)                      AS loops,
      COALESCE(AVG(CASE WHEN efficiency_score > 0 THEN efficiency_score END), 100) AS avg_efficiency
    FROM billable_sessions
    WHERE started_at >= ?
    GROUP BY date, COALESCE(source, 'claude-code')
    ORDER BY date ASC
  `),

  analyticsByModel: db.prepare(`
    SELECT
      date(started_at / 1000, 'unixepoch', 'localtime')                                AS date,
      COALESCE(dominant_model, 'claude-sonnet-4-6')                                     AS model,
      COALESCE(source, 'claude-code')                                                   AS source,
      COALESCE(SUM(total_input_tokens + total_output_tokens + total_cache_read), 0)     AS tokens,
      COALESCE(SUM(billable_cost_usd), 0)                                                  AS cost
    FROM billable_sessions
    WHERE started_at >= ?
      AND (dominant_model IS NULL OR dominant_model NOT LIKE '<%')
    GROUP BY date, model, COALESCE(source, 'claude-code')
    ORDER BY date ASC
  `),

  analyticsProjectHours: db.prepare(`
    SELECT
      COALESCE(project_path, 'No project')                      AS project,
      COALESCE(source, 'claude-code')                           AS source,
      COUNT(*)                                                  AS sessions,
      COALESCE(SUM(last_event_at - started_at), 0) / 3600000.0 AS hours,
      COALESCE(SUM(billable_cost_usd), 0)                         AS cost
    FROM billable_sessions
    WHERE started_at >= ?
    GROUP BY project, COALESCE(source, 'claude-code')
    ORDER BY hours DESC
    LIMIT 16
  `),

  getTopToolsByCost: db.prepare(`
    WITH session_totals AS (
      SELECT session_id, COUNT(*) AS total_done
      FROM events WHERE type = 'Done' AND ts >= ? GROUP BY session_id
    ),
    tool_per_session AS (
      SELECT e.session_id, e.tool_name,
             COUNT(*) AS cnt,
             COALESCE(SUM(e.duration_ms), 0) AS tool_dur
      FROM events e
      WHERE e.type = 'Done' AND e.tool_name IS NOT NULL AND e.ts >= ?
      GROUP BY e.session_id, e.tool_name
    )
    SELECT
      tps.tool_name,
      COALESCE(s.source, 'claude-code')              AS source,
      SUM(tps.cnt)                                   AS count,
      SUM(tps.tool_dur)                              AS total_duration_ms,
      SUM(CASE WHEN st.total_done > 0
           THEN (tps.cnt * 1.0 / st.total_done) * s.total_cost_usd
           ELSE 0 END)                                AS total_cost_usd
    FROM tool_per_session tps
    JOIN session_totals st ON tps.session_id = st.session_id
    JOIN sessions s ON tps.session_id = s.id
    WHERE (? = 'all' OR COALESCE(s.source, 'claude-code') = ?)
    GROUP BY tps.tool_name, COALESCE(s.source, 'claude-code')
    ORDER BY total_cost_usd DESC
    LIMIT ?
  `),

  getTopToolsByCount: db.prepare(`
    WITH session_totals AS (
      SELECT session_id, COUNT(*) AS total_done
      FROM events WHERE type = 'Done' AND ts >= ? GROUP BY session_id
    ),
    tool_per_session AS (
      SELECT e.session_id, e.tool_name,
             COUNT(*) AS cnt,
             COALESCE(SUM(e.duration_ms), 0) AS tool_dur
      FROM events e
      WHERE e.type = 'Done' AND e.tool_name IS NOT NULL AND e.ts >= ?
      GROUP BY e.session_id, e.tool_name
    )
    SELECT
      tps.tool_name,
      COALESCE(s.source, 'claude-code')              AS source,
      SUM(tps.cnt)                                   AS count,
      SUM(tps.tool_dur)                              AS total_duration_ms,
      SUM(CASE WHEN st.total_done > 0
           THEN (tps.cnt * 1.0 / st.total_done) * s.total_cost_usd
           ELSE 0 END)                                AS total_cost_usd
    FROM tool_per_session tps
    JOIN session_totals st ON tps.session_id = st.session_id
    JOIN sessions s ON tps.session_id = s.id
    WHERE (? = 'all' OR COALESCE(s.source, 'claude-code') = ?)
    GROUP BY tps.tool_name, COALESCE(s.source, 'claude-code')
    ORDER BY count DESC
    LIMIT ?
  `),

  getTopToolsByDuration: db.prepare(`
    WITH session_totals AS (
      SELECT session_id, COUNT(*) AS total_done
      FROM events WHERE type = 'Done' AND ts >= ? GROUP BY session_id
    ),
    tool_per_session AS (
      SELECT e.session_id, e.tool_name,
             COUNT(*) AS cnt,
             COALESCE(SUM(e.duration_ms), 0) AS tool_dur
      FROM events e
      WHERE e.type = 'Done' AND e.tool_name IS NOT NULL AND e.ts >= ?
      GROUP BY e.session_id, e.tool_name
    )
    SELECT
      tps.tool_name,
      COALESCE(s.source, 'claude-code')              AS source,
      SUM(tps.cnt)                                   AS count,
      SUM(tps.tool_dur)                              AS total_duration_ms,
      SUM(CASE WHEN st.total_done > 0
           THEN (tps.cnt * 1.0 / st.total_done) * s.total_cost_usd
           ELSE 0 END)                                AS total_cost_usd
    FROM tool_per_session tps
    JOIN session_totals st ON tps.session_id = st.session_id
    JOIN sessions s ON tps.session_id = s.id
    WHERE (? = 'all' OR COALESCE(s.source, 'claude-code') = ?)
    GROUP BY tps.tool_name, COALESCE(s.source, 'claude-code')
    ORDER BY total_duration_ms DESC
    LIMIT ?
  `),

  getToolCountsBySession: db.prepare(`
    SELECT tool_name, COUNT(*) AS count
    FROM events
    WHERE session_id = ? AND type = 'Done' AND tool_name IS NOT NULL
    GROUP BY tool_name
    ORDER BY count DESC
  `),

  getToolCountsByRange: db.prepare(`
    SELECT e.tool_name, COUNT(*) AS count
    FROM events e
    JOIN sessions s ON e.session_id = s.id
    WHERE e.type = 'Done' AND e.tool_name IS NOT NULL
      AND e.ts BETWEEN ? AND ?
      AND (? = 'all' OR COALESCE(s.source, 'claude-code') = ?)
    GROUP BY e.tool_name
    ORDER BY count DESC
  `),

  getWeeklyInsight: db.prepare(`
    SELECT
      COUNT(*)                                                      AS total_sessions,
      COALESCE(SUM(billable_cost_usd),       0)                        AS total_cost,
      COALESCE(SUM(total_input_tokens),   0)                        AS input_tokens,
      COALESCE(SUM(total_output_tokens),  0)                        AS output_tokens,
      COALESCE(SUM(total_cache_read),     0)                        AS cache_read,
      COALESCE(SUM(loops_detected),       0)                        AS total_loops,
      COALESCE(AVG(CASE WHEN efficiency_score > 0 THEN efficiency_score END), 100) AS avg_efficiency,
      MIN(started_at)                                               AS week_start,
      MAX(last_event_at)                                            AS week_end
    FROM billable_sessions
    WHERE started_at >= ?
  `),

  upsertMeta: db.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `),

  getMeta: db.prepare(`SELECT value FROM meta WHERE key = ?`),

  getCostProjection: db.prepare(`
    SELECT
      SUM(billable_cost_usd)   AS total_cost_usd,
      MIN(started_at)      AS earliest,
      MAX(last_event_at)   AS latest
    FROM billable_sessions
    WHERE started_at >= ?
  `),

  getProjectCosts: db.prepare(`
    SELECT
      COALESCE(project_path, 'no project') AS project,
      COUNT(*)                              AS session_count,
      COALESCE(SUM(billable_cost_usd), 0)     AS total_cost
    FROM billable_sessions
    WHERE started_at >= ? AND billable_cost_usd > 0
    GROUP BY project_path
    ORDER BY total_cost DESC
    LIMIT 5
  `),

  updateSessionSemantic: db.prepare(`
    UPDATE sessions SET avg_output_chars = ?, error_block_count = ?, semantic_loop_count = ? WHERE id = ?
  `),

  getAssistantTurns: db.prepare(`
    SELECT turn_index, ts, text_preview, tool_calls, error_count, output_chars, context_used,
           model, effort, stop_reason, stop_sequence,
           cost_usd, input_tokens, output_tokens, cache_read, cache_creation, priced,
           lines_added, lines_removed, api_ms, tool_ms, thinking_tokens_est, files_touched
    FROM assistant_turns WHERE session_id = ? ORDER BY turn_index ASC
  `),

  getCompactions: db.prepare(`
    SELECT ts, trigger, pre_tokens FROM compactions WHERE session_id = ? ORDER BY ts ASC
  `),

  getHourlyDistribution: db.prepare(`
    SELECT
      CAST(strftime('%H', datetime(started_at/1000, 'unixepoch', 'localtime')) AS INTEGER) AS hour,
      COUNT(*) AS session_count
    FROM sessions
    WHERE started_at >= ?
    GROUP BY hour
    ORDER BY hour ASC
  `),

  getUnattributedCost: db.prepare(`
    WITH period_cost AS (
      SELECT COALESCE(SUM(billable_cost_usd), 0) AS total_cost
      FROM billable_sessions WHERE started_at >= ?
    ),
    attributed_cost AS (
      WITH session_totals AS (
        SELECT session_id, COUNT(*) AS total_done
        FROM events WHERE type = 'Done' AND ts >= ? GROUP BY session_id
      ),
      tool_per_session AS (
        SELECT e.session_id,
               COUNT(*) AS cnt
        FROM events e
        WHERE e.type = 'Done' AND e.tool_name IS NOT NULL AND e.ts >= ?
        GROUP BY e.session_id, e.tool_name
      )
      SELECT COALESCE(SUM(
        CASE WHEN st.total_done > 0
             THEN (tps.cnt * 1.0 / st.total_done) * s.billable_cost_usd
             ELSE 0 END
      ), 0) AS attributed
      FROM tool_per_session tps
      JOIN session_totals st ON tps.session_id = st.session_id
      JOIN billable_sessions s ON tps.session_id = s.id
      WHERE s.billable_cost_usd > 0
    )
    SELECT (pc.total_cost - ac.attributed) AS other_cost_usd
    FROM period_cost pc, attributed_cost ac
  `),

  upsertOrchCycleTrace: db.prepare(`
    INSERT INTO orch_cycle_traces (run_key, cycle_index, trace_json, frozen_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(run_key, cycle_index) DO UPDATE SET
      trace_json = excluded.trace_json,
      frozen_at  = excluded.frozen_at
  `),
  getOrchCycleTrace: db.prepare(`SELECT trace_json FROM orch_cycle_traces WHERE run_key = ? AND cycle_index = ?`),
  upsertOrchRun: db.prepare(`
    INSERT INTO orchestration_runs (run_key, project_path, project_name, goal, status, total_cycles, started_at, ended_at, metrics_json, snapshot_json)
    VALUES (@run_key, @project_path, @project_name, @goal, @status, @total_cycles, @started_at, @ended_at, @metrics_json, @snapshot_json)
    ON CONFLICT(run_key) DO UPDATE SET
      status = excluded.status,
      total_cycles = excluded.total_cycles,
      ended_at = excluded.ended_at,
      metrics_json = excluded.metrics_json,
      snapshot_json = excluded.snapshot_json
  `),

  getOrchRuns: db.prepare(`
    SELECT * FROM orchestration_runs
    WHERE project_path = ?
    ORDER BY started_at DESC
    LIMIT 20
  `),

  getOrchRun: db.prepare(`
    SELECT * FROM orchestration_runs WHERE run_key = ?
  `),

  getOrchAggregates: db.prepare(`
    SELECT
      COALESCE(AVG(j.avg_cost), 0) AS avg_cost_per_cycle,
      COALESCE(AVG(j.avg_dur), 0)  AS avg_duration_secs,
      COALESCE(AVG(j.err_rate), 0) AS avg_error_rate,
      COALESCE(AVG(j.pass_rate), 0) AS avg_verify_pass_rate,
      COUNT(*) AS total_runs
    FROM (
      SELECT
        run_key,
        json_array_length(json_extract(snapshot_json, '$.cycles')) AS cycle_count,
        CASE WHEN json_array_length(json_extract(snapshot_json, '$.cycles')) > 0
          THEN (COALESCE(json_extract(snapshot_json, '$.cc_total_cost'), 0) +
                COALESCE(json_extract(snapshot_json, '$.oc_total_cost'), 0)) /
               json_array_length(json_extract(snapshot_json, '$.cycles'))
          ELSE 0 END AS avg_cost,
        CASE WHEN json_array_length(json_extract(snapshot_json, '$.cycles')) > 0
          THEN (
            SELECT COALESCE(AVG(cy_dur), 0) FROM (
              SELECT json_extract(cy.value, '$.duration_secs') AS cy_dur
              FROM json_each(json_extract(snapshot_json, '$.cycles')) AS cy
            )
          )
          ELSE 0 END AS avg_dur,
        CASE WHEN json_array_length(json_extract(snapshot_json, '$.cycles')) > 0
          THEN (
            SELECT CAST(SUM(CASE WHEN cy_st = 'error' OR cy_st = 'verify_failed' THEN 1 ELSE 0 END) AS REAL) /
                   MAX(1, (SELECT COUNT(*) FROM json_each(json_extract(snapshot_json, '$.cycles'))))
            FROM (
              SELECT json_extract(cy.value, '$.status') AS cy_st
              FROM json_each(json_extract(snapshot_json, '$.cycles')) AS cy
            )
          )
          ELSE 0 END AS err_rate,
        CASE WHEN json_array_length(json_extract(snapshot_json, '$.cycles')) > 0
          THEN (
            SELECT CAST(SUM(CASE WHEN cy_st = 'success' OR cy_vr = 'true' THEN 1 ELSE 0 END) AS REAL) /
                   MAX(1, (SELECT COUNT(*) FROM json_each(json_extract(snapshot_json, '$.cycles'))))
            FROM (
              SELECT json_extract(cy.value, '$.status') AS cy_st,
                     json_extract(cy.value, '$.verified') AS cy_vr
              FROM json_each(json_extract(snapshot_json, '$.cycles')) AS cy
            )
          )
          ELSE 0 END AS pass_rate
      FROM orchestration_runs
      WHERE project_path = ? AND status = 'complete' AND snapshot_json IS NOT NULL
      ORDER BY started_at DESC
      LIMIT 10
    ) j
  `),
}

// ─── Operaciones públicas ─────────────────────────────────────────────────────

export const dbOps = {
  upsertSession(s: SessionRow) {
    stmts.upsertSession.run(s.id, s.cwd ?? null, s.started_at, s.last_event_at ?? s.started_at, s.source ?? null)
  },

  insertEvent(e: EventRow): number {
    const res = stmts.insertEvent.run({
      session_id: e.session_id, type: e.type, tool_name: e.tool_name ?? null,
      tool_input: e.tool_input ?? null, ts: e.ts, cwd: e.cwd ?? null,
      skill_parent: e.skill_parent ?? null, source: e.source ?? null, external_id: e.external_id ?? null,
    })
    if (Number(res.changes) === 0 && e.external_id) {
      stmts.fillEventContext.run({ skill_parent: e.skill_parent ?? null, cwd: e.cwd ?? null, external_id: e.external_id })
    }
    return Number(res.lastInsertRowid)
  },

  /** Stores JSONL tool calls not already seen; returns the ones actually inserted.
   *  A re-read of old files must not bring back what retention deleted. */
  insertJsonlToolEvents(sessionId: string, parentId: string | null, uses: JsonlToolUse[], windowMs = 5_000): JsonlToolUse[] {
    const inserted: JsonlToolUse[] = []
    const oldest = retentionCutoff()
    // one transaction per poll: a startup re-read can carry thousands of calls
    db.exec('BEGIN')
    try {
      for (const u of uses) {
        if (u.ts < oldest) continue
        const r = stmts.insertJsonlToolEvent.run({
          sid: sessionId, name: u.name, input: u.input, ts: u.ts, id: u.id,
          parent: parentId ?? sessionId, window: windowMs,
        })
        if (Number(r.changes) > 0) inserted.push(u)
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    return inserted
  },

  /**
   * Closes calls whose result is in the JSONL. Claude Code sends no PostToolUse
   * when a call fails, is denied or is cancelled. A late Post still adds its response.
   */
  closeFinishedCalls(results: { id: string; ts: number }[]) {
    return results.flatMap(r => {
      const row = stmts.closeOpenPre.get({ id: r.id, ts: r.ts }) as { session_id: string; tool_name: string; tool_input: string } | undefined
      return row ? [{ ...row, ...r }] : []
    })
  },

  /** Pairs a PostToolUse onto the row with its tool_use id (hook Pre or JSONL). */
  pairPostByExternalId(toolUseId: string, response: string, postTs: number): number | null {
    const row = stmts.pairPostByExternalId.get(capToolResponse(response), postTs, toolUseId) as { id: number } | undefined
    return row?.id ?? null
  },

  updateSessionLocation(sessionId: string, cwd: string | undefined, gitBranch: string | undefined): void {
    stmts.updateSessionLocation.run({ cwd: cwd ?? null, branch: gitBranch ?? null, id: sessionId })
  },

  insertOcEvent(sessionId: string, toolName: string, ts: number, durationMs: number, externalId: string): void {
    stmts.moveOcEvent.run({ session_id: sessionId, external_id: externalId })
    stmts.insertOcEvent.run({ session_id: sessionId, tool_name: toolName, ts, duration_ms: durationMs, external_id: externalId })
  },

  insertSessionIfAbsent(s: SessionRow): void {
    stmts.insertSessionIfAbsent.run(s.id, s.cwd ?? null, s.started_at, s.last_event_at ?? s.started_at, s.source ?? null)
  },

  /**
   * Al llegar PostToolUse, actualizamos el PreToolUse pendiente más reciente
   * del mismo tool para esta sesión. Esto convierte el par Pre+Post en
   * un único registro de tipo 'Done' con duration_ms calculado.
   */
  pairPostWithPre(sessionId: string, toolName: string, response: string, postTs: number) {
    // Primero obtenemos el ID del PreToolUse pendiente
    const pending = db.prepare(`
      SELECT id, ts FROM events
      WHERE session_id = ? AND type = 'PreToolUse' AND tool_name = ? AND tool_response IS NULL
      ORDER BY ts DESC LIMIT 1
    `).get(sessionId, toolName) as { id: number; ts: number } | undefined

    if (pending) {
      stmts.pairPost.run(capToolResponse(response), postTs - pending.ts, sessionId, toolName)
      return pending.id
    }
    return null
  },

  updateSessionCost(
    sessionId: string,
    cost: CostUpdate,
    efficiencyScore: number,
    loopsDetected: number,
    exactRetries = 0,
    errorRate = 0,
    fileChurnScore = 1,
    seqCycleCount = 0,
  ) {
    stmts.updateSessionCost.run(
      cost.cost_usd,
      cost.input_tokens,
      cost.output_tokens,
      cost.cache_read,
      cost.cache_creation,
      efficiencyScore,
      loopsDetected,
      cost.lastModel ?? null,
      exactRetries,
      errorRate,
      fileChurnScore,
      seqCycleCount,
      cost.context_used,
      cost.context_window,
      cost.costSource ?? null,
      sessionId,
    )
    if (cost.billing) stmts.updateSessionBilling.run(cost.billing, cost.apiEquivalentUsd ?? null, cost.provider ?? null, sessionId)
  },

  getSessionEvents(sessionId: string): EventRow[] {
    return stmts.getSessionEvents.all(sessionId) as EventRow[]
  },

  getSession(sessionId: string): SessionRow | undefined {
    return stmts.getSession.get(sessionId) as SessionRow | undefined
  },

  getLatestSession(): SessionRow | undefined {
    return stmts.getLatestSession.get() as SessionRow | undefined
  },

  getLatestClaudeSession(): SessionRow | undefined {
    return stmts.getLatestClaudeSession.get() as SessionRow | undefined
  },

  getLatestOpencodeSession(): SessionRow | undefined {
    return stmts.getLatestOpencodeSession.get() as SessionRow | undefined
  },

  getAllSessions(limit = 500): SessionRow[] {
    return db.prepare(`SELECT * FROM billable_sessions ORDER BY started_at DESC LIMIT ?`).all(limit) as SessionRow[]
  },

  getSessionsInRange(startMs: number, endMs: number): SessionRow[] {
    return db.prepare(`SELECT id, started_at, total_cost_usd, billable_cost_usd, total_input_tokens, total_output_tokens, total_cache_read, dominant_model FROM billable_sessions WHERE started_at >= ? AND started_at <= ? ORDER BY started_at ASC`).all(startMs, endMs) as SessionRow[]
  },

  getSessionEventsRecent(sessionId: string, limit = 200): EventRow[] {
    return stmts.getSessionEventsRecent.all(sessionId, limit) as EventRow[]
  },

  getLastRealEventTimes(): Map<string, number> {
    const rows = stmts.lastRealEventTime.all() as Array<{ session_id: string, last_real_ts: number }>
    const map = new Map<string, number>()
    for (const row of rows) map.set(row.session_id, row.last_real_ts)
    return map
  },

  updateSessionProject(sessionId: string, projectPath: string) {
    const existing = this.getSession(sessionId)
    if (existing?.project_path) {
      const cur = existing.project_path.endsWith(path.sep)
        ? existing.project_path : existing.project_path + '/'
      if (!projectPath.startsWith(cur)) return
    }
    stmts.updateSessionProject.run(projectPath, sessionId)
  },

  touchSession(sessionId: string, now = Date.now()) {
    stmts.touchSession.run(now, sessionId, now)
  },

  getRecentSessions(days: number): any[] {
    const since = Date.now() - days * 24 * 60 * 60 * 1000
    return stmts.getRecentSessions.all(since) as any[]
  },

  getProjectAggregates(): any[] {
    return stmts.getProjectAggregates.all() as any[]
  },

  getProjectToolCounts(projectPath: string): { tool_name: string; count: number }[] {
    return stmts.getProjectToolCounts.all(projectPath) as { tool_name: string; count: number }[]
  },

  getProjectSessionStats(projectPath: string): any {
    return stmts.getProjectSessionStats.get(projectPath)
  },

  getProjectCliHours(): { project_path: string; source: string; total_ms: number }[] {
    return stmts.getProjectCliHours.all() as { project_path: string; source: string; total_ms: number }[]
  },

  getProjectStatsBySource(projectPath: string): { source: string; session_count: number; total_cost_usd: number; total_tokens: number; avg_efficiency: number | null; avg_loops: number; last_active: number | null; dominant_model: string | null }[] {
    return stmts.getProjectStatsBySource.all(projectPath) as any[]
  },

  getProjectRecentExtremes(projectPath: string): { heavy_loop_sessions: number; recent_sessions: number; max_session_cost: number } {
    return stmts.getProjectRecentExtremes.get(projectPath) as any
  },

  updateSessionSummary(sessionId: string, summary: string) {
    stmts.updateSessionSummary.run(summary, sessionId)
  },

  setSessionParent(sessionId: string, parentId: string) {
    stmts.setSessionParent.run(parentId, sessionId)
  },

  updateSessionParent(sessionId: string, parentId: string) {
    stmts.updateSessionParent.run(parentId, sessionId)
  },

  getChildSessions(parentSessionId: string): { id: string; dominant_model?: string; total_cost_usd?: number; started_at: number }[] {
    return stmts.getChildSessions.all(parentSessionId) as any[]
  },

  getHiddenCostStats(days: number): {
    loop_waste_usd: number; total_cost_usd: number
    loop_sessions:  number; total_loops:    number; total_sessions: number
  } {
    const since = Date.now() - days * 24 * 60 * 60 * 1000
    return stmts.getHiddenCostStats.get(since) as any
  },

  insertWeeklyReport(date: string, markdown: string) {
    stmts.insertWeeklyReport.run(date, markdown)
  },

  deleteWeeklyReport(date: string) {
    stmts.deleteWeeklyReport.run(date)
  },

  listWeeklyReports(): { id: number; date: string; preview: string; created_at: string }[] {
    return stmts.listWeeklyReports.all() as any[]
  },

  getWeeklyReportByDate(date: string): { id: number; date: string; report_markdown: string; created_at: string } | undefined {
    return stmts.getWeeklyReportByDate.get(date) as any
  },

  getQuotaStats(since: number): Array<{ total_tokens: number; total_cost_usd: number }> {
    return stmts.getQuotaStats.all(since) as Array<{ total_tokens: number; total_cost_usd: number }>
  },

  // Cuenta sesiones por modo: directo (0 agentes), mini (1-3), pipeline (4+)
  getModeDistribution(days: number): { direct: number; mini: number; pipeline: number; total: number } {
    const cutoff = Date.now() - days * 86_400_000
    const rows = stmts.getModeDistribution.all(cutoff) as { id: string; agent_count: number }[]
    let direct = 0, mini = 0, pipeline = 0
    for (const r of rows) {
      if (r.agent_count === 0)     direct++
      else if (r.agent_count <= 6) mini++
      else                         pipeline++
    }
    return { direct, mini, pipeline, total: rows.length }
  },

  getAnalyticsDaily(since: number)   { return stmts.analyticsDaily.all(since)        as any[] },
  getAnalyticsByModel(since: number) { return stmts.analyticsByModel.all(since)       as any[] },
  getProjectHours(since: number)     { return stmts.analyticsProjectHours.all(since)  as any[] },

  getCoachEvents(sessionIds: string[]): { session_id: string; type: string; tool_name: string | null; tool_input: string | null; ts: number }[] {
    if (sessionIds.length === 0) return []
    const placeholders = sessionIds.map(() => '?').join(',')
    const cutoff = Date.now() - 2 * 60 * 60_000
    return db.prepare(`
      SELECT session_id, type, tool_name, tool_input, ts
      FROM events
      WHERE session_id IN (${placeholders})
        AND type IN ('PreToolUse', 'Done', 'Stop')
        AND ts > ?
      ORDER BY ts ASC
    `).all(...sessionIds, cutoff) as any[]
  },

  getTopTools(days = 30, by: 'cost' | 'count' | 'duration' = 'cost', limit = 10, source: 'all' | 'claude-code' | 'opencode' = 'all') {
    const since = Date.now() - days * 86_400_000
    const stmt = by === 'count' ? stmts.getTopToolsByCount
      : by === 'duration' ? stmts.getTopToolsByDuration
      : stmts.getTopToolsByCost
    const tools = stmt.all(since, since, source, source, limit) as Array<{
      tool_name: string; source: string; count: number; total_duration_ms: number; total_cost_usd: number
    }>
    if (source === 'all') {
      const other = stmts.getUnattributedCost.get(since, since, since) as { other_cost_usd: number }
      if (other.other_cost_usd > 0) {
        tools.push({ tool_name: 'Other', source: 'claude-code', count: 0, total_duration_ms: 0, total_cost_usd: other.other_cost_usd })
      }
    }
    return tools
  },

  getToolCountsForSession(sessionId: string): Record<string, number> | null {
    const rows = stmts.getToolCountsBySession.all(sessionId) as Array<{ tool_name: string; count: number }>
    if (rows.length === 0) return null
    return Object.fromEntries(rows.map(r => [r.tool_name, r.count]))
  },

  getToolCountsByRange(startMs: number, endMs: number, source: 'claude-code' | 'opencode' | 'all' = 'all'): Record<string, number> | null {
    const rows = stmts.getToolCountsByRange.all(startMs, endMs, source, source) as Array<{ tool_name: string; count: number }>
    if (rows.length === 0) return null
    return Object.fromEntries(rows.map(r => [r.tool_name, r.count]))
  },

  getWeeklyInsight(days = 7) {
    const since = Date.now() - days * 86_400_000
    return stmts.getWeeklyInsight.get(since) as {
      total_sessions: number; total_cost: number
      input_tokens: number; output_tokens: number; cache_read: number
      total_loops: number; avg_efficiency: number
      week_start: number; week_end: number
    }
  },

  getPrevWeekInsight() {
    const now      = Date.now()
    const weekEnd  = now - 7 * 86_400_000
    const weekStart = now - 14 * 86_400_000

    const row = db.prepare(`
      SELECT
        COUNT(*)                               AS total_sessions,
        COALESCE(SUM(billable_cost_usd), 0)       AS total_cost,
        COALESCE(SUM(total_input_tokens), 0)   AS input_tokens,
        COALESCE(SUM(total_output_tokens), 0)  AS output_tokens,
        COALESCE(SUM(total_cache_read), 0)     AS cache_read,
        COALESCE(SUM(loops_detected), 0)       AS total_loops,
        COALESCE(AVG(efficiency_score), 100)   AS avg_efficiency,
        MIN(started_at)                        AS week_start,
        MAX(started_at)                        AS week_end
      FROM billable_sessions
      WHERE started_at >= ? AND started_at < ?
    `).get(weekStart, weekEnd) as any

    return {
      total_sessions: row.total_sessions ?? 0,
      total_cost:     row.total_cost     ?? 0,
      input_tokens:   row.input_tokens   ?? 0,
      output_tokens:  row.output_tokens  ?? 0,
      cache_read:     row.cache_read     ?? 0,
      total_loops:    row.total_loops    ?? 0,
      avg_efficiency: row.avg_efficiency ?? 100,
      week_start:     row.week_start     ?? weekStart,
      week_end:       row.week_end       ?? null,
    }
  },

  setMeta(key: string, value: string) {
    stmts.upsertMeta.run(key, value)
  },

  getMeta(key: string): string | undefined {
    const row = stmts.getMeta.get(key) as { value: string } | undefined
    return row?.value
  },

  getCostProjection(days = 7) {
    const since = Date.now() - days * 86_400_000
    return stmts.getCostProjection.get(since) as {
      total_cost_usd: number; earliest: number; latest: number
    }
  },

  getProjectCosts(days = 7) {
    const since = Date.now() - days * 86_400_000
    return stmts.getProjectCosts.all(since) as { project: string; session_count: number; total_cost: number }[]
  },

  getHourlyDistribution(days = 7) {
    const since = Date.now() - days * 86_400_000
    return stmts.getHourlyDistribution.all(since) as { hour: number; session_count: number }[]
  },

  updateSessionSemantic(sessionId: string, avgOutputChars: number, errorBlockCount: number, semanticLoopCount = 0) {
    stmts.updateSessionSemantic.run(avgOutputChars, errorBlockCount, semanticLoopCount, sessionId)
  },

  upsertAssistantTurns(sessionId: string, turns: AssistantTurnRow[]) {
    db.prepare(`DELETE FROM assistant_turns WHERE session_id = ?`).run(sessionId)
    const oldest = retentionCutoff()
    const insert = db.prepare(`
      INSERT INTO assistant_turns (
        session_id, turn_index, ts, text_preview, tool_calls, error_count, output_chars, context_used,
        model, effort, stop_reason, stop_sequence,
        cost_usd, input_tokens, output_tokens, cache_read, cache_creation, priced,
        lines_added, lines_removed, api_ms, tool_ms, thinking_tokens_est, files_touched
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const t of turns) {
      if (t.ts !== undefined && t.ts < oldest) continue
      insert.run(
        sessionId, t.turn_index, t.ts ?? null, t.text_preview ?? null, JSON.stringify(t.tool_calls ?? []),
        t.error_count, t.output_chars, t.context_used,
        t.model ?? null, t.effort ?? null, t.stop_reason ?? null, t.stop_sequence ?? null,
        t.cost_usd ?? null, t.input_tokens ?? null, t.output_tokens ?? null, t.cache_read ?? null, t.cache_creation ?? null,
        t.priced ? 1 : 0, t.lines_added ?? null, t.lines_removed ?? null, t.api_ms ?? 0, t.tool_ms ?? 0, t.thinking_tokens_est ?? null,
        t.files_touched ? JSON.stringify(t.files_touched) : null,
      )
    }
  },

  getAssistantTurns(sessionId: string): AssistantTurnRow[] {
    const rows = stmts.getAssistantTurns.all(sessionId) as any[]
    return rows.map(r => ({
      turn_index:   r.turn_index,
      ts:           r.ts ?? undefined,
      text_preview: r.text_preview ?? undefined,
      tool_calls:   r.tool_calls ? JSON.parse(r.tool_calls) : [],
      error_count:  r.error_count,
      output_chars: r.output_chars,
      context_used: r.context_used ?? 0,
      model:        r.model ?? undefined,
      effort:       r.effort ?? undefined,
      stop_reason:  r.stop_reason ?? undefined,
      stop_sequence: r.stop_sequence ?? undefined,
      cost_usd:     r.cost_usd ?? null,
      input_tokens: r.input_tokens ?? undefined,
      output_tokens: r.output_tokens ?? undefined,
      cache_read:   r.cache_read ?? undefined,
      cache_creation: r.cache_creation ?? undefined,
      priced:       !!r.priced,
      lines_added:   r.lines_added ?? null,
      lines_removed: r.lines_removed ?? null,
      api_ms:        r.api_ms ?? 0,
      tool_ms:       r.tool_ms ?? 0,
      thinking_tokens_est: r.thinking_tokens_est ?? undefined,
      files_touched: r.files_touched ? JSON.parse(r.files_touched) : undefined,
    }))
  },

  upsertCompactions(sessionId: string, compactions: CompactionRow[]) {
    db.prepare(`DELETE FROM compactions WHERE session_id = ?`).run(sessionId)
    const insert = db.prepare(`INSERT INTO compactions (session_id, ts, trigger, pre_tokens) VALUES (?, ?, ?, ?)`)
    for (const c of compactions) {
      insert.run(sessionId, c.ts, c.trigger ?? null, c.pre_tokens ?? null)
    }
  },

  getCompactions(sessionId: string): CompactionRow[] {
    const rows = stmts.getCompactions.all(sessionId) as any[]
    return rows.map(r => ({ ts: r.ts, trigger: r.trigger ?? undefined, pre_tokens: r.pre_tokens ?? undefined }))
  },

  getCacheReadByModel(days: number) {
    const since = Date.now() - days * 86_400_000
    return db.prepare(`
      SELECT COALESCE(dominant_model, 'unknown') as model, SUM(total_cache_read) as cache_read
      FROM sessions
      WHERE started_at >= ?
      GROUP BY dominant_model
    `).all(since) as { model: string; cache_read: number }[]
  },

  getModelBreakdown(days: number) {
    const since = Date.now() - days * 86_400_000
    return db.prepare(`
      SELECT
        COALESCE(dominant_model, 'unknown') as model,
        SUM(billable_cost_usd) as total_cost,
        COUNT(*) as session_count
      FROM billable_sessions
      WHERE started_at >= ?
      GROUP BY dominant_model
      ORDER BY total_cost DESC
    `).all(since) as { model: string; total_cost: number; session_count: number }[]
  },

  // ─── File intent coordination ──────────────────────────────────────────────

  insertIntent(tool: string, sessionId: string, taskDesc: string | undefined): number {
    const res = db.prepare(`
      INSERT INTO file_intents (tool, session_id, task_desc, status, acquired_at, last_heartbeat)
      VALUES (?, ?, ?, 'active', ?, ?)
    `).run(tool, sessionId, taskDesc ?? null, Date.now(), Date.now())
    return Number(res.lastInsertRowid)
  },

  insertIntentFile(intentId: number, filePath: string, operation: string, lineStart?: number, lineEnd?: number) {
    db.prepare(`
      INSERT INTO file_intent_files (intent_id, file_path, operation, line_start, line_end)
      VALUES (?, ?, ?, ?, ?)
    `).run(intentId, filePath, operation, lineStart ?? null, lineEnd ?? null)
  },

  getWriteConflicts(filePaths: string[], excludeTool: string): { file_path: string; tool: string; session_id: string; task_desc: string | null; acquired_at: number }[] {
    if (filePaths.length === 0) return []
    const placeholders = filePaths.map(() => '?').join(',')
    return db.prepare(`
      SELECT f.file_path, i.tool, i.session_id, i.task_desc, i.acquired_at
      FROM file_intent_files f
      JOIN file_intents i ON i.id = f.intent_id
      WHERE f.file_path IN (${placeholders})
        AND f.operation = 'write'
        AND i.status = 'active'
        AND i.tool != ?
    `).all(...filePaths, excludeTool) as { file_path: string; tool: string; session_id: string; task_desc: string | null; acquired_at: number }[]
  },

  getIntent(id: number): { tool: string; session_id: string; task_desc: string | null } | undefined {
    return db.prepare(`SELECT tool, session_id, task_desc FROM file_intents WHERE id = ?`).get(id) as any
  },

  releaseIntent(id: number) {
    db.prepare(`
      UPDATE file_intents SET status = 'done', released_at = ? WHERE id = ?
    `).run(Date.now(), id)
  },

  heartbeatIntent(id: number) {
    db.prepare(`
      UPDATE file_intents SET last_heartbeat = ? WHERE id = ? AND status = 'active'
    `).run(Date.now(), id)
  },

  getIntentFiles(id: number): { file_path: string; operation: string }[] {
    return db.prepare(`
      SELECT file_path, operation FROM file_intent_files WHERE intent_id = ?
    `).all(id) as { file_path: string; operation: string }[]
  },

  getActiveToolsInProject(projectPath: string, excludeTool: string): { source: string; last_event_at: number }[] {
    const since = Date.now() - 10 * 60_000
    return db.prepare(`
      SELECT COALESCE(source, 'claude-code') AS source, MAX(last_event_at) AS last_event_at
      FROM sessions
      WHERE project_path = ?
        AND COALESCE(source, 'claude-code') != ?
        AND last_event_at >= ?
      GROUP BY COALESCE(source, 'claude-code')
    `).all(projectPath, excludeTool, since) as { source: string; last_event_at: number }[]
  },

  releaseOrphanedIntents(): void {
    db.prepare(`UPDATE file_intents SET status = 'stale' WHERE status = 'active'`).run()
    db.prepare(`DELETE FROM file_intents WHERE status IN ('done','stale')`).run()
  },

  markStaleIntents(): { id: number; tool: string; task_desc: string | null }[] {
    const cutoff = Date.now() - 10 * 60_000
    const stale = db.prepare(`
      SELECT id, tool, task_desc FROM file_intents
      WHERE status = 'active' AND (last_heartbeat IS NULL OR last_heartbeat < ?)
    `).all(cutoff) as { id: number; tool: string; task_desc: string | null }[]
    if (stale.length > 0) {
      const ids = stale.map(s => s.id)
      db.prepare(`UPDATE file_intents SET status = 'stale' WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids)
    }
    return stale
  },

  deleteOldStaleIntents() {
    const cutoff = Date.now() - 60 * 60_000
    db.prepare(`DELETE FROM file_intents WHERE status IN ('done','stale') AND COALESCE(released_at, acquired_at) < ?`).run(cutoff)
  },

  hasActiveIntent(tool: string, filePath: string): boolean {
    const row = db.prepare(`
      SELECT 1 FROM file_intents i
      JOIN file_intent_files f ON f.intent_id = i.id
      WHERE i.tool = ? AND f.file_path = ? AND i.status = 'active'
      LIMIT 1
    `).get(tool, filePath)
    return !!row
  },

  getActiveIntents(): { id: number; tool: string; file_path: string }[] {
    return db.prepare(`
      SELECT i.id, i.tool, f.file_path
      FROM file_intents i
      JOIN file_intent_files f ON f.intent_id = i.id
      WHERE i.status = 'active'
    `).all() as { id: number; tool: string; file_path: string }[]
  },

  /**
   * S7 — `resetsAt` (epoch ms, from the OAuth usage API's `five_hour.resets_at`) replaces the
   * epoch-aligned grid for the CURRENT block only: its boundaries become `[resetsAt-5h, resetsAt)`
   * and its cost/tokens/sessions are recomputed from `assistant_turns` (priced turns only for
   * cost) inside that exact window — never estimated from a Sonnet rate. Historical blocks keep
   * the grid grouping (no per-turn data for every past session). Omit `resetsAt` (no usage API,
   * no token, or a failed request) to fall back to the grid entirely, unchanged.
   */
  getBillingBlocks(limit = 20, resetsAt?: number): BillingBlock[] {
    const hasRealWindow = !!resetsAt && resetsAt > 0
    // The epoch-aligned grid and the real window are almost never aligned, so a grid cell can
    // straddle realStart. Excluding sessions >= realStart from the grid query (rather than just
    // dropping grid rows whose block_start < realStart) keeps a straddling cell's pre-window
    // sessions as historical without ever re-summing the ones already counted in turnAgg below.
    const realStart = hasRealWindow ? resetsAt! - CYCLE_MS : 0
    const rows = db.prepare(`
      SELECT
        (started_at / 18000000) * 18000000           AS block_start,
        (started_at / 18000000) * 18000000 + 18000000 AS block_end,
        COUNT(*)                                      AS sessions,
        COALESCE(SUM(billable_cost_usd), 0)              AS total_cost_usd,
        COALESCE(SUM(total_input_tokens + total_output_tokens), 0) AS total_tokens
      FROM billable_sessions
      WHERE started_at > 0 ${hasRealWindow ? 'AND started_at < ?' : ''}
      GROUP BY (started_at / 18000000)
      ORDER BY block_start DESC
      LIMIT ?
    `).all(...(hasRealWindow ? [realStart, limit] : [limit])) as Array<{
      block_start: number; block_end: number; sessions: number
      total_cost_usd: number; total_tokens: number
    }>

    if (!hasRealWindow) {
      const currentBlock = Math.floor(Date.now() / 18_000_000) * 18_000_000
      return rows.map(r => ({ ...r, is_current: r.block_start === currentBlock }))
    }

    const turnAgg = db.prepare(`
      SELECT
        COUNT(DISTINCT session_id)                                AS sessions,
        COALESCE(SUM(CASE WHEN priced = 1 THEN cost_usd ELSE 0 END), 0) AS total_cost_usd,
        COALESCE(SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0) AS total_tokens
      FROM assistant_turns
      WHERE ts >= ? AND ts < ?
    `).get(realStart, resetsAt) as { sessions: number; total_cost_usd: number; total_tokens: number }

    const realCurrent: BillingBlock = {
      block_start: realStart, block_end: resetsAt!, is_current: true, ...turnAgg,
    }
    const historical = rows.map(r => ({ ...r, is_current: false }))

    return [realCurrent, ...historical].slice(0, limit)
  },

  getDailyActivity(days = 365): DailyActivity[] {
    const since = Date.now() - days * 86400000
    return db.prepare(`
      SELECT
        strftime('%Y-%m-%d', s.started_at / 1000, 'unixepoch') AS date,
        ROUND(SUM(s.billable_cost_usd), 6) AS cost_usd,
        SUM(COALESCE(s.total_input_tokens, 0) + COALESCE(s.total_output_tokens, 0)) AS total_tokens,
        SUM(COALESCE(e.done_count, 0)) AS tool_calls
      FROM billable_sessions s
      LEFT JOIN (
        SELECT session_id, COUNT(*) AS done_count
        FROM events WHERE type = 'Done'
        GROUP BY session_id
      ) e ON e.session_id = s.id
      WHERE s.started_at >= ?
      GROUP BY date
      ORDER BY date ASC
    `).all(since) as DailyActivity[]
  },

  getToolSparklines(tools: string[], days: number): Record<string, { day: string; calls: number; cost: number }[]> {
    const since = Date.now() - days * 86_400_000
    const stmt = db.prepare(`
      SELECT date(ts/1000,'unixepoch') as day, COUNT(*) as calls, 0 as cost
      FROM events WHERE tool_name = ? AND ts >= ? AND type = 'Done' GROUP BY day ORDER BY day
    `)
    const result: Record<string, { day: string; calls: number; cost: number }[]> = {}
    for (const tool of tools) {
      result[tool] = stmt.all(tool, since) as { day: string; calls: number; cost: number }[]
    }
    return result
  },

  getDbStats(): { sizeKb: number; oldestEventAt: number | null; totalEvents: number } {
    let sizeKb = 0
    try { sizeKb = Math.round(fs.statSync(DB_PATH).size / 1024) } catch {}
    const oldest = db.prepare('SELECT MIN(ts) as v FROM events').get() as any
    const total = db.prepare('SELECT COUNT(*) as v FROM events').get() as any
    return {
      sizeKb,
      oldestEventAt: oldest?.v ?? null,
      totalEvents: total?.v ?? 0,
    }
  },

  getDailySummary(): DailySummary {
    const todayMidnight = new Date()
    todayMidnight.setHours(0, 0, 0, 0)
    const todayStart = todayMidnight.getTime()
    const yesterdayStart = todayStart - 86_400_000

    const todayRow = db.prepare(`
      SELECT COALESCE(SUM(billable_cost_usd),0) as cost,
             COUNT(*) as sessions,
             COALESCE(SUM(total_input_tokens + total_output_tokens),0) as tokens
      FROM billable_sessions WHERE started_at >= ?
    `).get(todayStart) as { cost: number; sessions: number; tokens: number }

    const yesterdayRow = db.prepare(`
      SELECT COALESCE(SUM(billable_cost_usd),0) as cost, COUNT(*) as sessions
      FROM billable_sessions WHERE started_at >= ? AND started_at < ?
    `).get(yesterdayStart, todayStart) as { cost: number; sessions: number }

    const topToolRow = db.prepare(`
      SELECT tool_name, COUNT(*) as cnt
      FROM events WHERE type = 'Done' AND ts >= ? AND tool_name IS NOT NULL
      GROUP BY tool_name ORDER BY cnt DESC LIMIT 1
    `).get(todayStart) as { tool_name: string; cnt: number } | undefined

    const totalDoneToday = (db.prepare(`
      SELECT COUNT(*) as cnt FROM events WHERE type = 'Done' AND ts >= ?
    `).get(todayStart) as { cnt: number }).cnt

    const sevenDayRow = db.prepare(`
      SELECT COALESCE(SUM(billable_cost_usd),0) as cost
      FROM billable_sessions WHERE started_at >= ? AND started_at < ?
    `).get(todayStart - 7 * 86_400_000, todayStart) as { cost: number }

    const weekDayOfWeek = new Date(todayStart).getDay()
    const daysFromMonday = (weekDayOfWeek + 6) % 7
    const weekStart = todayStart - daysFromMonday * 86_400_000
    const weekCostRow = db.prepare(`
      SELECT COALESCE(SUM(billable_cost_usd),0) as cost FROM billable_sessions WHERE started_at >= ?
    `).get(weekStart) as { cost: number }

    const daysElapsed = Math.max(1, daysFromMonday + 1)
    const avg7d = sevenDayRow.cost / 7

    return {
      today_cost: todayRow.cost,
      today_sessions: todayRow.sessions,
      today_tokens: todayRow.tokens,
      today_top_tool: topToolRow?.tool_name ?? '',
      today_top_tool_pct: topToolRow && totalDoneToday > 0
        ? Math.round(topToolRow.cnt / totalDoneToday * 100)
        : 0,
      vs_yesterday_cost_pct: yesterdayRow.cost > 0
        ? Math.round((todayRow.cost - yesterdayRow.cost) / yesterdayRow.cost * 100)
        : null,
      vs_yesterday_sessions_delta: todayRow.sessions - yesterdayRow.sessions,
      vs_7d_avg_cost_pct: avg7d > 0
        ? Math.round((todayRow.cost - avg7d) / avg7d * 100)
        : null,
      weekly_pace_cost: (weekCostRow.cost / daysElapsed) * 7,
    }
  },

  /**
   * Deletes events and turns older than `cutoff`. Session rows keep their totals.
   * The file only shrinks with VACUUM, which rewrites it whole, so that runs
   * when at least a fifth of it is free.
   */
  purgeDetailBefore(cutoff: number): { events: number; turns: number } {
    const events = Number(stmts.purgeEvents.run(cutoff).changes)
    const turns  = Number(stmts.purgeTurns.run(cutoff).changes)
    const { page_count }     = db.prepare('PRAGMA page_count').get()     as { page_count: number }
    const { freelist_count } = db.prepare('PRAGMA freelist_count').get() as { freelist_count: number }
    if (freelist_count >= page_count / 5) {
      db.exec('VACUUM')
      db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
    }
    return { events, turns }
  },

  upsertOrchRun(row: Omit<OrchRunRow, 'id'>): void {
    stmts.upsertOrchRun.run(row)
  },

  getOrchRuns(projectPath: string): OrchRunRow[] {
    return stmts.getOrchRuns.all(projectPath) as OrchRunRow[]
  },

  getOrchRun(runKey: string): OrchRunRow | undefined {
    return stmts.getOrchRun.get(runKey) as OrchRunRow | undefined
  },
  upsertOrchCycleTrace(runKey: string, cycleIndex: number, traceJson: string): void {
    stmts.upsertOrchCycleTrace.run(runKey, cycleIndex, traceJson)
  },
  getOrchCycleTrace(runKey: string, cycleIndex: number): string | null {
    const row = stmts.getOrchCycleTrace.get(runKey, cycleIndex) as { trace_json: string } | undefined
    return row?.trace_json ?? null
  },

  getOrchAggregates(projectPath: string): { avg_cost_per_cycle: number; avg_duration_secs: number; avg_error_rate: number; avg_verify_pass_rate: number; total_runs: number } {
    try {
      const row = stmts.getOrchAggregates.get(projectPath) as any
      return row ?? { avg_cost_per_cycle: 0, avg_duration_secs: 0, avg_error_rate: 0, avg_verify_pass_rate: 0, total_runs: 0 }
    } catch {
      return { avg_cost_per_cycle: 0, avg_duration_secs: 0, avg_error_rate: 0, avg_verify_pass_rate: 0, total_runs: 0 }
    }
  },
}
