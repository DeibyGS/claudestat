import { useMemo, type CSSProperties } from 'react'
import {
  ReactFlow, Background, Controls, MiniMap,
  type Node, type Edge, MarkerType,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import type { CostInfo, SubAgentSession, SessionState, TraceEvent } from '../types'
import { shortModel } from './shared'
import { modelColor as modelColorFor } from '../lib/modelLabel'

// ─── Props ────────────────────────────────────────────────────────────────────

interface Props {
  cost?:             CostInfo
  subAgentSessions:  SubAgentSession[]
  sessionState?:     SessionState
  events:            TraceEvent[]
  cliLabel?:         string
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function modelColor(model?: string): string {
  if (!model) return 'var(--muted)'
  // Brand colors are tuned for dark; mixing in the text token keeps them readable on light
  return `color-mix(in srgb, ${modelColorFor(model)} 65%, var(--text))`
}

// Tokens are CSS variables, so a hex alpha suffix ("#3fb95055") can't be appended to them
function fade(color: string, pct: number): string {
  return `color-mix(in srgb, ${color} ${pct}%, transparent)`
}

// React Flow's own variables, pointed at our tokens. This follows the theme switch
// without re-rendering, which its colorMode prop would need.
const FLOW_STYLE = {
  background: 'var(--ground)',
  '--xy-controls-button-background-color':       'var(--panel)',
  '--xy-controls-button-background-color-hover': 'var(--panel-2)',
  '--xy-controls-button-color':                  'var(--text)',
  '--xy-controls-button-color-hover':            'var(--text)',
  '--xy-controls-button-border-color':           'var(--line)',
} as CSSProperties

function fmtCostNode(usd?: number): string {
  if (!usd || usd <= 0) return '—'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(3)}`
}

// ─── Graph builder ────────────────────────────────────────────────────────────

function buildAgentGraph(
  cost:              CostInfo | undefined,
  subAgentSessions:  SubAgentSession[],
  sessionState:      SessionState,
  events:            TraceEvent[],
  cliLabel:          string,
): { nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = []
  const edges: Edge[] = []

  // Count unmatched Agent PreToolUse → how many sub-agents currently running
  let openAgents = 0
  for (const e of events) {
    if (e.type === 'PreToolUse' && e.tool_name === 'Agent') openAgents++
    if (e.type === 'Done'       && e.tool_name === 'Agent') openAgents--
  }
  const hasRunningAgent = openAgents > 0

  const rootState   = sessionState
  const rootColor   = rootState === 'working' ? 'var(--ok)' : rootState === 'waiting_for_input' ? 'var(--accent)' : 'var(--muted)'
  const rootModel   = cost?.model ? shortModel(cost.model) : '—'
  const rootMColor  = modelColor(cost?.model)
  const rootY       = subAgentSessions.length > 1 ? ((subAgentSessions.length - 1) * 120) / 2 : 0

  // ── Root node ──
  nodes.push({
    id:       'root',
    position: { x: 0, y: rootY },
    data: {
      label: (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5, padding: '8px 12px', minWidth: 148 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <span style={{
              width: 7, height: 7, borderRadius: '50%', background: rootColor, flexShrink: 0,
              boxShadow: rootState === 'working' ? `0 0 6px ${rootColor}` : undefined,
            }} />
            <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text)' }}>{cliLabel}</span>
          </div>
          <span style={{ fontSize: 10, color: rootMColor, fontWeight: 600 }}>{rootModel}</span>
          {(cost?.cost_usd ?? 0) > 0 && (
            <span style={{ fontSize: 10, color: 'var(--muted)' }}>{fmtCostNode(cost!.cost_usd)}</span>
          )}
          <span style={{ fontSize: 9, color: rootColor, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            {rootState === 'working' ? '● working' : rootState === 'waiting_for_input' ? '◎ waiting' : '○ idle'}
          </span>
        </div>
      ),
    },
    style: {
      background: 'var(--panel)',
      border: `2px solid ${fade(rootColor, 40)}`,
      borderRadius: 8,
      padding: 0,
      boxShadow: rootState === 'working' ? `0 0 14px ${fade(rootColor, 13)}` : undefined,
    },
  })

  // ── Sub-agent nodes ──
  subAgentSessions.forEach((s, i) => {
    const isLast    = i === subAgentSessions.length - 1
    const isWorking = isLast && hasRunningAgent
    const hasCost   = (s.total_cost_usd ?? 0) > 0
    const mColor    = modelColor(s.dominant_model)
    const mLabel    = s.dominant_model ? shortModel(s.dominant_model) : '—'
    const nodeId    = `agent-${i}`
    const edgeColor = isWorking ? 'var(--warn)' : hasCost ? fade('var(--ok)', 45) : 'var(--line-2)'

    nodes.push({
      id:       nodeId,
      position: { x: 300, y: i * 120 },
      data: {
        label: (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 12px', minWidth: 136 }}>
            <span style={{ fontSize: 9, color: 'var(--faint)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
              Sub-agent #{i + 1}
            </span>
            <span style={{ fontSize: 10, color: mColor, fontWeight: 700 }}>{mLabel}</span>
            <span style={{ fontSize: 10, color: hasCost ? 'var(--muted)' : 'var(--faint)' }}>{fmtCostNode(s.total_cost_usd)}</span>
            <span style={{
              fontSize: 9, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em',
              color: isWorking ? 'var(--warn)' : hasCost ? 'var(--ok)' : 'var(--faint)',
            }}>
              {isWorking ? '● working' : hasCost ? '✓ done' : '○ queued'}
            </span>
          </div>
        ),
      },
      style: {
        background: 'var(--panel)',
        border: `2px solid ${isWorking ? 'var(--warn)' : hasCost ? fade('var(--ok)', 35) : 'var(--line-2)'}`,
        borderRadius: 8,
        padding: 0,
        opacity: hasCost || isWorking ? 1 : 0.55,
      },
    })

    edges.push({
      id:       `e-root-${nodeId}`,
      source:   'root',
      target:   nodeId,
      animated: isWorking,
      style:    { stroke: edgeColor, strokeWidth: isWorking ? 1.5 : 1 },
      markerEnd: { type: MarkerType.ArrowClosed, color: edgeColor },
    })
  })

  return { nodes, edges }
}

// ─── DAGView ─────────────────────────────────────────────────────────────────

export function DAGView({
  cost, subAgentSessions, sessionState = 'idle', events, cliLabel = 'Claude Code',
}: Props) {
  const { nodes, edges } = useMemo(
    () => buildAgentGraph(cost, subAgentSessions, sessionState, events, cliLabel),
    [cost, subAgentSessions, sessionState, events, cliLabel],
  )

  return (
    <div style={{ height: '100%', background: 'var(--ground)', position: 'relative' }}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        fitView
        fitViewOptions={{ padding: 0.35 }}
        style={FLOW_STYLE}
        proOptions={{ hideAttribution: true }}
        minZoom={0.25}
        maxZoom={2}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
      >
        <Background color="var(--line-2)" gap={24} />
        <Controls style={{ background: 'var(--panel)', border: '1px solid var(--line)' }} />
        {subAgentSessions.length > 5 && (
          <MiniMap
            style={{ background: 'var(--panel)', border: '1px solid var(--line)' }}
            nodeColor={() => 'var(--accent)'}
            maskColor={fade('var(--ground)', 55)}
          />
        )}
      </ReactFlow>

      {subAgentSessions.length === 0 && (
        <div style={{
          position: 'absolute', inset: 0, pointerEvents: 'none',
          display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6,
        }}>
          <div style={{ fontSize: 13, color: 'var(--muted)', fontWeight: 500 }}>No sub-agents in this session</div>
          <div style={{ fontSize: 11, color: 'var(--faint)' }}>Agent tool calls will appear here in real time</div>
        </div>
      )}
    </div>
  )
}
