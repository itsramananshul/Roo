// Run on macOS with Node.js 22+: node packaging/macos/tests/launcher-lifecycle.mjs [case]
//
// Runs the launch.sh inside build-macos.sh against a stand-in browser and
// server, in a temporary home folder. `open`, `osascript` and the login shell
// are replaced by scripts that only write down the call, so nothing appears on
// screen and no real Roo is touched.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const EXTENSION_ID = 'iabchgbhjfnkjmbmhcncfjmjbdiomica'
const FAKE = String.raw`
import { appendFileSync, existsSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
const [role, , ...args] = process.argv.slice(2)
const note = text => appendFileSync(process.env.FAKE_LOG, role + ' ' + process.pid + ' ' + text + '\n')
const option = name => args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1)
if (role === 'server' && process.env.SERVER_FAILS_UNTIL && !existsSync(process.env.SERVER_FAILS_UNTIL)) {
  note('failed')
  process.exit(1)
}
// Like Chromium, a second browser on the same profile hands over to the first.
if (role === 'browser' && !process.env.RELAUNCHED) {
  const lock = option('--user-data-dir') + '/SingletonLock'
  for (;;) {
    try { symlinkSync('host-' + process.pid, lock); break } catch {}
    try { process.kill(Number(readlinkSync(lock).split('-').pop()), 0) } catch { rmSync(lock, { force: true }); continue }
    note('handed over')
    process.exit(0)
  }
}
const ports = role === 'server' && JSON.parse(readFileSync(args[args.indexOf('--config') + 1], 'utf8')).ports
if (role === 'server') appendFileSync(process.env.FAKE_LOG, 'address ' + process.pid + ' ' + process.env.ROO_MCP_PUBLIC_URL + '\n')
const port = role === 'browser' ? Number(option('--remote-debugging-port') ?? 0) : ports.server
// Like the real server, it ends when the browser does not answer it.
if (role === 'server' && process.env.SERVER_NEEDS_BROWSER) {
  const check = async () => {
    try {
      await fetch('http://127.0.0.1:' + ports.cdp + '/json/version', { signal: AbortSignal.timeout(1000) })
    } catch { note('no browser'); process.exit(1) }
  }
  await check()
  setInterval(check, 500)
}
process.on('SIGTERM', () => {
  note('stopped')
  if (role === 'server' && process.env.SERVER_IGNORES_STOP) return
  setTimeout(() => process.exit(0), role === 'server' ? Number(process.env.SERVER_STOP_MS ?? 300) : 0)
})
if (role === 'server' && process.env.SERVER_SILENT_UNTIL && !existsSync(process.env.SERVER_SILENT_UNTIL)) {
  note('silent')
  setInterval(() => {}, 1000)
} else
createServer((request, response) => {
  if (request.method === 'PUT') note("opened " + request.url)
  response.end(process.env.NO_EXTENSION ? '[{"id":"1"}]' : '[{"id":"1","url":"chrome-extension://${EXTENSION_ID}/"}]')
}).on('error', () => { note('port busy ' + port); process.exit(1) })
  .listen(port, '127.0.0.1', () => note('up ' + port))
if (role === 'browser' && args.includes('--no-startup-window')) note('no window')
if (role === 'browser' && !args.includes('--disable-roo-server')) note('own server')
for (const url of args.filter(arg => role === 'browser' && /^https?:/.test(arg))) note('given ' + url)
`

function launchScript() {
  const build = readFileSync(fileURLToPath(new URL('../build-macos.sh', import.meta.url)), 'utf8')
  const body = build.match(/<<'LAUNCH_SCRIPT'\n([\s\S]*?)\nLAUNCH_SCRIPT\n/)?.[1]
  assert.ok(body, 'build-macos.sh no longer holds launch.sh')
  return body
    .replaceAll('@ROO_USE_COMPONENT@', '1')
    .replaceAll('@ROO_VERSION@', '0.0.0')
    .replaceAll('@ROO_EXTENSION_ID@', EXTENSION_ID)
}

let nextPort = 20000 + Math.floor(Math.random() * 2000) * 10
async function freePorts() {
  // The launcher tries the next ports up, so keep a gap between the cases.
  for (;;) {
    const base = nextPort
    nextPort += 10
    const free = await Promise.all([0, 1, 5].map(offset => new Promise(resolve => {
      const server = createServer()
      server.once('error', () => resolve(false))
      server.listen(base + offset, '127.0.0.1', () => server.close(() => resolve(true)))
    })))
    if (free.every(Boolean)) return { server: base, cdp: base + 5 }
  }
}

