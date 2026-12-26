/**
 * Writes stay in the workspace while code in it replaces names with links.
 *
 * The swapping runs in a process of its own, as the conversation's Python
 * does, so it can land between a tool's check and its write.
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
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { logger } from '../../../src/lib/logger'
import { createEditTool } from '../../../src/tools/filesystem/edit'
import {
  makeFolderWithoutLinks,
  writeWithoutLinks,
} from '../../../src/tools/filesystem/no-links'
import type { FilesystemToolResult } from '../../../src/tools/filesystem/utils'
import { createWriteTool } from '../../../src/tools/filesystem/write'
import {
  ensureSandboxWorkspace,
  sandboxWorkspacePath,
  sandboxWrite,
} from '../../../src/tools/sandbox/workspace'

/** `name` is in turn a file reading "inside" and a link to `outside`. */
const SWAP_FILE = `
  const spare = name + '.spare'
  for (;;) {
    fs.writeFileSync(spare, 'inside')
    fs.renameSync(spare, name)
    fs.symlinkSync(outside, spare)
    fs.renameSync(spare, name)
  }`

/** `name` is in turn an empty folder and a link to `outside`. */
const SWAP_FOLDER = `
  const again = (step) => { try { step() } catch {} }
  for (;;) {
    again(() => fs.rmSync(name, { recursive: true, force: true }))
    again(() => fs.symlinkSync(outside, name))
    again(() => fs.unlinkSync(name))
    again(() => fs.mkdirSync(name))
  }`

describe.skipIf(process.platform === 'win32')('names swapped for links', () => {
  let dir: string
  let workspace: string
  let outside: string
  let log: Mock<typeof logger.error>

  beforeEach(async () => {
    // The tools log each of the many refused calls.
    log = spyOn(logger, 'error').mockImplementation(() => {})
    dir = realpathSync(await mkdtemp(join(tmpdir(), 'no-links-')))
    workspace = join(dir, 'workspace')
    outside = join(dir, 'outside')
    await mkdir(workspace)
    await mkdir(outside)
    await writeFile(join(outside, 'mine.txt'), 'precious')
  })
  afterEach(async () => {
    log.mockRestore()
    await rm(dir, { recursive: true, force: true })
  })

  const outsideIsUntouched = async () =>
    (await readdir(outside)).join() === 'mine.txt' &&
    (await readFile(join(outside, 'mine.txt'), 'utf-8')) === 'precious'

  /** Repeats `call` while `swap` runs, until something changed outside. */
  async function whileSwapping(
    swap: string,
    name: string,
    target: string,
    call: () => Promise<unknown>,
  ): Promise<void> {
    const swapper = Bun.spawn(
      [
        process.execPath,
        '-e',
        `const fs = require('node:fs')
         const name = ${JSON.stringify(name)}
         const outside = ${JSON.stringify(target)}
         fs.writeFileSync(${JSON.stringify(join(dir, 'ready'))}, '')
         ${swap}`,
      ],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    )
    try {
      while (!existsSync(join(dir, 'ready'))) await Bun.sleep(5)
      const end = Date.now() + 700
      while (Date.now() < end && (await outsideIsUntouched())) {
        // Refused calls are fine; only the files outside count.
        await call().catch(() => {})
      }
      expect(swapper.exitCode).toBeNull()
    } finally {
      swapper.kill('SIGKILL')
      await swapper.exited
    }
    expect(await outsideIsUntouched()).toBe(true)
  }

  const run = (tool: unknown, params: Record<string, unknown>) =>
    (
      tool as {
        execute: (params: unknown) => Promise<FilesystemToolResult>
      }
    ).execute(params)

  const writers: [string, (path: string) => Promise<unknown>][] = [
    ['sandbox_write', (path) => sandboxWrite(workspace, path, 'new', false)],
    [
      'sandbox_write (append)',
      (path) => sandboxWrite(workspace, path, 'new', true),
    ],
    [
      'filesystem_write',
      (path) => run(createWriteTool(workspace), { path, content: 'new' }),
    ],
  ]

  it.each(writers)('%s does not follow a swapped file', async (_, write) => {
    await whileSwapping(
      SWAP_FILE,
      join(workspace, 'note.txt'),
      join(outside, 'mine.txt'),
      () => write('note.txt'),
    )
  })

  it('filesystem_edit does not follow a swapped file', async () => {
    const edit = createEditTool(workspace)
    await whileSwapping(
      SWAP_FILE,
      join(workspace, 'note.txt'),
      join(outside, 'mine.txt'),
      () =>
        run(edit, {
          path: 'note.txt',
          old_string: 'inside',
          new_string: 'new',
        }),
    )
  })

  // Only macOS confines code to the workspace, and only it can refuse this.
  describe.if(process.platform === 'darwin')('folders', () => {
    it.each(writers)(
      '%s does not follow a swapped folder',
      async (_, write) => {
        await whileSwapping(SWAP_FOLDER, join(workspace, 'sub'), outside, () =>
          write('sub/mine.txt'),
        )
      },
    )

    it('sandbox_write creates no folder outside', async () => {
      let count = 0
      await whileSwapping(SWAP_FOLDER, join(workspace, 'sub'), outside, () =>
        sandboxWrite(workspace, `sub/new${count++}/note.txt`, 'new', false),
      )
    })

    it('never takes a link for the conversation workspace', async () => {
      const previous = process.env.ROO_DIR
      process.env.ROO_DIR = join(dir, 'state')
      try {
        const id = `conv-${randomUUID()}`
        const root = await ensureSandboxWorkspace(id)
        expect(root).toBe(realpathSync(sandboxWorkspacePath(id)))
        const seen = new Set<string>()
        await whileSwapping(SWAP_FOLDER, root, outside, async () => {
          seen.add(await ensureSandboxWorkspace(id))
        })
        expect([...seen]).toEqual([root])
      } finally {
        if (previous === undefined) delete process.env.ROO_DIR
        else process.env.ROO_DIR = previous
      }
    })

    it('refuses a link as the file, a folder above it or a new folder', async () => {
      await symlink(join(outside, 'mine.txt'), join(workspace, 'file'))
      await symlink(outside, join(workspace, 'folder'))
      for (const path of ['file', 'folder/mine.txt', 'folder/new.txt']) {
        await expect(
          writeWithoutLinks(join(workspace, path), 'new'),
        ).rejects.toThrow('ELOOP')
      }
      await expect(
        makeFolderWithoutLinks(join(workspace, 'folder/a/b')),
      ).rejects.toThrow('ELOOP')
      expect(await outsideIsUntouched()).toBe(true)
    })
  })

  it('creates several folders at once and accepts existing ones', async () => {
    await makeFolderWithoutLinks(join(workspace, 'a/b/c'))
    await makeFolderWithoutLinks(join(workspace, 'a/b/c'))
    await writeWithoutLinks(join(workspace, 'a/b/c/note.txt'), 'new')
    expect(await readFile(join(workspace, 'a/b/c/note.txt'), 'utf-8')).toBe(
      'new',
    )
    await expect(
      makeFolderWithoutLinks(join(workspace, 'a/b/c/note.txt')),
    ).rejects.toThrow()
  })
})
