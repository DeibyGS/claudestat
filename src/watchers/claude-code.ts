/**
 * claude-code.ts — WatcherAdapter para Claude Code
 *
 * Claude Code escribe trazas JSONL en ~/.claude/projects/{hash}/{session-id}.jsonl
 * Cada línea "assistant" contiene usage tokens y modelo.
 */

import path from 'path'
import fs   from 'fs/promises'
import fsSync from 'fs'
import { type WatcherAdapter, type ParsedEvent, registerAdapter, clampGapMs } from './adapter'
import { getClaudeDir } from '../paths'
import { costFromPricing, inputCostFromPricing, getContextWindow, pricingForUsage, DEFAULT_MODEL, type TokenUsage } from '../pricing'
import { priceUsage } from '../model-pricing'
import { isDuplicateMessageId, readCostStateUsd, parentSessionIdFromPath } from '../jsonl'
import type { CostUpdate, JsonlToolUse, CompactionRow } from '../db'
import type { BlockCostEntry } from '../db'

function projectsDir(): string { return path.join(getClaudeDir(), 'projects') }

interface FileState {
  offset:       number
  lastAccess:   number
  totals:       CostUpdate
  seenIds:      Set<string>
  costStateUsd?: number
}

const fileOffsets = new Map<string, FileState>()
const FILE_OFFSET_TTL = 30 * 60_000

function cleanupStaleOffsets() {
  const now = Date.now()
  for (const [key, entry] of fileOffsets) {
    if (now - entry.lastAccess > FILE_OFFSET_TTL) fileOffsets.delete(key)
  }
}

