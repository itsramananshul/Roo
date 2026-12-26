/**
 * Runs the real install helper against a fake Roo.app in a temp dir and a
 * stand-in for its DMG; one test mounts a real image, hidden, in the same
 * folder. Nothing here points at /Applications or the user's Application
 * Support folder, and no process outside the folder is visible to the helper.
 * macOS only (codesign, plutil).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { MACOS_INSTALL_HELPER_SCRIPT } from '../../../src/lib/updates/macos-install-helper'

const isMac = process.platform === 'darwin'
const root = realpathSync(mkdtempSync(join(tmpdir(), 'roo-helper-')))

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
 * whether the helper allowed the start. Then it runs the browser for 3 s, on
 * the ports of a server and a browser that answer, except in the builds named
 * NO SERVER and PAUSED BROWSER.
 */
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
    `#!/bin/bash
# ${marker}
app="\${0%/Contents/*}"
tabs=no; [ -e "$HOME/Library/Application Support/Roo/profile/restore-tabs-once" ] && tabs=yes
allowed=no; [ -e "$HOME/../open-allowed" ] && allowed=yes
echo "${marker} from \${app##*/}, tabs $tabs, allowed $allowed" >>"$HOME/starts.log"
${marker === 'NO BROWSER' ? '' : `/bin/bash "$app/Contents/Resources/Browser.app/Contents/MacOS/fake-browser" --roo-server-port=${marker === 'NO SERVER' ? 1 : healthyPort} --remote-debugging-port=${marker === 'PAUSED BROWSER' ? 1 : healthyPort} & browser=$!`}
/bin/sleep 3
kill $browser
`,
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

/** Writes the app of a release and returns the folder that holds it. */
function buildRelease(
  name: string,
  marker: string,
  bundleId?: string,
  tamper = false,
): string {
  const stage = join(root, `release-${name}`)
  writeBundle(join(stage, 'Roo.app'), marker, bundleId)
  if (tamper) {
    // Changed after signing: the signature no longer matches the launcher.
    writeFileSync(
      join(stage, 'Roo.app/Contents/Resources/launch.sh'),
      '#!/bin/bash\n# TAMPERED\n',
    )
  }
  return stage
}

/** The server and the browser's port of every started Roo; its own process, because the tests block. */
let healthyPort = 0
async function startHealthyServer() {
  const file = join(root, 'healthy.port')
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) =>
  new Response(null, { status: ['/health', '/json/version'].includes(new URL(request.url).pathname) ? 200 : 404 }) })
await Bun.write(${JSON.stringify(file)}, String(server.port))`,
    ],
    { stdio: 'ignore' },
  )
  children.push(child)
  while (!healthyPort) {
    await Bun.sleep(20)
    if (existsSync(file)) healthyPort = Number(readFileSync(file, 'utf8'))
  }
}

interface Scenario {
  dir: string
  release: string
  target: string
  dmg: string
  dataFile: string
  dataHash: string
  resultPath: string
  browser: ChildProcess
}

/** A fresh install target, a stand-in for the DMG, a running fake browser and fake user data. */
function scenario(name: string, release: string): Scenario {
  const dir = join(root, name)
  const target = join(dir, 'Applications', 'Roo.app')
  writeBundle(target, 'OLD BUILD')
  const dmg = join(dir, 'update.dmg')
  // The stand-in for hdiutil finds the release by this path.
  writeFileSync(dmg, release)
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
    release,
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
  // Only processes of this test run: a real Roo on this Mac is never seen.
  const ps = standIn(
    s,
    'ps',
    `/bin/ps "$@" | /usr/bin/grep -F "/${basename(root)}/"`,
  )
  // Copies the release instead of mounting an image, so that no test puts a
  // disk called Roo on somebody's desktop.
  const hdiutil = standIn(
    s,
    'hdiutil',
    `if [ "$1" = attach ]; then
  /bin/cp -Rc "$(/bin/cat "$2")/Roo.app" "\${!#}/"
elif [ "$1" = detach ]; then
  /bin/rm -rf "$2/Roo.app"