class Roo {
  constructor(ports, { firstRun = false, updated = false } = {}) {
    this.ports = ports
    this.root = realpathSync(mkdtempSync(path.join(tmpdir(), 'roo-launcher-')))
    this.resources = path.join(this.root, 'Roo.app/Contents/Resources')
    this.data = path.join(this.root, 'home/Library/Application Support/Roo')
    this.log = path.join(this.root, 'fake.log')
    this.calls = path.join(this.root, 'calls.log')
    this.launchers = []
    const browser = path.join(this.resources, 'Browser.app/Contents')
    const stubs = path.join(this.root, 'stubs')
    for (const folder of [
      stubs, this.data, path.join(browser, 'MacOS'),
      path.join(browser, 'Frameworks/Roo.framework/Versions/1.0'),
      path.join(this.resources, 'server/resources/bin'),
    ]) mkdirSync(folder, { recursive: true })
    writeFileSync(this.log, '')
    writeFileSync(this.calls, '')
    if (!firstRun) writeFileSync(path.join(this.data, 'setup-shown'), '')
    if (updated) {
      // What 0.0.196 to 0.0.199 left in the profile.
      const state = path.join(this.data, 'profile/.roo-launcher')
      mkdirSync(state, { recursive: true })
      writeFileSync(path.join(state, 'launcher.lock'), '')
      writeFileSync(path.join(state, 'server.pid'), '1 2 3\n')
    }
    writeFileSync(path.join(browser, 'Info.plist'),
      '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Roo</string></dict></plist>')
    writeFileSync(path.join(this.root, 'fake.mjs'), FAKE)
    for (const [role, file] of [
      ['browser', path.join(browser, 'MacOS/Roo')],
      ['server', path.join(this.resources, 'server/resources/bin/roo-server')],
    ]) this.script(file, `exec "${process.execPath}" "${this.root}/fake.mjs" ${role} "${file}" "$@"`)
    let script = launchScript()
    for (const [tool, name] of [['/usr/bin/open', 'open'], ['/usr/bin/osascript', 'osascript'], ['/bin/zsh -lc', 'zsh']]) {
      assert.ok(script.includes(tool), `launch.sh no longer uses ${tool}`)
      const stub = path.join(stubs, name)
      this.script(stub, `echo "${name} $*" >> "${this.calls}"\n[ ${name} != zsh ]`)
      script = script.replaceAll(tool, stub)
    }
    this.script(path.join(this.resources, 'launch.sh'), script.replace(/^#!.*\n/, ''))
  }

  script(file, body) {
    writeFileSync(file, `#!/bin/bash\n${body}\n`)
    chmodSync(file, 0o755)
  }

  open(env = {}) {
    const child = spawn(path.join(this.resources, 'launch.sh'), [], {
      detached: true,
      stdio: 'ignore',
      env: {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: path.join(this.root, 'home'),
        FAKE_LOG: this.log,
        ROO_SERVER_PORT: String(this.ports.server),
        ROO_CDP_PORT: String(this.ports.cdp),
        ...env,
      },
    })
    this.launchers.push(child)
    return child
  }

  // Puts the real browser launcher in front of the stand-in browser and starts
  // it the way an installed web app does.
  openWebApp() {
    const folder = path.join(this.resources, 'Browser.app/Contents/MacOS')
    const open = path.join(this.root, 'stubs/open-roo')
    if (!existsSync(open)) {
      this.script(open, `echo "open-roo $*" >> "${this.calls}"
[ "$1" = --env ] || exit 1
/usr/bin/env "$2" "$3/Contents/Resources/launch.sh" >/dev/null 2>&1 &`)
      renameSync(path.join(folder, 'Roo'), path.join(folder, 'Roo Browser'))
      execFileSync('/usr/bin/cc', ['-Wall', '-Werror', '-fobjc-arc', '-framework', 'AppKit',
        '-DREAL_EXECUTABLE="Roo Browser"', `-DOPEN_TOOL="${open}"`, '-o', path.join(folder, 'Roo'),
        fileURLToPath(new URL('../tools/browser-launcher.m', import.meta.url))])
    }
    const child = spawn(path.join(folder, 'Roo'), [`--user-data-dir=${this.data}/profile`, '--no-startup-window'], {
      detached: true,
      stdio: 'ignore',
      env: {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: path.join(this.root, 'home'),
        FAKE_LOG: this.log,
        ROO_SERVER_PORT: String(this.ports.server),
        ROO_CDP_PORT: String(this.ports.cdp),
        ROO_LAUNCHER_SKIP_EVENTS: '1',
      },
    })
    this.launchers.push(child)
    return child
  }

  events(role) {
    return readFileSync(this.log, 'utf8').split('\n').filter(line => line.startsWith(role + ' '))
      .map(line => { const [, pid, ...text] = line.split(' '); return { pid: Number(pid), text: text.join(' ') } })
  }

  alive(role) {
    return [...new Set(this.events(role).map(event => event.pid))].filter(isAlive)
  }

  launcherLog() {
    return readFileSync(path.join(this.data, 'logs/launcher.log'), 'utf8')
  }

  dialogs() {
    return readFileSync(this.calls, 'utf8').split('\n').filter(line => line.startsWith('osascript'))
  }

  async healthy(port = this.ports.server) {
    try {
      return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) })).ok
    } catch { return false }
  }

  started() {
    return until('Roo to start', () => this.healthy())
  }

  busyPorts() {
    return this.events('server').filter(event => event.text.startsWith('port busy'))
  }

  servedPorts() {
    return this.events('server').filter(event => event.text.startsWith('up ')).map(event => Number(event.text.slice(3)))
  }

  async quitBrowser(pid = this.alive('browser')[0]) {
    process.kill(pid, 'SIGTERM')
    await until('the browser to quit', () => !isAlive(pid))
  }

  clean() {
    for (const child of this.launchers) if (isAlive(child.pid)) { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
    for (const pid of [...this.alive('browser'), ...this.alive('server')]) { try { process.kill(pid, 'SIGKILL') } catch {} }
    rmSync(this.root, { recursive: true, force: true })
  }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

async function until(what, check, timeout = 10000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await check()) return
    await delay(50)
  }
  throw new Error('Timed out waiting for ' + what)
}

