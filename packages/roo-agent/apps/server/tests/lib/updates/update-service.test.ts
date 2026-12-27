import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createUpdatesRoutes } from '../../../src/api/routes/updates'
import {
  downloadReleaseAsset,
  parseSha256Digest,
  renameWhenFree,
} from '../../../src/lib/updates/asset-download'
import { resolveUpdateRepo } from '../../../src/lib/updates/github-releases'
import {
  STATUS_CACHE_TTL_MS,
  UpdateService,
} from '../../../src/lib/updates/update-service'

const PAYLOAD = new Uint8Array(256 * 1024).map((_, i) => (i * 31) % 251)
const PAYLOAD_SHA = createHash('sha256').update(PAYLOAD).digest('hex')

/** A stand-in for api.github.com and its download host. */
const fake = {
  latestStatus: 200,
  latestHeaders: {} as Record<string, string>,
  release: {} as Record<string, unknown>,
  listBody: [] as unknown[],
  hits: 0,
  downloadBody: PAYLOAD as Uint8Array,
}

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/repos/owner/roo/releases/latest') {
      fake.hits++
      if (fake.latestStatus !== 200) {
        return new Response('{}', {
          status: fake.latestStatus,
          headers: fake.latestHeaders,
        })
      }
      return Response.json(fake.release)
    }
    if (url.pathname === '/repos/owner/roo/releases') {
      return Response.json(fake.listBody)
    }
    if (url.pathname.startsWith('/dl/')) {
      return new Response(fake.downloadBody)
    }
    return new Response('not found', { status: 404 })
  },
})
const API = `http://127.0.0.1:${server.port}`

afterAll(() => server.stop(true))

function release(tag: string, assets: Array<Record<string, unknown>> = []) {
  return {
    tag_name: tag,
    name: `Roo ${tag}`,
    body: '- Faster\n- Better',
    html_url: `https://github.com/owner/roo/releases/tag/${tag}`,
    published_at: '2026-12-01T00:00:00Z',
    draft: false,
    prerelease: false,
    assets,
  }
}

function dmgAsset(
  version: string,
  digest?: string | null,
  size = PAYLOAD.byteLength,
) {
  return {
    name: `Roo-${version}-arm64.dmg`,
    size,
    browser_download_url: `${API}/dl/Roo-${version}-arm64.dmg`,
    // GitHub publishes a digest for every asset; null models an old release.
    digest: digest === undefined ? `sha256:${PAYLOAD_SHA}` : digest,
  }
}

function makeService(
  overrides: Partial<ConstructorParameters<typeof UpdateService>[0]> = {},
) {
  let now = 1_000_000
  const spawned: Array<{
    command: string
    args: string[]
    env: Record<string, string>
  }> = []
  const service = new UpdateService({
    serverVersion: '0.0.169',
    repo: 'owner/roo',
    apiBase: API,
    platform: 'darwin',
    arch: 'arm64',
    updatesDir: mkdtempSync(join(tmpdir(), 'roo-updates-')),
    bundlePath: null,
    allowLoopbackHttp: true,
    spawner: (command, args, env) => spawned.push({ command, args, env }),
    now: () => now,
    env: {},
    ...overrides,
  })
  return {
    service,
    spawned,
    advance: (ms: number) => {
      now += ms
    },
  }
}

beforeEach(() => {
  fake.latestStatus = 200
  fake.latestHeaders = {}
  fake.release = release('v0.0.170', [dmgAsset('0.0.170')])
  fake.listBody = []
  fake.hits = 0
  fake.downloadBody = PAYLOAD
})

