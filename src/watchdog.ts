import fs from 'fs'
import { spawn, type ChildProcess } from 'child_process'
import { EXIT_PORT_IN_USE, getWatchdogPidFile, isWindows, selfCommand } from './paths'

const BACKOFF_BASE_MS  = 1_000
const BACKOFF_MAX_MS   = 30_000
const STABLE_UPTIME_MS = 60_000   // a run this long clears the crash count

export function startWatchdog(): void {
  let child: ChildProcess
  let crashes = 0

  const launch = () => {
    const env: Record<string, string | undefined> = { ...process.env, CLAUDESTAT_DAEMON: '1' }
    delete env.CLAUDESTAT_WATCHDOG
    const { command, args } = selfCommand('start', ...process.argv.slice(3))
    const startedAt = Date.now()
    child = spawn(command, args, { stdio: 'inherit', windowsHide: true, env })

    child.on('exit', (code, signal) => {
      // Exit 0 is `claudestat stop`; these signals are a deliberate stop too
      if (code === 0 || (!isWindows && signal === 'SIGTERM') || signal === 'SIGINT') process.exit(0)
      if (code === EXIT_PORT_IN_USE) {
        console.error('[watchdog] Another daemon has the port — nothing to watch')
        process.exit(EXIT_PORT_IN_USE)
      }
      if (Date.now() - startedAt >= STABLE_UPTIME_MS) crashes = 0
      const delay = Math.min(BACKOFF_BASE_MS * 2 ** crashes++, BACKOFF_MAX_MS)
      console.error(`[watchdog] Daemon exited (code=${code}, signal=${signal}) — restarting in ${delay}ms`)
      // From the first crash on, `claudestat stop` may find no daemon to ask. Not written
      // earlier: a second watchdog, which only learns here that the port is taken, would
      // replace the file of the first one.
      try { fs.writeFileSync(getWatchdogPidFile(), String(process.pid)) } catch {}
      setTimeout(launch, delay)
    })
  }

  // Exit even while waiting to relaunch, when there is no child to signal
  const stop = (signal: NodeJS.Signals) => { child.kill(signal); process.exit(0) }
  if (!isWindows) process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))

  launch()

  process.on('exit', () => {
    try {
      if (fs.readFileSync(getWatchdogPidFile(), 'utf8') === String(process.pid)) fs.unlinkSync(getWatchdogPidFile())
    } catch {}
  })
}