fi`,
  )
  let script = MACOS_INSTALL_HELPER_SCRIPT
  for (const [tool, path] of Object.entries({
    '/usr/bin/open ': `"${open}" `,
    '/bin/ps ': `"${ps}" `,
    '/usr/bin/hdiutil ': `"${hdiutil}" `,
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister':
      '/usr/bin/true',
    ...tools,
  })) {
    if (!script.includes(tool)) throw new Error(`the helper has no ${tool}`)
    script = script.replaceAll(tool, () => path)
  }
  const scriptPath = join(s.dir, 'roo-install-helper.sh')
  writeFileSync(scriptPath, script, { mode: 0o700 })
  writeFileSync(join(s.dir, 'quit-headers'), 'X-Roo-Quit-Secret: right\n')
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
      ROO_UPDATE_START_GRACE: '4',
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
async function starts(s: Scenario, expected = true): Promise<string[]> {
  const log = join(s.dir, 'home/starts.log')
  for (let i = 0; expected && i < 100 && lines(log).length === 0; i++) {
    await Bun.sleep(50)
  }
  await Bun.sleep(500)
  return lines(log)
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
  expect(await starts(s, false)).toEqual([])
  expect(existsSync(s.dmg)).toBe(true)
}

/** A disk that cannot exchange two folders in one step. */
const noSwap = { '/usr/bin/perl ': '/usr/bin/false ' }

/** An `mv` that fails at the given calls, on a disk without the swap. */
const failingMv = (s: Scenario, ...calls: number[]) => ({
  ...noSwap,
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
 * Replaces the scenario's browser with one that has a server, like the real
 * one. The server quits the browser when it is asked with the secret. `ignores`
 * lists the ways of stopping it that do nothing; 'refused' and 'silent' make the
 * server refuse to quit it, or never answer.
 */
async function rooBrowser(
  s: Scenario,
  ignores: string[] = [],
  name = 'profile',
  home = 'home',
  app = s.target,
): Promise<RooBrowser> {
  s.browser.kill('SIGKILL')
  const dir = join(s.dir, name)
  const profile = join(s.dir, home, 'Library/Application Support/Roo', name)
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
  // Inside the app, where the helper looks for it.
  const script = join(
    app,
    'Contents/Resources/Browser.app/Contents/MacOS/Roo.ts',
  )
  writeFileSync(
    script,
    `import { appendFileSync, writeFileSync } from 'node:fs'
