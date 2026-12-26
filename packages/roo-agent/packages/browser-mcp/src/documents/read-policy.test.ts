import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  createBrowserOutputFileAccess,
  recordBrowserOutputFile,
  withBrowserOutputFileAccess,
} from '../tools/output-file'
import {
  downloadsLookup,
  getDownloadsDir,
  resolveReadableDocumentPath,
  setDocumentReadScope,
} from './read-policy'
import { readWindowsDownloadsDir } from './windows-downloads'

const real = { ...downloadsLookup }
let root: string

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'read-policy-')))
})

afterEach(async () => {
  Object.assign(downloadsLookup, real)
  await rm(root, { recursive: true, force: true })
})

describe('the Downloads folder the document tools may read', () => {
  it('is where Windows says it is after the user moved it', async () => {
    const moved = join(root, 'Téléchargements')
    await mkdir(moved)
    await writeFile(join(moved, 'facture.csv'), 'a,b')
    Object.assign(downloadsLookup, {
      platform: 'win32',
      windowsFolder: async () => moved,
    })
    const access = createBrowserOutputFileAccess()
    setDocumentReadScope(access, { readOnly: false })
    const found = await resolveReadableDocumentPath(
      join(moved, 'facture.csv'),
      access,
    )
    expect(found.root).toBe('downloads')
    await writeFile(join(root, 'other.csv'), 'a,b')
    await expect(
      resolveReadableDocumentPath(join(root, 'other.csv'), access),
    ).rejects.toThrow('outside the readable locations')
  })

  it('is noted as the source of what a call makes from its files', async () => {
    const form = join(root, 'form.pdf')
    await writeFile(form, 'pdf')
    Object.assign(downloadsLookup, {
      platform: 'win32',
      windowsFolder: async () => root,
    })
    const access = createBrowserOutputFileAccess()
    setDocumentReadScope(access, { readOnly: false })
    await withBrowserOutputFileAccess(access, async () => {
      await resolveReadableDocumentPath(form, access)
      recordBrowserOutputFile('/out/filled.pdf')
    })
    await withBrowserOutputFileAccess(access, async () => {
      recordBrowserOutputFile('/out/report.pdf')
    })
    const sources = (path: string) =>
      (access.madeFrom.get(path) ?? []).flatMap((call) => [...call])
    expect(sources('/out/filled.pdf')).toEqual([pathToFileURL(form).href])
    expect(sources('/out/report.pdf')).toEqual([])
  })

  it('is ~/Downloads elsewhere, or when Windows does not say', async () => {
    const usual = join(homedir(), 'Downloads')
    Object.assign(downloadsLookup, {
      platform: 'win32',
      windowsFolder: async () => undefined,
    })
    expect(await getDownloadsDir()).toBe(usual)
    Object.assign(downloadsLookup, {
      platform: 'darwin',
      windowsFolder: async () => root,
    })
    expect(await getDownloadsDir()).toBe(usual)
  })

  it.skipIf(process.platform !== 'win32')('asks Windows itself', async () => {
    expect(isAbsolute((await readWindowsDownloadsDir()) ?? '')).toBe(true)
  })
})
