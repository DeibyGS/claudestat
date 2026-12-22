import { Router, type Request, type Response } from 'express'
import { dbOps, type AssistantTurnRow } from '../db'
import { getOpencodeEvents } from './opencode-reader'
import { getContextWindow } from '../pricing'
import { getAllBlockCostsForSession } from '../watchers/claude-code'
import { getAllStepFinishBlocksForSession } from '../watchers/opencode'

export const replayRouter = Router()

interface AssistantTurn {
  turn_index:   number
  ts?:          number
  text_preview?: string
  tool_calls:   string[]
  error_count:  number
  output_chars: number
  context_used: number
}

function convertOpencodeToTurns(
  events: { type: string; tool_name?: string; ts?: number }[],
  prompts: { index: number; ts: number; text: string }[]
): AssistantTurn[] {
  const turns: AssistantTurn[] = []
  let currentTools: string[] = []
  let turnTs = 0
  let promptIdx = 0

  for (const event of events) {
    if (event.type === 'Stop') {
      if (currentTools.length > 0) {
        const prompt = promptIdx < prompts.length ? prompts[promptIdx] : undefined
        turns.push({
          turn_index: turns.length,
          ts: turnTs,
          text_preview: prompt?.text ?? undefined,
          tool_calls: [...new Set(currentTools)],
          error_count: 0,
          output_chars: 0,
          context_used: 0,
        })
        promptIdx++
        currentTools = []
      }
    } else if (event.type === 'Done' || event.type === 'PreToolUse') {
      if (event.tool_name && !currentTools.includes(event.tool_name)) {
        currentTools.push(event.tool_name)
      }
      if (event.ts && event.ts > turnTs) {
        turnTs = event.ts
      }
    }
  }

  if (currentTools.length > 0) {
    const prompt = promptIdx < prompts.length ? prompts[promptIdx] : undefined
    turns.push({
      turn_index: turns.length,
      ts: turnTs,
      text_preview: prompt?.text ?? undefined,
      tool_calls: [...new Set(currentTools)],
      error_count: 0,
      output_chars: 0,
      context_used: 0,
    })
  }

  return turns
}

replayRouter.get('/session/:id/replay', (req: Request, res: Response) => {
  const { id } = req.params

  const session = dbOps.getSession(id)
  const contextWindow = session?.context_window && session.context_window > 0
    ? session.context_window
    : getContextWindow(session?.dominant_model ?? 'unknown')

  if (session?.source === 'opencode') {
    try {
      const { events, prompts } = getOpencodeEvents(id)
      const turns = convertOpencodeToTurns(events, prompts)
      res.json({ turns, context_window: contextWindow })
    } catch {
      res.json({ turns: [], context_window: contextWindow })
    }
    return
  }

  const turns = dbOps.getAssistantTurns(id)
  res.json({ turns, context_window: contextWindow })
})

interface AgentNode {
  id: string
  dominant_model?: string
  total_cost_usd?: number
  started_at: number
  children: AgentNode[]
}

function buildTree(sessionId: string, depth = 0): AgentNode {
  if (depth > 5) return { id: sessionId, started_at: 0, children: [] }
  const session  = dbOps.getSession(sessionId)
  const children = dbOps.getChildSessions(sessionId)
  return {
    id:              sessionId,
    dominant_model:  session?.dominant_model ?? undefined,
    total_cost_usd:  session?.total_cost_usd ?? undefined,
    started_at:      session?.started_at ?? 0,
    children:        children.map(c => buildTree(c.id, depth + 1)),
  }
}

replayRouter.get('/session/:id/agent-tree', (req: Request, res: Response) => {
  const { id } = req.params
  res.json(buildTree(id))
})

/** Sum of a nullable per-turn metric, or null when no turn in the session reports it at all (S6). */
function nullableSum(turns: AssistantTurnRow[], key: 'lines_added' | 'lines_removed' | 'thinking_tokens_est'): number | null {
  let sum = 0, known = false
  for (const t of turns) {
    const v = t[key]
    if (v != null) { sum += v; known = true }
  }
  return known ? sum : null
}

/** Distinct edited paths across the session, or null when no turn has patch data (OC). */
function filesTouched(turns: AssistantTurnRow[]): number | null {
  if (!turns.some(t => t.files_touched)) return null
  return new Set(turns.flatMap(t => t.files_touched ?? [])).size
}

// S8 — live focus data: per-turn S1-S4 metrics plus session totals. Totals for
// lines ±/thinking stay null when no turn in the session has that metric at all
// (e.g. an OC session — S6), rather than a misleading 0.
replayRouter.get('/api/sessions/:id/turns', (req: Request, res: Response) => {
  const { id } = req.params
  const session = dbOps.getSession(id)
  if (!session) { res.status(404).json({ error: 'session not found' }); return }

  const turns       = dbOps.getAssistantTurns(id)
  const compactions = dbOps.getCompactions(id)

  res.json({
    turns,
    totals: {
      lines_added:   nullableSum(turns, 'lines_added'),
      lines_removed: nullableSum(turns, 'lines_removed'),
      api_ms:  turns.reduce((s, t) => s + (t.api_ms  ?? 0), 0),
      tool_ms: turns.reduce((s, t) => s + (t.tool_ms ?? 0), 0),
      thinking_tokens_est: nullableSum(turns, 'thinking_tokens_est'),
      files_touched: filesTouched(turns),
      compactions,
    },
  })
})

// Block cost history for any session. The SSE init only carries the latest
// CC/OC session's history, so Live fetches this when another session is picked.
// Same per-source readers as stream.ts (CC from its .jsonl, OC from its SQLite),
// read fresh: the client replaces its copy of the session with this history.
replayRouter.get('/api/sessions/:id/block-costs', async (req: Request, res: Response) => {
  const { id } = req.params
  const session = dbOps.getSession(id)
  if (!session) { res.status(404).json({ error: 'session not found' }); return }
  try {
    const costs = session.source === 'opencode'
      ? await getAllStepFinishBlocksForSession(id, { fresh: true })
      : await getAllBlockCostsForSession(id, { fresh: true })
    res.json({ blockCosts: costs.map(c => ({ ...c, sessionId: id })) })
  } catch {
    res.json({ blockCosts: [] })
  }
})
