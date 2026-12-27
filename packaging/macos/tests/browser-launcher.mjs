// Builds tools/browser-launcher.m and starts it from made-up apps in a temp
// folder: what does a start of the inner browser without arguments open?
// Nothing is shown: `open` and the browser are scripts that write a line, and
// the launcher does not wait for macOS's open events.
// macOS with the Xcode command line tools: node packaging/macos/tests/browser-launcher.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'roo-browser-launcher-')))
const log = path.join(root, 'calls.log')
const data = path.join(root, 'data')
const script = (file, body) => { writeFileSync(file, `#!/bin/bash\n${body}\n`); chmodSync(file, 0o755) }

/** An app of this name whose inner browser is the launcher. */
function app(folder, name, launchScript = true) {
  const at = path.join(root, folder, name)
  const programs = path.join(at, 'Contents/Resources/Browser.app/Contents/MacOS')
  mkdirSync(programs, { recursive: true })
  if (launchScript) script(path.join(at, 'Contents/Resources/launch.sh'), ':')
  copyFileSync(path.join(root, 'launcher'), path.join(programs, 'Roo'))
  script(path.join(programs, 'Roo Browser'), `echo "browser $0 $*" >>"${log}"`)
  return { at, programs }
}

/** What a start of the app's inner browser leads to. */
function start({ programs }, ...args) {
  rmSync(log, { force: true })
  rmSync(data, { recursive: true, force: true })
  const run = spawnSync(path.join(programs, 'Roo'), args, {
    env: { HOME: root, PATH: '/usr/bin:/bin', ROO_LAUNCHER_SKIP_EVENTS: '1' }, timeout: 20000,
  })
  assert.equal(run.status, 0, String(run.stderr))
  return existsSync(log) ? readFileSync(log, 'utf8').trim() : ''
}

try {
  script(path.join(root, 'open'), `echo "open $*" >>"${log}"`)
  execFileSync('/usr/bin/cc', [
    '-fobjc-arc', '-framework', 'AppKit', '-DREAL_EXECUTABLE="Roo Browser"',
    `-DOPEN_TOOL="${path.join(root, 'open')}"`, `-DTEST_DATA_ROOT="${data}"`,
    '-o', path.join(root, 'launcher'), fileURLToPath(new URL('../tools/browser-launcher.m', import.meta.url)),
  ])
  const both = app('both', 'Roo.app')
  const cases = {
    'a bare start opens Roo.app': [both, `open ${both.at}`],
    'a start in Roo.app.previous opens Roo.app': [app('both', 'Roo.app.previous'), `open ${both.at}`],
    'so does one in Roo.app.previous-2': [app('both', 'Roo.app.previous-2'), `open ${both.at}`],
    'a start in Roo.app.new opens Roo.app': [app('both', 'Roo.app.new'), `open ${both.at}`],
    'so does one in Roo.app.new-2': [app('both', 'Roo.app.new-2'), `open ${both.at}`],
  }
  for (const [folder, neighbour, name] of [
    ['alone', false, 'Roo.app.previous'], ['broken', true, 'Roo.app.previous'], ['alone', false, 'Roo.app.new'],
  ]) {
    const old = app(folder, name)
    if (neighbour) app(folder, 'Roo.app', false)
    cases[`${name} ${neighbour ? 'next to an incomplete' : 'without a'} Roo.app starts its own browser`] =
      [old, `browser ${path.join(old.programs, 'Roo Browser')}`]
  }
  for (const [name, [from, expected]] of Object.entries(cases)) {
    assert.equal(start(from), expected, name)
    console.log('ok  ', name)
  }
  const args = ['--user-data-dir=/x', 'https://example.com/']
  assert.equal(start(app('both', 'Roo.app.previous'), ...args),
    `browser ${path.join(root, 'both/Roo.app.previous/Contents/Resources/Browser.app/Contents/MacOS/Roo Browser')} ${args.join(' ')}`)
  console.log('ok   a start with a profile keeps its browser')

  // Once the earlier Roo is gone, a new link click opens it again at once.
  const shared = app('shared', 'Roo.app')
  rmSync(data, { recursive: true, force: true })
  const startShared = () => {
    rmSync(log, { force: true })
    const run = spawnSync(path.join(shared.programs, 'Roo'), [], {
      env: { HOME: root, PATH: '/usr/bin:/bin', ROO_LAUNCHER_SKIP_EVENTS: '1' }, timeout: 20000,
    })
    assert.equal(run.status, 0, String(run.stderr))
    return existsSync(log) ? readFileSync(log, 'utf8').trim() : ''
  }
  assert.equal(startShared(), `open ${shared.at}`)
  assert.equal(startShared(), `open ${shared.at}`)
  console.log('ok   a second bare start opens Roo again when it is not running')
  mkdirSync(path.join(data, 'profile'), { recursive: true })
  symlinkSync(`host-${process.pid}`, path.join(data, 'profile', 'SingletonLock'))
  assert.equal(startShared(), '')
  console.log('ok   a bare start while Roo is running only queues its links')
} finally {
  rmSync(root, { recursive: true, force: true })
}