function toolUsesFrom(content: unknown, timestamp: unknown): JsonlToolUse[] {
  if (!Array.isArray(content)) return []
  const parsed = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN
  const ts = Number.isNaN(parsed) ? Date.now() : parsed
  const out: JsonlToolUse[] = []
  for (const block of content as any[]) {
    if (block?.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string') continue
    out.push({ id: block.id, name: block.name, input: JSON.stringify(block.input ?? {}), ts })
  }
  return out
}

function toolResultsFrom(content: unknown, timestamp: unknown): { id: string; ts: number }[] {
  const ts = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN
  if (!Array.isArray(content) || Number.isNaN(ts)) return []
  return content
    .filter((b: any) => b?.type === 'tool_result' && typeof b.tool_use_id === 'string')
    .map((b: any) => ({ id: b.tool_use_id, ts }))
}

/**
 * Bytes that hold complete lines. Claude Code may be in the middle of writing the
 * last one: it is left for the next poll, unless it already parses.
 */
function completeLength(buf: Buffer): number {
  const end = buf.lastIndexOf(0x0a) + 1
  const tail = buf.toString('utf8', end)
  if (!tail.trim()) return buf.length
  try { JSON.parse(tail); return buf.length } catch { return end }
}

export async function processJSONL(filePath: string): Promise<CostUpdate | null> {
  let fd: Awaited<ReturnType<typeof fs.open>> | undefined
  try {
    fd = await fs.open(filePath, 'r')
    const currentSize = (await fd.stat()).size

    // File was truncated (e.g., /compact) — drop cached state and re-read from start
    let state = fileOffsets.get(filePath)
    if (state && currentSize < state.offset) {
      fileOffsets.delete(filePath)
      state = undefined
    }

    const fromByte = state?.offset ?? 0

    // Nothing new — return cached totals without lastEntry to avoid duplicate SSE
    if (currentSize === fromByte && state) return { ...state.totals, lastEntry: undefined, toolUses: undefined, toolResults: undefined }

    // Read only the new bytes since last processed offset
    const buf = Buffer.alloc(currentSize - fromByte)
    await fd.read(buf, 0, buf.length, fromByte)
    const consumed = completeLength(buf)
    const newContent = buf.toString('utf8', 0, consumed)

    // Accumulate on top of previous totals (or start from zero on first read)
    const prevTotals = state?.totals
    const seenIds = state?.seenIds ?? new Set<string>()
    let costStateUsd = state?.costStateUsd
    const totals: CostUpdate = {
      input_tokens:   prevTotals?.input_tokens   ?? 0,
      output_tokens:  prevTotals?.output_tokens  ?? 0,
      cache_read:     prevTotals?.cache_read      ?? 0,
      cache_creation: prevTotals?.cache_creation  ?? 0,
      cost_usd:       prevTotals?.cost_usd        ?? 0,
      context_used:   prevTotals?.context_used    ?? 0,
      context_window: prevTotals?.context_window  ?? 200_000,
      firstTs:        prevTotals?.firstTs,
      lastModel:      prevTotals?.lastModel,
      cwd:            prevTotals?.cwd,
      gitBranch:      prevTotals?.gitBranch,
    }
    const toolUses: JsonlToolUse[] = []
    const toolResults: { id: string; ts: number }[] = []

    let lastInputUsd     = 0
    let lastOutputUsd    = 0
    let lastInputTokens  = 0
    let lastOutputTokens = 0
    let lastCacheRead    = 0
    let lastCacheCreate  = 0
    let hasNewAssistant  = false

    for (const raw of newContent.split('\n')) {
      const line = raw.trim()
      if (!line) continue
      try {
        const obj = JSON.parse(line)
        const costState = readCostStateUsd(obj)
        if (costState !== undefined) { costStateUsd = costState; continue }
        // Every message line carries the session's cwd/branch — hooks are not needed
        if (typeof obj.cwd === 'string' && obj.cwd) totals.cwd = obj.cwd
        // CC writes 'HEAD' outside a git repo (and on detached HEAD) — not a branch
        if (typeof obj.gitBranch === 'string' && obj.gitBranch && obj.gitBranch !== 'HEAD') totals.gitBranch = obj.gitBranch
        if (obj.type === 'user') toolResults.push(...toolResultsFrom(obj.message?.content, obj.timestamp))
        if (obj.type !== 'assistant') continue
        const msg = obj.message
        // Collected before the duplicate-id skip: each tool_use of one API call
        // arrives on its own line, all sharing that call's message.id
        toolUses.push(...toolUsesFrom(msg?.content, obj.timestamp))
        if (!msg?.usage) continue

        // Same API call is logged once per content block (repeated id + usage)
        if (isDuplicateMessageId(msg.id, seenIds)) continue

        const usage = msg.usage as TokenUsage
        const model = msg.model ?? DEFAULT_MODEL
        hasNewAssistant = true

        if (obj.timestamp) {
          try {
            const ts = new Date(obj.timestamp as string).getTime()
            if (totals.firstTs === undefined) totals.firstTs = ts
            totals.lastTs = ts
          } catch { /* ignore */ }
        }

        totals.input_tokens   += usage.input_tokens                ?? 0
        totals.output_tokens  += usage.output_tokens               ?? 0
        totals.cache_read     += usage.cache_read_input_tokens      ?? 0
        totals.cache_creation += usage.cache_creation_input_tokens  ?? 0
        const price = pricingForUsage(model, usage)  // resolved once per API call
        totals.cost_usd       += costFromPricing(price, usage)
        const contextUsed = (usage.input_tokens                ?? 0)
                          + (usage.cache_read_input_tokens     ?? 0)
                          + (usage.cache_creation_input_tokens ?? 0)
        // <synthetic> lines (API errors) carry no usage: the context is still as full as before
        if (contextUsed > 0) {
          totals.context_used   = contextUsed
          totals.context_window = getContextWindow(model)
        }

        const M     = 1_000_000
        const inp   = usage.input_tokens ?? 0
        const cacheRead = usage.cache_read_input_tokens ?? 0
        const cacheCreate = usage.cache_creation_input_tokens ?? 0
        const out = usage.output_tokens ?? 0
        lastInputUsd     = inputCostFromPricing(price, usage)
        lastOutputUsd    = out * price.output / M
        lastInputTokens  = inp + cacheRead + cacheCreate
        lastOutputTokens = out
        lastCacheRead    = cacheRead
        lastCacheCreate  = cacheCreate
        totals.lastModel = model
      } catch { /* skip malformed lines */ }
    }

    // lastEntry only when there are new API calls — drives the block_cost SSE event
    if (hasNewAssistant && lastInputUsd + lastOutputUsd > 0) {
      const totalUsd = lastInputUsd + lastOutputUsd
      totals.lastEntry = {
        inputUsd: lastInputUsd, outputUsd: lastOutputUsd,
        totalUsd,
        inputTokens: lastInputTokens, outputTokens: lastOutputTokens,
        cacheRead: lastCacheRead, cacheCreate: lastCacheCreate,
        context_used: totals.context_used,
        context_window: totals.context_window,
        endTs: totals.lastTs,
      }
    }

    // Claude Code's own cost-state line is the authoritative session total
    // (it already includes the session's sub-agents)
    if (costStateUsd !== undefined) totals.cost_usd = costStateUsd
    totals.costSource = costStateUsd !== undefined ? 'cost-state' : 'computed'
    totals.parentSessionId = parentSessionIdFromPath(filePath)

    fileOffsets.set(filePath, { offset: fromByte + consumed, lastAccess: Date.now(), totals, seenIds, costStateUsd })
    return { ...totals, toolUses, toolResults }
  } catch {
    return null
  } finally {
    await fd?.close()
  }
}

export const claudeCodeAdapter: WatcherAdapter = {
  name: 'claude-code',
  label: 'Claude Code',
  get shortName() { return 'CC' },

  detect(): boolean {
    try {
      return fsSync.existsSync(projectsDir())
    } catch {
      return false
    }
  },

  getWatchPaths(): string[] {
    return [`${projectsDir()}/**/*.jsonl`]
  },

  parseEvent(raw: string, _filePath: string): ParsedEvent | null {
    try {
      const obj = JSON.parse(raw)
      if (!obj.type || !obj.session_id) return null
      return {
        sessionId: obj.session_id,
        type: obj.type,
        toolName: obj.tool_name,
        toolInput: obj.tool_input ? JSON.stringify(obj.tool_input) : undefined,
        ts: obj.ts ?? obj.timestamp ?? Date.now(),
        cwd: obj.cwd,
      }
    } catch {
      return null
    }
  },

  async getSessionCost(filePath: string): Promise<CostUpdate | null> {
    return processJSONL(filePath)
  },
}

setInterval(cleanupStaleOffsets, 5 * 60_000).unref()
registerAdapter(claudeCodeAdapter)

// ─── Semantic enrichment ───────────────────────────────────────────────────────

export interface AssistantTurn {
  turn_index: number
  ts?: number
  text_preview: string
  tool_calls: string[]
  error_count: number
  output_chars: number
  context_used: number
  model?: string
  effort?: string
  stop_reason?: string
  stop_sequence?: string
  turnEnd?: boolean
  // S1 — null/priced=false when the model has no price in the #94 table.
  cost_usd?: number | null
  priced?: boolean
  input_tokens?: number
  output_tokens?: number
  cache_read?: number
  cache_creation?: number
  // S2 — from successful Edit/MultiEdit/Write tool_results only.
  lines_added: number
  lines_removed: number
  // S3 — ms, clamped to >=0.
  api_ms: number
  tool_ms: number
  // S4 — ceil(chars/4); undefined when no non-empty thinking block.
  thinking_tokens_est?: number
  // live-polish S7 — distinct paths of successful Edit/MultiEdit/Write in this turn.
  files_touched: string[]
  /** Internal accumulator for S4; cleared once the turn is finalized. */
  thinkingChars?: number
}

export interface SemanticData {
  turns: AssistantTurn[]
  avg_output_chars: number
  error_block_count: number
  compactions: CompactionRow[]
}

// S2 — tools whose successful tool_result carries a line diff.
const LINE_COUNTING_TOOLS = new Set(['Edit', 'MultiEdit', 'Write'])

/** S2 — lines added/removed from a CC tool_result: a new file (`type: 'create'`) counts
 *  all its lines as added; an edit (`type: 'update'`) counts +/- lines in `structuredPatch`. */
function linesFromToolResult(toolUseResult: unknown): { added: number; removed: number } {
  if (!toolUseResult || typeof toolUseResult !== 'object') return { added: 0, removed: 0 }
  const tur = toolUseResult as any
  if (tur.type === 'create') {
    const text = typeof tur.content === 'string' ? tur.content : ''
    return { added: text.length > 0 ? text.split('\n').length : 0, removed: 0 }
  }
  let added = 0, removed = 0
  for (const hunk of Array.isArray(tur.structuredPatch) ? tur.structuredPatch : []) {
    for (const l of hunk?.lines ?? []) {
      if (typeof l !== 'string') continue
      if (l.startsWith('+')) added++
      else if (l.startsWith('-')) removed++
    }
  }
  return { added, removed }
}

export async function findJSONLForSession(sessionId: string): Promise<string | null> {
  try {
    if (!fsSync.existsSync(projectsDir())) return null
    const dirs = await fs.readdir(projectsDir())
    for (const dir of dirs) {
      const dirPath = path.join(projectsDir(), dir)
      try { const stat = await fs.stat(dirPath); if (!stat.isDirectory()) continue } catch { continue }
      const filePath = path.join(dirPath, `${sessionId}.jsonl`)
      try { await fs.access(filePath); return filePath } catch { continue }
    }
  } catch { /* ignore */ }
  return null
}

/** Extract text/tool_use/thinking info from a message content array (any shape). */
function collectBlocks(content: unknown): {
  outputChars: number; textParts: string[]; toolCalls: string[]
  toolUses: { id: string; name: string; path?: string }[]; thinkingChars: number
} {
  const out = { outputChars: 0, textParts: [] as string[], toolCalls: [] as string[], toolUses: [] as { id: string; name: string; path?: string }[], thinkingChars: 0 }
  if (!Array.isArray(content)) return out
  for (const block of content as any[]) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      out.outputChars += block.text.length
      out.textParts.push(block.text)
    } else if (block?.type === 'tool_use' && typeof block.name === 'string') {
      out.toolCalls.push(block.name)
      const path = typeof block.input?.file_path === 'string' ? block.input.file_path : undefined
      if (typeof block.id === 'string') out.toolUses.push({ id: block.id, name: block.name, path })
    } else if (block?.type === 'thinking' && typeof block.thinking === 'string') {
      out.thinkingChars += block.thinking.length
    }
  }
  return out
}