const stop = (how) => {
  appendFileSync(${JSON.stringify(log)}, how + '\\n')
  if (!${JSON.stringify(ignores)}.includes(how)) setTimeout(() => process.exit(0), 200)
}
process.on('SIGTERM', () => stop('SIGTERM'))
Bun.serve({
  hostname: '127.0.0.1',
  port: ${port},
  async fetch(request) {
    if (request.method + new URL(request.url).pathname !== 'POST/updates/quit') return new Response(null, { status: 404 })
    if (request.headers.get('X-Roo-Quit-Secret') !== 'right') return new Response(null, { status: 403 })
    if (${ignores.includes('silent')}) await Bun.sleep(60_000)
    if (${ignores.includes('refused')}) return new Response(null, { status: 409 })
    stop('quit')
    return new Response()
  },
})
writeFileSync(${JSON.stringify(readyFile)}, '')
`,
  )
  const child = spawn(
    process.execPath,
    [
      script,
      `--user-data-dir=${profile}`,
      `--roo-server-port=${port}`,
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

let goodRelease = ''
let badRelease = ''
let tamperedRelease = ''
let silentRelease = ''
let brokenRelease = ''
let pausedRelease = ''
const children: ChildProcess[] = []

beforeAll(async () => {
  if (!isMac) return
  await startHealthyServer()
  goodRelease = buildRelease('good', 'NEW BUILD')
  badRelease = buildRelease('bad', 'WRONG APP', 'com.example.other')
  tamperedRelease = buildRelease('tampered', 'NEW BUILD', undefined, true)
  silentRelease = buildRelease('silent', 'NO BROWSER')
  brokenRelease = buildRelease('broken', 'NO SERVER')
  pausedRelease = buildRelease('paused', 'PAUSED BROWSER')
}, 120_000)

afterAll(() => {
  for (const child of children) child.kill('SIGKILL')
  spawnSync('/usr/bin/chflags', ['-R', 'nouchg', root])
  rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!isMac)('macOS install helper', () => {
  it('installs from a real disk image without showing it', async () => {
    const s = scenario('real-image', goodRelease)
    // makehybrid, unlike create, does not mount the image while it is built.
    const image = join(s.dir, 'image.iso')
    const built = spawnSync(
      '/usr/bin/hdiutil',
      ['makehybrid', '-udf', '-udf-volume-name', 'Roo', '-o', image, s.release],
      { encoding: 'utf8' },
    )
    if (built.status !== 0) throw new Error(built.stderr)
    renameSync(image, s.dmg)
    const log = join(s.dir, 'hdiutil.log')
    const tools = {
      '/usr/bin/hdiutil ': `"${standIn(
        s,
        'real-hdiutil',
        `echo "$*" >>"${log}"; exec /usr/bin/hdiutil "$@"`,
      )}" `,
    }
    const mountPoints = () =>
      lines(log).flatMap((call) => call.split(' -mountpoint ')[1] ?? [])
    try {
      // Ended hard while it copies, the update leaves its image open, and macOS
      // does not open the same file twice.
      const killed = runHelper(
        s,
        { ROO_UPDATE_DITTO: standIn(s, 'ditto', 'kill -KILL $PPID') },
        tools,
      )
      expect(killed.signal).toBe('SIGKILL')
      expect(existsSync(join(mountPoints()[0], 'Roo.app'))).toBe(true)

      expect(runHelper(s, {}, tools).status).toBe(0)
      expect(launchMarker(s.target)).toContain('NEW BUILD')
      // Hidden, and not in /Volumes, where another disk may be called Roo.
      expect(mountPoints()).toHaveLength(2)
      for (const mountPoint of mountPoints()) {
        expect(mountPoint).toStartWith(`${root}/roo-update.`)
        expect(existsSync(mountPoint)).toBe(false)
      }
      const attached = lines(log).filter((call) => call.startsWith('attach '))
      expect(attached.every((call) => call.includes(' -nobrowse '))).toBe(true)
    } finally {
      for (const mountPoint of mountPoints()) {
        if (existsSync(mountPoint)) {
          spawnSync('/usr/bin/hdiutil', ['detach', mountPoint, '-force'])
        }
      }
    }
  }, 60_000)

  it('closes only the image that an earlier update left open', () => {
    const s = scenario('open-images', goodRelease)
    const folder = (name: string) => {
      mkdirSync(join(root, name), { recursive: true })
      return join(root, name)
    }
    const left = folder('roo-update.left00')
    const others = [
      // Another file, also when the volume or the folder is called Roo.
      [join(s.dir, 'other.dmg'), folder('roo-update.other0')],
      [`${s.dmg}.dmg`, folder('Volumes/Roo')],
      // This file, but opened by somebody else.
      [s.dmg, folder('Volumes/Roo 1')],
      [s.dmg, folder('Volumes/roo-update.else00')],
    ]
    const images = [...others, [s.dmg, left]].map(
      ([
        file,
        mountPoint,
      ]) => `<dict><key>image-path</key><string>${file}</string>
<key>system-entities</key><array><dict><key>dev-entry</key><string>/dev/disk99</string></dict>
<dict><key>mount-point</key><string>${mountPoint}</string></dict></array></dict>`,
    )
    writeFileSync(
      join(s.dir, 'images.plist'),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>images</key><array>${images.join('')}</array></dict></plist>`,
    )
    const hdiutil = standIn(
      s,
      'images-hdiutil',
      `case "$1" in
  info) /bin/cat "${s.dir}/images.plist" ;;
  attach) /bin/cp -Rc "${s.release}/Roo.app" "\${!#}/" ;;
  detach) echo "$2" >>"${s.dir}/detached.log"; /bin/rm -rf "$2/Roo.app" ;;
