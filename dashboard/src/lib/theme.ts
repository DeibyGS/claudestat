// Theme preference (S2, live-polish). tokens.css ships dark on :root and light on
// [data-theme="light"], so "auto" is resolved here via matchMedia instead of
// duplicating the light token values inside a prefers-color-scheme block.

export type ThemePref = 'light' | 'dark' | 'auto'

const KEY = 'claudestat.theme'

export function readThemePref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY)
    return v === 'light' || v === 'dark' ? v : 'auto'
  } catch {
    return 'auto' // storage blocked (private window, sandboxed iframe)
  }
}

export function saveThemePref(pref: ThemePref): void {
  try {
    if (pref === 'auto') localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, pref)
  } catch { /* storage unavailable — the choice lasts for this page only */ }
}

const media = typeof window !== 'undefined' && window.matchMedia
  ? window.matchMedia('(prefers-color-scheme: light)')
  : null

export function applyTheme(pref: ThemePref): void {
  const resolved = pref === 'auto' ? (media?.matches ? 'light' : 'dark') : pref
  document.documentElement.setAttribute('data-theme', resolved)
}

// Re-resolves "auto" when the OS theme changes. Returns an unsubscribe function.
export function watchSystemTheme(getPref: () => ThemePref): () => void {
  if (!media) return () => {}
  const onChange = () => { if (getPref() === 'auto') applyTheme('auto') }
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}