function finalizeThinking(turn: AssistantTurn) {
  if (turn.thinkingChars && turn.thinkingChars > 0) turn.thinking_tokens_est = Math.ceil(turn.thinkingChars / 4)
  delete turn.thinkingChars
}

export async function extractSemanticData(filePath: string): Promise<SemanticData | null> {
  try {
    const content = await fs.readFile(filePath, 'utf8')
    const turns: AssistantTurn[] = []
    const compactions: CompactionRow[] = []
    let pendingTurn: AssistantTurn | null = null
    let lastAssistantId: string | undefined
    let totalErrorBlocks = 0
    let turnIndex = 0
    // S3 — ts of the most recent user/tool_result line, for the next turn's api_ms.
    let lastUserTs: number | undefined
    // S3/S2 — tool_use id -> { its own line ts, tool name, owning turn } until its tool_result arrives.
    const pendingToolUses = new Map<string, { ts: number; name: string; path?: string; turn: AssistantTurn }>()

    for (const raw of content.split('\n')) {
      const line = raw.trim()
      if (!line) continue
      try {
        const obj = JSON.parse(line)
        let lineTs: number | undefined
        if (obj.timestamp) {
          try { lineTs = new Date(obj.timestamp as string).getTime() } catch { /* ignore */ }
        }

        if (obj.type === 'assistant') {
          const msgId = obj.message?.id
          // Same API call logged once per content block → merge into current turn
          if (typeof msgId === 'string' && msgId === lastAssistantId && pendingTurn) {
            const { outputChars, textParts, toolCalls, toolUses, thinkingChars } = collectBlocks(obj.message?.content)
            pendingTurn.output_chars += outputChars
            if (textParts.length > 0) {
              const merged = (pendingTurn.text_preview ? pendingTurn.text_preview + '\n' : '') + textParts.join('\n')
              pendingTurn.text_preview = merged.slice(0, 500)
            }
            pendingTurn.tool_calls.push(...toolCalls)
            pendingTurn.thinkingChars = (pendingTurn.thinkingChars ?? 0) + thinkingChars
            if (lineTs !== undefined) {
              for (const tu of toolUses) pendingToolUses.set(tu.id, { ts: lineTs, name: tu.name, path: tu.path, turn: pendingTurn })
            }
            continue
          }
          lastAssistantId = typeof msgId === 'string' ? msgId : undefined

          if (pendingTurn) { finalizeThinking(pendingTurn); turns.push(pendingTurn) }

          const msgContent = obj.message?.content
          if (!Array.isArray(msgContent)) { pendingTurn = null; continue }

          const { outputChars, textParts, toolCalls, toolUses, thinkingChars } = collectBlocks(msgContent)

          const usage = obj.message?.usage
          const contextUsed = usage
            ? ((usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0))
            : 0

          const llmMsg      = obj.message ?? {}
          const stopSeq     = llmMsg.stop_sequence
          const stopSequence = typeof stopSeq === 'string'
            ? stopSeq
            : Array.isArray(stopSeq)
              ? JSON.stringify(stopSeq)
              : undefined

          const model = typeof llmMsg.model === 'string' ? llmMsg.model : undefined
          let cost_usd: number | null | undefined
          let priced: boolean | undefined
          if (usage && model) {
            const priceResult = priceUsage(model, {
              input_tokens: usage.input_tokens ?? 0,
              output_tokens: usage.output_tokens ?? 0,
              cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
              cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
              cache_creation: usage.cache_creation,
            })
            priced = priceResult.priced
            cost_usd = priceResult.priced ? priceResult.cost_usd : null
          }

          const apiMs = clampGapMs(lastUserTs, lineTs)

          pendingTurn = {
            turn_index:   turnIndex++,
            ts: lineTs,
            text_preview: textParts.join('\n').slice(0, 500),
            tool_calls:   toolCalls,
            error_count:  0,
            output_chars: outputChars,
            context_used: contextUsed,
            model,
            effort:       typeof obj.effort       === 'string' ? obj.effort       : undefined,
            stop_reason:  typeof llmMsg.stop_reason === 'string' ? llmMsg.stop_reason : undefined,
            stop_sequence: stopSequence,
            cost_usd, priced,
            input_tokens: usage?.input_tokens, output_tokens: usage?.output_tokens,
            cache_read: usage?.cache_read_input_tokens, cache_creation: usage?.cache_creation_input_tokens,
            lines_added: 0, lines_removed: 0, files_touched: [],
            api_ms: apiMs, tool_ms: 0,
            thinkingChars,
          }
          if (lineTs !== undefined) {
            for (const tu of toolUses) pendingToolUses.set(tu.id, { ts: lineTs, name: tu.name, path: tu.path, turn: pendingTurn })
          }
        } else if (obj.type === 'human' || obj.type === 'user') {
          const msgContent = obj.message?.content
          // Un tool_result es continuación del turno en curso; cualquier otro contenido
          // (texto plano o array sin tool_result al inicio) es un prompt real del usuario
          // y cierra el turno — mismo criterio que getAllBlockCostsForSession().
          if (pendingTurn) {
            const isToolResultOnly = Array.isArray(msgContent) && msgContent[0]?.type === 'tool_result'
            if (!isToolResultOnly) pendingTurn.turnEnd = true
          }
          if (Array.isArray(msgContent)) {
            for (const block of msgContent as any[]) {
              if (block?.type !== 'tool_result') continue
              if (block.is_error === true && pendingTurn) {
                pendingTurn.error_count++
                totalErrorBlocks++
              }
              // S2/S3 — attribute tool_ms and lines changed to the turn that issued this tool_use,
              // even if a later turn is now open (tool_result can arrive after the turn moved on).
              const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined
              const pending = toolUseId ? pendingToolUses.get(toolUseId) : undefined
              if (pending) {
                pending.turn.tool_ms += clampGapMs(pending.ts, lineTs)
                if (block.is_error !== true && LINE_COUNTING_TOOLS.has(pending.name)) {
                  const { added, removed } = linesFromToolResult(obj.toolUseResult)
                  pending.turn.lines_added   += added
                  pending.turn.lines_removed += removed
                  if (pending.path && !pending.turn.files_touched.includes(pending.path)) pending.turn.files_touched.push(pending.path)
                }
                pendingToolUses.delete(toolUseId)
              }
            }
          }
          if (lineTs !== undefined) lastUserTs = lineTs
        } else if (obj.type === 'system' && obj.subtype === 'compact_boundary') {
          // S5 — compaction marker; Claude Code nests trigger/pre-token counts under compactMetadata.
          const meta = obj.compactMetadata ?? {}
          compactions.push({
            ts: lineTs ?? Date.now(),
            trigger: typeof meta.trigger === 'string' ? meta.trigger : undefined,
            pre_tokens: typeof meta.preTokens === 'number' ? meta.preTokens : undefined,
          })
        }
      } catch { /* skip malformed lines */ }
    }

    if (pendingTurn) { finalizeThinking(pendingTurn); turns.push(pendingTurn) }

    const totalOutputChars = turns.reduce((sum, t) => sum + t.output_chars, 0)
    const avg_output_chars = turns.length > 0 ? Math.round(totalOutputChars / turns.length) : 0

    return { turns, avg_output_chars, error_block_count: totalErrorBlocks, compactions }
  } catch {
    return null
  }
}

