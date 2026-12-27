import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createEditTool } from '../../../src/tools/filesystem/edit'
import type { FilesystemToolResult } from '../../../src/tools/filesystem/utils'
import { createWriteTool } from '../../../src/tools/filesystem/write'

let tmpDir: string
let exec: (params: Record<string, unknown>) => Promise<FilesystemToolResult>

beforeEach(async () => {
  tmpDir = join(
    tmpdir(),
    `fs-edit-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  )
  await mkdir(tmpDir, { recursive: true })
  const tool = createEditTool(tmpDir)
  // biome-ignore lint/suspicious/noExplicitAny: test helper
  exec = (params) => (tool as any).execute(params)
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

describe('filesystem_edit', () => {
  it('replaces an exact match', async () => {
    await writeFile(
      join(tmpDir, 'test.ts'),
      'const x = 1\nconst y = 2\nconst z = 3',
    )
    const result = await exec({
      path: 'test.ts',
      old_string: 'const y = 2',
      new_string: 'const y = 42',
    })
    expect(result.isError).toBeUndefined()
    expect(result.text).toContain('Applied edit')

    const content = await readFile(join(tmpDir, 'test.ts'), 'utf-8')
    expect(content).toBe('const x = 1\nconst y = 42\nconst z = 3')
  })

  it('keeps every change of calls sent together', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: test helper
    const write = createWriteTool(tmpDir) as any
    for (let round = 0; round < 10; round++) {
      const path = `new-${round}.txt`
      const edit = (old_string: string, new_string: string) =>
        exec({ path, old_string, new_string })
      const results = await Promise.all([
        write.execute({ path, content: 'one\ntwo\nthree\n' }),
        edit('one', 'ONE'),
        edit('missing', 'x'),
        edit('two', 'TWO'),
        edit('three', 'THREE'),
      ])
      expect(results.map((r) => Boolean(r.isError))).toEqual([
        false,
        false,
        true,
        false,
        false,
      ])
      expect(await readFile(join(tmpDir, path), 'utf-8')).toBe(
        'ONE\nTWO\nTHREE\n',
      )
    }
  })

  it('leaves out the calls still waiting when the user presses Stop', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: test helper
    const write = createWriteTool(tmpDir) as any
    // biome-ignore lint/suspicious/noExplicitAny: test helper
    const edit = createEditTool(tmpDir) as any
    const stop = new AbortController()
    const options = { abortSignal: stop.signal }
    await writeFile(join(tmpDir, 'test.ts'), 'one\ntwo\n')

    const first = edit.execute(
      { path: 'test.ts', old_string: 'one', new_string: 'ONE' },
      options,
    )
    const waiting = [
      edit.execute(
        { path: 'test.ts', old_string: 'two', new_string: 'TWO' },
        options,
      ),
      write.execute({ path: 'new.txt', content: 'new' }, options),
    ]
    // The first call has its turn now, the others wait for it.
    await Promise.resolve()
    stop.abort()

    expect((await first).isError).toBeUndefined()
    for (const result of await Promise.all(waiting)) {
      expect(result.isError).toBe(true)
      expect(result.text).toContain('stopped by the user')
    }
    expect(await readFile(join(tmpDir, 'test.ts'), 'utf-8')).toBe('ONE\ntwo\n')
    expect(existsSync(join(tmpDir, 'new.txt'))).toBe(false)

    // A call of the next message is not held up or refused.
    const next = await exec({
      path: 'test.ts',
      old_string: 'two',
      new_string: 'TWO',
    })
    expect(next.isError).toBeUndefined()
  })

  it('refuses an empty old_string instead of searching forever', async () => {
    await writeFile(join(tmpDir, 'test.ts'), 'const x = 1')
    const result = await exec({
      path: 'test.ts',
      old_string: '',
      new_string: 'y',
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('old_string is empty')
    expect(await readFile(join(tmpDir, 'test.ts'), 'utf-8')).toBe('const x = 1')
  })

  it('errors when old_string not found', async () => {
    await writeFile(join(tmpDir, 'test.ts'), 'const x = 1')
    const result = await exec({
      path: 'test.ts',
      old_string: 'nonexistent',
      new_string: 'replacement',
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('not found')
  })

  it('errors when multiple occurrences found', async () => {
    await writeFile(join(tmpDir, 'test.ts'), 'foo\nbar\nfoo\nbaz')
    const result = await exec({
      path: 'test.ts',
      old_string: 'foo',
      new_string: 'qux',
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('2')
    expect(result.text).toContain('occurrences')
  })

  it('refuses overlapping exact matches', async () => {
    await writeFile(join(tmpDir, 'test.ts'), '  }\n  }\n  }\n')
    const result = await exec({
      path: 'test.ts',
      old_string: '  }\n  }',
      new_string: '  }\n  new()\n  }',
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('Found 2 exact occurrences')
    expect(await readFile(join(tmpDir, 'test.ts'), 'utf-8')).toBe(
      '  }\n  }\n  }\n',
    )
  })

  it('refuses overlapping matches inside a number list', async () => {
    await writeFile(join(tmpDir, 'test.txt'), '0,0,0')
    const result = await exec({
      path: 'test.txt',
      old_string: '0,0',
      new_string: '1,0',
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('Found 2 exact occurrences')
    expect(await readFile(join(tmpDir, 'test.txt'), 'utf-8')).toBe('0,0,0')
  })

  it('errors when old_string equals new_string', async () => {
    await writeFile(join(tmpDir, 'test.ts'), 'const x = 1')
    const result = await exec({
      path: 'test.ts',
      old_string: 'const x = 1',
      new_string: 'const x = 1',
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('identical')
  })

  it('errors for nonexistent file', async () => {
    const result = await exec({
      path: 'missing.ts',
      old_string: 'x',
      new_string: 'y',
    })
    expect(result.isError).toBe(true)
  })

  it('performs fuzzy match when whitespace differs', async () => {
    await writeFile(
      join(tmpDir, 'test.ts'),
      '  const x = 1\n  const y = 2\n  const z = 3',
    )
    const result = await exec({
      path: 'test.ts',
      old_string: 'const y = 2',
      new_string: '  const y = 42',
    })
    expect(result.isError).toBeUndefined()
    expect(result.text).toContain('Applied edit')

    const content = await readFile(join(tmpDir, 'test.ts'), 'utf-8')
    expect(content).toContain('const y = 42')
  })

  it('keeps the file indentation on a loose whitespace match and shows the real change', async () => {
    await writeFile(
      join(tmpDir, 'script.py'),
      'def f():\n    if a:\n        x()\n        y()\n',
    )
    const result = await exec({
      path: 'script.py',
      old_string: 'if a:\n    x()\n    y()',
      new_string: 'if a:\n    x()\n    z()',
    })
    expect(result.isError).toBeUndefined()
    expect(await readFile(join(tmpDir, 'script.py'), 'utf-8')).toBe(
      'def f():\n    if a:\n        x()\n        z()\n',
    )
    expect(result.text).toContain('-     if a:')
    expect(result.text).toContain('-         y()')
    expect(result.text).toContain('+         z()')
    expect(result.text.toLowerCase()).toContain('whitespace-tolerant')
  })

  it('writes dollar signs in new_string as they are', async () => {
    await writeFile(join(tmpDir, 'run.sh'), 'echo PID\nend\n')
    const text = "echo $$ $& $1 $'"
    await exec({ path: 'run.sh', old_string: 'echo PID', new_string: text })
    const content = await readFile(join(tmpDir, 'run.sh'), 'utf-8')
    expect(content).toBe(`${text}\nend\n`)
  })

  it('preserves CRLF line endings', async () => {
    await writeFile(join(tmpDir, 'crlf.ts'), 'line 1\r\nline 2\r\nline 3')
    await exec({
      path: 'crlf.ts',
      old_string: 'line 2',
      new_string: 'modified line 2',
    })

    const content = await readFile(join(tmpDir, 'crlf.ts'), 'utf-8')
    expect(content).toContain('\r\n')
    expect(content).toContain('modified line 2')
  })

  it('leaves the line endings outside the edit alone', async () => {
    const edit = async (before: string, old_string: string, text: string) => {
      const path = join(tmpDir, 'ends.txt')
      await writeFile(path, before)
      await exec({ path: 'ends.txt', old_string, new_string: text })
      return await readFile(path, 'utf-8')
    }
    // One stray carriage return, as in a saved terminal log.
    expect(await edit('a\n10%\r20%\nb\n', 'b', 'c\nd')).toBe(
      'a\n10%\r20%\nc\nd\n',
    )
    expect(await edit('a\r\nb\nc\n', 'c', 'd')).toBe('a\r\nb\nd\n')
    expect(await edit('a\r\nb\r\nc', 'a\nb', 'x\ny\nz')).toBe(
      'x\r\ny\r\nz\r\nc',
    )
    // The whitespace-tolerant match replaces whole lines.
    expect(await edit('a\n  b\r\nc\n', 'b ', '  B')).toBe('a\n  B\r\nc\n')
  })

  it('refuses a file that is not UTF-8 instead of destroying its accents', async () => {
    const latin1 = Buffer.from('caf\xe9 one\n', 'latin1')
    await writeFile(join(tmpDir, 'menu.txt'), latin1)
    const result = await exec({
      path: 'menu.txt',
      old_string: 'one',
      new_string: 'two',
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('not UTF-8')
    expect(await readFile(join(tmpDir, 'menu.txt'))).toEqual(latin1)
  })

  it('preserves UTF-8 BOM', async () => {
    await writeFile(join(tmpDir, 'bom.ts'), '\uFEFFconst x = 1')
    await exec({
      path: 'bom.ts',
      old_string: 'const x = 1',
      new_string: 'const x = 2',
    })

    const content = await readFile(join(tmpDir, 'bom.ts'), 'utf-8')
    expect(content.charCodeAt(0)).toBe(0xfeff)
    expect(content).toContain('const x = 2')
  })

  it('generates a diff in the output', async () => {
    await writeFile(join(tmpDir, 'test.ts'), 'hello world')
    const result = await exec({
      path: 'test.ts',
      old_string: 'hello world',
      new_string: 'goodbye world',
    })
    expect(result.text).toContain('- hello world')
    expect(result.text).toContain('+ goodbye world')
  })

  it('handles multiline replacements', async () => {
    await writeFile(
      join(tmpDir, 'multi.ts'),
      'function foo() {\n  return 1\n}\n\nfunction bar() {\n  return 2\n}',
    )
    const result = await exec({
      path: 'multi.ts',
      old_string: 'function foo() {\n  return 1\n}',
      new_string: 'function foo() {\n  return 42\n  // updated\n}',
    })
    expect(result.isError).toBeUndefined()

    const content = await readFile(join(tmpDir, 'multi.ts'), 'utf-8')
    expect(content).toContain('return 42')
    expect(content).toContain('// updated')
    expect(content).toContain('function bar')
  })

  it('handles replacement that changes line count', async () => {
    await writeFile(join(tmpDir, 'grow.ts'), 'a\nb\nc')
    await exec({
      path: 'grow.ts',
      old_string: 'b',
      new_string: 'b1\nb2\nb3',
    })

    const content = await readFile(join(tmpDir, 'grow.ts'), 'utf-8')
    expect(content).toBe('a\nb1\nb2\nb3\nc')
  })

  it('handles replacement that removes lines', async () => {
    await writeFile(join(tmpDir, 'shrink.ts'), 'a\nb\nc\nd\ne')
    await exec({
      path: 'shrink.ts',
      old_string: 'b\nc\nd',
      new_string: 'replaced',
    })

    const content = await readFile(join(tmpDir, 'shrink.ts'), 'utf-8')
    expect(content).toBe('a\nreplaced\ne')
  })

  it('rejects absolute paths', async () => {
    const absPath = join(tmpDir, 'abs.ts')
    await writeFile(absPath, 'const x = 1')
    const result = await exec({
      path: absPath,
      old_string: 'const x = 1',
      new_string: 'const x = 2',
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('relative to the selected workspace')
  })

  it('rejects traversal outside the workspace', async () => {
    const outsideDir = join(
      tmpdir(),
      `fs-edit-outside-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    )
    await mkdir(outsideDir, { recursive: true })
    try {
      await writeFile(join(outsideDir, 'secret.ts'), 'const secret = true')
      const result = await exec({
        path: `../${basename(outsideDir)}/secret.ts`,
        old_string: 'true',
        new_string: 'false',
      })
      expect(result.isError).toBe(true)
      expect(result.text).toContain('outside the selected workspace')
    } finally {
      await rm(outsideDir, { recursive: true, force: true })
    }
  })

  it('rejects symlinks that point outside the workspace', async () => {
    const outsideDir = join(
      tmpdir(),
      `fs-edit-symlink-outside-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    )
    await mkdir(outsideDir, { recursive: true })
    try {
      await writeFile(join(outsideDir, 'secret.ts'), 'const secret = true')
      await symlink(join(outsideDir, 'secret.ts'), join(tmpDir, 'secret-link'))
      const result = await exec({
        path: 'secret-link',
        old_string: 'true',
        new_string: 'false',
      })
      expect(result.isError).toBe(true)
      expect(result.text).toContain('outside the selected workspace')
    } finally {
      await rm(outsideDir, { recursive: true, force: true })
    }
  })
})
