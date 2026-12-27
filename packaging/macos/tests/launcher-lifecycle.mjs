// Run on macOS with Node.js 22+: node packaging/macos/tests/launcher-lifecycle.mjs [case]
//
// Runs the launch.sh inside build-macos.sh against a stand-in browser and
// server, in a temporary home folder. `open`, `osascript` and the login shell
// are replaced by scripts that only write down the call, so nothing appears on
// screen and no real Roo is touched.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
if (role === 'browser') note('args ' + JSON.stringify(args))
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
const listen = () => createServer((request, response) => {
  if (request.method === 'PUT') note("opened " + request.url)
  // The update helper has the server quit the browser, over the browser's port.
  if (request.url === '/updates/quit') {
    if (request.headers['x-roo-quit-secret'] !== 'right') response.statusCode = 403
    else fetch('http://127.0.0.1:' + ports.cdp + '/quit').catch(() => {})
  }
  if (role === 'browser' && request.url === '/quit') { note('quit'); setTimeout(() => process.exit(0), 100) }
  response.end(process.env.NO_EXTENSION ? '[{"id":"1"}]' : '[{"id":"1","url":"chrome-extension://${EXTENSION_ID}/"}]')
}).on('error', () => { note('port busy ' + port); process.exit(1) })
  .listen(port, '127.0.0.1', () => note('up ' + port))
