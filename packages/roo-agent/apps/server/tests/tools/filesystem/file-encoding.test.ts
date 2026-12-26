/**
 * Files in other encodings keep their bytes when the agent edits, overwrites
 * or appends to them.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEditTool } from '../../../src/tools/filesystem/edit'
import { createReadTool } from '../../../src/tools/filesystem/read'
import type { FilesystemToolResult } from '../../../src/tools/filesystem/utils'
import { createWriteTool } from '../../../src/tools/filesystem/write'
import { sandboxWrite } from '../../../src/tools/sandbox/workspace'

const latin1 = (text: string) => Buffer.from(text, 'latin1')
const utf16le = (text: string) => Buffer.from(text, 'utf16le')
const utf16be = (text: string) => utf16le(text).swap16()

/** The same kind of line in the bytes each encoding gives it. */
const OLDER = {
  'Windows-1252': latin1('caf\xe9, d\xe9j\xe0 one\r\n'),
  'Windows-1250': latin1('wys\xb3a\xe6 one\r\n'),
  'old Mac': latin1('caf\x8e one\r'),
  DOS: latin1('caf\x82 one\r\n'),
}
const UTF16 = {
  'UTF-16 LE': utf16le('\ufeffcafé one\r\n'),
  'UTF-16 BE': utf16be('\ufeffcafé one\r\n'),
}

let dir: string
let path: string

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'fs-encoding-test-')))
  path = join(dir, 'file.txt')
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

type Params = Record<string, unknown>
const run = (tool: unknown, params: Params): Promise<FilesystemToolResult> =>
  (tool as { execute(params: Params): Promise<FilesystemToolResult> }).execute({
    path: 'file.txt',
    ...params,
  })
const edit = (from: string, to: string) =>
  run(createEditTool(dir), { old_string: from, new_string: to })
