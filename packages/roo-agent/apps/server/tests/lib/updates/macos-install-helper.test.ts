/**
 * Runs the real install helper against a fake Roo.app in a temp dir and a
 * real DMG built with hdiutil. Nothing here points at /Applications or the
 * user's Application Support folder. macOS only (hdiutil, plutil).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MACOS_INSTALL_HELPER_SCRIPT } from '../../../src/lib/updates/macos-install-helper'

const isMac = process.platform === 'darwin'
const root = mkdtempSync(join(tmpdir(), 'roo-helper-'))

function plist(bundleId: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleName</key><string>Roo</string>
<key>CFBundleExecutable</key><string>applet</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`
}

/**
 * Writes a minimal Roo.app. Its launch.sh records in the home folder which
 * build was started, from where, whether the tabs were marked by then and
 * whether the helper allowed the start.
 */
function writeBundle(
  path: string,
  marker: string,
  bundleId = 'com.roo.app',
  megabytes = 0,
) {
  mkdirSync(join(path, 'Contents/MacOS'), { recursive: true })
  mkdirSync(join(path, 'Contents/Resources/Browser.app/Contents/MacOS'), {
    recursive: true,
  })
  writeFileSync(join(path, 'Contents/Info.plist'), plist(bundleId))
  writeFileSync(join(path, 'Contents/MacOS/applet'), '#!/bin/sh\n')
  chmodSync(join(path, 'Contents/MacOS/applet'), 0o755)
  writeFileSync(
    join(path, 'Contents/Resources/launch.sh'),
    `#!/bin/bash
# ${marker}
app="\${0%/Contents/*}"
tabs=no; [ -e "$HOME/Library/Application Support/Roo/profile/restore-tabs-once" ] && tabs=yes
allowed=no; [ -e "$HOME/../open-allowed" ] && allowed=yes
echo "${marker} from \${app##*/}, tabs $tabs, allowed $allowed" >>"$HOME/starts.log"
/bin/sleep 3
:
`,
  )
  chmodSync(join(path, 'Contents/Resources/launch.sh'), 0o755)
  const browser = join(
    path,
    'Contents/Resources/Browser.app/Contents/MacOS/fake-browser',
  )
  writeFileSync(browser, '#!/bin/bash\nwhile true; do sleep 0.2; done\n')
  chmodSync(browser, 0o755)
  if (megabytes) {
    writeFileSync(
      join(path, 'Contents/Resources/payload'),
      randomBytes(megabytes * 1024 * 1024),
    )
  }
  // Ad hoc, like the real release: the helper verifies the signature.
  const signed = spawnSync('/usr/bin/codesign', [
    '--force',
    '--deep',
    '--sign',
    '-',
    path,
  ])
  if (signed.status !== 0) {
    throw new Error(`codesign failed: ${signed.stderr.toString()}`)
  }
}

function buildDmg(
  name: string,
  marker: string,
  bundleId?: string,
  tamper = false,
  megabytes = 0,
): string {
  const stage = join(root, `stage-${name}`)
  writeBundle(join(stage, 'Roo.app'), marker, bundleId, megabytes)
  if (tamper) {
    // Changed after signing: the signature no longer matches the launcher.
    writeFileSync(
      join(stage, 'Roo.app/Contents/Resources/launch.sh'),
      '#!/bin/bash\n# TAMPERED\n',
    )
  }
  const dmg = join(root, `${name}.dmg`)
  const result = spawnSync(
    '/usr/bin/hdiutil',
    [
      'create',
      '-volname',
      'Roo',
      '-srcfolder',
      stage,
      '-ov',
      '-format',
      'UDZO',
      dmg,
    ],
    { encoding: 'utf8' },
  )
  if (result.status !== 0)
    throw new Error(`hdiutil create failed: ${result.stderr}`)
  return dmg
}

interface Scenario {
  dir: string
  target: string
  dmg: string
  dataFile: string
  dataHash: string
  resultPath: string
  browser: ChildProcess
}

