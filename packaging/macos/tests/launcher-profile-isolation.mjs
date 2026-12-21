// Run on macOS with Node.js 22+: node launcher-profile-isolation.mjs <staged Roo.app>
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

assert.equal(process.platform, 'darwin')
assert.ok(process.argv[2], 'Pass the path to a staged Roo.app')
const resources = path.resolve(process.argv[2], 'Contents', 'Resources')
const launcher = path.join(resources, 'launch.sh')
const processHelper = path.join(resources, 'roo-server-process')
await stat(processHelper)
const root = await mkdtemp(path.join(tmpdir(), 'roo-mac-launcher-'))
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

async function eventually(description, check, timeout = 30000) {
  const deadline = Date.now() + timeout
  do {
    try {
      const value = await check()
      if (value) return value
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

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

function readyHealth(instance) {
  return eventually('Roo server health on ' + instance.server, async () => {
    const result = await localJson(instance.server, '/health')
    return result.status === 'ok' && result.cdpConnected
  })
}

const dataRoot = path.join(root, 'shared app state')
const serverIdentity = instance => readFile(
  path.join(instance.dir, '.roo-launcher', 'server.pid'), 'utf8',
)

async function launch(instance) {
  instance.child = spawn('/bin/bash', [launcher], {
    env: {
      ...process.env,
      ROO_DATA_ROOT: dataRoot,
      ROO_PROFILE_DIR: instance.dir,
      ROO_SERVER_PORT: String(instance.server),
      ROO_CDP_PORT: String(instance.cdp),
      ROO_LAUNCHER_HEADLESS: '1',
    },
    stdio: 'ignore',
  })
  await new Promise((resolve, reject) => {
    instance.child.once('spawn', resolve)
    instance.child.once('error', reject)
  })
  const cdp = await eventually('headless browser CDP on ' + instance.cdp,
    () => localJson(instance.cdp, '/json/version'))
  instance.cdpUrl = cdp.webSocketDebuggerUrl
  await readyHealth(instance)
  instance.identity = await serverIdentity(instance)
  instance.pid = Number(instance.identity.trim().split(/\s+/)[0])
  assert.ok(instance.pid > 1)
}

async function closeBrowser(instance) {
  if (!instance.cdpUrl) return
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
  instance.cdpUrl = undefined
  await eventually('test browser shutdown', async () => {
    try {
      await localJson(instance.cdp, '/json/version')
      return false
    } catch {
      return true
    }
  })
}

const exited = child => child.exitCode !== null || child.signalCode !== null
async function close(instance) {
  await closeBrowser(instance).catch(() => {})
  const child = instance.child
  if (child && !exited(child)) {
    await eventually('test launcher shutdown', () => exited(child), 8000).catch(() => child.kill())
  }
}

const [firstCdp, firstServer, secondCdp, secondServer, recoveryCdp, recoveryServer] =
  await reservePorts(6)
const first = { dir: path.join(dataRoot, 'profile'), cdp: firstCdp, server: firstServer }
const second = { dir: path.join(root, 'profile "[second]"'), cdp: secondCdp, server: secondServer }
const recovery = { dir: first.dir, cdp: recoveryCdp, server: recoveryServer }

try {
  await launch(first)
  const probe = path.join(root, 'probe-lock.sh')
  await writeFile(probe, 'printf "%s\\n" "$1"\n')
  assert.equal(execFileSync(processHelper, [
    'lock', path.join(first.dir, '.roo-launcher', 'launcher.lock'), probe,
  ], { encoding: 'utf8' }).trim(), '--profile-busy')
  await launch(second)
  await delay(2500)
  assert.equal(await serverIdentity(first), first.identity)
  assert.notEqual(first.pid, second.pid)
  assert.ok(processAlive(first.pid))
  assert.ok(await readyHealth(first))
  assert.ok(await readyHealth(second))

  const config = async file => JSON.parse(await readFile(file, 'utf8'))
  const defaultConfig = await config(path.join(dataRoot, 'server.config.json'))
  const secondConfig = await config(path.join(second.dir, '.roo-launcher', 'server.config.json'))
  assert.equal(defaultConfig.ports.cdp, first.cdp)
  assert.equal(secondConfig.ports.cdp, second.cdp)
  assert.notEqual(defaultConfig.directories.execution, secondConfig.directories.execution)
  console.log('PASS both profiles kept their original server and configuration')

  // Simulate this test launcher's crash. Its server must survive until the
  // same profile relaunches, while the other profile stays running.
  first.child.kill('SIGKILL')
  await eventually('test launcher crash', () => exited(first.child))
  await closeBrowser(first)
  assert.ok(processAlive(first.pid), 'The test server should be orphaned')
  await launch(recovery)
  await eventually('the recorded orphan to exit', () => !processAlive(first.pid))
  assert.notEqual(recovery.pid, first.pid)
  assert.equal(await serverIdentity(second), second.identity)
  assert.ok(await readyHealth(second))
  assert.ok(await readyHealth(recovery))

  await close(recovery)
  await eventually('recovered profile server shutdown', () => !processAlive(recovery.pid))
  assert.ok(await readyHealth(second))
  console.log('PASS recovery and shutdown affected only the same profile')
} finally {
  await close(recovery)
  await close(second)
  await close(first)
  if (first.child?.signalCode === 'SIGKILL' && first.pid && processAlive(first.pid)) {
    // The first PID came from this test's own launcher and may still be its orphan.
    const identity = spawn(processHelper, [
      'stop', path.join(first.dir, '.roo-launcher', 'server.pid'),
      path.join(resources, 'server', 'resources', 'bin', 'roo-server'), '1',
    ])
    await new Promise(resolve => {
      identity.once('exit', resolve)
      identity.once('error', resolve)
    })
  }
}
