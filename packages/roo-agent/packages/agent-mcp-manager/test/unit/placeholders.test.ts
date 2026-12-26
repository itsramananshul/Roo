import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'jsonc-parser'

import { bind } from '../../src/api'
import { ConfigDamagedError, ConfigNotReadableError } from '../../src/errors'
import type { AgentId } from '../../src/types'

const OLD_URL = 'http://127.0.0.1:1/mcp'
const NEW_URL = 'http://127.0.0.1:2/mcp'

let root: string
let configPath: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcp-placeholders-'))
  configPath = join(root, 'opencode.json')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function connect(url: string, agent: AgentId = 'opencode') {
  return bind(join(root, 'workspace')).link({
    server: { name: 'roo', spec: { transport: 'http', url } },
    agent,
    configPath,
    allowOverwrite: true,
  })
}

/** The file as OpenCode reads it: placeholders first, then the JSON. */
async function asOpenCode() {
  const text = await readFile(configPath, 'utf8')
  const errors: never[] = []
  const value = parse(
    text.replace(/\{env:([^}]+)\}/g, '5').replace(/\{file:([^}]+)\}/g, 'x'),
    errors,
    { allowTrailingComma: true },
  )
  expect(errors).toEqual([])
  return { text, value }
}

const INDENTED = `{
  // mine
  "provider": { "key": "{env:MY_KEY}", "other": "{file:~/a "b".txt}" },
  "mcp": {
    "o": { "type": "remote", "url": "https://x", "timeout": {env:MS} }
  }
}
`

describe('an OpenCode config with {env:} and {file:}', () => {
  test.each([
    ['indented', INDENTED],
    [
      'on one line',
      '{"a":{env:MS},"k":"{file:./k}","mcp":{"o":{"t":{env:MS}}}}',
    ],
    ['without servers yet', '{\n  "a": {env:MS},\n  "k": "{file:./k}"\n}\n'],
  ])('%s: connects, changes address, disconnects', async (_, original) => {
    const placeholders = original.match(/\{(env|file):[^}]+\}/g)
    await writeFile(configPath, original)
    const before = (await asOpenCode()).value

    for (const url of [OLD_URL, NEW_URL]) {
      await connect(url)
      const { text, value } = await asOpenCode()
      expect(text.match(/\{(env|file):[^}]+\}/g)).toEqual(placeholders)
      expect(value).toEqual({
        ...before,
        mcp: { ...before.mcp, roo: { type: 'remote', enabled: true, url } },
      })
    }

    await bind(join(root, 'workspace')).disconnect({
      serverName: 'roo',
      agent: 'opencode',
    })
    const { text, value } = await asOpenCode()
    expect(text.match(/\{(env|file):[^}]+\}/g)).toEqual(placeholders)
    expect(value).toEqual({ ...before, mcp: before.mcp ?? {} })
  })

  test('keeps every other line as it was', async () => {
    await writeFile(configPath, INDENTED)
    await connect(OLD_URL)
    const after = await readFile(configPath, 'utf8')
    for (const line of INDENTED.trimEnd().split('\n')) {
      expect(after).toContain(line)
    }
  })

  test.each([
    [
      '{file:',
      '{\n  // write {file:path here\n  "mcp": {\n    "o": {}\n  }\n}\n',
    ],
    [
      '{env:',
      '{\n  "mcp": {\n    "o": {} // or {env:NAME\n  },\n  "a": {}\n}\n',
    ],
    [
      '{file:, Windows',
      '{\r\n  // {file:path\r\n  "mcp": { "o": {} }\r\n}\r\n',
    ],
  ])('takes an unclosed %s in a comment for text', async (_, original) => {
    await writeFile(configPath, original)
    await connect(OLD_URL)
    await connect(NEW_URL)
    const after = await readFile(configPath, 'utf8')
    expect(after.match(/"mcp"/g)).toHaveLength(1)
    expect(parse(after).mcp).toEqual({
      o: {},
      roo: { type: 'remote', enabled: true, url: NEW_URL },
    })
    const comment = original.match(/\/\/.*/)?.[0] as string
    expect(after).toContain(comment)
  })

  test('takes {env:} inside {file:} for one placeholder', async () => {
    const path = '{file:{env:HOME}/my "keys"/{env:NAME}.txt}'
    await writeFile(configPath, `{"k": "${path}", "n": {file:{env:N}}}`)
    await connect(OLD_URL)
    const after = await readFile(configPath, 'utf8')
    expect(after).toContain(`{"k": "${path}", "n": {file:{env:N}},`)
    expect(after).toContain(OLD_URL)
  })

  test('replaces an own entry that holds one', async () => {
    await writeFile(configPath, '{"mcp":{"roo":{"t":{env:MS}},"o":{env:B}}}')
    await connect(NEW_URL)
    const { text, value } = await asOpenCode()
    expect(text).toContain('"o":{env:B}')
    expect(value.mcp.roo.url).toBe(NEW_URL)
  })

  test.each([
    ['cut off', '{\n  "a": {env:MS},\n  "b": {"k": "FAKEKEY', 3],
    ['cut off in a placeholder', '{\n  "a": 1,\n  "b": {env:FAKEKEY', 3],
    ['a comma missing', '{\n  "a": {env:MS}\n  "b": "{file:FAKEKEY}"\n}', 3],
    ['another word in braces', '{\n  "a": {FAKEKEY:MS}\n}', 2],
  ])('is still refused when damaged: %s', async (_, damaged, line) => {
    await writeFile(configPath, damaged)
    const failure = await connect(OLD_URL).catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(ConfigDamagedError)
    expect((failure as Error).message).toContain(`line ${line}`)
    expect((failure as Error).message).not.toContain('FAKEKEY')
    expect(await readFile(configPath, 'utf8')).toBe(damaged)
  })

  test.each([
    '{env:SERVERS}',
    '{file:./servers.json}',
    '"{env:SERVERS}"',
    'null',
    '[]',
  ])(
    'says that Roo cannot connect when "mcp" is %s, and disconnects',
    async (value) => {
      const text = `{\n  "a": 1,\n  "mcp": ${value}\n}\n`
      await connect(OLD_URL)
      await writeFile(configPath, text)
      const failure = await connect(NEW_URL).catch((err: unknown) => err)
      expect(failure).toBeInstanceOf(ConfigNotReadableError)
      expect((failure as Error).message).toBe(
        `Roo can't change ${configPath}: line 3 does not list the servers under "mcp" itself, so Roo can't add itself there. Nothing was changed.`,
      )
      const result = await bind(join(root, 'workspace')).disconnect({
        serverName: 'roo',
        agent: 'opencode',
      })
      expect(result.unlinked).toBe(true)
      expect(await readFile(configPath, 'utf8')).toBe(text)
    },
  )

  test('is refused for an agent that has no such placeholders', async () => {
    const text = '{"a": {env:MS}}'
    await writeFile(configPath, text)
    expect(
      await connect(OLD_URL, 'cursor').catch((err: unknown) => err),
    ).toBeInstanceOf(ConfigDamagedError)
    expect(await readFile(configPath, 'utf8')).toBe(text)
  })
})
