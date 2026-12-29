import { execSync } from 'child_process'
import fs   from 'fs'
import os   from 'os'
import path from 'path'
import { EXIT_PORT_IN_USE, selfCommand } from './paths'

const _PATH_SEP = path.delimiter
const TASK_NAME = 'ClaudeStatDaemon'

function buildEnvPath(): string {
  const current = process.env.PATH ?? ''
  const nvmDir  = process.env.NVM_DIR
  if (!nvmDir) return current
  const nvmBin = path.join(nvmDir, 'versions', 'node', `v${process.versions.node}`, 'bin')
  return current.includes(nvmBin) ? current : `${nvmBin}${_PATH_SEP}${current}`
}

const PLIST_LABEL = 'com.statforge.claudestat'
const PLIST_PATH  = path.join(
  os.homedir(),
  'Library', 'LaunchAgents',
  `${PLIST_LABEL}.plist`
)
const SYSTEMD_DIR  = path.join(os.homedir(), '.config', 'systemd', 'user')
const SYSTEMD_PATH = path.join(SYSTEMD_DIR, 'claudestat.service')

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function makePlist({ command, args } = selfCommand('start')): string {
  const dataDir = process.env.CLAUDESTAT_DATA_DIR
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${[command, ...args].map(a => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CLAUDESTAT_DAEMON</key>
    <string>1</string>
    <key>PATH</key>
    <string>${xml(buildEnvPath())}</string>${dataDir ? `
    <key>CLAUDESTAT_DATA_DIR</key>
    <string>${xml(dataDir)}</string>` : ''}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/tmp/claudestat-daemon.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/claudestat-daemon.err</string>
</dict>
</plist>`
}

export function makeUnit({ command, args } = selfCommand('start')): string {
  const dataDir = process.env.CLAUDESTAT_DATA_DIR
  return `[Unit]
Description=ClaudeStat daemon — real-time Claude Code monitor
After=default.target

[Service]
Type=simple
ExecStart=${[command, ...args].map(a => `"${a}"`).join(' ')}
Restart=on-failure
RestartPreventExitStatus=${EXIT_PORT_IN_USE}
RestartSec=5
Environment=CLAUDESTAT_DAEMON=1
Environment="PATH=${buildEnvPath()}"${dataDir ? `\nEnvironment="CLAUDESTAT_DATA_DIR=${dataDir}"` : ''}

[Install]
WantedBy=default.target`
}

/**
 * Registers the daemon to start at login. Returns true when this also started it
 * now; on false the caller has to start it.
 */
export function installService(): boolean {
  try {
    return registerService()
  } catch (e: any) {
    console.error('   Could not register the login service — the daemon will not start by itself after a reboot.')
    console.error(`   ${e.stderr?.toString().trim() || e.message}`)
    return false
  }
}

function registerService(): boolean {
  if (process.platform === 'darwin') {
    fs.mkdirSync(path.dirname(PLIST_PATH), { recursive: true })
    try { execSync(`launchctl unload "${PLIST_PATH}" 2>/dev/null`, { stdio: 'ignore' }) } catch {}
    fs.writeFileSync(PLIST_PATH, makePlist())
    execSync(`launchctl load "${PLIST_PATH}"`, { stdio: 'pipe' })
    console.log(`   service  → ${PLIST_PATH}`)
    return true
  } else if (process.platform === 'linux') {
    const hasSystemd = (() => {
      try { execSync('which systemctl', { stdio: 'pipe' }); return true } catch { return false }
    })()
    if (!hasSystemd) {
      console.log('   systemd not found — run `claudestat start` manually to start the daemon')
      return false
    }
    fs.mkdirSync(SYSTEMD_DIR, { recursive: true })
    fs.writeFileSync(SYSTEMD_PATH, makeUnit())
    execSync('systemctl --user daemon-reload', { stdio: 'pipe' })
    execSync('systemctl --user enable claudestat', { stdio: 'pipe' })
    execSync('systemctl --user restart claudestat', { stdio: 'pipe' })
    console.log(`   service  → ${SYSTEMD_PATH}`)
    return true
  } else if (process.platform === 'win32') {
    const { command, args } = selfCommand('start')
    const cmd = [command, ...args].map(a => `"${a}"`).join(' ')
    execSync(`schtasks /create /tn "${TASK_NAME}" /tr "${cmd.replace(/"/g, '\\"')}" /sc onlogon /delay 0000:30 /f`, { stdio: 'pipe' })
    console.log(`   service  → Scheduled Task "${TASK_NAME}" (starts at logon)`)
  }
  return false
}

/** Stops the service until the next login, before starting a daemon outside it. */
export function stopService(): void {
  try {
    if (process.platform === 'darwin') execSync(`launchctl unload "${PLIST_PATH}"`, { stdio: 'ignore' })
    if (process.platform === 'linux')  execSync('systemctl --user stop claudestat', { stdio: 'ignore' })
  } catch {}
}

export function uninstallService(): void {
  if (process.platform === 'darwin') {
    try {
      execSync(`launchctl unload "${PLIST_PATH}" 2>/dev/null`, { stdio: 'ignore' })
    } catch {}
    try {
      fs.unlinkSync(PLIST_PATH)
      console.log(`   removed  → ${PLIST_PATH}`)
    } catch {
      console.log('   service file not found (already removed)')
    }
  } else if (process.platform === 'linux') {
    try {
      execSync('systemctl --user disable --now claudestat 2>/dev/null', { stdio: 'ignore' })
    } catch {}
    try {
      fs.unlinkSync(SYSTEMD_PATH)
      execSync('systemctl --user daemon-reload')
      console.log(`   removed  → ${SYSTEMD_PATH}`)
    } catch {
      console.log('   service file not found (already removed)')
    }
  } else if (process.platform === 'win32') {
    try {
      execSync(`schtasks /delete /tn "${TASK_NAME}" /f`, { stdio: 'pipe' })
      console.log(`   removed  → Scheduled Task "${TASK_NAME}"`)
    } catch {
      console.log('   service not found (already removed)')
    }
  }
}
