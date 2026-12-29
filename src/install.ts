/**
 * install.ts — Instalador de hooks en Claude Code
 *
 * Claude Code permite definir hooks en ~/.claude/settings.json.
 * Este comando modifica ese archivo para agregar nuestros hooks
 * sin pisar los que ya existan.
 *
 * IMPORTANTE: Hacemos un backup antes de modificar.
 */

import fs from 'fs'
import path from 'path'
import readline from 'readline'
import { execSync, spawnSync } from 'child_process'
import { getClaudeDir, getClaudestatDir } from './paths'
import { readConfig, writeConfig, type ClaudestatConfig } from './config'
import { hooksInstalled, applyHooks, deployHookScript, getHookScript, removeHooks } from './hooks-config'
import { runDoctor } from './doctor'

const CLAUDESTAT_DIR = getClaudestatDir()
const CLAUDE_SETTINGS = path.join(getClaudeDir(), 'settings.json')

export function installHooks() {
  deployHookScript()
  console.log(`✓ Hook script installed → ${getHookScript()}`)

  let original: string | null = null
  let settings: Record<string, any> = {}
  try {
    original = fs.readFileSync(CLAUDE_SETTINGS, 'utf8')
    settings = JSON.parse(original)
  } catch (e: any) {
    // A new Claude Code install has no settings.json yet. A broken one is not
    // ours to replace.
    if (e.code !== 'ENOENT') {
      console.error(`\n❌ Could not read ${CLAUDE_SETTINGS}: ${e.message}`)
      process.exit(1)
    }
  }

  const { added, updated } = applyHooks(settings)
  for (const type of added)   console.log(`✓ Hook configured: ${type}`)
  for (const type of updated) console.log(`✓ Hook updated: ${type}`)

  if (added.length + updated.length === 0) {
    console.log('\n✅ All hooks already installed.\n')
    return
  }

  if (original !== null) {
    fs.writeFileSync(CLAUDE_SETTINGS + '.bak', original)
    console.log(`✓ Backup created → ${CLAUDE_SETTINGS}.bak`)
  }
  fs.mkdirSync(path.dirname(CLAUDE_SETTINGS), { recursive: true })
  fs.writeFileSync(CLAUDE_SETTINGS, JSON.stringify(settings, null, 2))
  console.log(`\n✅ ${added.length + updated.length} hooks installed or updated.`)
  console.log('   Restart Claude Code to activate them.\n')
}

const CONFIG_PATH = path.join(CLAUDESTAT_DIR, 'config.json')

export async function runInstall(opts: { dryRun?: boolean; json?: boolean } = {}): Promise<void> {
  if (opts.json) {
    const cfg = readConfig()
    const installed = fs.existsSync(CONFIG_PATH)
    const hooksOk = hooksInstalled()
    console.log(JSON.stringify({ installed, hooksOk, config: cfg }))
    process.exit(0)
  }

  if (opts.dryRun) {
    const installed = fs.existsSync(CONFIG_PATH)
    const hooksOk = hooksInstalled()
    console.log('\n╔═══════════════════════════════════════════╗')
    console.log('║       claudestat — Install (dry-run)      ║')
    console.log('╚═══════════════════════════════════════════╝\n')
    console.log(`  Config exists:     ${installed ? '✅' : '❌ (will create)'}`)
    console.log(`  Hooks installed:   ${hooksOk ? '✅' : '❌ (will install)'}`)
    console.log(`  MCP server:        (will register if needed)`)
    console.log('\n  No changes were made.\n')
    process.exit(0)
  }

  if (!fs.existsSync(CONFIG_PATH)) {
    if (await runWizard()) {
      console.log('\n🩺 Running doctor to verify installation...\n')
      await runDoctor().catch(() => {})
    }
  } else {
    // Also the repair path that doctor suggests: adds or updates what is missing
    installHooks()
    installMcp()
    showInstallStatus()
  }
  process.exit(0)
}

