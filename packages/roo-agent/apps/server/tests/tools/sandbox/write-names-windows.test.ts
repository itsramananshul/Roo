import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sandboxPathResolver } from '../../../src/tools/sandbox/operations'
import { sandboxWrite } from '../../../src/tools/sandbox/workspace'

describe.if(process.platform === 'win32')(
  'sandbox_write names in Full access',
  () => {
    let root: string
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'sandbox-names-'))
    })
    afterEach(async () => {
      await rm(root, { recursive: true, force: true })
    })
    const write = (path: string) =>
      sandboxWrite(
        root,
        path,
        'hello',
        false,
        sandboxPathResolver({ fullAccess: true }),
      )

    it.each(['NUL', 'notes.txt:draft', 'report.', 'report ', 'a./b.txt'])(
      'refuses %p, relative and absolute',
      async (name) => {
        await expect(write(name)).rejects.toThrow('Windows cannot')
        await expect(write(`${root}\\${name}`)).rejects.toThrow(
          'Windows cannot',
        )
        expect(await readdir(root)).toEqual([])
      },
    )

    it('still writes ordinary absolute paths', async () => {
      await write(join(root, 'sub', 'a.b.txt'))
      expect(await readFile(join(root, 'sub', 'a.b.txt'), 'utf-8')).toBe(
        'hello',
      )
    })
  },
)
