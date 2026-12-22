import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, Component, type ReactNode } from 'react'
import { AlertTriangle, WifiOff, Zap, TrendingUp } from 'lucide-react'
import type {
  AppState, TraceEvent, CostInfo, BlockCost, DailyActivity,
  MetaStats, MetaSnapshot, DaySessions, ProjectSummary,
  QuotaData, SessionState, ClaudeStatsData, QuotaStats, SubAgentSession,
  ActiveSource, ToolStatus, OrchTimeline, LiveSessionRow
} from './types'
import type { SystemConfig } from './components/SystemView'
import { Header }    from './components/Header'
import { Sidebar, ALL_TABS, type Tab } from './components/Sidebar'
import { QuotaStrip } from './components/QuotaStrip'
import { ConfigPanel }        from './components/ConfigPanel'
import { SOURCE_LABELS } from './components/LiveSourceBar'
import { LiveSessionList }    from './components/LiveSessionList'
import { groupLiveSessions }  from './lib/liveSessions'
import { LiveFocusHeader }    from './components/LiveFocusHeader'
import { LiveMetricCards }    from './components/LiveMetricCards'
import { AttentionCard }      from './components/AttentionCard'
import { LiveBlocks }         from './components/LiveBlocks'
import { LiveKpiBand }        from './components/LiveKpiBand'
import { useSessionTurns }    from './lib/useSessionTurns'
import { knownContextWindow } from './lib/pricing'
import { LiveEventFeed, type FeedEvent } from './components/LiveEventFeed'
import { fmtTok } from './components/shared'
import { mergeLiveEvent } from './lib/liveEvents'

const VIEW_STORAGE_KEY = 'cs-view'

function loadInitialTab(): Tab {
  try {
    const saved = localStorage.getItem(VIEW_STORAGE_KEY)
    if (saved && (ALL_TABS as string[]).includes(saved)) return saved as Tab
  } catch {}
  return 'live'
}

const HistoryView  = lazy(() => import('./components/HistoryView').then(m => ({ default: m.HistoryView })))
const ProjectsView = lazy(() => import('./components/ProjectsView').then(m => ({ default: m.ProjectsView })))
const AnalyticsView = lazy(() => import('./components/AnalyticsView').then(m => ({ default: m.AnalyticsView })))
const TopView      = lazy(() => import('./components/TopView').then(m => ({ default: m.TopView })))
const SystemView   = lazy(() => import('./components/SystemView').then(m => ({ default: m.SystemView })))
const OrchestrateView = lazy(() => import('./components/OrchestrateView').then(m => ({ default: m.OrchestrateView })))

const HEAVY_BLOCK_THRESHOLD = 500_000
const STALE_SOURCE_MS = 30 * 60 * 1000
const MAX_EVENTS = 10_000


const EMPTY: AppState = {
  sessionId: '', cwd: '', startedAt: Date.now(), events: [], weeklyData: [],
  sessionState: 'idle', blockCosts: [], pendingBlockCostBySession: {}, subAgentSessions: []
}

class OrchErrorBoundary extends Component<{ children: ReactNode }, { err: string | null }> {
  constructor(props: { children: ReactNode }) {
    super(props)
    this.state = { err: null }
  }
  static getDerivedStateFromError(e: Error) { return { err: e.message } }
  render() {
    if (this.state.err) return (
      <div style={{ padding: 24, color: '#f85149', fontFamily: 'monospace', fontSize: 12 }}>
        Orchestrator view crashed: {this.state.err}
      </div>
    )
    return this.props.children
  }
}

