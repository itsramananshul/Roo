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

  test.each([
    ['numbers and text', 'a = 1\nb = [1, "FAKEKEY"]\n'],
    ['tables and text', 'a = [{ k = "FAKEKEY" }, "b"]\n'],
    [
      'Codex manual env_vars',
      '[mcp_servers.other]\ncommand = "node"\nenv_vars = ["LOCAL_TOKEN", { name = "REMOTE_TOKEN", source = "remote" }]\n',
    ],
    ['a nested mixed array', 'a = [[1, "FAKEKEY"]]\n'],
    ['a mixed array in an inline table', 'a = [{ k = [1, "FAKEKEY"] }]\n'],
  ])('TOML with a list of %s can still be edited', async (_, text) => {
    const configPath = join(root, 'config.toml')
    const api = bind(join(root, 'workspace'))
    await writeFile(configPath, text)
    await api.link({ server: SERVER, agent: 'codex', configPath })
    const added = await readFile(configPath, 'utf8')
    expect(added).toContain(text.trim())
    expect(added).toContain(SERVER.spec.url)
    await api.unlink({ serverName: 'roo', agent: 'codex', configPath })
    expect(await readFile(configPath, 'utf8')).toBe(text)
  })

  test('a parse error after a collapsed mixed array keeps its line', async () => {
    const configPath = join(root, 'config.toml')
    const text = 'a = [\n  1,\n  "FAKEKEY",\n]\n\nb = FAKEKEY\n'
    await writeFile(configPath, text)
    const failure = await bind(join(root, 'workspace'))
      .link({ server: SERVER, agent: 'codex', configPath })
      .then(
        () => undefined,
        (err: unknown) => err,
      )
    expect(failure).toBeInstanceOf(ConfigDamagedError)
    expect((failure as Error).message).toContain(
      `${configPath} is damaged at line 6`,
    )
    expect(
      `${(failure as Error).message}${(failure as Error).stack}`,
    ).not.toContain('FAKEKEY')
  })

  test.each([
    ['a value', 'a: 1\nb: *FAKEKEY\n', 2],
    ['a merge', 'a: 1\nb: 2\nc:\n  <<: *FAKEKEY\n', 4],
    ['a name set further down', 'a: *FAKEKEY\nb: &FAKEKEY 1\n', 1],
  ])(
    'YAML with an unknown *name as %s is refused without quoting it',
    async (_, text, line) => {
      const { configPath, failures } = await failuresOn(
        'goose',
        'config.yaml',
        text,
      )
      for (const failure of failures) {
        expect(failure).toBeInstanceOf(ConfigDamagedError)
        const { message, stack } = failure as Error
        expect(message).toContain(`${configPath} is damaged at line ${line}`)
        expect(`${message}${stack}`).not.toContain('FAKEKEY')
      }
    },
  )

  test('YAML with a known *name is not damaged', async () => {
    const configPath = join(root, 'config.yaml')
    await writeFile(configPath, 'a: &x\n  k: 1\nb:\n  <<: *x\nc: *x\n')
    await bind(join(root, 'workspace')).link({
      server: SERVER,
      agent: 'goose',
      configPath,
    })
    const after = await readFile(configPath, 'utf8')
    expect(after).toContain('<<: *x')
    expect(after).toContain(SERVER.spec.url)
  })

  const cutOff = '{\n  "mcpServers": {\n    "roo": {},\n    "o": {"k": "FAKEKEY'
  test.each([
    ['cut off inside a value', cutOff, 4],
    ['cut off between values', '{\n  "a": "FAKEKEY",\n  "b": {}', 3],
    ['a comma missing', '{\n  "a": "FAKEKEY"\n  "b": 1\n}', 3],
    ['text after its end', '{"a": 1}\nFAKEKEY', 2],
    ['no settings in it', '["FAKEKEY"]', 1],
  ])('JSON with %s is refused without quoting it', async (_, text, line) => {
    const { configPath, failures } = await failuresOn(
      'cursor',
      'config.json',
      text,
    )
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(ConfigDamagedError)
      const { message } = failure as Error
      expect(message).toContain(`${configPath} is damaged at line ${line}`)
      expect(message).not.toContain('FAKEKEY')
    }
  })

  test.each([
    ['comments and trailing commas', '// mine\n{ /* x */ "a": 1, }\n'],
    ['only a comment', '// mine\n'],
    ['a byte order mark', '\uFEFF{"a": 1}'],
    ['nothing', '\n'],
  ])('JSON with %s is not damaged', async (_, text) => {
    const configPath = join(root, 'config.json')
    await writeFile(configPath, text)
    await bind(join(root, 'workspace')).link({
      server: SERVER,
      agent: 'cursor',
      configPath,
    })
    expect(await readFile(configPath, 'utf8')).toContain(SERVER.spec.url)
  })
})