async function quitAndReopen(roo) {
  const first = roo.open()
  await roo.started()
  await delay(2500)
  await roo.quitBrowser()
  roo.open()
  await until('the second browser', () => roo.alive('browser').length === 1)
  await until('the first launcher to finish', () => !isAlive(first.pid))
  await roo.started()
  await delay(6000)
  assert.deepEqual(roo.busyPorts(), [], 'a second server was started')
  assert.deepEqual(roo.dialogs(), [])
  assert.equal(roo.alive('server').length, 1)
  assert.deepEqual(roo.servedPorts(), [roo.ports.server, roo.ports.server])
}

const cases = {
  'quit and reopen at once keeps one server and shows no error': quitAndReopen,
  'quit and reopen at once works in a profile updated from 0.0.199': quitAndReopen,
  async 'quitting while the setup page is pending stops the server'(roo) {
    const launcher = roo.open({ NO_EXTENSION: '1' })
    await roo.started()
    await delay(500)
    await roo.quitBrowser()
    await until('the server to stop', () => roo.alive('server').length === 0, 5000)
    await until('the launcher to finish', () => !isAlive(launcher.pid), 3000)
  },
  async 'stopping the launcher while the setup page is pending stops the server'(roo) {
    const launcher = roo.open({ NO_EXTENSION: '1' })
    await roo.started()
    await delay(500)
    process.kill(launcher.pid, 'SIGTERM')
    await until('the server to stop', () => roo.alive('server').length === 0, 5000)
  },
  async 'a relaunched browser keeps its server'(roo) {
    roo.open()
    await roo.started()
    await delay(2500)
    const [server] = roo.alive('server')
    const [browser] = roo.alive('browser')
    // chrome://restart: the new browser is not a child of the launcher.
    const again = spawn(path.join(roo.resources, 'Browser.app/Contents/MacOS/Roo'), [
      `--user-data-dir=${roo.data}/profile`, `--remote-debugging-port=${roo.ports.cdp + 1}`,
    ], { stdio: 'ignore', detached: true, env: { PATH: '/usr/bin:/bin', FAKE_LOG: roo.log, RELAUNCHED: '1' } })
    roo.launchers.push(again)
    await until('the relaunched browser', () => roo.alive('browser').length === 2)
    process.kill(browser, 'SIGTERM')
    await delay(5000)
    assert.deepEqual(roo.alive('server'), [server])
  },
  async 'the server learns the address of the port Roo moved to'(roo) {
    const other = createServer().listen(roo.ports.server, '127.0.0.1')
    try {
      roo.open()
      await until('Roo to start', () => roo.healthy(roo.ports.server + 1))
      assert.deepEqual(roo.events('address').map(event => event.text), [`http://127.0.0.1:${roo.ports.server + 1}/mcp`])
    } finally { other.close() }
  },
  async 'opening Roo again while it runs only focuses it'(roo) {
    roo.open()
    await roo.started()
    const second = roo.open()
    await until('the second launcher to finish', () => !isAlive(second.pid))
    assert.match(readFileSync(roo.calls, 'utf8'), /^open .*Browser\.app$/m)
    await delay(2500)
    assert.equal(roo.alive('server').length, 1)
    assert.equal(roo.events('server').length, 1)
  },
  async 'a web app opened while Roo is closed starts Roo with its server'(roo) {
    mkdirSync(path.join(roo.data, 'profile'))
    const webApp = roo.openWebApp()
    await until('the browser', () => roo.alive('browser').length > 0)
    // A web app gives up when what it started ends before the browser is up.
    assert.ok(isAlive(webApp.pid), 'the launcher ended before the browser was up')
    await roo.started()
    await until('the launcher to finish', () => !isAlive(webApp.pid))
    assert.equal(webApp.exitCode, 0)
    const browser = roo.events('browser').map(event => event.text)
    assert.ok(browser.includes('no window'))
    assert.ok(!browser.includes('own server'))
    // A second web app finds the running browser.
    const second = roo.openWebApp()
    await until('the second launcher to finish', () => !isAlive(second.pid))
    assert.equal(readFileSync(roo.calls, 'utf8').split('\n').filter(line => line.startsWith('open-roo')).length, 1)
    assert.equal(roo.alive('browser').length, 1)
    assert.equal(roo.alive('server').length, 1)
    // The next normal start opens a window again.
    await roo.quitBrowser()
    await until('the server to stop', () => roo.alive('server').length === 0)
    roo.open()
    await until('the second server', () => roo.servedPorts().length === 2)
    assert.equal(roo.events('browser').filter(event => event.text === 'no window').length, 1)
  },
  async 'reopening Roo twice while it closes starts it once'(roo) {
    const first = roo.open({ SERVER_STOP_MS: '1500' })
    await roo.started()
    await delay(2500)
    await roo.quitBrowser()
    roo.open()
    await delay(100)
    roo.open()
    await until('the first launcher to finish', () => !isAlive(first.pid))
    await roo.started()
    await delay(4000)
    assert.deepEqual(roo.dialogs(), [])
    assert.equal(roo.alive('browser').length, 1)
    assert.deepEqual(roo.servedPorts(), [roo.ports.server, roo.ports.server])
    assert.equal(roo.launchers.filter(({ pid }) => isAlive(pid)).length, 1)
  },
  async 'a link clicked while Roo starts is opened once'(roo) {
    roo.open()
    await delay(100)
    writeFileSync(path.join(roo.data, '.pending-urls'), 'https://example.com/\n')
    roo.open()
    await roo.started()
    await delay(6000)
    const given = roo.events('browser').filter(event => event.text === 'given https://example.com/')
    const handed = readFileSync(roo.calls, 'utf8').split('\n').filter(line => /^open .* https:\/\/example\.com\/$/.test(line))
    assert.equal(given.length + handed.length, 1)
    assert.equal(roo.alive('browser').length, 1)
  },
  async 'a server left behind does not move Roo to another port'(roo) {
    const first = roo.open({ SERVER_STOP_MS: '1500' })
    await roo.started()
    process.kill(first.pid, 'SIGKILL')
    await roo.quitBrowser()
    assert.equal(roo.alive('server').length, 1)
    roo.open()
    await until('the second server', () => roo.servedPorts().length === 2)
    assert.deepEqual(roo.servedPorts(), [roo.ports.server, roo.ports.server])
  },
  async 'a stuck server left behind is stopped'(roo) {
    const first = roo.open({ SERVER_IGNORES_STOP: '1' })
    await roo.started()
    process.kill(first.pid, 'SIGKILL')
    await roo.quitBrowser()
    const [left] = roo.alive('server')
    roo.open()
    await until('the second server', () => roo.servedPorts().length === 2, 15000)
    assert.ok(!isAlive(left))
    assert.deepEqual(roo.servedPorts(), [roo.ports.server, roo.ports.server])
  },
  async 'two profiles keep their own servers'(roo) {
    // The default profile's path is the start of this one.
    const other = { ROO_PROFILE_DIR: path.join(roo.data, 'profile2') }
    roo.open(other)
    await roo.started()
    await delay(2500)
    const [firstBrowser] = roo.alive('browser')
    const [firstServer] = roo.alive('server')
    const second = roo.open()
    await until('the second server', () => roo.servedPorts().length === 2)
    await delay(2500)
    const secondServer = roo.alive('server').find(pid => pid !== firstServer)
    assert.equal(roo.alive('browser').length, 2)
    assert.ok(isAlive(firstServer), 'the second profile stopped the server of the first')
    assert.deepEqual(roo.servedPorts(), [roo.ports.server, roo.ports.server + 1])
    // A restarted server comes back on its own profile's port.
    process.kill(firstServer, 'SIGKILL')
    await until('the first server again', () => roo.servedPorts().length === 3)
    assert.equal(roo.servedPorts().at(-1), roo.ports.server)
    // Quitting one profile stops its own server only.
    await roo.quitBrowser(roo.alive('browser').find(pid => pid !== firstBrowser))
    await until('the second launcher to finish', () => !isAlive(second.pid))
    assert.ok(!isAlive(secondServer))
    assert.equal(roo.alive('server').length, 1)
    assert.deepEqual(roo.dialogs(), [])
  },
  async 'quit during start and reopen shows no error'(roo) {
    roo.open({ SERVER_FAILS_UNTIL: '/nonexistent' })
    await until('the first server start', () => roo.events('server').length > 0)
    await roo.quitBrowser()
    roo.open()
    await roo.started()
    assert.deepEqual(roo.dialogs(), [])
    assert.equal(roo.alive('server').length, 1)
  },
  async 'a server that fails once at start is started again'(roo) {
    const ready = path.join(roo.root, 'ready')
    roo.open({ SERVER_FAILS_UNTIL: ready })
    await until('the failed start', () => roo.events('server').length > 0)
    writeFileSync(ready, '')
    await roo.started()
    assert.equal(roo.alive('browser').length, 1)
    assert.deepEqual(roo.dialogs(), [])
  },
  async 'the setup page opens after a start that failed once'(roo) {
    const ready = path.join(roo.root, 'ready')
    roo.open({ SERVER_FAILS_UNTIL: ready })
    await until('the failed start', () => roo.events('server').length > 0)
    writeFileSync(ready, '')
    await until('the setup page', () => roo.events('browser').some(event => event.text.includes('/onboarding/')))
  },
  async 'a server that never starts is reported once'(roo) {
    const launcher = roo.open({ SERVER_FAILS_UNTIL: '/nonexistent' })
    await until('the error', () => roo.dialogs().length > 0, 40000)
    await delay(3000)
    assert.equal(roo.dialogs().length, 1)
    assert.ok(isAlive(launcher.pid))
    await roo.quitBrowser()
    await until('the launcher to finish', () => !isAlive(launcher.pid))
  },
  async 'a server that runs but never answers is reported and started again'(roo) {
    const ready = path.join(roo.root, 'ready')
    roo.open({ SERVER_SILENT_UNTIL: ready })
    await until('the error', () => roo.dialogs().length > 0, 60000)
    writeFileSync(ready, '')
    await roo.started()
    assert.equal(roo.alive('server').length, 1)
    assert.equal(roo.dialogs().length, 1)
  },
  async 'a stuck server that ignores being stopped is reported and replaced'(roo) {
    const ready = path.join(roo.root, 'ready')
    roo.open({ SERVER_SILENT_UNTIL: ready, SERVER_IGNORES_STOP: '1' })
    await until('the error', () => roo.dialogs().length > 0, 70000)
    writeFileSync(ready, '')
    await roo.started()
    assert.equal(roo.alive('server').length, 1)
    assert.equal(roo.dialogs().length, 1)
  },
  async 'a server that gets stuck when started again is reported'(roo) {
    const ready = path.join(roo.root, 'ready')
    writeFileSync(ready, '')
    roo.open({ SERVER_SILENT_UNTIL: ready })
    await roo.started()
    rmSync(ready)
    await delay(1000)
    process.kill(roo.alive('server')[0], 'SIGKILL')
    await until('the error', () => roo.dialogs().length > 0, 60000)
  },
  async 'a browser that stops answering for a while gets its server back'(roo) {
    const ready = path.join(roo.root, 'ready')
    writeFileSync(ready, '')
    roo.open({ SERVER_NEEDS_BROWSER: '1', SERVER_FAILS_UNTIL: ready })
    await roo.started()
    const [browser] = roo.alive('browser')
    // What macOS does to it when memory runs out.
    process.kill(browser, 'SIGSTOP')
    await until('the server to end', () => roo.alive('server').length === 0)
    // Long enough for the five restarts and the error.
    await delay(35000)
    assert.deepEqual(roo.dialogs(), [])
    assert.equal(roo.events('server').filter(event => event.text === 'no browser').length, 1, 'the server was started for nothing')
    process.kill(browser, 'SIGCONT')
    await roo.started()
    assert.doesNotMatch(roo.launcherLog(), /attempt/)
    // A server that is broken itself still gets five tries and one error.
    rmSync(ready)
    process.kill(roo.alive('server')[0], 'SIGKILL')
    await until('the error', () => roo.dialogs().length > 0, 40000)
    await delay(3000)
    assert.equal(roo.events('server').filter(event => event.text === 'failed').length, 5)
    assert.equal(roo.dialogs().length, 1)
  },
  async 'a browser that stops answering while the server starts is waited for'(roo) {
    roo.open({ SERVER_SILENT_UNTIL: '/nonexistent' })
    await until('the silent server', () => roo.events('server').length > 0)
    const [browser] = roo.alive('browser')
    process.kill(browser, 'SIGSTOP')
    await delay(40000)
    assert.deepEqual(roo.dialogs(), [])
    process.kill(browser, 'SIGCONT')
    // Now it is the server that does not answer.
    await until('the error', () => roo.dialogs().length > 0, 60000)
  },
  async 'a browser that ends without answering again ends the launcher'(roo) {
    const launcher = roo.open({ SERVER_NEEDS_BROWSER: '1' })
    await roo.started()
    const [browser] = roo.alive('browser')
    process.kill(browser, 'SIGSTOP')
    await until('the server to end', () => roo.alive('server').length === 0)
    await delay(5000)
    process.kill(browser, 'SIGKILL')
    await until('the launcher to finish', () => !isAlive(launcher.pid))
    assert.equal(roo.events('server').filter(event => event.text.startsWith('up ')).length, 1)
    assert.deepEqual(roo.dialogs(), [])
  },
  async 'quitting while the server is stuck ends both, and Roo opens again'(roo) {
    const launcher = roo.open({ SERVER_SILENT_UNTIL: '/nonexistent', SERVER_IGNORES_STOP: '1' })
    await until('the silent server', () => roo.events('server').length > 0)
    const [stuck] = roo.alive('server')
    await roo.quitBrowser()
    roo.open()
    await until('the first launcher to finish', () => !isAlive(launcher.pid))
    assert.ok(!isAlive(stuck))
    await roo.started()
    assert.deepEqual(roo.dialogs(), [])
  },
}
// From before the first launch has started its browser until after its server is up.
for (const gap of [0, 30, 80, 150, 250, 350, 500, 800]) {
  cases[`opening Roo twice, ${gap} ms apart, starts it once`] = async roo => {
    roo.open({ SERVER_STOP_MS: '1500' })
    await delay(gap)
    roo.open({ SERVER_STOP_MS: '1500' })
    await roo.started()
    await delay(4000)
    assert.deepEqual(roo.dialogs(), [])
    assert.equal(roo.alive('browser').length, 1)
    assert.equal(roo.alive('server').length, 1)
    assert.equal(roo.launchers.filter(({ pid }) => isAlive(pid)).length, 1)
    assert.deepEqual(roo.servedPorts(), [roo.ports.server])
  }
}

assert.equal(process.platform, 'darwin')
const chosen = Object.entries(cases).filter(([name]) => name.includes(process.argv[2] ?? ''))
let failed = 0
await Promise.all(chosen.map(async ([name, run]) => {
  const roo = new Roo(await freePorts(), {
    firstRun: name.includes('setup page'),
    updated: name.includes('updated from'),
  })
  try {
    await run(roo)
    console.log('ok   ' + name)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error.message.split('\n')[0]}`)
    if (process.env.VERBOSE) console.log(readFileSync(roo.log, 'utf8') + readFileSync(roo.calls, 'utf8'))
  } finally {
    roo.clean()
  }
}))
console.log(`${chosen.length - failed} of ${chosen.length} passed`)
process.exitCode = failed ? 1 : 0