describe('update status', () => {
  it('reports a newer release with notes and the matching asset', async () => {
    const { service } = makeService()
    const status = await service.getStatus()
    expect(status.current).toBe('0.0.169')
    expect(status.latest).toBe('0.0.170')
    expect(status.available).toBe(true)
    expect(status.notes).toContain('Faster')
    expect(status.asset?.name).toBe('Roo-0.0.170-arm64.dmg')
    expect(status.error).toBeUndefined()
  })

  it('reports up to date only when GitHub says so', async () => {
    fake.release = release('0.0.169', [dmgAsset('0.0.169')])
    const { service } = makeService()
    expect((await service.getStatus()).available).toBe(false)
  })

  it('caches for an hour and refresh=1 bypasses it', async () => {
    const { service, advance } = makeService()
    await service.getStatus()
    await service.getStatus()
    expect(fake.hits).toBe(1)
    await service.getStatus({ refresh: true })
    expect(fake.hits).toBe(2)
    advance(STATUS_CACHE_TTL_MS - 1)
    await service.getStatus()
    expect(fake.hits).toBe(2)
    advance(2)
    await service.getStatus()
    expect(fake.hits).toBe(3)
  })

  it('shares one GitHub request between concurrent checks', async () => {
    const { service } = makeService()
    await Promise.all([
      service.getStatus(),
      service.getStatus(),
      service.getStatus(),
    ])
    expect(fake.hits).toBe(1)
  })

  it('turns offline into unknown, never up to date', async () => {
    const { service } = makeService({ apiBase: 'http://127.0.0.1:1' })
    const status = await service.getStatus()
    expect(status.available).toBeNull()
    expect(status.latest).toBeNull()
    expect(status.errorKind).toBe('offline')
    expect(status.error).toBeTruthy()
  })

  it('turns a rate limit into unknown and waits for the reset', async () => {
    fake.latestStatus = 403
    fake.latestHeaders = {
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(
        Math.floor((1_000_000 + 30 * 60 * 1000) / 1000),
      ),
    }
    const { service, advance } = makeService()
    const status = await service.getStatus()
    expect(status.available).toBeNull()
    expect(status.errorKind).toBe('rate_limited')
    advance(10 * 60 * 1000)
    await service.getStatus()
    expect(fake.hits).toBe(1)
    advance(21 * 60 * 1000)
    await service.getStatus()
    expect(fake.hits).toBe(2)
  })

  it('falls back to the release list when /latest has nothing', async () => {
    fake.latestStatus = 404
    fake.listBody = [
      { ...release('v0.0.172'), draft: true },
      { ...release('v0.0.171'), prerelease: true },
      release('v0.0.170', [dmgAsset('0.0.170')]),
    ]
    const { service } = makeService()
    const status = await service.getStatus()
    expect(status.latest).toBe('0.0.170')
    expect(status.available).toBe(true)
  })

  it('says no release when the repo has none', async () => {
    fake.latestStatus = 404
    const { service } = makeService()
    const status = await service.getStatus()
    expect(status.available).toBeNull()
    expect(status.errorKind).toBe('no_release')
  })

  it('keeps availability unknown when the installed version is unknown', async () => {
    const { service } = makeService({ serverVersion: '0.0.0-dev' })
    const status = await service.getStatus()
    expect(status.current).toBeNull()
    expect(status.available).toBeNull()
  })

  it('flags a release with no installer for this machine', async () => {
    fake.release = release('v0.0.170', [
      { ...dmgAsset('0.0.170'), name: 'Roo-0.0.170-x64.dmg' },
    ])
    const { service } = makeService()
    const status = await service.getStatus()
    expect(status.available).toBe(true)
    expect(status.asset).toBeNull()
    expect(status.errorKind).toBe('unsupported_platform')
  })

  it('drops a failed install result once Roo is on that version', async () => {
    const updatesDir = mkdtempSync(join(tmpdir(), 'roo-updates-'))
    writeFileSync(
      join(updatesDir, 'last-install.json'),
      JSON.stringify({
        result: 'failed',
        reason: 'could not mount the DMG',
        at: '2026-10-01T00:00:00Z',
      }),
    )
    fake.release = release('v0.0.200', [dmgAsset('0.0.200')])
    const { service } = makeService({
      updatesDir,
      serverVersion: '0.0.200',
    })
    const status = await service.getStatus()
    expect(status.available).toBe(false)
    expect(status.install.lastResult).toBeNull()
  })

  it('drops a failed install result for a version now installed', async () => {
    const updatesDir = mkdtempSync(join(tmpdir(), 'roo-updates-'))
    writeFileSync(
      join(updatesDir, 'last-install.json'),
      JSON.stringify({
        result: 'failed',
        reason: 'could not mount the DMG',
        at: '2026-10-01T00:00:00Z',
        version: '0.0.170',
      }),
    )
    fake.release = release('v0.0.171', [dmgAsset('0.0.171')])
    const { service } = makeService({
      updatesDir,
      serverVersion: '0.0.170',
    })
    const status = await service.getStatus()
    expect(status.available).toBe(true)
    expect(status.install.lastResult).toBeNull()
  })

  it('reads the repo override from the environment', () => {
    expect(resolveUpdateRepo({})).toBe('itsramananshul/Roo')
    expect(resolveUpdateRepo({ ROO_UPDATE_REPO: 'me/fork' })).toBe('me/fork')
    expect(resolveUpdateRepo({ ROO_UPDATE_REPO: 'bad slug/../x' })).toBe(
      'itsramananshul/Roo',
    )
  })
})

