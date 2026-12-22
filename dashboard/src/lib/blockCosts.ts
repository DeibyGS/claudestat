import type { BlockCost } from '../types'

// Minimal shapes so the matcher stays testable without the TracePanel types
export interface BlockLike  { index: number; tools: { ts: number }[]; endTs?: number }
export interface PromptLike { index: number; ts: number }

const anchorOf = (bc: BlockCost) => bc.startTs ?? bc.endTs

/** Latest item with ts <= at (items need not be sorted). */
function latestAtOrBefore<T extends { ts: number }>(items: T[], at: number): T | undefined {
  let best: T | undefined
  for (const it of items) if (it.ts <= at && (!best || it.ts > best.ts)) best = it
  return best
}

function sum(a: BlockCost | undefined, b: BlockCost): BlockCost {
  if (!a) return { ...b }
  return {
    ...a,
    inputUsd:       a.inputUsd     + b.inputUsd,
    outputUsd:      a.outputUsd    + b.outputUsd,
    totalUsd:       a.totalUsd     + b.totalUsd,
    inputTokens:    a.inputTokens  + b.inputTokens,
    outputTokens:   a.outputTokens + b.outputTokens,
    cacheRead:      (a.cacheRead      ?? 0) + (b.cacheRead      ?? 0),
    cache_creation: (a.cache_creation ?? 0) + (b.cache_creation ?? 0),
    // context is a level, not a flow: keep the latest entry's value
    context_used:   b.context_used   ?? a.context_used,
    context_window: b.context_window ?? a.context_window,
  }
}

/**
 * Matches cost entries to blocks by time instead of array position.
 *
 * Position broke whenever the two sides counted blocks differently: the SSE init
 * keeps only the last N events, the backend drops $0 blocks, and OpenCode reports
 * one entry per step rather than per turn. Both sides share the user prompts, so an
 * entry belongs to the latest prompt at or before its timestamp, and a block to the
 * latest prompt at or before its first tool. When several blocks share one prompt
 * the entry goes to the last of them that had started by then.
 * Entries without timestamps, or whose prompt has no visible block, are left out —
 * a missing cost is better than one shown on the wrong block.
 */
export function costsByBlock(blocks: BlockLike[], costs: BlockCost[], prompts: PromptLike[]): Map<number, BlockCost> {
  const out = new Map<number, BlockCost>()
  if (blocks.length === 0) return out

  // A block with no tools (text-only answer) starts at the prompt sent between the
  // previous Stop and its own; with none, where the previous block ended
  const starts = blocks.map((b, i): number | undefined => {
    if (b.tools[0]) return b.tools[0].ts
    const lo = blocks[i - 1]?.endTs ?? -Infinity
    const hi = b.endTs ?? Infinity
    return latestAtOrBefore(prompts.filter(p => p.ts > lo), hi)?.ts ?? blocks[i - 1]?.endTs
  })
  // Keyed by prompt ts: OpenCode turns without a block share index 0
  const promptKeys = blocks.map((_, i) => {
    const s = starts[i]
    return s === undefined ? undefined : latestAtOrBefore(prompts, s)?.ts
  })

  for (const bc of costs) {
    const at = anchorOf(bc)
    if (at === undefined) continue
    let target: number | undefined
    if (prompts.length > 0) {
      const key = latestAtOrBefore(prompts, at)?.ts
      if (key === undefined) continue
      const candidates = blocks.map((_, i) => i).filter(i => promptKeys[i] === key)
      if (candidates.length === 0) continue
      const started = candidates.filter(i => (starts[i] ?? Infinity) <= at)
      target = started.length > 0 ? started[started.length - 1] : candidates[0]
    } else {
      // No prompts known: fall back to Stop windows (previous end, own end]
      target = blocks.findIndex((b, i) => {
        const lo = i === 0 ? (starts[0] ?? -Infinity) : (blocks[i - 1].endTs ?? -Infinity)
        const hi = b.endTs ?? Infinity
        return (i === 0 ? at >= lo : at > lo) && at <= hi
      })
      if (target < 0) continue
    }
    const idx = blocks[target].index
    out.set(idx, sum(out.get(idx), bc))
  }
  return out
}

/**
 * Replaces one session's entries with its fetched history (GET
 * /api/sessions/:id/block-costs, read fresh). Live entries of that session are
 * dropped rather than deduped: CC live entries carry only endTs while history
 * entries anchor on startTs, so they can't be matched reliably and keeping
 * them would count a block twice.
 */
export function mergeSessionBlockCosts(all: BlockCost[], sessionId: string, fetched: BlockCost[]): BlockCost[] {
  return [...all.filter(c => c.sessionId !== sessionId), ...fetched.map(c => ({ ...c, sessionId }))]
}

/**
 * SSE init carries only the latest CC/OC sessions' history: replace those and
 * keep the rest, so a reconnect doesn't wipe the focused session's costs.
 */
export function mergeInitBlockCosts(prev: BlockCost[], init: BlockCost[]): BlockCost[] {
  const initSessions = new Set(init.map(c => c.sessionId))
  return [...prev.filter(c => c.sessionId && !initSessions.has(c.sessionId)), ...init]
}