esac`,
    )
    const result = runHelper(s, {}, { '/usr/bin/hdiutil ': `"${hdiutil}" ` })
    expect(result.status).toBe(0)
    const [first, own, ...more] = lines(join(s.dir, 'detached.log'))
    expect(first).toBe(left)
    expect(existsSync(left)).toBe(false)
    expect(own).toStartWith(`${root}/roo-update.`)
    expect(more).toEqual([])
    for (const [, mountPoint] of others) {
      expect(existsSync(mountPoint)).toBe(true)
    }
  }, 30_000)

  it('marks the tabs when it is stopped just before it writes the marker', async () => {
    const s = scenario('stopped-before-marker', goodRelease)
    const roo = await rooBrowser(s)
    const write = ': 2>/dev/null >"$profile/restore-tabs-once"'
    const stopped = runHelper(s, {}, { [write]: `kill -TERM $$; ${write}` })
    expect(stopped.status).toBe(1)
    expect(await starts(s)).toEqual([
      'OLD BUILD from Roo.app, tabs yes, allowed yes',
    ])
    expect(existsSync(roo.marker)).toBe(true)
  }, 30_000)

  it('quits Roo, swaps the bundle and leaves user data alone', async () => {
    const s = scenario('happy', goodRelease)
    const result = runHelper(s)
    expect(result.status).toBe(0)
    expect(launchMarker(s.target)).toContain('NEW BUILD')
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
    const s = scenario('stuck-backup', goodRelease)
    const roo = await rooBrowser(s)
    writeBundle(`${s.target}.previous`, 'OLDER BUILD')
    const locked = `${s.target}.previous/Contents/Info.plist`
    spawnSync('/usr/bin/chflags', ['uchg', locked])
    expect(runHelper(s).status).toBe(1)
    expect(reason(s)).toContain('Roo.app.previous')
    await expectUntouched(s, roo)
  }, 60_000)

  it('keeps Roo open when the copy fails halfway', async () => {
    const s = scenario('half-copy', goodRelease)
    const roo = await rooBrowser(s)
    const ditto = standIn(s, 'ditto', '/bin/mkdir -p "$2/Contents"; exit 1')
    expect(runHelper(s, { ROO_UPDATE_DITTO: ditto }).status).toBe(1)
    expect(reason(s)).toContain('copying')
    await expectUntouched(s, roo)
    expect(dataUnchanged(s)).toBe(true)
  }, 60_000)

  it('keeps Roo open when the copy is damaged', async () => {
    const s = scenario('damaged-copy', goodRelease)
    const roo = await rooBrowser(s)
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
    const s = scenario('read-only', goodRelease)
    const roo = await rooBrowser(s)
    chmodSync(join(s.target, '..'), 0o555)
    const result = runHelper(s)
    chmodSync(join(s.target, '..'), 0o755)
    expect(result.status).toBe(1)
    expect(reason(s)).toContain('permission')
    await expectUntouched(s, roo)
  }, 60_000)

  it('keeps Roo open when the app itself is locked', async () => {
    const s = scenario('locked-app', goodRelease)
    const roo = await rooBrowser(s)
    spawnSync('/usr/bin/chflags', ['uchg', s.target])
    expect(runHelper(s).status).toBe(1)
    expect(reason(s)).toContain('locked')
    await expectUntouched(s, roo)
  }, 60_000)

  it('keeps Roo open when the disk has no room for the new app', async () => {
    const s = scenario('disk-full', goodRelease)
    const roo = await rooBrowser(s)
    const df = standIn(
      s,
      'df',
      'echo "Filesystem 1024-blocks Used Available Capacity Mounted on"; echo "/dev/disk1 1000000 999000 1000 99% /"',
    )
    expect(runHelper(s, {}, { '/bin/df ': `"${df}" ` }).status).toBe(1)
    expect(reason(s)).toContain('free space')
    await expectUntouched(s, roo)
  }, 60_000)

  it('opens the old version with the tabs when it cannot be moved aside', async () => {
    const s = scenario('first-move', goodRelease)
    await rooBrowser(s)
    expect(runHelper(s, {}, failingMv(s, 1)).status).toBe(1)
    expect(reason(s)).toContain('aside')
    expect(await starts(s)).toEqual([
      'OLD BUILD from Roo.app, tabs yes, allowed yes',
    ])
    expect(existsSync(`${s.target}.new`)).toBe(false)
  }, 60_000)

  it('puts the old version back and opens it when the new one cannot be moved in', async () => {
    const s = scenario('second-move', goodRelease)
    await rooBrowser(s)
    expect(runHelper(s, {}, failingMv(s, 2)).status).toBe(1)
    expect(await starts(s)).toEqual([
      'OLD BUILD from Roo.app, tabs yes, allowed yes',
    ])
    expect(existsSync(`${s.target}.previous`)).toBe(false)
    expect(dataUnchanged(s)).toBe(true)
  }, 60_000)

  it('starts the old version from the backup when it cannot be put back', async () => {
    const s = scenario('third-move', goodRelease)
    await rooBrowser(s)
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
      const s = scenario(name, goodRelease)
      const open = standIn(s, 'broken-open', body)
      const result = runHelper(s, {}, { '/usr/bin/open ': `"${open}" ` })
      expect(result.status).toBe(0)
      expect(await starts(s)).toEqual([
        'NEW BUILD from Roo.app, tabs no, allowed yes',
      ])
    }
  }, 60_000)

  it('opens Roo again when a leftover process cannot be stopped', async () => {
    const s = scenario('stuck-server', goodRelease)
    await rooBrowser(s)
    const stuck = join(s.target, 'Contents/Resources/stuck.sh')
    writeFileSync(stuck, 'trap "" TERM; while :; do /bin/sleep 0.2; done\n')
    const server = spawn('/bin/bash', [stuck], { stdio: 'ignore' })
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
    const s = scenario('stopped', goodRelease)
    await rooBrowser(s)
    const mv = standIn(
      s,
      'mv',
      `if [ ! -e "${s.dir}/stopped" ]; then : >"${s.dir}/stopped"; kill -TERM $PPID; fi
