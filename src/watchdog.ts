import { spawn, type ChildProcess } from 'child_process'
import { isWindows, selfCommand } from './paths'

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
      if (Date.now() - startedAt >= STABLE_UPTIME_MS) crashes = 0
      const delay = Math.min(BACKOFF_BASE_MS * 2 ** crashes++, BACKOFF_MAX_MS)
      console.error(`[watchdog] Daemon exited (code=${code}, signal=${signal}) — restarting in ${delay}ms`)
      setTimeout(launch, delay)
    })
  }

  // Exit even while waiting to relaunch, when there is no child to signal
  const stop = (signal: NodeJS.Signals) => { child.kill(signal); process.exit(0) }
  if (!isWindows) process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))

  launch()
}