// ─── Session-level utilities (used by routes/stream and routes/misc) ───────────

const blockCostCache = new Map<string, { data: BlockCostEntry[]; ts: number }>()
const costCacheLocks = new Map<string, boolean>()
const BLOCK_COST_TTL = 5 * 60_000

/** ISO timestamp of a JSONL line → ms, or undefined when missing/invalid. */
function tsOf(iso: unknown): number | undefined {
  if (typeof iso !== 'string') return undefined
  const ms = new Date(iso).getTime()
  return Number.isNaN(ms) ? undefined : ms
}

// fresh: skip the TTL so the history includes every block written so far (Live
// replaces its copy of the session with it — a stale one would drop blocks)
export async function getAllBlockCostsForSession(sessionId: string, opts: { fresh?: boolean } = {}): Promise<BlockCostEntry[]> {
  const cached = blockCostCache.get(sessionId)
  if (!opts.fresh && cached && Date.now() - cached.ts < BLOCK_COST_TTL) return cached.data
  if (costCacheLocks.get(sessionId)) return cached?.data ?? []
  costCacheLocks.set(sessionId, true)
  try {
    if (!fsSync.existsSync(projectsDir())) return []
    const dirs = await fs.readdir(projectsDir())
    for (const dir of dirs) {
      const dirPath = path.join(projectsDir(), dir)
      try { const stat = await fs.stat(dirPath); if (!stat.isDirectory()) continue } catch { continue }
      const filePath = path.join(dirPath, `${sessionId}.jsonl`)
      try { await fs.access(filePath) } catch { continue }
      const result: BlockCostEntry[] = []
      let current: BlockCostEntry | null = null
      const seenIds = new Set<string>()
      const content = await fs.readFile(filePath, 'utf8')
      for (const raw of content.split('\n')) {
        const line = raw.trim()
        if (!line) continue
        try {
          const obj = JSON.parse(line)
          if (obj.type === 'human' || obj.type === 'user') {
            const msgContent = obj.message?.content
            if (Array.isArray(msgContent) && msgContent[0]?.type === 'tool_result') continue
            const text = typeof msgContent === 'string' ? msgContent
              : Array.isArray(msgContent)
                ? ((msgContent as any[]).find((c: any) => c?.type === 'text')?.text ?? '')
                : ''
            if (text.includes('<system-reminder>') || text.includes('<command-name>')) continue
            current = { inputUsd: 0, outputUsd: 0, totalUsd: 0, inputTokens: 0, outputTokens: 0, startTs: tsOf(obj.timestamp) }
            result.push(current)
          }
          if (obj.type === 'assistant' && current) {
            const usage = obj.message?.usage
            const model = (obj.message?.model as string) ?? DEFAULT_MODEL
            if (!usage) continue
            // Same API call logged once per content block — usage already counted
            if (isDuplicateMessageId(obj.message?.id, seenIds)) continue
            const price = pricingForUsage(model, usage)
            const M = 1_000_000
            const inUsd = inputCostFromPricing(price, usage)
            const outUsd = ((usage.output_tokens ?? 0) * price.output) / M
            const inTok = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
            const outTok = usage.output_tokens ?? 0
            current.inputUsd += inUsd; current.outputUsd += outUsd; current.totalUsd += inUsd + outUsd
            current.inputTokens += inTok; current.outputTokens += outTok
            current.context_used = inTok
            current.context_window = getContextWindow(model)
            current.endTs = tsOf(obj.timestamp) ?? current.endTs
          }
        } catch { /* skip malformed */ }
      }
      const filtered = result.filter(b => b.totalUsd > 0)
      blockCostCache.set(sessionId, { data: filtered, ts: Date.now() })
      return filtered
    }
  } catch (e) { console.warn('[enricher] Error calculating block costs:', e) }
  finally { costCacheLocks.delete(sessionId) }
  return cached?.data ?? []
}