describe('download', () => {
  it('verifies size and the GitHub sha256 digest', async () => {
    fake.release = release('v0.0.170', [
      dmgAsset('0.0.170', `sha256:${PAYLOAD_SHA}`),
    ])
    const { service } = makeService()
    const started = await service.startDownload()
    expect(started.download.phase).toBe('downloading')
    await service.waitForDownload()
    const status = await service.getStatus()
    expect(status.asset?.sha256).toBe(PAYLOAD_SHA)
    expect(status.download.phase).toBe('ready')
    expect(status.download.digestVerified).toBe(true)
    expect(status.download.received).toBe(PAYLOAD.byteLength)
  })

  it('refuses to download an installer GitHub published no checksum for', async () => {
    fake.release = release('v0.0.170', [dmgAsset('0.0.170', null)])
    const updatesDir = mkdtempSync(join(tmpdir(), 'roo-updates-'))
    const { service } = makeService({ updatesDir })
    await service.startDownload()
    await service.waitForDownload()
    const status = await service.getStatus()
    expect(status.download.phase).toBe('failed')
    expect(status.download.error).toContain('no SHA-256 checksum')
    expect(readdirSync(updatesDir)).toEqual([])
  })

  it('rejects a file whose digest does not match and leaves nothing behind', async () => {
    const wrong = 'a'.repeat(64)
    fake.release = release('v0.0.170', [dmgAsset('0.0.170', `sha256:${wrong}`)])
    const updatesDir = mkdtempSync(join(tmpdir(), 'roo-updates-'))
    const { service } = makeService({ updatesDir })
    await service.startDownload()
    await service.waitForDownload()
    const status = await service.getStatus()
    expect(status.download.phase).toBe('failed')
    expect(status.download.error).toContain('SHA-256')
    expect(readdirSync(updatesDir)).toEqual([])
  })

  it('rejects a size mismatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-dl-'))
    await expect(
      downloadReleaseAsset({
        asset: {
          name: 'Roo-0.0.170-arm64.dmg',
          size: PAYLOAD.byteLength + 10,
          url: `${API}/dl/x`,
          digest: `sha256:${PAYLOAD_SHA}`,
        },
        directory: dir,
      }),
    ).rejects.toThrow('size mismatch')
    expect(readdirSync(dir)).toEqual([])
  })

  it('reuses an already verified download', async () => {
    fake.release = release('v0.0.170', [
      dmgAsset('0.0.170', `sha256:${PAYLOAD_SHA}`),
    ])
    const updatesDir = mkdtempSync(join(tmpdir(), 'roo-updates-'))
    const first = makeService({ updatesDir })
    await first.service.startDownload()
    await first.service.waitForDownload()
    const second = makeService({ updatesDir })
    const status = await second.service.startDownload()
    expect(status.download.phase).toBe('ready')
    expect(
      readFileSync(join(updatesDir, 'Roo-0.0.170-arm64.dmg')).byteLength,
    ).toBe(PAYLOAD.byteLength)
  })

  it('deletes the installers of earlier updates and nothing else', async () => {
    const updatesDir = mkdtempSync(join(tmpdir(), 'roo-updates-'))
    const other = ['install.log', 'last-install.json', 'Roo notes.dmg', 'x.exe']
    for (const name of [
      'Roo-0.0.168-arm64.dmg',
      'Roo-0.0.169-arm64.dmg.part',
      'Roo-0.0.169-x64-setup.exe',
      ...other,
    ]) {
      writeFileSync(join(updatesDir, name), 'old')
    }
    const { service } = makeService({ updatesDir })
    await service.startDownload()
    await service.waitForDownload()
    expect(readdirSync(updatesDir).sort()).toEqual(
      [...other, 'Roo-0.0.170-arm64.dmg'].sort(),
    )
  })

  it('refuses to download when no update is available', async () => {
    fake.release = release('v0.0.169', [dmgAsset('0.0.169')])
    const { service } = makeService()
    await expect(service.startDownload()).rejects.toThrow()
  })

  it('refuses plain-http download URLs in production mode', async () => {
    const { service } = makeService({ allowLoopbackHttp: false })
    await expect(service.startDownload()).rejects.toThrow('non-HTTPS')
  })

  it('waits for another program to let go of the finished file', async () => {
    const failing = (code: string, times: number) => {
      let calls = 0
      const renameImpl = async () => {
        calls++
        if (calls <= times) throw Object.assign(new Error(code), { code })
      }
      return { renameImpl, delayMs: 0, calls: () => calls }
    }
    const busy = failing('EBUSY', 3)
    await renameWhenFree('a.part', 'a', busy)
    expect(busy.calls()).toBe(4)

    const missing = failing('ENOENT', 1)
    await expect(renameWhenFree('a.part', 'a', missing)).rejects.toThrow(
      'ENOENT',
    )
    expect(missing.calls()).toBe(1)

    const never = failing('EPERM', Number.POSITIVE_INFINITY)
    await expect(renameWhenFree('a.part', 'a', never)).rejects.toThrow('EPERM')
  })

  it('parses GitHub digests', () => {
    expect(parseSha256Digest(`sha256:${PAYLOAD_SHA.toUpperCase()}`)).toBe(
      PAYLOAD_SHA,
    )
    expect(parseSha256Digest('md5:abc')).toBeNull()
    expect(parseSha256Digest(null)).toBeNull()
  })
})

