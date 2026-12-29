/**
 * kill-switch.ts — Decides when the quota kill switch is active and maintains
 * pause.signal, the file the PreToolUse hook reads.
 *
 * Only a percentage from the usage API can block. The local estimate can be far
 * off (100% vs a real 41%), so it produces a warning and nothing else.
 */

import fs   from 'fs'
import path from 'path'
import type { ClaudestatConfig } from './config'
import { CYCLE_MS, type QuotaData } from './quota-tracker'
import { getClaudestatDir, getPauseSignalFile } from './paths'

export interface PauseSignal {
  message:   string
  estimated: boolean
  expiresAt: number   // the hook ignores the signal from this time on
}

type KillSwitchConfig = Pick<ClaudestatConfig, 'killSwitchEnabled' | 'killSwitchThreshold'>
type KillSwitchQuota  = Pick<QuotaData, 'cyclePct' | 'cycleReal' | 'cycleResetAt'>

const FALLBACK_TTL_MS = 5 * 60_000

function resumeFile(): string {
  return path.join(getClaudestatDir(), 'pause.resumed')
}

/**
 * `claudestat resume` covers the cycle running at that moment. The API tells when
 * that cycle started; without it, the reset known at the time has to do.
 */
function isResumed(quota: KillSwitchQuota, now: number): boolean {
  try {
    const { at, until } = JSON.parse(fs.readFileSync(resumeFile(), 'utf8')) as { at: number; until: number }
    return quota.cycleReal ? at >= quota.cycleReal.resetAt - CYCLE_MS : now < until
  } catch {
    return false
  }
}

export function readPauseSignal(): PauseSignal | null {
  try { return JSON.parse(fs.readFileSync(getPauseSignalFile(), 'utf8')) as PauseSignal } catch { return null }
}

export function clearPauseSignal(): void {
  try { fs.unlinkSync(getPauseSignalFile()) } catch {}
}

function writeSignal(signal: PauseSignal): void {
  const file = getPauseSignalFile()
  const tmp  = `${file}.tmp`
  // rename is atomic: the hook never reads a half-written signal
  fs.writeFileSync(tmp, JSON.stringify(signal))
  fs.renameSync(tmp, file)
}

function formatMs(ms: number): string {
  const min = Math.ceil(Math.max(0, ms) / 60_000)
  return min >= 60 ? `${Math.floor(min / 60)}h ${min % 60}m` : `${min}m`
}

export interface KillSwitchState { blocked: boolean; estimated: boolean; reason?: string; resetAt: number }

/** `reason` is set whenever the threshold is reached, also when that only warns. */
export function evaluateKillSwitch(cfg: KillSwitchConfig, quota: KillSwitchQuota, now = Date.now()): KillSwitchState {
  const off = { blocked: false, estimated: false, resetAt: quota.cycleResetAt }
  if (!cfg.killSwitchEnabled || isResumed(quota, now)) return off

  const real    = quota.cycleReal
  const blocked = real !== null && real.pct >= cfg.killSwitchThreshold
  if (!blocked && quota.cyclePct < cfg.killSwitchThreshold) return off

  // Without a recent API answer cycleResetAt is a guess; the real block keeps its own
  const resetAt = blocked ? real.resetAt : quota.cycleResetAt
  const pct = blocked ? `${real.pct}%` : `${quota.cyclePct}% (estimated)`
  return {
    blocked, estimated: !blocked, resetAt,
    reason: `Quota at ${pct} — kill switch threshold is ${cfg.killSwitchThreshold}%. Resets in ${formatMs(resetAt - now)}.`,
  }
}

/** Writes or removes pause.signal for the current quota. */
export function updatePauseSignal(cfg: KillSwitchConfig, quota: KillSwitchQuota, now = Date.now()): KillSwitchState {
  const state = evaluateKillSwitch(cfg, quota, now)
  if (!state.reason) { clearPauseSignal(); return state }
  writeSignal({
    message:   state.reason,
    estimated: state.estimated,
    expiresAt: state.resetAt > now ? state.resetAt : now + FALLBACK_TTL_MS,
  })
  return state
}

/** Lifts the pause until the cycle resets. Returns false when nothing was paused. */
export function resumeFromPause(now = Date.now()): boolean {
  if (!fs.existsSync(getPauseSignalFile())) return false
  const signal = readPauseSignal()
  // Without this the daemon would write the signal again within a minute
  fs.writeFileSync(resumeFile(), JSON.stringify({ at: now, until: signal?.expiresAt ?? now + CYCLE_MS }))
  clearPauseSignal()
  return true
}