if (role === 'server' && process.env.SERVER_SILENT_UNTIL && !existsSync(process.env.SERVER_SILENT_UNTIL)) {
  note('silent')
  setInterval(() => {}, 1000)
} else if (role === 'browser' && process.env.BROWSER_PORT_DELAY_MS) {
  note('delayed')
  setTimeout(listen, Number(process.env.BROWSER_PORT_DELAY_MS))
} else listen()
if (role === 'browser' && args.includes('--no-startup-window')) note('no window')
if (role === 'browser' && !args.includes('--disable-roo-server')) note('own server')
for (const url of args.filter(arg => role === 'browser' && /^https?:/.test(arg))) note('given ' + url)
`

const released = name => readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8')

/** The updater's real script, which the server holds as a template string. */
function updateHelper() {
  const source = readFileSync(fileURLToPath(new URL(
    '../../../packages/roo-agent/apps/server/src/lib/updates/macos-install-helper.ts', import.meta.url)), 'utf8')
  const body = source.match(/MACOS_INSTALL_HELPER_SCRIPT = (`[\s\S]*`)\n/)?.[1]
  assert.ok(body, 'macos-install-helper.ts no longer holds the update helper')
  return new Function(`return ${body}`)()
}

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
  constructor(ports, { firstRun = false, updated = false, accents = false } = {}) {
    this.ports = ports
    this.root = realpathSync(mkdtempSync(path.join(tmpdir(), 'roo-launcher-')))
    this.resources = path.join(this.root, 'Roo.app/Contents/Resources')
    this.home = path.join(this.root, accents ? 'J\u00f6rg Mu\u00f1oz' : 'home')
    this.data = path.join(this.home, 'Library/Application Support/Roo')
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
    mkdirSync(path.join(this.root, 'Roo.app/Contents/MacOS'))
    writeFileSync(path.join(this.root, 'Roo.app/Contents/Info.plist'),
      '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.roo.app</string></dict></plist>')
    writeFileSync(path.join(this.root, 'fake.mjs'), FAKE)
    for (const [role, file] of [
      ['browser', path.join(browser, 'MacOS/Roo')],
      ['server', path.join(this.resources, 'server/resources/bin/roo-server')],
    ]) this.script(file, `exec -a "${file}" "${process.execPath}" "${this.root}/fake.mjs" ${role} "${file}" "$@"`)
    this.writeLauncher(launchScript())
  }

  /** Writes launch.sh with stand-ins for everything that shows on screen. */
  writeLauncher(script, app = path.join(this.root, 'Roo.app')) {
    const stubs = path.join(this.root, 'stubs')
    for (const [tool, name] of [['/usr/bin/open', 'open'], ['/usr/bin/osascript', 'osascript'], ['/bin/zsh -lc', 'zsh']]) {
      assert.ok(script.includes(tool), `launch.sh no longer uses ${tool}`)
      const stub = path.join(stubs, name)
      this.script(stub, `echo "${name} $*" >> "${this.calls}"\n[ ${name} != zsh ]`)
      script = script.replaceAll(tool, stub)
    }
    this.script(path.join(app, 'Contents/Resources/launch.sh'), script.replace(/^#!.*\n/, ''))
  }

  script(file, body) {
    writeFileSync(file, `#!/bin/bash\n${body}\n`)
    chmodSync(file, 0o755)
  }

  environment() {
    return {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: this.home,
      FAKE_LOG: this.log,
      ROO_SERVER_PORT: String(this.ports.server),
      ROO_CDP_PORT: String(this.ports.cdp),
    }
  }

  open(env = {}) {
    const child = spawn(path.join(this.resources, 'launch.sh'), [], {
      detached: true,
      stdio: 'ignore',
      env: { ...this.environment(), ...env },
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

  /** The arguments of every browser started so far. */
  starts() {
    return this.events('browser').filter(event => event.text.startsWith('args '))
      .map(event => JSON.parse(event.text.slice(5)))
  }

  /** Whether each browser started so far was told to bring the tabs back. */
  restores() {
    return this.starts().map(args => args.includes('--roo-restore-tabs-once'))
  }

  async quitAndWait() {
    await this.quitBrowser()
    await until('the launcher to finish', () => this.launchers.every(child => !isAlive(child.pid)))
  }

  get marker() { return path.join(this.data, 'profile/restore-tabs-once') }

  /** What the updater leaves behind once Roo has stopped. */
  leaveMarker() {
    mkdirSync(path.dirname(this.marker), { recursive: true })
    writeFileSync(this.marker, '')
  }

  /** Something that looks like the running update helper; ends after `seconds`. */
  startHelper(seconds) {
    const helper = path.join(this.data, 'updates/roo-install-helper.sh')
    mkdirSync(path.dirname(helper), { recursive: true })
    this.script(helper, `/bin/sleep ${seconds}\n:`)
    const child = spawn('/bin/bash', [helper], { stdio: 'ignore', detached: true })
    this.launchers.push(child)
    return child
  }

  /** The updater's word that Roo may be started while it still runs. */
  allowOpen() { writeFileSync(path.join(this.data, 'updates/open-allowed'), '') }

  /** The result file of the updater in 0.0.200, which leaves no marker. */
  leaveResult(result, age = 0) {
    const file = path.join(this.data, 'updates/last-install.json')
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `{"result":"${result}","reason":"installed","at":"2026-12-26T00:00:00Z","target":"/x"}\n`)
    const time = Date.now() / 1000 - age
    utimesSync(file, time, time)
  }

  /** Updates Roo.app to a copy of itself with today's launcher, by a real update helper. */
  update(helper, env = {}) {
    const release = path.join(this.root, 'release/Roo.app')
    cpSync(path.join(this.root, 'Roo.app'), release, { recursive: true })
    this.writeLauncher(launchScript(), release)
    const updates = path.join(this.data, 'updates')
    mkdirSync(updates, { recursive: true })
    writeFileSync(path.join(updates, 'Roo.dmg'), '')
    writeFileSync(path.join(updates, 'quit-headers'), 'X-Roo-Quit-Secret: right\n')
    for (const [tool, body] of [
      // Only this case's processes: a real Roo on this Mac is never seen.
      ['/bin/ps ', `/bin/ps "$@" | /usr/bin/grep -F "${this.root}/"`],
      ['/usr/bin/open ', `echo "opened $1" >> "${this.calls}"\n"$1/Contents/Resources/launch.sh" >/dev/null 2>&1 &`],
      ['/usr/bin/hdiutil ', `[ "$1" != attach ] || /bin/cp -Rc "${release}" "\${!#}/"`],
      ['/usr/bin/codesign ', ':'],
      ['/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ':'],
    ]) {
      assert.ok(helper.includes(tool), `the update helper no longer uses ${tool}`)
      const stub = path.join(this.root, 'stubs', 'helper-' + path.basename(tool.trim()))
      this.script(stub, body)
      helper = helper.replaceAll(tool, `"${stub}"${tool.endsWith(' ') ? ' ' : ''}`)
    }
    const file = path.join(updates, 'roo-install-helper.sh')
    writeFileSync(file, helper)
    const child = spawn('/bin/bash', [file], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...this.environment(),
        ROO_UPDATE_DMG: path.join(updates, 'Roo.dmg'),
        ROO_UPDATE_TARGET: path.join(this.root, 'Roo.app'),
        ROO_UPDATE_LOG: path.join(this.root, 'helper.log'),
        ROO_UPDATE_RESULT: path.join(updates, 'last-install.json'),
        ...env,
      },
    })
    this.launchers.push(child)
    return child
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
    spawnSync('/usr/bin/chflags', ['-R', 'nouchg', this.data])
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

async function expectUpdated(roo, old) {
  assert.ok(!isAlive(old.pid), 'the old launcher still runs')
  await roo.started()
  await delay(4000)
  assert.match(readFileSync(path.join(roo.data, 'updates/last-install.json'), 'utf8'), /"result":"ok"/)
  assert.deepEqual(roo.dialogs(), [])
  assert.deepEqual(roo.restores(), [false, true])
  assert.equal(roo.alive('browser').length, 1)
  assert.equal(roo.alive('server').length, 1)
  assert.deepEqual(roo.busyPorts(), [])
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
    // Only then is the port taken: a busy test process can get there late.
    await new Promise((resolve, reject) => other.once('listening', resolve).once('error', reject))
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
  async 'a browser that needs more than a minute to start still gets its server'(roo) {
    const launcher = roo.open({ BROWSER_PORT_DELAY_MS: '75000' })
    await delay(62000)
    assert.deepEqual(roo.dialogs(), [])
    assert.ok(isAlive(launcher.pid), 'the launcher ended before the browser was up')
    assert.equal(roo.alive('server').length, 0)
    await until('the server after the slow browser', () => roo.healthy(), 30000)
    assert.deepEqual(roo.dialogs(), [])
    assert.equal(roo.alive('browser').length, 1)
    await roo.quitBrowser()
    await until('the launcher to finish', () => !isAlive(launcher.pid))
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
  async 'after an update the tabs come back once'(roo) {
    roo.leaveMarker()
    roo.open()
    await roo.started()
    assert.equal(existsSync(roo.marker), false)
    await roo.quitAndWait()
    roo.open()
    await until('the second browser', () => roo.starts().length === 2)
    assert.deepEqual(roo.restores(), [true, false])
  },
  async 'a normal start does not ask for the tabs'(roo) {
    roo.open()
    await roo.started()
    assert.deepEqual(roo.restores(), [false])
  },
  async 'a link clicked while the update marker is there opens with the tabs'(roo) {
    roo.leaveMarker()
    writeFileSync(path.join(roo.data, '.pending-urls'), 'https://example.com/clicked\n')
    roo.open()
    await roo.started()
    assert.deepEqual(roo.restores(), [true])
    assert.ok(roo.starts()[0].includes('https://example.com/clicked'))
  },
  async 'a web app opened first after an update brings the tabs back in a window'(roo) {
    roo.leaveMarker()
    roo.openWebApp()
    await roo.started()
    assert.deepEqual(roo.restores(), [true])
    assert.ok(!roo.starts()[0].includes('--no-startup-window'), 'the tabs had no window')
  },
  async 'an update marker that cannot be deleted does not restore at every start'(roo) {
    roo.leaveMarker()
    assert.equal(spawnSync('/usr/bin/chflags', ['uchg', roo.marker]).status, 0)
    roo.open()
    await roo.started()
    await roo.quitAndWait()
    roo.open()
    await until('the second browser', () => roo.starts().length === 2)
    assert.deepEqual(roo.restores(), [false, false])
  },
  async 'a launcher stopped before its browser starts leaves the update marker for the next one'(roo) {
    // A server left behind keeps the launcher busy before the browser starts.
    const first = roo.open()
    await roo.started()
    process.kill(first.pid, 'SIGKILL')
    await roo.quitBrowser()
    roo.leaveMarker()
    const halfway = roo.open()
    await until('the launcher to stop the old server', () => roo.events('server').some(event => event.text === 'stopped'))
    process.kill(halfway.pid, 'SIGKILL')
    await delay(500)
    if (roo.starts().length === 1) assert.ok(existsSync(roo.marker))
    else await roo.quitBrowser()
    roo.open()
    await until('Roo to start again', () => roo.starts().length >= 2)
    assert.equal(roo.restores().filter(Boolean).length, 1)
  },
  async 'two launchers started at once after an update open one browser with the tabs'(roo) {
    roo.leaveMarker()
    for (let i = 0; i < 4; i++) roo.open()
    await roo.started()
    await delay(3000)
    assert.deepEqual(roo.restores(), [true])
    assert.equal(roo.alive('server').length, 1)
  },
  async 'a launcher that was killed does not keep Roo from starting'(roo) {
    const first = roo.open()
    await roo.started()
    process.kill(first.pid, 'SIGKILL')
    await roo.quitBrowser()
    roo.open()
    await until('Roo to start again', () => roo.alive('browser').length === 1, 5000)
  },
  async 'opened while the update runs it waits for the updater to open it'(roo) {
    writeFileSync(path.join(roo.data, '.pending-urls'), 'https://example.com/clicked\n')
    const helper = roo.startHelper(60)
    const early = roo.open()
    // It looks for the update script 20 times, which a busy Mac takes long for.
    await until('the early launcher to finish', () => !isAlive(early.pid), 30000)
    assert.equal(roo.starts().length, 0)
    process.kill(-helper.pid, 'SIGKILL')
    roo.leaveMarker()
    roo.open()
    await roo.started()
    assert.deepEqual(roo.restores(), [true])
    assert.ok(roo.starts()[0].includes('https://example.com/clicked'), 'the clicked link was lost')
  },
  async 'opened while the update runs it waits, also in a home folder with accents'(roo) {
    roo.startHelper(60)
    const early = roo.open()
    await until('the early launcher to finish', () => !isAlive(early.pid), 30000)
    assert.equal(roo.starts().length, 0)
  },
  // The launcher of 0.0.200 does not hold the lock. If the new one started next
  // to it, both would restart the server until the old one shows its error.
  async 'updating 0.0.200 while its server closes slowly starts one Roo without an error'(roo) {
    roo.writeLauncher(released('launch-0.0.200.sh'))
    const old = roo.open({ SERVER_STOP_MS: '6000' })
    await roo.started()
    roo.update(released('update-helper-0.0.200.sh'))
    await until('the new version to start', () => roo.starts().length === 2, 30000)
    roo.open()
    await expectUpdated(roo, old)
  },
  async 'opened while the update waits for a slow server Roo starts once'(roo) {
    const old = roo.open({ SERVER_STOP_MS: '6000' })
    await roo.started()
    const helper = roo.update(updateHelper())
    await until('the old browser to quit', () => roo.alive('browser').length === 0, 20000)
    roo.open()
    await until('the new version to start', () => roo.starts().length === 2, 30000)
    await expectUpdated(roo, old)
    await until('the update to end', () => !isAlive(helper.pid))
    assert.ok(!existsSync(path.join(roo.root, 'Roo.app.previous')))
    assert.equal(roo.events('browser').filter(event => event.text === 'quit').length, 1)
  },
  async 'a web app opened while the update has Roo closed neither delays it nor gives up'(roo) {
    mkdirSync(path.join(roo.data, 'profile'))
    const first = roo.openWebApp()
    await roo.started()
    await until('the first web app to connect', () => !isAlive(first.pid))
    const helper = roo.update(updateHelper(), { ROO_UPDATE_QUIT_GRACE: '30' })
    await until('the old browser to quit', () => roo.alive('browser').length === 0, 20000)
    const webApp = roo.openWebApp()
    await until('the new version to start', () => roo.starts().length === 2, 25000)
    await until('the web app to connect', () => !isAlive(webApp.pid))
    assert.equal(webApp.exitCode, 0)
    await until('the update to end', () => !isAlive(helper.pid), 20000)
    assert.deepEqual(roo.restores(), [false, true])
    assert.ok(!roo.starts()[1].includes('--no-startup-window'), 'the tabs had no window')
    assert.equal(roo.alive('browser').length, 1)
    assert.ok(!existsSync(path.join(roo.root, 'Roo.app.previous')))
  },
  async 'an update asked for while the browser is paused starts one new Roo'(roo) {
    const old = roo.open({ SERVER_NEEDS_BROWSER: '1' })
    await roo.started()
    process.kill(roo.alive('browser')[0], 'SIGSTOP')
    await until('the server to end', () => roo.alive('server').length === 0)
    const helper = roo.update(updateHelper(), { ROO_UPDATE_QUIT_GRACE: '20' })
    await until('the new version to start', () => roo.starts().length === 2, 30000)
    await expectUpdated(roo, old)
    await until('the update to end', () => !isAlive(helper.pid))
    assert.ok(!existsSync(path.join(roo.root, 'Roo.app.previous')))
  },
  async 'a browser paused in the middle of the update does not stop it'(roo) {
    const old = roo.open()
    await roo.started()
    const ditto = path.join(roo.root, 'stubs/ditto')
    roo.script(ditto, `/bin/kill -STOP ${roo.alive('browser')[0]}\nexec /usr/bin/ditto "$@"`)
    const helper = roo.update(updateHelper(), { ROO_UPDATE_DITTO: ditto, ROO_UPDATE_QUIT_GRACE: '20' })
    await until('the new version to start', () => roo.starts().length === 2, 40000)
    await expectUpdated(roo, old)
    await until('the update to end', () => !isAlive(helper.pid))
    assert.ok(!existsSync(path.join(roo.root, 'Roo.app.previous')))
  },
  async 'a new version whose browser is paused keeps the previous one'(roo) {
    roo.open()
    await roo.started()
    const helper = roo.update(updateHelper(), { SERVER_NEEDS_BROWSER: '1', ROO_UPDATE_START_GRACE: '10' })
    await until('the new browser', () => roo.starts().length === 2, 30000)
    const [browser] = roo.alive('browser')
    process.kill(browser, 'SIGSTOP')
    await until('the update to end', () => !isAlive(helper.pid), 30000)
    assert.ok(existsSync(path.join(roo.root, 'Roo.app.previous/Contents/Resources/launch.sh')))
    process.kill(browser, 'SIGCONT')
    await roo.started()
    assert.deepEqual(roo.alive('browser'), [browser])
    assert.equal(roo.starts().length, 2)
    assert.deepEqual(roo.dialogs(), [])
  },
  async 'an update whose server never starts keeps the previous version'(roo) {
    roo.open()
    await roo.started()
    const helper = roo.update(updateHelper(), { SERVER_FAILS_UNTIL: '/nonexistent', ROO_UPDATE_START_GRACE: '12' })
    await until('the new browser', () => roo.starts().length === 2, 30000)
    await until('the update to end', () => !isAlive(helper.pid), 30000)
    assert.equal(roo.alive('browser').length, 1)
    assert.ok(existsSync(path.join(roo.root, 'Roo.app.previous/Contents/Resources/launch.sh')))
  },
  async 'opened while the update is still being prepared it starts'(roo) {
    roo.startHelper(60)
    roo.allowOpen()
    roo.open()
    await until('Roo to start', () => roo.healthy(), 5000)
  },
  async 'opened by an update that takes long to end it starts'(roo) {
    roo.startHelper(60)
    roo.leaveMarker()
    roo.open()
    await delay(1000)
    assert.equal(roo.starts().length, 0)
    roo.allowOpen()
    await until('Roo to start', () => roo.healthy(), 5000)
    assert.deepEqual(roo.restores(), [true])
  },
  async 'after waiting for an update the new launcher is used'(roo) {
    roo.startHelper(60)
    roo.open()
    await delay(1000)
    const launcher = path.join(roo.resources, 'launch.sh')
    writeFileSync(launcher + '.new', `#!/bin/bash\necho "new launcher $*" >> "${roo.calls}"\n`)
    renameSync(launcher + '.new', launcher)
    roo.allowOpen()
    await until('the new launcher', () => readFileSync(roo.calls, 'utf8').includes('new launcher --profile-locked'))
    assert.equal(roo.starts().length, 0)
  },
  async 'opened by the update that is just ending it starts'(roo) {
    // The updater opens Roo as its last step, so it can still be running.
    roo.startHelper(1)
    roo.leaveMarker()
    roo.open()
    await roo.started()
    assert.deepEqual(roo.restores(), [true])
  },
  async 'opened again while an update is being checked it only focuses Roo'(roo) {
    roo.open()
    await roo.started()
    roo.startHelper(60)
    const second = roo.open()
    await until('the second launcher to finish', () => !isAlive(second.pid), 3000)
    assert.match(readFileSync(roo.calls, 'utf8'), /^open .*Browser\.app$/m)
  },
  async 'the first start after the 0.0.200 updater brings the tabs back once'(roo) {
    roo.leaveResult('ok')
    roo.open()
    await roo.started()
    await roo.quitAndWait()
    roo.open()
    await until('the second browser', () => roo.starts().length === 2)
    assert.deepEqual(roo.restores(), [true, false])
  },
  async 'an old update result does not bring tabs back in a copy installed by hand'(roo) {
    roo.leaveResult('ok', 86400)
    roo.open()
    await roo.started()
    assert.deepEqual(roo.restores(), [false])
  },
  async 'a failed 0.0.200 update result does not bring tabs back'(roo) {
    roo.leaveResult('failed')
    roo.open()
    await roo.started()
    assert.deepEqual(roo.restores(), [false])
  },
  async 'the first start after the update clears the old logs, once'(roo) {
    const old = [
      'logs/launcher.log', 'logs/server.log',
      'data/execution/roo-server.log', 'data/execution/roo-server.log.old',
      'data/execution/browseros-server.log', 'data/execution/browseros-server.log.old',
    ]
    const kept = [
      'logs/mine.log', 'logs/server.log.txt', 'data/execution/notes.log', 'data/db/roo.sqlite',
      'data/agents/acp-sessions/s1.log', 'profile/Default/Preferences', 'updates/install.log', 'server.log',
    ]
    const file = name => path.join(roo.data, name)
    const holdsOld = name => existsSync(file(name)) && readFileSync(file(name), 'utf8').includes('OLD')
    const fill = names => {
      for (const name of names) {
        mkdirSync(path.dirname(file(name)), { recursive: true })
        writeFileSync(file(name), 'OLD')
      }
    }
    fill([...old, ...kept])
    // A log that cannot be cleared must not stop Roo, and is tried again.
    chmodSync(file('data/execution'), 0o500)
    roo.open()
    await roo.started()
    chmodSync(file('data/execution'), 0o700)
    assert.deepEqual(old.filter(holdsOld), old.slice(2))
    // The reason is in the new log, not lost with the one it replaced.
    assert.match(readFileSync(file('logs/launcher.log'), 'utf8'), /could not clear roo-server\.log: .*Permission denied/)
    await roo.quitBrowser()
    await until('the server to stop', () => roo.alive('server').length === 0, 8000)
    await until('the launcher to finish', () => !roo.launchers.some(child => isAlive(child.pid)))

    // Only what is left is tried again: a log that was cleared stays from then on.
    fill(old.slice(0, 2))
    roo.open()
    await roo.started()
    assert.deepEqual(old.filter(holdsOld), old.slice(0, 2))
    assert.deepEqual(kept.filter(holdsOld), kept)
    assert.match(readFileSync(file('logs/launcher.log'), 'utf8'), /cleared the logs/)
    await roo.quitBrowser()
    await until('the server to stop', () => roo.alive('server').length === 0, 8000)
    await until('the launcher to finish', () => !roo.launchers.some(child => isAlive(child.pid)))

    fill(old)
    roo.open()
    await roo.started()
    assert.deepEqual(old.filter(holdsOld), old)
  },
  async 'the old logs stay where a link leads, and the rest is cleared'(roo) {
    const away = path.join(roo.data, 'away')
    const logs = path.join(roo.data, 'logs')
    const other = path.join(roo.data, 'data/execution/roo-server.log')
    rmSync(logs, { recursive: true, force: true })
    mkdirSync(away, { recursive: true })
    mkdirSync(path.dirname(other), { recursive: true })
    symlinkSync(away, logs)
    for (const file of [path.join(away, 'launcher.log'), path.join(away, 'server.log'), other])
      writeFileSync(file, 'OLD')
    roo.open()
    await roo.started()
    for (const name of ['launcher.log', 'server.log'])
      assert.match(readFileSync(path.join(away, name), 'utf8'), /^OLD/)
    assert.ok(!existsSync(other))
    assert.match(readFileSync(path.join(away, 'launcher.log'), 'utf8'), /left server\.log alone, as .*logs is a link/)
    assert.equal(readFileSync(path.join(roo.data, 'old-logs-cleared'), 'utf8'), 'all cleared\n')
  },
  async 'the old logs are cleared when their marker is empty'(roo) {
    const marker = path.join(roo.data, 'old-logs-cleared')
    const log = path.join(roo.data, 'data/execution/roo-server.log')
    mkdirSync(path.dirname(log), { recursive: true })
    writeFileSync(log, 'OLD')
    writeFileSync(marker, '')
    roo.open()
    await roo.started()
    assert.ok(!existsSync(log))
    assert.equal(readFileSync(marker, 'utf8'), 'all cleared\n')
    assert.deepEqual(readdirSync(roo.data).filter(name => name.startsWith('old-logs-cleared.')), [])
  },
  async 'the marker of the old logs is never written through a link'(roo) {
    const marker = path.join(roo.data, 'old-logs-cleared')
    const log = path.join(roo.data, 'data/execution/roo-server.log')
    const mine = path.join(roo.data, 'mine')
    mkdirSync(path.dirname(log), { recursive: true })
    mkdirSync(mine)
    for (const [i, text] of ['MINE', 'all cleared\n', undefined].entries()) {
      const target = text === undefined ? mine : path.join(mine, String(i))
      if (text !== undefined) writeFileSync(target, text)
      rmSync(marker, { force: true })
      symlinkSync(target, marker)
      writeFileSync(log, 'OLD')
      roo.open()
      await until('the server', () => roo.servedPorts().length > i)
      assert.ok(!existsSync(log))
      if (text !== undefined) assert.equal(readFileSync(target, 'utf8'), text)
      assert.ok(lstatSync(marker).isFile())
      assert.equal(readFileSync(marker, 'utf8'), 'all cleared\n')
      await roo.quitBrowser()
      await until('the server to stop', () => roo.alive('server').length === 0, 8000)
      await until('the launcher to finish', () => !roo.launchers.some(child => isAlive(child.pid)))
    }
    assert.deepEqual(readdirSync(mine), ['0', '1'])
  },
  async 'the old logs wait while another profile uses them'(roo) {
    const marker = path.join(roo.data, 'old-logs-cleared')
    const log = path.join(roo.data, 'logs/server.log')
    writeFileSync(marker, 'all cleared\n')
    roo.open({ ROO_PROFILE_DIR: path.join(roo.data, 'profile2') })
    await roo.started()
    rmSync(marker)
    writeFileSync(log, 'OLD')
    roo.open()
    await until('the second server', () => roo.servedPorts().length === 2)
    assert.match(readFileSync(log, 'utf8'), /OLD/)
    assert.ok(!existsSync(marker))
    for (const pid of roo.alive('browser')) await roo.quitBrowser(pid)
    await until('the launchers to finish', () => !roo.launchers.some(child => isAlive(child.pid)))
    roo.open()
    await until('the third server', () => roo.servedPorts().length === 3)
    assert.doesNotMatch(readFileSync(log, 'utf8'), /OLD/)
    assert.equal(readFileSync(marker, 'utf8'), 'all cleared\n')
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
// More at once would make a busy Mac miss the cases' time limits.
const waiting = [...chosen]
await Promise.all(Array.from({ length: 8 }, async () => {
  while (waiting.length > 0) await runCase(...waiting.shift())
}))
console.log(`${chosen.length - failed} of ${chosen.length} passed`)
process.exitCode = failed ? 1 : 0

async function runCase(name, run) {
  const roo = new Roo(await freePorts(), {
    firstRun: name.includes('setup page'),
    updated: name.includes('updated from'),
    accents: name.includes('accents'),
  })
  try {
    await run(roo)
    console.log('ok   ' + name)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error.message.split('\n')[0]}`)
    if (process.env.VERBOSE) {
      for (const file of [roo.log, roo.calls, path.join(roo.root, 'helper.log')]) {
        if (existsSync(file)) console.log(readFileSync(file, 'utf8'))
      }
    }
  } finally {
    roo.clean()
  }
}