export interface SessionPrompt {
  index: number; ts: number; text: string
}

/**
 * Calcula los Stops sintéticos pendientes para una sesión de Claude Code.
 *
 * Problema que resuelve: Claude Code emite un hook `Stop` real ~1 vez por respuesta
 * completa al usuario, pero un mismo turno JSONL (`AssistantTurn`) se genera por cada
 * llamada a herramienta intermedia (Bash, Grep, Read...), no solo al final. Sintetizar
 * un Stop entre *cada* turno agrupaba erróneamente un bloque de ejecución por
 * herramienta individual en vez de por respuesta completa. OpenCode, en cambio,
 * sintetiza un `Stop` por turno de usuario y se ve "correcto".
 *
 * Aquí se generan Stops sintéticos solo para los turnos marcados `turnEnd` (el último
 * turno antes de un prompt real del usuario — mismo criterio que
 * getAllBlockCostsForSession()) cuyo límite NO esté ya cubierto por un Stop real del
 * hook (dedupe por límite: un Stop real con ts en [turno[i].ts, turno[i+1].ts) cierra
 * ese límite). Los Stops sintéticos solo viajan por SSE / polling del dashboard —
 * nunca se insertan en la base de datos — para no contaminar métricas de sesión.
 *
 * Determinista: misma entrada → misma salida (usado en events.ts y misc.ts).
 */
