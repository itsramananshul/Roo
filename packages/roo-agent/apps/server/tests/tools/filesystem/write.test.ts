import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { FilesystemToolResult } from '../../../src/tools/filesystem/utils'
import { createWriteTool } from '../../../src/tools/filesystem/write'

let tmpDir: string
let exec: (params: Record<string, unknown>) => Promise<FilesystemToolResult>

beforeEach(async () => {
  tmpDir = join(
    tmpdir(),
    `fs-write-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  )
  await mkdir(tmpDir, { recursive: true })
  const tool = createWriteTool(tmpDir)
  // biome-ignore lint/suspicious/noExplicitAny: test helper
  exec = (params) => (tool as any).execute(params)
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

describe('filesystem_write', () => {
  it('creates a new file', async () => {
    const result = await exec({ path: 'new.txt', content: 'hello world' })
    expect(result.isError).toBeUndefined()
    expect(result.text).toContain('Wrote')
    expect(result.text).toContain('bytes')

    const content = await readFile(join(tmpDir, 'new.txt'), 'utf-8')
    expect(content).toBe('hello world')
  })

  it('does not write outside through a link to a missing file', async () => {
    const outside = `${tmpDir}-outside.txt`
    await symlink(outside, join(tmpDir, 'link.txt'))
    const result = await exec({ path: 'link.txt', content: 'escaped' })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('outside the selected workspace')
    expect(await Bun.file(outside).exists()).toBe(false)
  })

  it('creates the missing file a link in the workspace leads to', async () => {
    await symlink('AGENTS.md', join(tmpDir, 'CLAUDE.md'))
    const result = await exec({ path: 'CLAUDE.md', content: 'rules' })
    expect(result.isError).toBeUndefined()
    expect(await readFile(join(tmpDir, 'AGENTS.md'), 'utf-8')).toBe('rules')
    expect((await lstat(join(tmpDir, 'CLAUDE.md'))).isSymbolicLink()).toBe(true)
  })

  it('overwrites an existing file', async () => {
    const filePath = join(tmpDir, 'exists.txt')
    await Bun.write(filePath, 'old content')

    const result = await exec({ path: 'exists.txt', content: 'new content' })
    expect(result.isError).toBeUndefined()

    const content = await readFile(filePath, 'utf-8')
    expect(content).toBe('new content')
  })

  it('creates parent directories automatically', async () => {
    const result = await exec({ path: 'a/b/c/deep.txt', content: 'deep' })
    expect(result.isError).toBeUndefined()

    const content = await readFile(join(tmpDir, 'a/b/c/deep.txt'), 'utf-8')
    expect(content).toBe('deep')
  })

  it('writes empty content', async () => {
    const result = await exec({ path: 'empty.txt', content: '' })
    expect(result.isError).toBeUndefined()

    const info = await stat(join(tmpDir, 'empty.txt'))
    expect(info.size).toBe(0)
  })

  it('reports byte count correctly for UTF-8', async () => {
    const content = 'héllo wörld 🌍'
    const result = await exec({ path: 'utf8.txt', content })
    const expectedBytes = Buffer.byteLength(content, 'utf-8')
    expect(result.text).toContain(`${expectedBytes} bytes`)
  })

  it('writes multiline content', async () => {
    const content = 'line 1\nline 2\nline 3'
    await exec({ path: 'multi.txt', content })

    const written = await readFile(join(tmpDir, 'multi.txt'), 'utf-8')
    expect(written).toBe(content)
  })

  it('rejects absolute paths', async () => {
    const absPath = join(tmpDir, 'absolute.txt')
    const result = await exec({ path: absPath, content: 'abs content' })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('relative to the selected workspace')
  })

  it('rejects traversal outside the workspace', async () => {
    const outsideDir = join(
      tmpdir(),
      `fs-write-outside-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    )
    await mkdir(outsideDir, { recursive: true })
    try {
      const result = await exec({
        path: `../${basename(outsideDir)}/escape.txt`,
        content: 'escape',
      })
      expect(result.isError).toBe(true)
      expect(result.text).toContain('outside the selected workspace')
    } finally {
      await rm(outsideDir, { recursive: true, force: true })
    }
  })

  it('rejects writes below symlinked parents outside the workspace', async () => {
    const outsideDir = join(
      tmpdir(),
      `fs-write-symlink-outside-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    )
    await mkdir(outsideDir, { recursive: true })
    try {
      await symlink(outsideDir, join(tmpDir, 'outside-link'))
      const result = await exec({
        path: 'outside-link/new.txt',
        content: 'escape',
      })
      expect(result.isError).toBe(true)
      expect(result.text).toContain('outside the selected workspace')
    } finally {
      await rm(outsideDir, { recursive: true, force: true })
    }
  })
})

describe.if(process.platform === 'win32')(
  'filesystem_write names (Windows)',
  () => {
    // NUL throws the text away, `name:x` hides it in a stream of `name`, and
    // other programs cannot open a name that ends in a dot or a space.
    it.each([
      'NUL',
      'sub/nul',
      'notes.txt:draft',
      'report.',
      'report ',
      'a./b.txt',
    ])('refuses %p instead of reporting it written', async (path) => {
      const result = await exec({ path, content: 'hello' })
      expect(result.isError).toBe(true)
      expect(result.text).toContain('Windows cannot')
      expect(await readdir(tmpDir)).toEqual([])
    })

    it('still writes names that only look special', async () => {
      for (const path of [
        '.gitignore',
        'nullable.ts',
        'a.b.txt',
        './sub/x.txt',
      ]) {
        expect((await exec({ path, content: 'hello' })).isError).toBeUndefined()
        expect(await readFile(join(tmpDir, path), 'utf-8')).toBe('hello')
      }
    })
  },
)
