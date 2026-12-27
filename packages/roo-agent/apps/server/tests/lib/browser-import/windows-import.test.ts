/**
 * "Import from another browser" on Windows, with synthetic data only: the
 * browser folders under a fake %LOCALAPPDATA% / %APPDATA%, a Local State key
 * "sealed" by a fake DPAPI, and passwords encrypted like Chromium on Windows.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { createCipheriv, randomBytes } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserImportService } from '../../../src/lib/browser-import/browser-import-service'
import { decryptChromiumValueWindows } from '../../../src/lib/browser-import/chromium-crypto'
import { PasswordExportFiles } from '../../../src/lib/browser-import/password-csv'
import { readWindowsChromiumKey } from '../../../src/lib/browser-import/windows-key'
import { writeChromiumProfile } from './fixtures'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const KEY = randomBytes(32)
const SEALED = Buffer.from('fake-dpapi-blob')

/** Encrypts like Chromium on Windows: "v10", AES-256-GCM, nonce, tag. */
function encryptWindows(plain: string, key = KEY, prefix = 'v10') {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([Buffer.from(prefix), nonce, body, cipher.getAuthTag()])
}

function writeWindowsLocalState(
  root: string,
  profiles: Record<string, string>,
) {
  mkdirSync(root, { recursive: true })
  const info_cache = Object.fromEntries(
    Object.entries(profiles).map(([id, name]) => [id, { name }]),
  )
  writeFileSync(
    join(root, 'Local State'),
    JSON.stringify({
      profile: { info_cache },
      os_crypt: {
        encrypted_key: Buffer.concat([Buffer.from('DPAPI'), SEALED]).toString(
          'base64',
        ),
      },
    }),
  )
}

function setup(dpapiAnswer: Buffer | null = KEY) {
  const home = tempDir('roo-win-home-')
  const local = join(home, 'Local')
  const roaming = join(home, 'Roaming')
  const unsealed: Buffer[] = []
  const service = new BrowserImportService({
    home,
    platform: 'win32',
    env: { LOCALAPPDATA: local, APPDATA: roaming },
    keychain: async () => {
      throw new Error('no Keychain on Windows')
    },
    dpapi: async (sealed) => {
      unsealed.push(sealed)
      return sealed.equals(SEALED) ? dpapiAnswer : null
    },
    passwordFiles: new PasswordExportFiles(tempDir('roo-win-pw-'), 60_000),
  })
  return { local, roaming, service, unsealed }
}

const EDGE = ['Microsoft', 'Edge', 'User Data']

describe('Chromium crypto on Windows', () => {
  it('decrypts v10/v11 AES-GCM values and rejects a wrong key or v20', () => {
    expect(decryptChromiumValueWindows(encryptWindows('hunter2'), KEY)).toBe(
      'hunter2',
    )
    expect(
      decryptChromiumValueWindows(encryptWindows('x', KEY, 'v11'), KEY),
    ).toBe('x')
    expect(
      decryptChromiumValueWindows(encryptWindows('x'), randomBytes(32)),
    ).toBeNull()
    expect(
      decryptChromiumValueWindows(encryptWindows('x', KEY, 'v20'), KEY),
    ).toBeNull()
  })

  it('unseals the Local State key through DPAPI', async () => {
    const root = tempDir('roo-win-state-')
    writeWindowsLocalState(root, {})
    expect(await readWindowsChromiumKey(root, async () => KEY)).toEqual(KEY)
    expect(await readWindowsChromiumKey(root, async () => null)).toBeNull()
  })
})

