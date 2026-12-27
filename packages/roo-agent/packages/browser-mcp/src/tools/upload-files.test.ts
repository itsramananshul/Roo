import { describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { missingUploadFiles } from './upload'
import { requestedUploadFiles } from './upload-files'

describe('requestedUploadFiles', () => {
  it('keeps file when files is empty or also given', () => {
    expect(requestedUploadFiles({ file: 'a.txt', files: [] })).toEqual([
      'a.txt',
    ])
    expect(requestedUploadFiles({ file: 'a.txt', files: ['b.txt'] })).toEqual([
      'a.txt',
      'b.txt',
    ])
    expect(requestedUploadFiles({ file: 'a.txt', files: ['a.txt'] })).toEqual([
      'a.txt',
    ])
    expect(requestedUploadFiles({ file: 'a.txt' })).toEqual(['a.txt'])
    expect(requestedUploadFiles({ files: ['b.txt'] })).toEqual(['b.txt'])
    expect(requestedUploadFiles({})).toEqual([])
  })
})

describe('missingUploadFiles', () => {
  it('refuses a file it may not read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-upload-test-'))
    const secret = join(dir, 'secret.txt')
    writeFileSync(secret, 'not for the page')
    chmodSync(secret, 0o000)
    try {
      expect(await missingUploadFiles([secret])).toBe(
        `file(s) not readable on this computer: ${secret}`,
      )
      expect(await missingUploadFiles([join(dir, 'absent.txt')])).toContain(
        'not found on this computer',
      )
    } finally {
      chmodSync(secret, 0o600)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
