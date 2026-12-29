/**
 * quota-tracker.ts — Seguimiento de cuota de uso de Claude Code
 *
 * Calcula en base a los JSONL de ~/.claude/projects/:
 * - Prompts reales en el ciclo actual de 5 horas (ventana deslizante desde epoch UTC)
 * - Tiempo hasta el reset del ciclo
 * - Horas de sesión semanales por modelo (Sonnet vs Opus)
 * - Burn rate: tokens/min promedio de los últimos 30 minutos
 * - Plan detectado automáticamente desde el máximo histórico
 *
 * Por qué 5h desde epoch UTC (no desde una hora fija):
 *   Claude Code usa ventanas deslizantes de exactamente 5 horas desde el epoch Unix.
 *   Ciclo actual = floor(now / 5h) * 5h. El reset ocurre cuando cruza ese límite.
 *
 * Caché de 30 segundos para no re-leer todos los JSONL en cada request del dashboard.
 */

import fs   from 'fs'
import path from 'path'
import { readClaudeAuth, subscriptionTypeToPlan, getOAuthAccessToken } from './claude-auth'
import { getClaudeDir, getClaudestatDir } from './paths'
import { DEFAULT_MODEL, pricingForUsage, costFromPricing } from './pricing'
import { isDuplicateMessageId } from './jsonl'

// ─── Planes y límites ─────────────────────────────────────────────────────────

export type ClaudePlan = 'free' | 'pro' | 'max5' | 'max20' | 'team' | 'enterprise'

const PLAN_LIMITS: Record<ClaudePlan, {
  prompts5h:         number
  tokens5h:        number   // límite de tokens por ciclo de 5h
  weeklyHoursSonnet: number
  weeklyHoursOpus:   number
}> = {
  free:  { prompts5h: 10,  tokens5h: 100000,    weeklyHoursSonnet: 40,  weeklyHoursOpus: 0  },
  pro:   { prompts5h: 45,  tokens5h: 382000,    weeklyHoursSonnet: 80,  weeklyHoursOpus: 0  },
  max5:  { prompts5h: 225, tokens5h: 2000000,  weeklyHoursSonnet: 280, weeklyHoursOpus: 35 },
  max20: { prompts5h: 900, tokens5h: 8000000,  weeklyHoursSonnet: 480, weeklyHoursOpus: 40 },
  // Team/Enterprise limits depend on the seat and the org's admin settings — no
  // public numbers to estimate against, so % comes only from the usage API.
  team:       { prompts5h: 0, tokens5h: 0, weeklyHoursSonnet: 0, weeklyHoursOpus: 0 },
  enterprise: { prompts5h: 0, tokens5h: 0, weeklyHoursSonnet: 0, weeklyHoursOpus: 0 },
}

/** Team/Enterprise have no local prompt limit (0): they are never "over" it. */
export function exceedsPromptLimit(prompts: number, limit: number): boolean {
  return limit > 0 && prompts > limit
}

// ─── Tipos públicos ───────────────────────────────────────────────────────────

export interface QuotaData {
  // Ciclo de 5 horas
  cyclePrompts:    number   // prompts enviados en el ciclo actual
  cycleLimit:      number   // límite del plan para este ciclo
  cyclePct:        number   // porcentaje basado en tokens (coincide con claude.ai)
  cycleTokens:      number   // tokens usados en el ciclo actual (input + output)
  cycleLimitTokens: number   // límite de tokens del plan
  cycleResetMs:    number   // ms hasta el próximo reset (calculado desde resetAt)
  cycleResetAt:    number   // timestamp absoluto del próximo reset (rolling window)
  /** S7 — 'api' cuando cycleResetAt viene del OAuth usage API (resets_at real); 'estimated' en fallback (grid alineado a epoch). */
  cycleResetSource: 'api' | 'estimated'
  /** 'estimated' when the usage API has not answered lately: both percentages are local guesses. */
  pctSource:       'api' | 'estimated'
  /** Last usage API reading of the cycle still running, null without one. Usage never
   *  drops before the reset, so it stays a valid minimum after the API stops answering. */
  cycleReal:       { pct: number; resetAt: number } | null
  cycleStartTs:    number   // timestamp (ms) del primer mensaje del ciclo actual
  // Semanal por modelo (horas de actividad en ventanas de 5 min)
  weeklyHoursSonnet: number
  weeklyHoursOpus:   number
  weeklyHoursHaiku:  number
  weeklyTokensSonnet: number
  weeklyTokensOpus:   number
  weeklyTokensHaiku:  number
  weeklyLimitSonnet:  number
  weeklyLimitOpus:    number
  weeklyResetAt:      number    // API resets_at, or next Monday 00:00 local without it
  weeklyPctAll:       number    // % combinado Sonnet+Opus (coincide con claude.ai "Todos los modelos")
  /** Top models of the week by estimated cost share (cache included), desc. */
  weeklyModels:       WeeklyModelShare[]
  // Burn rate
  burnRateTokensPerMin: number  // tokens/min en los últimos 30 min (0 si sin actividad)
  // Plan
  detectedPlan: ClaudePlan
  planSource:   'config' | 'keychain' | 'inferred'  // origen del plan
  computedAt:   number
}