describe('install', () => {
  function fakeBundle(): string {
    const parent = mkdtempSync(join(tmpdir(), 'roo-apps-'))
    const bundle = join(parent, 'Roo.app')
    mkdirSync(join(bundle, 'Contents'), { recursive: true })
    return bundle
  }

  it('is unsupported outside an installed Roo.app', async () => {
    const { service } = makeService({ bundlePath: null })
    const status = await service.getStatus()
    expect(status.install.supported).toBe(false)
    await expect(service.install()).rejects.toThrow('Roo.app')
  })

  it('requires a finished download', async () => {
    const { service } = makeService({ bundlePath: fakeBundle() })
    await expect(service.install()).rejects.toThrow('Download the update')
  })

  it('installs a verified download after GitHub stops answering', async () => {
    for (const failure of [
      { status: 500, headers: {} },
      { status: 403, headers: { 'x-ratelimit-remaining': '0' } },
    ]) {
      fake.latestStatus = 200
      fake.latestHeaders = {}
      fake.release = release('v0.0.170', [
        dmgAsset('0.0.170', `sha256:${PAYLOAD_SHA}`),
      ])
      const bundle = fakeBundle()
      const updatesDir = mkdtempSync(join(tmpdir(), 'roo-updates-'))
      const { service, spawned, advance } = makeService({
        bundlePath: bundle,
        updatesDir,
      })
      await service.startDownload()
      await service.waitForDownload()
      expect((await service.getStatus()).download.phase).toBe('ready')

      advance(61 * 60 * 1000)
      fake.latestStatus = failure.status
      fake.latestHeaders = failure.headers

      const status = await service.getStatus()
      expect(status.error).toBeTruthy()
      expect(status.download.phase).toBe('ready')
      expect(status.available).toBe(true)
      expect(status.latest).toBe('0.0.170')
      expect(status.asset?.name).toBe('Roo-0.0.170-arm64.dmg')

      const again = await service.startDownload()
      expect(again.download.phase).toBe('ready')
      expect(spawned).toHaveLength(0)

      const result = await service.install()
      expect(result.platform).toBe('darwin')
      expect(spawned).toHaveLength(1)
    }
  })

  it('spawns the detached helper with the DMG and bundle on macOS', async () => {
    const bundle = fakeBundle()
    const updatesDir = mkdtempSync(join(tmpdir(), 'roo-updates-'))
    const { service, spawned } = makeService({ bundlePath: bundle, updatesDir })
    await service.startDownload()
    await service.waitForDownload()
    const result = await service.install()
    expect(result.platform).toBe('darwin')
    expect(spawned).toHaveLength(1)
    const [call] = spawned
    if (!call) throw new Error('helper was not spawned')
    expect(call.command).toBe('/bin/bash')
    expect(call.args).toEqual([join(updatesDir, 'roo-install-helper.sh')])
    expect(call.env.ROO_UPDATE_TARGET).toBe(bundle)
    expect(call.env.ROO_UPDATE_VERSION).toBe('0.0.170')
    expect(call.env.ROO_UPDATE_DMG).toBe(
      join(updatesDir, 'Roo-0.0.170-arm64.dmg'),
    )
    // The bundle path must stay off the helper's argv (see the helper header).
    expect(call.args.join(' ')).not.toContain(bundle)
    expect(existsSync(join(updatesDir, 'roo-install-helper.sh'))).toBe(true)
    // The secret for closing Roo: only for this user, and nowhere else.
    const secretFile = join(updatesDir, 'quit-headers')
    const secret = readFileSync(secretFile, 'utf8').match(
      /Secret: (.{64})\n/,
    )?.[1]
    expect(statSync(secretFile).mode & 0o777).toBe(0o600)
    expect(await service.isQuitSecret(secret)).toBe(true)
    expect(JSON.stringify([call, result])).not.toContain(secret as string)
    await service.install()
    expect(await service.isQuitSecret(secret)).toBe(false)
  })

  function fakeWindowsInstall(): string {
    const dir = mkdtempSync(join(tmpdir(), 'roo-win-install-'))
    writeFileSync(join(dir, 'Roo.exe'), '')
    mkdirSync(join(dir, 'server', 'resources'), { recursive: true })
    return dir
  }

  function windowsRelease() {
    fake.release = release('v0.0.170', [
      { ...dmgAsset('0.0.170'), name: 'Roo-0.0.170-x64-setup.exe' },
    ])
  }

  it('is unsupported on Windows outside an installed Roo', async () => {
    windowsRelease()
    const { service } = makeService({
      platform: 'win32',
      arch: 'x64',
      resourcesDir: mkdtempSync(join(tmpdir(), 'roo-not-installed-')),
    })
    const status = await service.getStatus()
    expect(status.install.supported).toBe(false)
    expect(status.asset?.name).toBe('Roo-0.0.170-x64-setup.exe')
  })

  it('finds the Windows install folder from the server resources folder', async () => {
    windowsRelease()
    const dir = fakeWindowsInstall()
    const { service } = makeService({
      platform: 'win32',
      arch: 'x64',
      resourcesDir: join(dir, 'server', 'resources'),
    })
    const status = await service.getStatus()
    expect(status.install.supported).toBe(true)
    expect(status.install.bundlePath).toBe(dir)
  })

  it('starts the Windows helper outside the server and keeps the server up', async () => {
    windowsRelease()
    const dir = fakeWindowsInstall()
    const updatesDir = mkdtempSync(join(tmpdir(), 'roo-updates-'))
    const { service, spawned } = makeService({
      platform: 'win32',
      arch: 'x64',
      installDir: dir,
      updatesDir,
      env: {
        SystemRoot: 'C:\\Windows',
        Path: 'C:\\node',
        ROO_DIR: 'C:\\secret',
        ROO_TRUSTED_ORIGINS: 'chrome-extension://x',
      },
    })
    await service.startDownload()
    await service.waitForDownload()
    const result = await service.install()
    expect(result.platform).toBe('win32')
    expect(spawned).toHaveLength(1)
    const [call] = spawned
    if (!call) throw new Error('helper was not spawned')
    expect(call.command).toBe(
      join(
        'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      ),
    )
    // A relay that starts the helper and exits, so the helper is not in the
    // server's process tree when the launcher kills that tree.
    expect(call.args.join(' ')).toContain('Start-Process')
    expect(call.args.join(' ')).toContain('$env:ROO_UPDATE_HELPER')
    expect(call.env.ROO_UPDATE_HELPER).toBe(
      join(updatesDir, 'roo-install-helper.ps1'),
    )
    expect(call.env.ROO_UPDATE_INSTALLER).toBe(
      join(updatesDir, 'Roo-0.0.170-x64-setup.exe'),
    )
    expect(call.env.ROO_UPDATE_TARGET).toBe(dir)
    expect(call.env.ROO_UPDATE_ALLUSERS).toBeUndefined()
    expect(call.env.ROO_UPDATE_VERSION).toBe('0.0.170')
    // PATH survives (under its canonical name) for the relaunched Roo; the
    // launcher's own settings do not.
    expect(call.env.PATH).toBe('C:\\node')
    expect(call.env.ROO_DIR).toBeUndefined()
    expect(call.env.ROO_TRUSTED_ORIGINS).toBeUndefined()
    expect(existsSync(join(updatesDir, 'roo-install-helper.ps1'))).toBe(true)
  })

  it('records the downloaded version on Windows when a newer release has no installer', async () => {
    windowsRelease()
    const dir = fakeWindowsInstall()
    const updatesDir = mkdtempSync(join(tmpdir(), 'roo-updates-'))
    const { service, spawned } = makeService({
      platform: 'win32',
      arch: 'x64',
      installDir: dir,
      updatesDir,
      env: { SystemRoot: 'C:\\Windows' },
    })
    await service.startDownload()
    await service.waitForDownload()
    fake.release = release('v0.0.171', [])
    const status = await service.getStatus({ refresh: true })
    expect(status.latest).toBe('0.0.171')
    expect(status.asset).toBeNull()
    await service.install()
    expect(spawned).toHaveLength(1)
    expect(spawned[0]?.env.ROO_UPDATE_VERSION).toBe('0.0.170')
  })

  it('refuses an update that the disk has no room for', async () => {
    windowsRelease()
    const dir = fakeWindowsInstall()
    mkdirSync(join(dir, 'browser'))
    writeFileSync(
      join(dir, 'browser', 'big.bin'),
      Buffer.alloc(3 * 1024 * 1024),
    )
    const updatesDir = join(dir, 'updates')
    // 100 MB reserve, 3 MB for the new version, 0.25 MB for the download.
    let free = 103 * 1024 * 1024
    const { service, spawned } = makeService({
      platform: 'win32',
      arch: 'x64',
      installDir: dir,
      updatesDir,
      freeBytes: async () => free,
      env: { SystemRoot: 'C:\\Windows' },
    })
    await expect(service.startDownload()).rejects.toThrow(
      'The update needs 104 MB, and 103 MB is free. Free up another 1 MB',
    )
    expect((await service.getStatus()).download.phase).toBe('idle')
    expect(existsSync(updatesDir)).toBe(false)

    free += 1024 * 1024
    await service.startDownload()
    await service.waitForDownload()
    free = 50 * 1024 * 1024
    await expect(service.install()).rejects.toThrow('Free up another 53 MB')
    expect(spawned).toHaveLength(0)
    free = 103 * 1024 * 1024
    await service.install()
    expect(spawned).toHaveLength(1)
  })

  it('downloads when the free space is unknown', async () => {
    windowsRelease()
    const { service } = makeService({
      platform: 'win32',
      arch: 'x64',
      installDir: fakeWindowsInstall(),
      freeBytes: async () => null,
    })
    await service.startDownload()
    await service.waitForDownload()
    expect((await service.getStatus()).download.phase).toBe('ready')
  })

  it('marks an install under Program Files as all-users', async () => {
    windowsRelease()
    const dir = fakeWindowsInstall()
    const updatesDir = mkdtempSync(join(tmpdir(), 'roo-updates-'))
    const { service, spawned } = makeService({
      platform: 'win32',
      arch: 'x64',
      installDir: dir,
      updatesDir,
      env: {
        SystemRoot: 'C:\\Windows',
        ProgramFiles: dirname(dir),
      },
    })
    await service.startDownload()
    await service.waitForDownload()
    const result = await service.install()
    expect(result.platform).toBe('win32')
    expect(spawned).toHaveLength(1)
    const [call] = spawned
    if (!call) throw new Error('helper was not spawned')
    expect(call.env.ROO_UPDATE_TARGET).toBe(dir)
    expect(call.env.ROO_UPDATE_ALLUSERS).toBe('1')
  })

  it('starts one helper when install is called twice at once', async () => {
    const { service, spawned } = makeService({ bundlePath: fakeBundle() })
    await service.startDownload()
    await service.waitForDownload()
    const [first, second] = await Promise.all([
      service.install(),
      service.install(),
    ])
    expect(spawned).toHaveLength(1)
    expect(second).toEqual(first)
  })

  it('lets a later install run once the first has settled', async () => {
    const { service, spawned } = makeService({ bundlePath: fakeBundle() })
    await expect(service.install()).rejects.toThrow('Download the update')
    await service.startDownload()
    await service.waitForDownload()
    await service.install()
    expect(spawned).toHaveLength(1)
  })
})

describe('routes', () => {
  it('serves status and maps refusals to 409', async () => {
    fake.release = release('v0.0.169', [dmgAsset('0.0.169')])
    const { service } = makeService()
    const app = createUpdatesRoutes({ service })
    const status = await app.request('/status?refresh=1')
    expect(status.status).toBe(200)
    expect(((await status.json()) as { available: boolean }).available).toBe(
      false,
    )
    const download = await app.request('/download', { method: 'POST' })
    expect(download.status).toBe(409)
  })

  it('refuses to install while an agent is busy unless forced', async () => {
    const { service } = makeService()
    const app = createUpdatesRoutes({
      service,
      activity: { isBusy: () => true } as never,
    })
    const busy = await app.request('/install?downloads=stop', {
      method: 'POST',
    })
    expect(busy.status).toBe(409)
    expect(((await busy.json()) as { error: string }).error).toContain('busy')
  })
})
