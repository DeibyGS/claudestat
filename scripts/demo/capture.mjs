/**
 * capture.mjs — Takes the README/docs screenshots with headless Chrome over the
 * DevTools protocol (no dependencies). Point it at a daemon started on a
 * seed.mjs home, never at your own daemon.
 *
 * Usage: scripts/demo/run.sh, or node scripts/demo/capture.mjs <url> <out-dir>
 * Env:   CHROME — path to the Chrome binary
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const [url, out] = process.argv.slice(2)
if (!url || !out) { console.error('Usage: capture.mjs <url> <out-dir>'); process.exit(1) }
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const SHOTS = [
  { file: 'live-dark',   view: 'live', theme: 'dark',  wait: 4500 },
  { file: 'live-light',  view: 'live', theme: 'light', wait: 4500 },
  { file: 'top',         view: 'top',          theme: 'dark' },
  { file: 'history',     view: 'history',      theme: 'dark' },
  { file: 'projects',    view: 'projects',     theme: 'dark' },
  { file: 'analytics',   view: 'analytics',    theme: 'dark', scrollTo: 'Real spend 7d' },
  { file: 'system',      view: 'system',       theme: 'dark' },
]
const sleep = ms => new Promise(r => setTimeout(r, ms))

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'claudestat-shots-'))
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' })
try {
  // Chrome writes the port it picked to this file
  const portFile = path.join(profile, 'DevToolsActivePort')
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100)
  const port = fs.readFileSync(portFile, 'utf8').split('\n')[0]
  const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise(r => { ws.onopen = r })
  let n = 0
  const pending = new Map()
  ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id) { pending.get(d.id)?.(d); pending.delete(d.id) } }
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++n
    pending.set(id, d => d.error ? rej(new Error(`${method}: ${d.error.message}`)) : res(d.result))
    ws.send(JSON.stringify({ id, method, params }))
  })
  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
  await send('Page.navigate', { url })
  await sleep(1500)
  fs.mkdirSync(out, { recursive: true })
  for (const { file, view, theme, wait = 2000, scrollTo } of SHOTS) {
    await send('Runtime.evaluate', { expression: `localStorage.setItem('cs-view', '${view}'); localStorage.setItem('claudestat.theme', '${theme}')` })
    await send('Page.reload')
    await sleep(wait)
    if (scrollTo) {
      // Innermost element whose text starts with the label
      await send('Runtime.evaluate', { expression: `[...document.querySelectorAll('main *, #root *')].filter(e => e.textContent.trim().toLowerCase().startsWith(${JSON.stringify(scrollTo.toLowerCase())})).pop()?.scrollIntoView({ block: 'start' })` })
      await sleep(600)
    }
    const { data } = await send('Page.captureScreenshot', { format: 'webp', quality: 88 })
    fs.writeFileSync(path.join(out, `${file}.webp`), Buffer.from(data, 'base64'))
    console.log(`${file}.webp`)
  }
  ws.close()
} finally {
  chrome.kill()
  await sleep(500)
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
}