describe('BrowserImportService on Windows', () => {
  it('finds Edge under %LOCALAPPDATA% and Opera under %APPDATA%, never Safari', async () => {
    const { local, roaming, service } = setup()
    const edge = join(local, ...EDGE)
    writeWindowsLocalState(edge, { Default: 'Personal', 'Profile 1': 'Work' })
    writeChromiumProfile(join(edge, 'Default'), {
      bookmarks: { roots: {} },
    })
    writeChromiumProfile(join(edge, 'Profile 1'), {
      bookmarks: { roots: {} },
    })
    writeChromiumProfile(join(roaming, 'Opera Software', 'Opera Stable'), {
      bookmarks: { roots: {} },
    })

    const sources = await service.listSources()
    expect(sources.map((source) => source.id).sort()).toEqual([
      'edge:Default',
      'edge:Profile 1',
      'opera:.',
    ])
    const personal = sources.find((source) => source.id === 'edge:Default')
    expect(personal?.importFolderTitle).toBe(
      'Imported from Microsoft Edge (Personal)',
    )
  })

  it('decrypts Edge passwords with the DPAPI key into the CSV', async () => {
    const { local, service, unsealed } = setup()
    const edge = join(local, ...EDGE)
    writeWindowsLocalState(edge, { Default: 'Personal' })
    writeChromiumProfile(join(edge, 'Default'), {
      logins: [
        {
          url: 'https://site.example/login',
          username: 'ada',
          password: encryptWindows('s3cret'),
        },
        {
          url: 'https://bound.example/',
          username: 'bob',
          password: encryptWindows('nope', KEY, 'v20'),
        },
      ],
    })

    const result = await service.exportPasswords('edge:Default')
    expect(unsealed).toHaveLength(1)
    expect(result.count).toBe(1)
    expect(result.skipped).toBe(1)
    expect(readFileSync(result.files[0] as string, 'utf8')).toBe(
      'name,url,username,password,note\n' +
        'site.example,https://site.example/login,ada,s3cret,\n',
    )
  })

  it('explains App-Bound passwords instead of failing silently', async () => {
    const { local, service } = setup()
    const edge = join(local, ...EDGE)
    writeWindowsLocalState(edge, { Default: 'Personal' })
    writeChromiumProfile(join(edge, 'Default'), {
      logins: [
        {
          url: 'https://bound.example/',
          username: 'bob',
          password: encryptWindows('nope', KEY, 'v20'),
        },
      ],
    })
    await expect(service.exportPasswords('edge:Default')).rejects.toMatchObject(
      { code: 'passwords-protected' },
    )
  })

  it('explains App-Bound passwords even with a blank password row', async () => {
    const { local, service } = setup()
    const edge = join(local, ...EDGE)
    writeWindowsLocalState(edge, { Default: 'Personal' })
    writeChromiumProfile(join(edge, 'Default'), {
      logins: [
        {
          url: 'https://bound.example/',
          username: 'bob',
          password: encryptWindows('nope', KEY, 'v20'),
        },
        { url: 'https://blank.example/', username: '', password: null },
      ],
    })
    await expect(service.exportPasswords('edge:Default')).rejects.toMatchObject(
      { code: 'passwords-protected' },
    )
  })

  it('says there are no passwords when every row is blank', async () => {
    const { local, service } = setup()
    const edge = join(local, ...EDGE)
    writeWindowsLocalState(edge, { Default: 'Personal' })
    writeChromiumProfile(join(edge, 'Default'), {
      logins: [
        { url: 'https://a.example/', username: 'a', password: null },
        { url: 'https://b.example/', username: 'b', password: Buffer.alloc(0) },
      ],
    })
    await expect(service.exportPasswords('edge:Default')).rejects.toMatchObject(
      { code: 'no-passwords' },
    )
  })

  it('reports a key Windows would not unseal', async () => {
    const { local, service } = setup(null)
    const edge = join(local, ...EDGE)
    writeWindowsLocalState(edge, { Default: 'Personal' })
    writeChromiumProfile(join(edge, 'Default'), {
      logins: [
        {
          url: 'https://site.example/',
          username: 'ada',
          password: encryptWindows('s3cret'),
        },
      ],
    })
    await expect(service.exportPasswords('edge:Default')).rejects.toMatchObject(
      { code: 'keychain-denied' },
    )
  })
})