export interface WeeklyModelShare {
  model:   string   // raw model ID — the dashboard turns it into a label
  costUsd: number
  share:   number   // whole % of the week's estimated cost
}

// ─── Helpers de ventanas temporales ──────────────────────────────────────────

export const CYCLE_MS = 5 * 60 * 60 * 1000   // 5 horas en ms — también usado por db.ts (S7, ventana real de resets_at)
const WEEK_MS     = 7 * 24 * 60 * 60 * 1000
const WINDOW_5MIN = 5 * 60 * 1000        // ventana de 5 min para agrupar actividad por modelo


function getWeekStart(now: number): number {
  // Lunes 00:00 hora local
  const d = new Date(now)
  const day = d.getDay()                     // 0=domingo … 6=sábado
  const diff = day === 0 ? -6 : 1 - day      // días hasta el lunes anterior
  d.setDate(d.getDate() + diff)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** Adds calendar days, not 7 × 24h: a DST change would shift the hour. */
function nextWeekStart(weekStart: number): number {
  const d = new Date(weekStart)
  d.setDate(d.getDate() + 7)
  return d.getTime()
}

/**
 * Days until the weekly quota runs out at the pace of this week, capped at the
 * reset. Null when there is no usage to project from.
 */
export function weeklyDaysLeft(pct: number, resetAt: number, now = Date.now()): number | null {
  const untilReset = resetAt - now
  const elapsed    = WEEK_MS - untilReset
  if (pct <= 0 || elapsed <= 0 || untilReset <= 0) return null
  return Math.min(Math.max(0, 100 - pct) * elapsed / pct, untilReset) / (24 * 60 * 60 * 1000)
}

// ─── Entrada mínima del JSONL ─────────────────────────────────────────────────

interface ParsedEntry {
  ts:           number
  type:         'human' | 'assistant'
  model?:       string
  inputTokens?:  number
  outputTokens?: number
  cacheReadTokens?:   number
  cacheCreateTokens?: number
  cacheCreate1hTokens?: number
}

// ─── Parser de un archivo JSONL ───────────────────────────────────────────────

function parseJSONLFile(filePath: string): ParsedEntry[] {
  const entries: ParsedEntry[] = []
  const seenIds = new Set<string>()
  let content: string
  try { content = fs.readFileSync(filePath, 'utf8') }
  catch { return entries }

  for (const raw of content.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    try {
      const obj = JSON.parse(line)

      // Timestamp: ISO string en la raíz del objeto
      const ts = obj.timestamp ? new Date(obj.timestamp as string).getTime() : 0
      if (!ts || isNaN(ts)) continue

      // Mensajes de usuario: tipo 'human' (algunas versiones usan 'user')
      if (obj.type === 'human' || obj.type === 'user') {
        // Filtrar comandos locales — no son prompts reales del usuario
        const content = obj.message?.content
        // Saltar mensajes internos de sub-agentes: su content comienza con tool_result
        // (son respuestas de herramientas que el sub-agente recibe, no prompts del usuario)
        if (Array.isArray(content) && content[0]?.type === 'tool_result') continue
        const text = typeof content === 'string' ? content
          : Array.isArray(content)
            ? (content as any[]).find(c => c?.type === 'text')?.text ?? ''
            : ''
        if (
          text.includes('<command-name>') ||
          text.includes('<local-command-stdout>') ||
          text.includes('<system-reminder>')
        ) continue
        entries.push({ ts, type: 'human' })
      }

      // Respuestas del asistente: tienen datos de uso de tokens
      if (obj.type === 'assistant') {
        // Misma llamada API repetida por content block → contar una sola vez
        if (isDuplicateMessageId(obj.message?.id, seenIds)) continue
        const usage = obj.message?.usage
        const model = (obj.message?.model as string | undefined) ?? DEFAULT_MODEL
        entries.push({
          ts, type: 'assistant',
          model,
          inputTokens:  usage?.input_tokens  ?? 0,
          outputTokens: usage?.output_tokens ?? 0,
          cacheReadTokens:   usage?.cache_read_input_tokens     ?? 0,
          cacheCreateTokens: usage?.cache_creation_input_tokens ?? 0,
          cacheCreate1hTokens: usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0,
        })
      }
    } catch {
      // Línea malformada — ignorar y continuar
    }
  }
  return entries
}

// ─── Share semanal por modelo ────────────────────────────────────────────────

/**
 * Top models since `weekStart`, weighted by estimated cost (cache included).
 * Cost tracks quota consumption better than raw tokens: an Opus token burns
 * more of the plan than a Haiku one. Unpriced models (cost 0) are left out.
 */
export function weeklyModelShares(entries: ParsedEntry[], weekStart: number, top = 3): WeeklyModelShare[] {
  const costByModel = new Map<string, number>()
  for (const e of entries) {
    if (e.type !== 'assistant' || e.ts < weekStart || !e.model) continue
    const usage = {
      input_tokens:                e.inputTokens       ?? 0,
      output_tokens:               e.outputTokens      ?? 0,
      cache_read_input_tokens:     e.cacheReadTokens   ?? 0,
      cache_creation_input_tokens: e.cacheCreateTokens ?? 0,
      cache_creation: { ephemeral_1h_input_tokens: e.cacheCreate1hTokens ?? 0 },
    }
    const cost = costFromPricing(pricingForUsage(e.model, usage), usage)
    if (cost > 0) costByModel.set(e.model, (costByModel.get(e.model) ?? 0) + cost)
  }
  const total = [...costByModel.values()].reduce((a, b) => a + b, 0)
  if (total === 0) return []
  return [...costByModel.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([model, costUsd]) => ({ model, costUsd, share: Math.round(costUsd / total * 100) }))
}

// ─── Detección automática de plan ────────────────────────────────────────────

/**
 * Infiere el plan mirando el máximo de prompts humanos en cualquier ciclo de 5h.
 * Si en algún ciclo hubo >200 prompts → Max20. Si >40 → Max5. Si ≤40 → Pro.
 *
 * Es conservador: si nunca se ha llegado al límite, asume Pro.
 */
function detectPlan(entries: ParsedEntry[]): ClaudePlan {
  const countsByCycle = new Map<number, number>()
  for (const e of entries) {
    if (e.type !== 'human') continue
    const cycle = Math.floor(e.ts / CYCLE_MS) * CYCLE_MS
    countsByCycle.set(cycle, (countsByCycle.get(cycle) ?? 0) + 1)
  }
  const maxSeen = countsByCycle.size > 0 ? Math.max(...countsByCycle.values()) : 0
  if (maxSeen > 200) return 'max20'
  if (maxSeen > 40)  return 'max5'
  return 'pro'
}

// ─── Lector de todos los JSONL ────────────────────────────────────────────────

const PROJECTS_DIR = path.join(getClaudeDir(), 'projects')

// Parsed files by path. A long session's JSONL only grows while it is active, so
// each refresh re-parses the changed files instead of two weeks of history.
let parsedFiles = new Map<string, { mtime: number; size: number; entries: ParsedEntry[] }>()

function readAllEntries(sinceTs: number): ParsedEntry[] {
  const stillPresent: typeof parsedFiles = new Map()
  const all: ParsedEntry[] = []
  try {
    if (!fs.existsSync(PROJECTS_DIR)) return all
    for (const dir of fs.readdirSync(PROJECTS_DIR)) {
      const dirPath = path.join(PROJECTS_DIR, dir)
      try {
        if (!fs.statSync(dirPath).isDirectory()) continue
        // Recopilar todos los subdirectorios a leer: el propio dir + cualquier <uuid>/subagents/
        const subdirs: string[] = [dirPath]
        try {
          for (const entry of fs.readdirSync(dirPath)) {
            const entryPath = path.join(dirPath, entry)
            if (fs.statSync(entryPath).isDirectory()) {
              const subagentsPath = path.join(entryPath, 'subagents')
              if (fs.existsSync(subagentsPath)) subdirs.push(subagentsPath)
            }
          }
        } catch { /* ignorar */ }

        for (const subdir of subdirs) {
          try {
            if (!fs.existsSync(subdir)) continue
            // Recopilar archivos con su mtime para ordenar por recencia y limitar
            const candidates: { path: string; mtime: number; size: number }[] = []
            for (const file of fs.readdirSync(subdir)) {
              if (!file.endsWith('.jsonl')) continue
              if (!file.includes('-') || file.length < 15) continue
              try {
                const { mtimeMs: mtime, size } = fs.statSync(path.join(subdir, file))
                if (mtime < sinceTs - WEEK_MS) continue
                candidates.push({ path: path.join(subdir, file), mtime, size })
              } catch { continue }
            }
            // Procesar solo los 300 más recientes — evita bloquear el event loop
            candidates
              .sort((a, b) => b.mtime - a.mtime)
              .slice(0, 300)
              .forEach(c => {
                const known = parsedFiles.get(c.path)
                const parsed = known && known.mtime === c.mtime && known.size === c.size
                  ? known
                  : { mtime: c.mtime, size: c.size, entries: parseJSONLFile(c.path) }
                stillPresent.set(c.path, parsed)
                for (const e of parsed.entries) all.push(e)
              })
          } catch { /* subdir inaccesible */ }
        }
      } catch { /* directorio inaccesible */ }
    }
  } catch { /* PROJECTS_DIR inaccesible */ }
  parsedFiles = stillPresent
  return all
}

// ─── API de uso de Anthropic (datos exactos = claude.ai/settings/usage) ──────

const USAGE_API_URL  = 'https://api.anthropic.com/api/oauth/usage'
const USAGE_API_BETA = 'oauth-2025-04-20'
// Two windows on purpose: refetch every 2 min, trust a value for 10 min. When they
// were the same (5 min) a cache written 0.3s after the daemon's tick looked "fresh"
// on the next tick, expired before the one after, and the strip fell back to the
// local estimate (e.g. 100% vs the real 41%) for minutes at a time.
export const API_FETCH_MIN_AGE_MS = 2 * 60_000
export const API_CACHE_TTL_MS     = 10 * 60_000

/** True when a cached API value is old enough to fetch again (cross-process throttle). */
export function apiFetchDue(ageMs: number): boolean {
  return ageMs >= API_FETCH_MIN_AGE_MS
}

/** True while a cached API value still overrides the local JSONL estimate. */
export function apiCacheValid(ageMs: number): boolean {
  return ageMs < API_CACHE_TTL_MS
}

const API_DISK_CACHE = path.join(getClaudestatDir(), 'api-cache.json')

interface UsageWindow { utilization: number; resets_at: string | null }
interface UsageAPIResponse {
  five_hour:        UsageWindow | null
  seven_day:        UsageWindow | null
  seven_day_sonnet: UsageWindow | null
  seven_day_opus:   UsageWindow | null
}

// Last fetch attempt in this process — failures (401/429/5xx/offline) write no disk
// cache, so without this the daemon would retry on every 60s tick.
let lastFetchAttempt = 0

/** True when the cached reading belongs to a 5h cycle that is already over. */
function cycleEnded(c: { cycleResetAt: number }, now: number): boolean {
  return c.cycleResetAt > 0 && c.cycleResetAt <= now
}

let apiCache: { cyclePct: number; weeklyPctAll: number; cycleResetAt: number; weeklyResetAt?: number; ts: number } | null = null

/**
 * Llama a la API de Anthropic para obtener los % de quota exactos que muestra claude.ai.
 * Actualiza apiCache si la llamada tiene éxito; de lo contrario, no hace nada (silent fallback).
 * Debe llamarse periódicamente desde el daemon y al inicio del MCP server.
 */
export async function refreshFromApi(): Promise<void> {
  // Shared disk cache: all processes (daemon + MCP) read/write the same file.
  // This ensures at most 1 API call per API_FETCH_MIN_AGE_MS across all processes.
  try {
    const raw  = fs.readFileSync(API_DISK_CACHE, 'utf8')
    const disk = JSON.parse(raw) as typeof apiCache
    if (disk && !apiFetchDue(Date.now() - disk.ts) && !cycleEnded(disk, Date.now())) {
      apiCache = disk
      invalidateQuotaCache()
      return
    }
  } catch { /* no disk cache yet — proceed to API */ }

  if (!apiFetchDue(Date.now() - lastFetchAttempt)) return
  const token = getOAuthAccessToken()
  if (!token) return
  lastFetchAttempt = Date.now()

  try {
    const ctrl  = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 3000)
    const res   = await fetch(USAGE_API_URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': USAGE_API_BETA },
      signal: ctrl.signal,
    })
    clearTimeout(timer)
    if (!res.ok) {
      process.stderr.write(`[claudestat] API quota fetch failed: HTTP ${res.status}\n`)
      return
    }

    const data = await res.json() as UsageAPIResponse
    const fh   = data.five_hour
    if (fh == null) return

    apiCache = {
      cyclePct:     Math.round(fh.utilization),
      weeklyPctAll: data.seven_day != null ? Math.round(data.seven_day.utilization) : 0,
      cycleResetAt: fh.resets_at ? new Date(fh.resets_at).getTime() : 0,
      weeklyResetAt: data.seven_day?.resets_at ? new Date(data.seven_day.resets_at).getTime() : 0,
      ts:           Date.now(),
    }
    try { fs.writeFileSync(API_DISK_CACHE, JSON.stringify(apiCache), 'utf8') } catch { }
    invalidateQuotaCache()
  } catch (e) { process.stderr.write(`[claudestat] API quota fetch failed, using JSONL estimation: ${e instanceof Error ? e.message : String(e)}\n`) }
}