/** Config, hooks and MCP server. Returns false when the user cancels. */
export async function runWizard(): Promise<boolean> {
  const nonInteractive = !process.stdin.isTTY

  console.log('\n╔═══════════════════════════════════════════╗')
  console.log('║        claudestat — First Install         ║')
  console.log('╚═══════════════════════════════════════════╝\n')
  console.log('claudestat hooks into Claude Code to capture:')
  console.log('  • Tool calls (name, duration, input/output)')
  console.log('  • Token usage and costs per session')
  console.log('  • Quota consumption (5h rolling window)\n')
  console.log('It modifies ~/.claude/settings.json to add lifecycle hooks.')
  console.log('A backup is created before any change.\n')

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })

  try {
    // Paso 1: confirmación
    if (!nonInteractive) {
      const answer = await new Promise<string>(resolve => rl.question('Continue with installation? [Y/n] ', resolve))
      if (answer.trim().toLowerCase() === 'n') {
        console.log('\nInstallation cancelled.\n')
        return false
      }
    }

    // Paso 2: verificar versión de Node
    const nodeMajor = parseInt(process.version.slice(1).split('.')[0], 10)
    if (nodeMajor < 22) {
      console.log(`\n⚠  Node.js ${process.version} detected — claudestat requires Node ≥ 22.`)
      console.log('   Some features may not work correctly.\n')
    } else {
      console.log(`✓ Node.js ${process.version}`)
    }

    // Paso 3: selección de plan
    const cfg = readConfig()
    let plan  = cfg.plan
    if (!nonInteractive) {
      console.log('\nSelect your Claude plan:')
      console.log('  1) detect automatically   2) free   3) pro   4) max5   5) max20   6) team   7) enterprise')
      const input = await new Promise<string>(resolve => rl.question(`Plan [1-7, default: ${plan ?? 'detect'}]: `, resolve))
      const plans: ClaudestatConfig['plan'][] = [null, 'free', 'pro', 'max5', 'max20', 'team', 'enterprise']
      const choice = parseInt(input.trim(), 10)
      if (choice >= 1 && choice <= plans.length) plan = plans[choice - 1]
    }
    console.log(`✓ Plan: ${plan ?? 'detected automatically'}`)

    // Paso 3b: puerto
    let port = cfg.port
    if (!nonInteractive) {
      const portInput = await new Promise<string>(resolve =>
        rl.question(`Port for daemon [default: ${port}]: `, resolve)
      )
      const parsed = parseInt(portInput.trim(), 10)
      if (!isNaN(parsed) && parsed >= 1024 && parsed <= 65535) {
        port = parsed
      }
    }
    console.log(`✓ Port: ${port}`)

    // Paso 3c: kill-switch threshold
    let threshold = cfg.killSwitchThreshold
    if (!nonInteractive) {
      const tInput = await new Promise<string>(resolve =>
        rl.question(`Quota threshold for kill-switch warning [default: ${threshold}%]: `, resolve)
      )
      const parsed = parseInt(tInput.trim(), 10)
      if (!isNaN(parsed) && parsed >= 50 && parsed <= 100) {
        threshold = parsed
      }
    }
    console.log(`✓ Kill-switch threshold: ${threshold}%`)

    // Paso 4: crear config inicial
    writeConfig({ ...cfg, plan, port, killSwitchThreshold: threshold })
    console.log(`✓ Config created → ${CONFIG_PATH}\n`)
  } finally {
    rl.close()
  }

  // Paso 5: instalar hooks
  installHooks()

  // Paso 6: registrar MCP server en Claude Code
  installMcp()
  return true
}

function installMcp(): void {
  const nodeExec  = process.execPath
  const mcpScript = path.join(__dirname, 'mcp-server.js')
  const manualCmd = `claude mcp add claudestat -s user -- "${nodeExec}" --disable-warning=ExperimentalWarning "${mcpScript}"`

  try {
    const result = spawnSync('claude', ['mcp', 'list'], { encoding: 'utf8', timeout: 15000 })
    const list = (result.stdout ?? '') + (result.stderr ?? '')
    const mcpLine = list.split('\n').find((l: string) => l.includes('claudestat'))
    if (mcpLine && !mcpLine.includes('Failed') && !mcpLine.includes('✗')) {
      console.log('  (already registered): MCP server')
      return
    }
    if (mcpLine) {
      // Registered but failing — remove from both scopes and re-register
      spawnSync('claude', ['mcp', 'remove', 'claudestat', '-s', 'user'],  { encoding: 'utf8' })
      spawnSync('claude', ['mcp', 'remove', 'claudestat', '-s', 'local'], { encoding: 'utf8' })
    }
  } catch {
    console.log('\n⚠  Could not reach "claude" CLI — skipping MCP setup.')
    console.log('   To register manually:')
    console.log(`   ${manualCmd}\n`)
    return
  }

  try {
    execSync(manualCmd, { stdio: 'pipe' })
    console.log('✓ MCP server registered (user scope)\n')
  } catch (err: any) {
    console.log('\n⚠  MCP registration failed.')
    console.log('   To register manually:')
    console.log(`   ${manualCmd}\n`)
  }
}

function showInstallStatus(): void {
  const cfg = readConfig()

  console.log('\n╔═══════════════════════════════════════════╗')
  console.log('║         claudestat — Status               ║')
  console.log('╚═══════════════════════════════════════════╝\n')
  console.log('✅ Installed. Current config:\n')
  console.log(`   plan:                ${cfg.plan ?? 'auto-detect'}`)
  console.log(`   killSwitchEnabled:   ${cfg.killSwitchEnabled}`)
  console.log(`   killSwitchThreshold: ${cfg.killSwitchThreshold}%`)
  console.log('')
}

export function uninstallHooks() {
  let settings: Record<string, any> = {}
  try {
    settings = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS, 'utf8'))
  } catch {
    console.error('Could not read settings.json')
    process.exit(1)
  }

  if (!settings.hooks) {
    console.log('No hooks installed.')
    return
  }

  const removed = removeHooks(settings)

  fs.writeFileSync(CLAUDE_SETTINGS, JSON.stringify(settings, null, 2))
  console.log(`✅ ${removed} claudestat hooks removed.`)
  console.log('   Restart Claude Code for changes to take effect.\n')
}
