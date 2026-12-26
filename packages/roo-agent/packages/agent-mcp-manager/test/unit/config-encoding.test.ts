import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { link } from '../../src/api'

let workspaceDir: string

beforeEach(async () => {
  workspaceDir = await mkdtemp(join(tmpdir(), 'acpx-encoding-'))
})

afterEach(async () => {
  await rm(workspaceDir, { recursive: true, force: true })
})

describe('the encoding of a config', () => {
  test('does not rewrite a config that is not UTF-8', async () => {
    const target = join(workspaceDir, 'cursor.json')
    const config = '{"mcpServers":{"mine":{"command":"/caf\u00e9/x"}}}'
    for (const bytes of [
      Buffer.from(config, 'latin1'),
      Buffer.from(config.replace('\u00e9', '\x8e'), 'latin1'),
      // Cut off as well: the encoding is what to say first.
      Buffer.from(config.slice(0, -4), 'latin1'),
      Buffer.from(config, 'utf16le'),
      Buffer.from(`\ufeff${config}`, 'utf16le'),
      Buffer.from(`\ufeff${config}`, 'utf16le').swap16(),
    ]) {
      await Bun.write(target, bytes)
      const linking = link(workspaceDir, {
        server: { name: 'gh', spec: { transport: 'stdio', command: 'gh' } },
        agent: 'cursor',
        configPath: target,
        allowOverwrite: true,
      })
      await expect(linking).rejects.toThrow('not UTF-8')
      expect(await readFile(target)).toEqual(bytes)
    }
  })

  test('keeps the byte-order mark of a config', async () => {
    for (const [agent, config] of [
      ['cursor', '{"mcpServers":{}}'],
      ['codex', 'model = "caf\u00e9"\n'],
      ['goose', 'name: caf\u00e9\n'],
    ] as const) {
      const target = join(workspaceDir, agent)
      await Bun.write(target, `\ufeff${config}`)
      await link(workspaceDir, {
        server: { name: 'gh', spec: { transport: 'stdio', command: 'gh' } },
        agent,
        configPath: target,
      })
      const text = (await readFile(target)).toString('utf8')
      expect(text).toContain('gh')
      expect(text.lastIndexOf('\ufeff')).toBe(0)
    }
  })
})
