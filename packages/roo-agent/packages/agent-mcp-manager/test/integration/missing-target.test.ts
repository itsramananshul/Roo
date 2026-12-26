import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type BoundApi, bind } from '../../src/api'
import { BrokenConfigLinkError } from '../../src/errors'
import type { McpServer } from '../../src/types'

const ROO: McpServer = {
  name: 'roo',
  spec: { transport: 'http', url: 'http://127.0.0.1:1/mcp' },
}

let root: string
let api: BoundApi
const at = (...parts: string[]) => join(root, ...parts)
const manifest = () => readFile(at('ws', 'manifest.json'), 'utf8')
const unplug = () => rename(at('drive'), at('unplugged'))
const plugIn = () => rename(at('unplugged'), at('drive'))

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'missing-target-'))
  api = bind(at('ws'))
  await mkdir(at('drive', 'cursor'), { recursive: true })
  await writeFile(at('drive', 'cursor', 'mcp.json'), '{}')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

// One is a link to the file, the other a link to its folder.
describe.skipIf(process.platform === 'win32').each([
  ['file', 'mcp.json', 'drive/cursor/mcp.json', 'mcp.json'],
  ['folder', 'cursor', 'drive/cursor', 'cursor/mcp.json'],
])('taking Roo out while the %s behind a link is away', (_, link, to, file) => {
  beforeEach(async () => {
    await symlink(at(to), at(link))
    await api.link({ server: ROO, agent: 'cursor', configPath: at(file) })
    await unplug()
  })

  test.each([
    [
      'disconnect',
      () => api.disconnect({ serverName: 'roo', agent: 'cursor' }),
    ],
    ['unlink', () => api.unlink({ serverName: 'roo', agent: 'cursor' })],
    ['remove', () => api.remove({ serverName: 'roo' })],
  ])('%s is refused, changes nothing and works later', async (_, takeOut) => {
    const before = await manifest()
    const failure = await takeOut().then(
      () => undefined,
      (err) => err,
    )
    expect(failure).toBeInstanceOf(BrokenConfigLinkError)
    expect(failure.message).toContain(at(file))
    expect(failure.message).toContain('connect it and try again')
    expect(await manifest()).toBe(before)
    expect((await lstat(at(link))).isSymbolicLink()).toBe(true)

    await plugIn()
    await takeOut()
    expect(await readFile(at(file), 'utf8')).not.toContain('roo')
    expect(await api.listLinks()).toEqual([])
  })

  test('works without the drive once the dead link is deleted', async () => {
    await rm(at(link))
    const result = await api.disconnect({ serverName: 'roo', agent: 'cursor' })
    expect(result.unlinked).toBe(true)
    expect(await api.listLinks()).toEqual([])
  })

  test('is no error for a server that was never connected', async () => {
    const input = { serverName: 'other', agent: 'cursor' } as const
    expect((await api.disconnect(input)).unlinked).toBe(false)
    expect((await api.unlink(input)).removed).toBe(false)
  })
})