export default function App() {
  const [state,        setState]       = useState<AppState>(EMPTY)
  // 'idle' = antes de conectar, 'connected' = SSE activo, 'error' = daemon caído
  const [connStatus,   setConnStatus]  = useState<'idle' | 'connected' | 'error'>('idle')
  const [activeTab,    setActiveTab]   = useState<Tab>(loadInitialTab)
  const [metaStats,    setMetaStats]   = useState<MetaStats | undefined>()
  const [metaHistory,  setMetaHistory] = useState<MetaSnapshot[]>([])
  const [historyDays,    setHistoryDays]    = useState<DaySessions[]>([])
  const [historyPeriod,  setHistoryPeriod]  = useState(30)
  const [projects,        setProjects]       = useState<ProjectSummary[]>([])
  const [activeProject,   setActiveProject]  = useState<string | null>(null)
  const [projectsLoading, setProjectsLoading] = useState(true)
  const [compactingSessionId, setCompactingSessionId] = useState<string | null>(null)
  const [killSwitchActive, setKillSwitchActive] = useState(false)
  const [quota,        setQuota]       = useState<QuotaData | undefined>()
  const [configOpen,   setConfigOpen]  = useState(false)
  const [hiddenCost,   setHiddenCost]  = useState<{
    loop_waste_usd: number; total_cost_usd: number
    loop_sessions:  number; total_loops:    number; total_sessions: number
  } | undefined>()
  const [prompts,      setPrompts]     = useState<Array<{ index: number; ts: number; text: string }>>([]);
  const [claudeStats,  setClaudeStats] = useState<ClaudeStatsData | undefined>()
  const [systemConfig,      setSystemConfig]      = useState<SystemConfig | undefined>()
  const [systemConfigError, setSystemConfigError] = useState(false)
  const [quotaStats,   setQuotaStats]  = useState<QuotaStats | undefined>()
  const [activeSources,    setActiveSources]    = useState<ActiveSource[]>([])
  const [liveSessionRows,  setLiveSessionRows]  = useState<LiveSessionRow[]>([])
  const [activeLiveSessionId, setActiveLiveSessionId] = useState<string>('')
  const [toolStatus,       setToolStatus]       = useState<ToolStatus>({})
  const [activityData,    setActivityData]     = useState<DailyActivity[]>([])
  const [opencodeEvents,   setOpencodeEvents]   = useState<TraceEvent[]>([])
  const [opencodePrompts,  setOpencodePrompts]  = useState<Array<{ index: number; ts: number; text: string }>>([])
  const [claudeCodeEvents,  setClaudeCodeEvents]  = useState<TraceEvent[]>([])
  const [claudeCodePrompts, setClaudeCodePrompts] = useState<Array<{ index: number; ts: number; text: string }>>([])
  const [ocContextInfo, setOcContextInfo] = useState<{ context_used?: number; context_window?: number } | undefined>()
  const [ccContextInfo, setCcContextInfo] = useState<{ context_used?: number; context_window?: number } | undefined>()
  const [ocLastEntry, setOcLastEntry] = useState<{ inputTokens: number; outputTokens: number; cacheRead?: number; inputUsd: number; outputUsd: number; totalUsd: number } | undefined>()
  const [ocModelUsage, setOcModelUsage] = useState<Array<{ model: string; sessions: number; totalCost: number }>>([])
  const [orchData, setOrchData] = useState<OrchTimeline | null>(null)
  const stateRef = useRef(state)
  stateRef.current = state
  // El listener SSE se registra una sola vez (useEffect con deps []) — un ref evita
  // que quede con el valor de activeLiveSessionId de aquel primer render.
  const activeLiveSessionIdRef = useRef(activeLiveSessionId)
  activeLiveSessionIdRef.current = activeLiveSessionId

  const fetchSystemConfig = useCallback(() => {
    setSystemConfigError(false)
    fetch('/system-config')
      .then(r => r.ok ? r.json() : Promise.reject())
      .then(d => setSystemConfig(d))
      .catch(() => setSystemConfigError(true))
  }, [])

  // ── Título dinámico del browser tab ───────────────────────────────────────
  useEffect(() => {
    const events = state.events
    // El último PreToolUse sin Done posterior = tool en progreso
    const last = [...events].reverse().find(e => e.type === 'PreToolUse' || e.type === 'Done' || e.type === 'Stop')
    if (last?.type === 'PreToolUse' && last.tool_name) {
      let label = last.tool_name.toLowerCase()
      if (last.tool_input) {
        try {
          const inp = JSON.parse(last.tool_input)
          const det = inp.file_path ? inp.file_path.split('/').pop()
            : inp.command ? inp.command.slice(0, 30)
            : inp.pattern ? inp.pattern.slice(0, 30)
            : null
          if (det) label += ` ${det}`
        } catch {}
      }
      document.title = `claudestat — ${label}`
    } else {
      document.title = 'claudestat'
    }
  }, [state.events])

  // ── Notificaciones del sistema ────────────────────────────────────────────
  useEffect(() => {
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission()
    }
  }, [])

  // ── SSE stream ──────────────────────────────────────────────────────────────
  useEffect(() => {
    let es: EventSource
    let retryTimer: ReturnType<typeof setTimeout>
    let initialBuildId: string | null = null
    fetch('/api/build-id').then(r => r.json()).then(d => { initialBuildId = d.buildId }).catch(() => {})
    function connect() {
      es = new EventSource('/stream')
      es.addEventListener('open', () => {
        setConnStatus('connected')
        if (initialBuildId !== null) {
          fetch('/api/build-id').then(r => r.json()).then(d => {
            if (d.buildId !== initialBuildId) window.location.reload()
          }).catch(() => {})
        }
      })
      es.addEventListener('message', (e: MessageEvent) => {
        try {
          const msg = JSON.parse(e.data)

          // Kill switch — guard evita renders cuando el estado no cambia
          if (msg.type === 'quota_warning') {
            const blocked = !!msg.payload?.blocked
            setKillSwitchActive(prev => prev === blocked ? prev : blocked)
          }

          // Notificaciones del sistema
          if ('Notification' in window && Notification.permission === 'granted') {
            if (msg.type === 'quota_warning' && (msg.payload?.level === 'orange' || msg.payload?.level === 'red')) {
              new Notification('claudestat — High Quota', {
                body: `Quota at ${msg.payload.cyclePct}% — ${msg.payload.level === 'red' ? 'Kill switch imminent' : 'Attention required'}`,
              })
            }
            if (msg.type === 'compact_detected') {
              new Notification('claudestat — Auto-compact', {
                body: 'Claude is compacting the session context',
              })
            }
          }

          if (msg.type === 'compact_detected') {
            const sid = msg.payload?.session_id ?? null
            setCompactingSessionId(sid)
            setTimeout(() => setCompactingSessionId(null), 30_000)
            setState(prev => prev.cost
              ? { ...prev, cost: { ...prev.cost, context_used: undefined, context_window: undefined } }
              : prev
            )
            return
          }
          // Filtrar por la sesión seleccionada — no solo por source — evita que un
          // sub-agente CC (mismo source, otra sesión) pise el KPI de la sesión padre.
          if (msg.type === 'cost_update' && msg.payload?.source === 'opencode' && msg.payload.session_id === activeLiveSessionIdRef.current) {
            const p = msg.payload
            if (p.context_used != null || p.context_window != null) {
              setOcContextInfo({ context_used: p.context_used, context_window: p.context_window })
            }
          }
          if (msg.type === 'cost_update' && msg.payload?.source === 'claude-code' && msg.payload.session_id === activeLiveSessionIdRef.current) {
            const p = msg.payload
            if (p.context_used != null || p.context_window != null) {
              setCcContextInfo({ context_used: p.context_used, context_window: p.context_window })
            }
          }
          if (msg.type === 'block_cost' && msg.payload?.session_id && msg.payload?.source === 'opencode') {
            const p = msg.payload
            setOcLastEntry({
              inputTokens: p.inputTokens ?? 0,
              outputTokens: p.outputTokens ?? 0,
              cacheRead: p.cacheRead,
              inputUsd: p.inputUsd ?? 0,
              outputUsd: p.outputUsd ?? 0,
              totalUsd: p.totalUsd ?? 0,
            })
          }
          setState(prev => handleMessage(prev, msg))
        } catch {}
      })
      es.addEventListener('error', () => {
        setConnStatus('error'); es.close()
        retryTimer = setTimeout(connect, 2000)
      })
    }
    connect()
    return () => { es?.close(); clearTimeout(retryTimer) }
  }, [])

  // ccSessionId — necesario antes de los effects para evitar TDZ en deps arrays
  const ccSessionId = activeSources.find(s => s.sessionId === activeLiveSessionId && s.source === 'claude-code')?.sessionId

  // ── Todos los eventos históricos: cargar cuando cambia la sesión ─────────────
  // Guard: si ccSessionId está seteado, el efecto de polling CC (10s) ya hace este fetch
  useEffect(() => {
    if (!state.sessionId || ccSessionId) return
    fetch(`/api/session-events?session_id=${state.sessionId}`)
      .then(r => r.ok ? r.json() : null)
      .then(d => {
        if (!d?.events?.length) return
        setState(prev => prev.sessionId === state.sessionId
          ? { ...prev, events: d.events }
          : prev
        )
      })
      .catch(() => {})
  }, [state.sessionId, ccSessionId])

  // ── Prompts: cargar cuando cambia la sesión ────────────────────────────────
  useEffect(() => {
    if (!state.sessionId || ccSessionId) return
    fetch(`/prompts?session_id=${state.sessionId}`)
      .then(r => r.json())
      .then(d => setPrompts(d.prompts ?? []))
      .catch(() => {})
  }, [state.sessionId, ccSessionId])

  // ── Consolidated slow polling (60s): hidden-cost, claude-stats, projects ────
  useEffect(() => {
    function fetchSlowData() {
      fetch('/hidden-cost').then(r => r.ok ? r.json() : null).then(d => d && setHiddenCost(d)).catch(() => {})
      fetch('/claude-stats').then(r => r.ok ? r.json() : null).then(d => d && setClaudeStats(d)).catch(() => {})
      fetch('/projects').then(r => r.json()).then(d => {
        setProjects(d.projects ?? [])
        setActiveProject(d.active_project ?? null)
        setProjectsLoading(false)
      }).catch(() => {})
    }
    fetchSlowData()
    const t = setInterval(fetchSlowData, 60_000)
    return () => clearInterval(t)
  }, [])

  // ── Consolidated fast polling (15s): meta-stats, quota ──────────────────────
  useEffect(() => {
    function fetchFastData() {
      fetch('/meta-stats').then(r => r.ok ? r.json() : null).then(d => {
        if (!d) return
        setMetaStats(d.current)
        setMetaHistory(d.history ?? [])
      }).catch(() => {})
      fetch('/quota').then(r => r.ok ? r.json() : null).then(d => d && setQuota(d)).catch(() => {})
    }
    fetchFastData()
    const t = setInterval(fetchFastData, 15_000)
    return () => clearInterval(t)
  }, [])

  // ── Tool-status polling (5s) — estado real del orquestrador CC+OC ───────────
  useEffect(() => {
    function fetchToolStatus() {
      fetch('/tool-status')
        .then(r => r.ok ? r.json() : null)
        .then(d => d && setToolStatus(d))
        .catch(() => {})
    }
    fetchToolStatus()
    const t = setInterval(fetchToolStatus, 5_000)
    return () => clearInterval(t)
  }, [])

  // ── Activity data polling (60s) — for heatmap ────────────────────────────────
  useEffect(() => {
    const fetchActivity = () =>
      fetch('/api/activity?days=365')
        .then(r => r.json())
        .then(setActivityData)
        .catch(() => {});
    fetchActivity();
    const id = setInterval(fetchActivity, 60000);
    return () => clearInterval(id);
  }, []);

  // ── Active sources polling (10s) ────────────────────────────────────────────
  useEffect(() => {
    function fetchSources() {
      fetch('/api/active-sessions')
        .then(r => r.ok ? r.json() : null)
        .then((d: ActiveSource[] | null) => {
          if (d === null) return  // server error — keep previous activeSources
          setActiveSources(d)
          if (d.length > 0) {
            setActiveLiveSessionId(prev => {
              if (d.find(s => s.sessionId === prev)) return prev
              const cc = d.find(s => s.source === 'claude-code')
              return cc ? cc.sessionId : d[0].sessionId
            })
          }
        })
        .catch(() => {})
    }
    fetchSources()
    const t = setInterval(fetchSources, 10_000)
    return () => clearInterval(t)
  }, [])

  // ── Live session rows polling (10s) — all active sessions incl. sub-agents, ──
  // for the live tab v2 side list (T7, S11). Separate from activeSources (above,
  // grouped by source only) which other views still rely on unchanged.
  useEffect(() => {
    function fetchLiveRows() {
      fetch('/api/active-sessions?view=all')
        .then(r => r.ok ? r.json() : null)
        .then((d: LiveSessionRow[] | null) => { if (d) setLiveSessionRows(d) })
        .catch(() => {})
    }
    fetchLiveRows()
    const t = setInterval(fetchLiveRows, 10_000)
    return () => clearInterval(t)
  }, [])

  // ── Orchestration polling (10s) — for filtering Live sessions ──────────────
  useEffect(() => {
    function fetchOrch() {
      fetch('/api/orchestration/timeline')
        .then(r => r.ok ? r.json() : null)
        .then((d: OrchTimeline | null) => setOrchData(d))
        .catch(() => {})
    }
    fetchOrch()
    const t = setInterval(fetchOrch, 10_000)
    return () => clearInterval(t)
  }, [])

  // ── OpenCode events polling (5s when active non-CC session) ─────────────────
  const orchProjectPath = orchData && (orchData.status === 'active' || orchData.status === 'paused') ? orchData.project_path : null
  const liveSources = activeSources.filter(s => !orchProjectPath || !s.project || s.project !== orchProjectPath)
  const freshSources = activeSources.filter(s => Date.now() - s.last_seen_ms < STALE_SOURCE_MS)
  // liveSessionRows (not the source-deduped activeSources) — the side list lets the
  // user pick any concurrent session or sub-agent, not just the one "dominant" row
  // per source that activeSources keeps (code-review finding, live-tab-v2 T7).
  const selectedSession = liveSessionRows.find(r => r.sessionId === activeLiveSessionId)
  const isOcActive = selectedSession && selectedSession.source !== 'claude-code'
  const ocSessionId = selectedSession?.sessionId

  useEffect(() => {
    if (!ocSessionId || !isOcActive) return
    setOpencodeEvents([])
    setOpencodePrompts([])
    let cancelled = false
    function fetchEvents() {
      fetch(`/api/opencode/session/${ocSessionId}`)
        .then(r => r.ok ? r.json() : null)
        .then(d => {
          if (cancelled) return
          if (d?.events) {
            setOpencodeEvents(() => {
              const events = (d.events as TraceEvent[]).slice(-MAX_EVENTS)
              return events
            })
          }
          if (d?.prompts) {
            setOpencodePrompts(() => d.prompts)
          }
        })
        .catch(() => {})
    }
    fetchEvents()
    const t = setInterval(fetchEvents, 5_000)
    return () => { cancelled = true; clearInterval(t) }
  }, [ocSessionId, isOcActive])

  // ── Claude Code events polling (10s when active CC session) ─────────────────
  useEffect(() => {
    if (!ccSessionId) return
    let cancelled = false
    function fetchEvents() {
      Promise.all([
        fetch(`/api/session-events?session_id=${ccSessionId}`),
        fetch(`/prompts?session_id=${ccSessionId}`),
      ])
        .then(([evtRes, prmRes]) => Promise.all([
          evtRes.ok ? evtRes.json() : null,
          prmRes.ok ? prmRes.json() : null,
        ]))
        .then(([evtData, prmData]) => {
          if (cancelled) return
          if (evtData?.events) setClaudeCodeEvents(evtData.events)
          if (prmData?.prompts) setClaudeCodePrompts(prmData.prompts)
        })
        .catch(() => {})
    }
    fetchEvents()
    const t = setInterval(fetchEvents, 10_000)
    return () => { cancelled = true; clearInterval(t) }
  }, [ccSessionId])

  // ── Quota re-fetch on session state change ──────────────────────────────────
  useEffect(() => {
    fetch('/quota').then(r => r.ok ? r.json() : null).then(d => d && setQuota(d)).catch(() => {})
    fetch('/api/quota-stats').then(r => r.json()).then(setQuotaStats).catch(() => {})
    fetch('/api/oc-model-usage?days=7').then(r => r.ok ? r.json() : null).then(d => d && setOcModelUsage(d.models ?? [])).catch(() => {})
  }, [state.sessionState])

  // ── Remember last view (S9) ──────────────────────────────────────────────────
  useEffect(() => {
    try { localStorage.setItem(VIEW_STORAGE_KEY, activeTab) } catch {}
  }, [activeTab])

  // ── Fetch por tab ───────────────────────────────────────────────────────────
  useEffect(() => {
    if (activeTab === 'history') {
      fetch(`/history?days=${historyPeriod}`).then(r => r.json()).then(d => setHistoryDays(d.days ?? [])).catch(() => {})
    }
    if (activeTab === 'projects') {
      fetch('/projects').then(r => r.json()).then(d => {
        setProjects(d.projects ?? [])
        setActiveProject(d.active_project ?? null)
        setProjectsLoading(false)
      }).catch(() => {})
    }
    if (activeTab === 'system') {
      fetchSystemConfig()
    }
  }, [activeTab, historyPeriod])

  // ── Debounced project refresh on SSE events ─────────────────────────────────
  // Instead of fetching /projects on every event, debounce to once per 10s max
  useEffect(() => {
    const timer = setTimeout(() => {
      fetch('/projects').then(r => r.json()).then(d => {
        setProjects(d.projects ?? [])
        setActiveProject(d.active_project ?? null)
      }).catch(() => {})
    }, 10_000)
    return () => clearTimeout(timer)
  }, [state.events.length])

  // ── Live tab derived state — memoized to avoid recompute on every SSE event ──
  const isClaudeCode = selectedSession?.source === 'claude-code'

  const ccEvents = useMemo(
    () => claudeCodeEvents.length > 0 ? claudeCodeEvents : state.events,
    [claudeCodeEvents, state.events]
  )

  const sourceCost = useMemo(() => {
    if (!selectedSession) return undefined
    return {
      cost_usd:             selectedSession.cost_usd,
      input_tokens:         selectedSession.input_tokens,
      output_tokens:        selectedSession.output_tokens,
      cache_read:           selectedSession.cache_read,
      cache_creation:       selectedSession.cache_creation,
      efficiency_score:     isClaudeCode ? (state.cost?.efficiency_score ?? 100) : -1,
      model:                selectedSession.model,
      loops:                isClaudeCode ? (state.cost?.loops ?? []) : [],
      context_used:         isClaudeCode ? ccContextInfo?.context_used : ocContextInfo?.context_used,
      context_window:       isClaudeCode ? ccContextInfo?.context_window : ocContextInfo?.context_window,
      projected_hourly_usd: isClaudeCode ? state.cost?.projected_hourly_usd : undefined,
    }
  }, [selectedSession, isClaudeCode, state.cost, ocContextInfo, ccContextInfo])

  const ocBurnRate = useMemo(() => {
    if (isClaudeCode || !selectedSession || opencodeEvents.length < 2) return undefined
    const mins = (opencodeEvents[opencodeEvents.length - 1].ts - opencodeEvents[0].ts) / 60_000
    if (mins < 2) return undefined
    const total = selectedSession.input_tokens + selectedSession.output_tokens
    return total > 0 ? Math.round(total / mins) : undefined
  }, [isClaudeCode, selectedSession, opencodeEvents])

  const ccLast  = ccEvents[ccEvents.length - 1]
  const ccState: SessionState = !ccLast || Date.now() - ccLast.ts > 120_000 ? 'idle'
    : ccLast.type === 'PreToolUse' ? 'working' : 'waiting_for_input'

  const ocState: SessionState = !selectedSession ? 'idle'
    : toolStatus[selectedSession.source]?.status === 'working' ? 'working'
    : (Date.now() - selectedSession.last_seen_ms) < 10_000 ? 'working'
    : (Date.now() - selectedSession.last_seen_ms) < 30_000 ? 'waiting_for_input'
    : 'idle'

  const lastBlock = state.blockCosts.at(-1)
  const ccHeavyTokens = lastBlock && lastBlock.inputTokens >= HEAVY_BLOCK_THRESHOLD ? lastBlock.inputTokens : null
  const ccHeavyCache = lastBlock && lastBlock.cacheRead != null && lastBlock.cacheRead >= HEAVY_BLOCK_THRESHOLD ? lastBlock.cacheRead : lastBlock && lastBlock.context_used != null && lastBlock.context_used >= HEAVY_BLOCK_THRESHOLD ? lastBlock.context_used : undefined
  const ocSource = freshSources.find(s => s.source === 'opencode')
  const ocThreshold = ocSource && ocSource.input_tokens >= HEAVY_BLOCK_THRESHOLD
  const ocHeavyTokens = ocThreshold ? (ocLastEntry?.inputTokens ?? ocSource!.input_tokens) : null
  const ocHeavyCache = ocThreshold ? (ocLastEntry?.cacheRead ?? ocSource!.cache_read) : undefined

  // ── Live tab v2 (T7, S11): focus header + Atención card + global feed ───────
  const liveSessionState: SessionState = isClaudeCode ? ccState : ocState
  const waitingSinceMs = liveSessionState === 'waiting_for_input'
    ? Date.now() - (isClaudeCode ? (ccLast?.ts ?? Date.now()) : (selectedSession?.last_seen_ms ?? Date.now()))
    : undefined

  const focusStartedAt = isClaudeCode
    ? (ccEvents[0]?.ts ?? selectedSession?.last_seen_ms ?? Date.now())
    : (opencodeEvents[0]?.ts ?? selectedSession?.last_seen_ms ?? Date.now())

  // One /turns poll feeds the KPI tiles and the metrics band (S6, S7)
  const turnsSnapshot = useSessionTurns(selectedSession?.sessionId)
  const focusTurns = turnsSnapshot?.data?.turns
  const sessionBlockCosts = useMemo(
    () => state.blockCosts.filter(b => !b.sessionId || b.sessionId === activeLiveSessionId),
    [state.blockCosts, activeLiveSessionId],
  )

  const feedEvents: FeedEvent[] = useMemo(() => [
    ...claudeCodeEvents.map(e => ({ ...e, _src: 'cc' as const })),
    ...opencodeEvents.map(e => ({ ...e, _src: 'oc' as const })),
  ].sort((a, b) => b.ts - a.ts), [claudeCodeEvents, opencodeEvents])
  const feedProjects = useMemo(() => new Map(liveSessionRows.map(r => [r.sessionId, r.project])), [liveSessionRows])

  return (
    <div className="cs-app">
      <style>{`@media (max-width: 900px) { .cs-live-workspace { flex-direction: column } }`}</style>
      <Sidebar
        activeTab={activeTab} onTabChange={setActiveTab}
        connStatus={connStatus}
        liveCount={groupLiveSessions(liveSessionRows).liveCount}
        onOpenConfig={() => setConfigOpen(true)}
      />
      <div className="cs-main">
      {/* Live has its own FocusHeader; the top bar stays for the other views (S11) */}
      {activeTab !== 'live' && (
        <Header
          state={state} connStatus={connStatus}
          activeProject={activeProject}
          activeSources={activeSources}
        />
      )}
      <QuotaStrip quota={quota} />
      {configOpen && <ConfigPanel onClose={() => setConfigOpen(false)} />}

      {/* Alertas globales — visibles en cualquier pestaña */}
      {connStatus === 'error'  && <DisconnectedBanner />}
      {killSwitchActive        && <KillSwitchBanner />}
      {compactingSessionId && <CompactBanner />}
      {ccHeavyTokens !== null && <HeavyContextBanner source="claude-code" tokens={ccHeavyTokens} cacheTokens={ccHeavyCache} />}
      {ocHeavyTokens !== null && <HeavyContextBanner source="opencode" tokens={ocHeavyTokens} cacheTokens={ocHeavyCache} />}

      {activeTab === 'live' && (
        <div className="cs-live-workspace" style={{ flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex' }}>
          <LiveSessionList
            rows={liveSessionRows}
            active={activeLiveSessionId}
            onSelect={setActiveLiveSessionId}
          />
          {/* One page scroll (S5): header → metrics → Attention | cost chart → Blocks → Events. */}
          <main className="cs-focus">
            <LiveFocusHeader
              row={selectedSession}
              sessionState={liveSessionState}
              model={sourceCost?.model}
              startedAt={focusStartedAt}
            />
            {selectedSession && (
              <LiveKpiBand
                turns={focusTurns}
                contextUsed={focusTurns?.at(-1)?.context_used || sourceCost?.context_used}
                contextWindow={sourceCost?.context_window ?? knownContextWindow(sourceCost?.model) ?? undefined}
                blockCosts={sessionBlockCosts}
                costUsd={sourceCost?.cost_usd}
                efficiency={sourceCost?.efficiency_score}
                // The session's own first turn: focusStartedAt can come from another session's events
                startedAt={focusTurns?.[0]?.ts ?? focusStartedAt}
                now={Date.now()}
              />
            )}
            {selectedSession && <LiveMetricCards snapshot={turnsSnapshot} estimatedThinking={selectedSession.source !== 'opencode'} />}
            <LiveBlocks
              key={activeLiveSessionId}
              attention={
                <AttentionCard
                  loops={sourceCost?.loops ?? []}
                  errorPersistence={isClaudeCode ? (state.cost?.error_persistence ?? []) : []}
                  sessionState={liveSessionState}
                  waitingSinceMs={waitingSinceMs}
                />
              }
              events={isClaudeCode || !selectedSession ? ccEvents : opencodeEvents}
              blockCosts={sessionBlockCosts}
              prompts={isClaudeCode ? claudeCodePrompts : opencodePrompts}
              cost={sourceCost}
              sessionState={liveSessionState}
              subAgentSessions={isClaudeCode ? state.subAgentSessions : []}
              cliLabel={isClaudeCode ? 'Claude Code' : (selectedSession ? (SOURCE_LABELS[selectedSession.source] ?? selectedSession.source) : 'Claude Code')}
            />
            <LiveEventFeed events={feedEvents} projects={feedProjects} />
          </main>
        </div>
      )}

      {activeTab === 'history' && (
        <div style={{ flex: 1, overflow: 'hidden' }}>
          <Suspense fallback={null}>
            <HistoryView days={historyDays} activeSessionId={state.sessionId} selectedDays={historyPeriod} onDaysChange={setHistoryPeriod} />
          </Suspense>
        </div>
      )}

      {activeTab === 'projects' && (
        <div style={{ flex: 1, overflow: 'hidden' }}>
          <Suspense fallback={null}>
            <ProjectsView projects={projects} activeProject={activeProject} weeklyData={state.weeklyData} loading={projectsLoading} />
          </Suspense>
        </div>
      )}

      {activeTab === 'analytics' && (
        <div style={{ flex: 1, overflow: 'hidden' }}>
          <Suspense fallback={null}>
            <AnalyticsView quota={quota} cost={state.cost} events={[...claudeCodeEvents, ...opencodeEvents].sort((a, b) => a.ts - b.ts)} prompts={prompts} claudeStats={claudeStats} activityData={activityData} />
          </Suspense>
        </div>
      )}

      {activeTab === 'top' && (
        <div style={{ flex: 1, overflow: 'hidden' }}>
          <Suspense fallback={null}>
            <TopView />
          </Suspense>
        </div>
      )}

      {activeTab === 'system' && (
        <div style={{ flex: 1, overflow: 'hidden' }}>
          <Suspense fallback={null}>
            <SystemView config={systemConfig} error={systemConfigError} onRetry={fetchSystemConfig} />
          </Suspense>
        </div>
      )}

      {activeTab === 'orchestrator' && (
        <div style={{ flex: 1, overflow: 'hidden' }}>
          <OrchErrorBoundary>
            <Suspense fallback={null}>
              <OrchestrateView />
            </Suspense>
          </OrchErrorBoundary>
        </div>
      )}

      </div>
    </div>
  )
}

// ─── Reducer de mensajes SSE ───────────────────────────────────────────────────

function handleMessage(prev: AppState, msg: any): AppState {
  if (msg.type === 'init') {
    if (!msg.session) return prev
    const s = msg.session
    return {
      ...prev,
      sessionId:        s.id, cwd: s.cwd || '',
      startedAt:        s.started_at,
      events:           (msg.events || []) as TraceEvent[],
      cost:             buildCost(s),
      sessionState:     (s.state as SessionState) ?? 'idle',
      blockCosts:       (msg.blockCosts || []) as BlockCost[],  // ya vienen tagged con su sessionId real (ver stream.ts)
      subAgentSessions: (msg.subAgentSessions || []) as SubAgentSession[],
      pendingBlockCostBySession: {},
    }
  }
  if (msg.type === 'state_change') {
    const p = msg.payload
    if (p.session_id !== prev.sessionId) return prev
    return { ...prev, sessionState: p.state as SessionState }
  }
  if (msg.type === 'event') {
    const evt = msg.payload as TraceEvent & { session_id: string }

    // Stop = fin de bloque: guardar coste acumulado y resetear pendiente.
    // Por sessionId propio (no gateado a prev.sessionId) para no perder bloques
    // de la sesión no-"primaria" cuando CC y OC corren en simultáneo.
    let blockCosts = prev.blockCosts
    let pendingBlockCostBySession = prev.pendingBlockCostBySession
    if (evt.type === 'Stop' && evt.session_id && pendingBlockCostBySession[evt.session_id]) {
      blockCosts = [...blockCosts, pendingBlockCostBySession[evt.session_id]]
      pendingBlockCostBySession = { ...pendingBlockCostBySession }
      delete pendingBlockCostBySession[evt.session_id]
    }

    // Ignorar eventos de otra sesión para el log en vivo (events): evitaba que la
    // vista live se resetease (events: []) al alternar entre sesiones simultáneas.
    if (evt.session_id && prev.sessionId && evt.session_id !== prev.sessionId) {
      return { ...prev, blockCosts, pendingBlockCostBySession }
    }
    let events = mergeLiveEvent(prev.events, evt)
    if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS)
    const next: AppState = { ...prev, events, blockCosts, pendingBlockCostBySession }
    if (!prev.sessionId && evt.session_id) {
      next.sessionId = evt.session_id; next.cwd = evt.cwd || ''; next.startedAt = evt.ts
    }
    return next
  }
  if (msg.type === 'cost_update') {
    const p = msg.payload
    if (p.session_id !== prev.sessionId) return prev
    const cost: CostInfo = {
      cost_usd: p.cost_usd, input_tokens: p.input_tokens,
      output_tokens: p.output_tokens, cache_read: p.cache_read,
      cache_creation: p.cache_creation, efficiency_score: p.efficiency_score,
      context_used: p.context_used, context_window: p.context_window,
      loops: p.loops || [], error_persistence: p.error_persistence || [], summary: p.summary,
      model: p.model,
      source: p.source,
      started_at: p.started_at,
      projected_hourly_usd: p.projected_hourly_usd,
    }
    return { ...prev, cost }
  }
  if (msg.type === 'block_cost') {
    const p = msg.payload
    if (!p.session_id) return prev
    const entry: BlockCost = { inputUsd: p.inputUsd, outputUsd: p.outputUsd, totalUsd: p.totalUsd, inputTokens: p.inputTokens ?? 0, outputTokens: p.outputTokens ?? 0, cacheRead: p.cacheRead, cache_creation: p.cacheCreate, context_used: p.context_used, context_window: p.context_window, sessionId: p.session_id }
    // OC (y otras fuentes poll-based) no emiten un 'Stop' de hook: cada block_cost ya
    // representa un turno completo (step-finish), así que va directo a blockCosts en
    // vez de acumularse en pendingBlockCostBySession esperando un Stop que nunca llega.
    if (p.source && p.source !== 'claude-code') {
      return { ...prev, blockCosts: [...prev.blockCosts, entry] }
    }
    const pend = prev.pendingBlockCostBySession[p.session_id]
    const merged: BlockCost = pend ? {
      inputUsd:       pend.inputUsd     + entry.inputUsd,
      outputUsd:      pend.outputUsd    + entry.outputUsd,
      totalUsd:       pend.totalUsd     + entry.totalUsd,
      inputTokens:    pend.inputTokens  + entry.inputTokens,
      outputTokens:   pend.outputTokens + entry.outputTokens,
      cacheRead:      (pend.cacheRead      ?? 0) + (entry.cacheRead      ?? 0),
      cache_creation: (pend.cache_creation ?? 0) + (entry.cache_creation ?? 0),
      context_used:   entry.context_used,
      context_window: entry.context_window,
      sessionId:      p.session_id,
    } : entry
    return { ...prev, pendingBlockCostBySession: { ...prev.pendingBlockCostBySession, [p.session_id]: merged } }
  }
  // summary_ready — el daemon generó un resumen IA para la sesión activa
  // Refrescamos el historial en el próximo render (el usuario lo verá al abrir History)
  if (msg.type === 'summary_ready') return prev  // no-op aquí, historia se refresca al cambiar tab
  return prev
}