const write = (content: string) => run(createWriteTool(dir), { content })
/** The file as the agent reads it, without the line numbers and the note. */
const readBack = async () => {
  const { text } = await run(createReadTool(dir), {})
  return text.replace(/^ *\d+ \| /gm, '').replace(/\n\n\(This file[\s\S]*$/, '')
}

describe('filesystem_edit', () => {
  it.each(Object.entries({ ...OLDER, ...UTF16 }))(
    'refuses %s, says what it is and offers a copy',
    async (name, bytes) => {
      await writeFile(path, bytes)
      const result = await edit('one', 'two')
      expect(result.isError).toBe(true)
      expect(result.text).toContain(
        name.startsWith('UTF-16') ? 'UTF-16' : 'an older encoding',
      )
      expect(result.text).toContain('filesystem_write')
      expect(await readFile(path)).toEqual(bytes)
    },
  )

  it.each([
    ['LE', utf16le('cafe\r\n')],
    ['BE', utf16be('cafe\r\n')],
  ])('refuses UTF-16 %s without a byte-order mark', async (_name, bytes) => {
    await writeFile(path, bytes)
    const result = await edit('f', 'ff')
    expect(result.isError).toBe(true)
    expect(result.text).toContain('UTF-16')
    expect(await readFile(path)).toEqual(bytes)
  })

  it('changes only the edited place in UTF-8 with a byte-order mark', async () => {
    await writeFile(path, '\ufeffcafé one\r\nlost: \ufffd\nend')
    expect((await edit('one', 'zwölf')).isError).toBeUndefined()
    expect(await readFile(path)).toEqual(
      Buffer.from('\ufeffcafé zwölf\r\nlost: \ufffd\nend'),
    )
  })
})

describe('filesystem_write', () => {
  it.each(Object.entries(OLDER).filter(([name]) => name !== 'Windows-1252'))(
    'does not write the gaps it showed into %s',
    async (_name, bytes) => {
      await writeFile(path, bytes)
      const shown = await readBack()
      expect(shown).toContain('\ufffd')
      const result = await write(shown.replace('one', 'two'))
      expect(result.isError).toBe(true)
      expect(result.text).toContain('nothing was written')
      expect(await readFile(path)).toEqual(bytes)
      // The way out it names works.
      const copy = await run(createWriteTool(dir), {
        path: 'copy.txt',
        content: 'complete new text',
      })
      expect(copy.isError).toBeUndefined()
    },
  )

  it.each(Object.entries(OLDER))(
    'still replaces all of %s with complete new text',
    async (_name, bytes) => {
      await writeFile(path, bytes)
      expect((await write('café, déjà two\r\n')).isError).toBeUndefined()
      expect(await readFile(path, 'utf-8')).toBe('café, déjà two\r\n')
    },
  )

  it('keeps UTF-16 and its byte-order mark', async () => {
    for (const [bytes, encode] of [
      [UTF16['UTF-16 LE'], utf16le],
      [UTF16['UTF-16 BE'], utf16be],
    ] as const) {
      await writeFile(path, bytes)
      const result = await write('zwölf 😀\r\n')
      expect(result.isError).toBeUndefined()
      expect(result.text).toContain('UTF-16')
      expect(await readFile(path)).toEqual(encode('\ufeffzwölf 😀\r\n'))
    }
  })

  it('keeps one byte-order mark in UTF-8', async () => {
    for (const content of ['zwölf\n', '\ufeffzwölf\n']) {
      await writeFile(path, '\ufeffcafé one\r\n')
      expect((await write(content)).isError).toBeUndefined()
      expect(await readFile(path)).toEqual(Buffer.from('\ufeffzwölf\n'))
    }
  })

  it('writes the replacement character where the file really has it', async () => {
    for (const encode of [(text: string) => Buffer.from(text), utf16le]) {
      await writeFile(path, encode('\ufefflost: \ufffd one'))
      expect((await write('lost: \ufffd two')).isError).toBeUndefined()
      expect(await readFile(path)).toEqual(encode('\ufefflost: \ufffd two'))
    }
    // And in a new file.
    const result = await run(createWriteTool(dir), {
      path: 'new.txt',
      content: 'a \ufffd',
    })
    expect(result.isError).toBeUndefined()
    expect(await readFile(join(dir, 'new.txt'), 'utf-8')).toBe('a \ufffd')
  })
})

describe('sandbox_write', () => {
  // Full access: any path, no question.
  const save = (content: string, append = false) =>
    sandboxWrite(dir, path, content, append, async (_root, target) => target)

  it('does not write gaps into a file in an older encoding', async () => {
    for (const bytes of Object.values(OLDER)) {
      await writeFile(path, bytes)
      await expect(save('caf\ufffd two')).rejects.toThrow('nothing was written')
      expect(await readFile(path)).toEqual(bytes)
      await save('café two')
      expect(await readFile(path, 'utf-8')).toBe('café two')
    }
  })

  it('appends in the encoding the file has', async () => {
    await writeFile(path, UTF16['UTF-16 LE'])
    await save('zwölf\r\n', true)
    expect(await readFile(path)).toEqual(utf16le('\ufeffcafé one\r\nzwölf\r\n'))
    await writeFile(path, '\ufeffone\n')
    await save('zwölf\n', true)
    expect(await readFile(path)).toEqual(Buffer.from('\ufeffone\nzwölf\n'))
  })

  it('appends nothing to UTF-16 without a byte-order mark', async () => {
    const bytes = utf16le('cafe\r\n')
    await writeFile(path, bytes)
    await expect(save('two\n', true)).rejects.toThrow('nothing was written')
    expect(await readFile(path)).toEqual(bytes)
  })

  it('appends only plain letters to a file in an older encoding', async () => {
    for (const bytes of Object.values(OLDER)) {
      await writeFile(path, bytes)
      await expect(save('zwölf\n', true)).rejects.toThrow('nothing was written')
      expect(await readFile(path)).toEqual(bytes)
      await save('two\n', true)
      expect(await readFile(path)).toEqual(
        Buffer.concat([bytes, Buffer.from('two\n')]),
      )
    }
  })
})
