import { Fragment, useEffect, useState } from 'react'
import { Radio, History, FolderGit2, TrendingUp, Trophy, Workflow, Layers, Settings2, Sun, Moon, Monitor, type LucideIcon } from 'lucide-react'
import { applyTheme, readThemePref, saveThemePref, watchSystemTheme, type ThemePref } from '../lib/theme'

// Styles come from src/styles/components.css (Sidebar component, live-polish S3).

export type Tab = 'live' | 'history' | 'projects' | 'top' | 'analytics' | 'system' | 'orchestrator'
export const ALL_TABS: Tab[] = ['live', 'history', 'projects', 'top', 'analytics', 'system', 'orchestrator']

const CONN_LABEL: Record<Props['connStatus'], string> = {
  idle:      'daemon :7337 · starting',
  connected: 'daemon :7337 · connected',
  error:     'daemon :7337 · down',
}
const CONN_CLASS: Record<Props['connStatus'], string> = {
  idle:      'cs-conn',
  connected: 'cs-conn ok',
  error:     'cs-conn down',
}

interface NavItem { id: Tab; label: string; icon: LucideIcon }
const NAV_GROUPS: { group: string; items: NavItem[] }[] = [
  { group: 'Now', items: [
    { id: 'live', label: 'Live', icon: Radio },
    { id: 'top',  label: 'Top',  icon: Trophy },
  ]},
  { group: 'Records', items: [
    { id: 'history',   label: 'History',   icon: History },
    { id: 'projects',  label: 'Projects',  icon: FolderGit2 },
    { id: 'analytics', label: 'Analytics', icon: TrendingUp },
  ]},
  { group: 'Tools', items: [
    { id: 'orchestrator', label: 'Orchestrator', icon: Workflow },
    { id: 'system',       label: 'System',       icon: Layers },
  ]},
]

const THEMES: { id: ThemePref; label: string; icon: LucideIcon }[] = [
  { id: 'light', label: 'Light', icon: Sun },
  { id: 'dark',  label: 'Dark',  icon: Moon },
  { id: 'auto',  label: 'Auto',  icon: Monitor },
]

interface Props {
  activeTab:     Tab
  onTabChange:   (t: Tab) => void
  connStatus:    'idle' | 'connected' | 'error'
  liveCount?:    number
  onOpenConfig?: () => void
}

export function Sidebar({ activeTab, onTabChange, connStatus, liveCount = 0, onOpenConfig }: Props) {
  const [theme, setTheme] = useState<ThemePref>(readThemePref)

  useEffect(() => {
    applyTheme(theme)
    // Only "auto" depends on the OS; the watcher ignores changes otherwise
    return watchSystemTheme(() => theme)
  }, [theme])

  const pickTheme = (t: ThemePref) => { saveThemePref(t); setTheme(t) }
  // Narrow bar has room for one tile, so it cycles Light → Dark → Auto
  const current = THEMES.find(t => t.id === theme) ?? THEMES[2]
  const next = THEMES[(THEMES.indexOf(current) + 1) % THEMES.length]
  const ThemeIcon = current.icon

  return (
    <nav className="cs-sidebar" aria-label="Views">
      <div className="cs-brand" title={CONN_LABEL[connStatus]}>
        <span className={CONN_CLASS[connStatus]} aria-hidden="true" />
        claudestat
      </div>

      {NAV_GROUPS.map(({ group, items }) => (
        <Fragment key={group}>
          <p className="cs-label cs-nav-group">{group}</p>
          {items.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              className="cs-nav"
              aria-current={activeTab === id ? 'page' : undefined}
              aria-label={label}
              onClick={() => onTabChange(id)}
            >
              <Icon aria-hidden="true" />
              <span className="lbl">{label}</span>
              {id === 'live' && liveCount > 0 && <span className="cs-count">{liveCount}</span>}
            </button>
          ))}
        </Fragment>
      ))}

      <div className="cs-side-mini">
        <button className="cs-nav" onClick={() => pickTheme(next.id)}
          aria-label={`Theme: ${current.label}. Switch to ${next.label}`} title={`Theme: ${current.label}`}>
          <ThemeIcon aria-hidden="true" />
        </button>
        {onOpenConfig && (
          <button className="cs-nav" onClick={onOpenConfig} aria-label="Settings" title="Settings">
            <Settings2 aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="cs-side-foot">
        <span role="status">{CONN_LABEL[connStatus]}</span>
        <div className="cs-seg" role="group" aria-label="Theme">
          {THEMES.map(t => (
            <button key={t.id} aria-pressed={theme === t.id} onClick={() => pickTheme(t.id)}>{t.label}</button>
          ))}
        </div>
        {onOpenConfig && (
          <button className="cs-nav" onClick={onOpenConfig}>
            <Settings2 aria-hidden="true" />
            <span className="lbl">Settings</span>
          </button>
        )}
      </div>
    </nav>
  )
}