exec /bin/mv "$@"`,
    )
    expect(runHelper(s, {}, { ...noSwap, '/bin/mv ': `"${mv}" ` }).status).toBe(
      1,
    )
    expect(await starts(s)).toEqual([
      'OLD BUILD from Roo.app, tabs yes, allowed yes',
    ])
  }, 60_000)

  it('allows opening Roo while it copies, but not while it replaces the app', async () => {
    const s = scenario('allowed', goodRelease)
    await rooBrowser(s)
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
      { ...noSwap, '/bin/mv ': `"${mv}" ` },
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
    const s = scenario('second-helper', goodRelease)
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
    expect(existsSync(s.resultPath)).toBe(false)
    expect(isRunning(first)).toBe(true)
    expect(isRunning(s.browser)).toBe(true)
    while (isRunning(first)) await Bun.sleep(50)
    expect(first.exitCode).toBe(0)
    expect(await starts(s)).toEqual([
      'NEW BUILD from Roo.app, tabs no, allowed yes',
    ])
  }, 60_000)

  it('leaves every other Roo alone, however similar its path is', async () => {
    const s = scenario('other-roos', goodRelease)
    const mine = await rooBrowser(s)
    const others = {
      nested: `${s.dir}/copies${s.target}`,
      space: `${s.dir}/x ${s.target}`,
      suffix: `${s.target}-old`,
      name: join(s.dir, 'Applications/My Roo.app'),
      folder: join(s.dir, 'elsewhere/Applications/Roo.app'),
    }
    const running = []
    for (const [name, app] of Object.entries(others)) {
      writeBundle(app, `OTHER ${name}`)
      running.push(await rooBrowser(s, [], `other ${name}`, 'home', app))
    }
    expect(runHelper(s).status).toBe(0)
    expect(mine.stops()).toEqual(['quit'])
    expect(existsSync(mine.marker)).toBe(true)
    for (const other of running) {
      expect(other.stops()).toEqual([])
      expect(isRunning(other.child)).toBe(true)
      expect(existsSync(other.marker)).toBe(false)
      other.child.kill('SIGKILL')
    }
    for (const [name, app] of Object.entries(others)) {
      expect(launchMarker(app)).toContain(`OTHER ${name}`)
      expect(existsSync(`${app}.previous`)).toBe(false)
    }
    expect(await starts(s)).toEqual([
      'NEW BUILD from Roo.app, tabs yes, allowed yes',
    ])
  }, 60_000)

  it('closes and replaces the real app when it is given a link to it', async () => {
    const s = scenario('link', goodRelease)
    const roo = await rooBrowser(s)
    symlinkSync(join(s.dir, 'Applications'), join(s.dir, 'Link'))
    const result = runHelper(s, {
      ROO_UPDATE_TARGET: join(s.dir, 'Link/Roo.app'),
    })
    expect(result.status).toBe(0)
    expect(roo.stops()).toEqual(['quit'])
    expect(existsSync(roo.marker)).toBe(true)
    expect(launchMarker(s.target)).toContain('NEW BUILD')
  }, 60_000)

  it('closes and marks every open profile', async () => {
    const s = scenario('two-profiles', goodRelease)
    const first = await rooBrowser(s)
    const second = await rooBrowser(s, [], 'second profile')
    expect(runHelper(s).status).toBe(0)
    for (const roo of [first, second]) {
      expect(roo.stops()).toEqual(['quit'])
      expect(existsSync(roo.marker)).toBe(true)
    }
  }, 60_000)

  it('quits the browser and marks its tabs for the next start', async () => {
    const s = scenario('tabs', goodRelease)
    const roo = await rooBrowser(s)
    expect(runHelper(s).status).toBe(0)
    expect(roo.stops()).toEqual(['quit'])
    expect(readFileSync(roo.marker, 'utf8')).toBe('')
    expect(launchMarker(s.target)).toContain('NEW BUILD')
    // Used up, and never written down.
    expect(existsSync(join(s.dir, 'quit-headers'))).toBe(false)
    expect(readFileSync(`${s.dmg}.log`, 'utf8')).not.toContain('right')
  }, 60_000)

  // The question about running downloads would block the browser.
  it('ends the browser without a question when its server does not quit it', async () => {
    for (const how of ['refused', 'silent']) {
      const s = scenario(`tabs-${how}`, goodRelease)
      const roo = await rooBrowser(s, [how])
      const result = runHelper(s, {}, { '--max-time 15 ': '--max-time 1 ' })
      expect(result.status).toBe(0)
      expect(roo.stops()).toEqual(['SIGTERM'])
      expect(existsSync(roo.marker)).toBe(true)
    }
  }, 60_000)

  it('never sends TERM to a browser that was asked to quit', async () => {
    const s = scenario('tabs-question', goodRelease)
    const roo = await rooBrowser(s, ['quit'])
    const result = runHelper(s, { ROO_UPDATE_QUIT_GRACE: '1' })
    expect(result.status).toBe(0)
    expect(roo.stops()).toEqual(['quit'])
    await Bun.sleep(100)
    expect(roo.child.signalCode).toBe('SIGKILL')
    expect(existsSync(roo.marker)).toBe(true)
    expect(launchMarker(s.target)).toContain('NEW BUILD')
  }, 60_000)

  it('forces a browser that does not close and still marks its tabs', async () => {
    const s = scenario('tabs-forced', goodRelease)
    const roo = await rooBrowser(s, ['refused', 'SIGTERM'])
    const result = runHelper(s, { ROO_UPDATE_QUIT_GRACE: '1' })
    expect(result.status).toBe(0)
    expect(existsSync(roo.marker)).toBe(true)
  }, 60_000)

  it('says what is on the disk when it is stopped after the swap', async () => {
    for (const [name, tools] of [
      ['late-stop', {}],
      ['late-stop-renames', noSwap],
    ] as const) {
      const s = scenario(name, goodRelease)
      await rooBrowser(s)
      // Stops the helper with the first command that runs on the new app.
      const touch = standIn(
        s,
        'touch',
        `if [ ! -e "${s.dir}/stopped" ]; then : >"${s.dir}/stopped"; kill -TERM $PPID; fi
