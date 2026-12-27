import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createGrepTool } from '../../../src/tools/filesystem/grep'
import { LongLineSearch } from '../../../src/tools/filesystem/long-line-search'
import {
  type FilesystemToolResult,
  MAX_GREP_FILE_SIZE,
} from '../../../src/tools/filesystem/utils'

let tmpDir: string
let exec: (params: Record<string, unknown>) => Promise<FilesystemToolResult>

// Tool output uses the host separator; assertions read a POSIX spelling so the
// same expectations hold on Windows.
function slashes(text: string): string {
  return text.replaceAll('\\', '/')
}

beforeEach(async () => {
  tmpDir = join(
    tmpdir(),
    `fs-grep-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  )
  await mkdir(tmpDir, { recursive: true })
  const tool = createGrepTool(tmpDir)
  // biome-ignore lint/suspicious/noExplicitAny: test helper
  exec = (params) => (tool as any).execute(params)
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

/** One long line on which `SLOW_PATTERN` needs minutes. */
const MINIFIED = 'const a=1;'.repeat(20_000)
const SLOW_PATTERN = 'const.*=.*require'

async function createTestFiles() {
  await mkdir(join(tmpDir, 'src'), { recursive: true })
  await mkdir(join(tmpDir, 'lib'), { recursive: true })
  await writeFile(
    join(tmpDir, 'src', 'main.ts'),
    'import { foo } from "./utils"\nconst bar = foo()\nconsole.log(bar)',
  )
  await writeFile(
    join(tmpDir, 'src', 'utils.ts'),
    'export function foo() {\n  return 42\n}',
  )
  await writeFile(
    join(tmpDir, 'lib', 'helper.js'),
    'function helper() {\n  return "help"\n}',
  )
  await writeFile(
    join(tmpDir, 'readme.md'),
    '# Project\nThis is a project with foo and bar',
  )
}

/** Makes a file unreadable, as another program holding it open does on Windows. */
async function lockFile(path: string): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') {
    await chmod(path, 0)
    return async () => await chmod(path, 0o600)
  }
  const holder = Bun.spawn(
    [
      'powershell.exe',
      '-NoProfile',
      '-Command',
      `$f=[IO.File]::Open('${path}','Open','ReadWrite','None'); 'held'; Start-Sleep 15`,
    ],
    { stdout: 'pipe', windowsHide: true },
  )
  await holder.stdout.getReader().read()
  return async () => {
    holder.kill()
    await holder.exited
  }
}

describe('filesystem_grep', () => {
  it('finds matches across files', async () => {
    await createTestFiles()
    const result = await exec({ pattern: 'foo' })
    expect(result.isError).toBeUndefined()
    expect(slashes(result.text)).toContain('src/main.ts')
    expect(slashes(result.text)).toContain('src/utils.ts')
  })

  it('returns line numbers', async () => {
    await createTestFiles()
    const result = await exec({ pattern: 'foo' })
    expect(result.text).toMatch(/\d+/)
  })

  it('supports case-insensitive search', async () => {
    await writeFile(
      join(tmpDir, 'test.txt'),
      'Hello World\nhello world\nHELLO WORLD',
    )
    const result = await exec({ pattern: 'hello', ignore_case: true })
    expect(result.text).toContain('Hello World')
    expect(result.text).toContain('hello world')
    expect(result.text).toContain('HELLO WORLD')
  })

  it('supports literal string search', async () => {
    await writeFile(join(tmpDir, 'test.txt'), 'foo.bar()\nfooXbar()\nfoo bar')
    const result = await exec({ pattern: 'foo.bar()', literal: true })
    expect(result.text).toContain('foo.bar()')
    expect(result.text).not.toContain('fooXbar()')
  })

  it('supports glob filtering', async () => {
    await createTestFiles()
    const result = await exec({ pattern: 'function', glob: '*.ts' })
    expect(result.text).toContain('utils.ts')
    expect(result.text).not.toContain('helper.js')
  })

  it('supports context lines', async () => {
    await writeFile(
      join(tmpDir, 'ctx.txt'),
      'line 1\nline 2\nmatch here\nline 4\nline 5',
    )
    const result = await exec({ pattern: 'match here', context: 1 })
    expect(result.text).toContain('line 2')
    expect(result.text).toContain('match here')
    expect(result.text).toContain('line 4')
  })

  it('limits results', async () => {
    await writeFile(
      join(tmpDir, 'many.txt'),
      Array.from({ length: 200 }, (_, i) => `match line ${i}`).join('\n'),
    )
    const result = await exec({ pattern: 'match', limit: 5 })
    expect(result.text).toContain('limit=10')
  })

  it('returns no matches message', async () => {
    await writeFile(join(tmpDir, 'test.txt'), 'hello world')
    const result = await exec({ pattern: 'nonexistent_xyz' })
    expect(result.text).toContain('No matches')
  })

  it('handles invalid regex', async () => {
    const result = await exec({ pattern: '[invalid(' })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('Invalid regex')
  })

  it('names the files it could not open', async () => {
    await writeFile(join(tmpDir, 'free.txt'), 'needle')
    const locked = join(tmpDir, 'locked.txt')
    await writeFile(locked, 'needle')
    const unlock = await lockFile(locked)
    try {
      const found = await exec({ pattern: 'needle' })
      expect(found.text).toContain('free.txt:1:needle')
      expect(found.text).toContain(
        '(Not searched, could not be opened: locked.txt.)',
      )
      const none = await exec({ pattern: 'absent' })
      expect(none.text).toStartWith('No matches found.')
      expect(none.text).toContain('locked.txt')
    } finally {
      await unlock()
    }
  }, 20_000)

  it.skipIf(process.platform === 'win32')(
    'names folders and files it was not allowed to open',
    async () => {
      await mkdir(join(tmpDir, 'locked'), { recursive: true })
      await writeFile(join(tmpDir, 'locked', 'a.txt'), 'needle')
      await writeFile(join(tmpDir, 'nr.txt'), 'needle')
      await chmod(join(tmpDir, 'locked'), 0)
      await chmod(join(tmpDir, 'nr.txt'), 0)
      try {
        const result = await exec({ pattern: 'needle' })
        expect(result.text).toContain('No matches found.')
        expect(result.text).toContain('locked')
        expect(result.text).toContain('nr.txt')
      } finally {
        await chmod(join(tmpDir, 'locked'), 0o700)
        await chmod(join(tmpDir, 'nr.txt'), 0o600)
      }
    },
  )

  it.skipIf(process.platform === 'win32')(
    'names no link whose target it cannot prove to be inside',
    async () => {
      const outside = `${tmpDir}-outside`
      await mkdir(join(outside, 'closed'), { recursive: true })
      await writeFile(join(outside, 'secret.txt'), 'needle')
      await writeFile(join(outside, 'open.txt'), 'needle')
      await writeFile(join(outside, 'closed', 'deep.txt'), 'needle')
      await symlink(join(outside, 'secret.txt'), join(tmpDir, 'locked-link'))
      await symlink(join(outside, 'open.txt'), join(tmpDir, 'open-link'))
      await symlink(join(outside, 'closed/deep.txt'), join(tmpDir, 'deep-link'))
      await symlink(join(outside, 'missing.txt'), join(tmpDir, 'dead-link'))
      await symlink(join(tmpDir, 'loop-link'), join(tmpDir, 'loop-link'))
      await chmod(join(outside, 'secret.txt'), 0)
      await chmod(join(outside, 'closed'), 0)
      try {
        const result = await exec({ pattern: 'needle' })
        expect(result.text).toBe('No matches found.')
      } finally {
        await chmod(join(outside, 'closed'), 0o700)
        await rm(outside, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(process.platform === 'win32')(
    'names only unopened files that the search was meant to cover',
    async () => {
      for (const name of ['locked.txt', 'locked.md', 'locked.png']) {
        await writeFile(join(tmpDir, name), 'needle')
        await chmod(join(tmpDir, name), 0)
      }
      const filtered = await exec({ pattern: 'needle', glob: '*.txt' })
      expect(filtered.text).toEndWith('could not be opened: locked.txt.)')
      const all = await exec({ pattern: 'needle' })
      expect(all.text).toContain('locked.md')
      expect(all.text).not.toContain('locked.png')
    },
  )

  it('finds accents in files that are not UTF-8 and says they cannot be edited', async () => {
    await writeFile(
      join(tmpDir, 'ansi.csv'),
      Buffer.from('prix du caf\xe9', 'latin1'),
    )
    await writeFile(join(tmpDir, 'utf8.txt'), 'un café')
    const note = '(Not UTF-8 text, so filesystem_edit cannot change: ansi.csv.)'
    const both = await exec({ pattern: 'café' })
    expect(both.text).toContain('ansi.csv:1:prix du café')
    expect(both.text).toContain('utf8.txt:1:un café')
    expect(both.text).toEndWith(note)
    expect((await exec({ pattern: 'café', path: 'ansi.csv' })).text).toBe(
      `ansi.csv:1:prix du café\n\n${note}`,
    )
    expect((await exec({ pattern: 'un caf' })).text).not.toContain('UTF-8')
  })

  it('skips binary files', async () => {
    await writeFile(join(tmpDir, 'data.png'), 'fake png with searchterm')
    await writeFile(join(tmpDir, 'code.ts'), 'real code with searchterm')
    const result = await exec({ pattern: 'searchterm' })
    expect(result.text).toContain('code.ts')
    expect(result.text).not.toContain('data.png')
  })

  it('skips node_modules', async () => {
    await mkdir(join(tmpDir, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(tmpDir, 'node_modules', 'pkg', 'index.js'), 'findme')
    await writeFile(join(tmpDir, 'src.ts'), 'findme')
    const result = await exec({ pattern: 'findme' })
    expect(result.text).toContain('src.ts')
    expect(result.text).not.toContain('node_modules')
  })

  it('searches a single file when path points to a file', async () => {
    await writeFile(join(tmpDir, 'single.txt'), 'alpha\nbeta\ngamma')
    const result = await exec({ pattern: 'beta', path: 'single.txt' })
    expect(result.text).toContain('beta')
    expect(result.text).not.toContain('alpha')
  })

  it('does not read oversized single-file targets', async () => {
    await writeFile(
      join(tmpDir, 'large.log'),
      'x'.repeat(MAX_GREP_FILE_SIZE + 1),
    )

    const result = await exec({ pattern: 'x', path: 'large.log' })

    expect(result.isError).toBe(true)
    expect(result.text).toContain('Unable to read file')
  })

  it('matches the end of a line in files with Windows line breaks', async () => {
    await writeFile(join(tmpDir, 'win.txt'), 'alpha foo\r\nbeta\r\n')
    const inFolder = await exec({ pattern: 'foo$', context: 1 })
    expect(inFolder.text).toBe('win.txt:1:alpha foo\nwin.txt-2-beta')
    const inFile = await exec({ pattern: 'foo$', path: 'win.txt' })
    expect(inFile.text).toBe('win.txt:1:alpha foo')
  })

  it('finds the carriage returns of Windows line breaks', async () => {
    await writeFile(join(tmpDir, 'unix.txt'), 'alpha foo\nbeta\n')
    await writeFile(join(tmpDir, 'win.txt'), 'alpha foo\r\nbeta\r\n')
    const both = 'win.txt:1:alpha foo\nwin.txt:2:beta'
    expect((await exec({ pattern: '\\r$' })).text).toBe(both)
    expect((await exec({ pattern: '\\r' })).text).toBe(both)
    expect((await exec({ pattern: '\r', literal: true })).text).toBe(both)
    expect((await exec({ pattern: 'foo\\r' })).text).toBe('win.txt:1:alpha foo')
  })

  it('finds the start of the first line in a file with a byte order mark', async () => {
    await writeFile(join(tmpDir, 'bom.txt'), '\uFEFFhello\nx\n')
    expect((await exec({ pattern: '^hello', path: 'bom.txt' })).text).toBe(
      'bom.txt:1:hello',
    )
    expect((await exec({ pattern: '^hello' })).text).toBe('bom.txt:1:hello')
  })

  it('names the files it left out for their size', async () => {
    await writeFile(
      join(tmpDir, 'large.log'),
      `needle${'x'.repeat(MAX_GREP_FILE_SIZE)}`,
    )
    const none = await exec({ pattern: 'needle' })
    expect(none.text).toContain('No matches found')
    expect(none.text).toContain('Not searched')
    expect(none.text).toContain('large.log')
    await writeFile(join(tmpDir, 'small.txt'), 'needle')
    const some = await exec({ pattern: 'needle' })
    expect(some.text).toContain('small.txt:1:needle')
    expect(some.text).toContain('large.log')
  })

  it('handles regex special characters', async () => {
    await writeFile(join(tmpDir, 'regex.txt'), 'price is $42.00\nno match')
    const result = await exec({ pattern: '\\$\\d+\\.\\d+' })
    expect(result.text).toContain('$42.00')
  })

  it('truncates long matching lines', async () => {
    const longLine = 'x'.repeat(1000)
    await writeFile(join(tmpDir, 'long.txt'), longLine)
    const result = await exec({ pattern: 'x' })
    expect(result.text).toContain('[truncated]')
  })

  it('shows the part of a long line around the match', async () => {
    for (const length of [700, 1200]) {
      const line = `${'a'.repeat(length)} NEEDLE ${'b'.repeat(length)}`
      await writeFile(join(tmpDir, 'long.txt'), line)
      const result = await exec({ pattern: 'NEEDLE' })
      expect([length, result.text]).toEqual([
        length,
        expect.stringContaining('NEEDLE'),
      ])
    }
  })

  it('finds a file by glob whose name has separate accent marks', async () => {
    await writeFile(join(tmpDir, 're\u0301sume\u0301.txt'), 'needle')
    const result = await exec({ pattern: 'needle', glob: 'résumé.txt' })
    expect(result.text).toContain('needle')
  })

  it('rejects absolute search paths', async () => {
    const result = await exec({ pattern: 'anything', path: tmpDir })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('relative to the selected workspace')
  })

  it('rejects traversal outside the workspace', async () => {
    const outsideDir = join(
      tmpdir(),
      `fs-grep-outside-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    )
    await mkdir(outsideDir, { recursive: true })
    try {
      const result = await exec({
        pattern: 'secret',
        path: `../${basename(outsideDir)}`,
      })
      expect(result.isError).toBe(true)
      expect(result.text).toContain('outside the selected workspace')
    } finally {
      await rm(outsideDir, { recursive: true, force: true })
    }
  })

  it('searches linked folders, each real folder once', async () => {
    const hidden = join(tmpDir, 'node_modules', 'pkg')
    await mkdir(join(tmpDir, 'real'))
    await mkdir(hidden, { recursive: true })
    await writeFile(join(tmpDir, 'real', 'a.txt'), 'needle')
    await writeFile(join(hidden, 'b.txt'), 'needle')
    await symlink(join(tmpDir, 'real'), join(tmpDir, 'link'))
    await symlink(hidden, join(tmpDir, 'pkg'))
    const result = await exec({ pattern: 'needle' })
    expect(slashes(result.text).split('\n').filter(Boolean).sort()).toEqual([
      'pkg/b.txt:1:needle',
      'real/a.txt:1:needle',
    ])
  })

  it('does not search symlinks that point outside the workspace', async () => {
    const outsideDir = join(
      tmpdir(),
      `fs-grep-symlink-outside-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    )
    await mkdir(outsideDir, { recursive: true })
    try {
      await writeFile(join(outsideDir, 'secret.txt'), 'secret-token')
      await symlink(join(outsideDir, 'secret.txt'), join(tmpDir, 'secret-link'))
      const result = await exec({ pattern: 'secret-token' })
      expect(result.isError).toBeUndefined()
      expect(result.text).toBe('No matches found.')
    } finally {
      await rm(outsideDir, { recursive: true, force: true })
    }
  })

  it('names files in a sub-folder by their path in the workspace', async () => {
    await createTestFiles()
    const file = join('src', 'main.ts')
    for (const glob of [undefined, 'main.ts', 'src/*.ts']) {
      const result = await exec({ pattern: 'const bar', path: 'src', glob })
      expect(result.text).toBe(`${file}:2:const bar = foo()`)
    }
  })

  it('matches globs that start with ./', async () => {
    await createTestFiles()
    const file = join('src', 'main.ts')
    const result = await exec({ pattern: 'const bar', glob: './src/*.ts' })
    expect(result.text).toBe(`${file}:2:const bar = foo()`)
  })

  it('finds matches in very long lines and shows them', async () => {
    await writeFile(join(tmpDir, 'app.js'), `short\r\n${MINIFIED}end\r\nend`)
    const result = await exec({ pattern: 'end$' })
    expect(result.text).toStartWith('app.js:2:')
    expect(result.text).toContain('end [truncated]')
    expect(result.text).toEndWith('end [truncated]\napp.js:3:end')
  })

  it('leaves the server free during a slow search and stops with the run', async () => {
    await writeFile(join(tmpDir, 'app.min.js'), MINIFIED)
    // biome-ignore lint/suspicious/noExplicitAny: test helper
    const tool = createGrepTool(tmpDir) as any
    const stop = new AbortController()
    // Runs only if the search leaves this thread free.
    setTimeout(() => stop.abort(), 300)
    const result = await tool.execute(
      { pattern: SLOW_PATTERN },
      { abortSignal: stop.signal },
    )
    expect(result.text).toContain('app.min.js')
  }, 20_000)

  it('gives up on a line that takes too long and goes on with the next', async () => {
    using search = new LongLineSearch(
      new RegExp(SLOW_PATTERN),
      undefined,
      1_000,
    )
    expect(await search.test([MINIFIED])).toBeNull()
    expect(await search.test(['const a = require', 'b'])).toEqual([true, false])
  }, 20_000)

  it('stops searching long lines once the time for slow files is used up', async () => {
    using search = new LongLineSearch(
      new RegExp(SLOW_PATTERN),
      undefined,
      10_000,
      500,
    )
    expect(await search.test([MINIFIED])).toBeNull()
    expect(await search.test(['const a = require'])).toBeNull()
  }, 20_000)

  it('lets go of the long lines of files already searched', async () => {
    using search = new LongLineSearch(/needle/)
    const searched: WeakRef<string[]>[] = []
    for (let file = 0; file < 20; file++) {
      const lines = [`${file} ${'x'.repeat(2_000)}`]
      searched.push(new WeakRef(lines))
      expect(await search.test(lines)).toEqual([false])
    }
    await Bun.sleep(0)
    Bun.gc(true)
    const kept = searched.filter((lines) => lines.deref() !== undefined)
    // The last ones may still be in use.
    expect(kept.length).toBeLessThan(5)
  }, 20_000)

  it('goes on with a new helper when the old one has ended', async () => {
    using search = new LongLineSearch(/needle/)
    expect(await search.test(['a needle'])).toEqual([true])
    // biome-ignore lint/suspicious/noExplicitAny: reaches the helper process
    const { process: helper } = (search as any).helper
    helper.kill('SIGKILL')
    await helper.exited
    expect(await search.test(['a needle'])).toEqual([true])
  }, 20_000)
})
