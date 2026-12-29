import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import http from 'http'
import net from 'net'
import os from 'os'
import path from 'path'
import { spawn, spawnSync } from 'child_process'

// Runs the compiled CLI the way a user does, in a throwaway home. Needs `npx tsc`:
// the daemon it spawns has no TypeScript loader.
const CLI = path.join(__dirname, '..', 'dist', 'index.js')
// With CLAUDESTAT_BINARY=<path>, the same install runs on a standalone binary
const BINARY = process.env.CLAUDESTAT_BINARY && path.resolve(process.env.CLAUDESTAT_BINARY)
const [EXE, PRE]: [string, string[]] = BINARY ? [BINARY, []] : [process.execPath, [CLI]]

describe('first install, end to end', { skip: !BINARY && !fs.existsSync(CLI) && 'dist/ is not built' }, () => {
  let home = '', port = 0, env: NodeJS.ProcessEnv = {}

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-e2e-'))
    const stubs = path.join(home, 'stubs')
    fs.mkdirSync(stubs)
    // Keep the run offline: no real `claude`, and no OAuth token from the keychain
    for (const name of ['claude', 'security']) fs.writeFileSync(path.join(stubs, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDESTAT_DATA_DIR: path.join(home, '.claudestat'), PATH: stubs + path.delimiter + process.env.PATH }
    for (const k of ['CLAUDE_DIR', 'CLAUDESTAT_DB_PATH', 'CLAUDESTAT_DAEMON', 'CLAUDESTAT_WATCHDOG', 'NVM_DIR', 'NVM_HOME']) delete env[k]
    // A project Claude Code has worked in, without a HANDOFF.md
    const project = path.join(home, 'demo')
    fs.mkdirSync(project)
    fs.writeFileSync(path.join(project, 'package.json'), '{}')
    const log = path.join(home, '.claude', 'projects', project.replace(/[/\\:]/g, '-'))
    fs.mkdirSync(log, { recursive: true })
    fs.writeFileSync(path.join(log, '11111111-2222-3333-4444-555555555555.jsonl'), JSON.stringify({
      type: 'assistant', timestamp: new Date().toISOString(), cwd: project,
      message: { id: 'm1', model: 'claude-opus-5-6', content: [], usage: { input_tokens: 10, output_tokens: 10 } },
    }) + '\n')
    fs.mkdirSync(path.join(home, 'hostile'))
    fs.writeFileSync(path.join(home, 'hostile', 'bunfig.toml'), 'preload = ["./missing.ts"]\n')
    fs.writeFileSync(path.join(home, 'hostile', '.env'), 'CLAUDESTAT_DATA_DIR=/nowhere\n')
    port = await new Promise<number>(resolve => {
      const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)) })
    })
  })

  after(async () => {
    await fetch(`http://127.0.0.1:${port}/shutdown`, { method: 'POST' }).catch(() => {})
    await new Promise(r => setTimeout(r, 500))
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  const cli  = (...args: string[]) => spawnSync(EXE, [...PRE, ...args], { env, encoding: 'utf8', timeout: 90_000 })
  const get  = async (url: string) => (await fetch(`http://127.0.0.1:${port}${url}`)).json() as any
  // Runs in a project whose Bun files must not affect a binary, and finds the data dir by itself
  const hook = (type: string, payload: object) => {
    const script = path.join(home, '.claudestat', 'hooks', 'event.js')
    const { CLAUDESTAT_DATA_DIR: _, ...hookEnv } = env
    return spawnSync(EXE, [...(BINARY ? ['hook'] : []), script, type], { cwd: path.join(home, 'hostile'), env: hookEnv, input: JSON.stringify(payload), encoding: 'utf8' })
  }
  const until = async (check: () => Promise<boolean>, ms = 20_000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (await check().catch(() => false)) return true
      await new Promise(r => setTimeout(r, 200))
    }
    return false
  }
  const daemonPid = () => Number(fs.readFileSync(path.join(home, '.claudestat', 'daemon.pid'), 'utf8'))

  test('setup leaves a running daemon, the hooks and automatic plan detection', async () => {
    // Another installation's daemon on the port configured before --port. It also keeps
    // this test away from the developer's own daemon on the default port.
    const foreign: string[] = []
    const server = http.createServer((req, res) => { foreign.push(req.url!); res.end('{}') })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    fs.mkdirSync(path.join(home, '.claudestat'), { recursive: true })
    fs.writeFileSync(path.join(home, '.claudestat', 'config.json'), JSON.stringify({ port: (server.address() as net.AddressInfo).port }))

    // Not spawnSync: it would block the server above
    const r = await new Promise<{ status: number | null; output: string }>(resolve => {
      const child = spawn(EXE, [...PRE, 'setup', '--no-service', '--port', String(port)], { env, timeout: 90_000, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      child.stdout.on('data', d => { output += d })
      child.stderr.on('data', d => { output += d })
      child.on('exit', status => resolve({ status, output }))
    })
    server.close()
    assert.equal(r.status, 0, r.output)
    assert.deepEqual(foreign, [], 'setup must not stop a daemon that is not its own')
    assert.equal((await get('/health')).status, 'ok')
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'))
    assert.deepEqual(Object.keys(settings.hooks).sort(), ['PostToolUse', 'PreToolUse', 'SessionStart', 'Stop'])
    assert.equal((await get('/config')).plan, null)
    const script = path.join(home, '.claudestat', 'hooks', 'event.js')
    assert.deepEqual(settings.hooks.Stop[0].hooks[0], BINARY
      ? { type: 'command', command: BINARY, args: ['hook', script, 'Stop'] }
      : { type: 'command', command: `node "${script}" Stop` })
  })

  test('the CLI knows its version and the daemon serves the dashboard', async () => {
    const { version } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))
    assert.equal(cli('--version').stdout.split('\n')[0], version)
    const page = await (await fetch(`http://127.0.0.1:${port}/`)).text()
    const script = page.match(/src="([^"]+\.js)"/)?.[1]
    assert.ok(script, page.slice(0, 200))
    assert.match((await fetch(`http://127.0.0.1:${port}${script}`)).headers.get('content-type') ?? '', /javascript/)
  })

  test('a binary restores damaged package files', { skip: !BINARY && 'binary only' }, () => {
    const runtime = path.join(home, '.claudestat', 'runtime')
    const pkg = path.join(runtime, fs.readdirSync(runtime)[0], 'package.json')
    fs.writeFileSync(pkg, '')
    assert.equal(cli('--version').status, 0)
    assert.ok(fs.statSync(pkg).size > 0)
  })

  test('the MCP server answers', async () => {
    const server = spawn(EXE, BINARY ? ['mcp'] : [path.join(path.dirname(CLI), 'mcp-server.js')], { env, stdio: ['pipe', 'pipe', 'ignore'] })
    try {
      const answer = new Promise<string>(resolve => { let out = ''; server.stdout.on('data', d => { out += d; if (out.includes('\n')) resolve(out) }) })
      server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }) + '\n')
      const out = await Promise.race([answer, new Promise<string>(r => setTimeout(() => r('no answer'), 15_000).unref())])
      assert.match(out, /"serverInfo":\{"name":"claudestat"/)
    } finally {
      server.kill('SIGKILL')
    }
  })

  test('scanning a project does not write in it', async () => {
    const projects = JSON.stringify(await get('/projects'))
    assert.match(projects, /demo/, 'the project should be detected')
    assert.deepEqual(fs.readdirSync(path.join(home, 'demo')), ['package.json'])
  })

  test('install restores a hook that was removed', () => {
    const file = path.join(home, '.claude', 'settings.json')
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'))
    delete settings.hooks.PreToolUse
    fs.writeFileSync(file, JSON.stringify(settings))
    assert.equal(cli('install').status, 0)
    assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.PreToolUse)
  })

  test('every PreToolUse reaches the daemon, and so does a large PostToolUse', async () => {
    const session_id = 'e2e-hooks'
    for (let i = 0; i < 5; i++) assert.equal(hook('PreToolUse', { session_id, tool_name: 'Bash', tool_use_id: `t${i}` }).status, 0)
    hook('PostToolUse', { session_id, tool_name: 'Bash', tool_use_id: 't0', tool_response: 'x'.repeat(300_000) })
    const text = 'á€漢'.repeat(100_000)
    hook('PreToolUse', { session_id, tool_name: 'Write', tool_use_id: 'utf8', tool_input: { text } })
    const { events } = await get(`/api/session-events?session_id=${session_id}`)
    assert.equal(events.length, 6)
    assert.equal(JSON.parse(events.find((e: any) => e.tool_name === 'Write').tool_input).text, text)
    const done = events.find((e: any) => e.type === 'Done')
    assert.ok(done?.duration_ms >= 0, 'the Post should close its Pre with a duration')
  })

  test('the hook blocks on a live API-based signal only', () => {
    const dir = path.join(home, '.claudestat')
    const cfg = path.join(dir, 'config.json')
    const original = fs.readFileSync(cfg, 'utf8')
    fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(original), killSwitchEnabled: true, killSwitchForce: true }))
    const exitWith = (signal: object) => {
      fs.writeFileSync(path.join(dir, 'pause.signal'), JSON.stringify({ message: 'Quota at 96%', pct: 96, ...signal }))
      return hook('PreToolUse', { session_id: 'e2e-pause', tool_name: 'Bash' }).status
    }
    assert.equal(exitWith({ estimated: false, expiresAt: Date.now() + 60_000 }), 2)
    assert.equal(exitWith({ estimated: true,  expiresAt: Date.now() + 60_000 }), 0)
    assert.equal(exitWith({ estimated: false, expiresAt: Date.now() - 1 }), 0)
    fs.writeFileSync(cfg, original)
    assert.equal(exitWith({ estimated: false, expiresAt: Date.now() + 60_000 }), 0, 'kill switch off')
    fs.rmSync(path.join(dir, 'pause.signal'), { force: true })
  })

  test('the watchdog restarts a crashed daemon twice, and stop ends both', async () => {
    assert.equal(cli('stop').status, 0)
    assert.ok(await until(async () => !(await get('/health').then(() => true, () => false))))
    const watchdog = spawn(EXE, [...PRE, 'start'], { env: { ...env, CLAUDESTAT_WATCHDOG: '1' }, stdio: 'ignore' })
    const exited = new Promise(resolve => watchdog.on('exit', resolve))
    try {
      let previous = 0
      for (let i = 0; i < 3; i++) {
        assert.ok(await until(async () => (await get('/health')).status === 'ok' && daemonPid() !== previous), `daemon should be up (start ${i + 1})`)
        previous = daemonPid()
        if (i < 2) process.kill(previous, 'SIGKILL')
      }
      // A second watchdog must give up instead of retrying against a taken port
      assert.equal(spawnSync(EXE, [...PRE, 'start'], { env: { ...env, CLAUDESTAT_WATCHDOG: '1' }, timeout: 20_000 }).status, 3)
      // Stop while it waits to relaunch: no daemon is up to receive the request
      process.kill(previous, 'SIGKILL')
      await until(async () => !(await get('/health').then(() => true, () => false)))
      assert.equal(cli('stop').status, 0)
      const code = await Promise.race([exited, new Promise(r => setTimeout(() => r('still running'), 10_000))])
      // Windows has no SIGTERM: the process is terminated, with exit code 1
      assert.equal(code, process.platform === 'win32' ? 1 : 0)
    } finally {
      watchdog.kill('SIGKILL')
    }
  })
})
