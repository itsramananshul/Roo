// Node.js 22+. Run from the checkout. Pass a disposable, already staged Roo app.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createServer as reserve } from 'node:net'
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const windows = process.platform === 'win32'
assert.ok(windows || process.platform === 'darwin', 'Use macOS or Windows')
assert.ok(process.argv[2], 'Pass a staged Roo.app or Roo.exe')
const seedPath = new URL('profile-seed.json', import.meta.url)
const seed = JSON.parse(await readFile(seedPath, 'utf8'))
const bundle = await realpath(process.argv[2])
const installed = windows
  ? [process.env.LOCALAPPDATA, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
  : ['/Applications', path.join(homedir(), 'Applications')]
assert.ok(installed.filter(Boolean).every(dir =>
  !bundle.toLowerCase().startsWith(path.resolve(dir).toLowerCase() + path.sep)),
  'Use a staged copy outside application installation directories')
const resources = windows ? path.dirname(bundle) : path.join(bundle, 'Contents', 'Resources')
const macPackaged = !windows && await stat(path.join(resources, 'Browser.app')).then(() => true, () => false)
const browserPath = windows ? path.join(resources, 'browser/RooNav.exe')
  : macPackaged ? path.join(resources, 'Browser.app/Contents/MacOS/Roo') : path.join(bundle, 'Contents/MacOS/Roo')
const serverResources = path.join(resources, windows || macPackaged ? 'server/resources' : 'RooServer/default/resources')
const serverPath = path.join(serverResources, 'bin', windows ? 'roo-server.exe' : 'roo-server')
await Promise.all([stat(browserPath), stat(serverPath)])

const platform = windows ? 'win' : 'mac'
const output = path.resolve(process.env.ROO_PARITY_OUTPUT ||
  (windows ? 'parity/win' : path.join(homedir(), 'src/roo-design-mockups/parity/mac')))
const modes = ['classic-dark', 'classic-light']
const runMode = process.env.ROO_PARITY_MODE
await mkdir(output, { recursive: true })
if (!runMode) {
  const results = []
  const settings = {}
  for (const mode of modes) {
    const manifest = path.join(output, 'capture-' + mode + '.json')
    await rm(manifest, { force: true })
    const child = spawn(process.execPath, [import.meta.filename, bundle], {
      stdio: 'inherit',
      env: { ...process.env, ROO_PARITY_MODE: mode },
    })
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', resolve)
    })
    const report = await readFile(manifest, 'utf8').then(JSON.parse).catch(() => null)
    if (report) {
      results.push(...report.results)
      settings[mode] = report.settings
    }
    if (exitCode !== 0 || !report) process.exitCode = 1
  }
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: new URL('.', import.meta.url), encoding: 'utf8', windowsHide: true,
  }).trim()
  const manifest = { platform, commit, viewport: seed.viewport, settings, results }
  await writeFile(path.join(output, 'capture-results.json'), JSON.stringify(manifest, null, 2) + '\n')
  const reference = process.env.ROO_PARITY_REFERENCE
  if (reference) {
    const otherPath = path.resolve(reference)
    const other = JSON.parse(await readFile(path.join(otherPath, 'capture-results.json'), 'utf8'))
    assert.notEqual(other.platform, platform, 'Compare the Mac and Windows sets')
    assert.equal(other.commit, commit, 'Capture both sets from the same checkout revision')
    assert.deepEqual(other.viewport, seed.viewport, 'Compare equal viewport settings')
    const mac = platform === 'mac' ? { directory: output, manifest } : { directory: otherPath, manifest: other }
    const win = platform === 'win' ? { directory: output, manifest } : { directory: otherPath, manifest: other }
    await writeFile(path.join(output, 'comparison.html'), compare(mac, win))
  }
  process.exit(process.exitCode ?? 0)
}
assert.ok(modes.includes(runMode), 'Unexpected capture mode')
const [, theme] = runMode.split('-')
const label = value => value[0].toUpperCase() + value.slice(1)
const scratch = await mkdtemp(path.join(tmpdir(), 'roo-parity-'))
const profile = path.join(scratch, 'profile')
const downloads = path.join(scratch, 'downloads')
const { width, height, scale } = seed.viewport
const origin = 'chrome-extension://' + seed.extensionId
const base = 'http://127.0.0.1:' + seed.fixturePort
const sites = 'http://' + seed.siteHost + ':' + seed.fixturePort
const fixture = createServer(serveFixture)
const children = []
const sockets = []
const results = []
const settingsAudit = {}

function compare(mac, win) {
  const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character])
  const index = side => new Map(side.manifest.results.map(item => [item.mode + '-' + item.surface, item]))
  const macEntries = index(mac)
  const winEntries = index(win)
  const names = [...new Set([...macEntries.keys(), ...winEntries.keys()])].sort()
  const cell = (side, entries, name, title) => {
    const item = entries.get(name)
    if (!item?.file) return '<figure><figcaption>' + title + '</figcaption><p>' +
      escapeHtml(item?.unavailable ?? 'Capture unavailable') + '</p></figure>'
    const image = pathToFileURL(path.join(side.directory, path.basename(item.file))).href
    return '<figure><figcaption>' + title + '</figcaption><a href="' + escapeHtml(image) +
      '"><img loading="lazy" src="' + escapeHtml(image) + '" alt="' + escapeHtml(name) + '"></a></figure>'
  }
  const rows = names.map(name => '<section><h2>' + escapeHtml(name) + '</h2><div class="pair">' +
    cell(mac, macEntries, name, 'Mac') + cell(win, winEntries, name, 'Windows') + '</div></section>')
  return '<!doctype html><html lang="en"><meta charset="utf-8"><title>Roo visual parity</title>' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><style>' +
    'body{font:16px system-ui;background:#202123;color:#eee;margin:24px}' +
    '.pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}' +
    'figure{margin:0}figcaption{margin:8px 0}img{display:block;max-width:100%;height:auto}' +
    'section{margin:0 0 36px}h1{font-size:28px}h2{font-size:18px}</style>' +
    '<h1>Roo visual parity</h1>' + rows.join('') + '</html>'
}