export function syntheticStopsFor(
  sessionId: string,
  turns: AssistantTurn[],
  realStopTs: number[],
): Array<{ type: 'Stop'; session_id: string; ts: number; synthetic: true }> {
  const stops: Array<{ type: 'Stop'; session_id: string; ts: number; synthetic: true }> = []
  for (let i = 0; i < turns.length - 1; i++) {
    const turn = turns[i]
    if (typeof turn.ts !== 'number' || !turn.turnEnd) continue
    const boundaryEnd = typeof turns[i + 1]?.ts === 'number' ? turns[i + 1]!.ts! : Number.POSITIVE_INFINITY
    // El hook real de CC ya emitió un Stop dentro de este límite de turno → no duplicar
    if (realStopTs.some(t => t >= turn.ts! && t < boundaryEnd)) continue
    stops.push({ type: 'Stop', session_id: sessionId, ts: turn.ts, synthetic: true })
  }
  return stops
}

export async function getSessionPrompts(sessionId: string): Promise<SessionPrompt[]> {
  try {
    if (!fsSync.existsSync(projectsDir())) return []
    const dirs = await fs.readdir(projectsDir())
    for (const dir of dirs) {
      const dirPath = path.join(projectsDir(), dir)
      try { const stat = await fs.stat(dirPath); if (!stat.isDirectory()) continue } catch { continue }
      const filePath = path.join(dirPath, `${sessionId}.jsonl`)
      try { await fs.access(filePath) } catch { continue }
      const results: SessionPrompt[] = []
      const content = await fs.readFile(filePath, 'utf8')
      let index = 0
      for (const raw of content.split('\n')) {
        const line = raw.trim()
        if (!line) continue
        try {
          const obj = JSON.parse(line)
          if (obj.type !== 'human' && obj.type !== 'user') continue
          const ts = obj.timestamp ? new Date(obj.timestamp as string).getTime() : 0
          if (!ts || isNaN(ts)) continue
          const msgContent = obj.message?.content
          let text = ''
          if (typeof msgContent === 'string') text = msgContent
          else if (Array.isArray(msgContent)) {
            const textBlocks = (msgContent as any[]).filter(c => c?.type === 'text')
            if (textBlocks.length === 0) continue
            text = textBlocks.map((c: any) => c.text ?? '').join('\n').trim()
          }
          if (text.includes('<command-name>') || text.includes('<local-command-stdout>') || text.includes('<system-reminder>') || text.length === 0) continue
          index++; results.push({ index, ts, text })
        } catch { /* skip */ }
      }
      return results
    }
  } catch { /* skip */ }
  return []
}
