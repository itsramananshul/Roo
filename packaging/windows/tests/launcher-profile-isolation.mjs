// Run on Windows with Node.js 22+: node launcher-profile-isolation.mjs <staged Roo.exe>
// This integration test starts two headless browsers from a single staged copy.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

assert.equal(process.platform, 'win32', 'The Roo Windows launcher is required')
assert.ok(process.argv[2], 'Pass the path to the staged Roo.exe')
const launcher = path.resolve(process.argv[2])
assert.equal(path.basename(launcher).toLowerCase(), 'roo.exe')
const root = await mkdtemp(path.join(tmpdir(), 'roo-launcher-isolation-'))
console.log('Disposable test logs under ' + root)

async function reservePorts(count) {
  const servers = Array.from({ length: count }, () => createServer())
  try {
    await Promise.all(servers.map(server => new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })))
    return servers.map(server => server.address().port)
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
  }
}

async function eventually(description, check, timeout = 25000) {
  const deadline = Date.now() + timeout
  do {
    try {
      const result = await check()
      if (result) return result
    } catch {}
    await delay(120)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + description)
}

async function localJson(port, route) {
  const response = await fetch('http://127.0.0.1:' + port + route, {
    signal: AbortSignal.timeout(1500),
  })
  if (!response.ok) throw new Error('HTTP ' + response.status)
  return response.json()
}

const [firstCdp, firstServer, secondCdp, secondServer] = await reservePorts(4)
const first = { dir: path.join(root, 'first'), cdp: firstCdp, server: firstServer }
const second = { dir: path.join(root, 'second'), cdp: secondCdp, server: secondServer }
const log = instance => readFile(path.join(instance.dir, 'logs', 'launcher.log'), 'utf8')
const currentServerPid = text => Number([...text.matchAll(/server started, pid (\d+)/g)].at(-1)?.[1])

async function launch(instance) {
  await mkdir(instance.dir, { recursive: true })
  const profileDir = path.join(instance.dir, 'profile')
  await mkdir(path.join(profileDir, 'Default'), { recursive: true })
  await writeFile(path.join(profileDir, 'Default', 'Preferences'), JSON.stringify({
    roo: { onboarding_completed: true },
    profile: { default_content_setting_values: { notifications: 2 } },
  }))
  instance.child = spawn(launcher, [], {
    windowsHide: true,
    env: {
      ...process.env,
      ROO_DATA_ROOT: instance.dir,
      ROO_PROFILE_DIR: profileDir,
      ROO_SERVER_PORT: String(instance.server),
      ROO_CDP_PORT: String(instance.cdp),
      ROO_NO_DIALOG: '1',
      ROO_EXTRA_BROWSER_ARGS: '--headless=new --no-first-run --no-default-browser-check --disable-notifications --deny-permission-prompts',
    },
    stdio: 'ignore',
  })
  await new Promise((resolve, reject) => {
    instance.child.once('spawn', resolve)
    instance.child.once('error', reject)
  })
  const cdp = await eventually('headless browser CDP', () => localJson(instance.cdp, '/json/version'))
  instance.cdpUrl = cdp.webSocketDebuggerUrl
  await eventually('Roo server health', async () => {
    const result = await localJson(instance.server, '/health')
    return result.status === 'ok' && result.cdpConnected
  })
  instance.serverPid = await eventually('Roo server PID', async () => currentServerPid(await log(instance)))
}

async function close(instance) {
  if (instance.cdpUrl) {
    await new Promise(resolve => {
      const socket = new WebSocket(instance.cdpUrl)
      const timer = setTimeout(() => {
        socket.close()
        resolve()
      }, 3000)
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      socket.addEventListener('open', () => socket.send('{"id":1,"method":"Browser.close"}'), { once: true })
      socket.addEventListener('close', done, { once: true })
      socket.addEventListener('error', done, { once: true })
    })
  }
  if (instance.child && instance.child.exitCode === null && instance.child.signalCode === null) {
    await eventually('test launcher shutdown', () =>
      instance.child.exitCode !== null || instance.child.signalCode !== null, 10000).catch(() => {
      if (instance.child.pid) instance.child.kill()
    })
  }
}

try {
  await launch(first)
  await launch(second)
  // The launcher checks the server periodically. Let it observe even a brief
  // interruption caused by the second profile before checking the first PID.
  await delay(2500)
  const firstLog = await log(first)
  assert.doesNotMatch(firstLog, /server exited \(code /, 'Launching the second profile restarted the first server')
  assert.equal(currentServerPid(firstLog), first.serverPid, 'The first profile should retain its original server')
  assert.notEqual(first.serverPid, second.serverPid, 'Each profile should own a distinct server')
  assert.ok((await localJson(first.server, '/health')).cdpConnected)
  assert.ok((await localJson(second.server, '/health')).cdpConnected)
  console.log('PASS Both profiles kept their original server process')
} finally {
  await close(second)
  await close(first)
}