/** A fresh install target, a copy of the DMG, a running fake browser and fake user data. */
function scenario(name: string, sourceDmg: string): Scenario {
  const dir = join(root, name)
  const target = join(dir, 'Applications', 'Roo.app')
  writeBundle(target, 'OLD BUILD')
  const dmg = join(dir, 'update.dmg')
  writeFileSync(dmg, readFileSync(sourceDmg))
  const dataDir = join(
    dir,
    'home',
    'Library',
    'Application Support',
    'Roo',
    'data',
  )
  mkdirSync(dataDir, { recursive: true })
  const dataFile = join(dataDir, 'roo.db')
  writeFileSync(dataFile, `user data ${name}`)
  const dataHash = createHash('sha256')
    .update(readFileSync(dataFile))
    .digest('hex')
  const browser = spawn(
    '/bin/bash',
    [
      join(
        target,
        'Contents/Resources/Browser.app/Contents/MacOS/fake-browser',
      ),
    ],
    { stdio: 'ignore' },
  )
  children.push(browser)
  return {
    dir,
    target,
    dmg,
    dataFile,
    dataHash,
    resultPath: join(dir, 'result.json'),
    browser,
  }
}

/** Writes a stand-in for a system tool and returns its path. */
function standIn(s: Scenario, name: string, body: string): string {
  const path = join(s.dir, name)
  writeFileSync(path, `#!/bin/bash\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

/**
 * Runs the helper as the server does, from its own file. `open` is always a
 * stand-in that starts the app's launch.sh, and nothing is registered with
 * LaunchServices. `tools` replaces more system tools in the script.
 */
function helperCommand(
  s: Scenario,
  extraEnv: Record<string, string>,
  tools: Record<string, string>,
) {
  const open = standIn(
    s,
    'open',
    `echo "$1" >>"${s.dir}/opened.log"
"$1/Contents/Resources/launch.sh" >/dev/null 2>&1 &`,
  )
  let script = MACOS_INSTALL_HELPER_SCRIPT
  for (const [tool, path] of Object.entries({
    '/usr/bin/open ': `"${open}" `,
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister':
      '/usr/bin/true',
    ...tools,
  })) {
    if (!script.includes(tool)) throw new Error(`the helper has no ${tool}`)
    script = script.replaceAll(tool, path)
  }
  const scriptPath = join(s.dir, 'roo-install-helper.sh')
  writeFileSync(scriptPath, script, { mode: 0o700 })
  return {
    args: [scriptPath],
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: join(s.dir, 'home'),
      TMPDIR: root,
      ROO_UPDATE_DMG: s.dmg,
      ROO_UPDATE_TARGET: s.target,
      ROO_UPDATE_LOG: `${s.dmg}.log`,
      ROO_UPDATE_RESULT: s.resultPath,
      ROO_UPDATE_RELAUNCH: '1',
      ROO_UPDATE_QUIT_GRACE: '5',
      ...extraEnv,
    },
  }
}

function runHelper(
  s: Scenario,
  extraEnv: Record<string, string> = {},
  tools: Record<string, string> = {},
) {
  const { args, env } = helperCommand(s, extraEnv, tools)
  return spawnSync('/bin/bash', args, { encoding: 'utf8', env })
}

const lines = (path: string) =>
  existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : []

/** What was started after the update, once it had time to start. */
async function starts(s: Scenario): Promise<string[]> {
  await Bun.sleep(500)
  return lines(join(s.dir, 'home/starts.log'))
}

const reason = (s: Scenario): string => {
  const outcome = JSON.parse(readFileSync(s.resultPath, 'utf8'))
  expect(outcome.result).toBe('failed')
  return outcome.reason
}

/** A failure before Roo was closed: it stays open and nothing is left over. */
async function expectUntouched(s: Scenario, roo: RooBrowser) {
  expect(roo.stops()).toEqual([])
  expect(isRunning(roo.child)).toBe(true)
  expect(existsSync(roo.marker)).toBe(false)
  expect(launchMarker(s.target)).toContain('OLD BUILD')
  expect(existsSync(`${s.target}.new`)).toBe(false)
  expect(await starts(s)).toEqual([])
  expect(existsSync(s.dmg)).toBe(true)
}

/** An `mv` that fails at the given calls. */
const failingMv = (s: Scenario, ...calls: number[]) => ({
  '/bin/mv ': `"${standIn(
    s,
    'mv',
    `echo "$*" >>"${s.dir}/mv.log"
case " ${calls.join(' ')} " in *" $(/usr/bin/grep -c . "${s.dir}/mv.log") "*) exit 1 ;; esac
exec /bin/mv "$@"`,
  )}" `,
})

const isRunning = (child: ChildProcess) =>
  child.exitCode === null && child.signalCode === null