function serveFixture(request, response) {
  const url = new URL(request.url, base)
  const pin = seed.pins.find(site => url.pathname === '/icons/' + site.id)
  if (pin) {
    const [, type, payload] = /^data:([^;]+);base64,(.*)$/.exec(pin.icon)
    response.writeHead(200, { 'Content-Type': type }).end(Buffer.from(payload, 'base64'))
    return
  }
  if (request.method === 'POST' && /\/messages$/.test(url.pathname)) {
    const event = (type, data = {}) => 'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n'
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
      event('message_start', { message: { id: 'parity-response', type: 'message', role: 'assistant', model: 'Sonnet', content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 0 } } }) +
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: seed.answer } }) +
      event('content_block_stop', { index: 0 }) +
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 16 } }) +
      event('message_stop'))
    return
  }
  if (url.pathname === '/ai-provider') {
    const scheme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light'
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
      '<!doctype html><meta charset=utf-8><title>Provider fixture</title>' +
      '<style>html{color-scheme:' + scheme + '}body{font:14px system-ui;padding:20px}main{margin:25vh auto;text-align:center}textarea{width:85%;padding:12px;border-radius:14px}</style>' +
      '<main><p>' + seed.answer + '</p><textarea aria-label="Message" placeholder="Ask anything"></textarea></main>')
    return
  }
  if (url.pathname === '/weekend-plan.txt') {
    response.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="Weekend plan.txt"' }).end(seed.answer)
    return
  }
  const id = url.pathname.slice(1)
  const site = [...seed.pins, ...seed.groups.flatMap(group => group.tabs), ...seed.loose].find(item => item.id === id)
  const title = site?.name ?? site?.title ?? 'Parity fixture'
  const icon = site?.icon ? '<link rel="icon" href="/icons/' + id + '">' : ''
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
    '<!doctype html><meta charset=utf-8><title>' + title + '</title>' + icon +
    '<style>html{color-scheme:' + theme + ';--body:light-dark(#353539,#dddddf);--brand:light-dark(#177b54,#8ac9a7);--ink:light-dark(#19191c,#f3f2f3);--muted:light-dark(#595963,#a7a7ab);--quiet:light-dark(#666670,#929296);--articleTint:light-dark(#f2f6f3,#242824);--articleInk:var(--ink)}body{margin:0;font:15px system-ui;background:light-dark(#fff,#202123);color:var(--body)}' +
    seed.articleStyle + '</style>' +
    '<main class="story">' + (id === 'fieldnotes' ? seed.article : '<h1>' + title + '</h1>') + '</main>')
}

async function listen(server, port) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
}

async function freePorts(count) {
  const reserved = Array.from({ length: count }, () => reserve())
  try {
    await Promise.all(reserved.map(server => listen(server, 0)))
    return reserved.map(server => server.address().port)
  } finally {
    await Promise.all(reserved.map(server => new Promise(resolve => server.close(resolve))))
  }
}

async function eventually(label, check, timeout = 12000) {
  const deadline = Date.now() + timeout
  let lastError
  do {
    try {
      const result = await check()
      if (result) return result
    } catch (error) { lastError = error }
    await delay(110)
  } while (Date.now() < deadline)
  throw new Error(label + (lastError ? ': ' + lastError.message : ' timed out'))
}

async function json(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(1500) })
  assert.ok(response.ok, url + ' returned ' + response.status)
  return response.json()
}

async function protocol(url) {
  const socket = new WebSocket(url)
  sockets.push(socket)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket did not open')), 5000)
    socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WebSocket error')) }, { once: true })
  })
  const pending = new Map()
  let id = 0
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    pending.get(message.id)?.(message)
  })
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const serial = ++id
    const timer = setTimeout(() => {
      pending.delete(serial)
      reject(new Error(method + ' timed out'))
    }, 30000)
    pending.set(serial, ({ result, error }) => {
      clearTimeout(timer)
      pending.delete(serial)
      if (error) reject(new Error(method + ': ' + error.message))
      else resolve(result)
    })
    socket.send(JSON.stringify({ id: serial, method, params, sessionId }))
  })
}

function pipeProtocol(child) {
  const pending = new Map()
  let id = 0
  let buffer = ''
  child.stdio[3].on('error', () => {})
  child.stdio[4].setEncoding('utf8')
  child.stdio[4].on('data', chunk => {
    buffer += chunk
    for (let end; (end = buffer.indexOf('\0')) >= 0;) {
      const message = JSON.parse(buffer.slice(0, end))
      buffer = buffer.slice(end + 1)
      pending.get(message.id)?.(message)
    }
  })
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const serial = ++id
    const timer = setTimeout(() => {
      pending.delete(serial)
      reject(new Error(method + ' timed out'))
    }, 30000)
    pending.set(serial, ({ result, error }) => {
      clearTimeout(timer)
      pending.delete(serial)
      if (error) reject(new Error(method + ': ' + error.message))
      else resolve(result)
    })
    child.stdio[3].write(JSON.stringify({ id: serial, method, params, sessionId }) + '\0')
  })
}

async function launch(file, args, env, pipe = false) {
  const log = await open(path.join(output, runMode + (pipe || args.some(arg => arg.startsWith('--user-data-dir=')) ? '-browser.log' : '-server.log')), 'w')
  const child = spawn(file, args, { env, windowsHide: true,
    stdio: ['ignore', log.fd, log.fd, ...(pipe ? ['pipe', 'pipe'] : [])] })
  children.push(child)
  try {
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
  } finally {
    await log.close()
  }
  return child
}

