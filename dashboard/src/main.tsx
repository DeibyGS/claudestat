import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// Fonts are bundled so the dashboard works offline (S1, live-polish)
import '@fontsource/ibm-plex-sans/400.css'
import '@fontsource/ibm-plex-sans/500.css'
import '@fontsource/ibm-plex-sans/600.css'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import '@fontsource/jetbrains-mono/600.css'
import './styles/tokens.css'
import './styles/components.css'
import './styles/app.css'
import { applyTheme, readThemePref } from './lib/theme'
import App from './App'

applyTheme(readThemePref())

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
)