const launchMarker = (bundle: string) =>
  readFileSync(join(bundle, 'Contents/Resources/launch.sh'), 'utf8')

const dataUnchanged = (s: Scenario) =>
  createHash('sha256').update(readFileSync(s.dataFile)).digest('hex') ===
  s.dataHash

interface RooBrowser {
  profile: string
  marker: string
  child: ChildProcess
  /** How the browser was asked to stop, in order. */
  stops: () => string[]
}

/**
 * Replaces the scenario's browser with one that has a DevTools port, like the
 * real one. `ignores` lists the ways of stopping it that do nothing.
 */
async function devToolsBrowser(
  s: Scenario,
  ignores: string[] = [],
  name = 'profile',
): Promise<RooBrowser> {
  s.browser.kill('SIGKILL')
  const dir = join(s.dir, name)
  const profile = join(s.dir, 'home/Library/Application Support/Roo', name)
  mkdirSync(dir, { recursive: true })
  mkdirSync(profile, { recursive: true })
  const log = join(dir, 'stops.log')
  writeFileSync(log, '')
  // The command line names the port, so pick a free one first.
  const probe = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(),
  })
  const port = probe.port
  await probe.stop(true)
  const readyFile = join(dir, 'ready')
  const script = join(dir, 'fake-devtools.ts')
  writeFileSync(
    script,
    `import { appendFileSync, writeFileSync } from 'node:fs'
const stop = (how) => {
  appendFileSync(${JSON.stringify(log)}, how + '\\n')
  if (!${JSON.stringify(ignores)}.includes(how)) setTimeout(() => process.exit(0), 200)
}
process.on('SIGTERM', () => stop('SIGTERM'))
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: ${port},
  fetch(request, server) {
    if (server.upgrade(request)) return
    return Response.json({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + server.port + '/devtools/browser/1' })
  },
  websocket: {
    message(socket, message) {
      const { id, method } = JSON.parse(String(message))
      socket.send(JSON.stringify({ id, result: {} }))
      stop(method)
    },
  },
})
writeFileSync(${JSON.stringify(readyFile)}, '')
`,
  )
  const child = spawn(
    process.execPath,
    [
      script,
      `${s.target}/Contents/Resources/Browser.app/Contents/MacOS/Roo`,
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      '--no-first-run',
    ],
    { stdio: 'ignore' },
  )
  children.push(child)
  for (let i = 0; i < 100 && !existsSync(readyFile); i++) await Bun.sleep(50)
  return {
    profile,
    marker: join(profile, 'restore-tabs-once'),
    child,
    stops: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
  }
}

let goodDmg = ''
let badDmg = ''
let tamperedDmg = ''
let bigDmg = ''
const children: ChildProcess[] = []

beforeAll(() => {
  if (!isMac) return
  goodDmg = buildDmg('good', 'NEW BUILD')
  badDmg = buildDmg('bad', 'WRONG APP', 'com.example.other')
  tamperedDmg = buildDmg('tampered', 'NEW BUILD', undefined, true)
  bigDmg = buildDmg('big', 'NEW BUILD', undefined, false, 30)
}, 120_000)