async function seedProfiles() {
  await Promise.all([mkdir(profile, { recursive: true }), mkdir(downloads)])
  const infoCache = Object.fromEntries(seed.profiles.map(({ key, name, avatarIndex }) => [
    key, { name, avatar_icon: 'chrome://theme/IDR_PROFILE_AVATAR_' + avatarIndex,
      is_using_default_name: false, is_using_default_avatar: true },
  ]))
  await writeFile(path.join(profile, 'Local State'), JSON.stringify({
    profile: { info_cache: infoCache, last_used: seed.profiles[0].key, picker_shown: false },
  }))
  for (const { key, name, avatarIndex, color, intensity } of seed.profiles) {
    await mkdir(path.join(profile, key))
    await writeFile(path.join(profile, key, 'Preferences'), JSON.stringify({
      browser: { theme: { color_scheme2: 2 } },
      profile: { name, avatar_index: avatarIndex, default_content_setting_values: { notifications: 2 } },
      download: { default_directory: downloads, directory_upgrade: true, prompt_for_download: false },
      roo: {
        onboarding_completed: true, vertical_tabs_enabled: true,
        show_assistant: seed.toolbar.assistant, show_llm_chat: seed.toolbar.aiChat,
        show_toolbar_labels: seed.toolbar.labels, appearance: { ...seed.appearance, look: 'new', profile_color: color, profile_intensity: intensity },
      },
    }))
  }
}

function attribute(node, name) {
  const attributes = node.attributes ?? []
  for (let index = 0; index < attributes.length; index += 2) {
    if (attributes[index] === name) return attributes[index + 1]
  }
}

function className(node) {
  return attribute(node, 'class') ?? node.nodeName
}

function* walk(node) {
  yield node
  for (const child of node.children ?? []) yield* walk(child)
}

// Read only our offscreen window. This never captures the desktop or sends
// system input. Native menus in a separate unbacked widget can be unavailable.
async function windowCapture(pid) {
  if (windows) {
    const script = path.join(scratch, 'window.ps1')
    await writeFile(script, `param([int]$ProcessId,[string]$Destination,[int]$Width,[int]$Height)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class RooWindow {
  public delegate bool Visitor(IntPtr handle, IntPtr value);
  [StructLayout(LayoutKind.Sequential)]
  public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(Visitor callback, IntPtr data);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr handle, out uint process);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr handle, out Rect rect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr handle, IntPtr dc, uint flags);
}
'@
$candidates = New-Object System.Collections.ArrayList
[RooWindow]::EnumWindows({
  param($candidate,$ignored)
  [uint32]$ownerId = 0
  $null = [RooWindow]::GetWindowThreadProcessId($candidate,[ref]$ownerId)
  $bounds = New-Object RooWindow+Rect
  if ($ownerId -eq $ProcessId -and [RooWindow]::GetWindowRect($candidate,[ref]$bounds) -and ($bounds.Right-$bounds.Left) -ge $Width-32 -and ($bounds.Bottom-$bounds.Top) -ge $Height-32) {
    $null = $candidates.Add($candidate)
  }
  return $true
},[IntPtr]::Zero) | Out-Null
if ($candidates.Count -eq 0) { throw 'The headless Roo window is unavailable' }
$best = $null
$bestScore = -1
foreach ($handle in $candidates) {
  # Headless Chromium can own more than one large top-level window. Try the
  # composited and legacy PrintWindow paths and keep the one with real UI
  # detail instead of accepting a background-only first match.
  foreach ($flag in @(2, 0)) {
    $bitmap = New-Object Drawing.Bitmap($Width,$Height)
    $surface = [Drawing.Graphics]::FromImage($bitmap)
    $dc = $surface.GetHdc()
    try { $painted = [RooWindow]::PrintWindow($handle,$dc,[uint32]$flag) }
    finally { $surface.ReleaseHdc($dc); $surface.Dispose() }
    if (!$painted) { $bitmap.Dispose(); continue }
    $colors = [System.Collections.Generic.HashSet[int]]::new()
    $edges = 0
    $last = -1
    for ($y=4; $y -lt $Height; $y+=7) {
      for ($x=4; $x -lt $Width; $x+=7) {
        $c = $bitmap.GetPixel($x,$y)
        $key = (($c.R -shr 4) * 256) + (($c.G -shr 4) * 16) + ($c.B -shr 4)
        $null = $colors.Add($key)
        if ($last -ne -1 -and $last -ne $key) { $edges++ }
        $last = $key
      }
      $last = -1
    }
    $score = $colors.Count * 100 + $edges
    if ($colors.Count -ge 5 -and $score -gt $bestScore) {
      if ($best) { $best.Dispose() }
      $best = $bitmap.Clone()
      $bestScore = $score
    }
    $bitmap.Dispose()
  }
}
if (!$best) { throw 'The headless Roo window has no capturable backing' }
$best.Save($Destination,[Drawing.Imaging.ImageFormat]::Png)
$best.Dispose()
`)
    return file => {
      const quote = value => "'" + value.replaceAll("'", "''") + "'"
      const command = '& ([ScriptBlock]::Create([IO.File]::ReadAllText(' + quote(script) +
        '))) ' + pid + ' ' + quote(file) + ' ' + width + ' ' + height
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(command, 'utf16le').toString('base64')], { windowsHide: true, timeout: 20000 })
    }
  }
  const probe = path.join(scratch, 'window.swift')
  await writeFile(probe, `import CoreGraphics
import Foundation
let pid = Int32(CommandLine.arguments[1])!
let windows = CGWindowListCopyWindowInfo(.optionAll, kCGNullWindowID) as? [[String: Any]] ?? []
for window in windows {
  guard window[kCGWindowOwnerPID as String] as? Int32 == pid,
        window[kCGWindowLayer as String] as? Int == 0,
        let bounds = window[kCGWindowBounds as String] as? [String: CGFloat],
        bounds["Width"] ?? 0 >= 700, bounds["Height"] ?? 0 >= 500 else { continue }
  if let id = window[kCGWindowNumber as String] as? Int { print(id) }
}
`)
  const binary = path.join(scratch, 'window')
  execFileSync('/usr/bin/swiftc', [probe, '-o', binary], { timeout: 30000 })
  return file => {
    const ids = execFileSync(binary, [String(pid)], { encoding: 'utf8' }).trim().split('\n')
    for (const id of ids.filter(value => /^\d+$/.test(value))) {
      try {
        execFileSync('/usr/sbin/screencapture', ['-x', '-o', '-l', id, file], { stdio: 'pipe' })
        const sizes = execFileSync('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file], { encoding: 'utf8' })
        const pixels = /pixelWidth: (\d+)\s+pixelHeight: (\d+)/.exec(sizes)
        assert.equal(Number(pixels?.[1]) / width, Number(pixels?.[2]) / height, 'Unexpected window aspect ratio')
        if (Number(pixels?.[1]) !== width) execFileSync('/usr/bin/sips', ['-z', String(height), String(width), file], { stdio: 'ignore' })
        return
      } catch { continue }
    }
    throw new Error('The headless native Roo window has no capturable backing')
  }
}

