import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bind } from '../../src/api'
import { ConfigDamagedError } from '../../src/errors'
import type { AgentId } from '../../src/types'

const SERVER = {
  name: 'roo',
  spec: { transport: 'http' as const, url: 'http://127.0.0.1:1/mcp' },
}

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcp-damaged-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** Connect, damage the file, then try every verb that edits or reads it. */
async function failuresOn(agent: AgentId, file: string, damaged: string) {
  const configPath = join(root, file)
  const api = bind(join(root, 'workspace'))
  await writeFile(configPath, '')
  await api.link({ server: SERVER, agent, configPath })
  await writeFile(configPath, damaged)
  const failures: unknown[] = []
  for (const verb of [
    () => api.link({ server: SERVER, agent, configPath, allowOverwrite: true }),
    () => api.unlink({ serverName: 'roo', agent }),
    () => api.disconnect({ serverName: 'roo', agent }),
    () => api.remove({ serverName: 'roo' }),
  ]) {
    failures.push(await verb().catch((err: unknown) => err))
    expect(await readFile(configPath, 'utf8')).toBe(damaged)
  }
  return { configPath, failures }
}

describe('a damaged config', () => {
  test.each([
    ['a quote that is not closed', 'A = "FAKEKEY-1"\nB = "FAKEKEY-2\n', 2],
    ['the same setting twice', 'A = 1\nA = "FAKEKEY"\n', 2],
    ['a bare word', 'A = 1\n\nB = FAKEKEY\n', 3],
  ])('TOML with %s is refused without quoting it', async (_, text, line) => {
    const { configPath, failures } = await failuresOn(
      'codex',
      'config.toml',
      text,
    )
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(ConfigDamagedError)
      const { message, stack, cause } = failure as Error
      expect(message).toContain(configPath)
      expect(message).toContain(`line ${line}`)
      expect(`${message}${stack}${JSON.stringify(failure)}`).not.toContain(
        'FAKEKEY',
      )
      expect(cause).toBeUndefined()
    }
  })
})