// ─── Caché de 30 segundos ─────────────────────────────────────────────────────

let cache: { data: QuotaData; ts: number; plan?: ClaudePlan } | null = null
const CACHE_TTL = 30_000  // 30 segundos

// ─── Función principal ────────────────────────────────────────────────────────

/**
 * Calcula y retorna QuotaData.
 * Usa caché de 30s para no re-leer todos los JSONL en cada request del dashboard.
 * Pasar `forcePlan` para fijar el plan manualmente (por config del usuario).
 */
export function computeQuota(forcePlan?: ClaudePlan): QuotaData {
  const now = Date.now()

  if (cache && cache.plan === forcePlan && now - cache.ts < CACHE_TTL) {
    return cache.data
  }

  // Load API data from disk cache if in-memory is stale (shared across processes)
  if (!apiCache || !apiCacheValid(now - apiCache.ts)) {
    try {
      const raw  = fs.readFileSync(API_DISK_CACHE, 'utf8')
      const disk = JSON.parse(raw) as typeof apiCache
      if (disk && disk.ts > (apiCache?.ts ?? 0)) apiCache = disk
    } catch { }
  }

  const weekStart   = getWeekStart(now)
  const thirtyMinAgo = now - 30 * 60 * 1000

  // Leer entradas relevantes (última semana + un poco más para detección de plan)
  const entries = readAllEntries(weekStart - CYCLE_MS)

  // ─ Plan (prioridad: config manual → keychain → inferencia JSONL) ─
  let plan:       ClaudePlan
  let planSource: QuotaData['planSource']

  if (forcePlan) {
    plan       = forcePlan
    planSource = 'config'
  } else {
    // Intentar leer plan desde las credenciales del keychain (más fiable que inferir)
    const auth = readClaudeAuth()
    if (auth.source !== 'unknown' && auth.subscriptionType !== 'unknown') {
      plan       = subscriptionTypeToPlan(auth.subscriptionType, auth.rateLimitTier)
      planSource = 'keychain'
    } else {
      plan       = detectPlan(entries)
      planSource = 'inferred'
    }
  }
  const limits = PLAN_LIMITS[plan]

  // ─ Ciclo 5h: ventana deslizante [now-5h, now] ─
  const fiveHAgo     = now - CYCLE_MS
  const cycleResetAt = (Math.floor(now / CYCLE_MS) + 1) * CYCLE_MS  // epoch-aligned, matches claude.ai
  const cycleStart   = fiveHAgo   // inicio real de la ventana de conteo

  // Basado en tokens (como claude.ai/settings/usage)
  const cycleEntries = entries.filter(e => e.ts >= fiveHAgo)
  const cycleTokens = cycleEntries.reduce(
    (sum, e) => sum + (e.inputTokens ?? 0) + (e.outputTokens ?? 0), 0
  )
  const cyclePct = limits.tokens5h > 0 ? Math.min(100, Math.round(cycleTokens / limits.tokens5h * 100)) : 0

  // ─ Semanal por modelo: ventanas de 5 min con actividad ─
  // Contamos ventanas de 5 min distintas con al menos 1 respuesta por modelo
  const sonnetWindows = new Set<number>()
  const opusWindows   = new Set<number>()
  const haikuWindows  = new Set<number>()
  let weeklyTokensSonnet = 0
  let weeklyTokensOpus   = 0
  let weeklyTokensHaiku  = 0

  for (const e of entries) {
    if (e.type !== 'assistant' || e.ts < weekStart) continue
    const win    = Math.floor(e.ts / WINDOW_5MIN) * WINDOW_5MIN
    const tokens = (e.inputTokens ?? 0) + (e.outputTokens ?? 0)
    if      (e.model?.includes('opus'))  { opusWindows.add(win);   weeklyTokensOpus   += tokens }
    else if (e.model?.includes('haiku')) { haikuWindows.add(win);  weeklyTokensHaiku  += tokens }
    else                                 { sonnetWindows.add(win); weeklyTokensSonnet += tokens }
  }

  const weeklyHoursSonnet = parseFloat((sonnetWindows.size * 5 / 60).toFixed(1))
  const weeklyHoursOpus   = parseFloat((opusWindows.size   * 5 / 60).toFixed(1))
  const weeklyHoursHaiku  = parseFloat((haikuWindows.size  * 5 / 60).toFixed(1))

  // ─ Burn rate: tokens/min en los últimos 30 min ─
  const recentAssistant = entries.filter(e => e.type === 'assistant' && e.ts >= thirtyMinAgo)
  const totalRecentTok  = recentAssistant.reduce(
    (sum, e) => sum + (e.inputTokens ?? 0) + (e.outputTokens ?? 0), 0
  )
  const burnRateTokensPerMin = recentAssistant.length > 0
    ? Math.round(totalRecentTok / 30)
    : 0

  // ─ % semanal combinado (Sonnet + Opus, coincide con "Todos los modelos" de claude.ai) ─
  const weeklyPctAll = limits.weeklyHoursSonnet + limits.weeklyHoursOpus > 0
    ? Math.min(100, Math.round(
        (weeklyHoursSonnet + weeklyHoursOpus) / (limits.weeklyHoursSonnet + limits.weeklyHoursOpus) * 100
      ))
    : 0

  // Override with API data if fresh — matches claude.ai exactly
  const apiFresh = apiCache != null && apiCacheValid(Date.now() - apiCache.ts)
  // The cached reading belongs to a cycle that ended: a new one starts at 0
  const windowEnded = apiFresh && cycleEnded(apiCache!, now)
  const resolvedCyclePct     = windowEnded ? 0 : apiFresh ? apiCache!.cyclePct                     : cyclePct
  const resolvedWeeklyPctAll = apiFresh ? apiCache!.weeklyPctAll                                   : weeklyPctAll
  const resolvedCycleResetAt = (apiFresh && apiCache!.cycleResetAt > now) ? apiCache!.cycleResetAt  : cycleResetAt
  const resolvedCycleResetMs = Math.max(0, resolvedCycleResetAt - now)

  const data: QuotaData = {
    cyclePrompts:       cycleEntries.filter(e => e.type === 'human').length,
    cycleLimit:        limits.prompts5h,
    cyclePct:          resolvedCyclePct,
    pctSource:         apiFresh ? 'api' : 'estimated',
    cycleReal:         apiCache != null && apiCache.cycleResetAt > now ? { pct: apiCache.cyclePct, resetAt: apiCache.cycleResetAt } : null,
    cycleTokens,
    cycleLimitTokens: limits.tokens5h,
    cycleResetMs:     resolvedCycleResetMs,
    cycleResetAt:     resolvedCycleResetAt,
    cycleResetSource: (apiFresh && apiCache!.cycleResetAt > now) ? 'api' : 'estimated',
    cycleStartTs:      cycleStart,
    weeklyHoursSonnet,
    weeklyHoursOpus,
    weeklyHoursHaiku,
    weeklyTokensSonnet,
    weeklyTokensOpus,
    weeklyTokensHaiku,
    weeklyLimitSonnet: limits.weeklyHoursSonnet,
    weeklyLimitOpus:   limits.weeklyHoursOpus,
    weeklyResetAt:     (apiCache?.weeklyResetAt ?? 0) > now ? apiCache!.weeklyResetAt! : nextWeekStart(weekStart),
    weeklyPctAll:      resolvedWeeklyPctAll,
    weeklyModels:      weeklyModelShares(entries, weekStart),
    burnRateTokensPerMin,
    detectedPlan:      plan,
    planSource,
    computedAt:        now,
  }

  cache = { data, ts: now, plan: forcePlan }
  return data
}

/** Invalida la caché (llamar cuando llega un nuevo evento para que el siguiente /quota sea fresco) */
export function invalidateQuotaCache(): void {
  cache = null
}