let cdp
try {
  await listen(fixture, seed.fixturePort)
  await seedProfiles()
  const [cdpPort, serverPort, proxy] = await freePorts(3)
  const cdpBase = 'http://127.0.0.1:' + cdpPort
  const serverBase = 'http://127.0.0.1:' + serverPort
  const config = path.join(scratch, 'server.json')
  const state = path.join(scratch, 'state')
  const runtime = path.join(scratch, 'runtime')
  await Promise.all([mkdir(state), mkdir(runtime)])
  await writeFile(config, JSON.stringify({
    ports: { cdp: cdpPort, server: serverPort, proxy },
    directories: { resources: serverResources, execution: runtime },
    flags: { allow_remote_in_mcp: false },
  }))
  const env = { ...process.env, ROO_DIR: runtime, ROO_BROWSER_DIR: state,
    ROO_TRUSTED_ORIGINS: origin, NODE_ENV: 'production' }
  // Launch the inner browser and isolated server directly. The Windows
  // desktop launcher updates registration and shortcuts, even in headless mode.
  const browser = await launch(browserPath, [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--use-mock-keychain',
    '--disable-notifications', '--deny-permission-prompts',
    '--disable-background-networking', '--disable-field-trial-config', '--disable-updates', '--no-proxy-server',
    '--disable-roo-server', '--disable-roo-server-updater',
    '--host-resolver-rules=MAP ' + seed.siteHost + ' 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--lang=en-US', '--window-size=' + width + ',' + height,
    '--force-device-scale-factor=' + scale, '--user-data-dir=' + profile,
    '--profile-directory=' + seed.profiles[0].key,
    ...(windows ? [] : ['--remote-debugging-pipe']),
    '--remote-debugging-port=' + cdpPort, '--roo-cdp-port=' + cdpPort,
    '--roo-server-port=' + serverPort, '--roo-mcp-port=' + serverPort, '--roo-proxy-port=' + proxy,
    '--enable-ui-devtools=0', '--enable-features=ui-debug-tools-enable-synthetic-events',
  ], env, !windows)
  const endpoint = await eventually('browser CDP', () => json(cdpBase + '/json/version'))
  cdp = windows ? await protocol(endpoint.webSocketDebuggerUrl) : pipeProtocol(browser)
  console.log((await cdp('Browser.getVersion')).product)
  await launch(serverPath, ['--config', config], env)
  const flagPath = path.join(profile, 'UIDevToolsActivePort')
  const views = await protocol('ws://127.0.0.1:' + (await eventually('Views debugging', () => readFile(flagPath, 'utf8'))).trim() + '/0')
  await views('DOM.enable')
  const snapshot = async () => [...walk((await views('DOM.getDocument')).root)]
  const rect = async node => (await views('DOM.getNodeBoundsInScreen', { nodeId: node.nodeId })).boundsInScreen
  const nodes = async (name, { includeHidden = false } = {}) => {
    const result = []
    for (const node of (await snapshot()).filter(candidate =>
      (className(candidate) === name || attribute(candidate, 'identifier')?.split('::').at(-1) === name) &&
      (includeHidden || attribute(candidate, 'visible') !== 'false'))) {
      const bounds = await rect(node)
      if (bounds.width && bounds.height) result.push({ node, bounds })
    }
    return result
  }
  const native = (name, filter = () => true) => eventually('Native ' + name,
    async () => (await nodes(name)).find(filter), 4000)
  const mouse = async ({ node, bounds }, type, button = 'none') =>
    views('DOM.dispatchMouseEvent', { nodeId: node.nodeId, event: {
      type, x: Math.floor(bounds.width / 2), y: Math.floor(bounds.height / 2),
      button, wheelDirection: 'none',
    } })
  const click = async (target, button = 'left') => {
    await mouse(target, 'mousePressed', button)
    await mouse(target, 'mouseReleased', button)
  }
  const ancestor = async (target, predicate) => {
    const root = (await views('DOM.getDocument')).root
    function find(node, match) {
      if (predicate(node)) match = node
      if (node.nodeId === target.node.nodeId) return match
      for (const child of node.children ?? []) {
        const found = find(child, match)
        if (found) return found
      }
    }
    return find(root)
  }
  const bubbleContentNode = async bubble => {
    const root = await ancestor(bubble, node => className(node) === 'RootView')
    function findClient(node) {
      if (className(node) === 'ClientView') return node
      for (const child of node.children ?? []) {
        const found = findClient(child)
        if (found) return found
      }
    }
    return findClient(root) ?? root
  }
  const rasterTarget = async node => {
    const { data } = await views('DOM.captureView', { nodeId: node.nodeId })
    return Buffer.from(data, 'base64')
  }
  const raster = async (...classes) => {
    const target = await eventually(classes.join(' or '), async () => {
      const candidates = (await Promise.all(classes.map(name => nodes(name)))).flat()
      return candidates[0]
    }, 3500)
    return rasterTarget(target.node)
  }
  const nativeEscape = async target => {
    const widget = await ancestor(target, node => node.nodeName === 'Widget')
    if (!widget) return
    await views('DOM.dispatchKeyEvent', { nodeId: widget.nodeId, event: {
      type: 'keyPressed', keyCode: 27, code: 0x070029, key: 0x0020001b,
      flags: 0, isChar: false,
    } })
  }
  const attach = async url => {
    const { targetId } = await cdp('Target.createTarget', { url, background: true })
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true })
    return { targetId, sessionId }
  }
  const evaluate = async (tab, expression) => {
    const { result, exceptionDetails } = await cdp('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    }, tab.sessionId)
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }
  const activate = tab => cdp('Target.activateTarget', { targetId: tab.targetId })
  const select = css => 'document.querySelector(' + JSON.stringify(css) + ')'
  const element = (css, textValue) => '[...document.querySelectorAll(' + JSON.stringify(css) + ')].find(el=>el.textContent.trim()===' + JSON.stringify(textValue) + ')'
  const press = async (tab, expression) => {
    await eventually(expression, () => evaluate(tab, 'Boolean((' + expression + ') && !(' + expression + ').disabled)'))
    await evaluate(tab, '(' + expression + ').click()')
  }
  const escape = async tab => {
    for (const type of ['rawKeyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', {
      type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
    }, tab.sessionId)
  }
  const screen = await windowCapture(browser.pid)
  const composeMainWindow = async () => {
    const root = (await nodes('BrowserRootView'))[0]
    const strip = (await nodes('VerticalTabStripRegionView'))[0]
    const toolbar = (await nodes('ToolbarView'))[0]
    const bookmarkBar = (await nodes('BookmarkBarView'))[0]
    const content = (await nodes('ContentsWebView'))[0]
    assert.ok(root && strip && toolbar && content, 'Main window Views are unavailable')
    const rel = ({ bounds }) => ({
      x: bounds.x - root.bounds.x, y: bounds.y - root.bounds.y,
      w: bounds.width, h: bounds.height,
    })
    const page = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, story.sessionId)
    const parts = []
    const addPart = async (name, buffer, rect) => {
      const part = path.join(scratch, 'main-window-' + name + '.png')
      await writeFile(part, buffer)
      parts.push(part, String(rect.x), String(rect.y), String(rect.w), String(rect.h))
    }
    const rasterNode = async ({ node }) => {
      const { data } = await views('DOM.captureView', { nodeId: node.nodeId })
      return Buffer.from(data, 'base64')
    }
    await addPart('toolbar', await rasterNode(toolbar), rel(toolbar))
    await addPart('strip', await rasterNode(strip), rel(strip))
    if (bookmarkBar) await addPart('bookmark-bar', await rasterNode(bookmarkBar), rel(bookmarkBar))
    await addPart('page', Buffer.from(page.data, 'base64'), rel(content))
    const swift = path.join(scratch, 'compose.swift')
    await writeFile(swift, `import Foundation
import CoreGraphics
import ImageIO
let args = CommandLine.arguments
let width = Int(args[2])!
let height = Int(args[3])!
let space = CGColorSpaceCreateDeviceRGB()
let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
  space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
let firstUrl = URL(fileURLWithPath: args[4]) as CFURL
let firstSource = CGImageSourceCreateWithURL(firstUrl, nil)!
let firstImage = CGImageSourceCreateImageAtIndex(firstSource, 0, nil)!
let sample = firstImage.cropping(to: CGRect(x: 3, y: 3, width: 1, height: 1))!
var pixel = [UInt8](repeating: 0, count: 4)
pixel.withUnsafeMutableBytes { buffer in
  let sampleCtx = CGContext(data: buffer.baseAddress, width: 1, height: 1, bitsPerComponent: 8,
    bytesPerRow: 4, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  sampleCtx.draw(sample, in: CGRect(x: 0, y: 0, width: 1, height: 1))
}
ctx.setFillColor(red: CGFloat(pixel[0]) / 255, green: CGFloat(pixel[1]) / 255,
  blue: CGFloat(pixel[2]) / 255, alpha: 1)
ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
var i = 4
while i + 4 < args.count {
  let url = URL(fileURLWithPath: args[i]) as CFURL
  let source = CGImageSourceCreateWithURL(url, nil)!
  let image = CGImageSourceCreateImageAtIndex(source, 0, nil)!
  let x = Double(args[i + 1])!, y = Double(args[i + 2])!
  let w = Double(args[i + 3])!, h = Double(args[i + 4])!
  ctx.draw(image, in: CGRect(x: x, y: Double(height) - y - h, width: w, height: h))
  i += 5
}
let output = URL(fileURLWithPath: args[1]) as CFURL
let destination = CGImageDestinationCreateWithURL(output, "public.png" as CFString, 1, nil)!
CGImageDestinationAddImage(destination, ctx.makeImage()!, nil)
CGImageDestinationFinalize(destination)
`)
    const binary = path.join(scratch, 'compose')
    execFileSync('/usr/bin/swiftc', [swift, '-o', binary], { timeout: 30000 })
    const combined = path.join(scratch, 'main-window-composed.png')
    execFileSync(binary, [combined, String(width), String(height), ...parts], { timeout: 30000 })
    return readFile(combined)
  }
  const record = async (mode, name, step, tab) => {
    const filename = mode + '-' + name + '.png'
    const file = path.join(output, filename)
    try {
      const image = await step()
      await delay(150)
      if (Buffer.isBuffer(image)) {
        await writeFile(file, image)
      } else if (tab) {
        const target = typeof tab === 'function' ? tab() : tab
        const { data } = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, target.sessionId)
        await writeFile(file, Buffer.from(data, 'base64'))
      } else screen(file)
      results.push({ mode, surface: name, file: filename })
    } catch (error) {
      await rm(file, { force: true })
      results.push({ mode, surface: name, unavailable: error.message.trim().split('\n').slice(-2).join(' ') })
    }
    console.log(mode, name, results.at(-1).file ? 'captured' : results.at(-1).unavailable)
  }
  const settings = await attach(origin + '/app.html#/settings/customization')
  const initial = (await cdp('Target.getTargets')).targetInfos.find(target =>
    target.type === 'page' &&
    (/^chrome:\/\/(newtab|new-tab-page)\//.test(target.url) ||
     (target.url.startsWith(origin + '/app.html') &&
      !target.url.includes('#/settings'))))
  const home = initial
    ? { targetId: initial.targetId,
        ...(await cdp('Target.attachToTarget', { targetId: initial.targetId, flatten: true })) }
    : await attach(origin + '/app.html#/home')
  await eventually('internal settings', () => evaluate(settings, 'Boolean(chrome.roo && document.body?.innerText.includes("Profile colors"))'))
  await eventually('server health', () => json(serverBase + '/system/health'))
  await evaluate(settings, `(async () => {
    const endpoint = ${JSON.stringify(serverBase + '/providers')};
    const provider = ${JSON.stringify(seed.provider)};
    const headers = {'Content-Type':'application/json'};
    const body = JSON.stringify({...provider,baseUrl:${JSON.stringify(base)},apiKey:'parity-fixture',contextWindow:32000});
    const put = await fetch(endpoint+'/'+provider.id,{method:'PUT',headers,body});
    if (!put.ok) throw new Error('Failed to seed provider: '+put.status);
    const selected = await fetch(endpoint+'/default',{method:'PUT',headers,body:JSON.stringify({providerId:provider.id})});
    if (!selected.ok) throw new Error('Failed to select provider: '+selected.status);
  })()`)
  await cdp('Page.reload', {}, home.sessionId)
  const pages = await evaluate(settings, `(async () => {
    const seed=${JSON.stringify({ pins: seed.pins.map(({ id }) => id), groups: seed.groups, loose: seed.loose })};
    const base=${JSON.stringify(sites)};
    const pages={};
    const create=async (id,pinned=false)=>{
      const tab=await chrome.tabs.create({url:base+'/'+id,pinned,active:false});
      pages[id]=tab.id;
      return tab.id;
    };
    for(const id of seed.pins) await create(id,true);
    for(const group of seed.groups){
      const ids=[];
      for(const tab of group.tabs) ids.push(await create(tab.id));
      const id=await chrome.tabs.group({tabIds:ids});
      await chrome.tabGroups.update(id,{title:group.title,color:group.color,collapsed:false});
    }
    for(const tab of seed.loose) await create(tab.id);
    return pages;
  })()`)
  await eventually('four fixture favicons', () => evaluate(settings, 'chrome.tabs.query({pinned:true}).then(t=>t.length===4&&t.every(x=>x.favIconUrl&&x.status==="complete"))'))
  const storyTarget = await eventually('article target', async () =>
    (await cdp('Target.getTargets')).targetInfos.find(tab => tab.url === sites + '/fieldnotes'))
  const story = { targetId: storyTarget.targetId,
    ...(await cdp('Target.attachToTarget', { targetId: storyTarget.targetId, flatten: true })) }
  const openStory = async () => {
    await evaluate(settings, 'chrome.tabs.update(' + pages.fieldnotes + ',{active:true})')
    await activate(story)
    await eventually('the article is the active tab', () => evaluate(settings,
      'chrome.tabs.query({active:true,lastFocusedWindow:true}).then(rows=>rows[0]?.id===' + pages.fieldnotes + ')'))
  }
  await evaluate(settings, `(async () => {
    const { windowId } = await chrome.tabs.getCurrent();
    const fixtureIds = new Set(${JSON.stringify(Object.values(pages))});
    const utilityTabs = (await chrome.tabs.query({ windowId })).filter(tab => !fixtureIds.has(tab.id));
    await chrome.tabs.move(utilityTabs.map(tab => tab.id), { index: -1 });
  })()`)

  const action = async (which) => {
    const controls = await eventually('the two chat controls', async () => {
      const options = await nodes('PinnedActionToolbarButton')
      const chatButtons = options.filter(({ node }) => ![...walk(node)].some(child =>
        ['DownloadProgressRing', 'DownloadsImageBadge'].includes(className(child))))
      return chatButtons.length >= 2 && chatButtons.sort((a, b) => a.bounds.x - b.bounds.x)
    })
    await click(which === 'roo' ? controls.at(-2) : controls.at(-1))
  }
  const readChat = async () => {
    const { targetInfos } = await cdp('Target.getTargets')
    const panel = targetInfos.find(target => target.url.startsWith(origin + '/sidepanel.html'))
    if (!panel) return null
    const { sessionId } = await cdp('Target.attachToTarget', { targetId: panel.targetId, flatten: true })
    return { sessionId }
  }

  const mode = runMode
  await press(settings, element('fieldset[aria-label="Theme mode"] button', label(theme)))
  await eventually('applied theme', () => evaluate(home,
    'document.documentElement.classList.contains(' + JSON.stringify(theme) + ')' +
    ' && !document.documentElement.hasAttribute("data-roo-look")'))
  assert.equal(await evaluate(settings, `[...document.querySelectorAll("button strong")].some(el => el.textContent === "New" || el.textContent === "Classic") || document.body.innerText.includes("Neutral surfaces and compact controls")`), false, 'The removed New/Classic Look switch must not render')

  await record(mode, 'main-window', async () => {
    try {
      await openStory()
      return await composeMainWindow()
    } catch (error) {
      console.error('main-window composition failed:', error.message)
      throw error
    }
  })
  await record(mode, 'pinned-tiles', async () => {
    await openStory()
    return raster('VerticalTabStripRegionView')
  })
  await record(mode, 'hover-address', async () => {
    await openStory()
    const address = await native('LocationBarView')
    await mouse(address, 'mouseEntered')
    await mouse(address, 'mouseMoved')
    await delay(220)
    const image = await raster('LocationBarView')
    await mouse(address, 'mouseExited')
    return image
  })
  await record(mode, 'homepage', async () => {
    await activate(home)
    await eventually('configured agent and model', () => evaluate(home,
      '(document.body.innerText.includes("Claude Code") && document.body.innerText.includes("Sonnet")) || Boolean(document.querySelector("textarea"))'), 15000)
    await delay(350)
  }, home)
  await record(mode, 'homepage-agent-menu', async () => {
    await activate(home)
    await press(home, select('button[aria-label^="Choose agent or provider"]'))
    await eventually('homepage agent picker', () => evaluate(home,
      'Boolean(' + select('[data-state="open"][data-slot="popover-content"]') + ')'))
  }, home)
  await escape(home)
  const chromiumSettings = await attach('chrome://settings/appearance')
  await record(mode, 'chromium-settings', () => activate(chromiumSettings), chromiumSettings)
  await record(mode, 'roo-settings', () => activate(settings), settings)

  await captureAppearance()
  await captureSettings(chromiumSettings, settings)
  await cdp('Target.closeTarget', { targetId: chromiumSettings.targetId })

  let chat
  await record(mode, 'roo-chat', async () => {
    await openStory()
    await action('roo')
    chat = await eventually('Roo chat', readChat, 5500)
    await eventually('composer', () => evaluate(chat, 'Boolean(document.querySelector("textarea"))'))
    await evaluate(chat, 'document.querySelector("textarea").focus()')
    await cdp('Input.insertText', { text: seed.prompt }, chat.sessionId)
    await press(chat, select('form button[type=submit]'))
    await eventually('mock reply', () => evaluate(chat, 'document.body.innerText.includes(' + JSON.stringify(seed.answer) + ')'), 3500)
  }, () => chat)
  await record(mode, 'roo-agent-model-menu', async () => {
    assert.ok(chat, 'Roo chat is unavailable')
    await press(chat, select('button[aria-label="Choose agent and model"]'))
  }, () => chat)
  await record(mode, 'roo-mention-menu', async () => {
    assert.ok(chat, 'Roo chat is unavailable')
    await escape(chat)
    await evaluate(chat, 'document.querySelector("textarea").focus()')
    await cdp('Input.insertText', { text: '@' }, chat.sessionId)
    await eventually('tab mentions', () => evaluate(chat, 'Boolean(document.querySelector("[data-tab-item]"))'))
  }, () => chat)
  if (chat) {
    await escape(chat)
    await action('roo')
  }

  await record(mode, 'profile-switcher', async () => {
    await openStory()
    await click(await native('kRooProfileMenuAnchor'))
    const bubble = await native('BubbleFrameView')
    const image = await rasterTarget(await bubbleContentNode(bubble))
    await nativeEscape(bubble)
    return image
  })
  await record(mode, 'tab-group-picker', async () => {
    await openStory()
    const groups = await nodes('kTabGroupHeaderElementId')
    assert.ok(groups.length, 'Group header is unavailable')
    await click(groups[0], 'right')
    const bubble = await native('BubbleFrameView')
    const image = await rasterTarget(await bubbleContentNode(bubble))
    await nativeEscape(bubble)
    return image
  })
  await record(mode, 'downloads-bubble', async () => {
    await openStory()
    const id = await evaluate(settings, 'chrome.downloads.download({url:' +
      JSON.stringify(base + '/weekend-plan.txt') + ',filename:"Weekend plan.txt",saveAs:false})')
    await eventually('completed fixture download', () => evaluate(settings,
      'chrome.downloads.search({id:'+id+'}).then(rows=>rows[0]?.state==="complete")'))
    assert.ok((await stat(path.join(downloads, 'Weekend plan.txt'))).isFile())
    let bubble = (await nodes('DownloadBubbleContentsView'))[0]
    if (!bubble) {
      const button = await native('PinnedActionToolbarButton', ({ node }) =>
        [...walk(node)].some(child => ['DownloadProgressRing', 'DownloadsImageBadge'].includes(className(child))))
      await click(button)
      bubble = await native('DownloadBubbleContentsView')
    }
    const image = await rasterTarget(await bubbleContentNode(bubble))
    await nativeEscape(bubble)
    return image
  })

  let aiPill
  await record(mode, 'ai-chat', async () => {
    await openStory()
    await action('ai')
    aiPill = await native('LlmProviderPill')
    const { targetInfos } = await cdp('Target.getTargets')
    const provider = targetInfos.find(target => target.url === 'https://chatgpt.com/')
    if (provider) {
      const { sessionId } = await cdp('Target.attachToTarget', { targetId: provider.targetId, flatten: true })
      await cdp('Page.navigate', { url: base + '/ai-provider?theme=' + theme }, sessionId)
      await eventually('local provider page', () => evaluate({ sessionId }, 'document.title === "Provider fixture"'))
    }
  })
  await record(mode, 'ai-provider-menu', async () => {
    assert.ok(aiPill, 'AI chat is unavailable')
    await click(aiPill)
    await native('MenuItemView')
    return raster('SubmenuView', 'MenuScrollViewContainer')
  })

  async function captureAppearance() {
    for (const [name, css] of [
      ['custom-color', 'input[type=color]'],
      ['intensity', 'input[type=range]'],
      ['feature-switch', '[role=switch]'],
    ]) {
      await record(mode, 'roo-settings-focus-' + name, async () => {
        await activate(settings)
        const control = select(css)
        await evaluate(settings, control + '.scrollIntoView({block:"center"})')
        await cdp('Input.dispatchKeyEvent', {
          type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9,
        }, settings.sessionId)
        await evaluate(settings, control + '.focus({preventScroll:true})')
        assert.equal(await evaluate(settings, 'document.activeElement===' + control), true)
      }, settings)
    }
    const customize = await attach('chrome://customize-chrome-side-panel.top-chrome/')
    try {
      await record(mode, 'chrome-colors', async () => {
        await activate(customize)
        await cdp('Emulation.setDeviceMetricsOverride', {
          width: 360, height: 852, deviceScaleFactor: scale, mobile: false,
        }, customize.sessionId)
        const colors = 'document.querySelector("customize-chrome-app")?.shadowRoot?.querySelector("customize-chrome-appearance")?.shadowRoot?.querySelector("cr-theme-color-picker")'
        await eventually('Customize Chrome color picker', () => evaluate(customize,
          'Boolean(('+colors+')?.checkVisibility())'), 4500)
        await evaluate(customize, '('+colors+').scrollIntoView({block:"start"})')
      }, customize)
    } finally {
      await cdp('Target.closeTarget', { targetId: customize.targetId })
    }
  }

  async function captureSettings(chromium, roo) {
    const controlMetrics = `(() => {
      const controls = [];
      const query = 'input, textarea, select, button[role=switch], [role=checkbox], [role=radio], cr-checkbox, cr-radio-button, cr-slider, cr-toggle, cr-theme-color, .roo-profile-color-swatch, select.md-select';
      function visit(root) {
        for (const element of root.querySelectorAll('*')) {
          if (element.shadowRoot) visit(element.shadowRoot);
          if (!element.matches(query)) continue;
          const { x, y, width, height } = element.getBoundingClientRect();
          if (!width || !height || !element.checkVisibility()) continue;
          const css = getComputedStyle(element);
          controls.push({
            tag: element.localName, type: element.type ?? element.getAttribute('role'),
            label: element.getAttribute('aria-label') ?? element.getAttribute('title') ?? '',
            x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height),
            radius: css.borderRadius, font: css.fontFamily, appearance: css.appearance,
            outline: css.outlineStyle + ' ' + css.outlineWidth,
            scrollbar: css.scrollbarWidth + ' ' + css.scrollbarColor,
            checked: element.checked ?? element.getAttribute('aria-checked') ??
              element.getAttribute('aria-pressed') ?? element.dataset.selected,
          });
        }
      }
      visit(document);
      return controls;
    })()`
    const deepControl = css => `(() => {
      const matches = [];
      function visit(root) {
        matches.push(...root.querySelectorAll(${JSON.stringify(css)}));
        for (const child of root.querySelectorAll('*')) {
          if (child.shadowRoot) visit(child.shadowRoot);
        }
      }
      visit(document);
      return matches.find(element => element.checkVisibility() && !element.disabled);
    })()`
    const focusControls = {
      '/appearance': 'select.md-select',
      '/clearBrowserData': 'cr-checkbox',
      '/security': 'cr-radio-button, [role="radio"]',
      '/manageProfile': 'input:not([type=radio])',
    }
    const config = [
      { tab: chromium, type: 'chromium', url: 'chrome://settings', routes: await evaluate(chromium, `(async () => {
        const { routes } = await import('chrome://settings/settings.js');
        return [...new Set(Object.values(routes).map(route => route.path))].sort();
      })()`) },
      { tab: roo, type: 'roo', url: origin + '/app.html#', routes: seed.settings.roo },
    ]
    for (const { tab, type, url, routes } of config) {
      await activate(tab)
      for (const route of routes) {
        const routeName = route.replace(/^\/settings\//, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase()
        const surface = type + '-settings-' + (routeName || 'overview')
        await record(mode, surface, async () => {
          await cdp('Page.navigate', { url: url + route }, tab.sessionId)
          const ready = type === 'roo'
            ? 'location.hash===' + JSON.stringify('#' + route) + ' && document.body.innerText.trim().length>20'
            : 'location.pathname===' + JSON.stringify(route) +
              ' && Boolean(document.querySelector("settings-ui")?.shadowRoot?.querySelector("settings-main")?.shadowRoot)' +
              ' && (document.querySelector("settings-ui").shadowRoot.querySelector("settings-main").shadowRoot.textContent ?? "").trim().length>20'
          await eventually(route, () => evaluate(tab, ready), 15000)
          if (type === 'chromium') {
            const currentRoute = await evaluate(tab, 'location.pathname')
            if (currentRoute !== route) settingsAudit[surface] = { redirectedTo: currentRoute }
          }
          // Lazy settings modules and navigable dialogs finish after the route
          // and host shadow roots exist. Let the active page mount before the
          // screenshot and control audit.
          await delay(type === 'chromium' && /importdata|resetprofilesettings|clearbrowserdata/i.test(routeName) ? 650 : 350)
          const controls = await evaluate(tab, controlMetrics)
          settingsAudit[surface] = { ...settingsAudit[surface], controls }
        }, tab)
        if (type === 'chromium' && route in focusControls) {
          await record(mode, surface + '-focus', async () => {
            const control = deepControl(focusControls[route])
            await eventually('visible Settings control', () => evaluate(tab, 'Boolean(' + control + ')'), 8000)
            await cdp('Input.dispatchKeyEvent', {
              type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9,
            }, tab.sessionId)
            await evaluate(tab, '(' + control + ').focus()')
            const focused = await evaluate(tab, '(' + control + ').matches(":focus-within")')
            assert.equal(focused, true, 'Settings control did not receive focus')
          }, tab)
        }
      }
    }
    await cdp('Page.navigate', { url: origin + '/app.html#/settings/customization' }, roo.sessionId)
    await openStory()
  }
} finally {
  await writeFile(path.join(output, 'capture-' + runMode + '.json'), JSON.stringify({
    platform, viewport: seed.viewport, settings: settingsAudit, results,
  }, null, 2) + '\n')
  if (cdp) await cdp('Browser.close').catch(() => {})
  for (const socket of sockets) socket.close()
  for (const child of children.reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    await Promise.race([exited, delay(3000)])
  }
  fixture.closeAllConnections()
  fixture.close()
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
}
if (results.some(result => result.unavailable)) process.exitCode = 1
