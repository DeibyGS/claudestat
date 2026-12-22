import { isPriced, pricingFor } from './pricing'

interface CostTurn { ts: number; cost_usd?: number | null; priced?: boolean }
interface ThinkingTurn { model?: string; output_tokens?: number; thinking_tokens_est?: number }

const pct = (part: number, whole: number) => Math.round(part / whole * 100)

/** Added/removed lines with net and the added share of the split bar; null when the source has no patch data (OC). */
export function linesSummary(added: number | null | undefined, removed: number | null | undefined) {
  if (added == null && removed == null) return null
  const a = added ?? 0, r = removed ?? 0
  return { added: a, removed: r, net: a - r, addedPct: a + r > 0 ? pct(a, a + r) : null }
}

/** API share of API + tool time, 0–100; null when no time was measured. */
export function apiShare(apiMs: number | null | undefined, toolMs: number | null | undefined): number | null {
  if (apiMs == null || toolMs == null || apiMs + toolMs <= 0) return null
  return pct(apiMs, apiMs + toolMs)
}

/**
 * Thinking tokens, their share of output tokens and their cost at each turn's own
 * output price. Cost stays null unless some turn with thinking has a known price,
 * so an unpriced model never reads as "$0".
 */
export function thinkingStats(turns: ThinkingTurn[], total: number | null | undefined) {
  if (total == null) return { tokens: null, sharePct: null, costUsd: null }
  const output = turns.reduce((s, t) => s + (t.output_tokens ?? 0), 0)
  let cost = 0, priced = false
  for (const t of turns) {
    if (!t.thinking_tokens_est || !isPriced(t.model)) continue
    cost += t.thinking_tokens_est * pricingFor(t.model).output / 1_000_000
    priced = true
  }
  // CC thinking is a chars/4 estimate, so it can overshoot the real output count
  const sharePct = output > 0 ? Math.min(100, pct(total, output)) : null
  return { tokens: total, sharePct, costUsd: priced ? cost : null }
}

/** Position (0–100) of each compaction on the session's start→now timeline. */
export function compactionMarks<T extends { ts: number }>(compactions: T[], startMs: number, nowMs: number) {
  const span = nowMs - startMs
  if (span <= 0) return []
  return compactions.map(c => ({ ...c, pct: Math.min(100, Math.max(0, (c.ts - startMs) / span * 100)) }))
}

/** Last, average and max cost over priced turns only; `maxTurn` is 1-based in session order. */
export function turnCostStats(turns: CostTurn[]) {
  const known = turns
    .map((t, i) => ({ cost: t.priced && t.cost_usd != null ? t.cost_usd : null, turn: i + 1 }))
    .filter((t): t is { cost: number; turn: number } => t.cost !== null)
  if (known.length === 0) return null
  const top = known.reduce((m, t) => t.cost > m.cost ? t : m)
  return {
    last: known[known.length - 1].cost,
    avg: known.reduce((s, t) => s + t.cost, 0) / known.length,
    max: top.cost,
    maxTurn: top.turn,
    unpriced: turns.length - known.length,
  }
}