afterAll(() => {
  for (const child of children) child.kill('SIGKILL')
  spawnSync('/usr/bin/chflags', ['-R', 'nouchg', root])
  rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!isMac)('macOS install helper', () => {
  it('quits Roo, swaps the bundle, keeps a backup and leaves user data alone', async () => {
    const s = scenario('happy', goodDmg)
    const result = runHelper(s)
    expect(result.status).toBe(0)
    expect(launchMarker(s.target)).toContain('NEW BUILD')
    expect(launchMarker(`${s.target}.previous`)).toContain('OLD BUILD')
    expect(existsSync(s.dmg)).toBe(false)
    expect(JSON.parse(readFileSync(s.resultPath, 'utf8')).result).toBe('ok')
    await Bun.sleep(100)
    expect(isRunning(s.browser)).toBe(false)
    expect(dataUnchanged(s)).toBe(true)
    expect(existsSync(`${s.target}.new`)).toBe(false)
    expect(lines(join(s.dir, 'opened.log'))).toEqual([s.target])
    expect(await starts(s)).toEqual([
      'NEW BUILD from Roo.app, tabs no, allowed yes',
    ])
  }, 60_000)

  it('keeps Roo open when the old backup cannot be removed', async () => {
    const s = scenario('stuck-backup', goodDmg)
    const roo = await devToolsBrowser(s)
    writeBundle(`${s.target}.previous`, 'OLDER BUILD')
    const locked = `${s.target}.previous/Contents/Info.plist`
    spawnSync('/usr/bin/chflags', ['uchg', locked])
    expect(runHelper(s).status).toBe(1)
    expect(reason(s)).toContain('Roo.app.previous')
    await expectUntouched(s, roo)
  }, 60_000)

  it('keeps Roo open when the copy fails halfway', async () => {
    const s = scenario('half-copy', goodDmg)
    const roo = await devToolsBrowser(s)
    const ditto = standIn(s, 'ditto', '/bin/mkdir -p "$2/Contents"; exit 1')
    expect(runHelper(s, { ROO_UPDATE_DITTO: ditto }).status).toBe(1)
    expect(reason(s)).toContain('copying')
    await expectUntouched(s, roo)
    expect(dataUnchanged(s)).toBe(true)
  }, 60_000)

  it('keeps Roo open when the copy is damaged', async () => {
    const s = scenario('damaged-copy', goodDmg)
    const roo = await devToolsBrowser(s)
    const ditto = standIn(
      s,
      'ditto',
      '/usr/bin/ditto "$@" && echo damaged >>"$2/Contents/Resources/launch.sh"',
    )
    expect(runHelper(s, { ROO_UPDATE_DITTO: ditto }).status).toBe(1)
    expect(reason(s)).toContain('verification')
    await expectUntouched(s, roo)
  }, 60_000)

  it('keeps Roo open when its folder cannot be written', async () => {
    const s = scenario('read-only', goodDmg)
    const roo = await devToolsBrowser(s)
    chmodSync(join(s.target, '..'), 0o555)
    const result = runHelper(s)
    chmodSync(join(s.target, '..'), 0o755)
    expect(result.status).toBe(1)
    expect(reason(s)).toContain('permission')
    await expectUntouched(s, roo)
  }, 60_000)

  it('keeps Roo open when the app itself is locked', async () => {
    const s = scenario('locked-app', goodDmg)
    const roo = await devToolsBrowser(s)
    spawnSync('/usr/bin/chflags', ['uchg', s.target])
    expect(runHelper(s).status).toBe(1)
    expect(reason(s)).toContain('locked')
    await expectUntouched(s, roo)
  }, 60_000)

  it('keeps Roo open when the disk has no room for the new app', async () => {
    const s = scenario('disk-full', bigDmg)
    const roo = await devToolsBrowser(s)
    // The app on a small disk of its own.
    const apps = join(s.target, '..')
    const image = join(s.dir, 'small.dmg')
    const hdiutil = (...args: string[]) => {
      const run = spawnSync('/usr/bin/hdiutil', args, { encoding: 'utf8' })
      if (run.status !== 0) throw new Error(run.stderr)
    }
    rmSync(apps, { recursive: true })
    mkdirSync(apps)
    hdiutil('create', '-size', '20m', '-fs', 'HFS+', '-volname', 'Small', image)
    hdiutil('attach', image, '-nobrowse', '-noautoopen', '-mountpoint', apps)
    try {
      writeBundle(s.target, 'OLD BUILD')
      expect(runHelper(s).status).toBe(1)
      expect(reason(s)).toContain('free space')
      await expectUntouched(s, roo)
    } finally {
      hdiutil('detach', apps, '-force')
    }
  }, 60_000)

  it('opens the old version with the tabs when it cannot be moved aside', async () => {
    const s = scenario('first-move', goodDmg)
    await devToolsBrowser(s)
    expect(runHelper(s, {}, failingMv(s, 1)).status).toBe(1)
    expect(reason(s)).toContain('aside')
    expect(await starts(s)).toEqual([
      'OLD BUILD from Roo.app, tabs yes, allowed yes',
    ])
    expect(existsSync(`${s.target}.new`)).toBe(false)
  }, 60_000)

  it('puts the old version back and opens it when the new one cannot be moved in', async () => {
    const s = scenario('second-move', goodDmg)
    await devToolsBrowser(s)
    expect(runHelper(s, {}, failingMv(s, 2)).status).toBe(1)
    expect(await starts(s)).toEqual([
      'OLD BUILD from Roo.app, tabs yes, allowed yes',
    ])
    expect(existsSync(`${s.target}.previous`)).toBe(false)
    expect(dataUnchanged(s)).toBe(true)
  }, 60_000)

  it('starts the old version from the backup when it cannot be put back', async () => {
    const s = scenario('third-move', goodDmg)
    await devToolsBrowser(s)
    expect(runHelper(s, {}, failingMv(s, 2, 3)).status).toBe(1)
    expect(await starts(s)).toEqual([
      'OLD BUILD from Roo.app.previous, tabs yes, allowed yes',
    ])
    // Opening a folder that is not an .app would only show it in Finder.
    expect(lines(join(s.dir, 'opened.log'))).toEqual([])
  }, 60_000)

  it('starts Roo itself when macOS does not open it', async () => {
    for (const [name, body] of [
      ['open-fails', 'exit 1'],
      ['open-does-nothing', 'exit 0'],
    ]) {
      const s = scenario(name, goodDmg)
      const open = standIn(s, 'broken-open', body)
      const result = runHelper(s, {}, { '/usr/bin/open ': `"${open}" ` })
      expect(result.status).toBe(0)
      expect(await starts(s)).toEqual([
        'NEW BUILD from Roo.app, tabs no, allowed yes',
      ])
    }
  }, 60_000)

  it('opens Roo again when a leftover process cannot be stopped', async () => {
    const s = scenario('stuck-server', goodDmg)
    await devToolsBrowser(s)
    const server = spawn(
      '/bin/bash',
      [
        '-c',
        'trap "" TERM; while :; do /bin/sleep 0.2; done',
        `${s.target}/Contents/Resources/server`,
      ],
      { stdio: 'ignore' },
    )
    children.push(server)
    const result = runHelper(
      s,
      { ROO_UPDATE_QUIT_GRACE: '1' },
      { 'kill -KILL': 'echo' },
    )
    expect(result.status).toBe(1)
    expect(reason(s)).toContain('did not quit')
    server.kill('SIGKILL')
    expect(await starts(s)).toEqual([
      'OLD BUILD from Roo.app, tabs yes, allowed yes',
    ])
  }, 60_000)

  it('opens Roo again when the helper is stopped during the swap', async () => {
    const s = scenario('stopped', goodDmg)
    await devToolsBrowser(s)
    const mv = standIn(
      s,
      'mv',
      `if [ ! -e "${s.dir}/stopped" ]; then : >"${s.dir}/stopped"; kill -TERM $PPID; fi
exec /bin/mv "$@"`,
    )
    expect(runHelper(s, {}, { '/bin/mv ': `"${mv}" ` }).status).toBe(1)
    expect(await starts(s)).toEqual([
      'OLD BUILD from Roo.app, tabs yes, allowed yes',
    ])
  }, 60_000)

  it('allows opening Roo while it copies, but not while it replaces the app', async () => {
    const s = scenario('allowed', goodDmg)
    await devToolsBrowser(s)
    const note = (step: string) =>
      `[ -e "${s.dir}/open-allowed" ] && echo "${step} allowed" >>"${s.dir}/steps.log" || echo "${step} held" >>"${s.dir}/steps.log"`
    const ditto = standIn(
      s,
      'ditto',
      `${note('copy')}\nexec /usr/bin/ditto "$@"`,
    )
    const mv = standIn(s, 'mv', `${note('move')}\nexec /bin/mv "$@"`)
    const result = runHelper(
      s,
      { ROO_UPDATE_DITTO: ditto },
      { '/bin/mv ': `"${mv}" ` },
    )
    expect(result.status).toBe(0)
    expect(lines(join(s.dir, 'steps.log'))).toEqual([
      'copy allowed',
      'move held',
      'move held',
    ])
    expect(await starts(s)).toEqual([
      'NEW BUILD from Roo.app, tabs yes, allowed yes',
    ])
  }, 60_000)

  it('leaves the work to a helper that is already running', async () => {
    const s = scenario('second-helper', goodDmg)
    const ditto = standIn(
      s,
      'ditto',
      `: >"${s.dir}/copying"; /bin/sleep 2; exec /usr/bin/ditto "$@"`,
    )
    const { args, env } = helperCommand(s, { ROO_UPDATE_DITTO: ditto }, {})
    const first = spawn('/bin/bash', args, { stdio: 'ignore', env })
    children.push(first)
    for (let i = 0; i < 200 && !existsSync(join(s.dir, 'copying')); i++) {
      await Bun.sleep(50)
    }
    expect(spawnSync('/bin/bash', args, { env }).status).toBe(0)
    expect(isRunning(first)).toBe(true)
    expect(isRunning(s.browser)).toBe(true)
    while (isRunning(first)) await Bun.sleep(50)
    expect(first.exitCode).toBe(0)
    expect(await starts(s)).toEqual([
      'NEW BUILD from Roo.app, tabs no, allowed yes',
    ])
  }, 60_000)

  it('closes and marks every open profile', async () => {
    const s = scenario('two-profiles', goodDmg)
    const first = await devToolsBrowser(s)
    const second = await devToolsBrowser(s, [], 'second profile')
    expect(runHelper(s).status).toBe(0)
    for (const roo of [first, second]) {
      expect(roo.stops()).toEqual(['Browser.close'])
      expect(existsSync(roo.marker)).toBe(true)
    }
  }, 60_000)

  it('closes the browser over DevTools and marks its tabs for the next start', async () => {
    const s = scenario('tabs', goodDmg)
    const roo = await devToolsBrowser(s)
    const result = runHelper(s)
    expect(result.status).toBe(0)
    expect(roo.stops()).toEqual(['Browser.close'])
    expect(readFileSync(roo.marker, 'utf8')).toBe('')
    expect(launchMarker(s.target)).toContain('NEW BUILD')
  }, 60_000)

  it('stops a browser that does not close over DevTools and still marks its tabs', async () => {
    const s = scenario('tabs-forced', goodDmg)
    const roo = await devToolsBrowser(s, ['Browser.close', 'SIGTERM'])
    const result = runHelper(s, {
      ROO_UPDATE_CLOSE_GRACE: '1',
      ROO_UPDATE_QUIT_GRACE: '1',
    })
    expect(result.status).toBe(0)
    expect(roo.stops().slice(0, 2)).toEqual(['Browser.close', 'SIGTERM'])
    expect(existsSync(roo.marker)).toBe(true)
  }, 60_000)

  it('leaves no mark when the DMG is rejected and Roo stays open', async () => {
    const s = scenario('tabs-bad-dmg', badDmg)
    const roo = await devToolsBrowser(s)
    expect(runHelper(s).status).toBe(1)
    expect(roo.stops()).toEqual([])
    expect(isRunning(roo.child)).toBe(true)
    expect(existsSync(roo.marker)).toBe(false)
    roo.child.kill('SIGKILL')
  }, 60_000)

  it('leaves no mark when Roo was not open', () => {
    const s = scenario('tabs-closed', goodDmg)
    s.browser.kill('SIGKILL')
    const profile = join(s.dir, 'home/Library/Application Support/Roo/profile')
    mkdirSync(profile, { recursive: true })
    expect(runHelper(s).status).toBe(0)
    expect(existsSync(join(profile, 'restore-tabs-once'))).toBe(false)
  }, 60_000)

  it('rejects a DMG without a valid Roo app before quitting anything', () => {
    const s = scenario('bad-dmg', badDmg)
    const result = runHelper(s)
    expect(result.status).toBe(1)
    expect(isRunning(s.browser)).toBe(true)
    expect(launchMarker(s.target)).toContain('OLD BUILD')
    expect(existsSync(`${s.target}.previous`)).toBe(false)
    expect(JSON.parse(readFileSync(s.resultPath, 'utf8')).reason).toContain(
      'does not contain a valid Roo app',
    )
    s.browser.kill('SIGKILL')
  }, 60_000)

  it('rejects a DMG whose app was modified after it was signed', () => {
    const s = scenario('tampered', tamperedDmg)
    const result = runHelper(s)
    expect(result.status).toBe(1)
    expect(isRunning(s.browser)).toBe(true)
    expect(launchMarker(s.target)).toContain('OLD BUILD')
    s.browser.kill('SIGKILL')
  }, 60_000)

  it('refuses targets that are not app bundles or sit in Application Support', () => {
    const s = scenario('guard', goodDmg)
    const notApp = runHelper(s, { ROO_UPDATE_TARGET: join(root, 'guard') })
    expect(notApp.status).toBe(1)
    const support = runHelper(s, {
      ROO_UPDATE_TARGET: '/Users/x/Library/Application Support/Roo/Roo.app',
    })
    expect(support.status).toBe(1)
    expect(readFileSync(s.resultPath, 'utf8')).toContain('Application Support')
    expect(isRunning(s.browser)).toBe(true)
    s.browser.kill('SIGKILL')
  }, 60_000)
})