// ─── Banners de alerta ────────────────────────────────────────────────────────

function AlertBanner({ icon: Icon, color, title, subtitle, action }: {
  icon:     React.ElementType
  color:    string
  title:    string
  subtitle: string
  action?:  { label: string; onClick: () => void }
}) {
  return (
    <div style={{
      background: '#161b22', borderBottom: `1px solid ${color}55`,
      padding: '6px 16px', display: 'flex', alignItems: 'center',
      justifyContent: 'center', gap: 10, overflow: 'hidden',
      animation: 'pulse 1.5s ease-in-out infinite',
    }}>
      <Icon size={14} color={color} style={{ flexShrink: 0 }} />
      <span style={{ color, fontWeight: 700, fontSize: 12, whiteSpace: 'nowrap' }}>{title}</span>
      <span style={{ color: '#7d8590', fontSize: 11, whiteSpace: 'nowrap' }}>— {subtitle}</span>
      {action && (
        <button onClick={action.onClick} style={{
          marginLeft: 6, padding: '2px 10px', fontSize: 11, fontWeight: 600,
          color, background: `${color}22`, border: `1px solid ${color}66`,
          borderRadius: 4, cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0,
        }}>
          {action.label}
        </button>
      )}
    </div>
  )
}

const DisconnectedBanner = () => <AlertBanner icon={WifiOff}       color="#f0883e" title="Daemon disconnected"      subtitle="reconnecting automatically…" />
const KillSwitchBanner   = () => <AlertBanner icon={AlertTriangle} color="#f85149" title="Kill switch active"      subtitle="5h quota exceeded · new tool calls blocked" />
const CompactBanner      = () => <AlertBanner icon={Zap}           color="#d29922" title="Claude Code is compacting context" subtitle="tool history is automatically summarized to free up space" />
const HeavyContextBanner = ({ source, tokens, cacheTokens }: { source: string; tokens: number; cacheTokens?: number }) =>
  <AlertBanner
    icon={TrendingUp}
    color="#a371f7"
    title={`${SOURCE_LABELS[source] ?? source} — Heavy context · ${fmtTok(tokens)} new${cacheTokens ? ` + ${fmtTok(cacheTokens)} cache` : ''}`}
    subtitle="save important context before compacting"
    action={{ label: 'Copy /checkpoint', onClick: () => navigator.clipboard.writeText('/checkpoint') }}
  />

function buildCost(session: any): CostInfo | undefined {
  if (!session?.total_cost_usd) return undefined
  return {
    cost_usd: session.total_cost_usd ?? 0, input_tokens: session.total_input_tokens ?? 0,
    output_tokens: session.total_output_tokens ?? 0, cache_read: session.total_cache_read ?? 0,
    cache_creation: session.total_cache_creation ?? 0, efficiency_score: session.efficiency_score ?? 100,
    loops: [],
    context_used:   session.context_used ?? 0,
    context_window: session.context_window ?? 0,
  }
}