exec /usr/bin/touch "$@"`,
      )
      const result = runHelper(
        s,
        {},
        { ...tools, '/usr/bin/touch ': `"${touch}" ` },
      )
      expect(existsSync(join(s.dir, 'stopped'))).toBe(true)
      expect(launchMarker(s.target)).toContain('NEW BUILD')
      expect(JSON.parse(readFileSync(s.resultPath, 'utf8')).result).toBe('ok')
      expect(result.status).toBe(0)
      expect(existsSync(`${s.target}.new`)).toBe(false)
      expect(await starts(s)).toEqual([
        'NEW BUILD from Roo.app, tabs yes, allowed yes',
      ])
    }
  }, 60_000)

  it('still opens Roo when it is stopped just as it finishes', async () => {
    const s = scenario('stop-at-the-end', goodRelease)
    await rooBrowser(s)
    const hit = join(s.dir, 'stopped')
    const result = runHelper(
      s,
      {},
      {
        '  trap : TERM': `  [ -e "${hit}" ] || { : >"${hit}"; kill -TERM $$; }
  trap : TERM`,
      },
    )
    expect(existsSync(hit)).toBe(true)
    expect(JSON.parse(readFileSync(s.resultPath, 'utf8')).result).toBe('ok')
    expect(result.status).toBe(0)
    expect(await starts(s)).toEqual([
      'NEW BUILD from Roo.app, tabs yes, allowed yes',
    ])
  }, 60_000)

  // macOS opens links with any copy of the browser it finds, also with the one
  // in Roo.app.previous, which then starts without Roo's profile and server.
  it('removes the old version once the new one runs', async () => {
    const s = scenario('no-old-copy', goodRelease)
    await rooBrowser(s)
    writeBundle(`${s.target}.previous`, 'FROM AN EARLIER UPDATE')
    expect(runHelper(s).status).toBe(0)
    expect(await starts(s)).toHaveLength(1)
    expect(readdirSync(join(s.target, '..'))).toEqual(['Roo.app'])
  }, 60_000)

  it('keeps the old version when the new one shows no browser', async () => {
    const s = scenario('silent-start', silentRelease)
    await rooBrowser(s)
    expect(runHelper(s).status).toBe(0)
    expect(launchMarker(s.target)).toContain('NO BROWSER')
    expect(launchMarker(`${s.target}.previous`)).toContain('OLD BUILD')
  }, 60_000)

  it('keeps the old version until server and browser of the new one answer', async () => {
    for (const [name, release, marker] of [
      ['broken-server', brokenRelease, 'NO SERVER'],
      ['paused-browser', pausedRelease, 'PAUSED BROWSER'],
    ] as const) {
      const s = scenario(name, release)
      await rooBrowser(s)
      expect(runHelper(s).status).toBe(0)
      expect(launchMarker(s.target)).toContain(marker)
      expect(launchMarker(`${s.target}.previous`)).toContain('OLD BUILD')
    }
  }, 60_000)

  it('opens the new version when the old browser starts just before the swap', async () => {
    const s = scenario('late-browser', goodRelease)
    await rooBrowser(s)
    const late = join(
      s.target,
      'Contents/Resources/Browser.app/Contents/MacOS/fake-browser',
    )
    const result = runHelper(
      s,
      {},
      {
        '  /usr/bin/perl ': `  /bin/bash "${late}" >/dev/null 2>&1 & /bin/sleep 0.2; /usr/bin/perl `,
      },
    )
    expect(result.status).toBe(0)
    expect(await starts(s)).toEqual([
      'NEW BUILD from Roo.app, tabs yes, allowed yes',
    ])
  }, 60_000)

  it('never removes a neighbour that is not Roo', async () => {
    const s = scenario('neighbour', goodRelease)
    await rooBrowser(s)
    for (const name of ['previous', 'new']) {
      writeBundle(`${s.target}.${name}`, `THEIRS ${name}`, 'com.example.other')
    }
    expect(runHelper(s).status).toBe(0)
    expect(launchMarker(s.target)).toContain('NEW BUILD')
    for (const name of ['previous', 'new']) {
      expect(launchMarker(`${s.target}.${name}`)).toContain(`THEIRS ${name}`)
    }
    expect(readdirSync(join(s.target, '..'))).toHaveLength(3)
  }, 60_000)

  it('leaves no old result behind when it is killed, and clears up next time', async () => {
    const s = scenario('killed-early', goodRelease)
    await rooBrowser(s)
    writeFileSync(
      s.resultPath,
      '{"result":"failed","reason":"last week","at":"2026-12-19T00:00:00Z"}',
    )
    const ditto = standIn(s, 'ditto', 'kill -KILL $PPID')
    runHelper(s, { ROO_UPDATE_DITTO: ditto })
    expect(existsSync(s.resultPath)).toBe(false)
    expect(existsSync(`${s.target}.new`)).toBe(true)
    // The next one knows the rest of the copy for its own.
    expect(runHelper(s).status).toBe(0)
    expect(readdirSync(join(s.target, '..'))).toEqual(['Roo.app'])
  }, 60_000)

  it('has a Roo.app at every moment of the swap', async () => {
    const s = scenario('killed-swap', goodRelease)
    const roo = await rooBrowser(s)
    const mv = standIn(s, 'mv', `kill -KILL $PPID; exec /bin/mv "$@"`)
    runHelper(s, {}, { '/bin/mv ': `"${mv}" ` })
    expect(launchMarker(s.target)).toContain('NEW BUILD')
    expect(existsSync(roo.marker)).toBe(true)
  }, 60_000)

  it('repairs an install that was cut off between two renames', async () => {
    const s = scenario('repair', goodRelease)
    s.browser.kill('SIGKILL')
    spawnSync('/bin/mv', [s.target, `${s.target}.previous`])
    writeBundle(`${s.target}.new`, 'HALF COPY')
    expect(runHelper(s).status).toBe(0)
    expect(launchMarker(s.target)).toContain('NEW BUILD')
    expect(readdirSync(join(s.target, '..'))).toEqual(['Roo.app'])
  }, 60_000)

  it('finds Roo and its profile in folders with accents', async () => {
    for (const [name, apps, home] of [
      ['accent-app', 'Mes Applications (été)', 'home'],
      ['accent-home', 'Applications', 'Zoë Maison'],
    ]) {
      const s = scenario(name, goodRelease)
      s.browser.kill('SIGKILL')
      await Bun.sleep(100)
      spawnSync('/bin/mv', [join(s.dir, 'Applications'), join(s.dir, 'moved')])
      spawnSync('/bin/mv', [join(s.dir, 'moved'), join(s.dir, apps)])
      s.target = join(s.dir, apps, 'Roo.app')
      const roo = await rooBrowser(s, [], 'profile', home)
      expect(runHelper(s).status).toBe(0)
      expect(roo.stops()).toEqual(['quit'])
      expect(existsSync(roo.marker)).toBe(true)
      expect(await starts(s)).toHaveLength(1)
    }
  }, 60_000)

  it('lets exactly one of two helpers started together do the work', async () => {
    for (const name of ['together-1', 'together-2', 'together-3']) {
      const s = scenario(name, goodRelease)
      const { args, env } = helperCommand(s, {}, {})
      const both = [1, 2].map(() =>
        spawn('/bin/bash', args, { stdio: 'ignore', env }),
      )
      children.push(...both)
      while (both.some(isRunning)) await Bun.sleep(50)
      const log = lines(`${s.dmg}.log`)
      expect(log.filter((line) => line.includes('install start'))).toHaveLength(
        1,
      )
      expect(JSON.parse(readFileSync(s.resultPath, 'utf8')).result).toBe('ok')
      expect(launchMarker(s.target)).toContain('NEW BUILD')
    }
  }, 60_000)

  it('leaves no mark when the DMG is rejected and Roo stays open', async () => {
    const s = scenario('tabs-bad-dmg', badRelease)
    const roo = await rooBrowser(s)
    expect(runHelper(s).status).toBe(1)
    expect(roo.stops()).toEqual([])
    expect(isRunning(roo.child)).toBe(true)
    expect(existsSync(roo.marker)).toBe(false)
    roo.child.kill('SIGKILL')
  }, 60_000)

  it('leaves no mark when Roo was not open', () => {
    const s = scenario('tabs-closed', goodRelease)
    s.browser.kill('SIGKILL')
    const profile = join(s.dir, 'home/Library/Application Support/Roo/profile')
    mkdirSync(profile, { recursive: true })
    expect(runHelper(s).status).toBe(0)
    expect(existsSync(join(profile, 'restore-tabs-once'))).toBe(false)
  }, 60_000)

  it('rejects a DMG without a valid Roo app before quitting anything', () => {
    const s = scenario('bad-dmg', badRelease)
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
    const s = scenario('tampered', tamperedRelease)
    const result = runHelper(s)
    expect(result.status).toBe(1)
    expect(isRunning(s.browser)).toBe(true)
    expect(launchMarker(s.target)).toContain('OLD BUILD')
    s.browser.kill('SIGKILL')
  }, 60_000)

  it('refuses targets that are not app bundles or sit in Application Support', () => {
    const s = scenario('guard', goodRelease)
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
