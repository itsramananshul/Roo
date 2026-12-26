import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { usersDownloadFolder } from '../../src/lib/users-download-folder'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-folder-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Profiles by folder name, with the download folder each has set. */
function folderWith(profiles: Record<string, string | undefined>, closed = '') {
  for (const [name, folder] of Object.entries(profiles)) {
    mkdirSync(join(dir, name), { recursive: true })
    const settings = folder ? { download: { default_directory: folder } } : {}
    writeFileSync(join(dir, name, 'Preferences'), JSON.stringify(settings))
  }
  const session = {
    protocol: {
      Browser: {
        getProfiles: async () => ({
          profiles: Object.keys(profiles).map((directory) => ({
            directory,
            loaded: directory !== closed,
          })),
        }),
      },
    },
  } as unknown as BrowserSession
  return usersDownloadFolder(session, join(dir, '.roo'))
}

it('is the one set in the open profile', async () => {
  expect(await folderWith({ Me: '/files/mine' })).toBe('/files/mine')
  const two = { Me: '/files/mine', Work: '/files/work' }
  expect(await folderWith(two, 'Work')).toBe('/files/mine')
})

it('is unknown when none is set, or two open profiles differ', async () => {
  expect(await folderWith({ Me: undefined })).toBeUndefined()
  expect(await folderWith({ Me: 'not/absolute' })).toBeUndefined()
  expect(
    await folderWith({ Me: '/files/mine', Work: '/files/work' }),
  ).toBeUndefined()
  rmSync(join(dir, 'Me', 'Preferences'))
})
