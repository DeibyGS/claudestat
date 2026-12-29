# `@statforge/claudestat` — Programmatic Library API

> **⚠️ @experimental — the public library surface may change in any minor or patch
> release until v2.0.0.** Pin to exact versions (`"@statforge/claudestat": "1.26.0"`)
> until the API stabilizes.

claudestat exposes a TypeScript library entry in addition to the `claudestat` CLI.
You can now read sessions, tokens, costs, and intelligence signals programmatically — no `spawn`,
no output parsing.

## Quick start

```ts
import {
  dbOps,
  findPricing,
  estimateCost,
  analyzeSession,
  computeProjection,
  computeQuota,
  configure,
} from '@statforge/claudestat'

// Opt out of the daemon-required guard (for CI / batch jobs that accept stale data):
configure({ throwOnNoDaemon: false })
```

By default, **the first `dbOps.*` call probes `http://127.0.0.1:7337/health`** and throws
`DaemonNotRunningError` if the daemon is down. Pure functions (`findPricing`, `analyzeSession`,
`computeProjection`, etc.) never probe and work regardless.

## Examples

### 1 — Recent sessions

```ts
import { dbOps } from '@statforge/claudestat'

const sessions = dbOps.getAllSessions(20)
for (const s of sessions) {
  console.log(`${s.id} · ${s.source} · $${(s.total_cost_usd ?? 0).toFixed(2)} · ${s.started_at}`)
}
```

### 2 — Loop detection over a session's events

```ts
import { dbOps, analyzeSession } from '@statforge/claudestat'

const [session] = dbOps.getAllSessions(1)
if (session) {
  const events = dbOps.getSessionEvents(session.id)
  const report = analyzeSession(events, session.total_cost_usd ?? 0)
  console.log(`Loops: ${report.loopsDetected} · Efficiency: ${report.efficiencyScore.toFixed(2)}`)
}
```

### 3 — 30-day cost forecast

```ts
import { computeProjection } from '@statforge/claudestat'

const proj = computeProjection(30)
console.log(`Projected 30-day cost: $${proj.projectedCost.toFixed(2)}`)
```

## Daemon guard

| Situation | Default | With `configure({throwOnNoDaemon:false})` or `CLAUDESTAT_LIB_THROW_ON_NO_DAEMON=0` |
|---|---|---|
| First `dbOps.*` call, daemon down | Throws `DaemonNotRunningError` | Logs `console.warn` + reads stale-but-present data |
| Pure-function call (no `dbOps`) | Never probes | Never probes |
| Subsequent `dbOps.*` calls | Cached — no re-probe | Same |

The check uses `curl -s -m 1 http://127.0.0.1:${PORT}/health` (synchronous, ~10 ms).
If `curl` is missing from the host, the check is skipped with a warning.

### Configurable port

The daemon port resolves from (in priority order):
1. `CLAUDESTAT_DAEMON_PORT` environment variable
2. `readConfig().port` from `~/.claudestat/config.json` (default `7337`)

## Available surface

**`dbOps` (read-only)** — 50+ query functions. A representative subset:
`getSession`, `getLatestSession`, `getAllSessions(limit?)`,
`getSessionsInRange(startMs, endMs)`, `getSessionEvents(id)`, `getSessionEventsRecent(id, limit?)`,
`getRecentSessions(days?)`, `getTopTools(...)`, `getToolCountsForSession(id)`,
`getToolCountsByRange(s, e, source?)`, `getDailyActivity(days?)`, `getModelBreakdown(days?)`,
`getProjectCosts(days?)`, `getQuotaStats(sinceMs)`, `getDbStats()`. The full read-only namespace
also includes projections, analytics, orchestration, billing blocks, intents, and more — see the
type surface in `src/db.ts` (`dbOps`).

**Pricing** — `findPricing`, `estimateCost`, `estimateTokensFromToolCounts`,
`getContextWindow`, `MODEL_PRICING`, `KNOWN_CONTEXT_WINDOWS`, `PRICING`.

**Intelligence** — `analyzeSession(events, costUsd)`, `detectLoops`,
`detectErrorPersistence`, `normalizeToolInput`,
`calcEfficiencyScore`, `detectExactRetries`, `computeErrorRate`, `computeFileChurn`,
`detectSeqCycles`, `predictSaturation`, `analyzePatterns`.

**Forecasting & quota** — `computeProjection(days?)`, `getWeeklyInsightData(days?)`,
`getUsageInsights(days?)`, `computeQuota(forcePlan?)`.

**MCP** — `createMcpServer(options?)`, to build an MCP server with your own tools.

**Types** — `SessionRow`, `EventRow`, `BlockCostEntry`, `BillingBlock`, `DailyActivity`,
`DailySummary`, `OrchRunRow`, `ModelPrice`, `ModelPricing`, `IntelligenceReport`, `LoopAlert`,
`LoopContext`, `SaturationPrediction`, `PatternInsight`, `CostProjection`, `QuotaData`,
`WeeklyInsightData`, `UsageInsightsData`.

**Subpaths** —
- `@statforge/claudestat` (default — see exports above)
- `@statforge/claudestat/advanced` (same surface today)
- `@statforge/claudestat/cli` (the `claudestat` executable)
- `@statforge/claudestat/mcp` (the MCP stdio server)

## Not included

- Async JSONL readers (`getAllBlockCostsForSession`, `getSessionPrompts`)
- Database writes: use `dbOps` for reading only, its write functions are not supported

See the [roadmap](../ROADMAP.md) for future plans.
