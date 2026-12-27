import { describe, expect, it } from 'bun:test'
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
