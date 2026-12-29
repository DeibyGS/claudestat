/**
 * hooks-config.ts — Claude Code hook entries: detection, install, repair, removal.
 *
 * Shared by install, doctor and the daemon.
 */

import fs   from 'fs'
import path from 'path'
import { getClaudeDir, getClaudestatDir, isWindows } from './paths'

export const HOOK_TYPES = ['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'] as const

export function getHookScript(): string {
  return path.join(getClaudestatDir(), 'hooks', 'event.js')
}

function packagedHookScript(): string {
  return path.join(__dirname, '..', 'hooks', 'event.js')
}

export function hookCommand(eventType: string): string {
  return `node "${getHookScript()}" ${eventType}`
}

// Users adapt the command: VAR=value before it, another node name, a redirect after it
const NODE_BIN    = String.raw`node(?:js|-?\d+)?(?:\.exe)?`
const OUR_COMMAND = new RegExp(String.raw`^(?:\w+=\S*\s+)*(?:"[^"]*[\\/]${NODE_BIN}"|\S*${NODE_BIN})\s+"?([^"]+?)"?\s+(?:${HOOK_TYPES.join('|')})(?=\s|[;&|>]|$)`)

/**
 * True for `node "<data dir>/hooks/event.js" <EventType>`, under any data dir named
 * after claudestat. Another command on that file (a linter, a copy) is not ours.
 */
export function isClaudestatHook(hook: any): boolean {
  if (typeof hook?.command !== 'string') return false
  const [, script] = hook.command.match(OUR_COMMAND) ?? []
  return script !== undefined
    && (script === getHookScript() || /claudestat[^\\/]*[\\/]+hooks[\\/]+event\.js$/.test(script))
}

export function hasClaudestatHook(entry: any): boolean {
  return Array.isArray(entry?.hooks) && entry.hooks.some(isClaudestatHook)
}

/** True when every lifecycle event has our hook. */
export function allHooksInstalled(settings: any): boolean {
  return HOOK_TYPES.every(t => settings?.hooks?.[t]?.some?.(hasClaudestatHook))
}

/** Same, for the settings.json on disk; unreadable counts as not installed. */
export function hooksInstalled(): boolean {
  try {
    return allHooksInstalled(JSON.parse(fs.readFileSync(path.join(getClaudeDir(), 'settings.json'), 'utf8')))
  } catch {
    return false
  }
}

/** Adds missing hooks and rewrites outdated commands in place. */
export function applyHooks(settings: Record<string, any>): { added: string[]; updated: string[] } {
  const added: string[] = []
  const updated: string[] = []
  settings.hooks ??= {}
  for (const type of HOOK_TYPES) {
    settings.hooks[type] ??= []
    const command = hookCommand(type)
    const ours = settings.hooks[type].flatMap((e: any) => e?.hooks ?? []).filter(isClaudestatHook)
    if (ours.length === 0) {
      settings.hooks[type].push({ matcher: '.*', hooks: [{ type: 'command', command }] })
      added.push(type)
    } else if (ours.some((h: any) => h.command !== command)) {
      for (const h of ours) h.command = command
      updated.push(type)
    }
  }
  return { added, updated }
}

/** Removes only our hooks; an entry shared with another tool keeps the rest. */
export function removeHooks(settings: Record<string, any>): number {
  let removed = 0
  for (const type of Object.keys(settings.hooks ?? {})) {
    if (!Array.isArray(settings.hooks[type])) continue
    settings.hooks[type] = settings.hooks[type].filter((entry: any) => {
      if (!hasClaudestatHook(entry)) return true
      const before = entry.hooks.length
      entry.hooks = entry.hooks.filter((h: any) => !isClaudestatHook(h))
      removed += before - entry.hooks.length
      return entry.hooks.length > 0
    })
  }
  return removed
}

export function deployHookScript(): void {
  const target = getHookScript()
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(packagedHookScript(), target)
  if (!isWindows) fs.chmodSync(target, 0o755)
}

/** False when the deployed copy is missing or differs from the packaged one. */
export function hookScriptCurrent(): boolean {
  try {
    return fs.readFileSync(getHookScript(), 'utf8') === fs.readFileSync(packagedHookScript(), 'utf8')
  } catch {
    return false
  }
}

/**
 * An npm upgrade replaces the package but not the copy Claude Code runs.
 * Only touches an existing copy: installing hooks stays an explicit action.
 */
export function refreshDeployedHookScript(): boolean {
  if (!fs.existsSync(getHookScript()) || !fs.existsSync(packagedHookScript()) || hookScriptCurrent()) return false
  deployHookScript()
  return true
}
