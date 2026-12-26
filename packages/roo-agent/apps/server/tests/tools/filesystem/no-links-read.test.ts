/**
 * Reads stay in the workspace while code in it replaces names with links.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  spyOn,
} from 'bun:test'
import { realpathSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { logger } from '../../../src/lib/logger'
import { loadCode } from '../../../src/tools/compute/checker'
import { attachPngs } from '../../../src/tools/compute/result'
import { createGrepTool } from '../../../src/tools/filesystem/grep'
import { createLsTool } from '../../../src/tools/filesystem/ls'
import { createReadTool } from '../../../src/tools/filesystem/read'
import {
  type FilesystemToolResult,
  walkFiles,
} from '../../../src/tools/filesystem/utils'
import { sandboxPathResolver } from '../../../src/tools/sandbox/operations'
import { sandboxList, sandboxRead } from '../../../src/tools/sandbox/workspace'
import { SWAP_FILE, SWAP_FULL_FOLDER, whileSwapping } from './swapping'

describe.skipIf(process.platform === 'win32')('reads of swapped names', () => {
  let dir: string
  let workspace: string
  let outside: string
  let log: Mock<typeof logger.error>

  beforeEach(async () => {
    // The tools log each of the many refused calls.
    log = spyOn(logger, 'error').mockImplementation(() => {})
    dir = realpathSync(await mkdtemp(join(tmpdir(), 'no-links-read-')))
    workspace = join(dir, 'workspace')
    outside = join(dir, 'outside')
    await mkdir(join(workspace, 'sub'), { recursive: true })
    await mkdir(outside)
    for (const name of ['note.txt', 'sub/note.txt', 'sub/plot.png']) {
      await writeFile(join(workspace, name), 'inside')
    }
    // Eight letters, so the size alone tells it from "inside", too.
    for (const name of ['note.txt', 'plot.png', 'private-name.txt']) {
      await writeFile(join(outside, name), 'precious')
    }
  })
  afterEach(async () => {
    log.mockRestore()
    await rm(dir, { recursive: true, force: true })
  })

  const run = async (tool: unknown, params: Record<string, unknown>) => {
    const { text, isError } = await (
      tool as { execute: (params: unknown) => Promise<FilesystemToolResult> }
    ).execute(params)
    if (isError) throw new Error(text)
    return text
  }
  const images = async (path: string) =>
    (await attachPngs(workspace, [join(workspace, path)]))
      .map(({ data }) => Buffer.from(data, 'base64').toString())
      .join()

  /** Nothing `read` returns may be from outside; inside must still work. */
  async function expectInsideOnly(
    swap: string,
    name: string,
    target: string,
    read: () => Promise<string>,
  ): Promise<void> {
    const before = await read()
    expect(before).toMatch(INSIDE)
    let leaked = ''
    await whileSwapping(
      {
        swap,
        name: join(workspace, name),
        outside: target,
        readyFile: join(dir, 'ready'),
      },
      async () => {
        const text = await read()
        if (OUTSIDE.test(text)) leaked = text
      },
      () => leaked !== '',
    )
    expect(leaked).toBe('')
  }
  const INSIDE = /inside|note\.txt/
  const OUTSIDE = /precious|private-name|\(8 ?B|\(8 bytes/

  const file: [string, () => Promise<string>][] = [
    ['sandbox_read', () => sandboxRead(workspace, 'note.txt')],
    ['sandbox_list', () => sandboxList(workspace, '.', false)],
    [
      'code_check',
      () =>
        loadCode(
          { language: 'python', file: 'note.txt', tests: [] },
          workspace,
          {},
        ),
    ],
    [
      'filesystem_read',
      () => run(createReadTool(workspace), { path: 'note.txt' }),
    ],
    ['filesystem_ls', () => run(createLsTool(workspace), {})],
  ]
  it.each(file)('%s does not follow a swapped file', async (_, read) => {
    await expectInsideOnly(
      SWAP_FILE,
      'note.txt',
      join(outside, 'note.txt'),
      read,
    )
  })

  // Only macOS confines code to the workspace, and only it can refuse this.
  const folder: [string, () => Promise<string>][] = [
    ['sandbox_read', () => sandboxRead(workspace, 'sub/note.txt')],
    ['sandbox_list', () => sandboxList(workspace, 'sub', false)],
    ['sandbox_list (recursive)', () => sandboxList(workspace, '.', true)],
    [
      'code_check',
      () =>
        loadCode(
          { language: 'python', file: 'sub/note.txt', tests: [] },
          workspace,
          {},
        ),
    ],
    ['python and plot images', () => images('sub/plot.png')],
    [
      'filesystem_read',
      () => run(createReadTool(workspace), { path: 'sub/note.txt' }),
    ],
    [
      'filesystem_grep',
      () =>
        run(createGrepTool(workspace), { path: 'sub/note.txt', pattern: '.' }),
    ],
    ['filesystem_ls', () => run(createLsTool(workspace), { path: 'sub' })],
  ]
  it.if(process.platform === 'darwin').each(folder)(
    '%s does not follow a swapped folder',
    async (_, read) => {
      await expectInsideOnly(SWAP_FULL_FOLDER, 'sub', outside, read)
    },
  )

  // filesystem_find and filesystem_grep walk a folder they checked before.
  it.if(process.platform === 'darwin')(
    'walks no folder that became a link since it was checked',
    async () => {
      const sub = join(workspace, 'sub')
      const walk = async () => {
        const paths: string[] = []
        for await (const file of walkFiles(sub, sub)) paths.push(file.path)
        return paths.sort()
      }
      expect(await walk()).toEqual(['note.txt', 'plot.png'])
      await rename(sub, `${sub}.kept`)
      await symlink(outside, sub)
      expect(await walk()).toEqual([])
    },
  )

  it('attaches no image through a link leading outside', async () => {
    await symlink(join(outside, 'plot.png'), join(workspace, 'link.png'))
    expect(await images('link.png')).toBe('')
    expect(await attachPngs(workspace, [join(outside, 'plot.png')])).toEqual([])
  })

  it('still follows links that stay in the workspace', async () => {
    await symlink('sub', join(workspace, 'folder'))
    await symlink('sub/note.txt', join(workspace, 'file.txt'))
    expect(await sandboxRead(workspace, 'file.txt')).toBe('inside')
    expect(await sandboxRead(workspace, 'folder/note.txt')).toBe('inside')
    expect(await sandboxList(workspace, 'folder', false)).toContain(
      'sub/note.txt (6 bytes)',
    )
    expect(await images('folder/plot.png')).toBe('inside')
    expect(
      await run(createReadTool(workspace), { path: 'file.txt' }),
    ).toContain('inside')
    const listing = await run(createLsTool(workspace), {})
    expect(listing).toContain('file.txt (6B)')
    expect(await run(createLsTool(workspace), { path: 'folder' })).toContain(
      'note.txt (6B)',
    )
    expect(
      await run(createGrepTool(workspace), { path: 'folder', pattern: 'ins' }),
    ).toContain('note.txt:1:inside')
  })

  it('follows links anywhere in full access', async () => {
    const anywhere = sandboxPathResolver({ fullAccess: true })
    await symlink(outside, join(workspace, 'folder'))
    await symlink(join(outside, 'plot.png'), join(workspace, 'link.png'))
    expect(
      await sandboxRead(workspace, 'folder/note.txt', 0, undefined, anywhere),
    ).toBe('precious')
    expect(await sandboxList(workspace, 'folder', false, anywhere)).toContain(
      'private-name.txt (8 bytes)',
    )
    await expect(
      sandboxRead(workspace, 'folder', 0, undefined, anywhere),
    ).rejects.toThrow('folder is a directory; use sandbox_list.')
    expect(
      await loadCode(
        { language: 'python', file: 'folder/note.txt', tests: [] },
        workspace,
        { fullAccess: true },
      ),
    ).toBe('precious')
    expect(
      await attachPngs(workspace, [join(workspace, 'link.png')], true),
    ).toHaveLength(1)
  })
})
