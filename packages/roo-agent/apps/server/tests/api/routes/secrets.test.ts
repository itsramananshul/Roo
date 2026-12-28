import { afterEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecretsRoutes } from '../../../src/api/routes/secrets'
import {
  fileKeyProvider,
  SecretVault,
} from '../../../src/lib/vault/secret-vault'
import { StorageStateStore } from '../../../src/lib/vault/storage-state'
import { TotpStore } from '../../../src/lib/vault/totp-store'

const KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function app(existingDir?: string) {
  const dir = existingDir ?? mkdtempSync(join(tmpdir(), 'roo-secrets-routes-'))
  if (!existingDir) dirs.push(dir)
  const vault = new SecretVault(fileKeyProvider(dir))
  const totp = new TotpStore(dir, vault)
  const states = new StorageStateStore(dir, vault)
  return {
    dir,
    routes: createSecretsRoutes({
      totp: () => totp,
      storageStates: () => states,
    }),
    states,
    totp,
  }
}

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

describe('/secrets', () => {
  it('starts with two-factor codes off and never returns keys', async () => {
    const { routes } = app()
    const initial = await routes.request('/totp')
    expect(initial.headers.get('cache-control')).toBe('no-store')
    expect(await initial.json()).toEqual({ enabled: false, entries: [] })

    const on = await routes.request('/totp/settings', {
      ...json({ enabled: true }),
      method: 'PUT',
    })
    expect((await on.json()).enabled).toBe(true)

    const added = await routes.request(
      '/totp',
      json({ site: 'github.com', key: KEY }),
    )
    expect(added.status).toBe(201)
    const body = await added.text()
    expect(body).not.toContain(KEY)
    const id = JSON.parse(body).entry.id

    const listed = await (await routes.request('/totp')).text()
    expect(listed).toContain('github.com')
    expect(listed).not.toContain(KEY)

    const removed = await routes.request(`/totp/${id}`, { method: 'DELETE' })
    expect((await removed.json()).entries).toEqual([])
  })

  it('says where a damaged key file is until the user deletes it', async () => {
    const { routes, dir } = app()
    const settings = async () => (await routes.request('/totp')).json()
    const path = join(dir, 'totp.json')
    const text = '{"enabled": true, "entr'
    writeFileSync(path, text)
    expect(await settings()).toEqual({
      enabled: false,
      entries: [],
      damagedFiles: [path],
    })

    const on = await routes.request('/totp/settings', {
      ...json({ enabled: true }),
      method: 'PUT',
    })
    const { damagedFiles } = await on.json()
    expect(damagedFiles).toHaveLength(1)
    expect(damagedFiles[0]).toStartWith(`${path}.corrupt-`)
    expect(readFileSync(damagedFiles[0], 'utf8')).toBe(text)
    expect(await settings()).toEqual({
      enabled: true,
      entries: [],
      damagedFiles,
    })

    rmSync(damagedFiles[0])
    expect(await settings()).toEqual({ enabled: true, entries: [] })
  })

  it('sets a damaged encryption key aside and lets new entries be saved again', async () => {
    const { routes, dir } = app()
    const path = join(dir, 'vault.key')
    writeFileSync(path, 'too short')
    const added = await routes.request(
      '/totp',
      json({ site: 'github.com', key: KEY }),
    )
    expect(added.status).toBe(201)
    const body = (await added.json()) as {
      entry: { id: string; site: string }
      settings: { entries: Array<{ site: string }>; lockedFiles?: string[] }
    }
    const kept = body.settings.lockedFiles?.find((file) =>
      file.startsWith(`${path}.corrupt-`),
    )
    expect(kept).toBeDefined()
    expect(readFileSync(kept ?? '', 'utf8')).toBe('too short')
    expect(body.settings.entries.map((entry) => entry.site)).toEqual([
      'github.com',
    ])
    expect(existsSync(path)).toBe(true)
    const listed = (await (await routes.request('/totp')).json()) as {
      entries: Array<{ site: string }>
      lockedFiles?: string[]
    }
    expect(listed.entries.map((entry) => entry.site)).toEqual(['github.com'])
    expect(listed.lockedFiles).toContain(kept)
  })

  it('reports a missing key, keeps old encrypted files aside and saves new entries again', async () => {
    const first = app()
    const { dir } = first
    await first.routes.request('/totp', json({ site: 'github.com', key: KEY }))
    await first.totp.setEnabled(true)
    await first.states.save('Example login', {
      version: 1,
      url: 'https://example.com/home',
      origin: 'https://example.com',
      cookies: [],
      localStorage: [],
      sessionStorage: [],
    })
    const totpPath = join(dir, 'totp.json')
    const statesDir = join(dir, 'storage-states')
    const savedTotp = readFileSync(totpPath, 'utf8')
    const savedStates = readdirSync(statesDir)
    const keyPath = join(dir, 'vault.key')
    rmSync(keyPath)

    // New stores on the folder have no key from before the file went away.
    const { routes } = app(dir)
    type Settings = {
      enabled: boolean
      entries: Array<{ site: string }>
      damagedFiles?: string[]
      lockedFiles?: string[]
      keyProblem?: { reason: string; message: string }
    }
    const settings = async () =>
      (await (await routes.request('/totp')).json()) as Settings
    const listed = await settings()
    expect(listed.entries).toEqual([])
    // The files are healthy: only the key is named, with its place.
    expect(listed.damagedFiles).toBeUndefined()
    expect(listed.lockedFiles).toBeUndefined()
    expect(listed.keyProblem?.reason).toBe('missing')
    expect(listed.keyProblem?.message).toContain(keyPath)
    expect(listed.keyProblem?.message).toContain('missing')
    expect(listed.keyProblem?.message).toContain('still there')
    const states = await routes.request('/storage-states')
    expect(await states.json()).toEqual({ states: [] })
    // Looking moves nothing and makes no key.
    expect(existsSync(keyPath)).toBe(false)
    expect(readFileSync(totpPath, 'utf8')).toBe(savedTotp)
    expect(readdirSync(statesDir)).toEqual(savedStates)

    const added = await routes.request(
      '/totp',
      json({ site: 'new.example', key: KEY }),
    )
    expect(added.status).toBe(201)
    expect(existsSync(keyPath)).toBe(true)
    const after = await settings()
    expect(after.enabled).toBe(true)
    expect(after.entries.map((entry) => entry.site)).toEqual(['new.example'])
    const kept = (part: string) =>
      after.lockedFiles?.find((file) => file.includes(part)) ?? ''
    expect(after.damagedFiles).toBeUndefined()
    expect(after.keyProblem).toBeUndefined()
    expect(readFileSync(kept('totp.json.corrupt-'), 'utf8')).toBe(savedTotp)
    expect(readdirSync(kept('storage-states.corrupt-'))).toEqual(savedStates)
  })

  it('shows everything again once a missing key file is put back', async () => {
    const { dir, routes: before } = app()
    await before.request('/totp', json({ site: 'github.com', key: KEY }))
    const keyPath = join(dir, 'vault.key')
    const backup = readFileSync(keyPath, 'utf8')
    rmSync(keyPath)
    const { routes, totp } = app(dir)
    await routes.request('/totp')
    await routes.request('/totp/settings', {
      ...json({ enabled: true }),
      method: 'PUT',
    })
    writeFileSync(keyPath, backup)
    const listed = (await (await routes.request('/totp')).json()) as {
      entries: Array<{ id: string; site: string }>
    }
    expect(listed.entries.map((entry) => entry.site)).toEqual(['github.com'])
    const { code } = await totp.currentCode(listed.entries[0]?.id ?? '')
    expect(code).toMatch(/^\d{6}$/)
  })

  it('rejects a bad setup key with a readable error', async () => {
    const { routes } = app()
    const response = await routes.request(
      '/totp',
      json({ site: 'github.com', key: 'abc' }),
    )
    expect(response.status).toBe(400)
    expect((await response.json()).error).toMatch(/setup key|Base32/)
  })

  it('lists and deletes saved sessions without their contents', async () => {
    const { routes, states } = app()
    const saved = await states.save('demo', {
      version: 1,
      url: 'https://example.com/cb#access_token=FAKE-TOKEN',
      origin: 'https://example.com',
      cookies: [],
      localStorage: [['k', 'very-private']],
      sessionStorage: [],
    })
    const listed = await (await routes.request('/storage-states')).text()
    expect(listed).toContain(saved.id)
    expect(listed).not.toContain('very-private')
    expect(listed).not.toContain('FAKE-TOKEN')
    const removed = await routes.request(`/storage-states/${saved.id}`, {
      method: 'DELETE',
    })
    expect(await removed.json()).toEqual({ states: [] })
    expect(
      (await routes.request('/storage-states/nope', { method: 'DELETE' }))
        .status,
    ).toBe(404)
  })
})
