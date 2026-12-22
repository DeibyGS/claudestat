import { isPriced, pricingFor } from './pricing'

/** Fewer samples than this make an average meaningless: runway and deltas render "—". */
const MIN_SAMPLES = 3
const RUNWAY_TURNS = 10

export type Tone = 'ok' | 'warn' | 'crit' | 'flat'

interface CacheTokens { input_tokens?: number; cache_read?: number; cache_creation?: number }

/**
 * Turns left before the context window fills, from the average context growth per
 * turn over the last 10 turns. Negative steps (a compaction shrinking the context)
 * are skipped so one reset does not cancel the real growth rate.
 */
export function contextRunway(turns: { context_used?: number }[], window: number): number | null {
  const used = turns.map(t => t.context_used ?? 0).slice(-(RUNWAY_TURNS + 1))
  if (used.length < MIN_SAMPLES || window <= 0) return null
  const growth = used.slice(1).map((u, i) => u - used[i]).filter(d => d >= 0)
  if (growth.length === 0) return null
  const avg = growth.reduce((s, d) => s + d, 0) / growth.length
  if (avg <= 0) return null
  return Math.max(0, Math.floor((window - used[used.length - 1]) / avg))
}

/** Percent difference of `current` vs the average of `values` (current included). */
export function deltaPct(current: number, values: number[]): number | null {
  if (values.length < MIN_SAMPLES) return null
  const avg = values.reduce((s, v) => s + v, 0) / values.length
  return avg > 0 ? (current - avg) / avg * 100 : null
}

/** Share of prompt tokens served from cache, 0–100; null when there were none. */
export function cacheHitPct(t: CacheTokens): number | null {
  const read = t.cache_read ?? 0
  const total = (t.input_tokens ?? 0) + read + (t.cache_creation ?? 0)
  return total > 0 ? read / total * 100 : null
}

/** Last turn's hit rate minus the whole session's, in percentage points. */
export function cacheHitDeltaPts(turns: CacheTokens[]): number | null {
  if (turns.length < MIN_SAMPLES) return null
  const sum = (k: keyof CacheTokens) => turns.reduce((s, t) => s + (t[k] ?? 0), 0)
  const session = cacheHitPct({ input_tokens: sum('input_tokens'), cache_read: sum('cache_read'), cache_creation: sum('cache_creation') })
  const last = cacheHitPct(turns[turns.length - 1])
  return session === null || last === null ? null : last - session
}

/**
 * Dollars saved because cache reads bill at the cache-read rate instead of the full
 * input rate, priced with each turn's own model. Null when no turn has a known
 * price — an unpriced model must never look like "$0 saved".
 */
export function cacheSavingsUsd(turns: { model?: string; cache_read?: number }[]): number | null {
  let saved = 0
  let priced = false
  for (const t of turns) {
    if (!isPriced(t.model)) continue
    const p = pricingFor(t.model)
    saved += (t.cache_read ?? 0) * (p.input - p.cacheRead) / 1_000_000
    priced = true
  }
  return priced ? saved : null
}

/** Cost per hour of elapsed time; null under a minute, where the rate is noise. */
export function burnRatePerHour(costUsd: number, startMs: number, endMs: number): number | null {
  const ms = endMs - startMs
  return ms >= 60_000 ? costUsd / (ms / 3_600_000) : null
}

// ── Status tags (KpiBand thresholds) ──────────────────────────────────────────

export function contextTag(pct: number): { tone: Tone; label: string } {
  return pct >= 90 ? { tone: 'crit', label: 'critical' } : pct >= 75 ? { tone: 'warn', label: 'high' } : { tone: 'ok', label: 'healthy' }
}

/** Within ±10% of the session average counts as "on avg". */
export function blockTag(delta: number): { tone: Tone; label: string } {
  return delta > 10 ? { tone: 'warn', label: 'above avg' } : delta < -10 ? { tone: 'ok', label: 'below avg' } : { tone: 'flat', label: 'on avg' }
}

export function efficiencyTag(score: number): { tone: Tone; label: string } {
  return score >= 75 ? { tone: 'ok', label: 'efficient' } : score >= 50 ? { tone: 'warn', label: 'improvable' } : { tone: 'crit', label: 'low' }
}

export function cacheTag(pct: number): { tone: Tone; label: string } {
  return pct >= 80 ? { tone: 'ok', label: 'excellent' } : pct >= 60 ? { tone: 'warn', label: 'improvable' } : { tone: 'crit', label: 'low' }
}
