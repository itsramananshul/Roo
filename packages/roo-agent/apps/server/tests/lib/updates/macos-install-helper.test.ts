/**
 * Runs the real install helper against a fake Roo.app in a temp dir and a
 * real DMG built with hdiutil. Nothing here points at /Applications or the
 * user's Application Support folder. macOS only (hdiutil, plutil).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
const scriptPath = join(root, 'roo-install-helper.sh')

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

/** Writes a minimal Roo.app whose launch.sh records which build it is. */
function writeBundle(path: string, marker: string, bundleId = 'com.roo.app') {
  mkdirSync(join(path, 'Contents/MacOS'), { recursive: true })
  mkdirSync(join(path, 'Contents/Resources/Browser.app/Contents/MacOS'), {
    recursive: true,
  })
  writeFileSync(join(path, 'Contents/Info.plist'), plist(bundleId))
  writeFileSync(join(path, 'Contents/MacOS/applet'), '#!/bin/sh\n')
  chmodSync(join(path, 'Contents/MacOS/applet'), 0o755)
  writeFileSync(
    join(path, 'Contents/Resources/launch.sh'),
    `#!/bin/bash\n# ${marker}\n`,
  )
  chmodSync(join(path, 'Contents/Resources/launch.sh'), 0o755)
  const browser = join(
    path,
    'Contents/Resources/Browser.app/Contents/MacOS/fake-browser',
  )
  writeFileSync(browser, '#!/bin/bash\nwhile true; do sleep 0.2; done\n')
  chmodSync(browser, 0o755)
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
): string {
  const stage = join(root, `stage-${name}`)
  writeBundle(join(stage, 'Roo.app'), marker, bundleId)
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
  return {
    target,
    dmg,
    dataFile,
    dataHash,
    resultPath: join(dir, 'result.json'),
    browser,
  }
}

function runHelper(s: Scenario, extraEnv: Record<string, string> = {}) {
  return spawnSync('/bin/bash', [scriptPath], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: join(s.target, '..', '..', 'home'),
      TMPDIR: root,
      ROO_UPDATE_DMG: s.dmg,
      ROO_UPDATE_TARGET: s.target,
      ROO_UPDATE_LOG: `${s.dmg}.log`,
      ROO_UPDATE_RESULT: s.resultPath,
      ROO_UPDATE_RELAUNCH: '0',
      ROO_UPDATE_QUIT_GRACE: '5',
      ...extraEnv,
    },
  })
}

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
): Promise<RooBrowser> {
  s.browser.kill('SIGKILL')
  const dir = join(s.target, '..', '..')
  const profile = join(dir, 'home/Library/Application Support/Roo/profile')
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
const children: ChildProcess[] = []

beforeAll(() => {
  if (!isMac) return
  writeFileSync(scriptPath, MACOS_INSTALL_HELPER_SCRIPT, { mode: 0o700 })
  goodDmg = buildDmg('good', 'NEW BUILD')
  badDmg = buildDmg('bad', 'WRONG APP', 'com.example.other')
  tamperedDmg = buildDmg('tampered', 'NEW BUILD', undefined, true)
}, 120_000)

afterAll(() => {
  for (const child of children) child.kill('SIGKILL')
  rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!isMac)('macOS install helper', () => {
  it('quits Roo, swaps the bundle, keeps a backup and leaves user data alone', async () => {
    const s = scenario('happy', goodDmg)
    children.push(s.browser)
    const result = runHelper(s)
    expect(result.status).toBe(0)
    expect(launchMarker(s.target)).toContain('NEW BUILD')
    expect(launchMarker(`${s.target}.previous`)).toContain('OLD BUILD')
    expect(existsSync(s.dmg)).toBe(false)
    expect(JSON.parse(readFileSync(s.resultPath, 'utf8')).result).toBe('ok')
    await Bun.sleep(100)
    expect(isRunning(s.browser)).toBe(false)
    expect(dataUnchanged(s)).toBe(true)
  }, 60_000)

  it('rolls back to the previous app when the copy fails', async () => {
    const s = scenario('rollback', goodDmg)
    children.push(s.browser)
    const result = runHelper(s, { ROO_UPDATE_DITTO: '/usr/bin/false' })
    expect(result.status).toBe(1)
    expect(launchMarker(s.target)).toContain('OLD BUILD')
    expect(existsSync(`${s.target}.previous`)).toBe(false)
    const outcome = JSON.parse(readFileSync(s.resultPath, 'utf8'))
    expect(outcome.result).toBe('failed')
    expect(outcome.reason).toContain('copying')
    expect(existsSync(s.dmg)).toBe(true)
    expect(dataUnchanged(s)).toBe(true)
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

  it('marks the tabs when the update fails and the old version stays', async () => {
    const s = scenario('tabs-rollback', goodDmg)
    const roo = await devToolsBrowser(s)
    const result = runHelper(s, { ROO_UPDATE_DITTO: '/usr/bin/false' })
    expect(result.status).toBe(1)
    expect(launchMarker(s.target)).toContain('OLD BUILD')
    expect(existsSync(roo.marker)).toBe(true)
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
    const profile = join(
      s.target,
      '../../home/Library/Application Support/Roo/profile',
    )
    mkdirSync(profile, { recursive: true })
    expect(runHelper(s).status).toBe(0)
    expect(existsSync(join(profile, 'restore-tabs-once'))).toBe(false)
  }, 60_000)

  it('rejects a DMG without a valid Roo app before quitting anything', () => {
    const s = scenario('bad-dmg', badDmg)
    children.push(s.browser)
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
    children.push(s.browser)
    const result = runHelper(s)
    expect(result.status).toBe(1)
    expect(isRunning(s.browser)).toBe(true)
    expect(launchMarker(s.target)).toContain('OLD BUILD')
    s.browser.kill('SIGKILL')
  }, 60_000)

  it('refuses targets that are not app bundles or sit in Application Support', () => {
    const s = scenario('guard', goodDmg)
    children.push(s.browser)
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
