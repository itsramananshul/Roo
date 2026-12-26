import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createBrowserOutputFileAccess } from '../tools/output-file'
import {
  readDocumentFile,
  resolveReadableDocumentPath,
  setDocumentReadScope,
} from './read-policy'

describe.skipIf(process.platform === 'win32')('a checked document', () => {
  const swapFor = async (path: string, target: string) => {
    await rename(path, `${path}.kept`)
    await symlink(target, path)
  }
  let root: string
  let path: string
  let outside: string

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'document-file-')))
    const workspaceDir = join(root, 'workspace')
    outside = join(root, 'outside')
    await mkdir(join(workspaceDir, 'sub'), { recursive: true })
    await mkdir(outside)
    await writeFile(join(outside, 'note.txt'), 'precious')
    await writeFile(join(workspaceDir, 'sub', 'note.txt'), 'inside')
    await symlink('sub', join(workspaceDir, 'link'))
    const access = createBrowserOutputFileAccess()
    setDocumentReadScope(access, { readOnly: false, workspaceDir })
    path = (await resolveReadableDocumentPath('link/note.txt', access)).path
    expect((await readDocumentFile(path)).toString()).toBe('inside')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('is not read once a link took its place', async () => {
    await swapFor(path, join(outside, 'note.txt'))
    await expect(readDocumentFile(path)).rejects.toThrow('ELOOP')
  })

  // Only macOS can refuse a link further up in the path.
  it.if(process.platform === 'darwin')(
    'is not read once a link took the place of its folder',
    async () => {
      await swapFor(dirname(path), outside)
      await expect(readDocumentFile(path)).rejects.toThrow('ELOOP')
    },
  )
})
