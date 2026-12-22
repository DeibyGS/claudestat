import type { QuotaData } from '../types'
import { fmtDuration, fmtTok } from './shared'
import { modelColor, modelLabel } from '../lib/modelLabel'

// Shell CSS (.cs-quota, .cs-q, .cs-meter, ...) is injected once by Sidebar.tsx

const PLAN_LABEL: Record<string, string> = {
  free: 'Free', pro: 'Pro', max5: 'Max 5×', max20: 'Max 20×',
  team: 'Team', enterprise: 'Enterprise',
}

function meterColor(pct: number): string {
  return pct > 85 ? 'var(--crit)' : pct > 65 ? 'var(--warn)' : 'var(--accent)'
}

export function QuotaStrip({ quota }: { quota?: QuotaData }) {
  if (!quota) {
    return (
      <div className="cs-quota" style={{ display: 'flex' }}>
        <span className="cs-plan">—</span>
        <span style={{ fontSize: 11, color: 'var(--faint)' }}>Sin datos de cuota</span>
      </div>
    )
  }

  // Team/Enterprise have no local token limit (never "over" it) — same for any
  // plan we failed to resolve: showing a % there would be fabricated, not measured.
  const hasCycleLimit = quota.cycleLimitTokens > 0
  // Weekly % is measured when it comes from the usage API or a plan with known hour limits
  const hasWeekly = quota.cycleResetSource === 'api' || quota.weeklyLimitSonnet + quota.weeklyLimitOpus > 0
  const weeklyPct = quota.weeklyPctAll
  const models    = quota.weeklyModels ?? []
  const resetAt   = quota.cycleResetAt || (Date.now() + quota.cycleResetMs)
  const resetMs   = Math.max(0, resetAt - Date.now())

  // Depletion projection from the same cyclePct the bar shows (API value when fresh).
  // Local token counts don't match the plan's units (Opus + cache skew them), so the
  // remaining budget is derived by scaling this cycle's tokens to the 100% mark.
  let depletionNote: string | null = null
  if (hasCycleLimit && quota.burnRateTokensPerMin > 0 && quota.cyclePct > 0) {
    const remaining = quota.cycleTokens * Math.max(0, 100 - quota.cyclePct) / quota.cyclePct
    const msToDeplete = (remaining / quota.burnRateTokensPerMin) * 60_000
    if (msToDeplete < resetMs) {
      depletionNote = `Al ritmo actual agotas el ciclo en ${fmtDuration(msToDeplete)}, ${fmtDuration(resetMs - msToDeplete)} antes del reinicio`
    }
  }

  return (
    <div className="cs-quota" aria-label="Cuota del plan">
      <span className="cs-plan">{PLAN_LABEL[quota.detectedPlan] ?? quota.detectedPlan}</span>

      {hasCycleLimit && (
        <div className="cs-q cs-q-cycle">
          <div className="cs-q-top">
            <span>Ciclo 5h · reinicia en <b>{fmtDuration(resetMs)}</b></span>
            <b>{quota.cyclePct}%</b>
          </div>
          <div className="cs-meter">
            <i style={{ width: `${quota.cyclePct}%`, background: meterColor(quota.cyclePct) }} />
          </div>
        </div>
      )}

      {hasWeekly && (
        <div className="cs-q cs-q-week">
          <div className="cs-q-top"><span>Semanal</span><b>{weeklyPct}%</b></div>
          <div className="cs-meter"><i style={{ width: `${weeklyPct}%`, background: meterColor(weeklyPct) }} /></div>
        </div>
      )}

      {models.length > 0 && (
        // Share of the week's estimated cost per model — what actually ate the quota
        <div className="cs-q cs-q-models" aria-label="Modelos de la semana">
          <div className="cs-q-top">
            <span>Modelos</span>
            <span className="cs-q-legend">
              {models.map(m => <span key={m.model}>{modelLabel(m.model)} <b>{m.share}%</b></span>)}
            </span>
          </div>
          <div className="cs-meter cs-meter-stack">
            {models.map(m => (
              <i key={m.model} title={`${modelLabel(m.model)} ${m.share}%`}
                 style={{ width: `${m.share}%`, background: modelColor(m.model) }} />
            ))}
          </div>
        </div>
      )}

      <div className="cs-q cs-q-rate">
        <div className="cs-q-top">
          <span>Ritmo</span>
          <b>{quota.burnRateTokensPerMin > 0 ? `${fmtTok(quota.burnRateTokensPerMin)}/min` : '—'}</b>
        </div>
      </div>

      {depletionNote && <div className="cs-q-note" role="status">⚠ {depletionNote}</div>}
    </div>
  )
}
