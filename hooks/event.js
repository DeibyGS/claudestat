#!/usr/bin/env node
/**
 * Claude Code runs this script on every lifecycle event. It forwards the event
 * JSON (stdin) to the local claudestat daemon.
 *
 * Usage: node event.js <EventType>
 *
 * Kill switch: on PreToolUse it also reads ~/.claudestat/pause.signal, written by
 * the daemon when the quota threshold is reached. It exits 2 (Claude Code cancels
 * the tool call) only with killSwitchForce on, a percentage from the usage API,
 * and a signal that has not expired. Every other path exits 0.
 */

const fs   = require('fs')
const path = require('path')

const eventType = process.argv[2] || 'Unknown'
const dataDir   = process.env.CLAUDESTAT_DATA_DIR || path.join(__dirname, '..')  // deployed to <data dir>/hooks/

function daemonPort() {
  try {
    const port = parseInt(fs.readFileSync(path.join(dataDir, 'port'), 'utf8').trim(), 10)
    if (port >= 1024 && port <= 65535) return port
  } catch {}
  return 7337
}

// Awaited before exiting: process.exit() right after fetch() drops the request.
// PreToolUse holds up the tool call, so it gets a shorter limit.
async function send(payload) {
  try {
    await fetch(`http://127.0.0.1:${daemonPort()}/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(eventType === 'PreToolUse' ? 500 : 2000),
    })
  } catch {}
}

function readPause(config) {
  if (!config.killSwitchEnabled) return null
  try {
    const signal = JSON.parse(fs.readFileSync(path.join(dataDir, 'pause.signal'), 'utf8'))
    return Date.now() < signal.expiresAt ? signal : null
  } catch {
    return null
  }
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'))
  } catch {
    return {}
  }
}

let rawData = ''
process.stdin.setEncoding('utf8')  // a chunk can end in the middle of a character
process.stdin.on('data', chunk => { rawData += chunk })
process.stdin.on('end', async () => {
  let hookData = {}
  try { hookData = JSON.parse(rawData) } catch {}

  await send({ type: eventType, ts: Date.now(), ...hookData })
  if (eventType !== 'PreToolUse') process.exit(0)

  const config = readConfig()
  const pause  = readPause(config)
  if (!pause) process.exit(0)

  process.stderr.write(`\n⚠️  claudestat — quota warning\n   ${pause.message}\n`)
  if (config.killSwitchForce === true && !pause.estimated) {
    process.stderr.write('   Blocked (killSwitchForce is enabled). Run: claudestat resume\n\n')
    process.exit(2)
  }
  process.stderr.write('   Continuing. To silence this until the reset: claudestat resume\n\n')
  process.exit(0)
})
